/**
 * HomeLight referral identity, contact-field merge, and per-lead notice slots.
 *
 * The portal withholds the seller phone (contact_release stays "withheld")
 * and publishes only a city and ZIP. The notification email has the phone,
 * the email, and the street. A later portal read must not wipe those, and a
 * city/ZIP must not block the street. Gail D. (Sep 24 2026) arrived as four
 * hmlt.co links, so the link is not the identity: first name + price + city
 * inside a window is.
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
 * City and ZIP only. A street number (or a PO box number) makes it specific.
 * The ZIP and ZIP+4 are removed before the digit check so "Mesa, AZ 85205"
 * stays coarse and "123 Main St, Mesa, AZ 85205" does not.
 */
export function isCoarsePostalAddress(value: string): boolean {
  if (isEmptyExtracted(value)) return true;
  const withoutZip = value.replace(/\b\d{5}(?:-\d{4})?\b/g, " ");
  return !/\d/.test(withoutZip);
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
    trigger?: { windowText?: unknown; test_mode?: unknown };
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

function normalizeIdentityPart(name: string, value: unknown): string {
  const raw = typeof value === "string" ? value : "";
  if (name === "price" || name.endsWith("_price")) return normalizeReferralPrice(raw);
  if (name === "city" || name.endsWith("_city")) return normalizeReferralCity(raw);
  if (name.includes("name")) return normalizeReferralFirstName(raw);
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

const HOMELIGHT_FIELD_KEY = REFERRAL_IDENTITY_FIELDS.join(",");

function rowIdentity(row: RunRow, fields: readonly string[]): ReferralIdentity | null {
  const fromVars = referralIdentityFromFields(row.context?.vars ?? null, fields);
  if (fromVars) return fromVars;
  if (fields.join(",") !== HOMELIGHT_FIELD_KEY) return null;
  const text = row.context?.trigger?.windowText;
  return typeof text === "string" ? parseHomeLightAlertIdentity(text) : null;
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
  }
): Promise<boolean> {
  if (!args.identity || args.fields.length === 0 || args.windowMinutes <= 0) return false;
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
      return sameReferralIdentity(rowIdentity(row, args.fields), args.identity);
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
  }
): Promise<boolean> {
  if (!args.identity || !args.slot || args.fields.length === 0) return false;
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
      if (!sameReferralIdentity(rowIdentity(row, args.fields), args.identity)) return false;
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
