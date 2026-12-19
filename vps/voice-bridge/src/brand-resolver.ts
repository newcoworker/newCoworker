/**
 * Brand resolver, voice-bridge mirror.
 *
 * The voice bridge is built standalone (its Dockerfile copies only its
 * own src), so it cannot import from src/lib. This module mirrors
 * src/lib/brand-resolver.ts the same way contact-context.ts mirrors the shared contact
 * timeline: the behavior must stay identical, and
 * tests/brand-voice-lockstep.test.ts pins the two implementations
 * against each other on a shared fixture matrix. Change one, change
 * both (and the Deno edge mirror under supabase/functions/_shared).
 */

import type { BrandConfig } from "./brand-config.js";

export type BrandResolverInput = {
  /** Parsed per-business brand config (null = single-brand tenant). */
  config: BrandConfig | null;
  /** The contact's tags (`contacts.tags`), if the caller has them. */
  contactTags?: string[] | null;
  /** The contact's lead source (`contacts.lead_source`), if known. */
  contactLeadSource?: string | null;
  /** Meta page_id on the lead event / conversation, if any. */
  pageId?: string | null;
  /** Meta page_id of the flow that started the conversation, if known. */
  flowPageId?: string | null;
  /** The business number the message arrived on (E.164), if known. */
  inboundNumber?: string | null;
  /** Brand already stored on the conversation/thread row, if any. */
  storedBrand?: string | null;
};

function normalize(value: string): string {
  return value.trim().toLowerCase();
}

function digitsOnly(value: string): string {
  return value.replace(/\D/g, "");
}

/**
 * Digit-normalized number for DID matching: formatting is stripped
 * and a NANP country code is dropped, so "+1 (555) 000-1001",
 * "15550001001", and "5550001001" are the same number. Other country
 * codes stay, so an international number never collapses onto a
 * domestic one.
 */
function normalizeNumberDigits(value: string): string {
  const digits = digitsOnly(value);
  return digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
}

/**
 * Resolve the conversation's brand key, or null for the primary brand.
 * Pure and total: never throws on malformed input, unknown values just
 * do not match.
 */
export function resolveConversationBrand(input: BrandResolverInput): string | null {
  const config = input.config;
  if (!config || config.brands.length === 0) return null;
  const byKey = new Map(config.brands.map((b) => [normalize(b.key), b.key]));
  const byDisplayName = new Map(
    config.brands.map((b) => [normalize(b.displayName), b.key])
  );

  const tags = (input.contactTags ?? []).filter(
    (t): t is string => typeof t === "string" && t.trim().length > 0
  );
  // 1a. Exact contact-tag mapping.
  for (const tag of tags) {
    const wanted = normalize(tag);
    for (const brand of config.brands) {
      const mapped = brand.tagMapping?.[wanted];
      if (mapped && byKey.has(normalize(mapped))) return byKey.get(normalize(mapped))!;
    }
  }
  // 1b. Contact-tag prefix mapping.
  for (const tag of tags) {
    const wanted = normalize(tag);
    for (const brand of config.brands) {
      for (const [prefix, mapped] of Object.entries(brand.tagPrefixes ?? {})) {
        if (wanted.startsWith(normalize(prefix)) && byKey.has(normalize(mapped))) {
          return byKey.get(normalize(mapped))!;
        }
      }
    }
  }

  // 2. Meta page_id on the lead event / conversation.
  const pageId = typeof input.pageId === "string" ? input.pageId.trim() : "";
  if (pageId) {
    for (const brand of config.brands) {
      if ((brand.pageIds ?? []).some((p) => p.trim() === pageId)) return brand.key;
    }
  }

  // 3. Meta page_id of the flow that started the conversation.
  const flowPageId = typeof input.flowPageId === "string" ? input.flowPageId.trim() : "";
  if (flowPageId) {
    for (const brand of config.brands) {
      if ((brand.pageIds ?? []).some((p) => p.trim() === flowPageId)) return brand.key;
    }
  }

  // 4. Lead source, matched against a brand key or display name.
  const leadSource = typeof input.contactLeadSource === "string" ? normalize(input.contactLeadSource) : "";
  if (leadSource) {
    if (byKey.has(leadSource)) return byKey.get(leadSource)!;
    if (byDisplayName.has(leadSource)) return byDisplayName.get(leadSource)!;
  }

  // 5. Inbound number, matched against a brand's configured numbers.
  const inbound =
    typeof input.inboundNumber === "string" ? normalizeNumberDigits(input.inboundNumber) : "";
  if (inbound) {
    for (const brand of config.brands) {
      if ((brand.numbers ?? []).some((n) => normalizeNumberDigits(n) === inbound)) {
        return brand.key;
      }
    }
  }

  // 6. Stored brand, only when the config still defines it.
  const stored = typeof input.storedBrand === "string" ? normalize(input.storedBrand) : "";
  if (stored && byKey.has(stored)) return byKey.get(stored)!;

  // 7. Primary brand only.
  return null;
}

/** Evidence for one voice call's brand resolution. */
export type VoiceCallBrandInput = {
  /** Parsed per-business brand config (null = brand handling inactive). */
  config: BrandConfig | null;
  /** Who placed the call. The DID only identifies a brand on inbound. */
  direction: "inbound" | "outbound";
  /**
   * The business number for this call (the signed stream to_e164): the
   * called DID on inbound, the tenant DID originate dialed from on
   * outbound. Only consulted on inbound, because outbound originate
   * always uses the oldest route, so the DID says nothing there.
   */
  businessNumber?: string | null;
  /**
   * Brand stamped on the session by whoever placed the call
   * (voice_handoff_sessions.context.brand). Outbound only: on inbound
   * the called DID is the stronger signal.
   */
  explicitBrand?: string | null;
  /** The other party's contact tags, if known. */
  contactTags?: string[] | null;
  /** The other party's lead source, if known. */
  contactLeadSource?: string | null;
  /** Brand stored on the SMS thread for the other party, if any. */
  storedSmsBrand?: string | null;
  /** Brand of the most recent earlier call with the other party, if any. */
  priorCallBrand?: string | null;
};

/**
 * Resolve one voice call's brand key, or null when no evidence names a
 * brand the config defines (the caller then fails closed on an active
 * tenant). Pure and total, like resolveConversationBrand, whose logic
 * this reuses for every step instead of copying it.
 *
 * Precedence:
 *   inbound:  called DID, then contact tags / lead source, then the
 *             stored SMS brand, then the prior call's brand.
 *   outbound: explicit session brand, then contact tags / lead source,
 *             then the stored SMS brand, then the prior call's brand.
 *             The from DID is never consulted outbound.
 *
 * An unknown value at any step falls through to the next step instead
 * of returning a brand the config does not define.
 */
export function resolveVoiceCallBrand(input: VoiceCallBrandInput): string | null {
  const config = input.config;
  if (!config || config.brands.length === 0) return null;
  if (input.direction === "inbound") {
    const byDid = resolveConversationBrand({
      config,
      inboundNumber: input.businessNumber ?? null
    });
    if (byDid) return byDid;
  } else {
    const explicit = resolveConversationBrand({
      config,
      storedBrand: input.explicitBrand ?? null
    });
    if (explicit) return explicit;
  }
  const byContact = resolveConversationBrand({
    config,
    contactTags: input.contactTags ?? null,
    contactLeadSource: input.contactLeadSource ?? null,
    storedBrand: input.storedSmsBrand ?? null
  });
  if (byContact) return byContact;
  return resolveConversationBrand({
    config,
    storedBrand: input.priorCallBrand ?? null
  });
}
