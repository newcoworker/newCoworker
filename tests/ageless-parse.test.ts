/**
 * Ageless lead parser, base URL guard, webhook token check, and the
 * unpublished API catalog. The real JSON is not public. These cases use
 * the field names Zapier and Aesthetic Record show.
 */
import { describe, expect, it } from "vitest";
import {
  AGELESS_AI_SOURCE,
  AGELESS_FIRST_POLL_LOOKBACK_MS,
  AGELESS_LEAD_LABEL,
  AGELESS_PORTAL_GAPS,
  PUBLISHED_AGELESS_API,
  agelessApiIsPublished,
  type AgelessApiCatalog
} from "@/lib/ageless/catalog";
import { parseAgelessApiBaseUrl } from "@/lib/ageless/base-url";
import { parseAgelessLead } from "@/lib/ageless/parse";
import { agelessPresentedToken, agelessWebhookAuthorized } from "@/lib/ageless/webhook-auth";

function published(over: Partial<AgelessApiCatalog> = {}): AgelessApiCatalog {
  return {
    listContactsPath: "/contacts",
    apiKeyHeader: "Authorization",
    apiKeyPrefix: "",
    sinceQueryParam: "since",
    ...over
  };
}

describe("Ageless API catalog", () => {
  it("stays unpublished until path, header, prefix, and cursor are all set", () => {
    expect(PUBLISHED_AGELESS_API).toEqual({
      listContactsPath: null,
      apiKeyHeader: null,
      apiKeyPrefix: null,
      sinceQueryParam: null
    });
    expect(agelessApiIsPublished()).toBe(false);
    expect(agelessApiIsPublished(published())).toBe(true);
    expect(agelessApiIsPublished(published({ apiKeyPrefix: "Bearer " }))).toBe(true);
    expect(agelessApiIsPublished(published({ apiKeyPrefix: null }))).toBe(false);
    expect(agelessApiIsPublished(published({ listContactsPath: null }))).toBe(false);
    expect(agelessApiIsPublished(published({ listContactsPath: "" }))).toBe(false);
    expect(agelessApiIsPublished(published({ apiKeyHeader: null }))).toBe(false);
    expect(agelessApiIsPublished(published({ apiKeyHeader: "" }))).toBe(false);
    expect(agelessApiIsPublished(published({ sinceQueryParam: null }))).toBe(false);
    expect(agelessApiIsPublished(published({ sinceQueryParam: "" }))).toBe(false);
    expect(AGELESS_AI_SOURCE).toBe("ageless_ai");
    expect(AGELESS_LEAD_LABEL).toBe("Ageless AI");
    expect(AGELESS_FIRST_POLL_LOOKBACK_MS).toBe(24 * 60 * 60 * 1000);
    expect(AGELESS_PORTAL_GAPS).toEqual([
      "api_base_url",
      "api_key_header",
      "api_key_prefix",
      "list_contacts_path",
      "since_query_param",
      "new_contact_json_sample",
      "webhook_signing"
    ]);
  });
});

describe("parseAgelessApiBaseUrl", () => {
  it("keeps a public https origin and a path without a trailing slash", () => {
    expect(parseAgelessApiBaseUrl("  https://api.example.com/v1/  ")).toEqual({
      ok: true,
      url: "https://api.example.com/v1"
    });
    expect(parseAgelessApiBaseUrl("https://api.example.com/")).toEqual({
      ok: true,
      url: "https://api.example.com"
    });
    expect(parseAgelessApiBaseUrl("https://api.example.com:8443/v1")).toEqual({
      ok: true,
      url: "https://api.example.com:8443/v1"
    });
  });

  it("rejects empty, non-https, userinfo, query, hash, and a host that is not a public name", () => {
    expect(parseAgelessApiBaseUrl("")).toEqual({ ok: false, reason: "base_url_invalid" });
    expect(parseAgelessApiBaseUrl("   ")).toEqual({ ok: false, reason: "base_url_invalid" });
    expect(parseAgelessApiBaseUrl(`https://${"a".repeat(300)}.example.com`)).toEqual({
      ok: false,
      reason: "base_url_invalid"
    });
    expect(parseAgelessApiBaseUrl("not a url")).toEqual({ ok: false, reason: "base_url_invalid" });
    expect(parseAgelessApiBaseUrl("http://api.example.com")).toEqual({
      ok: false,
      reason: "base_url_invalid"
    });
    expect(parseAgelessApiBaseUrl("https://user@api.example.com")).toEqual({
      ok: false,
      reason: "base_url_invalid"
    });
    expect(parseAgelessApiBaseUrl("https://:secret@api.example.com")).toEqual({
      ok: false,
      reason: "base_url_invalid"
    });
    expect(parseAgelessApiBaseUrl("https://api.example.com?q=1")).toEqual({
      ok: false,
      reason: "base_url_invalid"
    });
    expect(parseAgelessApiBaseUrl("https://api.example.com#frag")).toEqual({
      ok: false,
      reason: "base_url_invalid"
    });
    expect(parseAgelessApiBaseUrl("https://example")).toEqual({ ok: false, reason: "base_url_invalid" });
    expect(parseAgelessApiBaseUrl("https://.")).toEqual({ ok: false, reason: "base_url_invalid" });
    expect(parseAgelessApiBaseUrl("https://example.com.")).toEqual({
      ok: false,
      reason: "base_url_invalid"
    });
    expect(parseAgelessApiBaseUrl("https://10.0.0.5")).toEqual({ ok: false, reason: "base_url_private" });
    expect(parseAgelessApiBaseUrl("https://127.0.0.1")).toEqual({ ok: false, reason: "base_url_private" });
    expect(parseAgelessApiBaseUrl("https://foo.localhost/x")).toEqual({
      ok: false,
      reason: "base_url_private"
    });
    expect(parseAgelessApiBaseUrl("https://metadata.google.internal")).toEqual({
      ok: false,
      reason: "base_url_private"
    });
    expect(parseAgelessApiBaseUrl("https://8.8.8.8")).toEqual({ ok: false, reason: "base_url_invalid" });
  });
});

describe("parseAgelessLead", () => {
  it("reads a flat new contact, including punctuation-insensitive keys and a numeric score", () => {
    const parsed = parseAgelessLead({
      event: "newPatientContact",
      contact_id: "c-1",
      full_name: "  Ada Lovelace  ",
      first_name: "Ignored",
      phone_number: "+1 (305) 488-5455",
      Email: "  Ada@Example.com  ",
      assessment_ref: "as-9",
      primary_concerns: "scar",
      aesthetic_goal: "glow",
      recommended_treatments: ["microneedling", 2, "", null],
      score: 4,
      photo_url: "https://cdn.example/a.jpg",
      created_at: "2026-10-23T00:00:00Z",
      id: "not-the-contact"
    });
    expect(parsed).toEqual({
      ok: true,
      lead: {
        kind: "new_contact",
        externalId: "c-1",
        name: "Ada Lovelace",
        phoneE164: "+13054885455",
        email: "ada@example.com",
        assessmentId: "as-9",
        concerns: "scar",
        goal: "glow",
        treatments: "microneedling; 2",
        score: "4",
        imageUrl: "https://cdn.example/a.jpg",
        createdAt: "2026-10-23T00:00:00Z"
      }
    });
  });

  it("prefers the wrapper event, the inner contact, and a first plus last name", () => {
    const parsed = parseAgelessLead({
      event: "bookingRequest",
      phone: "+13054885455",
      contact: {
        type: "new_contact",
        clientRef: "cli-2",
        firstName: "Ada",
        lastName: "Lovelace",
        treatments: "laser"
      }
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.lead.kind).toBe("booking_request");
    expect(parsed.lead.externalId).toBe("cli-2");
    expect(parsed.lead.name).toBe("Ada Lovelace");
    expect(parsed.lead.phoneE164).toBe("+13054885455");
    expect(parsed.lead.treatments).toBe("laser");
  });

  it("unwraps data, payload, patient, and lead, and skips an array nest", () => {
    expect(parseAgelessLead({ data: [], contact: { name: "Ada", clientId: "c" } })).toMatchObject({
      ok: true,
      lead: { name: "Ada", externalId: "c", kind: "unknown" }
    });
    expect(parseAgelessLead({ payload: { name: "Pat", trigger: "patient_created" } })).toMatchObject({
      ok: true,
      lead: { name: "Pat", kind: "new_contact" }
    });
    expect(parseAgelessLead({ patient: { email: "pat@example.com" } })).toMatchObject({
      ok: true,
      lead: { email: "pat@example.com" }
    });
    expect(parseAgelessLead({ lead: { cellphone: "3054885455", givenName: "Pat" } })).toMatchObject({
      ok: true,
      lead: { phoneE164: "+13054885455", name: "Pat" }
    });
  });

  it("drops a lead that has no id, name, phone, or email", () => {
    expect(parseAgelessLead(null)).toEqual({ ok: false, reason: "not_an_object" });
    expect(parseAgelessLead([])).toEqual({ ok: false, reason: "not_an_object" });
    expect(parseAgelessLead("ada")).toEqual({ ok: false, reason: "not_an_object" });
    expect(parseAgelessLead(1)).toEqual({ ok: false, reason: "not_an_object" });
    expect(parseAgelessLead({ concerns: "scar", score: Infinity, name: false, imageUrl: "http://x" })).toEqual({
      ok: false,
      reason: "no_contact_fields"
    });
    expect(parseAgelessLead({ name: "   ", email: "not-an-email", phone: "abc", treatments: [] })).toEqual({
      ok: false,
      reason: "no_contact_fields"
    });
    expect(parseAgelessLead({ name: 0 })).toEqual({
      ok: true,
      lead: expect.objectContaining({ name: "0", kind: "unknown" })
    });
    expect(parseAgelessLead({ name: "Ada", event: "score_ready" })).toMatchObject({
      ok: true,
      lead: { name: "Ada", kind: "unknown" }
    });
  });
});

describe("ageless webhook token", () => {
  function headers(map: Record<string, string>) {
    return { get: (name: string) => map[name] ?? null };
  }

  it("accepts one secret from the query, a bearer, or the header, and rejects a mismatch", () => {
    const url = new URL("https://x/api/webhooks/ageless?token=%20secret%20");
    expect(agelessPresentedToken(url, headers({}))).toBe("secret");
    expect(
      agelessPresentedToken(new URL("https://x/api/webhooks/ageless"), headers({ authorization: "bearer secret" }))
    ).toBe("secret");
    expect(
      agelessPresentedToken(
        new URL("https://x/api/webhooks/ageless"),
        headers({ "x-ageless-webhook-token": " secret " })
      )
    ).toBe("secret");
    expect(
      agelessPresentedToken(url, headers({ authorization: "Bearer secret", "x-ageless-webhook-token": "secret" }))
    ).toBe("secret");
    expect(agelessPresentedToken(url, headers({ authorization: "Bearer other" }))).toBe("conflict");
    expect(
      agelessPresentedToken(new URL("https://x/api/webhooks/ageless"), headers({ authorization: "Basic secret" }))
    ).toBeNull();
    expect(
      agelessPresentedToken(new URL("https://x/api/webhooks/ageless"), headers({ authorization: "Bearer   " }))
    ).toBeNull();
    expect(agelessPresentedToken(new URL("https://x/api/webhooks/ageless"), headers({}))).toBeNull();
  });

  it("compares the minted token in constant time", () => {
    expect(agelessWebhookAuthorized("secret-secret-secret", "secret-secret-secret")).toBe(true);
    expect(agelessWebhookAuthorized("secret-secret-secret", "nope")).toBe(false);
    expect(agelessWebhookAuthorized("secret-secret-secret", null)).toBe(false);
    expect(agelessWebhookAuthorized("secret-secret-secret", "")).toBe(false);
  });
});
