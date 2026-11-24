/**
 * Square REST calls: token refresh, locations, catalog, customers, links, refunds.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/square-connections", () => ({
  updateSquareTokens: vi.fn(async () => undefined),
  markSquareNeedsReauth: vi.fn(async () => undefined)
}));

import { markSquareNeedsReauth, updateSquareTokens } from "@/lib/db/square-connections";
import type { SquareConnectionRow } from "@/lib/db/square-connections";
import {
  createSquarePaymentLink,
  deleteSquarePaymentLink,
  listSquareCatalog,
  loadSquareAccount,
  refundSquarePayment,
  upsertSquareCustomer
} from "@/lib/square/api";
import { SquareOAuthError } from "@/lib/square/errors";

const BIZ = "11111111-1111-4111-8111-111111111111";

function conn(over: Partial<SquareConnectionRow> = {}): SquareConnectionRow {
  return {
    id: "sq-1",
    business_id: BIZ,
    merchant_id: "M1",
    merchant_name: "Scar Fairy",
    location_name: "Main",
    currency: "USD",
    accessToken: "at",
    refreshToken: "rt",
    token_expires_at: "2030-01-01T00:00:00.000Z",
    scopes: null,
    environment: "production",
    is_active: true,
    needs_reauth: false,
    locationId: "LOC",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...over
  };
}

function jsonResponse(status: number, body: unknown): Response {
  const text = body === undefined ? "" : JSON.stringify(body);
  return { status, text: async () => text } as Response;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("SQUARE_APPLICATION_ID", "sq0idp-app");
  vi.stubEnv("SQUARE_APPLICATION_SECRET", "secret");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
});

describe("loadSquareAccount", () => {
  it("uses the active location and prefers the merchant name", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(200, {
          locations: [
            { id: "OLD", status: "INACTIVE", name: "Old" },
            { id: "LOC", status: "ACTIVE", name: "Studio", currency: "USD" }
          ]
        })
      )
      .mockResolvedValueOnce(jsonResponse(200, { merchant: { business_name: "Scar Fairy" } }));
    await expect(loadSquareAccount("at", "sandbox", "M 1", fetchImpl)).resolves.toEqual({
      location: { id: "LOC", name: "Studio", status: "ACTIVE", currency: "USD" },
      merchantName: "Scar Fairy"
    });
    expect(String(fetchImpl.mock.calls[1][0])).toContain("/v2/merchants/M%201");
  });

  it("keeps the location name when the merchant read fails or is blank", async () => {
    const blank = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { locations: [{ id: "LOC", status: "ACTIVE", name: "Studio" }] }))
      .mockResolvedValueOnce(jsonResponse(200, { merchant: { business_name: " " } }));
    await expect(loadSquareAccount("at", "production", "M1", blank)).resolves.toMatchObject({
      merchantName: "Studio"
    });

    const down = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { locations: [{ id: "LOC", status: "ACTIVE", name: "Studio" }] }))
      .mockRejectedValueOnce(new Error("down"));
    await expect(loadSquareAccount("at", "production", "M1", down)).resolves.toMatchObject({
      merchantName: "Studio"
    });
  });

  it("refuses a merchant with no active location", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, { locations: [{ id: "L", status: "INACTIVE" }] }));
    await expect(loadSquareAccount("at", "production", "M1", fetchImpl)).rejects.toMatchObject({
      code: "no_location"
    });
    const empty = vi.fn(async () => jsonResponse(500, { message: "down" }));
    await expect(loadSquareAccount("at", "production", "M1", empty)).rejects.toBeInstanceOf(SquareOAuthError);
  });
});

describe("authorized Square calls", () => {
  it("lists up to three catalog pages and refreshes a token that is due", async () => {
    const due = conn({ token_expires_at: null });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(200, { access_token: "new", expires_at: "2030-01-01T00:00:00.000Z" })
      )
      .mockResolvedValueOnce(jsonResponse(200, { objects: [], cursor: "c1" }))
      .mockResolvedValueOnce(jsonResponse(200, { objects: [], cursor: "c2" }))
      .mockResolvedValueOnce(jsonResponse(200, { objects: [], cursor: "c3" }));
    const items = await listSquareCatalog(due, fetchImpl);
    expect(items).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(updateSquareTokens).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ accessToken: "new", refreshToken: "rt" })
    );
  });

  it("stops when a page has no cursor and refreshes an unparseable expiry", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(200, { access_token: "new", refresh_token: "rt2", expires_at: "2030-01-01T00:00:00.000Z" })
      )
      .mockResolvedValueOnce(jsonResponse(200, { objects: [] }));
    await listSquareCatalog(conn({ token_expires_at: "not-a-date" }), fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("refreshes inside the skew window and after a 401", async () => {
    const soon = new Date(Date.now() + 10_000).toISOString();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(200, { access_token: "new", expires_at: "2030-01-01T00:00:00.000Z" })
      )
      .mockResolvedValueOnce(jsonResponse(401, {}))
      .mockResolvedValueOnce(
        jsonResponse(200, { access_token: "newer", expires_at: "2030-01-01T00:00:00.000Z" })
      )
      .mockResolvedValueOnce(jsonResponse(200, { objects: [] }));
    await listSquareCatalog(conn({ token_expires_at: soon }), fetchImpl);
    expect(updateSquareTokens).toHaveBeenCalledTimes(2);
  });

  it("marks the row when a refresh is rejected and surfaces other failures", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(401, { error: "invalid_grant" }));
    await expect(listSquareCatalog(conn({ token_expires_at: null }), fetchImpl)).rejects.toMatchObject({
      code: "invalid_grant"
    });
    expect(markSquareNeedsReauth).toHaveBeenCalledWith(BIZ);

    vi.mocked(markSquareNeedsReauth).mockClear();
    const failed = vi.fn(async () => jsonResponse(500, {}));
    await expect(listSquareCatalog(conn(), failed)).rejects.toMatchObject({ code: "request_failed" });
    expect(markSquareNeedsReauth).not.toHaveBeenCalled();

    vi.mocked(updateSquareTokens).mockRejectedValueOnce(new Error("db down"));
    const refresh = vi.fn(async () =>
      jsonResponse(200, { access_token: "new", expires_at: "2030-01-01T00:00:00.000Z" })
    );
    await expect(listSquareCatalog(conn({ token_expires_at: null }), refresh)).rejects.toThrow("db down");
    expect(markSquareNeedsReauth).not.toHaveBeenCalled();
  });

  it("does not mark the row when a refresh is rejected for a bad platform credential", async () => {
    const liveBody = vi.fn(async () =>
      jsonResponse(401, { message: "Not Authorized", type: "service.not_authorized" })
    );
    await expect(listSquareCatalog(conn({ token_expires_at: null }), liveBody)).rejects.toMatchObject({
      code: "invalid_client"
    });
    expect(markSquareNeedsReauth).not.toHaveBeenCalled();

    vi.mocked(markSquareNeedsReauth).mockClear();
    const errorsBody = vi.fn(async () =>
      jsonResponse(401, { errors: [{ code: "UNAUTHORIZED" }] })
    );
    await expect(listSquareCatalog(conn({ token_expires_at: null }), errorsBody)).rejects.toMatchObject({
      code: "invalid_client"
    });
    expect(markSquareNeedsReauth).not.toHaveBeenCalled();
  });

  it("retries once after a 401 on a fresh token and gives up on the second 401", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(401, {}))
      .mockResolvedValueOnce(
        jsonResponse(200, { access_token: "new", expires_at: "2030-01-01T00:00:00.000Z" })
      )
      .mockResolvedValueOnce(jsonResponse(401, {}));
    await expect(deleteSquarePaymentLink(conn(), "link-1", fetchImpl)).rejects.toMatchObject({
      code: "invalid_grant"
    });
  });

  it("finds a customer by email, then phone, then creates one", async () => {
    const byEmail = vi.fn(async () => jsonResponse(200, { customers: [{ id: "C1" }] }));
    await expect(
      upsertSquareCustomer(conn(), { name: "Liz", email: "a@b.co", phone: "", idempotencyKey: "c" }, byEmail)
    ).resolves.toBe("C1");
    expect(byEmail).toHaveBeenCalledTimes(1);

    const byPhone = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { customers: [] }))
      .mockResolvedValueOnce(jsonResponse(200, { customers: [{ id: "C2" }] }));
    await expect(
      upsertSquareCustomer(
        conn(),
        { name: "Liz", email: "a@b.co", phone: "+14805550100", idempotencyKey: "c" },
        byPhone
      )
    ).resolves.toBe("C2");

    const created = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, {}))
      .mockResolvedValueOnce(jsonResponse(200, { customer: {} }));
    await expect(
      upsertSquareCustomer(conn(), { name: "Liz", email: "a@b.co", phone: "", idempotencyKey: "c" }, created)
    ).resolves.toBeNull();

    const createdAfterPhone = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { customers: [] }))
      .mockResolvedValueOnce(jsonResponse(200, { customers: [{ id: "" }] }))
      .mockResolvedValueOnce(jsonResponse(200, { customer: { id: "C3" } }));
    await expect(
      upsertSquareCustomer(
        conn(),
        { name: "Liz", email: "a@b.co", phone: "+14805550100", idempotencyKey: "c" },
        createdAfterPhone
      )
    ).resolves.toBe("C3");
  });

  it("creates a payment link, deletes one, and refunds", async () => {
    await expect(
      createSquarePaymentLink(conn({ locationId: "" }), {
        idempotencyKey: "p",
        amountCents: 5000,
        currency: "usd",
        title: "Facial",
        kind: "full",
        catalogObjectId: null,
        redirectUrl: "https://app.example.com/r",
        referenceId: "pay-1",
        customerId: null
      })
    ).rejects.toMatchObject({ code: "no_location" });

    const missing = vi.fn(async () => jsonResponse(200, {}));
    await expect(
      createSquarePaymentLink(
        conn(),
        {
          idempotencyKey: "p",
          amountCents: 5000,
          currency: "usd",
          title: "Facial",
          kind: "deposit",
          catalogObjectId: "V1",
          redirectUrl: "https://app.example.com/r",
          referenceId: "pay-1",
          customerId: "C1"
        },
        missing
      )
    ).rejects.toMatchObject({ code: "request_failed" });

    const ok = vi.fn(async () =>
      jsonResponse(200, { payment_link: { id: "L", url: "https://pay", order_id: "O" } })
    );
    await expect(
      createSquarePaymentLink(
        conn(),
        {
          idempotencyKey: "p",
          amountCents: 5000,
          currency: "usd",
          title: "Facial",
          kind: "full",
          catalogObjectId: null,
          redirectUrl: "https://app.example.com/r",
          referenceId: "pay-1",
          customerId: null
        },
        ok
      )
    ).resolves.toEqual({ id: "L", url: "https://pay", orderId: "O" });

    const refundFetch = vi.fn(async () => jsonResponse(200, {}));
    await refundSquarePayment(
      conn(),
      { paymentId: "P", amountCents: 5000, currency: "usd", idempotencyKey: "r-1" },
      refundFetch
    );
    const refundCall = refundFetch.mock.calls[0] as unknown as [string, { body?: string }];
    const refundBody = JSON.parse(String(refundCall[1].body));
    expect(refundBody.amount_money.currency).toBe("USD");
    expect(refundBody.reason).toContain("taken before payment finished");
  });
});
