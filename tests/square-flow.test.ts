/**
 * Checkout, disconnect, fulfill, and webhook decisions.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/db/square-connections", () => ({
  getActiveSquareConnection: vi.fn(),
  getSquareConnection: vi.fn(),
  listSquareConnectionsByMerchant: vi.fn(),
  markSquareNeedsReauth: vi.fn(),
  deleteSquareConnection: vi.fn()
}));
vi.mock("@/lib/db/square-payments", () => ({
  insertSquarePayment: vi.fn(),
  saveSquareCheckoutLink: vi.fn(),
  setSquarePaymentStatus: vi.fn(),
  listOpenSquarePaymentLinks: vi.fn(),
  cancelOpenSquarePayments: vi.fn(),
  claimSquarePaymentFulfillment: vi.fn(),
  parseSquareBookingIntent: vi.fn(),
  findSquarePaymentForWebhook: vi.fn()
}));
vi.mock("@/lib/db/square-payment-ledger", () => ({
  upsertSquarePayments: vi.fn(async () => 1),
  listSquarePaymentOwnerBusinessIds: vi.fn(async () => [])
}));
vi.mock("@/lib/square/api", () => ({
  getSquarePayment: vi.fn(),
  upsertSquareCustomer: vi.fn(),
  createSquarePaymentLink: vi.fn(),
  deleteSquarePaymentLink: vi.fn(),
  refundSquarePayment: vi.fn()
}));
vi.mock("@/lib/square/oauth", () => ({
  revokeSquareToken: vi.fn()
}));
vi.mock("@/lib/booking-page/service", () => ({
  submitPaidSquareBooking: vi.fn()
}));

import { logger } from "@/lib/logger";
import * as squareConfig from "@/lib/square/config";
import {
  deleteSquareConnection,
  getActiveSquareConnection,
  getSquareConnection,
  listSquareConnectionsByMerchant,
  markSquareNeedsReauth
} from "@/lib/db/square-connections";
import {
  cancelOpenSquarePayments,
  claimSquarePaymentFulfillment,
  findSquarePaymentForWebhook,
  insertSquarePayment,
  listOpenSquarePaymentLinks,
  parseSquareBookingIntent,
  saveSquareCheckoutLink,
  setSquarePaymentStatus
} from "@/lib/db/square-payments";
import {
  createSquarePaymentLink,
  deleteSquarePaymentLink,
  refundSquarePayment,
  upsertSquareCustomer
} from "@/lib/square/api";
import { revokeSquareToken } from "@/lib/square/oauth";
import { submitPaidSquareBooking } from "@/lib/booking-page/service";
import { SquareOAuthError } from "@/lib/square/errors";
import { beginSquareBookingCheckout, squareCanCollect } from "@/lib/square/checkout";
import { disconnectSquare, revokeSquareMerchant } from "@/lib/square/disconnect";
import { fulfillSquarePayment } from "@/lib/square/fulfill";
import { processSquareWebhook } from "@/lib/square/webhook";

const BIZ = "11111111-1111-4111-8111-111111111111";

const conn = {
  business_id: BIZ,
  merchant_id: "M1",
  accessToken: "at",
  refreshToken: "rt",
  locationId: "LOC",
  environment: "production" as const,
  is_active: true,
  needs_reauth: false
};

function row(over: Record<string, unknown> = {}) {
  return {
    id: "pay-1",
    business_id: BIZ,
    resume_token: "resume",
    amount_cents: 5000,
    currency: "USD",
    status: "pending",
    checkout_url: null as string | null,
    expires_at: "2099-01-01T00:00:00.000Z",
    intent: { token: "t" },
    ...over
  };
}

const input = {
  businessId: BIZ,
  meetingTypeId: null,
  kind: "full" as const,
  amountCents: 5000 as number | null,
  currency: "usd",
  title: "Facial",
  catalogObjectId: null,
  startAt: "2026-01-05T16:00:00.000Z",
  startLocal: "9:00 AM",
  name: "Liz",
  email: "liz@example.com",
  phone: "+14805550100",
  intent: {
    token: "t",
    startIso: "2026-01-05T16:00:00.000Z",
    durationMinutes: 30,
    name: "Liz",
    phone: "+14805550100",
    email: "liz@example.com"
  }
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(claimSquarePaymentFulfillment).mockReset();
  vi.mocked(parseSquareBookingIntent).mockReset();
  vi.mocked(submitPaidSquareBooking).mockReset();
  vi.mocked(findSquarePaymentForWebhook).mockReset();
  vi.mocked(setSquarePaymentStatus).mockReset();
  vi.stubEnv("SQUARE_APPLICATION_ID", "sq0idp-app");
  vi.stubEnv("SQUARE_APPLICATION_SECRET", "secret");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
  vi.mocked(getActiveSquareConnection).mockResolvedValue(conn as never);
  vi.mocked(getSquareConnection).mockResolvedValue(conn as never);
  vi.mocked(listSquareConnectionsByMerchant).mockResolvedValue([]);
  vi.mocked(listOpenSquarePaymentLinks).mockResolvedValue([]);
  vi.mocked(cancelOpenSquarePayments).mockResolvedValue(undefined);
  vi.mocked(setSquarePaymentStatus).mockResolvedValue(undefined);
  vi.mocked(upsertSquareCustomer).mockResolvedValue("C1");
  vi.mocked(createSquarePaymentLink).mockResolvedValue({
    id: "L",
    url: "https://pay.example/L",
    orderId: "O"
  });
  vi.mocked(insertSquarePayment).mockResolvedValue({ row: row() as never, reused: false });
});

describe("square checkout", () => {
  it("collects only with an active location", async () => {
    vi.mocked(getActiveSquareConnection).mockResolvedValueOnce(null);
    await expect(squareCanCollect(BIZ)).resolves.toBe(false);
    vi.mocked(getActiveSquareConnection).mockResolvedValueOnce({ ...conn, locationId: "" } as never);
    await expect(squareCanCollect(BIZ)).resolves.toBe(false);
    await expect(squareCanCollect(BIZ)).resolves.toBe(true);
  });

  it("refuses a checkout that cannot charge", async () => {
    vi.mocked(getActiveSquareConnection).mockResolvedValueOnce(null);
    await expect(beginSquareBookingCheckout(input)).resolves.toEqual({
      ok: false,
      detail: "payment_required"
    });
    vi.mocked(getActiveSquareConnection).mockResolvedValue({ ...conn, locationId: "" } as never);
    await expect(beginSquareBookingCheckout(input)).resolves.toEqual({
      ok: false,
      detail: "payment_required"
    });
    vi.mocked(getActiveSquareConnection).mockResolvedValue(conn as never);
    for (const amountCents of [null, 10, 49, 50.5, 5_000_001]) {
      await expect(beginSquareBookingCheckout({ ...input, amountCents })).resolves.toEqual({
        ok: false,
        detail: "payment_required"
      });
    }
    expect(insertSquarePayment).not.toHaveBeenCalled();
  });

  it("fails closed when the platform application is not configured", async () => {
    vi.stubEnv("SQUARE_APPLICATION_ID", "");
    await expect(beginSquareBookingCheckout(input)).resolves.toEqual({ ok: false, detail: "booking_failed" });
    expect(insertSquarePayment).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();

    const spy = vi.spyOn(squareConfig, "getSquareAppConfig").mockImplementation(() => {
      throw "missing";
    });
    await expect(beginSquareBookingCheckout(input)).resolves.toEqual({ ok: false, detail: "booking_failed" });
    spy.mockRestore();
  });

  it("reuses an unexpired link and creates one otherwise", async () => {
    vi.mocked(insertSquarePayment).mockResolvedValueOnce({
      row: row({ checkout_url: "https://pay.example/old", expires_at: "2099-01-01T00:00:00.000Z" }) as never,
      reused: true
    });
    await expect(beginSquareBookingCheckout(input)).resolves.toEqual({
      ok: true,
      checkoutUrl: "https://pay.example/old"
    });
    expect(createSquarePaymentLink).not.toHaveBeenCalled();

    vi.mocked(insertSquarePayment).mockResolvedValueOnce({
      row: row({ checkout_url: null, expires_at: "2099-01-01T00:00:00.000Z" }) as never,
      reused: false
    });
    await expect(beginSquareBookingCheckout(input)).resolves.toEqual({
      ok: true,
      checkoutUrl: "https://pay.example/L"
    });
    expect(createSquarePaymentLink).toHaveBeenCalledWith(
      conn,
      expect.objectContaining({
        redirectUrl: "https://app.example.com/book/payment/resume",
        customerId: "C1",
        referenceId: "pay-1"
      })
    );
    expect(saveSquareCheckoutLink).toHaveBeenCalled();

    vi.mocked(insertSquarePayment).mockResolvedValueOnce({
      row: row({
        checkout_url: "https://pay.example/stale",
        expires_at: "2000-01-01T00:00:00.000Z",
        status: "pending"
      }) as never,
      reused: true
    });
    await expect(beginSquareBookingCheckout(input)).resolves.toEqual({
      ok: false,
      detail: "booking_failed"
    });
    expect(createSquarePaymentLink).toHaveBeenCalledTimes(1);
  });

  it("marks the row failed when the link cannot be created", async () => {
    vi.mocked(upsertSquareCustomer).mockRejectedValueOnce(
      new SquareOAuthError("request_failed", "square down")
    );
    await expect(beginSquareBookingCheckout(input)).resolves.toEqual({ ok: false, detail: "booking_failed" });

    vi.mocked(upsertSquareCustomer).mockRejectedValueOnce(new Error("plain"));
    await expect(beginSquareBookingCheckout(input)).resolves.toEqual({ ok: false, detail: "booking_failed" });

    vi.mocked(upsertSquareCustomer).mockRejectedValueOnce("weird");
    vi.mocked(setSquarePaymentStatus).mockRejectedValueOnce("nope");
    await expect(beginSquareBookingCheckout(input)).resolves.toEqual({ ok: false, detail: "booking_failed" });

    vi.mocked(upsertSquareCustomer).mockRejectedValueOnce(new Error("again"));
    vi.mocked(setSquarePaymentStatus).mockRejectedValueOnce(new Error("mark"));
    await expect(beginSquareBookingCheckout(input)).resolves.toEqual({ ok: false, detail: "booking_failed" });
    expect(setSquarePaymentStatus).toHaveBeenCalledWith("pay-1", "failed");
  });
});

describe("square disconnect", () => {
  it("cancels open checkouts and revokes when a token is still present", async () => {
    vi.mocked(listOpenSquarePaymentLinks).mockResolvedValue([
      { id: "1", linkId: "L1" },
      { id: "2", linkId: "L2" }
    ]);
    vi.mocked(deleteSquarePaymentLink)
      .mockRejectedValueOnce(new Error("one"))
      .mockRejectedValueOnce("two");
    await disconnectSquare(BIZ);
    expect(cancelOpenSquarePayments).toHaveBeenCalledWith(BIZ);
    expect(revokeSquareToken).toHaveBeenCalledWith("at");
    expect(deleteSquareConnection).toHaveBeenCalledWith(BIZ);
  });

  it("skips link deletion and revoke when there is nothing to revoke", async () => {
    vi.mocked(getSquareConnection).mockResolvedValue(null);
    await disconnectSquare(BIZ);
    expect(deleteSquarePaymentLink).not.toHaveBeenCalled();
    expect(revokeSquareToken).not.toHaveBeenCalled();
    expect(deleteSquareConnection).toHaveBeenCalled();

    vi.mocked(getSquareConnection).mockResolvedValue({ ...conn, accessToken: "" } as never);
    await disconnectSquare(BIZ);
    expect(revokeSquareToken).not.toHaveBeenCalled();
    expect(listSquareConnectionsByMerchant).not.toHaveBeenCalled();
  });

  it("does not revoke while another business still uses that Square merchant", async () => {
    vi.mocked(listSquareConnectionsByMerchant).mockResolvedValue([
      { business_id: BIZ },
      { business_id: "22222222-2222-4222-8222-222222222222" }
    ] as never);
    await disconnectSquare(BIZ);
    expect(revokeSquareToken).not.toHaveBeenCalled();
    expect(cancelOpenSquarePayments).toHaveBeenCalledWith(BIZ);
    expect(deleteSquareConnection).toHaveBeenCalledWith(BIZ);
    expect(markSquareNeedsReauth).not.toHaveBeenCalled();

    vi.mocked(listSquareConnectionsByMerchant).mockRejectedValueOnce(new Error("list"));
    await disconnectSquare(BIZ);
    expect(revokeSquareToken).not.toHaveBeenCalled();

    vi.mocked(listSquareConnectionsByMerchant).mockRejectedValueOnce("list");
    await disconnectSquare(BIZ);
    expect(revokeSquareToken).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });

  it("marks every business on a revoked merchant, even if a cancel throws", async () => {
    vi.mocked(listSquareConnectionsByMerchant).mockResolvedValue([]);
    await expect(revokeSquareMerchant("M1")).resolves.toBe(0);

    vi.mocked(listSquareConnectionsByMerchant).mockResolvedValue([
      { business_id: BIZ },
      { business_id: "22222222-2222-4222-8222-222222222222" }
    ] as never);
    vi.mocked(getSquareConnection)
      .mockRejectedValueOnce(new Error("cancel"))
      .mockRejectedValueOnce("boom");
    await expect(revokeSquareMerchant("M1")).resolves.toBe(2);
    expect(markSquareNeedsReauth).toHaveBeenCalledTimes(2);
  });
});

describe("square fulfill", () => {
  const intent = input.intent;

  it("ignores claims that are not ours to finish", async () => {
    vi.mocked(claimSquarePaymentFulfillment).mockResolvedValueOnce({ decision: "already", row: row() as never });
    await expect(fulfillSquarePayment(row() as never, "P")).resolves.toEqual({ kind: "already" });
    vi.mocked(claimSquarePaymentFulfillment).mockResolvedValueOnce({ decision: "wait", row: row() as never });
    await expect(fulfillSquarePayment(row() as never, "P")).resolves.toEqual({ kind: "wait" });
    vi.mocked(claimSquarePaymentFulfillment).mockResolvedValueOnce({ decision: "ignore", row: null });
    await expect(fulfillSquarePayment(row() as never, "P")).resolves.toEqual({ kind: "ignored" });
    vi.mocked(claimSquarePaymentFulfillment).mockResolvedValueOnce({ decision: "claim", row: null });
    await expect(fulfillSquarePayment(row() as never, null)).resolves.toEqual({ kind: "ignored" });
  });

  it("books, retries, or refunds", async () => {
    vi.mocked(claimSquarePaymentFulfillment).mockResolvedValue({
      decision: "claim",
      row: row() as never
    });
    vi.mocked(parseSquareBookingIntent).mockReturnValueOnce(null);
    await expect(fulfillSquarePayment(row() as never, "P")).resolves.toEqual({ kind: "ignored" });
    expect(setSquarePaymentStatus).toHaveBeenCalledWith("pay-1", "failed", { squarePaymentId: "P" });

    vi.mocked(parseSquareBookingIntent).mockReturnValue(intent);
    vi.mocked(submitPaidSquareBooking).mockRejectedValueOnce(new Error("write"));
    await expect(fulfillSquarePayment(row() as never, "P")).resolves.toEqual({ kind: "retry" });
    vi.mocked(submitPaidSquareBooking).mockRejectedValueOnce("weird");
    await expect(fulfillSquarePayment(row() as never, "P")).resolves.toEqual({ kind: "retry" });
    expect(setSquarePaymentStatus).toHaveBeenCalledWith("pay-1", "pending", { squarePaymentId: "P" });

    vi.mocked(submitPaidSquareBooking).mockResolvedValueOnce({
      ok: true,
      paymentPending: false,
      manageLink: "/book/manage/t",
      startIso: "s",
      endIso: "e",
      startLocal: null,
      videoJoinUrl: null
    });
    await expect(fulfillSquarePayment(row() as never, "P")).resolves.toEqual({ kind: "booked" });
    expect(setSquarePaymentStatus).toHaveBeenCalledWith(
      "pay-1",
      "booked",
      expect.objectContaining({ manageLink: "/book/manage/t", squarePaymentId: "P" })
    );

    vi.mocked(submitPaidSquareBooking).mockResolvedValueOnce({
      ok: true,
      paymentPending: true,
      manageLink: null,
      startIso: "s",
      endIso: "e",
      startLocal: null,
      videoJoinUrl: null,
      checkoutUrl: "https://pay"
    });
    await expect(fulfillSquarePayment(row() as never, "P")).resolves.toEqual({ kind: "retry" });

    vi.mocked(submitPaidSquareBooking).mockResolvedValueOnce({ ok: false, detail: "slot_taken" });
    vi.mocked(getActiveSquareConnection).mockResolvedValueOnce(null);
    await expect(fulfillSquarePayment(row() as never, "P")).resolves.toEqual({ kind: "refunded" });
    expect(setSquarePaymentStatus).toHaveBeenCalledWith("pay-1", "needs_refund", { squarePaymentId: "P" });

    vi.mocked(submitPaidSquareBooking).mockResolvedValueOnce({ ok: false, detail: "already_booked" });
    vi.mocked(refundSquarePayment).mockResolvedValueOnce(undefined);
    await expect(fulfillSquarePayment(row() as never, "P")).resolves.toEqual({ kind: "refunded" });
    expect(setSquarePaymentStatus).toHaveBeenCalledWith("pay-1", "refunded", { squarePaymentId: "P" });

    for (const failure of [new SquareOAuthError("request_failed", "no"), new Error("no"), "no"]) {
      vi.mocked(submitPaidSquareBooking).mockResolvedValueOnce({ ok: false, detail: "slot_taken" });
      vi.mocked(refundSquarePayment).mockRejectedValueOnce(failure);
      await expect(fulfillSquarePayment(row() as never, "P")).resolves.toEqual({ kind: "refunded" });
    }
    expect(setSquarePaymentStatus).toHaveBeenCalledWith("pay-1", "needs_refund", { squarePaymentId: "P" });

    vi.mocked(submitPaidSquareBooking).mockResolvedValueOnce({ ok: false, detail: "slot_taken" });
    await expect(fulfillSquarePayment(row() as never, null)).resolves.toEqual({ kind: "refunded" });
    expect(setSquarePaymentStatus).toHaveBeenCalledWith("pay-1", "needs_refund");

    vi.mocked(submitPaidSquareBooking).mockResolvedValueOnce({ ok: false, detail: "booking_failed" });
    await expect(fulfillSquarePayment(row() as never, "P")).resolves.toEqual({ kind: "retry" });
  });
});

describe("square webhook", () => {
  it("routes payment, refund, and revoke events", async () => {
    await expect(processSquareWebhook(null)).resolves.toBe("ok");
    await expect(processSquareWebhook({ type: "customer.created", merchant_id: "M" })).resolves.toBe("ok");

    vi.mocked(listSquareConnectionsByMerchant).mockResolvedValue([]);
    await expect(
      processSquareWebhook({ type: "oauth.authorization.revoked", merchant_id: "M" })
    ).resolves.toBe("ok");
    expect(listSquareConnectionsByMerchant).toHaveBeenCalledWith("M");

    await expect(
      processSquareWebhook({ type: "refund.updated", merchant_id: "M", data: { object: {} } })
    ).resolves.toBe("ok");

    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(null);
    await expect(
      processSquareWebhook({
        type: "refund.updated",
        merchant_id: "M",
        data: { object: { refund: { payment_id: "P", status: "COMPLETED" } } }
      })
    ).resolves.toBe("ok");

    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(row({ status: "refunded" }) as never);
    await processSquareWebhook({
      type: "refund.updated",
      merchant_id: "M",
      data: { object: { refund: { payment_id: "P", status: "COMPLETED" } } }
    });
    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(row({ status: "canceled" }) as never);
    await processSquareWebhook({
      type: "refund.updated",
      merchant_id: "M",
      data: { object: { refund: { payment_id: "P", status: "COMPLETED" } } }
    });
    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(row({ status: "needs_refund" }) as never);
    await processSquareWebhook({
      type: "refund.updated",
      merchant_id: "M",
      data: { object: { refund: { payment_id: "P", status: "COMPLETED" } } }
    });
    expect(setSquarePaymentStatus).toHaveBeenCalledWith("pay-1", "refunded", { squarePaymentId: "P" });

    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(null);
    await expect(
      processSquareWebhook({
        type: "payment.created",
        merchant_id: "M",
        data: { object: { payment: { id: "P", status: "COMPLETED" } } }
      })
    ).resolves.toBe("ok");

    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(row({ status: "booked" }) as never);
    await expect(
      processSquareWebhook({
        type: "payment.updated",
        merchant_id: "M",
        data: { object: { payment: { status: "COMPLETED" } } }
      })
    ).resolves.toBe("ok");

    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(row({ status: "canceled" }) as never);
    vi.mocked(claimSquarePaymentFulfillment).mockResolvedValueOnce({
      decision: "claim",
      row: row({ status: "fulfilling" }) as never
    });
    vi.mocked(parseSquareBookingIntent).mockReturnValue(input.intent);
    vi.mocked(submitPaidSquareBooking).mockResolvedValueOnce({ ok: false, detail: "slot_taken" });
    vi.mocked(getActiveSquareConnection).mockResolvedValueOnce(null);
    await expect(
      processSquareWebhook({
        type: "payment.updated",
        merchant_id: "M",
        data: { object: { payment: { id: "P", status: "COMPLETED" } } }
      })
    ).resolves.toBe("ok");
    expect(setSquarePaymentStatus).toHaveBeenCalledWith("pay-1", "needs_refund", { squarePaymentId: "P" });

    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(row() as never);
    await expect(
      processSquareWebhook({
        type: "payment.updated",
        merchant_id: "M",
        data: { object: { payment: { id: "P" } } }
      })
    ).resolves.toBe("ok");

    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(row() as never);
    await expect(
      processSquareWebhook({
        type: "payment.updated",
        merchant_id: "M",
        data: { object: { payment: { id: "P", status: "FAILED" } } }
      })
    ).resolves.toBe("ok");
    expect(setSquarePaymentStatus).toHaveBeenCalledWith("pay-1", "failed", { squarePaymentId: "P" });

    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(row() as never);
    await processSquareWebhook({
      type: "payment.updated",
      merchant_id: "M",
      data: { object: { payment: { status: "FAILED" } } }
    });
    expect(setSquarePaymentStatus).toHaveBeenCalledWith("pay-1", "failed", {});

    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(row() as never);
    vi.mocked(claimSquarePaymentFulfillment).mockResolvedValueOnce({ decision: "claim", row: row() as never });
    vi.mocked(parseSquareBookingIntent).mockReturnValue(input.intent);
    vi.mocked(submitPaidSquareBooking).mockRejectedValueOnce(new Error("later"));
    await expect(
      processSquareWebhook({
        type: "payment.updated",
        merchant_id: "M",
        data: { object: { payment: { id: "P", status: "COMPLETED", reference_id: "pay-1" } } }
      })
    ).resolves.toBe("retry");

    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(row() as never);
    vi.mocked(claimSquarePaymentFulfillment).mockResolvedValueOnce({ decision: "already", row: row() as never });
    await expect(
      processSquareWebhook({
        type: "payment.updated",
        merchant_id: "M",
        data: { object: { payment: { id: "P", status: "COMPLETED" } } }
      })
    ).resolves.toBe("ok");
  });
});
