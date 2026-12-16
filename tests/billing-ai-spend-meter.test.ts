import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockCreateClient = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: mockCreateClient
}));

import {
  DEFAULT_GEMINI_PRICE_PER_1M,
  GEMINI_PRICES_PER_1M,
  estimateGeminiCostMicrosFromChars,
  geminiCostMicrosFromUsage,
  geminiPriceFor,
  meterGeminiSpendForBusiness
} from "@/lib/billing/ai-spend-meter";

type DbResult = { data: unknown; error: { message: string } | null };

function stubDb(opts: {
  subscriptionRow?: unknown;
  businessRow?: unknown;
  creditResult?: DbResult;
  recordResult?: DbResult;
  markResult?: DbResult;
}) {
  const rpc = vi.fn(async (fn: string, _args?: Record<string, unknown>) => {
    if (fn === "chat_active_credit_micros") return opts.creditResult ?? { data: 0, error: null };
    if (fn === "mark_usage_cap_alert") return opts.markResult ?? { data: false, error: null };
    if (fn === "unmark_usage_cap_alert") return { data: null, error: null };
    return opts.recordResult ?? { data: null, error: null };
  });
  const from = vi.fn((table: string) => {
    const builder = {
      select: () => builder,
      eq: () => builder,
      order: () => builder,
      limit: () => builder,
      maybeSingle: async () =>
        table === "businesses"
          ? { data: opts.businessRow ?? null, error: null }
          : { data: opts.subscriptionRow ?? null, error: null }
    };
    return builder;
  });
  return { from, rpc };
}

describe("geminiPriceFor", () => {
  it("returns the listed price for known models (trimming whitespace)", () => {
    expect(geminiPriceFor(" gemini-2.5-flash-lite ")).toEqual({ in: 0.1, out: 0.4 });
    expect(geminiPriceFor("gemini-2.5-flash")).toEqual({ in: 0.3, out: 2.5 });
    expect(geminiPriceFor("gemini-3.1-flash-lite")).toEqual({ in: 0.25, out: 1.5 });
    expect(geminiPriceFor("gemini-3-flash-preview")).toEqual(
      GEMINI_PRICES_PER_1M["gemini-3-flash"]
    );
    expect(geminiPriceFor(" gemini-3.5-flash ")).toEqual({ in: 1.5, out: 9.0 });
  });

  it("falls back to the priciest text rate in the table (the gemini-3.5-flash row) for unknown models", () => {
    expect(geminiPriceFor("gemini-99-ultra")).toBe(DEFAULT_GEMINI_PRICE_PER_1M);
    expect(DEFAULT_GEMINI_PRICE_PER_1M).toEqual({ in: 1.5, out: 9.0 });
  });

  it("carries modality-aware audio rates for the Gemini Live voice models", () => {
    const liveRates = {
      in: 0.75,
      out: 4.5,
      audioIn: 3.0,
      audioOut: 12.0
    };
    expect(geminiPriceFor("gemini-3.1-flash-live-preview")).toEqual(liveRates); // pragma: allowlist secret
    expect(geminiPriceFor("gemini-3.8-live")).toEqual(liveRates);
    expect(geminiPriceFor("gemini-live-1")).toEqual({
      ...liveRates,
      cachedIn: 0.0375,
      cachedAudioIn: 0.15
    });
  });
});

describe("geminiCostMicrosFromUsage", () => {
  it("bills prompt tokens at the input rate and output tokens at the output rate", () => {
    // flash-lite: 1M in = $0.10 → 1 token = 0.1 micro; out 0.4 micro/token.
    expect(
      geminiCostMicrosFromUsage("gemini-2.5-flash-lite", { promptTokens: 1000, outputTokens: 500 })
    ).toBe(Math.ceil(1000 * 0.1 + 500 * 0.4));
  });

  it("clamps negative token counts to 0", () => {
    expect(
      geminiCostMicrosFromUsage("gemini-2.5-flash", { promptTokens: -10, outputTokens: 4 })
    ).toBe(10);
    expect(
      geminiCostMicrosFromUsage("gemini-2.5-flash", { promptTokens: 4, outputTokens: -10 })
    ).toBe(2);
  });

  it("prices the AUDIO portion at the audio rate and the text remainder at the text rate (Gemini Live)", () => {
    // 10k prompt tokens: 9k audio @ $3/1M + 1k text @ $0.75/1M.
    // 20k output tokens: 19.5k audio @ $12/1M + 500 text @ $4.5/1M.
    expect(
      geminiCostMicrosFromUsage("gemini-3.1-flash-live-preview", {
        promptTokens: 10_000,
        outputTokens: 20_000,
        promptAudioTokens: 9_000,
        outputAudioTokens: 19_500
      })
    ).toBe(
      Math.ceil(
        1_000 * 0.75 + 9_000 * 3.0 + 500 * 4.5 + 19_500 * 12.0
      )
    );
  });

  it("prices a native-audio model at AUDIO rates when no split is reported (conservative)", () => {
    // Same Live model, but the modality detail rows were missing → the tokens are
    // overwhelmingly audio, so bill the full counts at the audio rate rather than
    // ~4x under-recording at the text rate.
    expect(
      geminiCostMicrosFromUsage("gemini-3.1-flash-live-preview", {
        promptTokens: 1_000,
        outputTokens: 500
      })
    ).toBe(Math.ceil(1_000 * 3.0 + 500 * 12.0));
  });

  it("honors a positive audio split on a native-audio model (text remainder stays text-priced)", () => {
    // When Gemini DID report an audio split we keep the exact breakdown: the
    // audio portion at audio rates, the genuine text remainder at text rates.
    expect(
      geminiCostMicrosFromUsage("gemini-3.1-flash-live-preview", {
        promptTokens: 1_000,
        outputTokens: 500,
        promptAudioTokens: 900,
        outputAudioTokens: 450
      })
    ).toBe(Math.ceil(100 * 0.75 + 900 * 3.0 + 50 * 4.5 + 450 * 12.0));
  });

  it("clamps audio tokens to their totals so a malformed split can't over/under-count", () => {
    // Audio counts exceed the totals → clamp to the totals (all audio-priced).
    expect(
      geminiCostMicrosFromUsage("gemini-3.1-flash-live-preview", {
        promptTokens: 100,
        outputTokens: 200,
        promptAudioTokens: 999,
        outputAudioTokens: 999
      })
    ).toBe(Math.ceil(100 * 3.0 + 200 * 12.0));
  });

  it("bills Live 1 cached input at 95% off and leaves uncached audio at the full rate", () => {
    // 10k prompt: 9k audio + 1k text, and the 1k text is the cached prefix.
    // 20k output: 19.5k audio + 500 text.
    expect(
      geminiCostMicrosFromUsage("gemini-live-1", {
        promptTokens: 10_000,
        outputTokens: 20_000,
        promptAudioTokens: 9_000,
        outputAudioTokens: 19_500,
        cachedPromptTokens: 1_000
      })
    ).toBe(Math.ceil(1_000 * 0.0375 + 9_000 * 3.0 + 500 * 4.5 + 19_500 * 12.0));
  });

  it("assigns cache past the text prefix to audio, and does not discount 3.8-live", () => {
    expect(
      geminiCostMicrosFromUsage("gemini-live-1", {
        promptTokens: 10_000,
        outputTokens: 0,
        promptAudioTokens: 9_000,
        outputAudioTokens: 0,
        cachedPromptTokens: 2_500
      })
    ).toBe(Math.ceil(1_000 * 0.0375 + 1_500 * 0.15 + 7_500 * 3.0));
    // No cached rate on 3.8-live: a reported cache count still bills at full audio.
    expect(
      geminiCostMicrosFromUsage("gemini-3.8-live", {
        promptTokens: 1_000,
        outputTokens: 500,
        cachedPromptTokens: 200
      })
    ).toBe(Math.ceil(1_000 * 3.0 + 500 * 12.0));
  });

  it("uses the text rate for audio tokens on a model without audio rates (fallback)", () => {
    // gemini-2.5-flash has no audioIn/audioOut → audio tokens price at in/out.
    expect(
      geminiCostMicrosFromUsage("gemini-2.5-flash", {
        promptTokens: 1_000,
        outputTokens: 500,
        promptAudioTokens: 400,
        outputAudioTokens: 200
      })
    ).toBe(Math.ceil(1_000 * 0.3 + 500 * 2.5));
  });
});

describe("estimateGeminiCostMicrosFromChars", () => {
  it("estimates tokens as chars/4 at the model's price", () => {
    expect(estimateGeminiCostMicrosFromChars("gemini-2.5-flash", 4000, 400)).toBe(
      Math.ceil(1000 * 0.3 + 100 * 2.5)
    );
  });

  it("clamps negative char counts to 0", () => {
    expect(estimateGeminiCostMicrosFromChars("gemini-2.5-flash-lite", -8, -8)).toBe(0);
  });
});

describe("meterGeminiSpendForBusiness", () => {
  const savedCap = process.env.OWNER_CHAT_SPEND_CAP_MICROS;
  const savedSbUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const savedSvcKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const savedWebhook = process.env.NOTIFICATIONS_WEBHOOK_TOKEN;

  beforeEach(() => {
    delete process.env.OWNER_CHAT_SPEND_CAP_MICROS;
    // Pin "now" inside the fixtures' first month-window (period start
    // 2026-05-29) so the monthly quota key echoes the raw period start,
    // matching how a monthly subscription behaves.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    if (savedCap === undefined) delete process.env.OWNER_CHAT_SPEND_CAP_MICROS;
    else process.env.OWNER_CHAT_SPEND_CAP_MICROS = savedCap;
    if (savedSbUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = savedSbUrl;
    if (savedSvcKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = savedSvcKey;
    if (savedWebhook === undefined) delete process.env.NOTIFICATIONS_WEBHOOK_TOKEN;
    else process.env.NOTIFICATIONS_WEBHOOK_TOKEN = savedWebhook;
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it("records exact usage-based cost against the Stripe period with credit-raised cap", async () => {
    const db = stubDb({
      subscriptionRow: { stripe_current_period_start: "2026-05-29T21:33:49+00:00" },
      creditResult: { data: 5_000_000, error: null }
    });

    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-3-flash-preview",
      surface: "website_ingest",
      usage: { promptTokens: 10_000, outputTokens: 1_000 },
      client: db as never
    });

    expect(db.rpc).toHaveBeenCalledWith("owner_chat_record_spend", {
      p_business_id: "biz-1",
      p_period_start: "2026-05-29T21:33:49+00:00",
      p_cost_micros: Math.ceil(10_000 * 0.5 + 1_000 * 3.0),
      p_cap_micros: 15_000_000,
      p_model: "gemini-3-flash-preview",
      p_surface: "website_ingest",
      p_prompt_tokens: 10_000,
      p_output_tokens: 1_000,
      p_prompt_audio_tokens: 0,
      p_output_audio_tokens: 0,
      p_pricing_source: "exact"
    });
  });

  it("meters into the current month-window on a prepaid multi-month period", async () => {
    // Prepaid term started 2026-05-29; four months in, spend must key on the
    // 2026-09-29 month-window rather than the raw term start.
    vi.setSystemTime(new Date("2026-10-10T00:00:00.000Z"));
    const db = stubDb({
      subscriptionRow: { stripe_current_period_start: "2026-05-29T21:33:49+00:00" },
      creditResult: { data: 0, error: null }
    });

    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-3-flash-preview",
      surface: "website_ingest",
      usage: { promptTokens: 10_000, outputTokens: 1_000 },
      client: db as never
    });

    expect(db.rpc).toHaveBeenCalledWith(
      "owner_chat_record_spend",
      expect.objectContaining({
        p_business_id: "biz-1",
        p_period_start: "2026-09-29T21:33:49.000Z",
        p_cost_micros: Math.ceil(10_000 * 0.5 + 1_000 * 3.0),
        p_cap_micros: 10_000_000
      })
    );
  });

  it("settles a live-voice reservation (owner_chat_ai_settle) when callControlId is set", async () => {
    const db = stubDb({
      subscriptionRow: { stripe_current_period_start: "2026-05-29T21:33:49+00:00" },
      creditResult: { data: 0, error: null }
    });

    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-3.1-flash-live-preview",
      surface: "vps_voice_live",
      callControlId: "v3:call-1",
      usage: { promptTokens: 5_000, outputTokens: 8_000, promptAudioTokens: 5_000, outputAudioTokens: 8_000 },
      client: db as never
    });

    // Uses the settle RPC (release hold + record) instead of the plain increment.
    expect(db.rpc).toHaveBeenCalledWith("owner_chat_ai_settle", {
      p_business_id: "biz-1",
      p_period_start: "2026-05-29T21:33:49+00:00",
      p_call_control_id: "v3:call-1",
      p_actual_micros: Math.ceil(5_000 * 3.0 + 8_000 * 12.0),
      p_cap_micros: 10_000_000,
      p_model: "gemini-3.1-flash-live-preview",
      p_surface: "vps_voice_live",
      p_prompt_tokens: 5_000,
      p_output_tokens: 8_000,
      p_prompt_audio_tokens: 5_000,
      p_output_audio_tokens: 8_000,
      p_pricing_source: "exact"
    });
    expect(db.rpc).not.toHaveBeenCalledWith("owner_chat_record_spend", expect.anything());
  });

  it("still settles (releases the hold) on a zero-cost live call", async () => {
    const db = stubDb({ creditResult: { data: 0, error: null } });
    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-3.1-flash-live-preview",
      surface: "vps_voice_live",
      callControlId: "v3:call-empty",
      usage: { promptTokens: 0, outputTokens: 0 },
      client: db as never
    });
    const call = db.rpc.mock.calls.find((c) => c[0] === "owner_chat_ai_settle");
    expect(call).toBeDefined();
    expect((call![1] as Record<string, unknown>).p_actual_micros).toBe(0);
  });

  it("trips against the $5 starter base cap for starter tenants", async () => {
    const db = stubDb({
      businessRow: { tier: "starter" },
      creditResult: { data: 0, error: null }
    });

    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-2.5-flash-lite",
      surface: "knowledge_lookup",
      usage: { promptTokens: 100, outputTokens: 10 },
      client: db as never
    });

    const call = db.rpc.mock.calls.find((c) => c[0] === "owner_chat_record_spend");
    expect((call![1] as Record<string, unknown>).p_cap_micros).toBe(5_000_000);
  });

  it("falls back to a chars/4 estimate and UTC month-start period without usage/subscription", async () => {
    const db = stubDb({ creditResult: { data: null, error: null } });

    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-2.5-flash",
      surface: "aiflow_compile",
      inputChars: 4000,
      outputChars: 400,
      client: db as never
    });

    const call = db.rpc.mock.calls.find((c) => c[0] === "owner_chat_record_spend");
    expect(call).toBeDefined();
    const args = call![1] as Record<string, unknown>;
    expect(String(args.p_period_start)).toMatch(/^\d{4}-\d{2}-01T00:00:00\.000Z$/);
    expect(args.p_cost_micros).toBe(Math.ceil(1000 * 0.3 + 100 * 2.5));
    expect(args.p_cap_micros).toBe(10_000_000);
    // Estimated turns ledger their chars/4 token guesses, tagged 'estimate'.
    expect(args.p_pricing_source).toBe("estimate");
    expect(args.p_prompt_tokens).toBe(1000);
    expect(args.p_output_tokens).toBe(100);
    expect(args.p_prompt_audio_tokens).toBe(0);
    expect(args.p_output_audio_tokens).toBe(0);
  });

  it("defaults missing inputChars/outputChars to 0 and skips the zero-cost write", async () => {
    const db = stubDb({});
    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-2.5-flash",
      surface: "aiflow_compile",
      client: db as never
    });
    expect(db.rpc).not.toHaveBeenCalled();
    expect(db.from).not.toHaveBeenCalled();
  });

  it("ignores a credit read error (base cap only)", async () => {
    const db = stubDb({ creditResult: { data: null, error: { message: "boom" } } });
    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-2.5-flash-lite",
      surface: "knowledge_lookup",
      usage: { promptTokens: 100, outputTokens: 10 },
      client: db as never
    });
    const call = db.rpc.mock.calls.find((c) => c[0] === "owner_chat_record_spend");
    expect((call![1] as Record<string, unknown>).p_cap_micros).toBe(10_000_000);
  });

  it("ignores non-positive credit values", async () => {
    const db = stubDb({ creditResult: { data: -5, error: null } });
    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-2.5-flash-lite",
      surface: "knowledge_lookup",
      usage: { promptTokens: 100, outputTokens: 10 },
      client: db as never
    });
    const call = db.rpc.mock.calls.find((c) => c[0] === "owner_chat_record_spend");
    expect((call![1] as Record<string, unknown>).p_cap_micros).toBe(10_000_000);
  });

  it("never throws when the spend RPC fails (logs instead)", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = stubDb({ recordResult: { data: null, error: { message: "rpc down" } } });
    await expect(
      meterGeminiSpendForBusiness({
        businessId: "biz-1",
        model: "gemini-2.5-flash",
        surface: "aiflow_compile",
        usage: { promptTokens: 1, outputTokens: 1 },
        client: db as never
      })
    ).resolves.toBeUndefined();
    expect(errSpy).toHaveBeenCalledWith("meterGeminiSpendForBusiness(aiflow_compile)", "rpc down");
  });

  it("never throws on unexpected non-Error failures", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = {
      from: vi.fn(() => {
        throw "weird";
      }),
      rpc: vi.fn()
    };
    await expect(
      meterGeminiSpendForBusiness({
        businessId: "biz-1",
        model: "gemini-2.5-flash",
        surface: "aiflow_compile",
        usage: { promptTokens: 1, outputTokens: 1 },
        client: db as never
      })
    ).resolves.toBeUndefined();
    expect(errSpy).toHaveBeenCalledWith("meterGeminiSpendForBusiness(aiflow_compile)", "weird");
  });

  it("sends a one-time owner alert when the shared spend cap is newly tripped", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://sb.example";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "svc-key";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    const db = stubDb({
      subscriptionRow: { stripe_current_period_start: "2026-05-29T21:33:49+00:00" },
      recordResult: { data: [{ spend_micros: 10_000_050, fuse_newly_tripped: true }], error: null },
      markResult: { data: true, error: null }
    });

    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-2.5-flash-lite",
      surface: "vps_rowboat",
      usage: { promptTokens: 100, outputTokens: 10 },
      client: db as never
    });

    // Dedupe claim keyed by the subscription period start, then the urgent post.
    expect(db.rpc).toHaveBeenCalledWith("mark_usage_cap_alert", {
      p_business_id: "biz-1",
      p_cap_kind: "chat_spend",
      p_period_key: "2026-05-29T21:33:49+00:00"
    });
    expect(db.rpc.mock.calls.filter((c) => c[0] === "mark_usage_cap_alert")).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://sb.example/functions/v1/notifications",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer svc-key" })
      })
    );
  });

  it("carries the tenant over-cap choice in the fuse-trip alert payload", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://sb.example";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "svc-key";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    const db = stubDb({
      businessRow: { tier: "standard", over_cap_behavior: "pause" },
      recordResult: { data: [{ spend_micros: 10_000_050, fuse_newly_tripped: true }], error: null },
      markResult: { data: true, error: null }
    });

    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-2.5-flash-lite",
      surface: "vps_rowboat",
      usage: { promptTokens: 100, outputTokens: 10 },
      client: db as never
    });

    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as {
      record: { log_payload: { over_cap_behavior: string } };
    };
    expect(body.record.log_payload.over_cap_behavior).toBe("pause");
  });

  it("defaults the fuse-trip alert payload to local when the business row is missing", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://sb.example";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "svc-key";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    const db = stubDb({
      businessRow: null,
      recordResult: { data: [{ spend_micros: 10_000_050, fuse_newly_tripped: true }], error: null },
      markResult: { data: true, error: null }
    });

    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-2.5-flash-lite",
      surface: "vps_rowboat",
      usage: { promptTokens: 100, outputTokens: 10 },
      client: db as never
    });

    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as {
      record: { log_payload: { over_cap_behavior: string } };
    };
    expect(body.record.log_payload.over_cap_behavior).toBe("local");
  });

  it("sends the cap alert with the webhook token when that secret is set", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://sb.example";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "svc-key";
    process.env.NOTIFICATIONS_WEBHOOK_TOKEN = "  hook-token  ";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    const db = stubDb({
      recordResult: { data: [{ spend_micros: 10_000_050, fuse_newly_tripped: true }], error: null },
      markResult: { data: true, error: null }
    });

    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-2.5-flash-lite",
      surface: "vps_rowboat",
      usage: { promptTokens: 100, outputTokens: 10 },
      client: db as never
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      "https://sb.example/functions/v1/notifications",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer hook-token" })
      })
    );
  });

  it("tolerates missing notify env and absent spend_micros in the alert payload", async () => {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.NOTIFICATIONS_WEBHOOK_TOKEN;
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    const db = stubDb({
      // fuse tripped but the RPC row carries no spend_micros → payload null.
      recordResult: { data: [{ fuse_newly_tripped: true }], error: null },
      markResult: { data: true, error: null }
    });

    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-2.5-flash-lite",
      surface: "vps_rowboat",
      usage: { promptTokens: 100, outputTokens: 10 },
      client: db as never
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      "/functions/v1/notifications",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer " })
      })
    );
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as {
      record: { log_payload: { spend_micros: number | null } };
    };
    expect(body.record.log_payload.spend_micros).toBeNull();
  });

  it("does not alert when the fuse was already tripped (no new crossing)", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    const db = stubDb({
      recordResult: { data: [{ spend_micros: 10_000_050, fuse_newly_tripped: false }], error: null }
    });

    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-2.5-flash-lite",
      surface: "vps_rowboat",
      usage: { promptTokens: 100, outputTokens: 10 },
      client: db as never
    });

    expect(db.rpc).not.toHaveBeenCalledWith("mark_usage_cap_alert", expect.anything());
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("sends one 80% budget warning when this write first crosses that line", async () => {
    process.env.OWNER_CHAT_SPEND_CAP_MICROS = "10000000";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://sb.example";
    process.env.NOTIFICATIONS_WEBHOOK_TOKEN = "hook-token";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    const db = stubDb({
      subscriptionRow: { stripe_current_period_start: "2026-05-29T21:33:49+00:00" },
      // 7.5M -> 8.5M against a $10 cap: crossed 80% ($8), still under the cap.
      recordResult: { data: [{ spend_micros: 8_500_000, fuse_newly_tripped: false }], error: null },
      markResult: { data: true, error: null }
    });

    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-2.5-flash-lite",
      surface: "vps_rowboat",
      costMicrosOverride: 1_000_000,
      client: db as never
    });

    expect(db.rpc).toHaveBeenCalledWith("mark_usage_cap_alert", {
      p_business_id: "biz-1",
      p_cap_kind: "chat_spend_warning",
      p_period_key: "2026-05-29T21:33:49+00:00"
    });
    expect(db.rpc.mock.calls.filter((c) => c[0] === "mark_usage_cap_alert")).toHaveLength(1);
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as {
      record: { task_type: string; log_payload: { spend_micros: number; surface: string } };
    };
    expect(body.record.task_type).toBe("chat_spend_cap_warning");
    expect(body.record.log_payload).toMatchObject({
      surface: "vps_rowboat",
      spend_micros: 8_500_000
    });
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer hook-token");
  });

  it("treats a numeric-string spend total as a number for the 80% line", async () => {
    process.env.OWNER_CHAT_SPEND_CAP_MICROS = "10000000";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    const db = stubDb({
      recordResult: { data: [{ spend_micros: "8000000", fuse_newly_tripped: false }], error: null },
      markResult: { data: true, error: null }
    });

    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-2.5-flash-lite",
      surface: "vps_rowboat",
      costMicrosOverride: 1,
      client: db as never
    });

    expect(db.rpc).toHaveBeenCalledWith(
      "mark_usage_cap_alert",
      expect.objectContaining({ p_cap_kind: "chat_spend_warning" })
    );
    expect(fetchSpy).toHaveBeenCalled();
  });

  it("does not warn when spend stays under 80% or was already past it", async () => {
    process.env.OWNER_CHAT_SPEND_CAP_MICROS = "10000000";
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const under = stubDb({
      recordResult: { data: [{ spend_micros: 7_999_999, fuse_newly_tripped: false }], error: null }
    });
    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-2.5-flash-lite",
      surface: "vps_rowboat",
      costMicrosOverride: 1,
      client: under as never
    });

    // Already at the 80% line before this write (8.0M -> 8.1M).
    const already = stubDb({
      recordResult: { data: [{ spend_micros: 8_100_000, fuse_newly_tripped: false }], error: null }
    });
    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-2.5-flash-lite",
      surface: "vps_rowboat",
      costMicrosOverride: 100_000,
      client: already as never
    });

    expect(under.rpc).not.toHaveBeenCalledWith("mark_usage_cap_alert", expect.anything());
    expect(already.rpc).not.toHaveBeenCalledWith("mark_usage_cap_alert", expect.anything());
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("sends only the hard-cap alert when one write crosses 80% and the cap", async () => {
    process.env.OWNER_CHAT_SPEND_CAP_MICROS = "10000000";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    const db = stubDb({
      // 7M -> 10.5M: both lines, but the owner should hear that replies
      // already slowed down, not the earlier warning.
      recordResult: { data: [{ spend_micros: 10_500_000, fuse_newly_tripped: true }], error: null },
      markResult: { data: true, error: null }
    });

    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-2.5-flash-lite",
      surface: "vps_rowboat",
      costMicrosOverride: 3_500_000,
      client: db as never
    });

    const marks = db.rpc.mock.calls.filter((c) => c[0] === "mark_usage_cap_alert");
    expect(marks).toHaveLength(1);
    expect(marks[0][1]).toMatchObject({ p_cap_kind: "chat_spend" });
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as { record: { task_type: string } };
    expect(body.record.task_type).toBe("chat_spend_cap_reached");
  });

  it("uses a flat costMicrosOverride verbatim (image models bill per image)", async () => {
    const db = stubDb({ creditResult: { data: 0, error: null } });
    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-3.1-flash-lite-image",
      surface: "generate_image",
      // Usage present but IGNORED: the override wins over token math.
      usage: { promptTokens: 999_999, outputTokens: 999_999 },
      costMicrosOverride: 33_999.2,
      client: db as never
    });
    const call = db.rpc.mock.calls.find((c) => c[0] === "owner_chat_record_spend");
    expect((call![1] as Record<string, unknown>).p_cost_micros).toBe(34_000);
    // Overrides tag 'override'; the reported usage tokens still ledger.
    expect((call![1] as Record<string, unknown>).p_pricing_source).toBe("override");
    expect((call![1] as Record<string, unknown>).p_prompt_tokens).toBe(999_999);
  });

  it("ledgers zero tokens on an override without usage (per-image pricing)", async () => {
    const db = stubDb({ creditResult: { data: 0, error: null } });
    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-3.1-flash-lite-image",
      surface: "generate_image",
      costMicrosOverride: 33_999.2,
      client: db as never
    });
    const call = db.rpc.mock.calls.find((c) => c[0] === "owner_chat_record_spend");
    const args = call![1] as Record<string, unknown>;
    expect(args.p_pricing_source).toBe("override");
    expect(args.p_prompt_tokens).toBe(0);
    expect(args.p_output_tokens).toBe(0);
  });

  it("clamps a negative costMicrosOverride to zero and skips the write", async () => {
    const db = stubDb({});
    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-3.1-flash-lite-image",
      surface: "generate_image",
      costMicrosOverride: -5,
      client: db as never
    });
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it("creates a service client when none is injected", async () => {
    const db = stubDb({});
    mockCreateClient.mockResolvedValue(db as never);
    await meterGeminiSpendForBusiness({
      businessId: "biz-1",
      model: "gemini-2.5-flash-lite",
      surface: "knowledge_lookup",
      usage: { promptTokens: 100, outputTokens: 10 }
    });
    expect(mockCreateClient).toHaveBeenCalledOnce();
    expect(db.rpc).toHaveBeenCalledWith("owner_chat_record_spend", expect.anything());
  });
});
