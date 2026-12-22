/**
 * CSV shaping for the analytics export (BizBlasts ExportService analog).
 * Pure, the API route handles auth/tier gating and the HTTP envelope.
 */

import { serializeCsv } from "@/lib/csv/csv";
import type { DailyUsagePoint } from "@/lib/analytics/dashboard-analytics";
import type { FlowFunnelRow } from "@/lib/analytics/flow-funnels";
import type { BookingAnalyticsOverview } from "@/lib/analytics/booking-analytics";
import type { SquareRevenueOverview } from "@/lib/analytics/square-revenue";

/**
 * Trailing note row appended when a scan cap truncated the source data, so
 * a downloaded file carries the same honesty as the dashboard footnotes.
 */
const CLIPPED_NOTE =
  "note: high volume this window - counts cover the most recent activity only";

/** Daily volume series → spreadsheet-ready CSV (oldest first, totals last). */
export function dailySeriesCsv(days: DailyUsagePoint[], clipped = false): string {
  const totals = days.reduce(
    (acc, d) => ({
      calls: acc.calls + d.calls,
      sms: acc.sms + d.sms,
      voiceMinutes: acc.voiceMinutes + d.voiceMinutes
    }),
    { calls: 0, sms: 0, voiceMinutes: 0 }
  );
  return serializeCsv([
    ["date", "calls", "texts", "voice_minutes"],
    ...days.map((d) => [d.date, d.calls, d.sms, d.voiceMinutes]),
    ["total", totals.calls, totals.sms, totals.voiceMinutes],
    ...(clipped ? [[CLIPPED_NOTE]] : [])
  ]);
}

/** Per-flow funnel rows → CSV. */
export function flowFunnelsCsv(rows: FlowFunnelRow[], clipped = false): string {
  return serializeCsv([
    ["flow", "enabled", "runs", "texts_sent", "links_clicked", "link_clicks", "goals_reached"],
    ...rows.map((r) => [
      r.flowName,
      r.enabled ? "yes" : "no",
      r.runs,
      r.textsSent,
      r.linksClicked,
      r.linkClicks,
      r.goalsReached
    ]),
    ...(clipped ? [[CLIPPED_NOTE]] : [])
  ]);
}

/** Per-link aggregate rows → CSV. */
export function smsLinksCsv(
  rows: Array<{
    shortCode: string;
    originalUrl: string;
    toE164: string | null;
    flowName: string | null;
    clickCount: number;
    firstClickedAt: string | null;
    lastClickedAt: string | null;
    createdAt: string;
  }>,
  clipped = false
): string {
  return serializeCsv([
    [
      "short_code",
      "destination_url",
      "recipient",
      "flow",
      "clicks",
      "first_click",
      "last_click",
      "sent_at"
    ],
    ...rows.map((r) => [
      r.shortCode,
      r.originalUrl,
      r.toE164 ?? "",
      r.flowName ?? "",
      r.clickCount,
      r.firstClickedAt ?? "",
      r.lastClickedAt ?? "",
      r.createdAt
    ]),
    ...(clipped ? [[CLIPPED_NOTE]] : [])
  ]);
}

/** Per-click event rows → CSV. */
export function smsLinkClicksCsv(
  rows: Array<{
    clickedAt: string;
    shortCode: string;
    originalUrl: string;
    toE164: string | null;
    flowId: string | null;
    runId: string | null;
    /** Delivery-time preview/scanner fetch, not a human tap. */
    likelyPrefetch: boolean;
  }>,
  clipped = false
): string {
  return serializeCsv([
    [
      "clicked_at",
      "short_code",
      "destination_url",
      "recipient",
      "flow_id",
      "run_id",
      "likely_prefetch"
    ],
    ...rows.map((r) => [
      r.clickedAt,
      r.shortCode,
      r.originalUrl,
      r.toE164 ?? "",
      r.flowId ?? "",
      r.runId ?? "",
      r.likelyPrefetch ? "yes" : "no"
    ]),
    ...(clipped ? [[CLIPPED_NOTE]] : [])
  ]);
}


/** Booking breakdowns (page / source / assignee / ref) to CSV. */
export function bookingsCsv(view: BookingAnalyticsOverview): string {
  const section = (name: string, rows: BookingAnalyticsOverview["byPage"]) =>
    rows.map((r) => [name, r.label, r.booked, r.attended, r.noShow, r.cancelled, r.upcoming]);
  return serializeCsv([
    ["section", "label", "booked", "attended", "no_show", "cancelled", "upcoming"],
    ...section("page", view.byPage),
    ...section("source", view.bySource),
    ...section("assignee", view.byAssignee),
    ...section("ref", view.byRef),
    ...(view.clipped ? [[CLIPPED_NOTE]] : [])
  ]);
}

/** Tracked booking-page SMS link groups to CSV. */
export function bookingLinksCsv(view: BookingAnalyticsOverview): string {
  return serializeCsv([
    ["flow_or_source", "sent", "clicks_excl_prefetch", "booked_via_link", "booked_after_text_inferred"],
    ...view.smsLinkGroups.map((r) => [r.label, r.sent, r.clicks, r.attributed, r.inferred]),
    ...(view.clipped ? [[CLIPPED_NOTE]] : [])
  ]);
}

/** Per-tag booking attribution to CSV. */
export function promoTagsCsv(view: BookingAnalyticsOverview): string {
  return serializeCsv([
    ["tag", "bookings", "attended", "cancelled", "distinct_contacts", "purchases"],
    ...view.byTag.map((r) => [
      r.tag,
      r.bookings,
      r.attended,
      r.cancelled,
      r.distinctContacts,
      r.purchases
    ]),
    ...(view.clipped ? [[CLIPPED_NOTE]] : [])
  ]);
}

/**
 * Square revenue to CSV: per-currency totals with the online / in-person
 * / deposit split, then campaign-ref and contact-tag attribution.
 * Amounts are integer cents, as stored, so a spreadsheet sums exactly.
 * A null view (no Square connection, no payments) exports headers only.
 */
export function squareRevenueCsv(view: SquareRevenueOverview | null): string {
  const header = [
    "section",
    "label",
    "currency",
    "payments",
    "gross_cents",
    "refunded_cents",
    "net_cents"
  ];
  if (!view) return serializeCsv([header]);
  const row = (
    section: string,
    label: string,
    currency: string,
    totals: { payments: number; grossCents: number; refundedCents: number; netCents: number }
  ) => [
    section,
    label,
    currency,
    totals.payments,
    totals.grossCents,
    totals.refundedCents,
    totals.netCents
  ];
  return serializeCsv([
    header,
    ...view.currencies.flatMap((totals) => [
      row("total", "All Square payments", totals.currency, totals),
      row("channel", "Online booking checkout", totals.currency, totals.online),
      row("channel", "In-person / POS", totals.currency, totals.inPerson),
      row("channel", "Deposits (online, subset)", totals.currency, totals.deposits)
    ]),
    ...view.byRef.map((r) => row("campaign_ref", r.label, r.currency, r)),
    ...view.byTag.map((r) => row("contact_tag", r.label, r.currency, r)),
    ...view.unattributed.map((r) => row("unattributed", r.label, r.currency, r)),
    ...(view.clipped ? [[CLIPPED_NOTE]] : [])
  ]);
}
