import { describe, expect, it } from "vitest";
import { callDialGuard } from "../supabase/functions/_shared/ai_flows/call_guards";
import { CALL_REASON } from "../supabase/functions/_shared/ai_flows/call_outcome_meta";
import { wrongPersonOnCall } from "../supabase/functions/_shared/ai_flows/call_outcome";
import {
  flagContactPhoneUnreachable,
  isContactPhoneUnreachable
} from "../supabase/functions/_shared/phone_unreachable";

const BIZ = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";
const PHONE = "+16025550123";
const CALL = "v3:wrong-number-test";
const NOW = Date.parse("2026-11-20T17:00:00.000Z");

/**
 * A stand-in for the transcript tables, mirroring the
 * tests/voice-call-end-ringout.test.ts harness: one transcript row for the
 * call, then its caller turns.
 */
function transcriptClient(
  turns: Array<{ content?: string | null }>,
  status: string | null = "completed",
  hasRow = true
) {
  const chain = (result: unknown) => ({
    select: () => chain(result),
    eq: () => chain(result),
    limit: () => Promise.resolve(result),
    maybeSingle: () => Promise.resolve(result)
  });
  return {
    from: (table: string) => {
      if (table === "voice_call_transcripts") {
        return chain({
          data: hasRow ? { id: "t1", status } : null,
          error: null
        });
      }
      return chain({ data: turns, error: null });
    }
  };
}

/**
 * A transcript fake whose row status and caller turns advance together:
 * each row read moves to the next step, and a turns read returns the
 * turns for the step the last row read reached. Lets a test pin the
 * settle: an in_progress row holding only "hello" that completes with
 * a wrong-number line on re-read.
 */
function transcriptClientSequence(
  steps: Array<{
    status: string;
    turns: Array<{ content?: string | null }>;
    hasRow?: boolean;
  }>
) {
  let step = 0;
  const chain = (result: unknown) => ({
    select: () => chain(result),
    eq: () => chain(result),
    limit: () => Promise.resolve(result),
    maybeSingle: () => Promise.resolve(result)
  });
  return {
    from: (table: string) => {
      if (table === "voice_call_transcripts") {
        const s = steps[Math.min(step, steps.length - 1)];
        step++;
        return chain({
          data: s.hasRow === false ? null : { id: "t1", status: s.status },
          error: null
        });
      }
      const s = steps[Math.min(Math.max(step - 1, 0), steps.length - 1)];
      return chain({ data: s.turns, error: null });
    }
  };
}

describe("wrongPersonOnCall", () => {
  it.each([
    "I think you have the wrong number",
    "You've got the wrong person",
    "I'm not Ray, you have the wrong number",
    "There's no one here by that name",
    "You called the wrong number",
    "This isn't his number anymore",
    "Wrong number, please take us off your list"
  ])("hears a wrong-person call in %s", async (text) => {
    const db = transcriptClient([{ content: "Hello?" }, { content: text }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(true);
  });

  it.each([
    "That's the wrong time for me, call back later",
    "You have the wrong address, we moved",
    "You have the wrong address.",
    "I'm not interested right now",
    "Please stop calling me",
    "Can you call back tomorrow?",
    "Hello, who is this?"
  ])("does not fire on ordinary speech: %s", async (text) => {
    const db = transcriptClient([{ content: text }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(false);
  });

  // A normal no-answer leaves no caller turns: nothing to misread, and the
  // flag must stay clear so the retry ladder keeps working.
  it("is false when the caller never spoke", async () => {
    const db = transcriptClient([]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(false);
  });

  // The "not the right person" pattern is gated like "wrong person": a
  // live lead redirecting ("to talk to", "to ask", "for that", "for
  // this", or "I'm"/"I am" before it) must not flag the number.
  it.each([
    "I'm not the right person to talk to, my husband handles this.",
    "I'm not the right person to ask, my wife handles this",
    "I'm not the right person for that",
    "I'm not the right person for this",
    "I am not the right person to talk to",
    "He's not the right person to talk to, let me get my wife",
    "I'm not the right person, you want my brother"
  ])("does not flag a live lead redirecting with 'not the right person': %s", async (text) => {
    const db = transcriptClient([{ content: text }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(false);
  });

  // ...but the pattern still counts when the turn also says it is a wrong
  // number, or when the whole short turn is the claim.
  it.each([
    "you have the wrong number, I'm not the right person",
    "I'm not the right person, you have the wrong number",
    "Not the right person."
  ])("still flags 'not the right person' with a wrong-number claim or as the whole turn: %s", async (text) => {
    const db = transcriptClient([{ content: text }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(true);
  });

  // The redirect-cue fix (thread PRRT_kwDOOKLE_c6-3d_H): "not the right
  // person" never counts when the turn has a redirect cue. The caller is
  // fetching the person ("let me get my husband", "I'll get him") or
  // naming the household member who can take the call, not saying the
  // call reached the wrong person.
  it.each([
    "Not the right person, let me get my husband.",
    "He's not the right person, I'll get him.",
    "Sorry, he's not the right person. Hold on, let me get Ray.",
    "I'm not the right person, let me get Ray",
    "He's not the right person, hang on, let me get him",
    "One moment, he's not the right person",
    "Give me one sec, he's not the right person",
    "She's not the right person, let me get her",
    "He is not the right person, I'll get him",
    "She is not the right person, hold on",
    "He's not the right person, he is here",
    "He's not the right person, he is home",
    "I'm not the right person, let me get my wife",
    "I'm not the right person, let me get my son"
  ])("does not flag 'not the right person' with a redirect cue: %s", async (text) => {
    const db = transcriptClient([{ content: text }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(false);
  });

  // The bare "you called" cue is dropped (thread PRRT_kwDOOKLE_c6-4XyF):
  // "you called" without "wrong" no longer makes "not the right person"
  // a claim, and the restored "I'm" prefix veto applies too.
  it("does not flag 'not the right person' when the turn only says you called", async () => {
    const db = transcriptClient([{ content: "You called earlier, I'm not the right person" }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(false);
  });

  // The bare "you have"/"you called" claim cue is too broad (thread
  // PRRT_kwDOOKLE_c6-4XyF): "you have to talk to Ray" and "you called
  // at a bad time" are redirects, not wrong-number claims. The restored
  // "I'm"/"I am" prefix veto and "to talk to"/"to ask"/"for that"/
  // "for this" suffix veto apply in front of the tight claim cues.
  it.each([
    "I'm not the right person, you have to talk to Ray.",
    "I'm not the right person, you have to call Ray.",
    "I'm not the right person, you called at a bad time.",
    "Not the right person, you have my husband's number?",
    "I'm not the right person to talk to, you can call back tonight.",
    "Not the right person, you called earlier."
  ])("does not flag 'not the right person' with a bare 'you have'/'you called': %s", async (text) => {
    const db = transcriptClient([{ content: text }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(false);
  });

  // ...but the tight claim cues still count: "wrong house", "you've got
  // the wrong", "you called the wrong", and "nobody by that name". The
  // noun after "wrong" is a closed list (number|house|home|place|phone|
  // address, threads PRRT_kwDOOKLE_c6-6emP and PRRT_kwDOOKLE_c6-70yo):
  // "wrong address" counts
  // only here, in the co-claim arm (on a home-seller line it is the
  // caller saying we reached the wrong household), while "wrong one"
  // still does not count, see the block below. A bare "you have the
  // wrong address" with no "not the right person" must stay false (a
  // property-address correction), see the ordinary-speech block above.
  it.each([
    "Not the right person, you called the wrong house.",
    "Not the right person, you have the wrong house.",
    "Not the right person, you called the wrong place.",
    "Not the right person, you have the wrong address.",
    "Not the right person, you've got the wrong address.",
    "Not the right person, you called the wrong address.",
    "Not the right person, nobody by that name."
  ])("still flags 'not the right person' with a tight claim cue: %s", async (text) => {
    const db = transcriptClient([{ content: text }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(true);
  });

  // The co-claim cues require a noun after "wrong" (thread
  // PRRT_kwDOOKLE_c6-6emP): the cues accept any word after wrong, so
  // scheduling phrases ("you called the wrong time", "you've got the
  // wrong day") and other non-number nouns ("wrong idea", "wrong guy")
  // flag a live lead. The noun is a closed list (number|house|home|
  // place|phone|address); "person" is not in it (thread
  // PRRT_kwDOOKLE_c6-70yo: the main loop already handles "wrong person").
  // The bare "you called wrong" is dropped too. "Wrong one" still does
  // not count: the noun is not in the list.
  // "Wrong address" counts, but only in the co-claim arm (see the block
  // above): the main WRONG_PHRASE comment still leaves "wrong address"
  // out of the wrong-number phrases, so a bare "you have the wrong
  // address" stays false.
  it.each([
    "Not the right person, you called the wrong time.",
    "Not the right person, you have the wrong time.",
    "Not the right person, you've got the wrong day.",
    "Not the right person, you've got the wrong idea.",
    "Not the right person, you called the wrong guy.",
    "Not the right person, you called wrong.",
    "Not the right person, you called the wrong one."
  ])("does not flag 'not the right person' when the word after 'wrong' is not a wrong-number noun: %s", async (text) => {
    const db = transcriptClient([{ content: text }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(false);
  });

  // The co-claim noun list drops "person" (thread PRRT_kwDOOKLE_c6-70yo):
  // un-negated "wrong person" already returns from the main WRONG_PHRASE
  // loop when isWrongPersonClaim accepts it, so the co-claim arm only
  // reaches "person" after that gate has rejected a redirect suffix ("to
  // talk to", "to ask", "for that", "for this"). Combined with "not the
  // right person", those rejected redirects still flagged. The kept nouns
  // are number, house, home, place, phone, and address.
  it.each([
    "Not the right person, you have the wrong person to talk to.",
    "Not the right person, you called the wrong person to ask.",
    "Not the right person, you've got the wrong person for that.",
    "Not the right person, you have the wrong person for this.",
    "Not the right person, you called the wrong person to talk to.",
    "You have the wrong person to talk to.",
    "I'm not the right person, you have the wrong person to talk to."
  ])("does not flag 'not the right person' with a 'wrong person' redirect suffix: %s", async (text) => {
    const db = transcriptClient([{ content: text }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(false);
  });

  // ...but a "wrong person" with no redirect suffix still flags through
  // the main WRONG_PHRASE loop, not the co-claim arm.
  it("still flags 'not the right person, you have the wrong person.' through the main loop", async () => {
    const db = transcriptClient([{ content: "Not the right person, you have the wrong person." }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(true);
  });

  // The co-claim negation gate (thread PRRT_kwDOOKLE_c6-4eEB): "not the
  // right person" plus a NEGATED wrong-number claim must not flag. The
  // co-claim noun list has no "person" (thread PRRT_kwDOOKLE_c6-70yo: the
  // main WRONG_PHRASE loop already returns true for any un-negated wrong
  // person before this arm runs), and the kept cues (wrong house, "you
  // have/you've got the wrong", "you called the wrong", nobody by that
  // name) are vetoed when a negation sits in the same clause before the
  // cue.
  it.each([
    "Not the right person, but it's not the wrong number.",
    "Not the right person, this is not a wrong number.",
    "Not the right person, no wrong number here.",
    "Not the right person, it isn't the wrong number.",
    "Not the right person, you don't have the wrong number.",
    "Not the right person, you haven't got the wrong number.",
    "Not the right person, you don't have the wrong house.",
    "Not the right person, it's not the wrong house.",
    "Not the right person, you don't have the wrong address."
  ])("does not flag 'not the right person' with a negated co-claim: %s", async (text) => {
    const db = transcriptClient([{ content: text }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(false);
  });

  // ...but a negated co-claim must not cancel an un-negated one later in
  // the same turn, and the kept cues still count when un-negated.
  it.each([
    "Not the right person, you've got the wrong number.",
    "Not the right person, it's not the wrong house, you called the wrong house."
  ])("still flags 'not the right person' with an un-negated co-claim: %s", async (text) => {
    const db = transcriptClient([{ content: text }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(true);
  });

  // The sorry-prefix whole-turn claim (thread PRRT_kwDOOKLE_c6-4eEJ):
  // "Sorry, not the right person." must flag, as the wrong-person arm
  // already does for "sorry, wrong person". Leading filler (sorry, oh
  // sorry, oh, no, um, hi) before the whole-turn claim is allowed.
  it.each([
    "Sorry, not the right person.",
    "Sorry, not the right person!",
    "Oh, sorry, not the right person.",
    "Oh sorry, not the right person.",
    "No, not the right person.",
    "Um, not the right person.",
    "Hi, not the right person."
  ])("still flags a whole-turn 'not the right person' with leading filler: %s", async (text) => {
    const db = transcriptClient([{ content: text }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(true);
  });

  // ...but filler plus trailing content is not a whole-turn claim, and
  // a redirect cue still vetoes it.
  it.each([
    "Sorry, not the right person, you have to call Ray.",
    "Sorry, he's not the right person. Hold on, let me get Ray.",
    "Sorry, not the right person, my brother handles it"
  ])("does not flag a filler 'not the right person' with trailing content or a redirect: %s", async (text) => {
    const db = transcriptClient([{ content: text }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(false);
  });

  // The reproduced thread: a redirect turn followed by the right person
  // picking up ("Hi, this is Ray") must not flag the number. The
  // redirect turn no longer flags, so there is nothing for the later
  // turn to clear.
  it("does not flag a redirect turn followed by the right person picking up", async () => {
    const db = transcriptClient([
      { content: "Not the right person, let me get my husband." },
      { content: "Hi, this is Ray" }
    ]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(false);
  });

  it("is null when the transcript row is missing", async () => {
    const db = transcriptClient([{ content: "wrong number" }], "completed", false);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBeNull();
  });

  it("is null when the transcript is still in progress after the settle reads", async () => {
    // No caller turn has been saved yet, so there is nothing to decide on:
    // the caller's words may still arrive. A saved turn decides right away
    // whatever the status (see the next test); only an empty transcript
    // stays unknown.
    const db = transcriptClient([], "in_progress");
    await expect(wrongPersonOnCall(db, CALL, { sleep: async () => {} })).resolves.toBeNull();
  });

  // wrongPersonOnCall waits for the row to settle before deciding: a
  // saved wrong-person turn still decides, but only once the row is
  // completed (a wrong-number line racing the hangup is no longer
  // missed because an earlier "hello" decided first).
  it("waits for the row to settle, then reads the wrong-person turn", async () => {
    const db = transcriptClientSequence([
      { status: "in_progress", turns: [{ content: "wrong number" }] },
      { status: "completed", turns: [{ content: "wrong number" }] }
    ]);
    await expect(wrongPersonOnCall(db, CALL, { sleep: async () => {} })).resolves.toBe(true);
  });

  // A wrong-number line racing the hangup: the row holds only "hello"
  // while in progress, then completes with the wrong-number line.
  it("catches a wrong-number line that arrives while the row settles", async () => {
    const db = transcriptClientSequence([
      { status: "in_progress", turns: [{ content: "hello" }] },
      {
        status: "completed",
        turns: [{ content: "hello" }, { content: "wrong number" }]
      }
    ]);
    await expect(wrongPersonOnCall(db, CALL, { sleep: async () => {} })).resolves.toBe(true);
  });

  // An in_progress row holding only "hello" that never settles is
  // unknown, never a wrong number: the caller's words may still arrive.
  it("is null when an in_progress row holding only 'hello' never settles", async () => {
    const db = transcriptClient([{ content: "hello" }], "in_progress");
    await expect(wrongPersonOnCall(db, CALL, { sleep: async () => {} })).resolves.toBeNull();
  });

  // The settle's other unknowns: an errored row, a row with no usable
  // status, a row that errors on re-read, and a row that disappears on
  // re-read are all unknown, never a wrong number.
  it("is null when the transcript row is errored", async () => {
    const db = transcriptClient([{ content: "wrong number" }], "errored");
    await expect(wrongPersonOnCall(db, CALL, { sleep: async () => {} })).resolves.toBeNull();
  });

  it("is null when the transcript row has no status", async () => {
    const db = transcriptClient([{ content: "wrong number" }], null);
    await expect(wrongPersonOnCall(db, CALL, { sleep: async () => {} })).resolves.toBeNull();
  });

  it("is null when the row errors while settling", async () => {
    const db = transcriptClientSequence([
      { status: "in_progress", turns: [{ content: "hello" }] },
      { status: "errored", turns: [] }
    ]);
    await expect(wrongPersonOnCall(db, CALL, { sleep: async () => {} })).resolves.toBeNull();
  });

  it("is null when the row disappears while settling", async () => {
    const db = transcriptClientSequence([
      { status: "in_progress", turns: [{ content: "hello" }] },
      { status: "completed", turns: [], hasRow: false }
    ]);
    await expect(wrongPersonOnCall(db, CALL, { sleep: async () => {} })).resolves.toBeNull();
  });

  // A negation in the same clause denies it is a wrong number, so the flag
  // must stay clear: a false flag permanently stops calls and texts to a
  // number that does reach the contact.
  it.each([
    "This is not the wrong number, this is Ray",
    "No, I don't think it's the wrong number",
    "Is this the wrong number? No, sorry, go ahead"
  ])("does not flag a negated wrong-number phrase: %s", async (text) => {
    const db = transcriptClient([{ content: text }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(false);
  });

  // The brief's three false positives: "wrong person" said about the
  // speaker (not the number), a name correction, and a denied question.
  it.each([
    "I'm the wrong person to talk to, my husband handles this",
    "You'd want my wife, I'm the wrong person for that",
    "You have the wrong name, it's Rae not Ray",
    "Wrong number? No, this is Ray"
  ])("does not flag the brief's false positives: %s", async (text) => {
    const db = transcriptClient([{ content: text }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(false);
  });

  it.each(["Sorry, wrong number.", "You have the wrong number"])(
    "still flags an unnegated wrong-number phrase: %s",
    async (text) => {
      const db = transcriptClient([{ content: text }]);
      await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(true);
    }
  );

  // "Wrong person" only counts when it is addressed to the caller's side
  // or the whole short turn is the claim; a redirect ("to talk to",
  // "for that") or a longer turn never counts.
  it.each([
    "You have the wrong person",
    "You called the wrong person",
    "You must have the wrong person",
    "Wrong person",
    "Sorry, wrong person."
  ])("still flags a caller-side or whole-turn wrong-person claim: %s", async (text) => {
    const db = transcriptClient([{ content: text }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(true);
  });

  it.each([
    "You have the wrong person for that",
    "This is the wrong person to ask",
    "I am the wrong person to talk to",
    "The wrong person picked up"
  ])("does not flag a wrong-person phrase outside the brief's two cases: %s", async (text) => {
    const db = transcriptClient([{ content: text }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(false);
  });

  // A question must not cancel a later confirmation in the same turn:
  // only the question clause itself is dropped, then the remaining
  // clauses are evaluated.
  it("still flags a wrong-number confirmation after a question in the same turn", async () => {
    const db = transcriptClient([
      { content: "Is this the wrong number? Yes, you have the wrong number" }
    ]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(true);
  });

  it.each([
    "Is this the wrong number?",
    "Is this the wrong number? No, this is Ray."
  ])("does not flag a bare wrong-number question or its denial: %s", async (text) => {
    const db = transcriptClient([{ content: text }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(false);
  });

  // A question mark with no denial after it is not a denial: the caller
  // is still saying the number is wrong.
  it("still flags a wrong-number question with no denial after it", async () => {
    const db = transcriptClient([{ content: "Wrong number? Yes, you have the wrong number" }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(true);
  });

  // A negation in an earlier clause does not negate the claim in the later
  // one: "I'm not Ray" says who the speaker is not, and the second clause
  // still says the number is wrong.
  it("still flags when the negation belongs to an earlier clause", async () => {
    const db = transcriptClient([{ content: "I'm not Ray, you have the wrong number" }]);
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBe(true);
  });

  // An empty or missing turn has nothing to match, and a null content falls
  // back to an empty string rather than throwing.
  it("is false on an empty or missing turn", async () => {
    await expect(
      wrongPersonOnCall(transcriptClient([{ content: "" }]), CALL)
    ).resolves.toBe(false);
    await expect(
      wrongPersonOnCall(transcriptClient([{ content: null }]), CALL)
    ).resolves.toBe(false);
  });

  // A supabase read that throws is unknown, never a wrong number: the flag
  // must stay clear so a racing hangup can never flag a good number.
  it("is null when a supabase read throws inside the check", async () => {
    const throwing = {
      from: () => {
        throw new Error("db down");
      }
    };
    await expect(wrongPersonOnCall(throwing, CALL)).resolves.toBeNull();
  });

  // The default sleep is the real setTimeout: an in_progress transcript
  // that never settles re-reads three times on it (about 3s) and stays
  // unknown. This is the only path that invokes the default sleep.
  it("uses the default sleep when none is passed and the transcript never settles", async () => {
    const db = transcriptClient([], "in_progress");
    await expect(wrongPersonOnCall(db, CALL)).resolves.toBeNull();
  });
});

/**
 * One fake contacts table shared by the flag write and the guard read, so
 * the test proves the composition the brief asks for: a wrong-person
 * outcome flags the number, and the next call step to that number is
 * skipped. The dial-log count stays at zero throughout.
 */
function wrongNumberStore() {
  let flaggedAt: string | null = null;
  let flaggedReason: string | null = null;
  const client = {
    rpc: (fn: string) => {
      if (fn === "sms_is_opted_out") return Promise.resolve({ data: false, error: null });
      return Promise.resolve({ data: null, error: { message: `unexpected rpc ${fn}` } });
    },
    from: (table: string) => {
      if (table === "voice_outbound_dial_log") {
        const builder: Record<string, unknown> = {};
        builder.select = () => builder;
        builder.eq = () => builder;
        builder.in = () => builder;
        builder.gte = () => Promise.resolve({ count: 0, error: null });
        return builder;
      }
      let cols = "";
      let patch: Record<string, unknown> | null = null;
      const chain: Record<string, unknown> = {};
      chain.select = (c: string) => {
        if (patch) {
          return Promise.resolve({ data: [{ id: "c1" }], error: null });
        }
        cols = c;
        return chain;
      };
      chain.eq = () => chain;
      chain.or = () => chain;
      chain.limit = () => {
        if (cols === "phone_unreachable_at") {
          return Promise.resolve({
            data: flaggedAt ? [{ phone_unreachable_at: flaggedAt }] : [],
            error: null
          });
        }
        return Promise.resolve({ data: [], error: null });
      };
      chain.update = (p: Record<string, unknown>) => {
        patch = p;
        flaggedAt = typeof p.phone_unreachable_at === "string" ? p.phone_unreachable_at : null;
        flaggedReason =
          typeof p.phone_unreachable_reason === "string" ? p.phone_unreachable_reason : null;
        return chain;
      };
      chain.insert = (row: Record<string, unknown>) => {
        flaggedAt =
          typeof row.phone_unreachable_at === "string" ? row.phone_unreachable_at : flaggedAt;
        flaggedReason =
          typeof row.phone_unreachable_reason === "string"
            ? row.phone_unreachable_reason
            : flaggedReason;
        return Promise.resolve({ data: null, error: null });
      };
      return chain;
    }
  };
  return {
    client,
    flagged: () => ({ at: flaggedAt, reason: flaggedReason })
  };
}

describe("wrong-person outcome stops the retries", () => {
  it("flags the number with reason wrong_number and skips the next call step", async () => {
    const store = wrongNumberStore();
    const flagged = await flagContactPhoneUnreachable(
      store.client,
      BIZ,
      PHONE,
      CALL_REASON.WRONG_NUMBER
    );
    expect(flagged).toBe("updated");
    expect(store.flagged().reason).toBe("wrong_number");
    expect(typeof store.flagged().at).toBe("string");
    await expect(isContactPhoneUnreachable(store.client, BIZ, PHONE)).resolves.toBe(true);
    await expect(
      callDialGuard(store.client, { businessId: BIZ, toE164: PHONE, nowMs: NOW })
    ).resolves.toEqual({ allowed: false, reason: CALL_REASON.NUMBER_NOT_REACHABLE });
  });

  // The guard refuses on the flag alone, whatever reason stamped it: a
  // carrier-dead number and a wrong number are both permanent.
  it("the guard refuses a wrong_number flag exactly like a carrier-dead one", async () => {
    const store = wrongNumberStore();
    await flagContactPhoneUnreachable(store.client, BIZ, PHONE, "wrong_number");
    await expect(
      callDialGuard(store.client, { businessId: BIZ, toE164: PHONE, nowMs: NOW })
    ).resolves.toEqual({ allowed: false, reason: CALL_REASON.NUMBER_NOT_REACHABLE });
  });
});
