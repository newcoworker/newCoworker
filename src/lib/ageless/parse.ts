/**
 * Turn one Ageless payload into a lead.
 *
 * The real JSON is unpublished. The keys below are the names Zapier and
 * Aesthetic Record show in public (contact id, name, email, phone, plus
 * the assessment notes Aesthetic Record displays). Matching is
 * case-insensitive and ignores punctuation, so `phone_number` and
 * `phoneNumber` are the same field. Extra keys are ignored.
 */
import { normalizeDialableNumber } from "@/lib/telnyx/format";

export type AgelessLeadKind = "new_contact" | "booking_request" | "unknown";

export type AgelessLead = {
  kind: AgelessLeadKind;
  externalId: string | null;
  name: string | null;
  phoneE164: string | null;
  email: string | null;
  assessmentId: string | null;
  concerns: string | null;
  goal: string | null;
  treatments: string | null;
  score: string | null;
  imageUrl: string | null;
  createdAt: string | null;
};

export type AgelessParseResult =
  | { ok: true; lead: AgelessLead }
  | { ok: false; reason: "not_an_object" | "no_contact_fields" };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NEST_KEYS = ["data", "contact", "payload", "patient", "lead"];

function normKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function fieldMap(obj: Record<string, unknown>): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const [key, value] of Object.entries(obj)) out.set(normKey(key), value);
  return out;
}

function first(map: Map<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (map.has(key)) return map.get(key);
  }
  return undefined;
}

function asText(value: unknown, max: number): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value).slice(0, max);
  if (typeof value !== "string") return null;
  const text = value.trim().slice(0, max);
  return text.length > 0 ? text : null;
}

function asList(value: unknown, max: number): string | null {
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => asText(item, 80))
      .filter((item): item is string => item !== null);
    if (parts.length === 0) return null;
    return parts.join("; ").slice(0, max);
  }
  return asText(value, max);
}

function asEmail(value: unknown): string | null {
  const text = asText(value, 254)?.toLowerCase() ?? null;
  if (!text || !EMAIL_RE.test(text)) return null;
  return text;
}

function asPhone(value: unknown): string | null {
  const text = asText(value, 40);
  if (!text) return null;
  const normalized = normalizeDialableNumber(text);
  return normalized.ok ? normalized.value : null;
}

function asHttps(value: unknown): string | null {
  const text = asText(value, 500);
  if (!text || !text.toLowerCase().startsWith("https://")) return null;
  return text;
}

function asKind(value: unknown): AgelessLeadKind {
  const text = asText(value, 80);
  if (!text) return "unknown";
  const compact = text.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (compact.includes("booking")) return "booking_request";
  if (compact.includes("contact") || compact.includes("patient")) return "new_contact";
  return "unknown";
}

function splitBody(
  body: unknown
): { wrapper: Record<string, unknown>; inner: Record<string, unknown> } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const wrapper = body as Record<string, unknown>;
  for (const key of NEST_KEYS) {
    const value = wrapper[key];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return { wrapper, inner: value as Record<string, unknown> };
    }
  }
  return { wrapper, inner: wrapper };
}

function pick(
  inner: Map<string, unknown>,
  wrapper: Map<string, unknown>,
  keys: string[]
): unknown {
  const fromInner = first(inner, keys);
  return fromInner !== undefined ? fromInner : first(wrapper, keys);
}

export function parseAgelessLead(body: unknown): AgelessParseResult {
  const split = splitBody(body);
  if (!split) return { ok: false, reason: "not_an_object" };
  const inner = fieldMap(split.inner);
  const wrapper = fieldMap(split.wrapper);
  const firstName = asText(pick(inner, wrapper, ["firstname", "givenname"]), 80);
  const lastName = asText(pick(inner, wrapper, ["lastname", "familyname"]), 80);
  const combined = [firstName, lastName].filter((part): part is string => part !== null).join(" ");
  const explicitName = asText(pick(inner, wrapper, ["name", "fullname"]), 200);
  const lead: AgelessLead = {
    kind: asKind(pick(wrapper, inner, ["event", "type", "eventtype", "trigger"])),
    externalId: asText(
      pick(inner, wrapper, ["contactid", "clientid", "clientref"]),
      120
    ),
    name: explicitName ?? (combined.length > 0 ? combined.slice(0, 200) : null),
    phoneE164: asPhone(pick(inner, wrapper, ["phone", "phonenumber", "mobile", "cellphone", "cell"])),
    email: asEmail(pick(inner, wrapper, ["email", "emailaddress"])),
    assessmentId: asText(pick(inner, wrapper, ["assessmentid", "assessmentref"]), 120),
    concerns: asText(pick(inner, wrapper, ["concerns", "primaryconcerns"]), 500),
    goal: asText(pick(inner, wrapper, ["goal", "aestheticgoal"]), 500),
    treatments: asList(pick(inner, wrapper, ["treatments", "recommendedtreatments"]), 500),
    score: asText(pick(inner, wrapper, ["score", "beautyscore", "starrating"]), 20),
    imageUrl: asHttps(
      pick(inner, wrapper, ["imageurl", "photourl", "selfieurl", "afterimageurl"])
    ),
    createdAt: asText(pick(inner, wrapper, ["createdat", "created"]), 40)
  };
  if (!lead.externalId && !lead.name && !lead.phoneE164 && !lead.email) {
    return { ok: false, reason: "no_contact_fields" };
  }
  return { ok: true, lead };
}
