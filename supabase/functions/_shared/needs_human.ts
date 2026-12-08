/**
 * "Needs human intervention" escalation, the promised behavior when the
 * AI runs into something it can't handle:
 *
 *   the conversation flips into a needs-human state, the owner is notified,
 *   the owner steps in (dashboard Messages reply, or per-contact
 *   forward_owner relay), and the resolution feeds the contact's rolling
 *   memory so the next conversation starts smarter.
 *
 * The trigger is the reply-reasoning trailer's `handoff` flag: the model
 * marks the turns where a human must take over (asked for a person,
 * question outside its knowledge, something it couldn't do). The
 * sms-inbound-worker calls `escalateToHuman` on those turns, which:
 *
 *   1. tags the contact "Needs Human" (visible on the contact page and the
 *      Task Center; owners clear it when the thread is handled). The tag
 *      doubles as the open/closed state: an already-tagged contact is an
 *      OPEN escalation, so repeat turns don't re-notify;
 *   2. fires the same tag_changed contact-event + tag_added goal-event
 *      hooks as every other tag write path, so flows can react ("when the
 *      assistant escalates, route the lead to the team");
 *   3. notifies the owner through the notifications Edge function (SMS /
 *      email / dashboard per their preferences) using the same direct-POST
 *      contract as _shared/cap_alerts.ts.
 *
 * Best-effort throughout: an escalation failure must never break the reply
 * turn that discovered it. Dependency-injected (client + fetch) so this is
 * unit-tested under the shared 100% coverage gate.
 */
import { applyGoalEvent } from "./ai_flows/goal_events.ts";
import { enqueueContactEventRuns, type ContactEventInput } from "./ai_flows/contact_events.ts";

/** The lead-state tag that marks an OPEN "needs a human" conversation. */
export const NEEDS_HUMAN_TAG = "Needs Human";

/** coworker_logs-shaped task_type routed through the notifications function. */
export const NEEDS_HUMAN_TASK_TYPE = "sms_needs_human";

/**
 * Seeded team-first handoff flow name (the toggle's lookup key). Written
 * with a unicode escape so no literal em dash appears in this file; the
 * value is identical to NEEDS_HUMAN_TEAM_FLOW_NAME in
 * src/lib/ai-flows/needs-human-flow.ts.
 */
export const NEEDS_HUMAN_TEAM_FLOW_NAME = "Human handoff \u2014 offer to team first";

/**
 * The seeded team-first flow definition, a Deno-side copy of
 * needsHumanTeamFlowDefinition() in src/lib/ai-flows/needs-human-flow.ts.
 * The parity test (tests/team-first-flow-definition-parity.test.ts) fails
 * the build if the two drift apart. The flow's route_to_team step owns the
 * 10-minute owner fallback (responseMinutes), so a restored flow pages the
 * owner only after 10 minutes with no claim.
 */
export const TEAM_FIRST_FLOW_DEFINITION: Record<string, unknown> = {
  version: 1,
  trigger: {
    channel: "tag_changed",
    tag: NEEDS_HUMAN_TAG,
    change: "added",
    conditions: []
  },
  steps: [
    {
      id: "offer-team",
      type: "route_to_team",
      broadcastAll: true,
      responseMinutes: 10,
      offerTemplate:
        "{{trigger.contact_name}} ({{trigger.from}}) asked to speak with a person. " +
        "{{trigger.note}}\n" +
        "Reply 1 to take this conversation (first to reply wins) or 2 to pass. " +
        "Claim by {{offer.deadline}}.",
      ownerFallbackTemplate:
        "Nobody on the team claimed the human handoff for {{trigger.contact_name}} " +
        "({{trigger.from}}) within 10 minutes. {{trigger.note}}\n" +
        "Please take over the conversation.",
      claimedNotifyTemplate:
        "{{agent.name}} took the human handoff for {{trigger.contact_name}} ({{trigger.from}})."
    }
  ]
};

/** Minutes the seeded team-first flow waits for a claim before paging the owner. */
export const TEAM_FIRST_FALLBACK_MINUTES = 10;

/** Same cap as every other tag write path (DB check constraint). */
const MAX_TAGS = 25;

/** Bounded transient retry for the notify POST (429/5xx/thrown fetch). */
const NOTIFY_MAX_ATTEMPTS = 3;

export function hasNeedsHumanTag(tags: unknown): boolean {
  if (!Array.isArray(tags)) return false;
  return tags.some(
    (t) => typeof t === "string" && t.trim().toLowerCase() === NEEDS_HUMAN_TAG.toLowerCase()
  );
}

// Minimal structural client (the _shared convention).
// deno-lint-ignore no-explicit-any
type AnyClient = any;

export type EscalationInput = {
  businessId: string;
  /** The texter's number (the inbound `from`). */
  contactE164: string;
  /** Why the model handed off, the reasoning trailer's rationale. */
  reason: string;
  /** The texter's goal (reasoning trailer intent, snake_case). */
  intent: string;
  /** The inbound message that triggered the turn (clipped by the caller). */
  inboundPreview: string;
  /** `${SUPABASE_URL}/functions/v1/notifications` */
  notifyUrl: string;
  /** Service-role key or NOTIFICATIONS_WEBHOOK_TOKEN. */
  bearer: string;
  fetchFn?: typeof fetch;
};

export type EscalationResult =
  | "escalated"
  | "already_open"
  | "notify_failed"
  /**
   * Team-first handoff (businesses.needs_human_team_first): the tag + hooks
   * enqueued a team-offer flow run, which now OWNS notification, the
   * broadcast offer goes to the roster and the owner is paged only by the
   * flow's timeout fallback. No direct page was sent.
   */
  | "team_offered";

/**
 * businesses.needs_human_team_first, read fail-safe: any error (or a missing
 * row) counts as OFF so the escalation degrades to the page-the-owner path,
 * a toggle-read hiccup must never silence an alert.
 */
async function teamFirstEnabled(supabase: AnyClient, businessId: string): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from("businesses")
      .select("needs_human_team_first")
      .eq("id", businessId)
      .maybeSingle();
    if (error) {
      console.error("needs_human: team-first toggle read", error);
      return false;
    }
    return (data as { needs_human_team_first?: boolean } | null)?.needs_human_team_first === true;
  } catch (e) {
    console.error("needs_human: team-first toggle read", e);
    return false;
  }
}

/**
 * Fallback re-page window for escalations that cannot carry the tag (no
 * contact row, or a row already at the 25-tag cap): a notifications-history
 * row for this contact younger than this counts as "the owner was already
 * paged", so repeat turns don't page again every message.
 */
export const NEEDS_HUMAN_REPAGE_HOURS = 24;

type EscalationContactRow = {
  id?: string;
  customer_e164?: string | null;
  alias_e164s?: string[] | null;
  display_name?: string | null;
  tags?: string[] | null;
};

/**
 * The tag_changed event openNeedsHumanState fires (and the re-enqueue
 * fires again after a seeded-flow restore). A fresh dedupeKey per call:
 * the first enqueue inserted nothing, but a reused key would collide with
 * the run the restored flow inserts on the retry. The event carries the
 * customer's message as the trigger note, so a team-offer flow can show
 * WHAT the person needs, not just who they are.
 */
function needsHumanTagEvent(
  input: EscalationInput,
  contact: EscalationContactRow,
  nextTags: string[]
): ContactEventInput {
  return {
    kind: "tag_changed",
    tag: NEEDS_HUMAN_TAG,
    change: "added",
    contact: {
      e164: contact.customer_e164 || input.contactE164,
      name: contact.display_name ?? undefined,
      tags: nextTags
    },
    note: `They said: "${input.inboundPreview.slice(0, 300)}"`,
    dedupeKey: `needs-human:${input.contactE164}:${Date.now()}`
  };
}

/**
 * Open the needs-human state: write the tag, then fire the SAME hooks as
 * every other tag write path, goal events on every linked number, and the
 * tag_changed contact-event trigger (which is what starts a team-offer
 * flow). Returns whether the tag landed and how many flow runs the event
 * enqueued, so the caller can decide whether a direct owner page is still
 * needed. The event carries the customer's message as the trigger note.
 */
async function openNeedsHumanState(
  supabase: AnyClient,
  input: EscalationInput,
  contact: EscalationContactRow & { id: string },
  existingTags: string[]
): Promise<{ tagOk: boolean; enqueued: number }> {
  const nextTags = [...existingTags, NEEDS_HUMAN_TAG];
  const { error: tagErr } = await supabase
    .from("contacts")
    .update({ tags: nextTags, updated_at: new Date().toISOString() })
    .eq("id", contact.id);
  if (tagErr) {
    // Safe direction: the caller pages (or already paged) the owner; a
    // failed tag write means the NEXT escalated turn may page again
    // (duplicate), never silence.
    console.error("needs_human: tag write", tagErr);
    return { tagOk: false, enqueued: 0 };
  }
  const numbers = [
    ...new Set(
      [contact.customer_e164 ?? "", ...(contact.alias_e164s ?? []), input.contactE164].filter(
        Boolean
      )
    )
  ];
  for (const number of numbers) {
    await applyGoalEvent(supabase, input.businessId, number, {
      kind: "tag_added",
      tag: NEEDS_HUMAN_TAG
    });
  }
  const enqueued = await enqueueContactEventRuns(
    supabase,
    input.businessId,
    needsHumanTagEvent(input, contact, nextTags)
  );
  return { tagOk: true, enqueued };
}

type TeamFirstFlowRow = { id: string; enabled?: boolean; deleted_at?: string | null };

/** Restore a soft-deleted row or re-enable a disabled one; true when usable. */
async function healTeamFirstFlow(
  supabase: AnyClient,
  existing: TeamFirstFlowRow
): Promise<boolean> {
  if (existing.deleted_at) {
    const { error: restoreErr } = await supabase
      .from("ai_flows")
      .update({ deleted_at: null, enabled: true })
      .eq("id", existing.id);
    if (restoreErr) {
      console.error("needs_human: team-first flow restore", restoreErr);
      return false;
    }
  } else if (!existing.enabled) {
    const { error: enableErr } = await supabase
      .from("ai_flows")
      .update({ enabled: true })
      .eq("id", existing.id)
      .is("deleted_at", null);
    if (enableErr) {
      console.error("needs_human: team-first flow re-enable", enableErr);
      return false;
    }
  }
  return true;
}

/** Look the seeded flow up by name (includes soft-deleted rows, for restore).
 * Live rows sort first: deleted_at DESC puts NULL first, so a live row is
 * preferred over a soft-deleted one and a restore never revives an old
 * deleted row next to a live one. */
async function lookupTeamFirstFlow(
  supabase: AnyClient,
  businessId: string
): Promise<{ data: TeamFirstFlowRow | null; error: unknown }> {
  const { data, error } = await supabase
    .from("ai_flows")
    .select("id, enabled, deleted_at")
    .eq("business_id", businessId)
    .eq("name", NEEDS_HUMAN_TEAM_FLOW_NAME)
    .order("deleted_at", { ascending: false })
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  return { data: data as TeamFirstFlowRow | null, error };
}

/**
 * Self-heal the seeded team-first flow (Deno-side mirror of
 * ensureNeedsHumanTeamFlow in src/lib/ai-flows/needs-human-flow.ts):
 * restore a soft-deleted row, re-enable a disabled one, or insert the
 * seeded definition when no row exists. Best-effort: false on any DB
 * failure, and the caller pages the owner directly instead. Never throws.
 *
 * Two escalations can race the lookup-then-insert and seed two flows
 * with the same name. There is no unique index on the name (a tighter
 * constraint on existing data needs an owner decision), so the insert
 * is followed by an app-level convergence: re-select the live rows and,
 * when the oldest is not the one just inserted, soft-delete the fresh
 * insert and use the oldest, so both racers land on the same flow.
 *
 * This is what makes businesses.needs_human_team_first self-sufficient:
 * the setting no longer depends on a hand-built automation row surviving.
 * When the flow is present and enabled, the setting works exactly as
 * before (the tag_changed hook enqueues it on the first try and this
 * function is never called).
 */
async function ensureTeamFirstFlow(supabase: AnyClient, businessId: string): Promise<boolean> {
  try {
    const { data, error } = await lookupTeamFirstFlow(supabase, businessId);
    if (error) {
      console.error("needs_human: team-first flow lookup", error);
      return false;
    }
    if (data) return healTeamFirstFlow(supabase, data);
    const { data: inserted, error: insertErr } = await supabase
      .from("ai_flows")
      .insert({
        business_id: businessId,
        name: NEEDS_HUMAN_TEAM_FLOW_NAME,
        enabled: true,
        definition: TEAM_FIRST_FLOW_DEFINITION
      })
      .select("id")
      .maybeSingle();
    if (insertErr) {
      console.error("needs_human: team-first flow create", insertErr);
      return false;
    }
    const insertedId = (inserted as { id: string } | null)?.id;
    if (!insertedId) {
      console.error("needs_human: team-first flow create returned no id");
      return false;
    }
    // Converge: a concurrent escalation may have seeded the same name
    // first. Re-select the live rows; when the oldest is not the one
    // just inserted, this caller lost the race: soft-delete its own
    // insert (scoped to its id) and use the oldest, so both racers
    // land on the same flow and at most one live flow survives.
    const { data: liveRows, error: liveErr } = await supabase
      .from("ai_flows")
      .select("id, enabled, deleted_at")
      .eq("business_id", businessId)
      .eq("name", NEEDS_HUMAN_TEAM_FLOW_NAME)
      .is("deleted_at", null)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true });
    if (liveErr) {
      console.error("needs_human: team-first flow converge", liveErr);
      return false;
    }
    const oldest = (liveRows as TeamFirstFlowRow[] | null)?.[0];
    if (!oldest) {
      console.error("needs_human: team-first flow converge found no live rows");
      return false;
    }
    if (oldest.id === insertedId) return true;
    const { error: softDeleteErr } = await supabase
      .from("ai_flows")
      .update({ deleted_at: new Date().toISOString(), enabled: false })
      .eq("id", insertedId);
    if (softDeleteErr) {
      console.error("needs_human: team-first flow converge soft-delete", softDeleteErr);
      return false;
    }
    return healTeamFirstFlow(supabase, oldest);
  } catch (e) {
    console.error("needs_human: team-first flow ensure", e);
    return false;
  }
}

/**
 * Flip the contact into the needs-human state and page the owner. Never
 * throws. Ordering is deliberate (Bugbot findings on the first draft):
 *
 *   dedupe checks → page the owner → THEN write the tag + hooks.
 *
 * TEAM-FIRST exception (businesses.needs_human_team_first): the tag + hooks
 * go FIRST because the tag_changed hook is what starts the team-offer flow;
 * the direct page is skipped only when a flow run actually enqueued (the
 * flow's timeout fallback then owns the owner alert). Every other outcome
 * falls back to the page-first ordering below.
 *
 * The page comes before the tag so a failed notification never strands a
 * tagged-but-never-paged contact behind the `already_open` dedupe, a
 * failed page leaves NO state, and the next escalated turn retries. A
 * failed tag write after a successful page errs the other way (a possible
 * duplicate page next turn), which is the safe direction.
 *
 * `already_open` = the contact carries the tag (owner hasn't cleared it),
 * or, for untaggable contacts, a notifications row shows a page within
 * NEEDS_HUMAN_REPAGE_HOURS.
 */
export async function escalateToHuman(
  supabase: AnyClient,
  input: EscalationInput
): Promise<EscalationResult> {
  try {
    // Alias-aware contact lookup (a merged number resolves to the surviving
    // row, same as the reply path's memory lookup).
    const { data, error } = await supabase
      .from("contacts")
      .select("id, customer_e164, alias_e164s, display_name, tags")
      .eq("business_id", input.businessId)
      .or(`customer_e164.eq.${input.contactE164},alias_e164s.cs.{${input.contactE164}}`)
      .maybeSingle();
    if (error) console.error("needs_human: contact lookup", error);
    const contact = data as EscalationContactRow | null;

    // Dedupe 1: the tag is the open/closed state. For contacts that can
    // carry it, it is the ONLY dedupe, when the owner clears the tag they
    // are saying "resolved", and a fresh handoff (even minutes later) must
    // page again rather than silently vanish into a history-window match.
    if (contact && hasNeedsHumanTag(contact.tags)) return "already_open";
    const existingTags = (Array.isArray(contact?.tags) ? contact!.tags! : []).filter(
      (t): t is string => typeof t === "string" && t.trim().length > 0
    );
    const canCarryTag = Boolean(contact?.id) && existingTags.length < MAX_TAGS;

    // TEAM-FIRST: with businesses.needs_human_team_first ON, the tag + hooks
    // go FIRST, the tag_changed hook enqueues the team-offer flow, whose
    // broadcast owns notification (owner paged only by its timeout fallback).
    // The direct owner page is skipped ONLY when a run really enqueued; a
    // deleted/disabled flow, a deduped enqueue, or a failed tag write all
    // fall through to the page below, silence is never the end state.
    // Untaggable contacts (no row, tag cap) never consult the toggle: the
    // tag is the open/closed state the whole feature hangs off.
    let teamFirstTagWritten = false;
    let teamFirstFallthrough = false;
    if (canCarryTag && contact?.id && (await teamFirstEnabled(supabase, input.businessId))) {
      const opened = await openNeedsHumanState(
        supabase,
        input,
        contact as EscalationContactRow & { id: string },
        existingTags
      );
      teamFirstTagWritten = opened.tagOk;
      if (opened.tagOk && opened.enqueued > 0) return "team_offered";
      if (opened.tagOk) {
        // Team-first is ON but no enabled flow listened for the Needs Human
        // tag. The setting must not depend on a hand-built automation row:
        // self-heal the seeded flow (restore, re-enable, or create it by
        // name) and re-enqueue the tag event once. When the restored flow
        // enqueues, it owns notification: the team is offered and the owner
        // is paged only by the flow's 10-minute fallback. Only when the
        // heal (or the re-enqueue) still yields nothing do we page
        // directly, stamped team_first_fallthrough, so silence is never
        // the end state (Amy Laidlaw: team-first on since Jul 28 2026 with
        // no matching flow, every handoff silently degraded to a page).
        const healed = await ensureTeamFirstFlow(supabase, input.businessId);
        if (healed) {
          const reenqueued = await enqueueContactEventRuns(
            supabase,
            input.businessId,
            needsHumanTagEvent(input, contact as EscalationContactRow, [
              ...existingTags,
              NEEDS_HUMAN_TAG
            ])
          );
          if (reenqueued > 0) return "team_offered";
        }
        teamFirstFallthrough = true;
        console.error(
          "needs_human: team-first enabled but no flow enqueued; paging directly",
          input.businessId
        );
      }
      // Fall through to the direct page. A FAILED tag write is retried by
      // the post-page block below (Bugbot, PR #801): the write may have
      // failed transiently, and without the tag the open/closed dedupe is
      // unarmed. If that retry succeeds and enqueues the flow, the roster
      // is offered even though the owner was just paged, a one-off double
      // notification in a rare failure case, preferred over a tag-less
      // escalation.
    }

    // Dedupe 2 (ONLY for contacts that cannot carry the tag, no CRM row, or
    // a row at the tag cap): recent-page fallback against the notifications
    // history, so every turn of an open escalation doesn't page again. The
    // notifications function stamps contactE164 into every history row for
    // this kind (see supabase/functions/notifications/index.ts basePayload).
    if (!canCarryTag) {
      const sinceIso = new Date(Date.now() - NEEDS_HUMAN_REPAGE_HOURS * 3_600_000).toISOString();
      const { data: recent, error: recentErr } = await supabase
        .from("notifications")
        .select("id")
        .eq("business_id", input.businessId)
        // Only a DELIVERED page counts: the notifications function records
        // skipped/failed channel rows too, and those must not suppress a
        // retry that could actually reach the owner.
        .eq("status", "sent")
        .eq("payload->>taskType", NEEDS_HUMAN_TASK_TYPE)
        .eq("payload->>contactE164", input.contactE164)
        .gte("created_at", sinceIso)
        .limit(1);
      if (recentErr) {
        console.error("needs_human: recent-page lookup", recentErr);
      } else if (((recent ?? []) as unknown[]).length > 0) {
        return "already_open";
      }
    }

    // 1) Page the owner FIRST (notifications function fans out SMS/email/
    // dashboard per their preferences and records the history rows). A
    // failure leaves no state so the next escalated TURN retries, and
    // because the reply path only escalates on the fresh-reply attempt
    // (cached retries skip it), transient upstream blips get a bounded
    // in-call retry here so one 503 can't lose the page for a job whose
    // handoff reply was already cached.
    const label = contact?.display_name?.trim() || input.contactE164;
    const doFetch = input.fetchFn ?? fetch;
    const body = JSON.stringify({
      type: "INSERT",
      table: "coworker_logs",
      record: {
        id: crypto.randomUUID(),
        business_id: input.businessId,
        task_type: NEEDS_HUMAN_TASK_TYPE,
        status: "urgent_alert",
        log_payload: {
          contact_e164: input.contactE164,
          contact_label: label,
          intent: input.intent.slice(0, 80),
          reason: input.reason.slice(0, 300),
          inbound_preview: input.inboundPreview.slice(0, 300),
          ...(teamFirstFallthrough ? { team_first_fallthrough: true } : {})
        },
        created_at: new Date().toISOString()
      }
    });
    let delivered = false;
    for (let attempt = 1; attempt <= NOTIFY_MAX_ATTEMPTS; attempt++) {
      try {
        const res = await doFetch(input.notifyUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${input.bearer}`
          },
          body
        });
        if (res.ok) {
          delivered = true;
          break;
        }
        const transient = res.status === 429 || res.status >= 500;
        console.error("needs_human: notify post failed", res.status);
        if (!transient) break; // a 4xx is permanent, retrying can't help
      } catch (postErr) {
        console.error("needs_human: notify post threw", postErr);
      }
      if (attempt < NOTIFY_MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 300 * attempt));
      }
    }
    if (!delivered) {
      // Team-first wrote the tag BEFORE this page (the flow was supposed to
      // own notification, but no run enqueued). A failed page must not leave
      // the tag behind, the next escalated turn would hit `already_open`
      // and the owner would NEVER hear about it (Bugbot, PR #801). Roll the
      // tag back, best-effort, so the retry semantics match the legacy
      // page-first ordering: a failed page leaves NO state.
      if (teamFirstTagWritten && contact?.id) {
        const { error: revertErr } = await supabase
          .from("contacts")
          .update({ tags: existingTags, updated_at: new Date().toISOString() })
          .eq("id", contact.id);
        if (revertErr) console.error("needs_human: team-first tag rollback", revertErr);
      }
      return "notify_failed";
    }

    // 2) Open the needs-human state (contacts with tag headroom only,
    // untaggable contacts were deduped against the history above). A
    // team-first attempt that already WROTE the tag is not repeated; one
    // whose write FAILED gets the same retry the legacy path would.
    if (canCarryTag && contact?.id && !teamFirstTagWritten) {
      await openNeedsHumanState(
        supabase,
        input,
        contact as EscalationContactRow & { id: string },
        existingTags
      );
    }
    return "escalated";
  } catch (e) {
    console.error("escalateToHuman", e);
    return "notify_failed";
  }
}
