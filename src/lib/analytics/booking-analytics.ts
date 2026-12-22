/**
 * Booking analytics over the calendar_booking_dedupe ledger.
 *
 * Population: confirmed bookings (event_id not null) whose START falls in
 * the trailing 30-day window or the next 30 days, cancelled rows included.
 * That one population feeds all three cards so they can never disagree:
 *   C1 outcomes: booked (incl. cancelled), upcoming, attended / no-show /
 *      not marked among past starts, cancelled + rate, new vs returning
 *      attendees, and the rebooking numerator/denominator.
 *   C2 breakdowns: per booking page, per source bucket, per assignee, and
 *      per campaign ref, each with booked / attended / no-show / cancelled
 *      / upcoming.
 *   C3 attribution: per contact tag (bookings, attended, cancelled,
 *      distinct contacts, purchases) and tracked SMS links that point at a
 *      /book/ page, grouped by flow or source, with sent, non-prefetch
 *      clicks, directly attributed bookings (?l= stamp), and inferred
 *      bookings (the link recipient booked within 30 days of the text).
 *
 * Contacts are residency-moved, so the tag match routes through the
 * residency layer like lead-sources. The ledger, booking pages, team
 * roster, Square payments, and SMS links are central.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  ANALYTICS_WINDOW_DAYS,
  analyticsWindowStart
} from "@/lib/analytics/dashboard-analytics";
import { isVpsReadMode, readMovedRows } from "@/lib/residency/read";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

const BOOKING_ANALYTICS_SCAN_LIMIT = 5000;
// PostgREST puts .in() lists in the query string, so thousands of ids in
// one call can fail with 414 for busy tenants. Chunk id lists.
const IN_LIST_CHUNK = 200;
const BOOKING_TAG_LIMIT = 15;
const DAY_MS = 86_400_000;

type BookingAnalyticsRow = {
  id: string;
  attendee_key: string;
  attendee_email: string | null;
  start_at: string;
  created_at: string;
  event_id: string | null;
  attendance_status: string | null;
  cancelled_at: string | null;
  cancelled_source: string | null;
  booking_source: string | null;
  booking_page_id: string | null;
  assignee_member_id: string | null;
  booking_ref: string | null;
  booking_link_id: string | null;
  payment_status: string | null;
};

export type BookingContactRow = {
  customer_e164: string;
  alias_e164s: string[] | null;
  email: string | null;
  tags: string[] | null;
};

type BookingSmsLinkRow = {
  id: string;
  original_url: string;
  to_e164: string | null;
  source: string;
  flow_id: string | null;
  created_at: string;
};

export type BookingBreakdownRow = {
  label: string;
  booked: number;
  attended: number;
  noShow: number;
  cancelled: number;
  upcoming: number;
};

type BookingTagRow = {
  tag: string;
  bookings: number;
  attended: number;
  cancelled: number;
  distinctContacts: number;
  purchases: number;
};

type BookingSmsLinkGroupRow = {
  label: string;
  sent: number;
  clicks: number;
  attributed: number;
  inferred: number;
};

export type BookingAnalyticsOverview = {
  windowDays: number;
  clipped: boolean;
  /** Confirmed bookings starting in the window, cancelled included. */
  booked: number;
  /** Live bookings starting in the next 30 days. */
  upcoming: number;
  attended: number;
  noShow: number;
  /** Past live bookings with no attendance mark. */
  notMarked: number;
  cancelled: number;
  /** Cancelled / booked, null when nothing was booked. */
  cancellationRate: number | null;
  /** True when past bookings exist and every one is unmarked. */
  attendanceAllUnmarked: boolean;
  newAttendees: number;
  returningAttendees: number;
  /** Attendees with 2+ live bookings in the population. */
  rebookingNumerator: number;
  /** Distinct attendees with 1+ live booking in the population. */
  rebookingDenominator: number;
  byPage: BookingBreakdownRow[];
  bySource: BookingBreakdownRow[];
  byAssignee: BookingBreakdownRow[];
  byRef: BookingBreakdownRow[];
  byTag: BookingTagRow[];
  smsLinkGroups: BookingSmsLinkGroupRow[];
};

const SOURCE_LABELS: Record<string, string> = {
  booking_page: "Booking page",
  dashboard: "Dashboard"
};

function isCancelled(row: BookingAnalyticsRow): boolean {
  return row.cancelled_at !== null;
}

function breakdown(
  rows: BookingAnalyticsRow[],
  nowMs: number,
  labelOf: (row: BookingAnalyticsRow) => string | null
): BookingBreakdownRow[] {
  const buckets = new Map<string, BookingBreakdownRow>();
  for (const row of rows) {
    const label = labelOf(row);
    if (label === null) continue;
    // Match the overview's accounting: booked/cancelled count starts up to
    // now, upcoming counts future live starts, and a future-cancelled row
    // counts nowhere (and must not create an all-zero bucket).
    const isFuture = Date.parse(row.start_at) > nowMs;
    if (isFuture && isCancelled(row)) continue;
    const bucket = buckets.get(label) ?? {
      label,
      booked: 0,
      attended: 0,
      noShow: 0,
      cancelled: 0,
      upcoming: 0
    };
    if (isFuture) bucket.upcoming += 1;
    else {
      bucket.booked += 1;
      if (isCancelled(row)) bucket.cancelled += 1;
      else if (row.attendance_status === "attended") bucket.attended += 1;
      else if (row.attendance_status === "no_show") bucket.noShow += 1;
    }
    buckets.set(label, bucket);
  }
  return [...buckets.values()].sort(
    (a, b) => b.booked - a.booked || a.label.localeCompare(b.label)
  );
}

/** Phone from a `phone:` attendee key, else null. */
export function bookingAttendeePhone(row: Pick<BookingAnalyticsRow, "attendee_key">): string | null {
  return row.attendee_key.startsWith("phone:")
    ? row.attendee_key.slice("phone:".length)
    : null;
}

/** Email from the stamp or an `email:` attendee key, lowercased. */
export function bookingAttendeeEmail(
  row: Pick<BookingAnalyticsRow, "attendee_key" | "attendee_email">
): string | null {
  const stamped = row.attendee_email?.trim().toLowerCase();
  if (stamped) return stamped;
  return row.attendee_key.startsWith("email:")
    ? row.attendee_key.slice("email:".length).toLowerCase()
    : null;
}

type BookingAnalyticsInputs = {
  rows: BookingAnalyticsRow[];
  /** Attendee keys with a live booking before the window. */
  priorAttendeeKeys: ReadonlySet<string>;
  pageLabels: ReadonlyMap<string, string>;
  assigneeNames: ReadonlyMap<string, string>;
  contacts: BookingContactRow[];
  /** Event ids with a booked Square payment. */
  squareBookedEventIds: ReadonlySet<string>;
  smsLinks: BookingSmsLinkRow[];
  /** Non-prefetch click counts by link id. */
  smsLinkClicks: ReadonlyMap<string, number>;
  flowNames: ReadonlyMap<string, string>;
  now: Date;
  windowDays: number;
  clipped: boolean;
};

/** Pure: fold the scanned rows into the three cards' numbers. */
export function buildBookingAnalytics(
  input: BookingAnalyticsInputs
): BookingAnalyticsOverview {
  const nowMs = input.now.getTime();
  const windowStartMs = analyticsWindowStart(input.now, input.windowDays).getTime();
  const horizonMs = nowMs + input.windowDays * DAY_MS;
  // Confirmed only, start inside [windowStart, horizon]. The fetcher
  // already scopes this; the pure builder re-checks so a stray row in a
  // test or a future caller cannot skew the cards.
  const rows = input.rows.filter((row) => {
    if (!row.event_id) return false;
    const startMs = Date.parse(row.start_at);
    return Number.isFinite(startMs) && startMs >= windowStartMs && startMs < horizonMs;
  });
  const inWindow = rows.filter((r) => Date.parse(r.start_at) <= nowMs);
  const live = rows.filter((r) => !isCancelled(r));
  const pastLive = live.filter((r) => Date.parse(r.start_at) <= nowMs);

  const attended = pastLive.filter((r) => r.attendance_status === "attended").length;
  const noShow = pastLive.filter((r) => r.attendance_status === "no_show").length;
  const notMarked = pastLive.filter(
    (r) => r.attendance_status !== "attended" && r.attendance_status !== "no_show"
  ).length;
  const cancelled = inWindow.filter(isCancelled).length;

  // New vs returning counts distinct attendees with a live booking in the
  // window; returning means a live booking before the window too.
  const attendeeLiveCounts = new Map<string, number>();
  for (const row of live) {
    attendeeLiveCounts.set(row.attendee_key, (attendeeLiveCounts.get(row.attendee_key) ?? 0) + 1);
  }
  let newAttendees = 0;
  let returningAttendees = 0;
  let rebookingNumerator = 0;
  for (const [key, count] of attendeeLiveCounts) {
    if (input.priorAttendeeKeys.has(key)) returningAttendees += 1;
    else newAttendees += 1;
    if (count >= 2) rebookingNumerator += 1;
  }

  const byPage = breakdown(rows, nowMs, (row) =>
    row.booking_page_id
      ? (input.pageLabels.get(row.booking_page_id) ?? "Booking page")
      : null
  );
  const bySource = breakdown(rows, nowMs, (row) =>
    row.booking_source
      ? (SOURCE_LABELS[row.booking_source] ?? row.booking_source)
      : "Assistant / external"
  );
  const byAssignee = breakdown(rows, nowMs, (row) =>
    row.assignee_member_id
      ? (input.assigneeNames.get(row.assignee_member_id) ?? "Former teammate")
      : "Unassigned"
  );
  const byRef = breakdown(rows, nowMs, (row) => row.booking_ref);

  // Contact match: phone primary or alias first, then email. One contact
  // per booking; its tags each take the booking once.
  const contactByPhone = new Map<string, BookingContactRow>();
  const contactByEmail = new Map<string, BookingContactRow>();
  for (const contact of input.contacts) {
    contactByPhone.set(contact.customer_e164, contact);
    for (const alias of contact.alias_e164s ?? []) contactByPhone.set(alias, contact);
    const email = contact.email?.trim().toLowerCase();
    if (email) contactByEmail.set(email, contact);
  }
  type TagBucket = BookingTagRow & { contacts: Set<string> };
  const tagBuckets = new Map<string, TagBucket>();
  for (const row of rows) {
    const phone = bookingAttendeePhone(row);
    const email = bookingAttendeeEmail(row);
    const contact =
      (phone ? contactByPhone.get(phone) : undefined) ??
      (email ? contactByEmail.get(email) : undefined);
    if (!contact) continue;
    const rowTags = new Map<string, string>();
    for (const raw of Array.isArray(contact.tags) ? contact.tags : []) {
      const tag = raw.trim();
      if (tag && !rowTags.has(tag.toLowerCase())) rowTags.set(tag.toLowerCase(), tag);
    }
    const purchased =
      row.payment_status === "paid" ||
      (row.event_id !== null && input.squareBookedEventIds.has(row.event_id));
    for (const tag of rowTags.values()) {
      const bucket = tagBuckets.get(tag.toLowerCase()) ?? {
        tag,
        bookings: 0,
        attended: 0,
        cancelled: 0,
        distinctContacts: 0,
        purchases: 0,
        contacts: new Set<string>()
      };
      bucket.bookings += 1;
      if (isCancelled(row)) bucket.cancelled += 1;
      else if (row.attendance_status === "attended") bucket.attended += 1;
      if (purchased) bucket.purchases += 1;
      bucket.contacts.add(contact.customer_e164);
      tagBuckets.set(tag.toLowerCase(), bucket);
    }
  }
  const byTag = [...tagBuckets.values()]
    .map(({ contacts, ...rest }) => ({ ...rest, distinctContacts: contacts.size }))
    .sort((a, b) => b.bookings - a.bookings || a.tag.localeCompare(b.tag))
    .slice(0, BOOKING_TAG_LIMIT);

  // Tracked SMS links pointing at a booking page, grouped by flow (named)
  // or send source. Sent counts links created in the window; attributed
  // and inferred bookings can credit a link sent up to 30 days before the
  // booking, which is why the fetcher scans that far back.
  const bookLinks = input.smsLinks.filter((link) => link.original_url.includes("/book/"));
  const groupLabel = (link: BookingSmsLinkRow): string =>
    link.flow_id
      ? (input.flowNames.get(link.flow_id) ?? "AI flow")
      : link.source === "ai_flow"
        ? "AI flow"
        : link.source;
  const linkGroups = new Map<string, BookingSmsLinkGroupRow>();
  const groupOf = (link: BookingSmsLinkRow): BookingSmsLinkGroupRow => {
    const label = groupLabel(link);
    const group = linkGroups.get(label) ?? {
      label,
      sent: 0,
      clicks: 0,
      attributed: 0,
      inferred: 0
    };
    linkGroups.set(label, group);
    return group;
  };
  const linkById = new Map(bookLinks.map((l) => [l.id, l]));
  for (const link of bookLinks) {
    const createdMs = Date.parse(link.created_at);
    if (createdMs >= windowStartMs) {
      const group = groupOf(link);
      group.sent += 1;
      group.clicks += input.smsLinkClicks.get(link.id) ?? 0;
    }
  }
  for (const row of rows) {
    if (!row.booking_link_id) continue;
    const link = linkById.get(row.booking_link_id);
    if (link) groupOf(link).attributed += 1;
  }
  // Inferred: the recipient booked within 30 days after the text and the
  // booking carries no direct link stamp. One inferred credit per booking
  // per group, from the most recent matching link in that group.
  const linksByRecipient = new Map<string, BookingSmsLinkRow[]>();
  for (const link of bookLinks) {
    if (!link.to_e164) continue;
    const list = linksByRecipient.get(link.to_e164) ?? [];
    list.push(link);
    linksByRecipient.set(link.to_e164, list);
  }
  for (const row of rows) {
    if (row.booking_link_id) continue;
    const phone = bookingAttendeePhone(row);
    if (!phone) continue;
    const bookedMs = Date.parse(row.created_at);
    const credited = new Set<string>();
    for (const link of linksByRecipient.get(phone) ?? []) {
      const sentMs = Date.parse(link.created_at);
      if (bookedMs < sentMs || bookedMs > sentMs + 30 * DAY_MS) continue;
      const label = groupLabel(link);
      if (credited.has(label)) continue;
      credited.add(label);
      groupOf(link).inferred += 1;
    }
  }
  const smsLinkGroups = [...linkGroups.values()]
    .filter((g) => g.sent > 0 || g.attributed > 0 || g.inferred > 0)
    .sort((a, b) => b.sent - a.sent || a.label.localeCompare(b.label));

  return {
    windowDays: input.windowDays,
    clipped: input.clipped,
    booked: inWindow.length,
    upcoming: live.filter((r) => Date.parse(r.start_at) > nowMs).length,
    attended,
    noShow,
    notMarked,
    cancelled,
    cancellationRate: inWindow.length > 0 ? cancelled / inWindow.length : null,
    attendanceAllUnmarked: pastLive.length > 0 && attended === 0 && noShow === 0,
    newAttendees,
    returningAttendees,
    rebookingNumerator,
    rebookingDenominator: attendeeLiveCounts.size,
    byPage,
    bySource,
    byAssignee,
    byRef,
    byTag,
    smsLinkGroups
  };
}

const BOOKING_COLUMNS =
  "id,attendee_key,attendee_email,start_at,created_at,event_id,attendance_status," +
  "cancelled_at,cancelled_source,booking_source,booking_page_id,assignee_member_id," +
  "booking_ref,booking_link_id,payment_status";

/**
 * Fetch the ledger population plus every join the cards need. Throws on a
 * read failure; the analytics page catches and hides the cards, matching
 * every other fetcher there.
 */
export async function getBookingAnalytics(
  businessId: string,
  opts: { client?: SupabaseClient; now?: Date; windowDays?: number } = {}
): Promise<BookingAnalyticsOverview> {
  const db = opts.client ?? (await createSupabaseServiceClient());
  const now = opts.now ?? new Date();
  const windowDays = opts.windowDays ?? ANALYTICS_WINDOW_DAYS;
  const windowStart = analyticsWindowStart(now, windowDays);
  const horizon = new Date(now.getTime() + windowDays * DAY_MS);
  const limit = BOOKING_ANALYTICS_SCAN_LIMIT;

  const bookingsRes = await db
    .from("calendar_booking_dedupe")
    .select(BOOKING_COLUMNS)
    .eq("business_id", businessId)
    .not("event_id", "is", null)
    .gte("start_at", windowStart.toISOString())
    .lt("start_at", horizon.toISOString())
    .order("start_at", { ascending: false })
    .limit(limit + 1);
  if (bookingsRes.error) {
    throw new Error(`getBookingAnalytics bookings: ${bookingsRes.error.message}`);
  }
  const allRows = (bookingsRes.data as unknown as BookingAnalyticsRow[] | null) ?? [];
  const rows = allRows.slice(0, limit);
  let clipped = allRows.length > limit;

  const priorRes = await db
    .from("calendar_booking_dedupe")
    .select("attendee_key")
    .eq("business_id", businessId)
    .not("event_id", "is", null)
    .is("cancelled_at", null)
    .lt("start_at", windowStart.toISOString())
    .order("start_at", { ascending: false })
    .limit(limit + 1);
  if (priorRes.error) {
    throw new Error(`getBookingAnalytics prior: ${priorRes.error.message}`);
  }
  const priorRows = (priorRes.data as Array<{ attendee_key: string }> | null) ?? [];
  if (priorRows.length > limit) clipped = true;
  const priorAttendeeKeys = new Set(priorRows.slice(0, limit).map((r) => r.attendee_key));

  const [pagesRes, membersRes, businessRes, squareRes, linksRes] = await Promise.all([
    db.from("booking_pages").select("id, brand_name, slug").eq("business_id", businessId),
    db.from("ai_flow_team_members").select("id, name").eq("business_id", businessId),
    db.from("businesses").select("name").eq("id", businessId).maybeSingle(),
    db
      .from("square_booking_payments")
      .select("booked_event_id")
      .eq("business_id", businessId)
      .eq("status", "booked")
      .gte("start_at", windowStart.toISOString())
      .lt("start_at", horizon.toISOString())
      .limit(limit),
    db
      .from("sms_links")
      .select("id, original_url, to_e164, source, flow_id, created_at")
      .eq("business_id", businessId)
      .eq("tracked", true)
      .ilike("original_url", "%/book/%")
      .gte("created_at", new Date(windowStart.getTime() - 30 * DAY_MS).toISOString())
      .order("created_at", { ascending: false })
      .limit(limit + 1)
  ]);
  for (const [label, res] of [
    ["pages", pagesRes],
    ["members", membersRes],
    ["business", businessRes],
    ["square", squareRes],
    ["links", linksRes]
  ] as const) {
    if (res.error) throw new Error(`getBookingAnalytics ${label}: ${res.error.message}`);
  }
  const businessName =
    (businessRes.data as { name?: string } | null)?.name?.trim() || "Booking page";
  const pageLabels = new Map<string, string>();
  for (const page of (pagesRes.data as Array<{
    id: string;
    brand_name: string | null;
    slug: string | null;
  }> | null) ?? []) {
    pageLabels.set(page.id, page.brand_name?.trim() || page.slug?.trim() || businessName);
  }
  const assigneeNames = new Map<string, string>();
  for (const member of (membersRes.data as Array<{ id: string; name: string }> | null) ?? []) {
    assigneeNames.set(member.id, member.name);
  }
  const squareBookedEventIds = new Set(
    ((squareRes.data as Array<{ booked_event_id: string | null }> | null) ?? [])
      .map((r) => r.booked_event_id)
      .filter((id): id is string => Boolean(id))
  );
  const allLinks = (linksRes.data as unknown as BookingSmsLinkRow[] | null) ?? [];
  if (allLinks.length > limit) clipped = true;
  const smsLinks = allLinks.slice(0, limit);

  // Advance bookings: an appointment booked more than 30 days ahead stamps
  // a booking_link_id older than the windowed scan above, so backfill any
  // stamped link the scan missed or its direct credit is lost (and the
  // stamp also suppresses inferred credit). Sent/clicks stay gated on the
  // window in the builder, so an old link never inflates in-window sends.
  const scannedLinkIds = new Set(smsLinks.map((l) => l.id));
  const missingLinkIds = [
    ...new Set(
      rows
        .map((r) => r.booking_link_id)
        .filter((id): id is string => Boolean(id) && !scannedLinkIds.has(id as string))
    )
  ];
  for (let i = 0; i < missingLinkIds.length; i += IN_LIST_CHUNK) {
    const missingRes = await db
      .from("sms_links")
      .select("id, original_url, to_e164, source, flow_id, created_at")
      .eq("business_id", businessId)
      .eq("tracked", true)
      .ilike("original_url", "%/book/%")
      .in("id", missingLinkIds.slice(i, i + IN_LIST_CHUNK));
    if (missingRes.error) {
      throw new Error(`getBookingAnalytics links: ${missingRes.error.message}`);
    }
    smsLinks.push(...((missingRes.data as unknown as BookingSmsLinkRow[] | null) ?? []));
  }

  const flowIds = [...new Set(smsLinks.map((l) => l.flow_id).filter(Boolean))] as string[];
  const flowNames = new Map<string, string>();
  if (flowIds.length > 0) {
    const flowsRes = await db
      .from("ai_flows")
      .select("id, name")
      .eq("business_id", businessId)
      .in("id", flowIds);
    if (flowsRes.error) throw new Error(`getBookingAnalytics flows: ${flowsRes.error.message}`);
    for (const flow of (flowsRes.data as Array<{ id: string; name: string }> | null) ?? []) {
      flowNames.set(flow.id, flow.name);
    }
  }

  // Clicks only count for links sent in the window (the builder gates
  // sent/clicks on createdMs), so backfilled older links stay out of the
  // scan: their clicks would be ignored yet still consume the cap and
  // could falsely mark the view clipped.
  const smsLinkClicks = new Map<string, number>();
  const clickLinkIds = smsLinks
    .filter((l) => Date.parse(l.created_at) >= windowStart.getTime())
    .map((l) => l.id);
  const clickCap = limit * 2;
  let clickCount = 0;
  for (let i = 0; i < clickLinkIds.length && clickCount < clickCap; i += IN_LIST_CHUNK) {
    const clicksRes = await db
      .from("sms_link_clicks")
      .select("link_id")
      .eq("business_id", businessId)
      .eq("likely_prefetch", false)
      .in("link_id", clickLinkIds.slice(i, i + IN_LIST_CHUNK))
      .gte("clicked_at", windowStart.toISOString())
      .limit(clickCap - clickCount);
    if (clicksRes.error) {
      throw new Error(`getBookingAnalytics clicks: ${clicksRes.error.message}`);
    }
    const clickRows = (clicksRes.data as Array<{ link_id: string }> | null) ?? [];
    clickCount += clickRows.length;
    if (clickCount >= clickCap) clipped = true;
    for (const click of clickRows) {
      smsLinkClicks.set(click.link_id, (smsLinkClicks.get(click.link_id) ?? 0) + 1);
    }
  }

  const phones = [
    ...new Set(rows.map(bookingAttendeePhone).filter((p): p is string => Boolean(p)))
  ];
  const emails = [
    ...new Set(rows.map(bookingAttendeeEmail).filter((e): e is string => Boolean(e)))
  ];
  const contacts = await fetchBookingContacts(db, businessId, phones, emails);

  return buildBookingAnalytics({
    rows,
    priorAttendeeKeys,
    pageLabels,
    assigneeNames,
    contacts,
    squareBookedEventIds,
    smsLinks,
    smsLinkClicks,
    flowNames,
    now,
    windowDays,
    clipped
  });
}

const CONTACT_COLUMNS = ["customer_e164", "alias_e164s", "email", "tags"];

/** Split an in-list into request-sized batches (see IN_LIST_CHUNK). */
function inListBatches(values: string[]): string[][] {
  const batches: string[][] = [];
  for (let i = 0; i < values.length; i += IN_LIST_CHUNK) {
    batches.push(values.slice(i, i + IN_LIST_CHUNK));
  }
  return batches;
}

/**
 * Contacts matching the bookings' phones (primary or alias) or emails.
 * Residency-routed: on the box the filter grammar is AND-only with no
 * array-overlap op, so primary-phone and email lookups run as separate
 * reads and alias-only matches resolve from the rows those return.
 * Phones and emails are chunked into IN_LIST_CHUNK batches on both
 * paths: up to the scan limit of distinct attendees in one PostgREST
 * .or() URL can hit 414 Request-URI Too Long, and the moved-rows filter
 * list is unbounded the same way. Emails query via .in() so reserved
 * PostgREST characters in an address never break the filter grammar.
 * Batches merge by customer_e164, capped at the scan limit.
 */
export async function fetchBookingContacts(
  db: SupabaseClient,
  businessId: string,
  phones: string[],
  emails: string[]
): Promise<BookingContactRow[]> {
  if (phones.length === 0 && emails.length === 0) return [];
  const limit = BOOKING_ANALYTICS_SCAN_LIMIT;
  const merged = new Map<string, BookingContactRow>();
  if (await isVpsReadMode(businessId, db)) {
    const reads: Array<Promise<BookingContactRow[]>> = [];
    for (const batch of inListBatches(phones)) {
      reads.push(
        readMovedRows<BookingContactRow>(businessId, {
          table: "contacts",
          columns: CONTACT_COLUMNS,
          filters: [
            { column: "business_id", op: "eq", value: businessId },
            { column: "customer_e164", op: "in", value: batch }
          ],
          limit
        })
      );
    }
    for (const batch of inListBatches(emails)) {
      reads.push(
        readMovedRows<BookingContactRow>(businessId, {
          table: "contacts",
          columns: CONTACT_COLUMNS,
          filters: [
            { column: "business_id", op: "eq", value: businessId },
            { column: "email", op: "in", value: batch }
          ],
          limit
        })
      );
    }
    for (const batch of await Promise.all(reads)) {
      for (const row of batch) merged.set(row.customer_e164, row);
    }
    return [...merged.values()].slice(0, limit);
  }
  for (const batch of inListBatches(phones)) {
    if (merged.size >= limit) break;
    const list = batch.join(",");
    const { data, error } = await db
      .from("contacts")
      .select(CONTACT_COLUMNS.join(", "))
      .eq("business_id", businessId)
      .or(`customer_e164.in.(${list}),alias_e164s.ov.{${list}}`)
      .limit(limit);
    if (error) throw new Error(`getBookingAnalytics contacts: ${error.message}`);
    for (const row of (data as unknown as BookingContactRow[] | null) ?? []) {
      merged.set(row.customer_e164, row);
    }
  }
  for (const batch of inListBatches(emails)) {
    if (merged.size >= limit) break;
    const { data, error } = await db
      .from("contacts")
      .select(CONTACT_COLUMNS.join(", "))
      .eq("business_id", businessId)
      .in("email", batch)
      .limit(limit);
    if (error) throw new Error(`getBookingAnalytics contacts: ${error.message}`);
    for (const row of (data as unknown as BookingContactRow[] | null) ?? []) {
      merged.set(row.customer_e164, row);
    }
  }
  return [...merged.values()].slice(0, limit);
}
