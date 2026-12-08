#!/usr/bin/env tsx
/**
 * One-shot: take one teammate (Dave) out of every live transfer on a set of
 * flows and route them to another (Gabrielle), with the AI answering first on
 * inbound partner lines. Approved by Brian 2026-12-08 for Amy Laidlaw.
 *
 * Per flow shape (detected, never guessed):
 *   A. Inbound voice flow whose only step is a voice_transfer: becomes
 *      AI-first. A ring_handoff to the new teammate is the fallback when the
 *      AI cannot answer; the voice_ai_intake answers, warm-forwards the caller
 *      to the teammate (reachTeammate), and when they miss it screens the
 *      caller and books a phone call back (voice-bridge #2497). Summary to
 *      the owner ref, copy to the teammate.
 *   B. Inbound voice flow already AI-first (ring_handoff* then
 *      voice_ai_intake answerFirst): the rings collapse to one ring of the
 *      teammate, the intake gains the warm forward, and the summary goes to
 *      the owner ref with a copy to the teammate. Persona, accept-on-prompt
 *      and brief are kept.
 *   C. arm_voice_transfer to the removed teammate: re-pointed at the teammate.
 *   D. place_ai_call steps:
 *      - reachTeammate: the removed teammate and the owner come off the
 *        ladder, the new teammate goes first, anyone else (a buyer backup)
 *        keeps their place after. rotateFirst and reachAssignedAgentFirst
 *        are dropped (the ladder now has a fixed first person).
 *      - transfer to the removed teammate: re-pointed at the new teammate.
 *      - summary kept on the removed teammate (notifyRef): the new teammate
 *        is added as the copy (alsoNotifyRef, #2498).
 *
 * Step ids are kept wherever the step survives, so a parked run resumes on
 * the same id. Validated through parseAiFlowDefinition, idempotent, dry-run
 * by default (prints the diff summary), ledger-recorded. Refuses while runs
 * are in flight unless --force. Enqueues nothing, calls nobody, texts nobody.
 * Contact numbers are compared in memory and never printed.
 *
 * Usage:
 *   npx tsx scripts/oneshot/amy-live-transfers-to-gabby.ts --business <uuid> \
 *     --flows <id,id,...> --from-ref <employee uuid> --to-ref <employee uuid> \
 *     --owner-ref <employee uuid> [--apply] [--force]
 */
import { walkSteps } from "./amy-clever-lead-type";

type AnyStep = Record<string, unknown> & { id?: unknown; type?: unknown };
type AnyDef = { steps?: unknown; trigger?: unknown } & Record<string, unknown>;
export type Ref = { source: "employee"; id: string; label: string };
export type People = {
  from: Ref & { e164: string };
  to: Ref & { e164: string };
  owner: Ref & { e164: string };
};

export const FORWARD_RING_SECONDS = 20;
export const FORWARD_CAPTURE_FIELDS = [
  "name",
  "phone",
  "email",
  "address",
  "price",
  "timeframe",
  "notes"
];

export function forwardPersona(businessName: string, teammateFirstName: string): string {
  return (
    `Hi, this is ${businessName}. Thanks for connecting us. ` +
    `I'm going to try to get ${teammateFirstName} on the line for you right now.`
  );
}

const ref = (p: Ref): Ref => ({ source: "employee", id: p.id, label: p.label });
const isRefTo = (v: unknown, p: Ref): boolean =>
  !!v && typeof v === "object" && (v as { id?: unknown }).id === p.id;

function isVoice(def: AnyDef): boolean {
  const t = def.trigger as { channel?: unknown } | undefined;
  return t?.channel === "voice";
}

export function patchDefinition(
  def: AnyDef,
  people: People,
  opts: { persona: string }
): { changed: string[]; problems: string[] } {
  const changed: string[] = [];
  const problems: string[] = [];
  const trunk = Array.isArray(def.steps) ? (def.steps as AnyStep[]) : [];

  // A: lone voice_transfer on an inbound line.
  if (isVoice(def) && trunk.length === 1 && trunk[0].type === "voice_transfer") {
    def.steps = [
      {
        id: "ring_forward",
        type: "ring_handoff",
        toRef: ref(people.to),
        ringSeconds: FORWARD_RING_SECONDS
      },
      {
        id: "ai",
        type: "voice_ai_intake",
        answerFirst: true,
        persona: opts.persona,
        notifyRef: ref(people.owner),
        alsoNotifyRef: ref(people.to),
        captureFields: [...FORWARD_CAPTURE_FIELDS],
        reachTeammate: { refs: [ref(people.to)], ringSeconds: FORWARD_RING_SECONDS }
      }
    ];
    changed.push(`${String(trunk[0].id)}: voice_transfer -> AI answers first, forwards to ${people.to.label}`);
    return { changed, problems };
  }

  // B: already AI-first.
  if (isVoice(def) && trunk.length >= 2) {
    const intake = trunk[trunk.length - 1];
    const rings = trunk.slice(0, -1);
    if (
      intake.type === "voice_ai_intake" &&
      intake.answerFirst === true &&
      rings.every((s) => s.type === "ring_handoff")
    ) {
      const alreadyRings =
        rings.length === 1 && isRefTo(rings[0].toRef, people.to) && !rings[0].toE164;
      if (!alreadyRings) {
        def.steps = [
          {
            id: String(rings[0].id),
            type: "ring_handoff",
            toRef: ref(people.to),
            ringSeconds: FORWARD_RING_SECONDS
          },
          intake
        ];
        changed.push(`rings: ${rings.length} ring(s) -> one ring of ${people.to.label}`);
      }
      if (!isRefTo(intake.notifyRef, people.owner) || intake.notifyE164) {
        delete intake.notifyE164;
        intake.notifyRef = ref(people.owner);
        changed.push(`${String(intake.id)}: summary to ${people.owner.label}`);
      }
      if (!isRefTo(intake.alsoNotifyRef, people.to) || intake.alsoNotifyE164) {
        delete intake.alsoNotifyE164;
        intake.alsoNotifyRef = ref(people.to);
        changed.push(`${String(intake.id)}: copy to ${people.to.label}`);
      }
      const rt = intake.reachTeammate as { refs?: unknown[] } | undefined;
      if (!rt || !Array.isArray(rt.refs) || rt.refs.length !== 1 || !isRefTo(rt.refs[0], people.to)) {
        intake.reachTeammate = { refs: [ref(people.to)], ringSeconds: FORWARD_RING_SECONDS };
        changed.push(`${String(intake.id)}: warm-forwards to ${people.to.label}`);
      }
      return { changed, problems };
    }
  }

  for (const step of walkSteps(def.steps)) {
    const id = String(step.id);
    // C
    if (step.type === "arm_voice_transfer") {
      if (isRefTo(step.toRef, people.from) || step.toE164 === people.from.e164) {
        delete step.toE164;
        step.toRef = ref(people.to);
        changed.push(`${id}: armed transfer -> ${people.to.label}`);
      }
      continue;
    }
    if (step.type !== "place_ai_call") continue;
    // D: ladder
    const rt = step.reachTeammate as Record<string, unknown> | undefined;
    if (rt && Array.isArray(rt.refs)) {
      const refs = rt.refs as unknown[];
      const others = refs.filter(
        (r) => !isRefTo(r, people.from) && !isRefTo(r, people.owner) && !isRefTo(r, people.to)
      );
      const next = [ref(people.to), ...others];
      const same =
        JSON.stringify(refs.map((r) => (r as { id?: unknown }).id)) ===
        JSON.stringify(next.map((r) => (r as { id?: unknown }).id));
      if (!same || rt.rotateFirst !== undefined || rt.reachAssignedAgentFirst !== undefined) {
        rt.refs = next;
        delete rt.rotateFirst;
        delete rt.reachAssignedAgentFirst;
        changed.push(
          `${id}: ladder -> ${next.map((r) => (r as Ref).label).join(", then ")}`
        );
      }
    }
    // D: single transfer
    const tr = step.transfer as Record<string, unknown> | undefined;
    if (tr && (isRefTo(tr.toRef, people.from) || tr.toE164 === people.from.e164)) {
      delete tr.toE164;
      tr.toRef = ref(people.to);
      changed.push(`${id}: transfer -> ${people.to.label}`);
    }
    // D: summary stays with the removed teammate, copy to the new one
    if (isRefTo(step.notifyRef, people.from) && !step.copySummaryToAssignedAgent) {
      if (!isRefTo(step.alsoNotifyRef, people.to)) {
        step.alsoNotifyRef = ref(people.to);
        changed.push(`${id}: summary copy to ${people.to.label}`);
      }
    }
  }
  // Anything still ringing the removed teammate is a shape this script
  // does not know: refuse rather than leave a half-converted flow.
  const leftover = JSON.stringify(def.steps ?? []);
  if (leftover.includes(people.from.e164)) {
    problems.push(`a step still dials ${people.from.label}'s number directly`);
  }
  for (const step of walkSteps(def.steps)) {
    const rt = step.reachTeammate as { refs?: unknown[] } | undefined;
    if (rt?.refs?.some((r) => isRefTo(r, people.from))) {
      problems.push(`${String(step.id)} still rings ${people.from.label}`);
    }
    const tr = step.transfer as { toRef?: unknown } | undefined;
    if (tr && isRefTo(tr.toRef, people.from)) {
      problems.push(`${String(step.id)} still transfers to ${people.from.label}`);
    }
    if (isRefTo(step.toRef, people.from)) {
      problems.push(`${String(step.id)} still rings or transfers to ${people.from.label}`);
    }
    const targets = Array.isArray(step.targets) ? (step.targets as Array<{ toRef?: unknown }>) : [];
    if (targets.some((t) => isRefTo(t?.toRef, people.from))) {
      problems.push(`${String(step.id)} still has ${people.from.label} as a target`);
    }
  }
  return { changed, problems };
}

/** Patched keys that schema validation removed (an outdated checkout). */
export function keysDroppedByValidation(patched: unknown, validated: unknown): string[] {
  const count = (v: unknown, k: string): number =>
    JSON.stringify(v ?? null).split(`"${k}":`).length - 1;
  return ["reachTeammate", "alsoNotifyRef", "notifyRef", "toRef"].filter(
    (k) => count(validated, k) < count(patched, k)
  );
}

/* c8 ignore start -- the IO shell; the pure patch above is tested */

if (import.meta.url === `file://${process.argv[1]}`) {
  const { loadEnv } = await import("../../debug/_shared.ts");
  loadEnv();
  const { createClient } = await import("@supabase/supabase-js");
  const { parseAiFlowDefinition, summarizeDefinition } = await import(
    "../../src/lib/ai-flows/schema.ts"
  );
  const { recordOneshotApplied } = await import("./_ledger.ts");
  const { diffAiFlowDefinitions, formatAiFlowDefinitionDiff } = await import(
    "./_ai-flow-definition-diff.ts"
  );

  const argOf = (name: string): string | null => {
    const i = process.argv.indexOf(`--${name}`);
    const v = i >= 0 ? process.argv[i + 1] : undefined;
    return v && !v.startsWith("--") ? v : null;
  };
  const APPLY = process.argv.includes("--apply");
  const FORCE = process.argv.includes("--force");
  const BUSINESS_ID = argOf("business");
  const FLOWS = (argOf("flows") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const FROM = argOf("from-ref");
  const TO = argOf("to-ref");
  const OWNER = argOf("owner-ref");
  if (!BUSINESS_ID || FLOWS.length === 0 || !FROM || !TO || !OWNER) {
    console.error(
      "Usage: tsx scripts/oneshot/amy-live-transfers-to-gabby.ts --business <uuid> --flows <id,...> --from-ref <uuid> --to-ref <uuid> --owner-ref <uuid> [--apply] [--force]"
    );
    process.exit(2);
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? "";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  if (!url || !key) {
    console.error("NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY required in .env");
    process.exit(2);
  }
  const db = createClient(url, key, { auth: { persistSession: false } });

  const person = async (id: string): Promise<Ref & { e164: string }> => {
    const { data, error } = await db
      .from("ai_flow_team_members")
      .select("id,name,phone_e164")
      .eq("business_id", BUSINESS_ID)
      .eq("id", id)
      .maybeSingle();
    const row = data as { id: string; name: string; phone_e164: string | null } | null;
    if (error || !row || !row.phone_e164) {
      console.error(`team member ${id} not found or has no phone`);
      process.exit(2);
    }
    return { source: "employee", id: row.id, label: row.name, e164: row.phone_e164 };
  };
  const people: People = { from: await person(FROM), to: await person(TO), owner: await person(OWNER) };
  const { data: biz } = await db.from("businesses").select("name").eq("id", BUSINESS_ID).maybeSingle();
  const businessName = String((biz as { name?: string } | null)?.name ?? "our office");
  const persona = forwardPersona(businessName, people.to.label.split(" ")[0] ?? people.to.label);

  let failed = false;
  const applied: string[] = [];
  const { data: allFlows, error: listErr } = await db
    .from("ai_flows")
    .select("id,name,enabled,definition")
    .eq("business_id", BUSINESS_ID)
    .is("deleted_at", null);
  if (listErr) {
    console.error(`flow read failed: ${listErr.message}`);
    process.exit(1);
  }
  type FlowRow = { id: string; name: string; enabled: boolean; definition: AnyDef };
  for (const flowId of FLOWS) {
    const hits = ((allFlows ?? []) as FlowRow[]).filter((r) => r.id.startsWith(flowId));
    if (hits.length !== 1) {
      console.error(`flow ${flowId}: ${hits.length} matches, skipped`);
      failed = true;
      continue;
    }
    const row = hits[0]!;
    const flow = row;
    console.log(`\n=== ${flow.name} (id=${flow.id}, enabled=${flow.enabled}) ===`);
    const next = JSON.parse(JSON.stringify(flow.definition)) as AnyDef;
    const { changed, problems } = patchDefinition(next, people, { persona });
    if (problems.length > 0) {
      for (const p of problems) console.error(`  problem: ${p}`);
      failed = true;
      continue;
    }
    if (changed.length === 0) {
      console.log("  already converged, no changes");
      continue;
    }
    for (const c of changed) console.log(`  - ${c}`);
    let validated;
    try {
      validated = parseAiFlowDefinition(next);
    } catch (e) {
      const issues = (e as { issues?: string[] }).issues;
      console.error(`  would not validate: ${String(e)}${issues ? "\n    " + issues.join("\n    ") : ""}`);
      failed = true;
      continue;
    }
    // The schema strips fields it does not know: run this from a checkout
    // that has voice_ai_intake.reachTeammate (#2494) and
    // place_ai_call.alsoNotifyRef (#2498), or the patch would be dropped.
    const lost = keysDroppedByValidation(next, validated);
    if (lost.length > 0) {
      console.error(`  validation dropped ${lost.join(", ")}; this checkout's schema is too old`);
      failed = true;
      continue;
    }
    console.log(formatAiFlowDefinitionDiff(diffAiFlowDefinitions(flow.definition, validated)));
    console.log(`  after: ${summarizeDefinition(validated)}`);
    const { data: live, error: liveErr } = await db
      .from("ai_flow_runs")
      .select("id,status")
      .eq("flow_id", flow.id)
      .not("status", "in", '("done","failed","canceled")');
    if (liveErr) {
      // Fail closed: an unknown in-flight count must not skip the guard.
      console.error(`  in-flight run check failed: ${liveErr.message}`);
      failed = true;
      continue;
    }
    if ((live ?? []).length > 0) {
      console.log(`  ${(live ?? []).length} run(s) in flight`);
      if (!FORCE) {
        console.error("  refusing without --force (step ids are kept, so parked runs resume)");
        failed = true;
        continue;
      }
    }
    if (!APPLY) continue;
    const { data: updated, error: upErr } = await db
      .from("ai_flows")
      .update({ definition: validated })
      .eq("id", flow.id)
      .eq("business_id", BUSINESS_ID)
      .select("id");
    if (upErr || (updated ?? []).length !== 1) {
      console.error(`  update failed: ${upErr?.message ?? `${(updated ?? []).length} rows`}`);
      failed = true;
      continue;
    }
    applied.push(flow.id);
    console.log("  written");
  }
  if (APPLY && applied.length > 0) {
    await recordOneshotApplied(db, {
      scriptPath: process.argv[1] ?? "amy-live-transfers-to-gabby.ts",
      businessId: BUSINESS_ID,
      details: { flow_ids: applied }
    });
  }
  if (!APPLY) console.log("\n[dry-run] Not writing. Re-run with --apply.");
  process.exit(failed ? 1 : 0);
}

/* c8 ignore stop */
