/**
 * Booking link clicks in owner alerts and before mark Inactive.
 *
 * KYP Ads (NCPO brief, Brian approved Dec 4, pt1418u): a lead who tapped
 * the Calendly booking link must not be tagged Inactive as a cold lead,
 * and cold lead owner alerts should list the lead's link clicks.
 *
 * Design (flow-level option, default on, mirroring options.skipIfBooked):
 * a flow that marks a lead Inactive after no reply gets the check for
 * free, no flow edit needed; a flow author opts OUT with
 * `options.checkBookingLinkBeforeInactive: false`. The check itself lives
 * here so the worker (ai-flow-worker/index.ts) and the planner tests
 * share one query shape: sms_links with tracked = true, joined to
 * sms_link_clicks, excluding likely_prefetch preview fetches, booking
 * destinations only for the Inactive decision, every tracked destination
 * for the cold alert summary.
 *
 * The booking label logic is a port of describeLinkDestination in
 * src/lib/notifications/link-click-notify.ts: the Deno worker cannot
 * import that Next.js module, so the two copies must agree on calendly /
 * cal.com / janeapp / /book/ naming a "booking link". The tests pin both
 * sides of that naming.
 *
 * Caveat, verified in supabase/functions/_shared/sms_short_links.ts:
 * when businesses.sms_shortening_enabled is false, shortenSmsBodyUrls
 * returns early and mints NO sms_links row at all, so an unshortened
 * link is recorded nowhere and this check sees nothing. A KYP backup
 * plan that turns shortening off silently disables this guard; the PR
 * description flags it.
 */

export const BOOKING_LINK_CLICK_WINDOW_DAYS = 3;
export const BOOKING_LINK_CLICK_LOOKBACK_DAYS = 30;
/** Max links read per contact per check; the click timeline is bounded. */
const MAX_LINKS_PER_CHECK = 100;
const MAX_CLICKS_PER_CHECK = 200;
/** Longest destination inlined into an alert, same cap as link-click-notify.ts. */
const MAX_DESTINATION_DISPLAY = 60;

/** Run var: the click check ran for this run (result cached in vars). */
export const BOOKING_LINK_CHECKED_VAR = "__booking_link_click_checked";
/** Run var: the owner alert was already rerouted for this run's click. */
export const BOOKING_LINK_REROUTED_VAR = "__booking_link_click_rerouted";
/** Run var: the one extra booking link text already went out this run. */
export const BOOKING_LINK_NUDGE_SENT_VAR = "__booking_link_click_nudge_sent";

export type BookingLinkClick = {
  shortCode: string;
  originalUrl: string;
  label: string;
  display: string;
  /** ISO timestamp of the human tap. */
  clickedAt: string;
};

type DbError = { message: string } | null;

export interface BookingLinkClickQuery extends PromiseLike<{
  data: unknown;
  error: DbError;
}> {
  eq(column: string, value: unknown): BookingLinkClickQuery;
  in(column: string, values: unknown[]): BookingLinkClickQuery;
  gte(column: string, value: string): BookingLinkClickQuery;
  order(column: string, opts?: { ascending?: boolean }): BookingLinkClickQuery;
  limit(n: number): BookingLinkClickQuery;
}

/** Minimal Supabase surface the click reads need, stubbed in tests. */
export interface BookingLinkClickDb {
  from(table: string): {
    select(columns: string): BookingLinkClickQuery;
  };
}

export type BookingLinkClickCheckOptions = {
  options?: { checkBookingLinkBeforeInactive?: unknown } | null;
};

/**
 * True unless the flow EXPLICITLY opts out with
 * checkBookingLinkBeforeInactive: false. Omitted, true, and any
 * non-boolean value all mean "check", the behavior every existing flow
 * already has once this ships.
 */
export function bookingLinkCheckAppliesForRun(
  def: BookingLinkClickCheckOptions | null | undefined
): boolean {
  return def?.options?.checkBookingLinkBeforeInactive !== false;
}

/**
 * Whether a destination is a booking page, the same detection the
 * link-click owner alerts use (calendly, cal.com, janeapp, /book/).
 */
export function isBookingLinkUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.replace(/^www\./, "");
  return (
    /calendly/i.test(host) ||
    /(^|\.)cal\.com$/i.test(host) ||
    /(^|\.)janeapp\.com$/i.test(host) ||
    parsed.pathname.startsWith("/book/")
  );
}

/**
 * What the lead actually opened, as a human label plus a compact address.
 * Ported from src/lib/notifications/link-click-notify.ts; keep the two in
 * agreement (the tests pin the shared cases on both sides of the port).
 */
export function describeLinkDestination(url: string): { label: string; display: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { label: "link", display: "link" };
  }

  const host = parsed.hostname.replace(/^www\./, "");
  const path = parsed.pathname === "/" ? "" : parsed.pathname;
  const full = `${host}${path}`;
  const display =
    full.length > MAX_DESTINATION_DISPLAY
      ? `${full.slice(0, MAX_DESTINATION_DISPLAY - 3)}...`
      : full || "link";

  if (/(^|\.)stripe\.com$/i.test(host) || path.startsWith("/pay/")) {
    return { label: "payment link", display };
  }
  if (isBookingLinkUrl(url)) {
    return { label: "booking link", display };
  }
  if (path.startsWith("/onboard")) {
    return { label: "signup questionnaire", display };
  }
  return { label: display, display };
}

/**
 * "booking link: calendly.com/..." for a destination we can name, and
 * just the address otherwise, so a label never repeats itself.
 */
export function linkDestinationPhrase(url: string): string {
  const { label, display } = describeLinkDestination(url);
  return label === display ? label : `${label}: ${display}`;
}

/**
 * Is this owner message the cold-lead alert (the lead went cold after the
 * full sequence), as opposed to a mid-sequence progress update? Only the
 * cold alert gets the calendar reroute text; a mid-sequence update that
 * merely mentions inactive / no reply keeps its own wording. The signals
 * are the cold sequence's own completion language: the lead "went cold",
 * a "personal touch needed" alert, the run "went through all" touches,
 * or the "marked ... Inactive" completion form. The completion form is
 * narrow on purpose: it needs the word "marked" right before the
 * pronoun and "Inactive", so a bare "inactive" or "no reply" in a
 * mid-sequence update still does not match.
 */
export function isColdLeadOwnerAlert(message: string): boolean {
  return (
    /went cold/i.test(message) ||
    /personal touch needed/i.test(message) ||
    /went through all/i.test(message) ||
    /marked\s+(?:(?:them|him|her)\s+)?inactive/i.test(message)
  );
}

/** "Nov 29, 9:04 AM MST" in the business zone; the raw ISO when unparseable. */
export function formatClickTime(iso: string, timeZone?: string | null): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZone: timeZone ?? undefined,
      timeZoneName: "short"
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function clickLine(click: BookingLinkClick, timeZone?: string | null): string {
  const when = formatClickTime(click.clickedAt, timeZone);
  return click.label === click.display
    ? `${click.display} (${when})`
    : `${click.label}: ${click.display} (${when})`;
}

/**
 * The click appendix for a cold lead owner alert. "" when there are no
 * tracked clicks, so the alert reads exactly as today.
 */
export function formatLinkClickSummary(
  clicks: readonly BookingLinkClick[],
  timeZone?: string | null
): string {
  if (clicks.length === 0) return "";
  return `Link clicks:\n${clicks.map((click) => `- ${clickLine(click, timeZone)}`).join("\n")}`;
}

/**
 * The reroute alert that replaces a cold lead / Inactive owner alert when
 * the lead tapped a booking link recently: the tap is already named in
 * the first line, so other clicks (if any) follow as an "Also tapped"
 * list instead of repeating it.
 */
export function bookingClickRerouteAlert(
  leadName: string,
  click: BookingLinkClick,
  timeZone: string | null | undefined,
  allClicks: readonly BookingLinkClick[]
): string {
  const when = formatClickTime(click.clickedAt, timeZone);
  const text =
    `${leadName} opened the calendar but didn't book ` +
    `(tapped the booking link ${when}). Not marked Inactive.`;
  const others = allClicks.filter(
    (other) => !(other.shortCode === click.shortCode && other.clickedAt === click.clickedAt)
  );
  if (others.length === 0) return text;
  return `${text}\nAlso tapped:\n${others
    .map((other) => `- ${clickLine(other, timeZone)}`)
    .join("\n")}`;
}

/** First name greeting for the one extra booking link text. */
export function bookingClickNudgeText(leadName: string, url: string): string {
  // `||`, not `??`: split() always yields at least one element, so the
  // fallback only ever fires on the empty string, which `??` would miss.
  const first = leadName.trim().split(/\s+/)[0] || "";
  const greeting = first ? `Hi ${first},` : "Hi there,";
  return (
    `${greeting} quick nudge, your booking link is still open if the ` +
    `calendar page got away from you: ${url}`
  );
}

type SmsLinkRow = {
  id: string;
  short_code: string;
  original_url: string;
};

type SmsLinkClickRow = {
  id: string;
  link_id: string;
  clicked_at: string;
  likely_prefetch: boolean;
};

function rowsAreLinks(data: unknown): data is SmsLinkRow[] {
  return Array.isArray(data);
}

function rowsAreClicks(data: unknown): data is SmsLinkClickRow[] {
  return Array.isArray(data);
}

/**
 * Tracked, human link clicks for one contact in the last `days` days,
 * newest first. A read error answers [] (fail toward today's behavior:
 * no summary, no reroute) rather than failing the run over an alert
 * appendix.
 */
export async function listRecentLinkClicks(
  db: BookingLinkClickDb,
  opts: { businessId: string; toE164: string; days?: number; now?: Date }
): Promise<BookingLinkClick[]> {
  const toE164 = opts.toE164.trim();
  if (!toE164) return [];
  const now = opts.now ?? new Date();
  const days = opts.days ?? BOOKING_LINK_CLICK_LOOKBACK_DAYS;
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
  try {
    const { data: linkData, error: linkError } = await db
      .from("sms_links")
      .select("id, short_code, original_url, to_e164")
      .eq("business_id", opts.businessId)
      .eq("to_e164", toE164)
      .eq("tracked", true)
      .order("created_at", { ascending: false })
      .limit(MAX_LINKS_PER_CHECK);
    if (linkError || !rowsAreLinks(linkData) || linkData.length === 0) return [];
    const links = new Map(linkData.map((row) => [row.id, row]));
    const { data: clickData, error: clickError } = await db
      .from("sms_link_clicks")
      .select("id, link_id, clicked_at, likely_prefetch")
      .in("link_id", [...links.keys()])
      .gte("clicked_at", cutoff)
      .order("clicked_at", { ascending: false })
      .limit(MAX_CLICKS_PER_CHECK);
    if (clickError || !rowsAreClicks(clickData)) return [];
    const out: BookingLinkClick[] = [];
    for (const clickRow of clickData) {
      if (clickRow.likely_prefetch) continue;
      const link = links.get(clickRow.link_id);
      if (!link) continue;
      const { label, display } = describeLinkDestination(link.original_url);
      out.push({
        shortCode: link.short_code,
        originalUrl: link.original_url,
        label,
        display,
        clickedAt: clickRow.clicked_at
      });
    }
    out.sort((a, b) => Date.parse(b.clickedAt) - Date.parse(a.clickedAt));
    return out;
  } catch (err) {
    console.warn(
      "booking_link_click: click read failed, continuing without it",
      err instanceof Error ? err.message : String(err)
    );
    return [];
  }
}

/**
 * The newest tracked booking link tap inside the Inactive window, or
 * null. Prefetch fetches, untracked links, and non booking destinations
 * never count.
 */
export function recentBookingClick(
  clicks: readonly BookingLinkClick[],
  now: Date = new Date(),
  days: number = BOOKING_LINK_CLICK_WINDOW_DAYS
): BookingLinkClick | null {
  const cutoffMs = now.getTime() - days * 24 * 60 * 60 * 1000;
  let newest: BookingLinkClick | null = null;
  for (const click of clicks) {
    if (!isBookingLinkUrl(click.originalUrl)) continue;
    const at = Date.parse(click.clickedAt);
    if (Number.isNaN(at) || at < cutoffMs) continue;
    if (!newest || at > Date.parse(newest.clickedAt)) newest = click;
  }
  return newest;
}

/** Convenience: one query for the Inactive decision on its own. */
export async function findRecentBookingLinkClick(
  db: BookingLinkClickDb,
  opts: { businessId: string; toE164: string; days?: number; now?: Date }
): Promise<BookingLinkClick | null> {
  const clicks = await listRecentLinkClicks(db, {
    ...opts,
    days: opts.days ?? BOOKING_LINK_CLICK_WINDOW_DAYS
  });
  return recentBookingClick(clicks, opts.now ?? new Date(), opts.days ?? BOOKING_LINK_CLICK_WINDOW_DAYS);
}
