/**
 * Prospecting: the sweep. One pass over every business the feature is on for.
 *
 * Call chain: pg_cron (every 5 min) -> Edge `outreach-sweep`
 *   -> POST /api/internal/outreach-sweep -> here.
 *
 * Four phases per business, each independently idempotent so the next tick
 * converges after any failure:
 *
 *   1. DISCOVER (once per UTC day) Places queries from the tenant's own
 *      targeting, filtered to prospects worth probing, filed as ledger rows.
 *   2. DRAFT probe each new prospect, find an address, compose the pitch.
 *      Manual mode stops here and waits for the owner.
 *   3. SEND (auto only, inside the window, under the cap) send from the
 *      tenant's own mailbox, then hand the prospect to the tenant's AiFlow for
 *      filing and the owner brief.
 *   4. FOLLOW-UP two later touches for prospects who went quiet: a day-3
 *      bump (no booking link, unique subject) then a day-10 last bump (link
 *      on when the tenant has one). Already-nudged rows from the old day-5
 *      path skip the first slot and can still get day-10.
 *
 * WHY THE SEND LIVES HERE AND NOT IN THE FLOW'S send_email STEP. The pitch
 * carries a legally required unsubscribe link and postal address. A flow step's
 * body is owner-editable copy, so putting the pitch there would make the
 * compliance footer something an owner could delete by accident. Composing and
 * sending in code makes the footer structural, and makes `sent_at` evidence (a
 * provider message id came back) rather than an inference. The flow still owns
 * everything after the send, which is what an owner should control.
 */

import { randomUUID } from "node:crypto";
import { getBusiness } from "@/lib/db/businesses";
import {
  placesQueriesPerDayForTier,
  postalAddressRequiredFor,
  prospectingAllowedForTier
} from "@/lib/plans/prospecting";
import { outreachSchedulingLink } from "@/lib/booking-page/prompt-line";
import {
  sendFromMailboxConnection,
  sendFromOwnerMailbox,
  type OwnerMailboxSendResult
} from "@/lib/email/owner-mailbox";
import { getWorkspaceOAuthConnection } from "@/lib/db/workspace-oauth-connections";
import {
  isEmailProviderConfigKey,
  providerFromKey,
  resolveEmailConnection
} from "@/lib/voice-tools/connections";
import { isDeadNangoWorkspaceTransport } from "@/lib/workspace/dead-nango";
import { rememberSentThread } from "@/lib/email-coworker/threads";
import {
  fetchInboxWithThreads,
  INBOX_LOOKBACK_MINUTES
} from "@/lib/email-coworker/mailbox";
import { processWebhookFlowEvent } from "@/lib/ai-flows/webhook-events";
import { PROSPECT_OUTREACH_SOURCE } from "@/lib/ai-flows/templates";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { recordSystemLog } from "@/lib/db/system-logs";
import { fireLifecycleStage } from "@/lib/pipelines/lifecycle-hooks";
import { coerceDialableE164 } from "../../../supabase/functions/_shared/ai_flows/engine";
import { findEngagedProspects } from "./engagement";
import { logger } from "@/lib/logger";
import {
  claimDiscoveryRun,
  claimProspectFollowup,
  countProspectsNudgedSince,
  countProspectsSentSince,
  countProspectsByStatus,
  countProspectsToRewrite,
  listProspectsContactedSince,
  existingProspectDomains,
  findProspectByDomain,
  findProspectByEmail,
  getOutreachSettings,
  getProspect,
  insertDraftedProspect,
  insertProspects,
  listActiveOutreachSettings,
  OUTREACH_ACTIVE_PAGE_SIZE,
  listProspectsByStatus,
  listProspectsDueForFollowup,
  listProspectsToProbe,
  listProspectsToRewrite,
  patchProspect,
  transitionProspect,
  tryTransitionProspect,
  unsubscribedProspectBlocks,
  upsertOutreachSettings,
  type FollowupStamp,
  type OutreachProspectRow,
  type OutreachProspectStatus,
  type OutreachSettingsRow
} from "./db";
import {
  buildQueryRotation,
  dayIndexFor,
  normalizeDomain,
  prospectsFromHits,
  rotationWindow,
  searchPlaces
} from "./discover";
import { hoursFindings, mergeHoursFindings, probeSite } from "./probe";
import {
  assembleBody,
  composePitch,
  isPitchable,
  leadFinding,
  pitchParagraphs,
  polishParagraphs,
  splitParagraphs,
  type PitchTenant
} from "./compose";
import { buildOutreachUnsubscribeUrl, isWithinSendWindow, utcDayStartIso } from "./compliance";
import { outreachRfcMessageId, scanOutreachInboxReplies } from "./inbound-reply";
import {
  FOLLOWUP_BATCH,
  followupAssembleOptions,
  followupDueWindows,
  followupParagraphs,
  followupSubjectFor,
  undoFollowupClaim,
  type FollowupStep
} from "./followup";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** Prospects probed per pass, as a multiple of the daily cap. */
export const DRAFT_BUDGET_MULTIPLIER = 2;

/** Floor on the per-pass draft budget, for tenants with a tiny cap. */
export const DRAFT_BUDGET_MIN = 4;

/**
 * Pages of active businesses one pass will walk. A safety rail against a
 * pathological read, not a product limit: at the page size this covers ten
 * thousand tenants with the feature switched on.
 */
export const MAX_ACTIVE_PAGES = 50;

export type OutreachSweepResult = {
  businesses: number;
  discovered: number;
  drafted: number;
  sent: number;
  nudged: number;
  /** Prospects retired without a send, with the honest reason. */
  skipped: number;
  /**
   * Conditions that stopped work without being failures: no Places key, no
   * targeting, cap reached, outside the window. Surfaced so the owner surface
   * can explain a quiet day instead of looking broken.
   */
  notes: Array<{ businessId: string; note: string }>;
  errors: Array<{ businessId: string; message: string }>;
};

export type OutreachSweepDeps = {
  client?: SupabaseClient;
  /**
   * Per-tenant VPS worker scope: when set, the sweep walks only this business
   * instead of the whole fleet. A VPS worker passes its own BUSINESS_ID; the
   * central cron pass omits it (all businesses) during migration. All other
   * gates (mode, send window, daily cap, mailbox) still apply to the tenant.
   */
  businessId?: string;
  now?: () => Date;
  placesApiKey?: string;
  appUrl?: string;
  searchPlacesImpl?: typeof searchPlaces;
  probeSiteImpl?: typeof probeSite;
  polishImpl?: typeof polishParagraphs;
  sendEmailImpl?: typeof sendFromOwnerMailbox;
  sendFromConnectionImpl?: typeof sendFromMailboxConnection;
  getMailboxConnectionImpl?: typeof getWorkspaceOAuthConnection;
  resolveEmailConnectionImpl?: typeof resolveEmailConnection;
  rememberThreadImpl?: typeof rememberSentThread;
  getBusinessImpl?: typeof getBusiness;
  schedulingLinkImpl?: typeof outreachSchedulingLink;
  processFlowEventImpl?: typeof processWebhookFlowEvent;
  recordEmailLogImpl?: typeof recordOutreachEmailLog;
  fireLifecycleStageImpl?: typeof fireLifecycleStage;
  findEngagedImpl?: typeof findEngagedProspects;
  /**
   * Inbox scan that records replies to outreach. Tests pass a no-op. The
   * production default reads the sending mailbox.
   */
  listInboxRepliesImpl?: (settings: OutreachSettingsRow, db: SupabaseClient) => Promise<void>;
};

/** Every dependency resolved once, so the phases below take no optionals. */
type Resolved = {
  db: SupabaseClient;
  businessId?: string;
  now: Date;
  placesApiKey: string;
  appUrl: string;
  searchPlaces: typeof searchPlaces;
  probeSite: typeof probeSite;
  polish: typeof polishParagraphs;
  sendEmail: typeof sendFromOwnerMailbox;
  sendFromConnection: typeof sendFromMailboxConnection;
  getMailboxConnection: typeof getWorkspaceOAuthConnection;
  resolveEmailConnection: typeof resolveEmailConnection;
  rememberThread: typeof rememberSentThread;
  getBusiness: typeof getBusiness;
  schedulingLink: typeof outreachSchedulingLink;
  processFlowEvent: typeof processWebhookFlowEvent;
  recordEmailLog: typeof recordOutreachEmailLog;
  fireLifecycleStage: typeof fireLifecycleStage;
  findEngaged: typeof findEngagedProspects;
  listInboxReplies: (settings: OutreachSettingsRow, db: SupabaseClient) => Promise<void>;
};

/* c8 ignore start -- production defaults; every test injects its own */
async function resolveDeps(deps: OutreachSweepDeps): Promise<Resolved> {
  return {
    db: deps.client ?? (await createSupabaseServiceClient()),
    businessId: deps.businessId,
    now: (deps.now ?? (() => new Date()))(),
    placesApiKey: deps.placesApiKey ?? process.env.GOOGLE_PLACES_API_KEY ?? "",
    appUrl: deps.appUrl ?? process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000",
    searchPlaces: deps.searchPlacesImpl ?? searchPlaces,
    probeSite: deps.probeSiteImpl ?? probeSite,
    polish: deps.polishImpl ?? polishParagraphs,
    sendEmail: deps.sendEmailImpl ?? sendFromOwnerMailbox,
    sendFromConnection: deps.sendFromConnectionImpl ?? sendFromMailboxConnection,
    getMailboxConnection: deps.getMailboxConnectionImpl ?? getWorkspaceOAuthConnection,
    resolveEmailConnection: deps.resolveEmailConnectionImpl ?? resolveEmailConnection,
    rememberThread: deps.rememberThreadImpl ?? rememberSentThread,
    getBusiness: deps.getBusinessImpl ?? getBusiness,
    schedulingLink: deps.schedulingLinkImpl ?? outreachSchedulingLink,
    processFlowEvent: deps.processFlowEventImpl ?? processWebhookFlowEvent,
    recordEmailLog: deps.recordEmailLogImpl ?? recordOutreachEmailLog,
    fireLifecycleStage: deps.fireLifecycleStageImpl ?? fireLifecycleStage,
    findEngaged: deps.findEngagedImpl ?? findEngagedProspects,
    listInboxReplies:
      deps.listInboxRepliesImpl ??
      (async (settings, db) => {
        const chosen = settings.from_connection_id?.trim();
        let provider: "google" | "microsoft" | null = null;
        let link: { connectionId: string; providerConfigKey: string } | null = null;
        if (chosen) {
          const row = await getWorkspaceOAuthConnection(settings.business_id, chosen, db);
          if (
            row &&
            isEmailProviderConfigKey(row.provider_config_key) &&
            !isDeadNangoWorkspaceTransport(row.transport)
          ) {
            provider = providerFromKey(row.provider_config_key);
            link = {
              connectionId: row.connection_id,
              providerConfigKey: row.provider_config_key
            };
          }
        } else {
          const conn = await resolveEmailConnection(settings.business_id);
          if (conn) {
            provider = conn.provider;
            link = {
              connectionId: conn.connectionId,
              providerConfigKey: conn.providerConfigKey
            };
          }
        }
        if (!provider || !link) return;
        const since = Date.now() - INBOX_LOOKBACK_MINUTES * 60_000;
        const messages = await fetchInboxWithThreads(settings.business_id, provider, link, since);
        await scanOutreachInboxReplies(settings.business_id, messages, db);
      })
  };
}
/* c8 ignore stop */

/**
 * Log the send onto `email_log` so it appears on the owner's Emails page beside
 * every other coworker email. Best-effort: the mail has already gone, and a
 * logging failure must not make the ledger claim it has not.
 */
export async function recordOutreachEmailLog(
  db: SupabaseClient,
  args: {
    businessId: string;
    to: string;
    from: string;
    subject: string;
    body: string;
    providerMessageId: string | null;
    /** Provider conversation id, so a later reply matches the thread. */
    threadId?: string | null;
    /** RFC Message-Id we set on the send, so In-Reply-To can find it. */
    messageRef?: string | null;
  }
): Promise<void> {
  const threadId = args.threadId?.trim() ?? "";
  const messageRef = args.messageRef?.trim() ?? "";
  const { error } = await db.from("email_log").insert({
    business_id: args.businessId,
    direction: "outbound",
    to_email: args.to,
    from_email: args.from,
    subject: args.subject,
    body_preview: args.body.slice(0, 500),
    source: "owner_mailbox",
    provider_message_id: args.providerMessageId,
    ...(threadId ? { thread_id: threadId } : {}),
    ...(messageRef ? { message_ref: messageRef } : {})
  });
  if (error) logger.warn("outreach: email_log insert failed", { error: error.message });
}

/** The tenant identity every pitch is written from. */
async function resolveTenant(
  settings: OutreachSettingsRow,
  r: Resolved
): Promise<
  | { tenant: PitchTenant; timeZone: string | null; placesQueriesPerDay: number }
  | { missing: string; blockedBy: "tier" | "config" }
> {
  const business = await r.getBusiness(settings.business_id, r.db);
  if (!business) return { missing: "business row is gone", blockedBy: "config" };
  // Downgrade after switching Prospecting on: leave settings alone, but stop
  // spending Places/AI/Resend until they upgrade again. blockedBy carries the
  // classification so callers never have to infer it from the note's wording.
  if (!prospectingAllowedForTier(business.tier)) {
    return { missing: "prospecting requires the Standard plan", blockedBy: "tier" };
  }
  // The footer address: what the owner typed into the Prospecting panel, then
  // the business profile address, but the FALLBACK BELONGS TO THE WAIVER, not
  // to everyone. A tier that must type one is blocked without it even when a
  // profile address exists, for three reasons that are really one: the panel's
  // blocker (describeBlockers) names the typed field, the DB check constraint
  // requires the typed field, and a page that says outreach cannot run while
  // the sweep sends anyway is the worst of the available behaviors. It also
  // catches the downgrade: Enterprise to Standard leaves a stale
  // postal_address_exempt behind, and the tier is re-read here, so those sends
  // stop instead of quietly riding the profile address. HQ is waived by
  // business id as well (postalAddressRequiredFor), so a Standard label on
  // that row does not put the blocker back.
  const typedAddress = settings.postal_address?.trim() ?? "";
  const exempt = !postalAddressRequiredFor(settings.business_id, business.tier);
  const postalAddress = typedAddress || (exempt ? (business.address ?? "").trim() : "");
  if (!postalAddress && !exempt) {
    return { missing: "no postal address configured", blockedBy: "config" };
  }
  const valueProp = settings.value_prop?.trim() ?? "";
  if (!valueProp) return { missing: "no value proposition configured", blockedBy: "config" };
  // The outreach-specific link: straight to the meeting the owner named,
  // rather than the page's "what would you like to book?" chooser.
  const link = await r
    .schedulingLink(settings.business_id, settings.booking_meeting_type_id)
    .catch(() => null);
  return {
    tenant: {
      name: business.name.trim(),
      valueProp,
      website: (business as { website_url?: string | null }).website_url?.trim() || null,
      bookingUrl: link?.url ?? null,
      bookingLinkOnFirstTouch: settings.booking_link_on_first_touch,
      senderName: settings.sender_name?.trim() || null,
      postalAddress
    },
    timeZone: business.timezone ?? null,
    // The tier sets how many paid Places queries today's discovery may buy,
    // resolved here because this is the one place the business row is read.
    placesQueriesPerDay: placesQueriesPerDayForTier(business.tier)
  };
}

/** Phase 1: buy the day's Places queries and file what comes back. */
async function discoverForBusiness(
  settings: OutreachSettingsRow,
  r: Resolved,
  result: OutreachSweepResult,
  queriesPerDay: number
): Promise<void> {
  if (!r.placesApiKey) {
    result.notes.push({ businessId: settings.business_id, note: "no Places API key configured" });
    return;
  }
  const rotation = buildQueryRotation(settings.search_terms, settings.cities);
  if (rotation.length === 0) {
    result.notes.push({
      businessId: settings.business_id,
      note: "no search terms or cities configured"
    });
    return;
  }
  // Claim the day BEFORE the queries, in one atomic write. These calls cost
  // money twice over if this is wrong: a crash halfway through must not let the
  // next tick re-buy the same searches, and two overlapping passes must not
  // both buy them either. At-most-once beats at-least-once when the retry is
  // billable, so the loser of the claim simply skips discovery this pass.
  const claimed = await claimDiscoveryRun(
    settings.business_id,
    r.now.toISOString(),
    utcDayStartIso(r.now),
    r.db
  );
  if (!claimed) return;
  for (const slot of rotationWindow(rotation, dayIndexFor(r.now), queriesPerDay)) {
    const hits = await r.searchPlaces(r.placesApiKey, slot.query);
    const candidates = prospectsFromHits(hits, slot.vertical, slot.city);
    const suppressed = await existingProspectDomains(
      settings.business_id,
      candidates.map((c) => c.domain),
      r.db
    );
    const fresh = [];
    for (const candidate of candidates) {
      if (suppressed.has(candidate.domain)) continue;
      // A new domain can still be the same phone as someone who already
      // unsubscribed. The ledger is the suppression list.
      const block = await unsubscribedProspectBlocks(
        settings.business_id,
        { phone: candidate.phone },
        r.db
      );
      if (block.blocked) continue;
      fresh.push(candidate);
    }
    const inserted = await insertProspects(
      fresh.map((c) => ({
        business_id: settings.business_id,
        domain: c.domain,
        business_name: c.businessName,
        website: c.website,
        // Null rather than blank when Places had no number, so "has a phone"
        // stays a single question downstream.
        phone: c.phone || null,
        vertical: c.vertical,
        city: c.city,
        // Free with the query we already pay for: hours ground the after-hours
        // finding, and the review count orders which prospects get probed.
        google_hours: c.openingHours,
        rating: c.rating,
        review_count: c.reviewCount
      })),
      r.db
    );
    result.discovered += inserted.length;
  }
}

/** Phase 2: probe, find an address, compose. Retires what cannot be pitched. */
async function draftForBusiness(
  settings: OutreachSettingsRow,
  tenant: PitchTenant,
  r: Resolved,
  result: OutreachSweepResult
): Promise<void> {
  const budget = Math.max(DRAFT_BUDGET_MIN, settings.daily_cap * DRAFT_BUDGET_MULTIPLIER);
  const pending = await listProspectsToProbe(settings.business_id, budget, r.db);

  for (const prospect of pending) {
    const retire = async (detail: string): Promise<void> => {
      await patchProspect(
        settings.business_id,
        prospect.id,
        { status: "skipped", status_detail: detail },
        r.db
      );
      result.skipped += 1;
    };

    const probed = await r.probeSite(
      prospect.website ?? `https://${prospect.domain}`,
      prospect.domain
    );
    if (!probed.reachable) {
      await retire(probed.failure ?? "site unreadable");
      continue;
    }
    if (!probed.email) {
      await retire("no published contact address");
      continue;
    }
    const suppressedContact = await unsubscribedProspectBlocks(
      settings.business_id,
      { email: probed.email, phone: prospect.phone, contactId: prospect.contact_id },
      r.db
    );
    if (suppressedContact.blocked) {
      // A read we could not finish is not an opt-out. Leaving the row where
      // it is lets the next pass try again. Retiring it would skip a real
      // prospect forever because one query failed.
      if (!suppressedContact.uncertain) await retire(suppressedContact.detail);
      continue;
    }
    // Google's opening hours beat a regex over the prospect's markup, which
    // finds nothing on any site that renders its hours in JavaScript. The
    // site's own findings still supply everything Google cannot see.
    const findings = mergeHoursFindings(probed.findings, hoursFindings(prospect.google_hours));
    if (!isPitchable(findings)) {
      await retire("nothing checkable to say about their site");
      continue;
    }
    // Claiming the address can lose to the partial unique index when another
    // prospect of this business already fronts it (a shared owner, or one
    // agency running both sites). That is a duplicate to retire, not an error.
    const claimed = await patchProspect(
      settings.business_id,
      prospect.id,
      { email: probed.email, findings },
      r.db
    );
    if (!claimed) {
      await retire("another prospect already uses this address");
      continue;
    }

    const unsubscribeUrl = buildOutreachUnsubscribeUrl(
      r.appUrl,
      settings.business_id,
      prospect.id
    );
    const pitchProspect = {
      businessName: prospect.business_name,
      city: prospect.city,
      findings
    };
    // isPitchable already proved a lead finding with an honest opening exists,
    // so composePitch cannot come back empty here.
    const deterministic = composePitch(
      tenant,
      pitchProspect,
      unsubscribeUrl
    ) as { subject: string; body: string };
    const lead = leadFinding(findings) as { code: string; detail: string };
    // Polish the middle only, then re-assemble: the footer never reaches a
    // model, so it cannot be reworded away.
    const polished = await r.polish(
      settings.business_id,
      pitchParagraphs(tenant, pitchProspect, lead)
    );
    // Guarded on the row still being `discovered`, not a blind write.
    // A pass takes seconds per prospect (a probe, then a model call), and the
    // owner can retire this whole trade while it runs. An unguarded write would
    // finish composing and move a just-skipped prospect BACK to `drafted`, and
    // in automatic mode that draft then goes out: the trade the owner called
    // off gets emailed anyway. Losing the claim means somebody else moved the
    // row on purpose, so the compose is dropped rather than counted.
    const drafted = await transitionProspect(
      settings.business_id,
      prospect.id,
      "discovered",
      {
        status: "drafted",
        status_detail: null,
        drafted_at: r.now.toISOString(),
        pitch_subject: deterministic.subject,
        // Stored apart from the body so the owner can edit the writing without
        // ever holding the footer: see editProspectDraft.
        pitch_paragraphs: polished.join("\n\n"),
        pitch_body: assembleBody(tenant, polished, unsubscribeUrl)
      },
      r.db
    );
    if (!drafted) {
      result.notes.push({
        businessId: settings.business_id,
        note: `${prospect.domain}: retired while it was being drafted`
      });
      continue;
    }
    result.drafted += 1;
  }
}

/**
 * Phase 3: send first pitches, up to `allowance`. Returns how many went out so
 * the caller can spend what is left of the cap on follow-ups.
 */
async function sendForBusiness(
  settings: OutreachSettingsRow,
  tenant: PitchTenant,
  r: Resolved,
  result: OutreachSweepResult,
  allowance: number
): Promise<number> {
  const drafted = await listProspectsByStatus(settings.business_id, ["drafted"], allowance, r.db);
  let sentThisPass = 0;

  for (const prospect of drafted) {
    // A drafted row should always carry an address and pitch text. If one
    // somehow does not, it is recorded as failed rather than sent with an
    // empty subject: a blank cold email is worse than none, and a silent
    // fallback would hide whatever produced the bad row.
    const to = prospect.email;
    const subject = prospect.pitch_subject?.trim();
    const body = prospect.pitch_body?.trim();
    if (!to || !subject || !body) {
      await recordSendFailure(
        settings,
        prospect,
        r,
        "sent_at",
        "draft is missing its address or pitch text"
      );
      continue;
    }
    const sent = await deliverPitch(settings, tenant, prospect, r, {
      to,
      subject,
      body,
      stamp: "sent_at"
    });
    if (!sent) continue;
    result.sent += 1;
    sentThisPass += 1;
    await handOffToFlow(settings, prospect, r, result, { email: to, subject });
  }
  return sentThisPass;
}

/**
 * How far back the reconcile phase looks. Long enough to cover a send whose
 * contact was filed late (or not at all, until the owner switched their
 * outreach flow on), short enough that the work stays a handful of indexed
 * reads per pass.
 */
const CONTACTED_RECONCILE_DAYS = 3;

/** Ceiling on one reconcile pass, so a busy tenant cannot stall the sweep. */
const CONTACTED_RECONCILE_LIMIT = 100;

/**
 * How long a prospect may have no contact row before we stop waiting for one.
 *
 * The filing race is about a minute (a 00:55:59 send produced a 00:57:02
 * contact), so half an hour is generous. Past it, "no contact" is not a race,
 * it is an answer: the tenant's outreach flow is off, or filing failed, or the
 * number will not normalize. Those rows must still be stamped, or they collect
 * at the head of an oldest-first, capped queue and starve every prospect behind
 * them, whose contacts DO exist, until those age out of the window in New Lead.
 */
const CONTACTED_RACE_GRACE_MS = 30 * 60 * 1000;

/**
 * Move emailed prospects to the Contacted stage on the owner's board.
 *
 * Why this is a separate phase and not part of the send. The board is keyed on
 * CONTACTS, and a cold-emailed prospect has none at the moment the mail leaves:
 * the outreach flow files them asynchronously, about a minute later (measured:
 * a send at 00:55:59 produced a contact at 00:57:02). Firing the stage inside
 * the send would find nothing to tag, and the flow would then file them as
 * "New Lead", where they would sit next to leads nobody has touched while the
 * Contacted column read zero.
 *
 * So it runs on the NEXT pass, over everything emailed recently, and is safe to
 * repeat: `applyLifecycleStage` is forward-only, so a prospect already at
 * Contacted or beyond costs one read and no write, and one who has since
 * replied is never dragged back. It also backfills, which is what makes this a
 * fix for the sends that already happened rather than only for future ones.
 *
 * Tenants without a Contacted stage get nothing, by the same rule: the stage
 * has to exist, because a stage IS a tag and inventing one writes junk.
 */
async function reconcileContactedForBusiness(
  settings: OutreachSettingsRow,
  r: Resolved,
  result: OutreachSweepResult
): Promise<void> {
  const since = new Date(
    r.now.getTime() - CONTACTED_RECONCILE_DAYS * 24 * 60 * 60 * 1000
  ).toISOString();
  // The WHOLE phase is wrapped, not just the per-prospect move. It runs before
  // the send, so anything that escapes stops the mail, and the list read is as
  // able to throw as the move is. The board is cosmetic; the mail is the job.
  try {
    const contacted = await listProspectsContactedSince(
      settings.business_id,
      since,
      CONTACTED_RECONCILE_LIMIT,
      r.db
    );
    for (const prospect of contacted) {
      const outcome = await r.fireLifecycleStage(
        settings.business_id,
        prospect.phone,
        "contacted",
        { dedupeSuffix: prospect.id }
      );
      // Every outcome except "no contact" is final (moved, already past it, no
      // such stage, a teammate, the feature switched off), so stamping keeps
      // the row out of a queue it would otherwise clog.
      //
      // "No contact" is the one that might still be the filing race, and it is
      // only retried while it plausibly IS one. Left null forever it would be
      // worse than not stamping at all: a tenant with their outreach flow off
      // never files ANY contact, so every one of their sends would pile up at
      // the head of an oldest-first capped queue and starve the prospects
      // behind them whose contacts do exist.
      const stillRacing =
        outcome === "no_contact" &&
        (prospect.sent_at ?? "") > new Date(r.now.getTime() - CONTACTED_RACE_GRACE_MS).toISOString();
      if (stillRacing) continue;
      await patchProspect(
        settings.business_id,
        prospect.id,
        { contacted_stage_at: r.now.toISOString() },
        r.db
      );
    }
  } catch (err) {
    result.notes.push({
      businessId: settings.business_id,
      note: `could not move emailed prospects to Contacted: ${
        err instanceof Error ? err.message : String(err)
      }`.slice(0, 200)
    });
  }
}

/** Phase 4: the two later touches, for prospects who went quiet. */
async function nudgeForBusiness(
  settings: OutreachSettingsRow,
  tenant: PitchTenant,
  r: Resolved,
  result: OutreachSweepResult,
  allowance: number
): Promise<void> {
  const due = await listDueFollowups(settings.business_id, r, allowance);
  // Silence is what schedules this mail, and `replied_at` only ever hears
  // EMAIL. Ask the other two ways a prospect can have answered (they booked
  // from the link the pitch carried, or their card has moved past Contacted)
  // before writing to somebody who has already met us. Checked BEFORE the
  // claim so the common case never claims and undoes.
  const engagement = await r.findEngaged(
    settings.business_id,
    due.map((d) => d.prospect),
    r.db
  );
  if (engagement.readFailed) {
    // Fail-safe: suppress rather than risk mailing a customer. Nothing is
    // stamped, so the same prospects are due again on the next pass; only a
    // persistent failure stops follow-ups, and this note is how that shows.
    result.notes.push({
      businessId: settings.business_id,
      note: "held this pass's follow-ups: could not confirm whether these prospects had already booked or replied"
    });
    return;
  }

  for (const { prospect, step } of due) {
    const to = prospect.email;
    // Same reasoning as the send phase: no address means nothing to do, and
    // silently "succeeding" would burn this step on an email nobody can get.
    if (!to) continue;
    if (engagement.engaged.has(prospect.id)) {
      // RETIRE the row, do not just skip it. The due query is oldest-first
      // and capped at FOLLOWUP_BATCH, so a handful of booked leads left at
      // `status = 'sent'` would win every slot on every pass and starve the
      // silent prospects behind them until those aged out of the window
      // unnudged. That is the same starvation `reconcileContactedForBusiness`
      // documents a few functions up, and leaving it unstamped walked
      // straight back into it (Bugbot, PR #1571).
      //
      // Stamped as `replied` rather than a follow-up stamp, because that is
      // what happened: this ledger's "replied" means the prospect ANSWERED
      // the outreach, and `noteProspectReply` writes the same pair for the
      // email case. Booking a call is an answer. Follow-up stamps stay null,
      // so the remaining steps are still theirs if the owner ever wants them.
      await patchProspect(
        settings.business_id,
        prospect.id,
        { status: "replied", replied_at: r.now.toISOString() },
        r.db
      );
      result.skipped += 1;
      continue;
    }
    const unsubscribeUrl = buildOutreachUnsubscribeUrl(
      r.appUrl,
      settings.business_id,
      prospect.id
    );
    const body = assembleBody(
      tenant,
      followupParagraphs(step, prospect.business_name, prospect.vertical),
      unsubscribeUrl,
      followupAssembleOptions(step)
    );
    const sent = await deliverPitch(settings, tenant, prospect, r, {
      to,
      subject: followupSubjectFor(step, prospect.id, prospect.pitch_subject),
      body,
      stamp: step === 1 ? "followup_1_at" : "followup_2_at"
    });
    if (sent) result.nudged += 1;
  }
}

/**
 * Day-10 first (older, closer to going stale), then fill the rest of the
 * batch with day-3. Windows do not overlap, so a catch-up prospect who is
 * already past day 10 is only mailed the last bump, not a stacked pair.
 */
async function listDueFollowups(
  businessId: string,
  r: Resolved,
  allowance: number
): Promise<Array<{ prospect: OutreachProspectRow; step: FollowupStep }>> {
  const windows = followupDueWindows(r.now);
  const dueLater = await listProspectsDueForFollowup(
    businessId,
    "followup_2_at",
    {
      sentAfterIso: windows.staleIso,
      sentBeforeIso: windows.day10Iso,
      sentAfterInclusive: true
    },
    allowance,
    r.db
  );
  const remaining = allowance - dueLater.length;
  const dueEarly =
    remaining > 0
      ? await listProspectsDueForFollowup(
          businessId,
          "followup_1_at",
          {
            sentAfterIso: windows.day10Iso,
            sentBeforeIso: windows.day3Iso,
            sentAfterInclusive: false
          },
          remaining,
          r.db
        )
      : [];
  const laterIds = new Set(dueLater.map((p) => p.id));
  return [
    ...dueLater.map((prospect) => ({ prospect, step: 2 as const })),
    ...dueEarly
      .filter((p) => !laterIds.has(p.id))
      .map((prospect) => ({ prospect, step: 1 as const }))
  ];
}

type PitchStamp = "sent_at" | FollowupStamp;

/**
 * Claim the prospect, send the mail, log it. The claim comes FIRST and is
 * guarded on the status we expect, so two overlapping sweeps cannot both mail
 * one prospect; a send that then fails is recorded as failed rather than
 * silently retried, because a duplicate cold email is a spam complaint while a
 * missed one costs nothing.
 */
async function deliverPitch(
  settings: OutreachSettingsRow,
  tenant: PitchTenant,
  prospect: OutreachProspectRow,
  r: Resolved,
  mail: {
    to: string;
    subject: string;
    body: string;
    stamp: PitchStamp;
  }
): Promise<boolean> {
  const to = mail.to;
  // Two different atomic claims, because the two kinds of send have
  // different invariants. A first pitch is guarded on the STATUS moving
  // (drafted to sent), which no second pass can repeat. A follow-up leaves
  // the status alone, so the guard has to be that step's stamp still null,
  // checked inside the same UPDATE that sets it, or two overlapping passes
  // both send the same bump.
  const claimed =
    mail.stamp === "sent_at"
      ? await transitionProspect(
          settings.business_id,
          prospect.id,
          "drafted",
          { status: "sent", sent_at: r.now.toISOString() },
          r.db
        )
      : await claimProspectFollowup(
          settings.business_id,
          prospect.id,
          mail.stamp,
          r.now.toISOString(),
          r.db
        );
  if (!claimed) return false;

  // LAST-MILE SUPPRESSION RE-CHECK, immediately before the provider call and
  // after the claim. The claim is guarded on status, so an opt-out that lands
  // BEFORE it loses cleanly; one that lands just after it would otherwise be
  // ignored, and the mail would go to somebody who has already asked to stop.
  // Same shape as the campaign sweep's re-check, and the same reason.
  //
  // This narrows the window rather than closing it: an opt-out arriving in the
  // milliseconds between this read and the provider accepting the message
  // cannot be caught without a transaction spanning an external API. What it
  // does guarantee is that no LATER send follows, and that the ledger does not
  // claim a send that was abandoned here.
  const current = await getProspect(settings.business_id, prospect.id, r.db);
  if (!current) {
    // The row went away between the claim and this read (an owner deletion, a
    // cascade). The undo writes to nothing in that case, and it is issued
    // anyway so that EVERY abort path undoes its own claim: an invariant that
    // holds by construction beats one that holds because of an argument about
    // which reads can return null.
    await patchProspect(
      settings.business_id,
      prospect.id,
      mail.stamp === "sent_at"
        ? { sent_at: null, status: "drafted" }
        : undoFollowupClaim(mail.stamp, prospect),
      r.db
    );
    return false;
  }
  const optedOut = current.status === "unsubscribed";
  const answered = current.replied_at !== null;
  if (optedOut || answered) {
    // Undo the claim to the state the abort reason implies, not just the
    // stamp. Clearing `sent_at` alone could leave a row reading `sent` with no
    // send behind it: invisible to the drafted queue, unsendable, and counted
    // as outreach by the funnel.
    await patchProspect(
      settings.business_id,
      prospect.id,
      mail.stamp === "sent_at"
        ? { sent_at: null, status: optedOut ? "unsubscribed" : "replied" }
        : undoFollowupClaim(mail.stamp, current),
      r.db
    );
    return false;
  }

  // A different ledger row can already be unsubscribed for this email or
  // phone. Same bias as the claim re-check: do not send, and do not leave
  // the row on `sent` where a follow-up would find it.
  const suppressedContact = await unsubscribedProspectBlocks(
    settings.business_id,
    { email: current.email, phone: current.phone, contactId: current.contact_id },
    r.db
  );
  if (suppressedContact.blocked) {
    if (suppressedContact.uncertain) {
      await patchProspect(
        settings.business_id,
        prospect.id,
        mail.stamp === "sent_at"
          ? { sent_at: null, status: "drafted" }
          : undoFollowupClaim(mail.stamp, current),
        r.db
      );
      return false;
    }
    const detail = suppressedContact.detail;
    await patchProspect(
      settings.business_id,
      prospect.id,
      mail.stamp === "sent_at"
        ? { sent_at: null, status: "skipped", status_detail: detail }
        : { status: "skipped", status_detail: detail, ...undoFollowupClaim(mail.stamp, current) },
      r.db
    );
    return false;
  }

  try {
    const messageRef = outreachRfcMessageId();
    const outcome = await sendThroughConfiguredMailbox(settings, r, {
      toEmail: to,
      subject: mail.subject,
      bodyText: mail.body,
      outboundMessageId: messageRef
    });
    if (!outcome.ok) {
      await recordSendFailure(settings, prospect, r, mail.stamp, outcome.detail);
      return false;
    }
    await r.recordEmailLog(r.db, {
      businessId: settings.business_id,
      to,
      // The send result reports the mailbox address the mail left from; only
      // a legacy connection with no address in its metadata falls back to who
      // signed the mail: the configured sender, else the business.
      from: outcome.fromEmail ?? (settings.sender_name?.trim() || tenant.name),
      subject: mail.subject,
      body: mail.body,
      providerMessageId: outcome.messageId,
      threadId: outcome.threadId,
      // Graph sendMail cannot carry a Message-ID we choose, and the send
      // returns no id. Storing the one we minted would never match a reply's
      // In-Reply-To. Gmail's MIME send is the path that actually stamps it.
      // An Outlook reply is recorded by the sender address when the message
      // itself is a reply. A newsletter from that address is not.
      ...(outcome.provider === "google" ? { messageRef } : {})
    });
    // Hand the thread to the email coworker, which is what lets a prospect's
    // REPLY be read at all: it polls owned threads, answers in-thread, can book
    // the call, and marks this prospect replied so no follow-up talks over
    // them. Gmail returns the conversation id on send; Graph returns no body,
    // so Microsoft tenants send fine and the coworker does not own the thread
    // (the same limitation the email coworker documents). The inbox scan still
    // records the reply when it is a reply and the sender is a prospect we mailed.
    //
    // Follow-ups use a unique subject and do not pass threadId / In-Reply-To,
    // so Gmail starts a new conversation. rememberThread records THAT new
    // thread, which is how a reply to the bump is still read.
    if (outcome.threadId) {
      await r.rememberThread(
        {
          businessId: settings.business_id,
          provider: outcome.provider,
          threadId: outcome.threadId,
          subject: mail.subject,
          correspondentEmail: to,
          sentMessageRef: outcome.messageId
        },
        r.db
      );
    }
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await recordSendFailure(settings, prospect, r, mail.stamp, message.slice(0, 300));
    return false;
  }
}

/**
 * Is there a mailbox to send from at all, before anything is claimed?
 *
 * Without this the answer arrived one prospect at a time, and destructively: a
 * tenant with no connected mailbox (or a pinned one since disconnected) had
 * every draft claimed, attempted, and stamped `failed`, which is terminal. A
 * whole queue could burn down over a few passes, and the owner's only clue was
 * a funnel where drafted fell and failed rose. A missing mailbox is a
 * configuration problem, not a per-prospect delivery failure, so it stops the
 * pass with a note and leaves the drafts exactly where they are.
 *
 * Checked with the same two lookups the send path itself uses, so the two
 * cannot disagree about whether a mailbox is usable.
 */
async function outreachMailboxMissing(
  settings: OutreachSettingsRow,
  r: Resolved
): Promise<string | null> {
  const chosen = settings.from_connection_id?.trim();
  if (!chosen) {
    const conn = await r.resolveEmailConnection(settings.business_id);
    return conn ? null : "no mailbox connected to send from";
  }
  const row = await r.getMailboxConnection(settings.business_id, chosen);
  if (
    !row ||
    !isEmailProviderConfigKey(row.provider_config_key) ||
    isDeadNangoWorkspaceTransport(row.transport)
  ) {
    return "the mailbox chosen for outreach is no longer connected";
  }
  return null;
}

/**
 * Send through the mailbox the owner PICKED for outreach when they picked one,
 * and the business's default email connection otherwise.
 *
 * A tenant with several connected mailboxes (a personal one and a shared
 * sales@, say) cares which address a cold email comes from: it is the address
 * replies land in and the domain whose reputation is at stake. Storing that
 * choice and then ignoring it would silently send from the wrong place.
 *
 * The send-as alias rides BOTH paths. Which mailbox sends and which address it
 * sends as are separate choices (a mailbox picked for outreach can still
 * correspond from an alias), so the alias is applied after the mailbox is
 * resolved, whichever way it was resolved. Null means the provider picks, the
 * behavior from before there was an alias to name.
 */
async function sendThroughConfiguredMailbox(
  settings: OutreachSettingsRow,
  r: Resolved,
  mail: { toEmail: string; subject: string; bodyText: string; outboundMessageId?: string }
): Promise<OwnerMailboxSendResult> {
  const args = { ...mail, sendAs: settings.send_as_email?.trim() || null };
  const chosen = settings.from_connection_id?.trim();
  if (!chosen) return r.sendEmail(settings.business_id, args);
  const row = await r.getMailboxConnection(settings.business_id, chosen);
  // A deleted or reconnected mailbox leaves a stale id. Falling back to the
  // default would send from an address the owner did not choose, so this fails
  // instead and the ledger records why.
  if (
    !row ||
    !isEmailProviderConfigKey(row.provider_config_key) ||
    isDeadNangoWorkspaceTransport(row.transport)
  ) {
    return { ok: false, detail: "email_not_connected" };
  }
  return r.sendFromConnection(
    settings.business_id,
    {
      provider: providerFromKey(row.provider_config_key),
      providerConfigKey: row.provider_config_key,
      connectionId: row.connection_id
    },
    args
  );
}

/**
 * Undo the optimistic claim, and undo the RIGHT one.
 *
 * A failed FIRST pitch clears `sent_at` and marks the row failed: a row left
 * stamped would count against the daily cap and read as outreach that never
 * happened, which is the drafted-versus-sent confusion this ledger exists to
 * avoid.
 *
 * A failed FOLLOW-UP is a different situation, and treating it like the first
 * case corrupts the ledger: the original pitch really did go out, so marking
 * the row failed and clearing `sent_at` would erase a real send, drop the
 * day's send count, and burn that step on an email nobody received. Only that
 * step's stamp is released (and `nudged_at` restored to the earlier step, if
 * any), which leaves the row exactly as it was before the attempt and lets a
 * later pass retry until the prospect ages out of the follow-up window.
 */
async function recordSendFailure(
  settings: OutreachSettingsRow,
  prospect: OutreachProspectRow,
  r: Resolved,
  stamp: PitchStamp,
  detail: string
): Promise<void> {
  await patchProspect(
    settings.business_id,
    prospect.id,
    stamp === "sent_at"
      ? { status: "failed", status_detail: detail, sent_at: null }
      : { status_detail: detail, ...undoFollowupClaim(stamp, prospect) },
    r.db
  );
}

/**
 * Hand the contacted prospect to the tenant's own AiFlow: filing, tagging, the
 * owner brief, and whatever else the owner added. Best-effort by contract, and
 * deliberately AFTER the send: the mail is what matters, and a tenant with no
 * outreach flow installed still gets working outreach.
 */
async function handOffToFlow(
  settings: OutreachSettingsRow,
  prospect: OutreachProspectRow,
  r: Resolved,
  result: OutreachSweepResult,
  mail: { email: string; subject: string }
): Promise<void> {
  try {
    const outcome = await r.processFlowEvent(
      settings.business_id,
      {
        source: PROSPECT_OUTREACH_SOURCE,
        eventId: `outreach:${prospect.id}`,
        data: {
          prospect_name: prospect.business_name,
          prospect_email: mail.email,
          // Places supplies a phone for most prospects but not all, and the
          // flow's filing steps are gated on the extractor's literal 'none'
          // sentinel. A BLANK is the trap here: it is neither null nor 'none',
          // so it would sail through the gate and file a contact with no phone
          // into a phone-keyed CRM.
          prospect_phone: prospect.phone?.trim() || "none",
          prospect_domain: prospect.domain,
          prospect_city: prospect.city,
          prospect_vertical: prospect.vertical,
          pitch_subject: mail.subject
        }
      },
      r.db,
      // Platform-generated hand-off after our own outreach send, not an
      // external webhook: the Standard-tier webhook gate must not block it.
      { origin: "internal" }
    );
    // Ask the MATCHER, not a flow count: a tenant can have other webhook flows
    // enabled while the prospect follow-through one is missing or switched off,
    // and then nothing files the prospect and nobody is told. `flowsMatched`
    // counts flows whose conditions actually matched this event, so zero means
    // exactly "no flow handled it". A positive match with nothing enqueued is a
    // redelivery of an event already handled, which is fine.
    if (outcome.flowsMatched === 0) {
      result.notes.push({
        businessId: settings.business_id,
        note: "no flow matched, so the prospect was emailed but not filed"
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn("outreach: flow hand-off failed", {
      businessId: settings.business_id,
      error: message
    });
    result.notes.push({
      businessId: settings.business_id,
      note: `flow hand-off failed: ${message.slice(0, 120)}`
    });
  }
}

export type SendNowResult =
  | { ok: true; notes: string[] }
  | {
      ok: false;
      reason:
        | "not_found"
        | "not_drafted"
        | "cap_reached"
        | "not_configured"
        | "tier_blocked"
        | "no_mailbox"
        | "send_failed";
      detail?: string;
    };

/**
 * Send ONE drafted prospect right now, because the owner pressed Send in manual
 * mode. Shares the whole send path with the sweep (same claim, same mailbox,
 * same email_log write, same flow hand-off), so a manual send and an automatic
 * one are the same event with the same audit trail.
 *
 * The send WINDOW is deliberately not enforced: the owner is choosing this
 * moment. The daily cap still is, because deliverability is physics rather than
 * policy, and a burst is what gets a sending domain filtered.
 */
export async function sendProspectNow(
  businessId: string,
  prospectId: string,
  deps: OutreachSweepDeps = {}
): Promise<SendNowResult> {
  const r = await resolveDeps(deps);
  const settings = await getOutreachSettings(businessId, r.db);
  if (!settings) return { ok: false, reason: "not_configured" };
  const resolved = await resolveTenant(settings, r);
  if ("missing" in resolved) {
    // Classified by the discriminant, not by matching the note's copy: a
    // wording tweak must never silently turn this 403 into "finish setting
    // up Prospecting first".
    if (resolved.blockedBy === "tier") {
      return { ok: false, reason: "tier_blocked", detail: resolved.missing };
    }
    return { ok: false, reason: "not_configured", detail: resolved.missing };
  }

  const prospect = await getProspect(businessId, prospectId, r.db);
  if (!prospect) return { ok: false, reason: "not_found" };
  if (prospect.status !== "drafted") return { ok: false, reason: "not_drafted" };
  const to = prospect.email;
  const subject = prospect.pitch_subject?.trim();
  const body = prospect.pitch_body?.trim();
  if (!to || !subject || !body) {
    // Marked failed, exactly as the automatic path does. Returning the reason
    // without recording it would leave a broken draft sitting in the queue for
    // the owner to press Send on again, and again.
    await recordSendFailure(
      settings,
      prospect,
      r,
      "sent_at",
      "draft is missing its address or pitch text"
    );
    return { ok: false, reason: "not_drafted", detail: "the draft has no address or pitch text" };
  }

  // Same gate as the sweep, and for the same reason: without it one press on a
  // tenant with no mailbox marks the draft `failed`, which is terminal, and the
  // owner loses the draft as well as the send.
  const noMailbox = await outreachMailboxMissing(settings, r);
  if (noMailbox) return { ok: false, reason: "no_mailbox", detail: noMailbox };

  const dayStart = utcDayStartIso(r.now);
  const [sentToday, nudgedToday] = await Promise.all([
    countProspectsSentSince(businessId, dayStart, r.db),
    countProspectsNudgedSince(businessId, dayStart, r.db)
  ]);
  if (settings.daily_cap - sentToday - nudgedToday <= 0) {
    return { ok: false, reason: "cap_reached" };
  }

  const result: OutreachSweepResult = {
    businesses: 1,
    discovered: 0,
    drafted: 0,
    sent: 0,
    nudged: 0,
    skipped: 0,
    notes: [],
    errors: []
  };
  const sent = await deliverPitch(settings, resolved.tenant, prospect, r, {
    to,
    subject,
    body,
    stamp: "sent_at"
  });
  if (!sent) return { ok: false, reason: "send_failed" };
  await handOffToFlow(settings, prospect, r, result, { email: to, subject });
  return { ok: true, notes: result.notes.map((n) => n.note) };
}

/**
 * Drafts sent per request when the owner presses Send all.
 *
 * Each one is a provider round-trip plus a flow hand-off, so the work is cut
 * into slices and the caller loops, exactly like the bulk rewrite. The daily
 * cap is usually smaller than one slice anyway; the batching matters for a
 * tenant whose cap is set high.
 */
export const SEND_NOW_BATCH = 10;

export type SendAllResult =
  | {
      ok: true;
      sent: number;
      /** Drafts still waiting after this batch. */
      remaining: number;
      /** How many more may go out today. Zero means the cap is spent. */
      allowanceLeft: number;
      notes: string[];
    }
  | {
      ok: false;
      reason: "not_configured" | "tier_blocked" | "no_mailbox";
      detail?: string;
    };

/**
 * Send the waiting drafts now, up to what today's cap still allows.
 *
 * The same send path as everything else: same claim, same suppression
 * re-check, same email_log row, same flow hand-off. Two things differ from the
 * sweep, and both are deliberate.
 *
 * The SEND WINDOW is not enforced, for the reason the single Send button
 * ignores it too: the owner is choosing this moment. The DAILY CAP is enforced,
 * for the reason it exists: a few hundred cold emails leaving one mailbox in a
 * burst is how a sending domain gets rate limited, and a button that quietly
 * suspended the tenant's own deliverability rule would be doing them harm on
 * request. So "all" means "as many as today allows", the caller is told exactly
 * how many that is before pressing, and the rest stay queued.
 */
export async function sendDraftsNow(
  businessId: string,
  deps: OutreachSweepDeps = {}
): Promise<SendAllResult> {
  const r = await resolveDeps(deps);
  const settings = await getOutreachSettings(businessId, r.db);
  if (!settings) return { ok: false, reason: "not_configured" };
  const resolved = await resolveTenant(settings, r);
  if ("missing" in resolved) {
    return {
      ok: false,
      reason: resolved.blockedBy === "tier" ? "tier_blocked" : "not_configured",
      detail: resolved.missing
    };
  }
  // Before anything is claimed, same as the sweep: a missing mailbox must not
  // be discovered one prospect at a time, stamping each `failed` on the way.
  const noMailbox = await outreachMailboxMissing(settings, r);
  if (noMailbox) return { ok: false, reason: "no_mailbox", detail: noMailbox };

  const dayStart = utcDayStartIso(r.now);
  const [sentToday, nudgedToday] = await Promise.all([
    countProspectsSentSince(businessId, dayStart, r.db),
    countProspectsNudgedSince(businessId, dayStart, r.db)
  ]);
  // One allowance for the day, shared with follow-ups, exactly as the sweep
  // computes it: a nudge is a cold email too.
  const allowance = settings.daily_cap - sentToday - nudgedToday;
  const result: OutreachSweepResult = {
    businesses: 1,
    discovered: 0,
    drafted: 0,
    sent: 0,
    nudged: 0,
    skipped: 0,
    errors: [],
    notes: []
  };
  const sent =
    allowance <= 0
      ? 0
      : await sendForBusiness(
          settings,
          resolved.tenant,
          r,
          result,
          Math.min(allowance, SEND_NOW_BATCH)
        );
  const remaining = await countProspectsByStatus(businessId, "drafted", r.db);
  return {
    ok: true,
    sent,
    remaining,
    allowanceLeft: Math.max(0, allowance - sent),
    notes: result.notes.map((n) => n.note)
  };
}

/** Ceiling on an owner-written pitch, so one paste cannot become an essay. */
export const MAX_EDITED_SUBJECT_CHARS = 200;
export const MAX_EDITED_BODY_CHARS = 4000;

export type DraftUpdateResult =
  | {
      ok: true;
      prospect: {
        pitch_subject: string;
        pitch_paragraphs: string;
        pitch_body: string;
        include_booking_link: boolean | null;
      };
    }
  | {
      ok: false;
      reason:
        | "not_found"
        | "not_drafted"
        | "not_configured"
        | "tier_blocked"
        | "empty_text"
        | "too_long"
        | "not_pitchable";
      detail?: string;
    };

/**
 * Everything an owner draft action needs: the tenant identity the footer is
 * built from, the prospect row, and the prospect's own unsubscribe link.
 * Shared by edit and regenerate so both refuse the same things for the same
 * reasons, in the same order the Send button does.
 */
async function loadDraftContext(
  businessId: string,
  prospectId: string,
  r: Resolved
): Promise<
  | { tenant: PitchTenant; prospect: OutreachProspectRow; unsubscribeUrl: string }
  | { failure: DraftUpdateResult }
> {
  const settings = await getOutreachSettings(businessId, r.db);
  if (!settings) return { failure: { ok: false, reason: "not_configured" } };
  const resolved = await resolveTenant(settings, r);
  if ("missing" in resolved) {
    return {
      failure: {
        ok: false,
        reason: resolved.blockedBy === "tier" ? "tier_blocked" : "not_configured",
        detail: resolved.missing
      }
    };
  }
  const prospect = await getProspect(businessId, prospectId, r.db);
  if (!prospect) return { failure: { ok: false, reason: "not_found" } };
  // Only a draft is editable. A sent pitch is a thing that happened, and
  // rewriting the ledger copy of an email already in someone's inbox would
  // make the record disagree with reality.
  if (prospect.status !== "drafted") return { failure: { ok: false, reason: "not_drafted" } };
  return {
    tenant: resolved.tenant,
    prospect,
    unsubscribeUrl: buildOutreachUnsubscribeUrl(r.appUrl, businessId, prospectId)
  };
}

/**
 * The owner rewrote a draft. Their text becomes the PARAGRAPHS; the CTA, the
 * signature, the unsubscribe link, and the postal address are re-assembled
 * around it by `assembleBody`, exactly as they are for a machine-written
 * draft.
 *
 * That split is the whole design. The README's rule for why the send is not a
 * flow step ("a flow step's body is owner-editable copy, so a well-meaning
 * edit could delete the footer") applies just as hard to an edit box on the
 * dashboard, so the edit box never contains the footer in the first place: it
 * holds the middle, and the compliance lines are concatenated after it in code
 * the owner cannot reach.
 *
 * Guarded on the prospect still being a draft, like Send and Skip beside it:
 * the review queue can be minutes stale, and an unguarded write would rewrite
 * the stored copy of a pitch the sweep has already sent.
 *
 * `includeBookingLink` is the draft's own say over the CTA line. Left
 * undefined (the dashboard's Save draft passes nothing), the row keeps
 * whatever override it already holds, so re-saving the wording cannot
 * silently flip a decision a connector made; a boolean writes a new one, and
 * null hands the draft back to the tenant default.
 */
export async function editProspectDraft(
  businessId: string,
  prospectId: string,
  edit: { subject: string; paragraphs: string; includeBookingLink?: boolean | null },
  deps: OutreachSweepDeps = {}
): Promise<DraftUpdateResult> {
  const subject = edit.subject.trim();
  const text = edit.paragraphs.trim();
  if (!subject || !text) return { ok: false, reason: "empty_text" };
  if (subject.length > MAX_EDITED_SUBJECT_CHARS || text.length > MAX_EDITED_BODY_CHARS) {
    return { ok: false, reason: "too_long" };
  }

  const r = await resolveDeps(deps);
  const context = await loadDraftContext(businessId, prospectId, r);
  if ("failure" in context) return context.failure;

  const paragraphs = splitParagraphs(text);
  const includeBookingLink =
    edit.includeBookingLink === undefined
      ? context.prospect.include_booking_link
      : edit.includeBookingLink;
  const patch = {
    pitch_subject: subject,
    pitch_paragraphs: paragraphs.join("\n\n"),
    pitch_body: assembleBody(context.tenant, paragraphs, context.unsubscribeUrl, {
      bookingLink: includeBookingLink
    }),
    include_booking_link: includeBookingLink
  };
  const saved = await transitionProspect(businessId, prospectId, "drafted", patch, r.db);
  if (!saved) return { ok: false, reason: "not_drafted" };
  return { ok: true, prospect: patch };
}

/**
 * Brand labels of mail hosts shared by the public, matched on the FIRST label
 * of the host so the country variants come along (`yahoo.co.uk`,
 * `hotmail.fr`, `outlook.com.br`, `live.de`). An address on one of these says
 * nothing about which business it belongs to, so it cannot stand in for the
 * prospect's domain: the ledger keys suppression on (business, domain), and
 * filing `yahoo.co.uk` would block every later Yahoo-hosted prospect of the
 * same tenant as a duplicate. A denylist rather than an MX lookup, because a
 * connector call must not wait on DNS, and the misses are cheap: the caller
 * is told to pass the prospect's own domain.
 */
const SHARED_MAIL_BRANDS: ReadonlySet<string> = new Set([
  "gmail",
  "googlemail",
  "yahoo",
  "ymail",
  "rocketmail",
  "hotmail",
  "outlook",
  "live",
  "msn",
  "aol",
  "icloud",
  "me",
  "mac",
  "protonmail",
  "proton",
  "pm",
  "gmx",
  "yandex",
  "mail",
  "zoho",
  "fastmail",
  "hey",
  "tutanota",
  "tuta",
  "hushmail",
  "qq",
  "163",
  "126",
  "comcast",
  "att",
  "sbcglobal",
  "bellsouth",
  "cox",
  "verizon",
  "charter",
  "earthlink",
  "juno",
  "optonline",
  "frontier",
  "windstream",
  "centurylink",
  "btinternet",
  "sky",
  "virginmedia",
  "ntlworld",
  "talktalk",
  "bigpond",
  "optusnet",
  "shaw",
  "rogers",
  "sympatico",
  "telus",
  "t-online",
  "web",
  "freenet",
  "orange",
  "wanadoo",
  "laposte",
  "libero",
  "virgilio",
  "seznam",
  "bluewin",
  "rediffmail"
]);

function isSharedMailHost(domain: string): boolean {
  return SHARED_MAIL_BRANDS.has(domain.split(".")[0]);
}

/**
 * The suppression key for a draft that arrives without a Places hit: the
 * domain the caller named, else the address's own host. Accepts a bare host
 * or a full URL, and returns null when neither yields a real domain, or when
 * the host is a shared mail provider (see SHARED_MAIL_BRANDS). An explicitly
 * named shared host is refused for the same reason as an inferred one: it
 * would claim the ledger slot for every prospect on it.
 */
export function draftDomainFor(explicitDomain: string | undefined, email: string): string | null {
  const named = explicitDomain?.trim() ?? "";
  const raw = named || email.trim().split("@")[1] || "";
  if (!raw) return null;
  const domain = normalizeDomain(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  if (!domain || isSharedMailHost(domain)) return null;
  return domain;
}

export type DraftUpsertInput = {
  businessName: string;
  email: string;
  city: string;
  subject: string;
  /** The editable middle only, blank-line separated. Never the footer. */
  paragraphs: string;
  /** Suppression key. Defaults to the address's host; see draftDomainFor. */
  domain?: string;
  vertical?: string;
  website?: string;
  phone?: string;
  /**
   * Whether THIS draft's CTA carries the booking link. Undefined follows the
   * tenant's first-touch default (and, on a re-pitch, keeps the row's own
   * override); a boolean is stored on the row as `include_booking_link`.
   */
  includeBookingLink?: boolean;
};

export type DraftUpsertResult =
  | {
      ok: true;
      prospect: OutreachProspectRow;
      /** False when an existing pre-send row was re-pitched instead. */
      created: boolean;
      /** The mode the row now sits under: in `auto` the sweep will send it. */
      mode: OutreachSettingsRow["mode"];
    }
  | {
      ok: false;
      reason:
        | "not_configured"
        | "tier_blocked"
        | "empty_text"
        | "too_long"
        | "invalid_domain"
        | "duplicate"
        | "unavailable";
      detail?: string;
    };

/**
 * Statuses an upsert may write over. Both are BEFORE the send: `discovered`
 * is a domain the sweep found and has not written to yet, `drafted` is a
 * pitch waiting on the owner. Everything later is a thing that happened (a
 * mail in someone's inbox, a reply, an opt-out, a deliberate skip), and the
 * ledger exists so none of those is ever pitched again.
 */
const REPITCHABLE_STATUSES: ReadonlySet<OutreachProspectStatus> = new Set(["discovered", "drafted"]);

/**
 * Store a prospect phone as the E.164 contact key when we can, so the later
 * Contacted reconcile matches the row the outreach flow files.
 *
 * Connector drafts and Places numbers arrive formatted ("+61 415 972 868",
 * "(480) 555-0100"). The filing flow's extract step often strips that to
 * E.164; the reconcile used to look up the raw ledger string and miss.
 * Unparseable values stay as given rather than being dropped: a number we
 * cannot coerce is still enough for the extract step to try.
 */
function storedProspectPhone(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  return coerceDialableE164(trimmed) ?? trimmed;
}

/**
 * File a draft somebody else wrote: an owner's connector (Claude, ChatGPT,
 * Grok over /api/mcp) handing us a prospect and a pitch, instead of the sweep
 * discovering one. The row lands in the same review queue, through the same
 * assembly, so the Marketing page cannot tell the two apart and neither can
 * the send path.
 *
 * The caller supplies the PARAGRAPHS only, exactly as the dashboard's edit
 * box does. The CTA, signature, unsubscribe link, and postal address are put
 * on by `assembleBody` in code, which is the whole reason this exists as a
 * write path: a connector composing the finished email itself would have to
 * carry the compliance footer in model output, where it can be dropped or
 * reworded, and a Gmail draft wraps every link in a tracking redirect.
 *
 * UPSERT, on the ledger's own keys. A new domain inserts a row straight at
 * `drafted`. A domain or address that already has a row still before the
 * send (REPITCHABLE_STATUSES) has that row re-pitched in place, so an agent
 * that re-runs its prospecting pass refreshes its drafts instead of being
 * told they exist. Any other status is refused as a duplicate, with the
 * status named: a sent, replied, unsubscribed, skipped, or failed prospect is
 * never written to again. So is a pair of prospects where the address and
 * the domain point at two different rows, because "re-pitch" has no single
 * answer there.
 *
 * `findings` is written empty on insert and left alone on re-pitch. There was
 * no probe here, so there is no evidence for "Write it again" to re-compose
 * from, and that button refuses such a draft with "nothing specific enough
 * left to say" rather than inventing an observation about a site nobody
 * looked at. Edit and Send work as normal.
 *
 * In `auto` mode the sweep sends any drafted row inside the cap and window
 * with no further owner action, so a caller in that mode is putting an email
 * in motion, not just a row. Callers surface the mode for that reason.
 */
export async function upsertProspectDraft(
  businessId: string,
  input: DraftUpsertInput,
  deps: OutreachSweepDeps = {}
): Promise<DraftUpsertResult> {
  const subject = input.subject.trim();
  const text = input.paragraphs.trim();
  if (!subject || !text) return { ok: false, reason: "empty_text" };
  if (subject.length > MAX_EDITED_SUBJECT_CHARS || text.length > MAX_EDITED_BODY_CHARS) {
    return { ok: false, reason: "too_long" };
  }
  const domain = draftDomainFor(input.domain, input.email);
  if (!domain) {
    return {
      ok: false,
      reason: "invalid_domain",
      detail: "pass the prospect's own website domain; a shared mail host cannot identify a business"
    };
  }

  const r = await resolveDeps(deps);
  const settings = await getOutreachSettings(businessId, r.db);
  if (!settings) return { ok: false, reason: "not_configured" };
  const resolved = await resolveTenant(settings, r);
  if ("missing" in resolved) {
    return {
      ok: false,
      reason: resolved.blockedBy === "tier" ? "tier_blocked" : "not_configured",
      detail: resolved.missing
    };
  }

  // Lowercased like the probe writes it, so the address-axis unique index
  // (on lower(email)) and findProspectByEmail's equality read agree.
  const email = input.email.trim().toLowerCase();
  const paragraphs = splitParagraphs(text);
  const phone = storedProspectPhone(input.phone);
  const suppressedContact = await unsubscribedProspectBlocks(
    businessId,
    { email, phone },
    r.db
  );
  if (suppressedContact.blocked) {
    return suppressedContact.uncertain
      ? { ok: false, reason: "unavailable", detail: suppressedContact.detail }
      : { ok: false, reason: "duplicate", detail: suppressedContact.detail };
  }
  const website = input.website?.trim() ?? "";
  const vertical = input.vertical?.trim() ?? "";
  const city = input.city.trim();
  // The CTA decision travels with the body it produced: whatever assembled
  // this pitch is what the row records, so a later edit or rewrite re-assembles
  // to the same answer instead of quietly reverting to the tenant default.
  const pitchFor = (prospectId: string, includeBookingLink: boolean | null) => ({
    pitch_subject: subject,
    pitch_paragraphs: paragraphs.join("\n\n"),
    pitch_body: assembleBody(
      resolved.tenant,
      paragraphs,
      buildOutreachUnsubscribeUrl(r.appUrl, businessId, prospectId),
      { bookingLink: includeBookingLink }
    ),
    include_booking_link: includeBookingLink
  });

  // The id is minted here because the unsubscribe link has to name it and
  // the link is part of the body being written. One write, no read-back.
  const id = randomUUID();
  const inserted = await insertDraftedProspect(
    {
      id,
      business_id: businessId,
      domain,
      business_name: input.businessName.trim(),
      email,
      // Null rather than blank when the caller had no number, so "has a
      // phone" stays a single question downstream (the flow hand-off gates
      // contact filing on it). Canonical E.164 when the value is a phone,
      // so the Contacted reconcile can find the contact the flow files.
      phone,
      website: website || null,
      vertical,
      city,
      findings: [],
      ...pitchFor(id, input.includeBookingLink ?? null),
      drafted_at: r.now.toISOString()
    },
    r.db
  );
  if (inserted) return { ok: true, prospect: inserted, created: true, mode: settings.mode };

  // The insert lost to one of the two unique keys. Find out which row, and
  // whether both keys agree on it, before writing anything over it.
  const [byDomain, byEmail] = await Promise.all([
    findProspectByDomain(businessId, domain, r.db),
    findProspectByEmail(businessId, email, r.db)
  ]);
  const existing = byDomain ?? byEmail;
  if (!existing) {
    // The colliding row vanished between the insert and this read (a cascade
    // delete, an erasure). The caller can simply try again.
    return { ok: false, reason: "duplicate", detail: "the ledger changed underneath, retry" };
  }
  if (byDomain && byEmail && byDomain.id !== byEmail.id) {
    return {
      ok: false,
      reason: "duplicate",
      detail: `${domain} and ${email} already belong to two different prospects`
    };
  }
  if (!REPITCHABLE_STATUSES.has(existing.status)) {
    return {
      ok: false,
      reason: "duplicate",
      detail: `${existing.domain} is already ${existing.status}`
    };
  }
  // A re-pitch replaces the pitch and the two fields every call carries, and
  // refreshes an optional field ONLY when the caller supplied it. A row the
  // sweep discovered through Places already knows the prospect's phone, and
  // that phone is what lets the outreach flow file them as a contact after
  // the send; a connector that did not know it must not blank it. The
  // booking-link override follows the same rule: unsaid means unchanged.
  const patch = {
    business_name: input.businessName.trim(),
    email,
    ...(phone ? { phone } : {}),
    ...(website ? { website } : {}),
    ...(vertical ? { vertical } : {}),
    ...(city ? { city } : {}),
    ...pitchFor(existing.id, input.includeBookingLink ?? existing.include_booking_link),
    status: "drafted" as const,
    status_detail: null,
    drafted_at: r.now.toISOString()
  };
  // Guarded on the status just read, like every other ledger transition: the
  // sweep can send a drafted row, or probe and retire a discovered one, in
  // the time between that read and this write, and losing the claim means
  // the row moved on purpose. The address key is checked again by the write
  // itself: the read above can miss an address that lands on another row in
  // the same instant, and that is a refusal, not a crash.
  const outcome = await tryTransitionProspect(businessId, existing.id, existing.status, patch, r.db);
  if (outcome === "conflict") {
    return {
      ok: false,
      reason: "duplicate",
      detail: `${email} already belongs to another prospect`
    };
  }
  if (outcome === "stale") {
    return { ok: false, reason: "duplicate", detail: `${existing.domain} changed while being updated` };
  }
  return {
    ok: true,
    prospect: { ...existing, ...patch, updated_at: r.now.toISOString() },
    created: false,
    mode: settings.mode
  };
}

/**
 * Write the draft again from scratch: the same deterministic pitch the sweep
 * composes, through the same optional tone pass, so a second attempt reads
 * like a different email rather than a rearrangement of the first.
 *
 * It re-composes from the findings ALREADY on the row rather than re-probing
 * the prospect's site. A probe is a network fetch of somebody else's server,
 * and a button an owner can press repeatedly must not turn into one. Anything
 * the owner changed by hand is discarded, which is what "regenerate" means.
 */
export async function regenerateProspectDraft(
  businessId: string,
  prospectId: string,
  deps: OutreachSweepDeps = {}
): Promise<DraftUpdateResult> {
  const r = await resolveDeps(deps);
  const context = await loadDraftContext(businessId, prospectId, r);
  if ("failure" in context) return context.failure;
  return rewriteOneDraft(businessId, context.tenant, context.prospect, r);
}

/**
 * Compose one drafted row again from the findings already on it, then write it.
 *
 * The shared middle of Write it again, whether the owner pressed it on a single
 * draft or on the whole queue. Kept as one function so a bulk rewrite cannot
 * drift into producing a different email from the single-draft button: the
 * subject, the paragraphs, the tone pass, and the footer are assembled here
 * once.
 */
async function rewriteOneDraft(
  businessId: string,
  tenant: PitchTenant,
  prospect: OutreachProspectRow,
  r: Resolved
): Promise<DraftUpdateResult> {
  const unsubscribeUrl = buildOutreachUnsubscribeUrl(r.appUrl, businessId, prospect.id);
  const findings = prospect.findings ?? [];
  // The row was drafted, so it was pitchable once. Re-checked anyway: the
  // finding vocabulary can change under a stored row, and composePitch coming
  // back null here would otherwise be an unexplained failure.
  if (!isPitchable(findings)) return { ok: false, reason: "not_pitchable" };
  const pitchProspect = {
    businessName: prospect.business_name,
    city: prospect.city,
    findings
  };
  const deterministic = composePitch(tenant, pitchProspect, unsubscribeUrl) as {
    subject: string;
    body: string;
  };
  const lead = leadFinding(findings) as { code: string; detail: string };
  const polished = await r.polish(businessId, pitchParagraphs(tenant, pitchProspect, lead));
  // "Again" means the wording, not the CTA decision: a draft marked for (or
  // against) the booking link keeps that mark through a rewrite.
  const patch = {
    pitch_subject: deterministic.subject,
    pitch_paragraphs: polished.join("\n\n"),
    pitch_body: assembleBody(tenant, polished, unsubscribeUrl, {
      bookingLink: prospect.include_booking_link
    }),
    include_booking_link: prospect.include_booking_link
  };
  const saved = await transitionProspect(businessId, prospect.id, "drafted", patch, r.db);
  if (!saved) return { ok: false, reason: "not_drafted" };
  return { ok: true, prospect: patch };
}

/**
 * Drafts rewritten per request. One rewrite is one Gemini tone pass of about a
 * second, so a batch is sized to finish well inside the route's time budget and
 * the caller loops until `remaining` reaches zero. A single long request would
 * be the wrong shape here: a tenant with hundreds of waiting drafts would sit
 * behind one response until the edge timed it out and lose the work already
 * done.
 */
export const REWRITE_BATCH_SIZE = 20;

export type RewriteAllResult =
  | {
      ok: true;
      /** Cursor for the next batch. Echo it back to keep one run one pass. */
      startedAt: string;
      rewritten: number;
      /** Reached, but left alone: nothing checkable left to say, or no longer a draft. */
      skipped: number;
      remaining: number;
    }
  | { ok: false; reason: "not_configured" | "tier_blocked"; detail?: string };

/**
 * Write every waiting draft again, one batch per call.
 *
 * The button this serves exists because the drafts outlive the settings that
 * produced them. Change the offer, the sender name, or the footer address and
 * the queue still holds the old wording, however many hundreds of drafts deep
 * it is, with no way to refresh them short of pressing Write it again on each
 * one. This re-composes them from the findings already stored, so no prospect's
 * site is fetched again.
 *
 * Anything the owner edited by hand is replaced, exactly as the single-draft
 * button replaces it. The caller warns before spending that.
 *
 * `since` is the run's cursor: the first call leaves it out and gets one back,
 * every later call passes it. A draft this run has already rewritten has a
 * newer `updated_at` than the cursor, so it drops out of the next batch without
 * anything having to remember it.
 */
export async function rewriteAllProspectDrafts(
  businessId: string,
  options: { since?: string } = {},
  deps: OutreachSweepDeps = {}
): Promise<RewriteAllResult> {
  const r = await resolveDeps(deps);
  const settings = await getOutreachSettings(businessId, r.db);
  if (!settings) return { ok: false, reason: "not_configured" };
  const resolved = await resolveTenant(settings, r);
  if ("missing" in resolved) {
    return {
      ok: false,
      reason: resolved.blockedBy === "tier" ? "tier_blocked" : "not_configured",
      detail: resolved.missing
    };
  }

  const startedAt = options.since ?? r.now.toISOString();
  const batch = await listProspectsToRewrite(businessId, startedAt, REWRITE_BATCH_SIZE, r.db);
  let rewritten = 0;
  let skipped = 0;
  for (const prospect of batch) {
    const result = await rewriteOneDraft(businessId, resolved.tenant, prospect, r);
    if (result.ok) {
      rewritten += 1;
      continue;
    }
    skipped += 1;
    // Nothing was written, so the row still sits before the cursor and the next
    // batch would read it again forever. Stamping `updated_at` moves it past,
    // and the stamp rides the same drafted-only guard so a prospect the sweep
    // sent mid-run is left alone instead of being touched after the fact.
    if (result.reason === "not_pitchable") {
      await transitionProspect(businessId, prospect.id, "drafted", {}, r.db);
    }
  }
  const remaining = await countProspectsToRewrite(businessId, startedAt, r.db);
  return { ok: true, startedAt, rewritten, skipped, remaining };
}

/** Everything one business gets in one pass. */
async function sweepBusiness(
  settings: OutreachSettingsRow,
  r: Resolved,
  result: OutreachSweepResult
): Promise<void> {
  // Recording a reply is not sending. It runs for manual mode, outside the
  // window, and before a missing value prop stops the rest of the pass, so
  // a person who asked to be removed is not left on the follow-up list.
  try {
    await r.listInboxReplies(settings, r.db);
  } catch (err) {
    logger.warn("outreach: inbox reply scan failed", {
      businessId: settings.business_id,
      error: err instanceof Error ? err.message : String(err)
    });
  }
  const resolved = await resolveTenant(settings, r);
  if ("missing" in resolved) {
    result.notes.push({ businessId: settings.business_id, note: resolved.missing });
    return;
  }
  await discoverForBusiness(settings, r, result, resolved.placesQueriesPerDay);
  await draftForBusiness(settings, resolved.tenant, r, result);
  // Before the auto-only gate: a manual-mode tenant sends with the Send button
  // and their board deserves the same truth. This phase reads and tags, it
  // never sends, so it is safe outside the window and the cap.
  await reconcileContactedForBusiness(settings, r, result);
  if (settings.mode !== "auto") return;
  // One window check for both outbound phases: a nudge is cold mail too.
  if (
    !isWithinSendWindow(
      r.now,
      resolved.timeZone,
      settings.send_window_start_hour,
      settings.send_window_end_hour
    )
  ) {
    result.notes.push({ businessId: settings.business_id, note: "outside the send window" });
    return;
  }
  // ONE allowance for the day, shared by first pitches and follow-ups: a nudge
  // is a cold email too, so both have to count against the tenant's limit.
  const dayStart = utcDayStartIso(r.now);
  const [sentToday, nudgedToday] = await Promise.all([
    countProspectsSentSince(settings.business_id, dayStart, r.db),
    countProspectsNudgedSince(settings.business_id, dayStart, r.db)
  ]);
  const allowance = settings.daily_cap - sentToday - nudgedToday;
  if (allowance <= 0) {
    result.notes.push({ businessId: settings.business_id, note: "daily cap reached" });
    return;
  }
  // Last gate before anything is claimed. Drafting above is unaffected: a
  // tenant can queue drafts while they get round to connecting a mailbox, and
  // they will go out on the first pass after it is connected.
  const noMailbox = await outreachMailboxMissing(settings, r);
  if (noMailbox) {
    result.notes.push({ businessId: settings.business_id, note: noMailbox });
    return;
  }
  const justSent = await sendForBusiness(settings, resolved.tenant, r, result, allowance);
  const leftForFollowups = Math.min(allowance - justSent, FOLLOWUP_BATCH);
  if (leftForFollowups <= 0) return;
  await nudgeForBusiness(settings, resolved.tenant, r, result, leftForFollowups);
}

/**
 * One sweep pass over every business with Prospecting switched on. Per-business
 * failures are collected and the pass continues, so one tenant's expired Places
 * key cannot stop everyone else's outreach.
 *
 * With `deps.businessId` set, the pass walks only that tenant (a filtered
 * page holds at most one row, so the loop ends after page 0). That is the
 * per-tenant VPS worker entry point: the worker passes its own BUSINESS_ID
 * and never touches another tenant's prospects, while the central cron pass
 * omits it and keeps the historical full-fleet walk during migration.
 */
export async function processOutreachSweep(
  deps: OutreachSweepDeps = {}
): Promise<OutreachSweepResult> {
  const r = await resolveDeps(deps);
  const result: OutreachSweepResult = {
    businesses: 0,
    discovered: 0,
    drafted: 0,
    sent: 0,
    nudged: 0,
    skipped: 0,
    notes: [],
    errors: []
  };

  // Paged, not capped: a fleet larger than one page must not leave the tail of
  // the tenant list permanently unswept. The page bound is a safety rail
  // against a pathological read, not a product limit.
  for (let page = 0; page < MAX_ACTIVE_PAGES; page += 1) {
    const active = await listActiveOutreachSettings(
      r.db,
      page * OUTREACH_ACTIVE_PAGE_SIZE,
      r.businessId
    );
    for (const settings of active) {
      result.businesses += 1;
      try {
        await sweepBusiness(settings, r, result);
      } catch (err) {
        await recordBusinessFailure(settings, err, r, result);
      }
    }
    if (active.length < OUTREACH_ACTIVE_PAGE_SIZE) break;
  }
  return result;
}

/** Collect one business's failure and carry on with the next. */
async function recordBusinessFailure(
  settings: OutreachSettingsRow,
  err: unknown,
  r: Resolved,
  result: OutreachSweepResult
): Promise<void> {
  const message = err instanceof Error ? err.message : String(err);
  result.errors.push({ businessId: settings.business_id, message });
  logger.warn("outreach-sweep: business failed; continuing", {
    businessId: settings.business_id,
    error: message
  });
  await recordSystemLog(
    {
      businessId: settings.business_id,
      source: "aiflow",
      level: "error",
      event: "outreach_sweep_failed",
      message: `Prospecting sweep failed: ${message}`,
      payload: { mode: settings.mode }
    },
    r.db
  ).catch(() => {
    // A logging failure must never mask the failure it was logging.
  });
}
