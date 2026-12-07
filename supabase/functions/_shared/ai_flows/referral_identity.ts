/**
 * HomeLight referral identity, contact-field merge, and per-lead notice slots.
 *
 * A placeholder (none, n/a, unknown, empty) is never an identity. A city and
 * state with no street number is not an identity either. HomeLight's
 * notification email often has no phone, email, or street, so a mailbox read
 * must not block the team alert and must not be treated as the only source.
 *
 * The primary key is the HomeLight referral id. When both runs have one,
 * equal ids are the same lead and different ids are not, inside the
 * configured window. When an id is missing, the flow's
 * dedupeLeadRunsByFields (first name + price + city) inside that same
 * window is the identity. Gail D. (Sep 24 2026) arrived as four hmlt.co
 * links, so the short link is not the identity. Brad Cole (Oct 24 2026,
 * run 8f557364) was canceled against Heather (Oct 10, run ffa8dd0a) because
 * email "none" and address "Mesa, AZ" matched with no window.
 */

// deno-lint-ignore no-explicit-any
type AnyClient = any;

export const REFERRAL_IDENTITY_FIELDS = ["lead_first_name", "price", "city"] as const;

/** Twelve hours. HomeLight re-alerts the same referral with a fresh link. */
export const REFERRAL_DEDUPE_WINDOW_MINUTES = 720;

const CONTACT_FIELDS = new Set([
  "lead_phone",
  "lead_email",
  "lead_address",
  "invitee_phone",
  "invitee_email"
]);

export type ReferralIdentity = {
  firstName: string;
  price: string;
  city: string;
  key: string;
};

export function isEmptyExtracted(value: unknown): boolean {
  if (typeof value !== "string") return true;
  const t = value.trim().toLowerCase();
  return t === "" || t === "none" || t === "n/a" || t === "na" || t === "null" || t === "unknown";
}

/**
 * A trailing ZIP is coarse with or without a state, in either order, with
 * a full state name or a trailing USA. A ZIP then a two-letter state is
 * coarse with or without a comma ("85213, AZ" and "85142 AZ"). A street
 * number stays. "12357 N Hohokam Rd, Florence, AZ 85132" is a street
 * (Patrick Dobbs, Oct 31 2026). "85142 AZ" is not.
 */
const ZIP_GROUP = String.raw`\d{5}(?:-\d{4})?`;
const ZIP_ONLY = new RegExp(`^${ZIP_GROUP}$`);
const TRAILING_COUNTRY = /\s*,?\s*(?:USA|U\.S\.A\.|United States)\s*$/i;
const ZIP_THEN_STATE = new RegExp(`(?:^|[\\s,])${ZIP_GROUP}(?:\\s*,\\s*|\\s+)[A-Za-z]{2}\\s*$`);
const WORDS_THEN_ZIP = new RegExp(
  `(?:^|[\\s,])(?:[A-Za-z]{2}|[A-Za-z][A-Za-z .'-]{2,})\\s*,?\\s*${ZIP_GROUP}\\s*$`
);
const TRAILING_ZIP = new RegExp(`(?:^|[\\s,])${ZIP_GROUP}\\s*$`);

export function isCoarsePostalAddress(value: string): boolean {
  if (isEmptyExtracted(value)) return true;
  let text = value.trim().replace(TRAILING_COUNTRY, "");
  if (ZIP_ONLY.test(text)) return true;
  text = text.replace(ZIP_THEN_STATE, "");
  text = text.replace(WORDS_THEN_ZIP, "");
  text = text.replace(TRAILING_ZIP, "");
  return !/\d/.test(text);
}

/**
 * Every distinct HomeLight referralId in the text, in order. A list page
 * carries one per row. The same id repeated is one id.
 */
export function referralIdsInText(text: string | null | undefined): string[] {
  if (!text) return [];
  const re = /(?:^|[^A-Za-z])referralId=(\d{4,12})\b/gi;
  const ids: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (!ids.includes(match[1])) ids.push(match[1]);
  }
  return ids;
}

/**
 * HomeLight's referral id is the numeric `referralId` query value (the same
 * lead id the referrals list carries). A short hmlt.co code is not an id.
 * A bare digit string of 5 to 12 digits is, so an extracted field can store
 * just the number. Placeholders return "". Two different ids in one text
 * are a list, not this lead, so they return "" rather than the first row.
 */
export function referralIdFromText(text: string | null | undefined): string {
  if (typeof text !== "string" || !text.trim()) return "";
  const ids = referralIdsInText(text);
  if (ids.length > 1) return "";
  if (ids.length === 1) return ids[0];
  const bare = text.trim();
  return /^\d{5,12}$/.test(bare) ? bare : "";
}

/** A single absolute page URL, not a document that happens to contain one. */
function isSinglePageUrl(source: string | null | undefined): boolean {
  if (typeof source !== "string") return false;
  return /^https?:\/\/\S+$/i.test(source.trim());
}

const REFERRAL_ID_VARS = ["referral_id", "referralId", "homelight_referral_id"] as const;

export function referralIdFromVars(vars: Record<string, unknown> | null | undefined): string {
  if (!vars) return "";
  for (const name of REFERRAL_ID_VARS) {
    const id = referralIdFromText(typeof vars[name] === "string" ? vars[name] : "");
    if (id) return id;
  }
  const url = typeof vars.leadUrl === "string" ? vars.leadUrl : "";
  return referralIdFromText(url);
}

/**
 * Store a referral id the run does not already have. Returns the id written,
 * or "" when nothing new was found. The first writer wins so a later page
 * cannot replace a real id with a miss.
 *
 * A page URL that names exactly one referralId is this lead, even when the
 * HTML behind it still lists every row. Body text is used only when every
 * non-URL source agrees on one id. Two ids means the referrals list, and
 * the first row is often a different lead.
 */
export function rememberReferralId(
  vars: Record<string, unknown>,
  sources: Array<string | null | undefined>
): string {
  if (referralIdFromVars(vars)) return "";
  for (const source of sources) {
    if (!isSinglePageUrl(source)) continue;
    const id = referralIdFromText(source);
    if (!id) continue;
    vars.referral_id = id;
    return id;
  }
  const ids = new Set<string>();
  for (const source of sources) {
    if (typeof source !== "string" || isSinglePageUrl(source)) continue;
    const found = referralIdsInText(source);
    if (found.length > 1) return "";
    for (const id of found) ids.add(id);
    if (found.length === 0) {
      const bare = source.trim();
      if (/^\d{5,12}$/.test(bare)) ids.add(bare);
    }
  }
  if (ids.size !== 1) return "";
  const id = [...ids][0];
  vars.referral_id = id;
  return id;
}

function isStatusField(name: string): boolean {
  return name === "contact_status" || name.endsWith("_status");
}

/**
 * Decide the value a browse or email extract writes.
 *
 * A real phone, email, or street is never replaced by "none". A street
 * replaces a city/ZIP, and a city/ZIP never replaces a street, even when
 * fillOnlyEmpty is off (the portal read runs after the email). A status of
 * "found" replaces "missing", because fillOnlyEmpty would otherwise stick
 * the first miss and the "no phone" alert would fire after the phone landed.
 */
export function mergeExtractedValue(
  name: string,
  existing: unknown,
  incoming: string,
  fillOnlyEmpty: boolean
): string {
  const prev = typeof existing === "string" ? existing : "";
  const next = incoming;
  if (CONTACT_FIELDS.has(name)) {
    if (isEmptyExtracted(next) && !isEmptyExtracted(prev)) return prev;
    if (name === "lead_address" && !isEmptyExtracted(prev) && !isEmptyExtracted(next)) {
      const prevCoarse = isCoarsePostalAddress(prev);
      const nextCoarse = isCoarsePostalAddress(next);
      if (prevCoarse && !nextCoarse) return next;
      if (!prevCoarse && nextCoarse) return prev;
    }
    if (fillOnlyEmpty && !isEmptyExtracted(prev)) return prev;
    return next;
  }
  if (isStatusField(name) && next.trim().toLowerCase() === "found") return "found";
  if (fillOnlyEmpty && !isEmptyExtracted(prev)) return prev;
  return next;
}

export function normalizeReferralPrice(raw: string): string {
  const t = raw.trim().toLowerCase().replace(/[$,\s]/g, "");
  const match = t.match(/^(\d+(?:\.\d+)?)([km])?$/);
  if (!match) return "";
  const n = Number(match[1]);
  if (!Number.isFinite(n)) return "";
  const mult = match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1_000 : 1;
  return String(Math.round(n * mult));
}

export function normalizeReferralCity(raw: string): string {
  return raw
    .split(",")[0]
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[^a-z .'-]/g, "");
}

export function normalizeReferralFirstName(raw: string): string {
  const word = raw.trim().split(/\s+/)[0];
  return word.toLowerCase().replace(/[^a-z']/g, "");
}

function identityFromParts(firstName: string, price: string, city: string): ReferralIdentity | null {
  if (!firstName || !price || !city) return null;
  return { firstName, price, city, key: `${firstName}|${price}|${city}` };
}

/** "New HomeLight Referral: Gail D. - $250K seller in Mesa, AZ". */
export function parseHomeLightAlertIdentity(text: string | null | undefined): ReferralIdentity | null {
  if (typeof text !== "string" || !text.trim()) return null;
  const match = text.match(
    /HomeLight[^:\n]{0,40}:\s*([A-Za-z][A-Za-z']*)\b[\s\S]{0,80}?(\$[\d,]+(?:\.\d+)?\s*[KkMm]?)\s+[A-Za-z]+\s+in\s+([^,\n.]+)/i
  );
  if (!match) return null;
  return identityFromParts(
    normalizeReferralFirstName(match[1]),
    normalizeReferralPrice(match[2]),
    normalizeReferralCity(match[3])
  );
}

const HTTP_URL = /https?:\/\/[^\s<>"')]+/gi;

function urlsInText(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of text.match(HTTP_URL) ?? []) {
    const u = raw.replace(/[.,;:!?]+$/, "");
    if (!seen.has(u)) {
      seen.add(u);
      out.push(u);
    }
  }
  return out;
}

/**
 * Text then link for one lead arrives together. A name from several
 * minutes earlier is a different lead, even when that SMS has no link.
 */
const TEXT_THEN_LINK_GAP_MS = 2 * 60 * 1000;

function inSameBurst(
  anchor: { atMs?: number },
  prior: { atMs?: number }
): boolean {
  if (typeof anchor.atMs !== "number" || typeof prior.atMs !== "number") return true;
  return Math.abs(anchor.atMs - prior.atMs) <= TEXT_THEN_LINK_GAP_MS;
}

/**
 * Text of the alert that started this run, chosen from the correlation
 * messages (oldest first). `url` is the newest link in the window
 * (trigger.url). The message that carries that link is this lead. A
 * link-only follow-up also keeps the text half when it arrived in the
 * same short burst and has no different link. An older alert stays out.
 */
export function triggeringAlertFromMessages(
  messages: ReadonlyArray<{ text: string; atMs?: number }>,
  url: string | null
): string {
  if (messages.length === 0) return "";
  if (!url) return messages.map((m) => m.text).join("\n");
  let end = messages.length - 1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].text.includes(url)) {
      end = i;
      break;
    }
  }
  let start = end;
  if (!parseHomeLightAlertIdentity(messages[end].text)) {
    for (let i = end - 1; i >= 0; i--) {
      if (!inSameBurst(messages[end], messages[i])) break;
      const urls = urlsInText(messages[i].text);
      if (urls.some((u) => u !== url)) break;
      start = i;
      if (parseHomeLightAlertIdentity(messages[i].text)) break;
    }
  }
  return messages
    .slice(start, end + 1)
    .map((m) => m.text)
    .join("\n");
}

/**
 * Stored-run form of triggeringAlertFromMessages. Prefer messageText captured
 * at enqueue. Otherwise, when trigger.url is the newest link and an older
 * link is still in windowText, keep the text after that older link and
 * through the line that carries trigger.url. A later repeat of the older
 * link does not move the cut. A single-link window (one lead, or
 * email/webhook) is unchanged.
 */
export function triggeringMessageText(
  trigger?: { messageText?: unknown; windowText?: unknown; url?: unknown } | null
): string {
  if (!trigger) return "";
  const stored = typeof trigger.messageText === "string" ? trigger.messageText.trim() : "";
  if (stored) return stored;
  const windowText = typeof trigger.windowText === "string" ? trigger.windowText.trim() : "";
  if (!windowText) return "";
  const url = typeof trigger.url === "string" ? trigger.url.trim() : "";
  if (!url) return windowText;
  const urls = urlsInText(windowText);
  if (urls.length < 2 || urls[urls.length - 1] !== url) return windowText;
  const prev = urls[urls.length - 2];
  const urlAt = windowText.lastIndexOf(url);
  const prevAt = windowText.lastIndexOf(prev, Math.max(0, urlAt - 1));
  let start = prevAt + prev.length;
  const nl = windowText.indexOf("\n", start);
  if (nl >= 0 && nl < urlAt) start = nl + 1;
  const lineEnd = windowText.indexOf("\n", urlAt);
  const end = lineEnd >= 0 ? lineEnd : windowText.length;
  return windowText.slice(start, end).trim();
}

export type ReferralDedupeDecision = {
  /** Identity to compare. Null when this run must not be canceled as a duplicate. */
  identity: ReferralIdentity | null;
  /** Referral id to compare. Empty when the extracted id disagrees with the triggering message. */
  referralId: string;
  /** Extracted fields disagree with the SMS that started the run. */
  mismatch: boolean;
  triggeringText: string;
  extractedKey: string;
  triggeringKey: string;
};

function nameInText(name: string, text: string): boolean {
  return new RegExp(`\\b${name}\\b`, "i").test(text);
}

/**
 * Identity the duplicate check should use. The triggering SMS (trigger.url /
 * messageText) wins over a read of the whole correlation window. When the
 * extracted name, price, and city disagree with that message, or the
 * extracted referral id disagrees with the link, the run is not a duplicate:
 * canceling it would drop the lead that actually just arrived.
 */
export function referralDedupeDecision(args: {
  vars: Record<string, unknown> | null | undefined;
  fields: readonly string[];
  trigger?: { messageText?: unknown; windowText?: unknown; url?: unknown } | null;
}): ReferralDedupeDecision {
  const triggeringText = triggeringMessageText(args.trigger);
  const extracted = referralIdentityFromFields(args.vars, args.fields);
  const homeLight = args.fields.join(",") === HOMELIGHT_FIELD_KEY;
  const parsed = homeLight ? parseHomeLightAlertIdentity(triggeringText) : null;
  const url = args.trigger && typeof args.trigger.url === "string" ? args.trigger.url : "";
  const triggerReferralId = referralIdFromText(url) || referralIdFromText(triggeringText);
  const extractedReferralId = referralIdFromVars(args.vars);
  const name = extracted?.firstName ?? "";
  // A bare link has no name. A name filled later from the portal is not a
  // disagreement. A HomeLight alert that does not contain the extracted
  // name is.
  const nameMissing =
    homeLight &&
    name !== "" &&
    /HomeLight/i.test(triggeringText) &&
    !nameInText(name, triggeringText);
  const idMismatch =
    extractedReferralId !== "" &&
    triggerReferralId !== "" &&
    extractedReferralId !== triggerReferralId;
  const identityMismatch = Boolean(extracted && parsed && extracted.key !== parsed.key);
  const mismatch = nameMissing || idMismatch || identityMismatch;
  const identity = mismatch ? null : (parsed ?? extracted);
  const referralId = mismatch ? "" : triggerReferralId || extractedReferralId;
  return {
    identity,
    referralId,
    mismatch,
    triggeringText,
    extractedKey: extracted?.key ?? "",
    triggeringKey: parsed?.key ?? ""
  };
}

export function referralIdentityFromVars(
  vars: Record<string, unknown> | null | undefined
): ReferralIdentity | null {
  if (!vars) return null;
  const read = (name: string) => (typeof vars[name] === "string" ? vars[name] : "");
  return identityFromParts(
    normalizeReferralFirstName(read("lead_first_name")),
    normalizeReferralPrice(read("price")),
    normalizeReferralCity(read("city"))
  );
}

export function sameReferralIdentity(
  a: ReferralIdentity | null,
  b: ReferralIdentity | null
): boolean {
  return Boolean(a && b && a.key === b.key);
}

type RunRow = {
  id?: string;
  created_at?: string;
  context?: {
    trigger?: {
      windowText?: unknown;
      messageText?: unknown;
      test_mode?: unknown;
      url?: unknown;
    };
    vars?: Record<string, unknown>;
  } | null;
};

export function referralIdentityFromFields(
  vars: Record<string, unknown> | null | undefined,
  fields: readonly string[]
): ReferralIdentity | null {
  if (!vars || fields.length === 0) return null;
  const parts = fields.map((name) => normalizeIdentityPart(name, vars[name]));
  if (parts.some((part) => !part)) return null;
  return {
    firstName: parts[0] as string,
    price: parts[1] ?? "",
    city: parts[2] ?? "",
    key: parts.join("|")
  };
}

function isAddressField(name: string): boolean {
  return name === "address" || name.endsWith("_address") || name.includes("address");
}

function normalizeIdentityPart(name: string, value: unknown): string {
  const raw = typeof value === "string" ? value : "";
  if (isEmptyExtracted(raw)) return "";
  if (isAddressField(name) && isCoarsePostalAddress(raw)) return "";
  if (name === "price" || name.endsWith("_price")) return normalizeReferralPrice(raw);
  if (name === "city" || name.endsWith("_city")) return normalizeReferralCity(raw);
  if (name.includes("name")) return normalizeReferralFirstName(raw);
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

function rowReferralId(row: RunRow): string {
  const fromVars = referralIdFromVars(row.context?.vars ?? null);
  if (fromVars) return fromVars;
  const trigger = row.context?.trigger;
  const url = typeof trigger?.url === "string" ? trigger.url : "";
  return referralIdFromText(url) || referralIdFromText(triggeringMessageText(trigger));
}

/**
 * Same lead under the configured rule. A referral id on both sides is the
 * primary key (equal matches, different does not, even when the name, price,
 * and city agree). A missing id on either side falls back to the field
 * identity. Placeholders never form that identity.
 */
export function sameConfiguredReferral(
  row: RunRow,
  args: { identity: ReferralIdentity | null; fields: readonly string[]; referralId?: string }
): boolean {
  const wantedId = (args.referralId ?? "").trim();
  const priorId = rowReferralId(row);
  if (wantedId && priorId) return priorId === wantedId;
  return args.identity
    ? sameReferralIdentity(rowIdentity(row, args.fields), args.identity)
    : false;
}

const HOMELIGHT_FIELD_KEY = REFERRAL_IDENTITY_FIELDS.join(",");

function rowIdentity(row: RunRow, fields: readonly string[]): ReferralIdentity | null {
  const fromVars = referralIdentityFromFields(row.context?.vars ?? null, fields);
  const parsed =
    fields.join(",") === HOMELIGHT_FIELD_KEY
      ? parseHomeLightAlertIdentity(triggeringMessageText(row.context?.trigger))
      : null;
  // Vars filled from the whole window can name an older alert. The message
  // that started the run is the identity of this row.
  if (fromVars && parsed && fromVars.key !== parsed.key) return parsed;
  if (fromVars) return fromVars;
  return parsed;
}

function isTestRun(row: RunRow): boolean {
  const flag = row.context?.trigger?.test_mode;
  return flag === true || flag === "true";
}

async function earlierThan(
  supabase: AnyClient,
  excludeRunId: string | undefined,
  createdBefore: string | undefined
): Promise<string | null> {
  if (createdBefore) return createdBefore;
  if (!excludeRunId) return null;
  const self = await supabase
    .from("ai_flow_runs")
    .select("created_at")
    .eq("id", excludeRunId)
    .maybeSingle();
  if (self.error || !self.data?.created_at) return "";
  return String(self.data.created_at);
}

export async function findRecentReferralRun(
  supabase: AnyClient,
  args: {
    businessId: string;
    flowId: string;
    identity: ReferralIdentity | null;
    fields: readonly string[];
    windowMinutes: number;
    excludeRunId?: string;
    /** When set, only runs created strictly earlier than this instant match. */
    createdBefore?: string;
    /**
     * HomeLight referral id. When both this run and a prior run have one,
     * it decides the match and the field identity does not. The window
     * still applies: the query only reads runs inside it.
     */
    referralId?: string;
  }
): Promise<boolean> {
  const wantedId = (args.referralId ?? "").trim();
  if ((!args.identity && !wantedId) || args.fields.length === 0 || args.windowMinutes <= 0) {
    return false;
  }
  try {
    const createdBefore = await earlierThan(supabase, args.excludeRunId, args.createdBefore);
    if (createdBefore === "") return false;
    const since = new Date(Date.now() - args.windowMinutes * 60_000).toISOString();
    const { data, error } = await supabase
      .from("ai_flow_runs")
      .select("id, created_at, context")
      .eq("business_id", args.businessId)
      .eq("flow_id", args.flowId)
      .gte("created_at", since)
      .not("status", "in", "(failed,canceled)")
      .limit(40);
    if (error) {
      console.error("findRecentReferralRun", error);
      return false;
    }
    const rows = (data ?? []) as RunRow[];
    return rows.some((row) => {
      if (!row.id || row.id === args.excludeRunId) return false;
      if (isTestRun(row)) return false;
      if (createdBefore && (row.created_at ?? "") >= createdBefore) return false;
      return sameConfiguredReferral(row, {
        identity: args.identity,
        fields: args.fields,
        referralId: wantedId
      });
    });
  } catch (e) {
    console.error("findRecentReferralRun", e);
    return false;
  }
}

/** Stable short hash for a notice slot. Not a secret. */
export function shortHash(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = Math.imul(h, 33) ^ text.charCodeAt(i);
  return (h >>> 0).toString(36);
}

/**
 * One slot per lead for the offer, and one per distinct team or lead
 * template. Resuming the same route step (the next teammate in the offer)
 * is not a new slot: the caller skips the check when it is resuming that step.
 */
export function leadNoticeSlot(step: {
  type?: string;
  offerTemplate?: string;
  message?: string;
  body?: string;
  subject?: string;
  to?: string;
  toAgentName?: string;
}): string | null {
  const type = step.type ?? "";
  if (type === "route_to_team") return "team_offer";
  if (type === "notify_owner" || type === "notify_lead_owner") {
    return `tn_${shortHash(step.message ?? "")}`;
  }
  if (type === "send_sms") {
    const to = step.to ?? "";
    if (to.includes("lead_phone") || to.includes("lead_email")) return "lead_sms";
    if (step.toAgentName || to.includes("claimed_agent")) return `ts_${shortHash(step.body ?? "")}`;
    return `ts_${shortHash(step.body ?? "")}`;
  }
  if (type === "send_email") {
    const to = step.to ?? "";
    if (to.includes("lead_email") || to.includes("lead_phone")) return "lead_email";
    return `em_${shortHash(`${step.subject ?? ""}\n${step.body ?? ""}`)}`;
  }
  return null;
}

export function leadNoticeVar(slot: string): string {
  return `sent_${slot}`.slice(0, 48);
}

export async function priorLeadNoticeSent(
  supabase: AnyClient,
  args: {
    businessId: string;
    flowId: string;
    runId: string;
    slot: string;
    identity: ReferralIdentity | null;
    fields: readonly string[];
    windowMinutes: number;
    referralId?: string;
  }
): Promise<boolean> {
  const wantedId = (args.referralId ?? "").trim();
  if ((!args.identity && !wantedId) || !args.slot || args.fields.length === 0) return false;
  const marker = leadNoticeVar(args.slot);
  try {
    const createdBefore = await earlierThan(supabase, args.runId, undefined);
    if (createdBefore === "") return false;
    const since = new Date(Date.now() - args.windowMinutes * 60_000).toISOString();
    const { data, error } = await supabase
      .from("ai_flow_runs")
      .select("id, created_at, context")
      .eq("business_id", args.businessId)
      .eq("flow_id", args.flowId)
      .gte("created_at", since)
      .not("status", "in", "(failed,canceled)")
      .limit(40);
    if (error) {
      console.error("priorLeadNoticeSent", error);
      return false;
    }
    const rows = (data ?? []) as RunRow[];
    return rows.some((row) => {
      if (!row.id || row.id === args.runId) return false;
      if (isTestRun(row)) return false;
      if (createdBefore && (row.created_at ?? "") >= createdBefore) return false;
      if (
        !sameConfiguredReferral(row, {
          identity: args.identity,
          fields: args.fields,
          referralId: wantedId
        })
      ) {
        return false;
      }
      const stamped = row.context?.vars?.[marker];
      return typeof stamped === "string" && stamped.trim() !== "";
    });
  } catch (e) {
    console.error("priorLeadNoticeSent", e);
    return false;
  }
}

/** Marker slot for "the team already received a real seller phone". */
export const TEAM_PHONE_SLOT = "team_phone";

type PhoneNoticeStep = {
  type?: string;
  offerTemplate?: string;
  ownerDirectTemplate?: string;
  ownerFallbackTemplate?: string;
  claimedNotifyTemplate?: string;
  message?: string;
  when?: { var?: unknown; equals?: unknown } | null;
};

function textMentionsSellerPhone(parts: unknown[]): boolean {
  return parts.some(
    (part) =>
      typeof part === "string" && (part.includes("lead_phone") || part.includes("invitee_phone"))
  );
}

/** A route whose templates name the seller phone. The offer is this send. */
export function deliversSellerPhone(step: PhoneNoticeStep): boolean {
  if ((step.type ?? "") !== "route_to_team") return false;
  return textMentionsSellerPhone([
    step.offerTemplate,
    step.ownerDirectTemplate,
    step.ownerFallbackTemplate,
    step.claimedNotifyTemplate
  ]);
}

/**
 * A "the contact just arrived" team text. It is gated on a status var
 * equaling found and it prints the seller phone. HomeLight's
 * late_unclaimed_alert and the reveal ladder's crN_notify are both this
 * shape. It is not the offer itself.
 */
export function isFoundStatusReveal(step: PhoneNoticeStep): boolean {
  const type = step.type ?? "";
  if (type !== "notify_owner" && type !== "notify_lead_owner") return false;
  const when = step.when;
  if (!when) return false;
  const equals = typeof when.equals === "string" ? when.equals.trim().toLowerCase() : "";
  if (equals !== "found") return false;
  const name = typeof when.var === "string" ? when.var : "";
  if (name !== "contact_status" && !name.endsWith("_status")) return false;
  return textMentionsSellerPhone([step.message]);
}

export function realSellerPhone(vars: Record<string, unknown> | null | undefined): string {
  const phone = ["lead_phone", "invitee_phone"]
    .map((name) => (typeof vars?.[name] === "string" ? vars[name] : ""))
    .find((value) => !isEmptyExtracted(value));
  return phone ? phone.trim() : "";
}

/**
 * Skip a found-status reveal when an earlier team text in this run, or an
 * earlier run, already went out with a real seller phone. The offer and the
 * reveal use different notice slots, so the ordinary idempotency check does
 * not collapse them. A reveal whose stamp is this step's id is a resume and
 * must still run. No real phone: do not skip, the reveal is how a late
 * number still reaches the team.
 */
export function teamPhoneSkipReason(args: {
  step: PhoneNoticeStep;
  stepId: string;
  stamped: unknown;
  priorRunSent: boolean;
  phone: string;
}): "already_sent_this_run" | "already_sent_prior_run" | null {
  if (!args.phone || !isFoundStatusReveal(args.step)) return null;
  if (typeof args.stamped === "string" && args.stamped === args.stepId) return null;
  if (typeof args.stamped === "string" && args.stamped.trim() !== "") return "already_sent_this_run";
  if (args.priorRunSent) return "already_sent_prior_run";
  return null;
}

/**
 * Skip this send when an earlier step in this run, or an earlier run of the
 * same referral, already sent this slot. A stamp equal to this step's id is
 * a resume of the step that sent it, and that resume must still run.
 */
export function leadNoticeSkipReason(args: {
  slot: string | null;
  stepId: string;
  stamped: unknown;
  priorRunSent: boolean;
}): "already_sent_this_run" | "already_sent_prior_run" | null {
  if (!args.slot) return null;
  if (typeof args.stamped === "string" && args.stamped === args.stepId) return null;
  if (typeof args.stamped === "string" && args.stamped.trim() !== "") return "already_sent_this_run";
  if (args.priorRunSent) return "already_sent_prior_run";
  return null;
}

const NO_PHONE_REWRITES: Array<[RegExp, (phone: string) => string]> = [
  [/also has no phone in the notification email or the portal/gi, (phone) => `phone ${phone}`],
  [/no phone or email in the notification email or the portal(?: yet)?/gi, (phone) => `phone ${phone}`],
  [/no phone in the notification email or the portal/gi, (phone) => `phone ${phone}`],
  [/no phone after four checks/gi, (phone) => `phone ${phone}`],
  [/no phone or email yet/gi, (phone) => `phone ${phone}`],
  [/still no phone or email/gi, (phone) => `phone ${phone}`],
  [/no phone or email on the card/gi, (phone) => `phone ${phone}`],
  [/also has no phone/gi, (phone) => `phone ${phone}`]
];

/**
 * A known false claim that the seller has no phone is wrong once any source
 * extracted one (Anthony R., Oct 22 2026: the email had the phone and the
 * team text still said there was none). Only those claims are replaced.
 * A bare "no phone", "no phone number", or a preference such as "prefers
 * email, no phone" is left alone. Call this on the template before
 * placeholders expand, so a value that arrived inside a variable is not
 * rewritten.
 */
export function reconcileNoPhoneClaim(
  text: string,
  vars: Record<string, unknown> | null | undefined
): string {
  if (!text || !/no phone/i.test(text)) return text;
  const phone = ["lead_phone", "invitee_phone"]
    .map((name) => (typeof vars?.[name] === "string" ? vars[name] : ""))
    .find((value) => !isEmptyExtracted(value));
  if (!phone) return text;
  let next = text;
  for (const [pattern, replace] of NO_PHONE_REWRITES) {
    next = next.replace(pattern, replace(phone.trim()));
  }
  return next;
}

export function flowReferralOptions(def: unknown): {
  fields: string[];
  windowMinutes: number;
  idempotentLeadMessages: boolean;
  alertOnRunFailure: boolean;
} {
  const options = (def as { options?: Record<string, unknown> } | null)?.options ?? {};
  const raw = options.dedupeLeadRunsByFields;
  const fields = Array.isArray(raw)
    ? raw.filter((name): name is string => typeof name === "string" && name.trim().length > 0).map((name) => name.trim())
    : [];
  const window = options.dedupeLeadRunsWindowMinutes;
  const windowMinutes =
    typeof window === "number" && Number.isFinite(window) && window > 0
      ? window
      : fields.length > 0
        ? REFERRAL_DEDUPE_WINDOW_MINUTES
        : 0;
  return {
    fields,
    windowMinutes,
    idempotentLeadMessages: options.idempotentLeadMessages === true,
    alertOnRunFailure: options.alertOnRunFailure === true
  };
}
