import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));
vi.mock("@/lib/gemini-generate-content", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/gemini-generate-content")>();
  return { ...actual, geminiGenerateTextDetailed: vi.fn() };
});
vi.mock("@/lib/billing/ai-spend-meter", () => ({
  meterGeminiSpendForBusiness: vi.fn().mockResolvedValue(undefined)
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/telnyx/messaging", () => ({
  getTelnyxMessagingForBusiness: vi.fn().mockResolvedValue({
    apiKey: "test-key",
    messagingProfileId: "test-profile"
  }),
  sendTelnyxSms: vi.fn().mockResolvedValue({ ok: true })
}));

import {
  CALL_SUMMARY_DEFAULT_MODEL,
  CALL_SUMMARY_GEMINI_TIMEOUT_MS,
  CALL_SUMMARY_MAX_CHARS,
  CALL_SUMMARY_MAX_TRANSCRIPT_CHARS,
  clampTranscriptText,
  formatCallSummaryTranscript,
  parseCallSummaryJson,
  summarizeCallTranscript
} from "@/lib/call-summaries/summarizer";
import { callSummariesAllowedForTier } from "@/lib/plans/call-summaries";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  GeminiEmptyError,
  geminiGenerateTextDetailed
} from "@/lib/gemini-generate-content";
import { meterGeminiSpendForBusiness } from "@/lib/billing/ai-spend-meter";
import { logger } from "@/lib/logger";
import { NO_EM_DASH_PROMPT_LINE } from "../supabase/functions/_shared/sms_prompt_lines";
import { WARM_CALL_SUMMARY_INSTRUCTION } from "../supabase/functions/_shared/ai_flows/warm_call";

type DbResult = { data: unknown; error: { message: string } | null };

const BIZ = "00000000-0000-4000-8000-000000000001";
const TID = "00000000-0000-4000-8000-000000000002";

const COMPLETED_ROW = {
  id: TID,
  status: "completed",
  summarized_at: null,
  summary_attempts: 0
};

const TURNS = [
  { role: "caller", content: "Hi, do you do same-day plumbing repairs?" },
  { role: "assistant", content: "We do! I can book you for this afternoon." }
];

function makeDb(overrides: {
  row?: DbResult;
  biz?: DbResult;
  turns?: DbResult;
  claim?: DbResult;
  session?: DbResult;
  onUpdate?: (values: Record<string, unknown>) => DbResult;
}) {
  const updates: Array<Record<string, unknown>> = [];
  const from = vi.fn((table: string) => ({
    select: vi.fn(() => ({
      eq: vi.fn(() => ({
        eq: vi.fn(() => ({
          maybeSingle: async () => overrides.row ?? { data: COMPLETED_ROW, error: null }
        })),
        maybeSingle: async () => {
          if (table === "businesses") {
            return overrides.biz ?? { data: { tier: "standard" }, error: null };
          }
          if (table === "voice_handoff_sessions") {
            return overrides.session ?? { data: null, error: null };
          }
          return { data: null, error: null };
        },
        order: async () => overrides.turns ?? { data: TURNS, error: null }
      }))
    })),
    // `.update().eq()` is awaited directly by the plain marks (empty
    // transcript, failure bookkeeping, final persist) AND continues into
    // `.is().eq().select()` for the optimistic claim, the returned object is
    // both thenable and chainable, like the real PostgrestFilterBuilder.
    update: vi.fn((values: Record<string, unknown>) => ({
      eq: vi.fn(() => ({
        is: vi.fn(() => ({
          eq: vi.fn(() => ({
            select: vi.fn(async () => {
              updates.push(values);
              return overrides.claim ?? { data: [{ id: TID }], error: null };
            })
          }))
        })),
        then: (
          resolve: (v: DbResult) => unknown,
          reject: (e: unknown) => unknown
        ) => {
          updates.push(values);
          return Promise.resolve(overrides.onUpdate?.(values) ?? { data: null, error: null }).then(
            resolve,
            reject
          );
        }
      }))
    }))
  }));
  return { db: { from } as never, from, updates };
}

const GOOD_JSON = JSON.stringify({
  summary: "Caller asked about same-day plumbing repairs and booked an afternoon slot.",
  sentiment: "positive"
});

function generateOk(text = GOOD_JSON) {
  return vi
    .fn()
    .mockResolvedValue({ text, usage: { promptTokens: 100, outputTokens: 40 } }) as never;
}

const meterMock = vi.fn().mockResolvedValue(undefined) as never;

describe("callSummariesAllowedForTier", () => {
  it("gates on standard/enterprise", () => {
    expect(callSummariesAllowedForTier("standard")).toBe(true);
    expect(callSummariesAllowedForTier("enterprise")).toBe(true);
    expect(callSummariesAllowedForTier("starter")).toBe(false);
    expect(callSummariesAllowedForTier(null)).toBe(false);
    expect(callSummariesAllowedForTier(undefined)).toBe(false);
  });
});

describe("clampTranscriptText", () => {
  it("passes short text through untouched", () => {
    expect(clampTranscriptText("short call")).toBe("short call");
  });

  it("elides the middle of an over-budget transcript", () => {
    const text = "a".repeat(CALL_SUMMARY_MAX_TRANSCRIPT_CHARS + 100);
    const clamped = clampTranscriptText(text);
    expect(clamped).toContain("[... middle of call omitted ...]");
    expect(clamped.length).toBeLessThan(text.length);
  });

  it("honors a custom max", () => {
    const clamped = clampTranscriptText("0123456789", 6);
    expect(clamped).toBe("01\n[... middle of call omitted ...]\n6789");
  });
});

describe("parseCallSummaryJson", () => {
  it("parses clean JSON", () => {
    expect(parseCallSummaryJson(GOOD_JSON)).toEqual({
      summary: "Caller asked about same-day plumbing repairs and booked an afternoon slot.",
      sentiment: "positive"
    });
  });

  it("strips code fences and surrounding prose", () => {
    const fenced = "```json\n" + GOOD_JSON + "\n```";
    expect(parseCallSummaryJson(fenced)?.sentiment).toBe("positive");
  });

  it("returns null when no JSON object is present", () => {
    expect(parseCallSummaryJson("no braces here")).toBeNull();
  });

  it("returns null on unparseable JSON", () => {
    expect(parseCallSummaryJson("{not json}")).toBeNull();
  });

  it("returns null when summary is missing, non-string, or empty", () => {
    expect(parseCallSummaryJson(JSON.stringify({ sentiment: "positive" }))).toBeNull();
    expect(parseCallSummaryJson(JSON.stringify({ summary: 42 }))).toBeNull();
    expect(parseCallSummaryJson(JSON.stringify({ summary: "   " }))).toBeNull();
  });

  it("nulls an unknown sentiment and caps the summary length", () => {
    const parsed = parseCallSummaryJson(
      JSON.stringify({ summary: "x".repeat(CALL_SUMMARY_MAX_CHARS + 50), sentiment: "ecstatic" })
    );
    expect(parsed?.sentiment).toBeNull();
    expect(parsed?.summary).toHaveLength(CALL_SUMMARY_MAX_CHARS);
  });
});

describe("summarizeCallTranscript", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("GOOGLE_API_KEY", "google-key");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("GEMINI_CALL_SUMMARY_MODEL", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("fails on a transcript lookup error", async () => {
    const { db } = makeDb({ row: { data: null, error: { message: "db down" } } });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate: generateOk(),
      meter: meterMock
    });
    expect(result).toEqual({ ok: false, reason: "db_failed", detail: "db down" });
  });

  it("skips a missing transcript", async () => {
    const { db } = makeDb({ row: { data: null, error: null } });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate: generateOk(),
      meter: meterMock
    });
    expect(result).toEqual({ ok: false, reason: "not_found" });
  });

  it("skips an in-progress transcript", async () => {
    const { db } = makeDb({
      row: { data: { ...COMPLETED_ROW, status: "in_progress" }, error: null }
    });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate: generateOk(),
      meter: meterMock
    });
    expect(result).toEqual({ ok: false, reason: "not_completed" });
  });

  it("skips an already-summarized transcript", async () => {
    const { db } = makeDb({
      row: { data: { ...COMPLETED_ROW, summarized_at: "2026-07-27T00:00:00Z" }, error: null }
    });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate: generateOk(),
      meter: meterMock
    });
    expect(result).toEqual({ ok: false, reason: "already_summarized" });
  });

  it("fails on a tier lookup error", async () => {
    const { db } = makeDb({ biz: { data: null, error: { message: "biz down" } } });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate: generateOk(),
      meter: meterMock
    });
    expect(result).toEqual({ ok: false, reason: "db_failed", detail: "biz down" });
  });

  it("skips a non-entitled tier without calling Gemini", async () => {
    const generate = generateOk();
    const { db } = makeDb({ biz: { data: { tier: "starter" }, error: null } });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate,
      meter: meterMock
    });
    expect(result).toEqual({ ok: false, reason: "tier" });
    expect(generate).not.toHaveBeenCalled();
  });

  it("fails on a turns lookup error", async () => {
    const { db } = makeDb({ turns: { data: null, error: { message: "turns down" } } });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate: generateOk(),
      meter: meterMock
    });
    expect(result).toEqual({ ok: false, reason: "db_failed", detail: "turns down" });
  });

  it("terminally marks an empty transcript (null turns payload)", async () => {
    const { db, updates } = makeDb({ turns: { data: null, error: null } });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate: generateOk(),
      meter: meterMock
    });
    expect(result).toEqual({ ok: false, reason: "empty_transcript" });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ summary_error: "empty_transcript" });
    expect(updates[0].summarized_at).toEqual(expect.any(String));
  });

  it("fails when the empty-transcript mark cannot be persisted", async () => {
    const { db } = makeDb({
      turns: { data: [], error: null },
      onUpdate: () => ({ data: null, error: { message: "mark down" } })
    });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate: generateOk(),
      meter: meterMock
    });
    expect(result).toEqual({ ok: false, reason: "db_failed", detail: "mark down" });
  });

  it("fails on a claim error and skips when the claim is lost", async () => {
    const claimErr = makeDb({ claim: { data: null, error: { message: "claim down" } } });
    expect(
      await summarizeCallTranscript(BIZ, TID, {
        client: claimErr.db,
        generate: generateOk(),
        meter: meterMock
      })
    ).toEqual({ ok: false, reason: "db_failed", detail: "claim down" });

    // Zero rows back = another dispatch won the compare-and-swap.
    const lost = makeDb({ claim: { data: [], error: null } });
    const generate = generateOk();
    expect(
      await summarizeCallTranscript(BIZ, TID, { client: lost.db, generate, meter: meterMock })
    ).toEqual({ ok: false, reason: "claimed_elsewhere" });
    expect(generate).not.toHaveBeenCalled();

    // Non-array payload is treated the same way.
    const nonArray = makeDb({ claim: { data: null, error: null } });
    expect(
      await summarizeCallTranscript(BIZ, TID, {
        client: nonArray.db,
        generate: generateOk(),
        meter: meterMock
      })
    ).toEqual({ ok: false, reason: "claimed_elsewhere" });
  });

  it("records the failure when no Gemini API key is configured", async () => {
    vi.stubEnv("GOOGLE_API_KEY", undefined);
    vi.stubEnv("GEMINI_API_KEY", undefined);
    const { db, updates } = makeDb({});
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate: generateOk(),
      meter: meterMock
    });
    expect(result).toEqual({ ok: false, reason: "no_api_key" });
    // Claim consumed the attempt; the failure mark only sets the error.
    expect(updates[0]).toEqual({ summary_attempts: 1 });
    expect(updates[1]).toEqual({ summary_error: "no_api_key" });
  });

  it("warns (but does not throw) when attempt bookkeeping fails", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "");
    const { db } = makeDb({
      onUpdate: () => ({ data: null, error: { message: "bookkeeping down" } })
    });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate: generateOk(),
      meter: meterMock
    });
    expect(result).toEqual({ ok: false, reason: "no_api_key" });
    expect(logger.warn).toHaveBeenCalledWith(
      "call-summary: attempt bookkeeping failed",
      expect.objectContaining({ error: "bookkeeping down" })
    );
  });

  it("falls back to GEMINI_API_KEY when GOOGLE_API_KEY is unset", async () => {
    vi.stubEnv("GOOGLE_API_KEY", undefined);
    vi.stubEnv("GEMINI_API_KEY", "gemini-key");
    const generate = generateOk();
    const { db } = makeDb({});
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate,
      meter: meterMock
    });
    expect(result.ok).toBe(true);
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: "gemini-key", model: CALL_SUMMARY_DEFAULT_MODEL })
    );
  });

  it("honors the GEMINI_CALL_SUMMARY_MODEL override", async () => {
    vi.stubEnv("GEMINI_CALL_SUMMARY_MODEL", "gemini-9-turbo");
    const generate = generateOk();
    const { db } = makeDb({});
    await summarizeCallTranscript(BIZ, TID, { client: db, generate, meter: meterMock });
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({ model: "gemini-9-turbo" }));
  });

  it("records a retryable failure when Gemini throws (Error and non-Error)", async () => {
    const err = makeDb({});
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: err.db,
      generate: vi.fn().mockRejectedValue(new Error("gemini_http_500:boom")) as never,
      meter: meterMock
    });
    expect(result).toEqual({ ok: false, reason: "gemini_failed", detail: "gemini_http_500:boom" });
    expect(err.updates[0]).toEqual({ summary_attempts: 1 });
    expect(err.updates[1]).toEqual({ summary_error: "gemini_http_500:boom" });
    expect(meterMock).not.toHaveBeenCalled();

    const nonError = makeDb({});
    const result2 = await summarizeCallTranscript(BIZ, TID, {
      client: nonError.db,
      generate: vi.fn().mockRejectedValue("string blowup") as never,
      meter: meterMock
    });
    expect(result2).toEqual({ ok: false, reason: "gemini_failed", detail: "string blowup" });
  });

  it("aborts the Gemini call at the deadline", async () => {
    vi.useFakeTimers();
    try {
      const { db } = makeDb({});
      const generate = vi.fn(
        async (params: { signal?: AbortSignal }) => {
          expect(params.signal?.aborted).toBe(false);
          vi.advanceTimersByTime(CALL_SUMMARY_GEMINI_TIMEOUT_MS + 1);
          expect(params.signal?.aborted).toBe(true);
          throw new Error("gemini_aborted");
        }
      ) as never;
      const result = await summarizeCallTranscript(BIZ, TID, {
        client: db,
        generate,
        meter: meterMock
      });
      expect(result).toEqual({ ok: false, reason: "gemini_failed", detail: "gemini_aborted" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("meters billed-but-empty Gemini replies before recording the failure", async () => {
    const { db, updates } = makeDb({});
    const usage = { promptTokens: 900, outputTokens: 300 };
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate: vi.fn().mockRejectedValue(new GeminiEmptyError(usage)) as never,
      meter: meterMock
    });
    expect(result).toEqual({ ok: false, reason: "gemini_failed", detail: "gemini_empty" });
    expect(meterMock).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        surface: "call_summary",
        usage,
        outputChars: 0
      })
    );
    expect(updates[1]).toEqual({ summary_error: "gemini_empty" });
  });

  it("records a retryable bad_json failure after metering", async () => {
    const { db, updates } = makeDb({});
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate: generateOk("total nonsense"),
      meter: meterMock
    });
    expect(result).toEqual({ ok: false, reason: "bad_json" });
    expect(meterMock).toHaveBeenCalledTimes(1);
    expect(updates[1]).toEqual({ summary_error: "bad_json" });
  });

  it("keeps the row retryable when the final persist fails", async () => {
    const { db, updates } = makeDb({
      onUpdate: (values) =>
        "summary" in values
          ? { data: null, error: { message: "persist down" } }
          : { data: null, error: null }
    });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate: generateOk(),
      meter: meterMock
    });
    expect(result).toEqual({ ok: false, reason: "db_failed", detail: "persist down" });
    expect(updates[2]).toEqual({ summary_error: "persist:persist down" });
  });

  // Aug 3 2026: a summary read "two turnkey RENTAL properties he owns" from a
  // caller who said "we're living in the bigger house right now". The owner
  // reads the summary rather than the transcript, so the invented adjective is
  // the version she acts on. "No speculation beyond the transcript" was
  // already in the prompt and did not cover it.
  describe("system instruction", () => {
    async function systemInstruction(): Promise<string> {
      const generate = generateOk();
      const { db } = makeDb({});
      await summarizeCallTranscript(BIZ, TID, { client: db, generate, meter: meterMock });
      // generateOk() is cast `as never` for the injected-dep signature, so
      // reach the spy's recorded args through an explicit cast.
      const spy = generate as unknown as { mock: { calls: Array<[{ systemInstruction?: string }]> } };
      return spy.mock.calls[0]?.[0]?.systemInstruction ?? "";
    }

    it("requires every descriptor to be traceable to the caller's words", async () => {
      const text = await systemInstruction();
      expect(text).toContain("traceable to something the caller actually said");
      expect(text).toContain("Do not add attributes nobody stated");
      // The exact word that went wrong, plus its neighbours.
      expect(text).toContain("rental");
    });

    it("tells it to follow a later statement that contradicts an earlier one", async () => {
      // The caller said "selling" first and "we're living in it" later.
      expect(await systemInstruction()).toContain("follow the later one");
    });

    it("carries the shared no-em-dash line, which it was missing entirely", async () => {
      const text = await systemInstruction();
      expect(text).toContain(NO_EM_DASH_PROMPT_LINE);
      // And the instruction itself must not contain one.
      expect(text).not.toContain("—");
    });
  });

  it("does not summarize partner staff as a missed warm handoff", async () => {
    const generate = generateOk(
      JSON.stringify({
        summary: "New lead, the team missed the warm handoff.",
        sentiment: "neutral"
      })
    );
    const { db, updates } = makeDb({
      turns: {
        data: [
          { role: "caller", content: "I'm with clever." },
          { role: "assistant", content: "Thanks for calling." }
        ],
        error: null
      }
    });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate,
      meter: meterMock
    });
    expect(result.ok).toBe(true); // pragma: allowlist secret
    if (result.ok) {
      expect(result.summary).toBe(
        "Partner staff called. This was not a new lead and not a missed warm handoff."
      );
    }
    expect(updates[1]).toMatchObject({
      summary: "Partner staff called. This was not a new lead and not a missed warm handoff."
    });
    const spy = generate as unknown as { mock: { calls: Array<[{ systemInstruction?: string }]> } };
    expect(spy.mock.calls[0]?.[0]?.systemInstruction ?? "").toContain("partner staff");
  });

  it("persists summary + sentiment and meters the spend on success", async () => {
    const generate = generateOk();
    const { db, updates } = makeDb({});
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate,
      meter: meterMock
    });
    expect(result).toEqual({
      ok: true,
      summary: "Caller asked about same-day plumbing repairs and booked an afternoon slot.",
      sentiment: "positive",
      turnCount: 2
    });
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({
        responseMimeType: "application/json",
        thinkingLevel: "low",
        signal: expect.any(AbortSignal),
        userText: expect.stringContaining("Caller: Hi, do you do same-day plumbing repairs?")
      })
    );
    expect(meterMock).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        model: CALL_SUMMARY_DEFAULT_MODEL,
        surface: "call_summary",
        usage: { promptTokens: 100, outputTokens: 40 },
        outputChars: GOOD_JSON.length
      })
    );
    expect(updates[0]).toEqual({ summary_attempts: 1 });
    expect(updates[1]).toMatchObject({
      summary: "Caller asked about same-day plumbing repairs and booked an afternoon slot.",
      sentiment: "positive",
      summary_error: null
    });
    expect(updates[1].summarized_at).toEqual(expect.any(String));
  });

  it("uses the default client / generate / meter dependencies", async () => {
    const { db } = makeDb({});
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    vi.mocked(geminiGenerateTextDetailed).mockResolvedValue({
      text: GOOD_JSON,
      usage: { promptTokens: 10, outputTokens: 5 }
    });
    const result = await summarizeCallTranscript(BIZ, TID);
    expect(result.ok).toBe(true);
    expect(createSupabaseServiceClient).toHaveBeenCalled();
    expect(geminiGenerateTextDetailed).toHaveBeenCalled();
    expect(meterGeminiSpendForBusiness).toHaveBeenCalled();
  });

  it("summarizes a warm call as two people and still returns ok", async () => {
    const generate = generateOk();
    const { db } = makeDb({
      row: {
        data: { ...COMPLETED_ROW, call_control_id: "cc-warm-1" },
        error: null
      },
      session: {
        data: {
          context: {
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
              }
            }
          }
        },
        error: null
      }
    });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate,
      meter: meterMock
    });
    expect(result.ok).toBe(true);
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({ systemInstruction: WARM_CALL_SUMMARY_INSTRUCTION })
    );
  });

  it("summarizes a claim call as the partner's claim line, not the lead calling", async () => {
    const generate = generateOk();
    const { db } = makeDb({
      row: {
        data: { ...COMPLETED_ROW, call_control_id: "cc-claim-1" },
        error: null
      },
      session: {
        data: {
          context: {
            ai_takeover: {
              ivr_gate: { digit: "1", fallbackMs: 30000 },
              brief_sms_contains: "HomeLight Referral",
              context_note: "Call me to claim referral. Press 1 to accept."
            }
          }
        },
        error: null
      }
    });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate,
      meter: meterMock
    });
    expect(result.ok).toBe(true);
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({
        systemInstruction: expect.stringContaining(
          "transfer partner's automated claim line"
        )
      })
    );
    const spy = generate as unknown as { mock: { calls: Array<[{ systemInstruction?: string }]> } };
    const instruction = spy.mock.calls[0]?.[0]?.systemInstruction ?? "";
    expect(instruction).toContain("the partner's claim system, not the lead");
    expect(instruction).toContain("Do not describe the lead as the caller");
  });

  it("falls back to the default instruction when the claim session has no context", async () => {
    const generate = generateOk();
    const { db } = makeDb({
      row: {
        data: { ...COMPLETED_ROW, call_control_id: "cc-null-context-1" },
        error: null
      },
      session: {
        data: { context: null },
        error: null
      }
    });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate,
      meter: meterMock
    });
    expect(result.ok).toBe(true);
    const spy = generate as unknown as { mock: { calls: Array<[{ systemInstruction?: string }]> } };
    const instruction = spy.mock.calls[0]?.[0]?.systemInstruction ?? "";
    expect(instruction).not.toContain("transfer partner's automated claim line");
    expect(instruction).toContain("traceable to something the caller actually said");
  });

  it("uses the default instruction for an ordinary call with no claim signals", async () => {
    const generate = generateOk();
    const { db } = makeDb({
      row: {
        data: { ...COMPLETED_ROW, call_control_id: "cc-plain-1" },
        error: null
      },
      session: {
        data: {
          context: {
            ai_takeover: {
              brief_sms_contains: "HomeLight Referral",
              context_note: "Live transfer from HomeLight."
            }
          }
        },
        error: null
      }
    });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate,
      meter: meterMock
    });
    expect(result.ok).toBe(true);
    const spy = generate as unknown as { mock: { calls: Array<[{ systemInstruction?: string }]> } };
    const instruction = spy.mock.calls[0]?.[0]?.systemInstruction ?? "";
    expect(instruction).not.toContain("the partner's claim system, not the lead");
    expect(instruction).toContain("traceable to something the caller actually said");
  });

  it("uses the claim instruction for a briefed claim with a routing label and no gate", async () => {
    // The note-only path still counts as a claim call when the takeover
    // carries the partner's routing label: the label is what separates a
    // partner claim line from a real lead naming a claim.
    const generate = generateOk();
    const { db } = makeDb({
      row: {
        data: { ...COMPLETED_ROW, call_control_id: "cc-note-label-1" },
        error: null
      },
      session: {
        data: {
          context: {
            ai_takeover: {
              brief_sms_contains: "HomeLight Referral",
              context_note: "HomeLight claim call for Joseph K."
            }
          }
        },
        error: null
      }
    });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate,
      meter: meterMock
    });
    expect(result.ok).toBe(true);
    const spy = generate as unknown as { mock: { calls: Array<[{ systemInstruction?: string }]> } };
    const instruction = spy.mock.calls[0]?.[0]?.systemInstruction ?? "";
    expect(instruction).toContain("the partner's claim system, not the lead");
  });

  it("uses the default instruction when the gate was armed but lead fields were captured", async () => {
    // The HomeLight live-transfer path arms the same gate: the AI presses 1
    // on the partner prompt, then the partner connects the seller and the AI
    // talks to them. Captured fields mean a seller spoke, so the summary
    // uses the normal instruction, not the partner-claim one.
    const generate = generateOk();
    const { db } = makeDb({
      row: {
        data: { ...COMPLETED_ROW, call_control_id: "cc-claim-captured-1" },
        error: null
      },
      session: {
        data: {
          context: {
            ai_takeover: {
              ivr_gate: { digit: "1", fallbackMs: 30000 },
              brief_sms_contains: "HomeLight Referral",
              context_note: "Call me to claim referral. Press 1 to accept.",
              captured: { name: "Joseph K", address: "123 Main St, Phoenix, AZ 85004" }
            }
          }
        },
        error: null
      }
    });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate,
      meter: meterMock
    });
    expect(result.ok).toBe(true);
    const spy = generate as unknown as { mock: { calls: Array<[{ systemInstruction?: string }]> } };
    const instruction = spy.mock.calls[0]?.[0]?.systemInstruction ?? "";
    expect(instruction).not.toContain("transfer partner's automated claim line");
    expect(instruction).toContain("traceable to something the caller actually said");
  });

  it("uses the claim instruction when the gate was armed and nothing was captured", async () => {
    // Dec 1: press accepted, seller never spoke, nothing from capture_lead,
    // so the bridge persisted no captured fields on the session.
    const generate = generateOk();
    const { db } = makeDb({
      row: {
        data: { ...COMPLETED_ROW, call_control_id: "cc-claim-nothing-1" },
        error: null
      },
      session: {
        data: {
          context: {
            ai_takeover: {
              ivr_gate: { digit: "1", fallbackMs: 30000 },
              brief_sms_contains: "HomeLight Referral",
              context_note: "Call me to claim referral. Press 1 to accept.",
              captured: {}
            }
          }
        },
        error: null
      }
    });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate,
      meter: meterMock
    });
    expect(result.ok).toBe(true);
    const spy = generate as unknown as { mock: { calls: Array<[{ systemInstruction?: string }]> } };
    const instruction = spy.mock.calls[0]?.[0]?.systemInstruction ?? "";
    expect(instruction).toContain("the partner's claim system, not the lead");
  });

  it("uses the claim instruction when the session carries no captured value", async () => {
    // A null captured value is no captured lead: the bridge only persists
    // the key when capture_lead accumulated something.
    const generate = generateOk();
    const { db } = makeDb({
      row: {
        data: { ...COMPLETED_ROW, call_control_id: "cc-claim-null-captured-1" },
        error: null
      },
      session: {
        data: {
          context: {
            ai_takeover: {
              ivr_gate: { digit: "1", fallbackMs: 30000 },
              brief_sms_contains: "HomeLight Referral",
              context_note: "Call me to claim referral. Press 1 to accept.",
              captured: null
            }
          }
        },
        error: null
      }
    });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate,
      meter: meterMock
    });
    expect(result.ok).toBe(true);
    const spy = generate as unknown as { mock: { calls: Array<[{ systemInstruction?: string }]> } };
    const instruction = spy.mock.calls[0]?.[0]?.systemInstruction ?? "";
    expect(instruction).toContain("the partner's claim system, not the lead");
  });

  it("uses the claim instruction when the captured fields are all blank", async () => {
    // Blank or non-string captured values are not captured lead fields.
    const generate = generateOk();
    const { db } = makeDb({
      row: {
        data: { ...COMPLETED_ROW, call_control_id: "cc-claim-blank-captured-1" },
        error: null
      },
      session: {
        data: {
          context: {
            ai_takeover: {
              ivr_gate: { digit: "1", fallbackMs: 30000 },
              brief_sms_contains: "HomeLight Referral",
              context_note: "Call me to claim referral. Press 1 to accept.",
              captured: { name: "   ", notes: 42 }
            }
          }
        },
        error: null
      }
    });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate,
      meter: meterMock
    });
    expect(result.ok).toBe(true);
    const spy = generate as unknown as { mock: { calls: Array<[{ systemInstruction?: string }]> } };
    const instruction = spy.mock.calls[0]?.[0]?.systemInstruction ?? "";
    expect(instruction).toContain("the partner's claim system, not the lead");
  });

  it("uses the default instruction for an insurance-claim note with no gate and no routing label", async () => {
    // NCPO probed it: a real lead calling to file a roof damage insurance
    // claim must not get the partner claim-call summary. The note alone,
    // with no ivr gate and no partner routing label, is not a claim call.
    const generate = generateOk();
    const { db } = makeDb({
      row: {
        data: { ...COMPLETED_ROW, call_control_id: "cc-insurance-note-1" },
        error: null
      },
      session: {
        data: {
          context: {
            ai_takeover: {
              context_note: "Caller wants to file a roof damage insurance claim."
            }
          }
        },
        error: null
      }
    });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate,
      meter: meterMock
    });
    expect(result.ok).toBe(true);
    const spy = generate as unknown as { mock: { calls: Array<[{ systemInstruction?: string }]> } };
    const instruction = spy.mock.calls[0]?.[0]?.systemInstruction ?? "";
    expect(instruction).not.toContain("the partner's claim system, not the lead");
    expect(instruction).toContain("traceable to something the caller actually said");
  });
});

// Dec 3 2026: outbound call cfdc1b0e to Deannda Martinez reached her
// answering machine, and her greeting ("She left me a message. I'll call
// you right back. Beep.") was stored as a Client turn, so the dashboard
// summary said she called back. The bridge stores every far-end turn as
// role caller, so the summarizer must label the far-end by what it is:
// a voicemail greeting, a call screener, or the lead.
describe("formatCallSummaryTranscript", () => {
  const DEANNDA_GREETING = "She left me a message. I'll call you right back. Beep.";

  it("labels every far-end turn 'Voicemail greeting' when AMD said machine", () => {
    const text = formatCallSummaryTranscript(
      [
        { role: "assistant", content: "Hi, this is Example Realty calling for Pat." },
        { role: "caller", content: DEANNDA_GREETING }
      ],
      { mailbox: true }
    );
    expect(text).toContain(`Voicemail greeting: ${DEANNDA_GREETING}`);
    expect(text).not.toContain(`Caller: ${DEANNDA_GREETING}`);
    expect(text).toContain("Assistant: Hi, this is Example Realty calling for Pat.");
  });

  it("labels a carrier greeting 'Voicemail greeting' from its machine phrasing alone", () => {
    const text = formatCallSummaryTranscript(
      [
        { role: "assistant", content: "Hi, this is Example Realty calling for Pat." },
        { role: "caller", content: "Your call is important to us, please hold." }
      ],
      { mailbox: false }
    );
    expect(text).toContain("Voicemail greeting: Your call is important to us, please hold.");
    expect(text).not.toContain("Caller: Your call is important");
  });

  it("labels the Deannda greeting 'Voicemail greeting' even without the word Beep", () => {
    // Follow-up pin (Dec 3 12:59 PM): the live line is "She left me a
    // message. I'll call you right back" with no Beep, and neither that
    // sentence nor "Beep" is a machine phrase, so the label comes from the
    // call-level mailbox flag alone, never from the words.
    const text = formatCallSummaryTranscript(
      [
        { role: "assistant", content: "Hi, this is Example Realty calling for Pat." },
        { role: "caller", content: "She left me a message. I'll call you right back" }
      ],
      { mailbox: true }
    );
    expect(text).toContain("Voicemail greeting: She left me a message. I'll call you right back");
    expect(text).not.toContain("Caller: She left me a message");
  });

  it("keeps an outbound live person as 'Caller'", () => {
    const text = formatCallSummaryTranscript(
      [
        { role: "assistant", content: "Hi, this is Example Realty calling for Pat." },
        { role: "caller", content: "Hi, this is Pat, I want to sell my house." }
      ],
      { mailbox: false }
    );
    expect(text).toContain("Caller: Hi, this is Pat, I want to sell my house.");
    expect(text).not.toContain("Voicemail greeting:");
    expect(text).not.toContain("Call screener:");
  });

  it("keeps a live person whose line contains 'message' as 'Caller'", () => {
    // "message" alone is not a machine phrase: only "leave a message",
    // "record your message", and the rest of MACHINE_PHRASES count.
    const text = formatCallSummaryTranscript(
      [
        { role: "assistant", content: "Hi, this is Example Realty calling for Pat." },
        { role: "caller", content: "Can you text me a message with the address?" }
      ],
      { mailbox: false }
    );
    expect(text).toContain("Caller: Can you text me a message with the address?");
    expect(text).not.toContain("Voicemail greeting:");
  });

  it("labels a screener prompt 'Call screener' and the person after it 'Caller'", () => {
    const text = formatCallSummaryTranscript(
      [
        { role: "assistant", content: "Hi, this is Example Realty calling for Pat." },
        {
          role: "caller",
          content: "This is a screening service. Please state your name and why you're calling."
        },
        { role: "caller", content: "Hi, this is Pat, I want to sell my house." }
      ],
      { mailbox: false }
    );
    expect(text).toContain(
      "Call screener: This is a screening service. Please state your name and why you're calling."
    );
    expect(text).toContain("Caller: Hi, this is Pat, I want to sell my house.");
    expect(text).not.toContain("Voicemail greeting:");
  });

  it("labels a machine phrase 'Voicemail greeting' even when a person speaks later", () => {
    const text = formatCallSummaryTranscript(
      [
        { role: "assistant", content: "Hi, this is Example Realty calling for Pat." },
        { role: "caller", content: "Please leave a message after the tone." },
        { role: "caller", content: "Hi, this is Pat, I want to sell my house." }
      ],
      { mailbox: false }
    );
    expect(text).toContain("Voicemail greeting: Please leave a message after the tone.");
    expect(text).toContain("Caller: Hi, this is Pat, I want to sell my house.");
  });
});

describe("greeting and screener labeling in summarizeCallTranscript", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("GOOGLE_API_KEY", "google-key");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("GEMINI_CALL_SUMMARY_MODEL", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function runSummary(opts: { row?: DbResult; turns?: DbResult }) {
    const generate = generateOk();
    const { db } = makeDb(opts);
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate,
      meter: meterMock
    });
    const spy = generate as unknown as {
      mock: { calls: Array<[{ systemInstruction?: string; userText?: string }]> };
    };
    return {
      result,
      systemInstruction: spy.mock.calls[0]?.[0]?.systemInstruction ?? "",
      userText: spy.mock.calls[0]?.[0]?.userText ?? ""
    };
  }

  it("Deannda greeting: labels the greeting and never frames the lead as calling back", async () => {
    const { result, systemInstruction, userText } = await runSummary({
      row: {
        data: {
          ...COMPLETED_ROW,
          direction: "outbound",
          answering_machine_result: "machine",
          voicemail_left: true
        },
        error: null
      },
      turns: {
        data: [
          { role: "assistant", content: "Hi, this is Example Realty calling for Pat." },
          {
            role: "caller",
            content: "She left me a message. I'll call you right back. Beep."
          }
        ],
        error: null
      }
    });
    expect(result.ok).toBe(true);
    expect(userText).toContain(
      "Voicemail greeting: She left me a message. I'll call you right back. Beep."
    );
    expect(userText).not.toContain("Caller: She left me a message");
    expect(systemInstruction).toContain("machine audio");
    expect(systemInstruction).toContain("Never describe the lead as calling back");
    expect(systemInstruction).toContain("placed to a lead");
  });

  it("outbound mailbox without Beep: greeting labeled and the prompt says the business placed a call that reached a mailbox", async () => {
    // Follow-up pin (Dec 3 12:59 PM): the exact live line, no Beep, then
    // the assistant voicemail. The prompt must say the business placed a
    // call that reached a mailbox, and must never describe the lead as
    // calling back.
    const { result, systemInstruction, userText } = await runSummary({
      row: {
        data: {
          ...COMPLETED_ROW,
          direction: "outbound",
          answering_machine_result: "machine",
          voicemail_left: true
        },
        error: null
      },
      turns: {
        data: [
          { role: "assistant", content: "Hi, this is Example Realty calling for Pat." },
          { role: "caller", content: "She left me a message. I'll call you right back" },
          {
            role: "assistant",
            content: "[Voicemail] Hi Pat, Example Realty calling back. Call us at 602-555-0100."
          }
        ],
        error: null
      }
    });
    expect(result.ok).toBe(true);
    expect(userText).toContain(
      "Voicemail greeting: She left me a message. I'll call you right back"
    );
    expect(userText).not.toContain("Caller: She left me a message");
    expect(systemInstruction).toContain("placed to a lead");
    expect(systemInstruction).toContain("reached a mailbox");
    expect(systemInstruction).toContain("machine audio");
    expect(systemInstruction).toContain("Never describe the lead as calling back");
  });

  // Persist guard (Dec 3 12:59 PM): even with the mailbox prompt, the
  // model can still land the bad sentence, so a summary claiming the lead
  // called back must never be written to voice_call_transcripts.summary
  // on an outbound mailbox call. The guard is narrow: outbound mailbox
  // calls only, and only the "called back" wording trips it.
  async function runSummaryWithUpdates(opts: {
    row?: DbResult;
    turns?: DbResult;
    modelText?: string;
  }) {
    const generate = generateOk(opts.modelText ?? GOOD_JSON);
    const { db, updates } = makeDb({ row: opts.row, turns: opts.turns });
    const result = await summarizeCallTranscript(BIZ, TID, {
      client: db,
      generate,
      meter: meterMock
    });
    // Narrow the CallSummaryResult union so the tests can read
    // result.summary: a failed run throws here instead of persisting.
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected summarizeCallTranscript to succeed");
    const persisted = updates.filter(
      (u) => typeof u.summary === "string"
    ) as Array<{ summary: string; sentiment: unknown }>;
    const spy = generate as unknown as {
      mock: { calls: Array<[{ systemInstruction?: string; userText?: string }]> };
    };
    return {
      result,
      persisted,
      systemInstruction: spy.mock.calls[0]?.[0]?.systemInstruction ?? "",
      userText: spy.mock.calls[0]?.[0]?.userText ?? ""
    };
  }

  const OUTBOUND_MAILBOX_ROW = {
    data: {
      ...COMPLETED_ROW,
      direction: "outbound",
      answering_machine_result: "machine",
      voicemail_left: true
    },
    error: null
  };

  const OUTBOUND_MAILBOX_TURNS = {
    data: [
      { role: "assistant", content: "Hi, this is Example Realty calling for Pat." },
      { role: "caller", content: "She left me a message. I'll call you right back" },
      {
        role: "assistant",
        content: "[Voicemail] Hi Pat, Example Realty calling back. Call us at 602-555-0100."
      }
    ],
    error: null
  };

  it("never writes a 'called back' summary to the row on an outbound mailbox call", async () => {
    const badJson = JSON.stringify({
      summary:
        "Pat called back after receiving a voicemail message, and the call was disconnected or ended immediately.",
      sentiment: "neutral"
    });
    const { result, persisted } = await runSummaryWithUpdates({
      modelText: badJson,
      row: OUTBOUND_MAILBOX_ROW,
      turns: OUTBOUND_MAILBOX_TURNS
    });
    expect(result.ok).toBe(true);
    expect(persisted).toHaveLength(1);
    expect(persisted[0].summary).not.toContain("called back");
    expect(persisted[0].summary).not.toContain("disconnected");
    expect(persisted[0].summary).toContain("reached voicemail");
    expect(result.summary).toBe(persisted[0].summary);
  });

  it("persists a good summary unchanged on an outbound mailbox call", async () => {
    const goodJson = JSON.stringify({
      summary: "The office called Pat and reached voicemail, then left a message.",
      sentiment: "neutral"
    });
    const { result, persisted } = await runSummaryWithUpdates({
      modelText: goodJson,
      row: OUTBOUND_MAILBOX_ROW,
      turns: OUTBOUND_MAILBOX_TURNS
    });
    expect(result.ok).toBe(true);
    expect(persisted).toHaveLength(1);
    expect(persisted[0].summary).toBe(
      "The office called Pat and reached voicemail, then left a message."
    );
    expect(result.summary).toBe(persisted[0].summary);
  });

  it("leaves a live outbound call's summary unchanged even when it says 'called back'", async () => {
    // The guard is scoped to outbound mailbox calls only. A live outbound
    // talk is never rewritten, even if the model words it oddly.
    const badJson = JSON.stringify({
      summary: "Pat called back to confirm the appointment time.",
      sentiment: "positive"
    });
    const { result, persisted } = await runSummaryWithUpdates({
      modelText: badJson,
      row: {
        data: { ...COMPLETED_ROW, direction: "outbound" },
        error: null
      },
      turns: {
        data: [
          { role: "assistant", content: "Hi, this is Example Realty calling for Pat." },
          { role: "caller", content: "Hi, this is Pat, I want to sell my house." }
        ],
        error: null
      }
    });
    expect(result.ok).toBe(true);
    expect(persisted).toHaveLength(1);
    expect(persisted[0].summary).toBe("Pat called back to confirm the appointment time.");
    expect(result.summary).toBe(persisted[0].summary);
  });

  // Follow-up #2 pins (Dec 3 3:00 PM): the mailbox flag is too wide when
  // a machine phrase and a real person share one transcript, and the
  // callback-claim regex rewrites truthful business follow-ups.
  // Pin 1: a machine phrase turn plus a later real person is a live talk,
  // not a mailbox: no mailbox addendum in the prompt, and a model summary
  // saying Pat called back is written exactly as-is.
  it("mixed live talk: machine phrase then a real person is not a mailbox", async () => {
    const { result, persisted, systemInstruction, userText } = await runSummaryWithUpdates({
      modelText: JSON.stringify({
        summary: "Pat called back to confirm the appointment time.",
        sentiment: "positive"
      }),
      row: {
        data: { ...COMPLETED_ROW, direction: "outbound" },
        error: null
      },
      turns: {
        data: [
          { role: "assistant", content: "Hi, this is Example Realty calling for Pat." },
          { role: "caller", content: "Please leave a message after the tone." },
          { role: "caller", content: "Hi, this is Pat, I want to sell my house." }
        ],
        error: null
      }
    });
    expect(result.ok).toBe(true);
    expect(persisted).toHaveLength(1);
    expect(persisted[0].summary).toBe("Pat called back to confirm the appointment time.");
    expect(result.summary).toBe(persisted[0].summary);
    expect(systemInstruction).not.toContain("machine audio");
    expect(systemInstruction).not.toContain("Never describe the lead as calling back");
    // The per-turn formatter is unchanged: the machine phrase still reads
    // "Voicemail greeting" even though a person speaks later.
    expect(userText).toContain("Voicemail greeting: Please leave a message after the tone.");
    expect(userText).toContain("Caller: Hi, this is Pat, I want to sell my house.");
  });

  // Pin 1, carrier case: a machine phrase with no later person still
  // counts as a mailbox, even when AMD is missing.
  it("carrier greeting with no later person still counts as a mailbox", async () => {
    const { result, persisted, systemInstruction } = await runSummaryWithUpdates({
      modelText: JSON.stringify({
        summary: "Pat called back after receiving a voicemail message.",
        sentiment: "neutral"
      }),
      row: {
        data: { ...COMPLETED_ROW, direction: "outbound" },
        error: null
      },
      turns: {
        data: [
          { role: "assistant", content: "Hi, this is Example Realty calling for Pat." },
          { role: "caller", content: "Please leave a message after the tone." }
        ],
        error: null
      }
    });
    expect(result.ok).toBe(true);
    expect(persisted).toHaveLength(1);
    expect(persisted[0].summary).toContain("reached voicemail");
    expect(persisted[0].summary).not.toContain("called back");
    expect(systemInstruction).toContain("machine audio");
    expect(systemInstruction).toContain("Never describe the lead as calling back");
  });

  // Pin 2: bare "calling back" no longer trips the guard, so a truthful
  // business follow-up is persisted unchanged on a real mailbox call.
  it("persists a truthful business follow-up unchanged: 'would be calling back'", async () => {
    const { result, persisted } = await runSummaryWithUpdates({
      modelText: JSON.stringify({
        summary: "The office called Pat, left a voicemail, and said they would be calling back.",
        sentiment: "neutral"
      }),
      row: OUTBOUND_MAILBOX_ROW,
      turns: OUTBOUND_MAILBOX_TURNS
    });
    expect(result.ok).toBe(true);
    expect(persisted).toHaveLength(1);
    expect(persisted[0].summary).toBe(
      "The office called Pat, left a voicemail, and said they would be calling back."
    );
    expect(result.summary).toBe(persisted[0].summary);
  });

  it("persists a call-back request unchanged: 'asked Pat to call back'", async () => {
    const { result, persisted } = await runSummaryWithUpdates({
      modelText: JSON.stringify({
        summary: "The assistant asked Pat to call back.",
        sentiment: "neutral"
      }),
      row: OUTBOUND_MAILBOX_ROW,
      turns: OUTBOUND_MAILBOX_TURNS
    });
    expect(result.ok).toBe(true);
    expect(persisted).toHaveLength(1);
    expect(persisted[0].summary).toBe("The assistant asked Pat to call back.");
    expect(result.summary).toBe(persisted[0].summary);
  });

  // Pin 2, still catching: the bad lead-as-caller claims keep tripping the
  // guard on a real mailbox call.
  for (const badSummary of [
    "She called back to confirm the appointment time.",
    "He called us back after the voicemail.",
    "They returned the call after the voicemail.",
    "Pat calls back every morning to check in."
  ]) {
    it(`still rewrites a lead-as-caller claim: ${badSummary}`, async () => {
      const { result, persisted } = await runSummaryWithUpdates({
        modelText: JSON.stringify({ summary: badSummary, sentiment: "neutral" }),
        row: OUTBOUND_MAILBOX_ROW,
        turns: OUTBOUND_MAILBOX_TURNS
      });
      expect(result.ok).toBe(true);
      expect(persisted).toHaveLength(1);
      expect(persisted[0].summary).toContain("reached voicemail");
      expect(persisted[0].summary).not.toContain("called back");
      expect(persisted[0].summary).not.toContain("calls back");
      expect(persisted[0].summary).not.toContain("returned the call");
      expect(result.summary).toBe(persisted[0].summary);
    });
  }

  // Lupe follow-up on the tightener (Dec 3 3:15 PM, thread a8wC): when
  // AMD says machine but a person spoke after the recording, the labels
  // and the prompt must agree. The formatter gets isMailbox, not the raw
  // AMD flag, so the person's real words are labeled "Caller", never
  // "Voicemail greeting" with no mailbox prompt to explain the label.
  // The machine-phrase turn still reads "Voicemail greeting".
  it("AMD machine plus a later person: person is 'Caller', machine phrase stays 'Voicemail greeting'", async () => {
    const { result, persisted, systemInstruction, userText } = await runSummaryWithUpdates({
      modelText: JSON.stringify({
        summary: "Pat called back to confirm the appointment time.",
        sentiment: "positive"
      }),
      row: {
        data: {
          ...COMPLETED_ROW,
          direction: "outbound",
          answering_machine_result: "machine",
          voicemail_left: true
        },
        error: null
      },
      turns: {
        data: [
          { role: "assistant", content: "Hi, this is Example Realty calling for Pat." },
          { role: "caller", content: "Please leave a message after the tone." },
          { role: "caller", content: "Hi, this is Pat, I want to sell my house." }
        ],
        error: null
      }
    });
    expect(result.ok).toBe(true);
    expect(persisted).toHaveLength(1);
    expect(persisted[0].summary).toBe("Pat called back to confirm the appointment time.");
    expect(result.summary).toBe(persisted[0].summary);
    expect(systemInstruction).not.toContain("machine audio");
    expect(systemInstruction).not.toContain("Never describe the lead as calling back");
    expect(userText).toContain("Voicemail greeting: Please leave a message after the tone.");
    expect(userText).toContain("Caller: Hi, this is Pat, I want to sell my house.");
    expect(userText).not.toContain("Voicemail greeting: Hi, this is Pat");
  });

  // Bugbot follow-up on the tightener (Dec 3 3:20 PM, thread bBJ4): a
  // mailbox greeting can span several turns, and a later turn that is
  // just the beep is part of the recording, not the lead speaking. A
  // bare "Beep." turn after the machine phrase must not clear the
  // mailbox flag, so the addendum and the persist guard still run.
  it("split greeting: a bare 'Beep.' turn after the machine phrase is still a mailbox", async () => {
    const { result, persisted, systemInstruction, userText } = await runSummaryWithUpdates({
      modelText: JSON.stringify({
        summary: "Pat called back after receiving a voicemail message.",
        sentiment: "neutral"
      }),
      row: {
        data: {
          ...COMPLETED_ROW,
          direction: "outbound",
          answering_machine_result: "machine",
          voicemail_left: true
        },
        error: null
      },
      turns: {
        data: [
          { role: "assistant", content: "Hi, this is Example Realty calling for Pat." },
          { role: "caller", content: "Please leave a message after the tone." },
          { role: "caller", content: "Beep." }
        ],
        error: null
      }
    });
    expect(result.ok).toBe(true);
    expect(persisted).toHaveLength(1);
    expect(persisted[0].summary).toContain("reached voicemail");
    expect(persisted[0].summary).not.toContain("called back");
    expect(systemInstruction).toContain("machine audio");
    expect(systemInstruction).toContain("Never describe the lead as calling back");
    expect(userText).toContain("Voicemail greeting: Please leave a message after the tone.");
    expect(userText).toContain("Voicemail greeting: Beep.");
  });

  // Follow-up #3 pins (Dec 3 4:02 PM): CodeQL js/redos #135, Lupe bKCH,
  // Lupe bKCT. All fail-first with synthetic Pat Example.
  // (1) isBeepTurn: "Beep. Beep!" is a beep turn, and a long "beep"
  // repetition ending in "x" is not a beep turn and finishes quickly.
  it("multi-piece beep: 'Beep. Beep!' after the machine phrase is still a mailbox", async () => {
    const { result, persisted, systemInstruction, userText } = await runSummaryWithUpdates({
      modelText: JSON.stringify({
        summary: "Pat called back after receiving a voicemail message.",
        sentiment: "neutral"
      }),
      row: OUTBOUND_MAILBOX_ROW,
      turns: {
        data: [
          { role: "assistant", content: "Hi, this is Example Realty calling for Pat." },
          { role: "caller", content: "Please leave a message after the tone." },
          { role: "caller", content: "Beep. Beep!" }
        ],
        error: null
      }
    });
    expect(result.ok).toBe(true);
    expect(persisted).toHaveLength(1);
    expect(persisted[0].summary).toContain("reached voicemail");
    expect(persisted[0].summary).not.toContain("called back");
    expect(systemInstruction).toContain("machine audio");
    expect(systemInstruction).toContain("Never describe the lead as calling back");
    expect(userText).toContain("Voicemail greeting: Beep. Beep!");
  });

  it("long 'beep' repetition ending in 'x' is not a beep turn and finishes quickly", async () => {
    // CodeQL js/redos #135: the old nested-quantifier regex backtracks
    // exponentially on this shape (about 14s at 28 repetitions), so the
    // old code fails the timing bound. The linear check answers in
    // milliseconds, and the turn reads as the lead speaking.
    const longTurn = " beep".repeat(28) + " x";
    const start = Date.now();
    const { result, persisted, systemInstruction, userText } = await runSummaryWithUpdates({
      modelText: JSON.stringify({
        summary: "Pat called back to confirm the appointment time.",
        sentiment: "positive"
      }),
      row: {
        data: {
          ...COMPLETED_ROW,
          direction: "outbound",
          answering_machine_result: "machine",
          voicemail_left: true
        },
        error: null
      },
      turns: {
        data: [
          { role: "assistant", content: "Hi, this is Example Realty calling for Pat." },
          { role: "caller", content: "Please leave a message after the tone." },
          { role: "caller", content: longTurn }
        ],
        error: null
      }
    });
    expect(Date.now() - start).toBeLessThan(3000);
    expect(result.ok).toBe(true);
    expect(persisted).toHaveLength(1);
    expect(persisted[0].summary).toBe("Pat called back to confirm the appointment time.");
    expect(result.summary).toBe(persisted[0].summary);
    expect(systemInstruction).not.toContain("machine audio");
    expect(userText).toContain("Caller:");
  });

  // (2) Lupe bKCH: the fallback summary must not claim a message was
  // left when the row says voicemail_left is false.
  it("outbound mailbox with voicemail_left false: the fallback never claims a message was left", async () => {
    const { result, persisted } = await runSummaryWithUpdates({
      modelText: JSON.stringify({
        summary: "Pat called back after receiving a voicemail message.",
        sentiment: "neutral"
      }),
      row: {
        data: {
          ...COMPLETED_ROW,
          direction: "outbound",
          answering_machine_result: "machine",
          voicemail_left: false
        },
        error: null
      },
      turns: OUTBOUND_MAILBOX_TURNS
    });
    expect(result.ok).toBe(true);
    expect(persisted).toHaveLength(1);
    expect(persisted[0].summary).toBe(
      "The business placed an outbound call that reached voicemail."
    );
    expect(persisted[0].summary).not.toContain("left a message");
    expect(result.summary).toBe(persisted[0].summary);
  });

  it("outbound mailbox with voicemail_left true: the fallback still says a message was left", async () => {
    const { result, persisted } = await runSummaryWithUpdates({
      modelText: JSON.stringify({
        summary: "Pat called back after receiving a voicemail message.",
        sentiment: "neutral"
      }),
      row: OUTBOUND_MAILBOX_ROW,
      turns: OUTBOUND_MAILBOX_TURNS
    });
    expect(result.ok).toBe(true);
    expect(persisted).toHaveLength(1);
    expect(persisted[0].summary).toBe(
      "The business placed an outbound call that reached voicemail and left a message."
    );
    expect(result.summary).toBe(persisted[0].summary);
  });

  // (3) Lupe bKCT: a greeting split across turns is the recording, not
  // the lead speaking. Pin A: the Deannda greeting split into three
  // turns stays a mailbox.
  it("split greeting: 'She left me a message.' then 'I'll call you right back.' then 'Beep.' stays a mailbox", async () => {
    const { result, persisted, systemInstruction, userText } = await runSummaryWithUpdates({
      modelText: JSON.stringify({
        summary: "Pat called back after receiving a voicemail message.",
        sentiment: "neutral"
      }),
      row: OUTBOUND_MAILBOX_ROW,
      turns: {
        data: [
          { role: "assistant", content: "Hi, this is Example Realty calling for Pat." },
          { role: "caller", content: "She left me a message." },
          { role: "caller", content: "I'll call you right back." },
          { role: "caller", content: "Beep." },
          {
            role: "assistant",
            content: "[Voicemail] Hi Pat, Example Realty calling back. Call us at 602-555-0100."
          }
        ],
        error: null
      }
    });
    expect(result.ok).toBe(true);
    expect(persisted).toHaveLength(1);
    expect(persisted[0].summary).toContain("reached voicemail");
    expect(persisted[0].summary).not.toContain("called back");
    expect(systemInstruction).toContain("machine audio");
    expect(systemInstruction).toContain("Never describe the lead as calling back");
    expect(userText).toContain("Voicemail greeting: She left me a message.");
    expect(userText).toContain("Voicemail greeting: I'll call you right back.");
    expect(userText).toContain("Voicemail greeting: Beep.");
    expect(userText).not.toContain("Caller:");
  });

  // Pin C: "Thank you for calling." after the machine phrase is a
  // greeting continuation, not the lead speaking.
  it("greeting continuation: 'Thank you for calling.' after the machine phrase stays a mailbox", async () => {
    const { result, persisted, systemInstruction, userText } = await runSummaryWithUpdates({
      modelText: JSON.stringify({
        summary: "Pat called back after receiving a voicemail message.",
        sentiment: "neutral"
      }),
      row: OUTBOUND_MAILBOX_ROW,
      turns: {
        data: [
          { role: "assistant", content: "Hi, this is Example Realty calling for Pat." },
          { role: "caller", content: "Please leave a message after the tone." },
          { role: "caller", content: "Thank you for calling." }
        ],
        error: null
      }
    });
    expect(result.ok).toBe(true);
    expect(persisted).toHaveLength(1);
    expect(persisted[0].summary).toContain("reached voicemail");
    expect(persisted[0].summary).not.toContain("called back");
    expect(systemInstruction).toContain("machine audio");
    expect(systemInstruction).toContain("Never describe the lead as calling back");
    expect(userText).toContain("Voicemail greeting: Thank you for calling.");
    expect(userText).not.toContain("Caller:");
  });

  it("outbound live person: 'Caller' label and the business-placed-the-call prompt", async () => {
    const { result, systemInstruction, userText } = await runSummary({
      row: {
        data: { ...COMPLETED_ROW, direction: "outbound" },
        error: null
      },
      turns: {
        data: [
          { role: "assistant", content: "Hi, this is Example Realty calling for Pat." },
          { role: "caller", content: "Hi, this is Pat, I want to sell my house." }
        ],
        error: null
      }
    });
    expect(result.ok).toBe(true);
    expect(userText).toContain("Caller: Hi, this is Pat, I want to sell my house.");
    expect(userText).not.toContain("Voicemail greeting:");
    expect(systemInstruction).toContain("placed to a lead");
    expect(systemInstruction).not.toContain("machine audio");
  });

  it("inbound live call: 'Caller' label and the default prompt", async () => {
    const { result, systemInstruction, userText } = await runSummary({
      row: {
        data: { ...COMPLETED_ROW, direction: "inbound" },
        error: null
      },
      turns: {
        data: [
          { role: "assistant", content: "Hi, thanks for calling Example Realty." },
          { role: "caller", content: "Hi, I want to sell my house." }
        ],
        error: null
      }
    });
    expect(result.ok).toBe(true);
    expect(userText).toContain("Caller: Hi, I want to sell my house.");
    expect(systemInstruction).toContain("traceable to something the caller actually said");
    expect(systemInstruction).not.toContain("placed to a lead");
    expect(systemInstruction).not.toContain("machine audio");
  });

  it("screener-then-person: screener labeled, person stays 'Caller'", async () => {
    const { result, userText } = await runSummary({
      row: {
        data: { ...COMPLETED_ROW, direction: "outbound" },
        error: null
      },
      turns: {
        data: [
          { role: "assistant", content: "Hi, this is Example Realty calling for Pat." },
          {
            role: "caller",
            content: "This is a screening service. Please state your name and why you're calling."
          },
          { role: "caller", content: "Hi, this is Pat, I want to sell my house." }
        ],
        error: null
      }
    });
    expect(result.ok).toBe(true);
    expect(userText).toContain(
      "Call screener: This is a screening service. Please state your name and why you're calling."
    );
    expect(userText).toContain("Caller: Hi, this is Pat, I want to sell my house.");
  });
});
