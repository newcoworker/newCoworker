import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  closeSmsReplyBurst,
  coalesceInboundTexts,
  formatRecentReplyBlock,
  loadRecentOutboundReplies,
  nextReplyNotBefore,
  replyIsRedundant,
  shouldDropRedundantReply,
  burstContinues,
  replyWindowStillOpen,
  slideReplyNotBefore,
  SMS_BURST_ANSWER_NOTE,
  SMS_REPLY_QUIET_MAX_MS,
  SMS_REPLY_QUIET_MS,
  SMS_REPLY_REDUNDANCY_WINDOW_MS
} from "../supabase/functions/_shared/sms_reply_window";

/**
 * Tom Granata, the HQ tenant, 2026-11-13. Three texts, then three replies.
 * The second and third replies were the same signup link.
 */
const HOW_MUCH_AT = Date.parse("2026-11-13T13:20:53.004012Z");
const INTERESTED_AT = Date.parse("2026-11-13T13:20:58.894327Z");
const VERY_AT = Date.parse("2026-11-13T13:21:02.746222Z");

const PRICING =
  "Pricing starts at $15.99 a month for our Starter plan or $195 a month for our Standard plan on monthly billing, with lower rates if you choose an annual or two-year term. \n\nWould you like to take a look at the options on our signup page, or would you prefer to schedule a quick demo to see how it handles staffing workflows?";

const SIGNUP_A =
  "Glad to hear that. Here is the link to take a look at the options and get started: https://www.newcoworker.com/signup\n\nLet me know if you have any questions while you look it over."; // pragma: allowlist secret

const SIGNUP_B =
  "Glad to hear it. You can review the plans and get started right here whenever you are ready: https://www.newcoworker.com/signup\n\nLet me know if any questions come up while you take a look."; // pragma: allowlist secret

const ROOT = join(__dirname, "..");

describe("given Tom Granata's three texts on 2026-11-13", () => {
  it("then each new text slides the quiet window, and the tick that replied was still inside it", () => {
    // 5.890s then 3.852s. The first gap is outside the 5s near-duplicate
    // window, and both are inside the 12s quiet window.
    const firstGap = INTERESTED_AT - HOW_MUCH_AT;
    const secondGap = VERY_AT - INTERESTED_AT;
    expect(firstGap).toBeGreaterThan(5_000);
    expect(firstGap).toBeLessThan(SMS_REPLY_QUIET_MS);
    expect(secondGap).toBeGreaterThan(0);
    expect(secondGap).toBeLessThan(SMS_REPLY_QUIET_MS);

    let stamp: number | null = null;
    stamp = slideReplyNotBefore(stamp, HOW_MUCH_AT, HOW_MUCH_AT);
    expect(stamp).toBe(HOW_MUCH_AT + SMS_REPLY_QUIET_MS);
    stamp = slideReplyNotBefore(stamp, HOW_MUCH_AT, INTERESTED_AT);
    expect(stamp).toBe(INTERESTED_AT + SMS_REPLY_QUIET_MS);
    stamp = slideReplyNotBefore(stamp, HOW_MUCH_AT, VERY_AT);
    expect(stamp).toBe(VERY_AT + SMS_REPLY_QUIET_MS);
    expect(stamp - HOW_MUCH_AT).toBeLessThan(SMS_REPLY_QUIET_MAX_MS);

    // The 13:21:00 cron, after the first two texts and before "Very".
    expect(replyWindowStillOpen(HOW_MUCH_AT, INTERESTED_AT, Date.parse("2026-11-13T13:21:00.000Z"))).toBe(
      true
    );
    // 13:21:11.790Z is when the pricing reply actually went out.
    expect(replyWindowStillOpen(HOW_MUCH_AT, VERY_AT, Date.parse("2026-11-13T13:21:11.790Z"))).toBe(
      true
    );
    // The boundary is closed, same as the SQL `>` check.
    expect(replyWindowStillOpen(HOW_MUCH_AT, VERY_AT, VERY_AT + SMS_REPLY_QUIET_MS)).toBe(false);
  });

  it("then a person who keeps typing is still answered at the cap", () => {
    let stamp: number | null = null;
    for (let t = 0; t <= 90_000; t += 10_000) {
      stamp = slideReplyNotBefore(stamp, 0, t);
      expect(stamp).toBeLessThanOrEqual(SMS_REPLY_QUIET_MAX_MS);
    }
    expect(stamp).toBe(SMS_REPLY_QUIET_MAX_MS);
    expect(replyWindowStillOpen(0, 90_000, SMS_REPLY_QUIET_MAX_MS)).toBe(false);
    // A stamp already further out is not pulled earlier.
    expect(slideReplyNotBefore(50_000, 0, 10_000)).toBe(50_000);
    expect(slideReplyNotBefore(Number.NaN, 0, 0)).toBe(SMS_REPLY_QUIET_MS);
    expect(nextReplyNotBefore(0, 0, 1_000, 5_000)).toBe(1_000);
    expect(nextReplyNotBefore(0, 10_000, 12_000, 5_000)).toBe(5_000);
  });

  it("then one user turn contains every line, in order", () => {
    expect(coalesceInboundTexts(["  How much", "", "  I'm interested ", "Very"]).text).toBe(
      "How much\nI'm interested\nVery"
    );
    expect(coalesceInboundTexts(["  How much", "I'm interested", "Very"]).parts).toBe(3);
    expect(coalesceInboundTexts(["   ", ""]).text).toBe("");
    expect(coalesceInboundTexts(["   ", ""]).parts).toBe(0);
    expect(SMS_BURST_ANSWER_NOTE).toContain("one reply");
    expect(SMS_BURST_ANSWER_NOTE.includes("\u2014")).toBe(false);
  });
});

describe("given a reply that was just sent or is in flight", () => {
  it("then the two signup paraphrases are redundant and the pricing reply is not", () => {
    expect(replyIsRedundant(SIGNUP_B, [SIGNUP_A])).toBe(true);
    expect(replyIsRedundant(SIGNUP_A, [SIGNUP_B])).toBe(true);
    expect(replyIsRedundant(SIGNUP_A, [PRICING])).toBe(false);
    expect(replyIsRedundant(PRICING, [SIGNUP_A])).toBe(false);
    expect(replyIsRedundant(SIGNUP_A, [SIGNUP_A])).toBe(true);
    // Few words, same URL: overlap is too small for the word score, but
    // almost every word was already in the reply that carried the link.
    expect(replyIsRedundant("the signup link https://www.newcoworker.com/signup", [SIGNUP_A])).toBe( // pragma: allowlist secret
      true
    );
    expect(shouldDropRedundantReply("Very", SIGNUP_B, [SIGNUP_A])).toBe(true);
    expect(shouldDropRedundantReply("I'm interested", SIGNUP_B, [SIGNUP_A])).toBe(true);
    expect(shouldDropRedundantReply("ok", SIGNUP_B, [SIGNUP_A])).toBe(true);
    expect(shouldDropRedundantReply("How much is the standard plan?", SIGNUP_A, [SIGNUP_A])).toBe(
      false
    );
    expect(shouldDropRedundantReply("send me the link again", SIGNUP_B, [SIGNUP_A])).toBe(false);
    expect(shouldDropRedundantReply("whats the price", PRICING, [PRICING])).toBe(false);
    expect(shouldDropRedundantReply("How much", PRICING, [PRICING])).toBe(false);
  });

  it("then a blank, a tiny ack, and a new question with the same link are not redundant", () => {
    expect(replyIsRedundant("   ", [SIGNUP_A])).toBe(false);
    expect(replyIsRedundant("ok", [SIGNUP_A])).toBe(false);
    expect(replyIsRedundant("Hello there, can we talk Tuesday", ["!!!"])).toBe(false);
    const fresh =
      "Tuesday at 2pm Eastern works for a staffing demo. Bring the candidate " +
      "list and we can walk the screening steps. The page stays " +
      "https://www.newcoworker.com/signup. if you still want it after that."; // pragma: allowlist secret
    expect(replyIsRedundant(fresh, [SIGNUP_A])).toBe(false);
    expect(replyIsRedundant("Glad to hear that too", [])).toBe(false);
  });

  it("then the prompt block shows the reply the later run must not repeat", () => {
    expect(formatRecentReplyBlock([])).toBeNull();
    expect(formatRecentReplyBlock(["  ", "\n"])).toBeNull();
    const block = formatRecentReplyBlock([SIGNUP_A, "  second line  "]);
    expect(block).toContain("already sent");
    expect(block).toContain("on its way");
    expect(block).toContain(`You: ${SIGNUP_A}`);
    expect(block).toContain("You: second line");
    expect(block!.includes("\u2014")).toBe(false);
  });
});

describe("the SQL window matches the constants", () => {
  const sql = readFileSync(
    join(ROOT, "supabase/migrations/20261114184656_sms_reply_quiet_window.sql"),
    "utf8"
  );
  const worker = readFileSync(join(ROOT, "supabase/functions/sms-inbound-worker/index.ts"), "utf8");
  const webhook = readFileSync(join(ROOT, "supabase/functions/telnyx-sms-inbound/index.ts"), "utf8");

  it("names the same 12 second quiet and 60 second cap", () => {
    expect(SMS_REPLY_QUIET_MS).toBe(12_000);
    expect(SMS_REPLY_QUIET_MAX_MS).toBe(60_000);
    expect(SMS_REPLY_REDUNDANCY_WINDOW_MS).toBe(120_000);
    expect(sql).toContain("interval '12 seconds'");
    expect(sql).toContain("interval '60 seconds'");
    expect(sql).toContain("reply_not_before");
    expect(sql).toContain("coalesced_into:");
  });

  it("the worker closes the burst and refuses a redundant send", () => {
    expect(worker).toContain("closeSmsReplyBurst");
    expect(worker).toContain("shouldDropRedundantReply");
    expect(worker).toContain("formatRecentReplyBlock");
    expect(worker).toContain("SMS_BURST_ANSWER_NOTE");
    expect(worker).toContain("suppressed_redundant_reply");
  });

  it("the webhook unsuppresses and slides in one call", () => {
    const gate = webhook.indexOf("if (!(suppressingRunQueued || waitOwnsCoworker))");
    const slide = webhook.indexOf("unsuppress_and_slide_sms_reply", gate);
    expect(gate).toBeGreaterThan(-1);
    expect(slide).toBeGreaterThan(gate);
    expect(sql).toContain("unsuppress_and_slide_sms_reply");
  });

  it("a text outside the quiet chain does not extend the first reply", () => {
    expect(burstContinues(0, 0, 5_000)).toBe(true);
    expect(burstContinues(0, 10_000, 21_000)).toBe(true);
    expect(burstContinues(0, 0, 13_000)).toBe(false);
    expect(burstContinues(0, 50_000, 61_000)).toBe(false);
  });
});

type Scripted = { data?: unknown; error?: unknown };

function makeDb(results: Scripted[]) {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  let idx = 0;
  const next = () => results[idx++] ?? { data: null, error: null };
  const from = () => {
    const builder: Record<string, unknown> = {};
    for (const m of ["select", "eq", "neq", "gte", "is", "order", "limit"]) {
      builder[m] = (...args: unknown[]) => {
        calls.push({ name: m, args });
        return builder;
      };
    }
    builder["then"] = (resolve: (v: unknown) => unknown) => Promise.resolve(next()).then(resolve);
    return builder;
  };
  return { db: { from }, calls };
}

describe("loadRecentOutboundReplies", () => {
  const NOW = Date.parse("2026-11-13T13:22:00.000Z");

  it("keeps a delivered reply and an in-flight cache, oldest first, and ignores the rest", async () => {
    const { db, calls } = makeDb([
      {
        data: [
          ...Array.from({ length: 9 }, () => ({
            status: "done",
            assistant_reply_text: null,
            rowboat_reply_cached: null
          })),
          { status: "processing", assistant_reply_text: null, rowboat_reply_cached: SIGNUP_A },
          { status: "done", assistant_reply_text: "   ", rowboat_reply_cached: null },
          { status: "done", assistant_reply_text: null, rowboat_reply_cached: "nope" },
          { status: "processing", assistant_reply_text: null, rowboat_reply_cached: "  " },
          { status: "processing", assistant_reply_text: null, rowboat_reply_cached: null },
          { status: "pending", assistant_reply_text: "not sent", rowboat_reply_cached: "also no" },
          { status: "dead_letter", assistant_reply_text: "failed", rowboat_reply_cached: null },
          { status: "done", assistant_reply_text: PRICING, rowboat_reply_cached: null }
        ]
      }
    ]);
    const replies = await loadRecentOutboundReplies(db, "biz", "+15555550140", "job-now", NOW);
    expect(replies).toEqual([PRICING, SIGNUP_A]);
    expect(calls.find((c) => c.name === "gte")?.args).toEqual([
      "updated_at",
      new Date(NOW - SMS_REPLY_REDUNDANCY_WINDOW_MS).toISOString()
    ]);
    expect(calls.find((c) => c.name === "neq")?.args).toEqual(["id", "job-now"]);
    expect(calls.find((c) => c.name === "is")?.args).toEqual(["deleted_at", null]);
    const order = calls.find((c) => c.name === "order");
    expect(order?.args).toEqual(["updated_at", { ascending: false }]);
    expect(calls.find((c) => c.name === "limit")?.args).toEqual([40]);
  });

  it("returns nothing when the query is empty, null, or broken", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db } = makeDb([{ data: [] }]);
    expect(await loadRecentOutboundReplies(db, "biz", "+1", "j", NOW)).toEqual([]);
    const { db: nullDb } = makeDb([{ data: null }]);
    expect(await loadRecentOutboundReplies(nullDb, "biz", "+1", "j", NOW)).toEqual([]);
    const { db: bad } = makeDb([{ data: null, error: { message: "boom" } }]);
    expect(await loadRecentOutboundReplies(bad, "biz", "+1", "j", NOW)).toEqual([]);
    expect(
      await loadRecentOutboundReplies(
        { from: () => { throw new Error("down"); } },
        "biz",
        "+1",
        "j",
        NOW
      )
    ).toEqual([]);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});

describe("closeSmsReplyBurst", () => {
  const err = () => vi.spyOn(console, "error").mockImplementation(() => {});

  it("hands back a wait, and answers with the stored burst", async () => {
    const waited = await closeSmsReplyBurst(
      { rpc: async () => ({ data: { action: "wait" }, error: null }) },
      "job-1"
    );
    expect(waited).toEqual({ action: "wait" });

    const fromString = await closeSmsReplyBurst(
      { rpc: async () => ({ data: JSON.stringify({ action: "wait" }), error: null }) },
      "job-1"
    );
    expect(fromString).toEqual({ action: "wait" });

    const reply = await closeSmsReplyBurst(
      {
        rpc: async () => ({
          data: { action: "reply", burst_text: " How much\nI'm interested ", parts: 2 },
          error: null
        })
      },
      "job-1"
    );
    expect(reply).toEqual({ action: "reply", burstText: "How much\nI'm interested", parts: 2 });
  });

  it("answers the one claimed text when the lookup fails", async () => {
    const log = err();
    const failed = await closeSmsReplyBurst(
      { rpc: async () => ({ data: null, error: { message: "no" } }) },
      "job-1"
    );
    expect(failed).toEqual({ action: "reply", burstText: "", parts: 0 });
    const thrown = await closeSmsReplyBurst(
      { rpc: async () => { throw new Error("down"); } },
      "job-1"
    );
    expect(thrown).toEqual({ action: "reply", burstText: "", parts: 0 });
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it("skips a payload that is not a burst decision", async () => {
    const skip = async (data: unknown) =>
      closeSmsReplyBurst({ rpc: async () => ({ data, error: null }) }, "job-1");
    expect(await skip(null)).toEqual({ action: "skip" });
    expect(await skip([])).toEqual({ action: "skip" });
    expect(await skip("not-json")).toEqual({ action: "skip" });
    expect(await skip({ action: "other" })).toEqual({ action: "skip" });
    expect(await skip({ action: "reply", parts: Number.NaN })).toEqual({
      action: "reply",
      burstText: "",
      parts: 0
    });
    expect(await skip({ action: "reply", burst_text: 12, parts: Number.POSITIVE_INFINITY })).toEqual({
      action: "reply",
      burstText: "",
      parts: 0
    });
  });
});
