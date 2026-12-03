/**
 * POST /api/security/csp-report, the hard-capped sink for
 * Content-Security-Policy-Report-Only violations.
 *
 * The route logs at info (stdout), never warn/error, so Vercel does not
 * count report-only noise as errors. Identical reports are sampled: the
 * first report of each (document-uri, violated-directive) pair is kept,
 * then one in every 20 after that.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

import { POST } from "@/app/api/security/csp-report/route";
import { logger } from "@/lib/logger";

function reportRequest(body: string, ip = "203.0.113.1"): Request {
  return new Request("https://www.newcoworker.com/api/security/csp-report", {
    method: "POST",
    headers: {
      "content-type": "application/csp-report",
      "x-forwarded-for": ip,
      "user-agent": "Mozilla/5.0 (test)"
    },
    body
  });
}

// The sampler keeps module-level state across tests, so every test builds
// its own (document-uri, violated-directive) pair. The rate limiter keeps
// module-level state too, so every test also uses its own IP.
let pairCounter = 0;
let ipCounter = 0;

function freshViolation(directive = "script-src"): string {
  pairCounter++;
  return JSON.stringify({
    "csp-report": {
      "document-uri": `https://www.newcoworker.com/pair-${pairCounter}`,
      "violated-directive": directive,
      "blocked-uri": "inline"
    }
  });
}

describe("POST /api/security/csp-report", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ipCounter++;
  });

  const ip = () => `198.51.100.${ipCounter}`;

  it("answers 204 and logs the violation at info, never warn or error", async () => {
    const res = await POST(reportRequest(freshViolation(), ip()));

    expect(res.status).toBe(204);
    expect(logger.info).toHaveBeenCalledOnce();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    const context = vi.mocked(logger.info).mock.calls[0][1] as Record<string, unknown>;
    expect(String(context.report)).toContain("script-src");
    expect(context.userAgent).toBe("Mozilla/5.0 (test)");
  });

  it("unwraps the csp-report envelope but also takes a bare report", async () => {
    pairCounter++;
    await POST(
      reportRequest(
        JSON.stringify({
          "document-uri": `https://www.newcoworker.com/pair-${pairCounter}`,
          "violated-directive": "style-src"
        }),
        ip()
      )
    );

    const context = vi.mocked(logger.info).mock.calls[0][1] as Record<string, unknown>;
    expect(String(context.report)).toContain("style-src");
  });

  it("swallows a malformed body rather than erroring", async () => {
    const res = await POST(reportRequest("not json at all", ip()));

    expect(res.status).toBe(204);
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("ignores an empty body", async () => {
    const res = await POST(reportRequest("", ip()));

    expect(res.status).toBe(204);
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("truncates an oversized report instead of logging it whole", async () => {
    pairCounter++;
    const huge = JSON.stringify({
      "csp-report": {
        "document-uri": `https://www.newcoworker.com/pair-${pairCounter}/` + "x".repeat(5_000)
      }
    });

    await POST(reportRequest(huge, ip()));

    const context = vi.mocked(logger.info).mock.calls[0][1] as Record<string, unknown>;
    expect(String(context.report).length).toBeLessThanOrEqual(2_000);
  });

  it("drops reports past the per-IP budget, still answering 204", async () => {
    const addr = ip();
    // A distinct pair per request, so sampling keeps every one and the
    // rate limit is the only thing being measured here.
    for (let i = 0; i < 10; i++) await POST(reportRequest(freshViolation(), addr));
    expect(logger.info).toHaveBeenCalledTimes(10);

    const res = await POST(reportRequest(freshViolation(), addr));

    expect(res.status).toBe(204);
    // Still 10: the eleventh was dropped before any work was done.
    expect(logger.info).toHaveBeenCalledTimes(10);
  });

  it("copes with a request that carries no user-agent", async () => {
    const res = await POST(
      new Request("https://www.newcoworker.com/api/security/csp-report", {
        method: "POST",
        headers: { "x-forwarded-for": ip() },
        body: freshViolation()
      })
    );

    expect(res.status).toBe(204);
    const context = vi.mocked(logger.info).mock.calls[0][1] as Record<string, unknown>;
    expect(context.userAgent).toBeNull();
  });

  it("samples identical reports: first logged, next 19 not, 20th after the first logged", async () => {
    const body = freshViolation();
    // The per-IP budget is 10/min, so send each identical report from its
    // own IP; the sampler counts per (document-uri, violated-directive)
    // pair regardless of IP.
    for (let i = 0; i < 21; i++) {
      const res = await POST(reportRequest(body, `203.0.113.${i + 1}`));
      expect(res.status).toBe(204);
    }

    // The 1st and the 21st (the 20th after the first) are kept; the 19 in
    // between are sampled out.
    expect(logger.info).toHaveBeenCalledTimes(2);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("logs a different directive immediately, as a new pair", async () => {
    pairCounter++;
    const uri = `https://www.newcoworker.com/pair-${pairCounter}`;
    const first = JSON.stringify({
      "csp-report": { "document-uri": uri, "violated-directive": "script-src", "blocked-uri": "inline" }
    });
    const different = JSON.stringify({
      "csp-report": { "document-uri": uri, "violated-directive": "style-src", "blocked-uri": "inline" }
    });

    await POST(reportRequest(first, ip()));
    await POST(reportRequest(different, `198.51.100.${ipCounter + 100}`));

    expect(logger.info).toHaveBeenCalledTimes(2);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("accepts a 10,000-character document-uri and stores only a capped sampler key", async () => {
    const longUri = "https://www.newcoworker.com/cap-long-" + "x".repeat(10_000);
    const body = JSON.stringify({
      "csp-report": {
        "document-uri": longUri,
        "violated-directive": "script-src",
        "blocked-uri": "inline"
      }
    });

    const res = await POST(reportRequest(body, ip()));

    expect(res.status).toBe(204);
    expect(logger.info).toHaveBeenCalledOnce();

    // The stored sampler key is capped at 200 characters per component, so
    // a report whose document-uri is exactly the first 200 characters of
    // the long one is the SAME pair, not a new one: it is sampled out.
    // If the key held the full 10,000-character string, this would be a
    // distinct pair and would be logged.
    const prefixBody = JSON.stringify({
      "csp-report": {
        "document-uri": longUri.slice(0, 200),
        "violated-directive": "script-src",
        "blocked-uri": "inline"
      }
    });
    const prefixRes = await POST(reportRequest(prefixBody, `198.51.100.${ipCounter + 200}`));

    expect(prefixRes.status).toBe(204);
    expect(logger.info).toHaveBeenCalledOnce();
  });

  it("treats two uris sharing only the first 200 characters as one pair", async () => {
    const shared = "https://www.newcoworker.com/cap-shared-" + "a".repeat(200);
    const first = JSON.stringify({
      "csp-report": {
        "document-uri": shared + "one",
        "violated-directive": "script-src",
        "blocked-uri": "inline"
      }
    });
    const second = JSON.stringify({
      "csp-report": {
        "document-uri": shared + "two",
        "violated-directive": "script-src",
        "blocked-uri": "inline"
      }
    });

    await POST(reportRequest(first, ip()));
    expect(logger.info).toHaveBeenCalledOnce();

    // Same pair (the first 200 characters match), so the second is
    // sampled out rather than logged.
    await POST(reportRequest(second, `198.51.100.${ipCounter + 201}`));
    expect(logger.info).toHaveBeenCalledOnce();
  });

  it("keeps uris that differ within the first 200 characters as distinct pairs", async () => {
    const base = "https://www.newcoworker.com/cap-distinct-";
    const first = JSON.stringify({
      "csp-report": {
        "document-uri": base + "alpha/" + "x".repeat(300),
        "violated-directive": "script-src",
        "blocked-uri": "inline"
      }
    });
    const second = JSON.stringify({
      "csp-report": {
        "document-uri": base + "beta/" + "x".repeat(300),
        "violated-directive": "script-src",
        "blocked-uri": "inline"
      }
    });

    await POST(reportRequest(first, ip()));
    await POST(reportRequest(second, `198.51.100.${ipCounter + 202}`));

    // Different within the first 200 characters, so distinct pairs: both
    // first reports are logged.
    expect(logger.info).toHaveBeenCalledTimes(2);
  });
});
