/**
 * Server-side brand scope for one voice call (per-conversation brand
 * separation, voice PR).
 *
 * The bridge resolves the call's brand at setup and persists it to
 * voice_handoff_sessions.context.brand. Voice tools run here, so they
 * read that stamp back instead of trusting anything the model sends:
 * a brand value in tool args is never consulted. When there is no
 * session row (a plain inbound receptionist call may have none) or the
 * stamp is absent, null, or no longer defined by the config, this
 * re-resolves from the same evidence the bridge used: the business
 * number on inbound, contact tags and lead source, the stored SMS
 * thread brand, and the most recent earlier call's brand. The called
 * number comes from the caller when it knows it (the tool envelope,
 * the sales-mode fetch) and otherwise from the session context: the
 * bridge stamps business_number_e164 next to the brand, and handoff
 * sessions carry the called DID as context.to_e164. A caller-supplied
 * number only counts when the call is known to be inbound (explicit
 * direction, or a session row with no outbound flag): with direction
 * unknown it may be an outbound from DID, which never picks a brand.
 *
 * Activation gate: brand handling runs only when the business has a
 * parseable brand_config with at least one brand. Inactive scope is
 * the byte-identical path every caller already had. A config read
 * failure fails closed (active, no brand) rather than leaking another
 * brand's facts through a tool; evidence read failures just remove
 * that evidence. This helper never throws: a brand lookup must not
 * break a live call's tool.
 */

import { parseBrandConfig, type BrandConfig } from "@/lib/brand-config";
import { resolveVoiceCallBrand } from "@/lib/brand-resolver";
import type { BrandIdentity } from "@/lib/brand-sections";
import {
  salesBookingMeetingsFromRows,
  salesBookingUrl,
  type SalesBookingPageRef
} from "@/lib/sales-mode/booking-link";
import { createSupabaseServiceClient } from "@/lib/supabase/server";

type Db = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** The brand scope one voice call's tools run under. */
export type CallBrandScope = {
  /** True when brand handling runs for this tenant. */
  active: boolean;
  /** Parsed config; null when inactive or the config read failed. */
  config: BrandConfig | null;
  /** Resolved brand key, or null when none resolved. */
  brandKey: string | null;
  /** Resolved brand identity (key plus display name), or null. */
  identity: BrandIdentity | null;
};

const INACTIVE: CallBrandScope = {
  active: false,
  config: null,
  brandKey: null,
  identity: null
};

/** Config read failed: active with no brand, so callers fail closed. */
const FAIL_CLOSED: CallBrandScope = {
  active: true,
  config: null,
  brandKey: null,
  identity: null
};

function identityForKey(config: BrandConfig, key: string | null): BrandIdentity | null {
  if (!key) return null;
  const brand = config.brands.find((b) => b.key === key);
  return brand ? { key: brand.key, displayName: brand.displayName } : null;
}

function scopeFor(config: BrandConfig, key: string | null): CallBrandScope {
  const identity = identityForKey(config, key);
  return {
    active: true,
    config,
    brandKey: identity ? identity.key : null,
    identity
  };
}

const E164_RE = /^\+[1-9]\d{7,14}$/;

type SessionRow = {
  context?: Record<string, unknown> | null;
  from_e164?: string | null;
};

/**
 * Resolve the brand scope for a voice call from its identifiers. All
 * identifiers are bridge-supplied envelope values, never model args.
 * `direction` and `businessNumberE164` are known to the bridge at
 * setup (the sales-mode fetch passes them); voice tools omit them and
 * the direction comes from the session row when one exists.
 */
export async function resolveCallBrandScope(
  args: {
    businessId: string;
    callControlId?: string | null;
    callerE164?: string | null;
    businessNumberE164?: string | null;
    direction?: "inbound" | "outbound" | null;
  },
  client?: Db
): Promise<CallBrandScope> {
  let db: Db;
  try {
    db = client ?? (await createSupabaseServiceClient());
  } catch {
    return FAIL_CLOSED;
  }

  let config: BrandConfig | null;
  try {
    const { data, error } = await db
      .from("businesses")
      .select("brand_config")
      .eq("id", args.businessId)
      .maybeSingle();
    if (error) return FAIL_CLOSED;
    if (!data) return INACTIVE;
    config = parseBrandConfig(
      (data as { brand_config?: unknown }).brand_config ?? null
    );
  } catch {
    return FAIL_CLOSED;
  }
  if (!config) return INACTIVE;

  // The session row carries the bridge's persisted resolution and, for
  // outbound calls, the direction and the callee. A read failure just
  // removes that evidence; re-resolution below still runs.
  let session: SessionRow | null = null;
  if (args.callControlId) {
    try {
      const { data, error } = await db
        .from("voice_handoff_sessions")
        .select("context, from_e164")
        .eq("call_control_id", args.callControlId)
        .eq("business_id", args.businessId)
        .maybeSingle();
      if (!error) session = (data as SessionRow | null) ?? null;
    } catch {
      session = null;
    }
  }
  const context =
    session?.context && typeof session.context === "object" ? session.context : null;
  const stamped = typeof context?.brand === "string" ? context.brand : null;
  const stampedScope = scopeFor(config, stamped);
  if (stampedScope.identity) return stampedScope;

  const direction =
    args.direction ?? (context?.outbound === true ? "outbound" : "inbound");
  // The called number only counts on a call known to be inbound.
  // When neither the caller nor a session row says the direction, a
  // supplied business number may be an outbound from DID (an older
  // bridge sent it on every call), so it is dropped rather than
  // treated as the number the customer dialed. A session row with
  // no outbound flag is inbound evidence on its own: outbound
  // sessions are written with outbound: true by originate.
  const directionKnown = args.direction != null || context !== null;
  const calledNumber =
    direction === "inbound" && directionKnown
      ? (args.businessNumberE164 ?? null)
      : null;
  const sessionBusinessNumber =
    [context?.business_number_e164, context?.to_e164].find(
      (v): v is string => typeof v === "string" && E164_RE.test(v)
    ) ?? null;
  const otherParty =
    (args.callerE164 && E164_RE.test(args.callerE164) ? args.callerE164 : null) ??
    (session?.from_e164 && E164_RE.test(session.from_e164) ? session.from_e164 : null);

  let contactTags: string[] | null = null;
  let contactLeadSource: string | null = null;
  const numbers: string[] = otherParty ? [otherParty] : [];
  if (otherParty) {
    try {
      const { data, error } = await db
        .from("contacts")
        .select("tags, lead_source, customer_e164, alias_e164s")
        .eq("business_id", args.businessId)
        .or(`customer_e164.eq.${otherParty},alias_e164s.cs.{${otherParty}}`)
        .maybeSingle();
      if (!error && data) {
        const row = data as {
          tags?: unknown;
          lead_source?: unknown;
          customer_e164?: unknown;
          alias_e164s?: unknown;
        };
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
      // Evidence only; the resolution below proceeds without it.
    }
  }
  const uniqueNumbers = [...new Set(numbers)];

  let storedSmsBrand: string | null = null;
  if (uniqueNumbers.length > 0) {
    try {
      const { data, error } = await db
        .from("sms_rowboat_threads")
        .select("brand, customer_e164, updated_at")
        .eq("business_id", args.businessId)
        .in("customer_e164", uniqueNumbers)
        .order("updated_at", { ascending: false })
        .limit(10);
      if (!error && Array.isArray(data)) {
        for (const row of data as Array<{ brand?: unknown }>) {
          if (typeof row.brand === "string" && row.brand.trim()) {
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
      let query = db
        .from("voice_handoff_sessions")
        .select("context, created_at")
        .eq("business_id", args.businessId)
        .in("from_e164", uniqueNumbers);
      if (args.callControlId) query = query.neq("call_control_id", args.callControlId);
      const { data, error } = await query
        .order("created_at", { ascending: false })
        .limit(20);
      if (!error && Array.isArray(data)) {
        for (const row of data as Array<{ context?: unknown }>) {
          const ctx =
            row.context && typeof row.context === "object"
              ? (row.context as Record<string, unknown>)
              : null;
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

  const key = resolveVoiceCallBrand({
    config,
    direction,
    businessNumber:
      direction === "inbound" ? (calledNumber ?? sessionBusinessNumber) : null,
    explicitBrand: stamped,
    contactTags,
    contactLeadSource,
    storedSmsBrand,
    priorCallBrand
  });
  return scopeFor(config, key);
}

/** One booking page as the link swap needs it. */
export type BrandBookingPage = SalesBookingPageRef & {
  brandName: string | null;
  isPrimary: boolean;
};

async function loadBookingPages(db: Db, businessId: string): Promise<BrandBookingPage[]> {
  try {
    const { data, error } = await db
      .from("booking_pages")
      .select("enabled, slug, token, brand_name, is_primary")
      .eq("business_id", businessId)
      .limit(20);
    if (error || !Array.isArray(data)) return [];
    return (data as Array<Record<string, unknown>>).map((row) => ({
      enabled: row.enabled === true,
      slug: typeof row.slug === "string" ? row.slug : null,
      token: typeof row.token === "string" ? row.token : null,
      brandName: typeof row.brand_name === "string" ? row.brand_name : null,
      isPrimary: row.is_primary === true
    }));
  } catch {
    return [];
  }
}

/**
 * The booking page that belongs to this brand: booking_pages.brand_name
 * matching the brand display name or key, case-insensitive. Null when
 * the brand has no page of its own or its page is the primary page
 * (the primary link already points at it).
 */
export function brandBookingPage(
  pages: BrandBookingPage[],
  identity: BrandIdentity
): BrandBookingPage | null {
  const wanted = [identity.displayName.toLowerCase(), identity.key.toLowerCase()];
  const page = pages.find(
    (p) => p.brandName !== null && wanted.includes(p.brandName.trim().toLowerCase())
  );
  if (!page || page.isPrimary) return null;
  return page;
}

function pageRef(page: SalesBookingPageRef): string | null {
  const slug = page.slug?.trim() ?? "";
  const token = page.token?.trim() ?? "";
  return slug || token || null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Rewrite primary-page booking links in `text` to the brand page,
 * preserving any meeting suffix after the page ref. Pure; the caller
 * supplies the pages. Text with no primary link, or a brand with no
 * page of its own, comes back unchanged.
 */
function swapBookingLinkInText(
  text: string,
  pages: BrandBookingPage[],
  identity: BrandIdentity
): string {
  const brandPage = brandBookingPage(pages, identity);
  if (!brandPage || !brandPage.enabled) return text;
  const brandRef = pageRef(brandPage);
  if (!brandRef) return text;
  const primary = pages.find((p) => p.isPrimary);
  if (!primary) return text;
  let out = text;
  for (const ref of [primary.slug?.trim(), primary.token?.trim()]) {
    if (!ref || ref === brandRef) continue;
    out = out.replace(
      new RegExp(`/book/${escapeRegExp(ref)}(?=/|\\s|$|[?#)"'\\]]|\\.)`, "g"),
      `/book/${brandRef}`
    );
  }
  return out;
}

/**
 * Swap a voice tool's outbound text (SMS body, scheduled text, email
 * body) from the primary booking link to the call brand's page when
 * the call resolved to a non-primary brand with its own page.
 * Inactive, unresolved, and link-free text return byte-identical
 * without a booking-pages read.
 */
export async function swapVoiceToolBookingLink(
  businessId: string,
  text: string,
  scope: CallBrandScope,
  client?: Db
): Promise<string> {
  if (!scope.active || !scope.identity || !text.includes("/book/")) return text;
  let db: Db;
  try {
    db = client ?? (await createSupabaseServiceClient());
  } catch {
    return text;
  }
  const pages = await loadBookingPages(db, businessId);
  return swapBookingLinkInText(text, pages, scope.identity);
}

/**
 * The call brand's booking page URL (with the sales-mode meeting
 * suffix rule), or null when the brand has no page of its own. Used
 * by post-call follow-ups that hand the caller a booking link.
 */
export async function brandBookingUrl(
  businessId: string,
  scope: CallBrandScope,
  client?: Db
): Promise<string | null> {
  if (!scope.active || !scope.identity) return null;
  let db: Db;
  try {
    db = client ?? (await createSupabaseServiceClient());
  } catch {
    return null;
  }
  const pages = await loadBookingPages(db, businessId);
  const page = brandBookingPage(pages, scope.identity);
  if (!page) return null;
  let meetings: ReturnType<typeof salesBookingMeetingsFromRows> = [];
  try {
    const { data, error } = await db
      .from("booking_meeting_types")
      .select("slug, enabled, hidden, sort_order, created_at")
      .eq("business_id", businessId)
      .order("sort_order", { ascending: true })
      .order("created_at", { ascending: true })
      .limit(20);
    if (!error) meetings = salesBookingMeetingsFromRows(data);
  } catch {
    meetings = [];
  }
  return salesBookingUrl(page, meetings);
}
