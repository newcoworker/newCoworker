/**
 * Voice call brand resolution for edge post-call surfaces
 * (per-conversation brand separation, voice PR).
 *
 * The missed-call auto-text runs in the edge runtime, so it cannot
 * import the app-side resolver (src/lib/voice-tools/call-brand.ts) or
 * the voice bridge's copy. This is the edge twin: same precedence
 * (resolveVoiceCallBrand from the brand_resolver mirror), same
 * evidence (session stamp, called DID, contact tags and lead source,
 * stored SMS brand, prior call brand), read through a structural
 * supabase type so vitest can pin it under the shared coverage gate.
 *
 * Missed calls are inbound by definition, so direction is fixed.
 * Every read failure just removes that evidence; this helper never
 * throws and never blocks the auto-text.
 */

import type { BrandConfig } from "./brand_config.ts";
import { resolveVoiceCallBrand } from "./brand_resolver.ts";

type Row = { data: unknown; error: { message: string } | null };

interface VoiceBrandQuery extends PromiseLike<Row> {
  eq(column: string, value: string): VoiceBrandQuery;
  neq(column: string, value: string): VoiceBrandQuery;
  in(column: string, values: string[]): VoiceBrandQuery;
  or(filter: string): VoiceBrandQuery;
  order(column: string, opts: { ascending: boolean }): VoiceBrandQuery;
  limit(count: number): VoiceBrandQuery;
  maybeSingle(): PromiseLike<Row>;
}

export interface VoiceBrandSupabase {
  from(table: string): {
    select(columns: string): VoiceBrandQuery;
  };
}

export type EdgeVoiceBrand = {
  /** Resolved brand key. */
  key: string;
  /** Resolved brand display name, for customer-facing copy. */
  displayName: string;
  /** The brand's own booking page URL, when it has one. */
  bookingUrl: string | null;
};

const E164_RE = /^\+[1-9]\d{7,14}$/;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Resolve the brand for a missed inbound call, or null when the
 * tenant is inactive (no config passed) or no evidence names a brand
 * the config defines. `appOrigin` builds the booking URL; without it
 * the brand still resolves and the URL is null.
 */
export async function resolveEdgeVoiceBrand(
  supabase: VoiceBrandSupabase,
  args: {
    businessId: string;
    config: BrandConfig | null;
    callerE164: string;
    /** The called DID, when the caller of this helper knows it. */
    businessNumberE164?: string | null;
    /** The missed call's id, for the session stamp read. */
    callControlId?: string | null;
    /** Public app origin for the booking URL, e.g. NEXT_PUBLIC_APP_URL. */
    appOrigin?: string | null;
  }
): Promise<EdgeVoiceBrand | null> {
  const config = args.config;
  if (!config || config.brands.length === 0) return null;

  const finish = async (key: string | null): Promise<EdgeVoiceBrand | null> => {
    if (!key) return null;
    // Keys only ever come from resolveVoiceCallBrand, which returns
    // config-defined keys or null, so the brand always exists here.
    const brand = config.brands.find((b) => b.key === key) as BrandConfig["brands"][number];
    return {
      key: brand.key,
      displayName: brand.displayName,
      bookingUrl: await brandBookingUrl(supabase, args, brand)
    };
  };

  // The bridge's persisted stamp wins when it names a defined brand.
  // An unstamped session still carries the called DID (the bridge
  // stamps business_number_e164 next to the brand; handoff sessions
  // carry context.to_e164), so re-resolution keeps the
  // called-number-wins rule when the caller did not pass it.
  let stamped: string | null = null;
  let sessionBusinessNumber: string | null = null;
  if (args.callControlId) {
    try {
      const { data, error } = await supabase
        .from("voice_handoff_sessions")
        .select("context")
        .eq("call_control_id", args.callControlId)
        .eq("business_id", args.businessId)
        .maybeSingle();
      if (!error) {
        const ctx = asRecord(asRecord(data)?.context);
        stamped = typeof ctx?.brand === "string" ? ctx.brand : null;
        sessionBusinessNumber =
          [ctx?.business_number_e164, ctx?.to_e164].find(
            (v): v is string => typeof v === "string" && E164_RE.test(v)
          ) ?? null;
      }
    } catch {
      stamped = null;
    }
    const fromStamp = resolveVoiceCallBrand({
      config,
      direction: "outbound",
      explicitBrand: stamped
    });
    if (fromStamp) return finish(fromStamp);
  }

  const caller = E164_RE.test(args.callerE164) ? args.callerE164 : null;
  let contactTags: string[] | null = null;
  let contactLeadSource: string | null = null;
  const numbers: string[] = caller ? [caller] : [];
  if (caller) {
    try {
      const { data, error } = await supabase
        .from("contacts")
        .select("tags, lead_source, customer_e164, alias_e164s")
        .eq("business_id", args.businessId)
        .or(`customer_e164.eq.${caller},alias_e164s.cs.{${caller}}`)
        .maybeSingle();
      const row = !error ? asRecord(data) : null;
      if (row) {
        contactTags = Array.isArray(row.tags)
          ? row.tags.filter((t): t is string => typeof t === "string")
          : null;
        contactLeadSource =
          typeof row.lead_source === "string" ? row.lead_source : null;
        if (typeof row.customer_e164 === "string" && E164_RE.test(row.customer_e164)) {
          numbers.push(row.customer_e164);
        }
        if (Array.isArray(row.alias_e164s)) {
          for (const alias of row.alias_e164s) {
            if (typeof alias === "string" && E164_RE.test(alias)) numbers.push(alias);
          }
        }
      }
    } catch {
      // Evidence only.
    }
  }
  const uniqueNumbers = [...new Set(numbers)];

  let storedSmsBrand: string | null = null;
  if (uniqueNumbers.length > 0) {
    try {
      const { data, error } = await supabase
        .from("sms_rowboat_threads")
        .select("brand, customer_e164, updated_at")
        .eq("business_id", args.businessId)
        .in("customer_e164", uniqueNumbers)
        .order("updated_at", { ascending: false })
        .limit(10);
      if (!error && Array.isArray(data)) {
        for (const item of data) {
          const row = asRecord(item);
          if (typeof row?.brand === "string" && row.brand.trim()) {
            storedSmsBrand = row.brand;
            break;
          }
        }
      }
    } catch {
      storedSmsBrand = null;
    }
  }

  let priorCallBrand: string | null = null;
  if (uniqueNumbers.length > 0) {
    try {
      let query = supabase
        .from("voice_handoff_sessions")
        .select("context, created_at")
        .eq("business_id", args.businessId)
        .in("from_e164", uniqueNumbers);
      if (args.callControlId) query = query.neq("call_control_id", args.callControlId);
      const { data, error } = await query
        .order("created_at", { ascending: false })
        .limit(20);
      if (!error && Array.isArray(data)) {
        for (const item of data) {
          const ctx = asRecord(asRecord(item)?.context);
          if (typeof ctx?.brand === "string" && ctx.brand.trim()) {
            priorCallBrand = ctx.brand;
            break;
          }
        }
      }
    } catch {
      priorCallBrand = null;
    }
  }

  return finish(
    resolveVoiceCallBrand({
      config,
      direction: "inbound",
      businessNumber: args.businessNumberE164 ?? sessionBusinessNumber,
      contactTags,
      contactLeadSource,
      storedSmsBrand,
      priorCallBrand
    })
  );
}

/**
 * The brand's own booking page URL: booking_pages.brand_name matching
 * the display name or key (case-insensitive), non-primary, enabled.
 * Null when the brand has no page of its own or no origin is known.
 */
async function brandBookingUrl(
  supabase: VoiceBrandSupabase,
  args: { businessId: string; appOrigin?: string | null },
  brand: { key: string; displayName: string }
): Promise<string | null> {
  const origin = (args.appOrigin ?? "").trim().replace(/\/+$/, "");
  if (!origin) return null;
  try {
    const { data, error } = await supabase
      .from("booking_pages")
      .select("enabled, slug, token, brand_name, is_primary")
      .eq("business_id", args.businessId)
      .limit(20);
    if (error || !Array.isArray(data)) return null;
    const wanted = [brand.displayName.toLowerCase(), brand.key.toLowerCase()];
    for (const item of data) {
      const row = asRecord(item);
      if (!row || row.enabled !== true || row.is_primary === true) continue;
      const brandName =
        typeof row.brand_name === "string" ? row.brand_name.trim().toLowerCase() : "";
      if (!wanted.includes(brandName)) continue;
      const ref =
        (typeof row.slug === "string" ? row.slug.trim() : "") ||
        (typeof row.token === "string" ? row.token.trim() : "");
      return ref ? `${origin}/book/${ref}` : null;
    }
    return null;
  } catch {
    return null;
  }
}
