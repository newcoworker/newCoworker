/**
 * First-touch and last-touch attribution for the public marketing site.
 *
 * The browser writes a first-party cookie on each visit. Business create
 * and checkout read it, store it on the business, and copy the key fields
 * onto the Stripe customer and subscription. Meta's `_fbc` / `_fbp` cookies
 * are merged in when the pixel sets them after the first paint.
 *
 * First touch is the first visit we saw. Last touch moves only when a later
 * visit carries a campaign parameter or a click id (utm_*, fbclid, gclid).
 * A later page with no campaign does not wipe the ad click.
 */

import { SITE_URL } from "@/lib/marketing/site-url";

export const SIGNUP_ATTRIBUTION_COOKIE = "ncw_attr";
/** 90 days, the same lifetime Meta gives the `_fbc` click cookie. */
const SIGNUP_ATTRIBUTION_MAX_AGE_SEC = 90 * 24 * 60 * 60;
const FIELD_MAX = 200;
const URL_MAX = 500;
/** Encoded cookie value budget, under the typical 4KB cookie ceiling. */
const COOKIE_VALUE_BUDGET = 3500;
const STRIPE_VALUE_MAX = 500;

const UTM_KEYS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term"
] as const;

const TOUCH_KEYS = [
  ...UTM_KEYS,
  "fbclid",
  "fbc",
  "fbp",
  "gclid",
  "referrer",
  "landing",
  "at"
] as const;

type AttributionTouch = {
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_content?: string;
  utm_term?: string;
  fbclid?: string;
  fbc?: string;
  fbp?: string;
  gclid?: string;
  referrer?: string;
  landing?: string;
  at: string;
};

export type SignupMetaLead = {
  leadgen_id: string;
  matched_on: "email" | "phone";
  submission_id: string;
};

export type SignupAttribution = {
  first: AttributionTouch;
  last: AttributionTouch;
  meta_lead?: SignupMetaLead | null;
  captured_at: string;
};

const FBC_RE = /^fb\.1\.\d{10,16}\.[A-Za-z0-9._-]{1,200}$/;
const FBP_RE = /^fb\.1\.\d{10,16}\.\d{1,20}$/;
const CLICK_ID_RE = /^[A-Za-z0-9._-]{1,200}$/;
const META_SOURCE_RE = /facebook|instagram|\bmeta\b|^fb$|^ig$/i;

function cleanText(value: string | null | undefined, max: number): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim().replace(/[\u0000-\u001f\u007f]/g, "");
  if (!trimmed) return undefined;
  return trimmed.slice(0, max);
}

function validFbc(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim() ?? "";
  return FBC_RE.test(trimmed) ? trimmed : undefined;
}

function validFbp(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim() ?? "";
  return FBP_RE.test(trimmed) ? trimmed : undefined;
}

function defaultOwnHosts(): string[] {
  const host = new URL(SITE_URL).host.toLowerCase();
  const bare = host.replace(/^www\./, "");
  return ["localhost", "127.0.0.1", host, bare, `www.${bare}`];
}

function externalReferrer(referrer: string, ownHosts: string[]): string | undefined {
  const cleaned = cleanText(referrer, URL_MAX);
  if (!cleaned) return undefined;
  let url: URL;
  try {
    url = new URL(cleaned);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (ownHosts.includes(url.host.toLowerCase())) return undefined;
  return url.toString().slice(0, URL_MAX);
}

function landingFrom(pathname: string, search: string): string {
  const path = pathname.startsWith("/") ? pathname : `/${pathname}`;
  const query = search ? (search.startsWith("?") ? search : `?${search}`) : "";
  const combined = `${path.split("#")[0]}${query.split("#")[0]}`;
  return combined.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, URL_MAX);
}

function touchFromVisit(input: {
  pathname: string;
  search: string;
  referrer: string;
  fbc: string | null;
  fbp: string | null;
  nowMs: number;
  ownHosts: string[];
}): AttributionTouch {
  const params = new URLSearchParams(input.search.replace(/^\?/, "").split("#")[0]);
  const touch: AttributionTouch = { at: new Date(input.nowMs).toISOString() };
  for (const key of UTM_KEYS) {
    const value = cleanText(params.get(key), FIELD_MAX);
    if (value) touch[key] = value;
  }
  const fbclid = cleanText(params.get("fbclid"), FIELD_MAX);
  if (fbclid) touch.fbclid = fbclid;
  const gclid = cleanText(params.get("gclid"), FIELD_MAX);
  if (gclid) touch.gclid = gclid;
  const cookieFbc = validFbc(input.fbc);
  const synthesized =
    !cookieFbc && fbclid && CLICK_ID_RE.test(fbclid) ? `fb.1.${input.nowMs}.${fbclid}` : undefined;
  const fbc = cookieFbc ?? (synthesized && validFbc(synthesized) ? synthesized : undefined);
  if (fbc) touch.fbc = fbc;
  const fbp = validFbp(input.fbp);
  if (fbp) touch.fbp = fbp;
  touch.landing = landingFrom(input.pathname, input.search);
  const referrer = externalReferrer(input.referrer, input.ownHosts);
  if (referrer) touch.referrer = referrer;
  return touch;
}

function hasCampaign(touch: AttributionTouch): boolean {
  return Boolean(
    touch.utm_source ||
      touch.utm_medium ||
      touch.utm_campaign ||
      touch.utm_content ||
      touch.utm_term ||
      touch.fbclid ||
      touch.gclid
  );
}

function fillPixel(touch: AttributionTouch, source: AttributionTouch): AttributionTouch {
  return {
    ...touch,
    ...(touch.fbc ? {} : source.fbc ? { fbc: source.fbc } : {}),
    ...(touch.fbp ? {} : source.fbp ? { fbp: source.fbp } : {})
  };
}

function copyTouch(touch: AttributionTouch): AttributionTouch {
  const next: AttributionTouch = { at: touch.at };
  for (const key of TOUCH_KEYS) {
    if (key === "at") continue;
    const value = touch[key];
    if (value) next[key] = value;
  }
  return next;
}

export function captureSignupAttribution(input: {
  previous: SignupAttribution | null;
  pathname: string;
  search: string;
  referrer: string;
  fbc: string | null;
  fbp: string | null;
  nowMs: number;
  ownHosts?: string[];
}): SignupAttribution {
  const visit = touchFromVisit({
    pathname: input.pathname,
    search: input.search,
    referrer: input.referrer,
    fbc: input.fbc,
    fbp: input.fbp,
    nowMs: input.nowMs,
    ownHosts: input.ownHosts ?? defaultOwnHosts()
  });
  if (!input.previous) {
    return { first: visit, last: visit, captured_at: visit.at };
  }
  const first = fillPixel(input.previous.first, visit);
  const last = hasCampaign(visit) ? visit : fillPixel(input.previous.last, visit);
  return {
    first,
    last,
    ...(input.previous.meta_lead ? { meta_lead: input.previous.meta_lead } : {}),
    captured_at: input.previous.captured_at || first.at
  };
}

function touchFromUnknown(value: unknown): AttributionTouch | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const at = typeof raw.at === "string" ? cleanText(raw.at, 40) : undefined;
  if (!at) return null;
  const touch: AttributionTouch = { at };
  for (const key of TOUCH_KEYS) {
    if (key === "at") continue;
    if (typeof raw[key] !== "string") continue;
    const max = key === "referrer" || key === "landing" ? URL_MAX : FIELD_MAX;
    const cleaned = cleanText(raw[key] as string, max);
    if (!cleaned) continue;
    if (key === "fbc" && !validFbc(cleaned)) continue;
    if (key === "fbp" && !validFbp(cleaned)) continue;
    touch[key] = cleaned;
  }
  return touch;
}

function metaLeadFromUnknown(value: unknown): SignupMetaLead | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const leadgenId = typeof raw.leadgen_id === "string" ? raw.leadgen_id.trim() : "";
  const submissionId = typeof raw.submission_id === "string" ? raw.submission_id.trim() : "";
  const matchedOn = raw.matched_on === "email" || raw.matched_on === "phone" ? raw.matched_on : null;
  if (!/^\d{10,20}$/.test(leadgenId) || !submissionId || !matchedOn) return null;
  return { leadgen_id: leadgenId, matched_on: matchedOn, submission_id: submissionId };
}

function attributionFromParsed(parsed: unknown): SignupAttribution | null {
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as Record<string, unknown>;
  const first = touchFromUnknown(record.first);
  const last = touchFromUnknown(record.last);
  if (!first || !last) return null;
  const captured =
    typeof record.captured_at === "string" ? cleanText(record.captured_at, 40) : undefined;
  return {
    first,
    last,
    captured_at: captured || first.at
  };
}

function parseJsonValue(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

export function parseAttributionCookie(raw: string | null | undefined): SignupAttribution | null {
  if (!raw) return null;
  let text = raw.trim();
  if (text.startsWith("\"") && text.endsWith("\"")) text = text.slice(1, -1);
  // readCookieValue already decoded the cookie. Parsing first keeps a
  // landing page or referrer that itself contains %20, %22, or %5C.
  // Decode only when the text is still the encoded cookie blob.
  const direct = parseJsonValue(text);
  if (direct.ok) return attributionFromParsed(direct.value);
  try {
    text = decodeURIComponent(text);
  } catch {
    return null;
  }
  const decoded = parseJsonValue(text);
  if (!decoded.ok) return null;
  return attributionFromParsed(decoded.value);
}

export function parseStoredAttribution(value: unknown): SignupAttribution | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const first = touchFromUnknown(record.first);
  const last = touchFromUnknown(record.last);
  if (!first || !last) return null;
  const captured =
    typeof record.captured_at === "string" ? cleanText(record.captured_at, 40) : undefined;
  const meta = metaLeadFromUnknown(record.meta_lead);
  return {
    first,
    last,
    ...(meta ? { meta_lead: meta } : {}),
    captured_at: captured || first.at
  };
}

export function readCookieValue(
  header: string | null | undefined,
  name: string
): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() !== name) continue;
    const raw = part.slice(idx + 1).trim();
    if (!raw) return null;
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

function shrinkForCookie(attr: SignupAttribution): { first: AttributionTouch; last: AttributionTouch } {
  const payload = { first: copyTouch(attr.first), last: copyTouch(attr.last) };
  const encoded = () => encodeURIComponent(JSON.stringify(payload));
  let value = encoded();
  const droppable: Array<"referrer" | "landing" | "utm_content" | "utm_term"> = [
    "referrer",
    "landing",
    "utm_content",
    "utm_term"
  ];
  for (const key of droppable) {
    if (value.length <= COOKIE_VALUE_BUDGET) break;
    delete payload.first[key];
    delete payload.last[key];
    value = encoded();
  }
  return payload;
}

export function formatAttributionSetCookie(attr: SignupAttribution, secure: boolean): string {
  const payload = shrinkForCookie(attr);
  const value = encodeURIComponent(JSON.stringify(payload));
  const secureFlag = secure ? "; Secure" : "";
  return `${SIGNUP_ATTRIBUTION_COOKIE}=${value}; Path=/; Max-Age=${SIGNUP_ATTRIBUTION_MAX_AGE_SEC}; SameSite=Lax${secureFlag}`;
}

/** Auth user metadata fragment. Empty when the cookie has nothing usable. */
export function signupAttributionAuthData(
  cookieHeader: string | null | undefined
): { signup_attribution?: SignupAttribution } {
  const parsed = parseAttributionCookie(readCookieValue(cookieHeader, SIGNUP_ATTRIBUTION_COOKIE));
  if (!parsed) return {};
  return { signup_attribution: parsed };
}

function putStripe(out: Record<string, string>, key: string, value: string | undefined): void {
  const cleaned = cleanText(value, STRIPE_VALUE_MAX);
  if (!cleaned) return;
  out[key] = cleaned;
}

/** Key fields for Stripe metadata. Empty values are omitted. 500 character cap. */
export function stripeMetadataFromAttribution(
  attr: SignupAttribution | null | undefined
): Record<string, string> {
  if (!attr) return {};
  const out: Record<string, string> = {};
  const pairs: Array<[string, string | undefined]> = [
    ["attr_ft_source", attr.first.utm_source],
    ["attr_ft_medium", attr.first.utm_medium],
    ["attr_ft_campaign", attr.first.utm_campaign],
    ["attr_ft_content", attr.first.utm_content],
    ["attr_ft_term", attr.first.utm_term],
    ["attr_lt_source", attr.last.utm_source],
    ["attr_lt_medium", attr.last.utm_medium],
    ["attr_lt_campaign", attr.last.utm_campaign],
    ["attr_lt_content", attr.last.utm_content],
    ["attr_lt_term", attr.last.utm_term],
    ["attr_fbclid", attr.last.fbclid ?? attr.first.fbclid],
    ["attr_fbc", attr.last.fbc ?? attr.first.fbc],
    ["attr_fbp", attr.last.fbp ?? attr.first.fbp],
    ["attr_gclid", attr.last.gclid ?? attr.first.gclid],
    ["attr_landing", attr.first.landing],
    ["attr_referrer", attr.first.referrer],
    ["attr_meta_leadgen", attr.meta_lead?.leadgen_id]
  ];
  for (const [key, value] of pairs) putStripe(out, key, value);
  return out;
}

function attributionMetadataFromStripe(
  metadata: Record<string, string> | null | undefined
): Record<string, string> {
  if (!metadata) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (!key.startsWith("attr_") || key.length > 40) continue;
    const cleaned = cleanText(value, STRIPE_VALUE_MAX);
    if (cleaned) out[key] = cleaned;
  }
  return out;
}

type StripeCustomerUpdater = {
  customers: {
    update: (id: string, params: { metadata: Record<string, string> }) => Promise<unknown>;
  };
};

/** Copy attr_* session metadata onto the Stripe customer. No-op when absent. */
export async function copyAttributionMetadataToCustomer(
  stripe: StripeCustomerUpdater,
  customerId: string | null | undefined,
  metadata: Record<string, string> | null | undefined
): Promise<boolean> {
  if (!customerId) return false;
  const attr = attributionMetadataFromStripe(metadata);
  if (Object.keys(attr).length === 0) return false;
  await stripe.customers.update(customerId, { metadata: attr });
  return true;
}

function sourceIsMeta(source: string | undefined): boolean {
  if (!source) return false;
  return META_SOURCE_RE.test(source.trim());
}

function touchIsMeta(touch: AttributionTouch): boolean {
  return Boolean(touch.fbclid || touch.fbc || sourceIsMeta(touch.utm_source));
}

function touchSummary(touch: AttributionTouch): string {
  const parts = [touch.utm_source, touch.utm_medium, touch.utm_campaign].filter(
    (part): part is string => Boolean(part)
  );
  if (parts.length > 0) return parts.join(" / ");
  if (touch.fbclid || touch.fbc) return "Meta click";
  if (touch.gclid) return "Google click";
  return "Direct";
}

export type SignupSourceView = {
  recorded: boolean;
  metaAd: boolean;
  metaReason: string | null;
  rows: Array<{ label: string; value: string }>;
};

export function describeSignupSource(attr: SignupAttribution | null): SignupSourceView {
  if (!attr) {
    return {
      recorded: false,
      metaAd: false,
      metaReason: null,
      rows: []
    };
  }
  const metaAd = Boolean(attr.meta_lead) || touchIsMeta(attr.first) || touchIsMeta(attr.last);
  let metaReason: string | null = null;
  if (attr.meta_lead) {
    const via = attr.meta_lead.matched_on === "email" ? "email" : "phone";
    metaReason = `Lead form ${attr.meta_lead.leadgen_id}, matched on ${via}.`;
  } else if (attr.last.fbclid || attr.first.fbclid) {
    metaReason = "A Meta click id (fbclid) was on the visit.";
  } else if (attr.last.fbc || attr.first.fbc) {
    metaReason = "A Meta click cookie (fbc) was on the visit.";
  } else if (sourceIsMeta(attr.last.utm_source) || sourceIsMeta(attr.first.utm_source)) {
    const source = sourceIsMeta(attr.last.utm_source)
      ? attr.last.utm_source
      : attr.first.utm_source;
    metaReason = `Campaign source is ${source}.`;
  }
  const rows: Array<{ label: string; value: string }> = [
    { label: "First touch", value: touchSummary(attr.first) },
    { label: "Last touch", value: touchSummary(attr.last) }
  ];
  if (attr.first.landing) rows.push({ label: "Landing page", value: attr.first.landing });
  if (attr.first.referrer) rows.push({ label: "Referrer", value: attr.first.referrer });
  const fbclid = attr.last.fbclid ?? attr.first.fbclid;
  const gclid = attr.last.gclid ?? attr.first.gclid;
  const fbc = attr.last.fbc ?? attr.first.fbc;
  const fbp = attr.last.fbp ?? attr.first.fbp;
  if (fbclid) rows.push({ label: "fbclid", value: fbclid });
  if (gclid) rows.push({ label: "gclid", value: gclid });
  if (fbc) rows.push({ label: "fbc", value: fbc });
  if (fbp) rows.push({ label: "fbp", value: fbp });
  if (attr.meta_lead) rows.push({ label: "Meta lead id", value: attr.meta_lead.leadgen_id });
  rows.push({ label: "Captured", value: attr.captured_at });
  return { recorded: true, metaAd, metaReason, rows };
}

export function attributionFromCookieHeader(
  cookieHeader: string | null | undefined
): SignupAttribution | null {
  const parsed = parseAttributionCookie(
    readCookieValue(cookieHeader, SIGNUP_ATTRIBUTION_COOKIE)
  );
  if (!parsed) return null;
  const fbc = validFbc(readCookieValue(cookieHeader, "_fbc"));
  const fbp = validFbp(readCookieValue(cookieHeader, "_fbp"));
  if (!fbc && !fbp) return parsed;
  const pixel: AttributionTouch = {
    at: parsed.last.at,
    ...(fbc ? { fbc } : {}),
    ...(fbp ? { fbp } : {})
  };
  return {
    ...parsed,
    first: fillPixel(parsed.first, pixel),
    last: fillPixel(parsed.last, pixel)
  };
}

function touchTime(touch: AttributionTouch): number {
  const ms = Date.parse(touch.at);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Combine the row we already stored with a newer cookie and a lead match.
 * First touch never moves. Last touch moves only when the cookie's last
 * touch is newer. Returns null when there is nothing to store.
 */
export function mergeStoredAttribution(
  existing: SignupAttribution | null,
  fromCookie: SignupAttribution | null,
  metaLead: SignupMetaLead | null,
  nowIso: string
): SignupAttribution | null {
  if (!existing && !fromCookie && !metaLead) return null;
  if (!existing) {
    const base = fromCookie ?? {
      first: { at: nowIso },
      last: { at: nowIso },
      captured_at: nowIso
    };
    return {
      first: copyTouch(base.first),
      last: copyTouch(base.last),
      ...(metaLead ? { meta_lead: metaLead } : {}),
      captured_at: base.captured_at || base.first.at
    };
  }
  const lastBase =
    fromCookie && touchTime(fromCookie.last) > touchTime(existing.last)
      ? fromCookie.last
      : existing.last;
  const first = copyTouch(fromCookie ? fillPixel(existing.first, fromCookie.first) : existing.first);
  const last = copyTouch(fromCookie ? fillPixel(lastBase, fromCookie.last) : lastBase);
  return {
    first,
    last,
    ...(existing.meta_lead || metaLead
      ? { meta_lead: existing.meta_lead ?? metaLead }
      : {}),
    captured_at: existing.captured_at || first.at
  };
}

export function attributionEqual(a: SignupAttribution | null, b: SignupAttribution | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
