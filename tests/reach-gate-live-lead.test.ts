import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  assessALegLiveState,
  LEAD_NOT_LIVE_DETAIL,
  LEAD_VOICEMAIL_DETAIL,
  REACH_CORRECTION_SMS_BODY,
  readALegSessionContext,
  readALegTransferGate,
  runReachLadder,
  type ALegTransferGate,
  type ReachLadderConfig,
  type ReachTelnyxDeps
} from "../vps/voice-bridge/src/reach-teammate";

/**
 * The reach gate for live-lead transfers (Nov 30 2026 prod incident).
 *
 * An outbound place_ai_call with reachTeammate + preSmsTemplate: the A leg's
 * premium AMD said "machine" 3s in (a phone call screener answered), the
 * model called transfer_to_owner 22s later, the ladder dialed teammate 1 and
 * sent the "LIVE TRANSFER incoming" pre-SMS, the screener then played "leave
 * a message after the tone", the beep fired, voicemail_reached left the
 * script, and the ladder kept ringing teammate 1 until the bridge closed,
 * so the teammate got a false pickup alert and a ringing phone for a
 * voicemail. Three root causes: the transfer never read the A leg's AMD
 * state before dialing or texting; nothing aborted the ladder when the A leg
 * was proven a voicemail; a pre-SMS already sent was never corrected.
 *
 * Fixtures are the brief's hand-written cases, synthetic data only.
 * Lead Pat Example +16025550100; teammates Sam Rivera +16025550101 and Lee
 * Example +16025550102; A-leg id "v3:AbC123xyz".
 */

const A_LEG = "v3:AbC123xyz";
const BIZ = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";
const SAM = "+16025550101";
const LEE = "+16025550102";
const PRE_SMS_BODY = "LIVE TRANSFER incoming, pick up! Pat Example. They are on the line now.";

const CONFIG: ReachLadderConfig = {
  targets: [
    { name: "Sam Rivera", e164: SAM },
    { name: "Lee Example", e164: LEE }
  ],
  ringSeconds: 5,
  preSmsBody: PRE_SMS_BODY,
  connectionId: "conn-1",
  fromE164: "+16025550000"
};

/** Instant polls: production grace is 6s and would make timeout tests wait that long. */
const FAST_POLL = { pollMs: 1, sleep: async () => undefined as void, graceMs: 0 };

/**
 * A supabase stub whose session CONTEXT is scripted per read (last repeats),
 * plus the context-merge RPC the ladder uses for the reach_bridged shield
 * and the voicemail-correction stamp. Reads are counted so a test can prove
 * the ladder stopped reading after it bridged.
 *
 * The gate is injected as a callback that reads through readALegTransferGate,
 * so a gate read consumes the first scripted context, exactly like the
 * production path in index.ts.
 */
function gateSession(contexts: Array<Record<string, unknown> | null>) {
  let i = 0;
  let reads = 0;
  const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const stub = {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => {
            reads += 1;
            const context = contexts[Math.min(i, contexts.length - 1)];
            i += 1;
            return { data: { context: context ?? {} }, error: null };
          }
        })
      })
    }),
    rpc: async (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args });
      return { data: null, error: null };
    }
  };
  return Object.assign(stub, {
    rpcCalls,
    readCount: () => reads
  }) as unknown as Parameters<typeof runReachLadder>[0] & {
    rpcCalls: typeof rpcCalls;
    readCount: () => number;
  };
}

/** A context whose rung answered AND cleared AMD as human. */
function answeredHuman(attempt: number, bLeg: string): Record<string, unknown> {
  return {
    reach: { attempt, status: "answered", b_leg: bLeg },
    reach_amd: { attempt, verdict: "human" }
  };
}

function gateDeps(overrides: Partial<ReachTelnyxDeps> = {}): {
  telnyx: ReachTelnyxDeps;
  calls: {
    dial: unknown[];
    bridge: unknown[];
    hangup: string[];
    preSms: Array<{ to: string; body: string }>;
    correctionSms: Array<{ to: string; body: string }>;
  };
} {
  const calls = {
    dial: [] as unknown[],
    bridge: [] as unknown[],
    hangup: [] as string[],
    preSms: [] as Array<{ to: string; body: string }>,
    correctionSms: [] as Array<{ to: string; body: string }>
  };
  const telnyx: ReachTelnyxDeps = {
    dial: async (opts) => {
      calls.dial.push(opts);
      return { ok: true, status: 200, callControlId: `b-leg-${calls.dial.length}` };
    },
    bridge: async (leg, opts) => {
      calls.bridge.push({ leg, ...opts });
      return { ok: true, status: 200 };
    },
    hangup: async (leg) => {
      calls.hangup.push(leg);
      return { ok: true, status: 200 };
    },
    sendPreSms: async (to, body) => {
      calls.preSms.push({ to, body });
    },
    sendCorrectionSms: async (to, body) => {
      calls.correctionSms.push({ to, body });
    },
    ...overrides
  };
  return { telnyx, calls };
}

/** The production gate, wired exactly as index.ts wires it. */
const realGate = (supa: Parameters<typeof runReachLadder>[0], id: string) =>
  readALegTransferGate(supa, id);

describe("assessALegLiveState", () => {
  it("voicemail is proven by the claim, the speak start, or the spoken stamp", () => {
    expect(assessALegLiveState({ voicemail_claimed: true }).voicemailProven).toBe(true);
    expect(
      assessALegLiveState({ voicemail_speak_started_at: "2026-11-30T22:00:00.000Z" })
        .voicemailProven
    ).toBe(true);
    expect(assessALegLiveState({ voicemail_spoken: true }).voicemailProven).toBe(true);
    expect(assessALegLiveState({ machine_detected: true }).voicemailProven).toBe(false);
    expect(assessALegLiveState({}).voicemailProven).toBe(false);
    expect(assessALegLiveState(null).voicemailProven).toBe(false);
  });

  it("a machine stamp is unwithdrawn until screening or an explicit clear", () => {
    expect(assessALegLiveState({ machine_detected: true }).machineUnwithdrawn).toBe(true);
    expect(
      assessALegLiveState({ machine_detected: true, ios_screening: true }).machineUnwithdrawn
    ).toBe(false);
    expect(assessALegLiveState({ machine_detected: false }).machineUnwithdrawn).toBe(false);
    expect(assessALegLiveState({}).machineUnwithdrawn).toBe(false);
  });

  it("a beep stamp is voicemail proof: a script-less voicemail has only the beep", () => {
    // Sibling PR #2368 stamps greeting_beep_detected_at at call end on a
    // Telnyx greeting.ended beep_detected. A voicemail with no script has
    // no claim, no speak start, and no spoken stamp: only the beep.
    expect(
      assessALegLiveState({ greeting_beep_detected_at: "2026-11-30T15:31:01Z" }).voicemailProven
    ).toBe(true);
    expect(assessALegLiveState({ greeting_beep_detected_at: "" }).voicemailProven).toBe(false);
  });

  it("the first pause is not the beep: greeting_prompt_ended_at alone proves nothing", () => {
    const state = assessALegLiveState({
      machine_detected: true,
      greeting_prompt_ended_at: "2026-11-30T15:31:01Z"
    });
    expect(state.voicemailProven).toBe(false);
    expect(state.machineUnwithdrawn).toBe(true);
  });

  it("live means screening or a cleared machine stamp, never an absent verdict", () => {
    expect(assessALegLiveState({ ios_screening: true }).live).toBe(true);
    expect(assessALegLiveState({ machine_detected: false }).live).toBe(true);
    expect(assessALegLiveState({ machine_detected: true }).live).toBe(false);
    expect(assessALegLiveState({}).live).toBe(false);
  });
});

describe("readALegTransferGate", () => {
  it("refuses a proven voicemail before a bare machine stamp", async () => {
    const supa = gateSession([{ voicemail_claimed: true, machine_detected: true }]);
    expect(await readALegTransferGate(supa, A_LEG)).toBe("voicemail");
  });

  it("refuses an unwithdrawn machine stamp", async () => {
    const supa = gateSession([{ machine_detected: true }]);
    expect(await readALegTransferGate(supa, A_LEG)).toBe("machine");
  });

  it("lets a withdrawn verdict through: screening, or the stamp cleared", async () => {
    expect(
      await readALegTransferGate(
        gateSession([{ machine_detected: true, ios_screening: true }]),
        A_LEG
      )
    ).toBe("proceed");
    expect(
      await readALegTransferGate(gateSession([{ machine_detected: false }]), A_LEG)
    ).toBe("proceed");
  });

  it("refuses a beep-only voicemail: machine stamp plus greeting_beep_detected_at", async () => {
    const supa = gateSession([
      { machine_detected: true, greeting_beep_detected_at: "2026-11-30T15:31:01Z" }
    ]);
    expect(await readALegTransferGate(supa, A_LEG)).toBe("voicemail");
  });

  it("a first pause is not a beep: machine stamp plus greeting_prompt_ended_at stays machine", async () => {
    const supa = gateSession([
      { machine_detected: true, greeting_prompt_ended_at: "2026-11-30T15:31:01Z" }
    ]);
    expect(await readALegTransferGate(supa, A_LEG)).toBe("machine");
  });

  it("fails open on no verdict and on a read failure, so a late stamp never blocks a live lead", async () => {
    expect(await readALegTransferGate(gateSession([{}]), A_LEG)).toBe("proceed");
    expect(await readALegTransferGate(gateSession([null]), A_LEG)).toBe("proceed");
    const failing = {
      from: () => ({
        select: () => ({
          eq: () => ({ maybeSingle: async () => ({ data: null, error: { message: "x" } }) })
        })
      })
    } as never;
    expect(await readALegTransferGate(failing, A_LEG)).toBe("proceed");
  });
});

describe("readALegSessionContext", () => {
  it("returns null on a read error or an empty session", async () => {
    const failing = {
      from: () => ({
        select: () => ({
          eq: () => ({ maybeSingle: async () => ({ data: null, error: { message: "x" } }) })
        })
      })
    } as never;
    expect(await readALegSessionContext(failing, A_LEG)).toBeNull();
    const empty = {
      from: () => ({
        select: () => ({
          eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) })
        })
      })
    } as never;
    expect(await readALegSessionContext(empty, A_LEG)).toBeNull();
    expect(await readALegSessionContext(gateSession([null]), A_LEG)).toEqual({});
  });
});

describe("case 1: machine_detected with no withdrawal refuses before any dial or text", () => {
  it("zero dials, zero SMS, tool detail says the line is not confirmed live", async () => {
    const { telnyx, calls } = gateDeps();
    const supa = gateSession([{ machine_detected: true }]);
    const result = await runReachLadder(supa, telnyx, {
      businessId: BIZ,
      aLegCallControlId: A_LEG,
      config: CONFIG,
      poll: FAST_POLL,
      gate: realGate
    });
    expect(result).toEqual({ ok: false, detail: "lead_not_live" });
    expect(calls.dial).toEqual([]);
    expect(calls.preSms).toEqual([]);
    expect(calls.correctionSms).toEqual([]);
    expect(LEAD_NOT_LIVE_DETAIL).toContain("not confirmed live");
  });
});

describe("case 2: a withdrawn machine verdict passes", () => {
  it("screening plus a later clear dials Sam with one pre-SMS", async () => {
    const { telnyx, calls } = gateDeps();
    // Gate read: the screener is deciding (machine stamp still present, but
    // ios_screening withdraws it). By the outcome poll the stamp was cleared.
    const supa = gateSession([
      { machine_detected: true, ios_screening: true },
      {
        machine_detected: false,
        ...answeredHuman(0, "b-leg-1")
      }
    ]);
    const result = await runReachLadder(supa, telnyx, {
      businessId: BIZ,
      aLegCallControlId: A_LEG,
      config: CONFIG,
      poll: FAST_POLL,
      gate: realGate
    });
    expect(result).toEqual({ ok: true, connectedName: "Sam Rivera", bLeg: "b-leg-1" });
    expect(calls.dial).toHaveLength(1);
    expect(calls.preSms).toEqual([{ to: SAM, body: PRE_SMS_BODY }]);
  });
});

describe("case 3: no verdict yet keeps current behavior (fail-open)", () => {
  it("dials Sam: an absent stamp means the verdict has not landed, not a machine", async () => {
    const { telnyx, calls } = gateDeps();
    const supa = gateSession([{}, answeredHuman(0, "b-leg-1")]);
    const result = await runReachLadder(supa, telnyx, {
      businessId: BIZ,
      aLegCallControlId: A_LEG,
      config: CONFIG,
      poll: FAST_POLL,
      gate: realGate
    });
    expect(result).toEqual({ ok: true, connectedName: "Sam Rivera", bLeg: "b-leg-1" });
    expect(calls.dial).toHaveLength(1);
    expect(calls.preSms).toEqual([{ to: SAM, body: PRE_SMS_BODY }]);
  });
});

describe("case 4: a proven voicemail refuses before any dial or text", () => {
  it("zero dials, zero SMS on voicemail_claimed", async () => {
    const { telnyx, calls } = gateDeps();
    const supa = gateSession([{ voicemail_claimed: true }]);
    const result = await runReachLadder(supa, telnyx, {
      businessId: BIZ,
      aLegCallControlId: A_LEG,
      config: CONFIG,
      poll: FAST_POLL,
      gate: realGate
    });
    expect(result).toEqual({ ok: false, detail: "lead_not_live" });
    expect(calls.dial).toEqual([]);
    expect(calls.preSms).toEqual([]);
    expect(calls.correctionSms).toEqual([]);
  });
});

describe("case 4b: a beep-only voicemail refuses before any dial or text", () => {
  it("machine stamp plus greeting_beep_detected_at: zero dials, zero SMS", async () => {
    const { telnyx, calls } = gateDeps();
    const supa = gateSession([
      { machine_detected: true, greeting_beep_detected_at: "2026-11-30T15:31:01Z" }
    ]);
    const result = await runReachLadder(supa, telnyx, {
      businessId: BIZ,
      aLegCallControlId: A_LEG,
      config: CONFIG,
      poll: FAST_POLL,
      gate: realGate
    });
    expect(result).toEqual({ ok: false, detail: "lead_not_live" });
    expect(calls.dial).toEqual([]);
    expect(calls.preSms).toEqual([]);
    expect(calls.correctionSms).toEqual([]);
  });
});

describe("case 5b: a beep landing mid-ladder aborts and corrects", () => {
  it("Sam hung up once, Lee never dialed, one correction to Sam", async () => {
    const { telnyx, calls } = gateDeps();
    // Gate read: no verdict yet. Outcome poll: the lead's line is now proven
    // a voicemail by the beep alone (script-less voicemail).
    const beepCtx = {
      machine_detected: true,
      greeting_beep_detected_at: "2026-11-30T15:31:01Z"
    };
    const supa = gateSession([{}, beepCtx]);
    const result = await runReachLadder(supa, telnyx, {
      businessId: BIZ,
      aLegCallControlId: A_LEG,
      config: CONFIG,
      poll: FAST_POLL,
      gate: realGate
    });
    expect(result).toEqual({ ok: false, detail: "lead_voicemail" });
    expect(calls.dial).toHaveLength(1);
    expect(calls.preSms).toEqual([{ to: SAM, body: PRE_SMS_BODY }]);
    expect(calls.hangup).toEqual(["b-leg-1"]);
    expect(calls.bridge).toEqual([]);
    expect(calls.correctionSms).toEqual([{ to: SAM, body: REACH_CORRECTION_SMS_BODY }]);
  });
});

describe("case 5: voicemail proof mid-ladder aborts and corrects", () => {
  it("hangs up Sam once, never dials Lee, one correction to Sam, none to Lee", async () => {
    const { telnyx, calls } = gateDeps();
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    // Gate read: no verdict yet. Outcome poll: the lead's line is now proven
    // a voicemail (the platform started speaking the message).
    const proofCtx = { voicemail_speak_started_at: "2026-11-30T22:00:00.000Z" };
    const supa = gateSession([{}, proofCtx]);
    const result = await runReachLadder(supa, telnyx, {
      businessId: BIZ,
      aLegCallControlId: A_LEG,
      config: CONFIG,
      poll: FAST_POLL,
      gate: realGate,
      telemetry: (type, payload) => events.push({ type, payload })
    });
    expect(result).toEqual({ ok: false, detail: "lead_voicemail" });
    expect(calls.dial).toHaveLength(1);
    expect(calls.preSms).toEqual([{ to: SAM, body: PRE_SMS_BODY }]);
    // Sam's ringing leg was torn down exactly once; Lee was never dialed.
    expect(calls.hangup).toEqual(["b-leg-1"]);
    expect(calls.bridge).toEqual([]);
    expect(calls.correctionSms).toEqual([{ to: SAM, body: REACH_CORRECTION_SMS_BODY }]);
    expect(REACH_CORRECTION_SMS_BODY).toBe(
      "Never mind, the lead's line went to voicemail. No need to pick up."
    );
    expect(LEAD_VOICEMAIL_DETAIL).toContain("went to voicemail");
    expect(events.map((e) => e.type)).toContain("voice_reach_lead_voicemail");
    // The correction stamp is persisted so a second ladder on this call
    // cannot text Sam again for the same attempt.
    expect(supa.rpcCalls).toContainEqual({
      fn: "voice_session_context_merge",
      args: {
        p_call_control_id: A_LEG,
        p_patch: { reach_voicemail_correction_sent: { "0": true } }
      }
    });
  });
});

describe("case 6: a redelivered abort still corrects only once", () => {
  it("a second ladder on the same call sends no second correction for attempt 0", async () => {
    const { telnyx, calls } = gateDeps();
    const proofCtx = { voicemail_speak_started_at: "2026-11-30T22:00:00.000Z" };
    const stampedCtx = {
      ...proofCtx,
      reach_voicemail_correction_sent: { "0": true }
    };
    // Reads, in order: run 1 gate ({}), run 1 outcome poll (proof), run 1
    // correction check (proof, no stamp yet), run 2 outcome poll (proof),
    // run 2 correction check (stamp present from run 1).
    const supa = gateSession([{}, proofCtx, proofCtx, proofCtx, stampedCtx]);
    const run1 = await runReachLadder(supa, telnyx, {
      businessId: BIZ,
      aLegCallControlId: A_LEG,
      config: CONFIG,
      poll: FAST_POLL,
      gate: realGate
    });
    expect(run1).toEqual({ ok: false, detail: "lead_voicemail" });
    expect(calls.correctionSms).toEqual([{ to: SAM, body: REACH_CORRECTION_SMS_BODY }]);
    // Run 2: the abort is redelivered as a fresh ladder. The gate is
    // bypassed here on purpose, so the run reaches the correction path
    // again; the persisted stamp is what must stop the second text.
    const run2 = await runReachLadder(supa, telnyx, {
      businessId: BIZ,
      aLegCallControlId: A_LEG,
      config: CONFIG,
      poll: FAST_POLL,
      gate: async () => "proceed" as ALegTransferGate
    });
    expect(run2).toEqual({ ok: false, detail: "lead_voicemail" });
    expect(calls.correctionSms).toEqual([{ to: SAM, body: REACH_CORRECTION_SMS_BODY }]);
    // The stamp merge was written exactly once, by run 1.
    const stampMerges = supa.rpcCalls.filter(
      (c) => (c.args.p_patch as Record<string, unknown>).reach_voicemail_correction_sent
    );
    expect(stampMerges).toHaveLength(1);
  });
});

describe("case 7: nobody_answered sends no correction", () => {
  it("Sam and Lee ring out on a live lead: no correction SMS", async () => {
    const { telnyx, calls } = gateDeps();
    const supa = gateSession([
      {},
      { reach: { attempt: 0, status: "no_answer", b_leg: "b-leg-1" } },
      { reach: { attempt: 1, status: "no_answer", b_leg: "b-leg-2" } }
    ]);
    const result = await runReachLadder(supa, telnyx, {
      businessId: BIZ,
      aLegCallControlId: A_LEG,
      config: CONFIG,
      poll: FAST_POLL,
      gate: realGate
    });
    expect(result).toEqual({ ok: false, detail: "nobody_answered" });
    expect(calls.preSms).toEqual([
      { to: SAM, body: PRE_SMS_BODY },
      { to: LEE, body: PRE_SMS_BODY }
    ]);
    expect(calls.correctionSms).toEqual([]);
  });
});

describe("case 8: a bridged leg is never corrected or hung up", () => {
  it("Sam answers human and bridges: no correction, no hangup of the bridged leg", async () => {
    const { telnyx, calls } = gateDeps();
    const supa = gateSession([{}, answeredHuman(0, "b-leg-1")]);
    const result = await runReachLadder(supa, telnyx, {
      businessId: BIZ,
      aLegCallControlId: A_LEG,
      config: CONFIG,
      poll: FAST_POLL,
      gate: realGate
    });
    expect(result).toEqual({ ok: true, connectedName: "Sam Rivera", bLeg: "b-leg-1" });
    expect(calls.hangup).toEqual([]);
    expect(calls.correctionSms).toEqual([]);
    // The ladder made exactly three session reads (gate, outcome, AMD
    // clearance) and stopped: a lead-side change after the bridge is out of
    // its scope, and it must not hang up a leg the caller is connected to.
    expect(supa.readCount()).toBe(3);
  });
});

describe("case 10: the pre-SMS still goes out only after a successful dial", () => {
  it("a refused dial sends no SMS; the next successful dial does", async () => {
    const sequence: string[] = [];
    const { telnyx, calls } = gateDeps({
      dial: async (opts) => {
        sequence.push(`dial:${opts.to}`);
        if (opts.to === SAM) return { ok: false, status: 403, body: "channel limit" };
        return { ok: true, status: 200, callControlId: "b-leg-2" };
      },
      sendPreSms: async (to, body) => {
        sequence.push(`sms:${to}`);
        calls.preSms.push({ to, body });
      }
    });
    const supa = gateSession([
      {},
      { reach: { attempt: 1, status: "no_answer", b_leg: "b-leg-2" } }
    ]);
    const result = await runReachLadder(supa, telnyx, {
      businessId: BIZ,
      aLegCallControlId: A_LEG,
      config: CONFIG,
      poll: FAST_POLL,
      gate: realGate
    });
    expect(result).toEqual({ ok: false, detail: "nobody_answered" });
    expect(sequence).toEqual(["dial:+16025550101", "dial:+16025550102", "sms:+16025550102"]);
    expect(calls.preSms).toEqual([{ to: LEE, body: PRE_SMS_BODY }]);
    expect(calls.correctionSms).toEqual([]);
  });
});

describe("the voicemail proof also aborts the AMD clearance window", () => {
  it("a proof landing after the answer hangs the leg up instead of bridging it", async () => {
    const { telnyx, calls } = gateDeps();
    // Gate read: no verdict yet. Outcome poll: Sam answered (no proof yet).
    // AMD clearance: the lead's line is now proven a voicemail, so the leg
    // is hung up instead of bridged.
    const proofAfterAnswer = {
      reach: { attempt: 0, status: "answered", b_leg: "b-leg-1" },
      voicemail_speak_started_at: "2026-11-30T22:00:00.000Z"
    };
    const supa = gateSession([{}, answeredHuman(0, "b-leg-1"), proofAfterAnswer]);
    const result = await runReachLadder(supa, telnyx, {
      businessId: BIZ,
      aLegCallControlId: A_LEG,
      config: CONFIG,
      poll: FAST_POLL,
      gate: realGate
    });
    expect(result).toEqual({ ok: false, detail: "lead_voicemail" });
    expect(calls.bridge).toEqual([]);
    expect(calls.hangup).toEqual(["b-leg-1"]);
    expect(calls.correctionSms).toEqual([{ to: SAM, body: REACH_CORRECTION_SMS_BODY }]);
  });
});

describe("no em dash in the new user-facing strings (repo writing rule)", () => {
  it("the gate details and the correction body carry no em dash", () => {
    for (const s of [LEAD_NOT_LIVE_DETAIL, LEAD_VOICEMAIL_DETAIL, REACH_CORRECTION_SMS_BODY]) {
      expect(s).not.toContain("—");
      expect(s).not.toContain("–");
    }
  });
});

describe("index.ts wires the gate into both transfer executes", () => {
  const src = readFileSync("vps/voice-bridge/src/index.ts", "utf8");
  const flowStart = src.indexOf("if (intake && intakeTransferConfig)");
  const reachStart = src.indexOf("if (intake && intakeReachConfig)");
  const packStart = src.indexOf("const pack = (ready: boolean)");
  const flowExec = src.slice(flowStart, reachStart);
  const reachExec = src.slice(reachStart, packStart);

  it("the reach execute passes the A-leg gate into the ladder", () => {
    expect(reachExec).toContain("readALegTransferGate");
    expect(reachExec).toContain("gate:");
    expect(reachExec).toContain("sendCorrectionSms");
  });

  it("the reach execute maps the new ladder details for the model", () => {
    expect(reachExec).toContain('result.detail === "lead_voicemail"');
    expect(reachExec).toContain('result.detail === "lead_not_live"');
    expect(reachExec).toContain("detail: LEAD_VOICEMAIL_DETAIL");
    expect(reachExec).toContain("detail: LEAD_NOT_LIVE_DETAIL");
  });

  it("the single flow transfer gates before the pre-SMS and before the transfer call", () => {
    const gateAt = flowExec.indexOf("readALegTransferGate");
    expect(gateAt).toBeGreaterThan(-1);
    const before = flowExec.slice(0, gateAt);
    expect(before).not.toContain("sendTransferPreAlertSms");
    expect(before).not.toContain("telnyxTransferCall");
    const after = flowExec.slice(gateAt);
    expect(after).toContain("LEAD_NOT_LIVE_DETAIL");
  });
});
