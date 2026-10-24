/**
 * How far ahead this business lets people book: Bookings "Book up to".
 * The outreach guard and the event-search tool both use it, so a lead
 * booked inside the window the page offers is visible to both.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";
import {
  BOOKING_HORIZON_FALLBACK_DAYS,
  normalizeBookingHorizonDays
} from "@/lib/calendar-tools/calendar-access";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export async function readBookingSearchHorizonDays(
  businessId: string,
  client?: SupabaseClient
): Promise<number> {
  try {
    const db = client ?? (await createSupabaseServiceClient());
    const { data, error } = await db
      .from("booking_pages")
      .select("max_advance_days")
      .eq("business_id", businessId)
      .eq("is_primary", true)
      .maybeSingle();
    if (error || data == null) return BOOKING_HORIZON_FALLBACK_DAYS;
    return normalizeBookingHorizonDays(
      (data as { max_advance_days?: unknown }).max_advance_days
    );
  } catch (err) {
    logger.warn("booking search horizon: page read failed, using 14 days", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return BOOKING_HORIZON_FALLBACK_DAYS;
  }
}
