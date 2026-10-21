/**
 * Link-only Setmore: the coworker texts a booking page and does not confirm.
 *
 * A connected Vagaro, Acuity, or Cal.com book stays in charge. Everyone else
 * with a saved Setmore URL gets this path, including a tenant whose other
 * calendar is Google. Clearing the URL returns them to that calendar.
 */
import { getSetmoreSettings, type SetmoreSettingsRow } from "@/lib/setmore/db";
import { logger } from "@/lib/logger";

type ToolResult = {
  ok: boolean;
  detail?: string;
  data?: unknown;
  message?: string;
};

type SetmoreLinkMode = { url: string };

export function setmoreSettingsActive(
  row: Pick<SetmoreSettingsRow, "booking_page_url" | "ical_feed_url" | "last_webhook_at"> | null
): boolean {
  if (!row) return false;
  if ((row.booking_page_url ?? "").trim().length > 0) return true;
  if ((row.ical_feed_url ?? "").trim().length > 0) return true;
  return row.last_webhook_at !== null && row.last_webhook_at !== undefined && row.last_webhook_at !== "";
}

export async function readSetmoreLinkMode(businessId: string): Promise<SetmoreLinkMode | null> {
  try {
    const row = await getSetmoreSettings(businessId);
    const url = row?.booking_page_url?.trim() ?? "";
    return url.length > 0 ? { url } : null;
  } catch (err) {
    logger.warn("setmore link mode unavailable", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  }
}

export async function nativeBookingSuppressed(businessId: string): Promise<boolean> {
  try {
    const row = await getSetmoreSettings(businessId);
    return row?.disable_native_booking === true;
  } catch (err) {
    logger.warn("setmore native-booking flag unavailable", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}

const LINK_MESSAGE =
  "The appointment is NOT booked. Text bookingLink to the customer and tell them to finish on Setmore. Never describe it as confirmed.";

export function setmoreLinkFindResult(url: string): ToolResult {
  return {
    ok: true,
    detail: "setmore_link_only",
    message:
      "This business books on Setmore. Text bookingLink with the texting tool. Do not offer times as if they were held. " +
      LINK_MESSAGE,
    data: { provider: "setmore", bookingLink: url, slots: [] }
  };
}

export function setmoreLinkBookResult(url: string): ToolResult {
  return {
    ok: true,
    detail: "booking_link_created",
    message: LINK_MESSAGE,
    data: {
      eventId: null,
      htmlLink: url,
      provider: "setmore",
      calendar: "setmore",
      bookingLink: url
    }
  };
}

export function setmoreLinkChangeResult(url: string, verb: "move" | "cancel"): ToolResult {
  const message =
    verb === "move"
      ? "This appointment is on Setmore. Text bookingLink so the customer can move it there. Do not say you moved it."
      : "This appointment is on Setmore. Text bookingLink so the customer can cancel it there. Do not say you canceled it.";
  return {
    ok: true,
    detail: "setmore_link_only",
    message,
    data: { provider: "setmore", bookingLink: url, changed: false }
  };
}
