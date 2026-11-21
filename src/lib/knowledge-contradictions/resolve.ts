/**
 * Owner confirmation: rewrite every conflicting location to the confirmed
 * value, through the normal versioned save paths, and undo it.
 *
 *   identity.md  - section splice via updateBusinessKnowledgeCore
 *                  (the identity editor's exact path: patch, KG extract,
 *                  vault sync), removal gate pre-approved by the owner's
 *                  confirmation.
 *   soul.md / memory.md - targeted section replacement through
 *                  patchBusinessConfig, then a vault sync.
 *   flow steps   - updateAiFlow with editSource
 *                  "knowledge-contradiction-resolution" and the resolving
 *                  owner as editActor, so the version row the snapshot
 *                  trigger writes carries who changed it (and the prior
 *                  definition stays restorable via restore_flow_version).
 *   memory facts - replaceActiveLiteralFact with the owner's confirmation
 *                  as the removal yes; the displaced fact is superseded,
 *                  not deleted.
 *   sent SMS/email - history. Never rewritten; reported as skipped so the
 *                  owner sees exactly what changed and what could not.
 *
 * Every rewrite stores its before text in the resolution record, so the
 * undo (revertConflictResolution) can put it back through the same paths
 * and re-open the conflict. An undo refuses any location whose current
 * text moved on since the resolution, so it never clobbers an edit the
 * owner made after confirming.
 */

import { getBusinessConfig, patchBusinessConfig } from "@/lib/db/configs";
import { getAiFlow, updateAiFlow } from "@/lib/ai-flows/db";
import { listActiveFacts } from "@/lib/memory/graph-db";
import { replaceActiveLiteralFact, OWNER_PROVENANCE } from "@/lib/memory/graph-write";
import {
  readBusinessKnowledge,
  replaceIdentitySection,
  sectionBody,
  splitIdentitySections,
  updateBusinessKnowledgeCore
} from "@/lib/knowledge-tools/identity-sections";
import { scheduleVaultSync } from "@/lib/vps/schedule-vault-sync";
import { logger } from "@/lib/logger";
import type { ConflictValue, DetectedConflict } from "./detect";
import type { ConflictLocation, ConflictLocationRef } from "./extract";
import {
  getConflictById,
  markConflictResolved,
  reopenConflict,
  type ConflictEditRecord,
  type KnowledgeConflictRow
} from "./store";

export const RESOLUTION_EDIT_SOURCE = "knowledge-contradiction-resolution";

export type ResolveDeps = {
  getConflict?: typeof getConflictById;
  readKnowledge?: typeof readBusinessKnowledge;
  updateKnowledge?: typeof updateBusinessKnowledgeCore;
  readConfig?: typeof getBusinessConfig;
  patchConfig?: typeof patchBusinessConfig;
  fetchFlow?: typeof getAiFlow;
  persistFlow?: typeof updateAiFlow;
  listFacts?: typeof listActiveFacts;
  replaceFact?: typeof replaceActiveLiteralFact;
  markResolved?: typeof markConflictResolved;
  reopen?: typeof reopenConflict;
  scheduleVault?: typeof scheduleVaultSync;
};

export type ResolveConflictResult = {
  ok: boolean;
  conflictId: string;
  confirmedValue: string;
  edits: ConflictEditRecord[];
  message: string;
};

/** Confirmed values are short single-line strings, never empty. */
export function validateConfirmedValue(raw: string): { ok: true; value: string } | { ok: false; message: string } {
  const value = raw.trim();
  if (value === "") return { ok: false, message: "Pick one of the values found, or type the current value." };
  if (value.length > 200) {
    return { ok: false, message: "The confirmed value is too long; keep it under 200 characters." };
  }
  if (/[\r\n]/.test(value)) {
    return { ok: false, message: "The confirmed value must be a single line." };
  }
  if (/[—–]/.test(value)) {
    return { ok: false, message: "The confirmed value must not contain a dash character; use a hyphen instead." };
  }
  return { ok: true, value };
}

type ResolvedDeps = Required<ResolveDeps>;

function resolveDeps(deps: ResolveDeps): ResolvedDeps {
  /* c8 ignore start -- production defaults; tests inject every dep */
  return {
    getConflict: deps.getConflict ?? getConflictById,
    readKnowledge: deps.readKnowledge ?? readBusinessKnowledge,
    updateKnowledge: deps.updateKnowledge ?? updateBusinessKnowledgeCore,
    readConfig: deps.readConfig ?? getBusinessConfig,
    patchConfig: deps.patchConfig ?? patchBusinessConfig,
    fetchFlow: deps.fetchFlow ?? getAiFlow,
    persistFlow: deps.persistFlow ?? updateAiFlow,
    listFacts: deps.listFacts ?? listActiveFacts,
    replaceFact: deps.replaceFact ?? replaceActiveLiteralFact,
    markResolved: deps.markResolved ?? markConflictResolved,
    reopen: deps.reopen ?? reopenConflict,
    scheduleVault: deps.scheduleVault ?? scheduleVaultSync
  };
  /* c8 ignore stop */
}

function replaceAll(haystack: string, needle: string, replacement: string): string {
  return haystack.split(needle).join(replacement);
}

function failedEdit(location: ConflictLocation, reason: string): ConflictEditRecord {
  return {
    location: location.location,
    source: location.source,
    before: location.excerpt,
    after: location.excerpt,
    status: "failed",
    reason,
    ref: location.ref
  };
}

function skippedEdit(location: ConflictLocation, reason: string): ConflictEditRecord {
  return {
    location: location.location,
    source: location.source,
    before: location.excerpt,
    after: location.excerpt,
    status: "skipped",
    reason,
    ref: location.ref
  };
}

async function rewriteIdentityLocation(
  businessId: string,
  location: ConflictLocation,
  confirmedValue: string,
  deps: ResolvedDeps
): Promise<ConflictEditRecord> {
  const read = await deps.readKnowledge(businessId);
  const sections = read.sections;
  const target = sections.find((section) => section.content.includes(location.excerpt));
  if (!target) {
    return failedEdit(location, "The text moved since detection, so this spot was left unchanged.");
  }
  const before = target.content;
  const after = replaceAll(before, location.excerpt, confirmedValue);
  const result = await deps.updateKnowledge(businessId, {
    mode: "replace",
    sectionIndex: target.index,
    content: after,
    confirmRemoval: true
  });
  if (!result.ok) {
    return failedEdit(location, `The knowledge save refused the edit: ${result.message}`);
  }
  return {
    location: location.location,
    source: location.source,
    before,
    after,
    status: "rewritten",
    ref: location.ref
  };
}

async function rewriteDocLocation(
  businessId: string,
  location: ConflictLocation,
  confirmedValue: string,
  field: "soul_md" | "memory_md",
  deps: ResolvedDeps
): Promise<ConflictEditRecord> {
  const config = await deps.readConfig(businessId);
  const doc = config?.[field] ?? "";
  const sections = splitIdentitySections(doc);
  const target = sections.find((section) => sectionBody(section).includes(location.excerpt));
  if (!target) {
    return failedEdit(location, "The text moved since detection, so this spot was left unchanged.");
  }
  const before = sectionBody(target);
  const after = replaceAll(before, location.excerpt, confirmedValue);
  // Same splice the identity editor uses: one section's body swapped, the
  // heading and every other section preserved verbatim.
  const spliced = replaceIdentitySection(doc, { index: target.index }, after);
  if (!spliced.ok) {
    return failedEdit(location, `The document save refused the edit: ${spliced.message}`);
  }
  await deps.patchConfig(businessId, { [field]: spliced.next });
  return {
    location: location.location,
    source: location.source,
    before,
    after,
    status: "rewritten",
    ref: location.ref
  };
}

async function rewriteFlowLocation(
  businessId: string,
  location: ConflictLocation,
  confirmedValue: string,
  actor: string,
  deps: ResolvedDeps
): Promise<ConflictEditRecord> {
  const ref = location.ref;
  /* c8 ignore next 3 -- unreachable by construction: rewriteLocation only
     calls this for flow refs, so the guard is a seatbelt, not a branch. */
  if (ref.kind !== "flow") {
    return failedEdit(location, "This location is not a flow step.");
  }
  const flow = await deps.fetchFlow(businessId, ref.flowId);
  if (!flow) {
    return failedEdit(location, "The automation no longer exists, so this step was left unchanged.");
  }
  const definition = JSON.parse(JSON.stringify(flow.definition)) as {
    steps?: Array<Record<string, unknown>>;
  };
  const step = (definition.steps ?? []).find((candidate) => candidate.id === ref.stepId);
  if (!step || typeof step[ref.field] !== "string") {
    return failedEdit(location, "The step moved since detection, so this spot was left unchanged.");
  }
  const before = step[ref.field] as string;
  if (!before.includes(location.excerpt)) {
    return failedEdit(location, "The text moved since detection, so this spot was left unchanged.");
  }
  step[ref.field] = replaceAll(before, location.excerpt, confirmedValue);
  await deps.persistFlow({
    businessId,
    id: ref.flowId,
    definition,
    editSource: RESOLUTION_EDIT_SOURCE,
    editActor: actor
  });
  return {
    location: location.location,
    source: location.source,
    before,
    after: step[ref.field] as string,
    status: "rewritten",
    ref: location.ref
  };
}

async function rewriteMemoryFactLocation(
  businessId: string,
  location: ConflictLocation,
  confirmedValue: string,
  deps: ResolvedDeps
): Promise<ConflictEditRecord> {
  const ref = location.ref;
  /* c8 ignore next 3 -- unreachable by construction: rewriteLocation only
     calls this for memory_fact refs, so the guard is a seatbelt, not a branch. */
  if (ref.kind !== "memory_fact") {
    return failedEdit(location, "This location is not a memory fact.");
  }
  const current = await deps.listFacts(businessId, ref.subjectEntityId, ref.predicate);
  const matching = current.find(
    (row) => !row.object_entity_id && (row.object_value ?? "") === location.excerpt
  );
  if (!matching) {
    return failedEdit(location, "The fact changed since detection, so it was left unchanged.");
  }
  const result = await deps.replaceFact(
    businessId,
    {
      subjectEntityId: ref.subjectEntityId,
      retirePredicate: ref.predicate,
      predicate: ref.predicate,
      objectValue: confirmedValue,
      sourceText: `Owner-confirmed value: ${confirmedValue}`,
      confirmRemoval: true
    },
    {},
    OWNER_PROVENANCE
  );
  if ("needsConfirmation" in result && result.needsConfirmation) {
    return failedEdit(location, "The fact replacement still needs confirmation, so it was left unchanged.");
  }
  return {
    location: location.location,
    source: location.source,
    before: location.excerpt,
    after: confirmedValue,
    status: "rewritten",
    ref: location.ref
  };
}

async function rewriteLocation(
  businessId: string,
  location: ConflictLocation,
  confirmedValue: string,
  actor: string,
  deps: ResolvedDeps
): Promise<ConflictEditRecord> {
  switch (location.ref.kind) {
    case "identity":
      return rewriteIdentityLocation(businessId, location, confirmedValue, deps);
    case "soul":
      return rewriteDocLocation(businessId, location, confirmedValue, "soul_md", deps);
    case "memory":
      return rewriteDocLocation(businessId, location, confirmedValue, "memory_md", deps);
    case "flow":
      return rewriteFlowLocation(businessId, location, confirmedValue, actor, deps);
    case "memory_fact":
      return rewriteMemoryFactLocation(businessId, location, confirmedValue, deps);
    case "outbound":
      return skippedEdit(
        location,
        "Already sent, so it cannot be rewritten. It ages out of the scan in 14 days."
      );
  }
}

function allLocations(conflict: KnowledgeConflictRow): ConflictLocation[] {
  return (conflict.values as DetectedConflict["values"]).flatMap((value) => value.locations);
}

function summarizeEdits(edits: ConflictEditRecord[]): string {
  const rewritten = edits.filter((edit) => edit.status === "rewritten").length;
  const skipped = edits.filter((edit) => edit.status === "skipped").length;
  const failed = edits.filter((edit) => edit.status === "failed").length;
  const parts = [`${rewritten} location${rewritten === 1 ? "" : "s"} updated`];
  if (skipped > 0) parts.push(`${skipped} already-sent message${skipped === 1 ? "" : "s"} left as history`);
  if (failed > 0) parts.push(`${failed} location${failed === 1 ? "" : "s"} could not be updated`);
  return parts.join(", ");
}

/**
 * Apply the owner's answer: rewrite every conflicting location to the
 * confirmed value, then mark the conflict resolved with the edit record.
 * Any failed rewrite leaves the conflict open and reports what changed
 * so far; the owner can retry once the text stops moving.
 */
export async function resolveConflict(
  businessId: string,
  conflictId: string,
  confirmedValueRaw: string,
  actor: string,
  deps: ResolveDeps = {}
): Promise<ResolveConflictResult> {
  const resolved = resolveDeps(deps);
  const checked = validateConfirmedValue(confirmedValueRaw);
  if (!checked.ok) {
    return { ok: false, conflictId, confirmedValue: confirmedValueRaw.trim(), edits: [], message: checked.message };
  }
  const confirmedValue = checked.value;
  const conflict = await resolved.getConflict(businessId, conflictId);
  if (!conflict) {
    return { ok: false, conflictId, confirmedValue, edits: [], message: "That conflict no longer exists." };
  }
  if (conflict.status !== "open") {
    return { ok: false, conflictId, confirmedValue, edits: [], message: "That conflict was already resolved." };
  }
  const edits: ConflictEditRecord[] = [];
  for (const location of allLocations(conflict)) {
    edits.push(await rewriteLocation(businessId, location, confirmedValue, actor, resolved));
  }
  const failed = edits.filter((edit) => edit.status === "failed");
  if (failed.length > 0) {
    if (edits.some((edit) => edit.status === "rewritten")) resolved.scheduleVault(businessId);
    logger.warn("knowledge-contradiction: resolution partially applied", {
      businessId,
      conflictId,
      failed: failed.map((edit) => `${edit.location}: ${edit.reason}`)
    });
    return {
      ok: false,
      conflictId,
      confirmedValue,
      edits,
      message: `Some locations could not be updated, so the conflict stays open. ${summarizeEdits(edits)}.`
    };
  }
  await resolved.markResolved(conflictId, {
    confirmedValue,
    confirmedBy: actor,
    edits,
    resolvedAt: new Date().toISOString()
  });
  resolved.scheduleVault(businessId);
  logger.info("knowledge-contradiction: conflict resolved", {
    businessId,
    conflictId,
    confirmedValue,
    edits: edits.length
  });
  return {
    ok: true,
    conflictId,
    confirmedValue,
    edits,
    message: `Confirmed ${confirmedValue}. ${summarizeEdits(edits)}.`
  };
}

export type RevertConflictResult = {
  ok: boolean;
  conflictId: string;
  edits: ConflictEditRecord[];
  message: string;
};

async function revertEdit(
  businessId: string,
  edit: ConflictEditRecord,
  actor: string,
  deps: ResolvedDeps
): Promise<ConflictEditRecord> {
  const ref: ConflictLocationRef = edit.ref;
  switch (ref.kind) {
    case "identity": {
      const read = await deps.readKnowledge(businessId);
      const target = read.sections.find((section) => section.content === edit.after);
      if (!target) {
        return { ...edit, status: "failed", reason: "The section changed since the resolution, so the undo refused to touch it." };
      }
      const result = await deps.updateKnowledge(businessId, {
        mode: "replace",
        sectionIndex: target.index,
        content: edit.before,
        confirmRemoval: true
      });
      if (!result.ok) {
        return { ...edit, status: "failed", reason: `The knowledge save refused the undo: ${result.message}` };
      }
      return { ...edit, status: "rewritten", before: edit.after, after: edit.before };
    }
    case "soul":
    case "memory": {
      const field = ref.kind === "soul" ? "soul_md" : "memory_md";
      const config = await deps.readConfig(businessId);
      const doc = config?.[field] ?? "";
      const sections = splitIdentitySections(doc);
      const target = sections.find((section) => sectionBody(section) === edit.after);
      if (!target) {
        return { ...edit, status: "failed", reason: "The section changed since the resolution, so the undo refused to touch it." };
      }
      const spliced = replaceIdentitySection(doc, { index: target.index }, edit.before);
      if (!spliced.ok) {
        return { ...edit, status: "failed", reason: `The document save refused the undo: ${spliced.message}` };
      }
      await deps.patchConfig(businessId, { [field]: spliced.next });
      return { ...edit, status: "rewritten", before: edit.after, after: edit.before };
    }
    case "flow": {
      const flow = await deps.fetchFlow(businessId, ref.flowId);
      if (!flow) {
        return { ...edit, status: "failed", reason: "The automation no longer exists." };
      }
      const definition = JSON.parse(JSON.stringify(flow.definition)) as {
        steps?: Array<Record<string, unknown>>;
      };
      const step = (definition.steps ?? []).find((candidate) => candidate.id === ref.stepId);
      if (!step || step[ref.field] !== edit.after) {
        return { ...edit, status: "failed", reason: "The step changed since the resolution, so the undo refused to touch it." };
      }
      step[ref.field] = edit.before;
      await deps.persistFlow({
        businessId,
        id: ref.flowId,
        definition,
        editSource: RESOLUTION_EDIT_SOURCE,
        editActor: actor
      });
      return { ...edit, status: "rewritten", before: edit.after, after: edit.before };
    }
    case "memory_fact": {
      const current = await deps.listFacts(businessId, ref.subjectEntityId, ref.predicate);
      const matching = current.find(
        (row) => !row.object_entity_id && (row.object_value ?? "") === edit.after
      );
      if (!matching) {
        return { ...edit, status: "failed", reason: "The fact changed since the resolution, so the undo refused to touch it." };
      }
      const result = await deps.replaceFact(
        businessId,
        {
          subjectEntityId: ref.subjectEntityId,
          retirePredicate: ref.predicate,
          predicate: ref.predicate,
          objectValue: edit.before,
          sourceText: `Undo of owner-confirmed value: ${edit.before}`,
          confirmRemoval: true
        },
        {},
        OWNER_PROVENANCE
      );
      if ("needsConfirmation" in result && result.needsConfirmation) {
        return { ...edit, status: "failed", reason: "The fact replacement still needs confirmation." };
      }
      return { ...edit, status: "rewritten", before: edit.after, after: edit.before };
    }
    case "outbound":
      return { ...edit, status: "skipped", reason: "Already sent, so there is nothing to undo." };
  }
}

/**
 * Undo a resolution: put every rewritten location back to its prior
 * text through the same save paths, then re-open the conflict so the
 * owner can answer it again. Refuses any location that moved since the
 * resolution instead of clobbering it.
 */
export async function revertConflictResolution(
  businessId: string,
  conflictId: string,
  actor: string,
  deps: ResolveDeps = {}
): Promise<RevertConflictResult> {
  const resolved = resolveDeps(deps);
  const conflict = await resolved.getConflict(businessId, conflictId);
  if (!conflict) {
    return { ok: false, conflictId, edits: [], message: "That conflict no longer exists." };
  }
  if (conflict.status !== "resolved" || !conflict.resolution) {
    return { ok: false, conflictId, edits: [], message: "That conflict has no resolution to undo." };
  }
  const rewrites = conflict.resolution.edits.filter((edit) => edit.status === "rewritten");
  const edits: ConflictEditRecord[] = [];
  for (const edit of rewrites) {
    edits.push(await revertEdit(businessId, edit, actor, resolved));
  }
  const failed = edits.filter((edit) => edit.status === "failed");
  if (failed.length > 0) {
    logger.warn("knowledge-contradiction: undo partially applied", {
      businessId,
      conflictId,
      failed: failed.map((edit) => `${edit.location}: ${edit.reason}`)
    });
    return {
      ok: false,
      conflictId,
      edits,
      message: `Some locations could not be put back, so the resolution stays in place. ${summarizeEdits(edits)}.`
    };
  }
  await resolved.reopen(conflictId);
  resolved.scheduleVault(businessId);
  logger.info("knowledge-contradiction: resolution undone", {
    businessId,
    conflictId,
    edits: edits.length
  });
  return {
    ok: true,
    conflictId,
    edits,
    message: `Undone. ${summarizeEdits(edits)}. The conflict is open again.`
  };
}
