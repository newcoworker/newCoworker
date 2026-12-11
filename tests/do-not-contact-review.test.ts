import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/notifications/dispatch", () => ({
  dispatchUrgentNotification: vi.fn(async (input: { emailTemplate?: (locale: "en" | "es") => unknown }) => {
    input.emailTemplate?.("es");
    return { results: [] };
  })
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";
import { classifyDoNotContact } from "@/lib/do-not-contact/classify";
import { classifyInboundIntent } from "@/lib/inbound-intent/classify";
import { reviewDoNotContact } from "@/lib/do-not-contact/review";
import { applyDoNotContact } from "../supabase/functions/_shared/do_not_contact";

const BIZ = "11111111-1111-4111-8111-111111111111";
const PHONE = "+13025659889";

type DbResult = { data: unknown; error: { message: string; code?: string } | null };

function client(results: DbResult[]) {
  let i = 0;
  return {
    from() {
      let op = "select";
      const b: Record<string, unknown> = {};
      const self = () => b;
      b.select = self;
      b.eq = self;
      b.is = self;
      b.in = self;
      b.or = self;
      b.order = self;
      b.limit = self;
      b.update = () => {
        op = "update";
        return b;
      };
      b.insert = () => {
        op = "insert";
        return b;
      };
      b.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        const result = results[i++] ?? { data: null, error: { message: `unscripted ${op}` } };
        return Promise.resolve(result).then(resolve, reject);
      };
      return b;
    }
  };
}

const ok = (data: unknown): DbResult => ({ data, error: null });

function freshContact(name: string | null, already = false) {
  return client([
    ok([
      {
        id: "c1",
        customer_e164: PHONE,
        alias_e164s: [],
        display_name: name,
        do_not_contact: already
      }
    ]),
    ok([{ id: "c1" }]),
    ok([
      {
        id: "run-1",
        status: "queued",
        context: {},
        revision: 1,
        flow_id: "flow-1"
      }
    ]),
    ok([{ id: "flow-1", name: "Follow up" }]),
    ok([{ id: "run-1" }]),
    ok([]),
    ok([]),
    ok([])
  ]);
}

beforeEach(() => {
  vi.mocked(dispatchUrgentNotification).mockClear();
  vi.mocked(logger.warn).mockClear();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("reviewDoNotContact", () => {
  it("does not flag a pause, and retries a voice model failure", async () => {
    const classify = vi.fn<typeof classifyDoNotContact>(async () => ({
      ok: true,
      decision: { doNotContact: false, quote: null }
    }));
    await expect(
      reviewDoNotContact(
        { source: "voice_call", businessId: BIZ, phoneE164: PHONE, text: "stop, I'll call you back", sourceId: "c1" },
        { classify }
      )
    ).resolves.toEqual({ flagged: false, terminal: true, reason: "not_a_match" });

    classify.mockResolvedValueOnce({ ok: false, reason: "model_failed" });
    await expect(
      reviewDoNotContact(
        { source: "voice_call", businessId: BIZ, phoneE164: PHONE, text: "hello", sourceId: "c1" },
        { classify }
      )
    ).resolves.toEqual({ flagged: false, terminal: false, reason: "model_failed" });

    // The sms branch runs the intent classifier, not the DNC classifier,
    // so a model failure there is driven by the classifyIntent mock.
    const classifyIntent = vi.fn<typeof classifyInboundIntent>(async () => ({
      ok: false as const,
      reason: "model_failed" as const
    }));
    await expect(
      reviewDoNotContact(
        { source: "sms", businessId: BIZ, phoneE164: PHONE, text: "hello", sourceId: "j1" },
        { classify, classifyIntent }
      )
    ).resolves.toEqual({ flagged: false, terminal: false, reason: "model_failed" });

    classify.mockResolvedValueOnce({ ok: false, reason: "empty" });
    await expect(
      reviewDoNotContact(
        { source: "voice_call", businessId: BIZ, phoneE164: PHONE, text: "   ", sourceId: "c1" },
        { classify }
      )
    ).resolves.toEqual({ flagged: false, terminal: true, reason: "empty" });
  });

  it("flags a new ask, names the person, and lists the stopped flow", async () => {
    const classify = vi.fn(async () => ({
      ok: true as const,
      decision: { doNotContact: true as const, quote: "Please stop calling me" }
    }));
    const result = await reviewDoNotContact(
      {
        source: "voice_call",
        businessId: BIZ,
        phoneE164: PHONE,
        text: "Please stop calling me",
        sourceId: "call-1"
      },
      { classify, client: freshContact("Jaki John") }
    );
    expect(result).toEqual({ flagged: true, terminal: true, reason: "flagged" });
    expect(dispatchUrgentNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "do_not_contact",
        contactE164: PHONE,
        leadLabel: "Jaki John",
        payload: expect.objectContaining({
          quote: "Please stop calling me",
          stopped_flows: ["Follow up"],
          source: "voice_call"
        })
      })
    );
  });

  it("does not notify when the contact was already flagged", async () => {
    const classify = vi.fn(async () => ({
      ok: true as const,
      decision: { doNotContact: true as const, quote: "stop" }
    }));
    // The sms branch runs the intent classifier: the mock settles it as
    // opt_out, the apply reports the contact already flagged, and no
    // owner alert goes out.
    const classifyIntent = vi.fn<typeof classifyInboundIntent>(async () => ({
      ok: true as const,
      decision: { intent: "opt_out" as const, confidence: 0.9, quote: "stop" }
    }));
    const result = await reviewDoNotContact(
      { source: "sms", businessId: BIZ, phoneE164: PHONE, text: "stop calling", sourceId: "j1" },
      { classify, classifyIntent, client: freshContact("Jaki", true) }
    );
    expect(result.reason).toBe("already_flagged");
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("uses the phone when the contact has no name, including a blank name", async () => {
    const classify = vi.fn(async () => ({
      ok: true as const,
      decision: { doNotContact: true as const, quote: "remove me" }
    }));
    // The sms branch runs the intent classifier: the mock settles it as
    // opt_out with the contact's own words as the quote.
    const classifyIntent = vi.fn<typeof classifyInboundIntent>(async () => ({
      ok: true as const,
      decision: { intent: "opt_out" as const, confidence: 0.9, quote: "remove me" }
    }));
    await reviewDoNotContact(
      { source: "sms", businessId: BIZ, phoneE164: PHONE, text: "remove me", sourceId: "j" },
      { classify, classifyIntent, client: freshContact(null) }
    );
    expect(dispatchUrgentNotification).toHaveBeenCalledWith(
      expect.objectContaining({ leadLabel: null, summary: expect.stringContaining(PHONE) })
    );
    vi.mocked(dispatchUrgentNotification).mockClear();
    await reviewDoNotContact(
      { source: "sms", businessId: BIZ, phoneE164: PHONE, text: "remove me", sourceId: "j" },
      { classify, classifyIntent, client: freshContact("   ") }
    );
    expect(dispatchUrgentNotification).toHaveBeenCalledWith(
      expect.objectContaining({ leadLabel: null })
    );
  });

  it("applies a STOP keyword without the model", async () => {
    const classify = vi.fn();
    const result = await reviewDoNotContact(
      { source: "sms_stop", businessId: BIZ, phoneE164: PHONE, text: "   ", sourceId: "evt" },
      { classify, client: freshContact("Jaki") }
    );
    expect(classify).not.toHaveBeenCalled();
    expect(result.reason).toBe("flagged");
    expect(dispatchUrgentNotification).toHaveBeenCalledWith(
      expect.objectContaining({ payload: expect.objectContaining({ quote: "STOP", source: "sms_stop" }) })
    );
  });

  it("applies a deterministic spoken opt-out without the model and alerts the owner", async () => {
    // The sweep matched this on the caller's own words, so the review
    // applies the flag and sends the same owner alert as the model path,
    // with no model call.
    const classify = vi.fn();
    const result = await reviewDoNotContact(
      {
        source: "voice_call",
        businessId: BIZ,
        phoneE164: PHONE,
        text: "I didn't already sold it. Cancel, please.",
        spokenQuote: "I didn't already sold it. Cancel, please.",
        sourceId: "call-1"
      },
      { classify, client: freshContact("Jaki John") }
    );
    expect(classify).not.toHaveBeenCalled();
    expect(result).toEqual({ flagged: true, terminal: true, reason: "flagged" });
    expect(dispatchUrgentNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "do_not_contact",
        contactE164: PHONE,
        leadLabel: "Jaki John",
        payload: expect.objectContaining({
          quote: "I didn't already sold it. Cancel, please.",
          stopped_flows: ["Follow up"],
          source: "voice_call",
          source_id: "call-1"
        })
      })
    );
  });

  it("stores a clear reason when the caller said they cancelled", async () => {
    const classify = vi.fn();
    const result = await reviewDoNotContact(
      {
        source: "voice_call",
        businessId: BIZ,
        phoneE164: PHONE,
        text: "I cancelled it",
        spokenQuote: "I cancelled it",
        sourceId: "call-2"
      },
      { classify, client: freshContact("Pat Example") }
    );
    expect(classify).not.toHaveBeenCalled();
    expect(result.reason).toBe("flagged");
    expect(dispatchUrgentNotification).toHaveBeenCalled();
  });

  it("ignores a spoken quote on a non-voice source and still classifies", async () => {
    // spokenQuote is a sweep marker: an SMS that carries one still runs
    // the intent classifier instead of skipping to an apply.
    const classifyIntent = vi.fn<typeof classifyInboundIntent>(async () => ({
      ok: true as const,
      decision: { intent: "opt_out" as const, confidence: 0.9, quote: "stop" }
    }));
    const result = await reviewDoNotContact(
      {
        source: "sms",
        businessId: BIZ,
        phoneE164: PHONE,
        text: "hello",
        spokenQuote: "spoken quote here",
        sourceId: "j1"
      },
      { classifyIntent, client: freshContact("Jaki") }
    );
    expect(classifyIntent).toHaveBeenCalled();
    expect(result.reason).toBe("flagged");
    expect(dispatchUrgentNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ quote: "stop", source: "sms" })
      })
    );
  });

  it("falls through to the model when the spoken quote is blank", async () => {
    const classify = vi.fn(async () => ({
      ok: true as const,
      decision: { doNotContact: false as const, quote: null }
    }));
    const result = await reviewDoNotContact(
      {
        source: "voice_call",
        businessId: BIZ,
        phoneE164: PHONE,
        text: "hello",
        spokenQuote: "   ",
        sourceId: "c1"
      },
      { classify }
    );
    expect(classify).toHaveBeenCalled();
    expect(result).toEqual({ flagged: false, terminal: true, reason: "not_a_match" });
  });

  it("retries a flag-write failure in-process and leaves it retryable on every source", async () => {
    const apply = vi.fn<typeof applyDoNotContact>(async () => ({
      ok: false,
      reason: "flag_write_failed"
    }));
    await expect(
      reviewDoNotContact(
        { source: "voice_call", businessId: BIZ, phoneE164: PHONE, text: "stop", sourceId: "c" },
        {
          classify: async () => ({ ok: true, decision: { doNotContact: true, quote: "stop" } }),
          apply
        }
      )
    ).resolves.toMatchObject({ flagged: false, terminal: false, reason: "flag_write_failed" });
    expect(apply).toHaveBeenCalledTimes(3);
    await expect(
      reviewDoNotContact(
        { source: "sms", businessId: BIZ, phoneE164: PHONE, text: "stop", sourceId: "j" },
        {
          classify: async () => ({ ok: true, decision: { doNotContact: true, quote: "stop" } }),
          apply
        }
      )
    ).resolves.toMatchObject({ terminal: false, reason: "flag_write_failed" });
    expect(apply).toHaveBeenCalledTimes(6);
    apply.mockResolvedValueOnce({ ok: false, reason: "bad_phone" });
    await expect(
      reviewDoNotContact(
        { source: "voice_call", businessId: BIZ, phoneE164: "nope", text: "stop", sourceId: "c" },
        {
          classify: async () => ({ ok: true, decision: { doNotContact: true, quote: "stop" } }),
          apply
        }
      )
    ).resolves.toMatchObject({ terminal: true, reason: "bad_phone" });
    // A bad phone is settled, not transient: exactly one apply attempt.
    expect(apply).toHaveBeenCalledTimes(7);
  });

  it("retries when apply throws and leaves it retryable on every source", async () => {
    const apply = vi.fn(async () => {
      throw new Error("db");
    });
    await expect(
      reviewDoNotContact(
        { source: "voice_call", businessId: BIZ, phoneE164: PHONE, text: "stop", sourceId: "c" },
        {
          classify: async () => ({ ok: true, decision: { doNotContact: true, quote: "stop" } }),
          apply
        }
      )
    ).resolves.toMatchObject({ terminal: false, reason: "apply_failed" });
    expect(apply).toHaveBeenCalledTimes(3);
    apply.mockRejectedValueOnce("db");
    await expect(
      reviewDoNotContact(
        { source: "sms", businessId: BIZ, phoneE164: PHONE, text: "stop", sourceId: "j" },
        {
          classify: async () => ({ ok: true, decision: { doNotContact: true, quote: "stop" } }),
          apply
        }
      )
    ).resolves.toMatchObject({ terminal: false, reason: "apply_failed" });
    expect(logger.warn).toHaveBeenCalled();
  });

  it("still flags when the owner alert throws", async () => {
    const notify = vi.fn(async () => {
      throw new Error("mail");
    });
    const result = await reviewDoNotContact(
      { source: "sms", businessId: BIZ, phoneE164: PHONE, text: "stop", sourceId: "j" },
      {
        classify: async () => ({ ok: true, decision: { doNotContact: true, quote: "stop" } }),
        client: freshContact("Jaki"),
        notify
      }
    );
    expect(result).toMatchObject({ flagged: true, reason: "flagged" });
    notify.mockRejectedValueOnce("mail");
    await reviewDoNotContact(
      { source: "sms", businessId: BIZ, phoneE164: PHONE, text: "stop", sourceId: "j" },
      {
        classify: async () => ({ ok: true, decision: { doNotContact: true, quote: "stop" } }),
        client: freshContact("Jaki"),
        notify
      }
    );
  });

  it("uses the default client, classifier, and notifier", async () => {
    const db = freshContact("Jaki");
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    const result = await reviewDoNotContact({
      source: "sms_stop",
      businessId: BIZ,
      phoneE164: PHONE,
      text: "STOP",
      sourceId: "evt"
    });
    expect(result.reason).toBe("flagged");
    expect(createSupabaseServiceClient).toHaveBeenCalled();
    expect(dispatchUrgentNotification).toHaveBeenCalled();
  });

  it("alerts the owner through the real intent notifier on a wants_human text (sms)", async () => {
    // No notifyIntent mock: the default notifier runs, so the dispatch
    // carries the wants-human copy with the phone as the name.
    const classifyIntent = vi.fn<typeof classifyInboundIntent>(async () => ({
      ok: true as const,
      decision: {
        intent: "wants_human" as const,
        confidence: 0.9,
        quote: "Call me as a real person or don't call me at all."
      }
    }));
    const result = await reviewDoNotContact(
      {
        source: "sms",
        businessId: BIZ,
        phoneE164: PHONE,
        text: "Call me as a real person or don't call me at all.",
        sourceId: "j1"
      },
      { classifyIntent, client: freshContact("Jaki") }
    );
    expect(result).toEqual({ flagged: false, terminal: true, reason: "wants_human" });
    expect(dispatchUrgentNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "inbound_intent_review",
        summary: expect.stringContaining("wants to talk to a real person"),
        leadLabel: null
      })
    );
  });

  it("alerts the owner through the real intent notifier on a pause (sms)", async () => {
    const classifyIntent = vi.fn<typeof classifyInboundIntent>(async () => ({
      ok: true as const,
      decision: {
        intent: "not_now" as const,
        confidence: 0.9,
        quote: "I will call you again when I'm ready"
      }
    }));
    const result = await reviewDoNotContact(
      {
        source: "sms",
        businessId: BIZ,
        phoneE164: PHONE,
        text: "Please no messages, I will call you again when I'm ready.",
        sourceId: "j1"
      },
      { classifyIntent, client: freshContact("Jaki") }
    );
    expect(result).toEqual({ flagged: false, terminal: true, reason: "not_now" });
    expect(dispatchUrgentNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "inbound_intent_review",
        summary: expect.stringContaining("asked to pause contact for now")
      })
    );
  });

  it("still settles the verdict when the intent alert throws", async () => {
    const classifyIntent = vi.fn<typeof classifyInboundIntent>(async () => ({
      ok: true as const,
      decision: {
        intent: "wants_human" as const,
        confidence: 0.9,
        quote: "Call me as a real person or don't call me at all."
      }
    }));
    const notifyIntent = vi.fn(async () => {
      throw new Error("pager down");
    });
    const result = await reviewDoNotContact(
      {
        source: "sms",
        businessId: BIZ,
        phoneE164: PHONE,
        text: "Call me as a real person or don't call me at all.",
        sourceId: "j1"
      },
      { classifyIntent, notifyIntent, client: freshContact("Jaki") }
    );
    expect(result).toEqual({ flagged: false, terminal: true, reason: "wants_human" });
    expect(logger.warn).toHaveBeenCalledWith(
      "inbound intent notify failed",
      expect.objectContaining({ businessId: BIZ })
    );
  });

  it("retries a model failure on a regex explicit stop with no human preference", async () => {
    const classifyIntent = vi.fn<typeof classifyInboundIntent>(async () => ({
      ok: false as const,
      reason: "model_failed" as const
    }));
    const result = await reviewDoNotContact(
      {
        source: "sms_stop",
        businessId: BIZ,
        phoneE164: PHONE,
        text: "stop texting me",
        sourceId: "evt"
      },
      { classifyIntent, client: freshContact("Jaki") }
    );
    expect(result).toEqual({ flagged: false, terminal: false, reason: "model_failed" });
  });

  it("flags a regex explicit stop when the classifier says opt_out", async () => {
    const classifyIntent = vi.fn<typeof classifyInboundIntent>(async () => ({
      ok: true as const,
      decision: { intent: "opt_out" as const, confidence: 0.9, quote: "stop texting me" }
    }));
    const result = await reviewDoNotContact(
      {
        source: "sms_stop",
        businessId: BIZ,
        phoneE164: PHONE,
        text: "stop texting me",
        sourceId: "evt"
      },
      { classifyIntent, client: freshContact("Jaki") }
    );
    expect(result).toEqual({ flagged: true, terminal: true, reason: "flagged" });
    expect(dispatchUrgentNotification).toHaveBeenCalledWith(
      expect.objectContaining({ payload: expect.objectContaining({ quote: "stop texting me" }) })
    );
  });

  it("quiet-closes a no-reply text without a model call (sms)", async () => {
    const classifyIntent = vi.fn<typeof classifyInboundIntent>(async () => ({
      ok: true as const,
      decision: { intent: "other" as const, confidence: 0.9, quote: null }
    }));
    const result = await reviewDoNotContact(
      {
        source: "sms",
        businessId: BIZ,
        phoneE164: PHONE,
        text: "Please don't respond.",
        sourceId: "j1"
      },
      { classifyIntent, client: freshContact("Jaki") }
    );
    expect(result).toEqual({ flagged: false, terminal: true, reason: "no_reply" });
    expect(classifyIntent).not.toHaveBeenCalled();
  });

  it("does not flag a regex explicit stop that needs review (sms_stop, AARJG)", async () => {
    // decideInboundIntent now returns needs_review for an explicit stop
    // that mentions a person with an unsure verdict (an unparseable reply
    // or a low-confidence wants_human). The sms_stop branch must not flag
    // that: the owner is alerted and nothing is opted out.
    const daniel = "Call me as a real person or don't call me at all.";
    const apply = vi.fn<typeof applyDoNotContact>(async () => ({
      ok: true,
      already: false,
      phoneE164: PHONE,
      displayName: "Jaki",
      contactId: "c1",
      canceledRuns: 0,
      stoppedFlowNames: [],
      runsSweepComplete: true,
      canceledScheduled: 0,
      scheduledSweepComplete: true,
      unsubscribedProspects: 0,
      prospectsSweepComplete: true,
      strippedTags: [],
      tagsSweepComplete: true
    }));
    const unparseable = vi.fn<typeof classifyInboundIntent>(async () => ({
      ok: true as const,
      decision: { intent: "other" as const, confidence: 0, quote: null }
    }));
    await expect(
      reviewDoNotContact(
        { source: "sms_stop", businessId: BIZ, phoneE164: PHONE, text: daniel, sourceId: "evt" },
        { classifyIntent: unparseable, apply, client: freshContact("Jaki") }
      )
    ).resolves.toEqual({ flagged: false, terminal: false, reason: "needs_review" });
    expect(apply).not.toHaveBeenCalled();
    expect(dispatchUrgentNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "inbound_intent_review",
        summary: expect.stringContaining("please check:")
      })
    );

    const lowConfidence = vi.fn<typeof classifyInboundIntent>(async () => ({
      ok: true as const,
      decision: { intent: "wants_human" as const, confidence: 0.5, quote: daniel }
    }));
    await expect(
      reviewDoNotContact(
        { source: "sms_stop", businessId: BIZ, phoneE164: PHONE, text: daniel, sourceId: "evt" },
        { classifyIntent: lowConfidence, apply, client: freshContact("Jaki") }
      )
    ).resolves.toEqual({ flagged: false, terminal: false, reason: "needs_review" });
    expect(apply).not.toHaveBeenCalled();
  });

  it("settles classifier no_reply and other verdicts on plain inbound sms", async () => {
    const noReply = vi.fn<typeof classifyInboundIntent>(async () => ({
      ok: true as const,
      decision: { intent: "no_reply" as const, confidence: 0.9, quote: "Don't reply." }
    }));
    await expect(
      reviewDoNotContact(
        { source: "sms", businessId: BIZ, phoneE164: PHONE, text: "hello", sourceId: "j1" },
        { classifyIntent: noReply, client: freshContact("Jaki") }
      )
    ).resolves.toEqual({ flagged: false, terminal: true, reason: "no_reply" });

    const other = vi.fn<typeof classifyInboundIntent>(async () => ({
      ok: true as const,
      decision: { intent: "other" as const, confidence: 0.9, quote: null }
    }));
    await expect(
      reviewDoNotContact(
        { source: "sms", businessId: BIZ, phoneE164: PHONE, text: "hello", sourceId: "j1" },
        { classifyIntent: other, client: freshContact("Jaki") }
      )
    ).resolves.toEqual({ flagged: false, terminal: true, reason: "not_a_match" });
  });
});
