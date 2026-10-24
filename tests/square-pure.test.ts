/**
 * Pure Square helpers: errors, config, webhook signatures, HTTP, and payloads.
 */
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SquareOAuthError, squareErrorDetail } from "@/lib/square/errors";
import {
  getSquareAppConfig,
  squareHost,
  squareWebhookNotificationUrl,
  squareWebhookSignatureKey
} from "@/lib/square/config";
import { authorizeSquareWebhook } from "@/lib/square/signature";
import { squareHttp } from "@/lib/square/http";
import {
  customerCreateBody,
  customerSearchBody,
  firstCustomerId,
  formatSquareMoney,
  holdIsActive,
  isUuid,
  parseCatalogVariations,
  parseCreatedCustomerId,
  parseMerchantName,
  parsePaymentLink,
  parseSquareLocations,
  parseSquarePaymentEvent,
  parseSquareRefreshResponse,
  parseSquareTokenResponse,
  paymentEventAction,
  paymentLinkBody,
  pickActiveLocation,
  publicPaymentPhase,
  squareCurrency
} from "@/lib/square/payloads";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("square errors", () => {
  it("reads the first Square error code and falls back to a message", () => {
    expect(new SquareOAuthError("no_location", "none").name).toBe("SquareOAuthError");
    expect(squareErrorDetail(null, "fallback")).toBe("fallback");
    expect(squareErrorDetail("x", "fallback")).toBe("fallback");
    expect(squareErrorDetail({}, "fallback")).toBe("fallback");
    expect(squareErrorDetail({ errors: "nope" }, "fallback")).toBe("fallback");
    expect(squareErrorDetail({ errors: [null] }, "fallback")).toBe("fallback");
    expect(squareErrorDetail({ errors: ["x"] }, "fallback")).toBe("fallback");
    expect(squareErrorDetail({ errors: [{ code: "" }] }, "fallback")).toBe("fallback");
    expect(squareErrorDetail({ errors: [{ code: 1 }] }, "fallback")).toBe("fallback");
    expect(squareErrorDetail({ errors: [{ code: "UNAUTHORIZED" }] }, "fallback")).toBe("UNAUTHORIZED");
    expect(squareErrorDetail({ message: "" }, "fallback")).toBe("fallback");
    expect(squareErrorDetail({ message: 1 }, "fallback")).toBe("fallback");
    expect(squareErrorDetail({ message: "nope" }, "fallback")).toBe("nope");
  });
});

describe("square config", () => {
  it("derives the host from the application id and refuses a blank setup", () => {
    expect(squareHost("sandbox")).toBe("https://connect.squareupsandbox.com");
    expect(squareHost("production")).toBe("https://connect.squareup.com");
    expect(squareHost("other")).toBe("https://connect.squareup.com");

    vi.stubEnv("SQUARE_APPLICATION_ID", "  ");
    vi.stubEnv("SQUARE_APPLICATION_SECRET", "secret");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
    expect(() => getSquareAppConfig()).toThrow(SquareOAuthError);

    vi.stubEnv("SQUARE_APPLICATION_ID", "sandbox-app");
    vi.stubEnv("SQUARE_APPLICATION_SECRET", "");
    expect(() => getSquareAppConfig()).toThrow(/not configured/);

    vi.stubEnv("SQUARE_APPLICATION_SECRET", "secret");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
    expect(() => getSquareAppConfig()).toThrow(SquareOAuthError);
    expect(squareWebhookNotificationUrl()).toBeNull();

    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com///");
    const config = getSquareAppConfig();
    expect(config.environment).toBe("sandbox");
    expect(config.redirectUri).toBe("https://app.example.com/api/integrations/square/callback");
    expect(config.webhookUrl).toBe("https://app.example.com/api/webhooks/square");
    expect(squareWebhookNotificationUrl()).toBe(config.webhookUrl);

    vi.stubEnv("SQUARE_APPLICATION_ID", "sq0idp-app");
    expect(getSquareAppConfig().environment).toBe("production");
    vi.stubEnv("SQUARE_APPLICATION_ID", "sandbox-app");

    vi.stubEnv("SQUARE_WEBHOOK_SIGNATURE_KEY", "  ");
    expect(squareWebhookSignatureKey()).toBeNull();
    vi.stubEnv("SQUARE_WEBHOOK_SIGNATURE_KEY", "whsec");
    expect(squareWebhookSignatureKey()).toBe("whsec");
  });
});

describe("square webhook signature", () => {
  const url = "https://app.example.com/api/webhooks/square";
  const body = "{\"type\":\"payment.updated\"}";

  function sign(key: string): string {
    return createHmac("sha256", key).update(url + body).digest("base64");
  }

  it("answers 500 until the server can check, then 401 or ok", () => {
    expect(authorizeSquareWebhook(body, "x").ok).toBe(false);
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
    expect(authorizeSquareWebhook(body, "x")).toEqual({ ok: false, status: 500 });
    vi.stubEnv("SQUARE_WEBHOOK_SIGNATURE_KEY", "whsec");
    expect(authorizeSquareWebhook(body, null)).toEqual({ ok: false, status: 401 });
    expect(authorizeSquareWebhook(body, "nope")).toEqual({ ok: false, status: 401 });
    expect(authorizeSquareWebhook(body, sign("other"))).toEqual({ ok: false, status: 401 });
    expect(authorizeSquareWebhook(body, sign("whsec"))).toEqual({ ok: true });
  });
});

describe("square http", () => {
  it("returns parsed JSON, an empty body, and a non-JSON body", async () => {
    const fetchImpl = vi.fn(async () => ({ status: 200, text: async () => "{\"ok\":true}" }) as Response);
    await expect(squareHttp({ url: "https://sq.example", method: "GET", fetchImpl })).resolves.toEqual({
      status: 200,
      body: { ok: true }
    });
    const getCall = fetchImpl.mock.calls[0] as unknown as [string, { headers: Record<string, string> }];
    expect(getCall[1].headers["Content-Type"]).toBeUndefined();

    const posted = vi.fn(async () => ({ status: 204, text: async () => "" }) as Response);
    const empty = await squareHttp({
      url: "https://sq.example",
      method: "POST",
      body: { a: 1 },
      fetchImpl: posted
    });
    expect(empty.body).toBeNull();
    const postCall = posted.mock.calls[0] as unknown as [string, { headers: Record<string, string>; body?: string }];
    expect(postCall[1].headers["Content-Type"]).toBe("application/json");
    expect(postCall[1].body).toBe("{\"a\":1}");

    const realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => ({ status: 204, text: async () => "" }) as Response) as typeof fetch;
    await expect(squareHttp({ url: "https://sq.example", method: "GET" })).resolves.toEqual({
      status: 204,
      body: null
    });
    globalThis.fetch = realFetch;

    const junk = vi.fn(async () => ({ status: 502, text: async () => "nope" }) as Response);
    await expect(
      squareHttp({ url: "https://sq.example", method: "DELETE", fetchImpl: junk })
    ).resolves.toEqual({ status: 502, body: null });
  });

  it("maps timeouts and transport failures", async () => {
    const timeout = vi.fn(async () => {
      throw Object.assign(new Error("slow"), { name: "TimeoutError" });
    });
    await expect(
      squareHttp({ url: "https://sq.example", method: "GET", fetchImpl: timeout })
    ).rejects.toMatchObject({ code: "upstream_timeout" });

    const aborted = vi.fn(async () => {
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    });
    await expect(
      squareHttp({ url: "https://sq.example", method: "GET", fetchImpl: aborted })
    ).rejects.toMatchObject({ code: "upstream_timeout" });

    const down = vi.fn(async () => {
      throw new Error("econnreset");
    });
    await expect(
      squareHttp({ url: "https://sq.example", method: "GET", fetchImpl: down })
    ).rejects.toMatchObject({ code: "request_failed" });

    const weird = vi.fn(async () => {
      throw "nope";
    });
    await expect(
      squareHttp({ url: "https://sq.example", method: "GET", fetchImpl: weird })
    ).rejects.toMatchObject({ code: "request_failed" });
  });
});

describe("square payloads", () => {
  it("formats money and names", () => {
    expect(squareCurrency(" usd ")).toBe("USD");
    expect(formatSquareMoney(2500, "usd", "en-US")).toBe("$25.00");
    expect(
      customerCreateBody({
        idempotencyKey: "k",
        name: "  Liz   Developer  Extra ",
        email: "a@b.co",
        phone: "+14805550100"
      })
    ).toMatchObject({ given_name: "Liz", family_name: "Developer Extra" });
    expect(
      customerCreateBody({
        idempotencyKey: "k",
        name: "Liz",
        email: "a@b.co",
        phone: "+14805550100"
      })
    ).not.toHaveProperty("family_name");
  });

  it("parses tokens, locations, merchants, catalog, customers, and links", () => {
    expect(parseSquareTokenResponse(null)).toBeNull();
    expect(parseSquareTokenResponse({ access_token: "a" })).toBeNull();
    expect(parseSquareTokenResponse({
      access_token: "a",
      refresh_token: "r",
      merchant_id: "m",
      expires_at: "not-a-date"
    })).toBeNull();
    const tokens = parseSquareTokenResponse({
      access_token: "a",
      refresh_token: "r",
      merchant_id: "m",
      expires_at: "2030-01-01T00:00:00.000Z"
    });
    expect(tokens?.merchantId).toBe("m");

    expect(parseSquareRefreshResponse(null)).toBeNull();
    expect(parseSquareRefreshResponse({ expires_at: "2030-01-01T00:00:00.000Z" })).toBeNull();
    expect(parseSquareRefreshResponse({ access_token: "" })).toBeNull();
    expect(parseSquareRefreshResponse({
      access_token: "a",
      expires_at: "nope"
    })).toBeNull();
    expect(parseSquareRefreshResponse({
      access_token: "a",
      expires_at: "2030-01-01T00:00:00.000Z"
    })?.refreshToken).toBeNull();
    expect(parseSquareRefreshResponse({
      access_token: "a",
      refresh_token: "r2",
      expires_at: "2030-01-01T00:00:00.000Z"
    })?.refreshToken).toBe("r2");

    expect(parseSquareLocations(null)).toEqual([]);
    expect(parseSquareLocations({ locations: "nope" })).toEqual([]);
    expect(parseSquareLocations({
      locations: [null, { id: "" }, { name: "no id" }, { id: "L1" }, { id: "L2", name: "Main", status: "ACTIVE", currency: "CAD" }]
    })).toEqual([
      { id: "L1", name: "L1", status: "", currency: "USD" },
      { id: "L2", name: "Main", status: "ACTIVE", currency: "CAD" }
    ]);
    expect(pickActiveLocation([])).toBeNull();
    expect(pickActiveLocation(parseSquareLocations({ locations: [{ id: "L2", status: "ACTIVE" }] }))?.id).toBe("L2");

    expect(parseMerchantName(null)).toBeNull();
    expect(parseMerchantName({})).toBeNull();
    expect(parseMerchantName({ merchant: null })).toBeNull();
    expect(parseMerchantName({ merchant: { business_name: "  " } })).toBeNull();
    expect(parseMerchantName({ merchant: { business_name: " Scar Fairy " } })).toBe("Scar Fairy");

    expect(parseCatalogVariations(null)).toEqual({ items: [], cursor: null });
    expect(parseCatalogVariations({ cursor: "", objects: "nope" }).cursor).toBeNull();
    expect(parseCatalogVariations({ cursor: "c1", objects: "nope" }).cursor).toBe("c1");
    const catalog = parseCatalogVariations({
      cursor: "next",
      objects: [
        null,
        { item_data: null },
        { item_data: { name: "  ", variations: "nope" } },
        {
          item_data: {
            name: "Facial",
            variations: [
              null,
              { id: "" },
              { id: "V1" },
              { id: "V2", item_variation_data: { name: "Regular", price_money: { amount: 1000.5, currency: "" } } },
              { id: "V3", item_variation_data: { name: " Deluxe ", price_money: { amount: 1500, currency: "USD" } } }
            ]
          }
        }
      ]
    });
    expect(catalog.cursor).toBe("next");
    expect(catalog.items.map((item) => item.name)).toEqual(["Facial", "Facial", "Facial (Deluxe)"]);
    expect(catalog.items[1].priceCents).toBeNull();
    expect(catalog.items[2]).toMatchObject({ priceCents: 1500, currency: "USD" });

    expect(firstCustomerId(null)).toBeNull();
    expect(firstCustomerId({ customers: "nope" })).toBeNull();
    expect(firstCustomerId({ customers: [null] })).toBeNull();
    expect(firstCustomerId({ customers: [{ id: "" }] })).toBeNull();
    expect(firstCustomerId({ customers: [{ id: "C1" }] })).toBe("C1");
    expect(parseCreatedCustomerId(null)).toBeNull();
    expect(parseCreatedCustomerId({ customer: null })).toBeNull();
    expect(parseCreatedCustomerId({ customer: { id: "" } })).toBeNull();
    expect(parseCreatedCustomerId({ customer: { id: "C2" } })).toBe("C2");

    expect(parsePaymentLink(null)).toBeNull();
    expect(parsePaymentLink({ payment_link: null })).toBeNull();
    expect(parsePaymentLink({ payment_link: { id: 1, url: "https://pay" } })).toBeNull();
    expect(parsePaymentLink({ payment_link: { id: "L" } })).toBeNull();
    expect(parsePaymentLink({ payment_link: { id: "L", url: "https://pay", order_id: "" } })?.orderId).toBeNull();
    expect(parsePaymentLink({ payment_link: { id: "L", url: "https://pay", order_id: "O1" } })).toEqual({
      id: "L",
      url: "https://pay",
      orderId: "O1"
    });
  });

  it("builds customer and payment-link bodies", () => {
    expect(customerSearchBody("email_address", "a@b.co").query.filter.email_address.exact).toBe("a@b.co");
    expect(customerCreateBody({
      idempotencyKey: "c1",
      name: "Liz",
      email: "a@b.co",
      phone: "+14805550100"
    })).not.toHaveProperty("family_name");
    expect(customerCreateBody({
      idempotencyKey: "c1",
      name: "Liz Developer",
      email: "a@b.co",
      phone: "+14805550100"
    }).family_name).toBe("Developer");

    const deposit = paymentLinkBody({
      idempotencyKey: "p1",
      locationId: "LOC",
      customerId: null,
      amountCents: 2500,
      currency: "usd",
      title: "Facial",
      kind: "deposit",
      catalogObjectId: null,
      redirectUrl: "https://app.example.com/book/payment/tok",
      referenceId: "pay-1"
    });
    expect(deposit.description).toBe("Deposit for Facial");
    expect((deposit.order as { customer_id?: string }).customer_id).toBeUndefined();
    expect((deposit.order as { line_items: Array<Record<string, unknown>> }).line_items[0].name).toBe(
      "Facial deposit"
    );

    const full = paymentLinkBody({
      idempotencyKey: "p1",
      locationId: "LOC",
      customerId: "C1",
      amountCents: 5000,
      currency: "cad",
      title: "Facial",
      kind: "full",
      catalogObjectId: "V3",
      redirectUrl: "https://app.example.com/r",
      referenceId: "pay-1"
    });
    const line = (full.order as { line_items: Array<Record<string, unknown>> }).line_items[0];
    expect(line.catalog_object_id).toBe("V3");
    expect(line.name).toBeUndefined();
    expect((full.order as { customer_id: string }).customer_id).toBe("C1");
    expect(full.payment_note).toBe("New Coworker booking"); // pragma: allowlist secret
  });

  it("decides what a webhook and a public status page should do", () => {
    expect(parseSquarePaymentEvent(null)).toBeNull();
    expect(parseSquarePaymentEvent({ type: 1, merchant_id: "M" })).toBeNull();
    expect(parseSquarePaymentEvent({ type: "payment.updated", merchant_id: 1 })).toBeNull();
    expect(parseSquarePaymentEvent({ type: "", merchant_id: "M" })).toBeNull();
    expect(parseSquarePaymentEvent({ type: "payment.updated", merchant_id: "M" })).toMatchObject({
      paymentId: null,
      orderId: null
    });
    expect(parseSquarePaymentEvent({
      type: "payment.updated",
      merchant_id: "M",
      data: { object: null }
    })?.paymentId).toBeNull();
    expect(parseSquarePaymentEvent({
      type: "payment.updated",
      merchant_id: "M",
      data: { object: { payment: { id: "P", order_id: "O", reference_id: "R", status: "COMPLETED" } } }
    })).toMatchObject({ paymentId: "P", orderId: "O", referenceId: "R", paymentStatus: "COMPLETED" });
    expect(parseSquarePaymentEvent({
      type: "refund.updated",
      merchant_id: "M",
      data: { object: { refund: { payment_id: "P", status: "COMPLETED" } } }
    })).toMatchObject({ paymentId: "P", refundStatus: "COMPLETED", orderId: null });

    for (const status of ["booked", "refunded", "needs_refund"]) {
      expect(paymentEventAction(status, "COMPLETED")).toBe("ignore");
    }
    expect(paymentEventAction("pending", "COMPLETED")).toBe("fulfill");
    expect(paymentEventAction("fulfilling", "COMPLETED")).toBe("fulfill");
    expect(paymentEventAction("failed", "COMPLETED")).toBe("fulfill");
    expect(paymentEventAction("canceled", "COMPLETED")).toBe("fulfill");
    expect(paymentEventAction("pending", "FAILED")).toBe("fail");
    expect(paymentEventAction("fulfilling", "CANCELED")).toBe("fail");
    expect(paymentEventAction("failed", "FAILED")).toBe("ignore");
    expect(paymentEventAction("pending", "APPROVED")).toBe("ignore");

    const now = Date.parse("2026-01-05T16:00:00.000Z");
    expect(publicPaymentPhase("booked", now, now)).toBe("booked");
    expect(publicPaymentPhase("needs_refund", now, now)).toBe("refunding");
    expect(publicPaymentPhase("refunded", now, now)).toBe("refunding");
    expect(publicPaymentPhase("canceled", now, now)).toBe("canceled");
    expect(publicPaymentPhase("failed", now, now)).toBe("failed");
    expect(publicPaymentPhase("pending", now + 1000, now)).toBe("pending");
    expect(publicPaymentPhase("fulfilling", now - 1, now)).toBe("expired");
    expect(publicPaymentPhase("weird", now, now)).toBe("failed");

    expect(holdIsActive("fulfilling", now - 1, now)).toBe(true);
    expect(holdIsActive("pending", now + 1, now)).toBe(true);
    expect(holdIsActive("pending", now, now)).toBe(false);
    expect(holdIsActive("booked", now + 1, now)).toBe(false);
    expect(isUuid("11111111-1111-4111-8111-111111111111")).toBe(true);
    expect(isUuid("not-a-uuid")).toBe(false);
  });
});
