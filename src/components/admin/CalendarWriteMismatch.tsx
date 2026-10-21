import { Card } from "@/components/ui/Card";
import {
  describeBookingWrite,
  type BookingWriteDescription
} from "@/lib/calendar-tools/booking-write-target";

/**
 * Admin warning when busy times are read from a different account than the
 * one that receives bookings. Fails closed: a lookup error hides the card.
 */
export async function CalendarWriteMismatch({ businessId }: { businessId: string }) {
  const view = await loadWriteView(businessId);
  if (!view?.mismatch) return null;
  const busy = view.busyReadEmail ?? "the busy-read account";
  const calendar = view.writeCalendarName ?? "the primary calendar";
  const write = view.writeAccountEmail ? `${calendar} on ${view.writeAccountEmail}` : calendar;
  return (
    <Card>
      <h2 className="text-xs font-semibold text-parchment/40 uppercase tracking-wider mb-2">
        Calendar accounts differ
      </h2>
      <p className="text-sm text-parchment/80">
        Busy times are read from {busy}. Bookings are written to {write}. Those accounts are
        different, so the owner may not see a new booking on their phone.
        {view.ownerCopy
          ? " A copy is written to the busy-read account. That copy is not a second busy check."
          : " The owner copy is turned off."}
      </p>
    </Card>
  );
}

async function loadWriteView(businessId: string): Promise<BookingWriteDescription | null> {
  try {
    return await describeBookingWrite(businessId);
  } catch {
    return null;
  }
}
