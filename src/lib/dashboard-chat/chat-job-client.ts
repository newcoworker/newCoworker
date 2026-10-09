/**
 * Browser-side helpers for a dashboard chat job. The hook in
 * useDashboardChatTransport is the production caller. Kept pure so the
 * "watch this job" decision and the draft payload can be tested without
 * rendering the hook.
 */

import { AGENT_OUTPUT_FORMATS, type AgentOutputFormat } from "@/lib/agents/core";

export type ClientChatDraft =
  | { kind: "aiflow"; definition: unknown; warnings: string[] }
  | {
      kind: "agent";
      name: string;
      instructions: string;
      outputFormat: AgentOutputFormat;
    };

const AGENT_FORMATS: ReadonlySet<string> = new Set(AGENT_OUTPUT_FORMATS);

/**
 * Inline replies are already in the POST body. Every other mode that
 * carries a job id (the VPS worker, and a platform turn finishing in
 * `after()`) is watched until the assistant row lands.
 */
export function shouldWatchChatJob(
  mode: string | undefined,
  jobId: string | undefined
): boolean {
  return mode !== "inline" && typeof jobId === "string" && jobId.length > 0;
}

/** Keep only drafts the chat card can render. Anything else is dropped. */
export function chatDraftsFromJobPayload(value: unknown): ClientChatDraft[] {
  if (!Array.isArray(value)) return [];
  const drafts: ClientChatDraft[] = [];
  for (const item of value) {
    const draft = oneDraft(item);
    if (draft) drafts.push(draft);
  }
  return drafts;
}

function oneDraft(item: unknown): ClientChatDraft | null {
  if (!item || typeof item !== "object") return null;
  const rec = item as Record<string, unknown>;
  if (rec.kind === "aiflow") {
    if (rec.definition === undefined || !Array.isArray(rec.warnings)) return null;
    return {
      kind: "aiflow",
      definition: rec.definition,
      warnings: rec.warnings as string[]
    };
  }
  if (rec.kind === "agent") {
    if (typeof rec.name !== "string" || typeof rec.instructions !== "string") return null;
    if (typeof rec.outputFormat !== "string" || !AGENT_FORMATS.has(rec.outputFormat)) return null;
    return {
      kind: "agent",
      name: rec.name,
      instructions: rec.instructions,
      outputFormat: rec.outputFormat as AgentOutputFormat
    };
  }
  return null;
}
