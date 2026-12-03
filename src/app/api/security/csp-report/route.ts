import { NextResponse } from "next/server";
import { logger } from "@/lib/logger";
import { rateLimit, rateLimitIdentifierFromRequest } from "@/lib/rate-limit";

/**
 * Collection sink for `Content-Security-Policy-Report-Only` violations.
 *
 * Why this exists: `next.config.ts` ships a STRICT report-only policy
 * alongside the (looser) enforced one. Report-only changes nothing for users,
 * but every inline script the app emits produces a violation report here, and
 * that is the measurement we need before deciding whether a nonce rollout is
 * worth it. A report-only policy that already allowed `unsafe-inline` would
 * report nothing and teach us nothing.
 *
 * Cost control matters more than completeness here. The marketing pages are
 * scraped heavily (see the SSR hardening in #1032), and a strict policy means
 * a browser can emit a report per blocked directive per page view. So this
 * route is deliberately cheap and hard-capped: it never touches the database,
 * always answers 204, and drops anything past a small per-IP budget. Losing
 * reports past the cap is fine, because the point is to learn WHICH
 * directives fire, not to count them.
 *
 * Noise control matters too. These reports are logged at info (stdout),
 * never warn/error: the logger writes warn/error to stderr, and Vercel
 * counts every stderr line as an error, so logging each report-only
 * violation as a warning filled the errors panel with thousands of hits
 * (about 40 of the top 50 error clusters in a week) and drowned the real
 * errors. On top of the level change, identical reports are sampled: the
 * first report of each (document-uri, violated-directive) pair is always
 * kept, then one in every 20 after that per instance. A pair that keeps
 * firing still shows up regularly; a pair that fires once is never lost.
 */

// Deliberately the in-memory limiter, not `rateLimitDurable`: this is a
// telemetry sink, so a per-isolate budget is the right cost/benefit. Paying a
// database round trip to rate-limit a log line would cost more than the abuse
// it prevents.
const REPORT_LIMIT = { interval: 60_000, maxRequests: 10 } as const;

/** Cap the stored payload so an oversized report cannot bloat a log line. */
const MAX_REPORT_CHARS = 2_000;

/**
 * Sampling: keep 1 in 20 reports per (document-uri, violated-directive)
 * pair per instance, always keeping the first of each distinct pair. The
 * count is per pair, not per IP, so a pair firing from many browsers is
 * still one sampled stream. The map is bounded: once it holds
 * MAX_SAMPLED_PAIRS pairs it is cleared and sampling restarts from the
 * first report of each pair, which is safe (just noisier briefly) and keeps
 * a hostile flood of distinct document-uris from growing memory without
 * bound. Same in-memory pattern as the rate limiter above. Each key
 * component is also capped at MAX_SAMPLER_KEY_CHARS, so a flood of
 * distinct very long document-uris cannot grow memory through key bytes
 * either: two uris that agree on the first 200 characters count as one
 * pair, which is fine for a sampler that only needs to know WHICH
 * directives fire.
 */
const SAMPLE_EVERY = 20;
const MAX_SAMPLED_PAIRS = 10_000;
const MAX_SAMPLER_KEY_CHARS = 200;
const sampledPairs = new Map<string, number>();

function shouldLogReport(report: unknown): boolean {
  // A non-object body is not a real report, but keep the old "log whatever
  // arrives" behaviour: it shares the empty pair rather than being dropped.
  const record =
    report !== null && typeof report === "object"
      ? (report as Record<string, unknown>)
      : {};
  const documentUri =
    typeof record["document-uri"] === "string" ? record["document-uri"] : "";
  const violatedDirective =
    typeof record["violated-directive"] === "string"
      ? record["violated-directive"]
      : "";
  // Cap each key component: the logged payload is already sliced to
  // MAX_REPORT_CHARS, but the sampler key is not, so an uncapped key
  // would let distinct long document-uris grow memory through the map.
  const key = `${documentUri.slice(0, MAX_SAMPLER_KEY_CHARS)}\n${violatedDirective.slice(0, MAX_SAMPLER_KEY_CHARS)}`;
  if (sampledPairs.size >= MAX_SAMPLED_PAIRS && !sampledPairs.has(key)) {
    sampledPairs.clear();
  }
  const count = (sampledPairs.get(key) ?? 0) + 1;
  sampledPairs.set(key, count);
  // Counts 1, 21, 41, ... are kept: the first of a pair, then one in
  // every 20 after that.
  return (count - 1) % SAMPLE_EVERY === 0;
}

type CspReportBody = {
  "csp-report"?: Record<string, unknown>;
};

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<NextResponse> {
  const limit = rateLimit(
    `csp-report:${rateLimitIdentifierFromRequest(request)}`,
    REPORT_LIMIT
  );

  // 204 even when dropped. A violation reporter is not a caller we owe an
  // error to, and a 429 would just make browsers retry.
  if (!limit.success) return new NextResponse(null, { status: 204 });

  try {
    const raw = await request.text();
    if (raw) {
      // Browsers send `application/csp-report` (the older `csp-report`
      // envelope) or `application/reports+json` (an array). Log whatever
      // arrives rather than insisting on one shape, since the shape varies by
      // browser and we care about the directive, not the wrapper.
      const parsed: unknown = JSON.parse(raw);
      const report =
        (parsed as CspReportBody)?.["csp-report"] ?? parsed;

      // Only the sampled reports reach the log, and at info: warn/error
      // go to stderr, which Vercel counts as errors.
      if (shouldLogReport(report)) {
        logger.info("csp-report: report-only violation", {
          report: JSON.stringify(report).slice(0, MAX_REPORT_CHARS),
          userAgent: request.headers.get("user-agent")?.slice(0, 200) ?? null
        });
      }
    }
  } catch {
    // Malformed body is not worth an error path: the browser cannot act on
    // our response, and a parse failure is itself uninteresting.
  }

  return new NextResponse(null, { status: 204 });
}
