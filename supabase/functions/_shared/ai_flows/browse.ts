/**
 * AiFlows browse helpers: SSRF-safe URL normalization + the render-service
 * contract. PURE (no IO) so it is unit-tested; the ai-flow-worker performs the
 * actual fetch.
 *
 * Phase-0 spike decision: the default browse backend is a STATIC fetch of the
 * (public) lead page. The contract here also describes an optional external
 * render service (`AIFLOW_RENDER_URL_TEMPLATE`, resolved per-tenant) so a heavier
 * headless backend (the self-hosted Playwright service in vps/aiflow-render) can be swapped in
 * for SPA / login-gated pages WITHOUT touching the engine, the worker just
 * POSTs `{ url }` (plus `businessId`+`auth` for credentialed browse) and gets
 * back `{ finalUrl, text, html }`.
 *
 * Every URL the worker fetches (directly or via the render service) MUST pass
 * `normalizeBrowseUrl` first so a malicious lead link can't point the fetcher at
 * cloud metadata / LAN hosts.
 */

import { isBlockedAddress, isBlockedHostname } from "../net/outbound_url.ts";

/**
 * True when a hostname must NOT be fetched: loopback/localhost, cloud-metadata
 * names, `*.internal`, private IPv4 literals, and ALL IPv6 literals (blocked
 * conservatively, public browsing always has a DNS name). Hostname and
 * IPv4 classification delegate to the shared classifier; the blanket
 * IPv6-literal refusal is browse-specific policy on top of it.
 */
export function isUnsafeBrowseHost(host: string): boolean {
  if (isBlockedHostname(host)) return true;
  if (host.includes(":")) return true; // IPv6 literal (URL.hostname is bracketless)
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return isBlockedAddress(host);
  return false;
}

/**
 * Validate + normalize a URL for browsing. Returns the canonical string, or
 * null when the URL is unparseable, not http(s), or points at an unsafe host.
 */
export function normalizeBrowseUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (isUnsafeBrowseHost(url.hostname)) return null;
  return url.toString();
}

export type RenderResult = {
  finalUrl: string;
  text: string;
  html: string;
  /** Base64 JPEG page screenshot, present when the request asked for one. */
  screenshotBase64?: string;
};

/**
 * Coerce an external render-service JSON body into a `RenderResult`, or null if
 * it doesn't match the contract. Lets the worker treat a malformed render
 * response as a recoverable step failure instead of throwing.
 */
export function parseRenderResponse(body: unknown, requestedUrl: string): RenderResult | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const text = typeof b.text === "string" ? b.text : "";
  const html = typeof b.html === "string" ? b.html : "";
  if (!text && !html) return null;
  const finalUrl = typeof b.finalUrl === "string" && b.finalUrl ? b.finalUrl : requestedUrl;
  const screenshotBase64 =
    typeof b.screenshotBase64 === "string" && b.screenshotBase64 ? b.screenshotBase64 : undefined;
  return { finalUrl, text, html, ...(screenshotBase64 ? { screenshotBase64 } : {}) };
}

/**
 * Map a render-service error code to how the worker should treat it.
 *
 * The render service reports application-level failures in a 200 JSON body
 * (`{ error, detail }`) rather than an HTTP 5xx, because a per-tenant render
 * sidecar sits behind a Cloudflare Tunnel and Cloudflare REPLACES the body of
 * any origin 5xx with its own `error code: 502` page, so a 502 would erase the
 * structured error and the worker would misread a permanent failure as a
 * transient one and retry it. Classifying on the error code keeps that
 * distinction intact:
 *  - "login", bad creds / MFA / missing platform config (`login_failed`,
 *                  `auth_config_error`): a permanent setup error.
 *  - "action", a browse_action selector no longer matches (`action_failed`):
 *                  permanent (the page changed; retrying can't fix it).
 *  - "transient", navigation timeout / unknown (`render_failed`, anything else):
 *                  safe to retry.
 */
export function renderErrorKind(errCode: string): "login" | "action" | "transient" {
  if (errCode === "login_failed" || errCode === "auth_config_error") return "login";
  if (errCode === "action_failed") return "action";
  return "transient";
}

/** Extract the `{ error, detail }` pair from a render body, empty strings if absent. */
export function renderErrorFields(body: unknown): { error: string; detail: string } {
  if (!body || typeof body !== "object") return { error: "", detail: "" };
  const b = body as Record<string, unknown>;
  return {
    error: typeof b.error === "string" ? b.error : "",
    detail: typeof b.detail === "string" ? b.detail : ""
  };
}

/** The render service's forEachLink list-wait outcome, when it reports one. */
export type ForEachListWait = {
  /** At least one matching row attached before the budget ran out. */
  appeared: boolean;
  /** The row count seen when the wait ended (0 when nothing appeared). */
  rows: number;
  /** The count held still for the steady window before the budget ran out. */
  stable: boolean;
  /** The budget ran out while rows were still growing; the snapshot may be partial. */
  timedOut: boolean;
  /** Wall-clock time the wait consumed, in ms. */
  waitedMs: number;
  /** True when the full budget passed with 0 rows: a confirmed-empty list. */
  empty?: boolean;
};

/** Loop-over-list outcome when a browse_action carried `forEachLink`. */
export type ForEachSummary = {
  /** How many list links the service MATCHED (the pre-cap total, not visits). */
  items: number;
  /** Items whose full action sequence completed. */
  succeeded: number;
  /**
   * Items where navigation or an action failed (best-effort: loop continues).
   * Includes the capped tail (`remaining`), kept that way so an older worker
   * reading only items/succeeded/failed still sees the truncation as misses.
   */
  failed: number;
  /**
   * Items the service matched but never visited because the per-response cap
   * truncated the list. 0 on an older render service that doesn't report it,
   * which also (deliberately) disables pass chaining against that service.
   */
  remaining: number;
  /** Up to a few human-readable per-item failure reasons. */
  errors: string[];
  /**
   * Human-readable list-wait diagnostics (e.g. a confirmed-empty list, or a
   * wait that timed out while rows were still growing). Diagnostic only:
   * never a failure reason, and never what decides fail_collect. Absent on
   * an older render service.
   */
  notes?: string[];
  /** The render service's structured list-wait outcome, when it reports one. */
  listWait?: ForEachListWait;
  /**
   * Rows matched but skipped because an earlier pass of this run already
   * processed them (they stayed in the list after being updated). `items`
   * excludes them: it counts only rows still owed work. Absent (0) on an
   * older render service, which also never reports processedIdentities, so
   * chaining against it keeps the old assume-rows-leave behavior.
   */
  skipped?: number;
  /**
   * Identity hashes of the rows this pass successfully processed. The
   * worker accumulates them in the cross-pass progress and sends them back
   * as the next pass's skip list, so a row that remains listed after its
   * update is never updated twice in one run. Hashes only: lead names do
   * not belong in run context. Absent on an older render service.
   */
  processedIdentities?: string[];
  /**
   * In-place rows this pass could not open because a re-render dropped
   * their identity stamp and their label was ambiguous in the live DOM
   * (counted inside `failed` too). Unlike a plain failure these are
   * retryable as-is: a fresh pass re-snapshots and re-stamps them, so
   * decideForEach chains another pass instead of closing the sweep as
   * drained with owed rows left behind. Absent (0) on an older render
   * service.
   */
  unstamped?: number;
};

export type ActionRenderResult = {
  finalUrl: string;
  /** How many of the requested UI actions the service completed, in order. */
  actionsCompleted: number;
  /** Visible page text AFTER the actions ran (for same-pass field extraction). */
  text: string;
  /** Page HTML AFTER the actions ran (extraction fallback when text is empty). */
  html: string;
  /** Base64 JPEG captured AFTER the actions, when the request asked for one. */
  screenshotBase64?: string;
  /**
   * List-page debug capture for a forEachLink loop: the screenshot and HTML
   * source of the LIST page, taken before performForEach navigated away.
   * Present only when the loop found nothing or any item failed, so a clean
   * sweep pays no extra payload. Absent on an older render service.
   */
  screenshotBeforeBase64?: string;
  /** List-page HTML source paired with `screenshotBeforeBase64`. */
  pageSourceBefore?: string;
  /** Present only for a forEachLink loop; summarizes the per-item outcomes. */
  forEach?: ForEachSummary;
  /**
   * When the render service dispatched the last click in this step. Absent on
   * a container that has not been redeployed since this field was added.
   */
  actionStartedAt?: string;
};

/**
 * Coerce a render-service ACTION-mode JSON body (`POST /render` with
 * `actions[]`) into an `ActionRenderResult`, or null when it doesn't match the
 * contract. `actionsCompleted` must be a non-negative number, it is how the
 * worker proves the click sequence actually ran. `text`/`html` are optional
 * (an older render service omits them) and default to "" so a browse_action
 * WITHOUT `fields` keeps working against any service version.
 */
export function parseActionResponse(body: unknown, requestedUrl: string): ActionRenderResult | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const completed = b.actionsCompleted;
  if (typeof completed !== "number" || !Number.isFinite(completed) || completed < 0) return null;
  const finalUrl = typeof b.finalUrl === "string" && b.finalUrl ? b.finalUrl : requestedUrl;
  const text = typeof b.text === "string" ? b.text : "";
  const html = typeof b.html === "string" ? b.html : "";
  const screenshotBase64 =
    typeof b.screenshotBase64 === "string" && b.screenshotBase64 ? b.screenshotBase64 : undefined;
  const screenshotBeforeBase64 =
    typeof b.screenshotBeforeBase64 === "string" && b.screenshotBeforeBase64
      ? b.screenshotBeforeBase64
      : undefined;
  const pageSourceBefore =
    typeof b.pageSourceBefore === "string" && b.pageSourceBefore ? b.pageSourceBefore : undefined;
  const forEach = parseForEach(b.forEach);
  const actionStartedAt =
    typeof b.actionStartedAt === "string" && b.actionStartedAt.trim()
      ? b.actionStartedAt.trim()
      : undefined;
  return {
    finalUrl,
    actionsCompleted: Math.floor(completed),
    text,
    html,
    ...(screenshotBase64 ? { screenshotBase64 } : {}),
    ...(screenshotBeforeBase64 ? { screenshotBeforeBase64 } : {}),
    ...(pageSourceBefore ? { pageSourceBefore } : {}),
    ...(forEach ? { forEach } : {}),
    ...(actionStartedAt ? { actionStartedAt } : {})
  };
}

/** Coerce a render `forEach` summary, or null when absent/malformed. */
function parseForEach(raw: unknown): ForEachSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const f = raw as Record<string, unknown>;
  const num = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
  const items = num(f.items);
  const succeeded = num(f.succeeded);
  const failed = num(f.failed);
  if (items === null || succeeded === null || failed === null) return null;
  // Absent on an older render service → 0 (no chaining). The service counts
  // the capped tail inside `failed` too, so a body claiming more remaining
  // than failed is malformed; clamp rather than let the arithmetic go
  // negative downstream.
  const remaining = Math.min(num(f.remaining) ?? 0, failed);
  const errors = Array.isArray(f.errors)
    ? f.errors.filter((e): e is string => typeof e === "string").slice(0, 20)
    : [];
  const notes = Array.isArray(f.notes)
    ? f.notes.filter((e): e is string => typeof e === "string").slice(0, 20)
    : [];
  const listWait = parseForEachListWait(f.listWait);
  const skipped = num(f.skipped) ?? 0;
  // Unstamped rows are a subset of `failed`; clamp a malformed body the
  // same way `remaining` is clamped above.
  const unstamped = Math.min(num(f.unstamped) ?? 0, failed);
  // Identity hashes only, bounded: a pass succeeds on at most the render
  // cap, so anything past a generous ceiling is malformed, not a backlog.
  const processedIdentities = Array.isArray(f.processedIdentities)
    ? f.processedIdentities
        .filter(
          (h): h is string => typeof h === "string" && /^[a-f0-9]{16,64}$/i.test(h)
        )
        .map((h) => h.toLowerCase())
        .slice(0, 50)
    : [];
  return {
    items,
    succeeded,
    failed,
    remaining,
    errors,
    ...(notes.length ? { notes } : {}),
    ...(listWait ? { listWait } : {}),
    ...(skipped > 0 ? { skipped } : {}),
    ...(unstamped > 0 ? { unstamped } : {}),
    ...(processedIdentities.length ? { processedIdentities } : {})
  };
}

/** Coerce a render `listWait` outcome, or undefined when absent/malformed. */
function parseForEachListWait(raw: unknown): ForEachListWait | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const w = raw as Record<string, unknown>;
  const bool = (v: unknown) => (typeof v === "boolean" ? v : null);
  const num = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
  const appeared = bool(w.appeared);
  const rows = num(w.rows);
  const stable = bool(w.stable);
  const timedOut = bool(w.timedOut);
  const waitedMs = num(w.waitedMs);
  if (appeared === null || rows === null || stable === null || timedOut === null || waitedMs === null) {
    return undefined;
  }
  const empty = bool(w.empty);
  return {
    appeared,
    rows,
    stable,
    timedOut,
    waitedMs,
    ...(empty === true ? { empty: true } : {})
  };
}

/**
 * Cross-pass bookkeeping for a chained forEachLink sweep, JSON-encoded into a
 * `__foreach_<stepId>` context var so it survives the defer between passes.
 */
export type ForEachProgress = {
  /** Passes completed so far (each pass is one render-service request). */
  passes: number;
  /** Cumulative items whose action sequence completed, across all passes. */
  updated: number;
  /**
   * Items still listed after the LAST completed pass: its `items - succeeded`,
   * i.e. the capped tail PLUS that pass's per-card failures (failed cards
   * stay in the list too). The best "left" figure available if a later pass
   * dies before reporting; counting only the capped tail here would repeat
   * the exact undercount the measured alert exists to stop.
   */
  lastLeft: number;
  /**
   * Identity hashes of every row processed so far in this run, sent back to
   * the render service as the next pass's skip list. Optional so progress
   * written before this field existed (a run parked across the deploy)
   * still decodes; it just chains one pass the old way. Bounded by the pass
   * cap times the per-pass cap.
   */
  processed?: string[];
  /**
   * The last pass made no progress and was chained ONLY to retry
   * unstamped rows (dropped identity stamps). Bounds that retry to one
   * consecutive zero-progress pass: a portal that strips stamps on every
   * render ends as no_progress instead of burning the whole pass cap.
   * Absent on progress written before this field existed.
   */
  unstampedRetry?: boolean;
};

/** Context var holding a step's in-flight chained-sweep progress. */
export function forEachProgressVar(stepId: string): string {
  return `__foreach_${stepId}`;
}

/** Encode progress for the context var. */
export function encodeForEachProgress(p: ForEachProgress): string {
  return JSON.stringify(p);
}

/** Decode progress from a context var; null when absent or malformed. */
export function parseForEachProgress(raw: unknown): ForEachProgress | null {
  if (typeof raw !== "string" || !raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const p = parsed as Record<string, unknown>;
  const num = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
  const passes = num(p.passes);
  const updated = num(p.updated);
  const lastLeft = num(p.lastLeft);
  if (passes === null || updated === null || lastLeft === null) return null;
  const processed = Array.isArray(p.processed)
    ? p.processed
        .filter(
          (h): h is string => typeof h === "string" && /^[a-f0-9]{16,64}$/i.test(h)
        )
        .map((h) => h.toLowerCase())
        .slice(0, 200)
    : [];
  return {
    passes,
    updated,
    lastLeft,
    ...(processed.length ? { processed } : {}),
    ...(p.unstampedRetry === true ? { unstampedRetry: true } : {})
  };
}

/**
 * Names of the vars a forEachLink browse step publishes for LATER steps once
 * the sweep ends: how many list items it updated in total, and how many were
 * still listed when it stopped. The authoring-side validator and the builder
 * palette (`src/lib/ai-flows/schema.ts` / `tree.ts`) import THIS function, so
 * a flow can template `{{vars.<id>_updated}}`/`{{vars.<id>_left}}` and the
 * names can never drift from what the worker writes.
 */
export function forEachOutcomeVars(stepId: string): [updated: string, left: string] {
  return [`${stepId}_updated`, `${stepId}_left`];
}

/** The published vars with their values, for the worker's terminal write. */
export function forEachResultVars(
  stepId: string,
  outcome: { updated: number; left: number }
): Record<string, string> {
  const [updatedVar, leftVar] = forEachOutcomeVars(stepId);
  return {
    [updatedVar]: String(outcome.updated),
    [leftVar]: String(outcome.left)
  };
}

/**
 * What the worker should do after one forEachLink pass.
 *
 * Every terminal condition is NAMED so the run log can say why the loop
 * stopped instead of leaving a count mismatch to be reverse-engineered:
 *  - "list_drained": the pass saw the whole remaining list (no cap overflow).
 *    `left` is the real failures still sitting in the list, usually 0.
 *  - "no_progress": a full pass succeeded on nothing while items remained
 *    beyond the cap. The head of the list is stuck (cards whose page won't
 *    take the update), and re-listing would hand back the same head forever.
 *  - "pass_cap": the safety valve fired (maxPasses); a runaway list (or a
 *    portal that re-lists updated cards after all) must not loop for hours.
 *  - "lost_list": the list came back EMPTY while the previous pass said work
 *    was still owed. An empty list is normally the finish line, but it cannot
 *    be one step after "24 still waiting", so this is a lost session or a
 *    dead link, not a completed sweep. `left` reports what was still owed.
 *  - "partial_list": the pass saw only already-processed rows (items 0,
 *    skipped > 0) while work was still owed, and the snapshot's completeness
 *    was not proven (the list wait timed out, never stabilized, or an older
 *    render service reported no wait outcome). A virtualized, paginated, or
 *    still-hydrating list can show exactly that while owed rows sit outside
 *    the DOM, so `left` preserves what was owed instead of closing the
 *    sweep as drained (Bugbot on #2577).
 */
export type ForEachDecision =
  | { kind: "fail_collect"; error: string }
  | { kind: "fail_first_pass"; attempted: number; error: string }
  | { kind: "continue"; progress: ForEachProgress }
  | {
      kind: "done";
      passes: number;
      updated: number;
      left: number;
      terminal: "list_drained" | "no_progress" | "pass_cap" | "lost_list" | "partial_list";
    };

/**
 * Decide whether a chained sweep continues, finishes, or fails after a pass.
 *
 * Chaining exists because the whole loop must fit ONE HTTP response behind a
 * ~100s Cloudflare Tunnel timeout, so the render service caps each pass (6 by
 * default) and reports what it could not visit as `remaining`. Updated cards
 * leave the portal's "Needs Action" list (verified live 2026-08-18 on Amy's
 * Clever book), so re-running the same step gets the NEXT slice of the
 * backlog; the worker defers between passes and re-enters the same step until
 * nothing is left. Cards that fail keep their place in the list, which is why
 * they are retried on later passes and why a pass with zero successes ends
 * the loop instead of spinning on the same stuck head.
 *
 * Not every list drops updated rows, though: Clever's "This week" tab keeps
 * a deal listed after its update (the follow-up lands 7 days out, still due
 * this week), and on 2026-12-17 six passes posted 36 updates against the
 * same 10 deals. So the render service also reports the identity hash of
 * every row it processed, the progress carries them across the defer, and
 * the next pass sends them back as a skip list; `items` then counts only
 * rows still owed, and this arithmetic is unchanged. A pass that finds
 * nothing owed but skipped already-processed rows is drained, not a lost
 * list: the list is right there, everything on it is done. The one
 * exception is when the previous pass still owed work and this snapshot
 * cannot prove it saw the whole list (wait timed out / never stabilized /
 * no wait outcome reported): owed rows may simply be outside a partial
 * DOM, so that ends as "partial_list" with the owed count preserved.
 */
export function decideForEach(
  fe: ForEachSummary,
  prior: ForEachProgress | null,
  maxPasses: number
): ForEachDecision {
  const passes = (prior?.passes ?? 0) + 1;
  const updated = (prior?.updated ?? 0) + fe.succeeded;
  const left = fe.items - fe.succeeded;
  if (fe.items === 0 && fe.errors.length > 0) {
    return { kind: "fail_collect", error: fe.errors[0] };
  }
  if (fe.items === 0) {
    // An empty list CONTRADICTS a previous pass that reported work still owed,
    // and the contradiction is the tell that we stopped seeing the list rather
    // than finished it. Amy's Clever portal is reached through a single-use
    // magic link; navigating it a second time renders "Magic link has expired",
    // a page with no list rows and no error, which is indistinguishable from
    // "all done" on the numbers alone (observed live 2026-08-19). Reporting the
    // previous pass's leftover keeps the owner alert truthful instead of
    // closing a half-finished sweep as clean.
    if ((fe.skipped ?? 0) > 0) {
      // Everything VISIBLE was done earlier in this run. That is drained
      // only if the snapshot can be trusted to have seen the whole list:
      // a wait that timed out or never stabilized (or an older render
      // service that reports no wait outcome at all) may have caught a
      // partial, virtualized, or paginated view holding only processed
      // rows, with owed rows outside the DOM. When the previous pass
      // still owed work, preserve that count and say so instead of
      // silently dropping the owed rows as a clean finish.
      const lw = fe.listWait;
      const snapshotComplete = lw !== undefined && lw.stable && !lw.timedOut;
      if (prior && prior.lastLeft > 0 && !snapshotComplete) {
        return { kind: "done", passes, updated, left: prior.lastLeft, terminal: "partial_list" };
      }
      return { kind: "done", passes, updated, left: 0, terminal: "list_drained" };
    }
    if (prior && prior.lastLeft > 0) {
      return { kind: "done", passes, updated, left: prior.lastLeft, terminal: "lost_list" };
    }
    return { kind: "done", passes, updated, left: 0, terminal: "list_drained" };
  }
  // Unstamped rows (a re-render dropped their identity stamp and their
  // label was ambiguous in the live DOM) are still owed and retryable
  // as-is: a fresh pass re-snapshots and re-stamps them. Without this, a
  // pass whose owed rows all fit under the cap reports remaining 0 and
  // the sweep closes as list_drained with those rows silently abandoned
  // (Bugbot on #2577). The retry is bounded: progress resets it, but a
  // zero-progress pass chained only for unstamped rows gets one retry,
  // so a portal that strips stamps on every render stops (drained or
  // no_progress, left still truthful) instead of burning the pass cap.
  // This must be decided BEFORE the first-pass failure below: a first
  // pass where every attempted label was ambiguous is exactly the
  // retryable case, and failing it there would abort the sweep before
  // the bounded retry (and before rows beyond the cap are attempted).
  const retryUnstamped =
    (fe.unstamped ?? 0) > 0 && (fe.succeeded > 0 || prior?.unstampedRetry !== true);
  if (fe.succeeded === 0 && !retryUnstamped && (passes === 1 || updated === 0)) {
    // Nothing was applied in the whole sweep, so failing the run is
    // retry-safe, and a selector or portal that broke for EVERY card
    // must stay loud. That covers a plain all-failed first pass
    // (unstamped 0: broken selectors fail immediately) and the bounded
    // unstamped retry also applying nothing: deferring the loud failure
    // for one re-stamp pass must not turn it into a quiet drained or
    // no_progress finish. Once anything has been updated, a zero pass
    // instead ends as no_progress below, since the run is no longer
    // cleanly retryable from scratch.
    return { kind: "fail_first_pass", attempted: fe.items - fe.remaining, error: fe.errors[0] ?? "" };
  }
  if (fe.remaining === 0 && !retryUnstamped) {
    return { kind: "done", passes, updated, left, terminal: "list_drained" };
  }
  if (fe.succeeded === 0 && !retryUnstamped) {
    return { kind: "done", passes, updated, left, terminal: "no_progress" };
  }
  if (passes >= maxPasses) {
    return { kind: "done", passes, updated, left, terminal: "pass_cap" };
  }
  const processed = [
    ...new Set([...(prior?.processed ?? []), ...(fe.processedIdentities ?? [])])
  ].slice(0, 200);
  return {
    kind: "continue",
    progress: {
      passes,
      updated,
      lastLeft: left,
      ...(processed.length ? { processed } : {}),
      // A zero-success pass only reaches continue via the unstamped retry
      // above, so flag it to bound that retry to one consecutive pass.
      ...(fe.succeeded === 0 ? { unstampedRetry: true } : {})
    }
  };
}
