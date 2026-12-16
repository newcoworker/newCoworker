/**
 * Apply one owner reply to the single gate it names.
 *
 * Dashboard chat calls this before the model. SMS uses the same resolver
 * and writes the same statuses. A reply that names nothing open returns
 * null so the caller can treat the text as an ordinary message.
 */

import { logger } from "@/lib/logger";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  approvalReplyAck,
  delegatedTaskStatus,
  flowRunStatusForDecision,
  TODO_FILE_FAILED_NOTE,
  approvalWhenTasksUnknown,
  looksLikeApprovalCommand,
  openApprovalGates,
  resolveOwnerApprovalReply,
  sortApprovalsNewestFirst,
  taskTableMissing,
  type OpenApproval
} from "../../../supabase/functions/_shared/ai_flows/owner_approval_reply";
import {
  APPROVAL_SMS_TTL_MS,
  approvalSmsEligible,
  timeOf
} from "../../../supabase/functions/_shared/ai_flows/reply_binding";
import { grantAlwaysAllowRule } from "@/lib/owner-approvals/rules";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

type TaskRow = {
  id?: unknown;
  subject?: unknown;
  body?: unknown;
  action_label?: unknown;
  created_at?: unknown;
  expires_at?: unknown;
};

function taskGate(row: TaskRow, nowMs: number): OpenApproval | null {
  if (typeof row.id !== "string" || !row.id) return null;
  const created = timeOf(row.created_at);
  const expires = timeOf(row.expires_at) ?? (created != null ? created + APPROVAL_SMS_TTL_MS : null);
  if (
    !approvalSmsEligible({
      expiresAt: expires,
      promptedAt: row.created_at,
      parkedAt: row.created_at,
      latestPromptAtMs: null,
      nowMs
    })
  ) {
    return null;
  }
  const subject = typeof row.subject === "string" ? row.subject.trim() : "";
  const labelRaw = typeof row.action_label === "string" ? row.action_label.trim() : "";
  return {
    id: row.id,
    kind: "email_task",
    actionLabel: labelRaw || subject || "email task",
    options: ["approve", "cancel"],
    alwaysAllowEligible: true, // pragma: allowlist secret
    actionKind: "owner_email_task",
    flowId: null,
    promptedAtMs: created
  };
}

async function attachTodo(
  db: SupabaseClient,
  businessId: string,
  taskId: string,
  title: string,
  details: string
): Promise<boolean> {
  const inserted = await db
    .from("todos")
    .insert({
      business_id: businessId,
      title: title.slice(0, 200),
      details: details.slice(0, 2000),
      created_by: null
    })
    .select("id")
    .single();
  const todoId = (inserted.data as { id?: unknown } | null)?.id;
  if (inserted.error || typeof todoId !== "string") {
    logger.warn("owner email task to-do failed", {
      businessId,
      taskId,
      error: inserted.error?.message ?? "missing id"
    });
    return false;
  }
  const linked = await db
    .from("owner_delegated_tasks")
    .update({ todo_id: todoId })
    .eq("id", taskId)
    .eq("business_id", businessId);
  if (linked.error) {
    logger.warn("owner email task to-do link failed", {
      businessId,
      taskId,
      error: linked.error.message
    });
    return false;
  }
  return true; // pragma: allowlist secret
}

/**
 * Answer a pending approval, or null when this text is not one.
 * Ask and refuse replies are returned as text and write nothing.
 */
export async function answerOwnerApprovalReply(
  args: { businessId: string; reply: string; decidedBy: string },
  client?: SupabaseClient
): Promise<string | null> {
  if (!looksLikeApprovalCommand(args.reply)) return null;
  /* c8 ignore next -- production client; tests inject one */
  const db = client ?? (await createSupabaseServiceClient());
  const nowMs = Date.now();
  const [runs, tasks] = await Promise.all([
    db
      .from("ai_flow_runs")
      .select("id, context, updated_at")
      .eq("business_id", args.businessId)
      .eq("status", "awaiting_approval")
      .order("updated_at", { ascending: false })
      .limit(10),
    db
      .from("owner_delegated_tasks")
      .select("id, subject, body, action_label, created_at, expires_at")
      .eq("business_id", args.businessId)
      .eq("status", "needs_approval")
      .order("created_at", { ascending: false })
      .limit(10)
  ]);
  if (runs.error) return null;
  // The task table is new. A lookup failure must not block a flow approval
  // the owner already answered.
  if (tasks.error) {
    logger.warn("owner delegated task lookup failed", {
      businessId: args.businessId,
      error: tasks.error.message
    });
  }

  const flowGates = openApprovalGates(
    (Array.isArray(runs.data) ? runs.data : []) as {
      id: string;
      updated_at?: string | null;
      context: Record<string, unknown> | null;
    }[],
    null,
    nowMs
  );
  const taskRows = Array.isArray(tasks.data) ? (tasks.data as TaskRow[]) : [];
  const taskGates = taskRows.map((row) => taskGate(row, nowMs)).filter((gate): gate is OpenApproval => gate !== null);
  const taskById = new Map<string, TaskRow>();
  for (const row of taskRows) {
    if (typeof row.id === "string") taskById.set(row.id, row);
  }
  const flowById = new Map<string, { context: Record<string, unknown> | null }>();
  for (const row of Array.isArray(runs.data) ? runs.data : []) {
    const record = row as { id?: unknown; context?: unknown };
    if (typeof record.id === "string") {
      const context =
        record.context && typeof record.context === "object" && !Array.isArray(record.context)
          ? (record.context as Record<string, unknown>)
          : null;
      flowById.set(record.id, { context });
    }
  }

  const tasksUnknown = Boolean(tasks.error) && !taskTableMissing(tasks.error);
  const resolution = tasksUnknown
    ? approvalWhenTasksUnknown(args.reply, sortApprovalsNewestFirst(flowGates))
    : resolveOwnerApprovalReply(args.reply, sortApprovalsNewestFirst([...flowGates, ...taskGates]));
  if (resolution.kind === "none") return null;
  if (resolution.kind === "ask" || resolution.kind === "refuse_always") return resolution.text;

  const decidedAt = new Date(nowMs).toISOString();
  if (resolution.gateKind === "email_task") {
    const status = delegatedTaskStatus(resolution.decision);
    const updated = await db
      .from("owner_delegated_tasks")
      .update({ status, decided_at: decidedAt, decided_by: args.decidedBy })
      .eq("business_id", args.businessId)
      .eq("id", resolution.id)
      .eq("status", "needs_approval")
      .select("id");
    if (updated.error) return "I couldn't apply that. Nothing was changed.";
    if (!Array.isArray(updated.data) || updated.data.length === 0) {
      return "That request was already handled, no change made.";
    }
    let todoNote = "";
    if (status === "queued") {
      const task = taskById.get(resolution.id);
      const subject = task && typeof task.subject === "string" ? task.subject : "";
      const body = task && typeof task.body === "string" ? task.body : "";
      const filed = await attachTodo(db, args.businessId, resolution.id, subject || resolution.actionLabel, body);
      if (!filed) todoNote = TODO_FILE_FAILED_NOTE;
    }
    const ack = approvalReplyAck(resolution.decision, resolution.actionLabel, false);
    if (!resolution.alwaysAllow) return ack + todoNote;
    const granted = await grantAlwaysAllowRule(
      {
        businessId: args.businessId,
        actionKind: resolution.actionKind,
        flowId: null,
        label: resolution.actionLabel,
        createdBy: args.decidedBy
      },
      db
    );
    if (!granted.ok) return `${ack}${todoNote} I couldn't save the always-allow rule.`;
    return approvalReplyAck(resolution.decision, resolution.actionLabel, true) + todoNote; // pragma: allowlist secret
  }

  const current = flowById.get(resolution.id);
  const updated = await db
    .from("ai_flow_runs")
    .update({
      status: flowRunStatusForDecision(resolution.decision),
      context: {
        ...(current?.context ?? {}),
        approval: {
          decision: resolution.decision,
          decided_by: args.decidedBy,
          note: null,
          decided_at: decidedAt
        }
      },
      claimed_at: null,
      updated_at: decidedAt
    })
    .eq("business_id", args.businessId)
    .eq("id", resolution.id)
    .eq("status", "awaiting_approval")
    .select("id");
  if (updated.error) return "I couldn't apply that. Nothing was changed.";
  if (!Array.isArray(updated.data) || updated.data.length === 0) {
    return "That request was already handled, no change made.";
  }
  const ack = approvalReplyAck(resolution.decision, resolution.actionLabel, false);
  if (!resolution.alwaysAllow) return ack;
  const granted = await grantAlwaysAllowRule(
    {
      businessId: args.businessId,
      actionKind: resolution.actionKind,
      flowId: resolution.flowId,
      label: resolution.actionLabel || resolution.actionKind,
      createdBy: args.decidedBy
    },
    db
  );
  if (!granted.ok) return `${ack} I couldn't save the always-allow rule.`;
  return approvalReplyAck(resolution.decision, resolution.actionLabel, true); // pragma: allowlist secret
}
