/**
 * Refresh one Setmore iCal feed into busy blocks, and the 15-minute sweep
 * that walks every due feed.
 *
 * A failed fetch keeps the previous blocks. An unreadable body (VEVENT tags
 * we could not place) also keeps them, so a format change cannot wipe the
 * cache. An empty calendar is a real result and replaces the old blocks.
 *
 * Setmore's feed itself can lag by an hour or more. This poll adds at most
 * 15 minutes on top of that, and only for feeds this sweep reaches (25 per
 * pass, stalest first).
 */
import { getBusinessTimezone } from "@/lib/db/businesses";
import {
  listSetmoreFeedsDue,
  markSetmoreFeedFetched,
  replaceSetmoreIcalBlocks,
  type SetmoreSettingsRow
} from "@/lib/setmore/db";
import { fetchIcsFeed, type FeedLookup } from "@/lib/setmore/feed";
import { parseIcs } from "@/lib/setmore/ics";
import { logger } from "@/lib/logger";
import type { Dispatcher } from "undici";

const SETMORE_ICAL_POLL_MS = 15 * 60 * 1000;

type FetchImpl = (input: string, init: RequestInit) => Promise<Response>;

type FeedRefreshResult =
  | { kind: "refreshed"; events: number }
  | { kind: "not_modified" }
  | { kind: "error"; detail: string };

async function zoneFor(businessId: string): Promise<string> {
  try {
    const zone = (await getBusinessTimezone(businessId)) ?? "UTC";
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return "UTC";
  }
}

export async function refreshSetmoreFeed(
  row: Pick<SetmoreSettingsRow, "business_id" | "ical_feed_url" | "ical_etag">,
  opts: { fetchImpl?: FetchImpl; lookup?: FeedLookup; dispatcher?: Dispatcher } = {}
): Promise<FeedRefreshResult> {
  const url = row.ical_feed_url?.trim() ?? "";
  if (!url) return { kind: "error", detail: "no calendar feed" };
  const fetched = await fetchIcsFeed(url, {
    etag: row.ical_etag,
    fetchImpl: opts.fetchImpl,
    lookup: opts.lookup,
    dispatcher: opts.dispatcher
  });
  if (fetched.kind === "error") return fetched;
  if (fetched.kind === "not_modified") {
    await markSetmoreFeedFetched(row.business_id, row.ical_etag);
    return { kind: "not_modified" };
  }
  const parsed = parseIcs(fetched.body, await zoneFor(row.business_id));
  if (!parsed.readable) {
    return { kind: "error", detail: "calendar feed could not be read" };
  }
  // Claim this feed before the write. The sweep always starts with the
  // stalest row, and a 60s budget. Stamping first means a slow replace
  // cannot be selected again on the next pass and starve every other tenant.
  // The replace is one transaction: a failure leaves the previous busy rows.
  // The previous etag stays until the write finishes, so a failed replace
  // is fetched again after the poll interval.
  await markSetmoreFeedFetched(row.business_id, row.ical_etag);
  await replaceSetmoreIcalBlocks(
    row.business_id,
    parsed.events
      .filter((event) => !event.cancelled)
      .map((event) => ({
        source: "ical" as const,
        externalId: event.uid,
        status: "active" as const,
        startsAt: event.startsAt,
        endsAt: event.endsAt,
        title: event.title
      }))
  );
  await markSetmoreFeedFetched(row.business_id, fetched.etag);
  return { kind: "refreshed", events: parsed.events.filter((event) => !event.cancelled).length };
}

export async function refreshDueSetmoreFeeds(
  now = new Date(),
  opts: { fetchImpl?: FetchImpl; lookup?: FeedLookup; dispatcher?: Dispatcher } = {}
): Promise<{ checked: number; refreshed: number; errors: string[] }> {
  const due = await listSetmoreFeedsDue(new Date(now.getTime() - SETMORE_ICAL_POLL_MS));
  let refreshed = 0;
  const errors: string[] = [];
  for (const row of due) {
    try {
      const result = await refreshSetmoreFeed(row, opts);
      if (result.kind === "error") errors.push(`${row.business_id}: ${result.detail}`);
      else refreshed += 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn("setmore feed refresh failed", { businessId: row.business_id, error: message });
      errors.push(`${row.business_id}: ${message}`);
    }
  }
  return { checked: due.length, refreshed, errors };
}
