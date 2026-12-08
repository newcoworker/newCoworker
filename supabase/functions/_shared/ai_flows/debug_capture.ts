/**
 * AiFlow browser debug levels.
 *
 * `screens` is the existing per-step capture (`captureStepScreenshots`): one
 * screenshot and page source at `{business}/{run}/step-N.jpg|.html`, and a
 * retry overwrites that object.
 *
 * `max` captures a before and after screenshot plus page source for every
 * browser action, under
 * `{business}/{run}/step-N/attempt-K/action-M-{before|after}.jpg|.html`,
 * plus `manifest.json` in that attempt folder. A new attempt never reuses
 * the previous attempt's names, so a retry does not overwrite. Everything
 * stays in the private `aiflow-screenshots` bucket, under the same
 * `{business}/{run}/` prefix the 90-day retention sweep lists.
 *
 * HTML is redacted before upload. Cookies and response headers are never
 * copied into a stored object.
 */

export type DebugLevel = "off" | "screens" | "max";

/** How long a newly enabled max window lasts when the caller does not pass a sooner time. */
export const DEBUG_MAX_DEFAULT_MS = 3 * 24 * 60 * 60 * 1000;

/** Stop storing max captures for a run after this many bytes. */
export const DEBUG_MAX_RUN_BYTE_CAP = 50 * 1024 * 1024;

const REDACTED = "[redacted]";

export type DebugOptions = {
  debugLevel?: string;
  debugMaxUntil?: string;
  captureStepScreenshots?: boolean;
};

export class DebugMaxForbiddenError extends Error {
  status = 403;
  constructor() {
    super("Debug max is only available to a verified platform admin.");
    this.name = "DebugMaxForbiddenError";
  }
}

/**
 * Effective capture level for one run.
 *
 * An explicit `debugLevel` wins. When it is absent, `captureStepScreenshots:
 * true` is `screens` and anything else is `off`. `max` past `debugMaxUntil`
 * (or with no until) falls back to `screens` when the legacy flag is on,
 * otherwise `off`.
 */
export function resolveDebugLevel(
  options: DebugOptions | null | undefined,
  nowMs: number
): DebugLevel {
  const explicit = options?.debugLevel;
  const legacyScreens = options?.captureStepScreenshots === true;
  let level: DebugLevel;
  if (explicit === "max" || explicit === "screens" || explicit === "off") {
    level = explicit;
  } else if (legacyScreens) {
    level = "screens";
  } else {
    level = "off";
  }
  if (level !== "max") return level;
  const until = Date.parse(options?.debugMaxUntil ?? "");
  // A window longer than 3 days is not honored, even if it is still in the
  // future. Callers re-check this on every capture, not only at claim.
  if (
    !Number.isFinite(until) ||
    until <= nowMs ||
    until > nowMs + DEBUG_MAX_DEFAULT_MS
  ) {
    return legacyScreens ? "screens" : "off";
  }
  return "max";
}

export type DebugLevelActor = {
  email?: string | null;
  aal?: string | null;
  /**
   * Ignored. A client-supplied admin flag never authorizes max. The check
   * is `hasAdminMfa`: ADMIN_EMAIL and aal2.
   */
  isAdminFlag?: boolean;
};

export type DebugLevelWrite =
  | { ok: true; debugLevel?: DebugLevel; debugMaxUntil?: string }
  | { ok: false; error: string };

function callerMaySetDebugMax(
  actor: DebugLevelActor | null | undefined,
  adminEmail: string | null | undefined
): boolean {
  const email = actor?.email?.trim().toLowerCase() ?? "";
  const admin = (adminEmail ?? "").trim().toLowerCase();
  return email.length > 0 && email === admin && actor?.aal === "aal2";
}

const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function clampDebugMaxUntil(incoming: string | undefined, nowMs: number): string {
  const max = nowMs + DEBUG_MAX_DEFAULT_MS;
  const parsed = incoming && ISO_TS.test(incoming) ? Date.parse(incoming) : Number.NaN;
  if (Number.isFinite(parsed) && parsed > nowMs && parsed <= max) {
    return new Date(parsed).toISOString();
  }
  return new Date(max).toISOString();
}

/**
 * Decide whether a definition write may carry debug max.
 *
 * A non-admin cannot turn max on or move `debugMaxUntil`. An unchanged echo
 * of a max window already stored is allowed, for admins and non-admins
 * alike, so a dashboard save that round-trips the definition does not
 * strip it and does not extend it. Only a genuine turn-on (level changed
 * to max from something else) or an explicit change to a valid
 * `debugMaxUntil` stamps a fresh window; an unchanged max with a missing,
 * expired, or non-ISO window stays that way. A fake `isAdminFlag` is not
 * read. Email plus aal2 is the only grant, the same pair as `hasAdminMfa`.
 */
export function applyDebugLevelWrite(args: {
  email?: string | null;
  aal?: string | null;
  /** The configured platform admin email. Callers pass ADMIN_EMAIL. */
  adminEmail?: string | null;
  isAdminFlag?: boolean;
  stored: DebugOptions | null | undefined;
  incoming: DebugOptions | null | undefined;
  nowMs: number;
}): DebugLevelWrite {
  void args.isAdminFlag;
  const incomingLevel = args.incoming?.debugLevel;
  const storedLevel = args.stored?.debugLevel;
  const may = callerMaySetDebugMax(args, args.adminEmail);
  if (incomingLevel === "max") {
    const incomingUntil = args.incoming?.debugMaxUntil;
    const storedUntil = args.stored?.debugMaxUntil;
    const turningOn = storedLevel !== "max";
    // An explicit until change only counts when the incoming value is a
    // valid ISO timestamp. A missing, expired, or non-ISO until is an echo
    // of the stored window, not a new window.
    const untilChanged =
      incomingUntil !== undefined && ISO_TS.test(incomingUntil) && incomingUntil !== storedUntil;
    if (!turningOn && !untilChanged) {
      return {
        ok: true,
        debugLevel: "max",
        debugMaxUntil: storedUntil
      };
    }
    if (!may) {
      return { ok: false, error: new DebugMaxForbiddenError().message };
    }
    return {
      ok: true,
      debugLevel: "max",
      debugMaxUntil: clampDebugMaxUntil(incomingUntil, args.nowMs)
    };
  }
  if (incomingLevel === "off" || incomingLevel === "screens") {
    return { ok: true, debugLevel: incomingLevel };
  }
  if (incomingLevel === undefined && storedLevel === "max") {
    return {
      ok: true,
      debugLevel: "max",
      debugMaxUntil: args.stored?.debugMaxUntil
    };
  }
  if (incomingLevel === undefined) return { ok: true };
  return { ok: false, error: "debugLevel must be off, screens, or max." };
}

export function withDebugLevelDecision<T extends { options?: Record<string, unknown> }>(
  definition: T,
  decision: Extract<DebugLevelWrite, { ok: true }>
): Omit<T, "options"> & { options?: Record<string, unknown> } {
  const options: Record<string, unknown> = { ...(definition.options ?? {}) };
  if (decision.debugLevel) {
    options.debugLevel = decision.debugLevel;
    if (decision.debugLevel === "max" && decision.debugMaxUntil) {
      options.debugMaxUntil = decision.debugMaxUntil;
    } else {
      delete options.debugMaxUntil;
    }
  } else {
    delete options.debugLevel;
    delete options.debugMaxUntil;
  }
  if (Object.keys(options).length === 0) {
    const next = { ...definition };
    delete next.options;
    return next;
  }
  return { ...definition, options };
}

const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const HEX_RE = /\b(?:0x)?[a-fA-F0-9]{32,}\b/g;
// The leading character is kept. `\b` stops before `=` padding and also
// splits a token that sits against a quote, so the boundary is explicit.
const B64_RE = /(^|[^A-Za-z0-9+/])([A-Za-z0-9+/]{40,}={0,2})(?![A-Za-z0-9+/])/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Over-redacts on purpose. Any digit run long enough to be a phone is
// removed, including order numbers, zip-plus-street, and ids that use
// spaces, dots, or dashes. A phone left in a stored page is the worse miss.
const PHONE_RE = /(?<!\d)\+?\d(?:[\d\s().-]{7,})\d(?!\d)/g;
// `&amp;` is listed before `&` so a serialized ampersand is one separator,
// not a broken `&` plus the letters amp. The match is case-insensitive.
const QUERY_TOKEN_RE =
  /((?:\?|&amp;|&|#|;)(?:access_token|refresh_token|id_token|oauth_token|client_secret|x-amz-security-token|x-amz-credential|x-amz-signature|api_key|apikey|signature|token|secret|session|password|auth|jwt|code|sid|sig|key)=)[^&#;\s"'<>]*/gi;
const COOKIE_HEADER_RE = /(?:^|[\r\n])[ \t]*(?:set-cookie|cookie)\s*:[^\r\n]*/gi;
const COOKIE_ASSIGN_RE = /document\.cookie\s*=\s*(?:"[^"]*"|'[^']*'|[^;<\n]+)/gi;

/** Strip token-looking strings. Safe to run on HTML and on short manifest fields. */
export function redactSecrets(text: string): string {
  return text
    .replace(COOKIE_HEADER_RE, "")
    .replace(COOKIE_ASSIGN_RE, `document.cookie="${REDACTED}"`)
    .replace(BEARER_RE, `Bearer ${REDACTED}`)
    .replace(JWT_RE, REDACTED)
    .replace(QUERY_TOKEN_RE, `$1${REDACTED}`)
    .replace(HEX_RE, REDACTED)
    .replace(B64_RE, `$1${REDACTED}`)
    .replace(EMAIL_RE, REDACTED)
    .replace(PHONE_RE, REDACTED);
}

type HtmlAttr = { name: string; value: string };

/** Read one start tag, allowing `>` inside a quoted attribute value. */
function readStartTag(html: string, lt: number): { name: string; attrs: HtmlAttr[]; end: number; self: boolean } | null {
  if (html[lt + 1] === "!") return null;
  let i = lt + 1;
  while (i < html.length && /[\s/]/.test(html[i])) i += 1;
  const nameStart = i;
  while (i < html.length && /[A-Za-z0-9:_-]/.test(html[i])) i += 1;
  if (i === nameStart) return null;
  const name = html.slice(nameStart, i).toLowerCase();
  const attrs: HtmlAttr[] = [];
  let self = false;
  while (i < html.length) {
    while (i < html.length && /\s/.test(html[i])) i += 1;
    if (i >= html.length) break;
    if (html[i] === ">") {
      i += 1;
      break;
    }
    if (html[i] === "/" && html[i + 1] === ">") {
      self = true;
      i += 2;
      break;
    }
    if (html[i] === "/") {
      // A slash not immediately before ">" (whitespace after it, as in
      // `<br/ >`, or page HTML truncated on "/"). The HTML spec drops a
      // stray slash, so skip it: without this the attribute loop below
      // reads an empty name and never advances, hanging redactPageHtml.
      i += 1;
      continue;
    }
    const attrStart = i;
    while (i < html.length && /[^\s=/>]/.test(html[i])) i += 1;
    const attrName = html.slice(attrStart, i).toLowerCase();
    while (i < html.length && /\s/.test(html[i])) i += 1;
    let value = "";
    if (html[i] === "=") {
      i += 1;
      while (i < html.length && /\s/.test(html[i])) i += 1;
      const quote = html[i];
      if (quote === "\"" || quote === "'") {
        const close = html.indexOf(quote, i + 1);
        value = close < 0 ? html.slice(i + 1) : html.slice(i + 1, close);
        i = close < 0 ? html.length : close + 1;
      } else {
        const valStart = i;
        while (i < html.length && /[^\s>]/.test(html[i])) i += 1;
        value = html.slice(valStart, i);
      }
    }
    if (attrName) attrs.push({ name: attrName, value });
  }
  return { name, attrs, end: i, self };
}

function attrValue(attrs: HtmlAttr[], name: string): string {
  return attrs.find((attr) => attr.name === name)?.value ?? "";
}

function readEndTag(html: string, lt: number): { name: string; end: number } | null {
  let i = lt + 2;
  while (i < html.length && /\s/.test(html[i])) i += 1;
  const nameStart = i;
  while (i < html.length && /[A-Za-z0-9:_-]/.test(html[i])) i += 1;
  if (i === nameStart) return null;
  const name = html.slice(nameStart, i).toLowerCase();
  while (i < html.length && html[i] !== ">") i += 1;
  return { name, end: i >= html.length ? html.length : i + 1 };
}

/**
 * End offset of the close tag that matches the open tag we just passed.
 * Same-name tags inside the body count, so an inner `</div>` does not
 * close an outer contenteditable div. A comment is not a tag.
 */
function matchingCloseEnd(html: string, from: number, name: string): number {
  let depth = 1;
  let i = from;
  while (i < html.length && depth > 0) {
    const lt = html.indexOf("<", i);
    if (lt < 0) return html.length;
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith("</", lt)) {
      const end = readEndTag(html, lt);
      if (!end) {
        i = lt + 1;
        continue;
      }
      if (end.name === name) depth -= 1;
      if (depth === 0) return end.end;
      i = end.end;
      continue;
    }
    const open = readStartTag(html, lt);
    if (!open) {
      i = lt + 1;
      continue;
    }
    if (open.name === name && !open.self) depth += 1;
    i = open.end;
  }
  return html.length;
}

function isContentEditable(attrs: HtmlAttr[]): boolean {
  const has = attrs.some((attr) => attr.name === "contenteditable");
  if (!has) return false;
  const value = attrValue(attrs, "contenteditable").toLowerCase();
  return value === "" || value === "true" || value === "plaintext-only";
}

function isSelectedOption(attrs: HtmlAttr[]): boolean {
  return attrs.some((attr) => attr.name === "selected");
}

function renderAttrs(tagName: string, attrs: HtmlAttr[]): string {
  const kept = attrs.filter((attr) => {
    if (attr.name === "value" || attr.name === "srcdoc") return false;
    if (attr.name.startsWith("data-")) return false;
    if (tagName === "meta" && attr.name === "content") return false;
    return true;
  });
  if (kept.length === 0) return "";
  return " " + kept.map((attr) => `${attr.name}="${attr.value.replace(/"/g, "&quot;")}"`).join(" ");
}

/**
 * Drop cookies, scripts, hidden inputs, password fields, form values, emails,
 * phone numbers, and token-looking strings. The returned string is what gets
 * uploaded. `>` inside a quoted attribute does not end the tag.
 */
export function redactPageHtml(html: string): string {
  let out = "";
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      const body = redactSecrets(html.slice(lt + 4, end < 0 ? html.length : end));
      out += `<!--${body}${end < 0 ? "" : "-->"}`;
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith("<![CDATA[", lt)) {
      const end = html.indexOf("]]>", lt + 9);
      const body = redactSecrets(html.slice(lt + 9, end < 0 ? html.length : end));
      out += `<![CDATA[${body}${end < 0 ? "" : "]]>"}`;
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith("</", lt)) {
      const end = html.indexOf(">", lt + 2);
      const stop = end < 0 ? html.length : end + 1;
      out += html.slice(lt, stop);
      i = stop;
      continue;
    }
    const tag = readStartTag(html, lt);
    if (!tag) {
      out += "<";
      i = lt + 1;
      continue;
    }
    const type = attrValue(tag.attrs, "type").toLowerCase();
    if (tag.name === "input" && (type === "hidden" || type === "password")) {
      i = tag.end;
      continue;
    }
    if (tag.name === "script" || tag.name === "style") {
      out += `<${tag.name}></${tag.name}>`;
      i = tag.self ? tag.end : matchingCloseEnd(html, tag.end, tag.name);
      continue;
    }
    if (!tag.self && isContentEditable(tag.attrs)) {
      out += `<${tag.name}${renderAttrs(tag.name, tag.attrs)}></${tag.name}>`;
      i = matchingCloseEnd(html, tag.end, tag.name);
      continue;
    }
    if (tag.name === "textarea") {
      out += `<textarea${renderAttrs(tag.name, tag.attrs)}></textarea>`;
      i = tag.self ? tag.end : matchingCloseEnd(html, tag.end, tag.name);
      continue;
    }
    if (tag.name === "option" && !tag.self && isSelectedOption(tag.attrs)) {
      out += `<option${renderAttrs(tag.name, tag.attrs)}></option>`;
      i = matchingCloseEnd(html, tag.end, tag.name);
      continue;
    }
    out += `<${tag.name}${renderAttrs(tag.name, tag.attrs)}${tag.self ? " /" : ""}>`;
    i = tag.end;
  }
  return redactSecrets(out);
}

export type DebugFrame = {
  screenshotBase64?: string | null;
  pageSource?: string | null;
};

export type DebugActionCapture = {
  action: string;
  target?: string;
  result: "ok" | "error" | "skipped";
  error?: string;
  startedAt?: string;
  finishedAt?: string;
  before?: DebugFrame | null;
  after?: DebugFrame | null;
};

export type PlannedUpload = {
  path: string;
  bytes: Uint8Array;
  contentType: "image/jpeg" | "text/plain";
};

const SAFE_ID = /^[0-9a-f-]{36}$/i;

function safeSegment(id: string): string | null {
  return SAFE_ID.test(id) ? id : null;
}

function attemptNumber(attempt: number): number {
  if (!Number.isFinite(attempt)) return 1;
  const whole = Math.floor(attempt);
  return whole >= 1 ? whole : 1;
}

export function debugMaxFilePath(args: {
  businessId: string;
  runId: string;
  stepIndex: number;
  attempt: number;
  actionIndex: number;
  phase: "before" | "after";
  ext: "jpg" | "html";
}): string | null {
  const businessId = safeSegment(args.businessId);
  const runId = safeSegment(args.runId);
  if (!businessId || !runId) return null;
  const step = Math.max(0, Math.floor(args.stepIndex));
  const action = Math.max(0, Math.floor(args.actionIndex));
  const attempt = attemptNumber(args.attempt);
  return `${businessId}/${runId}/step-${step}/attempt-${attempt}/action-${action}-${args.phase}.${args.ext}`;
}

export function debugMaxManifestPath(args: {
  businessId: string;
  runId: string;
  stepIndex: number;
  attempt: number;
}): string | null {
  const businessId = safeSegment(args.businessId);
  const runId = safeSegment(args.runId);
  if (!businessId || !runId) return null;
  const step = Math.max(0, Math.floor(args.stepIndex));
  const attempt = attemptNumber(args.attempt);
  return `${businessId}/${runId}/step-${step}/attempt-${attempt}/manifest.json`;
}

/** True for max-mode objects. The older `step-N.jpg` paths are not. */
export function isDebugMaxStoragePath(path: string): boolean {
  return /\/step-\d+\/attempt-\d+\//.test(path);
}

function decodeBase64(b64: string): Uint8Array | null {
  try {
    const clean = b64.replace(/\s/g, "");
    if (!clean || clean.length > 20_000_000) return null;
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
    return out;
  } catch {
    return null;
  }
}

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function looksLikePasswordTarget(action: DebugActionCapture): boolean {
  const target = action.target ?? "";
  return /password/i.test(target) || /password/i.test(action.action);
}

function frameHtml(frame: DebugFrame | null | undefined): string {
  const html = frame?.pageSource;
  return typeof html === "string" && html.length > 0 ? redactPageHtml(html) : "";
}

function frameJpeg(frame: DebugFrame | null | undefined, skipImage: boolean): Uint8Array | null {
  if (skipImage) return null;
  const raw = frame?.screenshotBase64;
  if (typeof raw !== "string" || !raw) return null;
  return decodeBase64(raw);
}

export type DebugManifestAction = {
  action: string;
  target?: string;
  result: "ok" | "error" | "skipped";
  error?: string;
  startedAt?: string;
  finishedAt?: string;
  beforePath?: string;
  afterPath?: string;
  beforeSourcePath?: string;
  afterSourcePath?: string;
};

export type DebugMaxPlan = {
  uploads: PlannedUpload[];
  manifestPath: string | null;
  actions: DebugManifestAction[];
  usedBytes: number;
  capped: boolean;
  skipped: number;
};

/**
 * Build the objects to upload for one step attempt.
 *
 * Stops once `usedBytes` would pass the cap. Later actions are counted as
 * skipped and are not uploaded. A password-looking target stores redacted
 * HTML only, not a screenshot of the field.
 */
export function planDebugMaxUploads(args: {
  businessId: string;
  runId: string;
  stepIndex: number;
  attempt: number;
  actions: DebugActionCapture[];
  usedBytes: number;
  capBytes?: number;
}): DebugMaxPlan {
  const cap = args.capBytes ?? DEBUG_MAX_RUN_BYTE_CAP;
  let used = Number.isFinite(args.usedBytes) && args.usedBytes > 0 ? args.usedBytes : 0;
  args = { ...args, actions: dedupeDebugFrames(args.actions) };
  const uploads: PlannedUpload[] = [];
  const actions: DebugManifestAction[] = [];
  let capped = used >= cap;
  let skipped = 0;
  const base = {
    businessId: args.businessId,
    runId: args.runId,
    stepIndex: args.stepIndex,
    attempt: args.attempt
  };
  const manifestPath = debugMaxManifestPath(base);

  const take = (path: string | null, bytes: Uint8Array, contentType: PlannedUpload["contentType"]) => {
    if (!path) return null;
    if (capped || used + bytes.byteLength > cap) {
      capped = true;
      return null;
    }
    used += bytes.byteLength;
    uploads.push({ path, bytes, contentType });
    return path;
  };

  args.actions.forEach((action, position) => {
    if (capped) {
      skipped += 1;
      return;
    }
    const skipImage = looksLikePasswordTarget(action);
    const record: DebugManifestAction = {
      action: redactSecrets(action.action).slice(0, 80),
      result: action.result
    };
    if (action.target) record.target = redactSecrets(action.target).slice(0, 300);
    if (action.error) record.error = redactSecrets(action.error).slice(0, 500);
    if (action.startedAt) record.startedAt = action.startedAt;
    if (action.finishedAt) record.finishedAt = action.finishedAt;
    const phases = ["before", "after"] as const;
    let storedAny = false;
    for (const phase of phases) {
      const frame = phase === "before" ? action.before : action.after;
      const jpeg = frameJpeg(frame, skipImage);
      const html = frameHtml(frame);
      if (jpeg) {
        const path = take(
          debugMaxFilePath({ ...base, actionIndex: position, phase, ext: "jpg" }),
          jpeg,
          "image/jpeg"
        );
        if (path) {
          storedAny = true;
          if (phase === "before") record.beforePath = path;
          else record.afterPath = path;
        }
      } else if (frame?.screenshotBase64 && !skipImage) {
        skipped += 1;
      }
      if (html) {
        const path = take(
          debugMaxFilePath({ ...base, actionIndex: position, phase, ext: "html" }),
          utf8(html),
          "text/plain"
        );
        if (path) {
          storedAny = true;
          if (phase === "before") record.beforeSourcePath = path;
          else record.afterSourcePath = path;
        }
      }
    }
    if (storedAny || !capped) actions.push(record);
    if (!storedAny && capped) skipped += 1;
  });

  if (manifestPath && actions.length > 0 && !capped) {
    const body = utf8(
      JSON.stringify({
        step: Math.max(0, Math.floor(args.stepIndex)),
        attempt: attemptNumber(args.attempt),
        actions
      })
    );
    const path = take(manifestPath, body, "text/plain");
    if (!path) {
      return {
        uploads,
        manifestPath: null,
        actions,
        usedBytes: used,
        capped: true,
        skipped: skipped + 1
      };
    }
  }

  return {
    uploads,
    manifestPath: uploads.some((file) => file.path.endsWith("/manifest.json")) ? manifestPath : null,
    actions,
    usedBytes: used,
    capped,
    skipped
  };
}

const RESULT_VALUES = new Set(["ok", "error", "skipped"]);

function asFrame(value: unknown): DebugFrame | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const screenshotBase64 =
    typeof record.screenshotBase64 === "string" ? record.screenshotBase64 : null;
  const pageSource = typeof record.pageSource === "string" ? record.pageSource : null;
  if (!screenshotBase64 && !pageSource) return null;
  return {
    ...(screenshotBase64 ? { screenshotBase64 } : {}),
    ...(pageSource ? { pageSource } : {})
  };
}

/**
 * Pull per-action captures off a render-service body.
 *
 * Only action, target, result, error, timestamps, and the two frames are
 * kept. `value`, `cookies`, and `headers` are dropped on purpose.
 */
export function readDebugActionCaptures(body: unknown): DebugActionCapture[] {
  if (!body || typeof body !== "object") return [];
  const raw = (body as Record<string, unknown>).debugActions;
  if (!Array.isArray(raw)) return [];
  const out: DebugActionCapture[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const action = typeof record.action === "string" ? record.action : "";
    if (!action) continue;
    const result = RESULT_VALUES.has(String(record.result))
      ? (record.result as DebugActionCapture["result"])
      : "ok";
    const capture: DebugActionCapture = { action, result };
    if (typeof record.target === "string" && record.target) capture.target = record.target;
    if (typeof record.error === "string" && record.error) capture.error = record.error;
    if (typeof record.startedAt === "string") capture.startedAt = record.startedAt;
    if (typeof record.finishedAt === "string") capture.finishedAt = record.finishedAt;
    const before = asFrame(record.before);
    const after = asFrame(record.after);
    if (before) capture.before = before;
    if (after) capture.after = after;
    out.push(capture);
  }
  return out;
}

export function debugMaxPathsFromResult(result: unknown): string[] {
  if (!result || typeof result !== "object") return [];
  const debugMax = (result as Record<string, unknown>).debug_max;
  if (!debugMax || typeof debugMax !== "object") return [];
  const record = debugMax as Record<string, unknown>;
  const paths: string[] = [];
  if (typeof record.manifest_path === "string") paths.push(record.manifest_path);
  const actions = Array.isArray(record.actions) ? record.actions : [];
  for (const action of actions) {
    if (!action || typeof action !== "object") continue;
    const row = action as Record<string, unknown>;
    for (const key of ["beforePath", "afterPath", "beforeSourcePath", "afterSourcePath"]) {
      const value = row[key];
      if (typeof value === "string" && value) paths.push(value);
    }
  }
  return paths;
}

/** Next attempt folder. Defer gives `attempt_count` back, so this counter only increases. */
export function nextDebugAttemptSeq(stored: unknown): number {
  const n = typeof stored === "number" && Number.isFinite(stored) && stored > 0 ? Math.floor(stored) : 0;
  return n + 1;
}

function frameKey(frame: DebugFrame | null | undefined): string {
  if (!frame) return "";
  return `${frame.screenshotBase64 ?? ""}\n${frame.pageSource ?? ""}`;
}

/** Text with markup removed, for the blank-page check. Not used as HTML output. */
function textWithoutMarkup(html: string): string {
  let out = "";
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);
    const gt = html.indexOf(">", lt + 1);
    if (gt < 0) {
      // Unterminated tag: drop it instead of appending the raw remainder,
      // so a nested or unclosed tag cannot survive the strip.
      break;
    }
    i = gt + 1;
  }
  return out.replace(/\s+/g, "");
}

// Tags that carry no visible content on their own: the document shell and
// head metadata. Any other tag (img, iframe, div, ...) means the page has
// real content even when it has no text.
const BLANK_SHELL_TAGS = new Set([
  "html",
  "head",
  "body",
  "title",
  "meta",
  "link",
  "base",
  "style",
  "script",
  "noscript",
  "template"
]);

function hasContentElement(html: string): boolean {
  const tag = /<\/?([a-zA-Z][a-zA-Z0-9]*)/g;
  let match: RegExpExecArray | null;
  while ((match = tag.exec(html)) !== null) {
    if (!BLANK_SHELL_TAGS.has(match[1].toLowerCase())) return true;
  }
  return false;
}

function isAboutBlank(frame: DebugFrame | null | undefined): boolean {
  // A screenshot is real content: never a blank frame.
  if (frame?.screenshotBase64) return false;
  const html = frame?.pageSource ?? "";
  if (!html.trim()) return true;
  // Real text is real content, even when it merely mentions about:blank
  // (a title, an iframe src). With no text, the frame is blank only when
  // the document is the empty about:blank shell itself, with no content
  // element (img, iframe, ...) that could carry the page.
  if (textWithoutMarkup(html).length > 0) return false;
  return !hasContentElement(html);
}

/**
 * Drop about:blank befores and consecutive frames with the same bytes
 * (navigate-after copied into extract before and after).
 */
export function dedupeDebugFrames(frames: DebugActionCapture[]): DebugActionCapture[] {
  const out: DebugActionCapture[] = [];
  let previousSide = "";
  for (const frame of frames) {
    const next: DebugActionCapture = { ...frame };
    if (isAboutBlank(next.before)) delete next.before;
    if (next.before && next.after && frameKey(next.before) === frameKey(next.after)) {
      delete next.after;
    }
    const side = frameKey(next.after) || frameKey(next.before);
    if (side && side === previousSide) continue;
    if (side) previousSide = side;
    out.push(next);
  }
  return out;
}

export function withoutDebugMax<T extends { options?: Record<string, unknown> }>(definition: T): T {
  const options = definition.options;
  if (!options || (options.debugLevel !== "max" && options.debugMaxUntil === undefined)) {
    return definition;
  }
  const next = { ...options };
  if (next.debugLevel === "max") delete next.debugLevel;
  delete next.debugMaxUntil;
  if (Object.keys(next).length === 0) {
    const copy = { ...definition };
    delete copy.options;
    return copy;
  }
  return { ...definition, options: next };
}

const DEBUG_MAX_UPLOAD_TIMEOUT_MS = 2000;
const DEBUG_MAX_FLUSH_BUDGET_MS = 8000;
const DEBUG_MAX_UPLOAD_CONCURRENCY = 3;

function withTimeout(work: Promise<boolean>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    work.then(
      (ok) => {
        clearTimeout(timer);
        resolve(ok === true);
      },
      () => {
        clearTimeout(timer);
        resolve(false);
      }
    );
  });
}

const PATH_FIELDS = ["beforePath", "afterPath", "beforeSourcePath", "afterSourcePath"] as const;

/**
 * Upload a planned step. Failed uploads are omitted from the manifest and
 * do not count toward the byte cap. A hung upload loses only its own timeout.
 */
export async function deliverDebugMaxUploads(args: {
  uploads: PlannedUpload[];
  actions: DebugManifestAction[];
  manifestPath: string | null;
  priorBytes: number;
  capBytes?: number;
  upload: (file: PlannedUpload) => Promise<boolean>;
  now?: () => number;
  timeoutMs?: number;
  budgetMs?: number;
  concurrency?: number;
}): Promise<{
  actions: DebugManifestAction[];
  usedBytes: number;
  capped: boolean;
  manifestPath: string | null;
  skipped: number;
}> {
  const now = args.now ?? (() => Date.now());
  const timeoutMs = args.timeoutMs ?? DEBUG_MAX_UPLOAD_TIMEOUT_MS;
  const budgetMs = args.budgetMs ?? DEBUG_MAX_FLUSH_BUDGET_MS;
  const concurrency = args.concurrency ?? DEBUG_MAX_UPLOAD_CONCURRENCY;
  const cap = args.capBytes ?? DEBUG_MAX_RUN_BYTE_CAP;
  const deadline = now() + budgetMs;
  const files = args.uploads.filter((file) => !file.path.endsWith("/manifest.json"));
  const succeeded = new Set<string>();
  let reserved = Number.isFinite(args.priorBytes) && args.priorBytes > 0 ? args.priorBytes : 0;
  let skipped = 0;
  let capped = reserved >= cap;
  let cursor = 0;

  async function one(file: PlannedUpload): Promise<void> {
    if (now() >= deadline) {
      skipped += 1;
      return;
    }
    if (reserved + file.bytes.byteLength > cap) {
      capped = true;
      skipped += 1;
      return;
    }
    reserved += file.bytes.byteLength;
    const ok = await withTimeout(args.upload(file), timeoutMs);
    if (ok) succeeded.add(file.path);
    else {
      reserved -= file.bytes.byteLength;
      skipped += 1;
    }
  }

  const workers = Math.max(1, Math.min(concurrency, files.length || 1));
  await Promise.all(
    Array.from({ length: files.length === 0 ? 0 : workers }, async () => {
      while (cursor < files.length && now() < deadline) {
        const file = files[cursor];
        cursor += 1;
        await one(file);
      }
    })
  );
  if (cursor < files.length) skipped += files.length - cursor;

  const actions = args.actions.map((action) => {
    const next = { ...action };
    for (const field of PATH_FIELDS) {
      const path = next[field];
      if (path && !succeeded.has(path)) delete next[field];
    }
    return next;
  });

  let manifestPath: string | null = null;
  if (args.manifestPath && actions.some((action) => PATH_FIELDS.some((field) => nextHas(action, field)))) {
    const body = utf8(
      JSON.stringify({
        actions: actions.map((action) => {
          const row: DebugManifestAction = { action: action.action, result: action.result };
          if (action.target) row.target = action.target;
          if (action.error) row.error = action.error;
          if (action.startedAt) row.startedAt = action.startedAt;
          if (action.finishedAt) row.finishedAt = action.finishedAt;
          for (const field of PATH_FIELDS) {
            if (action[field]) row[field] = action[field];
          }
          return row;
        })
      })
    );
    if (now() < deadline && reserved + body.byteLength <= cap) {
      reserved += body.byteLength;
      const file: PlannedUpload = { path: args.manifestPath, bytes: body, contentType: "text/plain" };
      const ok = await withTimeout(args.upload(file), timeoutMs);
      if (ok) manifestPath = args.manifestPath;
      else {
        reserved -= body.byteLength;
        skipped += 1;
      }
    } else {
      // Only the byte cap marks the run capped. Missing the time budget
      // leaves capped false, like a per-file upload that hits the
      // deadline, so a later slow step can still capture.
      if (reserved + body.byteLength > cap) capped = true;
      skipped += 1;
    }
  }

  return { actions, usedBytes: reserved, capped, manifestPath, skipped };
}

function nextHas(action: DebugManifestAction, field: (typeof PATH_FIELDS)[number]): boolean {
  return Boolean(action[field]);
}

export function stripDebugMaxResult(
  result: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (!result || !Object.prototype.hasOwnProperty.call(result, "debug_max")) return result;
  const next = { ...result };
  delete next.debug_max;
  return next;
}
