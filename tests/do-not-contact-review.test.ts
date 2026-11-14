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

    classify.mockResolvedValueOnce({ ok: false, reason: "model_failed" });
    await expect(
      reviewDoNotContact(
        { source: "sms", businessId: BIZ, phoneE164: PHONE, text: "hello", sourceId: "j1" },
        { classify }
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
    const result = await reviewDoNotContact(
      { source: "sms", businessId: BIZ, phoneE164: PHONE, text: "stop calling", sourceId: "j1" },
      { classify, client: freshContact("Jaki", true) }
    );
    expect(result.reason).toBe("already_flagged");
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("uses the phone when the contact has no name, including a blank name", async () => {
    const classify = vi.fn(async () => ({
      ok: true as const,
      decision: { doNotContact: true as const, quote: "remove me" }
    }));
    await reviewDoNotContact(
      { source: "sms", businessId: BIZ, phoneE164: PHONE, text: "remove me", sourceId: "j" },
      { classify, client: freshContact(null) }
    );
    expect(dispatchUrgentNotification).toHaveBeenCalledWith(
      expect.objectContaining({ leadLabel: null, summary: expect.stringContaining(PHONE) })
    );
    vi.mocked(dispatchUrgentNotification).mockClear();
    await reviewDoNotContact(
      { source: "sms", businessId: BIZ, phoneE164: PHONE, text: "remove me", sourceId: "j" },
      { classify, client: freshContact("   ") }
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
});
