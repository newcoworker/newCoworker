import { describe, expect, it, vi } from "vitest";
import {
  AGREED_CALLBACK_REPORT_TIMEOUT_MS,
  reportAgreedCallback,
  type AgreedCallbackReportFetch
} from "../supabase/functions/_shared/ai_flows/agreed_callback_report";

// Nov 23 2026, 12:00 Phoenix: "tomorrow morning" is Nov 24, 09:00 Phoenix.
const NOW = new Date("2026-11-23T19:00:00.000Z");
const BASE = "https://app.example.com";
const TOKEN = "gw-token";
const ARGS = {
  businessId: "11111111-1111-4111-8111-111111111111",
  contactE164: "+15555550199",
  reply: "Tomorrow morning works, I'll call you then.",
  leadText: "Can you call me tomorrow morning?",
  jobId: "job-1",
  businessTimezone: "America/Phoenix",
  isStaff: false
};

type FetchCall = {
  url: string;
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal };
};

function capturingFetch(): { fetchImpl: AgreedCallbackReportFetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl: AgreedCallbackReportFetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200 };
  };
  return { fetchImpl, calls };
}

/** Never resolves on its own; rejects with the abort reason when signalled. */
function hungFetch(): { fetchImpl: AgreedCallbackReportFetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl: AgreedCallbackReportFetch = (url, init) =>
    new Promise((_resolve, reject) => {
      calls.push({ url, init });
      init?.signal?.addEventListener("abort", () => {
        reject(init.signal?.reason ?? new Error("aborted"));
      });
    });
  return { fetchImpl, calls };
}

describe("reportAgreedCallback", () => {
  it("posts the agreement to the agreed-callback route", async () => {
    const { fetchImpl, calls } = capturingFetch();
    await reportAgreedCallback({ fetchImpl, base: BASE, token: TOKEN, now: NOW }, ARGS);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${BASE}/api/internal/agreed-callback`);
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.headers?.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]?.init?.headers?.["Content-Type"]).toBe("application/json");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      businessId: ARGS.businessId,
      contactE164: ARGS.contactE164,
      aiText: ARGS.reply,
      leadText: ARGS.leadText,
      jobId: ARGS.jobId
    });
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("the report POST times out after 8 s", () => {
    expect(AGREED_CALLBACK_REPORT_TIMEOUT_MS).toBe(8_000);
  });

  it("a hung fetch is aborted and the report returns normally", async () => {
    const { fetchImpl, calls } = hungFetch();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await reportAgreedCallback(
        { fetchImpl, base: BASE, token: TOKEN, now: NOW, timeoutMs: 25 },
        ARGS
      );
      // No throw: the delivered-reply path that awaits this keeps going.
      expect(calls).toHaveLength(1);
      expect(calls[0]?.init?.signal?.aborted).toBe(true);
      expect(errorSpy).toHaveBeenCalledWith(
        "agreed-callback report",
        // The abort reason's message: "The operation was aborted due to
        // timeout" (its name is TimeoutError).
        expect.stringContaining("timeout")
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("a fetch failure is best-effort, never a throw", async () => {
    const fetchImpl: AgreedCallbackReportFetch = async () => {
      throw new Error("boom");
    };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await reportAgreedCallback({ fetchImpl, base: BASE, token: TOKEN, now: NOW }, ARGS);
      expect(errorSpy).toHaveBeenCalledWith("agreed-callback report", "boom");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("a non-Error rejection is logged as a string", async () => {
    const fetchImpl: AgreedCallbackReportFetch = async () => {
      throw "boom";
    };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await reportAgreedCallback({ fetchImpl, base: BASE, token: TOKEN, now: NOW }, ARGS);
      expect(errorSpy).toHaveBeenCalledWith("agreed-callback report", "boom");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("never posts for staff, a missing contact, a blank reply, or no agreement", async () => {
    const { fetchImpl, calls } = capturingFetch();
    const deps = { fetchImpl, base: BASE, token: TOKEN, now: NOW };
    await reportAgreedCallback(deps, { ...ARGS, isStaff: true });
    await reportAgreedCallback(deps, { ...ARGS, contactE164: "" });
    await reportAgreedCallback(deps, { ...ARGS, reply: "   " });
    await reportAgreedCallback(deps, { ...ARGS, reply: "Our hours are 9 to 5." });
    expect(calls).toHaveLength(0);
  });

  it("never posts when the deployment cannot report", async () => {
    const { fetchImpl, calls } = capturingFetch();
    await reportAgreedCallback({ fetchImpl, base: "", token: TOKEN, now: NOW }, ARGS);
    await reportAgreedCallback({ fetchImpl, base: BASE, token: "", now: NOW }, ARGS);
    expect(calls).toHaveLength(0);
  });

  it("uses the current time when no now is given", async () => {
    const { fetchImpl, calls } = capturingFetch();
    await reportAgreedCallback({ fetchImpl, base: BASE, token: TOKEN }, ARGS);
    expect(calls).toHaveLength(1);
  });
});
