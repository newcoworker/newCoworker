import { describe, expect, it, vi } from "vitest";
import {
  lateClaimOwnerNotice,
  matchInboundLateClaim,
  matchLateClaimReply,
  stampOfferEnded,
  stampOfferPark,
  stampOwnerFallback,
  stampPostRouteAi,
  type LateClaimCandidate
} from "../supabase/functions/_shared/ai_flows/late_claim";
import type { OfferRouting } from "../supabase/functions/_shared/ai_flows/routing";

const JASON = "+15550001111";
const GABBY = "+15550002222";
const DAVE = "+15550003333";

const NOW = Date.parse("2026-07-06T20:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;

let nextId = 0;
function row(
  over: Partial<LateClaimCandidate> & {
    routing?: Record<string, unknown>;
    /** Flow vars, where the lead name a named claim matches against lives. */
    vars?: Record<string, unknown>;
  }
): LateClaimCandidate {
  const { routing, vars, ...rest } = over;
  nextId += 1;
  const builtRouting: Record<string, unknown> = { ...(routing ?? {}) };
  const status = typeof rest.status === "string" ? rest.status : "awaiting_agent";
  const current = rest.current_step === undefined ? 5 : rest.current_step;
  const stepIndex = typeof builtRouting.step_index === "number" ? builtRouting.step_index : null;
  const hasClock =
    typeof builtRouting.offer_deadline_ms === "number" ||
    typeof builtRouting.offer_ended_at_ms === "number" ||
    typeof builtRouting.last_offer_sms_at_ms === "number" ||
    typeof rest.respond_by_at === "string";
  const stampedClose =
    typeof builtRouting.owner_fallback_at_ms === "number" ||
    typeof builtRouting.post_route_ai_at_ms === "number";
  // Legacy fixtures mean "lapsed, still claimable": done, still on the route
  // step, no clock of their own. Give them an offer end inside the window so
  // they stay late claims. Rows that already moved past the route step are
  // hard-closed and must not get a clock.
  if (
    status === "done" &&
    stepIndex != null &&
    current === stepIndex &&
    !hasClock &&
    !stampedClose
  ) {
    builtRouting.offer_ended_at_ms = NOW - 5 * 60 * 1000;
  }
  return {
    id: `run-${nextId}`,
    status: "awaiting_agent",
    context: { routing: builtRouting, ...(vars ? { vars } : {}) },
    awaiting_agent_e164: null,
    current_step: 5,
    updated_at: new Date(NOW - 5 * 60 * 1000).toISOString(),
    revision: 7,
    ...rest
  };
}

/** A lapsed offer (post-route steps ran) for `lead`, claimable by `who`. */
function lapsed(lead: { name: string; phone?: string }, who = JASON): LateClaimCandidate {
  return row({
    status: "done",
    routing: { tried: [who], offered_log: [who], step_index: 5 },
    vars: { lead_name: lead.name, ...(lead.phone ? { lead_phone: lead.phone } : {}) }
  });
}

function resolve(
  candidates: LateClaimCandidate[],
  opts: {
    from?: string;
    digit?: string;
    timeframe?: string;
    /** Alerts, bookings, or a live claim path for a different lead are still open. */
    otherPendingSurfaces?: boolean;
    otherSurfacePromptAtMs?: readonly (number | null)[];
    matchedRunIds?: readonly string[] | null;
  } = {}
) {
  return matchLateClaimReply({
    candidates,
    from: opts.from ?? JASON,
    digit: opts.digit ?? "1",
    timeframe: opts.timeframe ?? "",
    nowMs: NOW,
    windowMs: DAY_MS,
    ...(opts.otherPendingSurfaces ? { otherPendingSurfaces: true } : {}),
    ...(opts.otherSurfacePromptAtMs ? { otherSurfacePromptAtMs: opts.otherSurfacePromptAtMs } : {}),
    ...(opts.matchedRunIds !== undefined ? { matchedRunIds: opts.matchedRunIds } : {})
  });
}

/** The matched run alone, for the precedence/eligibility assertions. */
function match(
  candidates: LateClaimCandidate[],
  opts: { from?: string; digit?: string; timeframe?: string } = {}
) {
  const r = resolve(candidates, opts);
  return r.outcome === "match" ? r.match : null;
}

/** A live offer to GABBY that JASON (in offered_log + tried) could yank. */
function yankableRow(extraRouting: Record<string, unknown> = {}): LateClaimCandidate {
  return row({
    routing: {
      offered: GABBY,
      tried: [JASON],
      offered_log: [JASON, GABBY],
      step_index: 5,
      ...extraRouting
    }
  });
}

describe("matchLateClaimReply, buckets", () => {
  it("live: the sender's own active offer matches (bare or with ETA)", () => {
    const live = row({ routing: { offered: JASON, step_index: 5 } });
    expect(match([live])).toEqual({ kind: "live", row: live, stepIndex: 5 });
    expect(match([live], { timeframe: "20 min" })).toEqual({
      kind: "live",
      row: live,
      stepIndex: 5
    });
  });

  it("late: a lapsed offer still on the route step matches anyone ever offered", () => {
    const done = row({ status: "done", routing: { tried: [JASON], step_index: 5 } });
    expect(match([done])?.kind).toBe("late");
    // Moving past the route step is the flow continuing (fallback or AI),
    // which closes late claim even when no stamp was written yet.
    const advanced = row({
      status: "awaiting_approval",
      current_step: 9,
      routing: { tried: [JASON], step_index: 5 }
    });
    expect(match([advanced])).toBeNull();
    // An ETA is fine on a true late claim, there's no live countdown to protect.
    expect(match([done], { timeframe: "2 hours" })?.kind).toBe("late");
  });

  it("yank: bare '1' takes over an offer live with another teammate", () => {
    const r = yankableRow();
    expect(match([r])).toEqual({ kind: "yank", row: r, stepIndex: 5 });
  });

  it("mine: a lead already claimed by the sender re-acks without a step_index", () => {
    const mine = row({ status: "done", routing: { claimed_by: JASON } });
    expect(match([mine])).toEqual({ kind: "mine", row: mine, stepIndex: -1 });
  });
});

describe("matchLateClaimReply, owner_ack (finished keep-for-owner park)", () => {
  const AMY = "+16025550122";

  function finishedPark(over: Record<string, unknown> = {}): LateClaimCandidate {
    return row({
      status: "done",
      updated_at: new Date(NOW - 5 * 60 * 1000).toISOString(),
      routing: {
        owner_direct: true,
        owner_direct_done: true,
        owner_direct_e164: AMY,
        ...over
      },
      vars: { lead_name: "Robert Braid", lead_phone: "+14169378424" }
    });
  }

  it("the owner's 1 after the park finished is an ack, even with no step_index", () => {
    const park = finishedPark();
    expect(match([park], { from: AMY })).toEqual({
      kind: "owner_ack",
      row: park,
      stepIndex: -1
    });
  });

  it("beats an unrelated lapsed offer (Jason Ellis trap)", () => {
    const jason = lapsed({ name: "Jason Ellis", phone: "+15413719818" }, AMY);
    const park = finishedPark();
    const r = match([jason, park], { from: AMY });
    expect(r?.kind).toBe("owner_ack");
    expect(r?.row.id).toBe(park.id);
  });

  it("a still-open live offer still claims ahead of a finished park", () => {
    const live = row({ routing: { offered: AMY, step_index: 5 } });
    const park = finishedPark();
    expect(match([park, live], { from: AMY })?.kind).toBe("live");
  });

  it("naming a different lead still claims that lead", () => {
    const jason = lapsed({ name: "Jason Ellis", phone: "+15413719818" }, AMY);
    const park = finishedPark();
    const r = resolve([park, jason], { from: AMY, timeframe: "Jason Ellis" });
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.kind).toBe("late");
    expect(r.match.row.id).toBe(jason.id);
  });

  it("naming the keep-for-owner lead is still an ack", () => {
    const jason = lapsed({ name: "Jason Ellis", phone: "+15413719818" }, AMY);
    const park = finishedPark();
    const r = resolve([jason, park], { from: AMY, timeframe: "Robert Braid" });
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.kind).toBe("owner_ack");
  });

  it("within the owner_ack bucket the newest park wins", () => {
    const newer = finishedPark();
    const older = finishedPark();
    expect(match([newer, older], { from: AMY })?.row.id).toBe(newer.id);
  });

  it("a teammate's 1 never matches (owner_direct_e164 is the owner's number)", () => {
    expect(match([finishedPark()], { from: JASON })).toBeNull();
  });

  it("ignores a park older than the one-hour window", () => {
    const stale = finishedPark();
    stale.updated_at = new Date(NOW - 61 * 60 * 1000).toISOString();
    const jason = lapsed({ name: "Jason Ellis" }, AMY);
    expect(match([stale, jason], { from: AMY })?.kind).toBe("late");
  });

  it("does not match a park that is not yet done", () => {
    // Live owner-direct parks are claimed through the live path (offered =
    // the owner, step_index still set). Without those, this is not owner_ack.
    const livePark = row({
      status: "awaiting_agent",
      routing: { owner_direct: true, owner_direct_e164: AMY, offered: AMY, step_index: 16 }
    });
    expect(match([livePark], { from: AMY })?.kind).toBe("live");
  });
});

describe("matchLateClaimReply, precedence (live → owner_ack → late → yank → mine)", () => {
  it("prefers the sender's own live offer over everything else", () => {
    const mine = row({ status: "done", routing: { claimed_by: JASON } });
    const late = row({ status: "done", routing: { tried: [JASON], step_index: 5 } });
    const yank = yankableRow();
    const live = row({ routing: { offered: JASON, step_index: 5 } });
    const park = row({
      status: "done",
      routing: { owner_direct: true, owner_direct_done: true, owner_direct_e164: JASON }
    });
    const r = match([mine, late, yank, park, live]);
    expect(r?.kind).toBe("live");
    expect(r?.row.id).toBe(live.id);
  });

  it("stops scanning once every precedence bucket is filled", () => {
    // The loop breaks only after a SIXTH candidate, once live, owner_ack,
    // late, yank, and mine are all set. Five matching rows end the loop
    // naturally and leave that branch unhit (the coverage pin).
    const mine = row({ status: "done", routing: { claimed_by: JASON } });
    const late = row({ status: "done", routing: { tried: [JASON], step_index: 5 } });
    const yank = yankableRow();
    const live = row({ routing: { offered: JASON, step_index: 5 } });
    const park = row({
      status: "done",
      routing: { owner_direct: true, owner_direct_done: true, owner_direct_e164: JASON }
    });
    const extra = row({ routing: { offered: JASON, step_index: 5 } });
    expect(match([mine, late, yank, park, live, extra])?.kind).toBe("live");
  });

  it("prefers a true late claim over a yank and a re-ack", () => {
    const mine = row({ status: "done", routing: { claimed_by: JASON } });
    const yank = yankableRow();
    const late = row({ status: "done", routing: { tried: [JASON], step_index: 5 } });
    expect(match([mine, yank, late])?.kind).toBe("late");
  });

  it("prefers a yank over the idempotent re-ack", () => {
    const mine = row({ status: "done", routing: { claimed_by: JASON } });
    const yank = yankableRow();
    expect(match([mine, yank])?.kind).toBe("yank");
  });

  it("prefers a finished owner-direct ack over a late claim", () => {
    const late = row({ status: "done", routing: { tried: [JASON], step_index: 5 } });
    const park = row({
      status: "done",
      routing: {
        owner_direct: true,
        owner_direct_done: true,
        owner_direct_e164: JASON
      }
    });
    expect(match([late, park])?.kind).toBe("owner_ack");
  });

  it("within a bucket the newer offer-end wins, even when that row is later in the list", () => {
    const older = row({
      status: "done",
      routing: {
        tried: [JASON],
        step_index: 5,
        offer_ended_at_ms: NOW - 2 * 60 * 60 * 1000
      },
      vars: { lead_name: "Summer Lolling", lead_phone: "+14805550101" }
    });
    const newer = row({
      status: "done",
      updated_at: new Date(NOW - 10 * DAY_MS).toISOString(),
      routing: {
        tried: [JASON],
        step_index: 5,
        offer_ended_at_ms: NOW - 30 * 60 * 1000
      },
      vars: { lead_name: "Summer Lolling", lead_phone: "+14805550101" }
    });
    expect(match([older, newer])?.row.id).toBe(newer.id);
  });
});

describe("matchLateClaimReply, eligibility rules", () => {
  it("only digit '1' ever matches", () => {
    const live = row({ routing: { offered: JASON, step_index: 5 } });
    expect(match([live], { digit: "2" })).toBeNull();
    expect(match([live], { digit: "4" })).toBeNull();
  });

  it("a run claimed by someone else never matches", () => {
    const claimed = row({
      status: "done",
      routing: { tried: [JASON], claimed_by: DAVE, step_index: 5 }
    });
    expect(match([claimed])).toBeNull();
  });

  it("a fresh claim requires the worker's step_index rewind stamp", () => {
    const noStamp = row({ status: "done", routing: { tried: [JASON] } });
    expect(match([noStamp])).toBeNull();
  });

  it("ignores candidates outside the offer-end window and without routing", () => {
    const stale = row({
      status: "done",
      // A ladder touch just now must not reopen an offer that ended yesterday.
      updated_at: new Date(NOW - 1000).toISOString(),
      routing: {
        tried: [JASON],
        step_index: 5,
        offer_ended_at_ms: NOW - DAY_MS - 60_000
      }
    });
    const noRouting = row({ context: {} });
    expect(match([stale, noRouting])).toBeNull();
  });

  it("does not re-ack a lead the sender claimed outside the window", () => {
    const mine = row({
      status: "done",
      updated_at: new Date(NOW - DAY_MS - 1000).toISOString(),
      routing: { claimed_by: JASON }
    });
    expect(match([mine])).toBeNull();
  });

  it("requires the sender to have been offered the lead (offered / awaiting / tried)", () => {
    const stranger = row({ status: "done", routing: { tried: [GABBY], step_index: 5 } });
    expect(match([stranger])).toBeNull();
    const viaAwaiting = row({
      status: "done",
      awaiting_agent_e164: JASON,
      routing: { step_index: 5 }
    });
    expect(match([viaAwaiting])?.kind).toBe("late");
  });
});

describe("matchLateClaimReply, scan mechanics", () => {
  it("scans the whole list and keeps the newest offer clock in the winning bucket", () => {
    const olderLive = row({
      routing: {
        offered: JASON,
        step_index: 5,
        last_offer_sms_at_ms: NOW - 2 * 60 * 60 * 1000
      }
    });
    const mine = row({ status: "done", routing: { claimed_by: JASON } });
    const late = row({ status: "done", routing: { tried: [JASON], step_index: 5 } });
    const yank = yankableRow();
    const newerLive = row({
      routing: {
        offered: JASON,
        step_index: 9,
        last_offer_sms_at_ms: NOW - 60 * 1000
      }
    });
    const r = match([olderLive, mine, late, yank, newerLive]);
    expect(r).toEqual({ kind: "live", row: newerLive, stepIndex: 9 });
  });

  it("keeps the earlier row when two live offers share a clock", () => {
    const first = row({
      routing: { offered: JASON, step_index: 5, last_offer_sms_at_ms: NOW - 60_000 }
    });
    const second = row({
      routing: { offered: JASON, step_index: 6, last_offer_sms_at_ms: NOW - 60_000 }
    });
    expect(match([first, second])?.row.id).toBe(first.id);
  });

  it("does not let an older offer clock replace a newer one already seen", () => {
    const newer = row({
      routing: { offered: JASON, step_index: 5, last_offer_sms_at_ms: NOW - 1000 }
    });
    const older = row({
      routing: { offered: JASON, step_index: 6, last_offer_sms_at_ms: NOW - 60_000 }
    });
    expect(match([newer, older])?.row.id).toBe(newer.id);
  });

  it("defaults a null current_step to the route step (no post-route inference)", () => {
    const r = row({ current_step: null, routing: { offered: JASON, step_index: 5 } });
    expect(match([r])?.kind).toBe("live");
  });

  it("treats a missing offered_log as empty (no yank rights)", () => {
    const noLog = row({ routing: { offered: GABBY, tried: [JASON], step_index: 5 } });
    expect(match([noLog])).toBeNull();
  });
});

describe("matchLateClaimReply, first-to-claim yank rules", () => {
  it("refuses a yank with an ETA ('1, a few hours' must not preempt the countdown)", () => {
    expect(match([yankableRow()], { timeframe: "a few hours" })).toBeNull();
  });

  it("refuses a yank for a sender who was only skipped (in tried, not offered_log)", () => {
    const skippedOnly = row({
      routing: { offered: GABBY, tried: [JASON], offered_log: [GABBY], step_index: 5 }
    });
    expect(match([skippedOnly])).toBeNull();
  });

  it("refuses a yank when the flow opted out of first-to-claim", () => {
    expect(match([yankableRow({ first_to_claim: false })])).toBeNull();
  });

  it("never lets the currently offered teammate 'yank' their own offer (it's a live claim)", () => {
    const r = yankableRow();
    expect(match([r], { from: GABBY })?.kind).toBe("live");
  });
});

describe("matchLateClaimReply, a NAMED claim after the offer lapsed", () => {
  /**
   * The Amy Laidlaw incident of 2026-08-17. Dave was offered Aurora Anthony at
   * 10:43 and the run completed unclaimed at 10:54. A different lead's run
   * (Jennifer Kline) then woke from a sleep step at 12:25, which made it the
   * most recently TOUCHED routed run. At 13:49 Dave replied "1, Aurora
   * Anthony" and was given Jennifer Kline, whose owner notice then read
   * "ETA to contact lead: Aurora Anthony".
   */
  it("takes the lead the sender NAMED, not the most recently touched run", () => {
    const jennifer = lapsed({ name: "Jennifer Kline", phone: "+16025711370" }, DAVE);
    const aurora = row({
      status: "done",
      routing: { tried: [DAVE], offered_log: [DAVE], step_index: 5 },
      vars: { lead_name: "Aurora Anthony", lead_phone: "+16029200022" },
      // Older than Jennifer's, so recency alone would lose.
      updated_at: new Date(NOW - 3 * 60 * 60 * 1000).toISOString()
    });
    const r = resolve([jennifer, aurora], { from: DAVE, timeframe: "Aurora Anthony" });
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.row.id).toBe(aurora.id);
    expect(r.match.kind).toBe("late");
    // The text was a name, so the caller must not stamp it as an ETA.
    expect(r.match.namedLabel).toBe("Aurora Anthony");
    // Two leads were in play, so confirm which one they got.
    expect(r.ackLabel).toBe("Aurora Anthony");
  });

  it("matches a first name or a surname, folding accents", () => {
    const a = lapsed({ name: "Aurora Anthony", phone: "+16029200022" });
    const b = lapsed({ name: "Jennifer Kline", phone: "+16025711370" });
    expect(match([a, b], { timeframe: "aurora" })?.row.id).toBe(a.id);
    expect(match([a, b], { timeframe: "Kline" })?.row.id).toBe(b.id);
    const munoz = lapsed({ name: "Sofía Muñoz", phone: "+16025550101" });
    expect(match([munoz, b], { timeframe: "Munoz" })?.row.id).toBe(munoz.id);
  });

  it("asks when the text names two DIFFERENT leads", () => {
    const one = lapsed({ name: "Daniel Villanueva", phone: "+16025550111" });
    const two = lapsed({ name: "Daniela Reyes", phone: "+16025550222" });
    const r = resolve([one, two], { timeframe: "dani" });
    expect(r.outcome).toBe("ambiguous");
    if (r.outcome !== "ambiguous") return;
    expect(r.labels).toEqual(["Daniel Villanueva", "Daniela Reyes"]);
    expect(r.unknownOfferClock).toBeUndefined();
  });

  it("disambiguates two same-named leads by phone rather than repeating itself", () => {
    const one = lapsed({ name: "Daniel Villanueva", phone: "+16025550111" });
    const two = lapsed({ name: "Daniel Villanueva", phone: "+16025552222" });
    const r = resolve([one, two], { timeframe: "Daniel Villanueva" });
    expect(r.outcome).toBe("ambiguous");
    if (r.outcome !== "ambiguous") return;
    expect(r.labels).toEqual(["Daniel Villanueva (...0111)", "Daniel Villanueva (...2222)"]);
  });

  it("collapses several runs about the SAME lead instead of asking an unanswerable question", () => {
    // Amy's networks chain flows per lead, so one lead owns two or three
    // routed runs. The better bucket wins; nothing is asked.
    const filing = lapsed({ name: "Aurora Anthony", phone: "+16029200022" });
    const live = row({
      routing: { offered: JASON, offered_log: [JASON], step_index: 5 },
      vars: { lead_name: "Aurora Anthony", lead_phone: "+16029200022" }
    });
    const r = resolve([filing, live], { timeframe: "Aurora" });
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.row.id).toBe(live.id);
    expect(r.match.kind).toBe("live");
    // One lead was in play, so no confirmation text.
    expect(r.ackLabel).toBeUndefined();
  });

  it("leaves an ETA reply exactly as it was: no name, no namedLabel", () => {
    const named = lapsed({ name: "Aurora Anthony", phone: "+16029200022" });
    const r = resolve([named], { timeframe: "20 min" });
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.row.id).toBe(named.id);
    expect(r.match.namedLabel).toBeUndefined();
    expect(r.ackLabel).toBeUndefined();
  });

  it("never CLAIMS a lead the sender cannot have, and says who took it", () => {
    // Claimed by someone else, and a lead this sender was never offered.
    const taken = row({
      status: "done",
      routing: { tried: [JASON], claimed_by: DAVE, claimed_name: "Dave Lane", step_index: 5 },
      vars: { lead_name: "Aurora Anthony" }
    });
    const strangers = row({
      status: "done",
      routing: { tried: [GABBY], offered_log: [GABBY], step_index: 5 },
      vars: { lead_name: "Aurora Anthony" }
    });
    const r = resolve([taken, strangers], { timeframe: "Aurora" });
    // Not a match: nothing is claimed. Not "none" either, because we know
    // exactly what happened and can say it.
    expect(r.outcome).toBe("unmatched");
    if (r.outcome !== "unmatched") return;
    expect(r.labels).toEqual([]);
    expect(r.claimedElsewhere).toEqual({ label: "Aurora Anthony", claimedName: "Dave Lane" });
  });

  it("re-acks by name when the sender already holds that lead", () => {
    const mine = row({
      status: "done",
      routing: { claimed_by: JASON },
      vars: { lead_name: "Aurora Anthony" }
    });
    const other = lapsed({ name: "Jennifer Kline", phone: "+16025711370" });
    const r = resolve([other, mine], { timeframe: "Aurora" });
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match).toEqual({
      kind: "mine",
      row: mine,
      stepIndex: -1,
      namedLabel: "Aurora Anthony"
    });
  });

  it("lets a NAMED reply yank, because a name is not an ETA", () => {
    // The bare-"1"-only rule exists to stop "1, a few hours" from preempting
    // another teammate's countdown. Naming the lead says the opposite.
    const r = row({
      routing: { offered: GABBY, tried: [JASON], offered_log: [JASON, GABBY], step_index: 5 },
      vars: { lead_name: "Aurora Anthony" }
    });
    expect(match([r], { timeframe: "a few hours" })).toBeNull();
    const named = resolve([r], { timeframe: "Aurora" });
    expect(named.outcome).toBe("match");
    if (named.outcome !== "match") return;
    expect(named.match.kind).toBe("yank");
    expect(named.match.namedLabel).toBe("Aurora Anthony");
  });

  it("still refuses a named yank when the flow opted out of first-to-claim", () => {
    const r = row({
      routing: {
        offered: GABBY,
        tried: [JASON],
        offered_log: [JASON, GABBY],
        step_index: 5,
        first_to_claim: false
      },
      vars: { lead_name: "Aurora Anthony" }
    });
    expect(resolve([r], { timeframe: "Aurora" }).outcome).toBe("none");
  });

  it("ignores a name on any digit other than 1", () => {
    const named = lapsed({ name: "Aurora Anthony" });
    expect(resolve([named], { digit: "2", timeframe: "Aurora" }).outcome).toBe("none");
  });

  it("collapses one lead's runs even when only some of them captured a phone", () => {
    // The flows in a chain do not all capture a phone (the no-phone guard path
    // leaves lead_phone empty or "none"), so keying on name+phone would split
    // one lead across two entries and ask "Aurora Anthony (...0022) or Aurora
    // Anthony?", the exact question this collapse exists to prevent.
    const withPhone = row({
      status: "done",
      routing: { tried: [JASON], offered_log: [JASON], step_index: 5 },
      vars: { lead_name: "Aurora Anthony", lead_phone: "+16029200022" }
    });
    const withoutPhone = row({
      status: "done",
      routing: { tried: [JASON], offered_log: [JASON], step_index: 5 },
      vars: { lead_name: "Aurora Anthony", lead_phone: "none" },
      updated_at: new Date(NOW - 60 * 60 * 1000).toISOString()
    });
    const r = resolve([withPhone, withoutPhone], { timeframe: "Aurora" });
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.row.id).toBe(withPhone.id);
    // One lead in play once collapsed, so no confirmation text.
    expect(r.ackLabel).toBeUndefined();
  });

  it("splits a name across two real people, and keeps an unphoned run as its own answer", () => {
    // Two distinct phones under one name means these are different people, so
    // the phone splits them; a run with no phone could be either, and guessing
    // is the failure being avoided.
    const first = lapsed({ name: "Daniel Villanueva", phone: "+16025550111" });
    // A second run about that same Daniel: it collapses into his one entry.
    const firstAgain = lapsed({ name: "Daniel Villanueva", phone: "+16025550111" });
    const second = lapsed({ name: "Daniel Villanueva", phone: "+16025552222" });
    const unphoned = lapsed({ name: "Daniel Villanueva" });
    const r = resolve([first, firstAgain, second, unphoned], { timeframe: "Daniel" });
    expect(r.outcome).toBe("ambiguous");
    if (r.outcome !== "ambiguous") return;
    expect(r.labels).toEqual([
      "Daniel Villanueva (...0111)",
      "Daniel Villanueva (...2222)",
      "Daniel Villanueva"
    ]);
  });

  it("merges two same-named leads with no phone rather than asking an impossible question", () => {
    // Nothing to disambiguate with: "Thomas L. or Thomas L.?" cannot be
    // answered, so the best bucket wins and the ack names what was taken.
    const older = row({
      status: "done",
      routing: { tried: [JASON], offered_log: [JASON], step_index: 5 },
      vars: { lead_name: "Thomas L.", lead_phone: "none" },
      updated_at: new Date(NOW - 60 * 60 * 1000).toISOString()
    });
    const newer = row({
      status: "done",
      routing: { tried: [JASON], offered_log: [JASON], step_index: 5 },
      vars: { lead_name: "Thomas L.", lead_phone: "none" }
    });
    const r = resolve([newer, older], { timeframe: "Thomas" });
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.row.id).toBe(newer.id);
    expect(r.match.namedLabel).toBe("Thomas L.");
  });

  it("does not merge two unnamed runs into one lead", () => {
    // Both have no lead name, so neither can answer to a name; the reply
    // falls through to precedence and keeps the newest.
    const newer = row({ status: "done", routing: { tried: [JASON], step_index: 5 } });
    const older = row({
      status: "done",
      routing: { tried: [JASON], step_index: 5 },
      updated_at: new Date(NOW - 60 * 60 * 1000).toISOString()
    });
    expect(match([newer, older], { timeframe: "Aurora" })?.row.id).toBe(newer.id);
  });
});

describe("matchLateClaimReply, a name that matches NOTHING", () => {
  /**
   * The Amy Laidlaw incident of 2026-08-23/24, and the reason this outcome
   * exists at all. Jason was offered Sandy Baldwin at 08:34 and reminded at
   * 09:07 with copy that said, literally, 'Reply "1, Sandy" to claim this
   * one'. Gabrielle claimed Sandy at 09:12. At 09:17 Jason replied "1,Sandy".
   *
   * The old code found no live "Sandy", read the word as an ETA, and claimed
   * his only other open offer: a Clever spoke check on Isiah Perez, a lead he
   * had never spoken to. Amy was texted "Jason Lane confirmed they spoke with
   * the Clever lead Isiah Perez ... ETA to contact lead: Sandy", the weekly
   * AI call ladder was cancelled as handled, and Jason was told nothing.
   */
  it("does not claim a different lead when the named one was taken first", () => {
    const sandy = row({
      status: "done",
      routing: {
        tried: [JASON],
        offered_log: [JASON, GABBY],
        claimed_by: GABBY,
        claimed_name: "Gabrielle Mota",
        step_index: 5
      },
      vars: { lead_name: "Sandy Baldwin", lead_phone: "+13202931236" }
    });
    const isiah = row({
      routing: { offered: JASON, offered_log: [JASON], step_index: 5 },
      vars: { lead_name: "Isiah Perez", lead_phone: "+16235550126" }
    });
    const r = resolve([sandy, isiah], { timeframe: "Sandy" });
    expect(r.outcome).toBe("unmatched");
    if (r.outcome !== "unmatched") return;
    expect(r.query).toBe("Sandy");
    // Isiah is still his to take, so the ask-back can offer it by name.
    expect(r.labels).toEqual(["Isiah Perez"]);
    expect(r.claimedElsewhere).toEqual({
      label: "Sandy Baldwin",
      claimedName: "Gabrielle Mota"
    });
  });

  it("still stamps a real ETA that happens to match no lead", () => {
    const isiah = row({
      routing: { offered: JASON, offered_log: [JASON], step_index: 5 },
      vars: { lead_name: "Isiah Perez" }
    });
    for (const eta of ["20 min", "2 hours", "tonight", "tomorrow morning", "asap", "on my way"]) {
      const r = resolve([isiah], { timeframe: eta });
      expect(r.outcome, eta).toBe("match");
      if (r.outcome !== "match") continue;
      expect(r.match.namedLabel, eta).toBeUndefined();
    }
  });

  it("falls through to the stale-offer ack when there is nothing to say", () => {
    // No claimable lead, and no recently claimed lead answering to the name:
    // the stale-offer classifier downstream is the better answer.
    const strangers = row({
      status: "done",
      routing: { tried: [GABBY], offered_log: [GABBY], step_index: 5 },
      vars: { lead_name: "Jennifer Kline" }
    });
    expect(resolve([strangers], { timeframe: "Sandy" }).outcome).toBe("none");
  });

  it("lists a nameless lead alongside a named one it could not match", () => {
    const isiah = row({
      routing: { offered: JASON, offered_log: [JASON], step_index: 5 },
      vars: { lead_name: "Isiah Perez" }
    });
    const unnamed = row({
      status: "done",
      routing: { tried: [JASON], offered_log: [JASON], step_index: 5 },
      vars: { lead_phone: "+16235550126" }
    });
    const r = resolve([isiah, unnamed], { timeframe: "Sandy" });
    expect(r.outcome).toBe("unmatched");
    if (r.outcome !== "unmatched") return;
    expect(r.labels).toEqual(["Isiah Perez", "lead 2 (no name on file)"]);
  });

  it("keeps precedence when NO candidate has a name to have mismatched", () => {
    // Nothing on file to compare against, so "1, Aurora" tells us nothing we
    // can act on and the old behavior is as good as any. Refusing here would
    // strand the teammate: they cannot name a lead that has no name.
    const newer = row({ status: "done", routing: { tried: [JASON], step_index: 5 } });
    const older = row({
      status: "done",
      routing: { tried: [JASON], step_index: 5 },
      updated_at: new Date(NOW - 60 * 60 * 1000).toISOString()
    });
    expect(match([newer, older], { timeframe: "Aurora" })?.row.id).toBe(newer.id);
  });

  it("stays generic when the name fits two leads other people took", () => {
    const one = row({
      status: "done",
      routing: { tried: [JASON], claimed_by: GABBY, claimed_name: "Gabrielle Mota", step_index: 5 },
      vars: { lead_name: "Sandy Baldwin", lead_phone: "+16025550111" }
    });
    const two = row({
      status: "done",
      routing: { tried: [JASON], claimed_by: DAVE, claimed_name: "Dave Lane", step_index: 5 },
      vars: { lead_name: "Sandy Cruz", lead_phone: "+16025550222" }
    });
    const live = row({
      routing: { offered: JASON, offered_log: [JASON], step_index: 5 },
      vars: { lead_name: "Isiah Perez" }
    });
    const r = resolve([one, two, live], { timeframe: "Sandy" });
    expect(r.outcome).toBe("unmatched");
    if (r.outcome !== "unmatched") return;
    expect(r.claimedElsewhere).toBeUndefined();
  });

  it("ignores a claim older than the window when explaining", () => {
    const stale = row({
      status: "done",
      routing: { tried: [JASON], claimed_by: GABBY, claimed_name: "Gabrielle Mota", step_index: 5 },
      vars: { lead_name: "Sandy Baldwin" },
      updated_at: new Date(NOW - 3 * DAY_MS).toISOString()
    });
    const live = row({
      routing: { offered: JASON, offered_log: [JASON], step_index: 5 },
      vars: { lead_name: "Isiah Perez" }
    });
    const r = resolve([stale, live], { timeframe: "Sandy" });
    expect(r.outcome).toBe("unmatched");
    if (r.outcome !== "unmatched") return;
    expect(r.claimedElsewhere).toBeUndefined();
  });

  it("does not offer back a lead the SENDER already holds", () => {
    // Their own claimed lead is not something to "take", so it is neither an
    // explanation nor an ask-back option. With nothing else in play the reply
    // keeps its old meaning: the idempotent "it is already yours" re-ack.
    // Nothing is newly claimed either way, which is the property that matters.
    const mine = row({
      status: "done",
      routing: { claimed_by: JASON, claimed_name: "Jason Lane", step_index: 5 },
      vars: { lead_name: "Sandy Baldwin" }
    });
    const r = resolve([mine], { timeframe: "Nancy" });
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.kind).toBe("mine");
  });

  it("explains even when the claimer has no roster name recorded", () => {
    const taken = row({
      status: "done",
      // No claimed_name: the older claim path did not always record one.
      routing: { tried: [JASON], claimed_by: DAVE, step_index: 5 },
      vars: { lead_name: "Sandy Baldwin" }
    });
    const nameless = row({
      status: "done",
      // No vars at all, so no label to match: must not throw or match.
      routing: { tried: [JASON], claimed_by: GABBY, step_index: 5 }
    });
    const isiah = row({
      routing: { offered: JASON, offered_log: [JASON], step_index: 5 },
      vars: { lead_name: "Isiah Perez" }
    });
    const r = resolve([taken, nameless, isiah], { timeframe: "Sandy" });
    expect(r.outcome).toBe("unmatched");
    if (r.outcome !== "unmatched") return;
    expect(r.claimedElsewhere).toEqual({ label: "Sandy Baldwin", claimedName: "" });
  });

  it("still explains when the taken lead owns SEVERAL routed runs", () => {
    // Amy's networks chain flows per lead (the filing run, the reply-reaction
    // run, the follow-up run), so one lead routinely carries two or three
    // routed runs. Uncollapsed they read as two leads fitting the name, and
    // the explanation goes silent exactly when it is most useful.
    const filing = row({
      status: "done",
      routing: {
        tried: [JASON],
        claimed_by: GABBY,
        claimed_name: "Gabrielle Mota",
        step_index: 5
      },
      vars: { lead_name: "Sandy Baldwin", lead_phone: "+13202931236" }
    });
    const followUp = row({
      status: "done",
      routing: {
        tried: [JASON],
        claimed_by: GABBY,
        claimed_name: "Gabrielle Mota",
        step_index: 9
      },
      vars: { lead_name: "Sandy Baldwin", lead_phone: "+13202931236" },
      updated_at: new Date(NOW - 30 * 60 * 1000).toISOString()
    });
    const isiah = row({
      routing: { offered: JASON, offered_log: [JASON], step_index: 5 },
      vars: { lead_name: "Isiah Perez" }
    });
    const r = resolve([filing, followUp, isiah], { timeframe: "Sandy" });
    expect(r.outcome).toBe("unmatched");
    if (r.outcome !== "unmatched") return;
    expect(r.claimedElsewhere).toEqual({
      label: "Sandy Baldwin",
      claimedName: "Gabrielle Mota"
    });
  });

  it("skips a candidate row carrying no routing at all", () => {
    const noRouting = row({ status: "done", vars: { lead_name: "Sandy Baldwin" } });
    (noRouting.context as Record<string, unknown>).routing = null;
    const live = row({
      routing: { offered: JASON, offered_log: [JASON], step_index: 5 },
      vars: { lead_name: "Isiah Perez" }
    });
    const r = resolve([noRouting, live], { timeframe: "Sandy" });
    expect(r.outcome).toBe("unmatched");
    if (r.outcome !== "unmatched") return;
    expect(r.claimedElsewhere).toBeUndefined();
  });
});

describe("matchLateClaimReply, offer-end clock and hard close (Amy)", () => {
  /**
   * Jason Lane texted a bare "1" for buyer Parimal, whom Gabby had already
   * claimed. The matcher late-claimed Clever seller Summer Lolling, offered
   * weeks earlier, because the weekly AI ladder kept touching updated_at.
   * Abbey Villamil (Sep 28) is the same shape.
   */
  function movedOn(lead: { name: string; phone: string }, endedMs: number): LateClaimCandidate {
    return row({
      status: "queued",
      current_step: 12,
      // The ladder touched the row moments ago. That must not reopen the offer.
      updated_at: new Date(NOW - 2 * 60 * 1000).toISOString(),
      routing: {
        tried: [JASON],
        offered_log: [JASON],
        step_index: 5,
        offer_ended_at_ms: endedMs,
        owner_fallback_at_ms: endedMs + 60_000
      },
      vars: { lead_name: lead.name, lead_phone: lead.phone, claimed_agent: "none" }
    });
  }

  function grace(lead: { name: string; phone?: string }, endedMs: number): LateClaimCandidate {
    return row({
      status: "awaiting_agent",
      current_step: 5,
      // An ancient touch. Eligibility comes from the offer end, not this stamp.
      updated_at: new Date(NOW - 20 * DAY_MS).toISOString(),
      routing: {
        offered: JASON,
        offered_log: [JASON],
        tried: [JASON],
        step_index: 5,
        offer_deadline_ms: endedMs
      },
      vars: { lead_name: lead.name, ...(lead.phone ? { lead_phone: lead.phone } : {}) }
    });
  }

  it("does not late-claim Summer on a bare 1 after Gabby claimed Parimal and the ladder moved on", () => {
    const summer = movedOn(
      { name: "Summer Lolling", phone: "+14805550101" },
      NOW - 10 * DAY_MS
    );
    const parimal = row({
      status: "done",
      updated_at: new Date(NOW - 10 * 60 * 1000).toISOString(),
      routing: {
        tried: [JASON, GABBY],
        offered_log: [JASON, GABBY],
        claimed_by: GABBY,
        claimed_name: "Gabrielle Mota",
        step_index: 4
      },
      vars: { lead_name: "Parimal", lead_phone: "+14805550202" }
    });
    expect(resolve([summer, parimal]).outcome).toBe("none");
  });

  it("does not late-claim Abbey when post-route ladder touches refreshed updated_at", () => {
    const abbey = movedOn(
      { name: "Abbey Villamil", phone: "+14805550303" },
      NOW - 4 * DAY_MS
    );
    expect(resolve([abbey]).outcome).toBe("none");
  });

  it("does not pivot a named miss onto an unrelated late lead", () => {
    const summer = movedOn(
      { name: "Summer Lolling", phone: "+14805550101" },
      NOW - 10 * DAY_MS
    );
    // No name on the late row, and Parimal's claim is outside the explanation
    // window, so the old matcher fell through and took Summer.
    summer.context = {
      routing: (summer.context as { routing: Record<string, unknown> }).routing,
      vars: { lead_phone: "+14805550101" }
    };
    const parimal = row({
      status: "done",
      updated_at: new Date(NOW - 3 * DAY_MS).toISOString(),
      routing: {
        tried: [JASON],
        claimed_by: GABBY,
        claimed_name: "Gabrielle Mota",
        step_index: 4
      },
      vars: { lead_name: "Parimal", lead_phone: "+14805550202" }
    });
    const r = resolve([summer, parimal], { timeframe: "Parimal" });
    expect(r.outcome).not.toBe("match");
    if (r.outcome === "match") return;
    if (r.outcome === "unmatched") {
      expect(r.labels.join(" ")).not.toMatch(/Summer/);
    }
  });

  it("late-claims a named grace reply before fallback and before AI starts", () => {
    const summer = grace({ name: "Summer Lolling", phone: "+14805550101" }, NOW - 30 * 60 * 1000);
    const r = resolve([summer], { timeframe: "Summer" });
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.kind).toBe("late");
    expect(r.match.row.id).toBe(summer.id);
    expect(r.match.namedLabel).toBe("Summer Lolling");
  });

  it("auto-claims a bare 1 when that grace lead is the only one and nothing else is pending", () => {
    const summer = grace({ name: "Summer Lolling", phone: "+14805550101" }, NOW - 20 * 60 * 1000);
    const r = resolve([summer]);
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.kind).toBe("late");
    expect(r.match.row.id).toBe(summer.id);
  });

  it("asks which lead when a bare 1 has two grace late leads and no live offer", () => {
    const abbey = grace({ name: "Abbey Villamil", phone: "+14805550303" }, NOW - 5 * 60 * 1000);
    const summer = grace({ name: "Summer Lolling", phone: "+14805550101" }, NOW - 40 * 60 * 1000);
    const r = resolve([summer, abbey]);
    expect(r.outcome).toBe("ambiguous");
    if (r.outcome !== "ambiguous") return;
    expect(r.labels).toEqual(["Abbey Villamil", "Summer Lolling"]);
    expect(r.unknownOfferClock).toBe(false);
    expect(r.offerPromptAtMs).toEqual([null, null]);
  });

  it("records each grace lead's offer text so an older pair can yield to a newer approval", () => {
    const abbey = row({
      status: "awaiting_agent",
      current_step: 5,
      routing: {
        offered_log: [JASON],
        tried: [JASON],
        step_index: 5,
        offer_ended_at_ms: NOW - 5 * 60 * 1000,
        last_offer_sms_at_ms: NOW - 30 * 60 * 1000
      },
      vars: { lead_name: "Abbey Villamil", lead_phone: "+14805550303" }
    });
    const summer = row({
      status: "done",
      current_step: 5,
      routing: {
        offered_log: [JASON],
        tried: [JASON],
        step_index: 5,
        offer_ended_at_ms: NOW - 40 * 60 * 1000,
        last_offer_sms_at_ms: NOW - 50 * 60 * 1000
      },
      vars: { lead_name: "Summer Lolling", lead_phone: "+14805550101" }
    });
    const r = resolve([summer, abbey]);
    expect(r.outcome).toBe("ambiguous");
    if (r.outcome !== "ambiguous") return;
    expect(r.unknownOfferClock).toBe(false);
    expect(r.offerPromptAtMs).toEqual([NOW - 50 * 60 * 1000, NOW - 30 * 60 * 1000]);
  });

  it("keeps a timed pending surface on the ambiguous reply, and an untimed one unknown", () => {
    const summer = grace({ name: "Summer Lolling", phone: "+14805550101" }, NOW - 20 * 60 * 1000);
    const timed = resolve([summer], { otherSurfacePromptAtMs: [NOW - 1000, null] });
    expect(timed.outcome).toBe("ambiguous");
    if (timed.outcome !== "ambiguous") return;
    expect(timed.unknownOfferClock).toBe(true);
    expect(timed.offerPromptAtMs).toEqual([null, NOW - 1000]);
    const open = resolve([summer], { otherSurfacePromptAtMs: [] });
    expect(open.outcome).toBe("match");
  });

  it("does not auto-claim the only grace late lead when another claim surface is pending", () => {
    const summer = grace({ name: "Summer Lolling", phone: "+14805550101" }, NOW - 20 * 60 * 1000);
    const r = resolve([summer], { otherPendingSurfaces: true });
    expect(r.outcome).toBe("ambiguous");
    if (r.outcome !== "ambiguous") return;
    expect(r.labels).toEqual(["Summer Lolling"]);
    expect(r.unknownOfferClock).toBe(true);
  });

  it("still late-claims a named grace lead when another surface is pending", () => {
    const summer = grace({ name: "Summer Lolling", phone: "+14805550101" }, NOW - 20 * 60 * 1000);
    const r = resolve([summer], { timeframe: "Summer", otherPendingSurfaces: true });
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.kind).toBe("late");
    expect(r.match.namedLabel).toBe("Summer Lolling");
  });

  it("still allows grace after the deadline when the run is only parked for quiet hours", () => {
    const summer = row({
      status: "queued",
      current_step: 5,
      updated_at: new Date(NOW - 15 * DAY_MS).toISOString(),
      routing: {
        offered_log: [JASON],
        tried: [JASON],
        step_index: 5,
        offer_deadline_ms: NOW - 45 * 60 * 1000
      },
      vars: { lead_name: "Summer Lolling", lead_phone: "+14805550101" }
    });
    const r = resolve([summer], { timeframe: "Summer" });
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.kind).toBe("late");
  });

  it("ignores a fresh updated_at when the offer ended outside the 24h window", () => {
    const summer = row({
      status: "awaiting_agent",
      current_step: 5,
      updated_at: new Date(NOW - 1000).toISOString(),
      routing: {
        offered_log: [JASON],
        tried: [JASON],
        step_index: 5,
        offer_ended_at_ms: NOW - DAY_MS - 60_000
      },
      vars: { lead_name: "Summer Lolling", lead_phone: "+14805550101" }
    });
    expect(resolve([summer], { timeframe: "Summer" }).outcome).toBe("none");
    expect(resolve([summer]).outcome).toBe("none");
  });

  it("closes a late claim once owner fallback has fired, even inside the window and still on the route step", () => {
    const summer = grace({ name: "Summer Lolling", phone: "+14805550101" }, NOW - 20 * 60 * 1000);
    const routing = (summer.context as { routing: Record<string, unknown> }).routing;
    routing.owner_fallback_at_ms = NOW - 10 * 60 * 1000;
    expect(resolve([summer], { timeframe: "Summer" }).outcome).toBe("none");
  });

  it("closes a late claim once a post-route AI step has started", () => {
    const summer = grace({ name: "Summer Lolling", phone: "+14805550101" }, NOW - 20 * 60 * 1000);
    const routing = (summer.context as { routing: Record<string, unknown> }).routing;
    routing.post_route_ai_at_ms = NOW - 5 * 60 * 1000;
    expect(resolve([summer]).outcome).toBe("none");
  });

  it("still late-claims a warm call after the booking text advanced the run", () => {
    const warm = row({
      status: "queued",
      current_step: 8,
      routing: {
        warm_call: true,
        warm_call_lead: "Pagt",
        offered_log: [JASON],
        first_to_claim: false,
        step_index: 5,
        offer_ended_at_ms: NOW - 13 * 60 * 60 * 1000,
        post_route_ai_at_ms: NOW - 12 * 60 * 60 * 1000
      },
      vars: { lead_name: "Pagt" }
    });
    const r = resolve([warm]);
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.kind).toBe("late");
    expect(r.match.stepIndex).toBe(5);
  });

  it("does not late-claim a warm call once the 24 hour window has closed", () => {
    const warm = row({
      status: "queued",
      current_step: 8,
      routing: {
        warm_call: true,
        offered_log: [JASON],
        step_index: 5,
        offer_ended_at_ms: NOW - DAY_MS - 60_000,
        post_route_ai_at_ms: NOW - DAY_MS
      },
      vars: { lead_name: "Pagt" }
    });
    expect(resolve([warm]).outcome).toBe("none");
  });

  it("picks the newer offer-end when two runs are the same grace lead", () => {
    const olderTouch = grace(
      { name: "Summer Lolling", phone: "+14805550101" },
      NOW - 2 * 60 * 60 * 1000
    );
    // Fresher row touch, but the offer itself ended earlier.
    olderTouch.updated_at = new Date(NOW - 60 * 1000).toISOString();
    const newerOffer = grace(
      { name: "Summer Lolling", phone: "+14805550101" },
      NOW - 15 * 60 * 1000
    );
    newerOffer.updated_at = new Date(NOW - 10 * DAY_MS).toISOString();
    const r = resolve([olderTouch, newerOffer], { timeframe: "Summer" });
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.row.id).toBe(newerOffer.id);
    expect(r.match.kind).toBe("late");
  });

  it("prefers a live bare 1 over a grace late lead whose row was touched later", () => {
    const summer = grace({ name: "Summer Lolling", phone: "+14805550101" }, NOW - 20 * 60 * 1000);
    summer.updated_at = new Date(NOW - 1000).toISOString();
    const live = row({
      updated_at: new Date(NOW - 2 * DAY_MS).toISOString(),
      routing: { offered: JASON, offered_log: [JASON], step_index: 5 },
      vars: { lead_name: "Parimal", lead_phone: "+14805550202" }
    });
    const r = resolve([summer, live]);
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.kind).toBe("live");
    expect(r.match.row.id).toBe(live.id);
  });

  it("keeps a future deadline live even when an old lapse stamp is still on the row", () => {
    const live = row({
      routing: {
        offered: JASON,
        offered_log: [JASON],
        step_index: 5,
        offer_deadline_ms: NOW + 60 * 60 * 1000,
        offer_ended_at_ms: NOW - 2 * 60 * 60 * 1000
      },
      vars: { lead_name: "Parimal", lead_phone: "+14805550202" }
    });
    const r = resolve([live]);
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.kind).toBe("live");
  });

  it("does not treat a send timestamp alone as the offer having ended", () => {
    const live = row({
      routing: {
        offered: JASON,
        offered_log: [JASON],
        step_index: 5,
        last_offer_sms_at_ms: NOW - 30 * 60 * 1000
      }
    });
    expect(match([live])?.kind).toBe("live");
  });

  it("uses respond_by_at as the grace clock only while the run is still parked on the route step", () => {
    const graceByColumn = row({
      status: "queued",
      current_step: 5,
      respond_by_at: new Date(NOW - 20 * 60 * 1000).toISOString(),
      routing: { offered_log: [JASON], tried: [JASON], step_index: 5 },
      vars: { lead_name: "Summer Lolling", lead_phone: "+14805550101" }
    });
    expect(match([graceByColumn], { timeframe: "Summer" })?.kind).toBe("late");

    const finished = row({
      status: "done",
      current_step: 5,
      respond_by_at: new Date(NOW - 20 * 60 * 1000).toISOString(),
      routing: { tried: [JASON], step_index: 5 }
    });
    expect(match([finished])).toBeNull();
  });

  it("treats an unparseable respond_by_at as no deadline and stays live", () => {
    const live = row({
      respond_by_at: "not-a-date",
      routing: { offered: JASON, step_index: 5 }
    });
    expect(match([live])?.kind).toBe("live");
  });

  it("ignores a non-finite deadline stamp", () => {
    const live = row({
      routing: { offered: JASON, step_index: 5, offer_deadline_ms: Number.POSITIVE_INFINITY }
    });
    expect(match([live])?.kind).toBe("live");
  });

  it("a quiet-hours queued park with no deadline is still a live offer", () => {
    const live = row({
      status: "queued",
      current_step: 5,
      routing: { offered: JASON, step_index: 5 }
    });
    expect(match([live])?.kind).toBe("live");
  });

  it("does not yank an offer that already ended, even when the sender was texted", () => {
    const ended = row({
      routing: {
        offered: JASON,
        offered_log: [JASON],
        step_index: 5,
        offer_deadline_ms: NOW - DAY_MS - 60_000
      }
    });
    expect(match([ended])).toBeNull();
    const broadcastEnded = row({
      routing: {
        offered_all: [JASON, GABBY],
        offered_log: [JASON, GABBY],
        step_index: 5,
        offer_deadline_ms: NOW - DAY_MS - 60_000
      }
    });
    expect(match([broadcastEnded])).toBeNull();
  });

  it("does not yank when nobody else is still holding a live offer", () => {
    const idle = row({
      routing: { offered_log: [JASON], tried: [JASON], step_index: 5 }
    });
    expect(match([idle])).toBeNull();
  });

  it("a named reply prefers the live run of that lead over a later grace run", () => {
    const late = grace({ name: "Summer Lolling", phone: "+14805550101" }, NOW - 5 * 60 * 1000);
    const live = row({
      routing: {
        offered: JASON,
        offered_log: [JASON],
        step_index: 5,
        last_offer_sms_at_ms: NOW - 2 * 60 * 60 * 1000
      },
      vars: { lead_name: "Summer Lolling", lead_phone: "+14805550101" }
    });
    const r = resolve([late, live], { timeframe: "Summer" });
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.kind).toBe("live");
    expect(r.match.row.id).toBe(live.id);
    const flipped = resolve([live, late], { timeframe: "Summer" });
    expect(flipped.outcome).toBe("match");
    if (flipped.outcome !== "match") return;
    expect(flipped.match.row.id).toBe(live.id);
  });

  it("keeps the earlier run when two offers for one lead ended at the same time", () => {
    const first = lapsed({ name: "Aurora Anthony", phone: "+16029200022" });
    const second = lapsed({ name: "Aurora Anthony", phone: "+16029200022" });
    const r = resolve([first, second], { timeframe: "Aurora" });
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.row.id).toBe(first.id);
  });

  it("asks, and includes a no-name placeholder, when one of two grace leads has no name", () => {
    const named = grace({ name: "Abbey Villamil", phone: "+14805550303" }, NOW - 50 * 60 * 1000);
    const unnamed = grace({ name: "", phone: "+14805550404" }, NOW - 10 * 60 * 1000);
    const r = resolve([named, unnamed]);
    expect(r.outcome).toBe("ambiguous");
    if (r.outcome !== "ambiguous") return;
    expect(r.labels[0]).toBe("lead 1 (no name on file)");
    expect(r.labels).toContain("Abbey Villamil");
  });
});

describe("offer clock stamps and the late-claim owner notice", () => {
  it("a new park records the deadline and clears a previous lapse", () => {
    const routing: OfferRouting = { offer_ended_at_ms: 10 };
    stampOfferPark(routing, 50, 80);
    expect(routing).toMatchObject({
      offer_deadline_ms: 80,
      last_offer_sms_at_ms: 50
    });
    expect(routing.offer_ended_at_ms).toBeUndefined();
  });

  it("stamps the offer end once, preferring the deadline the teammate was given", () => {
    const fromDeadline: OfferRouting = { offer_deadline_ms: 40 };
    stampOfferEnded(fromDeadline, 90);
    expect(fromDeadline.offer_ended_at_ms).toBe(40);
    stampOfferEnded(fromDeadline, 100);
    expect(fromDeadline.offer_ended_at_ms).toBe(40);

    const fromNow: OfferRouting = {};
    stampOfferEnded(fromNow, 90);
    expect(fromNow.offer_ended_at_ms).toBe(90);
  });

  it("owner fallback freezes the clock and the close, once", () => {
    const routing: OfferRouting = { offer_deadline_ms: 40 };
    stampOwnerFallback(routing, 90);
    expect(routing.offer_ended_at_ms).toBe(40);
    expect(routing.owner_fallback_at_ms).toBe(90);
    stampOwnerFallback(routing, 120);
    expect(routing.owner_fallback_at_ms).toBe(90);
  });

  it("records the owner number once and does not replace it", () => {
    const routing: OfferRouting = {};
    stampOwnerFallback(routing, 90, "  +16025550122  ");
    expect(routing.owner_fallback_e164).toBe("+16025550122");
    stampOwnerFallback(routing, 120, "+14805550100");
    expect(routing.owner_fallback_at_ms).toBe(90);
    expect(routing.owner_fallback_e164).toBe("+16025550122");
  });

  it("post-route AI stamps once", () => {
    const routing: Record<string, unknown> = {};
    stampPostRouteAi(routing, 15);
    stampPostRouteAi(routing, 30);
    expect(routing.post_route_ai_at_ms).toBe(15);
  });

  it("late-claim owner copy says claimed, and never that they spoke", () => {
    expect(lateClaimOwnerNotice("Jason Lane", "Summer Lolling")).toBe(
      "Jason Lane claimed Summer Lolling."
    );
    expect(lateClaimOwnerNotice("   ", "")).toBe("A teammate claimed this lead.");
    expect(lateClaimOwnerNotice("Gabby", "   ")).toBe("Gabby claimed this lead.");
  });

});

const BIZ = "11111111-1111-4111-8111-111111111111";

type Scripted = { data?: unknown; error?: unknown; throws?: boolean };

/**
 * One scripted PostgREST result per awaited query, in the order
 * matchInboundLateClaim issues them: alerts, bookings, this sender's
 * single offers, then broadcast offers.
 */
function scriptedDb(results: Scripted[]) {
  const calls: Array<{ table: string; method: string; args: unknown[] }> = [];
  let i = 0;
  const from = (table: string) => {
    const builder: Record<string, unknown> = {};
    for (const method of [
      "select",
      "eq",
      "is",
      "gt",
      "contains",
      "order",
      "limit",
      "in",
      "filter"
    ]) {
      builder[method] = (...args: unknown[]) => {
        calls.push({ table, method, args });
        return builder;
      };
    }
    builder.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
      const r = results[i++] ?? { data: null, error: null };
      if (r.throws) {
        const failed = Promise.reject(new Error("boom"));
        return reject ? failed.then(resolve, reject) : failed.then(resolve);
      }
      return Promise.resolve({ data: r.data ?? null, error: r.error ?? null }).then(resolve);
    };
    return builder;
  };
  return { db: { from }, calls };
}

function graceLead(): LateClaimCandidate {
  return row({
    status: "awaiting_agent",
    current_step: 5,
    updated_at: new Date(NOW - 20 * DAY_MS).toISOString(),
    routing: {
      offered: JASON,
      offered_log: [JASON],
      tried: [JASON],
      step_index: 5,
      offer_deadline_ms: NOW - 20 * 60 * 1000
    },
    vars: { lead_name: "Summer Lolling", lead_phone: "+14805550101" }
  });
}

const alertRow = {
  id: "alert-1",
  lead_e164: "+14805550999",
  lead_label: "Parimal",
  recipients: [JASON],
  claimed_at: null,
  expires_at: "2099-01-01T00:00:00.000Z"
};

const bookingRow = {
  id: "book-1",
  dedupe_claim_id: "dedupe-1",
  event_summary: "Strategy call",
  start_local: "Monday at 9:00 AM",
  attendee_name: "Pat Visitor",
  recipients: [JASON],
  claimed_at: null,
  expires_at: "2099-01-01T00:00:00.000Z"
};

const quiet = [
  { data: [] },
  { data: [] },
  { data: [] },
  { data: [] }
];

function inbound(
  candidates: LateClaimCandidate[],
  results: Scripted[],
  opts: { timeframe?: string; digit?: string } = {}
) {
  const { db, calls } = scriptedDb(results);
  const resolved = matchInboundLateClaim({
    supabase: db,
    businessId: BIZ,
    candidates,
    from: JASON,
    digit: opts.digit ?? "1",
    timeframe: opts.timeframe ?? "",
    nowMs: NOW,
    windowMs: DAY_MS
  });
  return { resolved, calls };
}

describe("matchInboundLateClaim, other pending surfaces", () => {
  it("auto-claims the only grace lead when alerts, bookings, and outside live offers are empty", async () => {
    const summer = graceLead();
    const { resolved, calls } = inbound([summer], quiet);
    const r = await resolved;
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.kind).toBe("late");
    expect(r.match.row.id).toBe(summer.id);
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: "unowned_lead_alerts",
          method: "contains",
          args: ["recipients", [JASON]]
        }),
        expect.objectContaining({
          table: "booking_claim_offers",
          method: "contains",
          args: ["recipients", [JASON]]
        }),
        expect.objectContaining({
          table: "ai_flow_runs",
          method: "eq",
          args: ["context->routing->>offered", JASON]
        }),
        expect.objectContaining({
          table: "ai_flow_runs",
          method: "filter",
          args: ["context->routing->offered_all", "cs", JSON.stringify([JASON])]
        })
      ])
    );
  });

  it("does not auto-claim when an unowned-lead alert is still pending", async () => {
    const { resolved } = inbound([graceLead()], [{ data: [alertRow] }, ...quiet.slice(1)]);
    const r = await resolved;
    expect(r.outcome).toBe("ambiguous");
    if (r.outcome !== "ambiguous") return;
    expect(r.labels).toEqual(["Summer Lolling"]);
    expect(r.unknownOfferClock).toBe(true);
  });

  it("times an alert from created_at when one grace lead is also open", async () => {
    const sent = new Date(NOW - 60 * 60 * 1000).toISOString();
    const { resolved } = inbound(
      [graceLead()],
      [{ data: [{ ...alertRow, created_at: sent }] }, ...quiet.slice(1)]
    );
    const r = await resolved;
    expect(r.outcome).toBe("ambiguous");
    if (r.outcome !== "ambiguous") return;
    expect(r.unknownOfferClock).toBe(false);
    expect(r.offerPromptAtMs).toContain(NOW - 60 * 60 * 1000);
  });

  it("does not auto-claim when a booking invite is still pending", async () => {
    const sent = new Date(NOW - 10 * 60 * 1000).toISOString();
    const { resolved } = inbound(
      [graceLead()],
      [quiet[0], { data: [{ ...bookingRow, created_at: sent }] }, quiet[2], quiet[3]]
    );
    const r = await resolved;
    expect(r.outcome).toBe("ambiguous");
    if (r.outcome !== "ambiguous") return;
    expect(r.unknownOfferClock).toBe(false);
    expect(r.offerPromptAtMs).toContain(NOW - 10 * 60 * 1000);
  });

  it("does not treat the grace run itself as another live offer", async () => {
    const summer = graceLead();
    const { resolved } = inbound(
      [summer],
      [quiet[0], quiet[1], { data: [{ id: summer.id }] }, { data: [{ id: summer.id }] }]
    );
    const r = await resolved;
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.row.id).toBe(summer.id);
  });

  it("does not auto-claim when a live offer sits outside the candidate scan", async () => {
    const { resolved } = inbound(
      [graceLead()],
      [
        quiet[0],
        quiet[1],
        { data: [{ id: "" }, { id: 4 }, { context: "nope" }] },
        {
          data: [
            { id: "live-outside-scan" },
            { id: "bad-context", context: "nope" },
            {
              id: "timed-outside",
              context: { routing: { last_offer_sms_at_ms: NOW - 15 * 60 * 1000 } }
            }
          ]
        }
      ]
    );
    const r = await resolved;
    expect(r.outcome).toBe("ambiguous");
    if (r.outcome !== "ambiguous") return;
    expect(r.unknownOfferClock).toBe(true);
    expect(r.offerPromptAtMs).toContain(NOW - 15 * 60 * 1000);
  });

  it("fails closed when the alert lookup errors or throws", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const errored = await inbound([graceLead()], [{ error: { message: "down" } }]).resolved;
    const threw = await inbound([graceLead()], [{ throws: true }]).resolved;
    err.mockRestore();
    expect(errored.outcome).toBe("ambiguous");
    expect(threw.outcome).toBe("ambiguous");
  });

  it("fails closed when the booking or live-offer lookup errors", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const bookingDown = await inbound([graceLead()], [quiet[0], { error: { message: "down" } }])
      .resolved;
    const liveDown = await inbound(
      [graceLead()],
      [quiet[0], quiet[1], { error: { message: "down" } }]
    ).resolved;
    const broadcastDown = await inbound(
      [graceLead()],
      [quiet[0], quiet[1], quiet[2], { error: { message: "broadcast down" } }]
    ).resolved;
    const liveThrew = await inbound(
      [graceLead()],
      [quiet[0], quiet[1], { data: null }, { throws: true }]
    ).resolved;
    err.mockRestore();
    expect(bookingDown.outcome).toBe("ambiguous");
    expect(liveDown.outcome).toBe("ambiguous");
    expect(broadcastDown.outcome).toBe("ambiguous");
    expect(liveThrew.outcome).toBe("ambiguous");
  });

  it("ignores blank live-offer ids and a null read on either offer query", async () => {
    const blankIds = await inbound(
      [graceLead()],
      [
        quiet[0],
        quiet[1],
        { data: [null, {}, { id: "" }, { id: 12 }] },
        { data: null }
      ]
    ).resolved;
    const nullSingle = await inbound(
      [graceLead()],
      [quiet[0], quiet[1], { data: null }, { data: [] }]
    ).resolved;
    expect((await blankIds).outcome).toBe("match");
    expect((await nullSingle).outcome).toBe("match");
  });

  it("treats a null alert read as nothing pending, not as a failure", async () => {
    const { resolved } = inbound([graceLead()], [{ data: null }, quiet[1], quiet[2], quiet[3]]);
    expect((await resolved).outcome).toBe("match");
  });

  it("still late-claims a named reply while an alert is pending", async () => {
    const { resolved } = inbound(
      [graceLead()],
      [{ data: [alertRow] }, quiet[1], quiet[2], quiet[3]],
      { timeframe: "Summer" }
    );
    const r = await resolved;
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.kind).toBe("late");
    expect(r.match.namedLabel).toBe("Summer Lolling");
  });

  it("still asks when two grace leads are pending and no other surface is", async () => {
    const abbey = graceLead();
    abbey.context = {
      routing: (abbey.context as { routing: Record<string, unknown> }).routing,
      vars: { lead_name: "Abbey Villamil", lead_phone: "+14805550303" }
    };
    const summer = graceLead();
    const { resolved } = inbound([summer, abbey], quiet);
    const r = await resolved;
    expect(r.outcome).toBe("ambiguous");
    if (r.outcome !== "ambiguous") return;
    expect(r.labels).toEqual(expect.arrayContaining(["Abbey Villamil", "Summer Lolling"]));
  });
});

describe("matchLateClaimReply, reversed matchedRunIds constraint", () => {
  // "Mary-Jane, 1" whole-word matched the live "Mary-Jane Smith" run, which
  // then vanished between the webhook's two candidate reads. The flattened
  // rematch would exact-hit this different lapsed lead, "Mary Jane".
  function maryJane() {
    return row({
      id: "run-mary-jane",
      status: "done",
      routing: { tried: [JASON], offered_log: [JASON], step_index: 5 },
      vars: { lead_name: "Mary Jane", lead_phone: "+15551230021" }
    });
  }
  function maryJaneSmith() {
    return row({
      id: "run-mary-jane-smith",
      status: "done",
      routing: { tried: [JASON], offered_log: [JASON], step_index: 5 },
      vars: { lead_name: "Mary-Jane Smith", lead_phone: "+15551230020" }
    });
  }

  it("never rematches the flattened name when the matched run vanished", () => {
    const r = resolve([maryJane()], {
      timeframe: "Mary-Jane",
      matchedRunIds: ["run-mary-jane-smith"]
    });
    expect(r.outcome).not.toBe("match");
    // Sanity: unconstrained, the same reply does claim Mary Jane, which is
    // exactly the different-lead claim the constraint exists to prevent.
    const free = resolve([maryJane()], { timeframe: "Mary-Jane" });
    expect(free.outcome).toBe("match");
  });

  it("vanished match still names the other claimable leads, claiming none", () => {
    const r = resolve([maryJane()], {
      timeframe: "Mary-Jane",
      matchedRunIds: ["run-mary-jane-smith"]
    });
    expect(r.outcome).toBe("unmatched");
    if (r.outcome !== "unmatched") return;
    expect(r.query).toBe("Mary-Jane");
    expect(r.labels).toEqual(["Mary Jane"]);
    expect(r.claimedElsewhere).toBeUndefined();
    const unlabeled = row({
      id: "run-unlabeled-other",
      status: "done",
      routing: { tried: [JASON], offered_log: [JASON], step_index: 5 },
      vars: {}
    });
    const r2 = resolve([unlabeled], {
      timeframe: "Mary-Jane",
      matchedRunIds: ["run-mary-jane-smith"]
    });
    expect(r2.outcome).toBe("unmatched");
    if (r2.outcome !== "unmatched") return;
    expect(r2.labels).toEqual(["lead 1 (no name on file)"]);
  });

  it("matched run taken by someone else reports claimedElsewhere", () => {
    const taken = row({
      id: "run-mary-jane-smith",
      status: "done",
      routing: {
        tried: [JASON],
        offered_log: [JASON],
        claimed_by: DAVE,
        step_index: 5
      },
      vars: { lead_name: "Mary-Jane Smith", lead_phone: "+15551230020" }
    });
    const r = resolve([taken], {
      timeframe: "Mary-Jane",
      matchedRunIds: ["run-mary-jane-smith"]
    });
    expect(r.outcome).toBe("unmatched");
    if (r.outcome !== "unmatched") return;
    expect(r.labels).toEqual([]);
    expect(r.claimedElsewhere).toEqual({
      label: "Mary-Jane Smith",
      claimedName: ""
    });
  });

  it("never reports a flattened different lead as claimed elsewhere", () => {
    // The matched "Mary-Jane Smith" run vanished; a different lead whose
    // name the typed text flattens onto ("Mary Jane") was recently claimed
    // by Dave. Identity comes from matchedRunIds alone, so she must not be
    // reported as the taken lead.
    const flattenedTaken = row({
      id: "run-mary-jane",
      status: "done",
      routing: {
        tried: [JASON],
        offered_log: [JASON],
        claimed_by: DAVE,
        claimed_name: "Dave Lane",
        step_index: 5
      },
      vars: { lead_name: "Mary Jane", lead_phone: "+15551230021" }
    });
    const r = resolve([flattenedTaken], {
      timeframe: "Mary-Jane",
      matchedRunIds: ["run-mary-jane-smith"]
    });
    expect(r.outcome).toBe("unmatched");
    if (r.outcome !== "unmatched") return;
    expect(r.claimedElsewhere).toBeUndefined();
    // Sanity: unconstrained digit-first matching does report her, which is
    // exactly the different-lead report the constraint exists to prevent.
    const free = resolve([flattenedTaken], { timeframe: "Mary-Jane" });
    expect(free.outcome).toBe("unmatched");
    if (free.outcome !== "unmatched") return;
    expect(free.claimedElsewhere).toEqual({
      label: "Mary Jane",
      claimedName: "Dave Lane"
    });
  });

  it("omits claimedElsewhere when two matched leads were taken", () => {
    const taken = (id: string, name: string, phone: string) =>
      row({
        id,
        status: "done",
        routing: {
          tried: [JASON],
          offered_log: [JASON],
          claimed_by: DAVE,
          claimed_name: "Dave Lane",
          step_index: 5
        },
        vars: { lead_name: name, lead_phone: phone }
      });
    const r = resolve(
      [
        taken("run-mary-jane-smith", "Mary-Jane Smith", "+15551230020"),
        taken("run-mary-jane-jones", "Mary-Jane Jones", "+15551230022")
      ],
      {
        timeframe: "Mary-Jane",
        matchedRunIds: ["run-mary-jane-smith", "run-mary-jane-jones"]
      }
    );
    expect(r.outcome).toBe("unmatched");
    if (r.outcome !== "unmatched") return;
    expect(r.claimedElsewhere).toBeUndefined();
  });

  it("still late-claims the matched run itself when it is in the scan", () => {
    const smith = maryJaneSmith();
    const r = resolve([maryJane(), smith], {
      timeframe: "Mary-Jane",
      matchedRunIds: ["run-mary-jane-smith"]
    });
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.row.id).toBe("run-mary-jane-smith");
    expect(r.match.namedLabel).toBe("Mary-Jane Smith");
  });

  it("resolves directly when matched ids span two leads, never flattened-exact", () => {
    // Both leads were whole-word matched live; rematching "Mary-Jane"
    // through the flattening matcher would exact-hit "Mary Jane" and claim
    // her outright instead of asking which lead was meant.
    const r = resolve([maryJane(), maryJaneSmith()], {
      timeframe: "Mary-Jane",
      matchedRunIds: ["run-mary-jane-smith", "run-mary-jane"]
    });
    expect(r.outcome).toBe("ambiguous");
    if (r.outcome !== "ambiguous") return;
    expect(r.labels).toEqual(expect.arrayContaining(["Mary Jane", "Mary-Jane Smith"]));
  });

  it("direct match with no label on file names the typed text", () => {
    const unlabeled = row({
      id: "run-unlabeled",
      status: "done",
      routing: { tried: [JASON], offered_log: [JASON], step_index: 5 },
      vars: {}
    });
    const r = resolve([unlabeled], {
      timeframe: "Mary-Jane",
      matchedRunIds: ["run-unlabeled"]
    });
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.namedLabel).toBe("Mary-Jane");
  });

  it("alert/booking prefixed ids match no run row", () => {
    const r = resolve([maryJane()], {
      timeframe: "Mary-Jane",
      matchedRunIds: ["alert:abc", "booking:def"]
    });
    expect(r.outcome).not.toBe("match");
  });
});

describe("round 4 Bugbot: late matcher keeps strict spoke matching", () => {
  function liveSpoke() {
    return row({
      id: "run-jane-spoke",
      routing: { offered: JASON, step_index: 5, spoke_check: true },
      vars: { lead_name: "Jane Smith", lead_phone: "+15551230001" }
    });
  }
  function lapsedSpoke() {
    return row({
      id: "run-jane-lapsed-spoke",
      status: "done",
      routing: {
        tried: [JASON],
        offered_log: [JASON],
        step_index: 5,
        spoke_check: true
      },
      vars: { lead_name: "Jane Smith", lead_phone: "+15551230001" }
    });
  }

  it("a prefix or surname rejected live does not claim via the late path", () => {
    for (const typed of ["Jan", "Smith"]) {
      const live = resolve([liveSpoke()], { timeframe: typed });
      expect(live.outcome, typed).not.toBe("match");
      const lapsed = resolve([lapsedSpoke()], { timeframe: typed });
      expect(lapsed.outcome, typed).not.toBe("match");
    }
  });

  it("the full first name still resolves a spoke check late", () => {
    const r = resolve([lapsedSpoke()], { timeframe: "Jane" });
    expect(r.outcome).toBe("match");
    if (r.outcome !== "match") return;
    expect(r.match.row.id).toBe("run-jane-lapsed-spoke");
  });

  it("an ordinary lapsed claim keeps partial name matching", () => {
    const daniel = lapsed({ name: "Daniel Villanueva", phone: "+15551230002" });
    const r = resolve([daniel], { timeframe: "Dan" });
    expect(r.outcome).toBe("match");
  });

  it("liveNamedNoMatch declines instead of consuming or ranking", () => {
    const r = matchLateClaimReply({
      candidates: [liveSpoke()],
      from: JASON,
      digit: "1",
      timeframe: "Jan",
      nowMs: NOW,
      windowMs: DAY_MS,
      liveNamedNoMatch: true
    });
    expect(r.outcome).toBe("none");
    const pass = matchLateClaimReply({
      candidates: [liveSpoke()],
      from: JASON,
      digit: "2",
      timeframe: "Zebra",
      nowMs: NOW,
      windowMs: DAY_MS,
      liveNamedNoMatch: true
    });
    expect(pass.outcome).toBe("none");
  });
});

describe("round 5 Bugbot: late answer words and claimed-elsewhere", () => {
  it("4: '1, yes' with no live offer behaves like a bare 1, never an ETA claim", () => {
    const a = lapsed({ name: "Aurora Anthony", phone: "+15551230031" });
    const b = lapsed({ name: "Bob Example", phone: "+15551230032" });
    // Two lapsed leads: a bare 1 asks which one, so 1, yes must ask too
    // instead of late-claiming the newest and stamping yes as the ETA.
    expect(resolve([a, b], { timeframe: "yes" }).outcome).toBe("ambiguous");
    expect(resolve([a, b], { timeframe: "" }).outcome).toBe("ambiguous");
    // One lapsed lead plus another pending surface: bare 1 asks, so does yes.
    expect(
      resolve([a], { timeframe: "yes", otherPendingSurfaces: true }).outcome
    ).toBe("ambiguous");
    // A single lapsed lead alone still matches, like a bare 1.
    const single = resolve([a], { timeframe: "yes" });
    expect(single.outcome).toBe("match");
    if (single.outcome === "match") expect(single.match.namedLabel).toBeUndefined();
  });

  it("5: live named no-match still reports who claimed the named lead", () => {
    const taken = row({
      id: "run-jane-taken",
      status: "done",
      routing: {
        tried: [JASON, DAVE],
        offered_log: [JASON, DAVE],
        step_index: 5,
        claimed_by: DAVE,
        claimed_name: "Dave Lane"
      },
      vars: { lead_name: "Jane Smith", lead_phone: "+15551230033" }
    });
    const live = row({
      id: "run-bob-live",
      routing: { offered: JASON, step_index: 5 },
      vars: { lead_name: "Bob Example", lead_phone: "+15551230034" }
    });
    const r = matchLateClaimReply({
      candidates: [live, taken],
      from: JASON,
      digit: "1",
      timeframe: "Jane Smith",
      nowMs: NOW,
      windowMs: DAY_MS,
      liveNamedNoMatch: true
    });
    expect(r.outcome).toBe("unmatched");
    if (r.outcome !== "unmatched") return;
    expect(r.claimedElsewhere).toEqual({ label: "Jane Smith", claimedName: "Dave Lane" });
    expect(r.labels).toContain("Bob Example");
    const unnamedLive = row({
      id: "run-unnamed-live",
      routing: { offered: JASON, step_index: 5 }
    });
    const unnamedResult = matchLateClaimReply({
      candidates: [unnamedLive, taken],
      from: JASON,
      digit: "1",
      timeframe: "Jane Smith",
      nowMs: NOW,
      windowMs: DAY_MS,
      liveNamedNoMatch: true
    });
    expect(unnamedResult.outcome).toBe("unmatched");
    if (unnamedResult.outcome === "unmatched") {
      expect(unnamedResult.labels).toEqual(["lead 1 (no name on file)"]);
    }
    // No claimed lead behind the name: still declines so the webhook
    // ask-again text owns it.
    const none = matchLateClaimReply({
      candidates: [live],
      from: JASON,
      digit: "1",
      timeframe: "Zebra Quinn",
      nowMs: NOW,
      windowMs: DAY_MS,
      liveNamedNoMatch: true
    });
    expect(none.outcome).toBe("none");
  });
});

describe("round 5 claimed-elsewhere on a named pass", () => {
  it("digit 2 reports the claimer and lists live pending leads", () => {
    const taken = row({
      id: "run-jane-taken-pass",
      status: "done",
      routing: {
        tried: [JASON, DAVE],
        offered_log: [JASON, DAVE],
        step_index: 5,
        claimed_by: DAVE,
        claimed_name: "Dave Lane"
      },
      vars: { lead_name: "Jane Smith", lead_phone: "+15551230035" }
    });
    const live = row({
      id: "run-bob-live-pass",
      routing: { offered: JASON, step_index: 5 },
      vars: { lead_name: "Bob Example", lead_phone: "+15551230036" }
    });
    const broadcast = row({
      id: "run-cara-live-pass",
      status: "queued",
      routing: { offered_all: [JASON, GABBY], step_index: 5 },
      vars: { lead_name: "Cara Example", lead_phone: "+15551230037" }
    });
    const other = row({
      id: "run-dan-other-pass",
      routing: { offered: GABBY, step_index: 5 },
      vars: { lead_name: "Dan Example", lead_phone: "+15551230038" }
    });
    const unnamed = row({
      id: "run-unnamed-live-pass",
      routing: { offered: JASON, step_index: 5 }
    });
    const noRouting = row({ id: "run-no-routing-pass", context: null });
    const claimedLive = row({
      id: "run-claimed-live-pass",
      routing: { offered: JASON, step_index: 5, claimed_by: DAVE, claimed_name: "Dave Lane" },
      vars: { lead_name: "Eve Example", lead_phone: "+15551230039" }
    });
    const r = matchLateClaimReply({
      candidates: [live, broadcast, other, unnamed, noRouting, claimedLive, taken],
      from: JASON,
      digit: "2",
      timeframe: "Jane Smith",
      nowMs: NOW,
      windowMs: DAY_MS,
      liveNamedNoMatch: true
    });
    expect(r.outcome).toBe("unmatched");
    if (r.outcome !== "unmatched") return;
    expect(r.claimedElsewhere).toEqual({ label: "Jane Smith", claimedName: "Dave Lane" });
    expect(r.labels).toEqual(["Bob Example", "Cara Example", "lead 3 (no name on file)"]);
  });
});
