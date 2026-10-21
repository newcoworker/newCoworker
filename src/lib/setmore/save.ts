/**
 * Owner save for the Setmore card: validate the URLs, store the row, turn
 * the built-in booking page on or off to match the toggle, and fetch a
 * new iCal feed immediately so the owner does not wait for the sweep.
 */
import { getBookingPageForBusiness, upsertBookingPage } from "@/lib/booking-page/db";
import {
  replaceSetmoreIcalBlocks,
  saveSetmoreSettings,
  type SetmoreSettingsPatch,
  type SetmoreSettingsRow
} from "@/lib/setmore/db";
import { assertPublicFeedUrl, type FeedLookup } from "@/lib/setmore/feed";
import { refreshSetmoreFeed } from "@/lib/setmore/refresh";
import { normalizeSetmoreUrl, SetmoreSettingsError } from "@/lib/setmore/urls";
import { logger } from "@/lib/logger";

type SetmoreOwnerInput = {
  bookingPageUrl?: unknown;
  disableNativeBooking?: unknown;
  icalFeedUrl?: unknown;
};

async function prepareSetmoreOwnerPatch(
  input: SetmoreOwnerInput,
  lookup?: FeedLookup
): Promise<SetmoreSettingsPatch> {
  const patch: SetmoreSettingsPatch = {};
  if (input.bookingPageUrl !== undefined) {
    patch.bookingPageUrl = normalizeSetmoreUrl(input.bookingPageUrl, {
      label: "Booking page"
    });
  }
  if (input.disableNativeBooking !== undefined) {
    if (typeof input.disableNativeBooking !== "boolean") {
      throw new SetmoreSettingsError("The built-in booking page switch must be yes or no.");
    }
    patch.disableNativeBooking = input.disableNativeBooking;
  }
  if (input.icalFeedUrl !== undefined) {
    const feed = normalizeSetmoreUrl(input.icalFeedUrl, {
      allowWebcal: true,
      label: "Calendar feed"
    });
    if (feed) {
      try {
        await assertPublicFeedUrl(feed, lookup);
      } catch (err) {
        throw new SetmoreSettingsError(
          err instanceof Error ? err.message : "Calendar feed must be a public address."
        );
      }
    }
    patch.icalFeedUrl = feed;
  }
  return patch;
}

type SetmoreSaveResult = {
  settings: SetmoreSettingsRow;
  nativePageError: string | null;
  feed:
    | { kind: "skipped" }
    | { kind: "cleared" }
    | { kind: "refreshed"; events: number }
    | { kind: "not_modified" }
    | { kind: "error"; detail: string };
};

async function applyNativePage(
  businessId: string,
  disable: boolean | undefined
): Promise<string | null> {
  if (disable === undefined) return null;
  try {
    const page = await getBookingPageForBusiness(businessId);
    if (disable) {
      if (page?.enabled) await upsertBookingPage(businessId, { enabled: false });
      return null;
    }
    if (page && page.enabled === false) await upsertBookingPage(businessId, { enabled: true });
    return null;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn("setmore native booking page update failed", { businessId, error: message });
    return message;
  }
}

export async function saveSetmoreOwnerSettings(
  businessId: string,
  input: SetmoreOwnerInput,
  opts: { lookup?: FeedLookup; fetchImpl?: (input: string, init: RequestInit) => Promise<Response> } = {}
): Promise<SetmoreSaveResult> {
  const patch = await prepareSetmoreOwnerPatch(input, opts.lookup);
  const settings = await saveSetmoreSettings(businessId, patch);
  const nativePageError = await applyNativePage(businessId, patch.disableNativeBooking);

  if (patch.icalFeedUrl === undefined) {
    return { settings, nativePageError, feed: { kind: "skipped" } };
  }
  if (!patch.icalFeedUrl) {
    await replaceSetmoreIcalBlocks(businessId, []);
    return { settings, nativePageError, feed: { kind: "cleared" } };
  }
  try {
    const refreshed = await refreshSetmoreFeed(
      {
        business_id: businessId,
        ical_feed_url: patch.icalFeedUrl,
        ical_etag: null
      },
      { lookup: opts.lookup, fetchImpl: opts.fetchImpl }
    );
    if (refreshed.kind === "error") {
      return { settings, nativePageError, feed: refreshed };
    }
    return { settings, nativePageError, feed: refreshed };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn("setmore feed save refresh failed", { businessId, error: message });
    return { settings, nativePageError, feed: { kind: "error", detail: message } };
  }
}
