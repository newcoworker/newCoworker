/**
 * ACTION mode engine for the AiFlow render service.
 *
 * Split out of server.mjs so it can be exercised by `tests/aiflow-render-actions.test.ts`
 * without booting Express or Chromium: everything here takes a Playwright `page`
 * as a parameter and never touches module-level browser state. server.mjs owns
 * the HTTP surface, the browser pool, login, and EXTRACT mode; this file owns
 * "run the owner-authored click/fill sequence".
 *
 * The contract server.mjs depends on:
 *   parseActions(raw)         -> normalized actions array, or null when malformed
 *   performActions(page, a)   -> { completed } | { completed, error }
 *   condenseError(msg)        -> bounded error string that keeps the reason
 */

import { createHash } from "node:crypto";
import { decideBrowseHeal, expectedOutcomeNeedles, pageShowsExpected } from "./browse_heal.mjs";

// Per-navigation timeout. Also the ceiling on the post-action network-quiet wait.
export const NAV_TIMEOUT_MS = Number(process.env.AIFLOW_RENDER_TIMEOUT_MS ?? 30000);

/**
 * What `page.goto` waits for before returning.
 *
 * NOT "networkidle", which is what it used to be, because on a page that polls
 * (websockets, analytics beacons, an SPA that long-polls) the network never
 * goes quiet for 500ms and goto THROWS at NAV_TIMEOUT_MS. That is a hard
 * `render_failed` for a page that was perfectly readable: HomeLight's portal
 * timed out this way repeatedly on lead reads, retried, and the runs then
 * completed fine.
 *
 * Raising the timeout cannot fix it (a page that never idles never idles, and
 * three navigations x 30s already sits against a 120s worker abort and a ~100s
 * Cloudflare 524 ceiling). Instead the network-quiet wait moved into
 * settlePage() as a best-effort, non-throwing step, so a page that DOES idle
 * behaves exactly as before and one that never does proceeds with whatever
 * rendered. settlePage runs immediately after every navigation below, and its
 * innerText poll was always the real "is this SPA painted" signal anyway.
 *
 * Moved here from server.mjs with performForEach, which navigates into each
 * href row; server.mjs imports it back.
 */
export const NAV_WAIT_UNTIL = "domcontentloaded";

// ACTION mode: per-action click/fill timeout and a hard cap on sequence length
// (mirrors the worker-side schema cap so a hand-crafted request can't loop).
export const ACTION_TIMEOUT_MS = Number(process.env.AIFLOW_ACTION_TIMEOUT_MS ?? 10_000);
export const MAX_ACTIONS = 15;
// Upper bound on click_text_while_present iterations so a perpetually-present
// target (or a re-rendering label) can never spin forever.
export const MAX_WHILE_PRESENT_CLICKS = Number(process.env.AIFLOW_MAX_WHILE_PRESENT_CLICKS ?? 10);
// Shorter per-probe timeout for the "can the target still take a click?" check:
// once the button is gone (or has gone inert) we want to fall through quickly,
// not wait the full ACTION_TIMEOUT_MS for a locator that will never resolve.
export const WHILE_PRESENT_PROBE_MS = Number(process.env.AIFLOW_WHILE_PRESENT_PROBE_MS ?? 2_000);
/**
 * Hard cap on forEachLink list items so one request can't enumerate an
 * unbounded page of links and run the action sequence hundreds of times.
 *
 * Lowered 25 -> 6 on 2026-08-17, because 25 was never deliverable. The WHOLE
 * loop runs inside a SINGLE HTTP response, and that response crosses a
 * Cloudflare Tunnel whose ingress rules carry no `originRequest` block
 * (`src/lib/cloudflare/tunnel.ts` writes hostname and service, nothing else),
 * so it inherits Cloudflare's default ~100s 524 timeout. Measured on Amy
 * Laidlaw's completed Clever sweeps, cost is about 5s fixed plus 13s per lead:
 *
 *   items 1 -> 20.0s | 2 -> 32.0s | 3 -> 45.4s | 4 -> 59.0s | 5 -> 60.0s
 *
 * so 25 items is ~330s, more than three times the edge budget. The old cap was
 * a generous fiction sitting behind a ceiling nobody had hit yet, only because
 * the largest sweep the fleet had ever run was 5 leads at 60s. Six items is
 * ~83s, which fits with headroom.
 *
 * A 524 is strictly worse than a truncation: the worker classifies a non-2xx
 * from the edge as transient and RETRIES the step, so a timed-out pass re-runs
 * its action sequence on every row it already submitted. Truncation, by
 * contrast, is reported honestly (see capForEachList: the skipped tail counts
 * as `failed`, carries an explicit error, AND is reported as `remaining`).
 *
 * This cap is the PER-PASS chunk size, not the coverage limit. A backlog
 * larger than one pass is drained by the ai-flow-worker chaining passes: it
 * reads `remaining` off the response, defers the run, and re-enters the same
 * step for the next slice (updated cards leave the portal's "Needs Action"
 * list, so re-listing yields only what is still owed). Raising this number is
 * still the wrong fix for a big backlog: it just moves the failure from
 * "honestly chunked" to "timed out halfway and then did it twice".
 */
export const MAX_FOREACH_ITEMS = Number(process.env.AIFLOW_MAX_FOREACH_ITEMS ?? 6);
/** Debug-max frames returned in one render response. Past this, capture stops. */
export const DEBUG_MAX_RESPONSE_FRAMES = 16;
/** About 10 MB of debug frames in one render response, on top of the run budget. */
export const DEBUG_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
/**
 * Playwright mask for a debug shot. It covers inputs (including a password
 * shown as text), textareas, selects, and contenteditable regions. The mask
 * is drawn on the image only. The page itself is not changed, so a later
 * step screenshot or email screenshot stays sharp.
 */
const DEBUG_MASK_SELECTOR = "input, textarea, select, [contenteditable]";
/**
 * A hung screenshot must not stall the action it is observing.
 * Passed to Playwright as the screenshot timeout so the in-flight shot is
 * cancelled, not merely abandoned while the next action waits behind it.
 */
export const DEBUG_CAPTURE_TIMEOUT_MS = 3000;

/** How much of a failed portal API body is kept on the step error. */
export const API_FAILURE_BODY_MAX = 180;
/** How many body reads one render will start. The rest stay a status line. */
export const API_FAILURE_BODY_CAP = 8;
/** How long a render will wait for those bodies before answering anyway. */
export const API_FAILURE_BODY_WAIT_MS = 1500;

/**
 * Whether a request is on the same site as the page the browser is showing.
 * `api.listwithclever.com` matches a page on `agents.listwithclever.com`.
 * Mapbox, LaunchDarkly, and Sentry do not. The last two hostname labels are
 * the site: `example.co.uk` would be too wide, and these portals are not that.
 */
export function samePortalApiHost(pageUrl, requestUrl) {
  let pageHost = "";
  let reqHost = "";
  try {
    pageHost = new URL(String(pageUrl)).hostname.toLowerCase();
    const req = new URL(String(requestUrl));
    if (req.protocol !== "https:" && req.protocol !== "http:") return false;
    reqHost = req.hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!pageHost || !reqHost) return false;
  const rootOf = (host) => {
    const parts = host.split(".").filter(Boolean);
    return parts.length >= 2 ? parts.slice(-2).join(".") : host;
  };
  const root = rootOf(pageHost);
  return reqHost === root || reqHost.endsWith(`.${root}`);
}

function settleWithin(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    Promise.resolve(promise).then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      () => {
        clearTimeout(timer);
        resolve();
      }
    );
  });
}

/**
 * Wait for body reads already started. A read that is still going when the
 * budget ends is abandoned, so a stalled body cannot hold the render until
 * the worker times out. Reads that start during the wait are included while
 * the budget remains. Anything left after the budget is dropped.
 */
export async function flushDiagnosticBodies(diag, waitMs = API_FAILURE_BODY_WAIT_MS) {
  if (!diag || !Array.isArray(diag.pendingBodies) || diag.pendingBodies.length === 0) return;
  const budget = Number(waitMs);
  const limit = Number.isFinite(budget) && budget > 0 ? budget : API_FAILURE_BODY_WAIT_MS;
  const started = Date.now();
  while (diag.pendingBodies.length > 0) {
    const left = limit - (Date.now() - started);
    if (left <= 0) break;
    const batch = diag.pendingBodies.splice(0, diag.pendingBodies.length);
    await Promise.all(batch.map((pending) => settleWithin(pending, left)));
  }
  diag.pendingBodies = [];
}

/** One line of a 4xx/5xx body: whitespace collapsed, then cut. */
export function clipFailedApiBody(raw) {
  return String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, API_FAILURE_BODY_MAX);
}

/**
 * Put the body on the status line and keep the body when the line is long.
 * The status line is clipped first so ` body: ...` still fits in `max`.
 */
export function withFailedApiBody(statusLine, body, max = 300) {
  const line = String(statusLine ?? "");
  const clipped = clipFailedApiBody(body);
  if (!clipped) return line;
  const suffix = ` body: ${clipped}`;
  const room = Math.max(0, max - suffix.length);
  return `${line.slice(0, room)}${suffix}`.slice(0, max);
}

/**
 * JPEG of the page. `mask` adds the debug overlay and does not write styles.
 * Returns base64, or throws so the caller can treat a failed shot as null.
 */
export async function capturePageJpeg(page, opts) {
  // A debug capture must not run page JavaScript to measure the document.
  // Playwright's evaluate timeout only waits until the element is attached.
  // Once the callback runs, it is not cancelled, so a layout read keeps the
  // next action queued after captureWithin has already stopped waiting.
  // The screenshot itself is a browser command and does honor timeout and signal.
  const bounded = opts.timeoutMs > 0;
  let size;
  if (bounded) {
    const viewport = typeof page.viewportSize === "function" ? page.viewportSize() : null;
    size = {
      width: viewport && viewport.width ? viewport.width : 1280,
      height: viewport && viewport.height ? viewport.height : 720
    };
  } else {
    size = await page.evaluate(() => ({
      width: Math.min(document.documentElement.scrollWidth || 1280, 1920),
      height: document.documentElement.scrollHeight || 720
    }));
  }
  const buf = await page.screenshot({
    type: "jpeg",
    quality: opts.quality,
    clip: {
      x: 0,
      y: 0,
      width: Math.max(size.width || 0, 320),
      height: Math.max(Math.min(size.height || 0, opts.maxHeight), 240)
    },
    ...(opts.mask ? { mask: [page.locator(DEBUG_MASK_SELECTOR)] } : {}),
    ...(bounded ? { timeout: opts.timeoutMs } : {}),
    ...(opts.signal ? { signal: opts.signal } : {})
  });
  return buf.toString("base64");
}

/**
 * A short HTML snapshot for debug max.
 *
 * Full outerHTML is one uncancelable page callback: Playwright does not abort
 * it once it has started, so a large document keeps the next action queued.
 * This walk stops after a fixed node count and a character cap, and it skips
 * long attribute values. Every element is closed. The uploader drops the body
 * of a script, style, textarea, contenteditable, or selected option through
 * the matching close tag, and an unclosed tag would swallow the rest of the page.
 */
export function debugPageHtml(root, maxChars) {
  const cap = typeof maxChars === "number" && maxChars > 0 ? Math.floor(maxChars) : 0;
  if (!root || cap === 0) return "";
  const maxNodes = 2000;
  const voidTags = {
    area: 1, base: 1, br: 1, col: 1, embed: 1, hr: 1, img: 1,
    input: 1, link: 1, meta: 1, param: 1, source: 1, track: 1, wbr: 1
  };
  let out = "";
  let nodes = 0;

  function write(node, reserved) {
    const limit = cap - reserved;
    if (!node || typeof node !== "object") return;
    if (nodes >= maxNodes || out.length >= limit) return;
    nodes += 1;
    if (node.nodeType === 3) {
      const text = typeof node.textContent === "string" ? node.textContent : "";
      out += text.slice(0, limit - out.length);
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = String(node.tagName || "div").toLowerCase();
    let open = "<" + tag;
    const attrs = node.attributes;
    const count = attrs && typeof attrs.length === "number" ? attrs.length : 0;
    for (let i = 0; i < count && open.length < limit - out.length; i++) {
      const attr = attrs[i];
      if (!attr || typeof attr.name !== "string") continue;
      const value = typeof attr.value === "string" ? attr.value : "";
      if (value.length > 80) continue;
      const safe = value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
      open += " " + attr.name + "=\"" + safe + "\"";
    }
    open += ">";
    if (voidTags[tag]) {
      if (open.length <= limit - out.length) out += open;
      return;
    }
    const close = "</" + tag + ">";
    if (open.length + close.length > limit - out.length) return;
    out += open;
    const kids = node.childNodes;
    const kidCount = kids && typeof kids.length === "number" ? kids.length : 0;
    for (let i = 0; i < kidCount; i++) {
      if (out.length + close.length >= limit) break;
      write(kids[i], reserved + close.length);
    }
    out += close;
  }

  write(root, 0);
  return out;
}

function debugFrameCost(frame) {
  if (!frame || typeof frame !== "object") return 0;
  const shot = typeof frame.screenshotBase64 === "string" ? frame.screenshotBase64.length : 0;
  const html = typeof frame.pageSource === "string" ? frame.pageSource.length : 0;
  return Math.ceil(shot * 0.75) + html;
}

/**
 * One debug-max capture callback for a render response.
 *
 * Stops before taking another shot once the byte budget or the frame cap
 * is used up. A frame that does not fit marks the budget exhausted, so later
 * actions do not keep screenshotting a page they will throw away.
 * An aborted signal (the caller timed the capture out) does not charge the
 * budget: the discarded shot must not consume room a later action needs.
 */
export function boundDebugCapture(captureFrame, budgetBytes) {
  const requested = Number.isFinite(budgetBytes) && budgetBytes > 0 ? budgetBytes : 0;
  const ceiling = Math.min(requested, DEBUG_MAX_RESPONSE_BYTES);
  let used = 0;
  let frames = 0;
  return async (page, signal) => {
    if (signal?.aborted || frames >= DEBUG_MAX_RESPONSE_FRAMES || used >= ceiling) return null;
    const frame = await captureFrame(page, signal);
    if (signal?.aborted || !frame) return null;
    const cost = debugFrameCost(frame);
    if (cost <= 0) return null;
    if (used + cost > ceiling) {
      used = ceiling;
      return null;
    }
    used += cost;
    frames += 1;
    return frame;
  };
}

/**
 * Run a debug capture without letting it fail or stall the action.
 * A timeout or a throw becomes null. The action's own result is unchanged.
 */

export async function captureWithin(capture, page) {
  if (typeof capture !== "function") return null;
  const ac = new AbortController();
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(() => capture(page, ac.signal)),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          ac.abort();
          resolve(null);
        }, DEBUG_CAPTURE_TIMEOUT_MS);
      })
    ]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Slice a forEachLink href list to the per-pass cap, reporting the cut.
 *
 * Pure and exported so the truncation arithmetic the worker's chaining
 * depends on is pinned by tests: `remaining` is what tells the worker another
 * pass is owed, and `capNote` is the human-readable error the skipped tail
 * shows up as (kept inside `failed` for older workers that predate chaining).
 */
export function capForEachList(hrefs) {
  const total = hrefs.length;
  const kept = hrefs.slice(0, MAX_FOREACH_ITEMS);
  const remaining = total - kept.length;
  return {
    kept,
    remaining,
    capNote:
      remaining > 0
        ? `forEachLink matched ${total} items; capped at ${MAX_FOREACH_ITEMS}, ${remaining} not processed`
        : null
  };
}

/**
 * Stable per-row identity for a forEachLink sweep, so a row that STAYS in
 * the list after being updated is never updated twice.
 *
 * Why this exists: the worker chains passes (cap 6 per response) and each
 * pass re-lists from a fresh page load. Updated rows were assumed to leave
 * the list, so re-listing yielded only what was still owed. That assumption
 * broke on Clever's "This week" tab (2026-12-17): posting an update sets
 * the follow-up 7 days out, which is still due later this week, so the 10
 * listed deals stayed listed and 6 passes posted 36 updates against them.
 * The only processed mark was a page-local dataset flag, lost on reload.
 *
 * The fix is run-scoped and identity-keyed, never position-keyed: this
 * service reports the identity hash of every row it successfully processed,
 * the worker carries those hashes in its cross-pass progress, and later
 * passes send them back as a skip list. Rows are filtered against the skip
 * list BEFORE the per-pass cap, so a pass always spends its 6 slots on rows
 * not yet done. Only SUCCEEDED rows are reported: a failed row keeps its
 * existing retry-on-a-later-pass semantics (and the no-progress stop).
 *
 * Identity, strongest first (see assignForEachIdentities):
 *   1. the row's href, normalized (fragment and token-ish query params
 *      dropped, so a rotating session param cannot resurrect a done row);
 *   2. a strong data-*-id / element id on the row or its list container
 *      (UUID-shaped or long). Short values like row-1 / deal-101 are
 *      ignored: they are as likely to be list positions as deal ids, and a
 *      position-keyed identity would skip the wrong deal after a reorder;
 *   3. a non-contact link nested in the row container (the deal page);
 *      For 2 and 3, uniqueness is judged against the FULL unfiltered DOM
 *      snapshot, never the filtered rows this pass acts on: whether a
 *      strong id or link is unique among the FILTERED set depends on
 *      which sibling rows the name/marker/skip filters kept, so gating on
 *      that flips a processed row between id:/link: and text: when a
 *      sibling leaves or joins the filtered set, the stored hash stops
 *      matching, and the deal is updated again (Bugbot on #2577). A value
 *      unique in the whole DOM stands alone, so arbitrary wording changes
 *      outside the volatile fragments cannot resurrect a processed row
 *      either (the always-on text suffix did exactly that). Only a value
 *      shared by 2+ DOM rows (a generic agent id or profile link on every
 *      row) carries the text identity from 4 as a suffix, which keeps
 *      distinct rows from collapsing into one identity;
 *   4. normalized row text plus normalized container text, with volatile
 *      fragments stripped (due dates, "awaiting update" badges, relative
 *      day counts): posting the update changes exactly those fragments, so
 *      keeping them would change the identity of the row we just did. The
 *      container half is what tells two same-label rows apart (same name,
 *      different address/price in the surrounding list item).
 *
 * Identities leave this process only as SHA-256 hashes (truncated): the
 * worker persists them in run context between passes, and lead names do not
 * belong in run context or logs. Exact-duplicate identities within one
 * snapshot still dedupe to one row, as before: a deal rendered twice (the
 * Today and This week panels both in the DOM) is one deal, and two rows
 * with no distinguishing text or id at all are indistinguishable from that.
 */
const FOREACH_VOLATILE_TEXT_RES = [
  /\bdue (?:today|tomorrow|overdue|in \d+ days?)\b/g,
  /\bdue on (?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* \d{1,2}(?:,? \d{4})?\b/g,
  /\bin \d+ days?\b/g,
  /\b\d+ days? (?:ago|left|overdue)\b/g,
  /\boverdue\b/g,
  /\bawaiting (?:an )?update\b/g,
  /\bneeds? (?:an )?update\b/g,
  /\bupdate (?:due|needed|requested)\b/g,
  /\b\d{1,2} \d{1,2} \d{2,4}\b/g,
  /\b\d{1,2} \d{2} (?:am|pm)\b/g,
  /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* \d{1,2}(?:,? \d{4})?\b/g,
  /\b(?:today|tomorrow)\b/g
];

/** Lowercase, collapse whitespace, strip volatile due/badge fragments. */
export function normalizeForEachRowText(text) {
  // Punctuation goes too: "Awaiting update, due in 3 days" and "Due in 7
  // days" must normalize to the same remainder, comma and all.
  let out = String(text ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ");
  for (const re of FOREACH_VOLATILE_TEXT_RES) out = out.replace(re, " ");
  return out.replace(/\s+/g, " ").trim();
}

const FOREACH_ROTATING_PARAM_WORDS = new Set([
  "token",
  "auth",
  "session",
  "signature",
  "sig",
  "expires",
  "secret"
]);

/**
 * Known lowercase compound credential params, matched EXACTLY against the
 * separator-stripped lowercase name. Whole-word matching alone misses
 * these: sessionid, jsessionid, and authtoken contain no snake/kebab/camel
 * boundary to split on, so they survived normalization and a rotating
 * value resurrected a processed row (Bugbot on #2577). Exact match only,
 * never substring: assigned, author, and signal stay intact.
 */
const FOREACH_ROTATING_PARAM_COMPOUNDS = new Set([
  "sessionid",
  "jsessionid",
  "phpsessid",
  "aspsessionid",
  "sessionkey",
  "authtoken",
  "accesstoken",
  "idtoken",
  "refreshtoken",
  "bearertoken",
  "csrftoken",
  "xsrftoken",
  "authkey",
  "apikey",
  "xapikey",
  "secretkey",
  "clientsecret",
  "privatekey",
  "signingkey",
  "xamzsignature",
  "xamzcredential",
  "xamzsecuritytoken"
]);

/**
 * Is this query param a rotating credential? Matched on whole words only
 * (snake/kebab/camel boundaries) or as an exact known lowercase compound,
 * never substrings: a substring test strips stable params like assigned,
 * author, or signal, and distinct rows that differ only in one of those
 * collapse into a single identity (Bugbot on #2577). authToken,
 * session_id, sessionid, x-amz-signature, and expires_at still go.
 */
function isRotatingForEachParam(name) {
  const compact = String(name).toLowerCase().replace(/[^a-z0-9]/g, "");
  if (FOREACH_ROTATING_PARAM_COMPOUNDS.has(compact)) return true;
  const words = String(name)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return words.some((w) => FOREACH_ROTATING_PARAM_WORDS.has(w));
}

/**
 * Normalize a row href for identity: drop the fragment and token-ish query
 * params (they rotate between page loads), sort the rest. An unparseable
 * href is used verbatim (trimmed); it still dedupes identical rows.
 */
export function normalizeForEachHref(href) {
  const raw = String(href ?? "").trim();
  try {
    const url = new URL(raw);
    url.hash = "";
    const kept = [...url.searchParams.entries()]
      .filter(([k]) => !isRotatingForEachParam(k))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    url.search = "";
    for (const [k, v] of kept) url.searchParams.append(k, v);
    return url.toString();
  } catch {
    return raw;
  }
}

/** The hash form of a row identity: what crosses to the worker and back. */
export function hashForEachIdentity(identity) {
  return createHash("sha256").update(String(identity)).digest("hex").slice(0, 32);
}

/**
 * Assign each snapshot row its identity string (see the block comment
 * above). Rows are the raw parts the snapshot evaluate collects:
 * { text, href, linkHref, idAttr, containerText }. `unfilteredRows` is
 * the full DOM snapshot before name/marker/skip filtering; strong-id and
 * nested-link uniqueness is judged against it. Pure and exported so the
 * collision rules are pinned by unit tests without a browser.
 */
function isStrongForEachIdAttr(idAttr) {
  const value = String(idAttr ?? "").slice(String(idAttr ?? "").indexOf("=") + 1);
  return (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ||
    /^\d{12,}$/.test(value) ||
    (value.length >= 16 && /\d/.test(value) && /[a-z]/i.test(value))
  );
}

export function assignForEachIdentities(rows, unfilteredRows = rows) {
  // Uniqueness counts come from the FULL unfiltered DOM snapshot, never
  // from `rows` (the filtered set this pass acts on): a sibling the
  // name/marker/skip filters dropped this pass is still in the DOM, so
  // its presence must keep a shared id/link suffixed, and its absence
  // from the filtered set must not flip the identity form between passes
  // (see the block comment above). A value unique in the whole DOM needs
  // no text suffix, which is what makes the identity survive arbitrary
  // wording changes when the update posts.
  const idCounts = new Map();
  const linkCounts = new Map();
  for (const row of unfilteredRows) {
    if (row.idAttr && isStrongForEachIdAttr(row.idAttr)) {
      idCounts.set(row.idAttr, (idCounts.get(row.idAttr) ?? 0) + 1);
    }
    if (row.linkHref) {
      const link = normalizeForEachHref(row.linkHref);
      linkCounts.set(link, (linkCounts.get(link) ?? 0) + 1);
    }
  }
  return rows.map((row) => {
    if (row.href) return `href:${normalizeForEachHref(row.href)}`;
    const textKey = normalizeForEachRowText(row.text).slice(0, 160);
    const containerKey = normalizeForEachRowText(row.containerText).slice(0, 240);
    const textIdentity =
      containerKey && containerKey !== textKey
        ? `text:${textKey}|${containerKey}`
        : `text:${textKey}`;
    if (row.idAttr && isStrongForEachIdAttr(row.idAttr)) {
      return (idCounts.get(row.idAttr) ?? 0) > 1
        ? `id:${row.idAttr}|${textIdentity}`
        : `id:${row.idAttr}`;
    }
    const link = row.linkHref ? normalizeForEachHref(row.linkHref) : null;
    if (link) {
      return (linkCounts.get(link) ?? 0) > 1 ? `link:${link}|${textIdentity}` : `link:${link}`;
    }
    return textIdentity;
  });
}
/**
 * How long a SINGLE `click_text` waits for its control to turn up before
 * concluding the page does not have one.
 *
 * Every match strategy below asks `.count()`, which resolves against the DOM as
 * it stands right now. On a client-rendered portal that is a race: the shell
 * paints, the settle wait sees the network go quiet, and the button the action
 * is looking for is mounted a moment later by hydration. The action then failed
 * with "no matching control on the page" while the saved page artifact shows
 * the control plainly there, which is what made the failure so confusing to
 * diagnose. Amy Laidlaw's Clever accept step hit this on 2026-08-06: the run
 * dead-lettered at step 1 with the Accept button present in its own artifact.
 * It happened again on her HomeLight portal-note step (run 39f53cb7,
 * 2026-09-11): `click_text "Referrals"` failed after a 3.5-hour park and a
 * fresh login, and the failure screenshot still showed
 * `<a href="/referrals">Referrals</a>`. settlePage returns once the BODY has
 * text, so the claim-page copy can paint while the header is still hydrating.
 * 5s was not enough for that post-login header; 15s is. A later live probe
 * of the same shortlink clicked the text just fine.
 *
 * Deliberately NOT applied to `click_text_while_present`, where zero matches is
 * how the loop knows it is finished.
 */
export const CLICK_TEXT_APPEAR_MS = Number(process.env.AIFLOW_CLICK_TEXT_APPEAR_MS ?? 15_000);
/**
 * Total time a DRY RUN may spend waiting for controls to mount, across the
 * whole sequence. See checkActions for why this is shared rather than
 * per-action: 15 absent actions at CLICK_TEXT_APPEAR_MS each would not fit
 * inside the tunnel's ~100s response ceiling.
 */
export const CHECK_TOTAL_APPEAR_MS = Number(process.env.AIFLOW_CHECK_TOTAL_APPEAR_MS ?? 30_000);
/** Gap between re-checks while waiting for a control to mount. */
export const CLICK_TEXT_APPEAR_POLL_MS = Number(
  process.env.AIFLOW_CLICK_TEXT_APPEAR_POLL_MS ?? 250
);
/**
 * How long a post-action expectation (`expectText`) waits for the page to show
 * the expected marker before the step is reported as failed.
 *
 * Why this exists: on 2026-08-16 Amy's HomeLight `claim_click` resolved the
 * real claim button, Playwright delivered the click, `actionsCompleted` said 1,
 * and HomeLight's backend never registered the claim (Telnyx shows no callback
 * until a human clicked the same button by hand). A dispatched click is not an
 * applied click on a hydrating SPA, so a consequential action needs to assert
 * the page's AFTER state, not just that no exception was thrown.
 */
export const EXPECT_TEXT_TIMEOUT_MS = Number(process.env.AIFLOW_EXPECT_TEXT_TIMEOUT_MS ?? 10_000);

/**
 * Wait for `text` to appear (case-insensitive) in the page's VISIBLE text.
 * Visible text on purpose, not raw HTML: the expectation asserts what a person
 * would now see ("We're calling you at ..."), and matching markup would pass on
 * templates that never rendered. Returns true when the marker appeared, false
 * on timeout; a blank marker is vacuously true. Never throws.
 */
export async function waitForExpectedText(page, text, timeoutMs = EXPECT_TEXT_TIMEOUT_MS) {
  const needle = String(text ?? "")
    .trim()
    .toLowerCase();
  if (!needle) return true;
  try {
    await page.waitForFunction(
      (n) => (document.body?.innerText ?? "").toLowerCase().includes(n),
      needle,
      { timeout: timeoutMs }
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * How long a forEachLink sweep waits for the first list row to attach before
 * it snapshots the list.
 *
 * Why this exists: on 2026-11-18 Amy Laidlaw's "Clever Update Leads" flow
 * opened the portal through Chris's interstitial magic link, landed on the
 * right list page (the run's finalUrl proved it), and still posted 0 of 25:
 * settlePage passes once the loading shell has >40 chars of text, and
 * performForEach then snapshots `querySelectorAll` synchronously, before
 * React hydrates the InfiniteList. The same run a week earlier via the direct
 * portal URL posted 25 of 25. A click's appear wait (CLICK_TEXT_APPEAR_MS)
 * already covers this class of bug for actions; the list snapshot had no
 * equivalent. Same 15s budget, same best-effort shape: a list that genuinely
 * has no rows still reports 0 items instead of hanging.
 */
export const FOREACH_LINK_APPEAR_MS = Number(
  process.env.AIFLOW_FOREACH_LINK_APPEAR_MS ?? 15_000
);

/**
 * Wait for the first element matching a forEachLink selector to attach to the
 * DOM. Returns true when at least one row appeared, false on timeout; never
 * throws. "Attached", not "visible": the snapshot only reads hrefs out of the
 * DOM, and a row below the fold is attached long before it is visible.
 */
export async function waitForForEachLinks(page, selector, timeoutMs = FOREACH_LINK_APPEAR_MS) {
  try {
    await page.locator(selector).first().waitFor({ state: "attached", timeout: timeoutMs });
    return true;
  } catch {
    return false;
  }
}

/**
 * How long a forEachLink sweep waits, after the first row attaches, for the
 * row count to stop growing before it snapshots the list.
 *
 * Why this exists: the first-row wait alone only proves the list STARTED
 * hydrating. A React InfiniteList (Clever's portal list) appends rows in
 * batches as its chunks arrive, so snapshotting the moment the first row
 * attaches can still count a partially-hydrated list (5 of 25) and report
 * success on a partial sweep. The sweep must also wait until no new rows
 * have appeared for this window, so a list still growing is not counted
 * early. One second: long enough to bridge chunk gaps, short enough that a
 * genuinely stable list costs ~1s, not the full appear budget.
 */
export const FOREACH_LINK_STEADY_MS = Number(
  process.env.AIFLOW_FOREACH_LINK_STEADY_MS ?? 1_000
);

/**
 * How often the steady-row wait re-counts the list while waiting for it to
 * stop growing. Short enough that the steady window is measured tightly,
 * long enough that a sweep does not hammer the page with counts.
 */
export const FOREACH_LINK_STEADY_POLL_MS = Number(
  process.env.AIFLOW_FOREACH_LINK_STEADY_POLL_MS ?? 250
);

/**
 * How far before the deadline a first-row wait may return early and still
 * count as having consumed its budget.
 *
 * Why this exists: a Playwright waitFor can return a few ms before its
 * timeout (timer granularity), and the old code compared elapsed time
 * against the remaining budget, two different clocks, so a wait returning
 * 1ms early on a 50ms budget labeled a truly empty list a timeout (main
 * went red on CI run 44860525692 after #2281 merged). Classification is
 * against the deadline: a wait that ends within this window of the
 * deadline consumed its budget, so the list is confirmed empty; a wait
 * that ends clearly before the deadline (fail-fast, page error) stays a
 * timeout. 25ms is far above timer granularity and far below any real
 * budget, so the two cases stay cleanly separated.
 */
export const FOREACH_LIST_WAIT_SLACK_MS = 25;

/**
 * REDEPLOY MARKER: merging this file does NOT ship it.
 *
 * vps/aiflow-render runs as a per-tenant sidecar container built from a
 * manually redeployed tree, not from main: after this change merges, each
 * tenant's sidecar must be redeployed before its sweeps wait at all, with
 * `tsx debug/redeploy-aiflow-render.ts --business-id <uuid>` (Amy Laidlaw:
 * 621a5b0d-c2ad-449f-9d74-9d50e7b27fa3). A sweep that still posts 0 of 25
 * after merge almost certainly means the redeploy has not happened yet;
 * check the sidecar's deployed commit before re-investigating the wait.
 * Tests pin this marker (tests/aiflow-render-actions.test.ts) so a future
 * edit cannot silently drop the reminder.
 */
export const FOREACH_LIST_WAIT_REDEPLOY_NOTE =
  "REDEPLOY REQUIRED: vps/aiflow-render ships on a manual per-tenant sidecar redeploy, not on merge. Run `tsx debug/redeploy-aiflow-render.ts --business-id <uuid>` after merging (Amy Laidlaw: 621a5b0d-c2ad-449f-9d74-9d50e7b27fa3).";

/**
 * Wait for a forEachLink list to hydrate AND stop growing, under a single
 * overall budget. Returns an outcome object, never throws:
 *
 *   { appeared, rows, stable, timedOut, waitedMs, empty }
 *
 * - appeared: at least one matching row attached before the budget ran out.
 * - rows: the row count seen when the wait ended (0 when nothing appeared).
 * - stable: the count held still for FOREACH_LINK_STEADY_MS before the
 *   budget ran out. True for a confirmed-empty list too: 0 rows held still
 *   for the whole budget. False when the list was still growing at the
 *   deadline.
 * - timedOut: the budget ran out while rows were still growing, so the
 *   snapshot may be partial. False for a confirmed-empty list: when the
 *   full budget passes with 0 rows, the list is empty, not timed out.
 *   Also true when the first-row wait ends clearly before the deadline
 *   (fail-fast or page error), since the list was never confirmed.
 * - waitedMs: wall-clock time the wait consumed.
 * - empty: true when the full budget passed with 0 rows, a confirmed-empty
 *   list. False otherwise.
 *
 * The two waits share ONE budget (FOREACH_LINK_APPEAR_MS, 15s by default):
 * the first-row wait consumes what it needs and the steady wait gets the
 * remainder, so a slow-to-start list that then grows in batches can never
 * hold the sweep longer than the budget. Best effort throughout: a page
 * that errors mid-wait reports what it saw instead of throwing.
 */
export async function waitForForEachListSettled(
  page,
  selector,
  timeoutMs = FOREACH_LINK_APPEAR_MS,
  opts = {}
) {
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(0, timeoutMs);
  // Test seam only: unit tests pass a tiny steady window so they do not pay
  // the production 1s stability window per case. Production callers omit it.
  const steadyMs = opts.steadyMs ?? FOREACH_LINK_STEADY_MS;
  const pollMs = opts.pollMs ?? FOREACH_LINK_STEADY_POLL_MS;
  const outcome = (partial) => ({
    appeared: false,
    rows: 0,
    stable: false,
    timedOut: false,
    waitedMs: Date.now() - startedAt,
    empty: false,
    ...partial
  });
  try {
    const remainingFirst = deadline - Date.now();
    if (remainingFirst <= 0) {
      return outcome({ appeared: false, rows: 0, stable: false, timedOut: true });
    }
    // A Playwright timeout of 0 disables the timeout (waits forever), so a
    // zero remaining budget must skip the wait instead of passing 0 through.
    const firstRow = await waitForForEachLinks(page, selector, remainingFirst);
    if (!firstRow) {
      // No row attached. Only a full budget with 0 rows confirms an empty
      // list: when the page errored mid-wait the wait returns early, the
      // list was never confirmed, and that stays a timeout. Classify
      // against the DEADLINE, not against the remaining budget: elapsed
      // time and remaining budget are two different clocks, and comparing
      // them mislabels a wait that returns a few ms early as a timeout
      // (main went red on CI run 44860525692). A wait that ends within
      // FOREACH_LIST_WAIT_SLACK_MS of the deadline consumed its budget,
      // so the list is confirmed empty. timedOut is reserved for a list
      // still growing at the deadline (or an unconfirmed wait), so a
      // genuinely empty sweep finishes as list_drained instead of failing
      // as fail_collect (Bugbot discussion_r4649856064).
      if (deadline - Date.now() > FOREACH_LIST_WAIT_SLACK_MS) {
        return outcome({ appeared: false, rows: 0, stable: false, timedOut: true });
      }
      return outcome({ appeared: false, rows: 0, stable: true, timedOut: false, empty: true });
    }
    let lastCount = 0;
    try {
      lastCount = await page.locator(selector).count();
    } catch {
      lastCount = 0;
    }
    let previousCount = lastCount;
    let stableSince = Date.now();
    while (Date.now() < deadline) {
      let count;
      try {
        count = await page.locator(selector).count();
      } catch {
        return outcome({ appeared: true, rows: lastCount, stable: false, timedOut: true });
      }
      if (count !== previousCount) {
        previousCount = count;
        lastCount = count;
        stableSince = Date.now();
      } else if (Date.now() - stableSince >= steadyMs) {
        return outcome({ appeared: true, rows: count, stable: true, timedOut: false });
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)));
    }
    // Deadline hit while rows were still arriving (or the steady window never
    // completed): report what was seen so far. The caller snapshots anyway.
    return outcome({ appeared: true, rows: lastCount, stable: false, timedOut: true });
  } catch {
    return outcome({ appeared: false, rows: 0, stable: false, timedOut: true });
  }
}

/**
 * One-line, human-readable record of a forEachLink list wait, for the run's
 * notes. The point is diagnosability: a sweep that reports 0 items because
 * the list was genuinely empty and one that reports 0 because the wait
 * timed out look identical without it. The note is diagnostic only and must
 * never land in `errors`: an empty list finishes as list_drained, not
 * fail_collect (Bugbot discussion_r4649856064). Callers record the note in
 * `notes` when the wait timed out or the snapshot found nothing; a clean,
 * stable sweep stays quiet so a weekly bulk update does not gain a noise line.
 */
export function formatForEachWaitNote(listWait, selector) {
  const waited = `${listWait?.waitedMs ?? 0}ms`;
  const rows = listWait?.rows ?? 0;
  if (!listWait?.appeared) {
    if (listWait?.timedOut) {
      // The wait ended before the budget ran out (zero budget, or the page
      // errored mid-wait), so emptiness was never confirmed.
      return (
        `forEachLink "${selector}": no rows appeared within ${waited} ` +
        `(list wait timed out before the list could be confirmed)`
      );
    }
    return (
      `forEachLink "${selector}": no rows appeared within ${waited}, ` +
      `list confirmed empty`
    );
  }
  if (listWait.timedOut) {
    return (
      `forEachLink "${selector}": list wait timed out after ${waited} with ` +
      `${rows} row(s) seen and the count still growing. Snapshot may be partial`
    );
  }
  return `forEachLink "${selector}": waited ${waited}, ${rows} row(s), count stable`;
}

// How long settlePage waits for a JS-rendered (SPA) page to actually paint
// content before we screenshot / read / act on it. networkidle alone fires on
// the empty app shell, which is why early captures came back blank-white and
// extraction returned empty fields.
const SETTLE_TIMEOUT_MS = Number(process.env.AIFLOW_SETTLE_TIMEOUT_MS ?? 8000);
const SETTLE_MIN_TEXT = Number(process.env.AIFLOW_SETTLE_MIN_TEXT ?? 40);
const SETTLE_POST_DELAY_MS = Number(process.env.AIFLOW_SETTLE_POST_DELAY_MS ?? 600);
// The network-quiet wait, moved OFF page.goto and in here. Same signal, but
// best-effort: see the note on NAV_WAIT_UNTIL. Its own (smaller) budget so
// three navigations plus three settles still fit inside the caller's ceiling.
const SETTLE_IDLE_TIMEOUT_MS = Number(process.env.AIFLOW_SETTLE_IDLE_TIMEOUT_MS ?? 6000);

/**
 * Wait for an SPA to finish painting before we capture/read/act. Best-effort
 * and bounded: a page that never fills in still proceeds after the timeout so
 * a slow render degrades to "maybe blank" rather than a hang. Steps:
 *   0) wait for the network to go quiet (what page.goto used to require), then
 *   1) wait for the `load` event (subresources), then
 *   2) poll until the body has real visible text (> SETTLE_MIN_TEXT chars), then
 *   3) a short fixed delay so late layout/fonts settle before the shot.
 * Never throws.
 *
 * Moved here from server.mjs with performForEach (below) so the loop is
 * importable and unit-testable: server.mjs calls app.listen at import time
 * and exports nothing. No behavior change in the move.
 */
export async function settlePage(page) {
  try {
    await page
      .waitForLoadState("networkidle", { timeout: SETTLE_IDLE_TIMEOUT_MS })
      .catch(() => {});
    await page.waitForLoadState("load", { timeout: SETTLE_TIMEOUT_MS }).catch(() => {});
    await page
      .waitForFunction(
        (min) => (document.body?.innerText?.trim().length ?? 0) > min,
        SETTLE_MIN_TEXT,
        { timeout: SETTLE_TIMEOUT_MS }
      )
      .catch(() => {});
    if (SETTLE_POST_DELAY_MS > 0) await page.waitForTimeout(SETTLE_POST_DELAY_MS);
  } catch {
    // A settle failure must never break the browse, proceed with whatever
    // rendered so text/screenshots still flow.
  }
}

/**
 * How long an in-place row waits for its update drawer to open after the row
 * (or its "Log update" control) is clicked, and to close after the step's
 * actions run. The drawer is a client-side mount, not a navigation, so these
 * are short; a drawer that never opens fails THAT row, not the loop.
 */
const FOREACH_DRAWER_MS = Number(process.env.AIFLOW_FOREACH_DRAWER_MS ?? 5000);
const FOREACH_DRAWER_CLOSE_MS = Number(
  process.env.AIFLOW_FOREACH_DRAWER_CLOSE_MS ?? 3000
);

/** Whether the update drawer is open on the page right now. Never throws. */
async function forEachDrawerOpen(page) {
  try {
    return await page.evaluate(() => {
      const visible = (el) => !!el && el.getClientRects().length > 0;
      // The beta drawer is a dialog; the fallback is its submit control, so a
      // drawer without dialog semantics still counts once "Save update" is up.
      // Check EVERY matching dialog, not just the first: a hidden or closed
      // dialog earlier in the DOM would otherwise hide the open drawer (the
      // first match is not visible, the fallback only knows "Save update",
      // and a drawer submitting with another label never counts as open).
      if ([...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')].some(visible)) return true;
      return [...document.querySelectorAll("button")].some(
        (b) => /save update/i.test(b.textContent || "") && visible(b)
      );
    });
  } catch {
    return false;
  }
}

/**
 * Poll for the drawer to reach the wanted state. Polling evaluate (instead of
 * waitForFunction) keeps this working on any page object with evaluate, and a
 * slow drawer mount still resolves within the budget instead of failing the
 * row on the first check.
 */
async function waitForForEachDrawer(page, wantOpen, timeoutMs) {
  const startedAt = Date.now();
  for (;;) {
    if ((await forEachDrawerOpen(page)) === wantOpen) return true;
    if (Date.now() - startedAt >= timeoutMs) return false;
    try {
      await page.waitForTimeout(200);
    } catch {
      return false;
    }
  }
}

/**
 * Act on one forEachLink row that has no usable href: click the row (or its
 * "Log update" control) to open the update drawer in place, run the step's
 * actions against the drawer, then return to the list for the next row.
 * Per-item failures are recorded but DON'T abort the loop, same as the
 * href path: a weekly bulk update shouldn't stop because one lead's drawer
 * changed.
 */
async function performForEachRowInPlace(page, forEachLink, row, actions, opts = {}) {
  // Find, mark, and click the row in ONE synchronous evaluate: a list that
  // re-renders between a find and a click could hand the click to a different
  // row, and the mark is what keeps a re-rendered list from handing the same
  // row back twice. The mark is page-local (data-nc-for-each-done) and the
  // row is re-found by its normalized-text key, so a row that leaves the list
  // after saving is never re-matched. A plain .click() (not a Playwright
  // actionability click) is deliberate: rows on a hidden tab are still real
  // to-dos, and a JS click fires their React handler whether or not the tab
  // showing them is the active one.
  let opened = false;
  try {
    opened = await page.evaluate(
      ({ sel, key, identityHash }) => {
        const norm = (s) => (s || "").trim().toLowerCase().replace(/\s+/g, " ");
        const rows = [...document.querySelectorAll(sel)];
        // Prefer the identity stamp the snapshot left on this exact element:
        // two rows can share a label, and a text search would open whichever
        // same-label row comes first. The text fallback is only for a list
        // that re-rendered and dropped the stamp, and it is safe only when
        // the key matches exactly ONE row in the live DOM, counting every
        // row the selector finds: already-processed rows (done-marked this
        // pass, or unmarked again after a reload while a skip list is
        // active) and rows the filters excluded all count, so a processed
        // same-label deal in the DOM makes the key ambiguous and blocks
        // the fallback instead of being reopened (Bugbot on #2577).
        // Judging uniqueness in the live DOM, not the snapshot, is also
        // what lets a uniquely-labelled owed row still open on a
        // continuation pass after saving row 1 re-rendered the list and
        // dropped every stamp. With an ambiguous key and no stamp, failing
        // this row beats opening the wrong deal; the failure is reported
        // as unstamped so the worker retries on a fresh pass that
        // re-snapshots and re-stamps it.
        const stamped = rows.find(
          (el) => !el.dataset.ncForEachDone && el.dataset.ncForEachId === identityHash
        );
        let rowEl = stamped;
        if (!rowEl && key) {
          const matches = rows.filter((el) => norm(el.textContent).includes(key));
          if (matches.length === 1 && !matches[0].dataset.ncForEachDone) {
            rowEl = matches[0];
          }
        }
        if (!rowEl) return false;
        rowEl.dataset.ncForEachDone = "1";
        const controls = [...rowEl.querySelectorAll("button, a, [role=button]")];
        const log = controls.find((b) => /log update/i.test(b.textContent || ""));
        (log || rowEl).click();
        return true;
      },
      {
        sel: forEachLink,
        key: row.key,
        identityHash: row.identityHash ?? ""
      }
    );
  } catch (e) {
    return {
      completed: 0,
      error: `forEachLink "${forEachLink}": could not open row "${row.text.slice(0, 80)}": ${String(e?.message ?? e)}`
    };
  }
  if (!opened) {
    // No stamp and no safe text match: the row may still be owed (a
    // re-render dropped its stamp and its label is ambiguous in the live
    // DOM), so flag it unstamped. The worker retries those on a fresh
    // pass that re-snapshots and re-stamps, instead of closing the sweep
    // as drained with the row silently left behind (Bugbot on #2577).
    return {
      completed: 0,
      unstamped: true,
      error: `forEachLink "${forEachLink}": row "${row.text.slice(0, 80)}" is no longer listed`
    };
  }
  // The drawer is a client-side mount: confirm it opened before running the
  // step's actions, or "We Spoke" would run against the list page behind it.
  if (!(await waitForForEachDrawer(page, true, FOREACH_DRAWER_MS))) {
    return {
      completed: 0,
      error: `forEachLink "${forEachLink}": update drawer did not open for "${row.text.slice(0, 80)}"`
    };
  }
  const acted = await performActions(page, actions, {
    ...(opts.capture ? { capture: opts.capture } : {}),
    ...(opts.referralId ? { referralId: opts.referralId } : {})
  });
  // Return to the list for the next row: the drawer normally closes on "Save
  // update". If it lingers (an action sequence that never saved), dismiss it
  // so the next row's click does not land behind an open drawer. A stuck
  // drawer must not fail a row whose actions already completed.
  if (!(await waitForForEachDrawer(page, false, FOREACH_DRAWER_CLOSE_MS))) {
    try {
      if (page.keyboard) await page.keyboard.press("Escape");
    } catch {
      // Best effort only; the row already succeeded or failed on its actions.
    }
    try {
      await page.waitForTimeout(500);
    } catch {
      // Best effort only.
    }
  }
  return acted.error
    ? {
        completed: acted.completed,
        error: `${row.text.slice(0, 80)}: ${acted.error}`,
        ...(Array.isArray(acted.captures) ? { captures: acted.captures } : {})
      }
    : {
        completed: acted.completed,
        error: null,
        ...(Array.isArray(acted.captures) ? { captures: acted.captures } : {})
      };
}

/**
 * Loop-over-list: collect every `forEachLink` row up front (the list page is
 * replaced as we navigate into each href row), then run the SAME action
 * sequence on each. Rows WITH a usable href are visited like before; rows
 * WITHOUT one (a to-do card that opens a drawer in place, Clever beta
 * /today) are acted on in place instead of being reported as "found no
 * matching list items". Per-item failures are recorded but DON'T abort the
 * loop, a weekly bulk update shouldn't stop because one lead's page changed.
 *
 * opts.setupActions (optional): actions run ONCE on the landing page, after
 * it settles and BEFORE the list wait and snapshot. A tab click belongs here:
 * it changes which rows exist, so a wait taken first would count the wrong
 * tab. A setup failure fails the loop outright (items 0 WITH an error, which
 * the worker reads as fail_collect): reporting an empty list would close the
 * sweep as done while the tab never opened.
 *
 * opts.capture (optional): a debug-max capture callback, threaded into the
 * setup actions and the per-row performActions calls. The frames come back
 * as `captures` on the return (omitted when empty), including when setup
 * fails and the loop never starts. opts.referralId (optional) is likewise
 * threaded through to performActions.
 *
 * opts.matchText (optional): an ARRAY of marker phrases; only rows whose
 * row/container text contains one of them are acted on (present-but-empty
 * matches nothing, same contract as the name filter). This is how a sweep
 * can point at a list that mixes states (Clever's CRM page lists every
 * active deal) and act only on the rows marked as awaiting an update,
 * whatever their due date, instead of being limited to a due-date tab.
 * Combined with the name filter, both must pass.
 *
 * opts.skipIdentities (optional): identity hashes of rows earlier passes
 * of this same run already processed (see assignForEachIdentities). Those
 * rows are filtered out before the cap and reported as `skipped`; the
 * hashes of rows THIS pass succeeds on come back as `processedIdentities`
 * for the worker to carry into the next pass. `items` counts only rows
 * still owed work, so the worker's chaining arithmetic is unchanged.
 *
 * Moved here from server.mjs so the loop is importable and unit-testable
 * (server.mjs calls app.listen at import time and exports nothing).
 */
export async function performForEach(page, forEachLink, actions, matchNames, listWait = null, opts = {}) {
  const actionOpts = {
    ...(opts.capture ? { capture: opts.capture } : {}),
    ...(opts.referralId ? { referralId: opts.referralId } : {})
  };
  const setupActions = Array.isArray(opts.setupActions) ? opts.setupActions : null;
  let setupCompleted = 0;
  let setupCaptures = [];
  if (setupActions && setupActions.length > 0) {
    const setup = await performActions(page, setupActions, actionOpts);
    setupCompleted = setup.completed;
    if (Array.isArray(setup.captures)) setupCaptures = setup.captures;
    if (setup.error) {
      return {
        items: 0,
        succeeded: 0,
        failed: 0,
        remaining: 0,
        actionsCompleted: setupCompleted,
        listWait: listWait ?? {
          appeared: false,
          rows: 0,
          stable: false,
          timedOut: false,
          waitedMs: 0,
          empty: false
        },
        notes: [],
        skipped: 0,
        processedIdentities: [],
        unstamped: 0,
        errors: [`forEach setup actions failed: ${setup.error}`.slice(0, 200)],
        ...(setupCaptures.length ? { captures: setupCaptures } : {})
      };
    }
  }
  // The snapshot below is a single synchronous querySelectorAll: on a
  // hydrating SPA it runs before the rows exist and reports 0 items on a page
  // that is about to show 25 (Amy's Clever sweep, 2026-11-18). The
  // forEachLink branch in respondWithActions already waited at the top of the
  // branch, before its first snapshot/count, and passes the outcome in; this
  // wait is the fallback for any other entry into performForEach, so the
  // snapshot is never taken on an un-waited page. Best effort either way, so
  // a genuinely empty list still snapshots to 0 exactly as before.
  // With setup actions the branch passes null here on purpose: the wait must
  // run AFTER setup changed the list, not before.
  listWait = listWait ?? (await waitForForEachListSettled(page, forEachLink));
  let snapshot = [];
  try {
    snapshot = await page.evaluate(
      ({ sel }) => {
        const norm = (s) => (s || "").trim().toLowerCase().replace(/\s+/g, " ");
        const out = [];
        const els = [...document.querySelectorAll(sel)];
        els.forEach((el, domIndex) => {
          const a = el.matches("a[href]") ? el : el.closest("a[href]");
          const href = a && a.href ? a.href : null;
          // A tel:, mailto: or sms: link is a contact action on the card, never
          // a list row: the beta pulse rows carry all three and must not be
          // collected as rows (or navigated to) on their account.
          if (href && /^(tel|mailto|sms):/i.test(href)) return;
          // The list-item container around the matched control: it carries
          // the distinguishing details (address, price, status badge) the
          // control's own label may not, which is what identity and the
          // marker filter read. Only row-shaped ancestors count; a generic
          // parent could be the whole list.
          let container = el.closest('li, tr, [role="row"]');
          if (!container) {
            // Non-list markup (div rows): climb a few ancestors for the
            // widest wrapper that still holds only THIS matched row, so the
            // badge/address beside the control are in scope. An ancestor
            // holding several matched rows is the list itself and never
            // qualifies; its text would make every row look marked.
            let node = el.parentElement;
            for (let depth = 0; depth < 3 && node; depth++) {
              const ancestorText = (node.textContent || "").trim();
              if (ancestorText.length > 600) break;
              if (
                node.querySelectorAll(sel).length === 1 &&
                ancestorText.length > (el.textContent || "").trim().length
              ) {
                container = node;
              }
              node = node.parentElement;
            }
            container = container || el;
          }
          // A stable id, when the portal puts one on the row: data-*-id style
          // attributes or an element id with a digit in it (a bare word id is
          // usually a shared hook, not a deal). Strength and the
          // shared-value text disambiguator are judged in Node
          // (assignForEachIdentities); a value repeated in the full DOM
          // still identifies its row via that suffix, a DOM-unique value
          // stands alone.
          let idAttr = null;
          for (const node of [el, container]) {
            for (const attr of [
              "data-deal-id",
              "data-lead-id",
              "data-contact-id",
              "data-row-id",
              "data-id",
              "data-key",
              "id"
            ]) {
              const value = node.getAttribute ? node.getAttribute(attr) : null;
              if (value && value.trim().length >= 3 && /\d/.test(value)) {
                idAttr = `${attr}=${value.trim()}`;
                break;
              }
            }
            if (idAttr) break;
          }
          // A non-contact link nested in the container (the deal page) is an
          // identity candidate only; the row still opens in place exactly as
          // before, navigation behavior does not change.
          let linkHref = null;
          if (!href && container.querySelectorAll) {
            for (const link of container.querySelectorAll("a[href]")) {
              if (link.href && !/^(tel|mailto|sms):/i.test(link.href)) {
                linkHref = link.href;
                break;
              }
            }
          }
          const text = (a || el).textContent || "";
          out.push({
            domIndex,
            text: text.trim(),
            href,
            linkHref,
            idAttr,
            containerText: (container.textContent || "").trim().slice(0, 600),
            key: norm(text).slice(0, 120)
          });
        });
        return out;
      },
      { sel: forEachLink }
    );
  } catch (e) {
    return {
      items: 0,
      succeeded: 0,
      failed: 0,
      remaining: 0,
      actionsCompleted: setupCompleted,
      listWait,
      notes: [],
      skipped: 0,
      processedIdentities: [],
      unstamped: 0,
      errors: [`forEachLink "${forEachLink}": ${String(e?.message ?? e)}`.slice(0, 200)],
      ...(setupCaptures.length ? { captures: setupCaptures } : {})
    };
  }
  // Filters, identity, dedupe, and the already-processed skip all run in
  // Node over the raw snapshot parts, where they are unit-testable without a
  // browser. `matchNames` is an ARRAY when the caller requested a name
  // filter or NULL when none was requested; present-but-empty matches
  // NOTHING, we never silently fall back to acting on every row. The marker
  // filter (opts.matchText) follows the same contract and reads the whole
  // row container, because the state badge ("awaiting update") usually sits
  // beside the control, not inside it. Both filters must pass.
  const filteringNames = Array.isArray(matchNames);
  const wantedNames = filteringNames
    ? matchNames.map((n) => String(n).toLowerCase()).filter(Boolean)
    : [];
  const filteringMarkers = Array.isArray(opts.matchText);
  const wantedMarkers = filteringMarkers
    ? opts.matchText.map((m) => String(m).trim().toLowerCase()).filter(Boolean)
    : [];
  let rows = snapshot.filter((row) => {
    if (filteringNames && !wantedNames.some((n) => row.text.toLowerCase().includes(n))) {
      return false;
    }
    if (
      filteringMarkers &&
      !wantedMarkers.some((m) =>
        `${row.text} ${row.containerText}`.toLowerCase().includes(m)
      )
    ) {
      return false;
    }
    // A drawer row with no text at all cannot be re-found or identified, so
    // it is not a row (href rows are identified by their href).
    if (!row.href && !row.key) return false;
    return true;
  });
  // Identity uniqueness is judged against the full unfiltered snapshot:
  // rows the name/marker filters dropped are still in the DOM, and a
  // shared id/link must stay suffixed whether or not its sibling passed
  // this pass's filters.
  const identities = assignForEachIdentities(rows, snapshot);
  rows = rows.map((row, i) => ({
    ...row,
    identityHash: hashForEachIdentity(identities[i])
  }));
  // Exact-duplicate identities are one deal rendered twice (or two rows with
  // nothing distinguishing them): act once, as the old href/key dedupe did.
  const seenIdentity = new Set();
  rows = rows.filter((row) => {
    if (seenIdentity.has(row.identityHash)) return false;
    seenIdentity.add(row.identityHash);
    return true;
  });
  // Rows an earlier pass of this run already updated, still sitting in the
  // list: skip them BEFORE the cap so this pass spends its slots on rows
  // still owed. This is the Dec 17 fix: without it, a list whose updated
  // rows stay listed re-posts the same head of the list every pass.
  const skipSet = new Set(
    Array.isArray(opts.skipIdentities)
      ? opts.skipIdentities.filter((h) => typeof h === "string" && h)
      : []
  );
  let skipped = 0;
  if (skipSet.size > 0) {
    rows = rows.filter((row) => {
      if (!skipSet.has(row.identityHash)) return true;
      skipped++;
      return false;
    });
  }
  // Report the TRUE match count and surface any overflow as failures so the
  // worker never logs a misleading "updated N of N" while silently skipping
  // leads past the cap. (`items` stays the pre-slice total of rows still
  // owed work, i.e. after filters and the already-processed skip; the
  // capped tail is counted inside `failed` with an explicit error for older
  // workers, AND reported separately as `remaining`, which is what tells a
  // chaining-aware worker to defer and come back for the next slice.)
  const totalMatched = rows.length;
  const cap = capForEachList(rows);
  rows = cap.kept;
  let succeeded = 0;
  let failed = cap.remaining;
  let actionsCompleted = setupCompleted;
  const errors = [];
  if (cap.capNote) errors.push(cap.capNote);
  // Record the wait outcome so a 0-card result is distinguishable from a
  // wait timeout in later debugging: a timed-out wait, or a snapshot that
  // found nothing at all, always leaves a note; a clean stable sweep stays
  // quiet. The note goes in `notes`, never in `errors`: an empty list, or a
  // filter matching 0 rows, must finish as list_drained, not fail_collect
  // (Bugbot discussion_r4649856064). The structured outcome rides along as
  // `listWait` in the return (and the response) either way.
  const notes = [];
  if (listWait.timedOut || (totalMatched === 0 && skipped === 0)) {
    notes.push(formatForEachWaitNote(listWait, forEachLink));
  }
  if (skipped > 0) {
    notes.push(
      `forEachLink "${forEachLink}": skipped ${skipped} row(s) already processed ` +
        `earlier in this run, ${totalMatched} still owed`
    );
  }
  const captures = [...setupCaptures];
  const processedIdentities = [];
  // In-place rows that could not be opened because a re-render dropped
  // their identity stamp and their label was ambiguous in the live DOM.
  // Reported separately from plain failures: these are retryable on a
  // fresh pass (re-snapshot, re-stamp), and the worker must not close
  // the sweep as drained while they are still owed.
  let unstamped = 0;
  // Stamp each in-place row element with its identity hash so the in-place
  // loop opens THIS row, not the first same-label row. Verified against the
  // snapshot text at the same DOM index: if the list re-rendered between
  // snapshot and stamp, the element there is a different row and stamping it
  // would open the wrong deal, so a mismatch leaves it unstamped and the
  // live-DOM-unique text fallback decides. Best effort: a stamp failure
  // degrades to that fallback (or an unstamped retry), never fails the
  // sweep outright.
  const inPlaceRows = rows.filter((row) => !row.href);
  if (inPlaceRows.length > 0) {
    try {
      await page.evaluate(
        ({ sel, stamps }) => {
          const norm = (s) => (s || "").trim().toLowerCase().replace(/\s+/g, " ");
          const els = [...document.querySelectorAll(sel)];
          for (const stamp of stamps) {
            const el = els[stamp.domIndex];
            if (!el || !el.dataset) continue;
            if (norm(el.textContent).slice(0, 120) !== stamp.key) continue;
            el.dataset.ncForEachId = stamp.identityHash;
          }
        },
        {
          sel: forEachLink,
          stamps: inPlaceRows.map((row) => ({
            domIndex: row.domIndex,
            key: row.key,
            identityHash: row.identityHash
          }))
        }
      );
    } catch {
      // Best effort only; see above.
    }
  }
  for (const row of rows) {
    if (row.href) {
      try {
        await page.goto(row.href, { waitUntil: NAV_WAIT_UNTIL, timeout: NAV_TIMEOUT_MS });
        await settlePage(page);
      } catch (e) {
        failed++;
        errors.push(`goto ${row.href}: ${String(e?.message ?? e)}`.slice(0, 200));
        continue;
      }
      const acted = await performActions(page, actions, actionOpts);
      if (Array.isArray(acted.captures)) captures.push(...acted.captures);
      actionsCompleted += acted.completed;
      if (acted.error) {
        failed++;
        errors.push(`${row.href}: ${acted.error}`.slice(0, 200));
      } else {
        succeeded++;
        processedIdentities.push(row.identityHash);
      }
      continue;
    }
    const inPlace = await performForEachRowInPlace(page, forEachLink, row, actions, actionOpts);
    if (Array.isArray(inPlace.captures)) captures.push(...inPlace.captures);
    actionsCompleted += inPlace.completed;
    if (inPlace.error) {
      failed++;
      if (inPlace.unstamped) unstamped++;
      errors.push(inPlace.error.slice(0, 200));
    } else {
      succeeded++;
      processedIdentities.push(row.identityHash);
    }
  }
  return {
    items: totalMatched,
    succeeded,
    failed,
    remaining: cap.remaining,
    actionsCompleted,
    listWait,
    notes,
    skipped,
    processedIdentities,
    unstamped,
    errors: errors.slice(0, 20),
    ...(captures.length ? { captures } : {})
  };
}

export const ACTION_KINDS = new Set([
  "click_text",
  "click_selector",
  "fill_selector",
  "fill_placeholder",
  "click_text_while_present",
  "click_role",
  "select_option"
]);

// Kinds whose `value` is REQUIRED (a fill string, an ARIA name, an option value).
// fill_placeholder is intentionally NOT here: clearing a field with "" is valid.
const ACTION_KINDS_REQUIRING_VALUE = new Set(["click_role", "select_option"]);

/**
 * Bound on the error text we hand back to the worker, which stores it in
 * `system_logs.message` and `ai_flow_runs.last_error` (2000 chars).
 *
 * This is NOT a plain head-slice, and the difference matters. A Playwright
 * actionability timeout puts the WHY at the END of its call log ("element is not
 * enabled", "<div> intercepts pointer events"), after a long "locator resolved
 * to <button ...>" dump. The old flat `.slice(0, 300)` cut the string exactly
 * where the reason begins, so a stored failure read
 * `locator resolved to <button type="button" data-testid="Button-primary" data-sentry`
 * and stopped. Keeping a head AND a tail means the next person reading a failed
 * run gets both the locator and the reason.
 */
export const ERROR_DETAIL_MAX = 600;
const ERROR_DETAIL_TAIL = 200;

export function condenseError(msg) {
  const s = String(msg ?? "");
  if (s.length <= ERROR_DETAIL_MAX) return s;
  const head = s.slice(0, ERROR_DETAIL_MAX - ERROR_DETAIL_TAIL - 3);
  return `${head}...${s.slice(-ERROR_DETAIL_TAIL)}`;
}

/** Normalize + validate the request's actions array, or null when malformed. */
export function parseActions(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ACTIONS) return null;
  const out = [];
  for (const a of raw) {
    const kind = String(a?.kind ?? "");
    const target = String(a?.target ?? "");
    const value = String(a?.value ?? "");
    if (!ACTION_KINDS.has(kind) || !target) return null;
    if (ACTION_KINDS_REQUIRING_VALUE.has(kind) && !value) return null;
    // `optional` = skip this action when its target is not on the page.
    // Honored only for select_option (mirrors the authoring schema): a select
    // is either in the DOM or it is not, while an "optional" text click would
    // let hydration lag skip real buttons. An unknown-field request from an
    // older worker simply never sets it, and this service ignores it on any
    // other kind, so version skew degrades to today's fail-on-absent.
    const alternateTargets = [];
    if (Array.isArray(a?.alternateTargets)) {
      for (const item of a.alternateTargets) {
        const text = String(item ?? "").trim();
        if (!text || text === target || alternateTargets.includes(text)) continue;
        alternateTargets.push(text);
        if (alternateTargets.length >= 4) break;
      }
    }
    const parsed = { kind, target, value, optional: a?.optional === true && kind === "select_option" };
    if (alternateTargets.length > 0) parsed.alternateTargets = alternateTargets;
    if (kind === "click_text_while_present") {
      const appear = Number(a?.appearWithinMs);
      if (Number.isFinite(appear) && appear > 0) {
        parsed.appearWithinMs = Math.min(60000, Math.floor(appear));
      }
      const untilText = String(a?.untilText ?? "").trim();
      if (untilText) parsed.untilText = untilText.slice(0, 200);
    }
    out.push(parsed);
  }
  return out;
}

/** A CSS selector, as opposed to visible text. */
export function isCssSelectorTarget(target) {
  const text = String(target ?? "").trim();
  if (!text) return false;
  return text.startsWith("[") || text.startsWith(".") || text.startsWith("#") || /^[A-Za-z][\w-]*\[/.test(text);
}

/**
 * The primary target, then up to four alternates. Used by click_text when
 * the label on a portal button moves but a data-test handle stays put.
 */
export function clickAttemptTargets(action) {
  const primary = String(action?.target ?? "").trim();
  const raw = Array.isArray(action?.alternateTargets) ? action.alternateTargets : [];
  const alternates = [];
  for (const item of raw) {
    const text = String(item ?? "").trim();
    if (!text || text === primary || alternates.includes(text)) continue;
    alternates.push(text);
    if (alternates.length >= 4) break;
  }
  return primary ? [primary, ...alternates] : alternates;
}

async function locatorForClickTarget(page, target, appearTimeoutMs) {
  if (isCssSelectorTarget(target)) {
    try {
      const loc = page.locator(target).first();
      if ((await loc.count()) > 0) return loc;
    } catch {
      return null;
    }
    return null;
  }
  return resolveClickTarget(page, target, {
    allowExactTextAnywhere: true,
    appearTimeoutMs
  });
}

/**
 * How long an OPTIONAL action waits for its target before concluding the page
 * genuinely does not have one. Long enough to ride out a modal's mount (the
 * classify select renders with Clever's update modal, opened by the previous
 * action), short enough that a truly absent control costs ~2s, not a timeout.
 */
export const OPTIONAL_TARGET_PROBE_MS = Number(process.env.AIFLOW_OPTIONAL_TARGET_PROBE_MS ?? 2_000);

/**
 * Is an optional action's CSS target on the page? Bounded wait for ATTACHED
 * (not visible: a select inside a scrolled modal section still counts).
 * Returns false on timeout or error; the caller records a skip either way.
 */
export async function optionalTargetPresent(page, target, timeoutMs = OPTIONAL_TARGET_PROBE_MS) {
  try {
    await page.locator(target).first().waitFor({ state: "attached", timeout: timeoutMs });
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a "click this text" target to an actual control. The whole point is to
 * stop the matcher from latching onto descriptive body copy that merely contains
 * the word, e.g. a "click Accept" action hitting the subtitle "…then accept or
 * reject." or a "Next" wizard loop hitting the sentence "…on the next screen…".
 * (That Accept case is real: an already-claimed Clever Offers page has no Accept
 * button but its description says "…then accept or reject", and a loose
 * substring match happily "clicked" that sentence, so the step succeeded and the
 * worker's skipWhenText already-claimed guard never ran.)
 *
 * Substring matches therefore ONLY ever resolve to a real INTERACTIVE control,
 * by substring accessible name or substring text scoped to interactive elements,
 * so labels with trailing glyphs ("Next →", "Accept ✓") still match while
 * prose (<p>/<span>) never does. Returns null when no control matches; callers
 * fail the action (single click) or treat it as "step done" (while-present).
 *
 * Two modes:
 *   - `allowExactTextAnywhere: true` (single `click_text`): an element whose
 *     ENTIRE text is exactly the target may match even when it isn't a semantic
 *     control (legacy: clickable divs whose handlers aren't visible in the DOM).
 *   - `allowExactTextAnywhere: false` (`click_text_while_present`): exact-text
 *     matches must also land on an interactive element.
 *
 * Returns a Locator (callers .click()/.waitFor() it) or null.
 */
export async function resolveClickTarget(
  page,
  target,
  { allowExactTextAnywhere = true, appearTimeoutMs = CLICK_TEXT_APPEAR_MS } = {}
) {
  const deadline = Date.now() + Math.max(0, appearTimeoutMs);
  for (;;) {
    const hit = await resolveClickTargetOnce(page, target, { allowExactTextAnywhere });
    if (hit) return hit;
    // Only a SINGLE click waits. For the while-present loop zero matches is the
    // success condition, so waiting here would add this timeout to the end of
    // every loop rather than catching anything.
    if (!allowExactTextAnywhere || Date.now() >= deadline) return null;
    await page.waitForTimeout(CLICK_TEXT_APPEAR_POLL_MS);
  }
}

async function resolveClickTargetOnce(page, target, { allowExactTextAnywhere }) {
  // 1) A real control whose ACCESSIBLE NAME is exactly the target.
  const byRoleExact = page
    .getByRole("button", { name: target, exact: true })
    .or(page.getByRole("link", { name: target, exact: true }));
  if ((await byRoleExact.count()) > 0) return byRoleExact.first();

  // Interactive controls: text matches must land on one of these (except the
  // legacy exact-text-anywhere case), so a static node reading "Next" can't
  // drive a loop and prose containing the word can't be "clicked".
  const interactive = page.locator(
    'button, a, [role="button"], [role="link"], [role="menuitem"], [role="tab"], input[type="button"], input[type="submit"], [onclick]',
  );

  // 2) Exact visible text: anywhere for a single click, controls-only for the
  //    while-present loop.
  const byExactText = page.getByText(target, { exact: true });
  const byExactAllowed = allowExactTextAnywhere ? byExactText : byExactText.and(interactive);
  if ((await byExactAllowed.count()) > 0) return byExactAllowed.first();

  // 3) Control whose label CONTAINS the target (e.g. "Next →", "Next Page"):
  //    substring accessible name, or any interactive element whose text contains
  //    the target. `interactive` keeps this off sentences like "…next screen…".
  const byRoleSubstr = page
    .getByRole("button", { name: target })
    .or(page.getByRole("link", { name: target }));
  if ((await byRoleSubstr.count()) > 0) return byRoleSubstr.first();
  const bySubstrControl = page.getByText(target, { exact: false }).and(interactive);
  if ((await bySubstrControl.count()) > 0) return bySubstrControl.first();

  return null;
}

// Bound on how many STACKED blocking modals one dismissal pass will close
// (Clever stacks an announcement modal under a scroll-gated agreement modal).
export const MAX_OVERLAY_DISMISS_ROUNDS = Number(
  process.env.AIFLOW_MAX_OVERLAY_DISMISS_ROUNDS ?? 3
);

/**
 * The safelists that decide which control inside a blocking overlay may be
 * clicked. They live here, at module scope, for two reasons: they are the whole
 * security surface of the dismisser, and `page.evaluate` cannot call an outer
 * function, so passing their `source` into the page is what stops the browser
 * copy from drifting away from the copy under test.
 */
/** Dismissal by accessible name / exact text. */
export const CLOSE_NAME_RE = /^(close|dismiss|got it|no thanks|not now|maybe later|skip|x|×)$/i;
/** Agreement-style, only tried after every close-style candidate fails. */
export const AGREE_NAME_RE =
  /^(agree (and|&) (close|continue)|i understand|acknowledge|scroll to continue)$/i;
/**
 * Icon-only close buttons, which carry NO accessible name at all.
 *
 * HomeLight's "This client prefers texting" modal (Aug 2026) is the case that
 * forced this: its close control is
 *   <div role="button" data-test="modal__close-button">
 *     <svg aria-hidden="true" data-icon="times">
 * so `aria-label || textContent` is the EMPTY STRING, CLOSE_NAME_RE never
 * matched, `pick()` returned nothing, and the dismisser reported "no blocking
 * modal" while a full-screen modal sat over the page. The referral's claim
 * button was underneath it.
 *
 * Deliberately NOT solved by adding "continue" to the name list: that modal's
 * other button says "Continue", and a bare "Continue" on some other portal can
 * advance a consequential wizard rather than dismiss a layer. An X is an X.
 *
 * Both patterns are matched only when the control has NO accessible name, so a
 * labelled button always goes through the name lists above and can never be
 * caught by a stray class name.
 */
/** Attribute tokens that self-identify a close affordance (data-test, class, id, title). */
export const CLOSE_ATTR_RE = /(^|[^a-z])(close|dismiss)([^a-z]|$)/i;
/** `data-icon` values used for an X glyph (FontAwesome and friends). */
export const CLOSE_ICON_RE = /^(times|xmark|close|x|times-circle|circle-xmark)$/i;

/**
 * Interception recovery for ACTION mode: portals (e.g. Clever, July 2026) began
 * stacking full-viewport announcement / scroll-gated agreement modals over lead
 * pages, so every authored click times out, Playwright refuses to click an
 * element another layer covers ("Provide Update" under a "Clever Offers
 * Program" agreement modal + a "Service Areas" announcement modal).
 *
 * Find the topmost fixed, full-viewport element currently covering the
 * viewport center (the layer intercepting our pointer events) and click ONE
 * dismissal control inside it, repeating for stacked modals up to
 * MAX_OVERLAY_DISMISS_ROUNDS. Only SAFELISTED controls are ever clicked, in
 * this order (see CLOSE_NAME_RE / CLOSE_ATTR_RE / AGREE_NAME_RE):
 *   - close-style BY NAME: "Close" / "Dismiss" / "Got it" / "Not now" /
 *     "Skip" / "×" (accessible name or exact text), else
 *   - close-style BY ICON: a control with NO accessible name that carries an X
 *     glyph or a close/dismiss token in its own attributes. HomeLight's modal
 *     close is a div[role=button][data-test=modal__close-button] around an
 *     aria-hidden svg, so it has no name and the list above skipped it, else
 *   - agreement-style: "Agree and close" / "I understand" / "Acknowledge" /
 *     "Scroll to continue". When it's disabled behind a scroll gate, the
 *     modal's inner scrollers are scrolled to the bottom first and the button
 *     re-picked (Clever's "Scroll to continue" re-renders into an enabled
 *     "Agree and close").
 * Closing is tried before agreeing because closing commits to less.
 * Candidates must be <button>/[role="button"] INSIDE the overlay, never
 * anchors (navigation) and never consequential labels like "Accept"/"Submit"/
 * "OK", so a wizard dialog the actions opened on purpose can never be
 * advanced, only genuinely dismissable layers closed. EXTRACT mode never calls
 * this (reads don't need pointer events). The lead screenshot path calls
 * dismissReferralExchangeAnnouncements instead, which only runs on
 * ReferralExchange hosts and only closes known announcement dialogs. Returns how many layers were
 * dismissed; 0 means "nothing here looked like a blocking modal".
 *
 * `protectTarget` is the CURRENT action's protect hint, the string identifying
 * the control we just failed to click (its text / CSS selector / ARIA name; see
 * performActions). When the topmost overlay CONTAINS that control, the overlay isn't a
 * layer covering our target, it IS the dialog hosting it (e.g. the Clever "We
 * Spoke" update modal whose own datepicker popup briefly intercepted the
 * "Submit Update" click). Closing it would delete the very button we're after
 * and turn a transient interception into a fatal "no matching control", so we
 * refuse to dismiss it and let the original error surface. Matching is
 * intentionally loose (CSS selector OR interactive-control substring text) so
 * it covers click_selector, click_text, and click_role hints alike.
 */
export async function dismissBlockingOverlays(page, protectTarget = "") {
  let dismissed = 0;
  for (let round = 0; round < MAX_OVERLAY_DISMISS_ROUNDS; round++) {
    let clicked = "";
    try {
      clicked = await page.evaluate(async ({ protect, cfg }) => {
        const isVisible = (el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
        };
        // The layer intercepting clicks is the LAST (topmost in DOM order)
        // fixed full-viewport element that owns the hit-test result at the
        // viewport center. pointer-events:none layers never win elementFromPoint,
        // so a non-intercepting banner can't be picked.
        const at = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
        if (!at) return "";
        let overlay = null;
        for (const el of document.querySelectorAll("body *")) {
          if (!isVisible(el) || getComputedStyle(el).position !== "fixed") continue;
          const r = el.getBoundingClientRect();
          if (r.width < innerWidth * 0.85 || r.height < innerHeight * 0.85) continue;
          if (el === at || el.contains(at)) overlay = el;
        }
        if (!overlay) return "";
        // Never close the dialog that HOSTS the control we're trying to click,
        // dismissing it would remove our target (see docstring).
        if (protect) {
          let hostsTarget = false;
          try {
            hostsTarget = !!overlay.querySelector(protect);
          } catch {
            hostsTarget = false; // `protect` was action text, not a valid selector
          }
          if (!hostsTarget) {
            // Interactive controls only (buttons/links plus the ARIA widget
            // roles click_role targets, e.g. a datepicker's [role="option"]),
            // matching arbitrary prose would over-protect every text-bearing
            // modal.
            const want = protect.trim().toLowerCase();
            hostsTarget = [
              ...overlay.querySelectorAll(
                'button, a, [role="button"], [role="link"], [role="option"], ' +
                  '[role="menuitem"], [role="tab"], [role="radio"], [role="checkbox"]'
              )
            ].some((el) => (el.textContent || "").trim().toLowerCase().includes(want));
          }
          if (hostsTarget) return "__protected__";
        }
        const name = (el) => (el.getAttribute("aria-label") || el.textContent || "").trim();
        const buttons = () =>
          [...overlay.querySelectorAll('button, [role="button"]')].filter(isVisible);
        const CLOSE_RE = new RegExp(cfg.closeName, "i");
        const AGREE_RE = new RegExp(cfg.agreeName, "i");
        const CLOSE_ATTR = new RegExp(cfg.closeAttr, "i");
        const CLOSE_ICON = new RegExp(cfg.closeIcon, "i");
        // An icon-only close button (empty accessible name, X glyph or a
        // close/dismiss token in its own attributes). Only ever consulted when
        // the control has NO name, so a labelled button cannot be caught by a
        // stray class.
        const isIconClose = (el) => {
          if (name(el)) return false;
          const attrs = [
            el.getAttribute("data-test"),
            el.getAttribute("data-testid"),
            el.getAttribute("title"),
            el.getAttribute("class"),
            el.id
          ]
            .filter(Boolean)
            .join(" ");
          if (CLOSE_ATTR.test(attrs)) return true;
          const icon = el.querySelector("svg[data-icon]");
          return CLOSE_ICON.test(icon?.getAttribute("data-icon") ?? "");
        };
        const pick = () =>
          buttons().find((b) => CLOSE_RE.test(name(b))) ??
          buttons().find((b) => isIconClose(b)) ??
          buttons().find((b) => AGREE_RE.test(name(b)));
        let btn = pick();
        if (!btn) return "";
        if (btn.disabled) {
          // Scroll-gated agreement: the button enables (and may re-render with
          // a new label) only once the modal body has been scrolled to the
          // bottom. Scroll every scrollable descendant, give the framework a
          // beat to re-render, then re-pick.
          for (const el of overlay.querySelectorAll("*")) {
            if (el.scrollHeight > el.clientHeight + 5) el.scrollTop = el.scrollHeight;
          }
          await new Promise((resolve) => setTimeout(resolve, 600));
          btn = pick();
          if (!btn || btn.disabled) return "";
        }
        const desc = name(btn) || "(unlabeled close)";
        btn.click();
        return desc;
      }, {
        protect: protectTarget,
        // Patterns crossed into the page as sources, so the browser copy is
        // literally the module-level one the tests exercise.
        cfg: {
          closeName: CLOSE_NAME_RE.source,
          agreeName: AGREE_NAME_RE.source,
          closeAttr: CLOSE_ATTR_RE.source,
          closeIcon: CLOSE_ICON_RE.source
        }
      });
    } catch {
      break; // page navigated/closed mid-probe, nothing left to dismiss
    }
    // The topmost overlay is the dialog hosting our target, don't close it.
    if (clicked === "__protected__") break;
    if (!clicked) break;
    dismissed++;
    console.log(`[render] dismissed blocking overlay via "${clicked}"`);
    // Let the modal unmount (or the next stacked one surface) before re-probing.
    await page.waitForTimeout(500);
    await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
  }
  return dismissed;
}

// How long to wait after a dismiss click or Escape before checking that the
// dialog is gone. Long enough for it to unmount, short enough that a lead
// whose modal will not close is not held up.
export const ANNOUNCEMENT_DISMISS_WAIT_MS = Number(
  process.env.AIFLOW_ANNOUNCEMENT_DISMISS_WAIT_MS ?? 400
);
// A dialog smaller than this is a badge or a toast, not a modal covering the
// lead. 240x140 CSS pixels.
export const MIN_ANNOUNCEMENT_AREA = 240 * 140;
// Copy that marks a ReferralExchange announcement. The QuickConnect
// "NEW FEATURE" dialog (Oct 2026) is the case that forced the list.
export const ANNOUNCEMENT_TEXT_RE =
  /quickconnect email templates|contact referrals faster|i['’]ll do this later|\bnew feature\b/i;
// Class, id, and test-id tokens that mean "this element is a dialog layer".
export const OVERLAY_HINT_RE = /modal|dialog|overlay|announcement|popup|popover|lightbox/i;
/**
 * Close signals, most specific first. chooseAnnouncementDismiss tries them in
 * order inside a known announcement only. An X with an accessible name wins
 * over an unlabeled svg, which wins over nothing (the defer list is next).
 */
export const ANNOUNCEMENT_CLOSE_SELECTORS = [
  '[aria-label="Close" i]',
  '[aria-label="Dismiss" i]',
  '[aria-label="Close dialog" i]',
  '[aria-label="Close modal" i]',
  '[title="Close" i]',
  '[title="Dismiss" i]',
  '[data-dismiss="modal"]',
  '[data-testid*="close" i]',
  '[data-test*="close" i]',
  "button.close",
  '[class*="close" i]',
  '[id*="close" i]',
  "text/×",
  "button:has(svg)"
];
/** Defer / "not now" signals. "I'll Do This Later" is the QuickConnect button. */
export const ANNOUNCEMENT_DEFER_SELECTORS = [
  'button:has-text("I\'ll Do This Later")',
  '[role="button"]:has-text("I\'ll Do This Later")',
  'a:has-text("I\'ll Do This Later")',
  "text=/^maybe later$/i",
  "text=/^not now$/i",
  "text=/^no thanks$/i",
  "text=/^got it$/i",
  "text=/^skip$/i",
  "text=/^do this later$/i"
];

const REFERRALEXCHANGE_HOSTS = ["referralexchange.com", "realestateagents.com"];
const FORBIDDEN_ANNOUNCEMENT_RE =
  /create a quickconnect|quickconnect template|^email\b|\bsend\b|\bsubmit\b|\baccept\b|\bclaim\b|^continue$/i;

/** True when the URL is a ReferralExchange or RealEstateAgents.com page. */
export function isReferralExchangeUrl(url) {
  try {
    const host = new URL(String(url)).hostname.toLowerCase().replace(/\.$/, "");
    return REFERRALEXCHANGE_HOSTS.some((root) => host === root || host.endsWith(`.${root}`));
  } catch {
    return false;
  }
}

function announcementControlText(control) {
  return String(control?.text ?? "").replace(/\s+/g, " ").trim();
}

function isAnnouncementButton(control) {
  const tag = String(control?.tag ?? "").toLowerCase();
  const role = String(control?.role ?? "").toLowerCase();
  return tag === "button" || role === "button" || tag === "input";
}

function isForbiddenAnnouncementControl(control) {
  const text = announcementControlText(control);
  const aria = String(control?.ariaLabel ?? "").replace(/\s+/g, " ").trim();
  return FORBIDDEN_ANNOUNCEMENT_RE.test(text) || FORBIDDEN_ANNOUNCEMENT_RE.test(aria);
}

function controlMatchesCloseSelector(control, selector) {
  const aria = String(control?.ariaLabel ?? "").replace(/\s+/g, " ").trim();
  const title = String(control?.title ?? "").replace(/\s+/g, " ").trim();
  const text = announcementControlText(control);
  const className = String(control?.className ?? "");
  const id = String(control?.id ?? "");
  switch (selector) {
    case '[aria-label="Close" i]':
      return /^close$/i.test(aria);
    case '[aria-label="Dismiss" i]':
      return /^dismiss$/i.test(aria);
    case '[aria-label="Close dialog" i]':
      return /^close dialog$/i.test(aria);
    case '[aria-label="Close modal" i]':
      return /^close modal$/i.test(aria);
    case '[title="Close" i]':
      return /^close$/i.test(title);
    case '[title="Dismiss" i]':
      return /^dismiss$/i.test(title);
    case '[data-dismiss="modal"]':
      return String(control?.dataDismiss ?? "") === "modal";
    case '[data-testid*="close" i]':
      return CLOSE_ATTR_RE.test(String(control?.testId ?? ""));
    case '[data-test*="close" i]':
      return CLOSE_ATTR_RE.test(String(control?.dataTest ?? ""));
    case "button.close":
      return (
        String(control?.tag ?? "").toLowerCase() === "button" && /(^|\s)close(\s|$)/i.test(className)
      );
    case '[class*="close" i]':
      return isAnnouncementButton(control) && CLOSE_ATTR_RE.test(className) && text.length <= 12;
    case '[id*="close" i]':
      return isAnnouncementButton(control) && CLOSE_ATTR_RE.test(id) && text.length <= 12;
    case "text/×":
      return /^(×|✕|✖|✗|x)$/i.test(text);
    case "button:has(svg)":
      return control?.iconOnly === true && isAnnouncementButton(control) && text === "" && aria === "";
    default:
      return false;
  }
}

function controlMatchesDeferSelector(control, selector) {
  const text = announcementControlText(control);
  const tag = String(control?.tag ?? "").toLowerCase();
  const role = String(control?.role ?? "").toLowerCase();
  const later = /i['’]ll do this later/i.test(text);
  switch (selector) {
    case 'button:has-text("I\'ll Do This Later")':
      return tag === "button" && later;
    case '[role="button"]:has-text("I\'ll Do This Later")':
      return role === "button" && later;
    case 'a:has-text("I\'ll Do This Later")':
      return tag === "a" && later;
    case "text=/^maybe later$/i":
      return /^maybe later$/i.test(text);
    case "text=/^not now$/i":
      return /^not now$/i.test(text);
    case "text=/^no thanks$/i":
      return /^no thanks$/i.test(text);
    case "text=/^got it$/i":
      return /^got it$/i.test(text);
    case "text=/^skip$/i":
      return /^skip$/i.test(text);
    case "text=/^do this later$/i":
      return /^do this later$/i.test(text);
    default:
      return false;
  }
}

function isKnownAnnouncementOverlay(overlay) {
  if (!overlay) return false;
  if (!ANNOUNCEMENT_TEXT_RE.test(String(overlay.text ?? ""))) return false;
  if (Number(overlay.area) < MIN_ANNOUNCEMENT_AREA) return false;
  if (overlay.semantic) return true;
  const position = String(overlay.position ?? "");
  return (position === "fixed" || position === "absolute") && !overlay.fullViewport;
}

function knownAnnouncementOverlays(snapshot) {
  const overlays = Array.isArray(snapshot?.overlays) ? snapshot.overlays : [];
  return overlays.filter(isKnownAnnouncementOverlay);
}

/** True when the snapshot still shows a known announcement dialog. */
export function hasKnownAnnouncement(snapshot) {
  return knownAnnouncementOverlays(snapshot).length > 0;
}

/**
 * Pick the dismiss control inside the smallest known announcement.
 * `strategy` is "close" (the X) or "defer" ("I'll Do This Later" and the
 * other not-now labels). Returns null when nothing safe matches. Never
 * returns Create a QuickConnect Template, Email, Submit, Accept, or Claim.
 */
export function chooseAnnouncementDismiss(snapshot, strategy) {
  const selectors =
    strategy === "defer" ? ANNOUNCEMENT_DEFER_SELECTORS : ANNOUNCEMENT_CLOSE_SELECTORS;
  const match = strategy === "defer" ? controlMatchesDeferSelector : controlMatchesCloseSelector;
  const hits = [];
  for (const overlay of knownAnnouncementOverlays(snapshot)) {
    let found = null;
    for (const selector of selectors) {
      for (const control of overlay.controls ?? []) {
        if (!control || control.disabled) continue;
        if (!Array.isArray(control.path)) continue;
        if (isForbiddenAnnouncementControl(control)) continue;
        if (!match(control, selector)) continue;
        found = { path: control.path, selector };
        break;
      }
      if (found) break;
    }
    if (found) hits.push({ area: Number(overlay.area) || Number.MAX_SAFE_INTEGER, found });
  }
  hits.sort((a, b) => a.area - b.area);
  if (!hits.length) return null;
  return { path: hits[0].found.path, via: strategy, selector: hits[0].found.selector };
}

/**
 * Walk a document and return the dialogs that could be announcements, plus
 * the controls inside each one. Self-contained on purpose: page.evaluate
 * stringifies this function, so it must not call anything defined outside it.
 *
 * cfg.doc is only for tests. In the browser, cfg.doc is absent and the live
 * document is used.
 */
export function snapshotAnnouncementOverlays(cfg) {
  const doc = (cfg && cfg.doc) || globalThis.document;
  if (!doc || !doc.body) return { overlays: [] };
  const hintRe = new RegExp(
    (cfg && cfg.hintRe) || "modal|dialog|overlay|announcement|popup|popover|lightbox",
    "i"
  );
  const minArea = typeof cfg?.minArea === "number" ? cfg.minArea : 240 * 140;
  const view = doc.defaultView || {};
  const vw = view.innerWidth || 1280;
  const vh = view.innerHeight || 800;

  function styleOf(el) {
    try {
      if (typeof getComputedStyle === "function") {
        const live = getComputedStyle(el);
        if (live && live.position) return live;
      }
    } catch {
      // A test double is not a live element. Fall through to its style bag.
    }
    return el.style || { position: "static", display: "block", visibility: "visible", opacity: "1" };
  }

  function rectOf(el) {
    try {
      if (typeof el.getBoundingClientRect === "function") return el.getBoundingClientRect();
    } catch {
      return { width: 0, height: 0 };
    }
    return { width: 0, height: 0 };
  }

  function classText(el) {
    const c = el.className;
    if (typeof c === "string") return c;
    if (c && typeof c.baseVal === "string") return c.baseVal;
    const attr = el.getAttribute && el.getAttribute("class");
    return typeof attr === "string" ? attr : "";
  }

  function elementText(el) {
    const inner = el.innerText;
    const raw = inner != null && inner !== "" ? inner : el.textContent || "";
    return String(raw).replace(/\s+/g, " ").trim();
  }

  function isVisible(el) {
    const r = rectOf(el);
    if (!r || r.width < 8 || r.height < 8) return false;
    const s = styleOf(el);
    if (!s || s.display === "none" || s.visibility === "hidden") return false;
    if (s.opacity != null && s.opacity !== "" && Number(s.opacity) === 0) return false;
    return true;
  }

  function isSemantic(el) {
    const role = String((el.getAttribute && el.getAttribute("role")) || "").toLowerCase();
    if (role === "dialog" || role === "alertdialog") return true;
    if (el.getAttribute && el.getAttribute("aria-modal") === "true") return true;
    const id = el.id || "";
    const testId = (el.getAttribute && el.getAttribute("data-testid")) || "";
    const dataTest = (el.getAttribute && el.getAttribute("data-test")) || "";
    return hintRe.test(classText(el) + " " + id + " " + testId + " " + dataTest);
  }

  function hasSvg(el) {
    if (String(el.tagName || "").toLowerCase() === "svg") return true;
    const kids = el.children ? [...el.children] : [];
    for (let i = 0; i < kids.length; i++) {
      if (hasSvg(kids[i])) return true;
    }
    return false;
  }

  function isControl(el) {
    const tag = String(el.tagName || "").toLowerCase();
    const role = String((el.getAttribute && el.getAttribute("role")) || "").toLowerCase();
    if (tag === "button" || tag === "a" || role === "button" || role === "link") return true;
    if (tag === "input") {
      const t = String((el.getAttribute && el.getAttribute("type")) || "").toLowerCase();
      if (t === "button" || t === "submit") return true;
    }
    const aria = String((el.getAttribute && el.getAttribute("aria-label")) || "")
      .replace(/\s+/g, " ")
      .trim();
    if (/^(close|dismiss|close dialog|close modal)$/i.test(aria)) return true;
    const text = elementText(el);
    return /^(×|✕|✖|✗|x)$/i.test(text);
  }

  function pathFromBody(el) {
    const path = [];
    let cur = el;
    while (cur && cur !== doc.body) {
      const parent = cur.parentElement;
      if (!parent) return null;
      const kids = parent.children ? [...parent.children] : [];
      const idx = kids.indexOf(cur);
      if (idx < 0) return null;
      path.push(idx);
      cur = parent;
    }
    return path.reverse();
  }

  function describe(el, path) {
    const tag = String(el.tagName || "").toLowerCase();
    const role = String((el.getAttribute && el.getAttribute("role")) || "");
    const text = elementText(el);
    const ariaLabel = String((el.getAttribute && el.getAttribute("aria-label")) || "");
    const buttonLike = tag === "button" || role.toLowerCase() === "button" || tag === "input";
    return {
      path,
      tag,
      role,
      text,
      ariaLabel,
      title: String((el.getAttribute && el.getAttribute("title")) || ""),
      className: classText(el),
      id: el.id || "",
      testId: String((el.getAttribute && el.getAttribute("data-testid")) || ""),
      dataTest: String((el.getAttribute && el.getAttribute("data-test")) || ""),
      dataDismiss: String((el.getAttribute && el.getAttribute("data-dismiss")) || ""),
      iconOnly: buttonLike && text === "" && ariaLabel.trim() === "" && hasSvg(el),
      disabled:
        el.disabled === true || (el.getAttribute && el.getAttribute("aria-disabled") === "true")
    };
  }

  function collectControls(overlay, out) {
    const walkC = (el) => {
      const kids = el.children ? [...el.children] : [];
      for (let i = 0; i < kids.length; i++) {
        const child = kids[i];
        if (isVisible(child) && isControl(child)) {
          const path = pathFromBody(child);
          if (path) out.push(describe(child, path));
        }
        walkC(child);
      }
    };
    walkC(overlay);
  }

  const overlays = [];
  const consider = (el) => {
    if (el === doc.body || !isVisible(el)) return;
    const r = rectOf(el);
    const area = r.width * r.height;
    if (area < minArea) return;
    const semantic = isSemantic(el);
    const position = styleOf(el).position || "static";
    const fullViewport = r.width >= vw * 0.9 && r.height >= vh * 0.9;
    const card = (position === "fixed" || position === "absolute") && !fullViewport;
    if (!semantic && !card) return;
    const controls = [];
    collectControls(el, controls);
    overlays.push({
      text: elementText(el),
      area,
      semantic,
      position,
      fullViewport,
      controls
    });
  };
  const walk = (el) => {
    consider(el);
    const kids = el.children ? [...el.children] : [];
    for (let i = 0; i < kids.length; i++) walk(kids[i]);
  };
  walk(doc.body);
  return { overlays };
}

/** Click the element at a child-index path from document.body. Self-contained. */
export function clickControlAtPath(cfg) {
  const doc = (cfg && cfg.doc) || globalThis.document;
  const path = cfg && cfg.path;
  if (!doc || !doc.body || !Array.isArray(path)) return false;
  let node = doc.body;
  for (let i = 0; i < path.length; i++) {
    const kids = node.children ? [...node.children] : [];
    node = kids[path[i]];
    if (!node) return false;
  }
  try {
    if (typeof node.click === "function") {
      node.click();
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Keydown Escape on the focused node and on the body. Self-contained.
 * keyboard.press is the primary fallback; this covers a listener that is not
 * on the focused element. No-op where KeyboardEvent does not exist (tests).
 */
export function dispatchEscape(cfg) {
  const doc = (cfg && cfg.doc) || globalThis.document;
  if (!doc || typeof KeyboardEvent !== "function") return false;
  try {
    const ev = new KeyboardEvent("keydown", {
      key: "Escape",
      code: "Escape",
      bubbles: true,
      cancelable: true
    });
    const target = doc.activeElement || doc.body || doc;
    if (target && typeof target.dispatchEvent === "function") target.dispatchEvent(ev);
    if (doc.body && target !== doc.body && typeof doc.body.dispatchEvent === "function") {
      doc.body.dispatchEvent(ev);
    }
    return true;
  } catch {
    return false;
  }
}

async function readAnnouncementSnapshot(page) {
  try {
    const snap = await page.evaluate(snapshotAnnouncementOverlays, {
      hintRe: OVERLAY_HINT_RE.source,
      minArea: MIN_ANNOUNCEMENT_AREA
    });
    if (!snap || !Array.isArray(snap.overlays)) return { overlays: [] };
    return snap;
  } catch {
    return null;
  }
}

async function clickAnnouncementPath(page, path) {
  try {
    return (await page.evaluate(clickControlAtPath, { path })) === true;
  } catch {
    return false;
  }
}

async function pauseForAnnouncement(page) {
  try {
    if (typeof page.waitForTimeout === "function") {
      await page.waitForTimeout(ANNOUNCEMENT_DISMISS_WAIT_MS);
    }
  } catch {
    // A missed wait must not block the lead.
  }
}

/**
 * Close a known ReferralExchange announcement (the QuickConnect "NEW FEATURE"
 * dialog and the same family) before the lead page is read or screenshotted.
 *
 * Order: the X / close control, then "I'll Do This Later" (and the other
 * not-now labels), then Escape. After each attempt, wait briefly and check
 * the dialog is gone. Other hosts are left untouched. No modal, a failed
 * click, and a thrown page error all return a result and never throw, so the
 * lead text and the screenshot still go out.
 */
export async function dismissReferralExchangeAnnouncements(page) {
  try {
    let url = "";
    try {
      url = typeof page?.url === "function" ? page.url() : "";
    } catch {
      return { dismissed: false, verified: false, via: "", reason: "error" };
    }
    if (!isReferralExchangeUrl(url)) {
      return { dismissed: false, verified: true, via: "", reason: "not_referralexchange" };
    }

    let lastVia = "";
    for (const strategy of ["close", "defer"]) {
      const snap = await readAnnouncementSnapshot(page);
      if (snap == null) {
        return { dismissed: false, verified: false, via: lastVia, reason: "error" };
      }
      if (!hasKnownAnnouncement(snap)) {
        return {
          dismissed: lastVia !== "",
          verified: true,
          via: lastVia,
          reason: lastVia ? "dismissed" : "none"
        };
      }
      const pick = chooseAnnouncementDismiss(snap, strategy);
      if (!pick) continue;
      const clicked = await clickAnnouncementPath(page, pick.path);
      if (!clicked) continue;
      lastVia = strategy;
      await pauseForAnnouncement(page);
    }

    const after = await readAnnouncementSnapshot(page);
    if (after == null) {
      return { dismissed: false, verified: false, via: lastVia, reason: "error" };
    }
    if (!hasKnownAnnouncement(after)) {
      return {
        dismissed: lastVia !== "",
        verified: true,
        via: lastVia,
        reason: lastVia ? "dismissed" : "none"
      };
    }

    try {
      if (typeof page.keyboard?.press === "function") await page.keyboard.press("Escape");
    } catch {
      // The in-page Escape event below is the second attempt.
    }
    try {
      await page.evaluate(dispatchEscape);
    } catch {
      // Escape is a fallback. Missing it must not fail the lead.
    }
    await pauseForAnnouncement(page);

    const escaped = await readAnnouncementSnapshot(page);
    if (escaped == null) {
      return { dismissed: false, verified: false, via: lastVia, reason: "error" };
    }
    if (!hasKnownAnnouncement(escaped)) {
      return { dismissed: true, verified: true, via: "escape", reason: "dismissed" };
    }
    return { dismissed: false, verified: false, via: lastVia, reason: "still_present" };
  } catch {
    return { dismissed: false, verified: false, via: "", reason: "error" };
  }
}

/** HomeLight referrals list row. Lockstep with homelight_contact_retry.ts. */
export function isReferralsRowTarget(target) {
  return typeof target === "string" && target.includes("referralsList-row");
}

/**
 * Direct referral URL. The list row is the normal open. This is the fallback
 * when that click never becomes actionable. Lockstep with homelight_contact_retry.ts.
 */
export function referralDetailUrl(referralId) {
  const id = String(referralId ?? "").trim();
  if (!/^\d{4,12}$/.test(id)) return "";
  return `https://agent.homelight.com/referrals/page/1?referralId=${id}`;
}

/** A request field, string or number. Anything else is ignored. */
export function referralIdFromRequest(raw) {
  if (typeof raw !== "string" && typeof raw !== "number") return "";
  const id = String(raw).trim();
  return /^\d{4,12}$/.test(id) ? id : "";
}

export function isClickTimeout(error) {
  return /timeout/i.test(String(error?.message ?? error));
}

/**
 * HomeLight 404ing `_buildManifest.js` during a deploy. A 404 on its own is
 * not a failed step. It only explains a row click that already timed out.
 */
export function staleNextBuildManifest(diag) {
  const buckets = [diag?.failedRequests, diag?.pageErrors, diag?.consoleErrors];
  const text = buckets
    .flatMap((bucket) => (Array.isArray(bucket) ? bucket : []))
    .map((item) => String(item))
    .join("\n");
  return text.includes("_buildManifest.js") && text.includes("404");
}

async function clickReferralsRow(page, action, opts) {
  await runAction(page, action, {
    onDispatch: opts.onDispatch,
    clickTimeoutMs: ACTION_TIMEOUT_MS
  });
}

/**
 * Recovery navigation budget. The worker aborts the render fetch at 120s and
 * the Cloudflare tunnel at about 100s. A 30s reload, a 30s navigation of the
 * same URL, and a 30s referral goto, each followed by a 30s networkidle, never
 * reaches the referral page. One short reload, then the referral URL. The
 * 30 minute backoff lives in the worker.
 */
const RECOVERY_NAV_MS = 8_000;

/**
 * The row click already failed once. Reload, then open the referral URL.
 * Hard navigation of the current URL is only the stand-in when the page has
 * no reload. Only a timeout or a stale Next.js manifest qualifies. A click
 * that succeeded is never retried, even when the log has 404s.
 */
async function maybeRecoverReferralsRow(page, action, error, opts) {
  if (action?.kind !== "click_selector" || !isReferralsRowTarget(action.target)) return null;
  const manifest = staleNextBuildManifest(page?.__diag);
  if (!isClickTimeout(error) && !manifest) return null;

  const nav = { waitUntil: "domcontentloaded", timeout: RECOVERY_NAV_MS };
  if (typeof page.reload === "function") {
    try {
      await page.reload(nav);
      await clickReferralsRow(page, action, opts);
      return { via: manifest ? "reload_after_build_manifest" : "reload_after_timeout" };
    } catch {
      // The row is still not clickable. Open the referral URL next.
    }
  } else {
    const current = typeof page.url === "function" ? String(page.url() ?? "") : "";
    if (current && typeof page.goto === "function") {
      try {
        await page.goto(current, nav);
        await clickReferralsRow(page, action, opts);
        return { via: "hard_navigation" };
      } catch {
        // Fall through to the referral URL.
      }
    }
  }

  const detail = referralDetailUrl(opts?.referralId);
  if (detail && typeof page.goto === "function") {
    try {
      await page.goto(detail, nav);
      return { via: "direct_referral_url" };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * A HomeLight Contact Details browse.
 *
 * The first attempt clicks the referrals row and then Contact Details.
 * A later attempt inside the 30 minute retry drops the row and the navbar,
 * because the request URL is already the referral, and keeps Contact Details.
 * That reduced list is still this browse. A claim click is not. Contact
 * Details mixed with any other control is not, so a note step cannot wander
 * into the card.
 */
export function isHomeLightContactBrowse(actions) {
  const list = Array.isArray(actions) ? actions : [];
  const details = (action) =>
    action?.kind === "click_text" && String(action.target ?? "").trim().toLowerCase() === "contact details";
  if (!list.some(details)) return false;
  const row = list.some((action) => action?.kind === "click_selector" && isReferralsRowTarget(action.target));
  if (row) return true;
  return list.length > 0 && list.every(details);
}

/**
 * The iOS/web dialog "X was already claimed by <agent> on your team".
 * "already claimed by <owner>" is claim confirmation and is not this walk.
 * "already claimed by another agent" is not this walk either.
 */
export function teamAlreadyClaimedOnPage(text) {
  return /was already claimed by\s+\S[\s\S]*?\son your team/i.test(String(text ?? ""));
}

function looksLikeStreet(line) {
  const trimmed = String(line ?? "").trim();
  if (!trimmed || trimmed.includes("@") || trimmed.startsWith("$")) return false;
  // "85142 AZ" is a ZIP and a state. A house number is a different line.
  if (/^\d{5}(?:-\d{4})?\s+[A-Za-z]{2}$/.test(trimmed)) return false;
  // Drop a trailing ZIP so the house number is what remains. A 5-digit house
  // number (22787) must stay. Stripping every 5-digit token would delete it.
  const withoutZip = trimmed.replace(/,?\s*\b(?:[A-Z]{2}\s+)?\d{5}(?:-\d{4})?\s*$/i, "").trim();
  if (!/\d/.test(withoutZip)) return false;
  return /\d{1,6}\s+[A-Za-z]/.test(withoutZip);
}

const SELLER_PHONE_RE =
  /(?:\+1[\s.-]?)?(?:\(\d{3}\)[\s.-]?|\b\d{3}[\s.-])\d{3}[\s.-]\d{4}\b/;
const SELLER_EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
/**
 * Longer labels first so "property address" is not read as "address" and
 * "alt phone" is not read as "phone".
 */
const MODAL_FIELD_LABELS = [
  "property address",
  "alt phone",
  "alt email",
  "phone",
  "email",
  "address"
];

function modalFieldLabel(line) {
  const trimmed = String(line ?? "").trim();
  const lower = trimmed.toLowerCase();
  for (const label of MODAL_FIELD_LABELS) {
    if (lower === label) return label;
    if (lower.startsWith(label) && /^[\s:]/.test(lower.slice(label.length))) return label;
  }
  return "";
}

function valueAfterModalLabel(lines, index) {
  for (let j = index + 1; j < lines.length && j <= index + 4; j++) {
    const value = lines[j].trim();
    if (!value) continue;
    if (/^(copy|done|add note)$/i.test(value)) continue;
    if (modalFieldLabel(value)) return "";
    return value;
  }
  return "";
}

function labeledModalValue(lines, labels) {
  const wanted = new Set(labels);
  for (let i = 0; i < lines.length; i++) {
    const name = modalFieldLabel(lines[i]);
    if (!name || !wanted.has(name)) continue;
    const rest = lines[i].trim().slice(name.length).replace(/^[\s:]+/, "").trim();
    if (rest) return rest;
    const next = valueAfterModalLabel(lines, i);
    if (next) return next;
  }
  return "";
}

function sellerPhone(raw) {
  const match = String(raw ?? "").match(SELLER_PHONE_RE);
  return match ? match[0] : "";
}

function sellerEmail(raw) {
  const match = String(raw ?? "").match(SELLER_EMAIL_RE);
  if (!match) return "";
  const email = match[0];
  const at = email.indexOf("@");
  if (at <= 0 || !email.slice(at + 1).includes(".")) return "";
  return email;
}

/**
 * Phone, Email, and Property Address (or Address) from the desktop referral
 * modal. The label and the value may share a line ("Phone: (480) 772-6817")
 * or the value may be the next line. Copy, Alt email, and Alt phone are not
 * the seller. A city and ZIP is not an address. Null unless all three are present.
 */
export function contactFactsFromPage(text) {
  const lines = String(text ?? "").split(/\n/);
  const phone = sellerPhone(labeledModalValue(lines, ["phone"]));
  const email = sellerEmail(labeledModalValue(lines, ["email"]));
  const property = labeledModalValue(lines, ["property address"]).trim();
  const address = looksLikeStreet(property)
    ? property
    : labeledModalValue(lines, ["address"]).trim();
  if (!phone || !email || !looksLikeStreet(address)) return null;
  return { phone, email, address };
}

/** Phone, an email, and a street. A price, a ZIP, or a city alone is not enough. */
export function pageShowsSellerContact(text) {
  const body = String(text ?? "");
  const phone = body.match(SELLER_PHONE_RE);
  const email = body.match(SELLER_EMAIL_RE);
  if (!phone || !email) return false;
  const at = email[0].indexOf("@");
  if (at <= 0 || !email[0].slice(at + 1).includes(".")) return false;
  return body.split(/\n/).some((line) => looksLikeStreet(line));
}

/** data:text/vcard, a .vcf name, or a vCard content type. Not a normal link. */
export function isVCardResource(href, type, download) {
  return (
    /vcard|\.vcf/i.test(String(href ?? "")) ||
    /vcard/i.test(String(type ?? "")) ||
    /\.vcf$/i.test(String(download ?? ""))
  );
}

/** Decode a data:text/vcard or data:text/x-vcard href. An https link is not fetched. */
export function vcardFromDataHref(href) {
  const raw = String(href ?? "").trim();
  if (!/^data:/i.test(raw)) return "";
  const comma = raw.indexOf(",");
  if (comma < 0) return "";
  const meta = raw.slice(5, comma).toLowerCase();
  if (!/text\/(?:x-)?vcard|text\/directory/.test(meta)) return "";
  const payload = raw.slice(comma + 1);
  try {
    if (/;base64\b/.test(meta)) return Buffer.from(payload, "base64").toString("utf8");
    return decodeURIComponent(payload);
  } catch {
    return "";
  }
}

function unfoldVCard(raw) {
  return String(raw ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\n[ \t]/g, "");
}

function unescapeVCard(value) {
  return String(value ?? "")
    .replace(/\\n/gi, " ")
    .replace(/\\,/g, ",")
    .replace(/\\\\/g, "\\")
    .trim();
}

function splitSemicolons(raw) {
  const parts = [];
  let cur = "";
  const text = String(raw ?? "");
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" && i + 1 < text.length) {
      cur += text[i] + text[i + 1];
      i++;
      continue;
    }
    if (text[i] === ";") {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += text[i];
  }
  parts.push(cur);
  return parts;
}

function formatVCardAddress(raw) {
  return splitSemicolons(raw)
    .map((part) => unescapeVCard(part))
    .filter(Boolean)
    .join(", ");
}

function formatVCardName(raw) {
  const parts = splitSemicolons(raw).map((part) => unescapeVCard(part));
  const family = parts[0] ?? "";
  const given = parts[1] ?? "";
  return [given, family].filter(Boolean).join(" ");
}

function vcardKeyName(rawKey) {
  let key = String(rawKey ?? "").split(";")[0].toUpperCase();
  const dot = key.lastIndexOf(".");
  if (dot >= 0) key = key.slice(dot + 1);
  return key;
}

/** FN, cell phone, email, and street from a vCard. A folded line is joined first. */
export function parseVCard(raw) {
  const text = unfoldVCard(raw);
  if (!/BEGIN:VCARD/i.test(text)) return null;
  let name = "";
  let phone = "";
  let phoneRank = 0;
  let email = "";
  let address = "";
  for (const line of text.split("\n")) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const rawKey = line.slice(0, idx).toUpperCase();
    const key = vcardKeyName(rawKey);
    const value = unescapeVCard(line.slice(idx + 1).trim());
    if (!value) continue;
    if (key === "FN") name = value;
    else if (key === "N" && !name) name = formatVCardName(line.slice(idx + 1));
    else if (key === "TEL") {
      const rank = /CELL|MOBILE/.test(rawKey) ? 2 : 1;
      if (rank >= phoneRank) {
        phone = value;
        phoneRank = rank;
      }
    } else if (key === "EMAIL" && !email) email = value;
    else if (key === "ADR" && !address) address = formatVCardAddress(line.slice(idx + 1));
  }
  if (!phone && !email && !address) return null;
  return { name, phone, email, address };
}

function vcardBlockFromText(text) {
  const raw = String(text ?? "");
  const start = raw.toUpperCase().indexOf("BEGIN:VCARD");
  if (start < 0) return "";
  const end = raw.toUpperCase().indexOf("END:VCARD", start);
  if (end < 0) return "";
  return raw.slice(start, end + "END:VCARD".length);
}

/** Plain lines the existing Contact Details extractor already reads. */
export function contactCardBlock(card) {
  if (!card) return "";
  const phone = String(card.phone ?? "").trim();
  const email = String(card.email ?? "").trim();
  const address = String(card.address ?? "").trim();
  if (!phone && !email && !address) return "";
  const lines = ["Contact Details"];
  if (phone) lines.push(`Phone: ${phone}`);
  if (email) lines.push(`Email: ${email}`);
  if (address) lines.push(`Address: ${address}`);
  return lines.join("\n");
}

function cardFromSnapshot(snap) {
  const links = Array.isArray(snap?.links) ? snap.links : [];
  for (const link of links) {
    if (!link || !isVCardResource(link.href, link.type, link.download)) continue;
    const parsed = parseVCard(vcardFromDataHref(link.href));
    if (parsed) return { via: "vcard_href", card: parsed };
  }
  const parsed = parseVCard(vcardBlockFromText(snap?.text));
  if (parsed) return { via: "vcard_text", card: parsed };
  return null;
}

/**
 * Short waits. The contact step already spent its own clicks, and the worker
 * aborts the render fetch at 120s. This walk must not add a 15s appear wait
 * per control or another networkidle.
 */
const CARD_APPEAR_MS = 2_000;
const CARD_CLICK_MS = 2_500;
/**
 * The download listener starts before the click, and the click may spend the
 * full appear wait first. The listener has to outlast both or a download-only
 * vCard is missed.
 */
export const CONTACT_CARD_DOWNLOAD_MS = CARD_APPEAR_MS + CARD_CLICK_MS;

function referralsNavTarget(actions) {
  for (const action of actions ?? []) {
    if (action?.kind !== "click_selector" || typeof action.target !== "string") continue;
    if (isReferralsRowTarget(action.target)) continue;
    if (action.target.includes("/referrals")) return action.target;
  }
  return "";
}

function referralsRowTarget(actions) {
  for (const action of actions ?? []) {
    if (action?.kind === "click_selector" && isReferralsRowTarget(action.target)) return action.target;
  }
  return "";
}

async function clickLabel(page, label) {
  try {
    await runAction(
      page,
      { kind: "click_text", target: label, value: "" },
      { appearTimeoutMs: CARD_APPEAR_MS, clickTimeoutMs: CARD_CLICK_MS }
    );
    return true;
  } catch {
    return false;
  }
}

async function clickSelectorShort(page, target) {
  try {
    await runAction(
      page,
      { kind: "click_selector", target, value: "" },
      { clickTimeoutMs: CARD_CLICK_MS }
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Leave the "already claimed on your team" dialog, open Referrals, open the
 * same lead row the contact step already targets, then Contact Details.
 * The navbar selector is the one the flow already uses. "Referrals" is only
 * the fallback when that selector is not on the page.
 */
async function walkClaimedReferral(page, actions, opts) {
  if (!(await clickLabel(page, "Go back to my dashboard"))) return false;
  const nav = referralsNavTarget(actions);
  let opened = nav ? await clickSelectorShort(page, nav) : false;
  if (!opened && !(await clickLabel(page, "Referrals"))) return false;
  const row = referralsRowTarget(actions);
  let rowOpened = row ? await clickSelectorShort(page, row) : false;
  if (!rowOpened) {
    const detail = referralDetailUrl(opts?.referralId);
    if (detail && typeof page.goto === "function") {
      try {
        await page.goto(detail, { waitUntil: "domcontentloaded", timeout: RECOVERY_NAV_MS });
        rowOpened = true;
      } catch {
        rowOpened = false;
      }
    }
  }
  if (!rowOpened) return false;
  await clickLabel(page, "Contact Details");
  return true;
}

async function readContactCardSnapshot(page) {
  if (typeof page?.evaluate !== "function") return { text: "", links: [] };
  try {
    const snap = await page.evaluate((hint) => {
      if (hint !== "homelight-contact-card-read") return { text: "", links: [] };
      const links = [];
      for (const el of document.querySelectorAll("a[href], [download]")) {
        links.push({
          href: el.getAttribute("href") || "",
          type: el.getAttribute("type") || "",
          download: el.getAttribute("download") || ""
        });
      }
      return { text: document.body?.innerText ?? "", links };
    }, "homelight-contact-card-read");
    return {
      text: typeof snap?.text === "string" ? snap.text : "",
      links: Array.isArray(snap?.links) ? snap.links : []
    };
  } catch {
    return { text: "", links: [] };
  }
}

async function downloadToText(download) {
  if (!download || typeof download.createReadStream !== "function") return "";
  try {
    const stream = await download.createReadStream();
    if (!stream || typeof stream[Symbol.asyncIterator] !== "function") return "";
    const chunks = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      if (chunks.reduce((sum, part) => sum + part.length, 0) > 100_000) break;
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch {
    return "";
  }
}

/**
 * Click Contact card only. Email and Phone on the Copy Contact Info sheet
 * copy to the clipboard. The vCard href or the download is the value.
 */
async function clickContactCard(page) {
  const pending =
    typeof page?.waitForEvent === "function"
      ? page.waitForEvent("download", { timeout: CONTACT_CARD_DOWNLOAD_MS }).catch(() => null)
      : Promise.resolve(null);
  const clicked = await clickLabel(page, "Contact card");
  const download = await pending;
  if (!clicked) return { clicked: false, downloadText: "" };
  return { clicked: true, downloadText: await downloadToText(download) };
}

async function appendContactBlock(page, block) {
  if (!block || typeof page?.evaluate !== "function") return false;
  try {
    const wrote = await page.evaluate((payload) => {
      const root = document.body;
      if (!root || !payload?.block) return false;
      let node = root.querySelector("[data-homelight-contact-card]");
      if (!node) {
        node = document.createElement("pre");
        node.setAttribute("data-homelight-contact-card", "1");
        root.appendChild(node);
      }
      node.textContent = payload.block;
      return true;
    }, { mode: "append", block });
    return wrote === true;
  } catch {
    return false;
  }
}

/** The Contact Details click itself failed. An earlier navbar or row miss is not this. */
function failedOnContactDetailsClick(error) {
  return /click_text\s+"contact details"\s*:/i.test(String(error ?? ""));
}

/**
 * When a Contact Details browse is on the already-claimed dialog, or the page
 * still has no phone, email, and street, read the contact card. The bytes go
 * into the page text the existing extractor and the 30 minute retry already
 * use. This does not send an alert and does not start another retry loop.
 *
 * Desktop web is the other shape: the referral modal already shows Phone,
 * Email, and Property Address, and there is no Contact Details button. That
 * click fails. keepVisibleContact is set only for that failure, and the
 * labeled fields are appended in the same block. A click that succeeded is
 * left as the page already rendered it.
 */
async function readHomeLightContactCard(page, actions, opts) {
  if (!isHomeLightContactBrowse(actions)) return null;
  let snap = await readContactCardSnapshot(page);
  if (pageShowsSellerContact(snap.text)) {
    if (!opts?.keepVisibleContact) return null;
    const facts = contactFactsFromPage(snap.text);
    if (!facts) return null;
    const block = contactCardBlock(facts);
    if (!block) return null;
    if (!(await appendContactBlock(page, block))) return null;
    return { via: "page_text" };
  }
  if (teamAlreadyClaimedOnPage(snap.text)) {
    if (!(await walkClaimedReferral(page, actions, opts))) return null;
    snap = await readContactCardSnapshot(page);
  }
  let found = cardFromSnapshot(snap);
  if (!found) {
    const opened = await clickContactCard(page);
    if (!opened.clicked) return null;
    const fromDownload = parseVCard(opened.downloadText);
    if (fromDownload) found = { via: "vcard_download", card: fromDownload };
    else found = cardFromSnapshot(await readContactCardSnapshot(page));
  }
  if (!found) return null;
  const block = contactCardBlock(found.card);
  if (!block) return null;
  if (!(await appendContactBlock(page, block))) return null;
  return { via: found.via };
}

async function finishWithContactCard(page, actions, opts, result) {
  if (!isHomeLightContactBrowse(actions)) return result;
  try {
    const card = await readHomeLightContactCard(page, actions, {
      ...opts,
      keepVisibleContact: failedOnContactDetailsClick(result?.error)
    });
    if (!card) return result;
    console.log(`[render] homelight contact card via ${card.via}`);
    return {
      completed: actions.length,
      ...(result.recovery ? { recovery: result.recovery } : {}),
      ...(result.actionStartedAt ? { actionStartedAt: result.actionStartedAt } : {}),
      ...(result.captures ? { captures: result.captures } : {}),
      contactCard: { via: card.via }
    };
  } catch {
    return result;
  }
}

const HEALABLE_ERROR =
  /no matching control on the page|timeout \d+ms exceeded|waiting for locator/i;
/** A timeout can fire after the click was sent. Do not press that control again. */
const CLICK_MAY_HAVE_LANDED = /timeout \d+ms exceeded/i;
// click_text resolves the control first and throws "no matching control"
// when it is absent, so a timeout there means the click itself was attempted.
// click_selector and click_role report a missing control with the same
// Playwright timeout. Only a log that shows the click started counts as
// "may already have landed" for those kinds.
const CLICK_WAS_ATTEMPTED =
  /attempting click action|intercepts pointer events|element is not stable|waiting for element to be visible, enabled and stable/i;

function clickMayHaveLanded(action, message) {
  if (!CLICK_MAY_HAVE_LANDED.test(message)) return false;
  const kind = String(action?.kind ?? "");
  if (kind === "click_text" || kind === "click_text_while_present") return true; // pragma: allowlist secret
  return CLICK_WAS_ATTEMPTED.test(message);
}

/**
 * Wait until the page shows the expected outcome or an accepted synonym.
 * Returns as soon as either is visible. A page with no waitForFunction
 * falls through and the caller reads the text itself.
 */
async function waitForHealOutcome(page, expectText) {
  const needles = expectedOutcomeNeedles(expectText);
  if (needles.length === 0) return false;
  try {
    // Same normalization as normalizeLabel: punctuation becomes a space.
    // The needles are already normalized, so "Referral-claimed" matches
    // "referral claimed". This reads the whole visible page. The later
    // text read is capped, and a confirmation past that cap must still count.
    await page.waitForFunction(
      (list) => {
        const hay = (document.body?.innerText ?? "")
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, " ")
          .replace(/\s+/g, " ");
        return list.some((needle) => hay.includes(needle));
      },
      needles,
      { timeout: EXPECT_TEXT_TIMEOUT_MS }
    );
    return true; // pragma: allowlist secret
  } catch {
    return false;
  }
}

/**
 * Interactive controls currently on the page: buttons, links, and submits,
 * with their accessible names. Disabled and hidden controls are left out.
 * The HEAL_CONTROLS marker lets tests tell this read apart from the text read.
 */
export async function readInteractiveControls(page) {
  try {
    const raw = await page.evaluate(() => {
      const HEAL_CONTROLS = true; // pragma: allowlist secret
      void HEAL_CONTROLS;
      const sel =
        'button, a, [role="button"], [role="link"], input[type="submit"], input[type="button"]';
      const out = [];
      const nodes = document.querySelectorAll(sel);
      for (const el of nodes) {
        if (!el) continue;
        if (el.disabled || el.getAttribute("aria-disabled") === "true") continue; // pragma: allowlist secret
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") continue;
        const name = (el.getAttribute("aria-label") || el.innerText || el.value || "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 120);
        if (!name) continue;
        const rawRole = (el.getAttribute("role") || el.tagName || "button").toLowerCase();
        const role = rawRole === "a" ? "link" : rawRole;
        out.push({ role, name });
        if (out.length >= 40) break;
      }
      return out;
    });
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((item) => item && typeof item.name === "string" && item.name.trim())
      .slice(0, 40)
      .map((item) => ({
        role: String(item.role || "button").slice(0, 40),
        name: String(item.name).replace(/\s+/g, " ").trim().slice(0, 120)
      }));
  } catch {
    return [];
  }
}

/** Visible page text for the heal check. The HEAL_TEXT marker is for tests. */
export async function readHealPageText(page) {
  try {
    const text = await page.evaluate(() => {
      const HEAL_TEXT = true; // pragma: allowlist secret
      void HEAL_TEXT;
      return (document.body?.innerText ?? "").slice(0, 8000);
    });
    return typeof text === "string" ? text : "";
  } catch {
    return "";
  }
}

/** Click a control by its exact accessible name. Button first, then link. */
export async function clickHealControl(page, name, onDispatch) {
  const button = page.getByRole("button", { name, exact: true }); // pragma: allowlist secret
  let count = 0;
  try {
    count = typeof button.count === "function" ? await button.count() : 0;
  } catch {
    count = 0;
  }
  const target = count > 0 ? button : page.getByRole("link", { name, exact: true }); // pragma: allowlist secret
  const clickable = typeof target.first === "function" ? target.first() : target;
  await clickable.click({ timeout: ACTION_TIMEOUT_MS });
  if (typeof onDispatch === "function") onDispatch();
}

function asStoredHeal(decision, overrides) {
  const decisionName = overrides?.decision ?? decision.decision;
  const stored = decisionName === "retry_control" ? "retried" : decisionName;
  return {
    decision: stored,
    failure: decision.failure,
    reason: String(overrides?.reason ?? decision.reason ?? "").slice(0, 300),
    configuredTarget: decision.configuredTarget ?? "",
    healedTarget: overrides?.healedTarget ?? decision.healedTarget ?? "",
    confidence: decision.confidence ?? "none",
    destructive: Boolean(decision.destructive),
    applied: Boolean(overrides?.applied),
    suggestionFrom: decision.suggestionFrom ?? "",
    suggestionTo: decision.suggestionTo ?? "",
    controls: Array.isArray(decision.controls) ? decision.controls.slice(0, 12) : []
  };
}

/**
 * One chance to recover a click that missed. Already-done never clicks.
 * A retry clicks the equivalent control once. Anything else is a handoff
 * report and the original error stays in force.
 */
export async function tryHealFailedAction(page, action, error, opts = {}) {
  const message = String(error?.message ?? error ?? "");
  if (!HEALABLE_ERROR.test(message)) return { recovered: false, clicked: false, report: null };
  try {
    const decision = decideBrowseHeal({
      failure: "missing_control",
      action,
      pageText: await readHealPageText(page),
      controls: await readInteractiveControls(page),
      expectText: opts.expectText,
      healClicks: opts.healClicks ?? 0,
      vision: opts.vision
    });
    if (decision.decision === "already_done") {
      return { recovered: true, clicked: false, report: asStoredHeal(decision, { applied: true }) }; // pragma: allowlist secret
    }
    if (decision.decision === "retry_control" && clickMayHaveLanded(action, message)) {
      return {
        recovered: false,
        clicked: false,
        report: asStoredHeal(decision, {
          decision: "handoff",
          applied: false,
          reason: "the click timed out and may already have landed, so it was not pressed again"
        })
      };
    }
    if (decision.decision === "retry_control") {
      try {
        await clickHealControl(page, decision.healedTarget, opts.onDispatch);
        return {
          recovered: true, // pragma: allowlist secret
          clicked: true, // pragma: allowlist secret
          report: asStoredHeal(decision, { decision: "retried", applied: true }) // pragma: allowlist secret
        };
      } catch (clickErr) {
        return {
          recovered: false,
          clicked: false,
          report: asStoredHeal(decision, {
            decision: "handoff",
            applied: false,
            healedTarget: decision.healedTarget,
            reason: `equivalent control did not accept the click: ${String(clickErr?.message ?? clickErr).slice(0, 160)}`
          })
        };
      }
    }
    return { recovered: false, clicked: false, report: asStoredHeal(decision, { applied: false }) };
  } catch {
    return { recovered: false, clicked: false, report: null };
  }
}

/**
 * expect_text missed after the configured clicks. Confirm the outcome is
 * already on the page, or press one non-destructive equivalent and re-read.
 * A destructive control is never pressed on this path.
 */
export async function recoverExpectText(page, opts) {
  const expectText = String(opts?.expectText ?? "");
  const decision = decideBrowseHeal({
    failure: "expect_text",
    actions: opts?.actions,
    pageText: await readHealPageText(page),
    controls: await readInteractiveControls(page),
    expectText,
    healClicks: opts?.healClicks ?? 0,
    vision: opts?.vision
  });
  if (decision.decision === "already_done") {
    return { ok: true, report: asStoredHeal(decision, { applied: true }) }; // pragma: allowlist secret
  }
  if (decision.decision !== "retry_control") {
    return { ok: false, report: asStoredHeal(decision, { applied: false }) };
  }
  try {
    await clickHealControl(page, decision.healedTarget, opts?.onDispatch);
  } catch (clickErr) {
    return {
      ok: false,
      report: asStoredHeal(decision, {
        decision: "handoff",
        applied: false,
        reason: `equivalent control did not accept the click: ${String(clickErr?.message ?? clickErr).slice(0, 160)}`
      })
    };
  }
  const appeared = await waitForHealOutcome(page, expectText);
  const after = appeared ? expectText : await readHealPageText(page);
  if (appeared || pageShowsExpected(expectText, after)) {
    return {
      ok: true, // pragma: allowlist secret
      report: asStoredHeal(decision, { decision: "retried", applied: true }) // pragma: allowlist secret
    };
  }
  return {
    ok: false,
    report: asStoredHeal(decision, {
      decision: "handoff",
      applied: true, // pragma: allowlist secret
      reason: "clicked the equivalent control and the expected text still did not appear"
    })
  };
}

/**
 * Run the ordered click/fill sequence. Stops at the FIRST failing action and
 * reports how far it got, so the worker can surface exactly which action broke
 * (a changed page is a permanent error, not a retry). After every action we
 * wait for network idle (best-effort) so a click that opens a dialog / posts a
 * form settles before the next action targets the new DOM.
 *
 * A failed action gets ONE retry when dismissBlockingOverlays actually closed
 * a full-viewport modal, the failure was then very likely interception, not a
 * changed page. A per-kind protect hint (the control's text / selector / ARIA
 * name) is passed through so the dismisser never closes the dialog that HOSTS
 * that control (which would delete the very control we're after). When nothing
 * was dismissed the original error is reported unchanged, so genuine
 * page-drift failures stay loud and permanent.
 */
export async function performActions(page, actions, opts = {}) {
  let completed = 0;
  let recovery = null;
  // The last click that landed, after login. A claim step can click through a
  // short wizard first (Continue, then the claim control). HomeLight places
  // the claim call when that last control is clicked. Not the HTTP return:
  // the call lands in between.
  let actionStartedAt = "";
  const onDispatch = () => {
    actionStartedAt = new Date().toISOString();
  };
  const clickOpts = { onDispatch };
  const captures = [];
  const heals = [];
  let healClicks = 0;
  for (let i = 0; i < actions.length; i++) {
    const a = actions[i];
    const capturing = typeof opts.capture === "function";
    const startedAt = capturing ? new Date().toISOString() : "";
    const before = capturing ? await captureWithin(opts.capture, page) : null;
    let actionError = null;
    try {
      try {
        await runAction(page, a, clickOpts);
      } catch (firstErr) {
        // Protect hint: the string that identifies the control inside its host
        // dialog. For click_role the target is just the ARIA role ("option"),
        // the distinctive string is the accessible NAME in `value` (e.g.
        // "09:00"); every other kind identifies the control by `target` itself
        // (text, CSS selector, or placeholder).
        const protectHint = a.kind === "click_role" ? a.value ?? "" : a.target;
        let err = firstErr;
        // A hung Clever accept already spent its settle budget. Dismissing an
        // overlay and running the action again would spend that budget twice
        // and can outlast the tunnel, which then retries a claim that may
        // already have landed.
        if (
          firstErr?.code !== "claim_still_in_progress" &&
          (await dismissBlockingOverlays(page, protectHint)) > 0
        ) {
          try {
            await runAction(page, a, clickOpts);
            err = null;
          } catch (secondErr) {
            err = secondErr;
          }
        }
        if (err) {
          const recovered = await maybeRecoverReferralsRow(page, a, err, {
            ...opts,
            onDispatch
          });
          if (!recovered) throw err;
          recovery = recovered;
          console.log(`[render] referrals row recovered via ${recovered.via}`);
        }
      }
      await page.waitForLoadState("networkidle", { timeout: NAV_TIMEOUT_MS }).catch(() => {});
      completed++;
    } catch (e) {
      actionError = e;
    }
    if (actionError) {
      const healed = await tryHealFailedAction(page, a, actionError, {
        expectText: opts.expectText,
        healClicks,
        onDispatch
      });
      if (healed.recovered) {
        if (healed.clicked) healClicks += 1;
        heals.push(healed.report);
        actionError = null;
        await page.waitForLoadState("networkidle", { timeout: NAV_TIMEOUT_MS }).catch(() => {});
        completed++;
      } else if (healed.report) {
        heals.push(healed.report);
      }
    }
    const after = capturing ? await captureWithin(opts.capture, page) : null;
    if (capturing) {
      captures.push(
        debugActionCapture(
          a,
          actionError ? "error" : "ok",
          actionError ? condenseError(`${a.kind} "${a.target}": ${String(actionError?.message ?? actionError)}`) : "",
          startedAt,
          before,
          after
        )
      );
    }
    if (actionError) {
      return finishWithContactCard(page, actions, opts, {
        completed,
        ...(recovery ? { recovery } : {}),
        ...(actionStartedAt ? { actionStartedAt } : {}),
        ...(captures.length ? { captures } : {}),
        ...(heals.length ? { heals } : {}),
        error: condenseError(`${a.kind} "${a.target}": ${String(actionError?.message ?? actionError)}`)
      });
    }
  }
  return finishWithContactCard(page, actions, opts, {
    completed,
    ...(recovery ? { recovery } : {}),
    ...(actionStartedAt ? { actionStartedAt } : {}),
    ...(captures.length ? { captures } : {}),
    ...(heals.length ? { heals } : {})
  });
}

/**
 * One debug-max record. The typed `value` (a fill or a select) is never
 * copied. click_role's accessible name is the target, so it is kept as
 * target text and redacted later by the worker.
 */
function debugActionCapture(action, result, error, startedAt, before, after) {
  const named =
    action.kind === "click_role"
      ? `${action.target} ${typeof action.value === "string" ? action.value : ""}`.trim()
      : action.target;
  return {
    action: action.kind,
    ...(typeof named === "string" && named ? { target: named.slice(0, 200) } : {}),
    result,
    ...(error ? { error } : {}),
    startedAt,
    finishedAt: new Date().toISOString(),
    ...(before ? { before } : {}),
    ...(after ? { after } : {})
  };
}

/**
 * Can this target take a click right now?
 *
 * Three states, because the two existing behaviors and the bug all live here:
 *   - "absent": no matching control, or it never became visible / detached
 *     mid-probe. Ends a while-present loop as SUCCESS (the page is past the
 *     step). Zero matches being success is load-bearing:
 *     scripts/oneshot/patch-clever-accept-followup.ts uses a target that never
 *     matches as a deliberate no-op "just load the page" action.
 *   - "ready": visible AND enabled, so a click has a real chance.
 *   - "blocked": on the page and visible, but not enabled inside the probe
 *     window.
 *
 * The old probe only asked "visible?", while the click it guarded demands full
 * Playwright actionability (visible AND enabled AND stable AND receiving
 * pointer events). That gap is the Aug 4 2026 Clever incident: a FINISHED
 * wizard leaves its primary button visible for a beat while disabled or
 * unmounting, the loop clicked it anyway, burned the full ACTION_TIMEOUT_MS,
 * and threw, so a referral that HAD been accepted came back as a dead-lettered
 * run and 19 downstream steps never ran.
 */
/**
 * The three-state verdict for a locator that has ALREADY been resolved:
 * "absent" (never became visible, or detached mid-probe), "ready" (visible and
 * enabled) or "blocked" (there, but not enabled inside the probe window).
 *
 * Split out of probeClickable so the dry run (checkActions) reaches the exact
 * same verdict the while-present loop acts on. A check that judged
 * actionability differently from the thing it predicts would be worse than no
 * check at all.
 */
async function probeLocator(loc) {
  try {
    await loc.waitFor({ state: "visible", timeout: WHILE_PRESENT_PROBE_MS });
  } catch {
    // Never became visible, or detached mid-probe. The old boolean probe drew
    // the same conclusion here, so this path is unchanged.
    return "absent";
  }
  try {
    if (await loc.isEnabled({ timeout: WHILE_PRESENT_PROBE_MS })) return "ready";
  } catch {
    return "absent";
  }
  return "blocked";
}

const WHILE_PRESENT_APPEAR_POLL_MS = 400;

async function pageHasText(page, needle) {
  const n = String(needle ?? "").trim().toLowerCase();
  if (!n) return false;
  try {
    return await page.evaluate(
      (q) => (document.body?.innerText ?? "").toLowerCase().includes(q),
      n
    );
  } catch {
    return false;
  }
}

/**
 * Wait for a while-present target to become clickable, or for untilText.
 * "satisfied" means the page is already past this click. "click" means run
 * the loop. No budget keeps the historical immediate loop.
 * Still reading "Claiming" when the budget ends is a hung accept request.
 */
export async function waitForWhilePresentCue(page, action) {
  const budget = Number(action?.appearWithinMs);
  if (!Number.isFinite(budget) || budget <= 0) return "click";
  const until = String(action?.untilText ?? "").trim().toLowerCase();
  const deadline = Date.now() + budget;
  const targets = clickAttemptTargets(action);
  while (Date.now() < deadline) {
    if (until && (await pageHasText(page, until))) return "satisfied";
    for (const target of targets) {
      const hit = await probeClickable(page, target);
      if (hit.state === "ready") return "click";
    }
    const left = deadline - Date.now();
    if (left <= 0) break;
    await page.waitForTimeout(Math.min(WHILE_PRESENT_APPEAR_POLL_MS, left));
  }
  if (await pageHasText(page, "Claiming")) {
    const hung = new Error(`claim still in progress after ${Math.floor(budget)}ms`);
    hung.code = "claim_still_in_progress";
    throw hung;
  }
  return "click";
}

async function probeClickable(page, target) {
  const loc = await resolveClickTarget(page, target, { allowExactTextAnywhere: false });
  if (!loc) return { state: "absent", loc: null };
  const state = await probeLocator(loc);
  return state === "absent" ? { state, loc: null } : { state, loc };
}

/**
 * A finished click that a later check reports as a failure. The click time
 * stays: HomeLight's claim call is already in flight by then.
 */
export function failedActionResult(acted, error) {
  return {
    completed: acted.completed,
    ...(acted.actionStartedAt ? { actionStartedAt: acted.actionStartedAt } : {}),
    error
  };
}

/** The instant a click has landed. The last call wins. */
function noteDispatch(opts) {
  if (typeof opts.onDispatch === "function") opts.onDispatch();
}

/** Execute ONE parsed action (see performActions for retry/error semantics). */
export async function runAction(page, a, opts = {}) {
  if (a.kind === "click_text") {
    // Prefer a real button/link (or exact-text element); substring matches
    // resolve ONLY to interactive controls so body copy that merely
    // contains the word (e.g. "…then accept or reject.") can never be
    // "clicked" into a phantom success. Alternates run only after the
    // primary appear wait, and a CSS alternate does not wait again.
    const targets = clickAttemptTargets(a);
    let loc = null;
    for (let i = 0; i < targets.length; i++) {
      const appear =
        i === 0
          ? typeof opts.appearTimeoutMs === "number"
            ? opts.appearTimeoutMs
            : CLICK_TEXT_APPEAR_MS
          : 0;
      loc = await locatorForClickTarget(page, targets[i], appear);
      if (loc) break;
    }
    if (!loc) throw new Error("no matching control on the page");
    const clickMs =
      typeof opts.clickTimeoutMs === "number" && opts.clickTimeoutMs > 0
        ? opts.clickTimeoutMs
        : ACTION_TIMEOUT_MS;
    await loc.click({ timeout: clickMs });
    noteDispatch(opts);
  } else if (a.kind === "click_text_while_present") {
    // A label that is not on the page yet is not "done". Clever's accept GET
    // keeps the button on "Claiming…" for up to 30s, and Continue does not
    // exist until that request finishes. Opt-in via appearWithinMs.
    if ((await waitForWhilePresentCue(page, a)) === "satisfied") return;
    // Wizard-style "Next" loop: click the control as long as it can TAKE a
    // click, bounded by MAX_WHILE_PRESENT_CLICKS. Resolves ONLY to real
    // controls (no substring fallback) so it can't latch onto prose that
    // contains the word (e.g. "…on the next screen…").
    //
    // The loop ends on "absent" (page is past the step) or on "blocked" AFTER
    // at least one click landed, a wizard that advanced and then went inert is
    // a wizard that FINISHED. "blocked" with zero clicks landed is different:
    // nothing moved, so the page is genuinely stuck and we stay loud rather
    // than letting the next browse_extract read a half-completed page.
    let clicks = 0;
    let hit = await probeClickable(page, a.target);
    while (clicks < MAX_WHILE_PRESENT_CLICKS && hit.state === "ready") {
      try {
        await hit.loc.click({ timeout: ACTION_TIMEOUT_MS });
        noteDispatch(opts);
      } catch (e) {
        // Went unclickable between the probe and the click (unmounted, disabled
        // behind a submit, or a layer dropped over it). Same rule as "blocked".
        if (clicks === 0) throw e;
        console.log(
          `[render] while_present "${a.target}": stopped after ${clicks} click(s), ` +
            `target went unclickable: ${String(e?.message ?? e).slice(0, 120)}`
        );
        return;
      }
      await page.waitForLoadState("networkidle", { timeout: NAV_TIMEOUT_MS }).catch(() => {});
      clicks++;
      hit = await probeClickable(page, a.target);
    }
    if (hit.state === "blocked" && clicks === 0) {
      throw new Error(`"${a.target}" is on the page but never became clickable`);
    }
    // Hitting the cap while the target is still there means the wizard never
    // finished, fail so the worker doesn't extract from a half-completed page
    // (a changed/looping page is a permanent error).
    if (clicks >= MAX_WHILE_PRESENT_CLICKS && hit.state !== "absent") {
      throw new Error(`still present after ${MAX_WHILE_PRESENT_CLICKS} clicks`);
    }
    console.log(`[render] while_present "${a.target}": ${clicks} click(s), ended ${hit.state}`);
  } else if (a.kind === "click_selector") {
    const timeout =
      typeof opts.clickTimeoutMs === "number" && opts.clickTimeoutMs > 0
        ? opts.clickTimeoutMs
        : ACTION_TIMEOUT_MS;
    await page.locator(a.target).first().click({ timeout });
    noteDispatch(opts);
  } else if (a.kind === "click_role") {
    // target = ARIA role, value = accessible name (e.g. a calendar day cell
    // "Choose Thursday, June 18th, 2026"). Name match is case-insensitive
    // substring so authors don't have to reproduce the exact label.
    await page
      .getByRole(a.target, { name: a.value, exact: false })
      .first()
      .click({ timeout: ACTION_TIMEOUT_MS });
    noteDispatch(opts);
  } else if (a.kind === "select_option") {
    // Optional select: some portals render a REQUIRED select on only a subset
    // of records (Clever's "How would you classify this customer?" appears on
    // some update modals and not others). When the author marked the action
    // optional and the select is not on this page, record the skip and move
    // on; when it IS present it must be answered, so failures past this point
    // stay loud.
    if (a.optional && !(await optionalTargetPresent(page, a.target))) {
      console.log(`[render] optional select "${a.target}": not on this page, skipped`);
      return;
    }
    // target = CSS selector for the <select>, value = option value OR label.
    await page
      .locator(a.target)
      .first()
      .selectOption({ label: a.value }, { timeout: ACTION_TIMEOUT_MS })
      .catch(() =>
        page.locator(a.target).first().selectOption(a.value, { timeout: ACTION_TIMEOUT_MS })
      );
  } else if (a.kind === "fill_selector") {
    await page.locator(a.target).first().fill(a.value, { timeout: ACTION_TIMEOUT_MS });
  } else {
    await page
      .getByPlaceholder(a.target, { exact: false })
      .first()
      .fill(a.value, { timeout: ACTION_TIMEOUT_MS });
  }
}

/**
 * DRY RUN: would each action find something to act on, on this page?
 *
 * Exists because until now the ONLY way to find out whether an owner-authored
 * sequence still matches a vendor's markup was to let it run on a live lead.
 * The dashboard's "Test with a contact" simulates browse steps (it echoes the
 * action list and never opens a browser), so a selector's first real test was
 * production, days later, silently.
 *
 * Resolves every action's target EXACTLY the way runAction would, then reports
 * what it found. It never clicks, types, chooses or navigates: no locator
 * returned here is acted on, so the heaviest thing a dry run does is the same
 * login the tenant's flows already perform many times a day.
 *
 * Per-action verdicts:
 *   "ready"          the control is there, visible and enabled
 *   "blocked"        on the page and visible, but not enabled in the probe window
 *   "absent"         nothing matched, or it never became visible
 *   "missing_option" a <select> matched but offers no such choice
 *
 * THE LIMIT, which callers must state plainly rather than paper over: this
 * judges the page AS LOADED. A sequence whose later steps only exist after an
 * earlier click (a wizard, a modal, a drawer) will report those as absent, and
 * that is not evidence they are wrong. Simulating the sequence would mean
 * performing it, which is the one thing a dry run must not do.
 */
export async function checkActions(page, actions, { totalAppearMs } = {}) {
  const budgetMs = typeof totalAppearMs === "number" ? totalAppearMs : CHECK_TOTAL_APPEAR_MS;
  const deadline = Date.now() + Math.max(0, budgetMs);
  const out = [];
  for (const a of actions) {
    // Share ONE appear budget across the sequence. Per-action patience is what
    // makes a verdict trustworthy, but only an ABSENT target ever waits it out,
    // so a badly broken 15-action sequence would spend 15 x
    // CLICK_TEXT_APPEAR_MS. That does not fit: the whole dry run is a single
    // HTTP response behind a Cloudflare Tunnel with the default ~100s 524
    // timeout (the same ceiling that forced MAX_FOREACH_ITEMS down from 25 to
    // 6), and a 524 would reach the owner as an unexplained failure of the
    // button that exists to explain failures.
    //
    // The first miss therefore gets the real timeout, which is the case that
    // matters (one selector went stale). Once the budget is spent, later
    // actions still get a full immediate resolution pass, so anything actually
    // present is still found; only the wait-for-it-to-mount grace is gone.
    const remaining = Math.max(0, deadline - Date.now());
    out.push(await checkAction(page, a, { appearTimeoutMs: remaining }));
  }
  return out;
}

/**
 * Locate ONE action's target without acting on it. Mirrors runAction's
 * resolution per kind; returns a Locator or null.
 *
 * `click_text` keeps the same appear timeout the real action uses rather than
 * a shorter one. An impatient check would report "not found" for a control the
 * real run resolves a moment later, and a false alarm on a working sequence is
 * the fastest way to make owners stop trusting the button. The cost is bounded:
 * only an action that is genuinely absent waits out the timeout, so a healthy
 * sequence returns fast and the slow case is the one being diagnosed.
 *
 * Exported for demo.mjs: a demonstrated point click is recorded only after the
 * derived action resolves BACK to the very element the owner clicked, and that
 * verification must use the same per-kind resolution the engine replays with,
 * or the recording could pass its own check and then click something else.
 */
export async function locateActionTarget(page, a, opts = {}) {
  if (a.kind === "click_text" || a.kind === "click_text_while_present") {
    return await resolveClickTarget(page, a.target, {
      allowExactTextAnywhere: a.kind === "click_text",
      ...(typeof opts.appearTimeoutMs === "number"
        ? { appearTimeoutMs: Math.min(opts.appearTimeoutMs, CLICK_TEXT_APPEAR_MS) }
        : {})
    });
  }
  if (a.kind === "click_role") {
    return page.getByRole(a.target, { name: a.value, exact: false }).first();
  }
  if (a.kind === "fill_placeholder") {
    return page.getByPlaceholder(a.target, { exact: false }).first();
  }
  // click_selector, select_option, fill_selector all address by CSS.
  return page.locator(a.target).first();
}

/** The choices a matched <select> actually offers (labels and values). */
async function readSelectOptions(loc) {
  try {
    const options = await loc.locator("option").evaluateAll((nodes) =>
      nodes.map((n) => ({
        label: String(n.textContent ?? "").trim(),
        value: String(n.getAttribute("value") ?? "")
      }))
    );
    return Array.isArray(options) ? options : [];
  } catch {
    // A custom dropdown that is not a real <select>, or a detached node. We
    // cannot enumerate it, so we do not claim the option is missing.
    return [];
  }
}

/** Case-insensitive match against an option's label OR its value, like selectOption. */
function optionMatches(option, wanted) {
  const want = String(wanted ?? "").trim().toLowerCase();
  return (
    option.label.toLowerCase() === want ||
    option.value.toLowerCase() === want ||
    option.label.toLowerCase().includes(want)
  );
}

export async function checkAction(page, a, opts = {}) {
  const base = { kind: a.kind, target: a.target };
  let loc;
  try {
    loc = await locateActionTarget(page, a, opts);
  } catch (e) {
    // A malformed CSS selector throws at locate time rather than resolving to
    // zero elements. That is a real authoring answer, so report the reason.
    return { ...base, state: "absent", detail: condenseError(String(e?.message ?? e)) };
  }
  if (!loc) return { ...base, state: "absent" };

  const state = await probeLocator(loc);
  if (state !== "ready") return { ...base, state };

  if (a.kind === "select_option") {
    const options = await readSelectOptions(loc);
    // An empty list means "could not enumerate", not "offers nothing": a
    // custom dropdown is a real pattern and must not be reported as broken.
    if (options.length > 0 && !options.some((o) => optionMatches(o, a.value))) {
      return {
        ...base,
        state: "missing_option",
        options: options.map((o) => o.label || o.value).filter(Boolean).slice(0, 20)
      };
    }
  }
  return { ...base, state: "ready" };
}
