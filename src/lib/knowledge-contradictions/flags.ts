/**
 * Kill switches for the knowledge-contradiction sweep and the hold-off.
 *
 * Both default OFF when the variable is unset, empty, or any value other
 * than 1, true, on, or yes. The sweep runs in the Next.js route (the Edge // pragma: allowlist secret
 * function is only the cron bridge and checks the same name). The hold-off
 * runs wherever formatHoldOffNote and redactContestedValues run: dashboard
 * chat, the MCP knowledge read, and the vault instructions built before a
 * box sync. There is no copy of the hold-off in the voice bridge or the
 * chat worker.
 */

function envFlagOn(name: string): boolean {
  const value = (process.env[name] ?? "").trim().toLowerCase();
  return value === "1" || value === "true" || value === "on" || value === "yes"; // pragma: allowlist secret
}

/** Owner digests. Off skips the whole sweep, including inserts. */
export function knowledgeContradictionAlertsEnabled(): boolean {
  return envFlagOn("KNOWLEDGE_CONTRADICTION_ALERTS_ENABLED");
}

/** Quoting hold-off. Off leaves knowledge text unchanged and adds no note. */
export function knowledgeContradictionHoldoffEnabled(): boolean {
  return envFlagOn("KNOWLEDGE_CONTRADICTION_HOLDOFF_ENABLED");
}

/** Review mode. Detection runs, nothing is stored or sent. */
export function knowledgeContradictionDryRunEnv(): boolean {
  return envFlagOn("KNOWLEDGE_CONTRADICTION_DRY_RUN");
}
