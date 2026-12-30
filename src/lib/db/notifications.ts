import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { scrubOwnerNotification } from "../../../supabase/functions/_shared/owner_alert_text";
import { countMovedRows, isVpsReadMode, readMovedRows } from "@/lib/residency/read";
import { softDeleteContentRows } from "@/lib/residency/row-delete";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type NotificationDeliveryChannel =
  | "sms"
  | "email"
  | "dashboard"
  | "whatsapp"
  | "slack"
  | "telegram"
  | "teams"
  | "google_chat"
  | "push";
export type NotificationStatus = "queued" | "sent" | "failed" | "skipped";

export type NotificationRow = {
  id: string;
  business_id: string;
  delivery_channel: NotificationDeliveryChannel;
  status: NotificationStatus;
  payload: Record<string, unknown>;
  created_at: string;
  /** Null until the owner views/dismisses; partial index keeps unread count fast. */
  read_at: string | null;
  /** High-level event class (urgent_alert, voice_capture, digest, …). */
  kind: string | null;
  /** Human-readable headline for the dashboard list and bell dropdown. */
  summary: string | null;
};

export type InsertNotificationInput = Omit<
  NotificationRow,
  "created_at" | "read_at" | "kind" | "summary"
> & {
  read_at?: string | null;
  kind?: string | null;
  summary?: string | null;
};

export async function insertNotification(
  data: InsertNotificationInput,
  client?: SupabaseClient
): Promise<NotificationRow> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data: row, error } = await db
    .from("notifications")
    .insert(data)
    .select()
    .single();

  if (error) throw new Error(`insertNotification: ${error.message}`);
  return row as NotificationRow;
}

export type ListNotificationsOptions = {
  limit?: number;
  unreadOnly?: boolean;
};

export async function getNotifications(
  businessId: string,
  limitOrOptions: number | ListNotificationsOptions = 20,
  client?: SupabaseClient
): Promise<NotificationRow[]> {
  const opts: ListNotificationsOptions =
    typeof limitOrOptions === "number" ? { limit: limitOrOptions } : limitOrOptions;
  const limit = opts.limit ?? 20;
  const db = client ?? (await createSupabaseServiceClient());
    const vpsReadMode = await isVpsReadMode(businessId, db);
  if (vpsReadMode) {
    const rows = await readMovedRows<NotificationRow>(businessId, {
      table: "notifications",
      filters: [
        { column: "business_id", op: "eq", value: businessId },
        { column: "deleted_at", op: "is", value: null },
        ...(opts.unreadOnly ? [{ column: "read_at", op: "is" as const, value: null }] : [])
      ],
      order: [{ column: "created_at", ascending: false }],
      limit
    });
    return rows.map(scrubOwnerNotification);
  }
  let q = db
    .from("notifications")
    .select()
    .eq("business_id", businessId)
    .is("deleted_at", null)
    .order("created_at", { ascending: false });
  if (opts.unreadOnly) {
    q = q.is("read_at", null);
  }
  q = q.limit(limit);
  const { data, error } = await q;

  if (error) throw new Error(`getNotifications: ${error.message}`);
  return ((data ?? []) as NotificationRow[]).map(scrubOwnerNotification);
}

/**
 * Cheap count for the sidebar bell badge. The
 * `notifications_business_unread_idx` partial index keeps this O(N_unread)
 * per business, not O(N_total).
 *
 * Only counts `status='sent'` rows. The dispatcher writes audit rows for
 * every channel attempted (`skipped` when a toggle is off / no recipient,
 * `failed` when the upstream provider errors). Including those in the
 * unread count would inflate the bell badge, an unsubscribed owner would
 * see +3 every urgent event despite having opted out, so the badge tracks
 * "things actually delivered to you" only. The full list view still shows
 * every row regardless of status so the dashboard is the audit source of
 * truth.
 */
export async function getUnreadNotificationCount(
  businessId: string,
  client?: SupabaseClient
): Promise<number> {
  const db = client ?? (await createSupabaseServiceClient());
    const vpsReadMode = await isVpsReadMode(businessId, db);
  if (vpsReadMode) {
    return await countMovedRows(businessId, {
      table: "notifications",
      filters: [
        { column: "business_id", op: "eq", value: businessId },
        { column: "status", op: "eq", value: "sent" },
        { column: "read_at", op: "is", value: null },
        { column: "deleted_at", op: "is", value: null }
      ]
    });
  }
  const { count, error } = await db
    .from("notifications")
    .select("id", { count: "exact", head: true })
    .eq("business_id", businessId)
    .eq("status", "sent")
    .is("read_at", null)
    .is("deleted_at", null);

  if (error) throw new Error(`getUnreadNotificationCount: ${error.message}`);
  return count ?? 0;
}

/**
 * Was a notification of this kind SENT to this contact's payload within the
 * window? Powers the per-contact link-click throttle: bursts of taps across
 * several links in one thread collapse to a single owner alert per hour.
 * `payload->>to_e164` is the dispatch payload's recipient stamp.
 */
export async function hasRecentNotificationForContact(
  businessId: string,
  kind: string,
  toE164: string,
  windowMs: number,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const sinceIso = new Date(Date.now() - windowMs).toISOString();
  const { count, error } = await db
    .from("notifications")
    .select("id", { count: "exact", head: true })
    .eq("business_id", businessId)
    .eq("kind", kind)
    .eq("status", "sent")
    .eq("payload->>to_e164", toE164)
    .gte("created_at", sinceIso);
  if (error) throw new Error(`hasRecentNotificationForContact: ${error.message}`);
  return (count ?? 0) > 0;
}

/**
 * How many notifications of this kind were SENT about this contact within
 * the window. Powers the urgent-alert cooldown: the bot-vs-bot loop on
 * 2026-08-07 fired seventeen "[Coworker] Follow up with Aaron" alerts in ten
 * minutes, one per loop lap, each by SMS and email. `payload->>about_e164`
 * is the contact the alert concerns (stamped by dispatchUrgentNotification),
 * not the recipient: the same runaway source pages the owner however the
 * alert gets routed.
 */
export async function listRecentAlertsAbout(
  businessId: string,
  kind: string,
  aboutE164: string,
  windowMs: number,
  client?: SupabaseClient,
  // Optional payload source stamp (`payload->>source`): a caller deduping
  // its own alert retries passes its source so an unrelated alert about
  // the same contact never counts as its own (Bugbot, PR #2590).
  payloadSource?: string
): Promise<{ events: number; summaries: string[] }> {
  const db = client ?? (await createSupabaseServiceClient());
  const sinceIso = new Date(Date.now() - windowMs).toISOString();
  let query = db
    .from("notifications")
    .select("payload->dispatch_id, payload->suppressed, summary")
    .eq("business_id", businessId)
    .eq("kind", kind)
    .eq("status", "sent")
    .eq("payload->>about_e164", aboutE164);
  if (payloadSource) query = query.eq("payload->>source", payloadSource);
  const { data, error } = await query.gte("created_at", sinceIso).limit(100);
  if (error) throw new Error(`listRecentAlertsAbout: ${error.message}`);
  // One dispatch writes one row PER CHANNEL (dashboard, email, sms, ...), so
  // counting rows would treat a single three-channel alert as three alerts
  // and trip any small cap immediately. Distinct dispatch_id counts alert
  // EVENTS. Rows from before the stamp existed (or with it stripped) each
  // count as one event, which over-counts toward the cap rather than under:
  // the safe direction for a flood limiter.
  const seen = new Set<string>();
  const summaries = new Map<string, string>();
  let unstamped = 0;
  for (const row of (data ?? []) as {
    dispatch_id?: unknown;
    suppressed?: unknown;
    summary?: unknown;
  }[]) {
    // A dispatch the gate already suppressed still writes a dashboard row,
    // which is genuinely sent and genuinely shown. It is NOT a delivered
    // alert, so counting it would let squashed repeats eat the backstop
    // budget meant to stop a runaway loop.
    if (row.suppressed) continue;
    const text = typeof row.summary === "string" ? row.summary : "";
    if (typeof row.dispatch_id === "string" && row.dispatch_id.length > 0) {
      seen.add(row.dispatch_id);
      // One summary per dispatch: the per-channel fan-out repeats it, and the
      // duplicate check compares ALERTS, not rows.
      if (text && !summaries.has(row.dispatch_id)) summaries.set(row.dispatch_id, text);
    } else {
      unstamped += 1;
      if (text) summaries.set(`unstamped:${unstamped}`, text);
    }
  }
  return { events: seen.size + unstamped, summaries: [...summaries.values()] };
}

/**
 * Correct a WhatsApp alert row that Meta accepted and then dropped.
 *
 * `deliverWhatsApp` returning ok means Meta ACCEPTED the message, and the
 * dispatcher records `sent` on the strength of that. The verdict arrives
 * about fifteen seconds later on a `statuses[]` webhook, and until now
 * nothing went back to correct the row: KYP Ads accumulated twenty WhatsApp
 * alerts marked `sent`, every one of which Meta dropped on billing error
 * 131042, so the dashboard, the unread badge and the liveness sweep all
 * counted delivery that never happened.
 *
 * Matched on the wamid the dispatcher stamps into the payload, and narrowed
 * to `status = 'sent'` so this is idempotent: a redelivered receipt for a
 * row already corrected matches nothing and returns 0.
 *
 * Returns whether a row was actually corrected. A receipt with no matching
 * row is the COMMON case, not an error (conversational replies from the
 * messenger worker, anything a human sent from the Meta inbox, and every
 * alert sent before the wamid was stamped), so the caller reports 0 without
 * treating it as a fault.
 *
 * A read-then-write rather than one statement because PostgREST cannot merge
 * jsonb in an update, and the reason belongs beside the row it explains.
 * Note this is a WRITE, so it needs no residency routing: the journal
 * triggers mirror it to the box. The central row is still present either way
 * at receipt time, `residency_purge_business` having a 72h floor.
 */
export async function markWhatsAppAlertUndelivered(
  businessId: string,
  wamid: string,
  reason: string,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data: existing, error: readError } = await db
    .from("notifications")
    .select("id, payload")
    .eq("business_id", businessId)
    .eq("delivery_channel", "whatsapp")
    .eq("status", "sent")
    .eq("payload->>wamid", wamid)
    .maybeSingle();
  if (readError) throw new Error(`markWhatsAppAlertUndelivered: ${readError.message}`);
  const row = existing as { id?: string; payload?: Record<string, unknown> } | null;
  if (!row?.id) return false;

  const { data: updated, error: writeError } = await db
    .from("notifications")
    .update({
      status: "failed",
      payload: { ...(row.payload ?? {}), reason, delivery_reconciled_at: new Date().toISOString() }
    })
    .eq("id", row.id)
    // Re-asserted so two receipts racing cannot both claim the correction.
    .eq("status", "sent")
    .select("id");
  if (writeError) throw new Error(`markWhatsAppAlertUndelivered: ${writeError.message}`);
  // A write matching zero rows is not an error in PostgREST, so the count is
  // the only proof the correction landed.
  return (updated ?? []).length > 0;
}

/**
 * Who stamped `read_at`, per `notifications.read_by_actor`.
 *
 * This is an ATTRIBUTION, not an audit trail. The only question it answers
 * is whether the stamp counts as evidence that the tenant's alert audience
 * is still alive, which is why it is three coarse values and not a user id
 * on a table the tenant can read through RLS.
 *
 * `"admin"` is the whole reason the column exists. Admin view-as has full
 * tenant access, so before this a support session opening a tenant's
 * notifications wrote a stamp indistinguishable from the owner's, and the
 * channel-liveness check would have accepted our own investigation as proof
 * the customer was fine. See `src/lib/notifications/channel-liveness.ts`.
 */
export type NotificationReadActor = "owner" | "admin" | "system";

/**
 * Which business a notification belongs to, or null if there is no such row.
 *
 * Used by the push receipt to resolve WHICH scope a tap belongs to when the
 * tapping browser holds more than one subscription on the same endpoint (an
 * HQ admin who is also an owner). The notification is the only thing that
 * knows, so it is asked rather than guessed.
 */
export async function notificationBusinessId(
  notificationId: string,
  client?: SupabaseClient
): Promise<string | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("notifications")
    .select("business_id")
    .eq("id", notificationId)
    .maybeSingle();
  if (error) throw new Error(`notificationBusinessId: ${error.message}`);
  return (data as { business_id?: string } | null)?.business_id ?? null;
}

export async function markNotificationRead(
  notificationId: string,
  businessId: string,
  /**
   * Optional so the ~dozen existing test call sites and any future
   * background path keep working unchanged. Omitting it writes `system`,
   * never `owner`: an unlabelled caller must not be able to vouch for the
   * customer by default, which is the same fail-closed direction the NULL
   * legacy rows take.
   */
  actor: NotificationReadActor = "system",
  client?: SupabaseClient
): Promise<NotificationRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("notifications")
    .update({ read_at: new Date().toISOString(), read_by_actor: actor })
    .eq("id", notificationId)
    .eq("business_id", businessId)
    .is("read_at", null)
    // Never mutate a row the owner already deleted (e.g. from another tab).
    .is("deleted_at", null)
    .select()
    .maybeSingle();

  if (error) throw new Error(`markNotificationRead: ${error.message}`);
  return (data as NotificationRow | null) ?? null;
}

export async function markAllNotificationsRead(
  businessId: string,
  /** Same attribution and same fail-closed default as markNotificationRead. */
  actor: NotificationReadActor = "system",
  client?: SupabaseClient
): Promise<number> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("notifications")
    .update({ read_at: new Date().toISOString(), read_by_actor: actor })
    .eq("business_id", businessId)
    .is("read_at", null)
    // Soft-deleted rows are out of the owner's view, "mark all read" must
    // not silently mutate them (they'd come back to an admin restore with a
    // read stamp the owner never made).
    .is("deleted_at", null)
    .select("id");

  if (error) throw new Error(`markAllNotificationsRead: ${error.message}`);
  return (data ?? []).length;
}

/**
 * Owner-facing delete: SOFT (deleted_at stamp, residency-aware, admin-
 * restorable) but indistinguishable from a hard delete in the dashboard,
 * every read above filters the stamp. Returns the stamped-row count
 * (0 when the id is unknown/already deleted, idempotent retries are fine).
 */
export async function softDeleteNotification(
  businessId: string,
  notificationId: string,
  deletedBy: string | null,
  client?: SupabaseClient
): Promise<number> {
  const result = await softDeleteContentRows(
    businessId,
    "notifications",
    [{ column: "id", op: "eq", value: notificationId }],
    deletedBy,
    client ? { client } : {}
  );
  return Math.max(result.central, result.box ?? 0);
}
