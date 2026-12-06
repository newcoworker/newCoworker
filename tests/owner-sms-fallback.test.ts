import { describe, expect, it, vi } from "vitest";
import {
  deferredOwnerAskAlert,
  deferredOwnerAskBlock,
  deferredOwnerAskRow,
  coerceOwnerFallbackReply,
  interpretOwnerOperatorResponse,
  OWNER_FALLBACK_PASSED_ON_REPLY,
  OWNER_OPERATOR_FALLBACK_MARKER,
  OWNER_OPERATOR_INFLIGHT_MARKER,
  OWNER_OPERATOR_OVER_CAP_MARKER,
  OWNER_SMS_DEFERRED_ALERT_KIND,
  OWNER_SMS_OVER_CAP_MESSAGE,
  ownerFallbackClaimsAWrite,
  abortedOwnerTurnShouldStandDown,
  ownerOperatorRetryDisposition,
  platformOwnsOwnerTurn,
  recordDeferredOwnerAsk,
  shouldQueueOwnerFallback
} from "../supabase/functions/_shared/owner_sms_fallback";

const ASK = {
  businessId: "00000000-0000-0000-0000-0000000000aa",
  jobId: "00000000-0000-0000-0000-0000000000bb",
  ownerE164: "+16025550123",
  askText: "Change the new-lead text"
};

describe("interpretOwnerOperatorResponse", () => {
  it("treats a non-2xx as an http error and keeps a short detail", () => {
    const detail = "x".repeat(250);
    expect(interpretOwnerOperatorResponse(false, 502, { detail })).toEqual({
      outcome: "fallback",
      reason: "http_error",
      detail: `502 ${"x".repeat(200)}`
    });
  });

  it("names the status when the error body has no detail", () => {
    expect(interpretOwnerOperatorResponse(false, 500, null)).toEqual({
      outcome: "fallback",
      reason: "http_error",
      detail: "500"
    });
    expect(interpretOwnerOperatorResponse(false, 500, { detail: "" })).toEqual({
      outcome: "fallback",
      reason: "http_error",
      detail: "500"
    });
    expect(interpretOwnerOperatorResponse(false, 500, { detail: 12 as unknown as string })).toEqual({
      outcome: "fallback",
      reason: "http_error",
      detail: "500"
    });
  });

  it("prefers a reply over an accepted flag", () => {
    expect(
      interpretOwnerOperatorResponse(true, 200, {
        ok: true,
        reply: "  Hours are 9 to 5.  ",
        accepted: true
      })
    ).toEqual({ outcome: "reply", reply: "Hours are 9 to 5." });
  });

  it("accepts a still-running turn", () => {
    expect(interpretOwnerOperatorResponse(true, 200, { ok: true, accepted: true })).toEqual({
      outcome: "accepted"
    });
  });

  it("does not treat a reply or an accept flag as success when ok is false", () => {
    expect(
      interpretOwnerOperatorResponse(true, 200, { ok: false, reply: "nope", accepted: true })
    ).toEqual({ outcome: "fallback", reason: "bad_payload", detail: undefined });
  });

  it("recognizes the spend cap and a blank body as different failures", () => {
    expect(interpretOwnerOperatorResponse(true, 200, { ok: false, detail: "over_cap" })).toEqual({
      outcome: "fallback",
      reason: "over_cap",
      detail: "over_cap"
    });
    expect(interpretOwnerOperatorResponse(true, 200, { ok: true, reply: "   " })).toEqual({
      outcome: "fallback",
      reason: "bad_payload",
      detail: undefined
    });
    expect(interpretOwnerOperatorResponse(true, 200, { ok: true, reply: 4 as unknown as string })).toEqual({
      outcome: "fallback",
      reason: "bad_payload",
      detail: undefined
    });
    expect(interpretOwnerOperatorResponse(true, 200, { detail: "empty" })).toEqual({
      outcome: "fallback",
      reason: "bad_payload",
      detail: "empty"
    });
  });
});

describe("ownerOperatorRetryDisposition", () => {
  it("runs the engine on a first claim", () => {
    expect(ownerOperatorRetryDisposition(null)).toBe("run");
    expect(ownerOperatorRetryDisposition(undefined)).toBe("run");
    expect(ownerOperatorRetryDisposition("something else")).toBe("run");
  });

  it("does not re-enter the engine after a fallback or a dead inflight turn", () => {
    expect(ownerOperatorRetryDisposition(OWNER_OPERATOR_FALLBACK_MARKER)).toBe("fallback");
    expect(ownerOperatorRetryDisposition(OWNER_OPERATOR_INFLIGHT_MARKER)).toBe("fallback");
  });

  it("keeps a spend-cap refusal on the local model", () => {
    expect(ownerOperatorRetryDisposition(OWNER_OPERATOR_OVER_CAP_MARKER)).toBe("over_cap");
  });

  it("does not re-enter the engine when the previous reply was cut off", () => {
    expect(ownerOperatorRetryDisposition("incomplete_sms:dangling_word")).toBe("fallback");
    expect(ownerOperatorRetryDisposition("incomplete_sms:dangling_punctuation")).toBe("fallback");
  });
});

describe("platformOwnsOwnerTurn", () => {
  it("is true only for the inflight marker", () => {
    expect(platformOwnsOwnerTurn(OWNER_OPERATOR_INFLIGHT_MARKER)).toBe(true);
    expect(platformOwnsOwnerTurn(OWNER_OPERATOR_FALLBACK_MARKER)).toBe(false);
    expect(platformOwnsOwnerTurn(null)).toBe(false);
    expect(platformOwnsOwnerTurn(undefined)).toBe(false);
  });
});

describe("abortedOwnerTurnShouldStandDown", () => {
  const processing = {
    status: "processing",
    lastError: null,
    replyCached: null
  };

  it("falls back when the reread shows this attempt still owns a bare processing row", () => {
    expect(abortedOwnerTurnShouldStandDown(null)).toBe(false);
    expect(abortedOwnerTurnShouldStandDown(processing)).toBe(false);
    expect(
      abortedOwnerTurnShouldStandDown({ ...processing, replyCached: "   " })
    ).toBe(false);
    expect(
      abortedOwnerTurnShouldStandDown({ ...processing, lastError: "something else" })
    ).toBe(false);
  });

  it("stands down once the platform has released the job or cached a reply", () => {
    expect(
      abortedOwnerTurnShouldStandDown({
        status: "pending",
        lastError: null,
        replyCached: "Hours are 9 to 5."
      })
    ).toBe(true);
    expect(
      abortedOwnerTurnShouldStandDown({
        status: "done",
        lastError: "staff_mode_off",
        replyCached: null
      })
    ).toBe(true);
    expect(
      abortedOwnerTurnShouldStandDown({
        ...processing,
        replyCached: "Hours are 9 to 5."
      })
    ).toBe(true);
  });

  it("stands down while the marker says the platform already decided", () => {
    expect(
      abortedOwnerTurnShouldStandDown({
        ...processing,
        lastError: OWNER_OPERATOR_INFLIGHT_MARKER
      })
    ).toBe(true);
    expect(
      abortedOwnerTurnShouldStandDown({
        ...processing,
        lastError: OWNER_OPERATOR_FALLBACK_MARKER
      })
    ).toBe(true);
    expect(
      abortedOwnerTurnShouldStandDown({
        ...processing,
        lastError: OWNER_OPERATOR_OVER_CAP_MARKER
      })
    ).toBe(true);
  });
});

describe("shouldQueueOwnerFallback", () => {
  it("queues only attempted failures", () => {
    expect(shouldQueueOwnerFallback("http_error")).toBe(true);
    expect(shouldQueueOwnerFallback("bad_payload")).toBe(true);
    expect(shouldQueueOwnerFallback("request_failed")).toBe(true);
    expect(shouldQueueOwnerFallback("over_cap")).toBe(false);
    expect(shouldQueueOwnerFallback("disabled")).toBe(false);
    expect(shouldQueueOwnerFallback("not_configured")).toBe(false);
  });
});

describe("OWNER_SMS_OVER_CAP_MESSAGE", () => {
  it("is Brian's exact words for the flat over-budget reply", () => {
    expect(OWNER_SMS_OVER_CAP_MESSAGE).toBe("Usage reached, please buy more in billing.");
  });
});

describe("coerceOwnerFallbackReply", () => {
  it("replaces a write claim, including a curly apostrophe", () => {
    expect(coerceOwnerFallbackReply("I\u2019ve updated your alerts")).toBe(
      OWNER_FALLBACK_PASSED_ON_REPLY
    );
    expect(ownerFallbackClaimsAWrite("I have saved the preference")).toBe(true);
    expect(coerceOwnerFallbackReply("I set your preference")).toBe(OWNER_FALLBACK_PASSED_ON_REPLY);
    expect(coerceOwnerFallbackReply("I've recorded that")).toBe(OWNER_FALLBACK_PASSED_ON_REPLY);
    expect(coerceOwnerFallbackReply("I've noted the change")).toBe(OWNER_FALLBACK_PASSED_ON_REPLY);
    expect(coerceOwnerFallbackReply("I'll update it tonight")).toBe(OWNER_FALLBACK_PASSED_ON_REPLY);
    expect(coerceOwnerFallbackReply("we will change the hours")).toBe(OWNER_FALLBACK_PASSED_ON_REPLY);
    expect(coerceOwnerFallbackReply("Your alerts have been saved")).toBe(
      OWNER_FALLBACK_PASSED_ON_REPLY
    );
    expect(coerceOwnerFallbackReply("Preference is set")).toBe(OWNER_FALLBACK_PASSED_ON_REPLY);
  });

  it("appends the passed-on line to an answer that claims nothing", () => {
    expect(coerceOwnerFallbackReply("We're open 9 to 5.")).toBe(
      `We're open 9 to 5.\n\n${OWNER_FALLBACK_PASSED_ON_REPLY}`
    );
  });

  it("leaves the canned sentence alone", () => {
    expect(coerceOwnerFallbackReply(`  ${OWNER_FALLBACK_PASSED_ON_REPLY}  `)).toBe(
      OWNER_FALLBACK_PASSED_ON_REPLY
    );
  });

  it("replaces a reply that says it passed the request on and also that it updated something", () => {
    expect(
      coerceOwnerFallbackReply("I've passed the request on and updated your hours")
    ).toBe(OWNER_FALLBACK_PASSED_ON_REPLY);
  });

  it("does not append twice when the reply already says the request was passed on", () => {
    const text = "I've passed your request on. We're open 9 to 5.";
    expect(coerceOwnerFallbackReply(text)).toBe(text);
  });

  it("replaces an empty reply", () => {
    expect(coerceOwnerFallbackReply("")).toBe(OWNER_FALLBACK_PASSED_ON_REPLY);
    expect(coerceOwnerFallbackReply("   ")).toBe(OWNER_FALLBACK_PASSED_ON_REPLY);
  });
});

describe("deferred owner asks", () => {
  it("stores a trimmed ask and caps it at 4000 characters", () => {
    expect(deferredOwnerAskRow({ ...ASK, askText: "  hello  " })).toEqual({
      business_id: ASK.businessId,
      job_id: ASK.jobId,
      owner_e164: ASK.ownerE164,
      ask_text: "hello"
    });
    const row = deferredOwnerAskRow({ ...ASK, askText: "a".repeat(4001) });
    expect(row.ask_text).toHaveLength(4000);
  });

  it("builds a dashboard alert with a short preview", () => {
    const alert = deferredOwnerAskAlert(`${"b".repeat(200)} tail`);
    expect(alert.kind).toBe(OWNER_SMS_DEFERRED_ALERT_KIND);
    expect(alert.summary).toContain("passed on");
    expect(alert.payload.askPreview).toHaveLength(180);
    expect(alert.payload.taskType).toBe(OWNER_SMS_DEFERRED_ALERT_KIND);
  });

  it("builds a prompt block of at most five non-blank lines", () => {
    expect(deferredOwnerAskBlock([])).toBeNull();
    expect(deferredOwnerAskBlock(["  ", ""])).toBeNull();
    const block = deferredOwnerAskBlock([
      "one",
      "two",
      "three",
      "four",
      "five",
      "six",
      ` ${"c".repeat(600)} `
    ]);
    expect(block).toContain("EARLIER REQUESTS THAT WERE NOT HANDLED");
    expect(block).toContain("Nothing was changed, saved, set, or recorded");
    expect(block).toContain("- one");
    expect(block).not.toContain("six");
    expect(block!.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(5);
    const long = deferredOwnerAskBlock(["x".repeat(800)]);
    expect(long).toContain(`- ${"x".repeat(500)}`);
    expect(long).not.toContain("x".repeat(501));
  });
});

describe("recordDeferredOwnerAsk", () => {
  it("does not insert a blank ask", async () => {
    const insertAsk = vi.fn();
    const insertAlert = vi.fn();
    await expect(
      recordDeferredOwnerAsk({ ...ASK, askText: "  " }, { insertAsk, insertAlert })
    ).resolves.toBe("failed");
    expect(insertAsk).not.toHaveBeenCalled();
    expect(insertAlert).not.toHaveBeenCalled();
  });

  it("treats a unique violation as a duplicate and does not alert", async () => {
    const insertAlert = vi.fn();
    await expect(
      recordDeferredOwnerAsk(ASK, {
        insertAsk: async () => ({ error: { code: "23505", message: "duplicate key value" } }),
        insertAlert
      })
    ).resolves.toBe("duplicate");
    await expect(
      recordDeferredOwnerAsk(ASK, {
        insertAsk: async () => ({ error: { message: "duplicate key value violates unique" } }),
        insertAlert
      })
    ).resolves.toBe("duplicate");
    expect(insertAlert).not.toHaveBeenCalled();
  });

  it("queues and alerts when the insert lands", async () => {
    const insertAlert = vi.fn(async () => ({ error: null }));
    await expect(
      recordDeferredOwnerAsk(ASK, {
        insertAsk: async () => ({ error: null }),
        insertAlert
      })
    ).resolves.toBe("queued");
    expect(insertAlert).toHaveBeenCalledTimes(1);
  });

  it("still reports queued when the alert insert fails", async () => {
    await expect(
      recordDeferredOwnerAsk(ASK, {
        insertAsk: async () => ({ error: null }),
        insertAlert: async () => ({ error: { message: "notifications down" } })
      })
    ).resolves.toBe("queued");
  });

  it("alerts and reports failed when the ask insert fails for another reason", async () => {
    const insertAlert = vi.fn(async () => ({ error: null }));
    await expect(
      recordDeferredOwnerAsk(ASK, {
        insertAsk: async () => ({ error: { code: "23514", message: "check violation" } }),
        insertAlert
      })
    ).resolves.toBe("failed");
    expect(insertAlert).toHaveBeenCalledTimes(1);
  });
});
