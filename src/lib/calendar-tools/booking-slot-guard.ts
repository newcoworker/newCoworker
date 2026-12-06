/**
 * One gate in front of every customer booking write.
 *
 * Voice, SMS, website chat, and Messenger all pass the same event log.
 * The default is log-only: a mismatch is recorded as would_refuse and the
 * booking still proceeds. Enforcement is per tenant, turned on later in
 * admin_platform_settings under booking_slot_guard.
 */

import { getAdminPlatformSetting } from "@/lib/admin/platform-settings";
import { logger } from "@/lib/logger";
import {
  decideBookedSlot,
  decideVoiceBookingSlot,
  type SlotBookDecision,
  type SlotChoiceData,
  type SlotReplayEvent
} from "@/lib/calendar-tools/booking-slot-choice";

const BOOKING_SLOT_GUARD_SETTINGS_KEY = "booking_slot_guard";

export type BookingSlotGuardInput = {
  events: SlotReplayEvent[];
  /** Voice sends a log on every book. An empty offer list is a refusal there. */
  refuseWithoutOffers?: boolean;
  slotId?: string | null;
  startIso: string;
  endIso: string;
  now?: Date;
};

export type BookingSlotGuardResult =
  | { book: true; startIso: string; endIso: string }
  | {
      book: false;
      result: {
        ok: false;
        detail: "slot_not_confirmed";
        message: string;
        data: SlotChoiceData;
      };
    };

/** True only when this tenant is explicitly enrolled. Missing or log stays log-only. */
function bookingSlotGuardEnforces(raw: unknown, businessId: string): boolean {
  if (!raw || typeof raw !== "object") return false;
  const value = raw as { mode?: unknown; all_businesses?: unknown; business_ids?: unknown };
  if (value.mode !== "enforce") return false;
  if (value.all_businesses === true) return true;
  if (!Array.isArray(value.business_ids)) return false;
  return value.business_ids.some((id) => id === businessId);
}

function refusal(decision: Extract<SlotBookDecision, { allow: false }>): BookingSlotGuardResult {
  return {
    book: false,
    result: {
      ok: false,
      detail: "slot_not_confirmed",
      message: decision.message,
      data: decision.data
    }
  };
}

export async function enforceBookingSlot(
  businessId: string,
  input: BookingSlotGuardInput,
  deps?: { readSetting?: (key: string) => Promise<unknown> }
): Promise<BookingSlotGuardResult> {
  const decision = (input.refuseWithoutOffers ? decideVoiceBookingSlot : decideBookedSlot)(
    input.events,
    { slotId: input.slotId, startIso: input.startIso },
    input.now
  );
  if (decision.allow && decision.reason === "confirmed") {
    return { book: true, startIso: decision.slot.startIso, endIso: decision.slot.endIso };
  }
  if (decision.allow) {
    return { book: true, startIso: input.startIso, endIso: input.endIso };
  }
  let enforce = false;
  try {
    const read = deps?.readSetting ?? ((key: string) => getAdminPlatformSetting(key));
    enforce = bookingSlotGuardEnforces(await read(BOOKING_SLOT_GUARD_SETTINGS_KEY), businessId);
  } catch (err) {
    logger.warn("booking-slot-guard: settings unread, staying log-only", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
  logger.info("booking_slot_guard", {
    outcome: enforce ? "refused" : "would_refuse",
    businessId,
    requestedStartIso: input.startIso,
    confirmedStartIso: decision.data.confirmedStartIso
  });
  if (!enforce) return { book: true, startIso: input.startIso, endIso: input.endIso };
  return refusal(decision);
}
