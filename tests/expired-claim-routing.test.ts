/**
 * Expired "1, <name>" routing. The Oct 2026 incident is the first case:
 * "1, Fred Stewart" about 36 hours after a warm-call Reply 1, which is past
 * the 24-hour late window and must not be relayed to Fred.
 */
import { describe, expect, it } from "vitest";
import { parseClaimWithTimeframe } from "../supabase/functions/_shared/ai_flows/claim_timeframe";
import {
  EXPIRED_CALL_PROMPT_FRESHNESS_MS,
  EXPIRED_CLAIM_AFTER_MS,
  EXPIRED_CLAIM_WINDOW_MS,
  applyWarmCallRestart,
  armExpiredWarmCallPrompt,
  expiredClaimUnmatchedText,
  expiredOfferClosedNotice,
  expiredWarmCallNotice,
  findArmedWarmCallRestart,
  formatExpiredClaimDate,
  isWarmCallRestartCommand,
  matchExpiredClaimReply,
  type ExpiredClaimRun
} from "../supabase/functions/_shared/ai_flows/expired_claim";
import { isRelayableOwnerReply } from "../supabase/functions/_shared/contact_reply_mode";
import { parseRouting } from "../supabase/functions/_shared/ai_flows/routing";

const OWNER = "+16025550100";
const NOW = Date.parse("2026-10-23T03:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const EXPIRED_AT = NOW - 36 * HOUR;

function run(args: {
  id?: string;
  routing: Record<string, unknown>;
  vars?: unknown;
  awaiting?: string | null;
  context?: Record<string, unknown> | null;
}): ExpiredClaimRun {
  const id = args.id ?? "run-fred";
  if (args.context === null) {
    return {
      id,
      updated_at: new Date(NOW).toISOString(),
      revision: 3,
      awaiting_agent_e164: args.awaiting ?? null,
      context: null
    };
  }
  return {
    id,
    updated_at: new Date(NOW).toISOString(),
    revision: 3,
    awaiting_agent_e164: args.awaiting ?? null,
    context: {
      ...(args.context ?? {}),
      vars: args.vars === undefined ? { lead_name: "Fred Stewart", lead_phone: "+14805550111" } : args.vars,
      routing: args.routing
    }
  };
}

function warm(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    warm_call: true,
    warm_call_lead: "Fred",
    step_index: 3,
    offered_log: [OWNER],
    offer_ended_at_ms: EXPIRED_AT,
    offer_deadline_ms: EXPIRED_AT,
    ...extra
  };
}

function match(runs: ExpiredClaimRun[], timeframe = "Fred Stewart", digit = "1") {
  return matchExpiredClaimReply({ runs, from: OWNER, digit, timeframe, nowMs: NOW });
}

describe("1, Fred Stewart against a 36-hour warm call", () => {
  it("names the expired warm call and tells the owner to reply CALL", () => {
    const parsed = parseClaimWithTimeframe("1, Fred Stewart");
    expect(parsed).toEqual({ digit: "1", timeframe: "Fred Stewart" });
    expect(isRelayableOwnerReply("1, Fred Stewart")).toBe(false);

    const fred = run({ routing: warm() });
    const resolved = match([fred], parsed?.timeframe, parsed?.digit);
    expect(resolved.outcome).toBe("warm");
    if (resolved.outcome !== "warm") return;
    expect(resolved.hit.run.id).toBe("run-fred");
    expect(resolved.hit.stepIndex).toBe(3);
    expect(resolved.hit.warmRestart).toBe(true);
    expect(expiredWarmCallNotice(resolved.hit.label, resolved.hit.expiredAtMs)).toBe(
      "That 'Reply 1' for Fred Stewart expired Oct 21. Reply CALL to start the warm call now."
    );
  });

  it("matches a first-name-only warm call when the owner types the full name", () => {
    const resolved = match([
      run({
        routing: warm(),
        vars: {}
      })
    ]);
    expect(resolved.outcome).toBe("warm");
    if (resolved.outcome !== "warm") return;
    expect(resolved.hit.label).toBe("Fred");
    expect(expiredWarmCallNotice(resolved.hit.label, resolved.hit.expiredAtMs)).toBe(
      "That 'Reply 1' for Fred expired Oct 21. Reply CALL to start the warm call now."
    );
  });
});

describe("matchExpiredClaimReply", () => {
  it("ignores a non-claim digit, a blank tail, and an ETA", () => {
    const fred = run({ routing: warm() });
    expect(match([fred], "Fred Stewart", "2").outcome).toBe("none");
    expect(match([fred], "   ").outcome).toBe("none");
    expect(match([fred], "20 min").outcome).toBe("none");
    expect(match([fred], "tonight").outcome).toBe("none");
  });

  it("ignores a live offer, a claim still inside 24h, one older than 7 days, and a future end stamp", () => {
    expect(
      match([
        run({
          routing: warm({
            offer_deadline_ms: NOW + HOUR,
            offer_ended_at_ms: EXPIRED_AT,
            offered: OWNER
          })
        })
      ]).outcome
    ).toBe("none");
    expect(
      match([run({ routing: warm({ offer_ended_at_ms: NOW - 10 * HOUR, offer_deadline_ms: undefined }) })]).outcome
    ).toBe("none");
    expect(
      match([
        run({
          routing: warm({
            offer_ended_at_ms: NOW - EXPIRED_CLAIM_AFTER_MS,
            offer_deadline_ms: undefined
          })
        })
      ]).outcome
    ).toBe("none");
    expect(
      match([
        run({
          routing: warm({
            offer_ended_at_ms: NOW - EXPIRED_CLAIM_WINDOW_MS - 1,
            offer_deadline_ms: undefined
          })
        })
      ]).outcome
    ).toBe("none");
    expect(
      match([
        run({
          routing: warm({
            offer_ended_at_ms: NOW + HOUR,
            offer_deadline_ms: undefined
          })
        })
      ]).outcome
    ).toBe("none");
  });

  it("includes the instant the 7-day window closes and the instant just after 24h", () => {
    const atSevenDays = match([
      run({
        routing: warm({
          offer_ended_at_ms: NOW - EXPIRED_CLAIM_WINDOW_MS,
          offer_deadline_ms: undefined
        })
      })
    ]);
    expect(atSevenDays.outcome).toBe("warm");
    const justAfterLate = match([
      run({
        routing: warm({
          offer_ended_at_ms: NOW - EXPIRED_CLAIM_AFTER_MS - 1,
          offer_deadline_ms: undefined
        })
      })
    ]);
    expect(justAfterLate.outcome).toBe("warm");
  });

  it("uses a past deadline when the offer end was never stamped", () => {
    const resolved = match([
      run({
        routing: warm({ offer_ended_at_ms: undefined, offer_deadline_ms: EXPIRED_AT })
      })
    ]);
    expect(resolved.outcome).toBe("warm");
  });

  it("returns none when nothing about the run can be named or the sender was not offered it", () => {
    expect(match([run({ routing: warm({ warm_call_lead: "  " }), vars: {} })]).outcome).toBe("none");
    expect(match([run({ routing: warm({ warm_call_lead: undefined }), vars: {} })]).outcome).toBe(
      "none"
    );
    expect(
      match([
        {
          id: "no-routing",
          updated_at: new Date(NOW).toISOString(),
          revision: 1,
          awaiting_agent_e164: null,
          context: { vars: { lead_name: "Fred Stewart" } }
        }
      ]).outcome
    ).toBe("none");
    expect(match([run({ routing: warm({ offered_log: ["+1999"] }) })]).outcome).toBe("none");
    expect(match([run({ context: null, routing: {} })]).outcome).toBe("none");
    expect(match([run({ routing: { offered_log: [OWNER] }, vars: { lead_name: "Fred Stewart" } })]).outcome).toBe(
      "none"
    );
    expect(match([run({ context: { note: true }, routing: warm(), vars: { lead_name: "Fred Stewart" } })]).outcome).toBe(
      "warm"
    );
  });

  it("accepts each way a sender can have been offered the run", () => {
    const base = { offer_ended_at_ms: EXPIRED_AT, offer_deadline_ms: undefined, warm_call: true, warm_call_lead: "Fred", step_index: 3 };
    expect(match([run({ routing: { ...base, offered: OWNER } })]).outcome).toBe("warm");
    expect(match([run({ routing: { ...base, offered_log: [OWNER] } })]).outcome).toBe("warm");
    expect(match([run({ routing: { ...base, offered_log: ["+1999"], offered_all: [OWNER] } })]).outcome).toBe(
      "warm"
    );
    expect(
      match([run({ routing: { ...base, offered_log: ["+1999"], offered_all: ["+1888"], tried: [OWNER] } })]).outcome
    ).toBe("warm");
    expect(
      match([
        run({
          awaiting: OWNER,
          routing: { ...base, offered_log: ["+1999"], offered_all: ["+1888"], tried: ["+1777"] }
        })
      ]).outcome
    ).toBe("warm");
    expect(
      match([
        run({
          routing: { ...base, offered_log: "nope", tried: { bad: true }, offered: "+1999" }
        })
      ]).outcome
    ).toBe("none");
  });

  it("reads the name from vars, ignoring a junk vars value, and falls back to the warm-call label", () => {
    expect(match([run({ routing: warm(), vars: "Fred" })]).outcome).toBe("warm");
    expect(match([run({ routing: warm(), vars: ["Fred"] })]).outcome).toBe("warm");
    expect(match([run({ routing: warm(), vars: null })]).outcome).toBe("warm");
    const closed = match([
      run({
        routing: {
          warm_call: false,
          step_index: 2,
          offered_log: [OWNER],
          offer_ended_at_ms: EXPIRED_AT
        },
        vars: { customer_name: "Fred Stewart" }
      })
    ]);
    expect(closed.outcome).toBe("closed");
    if (closed.outcome !== "closed") return;
    expect(expiredOfferClosedNotice(closed.hit.label, closed.hit.expiredAtMs)).toBe(
      "That 'Reply 1' for Fred Stewart expired Oct 21."
    );
    expect(expiredOfferClosedNotice("  ", EXPIRED_AT)).toBe(
      "That 'Reply 1' for that lead expired Oct 21."
    );
  });

  it("does not offer CALL when the warm-call step index is gone", () => {
    expect(match([run({ routing: warm({ step_index: -1 }) })]).outcome).toBe("closed");
    expect(match([run({ routing: warm({ step_index: undefined }) })]).outcome).toBe("closed");
    expect(match([run({ routing: warm({ step_index: 0 }) })]).outcome).toBe("warm");
  });

  it("asks when two different people answer to the typed name", () => {
    const resolved = match([
      run({ id: "a", routing: warm(), vars: { lead_name: "Fred Stewart", lead_phone: "+14805550111" } }),
      run({
        id: "b",
        routing: warm({ step_index: 4 }),
        vars: { lead_name: "Fred Jones", lead_phone: "+14805550222" }
      })
    ], "Fred");
    expect(resolved.outcome).toBe("ambiguous");
    if (resolved.outcome !== "ambiguous") return;
    expect(resolved.labels.join(" ")).toContain("Fred Stewart");
    expect(resolved.labels.join(" ")).toContain("Fred Jones");
  });

  it("prefers the full stored name over a first-name prefix of the same typing", () => {
    const resolved = match(
      [
        run({ id: "full", routing: warm() }),
        run({
          id: "first",
          routing: warm(),
          vars: { lead_phone: "+14805550222" }
        })
      ],
      "Fred Stewart"
    );
    expect(resolved.outcome).toBe("warm");
    if (resolved.outcome !== "warm") return;
    expect(resolved.hit.run.id).toBe("full");
  });

  it("treats two stored first names as ambiguous when the typed name extends both", () => {
    const resolved = match(
      [
        run({
          id: "a",
          routing: warm(),
          vars: { lead_phone: "+14805550111" }
        }),
        run({
          id: "b",
          routing: warm({ warm_call_lead: "Fred" }),
          vars: { lead_phone: "+14805550222" }
        })
      ],
      "Fred Stewart"
    );
    expect(resolved.outcome).toBe("ambiguous");
    if (resolved.outcome !== "ambiguous") return;
    expect(resolved.labels.join(" ")).toContain("0111");
    expect(resolved.labels.join(" ")).toContain("0222");
  });

  it("prefers a restartable warm call over a newer closed offer for the same person", () => {
    const olderWarm = match([
      run({ id: "warm", routing: warm({ offer_ended_at_ms: EXPIRED_AT }) }),
      run({
        id: "closed",
        routing: {
          warm_call: false,
          step_index: 1,
          offered_log: [OWNER],
          offer_ended_at_ms: NOW - 30 * HOUR
        }
      })
    ]);
    expect(olderWarm.outcome).toBe("warm");
    if (olderWarm.outcome !== "warm") return;
    expect(olderWarm.hit.run.id).toBe("warm");

    const newerWarm = match([
      run({
        id: "closed",
        routing: {
          warm_call: false,
          step_index: 1,
          offered_log: [OWNER],
          offer_ended_at_ms: EXPIRED_AT
        }
      }),
      run({ id: "warm", routing: warm({ offer_ended_at_ms: NOW - 30 * HOUR }) })
    ]);
    expect(newerWarm.outcome).toBe("warm");
    if (newerWarm.outcome !== "warm") return;
    expect(newerWarm.hit.run.id).toBe("warm");
  });

  it("keeps the newer warm call when both can restart, and the first when the clocks match", () => {
    const newerSecond = match([
      run({ id: "old", routing: warm({ offer_ended_at_ms: EXPIRED_AT }) }),
      run({ id: "new", routing: warm({ offer_ended_at_ms: NOW - 30 * HOUR }) })
    ]);
    expect(newerSecond.outcome).toBe("warm");
    if (newerSecond.outcome !== "warm") return;
    expect(newerSecond.hit.run.id).toBe("new");

    const newerFirst = match([
      run({ id: "new", routing: warm({ offer_ended_at_ms: NOW - 30 * HOUR }) }),
      run({ id: "old", routing: warm({ offer_ended_at_ms: EXPIRED_AT }) })
    ]);
    expect(newerFirst.outcome).toBe("warm");
    if (newerFirst.outcome !== "warm") return;
    expect(newerFirst.hit.run.id).toBe("new");

    const tied = match([
      run({ id: "first", routing: warm() }),
      run({ id: "second", routing: warm() })
    ]);
    expect(tied.outcome).toBe("warm");
    if (tied.outcome !== "warm") return;
    expect(tied.hit.run.id).toBe("first");
  });

  it("splits the same name by phone and still prefers the warm run on that phone", () => {
    const resolved = match([
      run({
        id: "closed-a",
        routing: {
          warm_call: false,
          step_index: 1,
          offered_log: [OWNER],
          offer_ended_at_ms: NOW - 30 * HOUR
        },
        vars: { lead_name: "Fred Stewart", lead_phone: "+14805550111" }
      }),
      run({
        id: "warm-a",
        routing: warm({ offer_ended_at_ms: EXPIRED_AT }),
        vars: { lead_name: "Fred Stewart", lead_phone: "+14805550111" }
      }),
      run({
        id: "other",
        routing: warm({ step_index: 4 }),
        vars: { lead_name: "Fred Stewart", lead_phone: "+14805550222" }
      })
    ]);
    expect(resolved.outcome).toBe("ambiguous");
    if (resolved.outcome !== "ambiguous") return;
    expect(resolved.labels).toHaveLength(2);
  });

  it("returns none when the typed name matches nobody, including a label that is not a name", () => {
    expect(match([run({ routing: warm() })], "Sam Jones").outcome).toBe("none");
    expect(match([run({ routing: warm(), vars: { lead_name: "---" } })], "Fred").outcome).toBe("none");
    expect(match([run({ routing: warm() })], "!!!").outcome).toBe("none");
    expect(expiredClaimUnmatchedText("Sam Jones")).toBe(
      `I didn't catch what you meant by "1, Sam Jones". What did you want me to do?`
    );
    expect(expiredClaimUnmatchedText("  ")).toBe(
      `I didn't catch what you meant by "1, that". What did you want me to do?`
    );
    expect(formatExpiredClaimDate(Number.NaN)).toBe("earlier");
    expect(expiredWarmCallNotice("", Number.NaN)).toBe(
      "That 'Reply 1' for that lead expired earlier. Reply CALL to start the warm call now."
    );
  });
});

describe("CALL restarts the armed warm call", () => {
  it("recognizes CALL and ignores a sentence", () => {
    expect(isWarmCallRestartCommand("CALL")).toBe(true);
    expect(isWarmCallRestartCommand(" call. ")).toBe(true);
    expect(isWarmCallRestartCommand("*CALL*")).toBe(true);
    expect(isWarmCallRestartCommand("Call me")).toBe(false);
    expect(isWarmCallRestartCommand("")).toBe(false);
  });

  it("arms the prompt and, on CALL, rewinds the warm-call step", () => {
    const routing = parseRouting(warm());
    armExpiredWarmCallPrompt(routing, OWNER, NOW);
    expect(routing.expired_call_owner_e164).toBe(OWNER);
    expect(routing.expired_call_prompt_at_ms).toBe(NOW);

    const armed = run({
      routing: {
        ...warm(),
        expired_call_owner_e164: OWNER,
        expired_call_prompt_at_ms: NOW,
        claim_timeframe: "Fred Stewart",
        pass_reason: "old"
      }
    });
    const found = findArmedWarmCallRestart({ runs: [armed], from: OWNER, nowMs: NOW + HOUR });
    expect(found?.id).toBe("run-fred");
    const next = parseRouting(found?.context?.routing);
    const step = applyWarmCallRestart(next, OWNER);
    expect(step).toBe(3);
    expect(next.last_event).toBe("claim");
    expect(next.late_claim).toBe(true);
    expect(next.reply_from).toBe(OWNER);
    expect(next.offered).toBe(OWNER);
    expect(next.claim_timeframe).toBeUndefined();
    expect(next.pass_reason).toBeUndefined();
    expect(next.expired_call_prompt_at_ms).toBeUndefined();
    expect(next.expired_call_owner_e164).toBeUndefined();
    expect(next.warm_call).toBe(true);
  });

  it("picks the newest arm and skips runs CALL cannot restart", () => {
    const older = run({
      id: "older",
      routing: {
        ...warm(),
        expired_call_owner_e164: OWNER,
        expired_call_prompt_at_ms: NOW - HOUR
      }
    });
    const newer = run({
      id: "newer",
      routing: {
        ...warm({ step_index: 5 }),
        expired_call_owner_e164: OWNER,
        expired_call_prompt_at_ms: NOW
      }
    });
    expect(findArmedWarmCallRestart({ runs: [older, newer], from: OWNER, nowMs: NOW })?.id).toBe("newer");
    expect(findArmedWarmCallRestart({ runs: [newer, older], from: OWNER, nowMs: NOW })?.id).toBe("newer");

    const staleAt = NOW - EXPIRED_CALL_PROMPT_FRESHNESS_MS - 1;
    expect(
      findArmedWarmCallRestart({
        runs: [
          run({ context: null, routing: {} }),
          run({
            id: "not-warm",
            routing: {
              offered_log: [OWNER],
              expired_call_owner_e164: OWNER,
              expired_call_prompt_at_ms: NOW,
              step_index: 1
            }
          }),
          run({
            id: "wrong-owner",
            routing: { ...warm(), expired_call_owner_e164: "+1999", expired_call_prompt_at_ms: NOW }
          }),
          run({ id: "no-stamp", routing: warm() }),
          run({
            id: "bad-stamp",
            routing: {
              ...warm(),
              expired_call_owner_e164: OWNER,
              expired_call_prompt_at_ms: "nope"
            }
          }),
          run({
            id: "stale",
            routing: { ...warm(), expired_call_owner_e164: OWNER, expired_call_prompt_at_ms: staleAt }
          }),
          run({
            id: "future",
            routing: { ...warm(), expired_call_owner_e164: OWNER, expired_call_prompt_at_ms: NOW + HOUR }
          }),
          run({
            id: "no-step",
            routing: {
              ...warm({ step_index: undefined }),
              expired_call_owner_e164: OWNER,
              expired_call_prompt_at_ms: NOW
            }
          }),
          run({
            id: "neg-step",
            routing: { ...warm({ step_index: -1 }), expired_call_owner_e164: OWNER, expired_call_prompt_at_ms: NOW }
          })
        ].filter((row): row is ExpiredClaimRun => Boolean(row)),
        from: OWNER,
        nowMs: NOW
      })
    ).toBeNull();
  });

  it("refuses to restart a run that is not a warm call or has no step", () => {
    expect(applyWarmCallRestart(parseRouting({ offered: OWNER }), OWNER)).toBeNull();
    expect(applyWarmCallRestart(parseRouting({ warm_call: true }), OWNER)).toBeNull();
    expect(applyWarmCallRestart(parseRouting({ warm_call: true, step_index: -1 }), OWNER)).toBeNull();
    expect(applyWarmCallRestart(parseRouting({ warm_call: true, step_index: 0 }), OWNER)).toBe(0);
  });
});

describe("parseRouting keeps the CALL arm", () => {
  it("round-trips a well-typed arm and drops a malformed one", () => {
    const good = parseRouting({
      expired_call_prompt_at_ms: NOW,
      expired_call_owner_e164: OWNER
    });
    expect(good.expired_call_prompt_at_ms).toBe(NOW);
    expect(good.expired_call_owner_e164).toBe(OWNER);
    const bad = parseRouting({
      expired_call_prompt_at_ms: "123",
      expired_call_owner_e164: 4
    });
    expect(bad.expired_call_prompt_at_ms).toBeUndefined();
    expect(bad.expired_call_owner_e164).toBeUndefined();
  });
});

describe("matchExpiredClaimReply, reversed matchedRunIds constraint", () => {
  function expiredLead(id: string, name: string, phone: string) {
    return run({
      id,
      routing: warm(),
      vars: { lead_name: name, lead_phone: phone }
    });
  }

  it("never rematches the flattened name when the matched run vanished", () => {
    const maryJane = expiredLead("run-mary-jane", "Mary Jane", "+15551230021");
    const r = matchExpiredClaimReply({
      runs: [maryJane],
      from: OWNER,
      digit: "1",
      timeframe: "Mary-Jane",
      nowMs: NOW,
      matchedRunIds: ["run-mary-jane-smith"]
    });
    expect(r.outcome).toBe("none");
    // Sanity: unconstrained, the flattened name does hit Mary Jane.
    expect(match([maryJane], "Mary-Jane").outcome).toBe("warm");
  });

  it("still matches the matched run itself when it is in the scan", () => {
    const maryJane = expiredLead("run-mary-jane", "Mary Jane", "+15551230021");
    const smith = expiredLead("run-mary-jane-smith", "Mary-Jane Smith", "+15551230020");
    const r = matchExpiredClaimReply({
      runs: [maryJane, smith],
      from: OWNER,
      digit: "1",
      timeframe: "Mary-Jane",
      nowMs: NOW,
      matchedRunIds: ["run-mary-jane-smith"]
    });
    expect(r.outcome).toBe("warm");
    if (r.outcome !== "warm") return;
    expect(r.hit.run.id).toBe("run-mary-jane-smith");
  });

  it("resolves directly when matched ids span two leads, never flattened-exact", () => {
    const maryJane = expiredLead("run-mary-jane", "Mary Jane", "+15551230021");
    const smith = expiredLead("run-mary-jane-smith", "Mary-Jane Smith", "+15551230020");
    const r = matchExpiredClaimReply({
      runs: [maryJane, smith],
      from: OWNER,
      digit: "1",
      timeframe: "Mary-Jane",
      nowMs: NOW,
      matchedRunIds: ["run-mary-jane-smith", "run-mary-jane"]
    });
    expect(r.outcome).toBe("ambiguous");
    if (r.outcome !== "ambiguous") return;
    expect(r.labels).toEqual(expect.arrayContaining(["Mary Jane", "Mary-Jane Smith"]));
  });

  it("direct matched hit that is not warm-restartable closes", () => {
    const smith = run({
      id: "run-mary-jane-smith",
      routing: warm({ warm_call: false }),
      vars: { lead_name: "Mary-Jane Smith", lead_phone: "+15551230020" }
    });
    const r = matchExpiredClaimReply({
      runs: [smith],
      from: OWNER,
      digit: "1",
      timeframe: "Mary-Jane",
      nowMs: NOW,
      matchedRunIds: ["run-mary-jane-smith"]
    });
    expect(r.outcome).toBe("closed");
  });
});

describe("round 4 Bugbot: expired matcher keeps strict spoke matching", () => {
  function spokeRun() {
    return run({
      id: "run-jane-spoke",
      routing: warm({ spoke_check: true }),
      vars: { lead_name: "Jane Smith", lead_phone: "+15551230001" }
    });
  }

  it("a prefix or surname does not resolve an expired spoke check", () => {
    expect(match([spokeRun()], "Jan").outcome).toBe("none");
    expect(match([spokeRun()], "Smith").outcome).toBe("none");
  });

  it("the full first name still resolves an expired spoke check", () => {
    expect(match([spokeRun()], "Jane").outcome).toBe("warm");
    expect(match([spokeRun()], "Jane Smith").outcome).toBe("warm");
  });

  it("an ordinary expired claim keeps partial name matching", () => {
    const daniel = run({
      id: "run-daniel",
      routing: warm(),
      vars: { lead_name: "Daniel Villanueva", lead_phone: "+15551230002" }
    });
    expect(match([daniel], "Dan").outcome).toBe("warm");
  });
});
