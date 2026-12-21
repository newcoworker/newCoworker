/**
 * Public booking-page attribution parameters.
 *
 * A business sharing its booking link can tag the campaign in the URL:
 * `/book/<page>?ref=spring-promo`, `?utm_campaign=spring-promo`, or
 * `?l=<short_code>` when the link rode a tracked SMS short link. The
 * sanitized ref and the resolved SMS link id stamp onto the ledger row so
 * booking analytics can group by campaign and by the text that sent them.
 *
 * Attribution is decoration, never a gate: an absent, malformed, or
 * oversized parameter sanitizes to null and the booking proceeds exactly
 * as it does today. Nothing here throws.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** Matches the booking_ref check constraint (1 to 64 chars). */
const BOOKING_REF_MAX_LENGTH = 64;

/**
 * Sanitize one attribution value: lowercase, keep only [a-z0-9._-], cap at
 * 64. Anything else (non-string, empty after cleaning) is null, which the
 * submit path treats as "no attribution", never as an error.
 */
export function sanitizeBookingRef(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "")
    .slice(0, BOOKING_REF_MAX_LENGTH);
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * The ref a visitor arrived with: `ref` wins, `utm_campaign` is the
 * fallback for links tagged by an ad platform. A present-but-invalid `ref`
 * does not mask a valid `utm_campaign`.
 */
export function bookingRefFromParams(params: {
  ref?: unknown;
  utmCampaign?: unknown;
}): string | null {
  return sanitizeBookingRef(params.ref) ?? sanitizeBookingRef(params.utmCampaign);
}

/**
 * The SMS short code a visitor arrived with (`?l=<short_code>`), trimmed
 * and length-capped. Resolution to a link row happens server-side against
 * the booking's own business; this only shapes the value.
 */
export function sanitizeBookingLinkCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.trim();
  if (cleaned.length === 0 || cleaned.length > 64) return null;
  return cleaned;
}

/**
 * Resolve an `?l=` short code to the tracked SMS link id, scoped to the
 * booking's business so one tenant's link can never attribute another
 * tenant's booking. Unknown, untracked, or cross-business codes resolve
 * null and the booking proceeds unattributed. Never throws.
 */
export async function resolveBookingLinkId(
  businessId: string,
  linkCode: string | null | undefined,
  client?: SupabaseClient
): Promise<string | null> {
  const code = sanitizeBookingLinkCode(linkCode);
  if (!code) return null;
  try {
    const db = client ?? (await createSupabaseServiceClient());
    const { data, error } = await db
      .from("sms_links")
      .select("id")
      .eq("business_id", businessId)
      .eq("short_code", code)
      .eq("tracked", true)
      .maybeSingle();
    if (error) {
      logger.warn("booking-page: attribution link lookup failed", {
        businessId,
        error: error.message
      });
      return null;
    }
    return (data as { id?: string } | null)?.id ?? null;
  } catch (err) {
    logger.warn("booking-page: attribution link lookup threw", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  }
}
