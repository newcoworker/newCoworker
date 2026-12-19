/**
 * Per-call brand resolution for the voice bridge (per-conversation
 * brand separation, voice PR).
 *
 * The bridge resolves the call's brand once at setup, before the
 * vault is loaded and the greeting is framed, and persists it to
 * voice_handoff_sessions.context.brand so the app-side voice tools
 * and post-call surfaces read the same attribution instead of
 * re-deriving it. Evidence and precedence live in the pure
 * resolveVoiceCallBrand mirror (brand-resolver.ts); this module is
 * the database half: contact tags and lead source (alias-aware), the
 * stored SMS thread brand, and the most recent earlier call's brand.
 *
 * Activation gate: brand handling runs only when the business row's
 * brand_config parses to at least one brand. Inactive returns without
 * a single extra query or write, so single-brand tenants keep
 * byte-identical prompts, greetings, and summaries. Every read
 * failure just removes that evidence and the call still connects;
 * resolution never throws into call setup.
 */

import { parseBrandConfig, type BrandConfig } from "./brand-config.js";
import { resolveVoiceCallBrand } from "./brand-resolver.js";
import type { BrandIdentity } from "./brand-sections.js";

// Minimal structural client, mirroring contact-context.ts.
type AnyClient = any;

export type VoiceBrandState = {
  /** True when brand handling runs for this tenant. */
  active: boolean;
  /** Parsed config; null when inactive. */
  config: BrandConfig | null;
  /** Resolved brand key, or null when none resolved. */
  brandKey: string | null;
  /** Resolved brand identity (key plus display name), or null. */
  identity: BrandIdentity | null;
};

const INACTIVE: VoiceBrandState = {
  active: false,
  config: null,
  brandKey: null,
  identity: null
};

const E164_RE = /^\+[1-9]\d{7,14}$/;

/**
 * The name this call speaks and frames as the business: the resolved
 * brand's display name for a customer call on an active tenant, the
 * business name otherwise. Staff callers manage every brand, so they
 * always hear the business name (and get the unfiltered vault).
 */
export function spokenBusinessNameForCall(args: {
  businessName: string;
  state: VoiceBrandState;
  isStaff: boolean;
}): string {
  if (args.isStaff || !args.state.active || !args.state.identity) {
    return args.businessName;
  }
  return args.state.identity.displayName;
}

export async function resolveVoiceBrandForCall(
  supabase: AnyClient,
  args: {
    businessId: string;
    callControlId: string;
    direction: "inbound" | "outbound";
    /** The business number (signed stream to_e164) for this call. */
    businessNumberE164: string;
    /** The other party: caller on inbound, callee on outbound. */
    otherPartyE164: string;
    /** Brand stamped on the session by whoever placed the call. */
    explicitBrand?: string | null;
    /** Raw businesses.brand_config from the boot business read. */
    brandConfigRaw: unknown;
  }
): Promise<VoiceBrandState> {
  const config = parseBrandConfig(args.brandConfigRaw ?? null);
  if (!config) return INACTIVE;

  const otherParty = E164_RE.test(args.otherPartyE164) ? args.otherPartyE164 : null;
  let contactTags: string[] | null = null;
  let contactLeadSource: string | null = null;
  const numbers: string[] = otherParty ? [otherParty] : [];
  if (otherParty) {
    try {
      const { data, error } = await supabase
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
    } catch (err) {
      console.warn("voice-bridge: brand contact lookup failed (non-fatal)", err);
    }
  }
  const uniqueNumbers = [...new Set(numbers)];

  const loadStoredSmsBrand = async (): Promise<string | null> => {
    if (uniqueNumbers.length === 0) return null;
    try {
      const { data, error } = await supabase
        .from("sms_rowboat_threads")
        .select("brand, customer_e164, updated_at")
        .eq("business_id", args.businessId)
        .in("customer_e164", uniqueNumbers)
        .order("updated_at", { ascending: false })
        .limit(10);
      if (!error && Array.isArray(data)) {
        for (const row of data as Array<{ brand?: unknown }>) {
          if (typeof row.brand === "string" && row.brand.trim()) return row.brand;
        }
      }
    } catch (err) {
      console.warn("voice-bridge: brand SMS thread lookup failed (non-fatal)", err);
    }
    return null;
  };

  const loadPriorCallBrand = async (): Promise<string | null> => {
    if (uniqueNumbers.length === 0) return null;
    try {
      const { data, error } = await supabase
        .from("voice_handoff_sessions")
        .select("context, created_at")
        .eq("business_id", args.businessId)
        .in("from_e164", uniqueNumbers)
        .neq("call_control_id", args.callControlId)
        .order("created_at", { ascending: false })
        .limit(20);
      if (!error && Array.isArray(data)) {
        for (const row of data as Array<{ context?: unknown }>) {
          const ctx =
            row.context && typeof row.context === "object"
              ? (row.context as Record<string, unknown>)
              : null;
          if (typeof ctx?.brand === "string" && ctx.brand.trim()) return ctx.brand;
        }
      }
    } catch (err) {
      console.warn("voice-bridge: brand prior call lookup failed (non-fatal)", err);
    }
    return null;
  };

  const [storedSmsBrand, priorCallBrand] = await Promise.all([
    loadStoredSmsBrand(),
    loadPriorCallBrand()
  ]);

  const brandKey = resolveVoiceCallBrand({
    config,
    direction: args.direction,
    businessNumber: args.businessNumberE164,
    explicitBrand: args.explicitBrand ?? null,
    contactTags,
    contactLeadSource,
    storedSmsBrand,
    priorCallBrand
  });
  const brand = brandKey ? config.brands.find((b) => b.key === brandKey) : undefined;
  const identity = brand ? { key: brand.key, displayName: brand.displayName } : null;

  // Persist for the voice tools and post-call surfaces. The called
  // number rides along even when no brand resolved, so an unstamped
  // session re-resolves with the called-number-wins rule instead of
  // falling back to contact evidence alone. Inbound only: on
  // outbound the business number is the from DID originate dialed
  // from, and stamping it would let a later re-resolution treat it
  // as the called number. The merge RPC
  // keeps every other context key and serializes against concurrent
  // stamps; when no session row exists it updates nothing and the
  // tools re-resolve from evidence instead. Best-effort: a failed
  // stamp never blocks the call.
  try {
    const { error } = await supabase.rpc("voice_session_context_merge", {
      p_call_control_id: args.callControlId,
      p_patch: {
        brand: identity ? identity.key : null,
        business_number_e164:
          args.direction === "inbound" && E164_RE.test(args.businessNumberE164)
            ? args.businessNumberE164
            : null
      }
    });
    if (error) {
      console.warn("voice-bridge: brand stamp failed (non-fatal)", error);
    }
  } catch (err) {
    console.warn("voice-bridge: brand stamp threw (non-fatal)", err);
  }

  return { active: true, config, brandKey: identity ? identity.key : null, identity };
}
