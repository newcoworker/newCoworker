/**
 * Record a callback the AI agreed to as a dated to-do plus an owner alert.
 *
 * The Thuy Le case (Amy 621a5b0d, Nov 23 2026): the AI told her "Tomorrow
 * morning works", no task or alert was created, and nobody called her the
 * next day. This is the write path both surfaces share: the inbound-call
 * hook calls it directly, the SMS worker posts to the agreed-callback
 * route, which calls it too.
 *
 * One task per agreed callback: the dedupe query (business + contact +
 * due instant + open + the [agreed-callback] marker) means a repeated
 * agreement, or a retried post, never writes a second row. The assignee
 * is the contact's lead owner when that roster member is active, else
 * null. Never throws: any read or write failure returns created false so
 * a to-do problem can never break the call or the text that triggered it.
 */
import { createTodo } from "@/lib/todos/db";
import { formatTodoDueAt } from "@/lib/todos/core";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import {
  hasAgreedCallback,
  parseAgreedCallback
} from "../../../supabase/functions/_shared/ai_flows/agreed_callback";

// Structural client, same idea as the contact-event enqueue.
type AnyClient = any;

export type AgreedCallbackInput = {
  businessId: string;
  contactId: string;
  contactE164: string;
  contactName: string | null;
  aiTexts: string[];
  /** What the lead said just before the AI reply; gates "tomorrow ... works". */
  leadTexts?: string[];
  /**
   * Per-AI-turn lead texts; when given, it replaces leadTexts for that
   * turn. The call hook passes only the caller turn immediately before
   * each AI turn.
   */
  leadTextsForTurn?: (turnIndex: number) => string[];
  source: "call" | "sms";
  sourceId: string;
  now?: Date;
};

export type AgreedCallbackResult = {
  created: boolean;
  todoId?: string;
  dueAt?: string;
  reason?: string;
};

/** The marker that makes an agreed-callback to-do findable for dedupe. */
const AGREED_CALLBACK_MARKER = "[agreed-callback]";

function asString(row: unknown, key: string): string | null {
  if (row === null || typeof row !== "object") return null;
  const value = (row as Record<string, unknown>)[key];
  return typeof value === "string" ? value : null;
}

export async function recordAgreedCallback(
  db: AnyClient,
  input: AgreedCallbackInput
): Promise<AgreedCallbackResult> {
  const now = input.now ?? new Date();
  const leadTexts = input.leadTexts ?? [];
  try {
    // No agreement, no queries: the common path (and every existing
    // call-end test) costs nothing here. The full parse below still runs
    // once an agreement is in shape, to resolve the due instant.
    if (!hasAgreedCallback(input.aiTexts, leadTexts, input.leadTextsForTurn)) {
      return { created: false, reason: "no_agreement" };
    }

    // The business zone decides what "tomorrow morning" means, unless the
    // AI named a zone or the contact has one (the parser resolves that
    // order, and reports which zone it used).
    const { data: biz, error: bizError } = await db
      .from("businesses")
      .select("timezone")
      .eq("id", input.businessId)
      .maybeSingle();
    if (bizError) return { created: false, reason: "business_lookup_failed" };
    const businessZone = asString(biz, "timezone");

    // The contact read runs before the parse because the parse needs the
    // contact zone. The lead owner, when the contact has one and that
    // roster member is still active. An inactive owner, or no owner at
    // all, leaves the to-do unassigned rather than pointing at someone
    // who cannot act.
    const { data: contact, error: contactError } = await db
      .from("contacts")
      .select("owner_employee_id, timezone")
      .eq("business_id", input.businessId)
      .eq("id", input.contactId)
      .maybeSingle();
    if (contactError) return { created: false, reason: "contact_lookup_failed" };
    const ownerId = asString(contact, "owner_employee_id");
    const contactZone = asString(contact, "timezone");

    // hasAgreedCallback already proved an agreement exists, and the parse
    // uses the same predicate on the same turns, so this is null only
    // when the due instant is already past (a "today" anchor said late
    // in the day): that is no agreement to record, not an error.
    const parsed = parseAgreedCallback(input.aiTexts, now, businessZone, {
      contactZone,
      leadTexts,
      leadTextsForTurn: input.leadTextsForTurn
    });
    if (!parsed) return { created: false, reason: "no_agreement" };
    const dueAt = parsed.dueAt;

    let assignee: string | null = null;
    if (ownerId) {
      const { data: memberRow, error: memberError } = await db
        .from("ai_flow_team_members")
        .select("id, active")
        .eq("business_id", input.businessId)
        .eq("id", ownerId)
        .maybeSingle();
      if (!memberError && memberRow && (memberRow as { active?: unknown }).active === true) {
        assignee = ownerId;
      }
    }

    // One task per agreed callback: same business, contact, due instant,
    // still open, and carrying this marker. A repeated agreement (or a
    // retried post) stops here instead of writing a second row.
    const { data: dupes, error: dupeError } = await db
      .from("todos")
      .select("id")
      .eq("business_id", input.businessId)
      .eq("contact_id", input.contactId)
      .eq("due_at", dueAt)
      .is("completed_at", null)
      .ilike("details", `%${AGREED_CALLBACK_MARKER}%`);
    if (dupeError) return { created: false, reason: "dedupe_lookup_failed" };
    if ((dupes ?? []).length > 0) return { created: false, reason: "duplicate" };

    const name = (input.contactName ?? "").trim() || "the lead";
    const todo = await createTodo(
      input.businessId,
      {
        title: `Call ${name} back`,
        details: `${AGREED_CALLBACK_MARKER} ${parsed.agreedText}. (via ${input.source}; ${parsed.zoneUsed})`,
        contactId: input.contactId,
        assigneeEmployeeId: assignee,
        dueAt
      },
      null,
      db
    );

    // dueAt is a valid ISO instant from the parser, so the formatter
    // always returns a string for it (it only returns null for a null or
    // invalid instant). The label renders in the zone the promise was
    // made in, so the owner reads the same clock time the lead heard.
    const dueLabel = formatTodoDueAt(dueAt, parsed.zoneUsed, now)!;
    await dispatchUrgentNotification({
      businessId: input.businessId,
      summary: `Callback agreed with ${name}: ${parsed.agreedText} - due ${dueLabel}.`,
      kind: "agreed_callback",
      payload: {
        todoId: todo.id,
        contactId: input.contactId,
        dueAt,
        source: input.source,
        sourceId: input.sourceId
      },
      contactE164: input.contactE164,
      ctaPath: "/dashboard/todos"
    });
    return { created: true, todoId: todo.id, dueAt };
  } catch (err) {
    console.error(
      "recordAgreedCallback",
      err instanceof Error ? err.message : String(err)
    );
    return { created: false, reason: "error" };
  }
}
