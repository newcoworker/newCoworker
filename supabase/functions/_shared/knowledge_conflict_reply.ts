/**
 * A bare "1" or "2" from the owner, right after a knowledge-conflict
 * text, is an answer to that alert. The lead-offer digit handler runs
 * first and would claim or pass a lead instead. This decides when the
 * digit belongs to the conflict, so the inbound webhook lets it fall
 * through to the owner SMS turn.
 *
 * Day-1 alerts are dashboard-only and are never an SMS notification, so
 * they do not take the digit. A lead offer or approval sent after the
 * conflict text still owns the digit.
 */

import { isBusinessOwnerPhone } from "./ai_flows/staff_numbers.ts";
import { lookupLatestReplyPromptAtMs } from "./ai_flows/reply_binding.ts";
import { lookupLiveBookingClaimsFor } from "./booking_claims.ts";
import { normalizeE164 } from "./normalize_e164.ts";
import {
  edgeIsVpsReadMode,
  edgeReadMovedRowsOrNull,
  type EdgeDataApiSelectRequest
} from "./residency.ts";
import { lookupLiveUnownedAlertsFor } from "./unowned_lead_alerts.ts";

// deno-lint-ignore no-explicit-any
type AnyClient = any;

export type ConflictAlertHit = { atMs: number; conflictIds: string[] };

type ReadResult<T> = T | "unreadable";

type BoxReader = (
  supabase: AnyClient,
  businessId: string,
  request: EdgeDataApiSelectRequest
) => Promise<Record<string, unknown>[] | null>;

type MovedReadIO = {
  isVps?: (supabase: AnyClient, businessId: string) => Promise<boolean>;
  readBox?: BoxReader;
};

function timeOf(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || value.trim() === "") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function maxMs(best: number | null, next: number | null): number | null {
  if (next == null) return best;
  if (best == null || next > best) return next;
  return best;
}

type AlertRow = { created_at?: unknown; payload?: unknown };

function payloadRecipient(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const recipient = (payload as { recipient?: unknown }).recipient;
  return typeof recipient === "string" ? normalizeE164(recipient) : null;
}

function payloadConflictIds(payload: object): string[] {
  const ids = (payload as { conflict_ids?: unknown }).conflict_ids;
  if (!Array.isArray(ids)) return [];
  return ids.filter((id): id is string => typeof id === "string" && id.trim() !== "");
}

const CONFLICT_ALERT_REQUEST = (businessId: string): EdgeDataApiSelectRequest => ({
  table: "notifications",
  columns: ["created_at", "payload"],
  filters: [
    { column: "business_id", op: "eq", value: businessId },
    { column: "kind", op: "eq", value: "knowledge_conflict" },
    { column: "delivery_channel", op: "eq", value: "sms" },
    { column: "status", op: "eq", value: "sent" },
    { column: "deleted_at", op: "is", value: null }
  ],
  order: [{ column: "created_at", ascending: false }],
  limit: 20
});

/** Newest knowledge-conflict SMS sent to this owner, or null when none. */
export async function readLatestKnowledgeConflictAlert(
  supabase: AnyClient,
  businessId: string,
  from: string,
  io: MovedReadIO = {}
): Promise<ReadResult<ConflictAlertHit | null>> {
  const sender = normalizeE164(from);
  if (!sender) return null;
  const isVps = io.isVps ?? edgeIsVpsReadMode;
  const readBox = io.readBox ?? edgeReadMovedRowsOrNull;
  let rows: AlertRow[] | null;
  if (await isVps(supabase, businessId)) {
    const box = await readBox(supabase, businessId, CONFLICT_ALERT_REQUEST(businessId));
    if (box === null) return "unreadable";
    rows = box as AlertRow[];
  } else {
    const { data, error } = await supabase
      .from("notifications")
      .select("created_at, payload")
      .eq("business_id", businessId)
      .eq("kind", "knowledge_conflict")
      .eq("delivery_channel", "sms")
      .eq("status", "sent")
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .limit(20);
    if (error) return "unreadable";
    rows = (data ?? []) as AlertRow[];
  }
  let best: ConflictAlertHit | null = null;
  for (const row of rows) {
    if (payloadRecipient(row.payload) !== sender) continue;
    const atMs = timeOf(row.created_at);
    if (atMs == null) continue;
    if (!best || atMs > best.atMs) {
      best = { atMs, conflictIds: payloadConflictIds(row.payload as object) };
    }
  }
  return best;
}

/** Whether one of the alert's conflicts is still open. No ids means any open row. */
export async function knowledgeConflictStillOpen(
  supabase: AnyClient,
  businessId: string,
  conflictIds: string[]
): Promise<ReadResult<boolean>> {
  try {
    let query = supabase
      .from("knowledge_conflicts")
      .select("id")
      .eq("business_id", businessId)
      .eq("status", "open");
    if (conflictIds.length > 0) query = query.in("id", conflictIds);
    const { data, error } = await query.limit(1);
    if (error) return "unreadable";
    return ((data ?? []) as unknown[]).length > 0;
  } catch (err) {
    console.error("knowledge conflict open lookup", err);
    return "unreadable";
  }
}

/** Newest owner-reply prompt, from the box when this tenant's rows live there. */
export async function readLatestOwnerPromptAtMs(
  supabase: AnyClient,
  businessId: string,
  io: MovedReadIO = {}
): Promise<ReadResult<number | null>> {
  const isVps = io.isVps ?? edgeIsVpsReadMode;
  const readBox = io.readBox ?? edgeReadMovedRowsOrNull;
  const request: EdgeDataApiSelectRequest = {
    table: "sms_owner_reply_prompts",
    columns: ["created_at"],
    filters: [
      { column: "business_id", op: "eq", value: businessId },
      { column: "deleted_at", op: "is", value: null }
    ],
    order: [{ column: "created_at", ascending: false }],
    limit: 1
  };
  let created: unknown;
  if (await isVps(supabase, businessId)) {
    const box = await readBox(supabase, businessId, request);
    if (box === null) return "unreadable";
    created = (box[0] as { created_at?: unknown } | undefined)?.created_at;
  } else {
    const { data, error } = await supabase
      .from("sms_owner_reply_prompts")
      .select("created_at")
      .eq("business_id", businessId)
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) return "unreadable";
    created = (data as { created_at?: unknown } | null)?.created_at;
  }
  return timeOf(created);
}

/**
 * Newest active lead offer, unowned-lead alert, booking invite, or
 * approval prompt for this sender. "unreadable" when a clock could not
 * be read, so the digit is left with the offer handler.
 */
export async function newestActiveOfferOrApprovalAtMs(
  supabase: AnyClient,
  businessId: string,
  from: string,
  nowIso: string,
  io: {
    prompts?: typeof lookupLatestReplyPromptAtMs;
    alerts?: typeof lookupLiveUnownedAlertsFor;
    bookings?: typeof lookupLiveBookingClaimsFor;
    ownerPromptAtMs?: (
      supabase: AnyClient,
      businessId: string
    ) => Promise<ReadResult<number | null>>;
  } = {}
): Promise<ReadResult<number | null>> {
  const prompts = await (io.prompts ?? lookupLatestReplyPromptAtMs)(supabase, businessId, from, {
    countOwnerPrompts: true // pragma: allowlist secret
  });
  if (!prompts.ok) return "unreadable";
  const alerts = await (io.alerts ?? lookupLiveUnownedAlertsFor)(supabase, businessId, from, nowIso);
  if (!alerts.ok) return "unreadable";
  const bookings = await (io.bookings ?? lookupLiveBookingClaimsFor)(
    supabase,
    businessId,
    from,
    nowIso
  );
  if (!bookings.ok) return "unreadable";
  const ownerPrompt = await (io.ownerPromptAtMs ?? readLatestOwnerPromptAtMs)(supabase, businessId);
  if (ownerPrompt === "unreadable") return "unreadable";
  let best = prompts.atMs;
  for (const alert of alerts.alerts) best = maxMs(best, timeOf(alert.promptedAt));
  for (const booking of bookings.claims) best = maxMs(best, timeOf(booking.promptedAt));
  return maxMs(best, ownerPrompt);
}

/** The conflict text is the newest thing this owner was sent. */
export function conflictAlertPreemptsBareDigit(args: {
  owner: boolean;
  alert: ConflictAlertHit | null;
  conflictStillOpen: boolean;
  newestOfferAtMs: number | null;
}): boolean {
  if (!args.owner) return false;
  if (!args.alert) return false;
  if (!args.conflictStillOpen) return false;
  if (args.newestOfferAtMs == null) return true; // pragma: allowlist secret
  return args.alert.atMs >= args.newestOfferAtMs;
}

/**
 * Skip the lead-offer bare-digit handler for this inbound.
 * A failed read returns false: the offer handler keeps its current behavior
 * rather than guessing that a "1" was about a conflict.
 */
export async function ownerKnowledgeConflictPreemptsDigit(
  supabase: AnyClient,
  businessId: string,
  from: string,
  deps: {
    isOwner?: typeof isBusinessOwnerPhone;
    readAlert?: typeof readLatestKnowledgeConflictAlert;
    stillOpen?: typeof knowledgeConflictStillOpen;
    newestOfferAtMs?: typeof newestActiveOfferOrApprovalAtMs;
    now?: () => number;
  } = {}
): Promise<boolean> {
  try {
    const ownerCheck = await (deps.isOwner ?? isBusinessOwnerPhone)(supabase, businessId, from);
    if (ownerCheck.readFailed || !ownerCheck.owner) return false;
    const alert = await (deps.readAlert ?? readLatestKnowledgeConflictAlert)(
      supabase,
      businessId,
      from
    );
    if (alert === "unreadable" || alert === null) return false;
    const open = await (deps.stillOpen ?? knowledgeConflictStillOpen)(
      supabase,
      businessId,
      alert.conflictIds
    );
    if (open === "unreadable" || open === false) return false;
    const nowIso = new Date(deps.now ? deps.now() : Date.now()).toISOString();
    const newest = await (deps.newestOfferAtMs ?? newestActiveOfferOrApprovalAtMs)(
      supabase,
      businessId,
      from,
      nowIso
    );
    if (newest === "unreadable") return false;
    return conflictAlertPreemptsBareDigit({
      owner: true, // pragma: allowlist secret
      alert,
      conflictStillOpen: true, // pragma: allowlist secret
      newestOfferAtMs: newest
    });
  } catch (err) {
    console.error("knowledge conflict digit preempt", err instanceof Error ? err.message : err);
    return false;
  }
}
