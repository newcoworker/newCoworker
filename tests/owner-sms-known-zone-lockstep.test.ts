import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The engine that writes the owner-operator reply and the guard that
 * checks it must use the same clock. The SMS worker resolves the texter's
 * zone once (knownZone: the owner's roster zone when they are on
 * ai_flow_team_members, else the business zone) and hands it to both.
 * The writer is Deno and the readers are Next, so neither side can import
 * the other: pin the wiring by reading the sources, same shape as
 * tests/owner-sms-turn-budget.test.ts.
 */
const ROOT = join(__dirname, "..");
const WORKER = readFileSync(join(ROOT, "supabase/functions/sms-inbound-worker/index.ts"), "utf8");
const ROUTE = readFileSync(join(ROOT, "src/app/api/internal/owner-sms-turn/route.ts"), "utf8");
const RUN_TURN = readFileSync(join(ROOT, "src/lib/owner-surfaces/run-turn.ts"), "utf8");
const CONTEXT = readFileSync(join(ROOT, "src/lib/owner-surfaces/context.ts"), "utf8");

/** Source between two markers, so the assertion reads the block it means. */
function sliceBetween(src: string, start: string, end: string): string {
  const from = src.indexOf(start);
  expect(from, `marker not found: ${start}`).toBeGreaterThan(-1);
  const to = src.indexOf(end, from + start.length);
  expect(to, `marker not found: ${end}`).toBeGreaterThan(-1);
  return src.slice(from, to);
}

describe("owner SMS knownZone: engine and guard share one clock", () => {
  it("the worker passes its resolved zone into the owner-sms-turn request", () => {
    // The fetch body in callOwnerOperatorTurn carries the zone the worker
    // already resolved for this turn.
    expect(WORKER).toContain("knownZone: args.knownZone");
  });

  it("the worker hands its resolved zone to the operator turn call", () => {
    const call = sliceBetween(WORKER, "await callOwnerOperatorTurn({", "});");
    expect(call).toContain("knownZone");
  });

  it("the worker guards the operator reply on that same resolved zone", () => {
    // Already true; pinned so a later refactor cannot silently move the
    // guard back onto the business clock while the engine moves on.
    // The guard call ends at the first `});` after its opening, so slice
    // to there (the call's own arguments sit between the two markers).
    const start = WORKER.indexOf('if (operator.kind === "reply")');
    expect(start, "operator reply block").toBeGreaterThan(-1);
    const guardAt = WORKER.indexOf("guardSmsReply", start);
    expect(guardAt, "operator guard call").toBeGreaterThan(-1);
    const end = WORKER.indexOf("});", guardAt);
    expect(end, "operator guard call end").toBeGreaterThan(-1);
    expect(WORKER.slice(start, end)).toContain("timezone: knownZone");
  });

  it("the route accepts the zone and hands it to the turn runner", () => {
    expect(ROUTE).toContain("knownZone: z.string()");
    expect(ROUTE).toContain("knownZone: body.knownZone");
  });

  it("the runner forwards the zone to the context load", () => {
    expect(RUN_TURN).toContain("knownZone?: string | null");
    expect(RUN_TURN).toContain("...(args.knownZone ? { knownZone: args.knownZone } : {})");
  });

  it("the context load lets the resolved zone win over the business zone", () => {
    expect(CONTEXT).toContain("knownZone?: string | null");
    expect(CONTEXT).toContain("opts.knownZone");
  });
});
