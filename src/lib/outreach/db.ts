/**
 * Prospecting: DB access for the settings row and the outreach ledger.
 *
 * `outreach_settings` holds one row per business (mode, targeting, cap, send
 * window, sending mailbox); `outreach_prospects` is the permanent ledger of
 * every domain we have discovered for that business. Both tables are
 * service-role-only (RLS on, no policies), so every access flows through the
 * Next.js server after its own auth checks, matching email_campaigns.
 *
 * The ledger is append-and-advance, never delete: a row's existence is what
 * suppresses its domain from ever being discovered again, whatever became of
 * it. See the migration header for why suppression is wider than sending.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { PG_UNIQUE_VIOLATION } from "@/lib/customer-memory/db";
import { coerceDialableE164 } from "../../../supabase/functions/_shared/ai_flows/engine";
import {
  isContactDoNotContact,
  isContactEmailDoNotContact,
  tagsHaveDncTag
} from "../../../supabase/functions/_shared/do_not_contact";
import type { PlacesOpeningHours } from "./discover";
import type { FollowupStamp } from "./followup";
import { UNKNOWN_VERTICAL } from "./stats";

export type { FollowupStamp } from "./followup";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/**
 * Off = the sweep never picks the business up. Manual = draft and wait for
 * the owner. Auto = draft and send inside the cap and window.
 */
export type OutreachMode = "off" | "manual" | "auto";

export type OutreachProspectStatus =
  | "discovered"
  | "drafted"
  | "queued"
  | "sent"
  | "replied"
  | "booked"
  | "unsubscribed"
  | "skipped"
  | "failed";

export type OutreachSettingsRow = {
  business_id: string;
  mode: OutreachMode;
  search_terms: string[];
  cities: string[];
  daily_cap: number;
  send_window_start_hour: number;
  send_window_end_hour: number;
  from_connection_id: string | null;
  /**
   * Verified send-as alias the cold email leaves from (its From and Reply-To).
   * Null lets the provider pick: the connected account, or the mailbox's own
   * default alias, which is what every send did before there was a choice.
   */
  send_as_email: string | null;
  /** Meeting the CTA links to. Null links the page and lets them choose. */
  booking_meeting_type_id: string | null;
  /**
   * Whether the FIRST email carries the booking link as its CTA. Off (the
   * default) it ends on a reply ask; the day-10 follow-up carries the link
   * either way. A draft's own `include_booking_link` overrides this per prospect.
   */
  booking_link_on_first_touch: boolean;
  /**
   * CAN-SPAM postal address. The DB refuses a non-off mode without one unless
   * `postal_address_exempt` is set, in which case the footer falls back to the
   * business profile address.
   */
  postal_address: string | null;
  /**
   * The typed footer address is waived (Enterprise, or HQ). Set on every
   * non-off save from postalAddressRequiredFor, which the send path re-checks.
   */
  postal_address_exempt: boolean;
  value_prop: string | null;
  sender_name: string | null;
  last_discovery_at: string | null;
  created_at: string;
  updated_at: string;
};

export type OutreachProspectRow = {
  id: string;
  business_id: string;
  domain: string;
  business_name: string;
  email: string | null;
  phone: string | null;
  website: string | null;
  vertical: string;
  city: string;
  /** `places.regularOpeningHours` at discovery; the hours findings prefer it. */
  google_hours: PlacesOpeningHours | null;
  rating: number | null;
  /** Orders the probe queue. Never a filter: see the migration comment. */
  review_count: number | null;
  findings: Array<{ code: string; detail: string }>;
  pitch_subject: string | null;
  /**
   * The editable middle of the draft, blank-line separated. `pitch_body` is
   * this plus the CTA, signature, and compliance footer, assembled in code.
   * Null on rows drafted before the column existed: those can be regenerated
   * but not edited, since there is no owner-safe text to hand back.
   */
  pitch_paragraphs: string | null;
  pitch_body: string | null;
  /**
   * Per-draft override of the tenant's `booking_link_on_first_touch`. Null
   * follows the tenant default; a boolean is a decision made for this one
   * prospect (by a connector, or a later owner surface) and survives edits
   * and "Write it again", which re-assemble the body from it.
   */
  include_booking_link: boolean | null;
  status: OutreachProspectStatus;
  status_detail: string | null;
  contact_id: string | null;
  drafted_at: string | null;
  queued_at: string | null;
  sent_at: string | null;
  /**
   * Day-3 follow-up (or the migrated old day-5 nudge). Null means that slot
   * has not been sent. Independently claimable from `followup_2_at`.
   */
  followup_1_at: string | null;
  /** Day-10 follow-up. Null means that slot has not been sent. */
  followup_2_at: string | null;
  /**
   * Last follow-up sent. The daily cap counts this. Per-step truth is
   * `followup_1_at` / `followup_2_at`.
   */
  nudged_at: string | null;
  /** When the board was moved to Contacted. Null means not yet. */
  contacted_stage_at: string | null;
  replied_at: string | null;
  created_at: string;
  updated_at: string;
};

/** Sends per UTC day when a business has not chosen its own cap. */
export const OUTREACH_DEFAULT_DAILY_CAP = 12;

/** Bound on any single ledger scan, so one enormous tenant cannot stall a pass. */
export const OUTREACH_SCAN_LIMIT = 1000;

export async function getOutreachSettings(
  businessId: string,
  client?: SupabaseClient
): Promise<OutreachSettingsRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("outreach_settings")
    .select()
    .eq("business_id", businessId)
    .maybeSingle();
  if (error) throw new Error(`getOutreachSettings: ${error.message}`);
  return (data as OutreachSettingsRow | null) ?? null;
}

export type OutreachSettingsPatch = Partial<
  Pick<
    OutreachSettingsRow,
    | "mode"
    | "search_terms"
    | "cities"
    | "daily_cap"
    | "send_window_start_hour"
    | "send_window_end_hour"
    | "from_connection_id"
    | "send_as_email"
    | "booking_meeting_type_id"
    | "booking_link_on_first_touch"
    | "postal_address"
    | "postal_address_exempt"
    | "value_prop"
    | "sender_name"
    | "last_discovery_at"
  >
>;

/**
 * Create or update the business's settings row. Upsert rather than update:
 * the row does not exist until the owner first touches Prospecting, and the
 * defaults in the migration (mode 'off') are what a missing row means.
 */
export async function upsertOutreachSettings(
  businessId: string,
  patch: OutreachSettingsPatch,
  client?: SupabaseClient
): Promise<OutreachSettingsRow> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("outreach_settings")
    .upsert(
      { business_id: businessId, ...patch, updated_at: new Date().toISOString() },
      { onConflict: "business_id" }
    )
    .select()
    .single();
  if (error) throw new Error(`upsertOutreachSettings: ${error.message}`);
  return data as OutreachSettingsRow;
}

/** Businesses read per page by the sweep's outer loop. */
export const OUTREACH_ACTIVE_PAGE_SIZE = 200;

/**
 * One page of the businesses the feature is switched on for.
 *
 * Ordered by business id, not by `updated_at`, and that matters: the sweep
 * stamps `last_discovery_at` as it goes, which moves a row's `updated_at`. With
 * a time ordering, rows would reshuffle underneath the pagination mid-pass and
 * a business could be swept twice or skipped entirely. The id is stable.
 *
 * Business filter for the per-tenant VPS worker migration: when `businessId`
 * is given, only that tenant's row is returned, so a VPS worker sweeps its own
 * business and never the fleet. Central passes nothing (all businesses) during
 * migration; a VPS worker passes its own BUSINESS_ID. Omitted means the
 * historical full-fleet pass, so existing callers are unaffected.
 */
export async function listActiveOutreachSettings(
  client?: SupabaseClient,
  offset = 0,
  businessId?: string
): Promise<OutreachSettingsRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  // Ternary, not an if: a fall-through `if` leaves v8-to-istanbul with no
  // distinct else block to credit, so the 100% branch gate reports the
  // fleet path as uncovered even though tests exercise it. Both ternary
  // arms are real expressions, so both paths are counted.
  const base = db.from("outreach_settings").select().neq("mode", "off");
  const query = businessId ? base.eq("business_id", businessId) : base;
  const { data, error } = await query
    .order("business_id", { ascending: true })
    .range(offset, offset + OUTREACH_ACTIVE_PAGE_SIZE - 1);
  if (error) throw new Error(`listActiveOutreachSettings: ${error.message}`);
  return (data ?? []) as OutreachSettingsRow[];
}

/**
 * Insert newly discovered prospects, ignoring domains already in the ledger.
 * Returns the rows that were actually created, so a caller can report "3 new"
 * honestly instead of counting what it offered.
 */
export async function insertProspects(
  rows: Array<
    Pick<OutreachProspectRow, "business_id" | "domain"> &
      Partial<
        Pick<
          OutreachProspectRow,
          | "business_name"
          | "email"
          | "phone"
          | "website"
          | "vertical"
          | "city"
          | "google_hours"
          | "rating"
          | "review_count"
        >
      >
  >,
  client?: SupabaseClient
): Promise<OutreachProspectRow[]> {
  if (rows.length === 0) return [];
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("outreach_prospects")
    .upsert(rows, { onConflict: "business_id,domain", ignoreDuplicates: true })
    .select();
  if (error) throw new Error(`insertProspects: ${error.message}`);
  return (data ?? []) as OutreachProspectRow[];
}

/** A ledger row written straight in as a draft, with its pitch already composed. */
export type DraftedProspectInsert = Pick<
  OutreachProspectRow,
  | "id"
  | "business_id"
  | "domain"
  | "business_name"
  | "email"
  | "phone"
  | "website"
  | "vertical"
  | "city"
  | "findings"
  | "pitch_subject"
  | "pitch_paragraphs"
  | "pitch_body"
  | "include_booking_link"
  | "drafted_at"
>;

/**
 * File a prospect that arrives already written: an owner's connector (Claude,
 * ChatGPT) handing us a draft rather than the sweep discovering a domain.
 *
 * ONE write, landing at `drafted`. Inserting as `discovered` and then
 * advancing would open a window where the sweep's probe phase reads the row,
 * fetches the prospect's site, and either retires it ("no published contact
 * address") or overwrites the caller's pitch with its own. The id is supplied
 * by the caller because the unsubscribe link inside `pitch_body` has to name
 * it, and that link is assembled before anything is written.
 *
 * Returns null when either suppression axis refuses the row (this business
 * already has a row for the domain, or another prospect already fronts the
 * address). That is the ledger doing its job, not an error: nobody is
 * cold-emailed twice, whatever became of the first row.
 */
export async function insertDraftedProspect(
  row: DraftedProspectInsert,
  client?: SupabaseClient
): Promise<OutreachProspectRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("outreach_prospects")
    .insert({ ...row, status: "drafted", status_detail: null })
    .select()
    .single();
  if (!error) return data as OutreachProspectRow;
  if (error.code === PG_UNIQUE_VIOLATION) return null;
  throw new Error(`insertDraftedProspect: ${error.message}`);
}

/**
 * Domains of this business already in the ledger, whatever their status.
 * Discovery calls this BEFORE probing, so a suppressed domain costs no
 * network I/O rather than being filtered at insert time.
 */
export async function existingProspectDomains(
  businessId: string,
  domains: string[],
  client?: SupabaseClient
): Promise<Set<string>> {
  if (domains.length === 0) return new Set();
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("outreach_prospects")
    .select("domain")
    .eq("business_id", businessId)
    .in("domain", domains);
  if (error) throw new Error(`existingProspectDomains: ${error.message}`);
  return new Set(((data as Array<{ domain: string }> | null) ?? []).map((r) => r.domain));
}

/**
 * Newly discovered prospects to probe and draft next, busiest first.
 *
 * Ordered by review count rather than discovery time: a probe and a draft cost
 * a site fetch and a Gemini call each, and an established business with
 * hundreds of reviews is a better use of both than a listing with two. It only
 * ORDERS. Nothing is excluded on rating or review count, because a thin Google
 * profile is not evidence a business would not want this, and filtering on it
 * would quietly narrow the market to whoever is already doing well.
 */
export async function listProspectsToProbe(
  businessId: string,
  limit: number,
  client?: SupabaseClient
): Promise<OutreachProspectRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("outreach_prospects")
    .select()
    .eq("business_id", businessId)
    .eq("status", "discovered")
    .order("review_count", { ascending: false, nullsFirst: false })
    .order("created_at", { ascending: true })
    .limit(limit);
  if (error) throw new Error(`listProspectsToProbe: ${error.message}`);
  return (data ?? []) as OutreachProspectRow[];
}

export async function listProspectsByStatus(
  businessId: string,
  statuses: OutreachProspectStatus[],
  limit: number,
  client?: SupabaseClient
): Promise<OutreachProspectRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("outreach_prospects")
    .select()
    .eq("business_id", businessId)
    .in("status", statuses)
    .order("created_at", { ascending: true })
    .limit(limit);
  if (error) throw new Error(`listProspectsByStatus: ${error.message}`);
  return (data ?? []) as OutreachProspectRow[];
}

/**
 * Drafts a bulk rewrite has not reached yet, oldest first.
 *
 * "Not reached yet" is `updated_at < before`, where `before` is the instant the
 * rewrite run started. Every rewrite stamps `updated_at`, so a draft leaves this
 * window the moment it is done and the next batch reads the next slice. That is
 * why the cursor is a timestamp and not an offset: the set shifts under a bulk
 * pass (a sweep can send one, the owner can skip one), and an offset would step
 * over the rows that moved.
 */
export async function listProspectsToRewrite(
  businessId: string,
  beforeIso: string,
  limit: number,
  client?: SupabaseClient
): Promise<OutreachProspectRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("outreach_prospects")
    .select()
    .eq("business_id", businessId)
    .eq("status", "drafted")
    .lt("updated_at", beforeIso)
    .order("updated_at", { ascending: true })
    .limit(limit);
  if (error) throw new Error(`listProspectsToRewrite: ${error.message}`);
  return (data ?? []) as OutreachProspectRow[];
}

/** How many drafts that same run still has to reach. Drives the progress line. */
export async function countProspectsToRewrite(
  businessId: string,
  beforeIso: string,
  client?: SupabaseClient
): Promise<number> {
  const db = client ?? (await createSupabaseServiceClient());
  const { count, error } = await db
    .from("outreach_prospects")
    .select("id", { count: "exact", head: true })
    .eq("business_id", businessId)
    .eq("status", "drafted")
    .lt("updated_at", beforeIso);
  if (error) throw new Error(`countProspectsToRewrite: ${error.message}`);
  return count ?? 0;
}

/**
 * Statuses a whole trade can still be called off at.
 *
 * `discovered` is a prospect the sweep has not written to yet; `drafted` is one
 * waiting on the owner. Everything later is excluded on purpose: `queued` is
 * already in flight, and a sent pitch is a thing that happened, so retiring the
 * trade must not rewrite the record of mail that is already in somebody's
 * inbox.
 */
const CANCELLABLE_STATUSES: OutreachProspectStatus[] = ["discovered", "drafted"];

/**
 * The funnel is a LABEL, the column is a VALUE, and for one bucket they differ.
 *
 * `summarizeFunnel` groups rows with a blank `vertical` under
 * `UNKNOWN_VERTICAL`, and no row stores that string. Filtering on it literally
 * matches nothing, so the Skip button on that row would report success and
 * retire none of the prospects it was pointing at. That bucket has to become
 * "null or empty" on the way to the database, and both queries below have to
 * translate it the SAME way, which is what this constant is for.
 *
 * Blank means null or the empty string. Whitespace-only cannot occur:
 * `saveProspectingSettings` trims every search term and drops the empty ones,
 * and a prospect's vertical is copied from the term that found it.
 */
const BLANK_VERTICAL_FILTER = "vertical.is.null,vertical.eq.";

/**
 * Prospects emailed since `sinceIso` whose board move has not landed yet.
 *
 * Feeds the sweep's reconcile phase, and the `contacted_stage_at is null`
 * filter is what lets that phase DRAIN. Reading "recently emailed" alone is a
 * window it cannot work through: a tenant near the 200/day ceiling has more
 * prospects in the window than one pass may read, the same rows come back every
 * time, and everything behind them ages out still sitting in New Lead.
 *
 * Oldest first, so the queue is worked front to back rather than the newest
 * arrivals starving the rest.
 *
 * Phone-bearing only because the CRM is phone-keyed: a prospect discovered with
 * just an address files no contact, so there is nothing on the board to move.
 */
export async function listProspectsContactedSince(
  businessId: string,
  sinceIso: string,
  limit: number,
  client?: SupabaseClient
): Promise<OutreachProspectRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("outreach_prospects")
    .select()
    .eq("business_id", businessId)
    .gte("sent_at", sinceIso)
    .is("contacted_stage_at", null)
    .not("phone", "is", null)
    .order("sent_at", { ascending: true })
    .limit(limit);
  if (error) throw new Error(`listProspectsContactedSince: ${error.message}`);
  return (data ?? []) as OutreachProspectRow[];
}

/** How many prospects sit in one status. Drives the Send all progress line. */
export async function countProspectsByStatus(
  businessId: string,
  status: OutreachProspectStatus,
  client?: SupabaseClient
): Promise<number> {
  const db = client ?? (await createSupabaseServiceClient());
  const { count, error } = await db
    .from("outreach_prospects")
    .select("id", { count: "exact", head: true })
    .eq("business_id", businessId)
    .eq("status", status);
  if (error) throw new Error(`countProspectsByStatus: ${error.message}`);
  return count ?? 0;
}

/** How many prospects in one trade a skip would still catch. */
export async function countProspectsInVertical(
  businessId: string,
  vertical: string,
  client?: SupabaseClient
): Promise<number> {
  const db = client ?? (await createSupabaseServiceClient());
  const base = db
    .from("outreach_prospects")
    .select("id", { count: "exact", head: true })
    .eq("business_id", businessId)
    .in("status", CANCELLABLE_STATUSES);
  const { count, error } =
    vertical === UNKNOWN_VERTICAL
      ? await base.or(BLANK_VERTICAL_FILTER)
      : await base.eq("vertical", vertical);
  if (error) throw new Error(`countProspectsInVertical: ${error.message}`);
  return count ?? 0;
}

/**
 * Retire every prospect in one trade that has not gone out yet.
 *
 * The owner stopped looking for this kind of business, so the drafts already
 * queued for it are work nobody wants done. Skipped rather than deleted, for
 * the same reason a single Skip is: the row is what keeps the domain out of
 * future discovery, so deleting it would invite the sweep to find them again.
 *
 * The status filter rides inside the UPDATE rather than being read first, so a
 * prospect the sweep sends between the page load and the press is left alone
 * instead of being marked skipped after the fact.
 */
export async function skipProspectsInVertical(
  businessId: string,
  vertical: string,
  detail: string,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const base = db
    .from("outreach_prospects")
    .update({ status: "skipped", status_detail: detail, updated_at: new Date().toISOString() })
    .eq("business_id", businessId)
    .in("status", CANCELLABLE_STATUSES);
  const { error } =
    vertical === UNKNOWN_VERTICAL
      ? await base.or(BLANK_VERTICAL_FILTER)
      : await base.eq("vertical", vertical);
  if (error) throw new Error(`skipProspectsInVertical: ${error.message}`);
}

export async function getProspect(
  businessId: string,
  prospectId: string,
  client?: SupabaseClient
): Promise<OutreachProspectRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("outreach_prospects")
    .select()
    .eq("business_id", businessId)
    .eq("id", prospectId)
    .maybeSingle();
  if (error) throw new Error(`getProspect: ${error.message}`);
  return (data as OutreachProspectRow | null) ?? null;
}

/**
 * The ledger row for one domain, if any: the domain axis of suppression,
 * looked up when an insert has just lost to it and the caller needs to know
 * what it collided with. Domains are stored lowercased and bare
 * (normalizeDomain), so equality on the normalized needle is exact.
 */
export async function findProspectByDomain(
  businessId: string,
  domain: string,
  client?: SupabaseClient
): Promise<OutreachProspectRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("outreach_prospects")
    .select()
    .eq("business_id", businessId)
    .eq("domain", domain)
    .maybeSingle();
  if (error) throw new Error(`findProspectByDomain: ${error.message}`);
  return (data as OutreachProspectRow | null) ?? null;
}

/**
 * The prospect this address belongs to, if any. Used when a reply or an
 * unsubscribe arrives and all we know is who sent it.
 *
 * Equality, not ILIKE, and that is not a micro-optimization: ILIKE reads `_`
 * as a single-character wildcard, and underscores are ordinary in email local
 * parts, so `john_smith@acme.com` would also match `johnXsmith@acme.com` and
 * could mark the wrong prospect replied. Addresses are written lowercase (the
 * probe lowercases what it scrapes), so equality on a lowercased needle is both
 * exact and an index lookup.
 */
export async function findProspectByEmail(
  businessId: string,
  email: string,
  client?: SupabaseClient
): Promise<OutreachProspectRow | null> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return null;
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("outreach_prospects")
    .select()
    .eq("business_id", businessId)
    .eq("email", normalized)
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`findProspectByEmail: ${error.message}`);
  return (data as OutreachProspectRow | null) ?? null;
}

/** Bound on a bounce-receipt lookup: one address, newest sends first. */
const OUTREACH_BOUNCE_LOOKUP_LIMIT = 10;

/**
 * Ledger rows of this business that currently front this address. Used when
 * a bounce receipt is already attributed to a tenant.
 *
 * Equality, not ILIKE, for the same underscore-wildcard reason as
 * `findProspectByEmail`. Newest `sent_at` first so a later pitch to the same
 * address is considered before an older one.
 */
export async function listProspectsByEmail(
  businessId: string,
  email: string,
  client?: SupabaseClient
): Promise<OutreachProspectRow[]> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return [];
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("outreach_prospects")
    .select()
    .eq("business_id", businessId)
    .eq("email", normalized)
    .order("sent_at", { ascending: false })
    .limit(OUTREACH_BOUNCE_LOOKUP_LIMIT);
  if (error) throw new Error(`listProspectsByEmail: ${error.message}`);
  return (data ?? []) as OutreachProspectRow[];
}

/**
 * Same lookup with no tenant, for an unattributed bounce that only named
 * the recipient. The address unique index is per-business, so the same
 * mailbox can exist on more than one ledger.
 */
export async function listProspectsByEmailAnyTenant(
  email: string,
  client?: SupabaseClient
): Promise<OutreachProspectRow[]> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return [];
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("outreach_prospects")
    .select()
    .eq("email", normalized)
    .order("sent_at", { ascending: false })
    .limit(OUTREACH_BOUNCE_LOOKUP_LIMIT);
  if (error) throw new Error(`listProspectsByEmailAnyTenant: ${error.message}`);
  return (data ?? []) as OutreachProspectRow[];
}

/**
 * Prospects due for one follow-up step: sent inside the window, still
 * `sent`, no reply, that step's stamp still null. Oldest first.
 *
 * `sentBefore` is the patience window (3 days for step 1, 10 for step 2)
 * and `sentAfter` the other bound. Day-3 uses an exclusive floor at the
 * day-10 boundary so a prospect who is already due for the last bump is
 * not also mailed the earlier one in the same pass. Day-10 uses an
 * inclusive stale floor (21 days): older than that, leave them alone.
 *
 * A reply moves the row off `sent`, so the status filter alone would do. The
 * explicit `replied_at is null` is belt and braces on the one thing that must
 * never happen: a machine following up on somebody who already answered.
 */
export async function listProspectsDueForFollowup(
  businessId: string,
  stamp: FollowupStamp,
  window: {
    sentAfterIso: string;
    sentBeforeIso: string;
    sentAfterInclusive?: boolean;
  },
  limit: number,
  client?: SupabaseClient
): Promise<OutreachProspectRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const sentAfterInclusive = window.sentAfterInclusive !== false;
  let q = db
    .from("outreach_prospects")
    .select()
    .eq("business_id", businessId)
    .eq("status", "sent")
    .is(stamp, null)
    .is("replied_at", null);
  q = sentAfterInclusive
    ? q.gte("sent_at", window.sentAfterIso)
    : q.gt("sent_at", window.sentAfterIso);
  const { data, error } = await q
    .lte("sent_at", window.sentBeforeIso)
    .order("sent_at", { ascending: true })
    .limit(limit);
  if (error) throw new Error(`listProspectsDueForFollowup: ${error.message}`);
  return (data ?? []) as OutreachProspectRow[];
}

export type OutreachProspectPatch = Partial<
  Pick<
    OutreachProspectRow,
    | "business_name"
    | "email"
    | "phone"
    | "website"
    | "vertical"
    | "city"
    | "findings"
    | "pitch_subject"
    | "pitch_paragraphs"
    | "pitch_body"
    | "include_booking_link"
    | "status"
    | "status_detail"
    | "contact_id"
    | "drafted_at"
    | "queued_at"
    | "sent_at"
    | "followup_1_at"
    | "followup_2_at"
    | "nudged_at"
    | "replied_at"
    | "contacted_stage_at"
  >
>;

/**
 * Apply a patch. Returns false when the write hit the address-axis unique
 * index (this address already fronts another prospect of this business), so
 * the caller can retire the duplicate instead of crashing the pass: the
 * partial index on lower(email) is a real constraint the probe discovers
 * late, since discovery finds domains and only probing finds addresses.
 */
export async function patchProspect(
  businessId: string,
  prospectId: string,
  patch: OutreachProspectPatch,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db
    .from("outreach_prospects")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("business_id", businessId)
    .eq("id", prospectId);
  if (!error) return true;
  if (error.code === PG_UNIQUE_VIOLATION) return false;
  throw new Error(`patchProspect: ${error.message}`);
}

/**
 * Guarded status transition: applies `patch` only while the prospect is still
 * in `fromStatus`. Returns whether a row actually moved, which is the claim
 * that keeps two overlapping sweeps (or a sweep racing an owner's Send press)
 * from queueing one prospect twice. Same shape as transitionEmailCampaign,
 * and for the same reason: at-most-once is the right bias for cold mail.
 */
export async function transitionProspect(
  businessId: string,
  prospectId: string,
  fromStatus: OutreachProspectStatus,
  patch: OutreachProspectPatch,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("outreach_prospects")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("business_id", businessId)
    .eq("id", prospectId)
    .eq("status", fromStatus)
    .select("id");
  if (error) throw new Error(`transitionProspect: ${error.message}`);
  return Array.isArray(data) && data.length > 0;
}

/**
 * `transitionProspect` for a patch that can lose to the address key.
 *
 * The plain transition throws on any error, which is right for the sweep's
 * own status moves (they never touch `email`). A re-pitch DOES write the
 * address, and the partial unique index on lower(email) can refuse it when
 * another row of the business took that address between the caller's read
 * and this write. That is a refusal to report, not a crash to log, so the
 * unique violation comes back as `conflict`; `stale` is the ordinary lost
 * claim (the row left `fromStatus`), and `moved` is success.
 */
export async function tryTransitionProspect(
  businessId: string,
  prospectId: string,
  fromStatus: OutreachProspectStatus,
  patch: OutreachProspectPatch,
  client?: SupabaseClient
): Promise<"moved" | "stale" | "conflict"> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("outreach_prospects")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("business_id", businessId)
    .eq("id", prospectId)
    .eq("status", fromStatus)
    .select("id");
  if (error) {
    if (error.code === PG_UNIQUE_VIOLATION) return "conflict";
    throw new Error(`tryTransitionProspect: ${error.message}`);
  }
  return Array.isArray(data) && data.length > 0 ? "moved" : "stale";
}

/**
 * Claim today's discovery pass for a business, atomically.
 *
 * Discovery buys paid Places queries, so "have we already run today?" cannot be
 * a read followed by a write: two overlapping sweeps would both read yesterday's
 * stamp, both decide they are due, and both buy the same searches. The condition
 * rides inside the UPDATE, so the loser matches zero rows and skips.
 *
 * Stamping BEFORE the queries (rather than after) is the same decision in the
 * other direction: at-most-once beats at-least-once when the retry is billable.
 */
export async function claimDiscoveryRun(
  businessId: string,
  nowIso: string,
  dayStartIso: string,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("outreach_settings")
    .update({ last_discovery_at: nowIso, updated_at: new Date().toISOString() })
    .eq("business_id", businessId)
    .or(`last_discovery_at.is.null,last_discovery_at.lt.${dayStartIso}`)
    .select("business_id");
  if (error) throw new Error(`claimDiscoveryRun: ${error.message}`);
  return Array.isArray(data) && data.length > 0;
}

/**
 * Claim one follow-up step atomically.
 *
 * `transitionProspect` guards on status, which is enough for the first pitch
 * (drafted to sent) but not for a follow-up: the row stays `sent` either way,
 * so two overlapping passes would both win the status check and both send.
 * The guard that matters here is `{stamp} is null`, evaluated inside the same
 * UPDATE that sets it, so exactly one caller can ever win that step. The two
 * steps are independent: a prospect who already has `followup_1_at` (the
 * migrated old day-5 nudge) can still be claimed for day-10.
 *
 * `nudged_at` is refreshed to now so the daily cap counts this send.
 */
export async function claimProspectFollowup(
  businessId: string,
  prospectId: string,
  stamp: FollowupStamp,
  nowIso: string,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("outreach_prospects")
    .update({
      [stamp]: nowIso,
      nudged_at: nowIso,
      updated_at: new Date().toISOString()
    })
    .eq("business_id", businessId)
    .eq("id", prospectId)
    .eq("status", "sent")
    .is(stamp, null)
    .select("id");
  if (error) throw new Error(`claimProspectFollowup: ${error.message}`);
  return Array.isArray(data) && data.length > 0;
}

/** Sends already made in the current window: half the daily-cap numerator. */
export async function countProspectsSentSince(
  businessId: string,
  sinceIso: string,
  client?: SupabaseClient
): Promise<number> {
  const db = client ?? (await createSupabaseServiceClient());
  const { count, error } = await db
    .from("outreach_prospects")
    .select("id", { count: "exact", head: true })
    .eq("business_id", businessId)
    .gte("sent_at", sinceIso);
  if (error) throw new Error(`countProspectsSentSince: ${error.message}`);
  return count ?? 0;
}

/**
 * Follow-ups already sent in the current window. The other half of the cap: a
 * follow-up is a cold email too, so the tenant's daily limit has to count it,
 * or a day at the cap can still emit a batch of bumps every tick. Counted on
 * `nudged_at`, which every follow-up send refreshes.
 */
export async function countProspectsNudgedSince(
  businessId: string,
  sinceIso: string,
  client?: SupabaseClient
): Promise<number> {
  const db = client ?? (await createSupabaseServiceClient());
  const { count, error } = await db
    .from("outreach_prospects")
    .select("id", { count: "exact", head: true })
    .eq("business_id", businessId)
    .gte("nudged_at", sinceIso);
  if (error) throw new Error(`countProspectsNudgedSince: ${error.message}`);
  return count ?? 0;
}

/**
 * Status + vertical for every prospect of this business, for the funnel the
 * owner surface renders. Bounded like the campaign audience scan: the
 * aggregation itself is a pure function (see stats.ts) so it stays testable
 * without a database.
 */
export async function listProspectOutcomes(
  businessId: string,
  client?: SupabaseClient
): Promise<Array<{ status: OutreachProspectStatus; vertical: string }>> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("outreach_prospects")
    .select("status, vertical")
    .eq("business_id", businessId)
    .order("created_at", { ascending: false })
    .limit(OUTREACH_SCAN_LIMIT);
  if (error) throw new Error(`listProspectOutcomes: ${error.message}`);
  return (data ?? []) as Array<{ status: OutreachProspectStatus; vertical: string }>;
}

export type UnsubscribedBlock =
  | { blocked: true; uncertain: boolean; detail: string }
  | { blocked: false; uncertain: false; detail: null };

const UNSUBSCRIBED_EMAIL = "this email is already unsubscribed";
const UNSUBSCRIBED_CONTACT = "this contact is already unsubscribed";
const UNSUBSCRIBED_PHONE = "this phone is already unsubscribed";
const UNSUBSCRIBED_UNCERTAIN = "could not confirm this contact is not unsubscribed";
/** A contact whose flag is set or who carries a DNC tag. */
const DO_NOT_CONTACT = "this contact asked not to be contacted";

function confirmedBlock(detail: string): UnsubscribedBlock {
  return { blocked: true, uncertain: false, detail };
}

function uncertainBlock(): UnsubscribedBlock {
  return { blocked: true, uncertain: true, detail: UNSUBSCRIBED_UNCERTAIN };
}

const NOT_BLOCKED: UnsubscribedBlock = { blocked: false, uncertain: false, detail: null };

/**
 * Keys a phone can be compared on. Discovery stores the raw national number,
 * connector drafts store E.164 when they can, and a later import may do either.
 * Last-10 digits cover a leading country code the other side already folded in.
 */
function phoneMatchKeys(raw: string): Set<string> {
  const keys = new Set<string>();
  const trimmed = raw.trim();
  if (!trimmed) return keys;
  const digits = trimmed.replace(/\D/g, "");
  // "call me" and other prose must not scan the ledger. A phone is ten
  // digits, or a value the dialer can already coerce.
  const e164 = coerceDialableE164(trimmed);
  if (!e164 && digits.length < 10) return keys;
  keys.add(trimmed.toLowerCase());
  if (e164) keys.add(e164.toLowerCase());
  if (digits.length >= 10) {
    keys.add(digits);
    keys.add(digits.slice(-10));
  }
  return keys;
}

function phonesOverlap(left: string, right: string): boolean {
  const wanted = phoneMatchKeys(left);
  for (const key of phoneMatchKeys(right)) {
    if (wanted.has(key)) return true;
  }
  return false;
}

/**
 * Whether this email, contact, or phone already belongs to an unsubscribed
 * outreach row for the business. There is no separate suppression table:
 * `status = unsubscribed` on the ledger is the list.
 *
 * A read that fails, or a phone scan that hits the scan cap without a match,
 * blocks this pass only (`uncertain`). Missing a suppressed person is the
 * failure this check exists to prevent. Callers must not retire the row:
 * the next pass retries once the read works. A confirmed match is permanent.
 */
export async function unsubscribedProspectBlocks(
  businessId: string,
  identity: { email?: string | null; phone?: string | null; contactId?: string | null },
  client: SupabaseClient
): Promise<UnsubscribedBlock> {
  const email = identity.email?.trim().toLowerCase() ?? "";
  if (email) {
    try {
      const row = await findProspectByEmail(businessId, email, client);
      if (row?.status === "unsubscribed") return confirmedBlock(UNSUBSCRIBED_EMAIL);
    } catch {
      return uncertainBlock();
    }
    // The contact behind the address may carry the flag or a DNC tag even
    // when no outreach row exists for it. A lookup error fails closed.
    try {
      if (await isContactEmailDoNotContact(client, businessId, email)) {
        return confirmedBlock(DO_NOT_CONTACT);
      }
    } catch {
      return uncertainBlock();
    }
  }

  const contactId = identity.contactId?.trim() ?? "";
  if (contactId) {
    const { data, error } = await client
      .from("outreach_prospects")
      .select("id")
      .eq("business_id", businessId)
      .eq("status", "unsubscribed")
      .eq("contact_id", contactId)
      .limit(1);
    if (error) return uncertainBlock();
    if (Array.isArray(data) && data.length > 0) {
      return confirmedBlock(UNSUBSCRIBED_CONTACT);
    }
    // Same flag-or-tag rule, by contact id. A lookup error fails closed.
    const contactRes = await client
      .from("contacts")
      .select("do_not_contact, tags")
      .eq("business_id", businessId)
      .eq("id", contactId)
      .maybeSingle();
    if (contactRes.error) return uncertainBlock();
    const contactRow = contactRes.data as {
      do_not_contact?: boolean | null;
      tags?: string[] | null;
    } | null;
    if (
      contactRow?.do_not_contact === true ||
      tagsHaveDncTag(contactRow?.tags ?? [])
    ) {
      return confirmedBlock(DO_NOT_CONTACT);
    }
  }

  const phone = (identity.phone ?? "").trim();
  if (!phone || phoneMatchKeys(phone).size === 0) return NOT_BLOCKED;

  const { data, error } = await client
    .from("outreach_prospects")
    .select("phone")
    .eq("business_id", businessId)
    .eq("status", "unsubscribed")
    .not("phone", "is", null)
    .limit(OUTREACH_SCAN_LIMIT);
  if (error) return uncertainBlock();
  const rows = (Array.isArray(data) ? data : []) as Array<{ phone?: string | null }>;
  for (const row of rows) {
    if (phonesOverlap(phone, row.phone ?? "")) {
      return confirmedBlock(UNSUBSCRIBED_PHONE);
    }
  }
  if (rows.length >= OUTREACH_SCAN_LIMIT) {
    return uncertainBlock();
  }
  // No unsubscribed row for this phone: the contact itself may still carry
  // the flag or a DNC tag. A lookup error fails closed. The lookup takes
  // E.164, so coerce the raw identity phone first; a value the dialer
  // cannot coerce has no contact row to match.
  const e164 = coerceDialableE164(phone);
  if (e164) {
    try {
      if (await isContactDoNotContact(client, businessId, e164)) {
        return confirmedBlock(DO_NOT_CONTACT);
      }
    } catch {
      return uncertainBlock();
    }
  }
  return NOT_BLOCKED;
}
