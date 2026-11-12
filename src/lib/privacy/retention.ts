/**
 * Content-history retention pruning (security review G6).
 *
 * Deletes tenant CONTENT rows older than the admin-configured
 * `businesses.data_retention_days` window. The table set and predicates
 * mirror `residency_purge_business()` (20260707192939_residency_purge.sql)
 *, append-only history the engine never re-reads, with the same live-row
 * carve-outs (unread notifications, non-terminal calls/sends). Contacts
 * are deliberately EXEMPT: retention trims history, it does not erase
 * people; full per-person erasure is src/lib/privacy/deletion.ts.
 *
 * Residency interplay (the part that differs from the purge):
 *   * Central deletes here are REAL content deletes, so, unlike the purge,
 *     they must journal: the trigger replicates them to a dual/vps box as
 *     'delete' ops. No mute flag.
 *   * A vps-mode tenant's box holds history that central already purged, so
 *     central deletes alone can't enforce the window there. For dual/vps
 *     tenants the pruner ALSO deletes on the box through the data API. Box
 *     deletes overlap with the journaled ones: both are PK/filter deletes,
 *     idempotent, so the overlap is harmless.
 *   * A dual/vps box that is unreachable fails the tenant's prune loudly
 *     (recorded by the sweep); central rows already deleted stay deleted;
 *     re-running converges.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { DataApiClient } from "@/lib/residency/client";
import type { DataApiFilter } from "@/lib/residency/contract";
import type { ResidencyMovedTable } from "@/lib/residency/tables";
import { residencyModeFor } from "@/lib/residency/read";
import { logger } from "@/lib/logger";
import { connectorLogIds } from "@/lib/privacy/connector-log-ids";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type PruneTableResult = {
  table: string;
  /** Rows deleted centrally. */
  central: number;
  /** Rows deleted on the tenant box; null when the tenant has no box copy. */
  box: number | null;
};

export type PruneResult = {
  businessId: string;
  retentionDays: number;
  cutoffIso: string;
  tables: PruneTableResult[];
};

export type PruneDeps = {
  client?: SupabaseClient;
  /** Injectable data-api client factory (tests). */
  dataApiFor?: (businessId: string) => Pick<DataApiClient, "select" | "delete">;
  now?: () => Date;
};

/**
 * Terminal-state filters per pruned table, expressed once and translated to
 * both the central supabase-js query and the box data-api filters.
 */
const TERMINAL_CALL_STATUSES = ["completed", "errored", "missed"];
const TERMINAL_SMS_STATUSES = ["sent", "canceled", "failed"];

function centralCount(data: unknown): number {
  return Array.isArray(data) ? data.length : 0;
}

/* c8 ignore next 2 -- production default; tests inject dataApiFor */
const defaultDataApiFor = (businessId: string): Pick<DataApiClient, "select" | "delete"> =>
  new DataApiClient(businessId);

/**
 * Prune one tenant's expired content history. Throws on the first central
 * or box failure: the sweep records the error and re-runs tomorrow;
 * partial progress is safe because every delete is idempotent.
 */
export async function pruneExpiredContent(
  businessId: string,
  retentionDays: number,
  deps: PruneDeps = {}
): Promise<PruneResult> {
  const db = deps.client ?? (await createSupabaseServiceClient());
  const dataApiFor = deps.dataApiFor ?? defaultDataApiFor;
  const now = (deps.now ?? (() => new Date()))();
  const cutoffIso = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  const nowIso = now.toISOString();

  const mode = await residencyModeFor(businessId, db);
  const boxed = mode === "dual" || mode === "vps";
  const api = boxed ? dataApiFor(businessId) : null;

  const results: PruneTableResult[] = [];

  const boxDelete = async (
    table: ResidencyMovedTable,
    filters: DataApiFilter[]
  ): Promise<number | null> => {
    if (!api) return null;
    const res = await api.delete({
      table,
      filters: [{ column: "business_id", op: "eq", value: businessId }, ...filters],
      returning: true
    });
    if (!res.ok) {
      throw new Error(`pruneExpiredContent: box delete on ${table} failed: ${res.message}`);
    }
    return res.rows.length;
  };

  // ── email_log ──────────────────────────────────────────────────────────
  // The delete RETURNING payload carries each row's `attachments` jsonb;
  // the storage_path entries are the only pointers to the bytes in the
  // email-attachments bucket, so the objects are removed after the rows.
  // Warn-not-throw on remove failure: an orphaned object with no row is
  // invisible garbage, the reverse is a live row pointing at nothing. The
  // bucket is central Supabase Storage; there is no box equivalent.
  {
    const { data, error } = await db
      .from("email_log")
      .delete()
      .eq("business_id", businessId)
      .lt("created_at", cutoffIso)
      .select("id, attachments");
    if (error) throw new Error(`pruneExpiredContent: email_log: ${error.message}`);
    results.push({
      table: "email_log",
      central: centralCount(data),
      box: await boxDelete("email_log", [{ column: "created_at", op: "lt", value: cutoffIso }])
    });
    const paths: string[] = [];
    for (const row of (Array.isArray(data) ? data : []) as Array<{ attachments?: unknown }>) {
      for (const att of Array.isArray(row.attachments) ? row.attachments : []) {
        const p = (att as { storage_path?: unknown }).storage_path;
        if (typeof p === "string" && p) paths.push(p);
      }
    }
    if (paths.length > 0) {
      const { error: removeError } = await db.storage.from("email-attachments").remove(paths);
      if (removeError) {
        logger.warn("pruneExpiredContent: email-attachments storage remove failed", {
          businessId,
          objectCount: paths.length,
          error: removeError.message
        });
      }
    }
  }

  // ── sms_outbound_log ───────────────────────────────────────────────────
  {
    const { data, error } = await db
      .from("sms_outbound_log")
      .delete()
      .eq("business_id", businessId)
      .lt("created_at", cutoffIso)
      .select("id");
    if (error) throw new Error(`pruneExpiredContent: sms_outbound_log: ${error.message}`);
    // Same side table as end-user erasure. Retention removes the text on
    // the box too, so the label is no longer needed. A residency purge is
    // a different path and does not come through here.
    const labelIds = connectorLogIds(data);
    if (labelIds.length > 0) {
      const { error: labelError } = await db
        .from("sms_outbound_connector_clients")
        .delete()
        .eq("business_id", businessId)
        .in("outbound_log_id", labelIds);
      if (labelError) {
        throw new Error(`pruneExpiredContent: sms_outbound_connector_clients: ${labelError.message}`);
      }
    }
    results.push({
      table: "sms_outbound_log",
      central: centralCount(data),
      box: await boxDelete("sms_outbound_log", [
        { column: "created_at", op: "lt", value: cutoffIso }
      ])
    });
  }

  // ── voice_call_transcripts (+ turns) ───────────────────────────────────
  {
    // Terminal calls only; central turns follow via FK cascade. The box
    // schema has no FK, so turns are deleted explicitly by transcript id
    // BEFORE their parents.
    const { data, error } = await db
      .from("voice_call_transcripts")
      .delete()
      .eq("business_id", businessId)
      .lt("created_at", cutoffIso)
      .in("status", TERMINAL_CALL_STATUSES)
      .select("id");
    if (error) throw new Error(`pruneExpiredContent: voice_call_transcripts: ${error.message}`);

    let boxCount: number | null = null;
    if (api) {
      const expired = await api.select({
        table: "voice_call_transcripts",
        columns: ["id"],
        filters: [
          { column: "business_id", op: "eq", value: businessId },
          { column: "created_at", op: "lt", value: cutoffIso },
          { column: "status", op: "in", value: TERMINAL_CALL_STATUSES }
        ]
      });
      if (!expired.ok) {
        throw new Error(
          `pruneExpiredContent: box select on voice_call_transcripts failed: ${expired.message}`
        );
      }
      const ids = expired.rows.map((r) => String((r as { id: unknown }).id));
      if (ids.length > 0) {
        const turns = await api.delete({
          table: "voice_call_transcript_turns",
          filters: [{ column: "transcript_id", op: "in", value: ids }],
          returning: false
        });
        if (!turns.ok) {
          throw new Error(
            `pruneExpiredContent: box delete on voice_call_transcript_turns failed: ${turns.message}`
          );
        }
      }
      boxCount = await boxDelete("voice_call_transcripts", [
        { column: "created_at", op: "lt", value: cutoffIso },
        { column: "status", op: "in", value: TERMINAL_CALL_STATUSES }
      ]);
    }
    results.push({ table: "voice_call_transcripts", central: centralCount(data), box: boxCount });
  }

  // ── voice_outbound_dial_log ────────────────────────────────────────────
  {
    const { data, error } = await db
      .from("voice_outbound_dial_log")
      .delete()
      .eq("business_id", businessId)
      .lt("created_at", cutoffIso)
      .select("id");
    if (error) throw new Error(`pruneExpiredContent: voice_outbound_dial_log: ${error.message}`);
    results.push({
      table: "voice_outbound_dial_log",
      central: centralCount(data),
      box: await boxDelete("voice_outbound_dial_log", [
        { column: "created_at", op: "lt", value: cutoffIso }
      ])
    });
  }

  // ── notifications (read only: unread still drive the dashboard badge) ─
  {
    const { data, error } = await db
      .from("notifications")
      .delete()
      .eq("business_id", businessId)
      .lt("created_at", cutoffIso)
      .not("read_at", "is", null)
      .select("id");
    if (error) throw new Error(`pruneExpiredContent: notifications: ${error.message}`);
    results.push({
      table: "notifications",
      central: centralCount(data),
      // `read_at <= now` doubles as the non-null test: the data-api filter
      // grammar has no "is not null".
      box: await boxDelete("notifications", [
        { column: "created_at", op: "lt", value: cutoffIso },
        { column: "read_at", op: "lte", value: nowIso }
      ])
    });
  }

  // ── scheduled_sms (terminal only) ──────────────────────────────────────
  {
    const { data, error } = await db
      .from("scheduled_sms")
      .delete()
      .eq("business_id", businessId)
      .lt("send_at", cutoffIso)
      .in("status", TERMINAL_SMS_STATUSES)
      .select("id");
    if (error) throw new Error(`pruneExpiredContent: scheduled_sms: ${error.message}`);
    results.push({
      table: "scheduled_sms",
      central: centralCount(data),
      box: await boxDelete("scheduled_sms", [
        { column: "send_at", op: "lt", value: cutoffIso },
        { column: "status", op: "in", value: TERMINAL_SMS_STATUSES }
      ])
    });
  }

  // ── ai_reply_reasoning (central-only: not a residency-moved table) ─────
  {
    const { data, error } = await db
      .from("ai_reply_reasoning")
      .delete()
      .eq("business_id", businessId)
      .lt("created_at", cutoffIso)
      .select("id");
    if (error) throw new Error(`pruneExpiredContent: ai_reply_reasoning: ${error.message}`);
    results.push({ table: "ai_reply_reasoning", central: centralCount(data), box: null });
  }

  // ── business_document_shares (dead links only; central-only) ───────────
  // Share rows carry the recipient identifier (`shared_with`: PII). Only
  // rows whose link can no longer serve (revoked, or past the link's own
  // expiry) are pruned; a still-live link inside the retention window's
  // tail is an active capability the owner can see and revoke, not history.
  {
    const { data, error } = await db
      .from("business_document_shares")
      .delete()
      .eq("business_id", businessId)
      .lt("created_at", cutoffIso)
      .or(`expires_at.lt.${nowIso},revoked_at.not.is.null`)
      .select("id");
    if (error) throw new Error(`pruneExpiredContent: business_document_shares: ${error.message}`);
    results.push({ table: "business_document_shares", central: centralCount(data), box: null });
  }

  // ── document_signature_requests (dead requests only; central-only) ─────
  // Unsigned requests carry signer PII. Only rows that can never be signed
  // (voided, or past the link's own expiry) are pruned; SIGNED requests are
  // legal evidence and are never retention-pruned: erasure handles them
  // with targeted redaction instead.
  {
    const { data, error } = await db
      .from("document_signature_requests")
      .delete()
      .eq("business_id", businessId)
      .lt("created_at", cutoffIso)
      .neq("status", "signed")
      .or(`expires_at.lt.${nowIso},status.eq.void`)
      .select("id");
    if (error) {
      throw new Error(`pruneExpiredContent: document_signature_requests: ${error.message}`);
    }
    results.push({ table: "document_signature_requests", central: centralCount(data), box: null });
  }

  // ── sms_links (central-only: tracked short links carry the recipient ───
  // number + original URL; aged links go stale with their texts. Expired
  // codes then 303 to the homepage, by design). sms_link_clicks rows
  // cascade on link delete, so pruning links clears click history too.
  {
    const { data, error } = await db
      .from("sms_links")
      .delete()
      .eq("business_id", businessId)
      .lt("created_at", cutoffIso)
      .select("id");
    if (error) throw new Error(`pruneExpiredContent: sms_links: ${error.message}`);
    results.push({ table: "sms_links", central: centralCount(data), box: null });
  }

  // ── ai_flow_notify_cooldowns (open notify_owner windows) ───────────────
  // The schema caps a cooldown at one week, so any row this far past its last
  // send can no longer suppress anything; it is dead weight that may still be
  // holding an identifier as its key. Pruned on last_notified_at, not
  // created_at: the column is refreshed on every send, so an actively
  // repeating key stays.
  {
    const { data, error } = await db
      .from("ai_flow_notify_cooldowns")
      .delete()
      .eq("business_id", businessId)
      .lt("last_notified_at", cutoffIso)
      .select("business_id");
    if (error) {
      throw new Error(`pruneExpiredContent: ai_flow_notify_cooldowns: ${error.message}`);
    }
    results.push({ table: "ai_flow_notify_cooldowns", central: centralCount(data), box: null });
  }

  // ── sms_owner_reply_prompts (answered only) ────────────────────────────
  {
    const { data, error } = await db
      .from("sms_owner_reply_prompts")
      .delete()
      .eq("business_id", businessId)
      .lt("created_at", cutoffIso)
      .not("answered_at", "is", null)
      .select("id");
    if (error) throw new Error(`pruneExpiredContent: sms_owner_reply_prompts: ${error.message}`);
    results.push({
      table: "sms_owner_reply_prompts",
      central: centralCount(data),
      box: await boxDelete("sms_owner_reply_prompts", [
        { column: "created_at", op: "lt", value: cutoffIso },
        { column: "answered_at", op: "lte", value: nowIso }
      ])
    });
  }

  // ── webchat_sessions (central-only; cascades messages + jobs) ──────────
  // A session's transcript clusters around its creation (one visit), so the
  // session row is the retention unit; webchat_messages and webchat_jobs
  // follow via FK cascade.
  {
    const { data, error } = await db
      .from("webchat_sessions")
      .delete()
      .eq("business_id", businessId)
      .lt("created_at", cutoffIso)
      .select("id");
    if (error) throw new Error(`pruneExpiredContent: webchat_sessions: ${error.message}`);
    results.push({ table: "webchat_sessions", central: centralCount(data), box: null });
  }

  // ── messenger_conversations (central-only; fully dead threads only) ────
  // The conversation row itself carries identifiers (contact_phone, the
  // WhatsApp psid, display_name), so it must age out too, not just its
  // messages. But neither timestamp column proves the thread is dead on its
  // own: updated_at and last_user_message_at track INBOUND activity, and an
  // out-of-window template send can append a recent outbound message
  // without touching either. So: candidates by both stale timestamps, then
  // disqualify any candidate that still has an in-window message, and only
  // the rest are deleted (their remaining messages and jobs cascade).
  {
    const { data: candidates, error: candErr } = await db
      .from("messenger_conversations")
      .select("id")
      .eq("business_id", businessId)
      .lt("updated_at", cutoffIso)
      .lt("last_user_message_at", cutoffIso);
    if (candErr) throw new Error(`pruneExpiredContent: messenger_conversations: ${candErr.message}`);
    const candidateIds = (Array.isArray(candidates) ? candidates : []).map((r) =>
      String((r as { id: unknown }).id)
    );
    let central = 0;
    if (candidateIds.length > 0) {
      const { data: recent, error: recentErr } = await db
        .from("messenger_messages")
        .select("conversation_id")
        .eq("business_id", businessId)
        .gte("created_at", cutoffIso)
        .in("conversation_id", candidateIds);
      if (recentErr) {
        throw new Error(`pruneExpiredContent: messenger_conversations: ${recentErr.message}`);
      }
      const alive = new Set(
        (Array.isArray(recent) ? recent : []).map((r) =>
          String((r as { conversation_id: unknown }).conversation_id)
        )
      );
      const dead = candidateIds.filter((id) => !alive.has(id));
      if (dead.length > 0) {
        const { data, error } = await db
          .from("messenger_conversations")
          .delete()
          .eq("business_id", businessId)
          .in("id", dead)
          .select("id");
        if (error) {
          throw new Error(`pruneExpiredContent: messenger_conversations: ${error.message}`);
        }
        central = centralCount(data);
      }
    }
    results.push({ table: "messenger_conversations", central, box: null });
  }

  // ── messenger_messages (central-only; covers WhatsApp + Instagram) ─────
  // For conversations that stay (recent activity), the prune unit is the
  // MESSAGE: deleting a live conversation row would cascade away recent
  // turns too. Job rows cascade from their user message.
  {
    const { data, error } = await db
      .from("messenger_messages")
      .delete()
      .eq("business_id", businessId)
      .lt("created_at", cutoffIso)
      .select("id");
    if (error) throw new Error(`pruneExpiredContent: messenger_messages: ${error.message}`);
    results.push({ table: "messenger_messages", central: centralCount(data), box: null });
  }

  // ── sms_inbound_jobs (central-only; terminal only) ─────────────────────
  // The canonical SMS log: inbound texts + cached assistant replies. Only
  // settled jobs are pruned; pending/processing rows are live engine state.
  {
    const { data, error } = await db
      .from("sms_inbound_jobs")
      .delete()
      .eq("business_id", businessId)
      .lt("created_at", cutoffIso)
      .in("status", ["done", "dead_letter"])
      .select("id");
    if (error) throw new Error(`pruneExpiredContent: sms_inbound_jobs: ${error.message}`);
    results.push({ table: "sms_inbound_jobs", central: centralCount(data), box: null });
  }

  // ── lead_submissions (central-only) ────────────────────────────────────
  {
    const { data, error } = await db
      .from("lead_submissions")
      .delete()
      .eq("business_id", businessId)
      .lt("created_at", cutoffIso)
      .select("id");
    if (error) throw new Error(`pruneExpiredContent: lead_submissions: ${error.message}`);
    results.push({ table: "lead_submissions", central: centralCount(data), box: null });
  }

  // ── booking_waitlist (central-only; settled entries only) ──────────────
  // Waiting/offered rows are live queue state the offer engine still reads.
  {
    const { data, error } = await db
      .from("booking_waitlist")
      .delete()
      .eq("business_id", businessId)
      .lt("created_at", cutoffIso)
      .in("status", ["fulfilled", "expired", "canceled"])
      .select("id");
    if (error) throw new Error(`pruneExpiredContent: booking_waitlist: ${error.message}`);
    results.push({ table: "booking_waitlist", central: centralCount(data), box: null });
  }

  // ── calendar_booking_dedupe (central-only) ─────────────────────────────
  // Idempotency ledger keyed by attendee identity + start time; entries
  // past the retention window can no longer collide with a live booking.
  {
    const { data, error } = await db
      .from("calendar_booking_dedupe")
      .delete()
      .eq("business_id", businessId)
      .lt("created_at", cutoffIso)
      .select("id");
    if (error) throw new Error(`pruneExpiredContent: calendar_booking_dedupe: ${error.message}`);
    results.push({ table: "calendar_booking_dedupe", central: centralCount(data), box: null });
  }

  // ── voice_handoff_sessions (central-only; terminal only) ───────────────
  // Chain state plus the free-text caller brief in context. PK is
  // call_control_id, not id. Non-done rows are live call state.
  {
    const { data, error } = await db
      .from("voice_handoff_sessions")
      .delete()
      .eq("business_id", businessId)
      .lt("created_at", cutoffIso)
      .eq("status", "done")
      .select("call_control_id");
    if (error) throw new Error(`pruneExpiredContent: voice_handoff_sessions: ${error.message}`);
    results.push({ table: "voice_handoff_sessions", central: centralCount(data), box: null });
  }

  // usage_meter_charges is the allowance ledger (plan, pack, overage, grant
  // ids). Settled rows are how the live snapshot and chat overflow paydown
  // know what was already paid. Aging those out would restate a tenant's
  // allowance, the same reason daily_usage and owner_chat_model_spend are
  // kept. Refunded rows are not read (every total filters status = settled)
  // and carry no person column, so they age out with the content window.
  // Central only: the ledger is not copied to the box.
  {
    const { data, error } = await db
      .from("usage_meter_charges")
      .delete()
      .eq("business_id", businessId)
      .lt("created_at", cutoffIso)
      .eq("status", "refunded")
      .select("id");
    if (error) throw new Error(`pruneExpiredContent: usage_meter_charges: ${error.message}`);
    results.push({
      table: "usage_meter_charges",
      central: centralCount(data),
      box: null
    });
  }

  const totalCentral = results.reduce((s, r) => s + r.central, 0);
  const totalBox = results.reduce((s, r) => s + (r.box ?? 0), 0);
  logger.info("pruneExpiredContent: done", {
    businessId,
    retentionDays,
    cutoffIso,
    totalCentral,
    totalBox,
    mode
  });

  return { businessId, retentionDays, cutoffIso, tables: results };
}
