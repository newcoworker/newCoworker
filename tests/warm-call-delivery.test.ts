import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/telnyx/messaging", () => ({
  getTelnyxMessagingForBusiness: vi.fn(),
  sendTelnyxSms: vi.fn()
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/gemini-generate-content", () => ({
  geminiGenerateTextDetailed: vi.fn(),
  GeminiEmptyError: class GeminiEmptyError extends Error {
    usage: unknown;
    constructor(usage: unknown) {
      super("gemini_empty");
      this.usage = usage;
    }
  }
}));
vi.mock("@/lib/billing/ai-spend-meter", () => ({
  meterGeminiSpendForBusiness: vi.fn(async () => undefined)
}));
vi.mock("../supabase/functions/_shared/warm_call_lead_sms", () => ({
  sendWarmCallLeadFollowUp: vi.fn(async () => ({ status: "sent" }))
}));

import {
  deliverWarmCallSummary,
  warmSummaryInstructionFor
} from "@/lib/call-summaries/warm-delivery";
import { GeminiEmptyError, geminiGenerateTextDetailed } from "@/lib/gemini-generate-content";
import { meterGeminiSpendForBusiness } from "@/lib/billing/ai-spend-meter";
import { sendWarmCallLeadFollowUp } from "../supabase/functions/_shared/warm_call_lead_sms";
import { logger } from "@/lib/logger";
import {
  getTelnyxMessagingForBusiness,
  sendTelnyxSms
} from "@/lib/telnyx/messaging";
import { WARM_CALL_SUMMARY_INSTRUCTION } from "../supabase/functions/_shared/ai_flows/warm_call";

const BIZ = "00000000-0000-4000-8000-000000000001";
const TID = "00000000-0000-4000-8000-000000000002";

type QueryResult = { data: unknown; error: { message: string } | null };

function warmContext(over: Record<string, unknown> = {}, root: Record<string, unknown> = {}): QueryResult {
  return {
    data: {
      context: {
        ...root,
        warm_call: {
          role: "owner",
          owner_leg_id: "leg-owner",
          lead_e164: "+15551212000",
          lead_first: "Ada",
          owner_first: "Brian",
          owner_e164: "+15557676000",
          business_name: "North",
          booking_url: "https://app.example/book/north",
          follow_up_body: "Hey Ada, it's Brian from North, just tried you.",
          flow_run: {
            run_id: "run-1",
            save_as: "warm_call_outcome",
            marker: "__warm_s1",
            step_index: 2
          },
          ...over
        }
      }
    },
    error: null
  };
}

function handoffDb(behavior: {
  session?: QueryResult | Error | string;
  contact?: QueryResult | Error | string;
  note?: QueryResult;
}) {
  const notes: unknown[] = [];
  const db = {
    from(table: string) {
      if (table === "voice_handoff_sessions") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => {
                const session = behavior.session;
                if (session instanceof Error) throw session;
                if (typeof session === "string") throw session;
                return session ?? { data: null, error: null };
              }
            })
          })
        };
      }
      if (table === "contacts") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => {
                  const contact = behavior.contact;
                  if (contact instanceof Error) throw contact;
                  if (typeof contact === "string") throw contact;
                  return contact ?? { data: null, error: null };
                }
              })
            })
          })
        };
      }
      if (table === "contact_notes") {
        return {
          insert: (row: unknown) => ({
            select: () => ({
              single: async () => {
                notes.push(row);
                return behavior.note ?? { data: { id: "note-1" }, error: null };
              }
            })
          })
        };
      }
      throw new Error(`unexpected table ${table}`);
    }
  };
  return { db, notes };
}

const SUMMARY = "Ada wants a quote next week.";

describe("warmSummaryInstructionFor", () => {
  it("skips a blank call id without querying", async () => {
    const { db } = handoffDb({ session: new Error("should not query") });
    expect(await warmSummaryInstructionFor(db, "   ")).toBeNull();
  });

  it("returns null when the lookup errors or the row is missing", async () => {
    const erred = handoffDb({
      session: { data: null, error: { message: "down" } }
    });
    expect(await warmSummaryInstructionFor(erred.db, "cc-1")).toBeNull();
    const missing = handoffDb({});
    expect(await warmSummaryInstructionFor(missing.db, "cc-1")).toBeNull();
  });

  it("returns null for a session that is not a warm call", async () => {
    const { db } = handoffDb({
      session: { data: { context: { outbound: true } }, error: null }
    });
    expect(await warmSummaryInstructionFor(db, "cc-1")).toBeNull();
  });

  it("switches the summary prompt when the leg is a warm call", async () => {
    const { db } = handoffDb({ session: warmContext() });
    expect(await warmSummaryInstructionFor(db, "cc-1")).toBe(WARM_CALL_SUMMARY_INSTRUCTION);
  });

  it("logs a thrown lookup and returns null", async () => {
    const boom = handoffDb({ session: new Error("session down") });
    expect(await warmSummaryInstructionFor(boom.db, "cc-1")).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      "warm call summary: session lookup failed",
      expect.objectContaining({ error: "session down" })
    );
    const text = handoffDb({ session: "session text" });
    expect(await warmSummaryInstructionFor(text.db, "cc-1")).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      "warm call summary: session lookup failed",
      expect.objectContaining({ error: "session text" })
    );
  });
});

describe("deliverWarmCallSummary", () => {
  const send = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    send.mockReset();
    send.mockResolvedValue(undefined);
    vi.mocked(logger.warn).mockClear();
  });

  it("returns when the call id is blank", async () => {
    const { db } = handoffDb({ session: new Error("should not query") });
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "  ",
      summary: SUMMARY,
      send
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("returns when the session read throws", async () => {
    const erred = handoffDb({ session: new Error("read down") });
    await deliverWarmCallSummary({
      db: erred.db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send
    });
    const text = handoffDb({ session: "read text" });
    await deliverWarmCallSummary({
      db: text.db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "warm call summary: session read failed",
      expect.objectContaining({ error: "read down" })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "warm call summary: session read failed",
      expect.objectContaining({ error: "read text" })
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("returns when the row is missing, errored, or not a warm call", async () => {
    for (const session of [
      undefined,
      { data: null, error: { message: "nope" } } as QueryResult,
      { data: { context: {} }, error: null } as QueryResult
    ]) {
      const { db } = handoffDb({ session });
      await deliverWarmCallSummary({
        db,
        businessId: BIZ,
        transcriptId: TID,
        callControlId: "cc-1",
        summary: SUMMARY,
        send
      });
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("skips an empty summary", async () => {
    const { db, notes } = handoffDb({ session: warmContext() });
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: "   ",
      send
    });
    expect(notes).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it("files the note on the contact and texts the owner", async () => {
    const { db, notes } = handoffDb({
      session: warmContext(),
      contact: { data: { id: "contact-1" }, error: null }
    });
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send
    });
    expect(notes).toEqual([
      {
        business_id: BIZ,
        contact_id: "contact-1",
        author_user_id: null,
        author_label: "Warm call",
        body: `Warm call with Ada. ${SUMMARY}`
      }
    ]);
    expect(send).toHaveBeenCalledWith("+15557676000", SUMMARY, `warm-summary-${TID}`);
  });

  it("skips the note when the lead is not a phone, and still texts the owner", async () => {
    const { db, notes } = handoffDb({
      session: warmContext({ lead_e164: "email:ada@example.com" }),
      contact: { data: { id: "contact-1" }, error: null }
    });
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send
    });
    expect(notes).toEqual([]);
    expect(send).toHaveBeenCalledOnce();
  });

  it("skips the owner text when the owner number is not dialable", async () => {
    const { db, notes } = handoffDb({
      session: warmContext({ owner_e164: "owner-desk" }),
      contact: { data: { id: "contact-1" }, error: null }
    });
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send
    });
    expect(notes).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("logs a contact lookup failure and still texts the owner", async () => {
    const { db } = handoffDb({
      session: warmContext(),
      contact: { data: null, error: { message: "contacts down" } }
    });
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "warm call summary: contact note failed",
      expect.objectContaining({ error: "contacts down" })
    );
    expect(send).toHaveBeenCalledOnce();
  });

  it("logs a thrown contact read, including a non-Error throw", async () => {
    const text = handoffDb({ session: warmContext(), contact: "contact text" });
    await deliverWarmCallSummary({
      db: text.db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "warm call summary: contact note failed",
      expect.objectContaining({ error: "contact text" })
    );
    expect(send).toHaveBeenCalledOnce();
  });

  it("skips the note when no contact row matches", async () => {
    const missing = handoffDb({
      session: warmContext(),
      contact: { data: null, error: null }
    });
    await deliverWarmCallSummary({
      db: missing.db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send
    });
    const blank = handoffDb({
      session: warmContext(),
      contact: { data: {}, error: null }
    });
    await deliverWarmCallSummary({
      db: blank.db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send
    });
    expect(missing.notes).toEqual([]);
    expect(blank.notes).toEqual([]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("logs a note insert failure and still texts the owner", async () => {
    const { db } = handoffDb({
      session: warmContext(),
      contact: { data: { id: "contact-1" }, error: null },
      note: { data: null, error: { message: "insert failed" } }
    });
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "warm call summary: contact note failed",
      expect.objectContaining({ error: "createContactNote: insert failed" })
    );
    expect(send).toHaveBeenCalledOnce();
  });

  it("logs an owner-text failure for an Error and a non-Error", async () => {
    const { db } = handoffDb({
      session: warmContext(),
      contact: { data: null, error: null }
    });
    send.mockRejectedValueOnce(new Error("sms down")).mockRejectedValueOnce("sms text");
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send
    });
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "warm call summary: owner text failed",
      expect.objectContaining({ error: "sms down" })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "warm call summary: owner text failed",
      expect.objectContaining({ error: "sms text" })
    );
  });

  it("uses the Telnyx owner-text sender when none is injected", async () => {
    vi.mocked(getTelnyxMessagingForBusiness).mockResolvedValue({
      apiKey: "k",
      messagingProfileId: "p"
    });
    vi.mocked(sendTelnyxSms).mockResolvedValue({ ok: true } as never);
    const { db } = handoffDb({
      session: warmContext({ lead_e164: "email:ada@example.com" })
    });
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: `warm:${TID}`,
      callControlId: "cc-1",
      summary: SUMMARY
    });
    expect(getTelnyxMessagingForBusiness).toHaveBeenCalledWith(BIZ, db);
    expect(sendTelnyxSms).toHaveBeenCalledWith(
      { apiKey: "k", messagingProfileId: "p" },
      "+15557676000",
      SUMMARY,
      {
        idempotencyKey: `warm-summary-warm${TID}`,
        meterBusinessId: BIZ
      }
    );
  });

  it("logs when the default owner text throws", async () => {
    vi.mocked(getTelnyxMessagingForBusiness).mockRejectedValueOnce("no config");
    vi.mocked(sendTelnyxSms).mockRejectedValueOnce(new Error("telnyx down"));
    const { db } = handoffDb({
      session: warmContext({ lead_e164: "email:ada@example.com" })
    });
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "warm call summary: owner text failed",
      expect.objectContaining({ error: "no config" })
    );
    vi.mocked(getTelnyxMessagingForBusiness).mockResolvedValueOnce({
      apiKey: "k",
      messagingProfileId: "p"
    });
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "warm call summary: owner text failed",
      expect.objectContaining({ error: "telnyx down" })
    );
  });

  it("logs a cap-refused owner text and still delivers the rest of the summary", async () => {
    // Nov 6 2026 hard-stop: the reserve-mode send throws at the cap; the
    // contact note above already landed, so the summary is not lost.
    vi.mocked(sendTelnyxSms).mockRejectedValueOnce(new Error("Monthly SMS limit reached"));
    const { db } = handoffDb({
      session: warmContext({ lead_e164: "email:ada@example.com" })
    });
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "warm call summary: owner text failed",
      expect.objectContaining({ error: "Monthly SMS limit reached" })
    );
  });

  it("does not text the lead unless the voicemail is waiting on a summary", async () => {
    const { db } = handoffDb({
      session: warmContext({}, { warm_lead_followup: "sent" })
    });
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send
    });
    expect(sendWarmCallLeadFollowUp).not.toHaveBeenCalled();
  });

  it("rewrites a pending voicemail summary into the lead text", async () => {
    const prevGoogle = process.env.GOOGLE_API_KEY;
    const prevTelnyx = process.env.TELNYX_API_KEY;
    const prevModel = process.env.GEMINI_CALL_SUMMARY_MODEL;
    delete process.env.GEMINI_API_KEY;
    process.env.GOOGLE_API_KEY = "key-1";
    process.env.TELNYX_API_KEY = "telnyx-key";
    delete process.env.GEMINI_CALL_SUMMARY_MODEL;
    const generate = vi.fn().mockResolvedValue({ text: "Hi Ada, it is Brian.", usage: { promptTokens: 3 } });
    const meter = vi.fn().mockResolvedValue(undefined);
    vi.mocked(sendWarmCallLeadFollowUp).mockImplementation(async (_db, opts) => {
      expect(opts.apiKey).toBe("telnyx-key");
      const text = await opts.rewrite?.("prompt body");
      expect(text).toBe("Hi Ada, it is Brian.");
      return { status: "sent" };
    });
    const { db } = handoffDb({
      session: warmContext({}, { warm_lead_followup: "pending_summary" })
    });
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send,
      generate,
      meter
    });
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gemini-3.5-flash-lite",
        apiKey: "key-1",
        thinkingLevel: "minimal",
        maxOutputTokens: 1024
      })
    );
    expect(meter).toHaveBeenCalledWith(
      expect.objectContaining({ surface: "warm_call_lead_followup", outputChars: "Hi Ada, it is Brian.".length })
    );
    expect(send).toHaveBeenCalledOnce();
    if (prevGoogle === undefined) delete process.env.GOOGLE_API_KEY;
    else process.env.GOOGLE_API_KEY = prevGoogle;
    if (prevTelnyx === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = prevTelnyx;
    if (prevModel === undefined) delete process.env.GEMINI_CALL_SUMMARY_MODEL;
    else process.env.GEMINI_CALL_SUMMARY_MODEL = prevModel;
  });

  it("retries a cut-off rewrite once, then keeps a complete second draft", async () => {
    process.env.GOOGLE_API_KEY = "key-1";
    delete process.env.GEMINI_CALL_SUMMARY_MODEL;
    const generate = vi
      .fn()
      .mockResolvedValueOnce({
        text: "Hi Camalott, I tried reaching you earlier, but my call went",
        usage: { promptTokens: 10, outputTokens: 396 }
      })
      .mockResolvedValueOnce({
        text: "Hi Camalott, I tried you earlier and the call went to voicemail. Call or text me back anytime.",
        usage: { promptTokens: 10, outputTokens: 40 },
        finishReason: "STOP"
      });
    const meter = vi.fn().mockResolvedValue(undefined);
    vi.mocked(sendWarmCallLeadFollowUp).mockImplementation(async (_db, opts) => {
      const text = await opts.rewrite?.("prompt");
      expect(text).toContain("voicemail");
      return { status: "sent" };
    });
    const { db } = handoffDb({
      session: warmContext({}, { warm_lead_followup: "pending_summary" })
    });
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send,
      generate,
      meter
    });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(
      "warm call lead follow-up rewrite was cut off, trying once more",
      expect.objectContaining({ finishReason: null })
    );
    delete process.env.GOOGLE_API_KEY;
  });

  it("gives up after a second cut-off rewrite and uses the generic note", async () => {
    process.env.GOOGLE_API_KEY = "key-1";
    const generate = vi
      .fn()
      .mockResolvedValueOnce({
        text: "Hi Tom, I called earlier.",
        usage: { promptTokens: 4, outputTokens: 396 },
        finishReason: "MAX_TOKENS"
      })
      .mockResolvedValueOnce({
        text: "Hi Tom, I called earlier.",
        usage: { promptTokens: 4, outputTokens: 20 },
        finishReason: "LENGTH"
      });
    const meter = vi.fn().mockResolvedValue(undefined);
    vi.mocked(sendWarmCallLeadFollowUp).mockImplementation(async (_db, opts) => {
      await expect(opts.rewrite?.("prompt")).rejects.toThrow("incomplete_sms");
      return { status: "sent" };
    });
    const { db } = handoffDb({
      session: warmContext({}, { warm_lead_followup: "pending_summary" })
    });
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send,
      generate,
      meter
    });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(
      "warm call lead follow-up rewrite was still cut off, using the generic note",
      expect.objectContaining({ finishReason: "LENGTH" })
    );
    delete process.env.GOOGLE_API_KEY;
  });

  it("logs a null finish reason when a second dangling rewrite has none", async () => {
    process.env.GOOGLE_API_KEY = "key-1";
    const generate = vi.fn().mockResolvedValue({
      text: "Hi Tom, I am",
      usage: { promptTokens: 2, outputTokens: 8 }
    });
    const meter = vi.fn().mockResolvedValue(undefined);
    vi.mocked(sendWarmCallLeadFollowUp).mockImplementation(async (_db, opts) => {
      await expect(opts.rewrite?.("prompt")).rejects.toThrow("incomplete_sms");
      return { status: "sent" };
    });
    const { db } = handoffDb({
      session: warmContext({}, { warm_lead_followup: "pending_summary" })
    });
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send,
      generate,
      meter
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "warm call lead follow-up rewrite was still cut off, using the generic note",
      expect.objectContaining({ finishReason: null })
    );
    delete process.env.GOOGLE_API_KEY;
  });

  it("uses the summary model override and the GEMINI_API_KEY fallback", async () => {
    const prevGoogle = process.env.GOOGLE_API_KEY;
    const prevGemini = process.env.GEMINI_API_KEY;
    const prevModel = process.env.GEMINI_CALL_SUMMARY_MODEL;
    delete process.env.GOOGLE_API_KEY;
    process.env.GEMINI_API_KEY = "gem-key";
    process.env.GEMINI_CALL_SUMMARY_MODEL = "gemini-test-model";
    vi.mocked(geminiGenerateTextDetailed).mockResolvedValue({
      text: "Hi Ada.",
      usage: null
    } as never);
    vi.mocked(sendWarmCallLeadFollowUp).mockImplementation(async (_db, opts) => {
      await opts.rewrite?.("prompt");
      return { status: "sent" };
    });
    const { db } = handoffDb({
      session: warmContext({}, { warm_lead_followup: "pending_summary" })
    });
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send
    });
    expect(geminiGenerateTextDetailed).toHaveBeenCalledWith(
      expect.objectContaining({ model: "gemini-test-model", apiKey: "gem-key" })
    );
    expect(meterGeminiSpendForBusiness).toHaveBeenCalled();
    if (prevGoogle === undefined) delete process.env.GOOGLE_API_KEY;
    else process.env.GOOGLE_API_KEY = prevGoogle;
    if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGemini;
    if (prevModel === undefined) delete process.env.GEMINI_CALL_SUMMARY_MODEL;
    else process.env.GEMINI_CALL_SUMMARY_MODEL = prevModel;
  });

  it("meters an empty model reply, then logs the failure", async () => {
    process.env.GOOGLE_API_KEY = "key-1";
    delete process.env.GEMINI_CALL_SUMMARY_MODEL;
    const generate = vi.fn().mockRejectedValue(new GeminiEmptyError({ promptTokens: 1 } as never));
    const meter = vi.fn().mockResolvedValue(undefined);
    vi.mocked(sendWarmCallLeadFollowUp).mockImplementation(async (_db, opts) => {
      await opts.rewrite?.("prompt");
      return { status: "sent" };
    });
    const { db } = handoffDb({
      session: warmContext({}, { warm_lead_followup: "pending_summary" })
    });
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send,
      generate,
      meter
    });
    expect(meter).toHaveBeenCalledWith(expect.objectContaining({ outputChars: 0 }));
    expect(logger.warn).toHaveBeenCalledWith(
      "warm call summary: lead follow-up failed",
      expect.objectContaining({ error: "gemini_empty" })
    );
    delete process.env.GOOGLE_API_KEY;
  });

  it("logs a rewrite failure that is not an empty reply, including a non-Error", async () => {
    process.env.GOOGLE_API_KEY = "key-1";
    const generate = vi.fn().mockRejectedValue(new Error("model down"));
    const meter = vi.fn();
    vi.mocked(sendWarmCallLeadFollowUp).mockImplementationOnce(async (_db, opts) => {
      await opts.rewrite?.("prompt");
      return { status: "sent" };
    });
    const { db } = handoffDb({
      session: warmContext({}, { warm_lead_followup: "pending_summary" })
    });
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send,
      generate,
      meter
    });
    expect(meter).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "warm call summary: lead follow-up failed",
      expect.objectContaining({ error: "model down" })
    );
    vi.mocked(sendWarmCallLeadFollowUp).mockRejectedValueOnce("lead text");
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send,
      generate,
      meter
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "warm call summary: lead follow-up failed",
      expect.objectContaining({ error: "lead text" })
    );
    delete process.env.GOOGLE_API_KEY;
  });

  it("refuses to rewrite when no model key is configured", async () => {
    const prevTelnyx = process.env.TELNYX_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.TELNYX_API_KEY;
    const generate = vi.fn();
    vi.mocked(sendWarmCallLeadFollowUp).mockImplementation(async (_db, opts) => {
      expect(opts.apiKey).toBe("");
      await opts.rewrite?.("prompt");
      return { status: "sent" };
    });
    const { db } = handoffDb({
      session: warmContext({}, { warm_lead_followup: "pending_summary" })
    });
    await deliverWarmCallSummary({
      db,
      businessId: BIZ,
      transcriptId: TID,
      callControlId: "cc-1",
      summary: SUMMARY,
      send,
      generate
    });
    expect(generate).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "warm call summary: lead follow-up failed",
      expect.objectContaining({ error: "no_api_key" })
    );
    if (prevTelnyx === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = prevTelnyx;
  });
});
