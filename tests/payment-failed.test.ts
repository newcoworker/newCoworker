import { describe, expect, it, vi } from "vitest";
import {
  canceledMirrorPatch,
  decidePaymentFailureAction,
  formatPaymentCardLine,
  formatPaymentFailureDetail,
  formatRetryInstant,
  invoicePaymentFailureDetails,
  loadPaymentFailureSnapshot,
  stampPaymentFailedCancel,
  subscriptionStatusRequiresPaymentFailureCancel,
  type InvoicePaymentFailureDetails
} from "@/lib/billing/payment-failed";
import { logger } from "@/lib/logger";
import { GRACE_WINDOW_MS } from "@/lib/billing/lifecycle";

const NOW = new Date("2026-09-17T01:04:48.000Z");

describe("invoicePaymentFailureDetails", () => {
  it("reads last4, brand, and decline from an expanded charge", () => {
    const details = invoicePaymentFailureDetails({
      id: "in_1UGSoIFv205jOP2fQZJohEsm",
      amount_due: 18900,
      currency: "usd",
      charge: {
        payment_method_details: { card: { brand: "amex", last4: "3042" } },
        failure_code: "card_declined",
        failure_message: "Your card was declined.",
        outcome: { reason: "do_not_honor" }
      }
    });
    expect(details).toEqual({
      invoiceId: "in_1UGSoIFv205jOP2fQZJohEsm",
      amountCents: 18900,
      currency: "usd",
      cardBrand: "amex",
      cardLast4: "3042",
      declineCode: "do_not_honor",
      failureCode: "card_declined",
      failureMessage: "Your card was declined.",
      cardExpMonth: null,
      cardExpYear: null,
      adviceCode: null,
      attemptCount: null,
      nextPaymentAttemptUnix: null,
      invoiceStatus: null
    });
  });

  it("reads last_payment_error off a payments[].payment.payment_intent", () => {
    const details = invoicePaymentFailureDetails({
      id: "in_pi",
      amount_remaining: 9900,
      payments: {
        data: [
          {
            payment: {
              payment_intent: {
                last_payment_error: {
                  code: "card_declined",
                  decline_code: "insufficient_funds",
                  message: "Insufficient funds."
                }
              }
            }
          }
        ]
      }
    });
    expect(details.amountCents).toBe(9900);
    expect(details.declineCode).toBe("insufficient_funds");
    expect(details.failureCode).toBe("card_declined");
    expect(details.failureMessage).toBe("Insufficient funds.");
  });

  it("falls back to last_finalization_error when nothing else is expanded", () => {
    const details = invoicePaymentFailureDetails({
      id: "in_fin",
      last_finalization_error: { code: "card_declined", message: "Declined." }
    });
    expect(details.failureCode).toBe("card_declined");
    expect(details.failureMessage).toBe("Declined.");
    expect(details.cardLast4).toBeNull();
  });

  it("returns empty invoice id when the payload has none", () => {
    expect(invoicePaymentFailureDetails({}).invoiceId).toBe("");
  });

  it("reads last_payment_error off a top-level payments[].payment_intent", () => {
    const details = invoicePaymentFailureDetails({
      id: "in_top",
      payments: {
        data: [
          { ignored: true },
          {
            payment_intent: {
              last_payment_error: {
                code: "card_declined",
                decline_code: "stolen_card",
                message: "Stolen card."
              }
            }
          }
        ]
      }
    });
    expect(details.declineCode).toBe("stolen_card");
    expect(details.failureMessage).toBe("Stolen card.");
  });

  it("ignores a string charge and empty payment rows", () => {
    const details = invoicePaymentFailureDetails({
      id: "in_thin",
      charge: "ch_abc",
      payments: { data: ["nope", null, { payment: { payment_intent: {} } }] }
    });
    expect(details.cardLast4).toBeNull();
    expect(details.failureCode).toBeNull();
  });
});

function failureDetails(
  partial: Partial<InvoicePaymentFailureDetails>
): InvoicePaymentFailureDetails {
  return {
    invoiceId: "",
    amountCents: null,
    currency: null,
    cardBrand: null,
    cardLast4: null,
    cardExpMonth: null,
    cardExpYear: null,
    declineCode: null,
    failureCode: null,
    failureMessage: null,
    adviceCode: null,
    attemptCount: null,
    nextPaymentAttemptUnix: null,
    invoiceStatus: null,
    ...partial
  };
}

describe("formatPaymentFailureDetail", () => {
  it("formats Scar Fairy's Amex decline without an em dash", () => {
    const line = formatPaymentFailureDetail(failureDetails({
      invoiceId: "in_1",
      amountCents: 18900,
      currency: "usd",
      cardBrand: "amex",
      cardLast4: "3042",
      declineCode: "do_not_honor",
      failureCode: "card_declined",
      failureMessage: "Your card was declined."
    }));
    expect(line).toBe("Amex ending 3042, declined (card_declined / do_not_honor)");
    expect(line).not.toContain("\u2014");
  });

  it("formats mastercard last4 without a brand-specific code", () => {
    expect(
      formatPaymentFailureDetail(failureDetails({
        invoiceId: "in_2",
        amountCents: null,
        currency: null,
        cardBrand: "mastercard",
        cardLast4: "4242",
        declineCode: null,
        failureCode: null,
        failureMessage: null
      }))
    ).toBe("Mastercard ending 4242");
  });

  it("formats a decline code without a card", () => {
    expect(
      formatPaymentFailureDetail(failureDetails({
        invoiceId: "in_5",
        amountCents: null,
        currency: null,
        cardBrand: null,
        cardLast4: null,
        declineCode: "do_not_honor",
        failureCode: "do_not_honor",
        failureMessage: null
      }))
    ).toBe("declined (do_not_honor)");
  });

  it("falls back to a generic line", () => {
    expect(
      formatPaymentFailureDetail(failureDetails({
        invoiceId: "",
        amountCents: null,
        currency: null,
        cardBrand: null,
        cardLast4: null,
        declineCode: null,
        failureCode: null,
        failureMessage: null
      }))
    ).toBe("the charge was declined");
  });

  it("uses card ending when brand is missing and capitalizes other brands", () => {
    expect(
      formatPaymentFailureDetail(failureDetails({
        invoiceId: "in_3",
        amountCents: null,
        currency: null,
        cardBrand: null,
        cardLast4: "1111",
        declineCode: null,
        failureCode: null,
        failureMessage: "stolen card"
      }))
    ).toBe("card ending 1111, stolen card");
    expect(
      formatPaymentFailureDetail(failureDetails({
        invoiceId: "in_4",
        amountCents: null,
        currency: null,
        cardBrand: "visa",
        cardLast4: "9999",
        declineCode: null,
        failureCode: "card_declined",
        failureMessage: null
      }))
    ).toBe("Visa ending 9999, declined (card_declined)");
  });
});

describe("stampPaymentFailedCancel / canceledMirrorPatch", () => {
  it("stamps payment_failed without flipping status, so a failed Stripe cancel can retry", async () => {
    const update = vi.fn().mockResolvedValue(undefined);
    await stampPaymentFailedCancel({ id: "sub_row_1" }, update);
    expect(update).toHaveBeenCalledWith("sub_row_1", { cancel_reason: "payment_failed" });
    expect(update.mock.calls[0][1]).not.toHaveProperty("status");
  });

  it("omits cancel_reason when the loaded row is null so a concurrent stamp is not wiped", () => {
    // Scar Fairy: deleted fallback used to PATCH cancel_reason: existing.cancel_reason
    // while existing was still null, overwriting the payment_failed stamp.
    const patch = canceledMirrorPatch({
      now: NOW,
      existing: {
        cancel_reason: null,
        canceled_at: null,
        grace_ends_at: null,
        wiped_at: null
      }
    });
    expect(patch).not.toHaveProperty("cancel_reason");
    expect(patch.status).toBe("canceled");
    expect(patch.grace_ends_at).toBe(new Date(NOW.getTime() + GRACE_WINDOW_MS).toISOString());
  });

  it("preserves payment_failed when the re-read already has it", () => {
    const patch = canceledMirrorPatch({
      now: NOW,
      existing: {
        cancel_reason: "payment_failed",
        canceled_at: NOW.toISOString(),
        grace_ends_at: "2026-10-17T01:04:48.000Z",
        wiped_at: null
      }
    });
    expect(patch.cancel_reason).toBe("payment_failed");
    expect(patch.grace_ends_at).toBe("2026-10-17T01:04:48.000Z");
    expect(patch.canceled_at).toBe(NOW.toISOString());
  });

  it("does not invent a grace deadline after wipe", () => {
    const patch = canceledMirrorPatch({
      now: NOW,
      existing: {
        cancel_reason: "admin_force",
        canceled_at: NOW.toISOString(),
        grace_ends_at: null,
        wiped_at: NOW.toISOString()
      }
    });
    expect(patch.grace_ends_at).toBeNull();
    expect(patch.cancel_reason).toBe("admin_force");
  });
});

describe("invoice payment facts beyond the charge", () => {
  it("reads advice, expiry, attempt count, next attempt, and invoice status", () => {
    const details = invoicePaymentFailureDetails({
      id: "in_full",
      status: "open",
      attempt_count: 1,
      next_payment_attempt: 1_761_148_500,
      charge: {
        payment_method_details: { card: { brand: "visa", last4: "4242", exp_month: 8, exp_year: 2028 } },
        failure_code: "card_declined",
        outcome: { reason: "insufficient_funds", advice_code: "try_again_later" }
      }
    });
    expect(details.adviceCode).toBe("try_again_later");
    expect(details.cardExpMonth).toBe(8);
    expect(details.cardExpYear).toBe(2028);
    expect(details.attemptCount).toBe(1);
    expect(details.nextPaymentAttemptUnix).toBe(1_761_148_500);
    expect(details.invoiceStatus).toBe("open");
  });

  it("uses finalization decline_code and ignores a non-positive next attempt", () => {
    const details = invoicePaymentFailureDetails({
      id: "in_fin2",
      attempt_count: Number.NaN,
      next_payment_attempt: 0,
      last_finalization_error: {
        code: "card_declined",
        decline_code: "generic_decline",
        advice_code: "confirm_card_data",
        message: "Declined."
      },
      charge: []
    });
    expect(details.declineCode).toBe("generic_decline");
    expect(details.adviceCode).toBe("confirm_card_data");
    expect(details.attemptCount).toBeNull();
    expect(details.nextPaymentAttemptUnix).toBeNull();
    expect(details.cardLast4).toBeNull();
  });

  it("falls back to the charge failure code when outcome has no reason", () => {
    const details = invoicePaymentFailureDetails({
      id: "in_code",
      charge: { failure_code: "processing_error", failure_message: "Try again." }
    });
    expect(details.declineCode).toBe("processing_error");
    expect(details.failureMessage).toBe("Try again.");
  });
});

describe("decidePaymentFailureAction", () => {
  it("retries Scar Fairy's first insufficient_funds even when the next attempt is null", () => {
    expect(
      decidePaymentFailureAction(
        failureDetails({
          declineCode: "insufficient_funds",
          failureCode: "card_declined",
          adviceCode: "try_again_later",
          attemptCount: 1,
          nextPaymentAttemptUnix: null
        })
      )
    ).toEqual({ action: "retry", reason: "first_soft_or_unknown" });
  });

  it("retries when Stripe has already scheduled the next attempt", () => {
    expect(
      decidePaymentFailureAction(
        failureDetails({
          declineCode: "insufficient_funds",
          attemptCount: 1,
          nextPaymentAttemptUnix: 1_761_148_500
        })
      )
    ).toEqual({ action: "retry", reason: "retries_scheduled" });
  });

  it("cancels a hard decline even when a next attempt is set", () => {
    expect(
      decidePaymentFailureAction(
        failureDetails({
          declineCode: "stolen_card",
          attemptCount: 1,
          nextPaymentAttemptUnix: 1_761_148_500
        })
      )
    ).toEqual({ action: "cancel", reason: "hard_decline" });
    expect(
      decidePaymentFailureAction(
        failureDetails({
          declineCode: "insufficient_funds",
          adviceCode: "do_not_try_again",
          nextPaymentAttemptUnix: 1_761_148_500
        })
      )
    ).toEqual({ action: "cancel", reason: "hard_decline" });
    expect(
      decidePaymentFailureAction(failureDetails({ failureCode: "expired_card", attemptCount: 1 }))
    ).toEqual({ action: "cancel", reason: "hard_decline" });
  });

  it("treats issuer and processing soft codes as retryable", () => {
    for (const declineCode of ["processing_error", "do_not_honor", "generic_decline", "confirm_card_data", "mystery_code"]) {
      expect(
        decidePaymentFailureAction(failureDetails({ declineCode, attemptCount: 1 }))
      ).toEqual({ action: "retry", reason: "first_soft_or_unknown" });
    }
  });

  it("cancels once retries are exhausted, and not on a zero or missing first attempt", () => {
    expect(
      decidePaymentFailureAction(failureDetails({ declineCode: "insufficient_funds", attemptCount: 2 }))
    ).toEqual({ action: "cancel", reason: "retries_exhausted" });
    expect(decidePaymentFailureAction(failureDetails({ attemptCount: null }))).toEqual({
      action: "retry",
      reason: "first_soft_or_unknown"
    });
    expect(decidePaymentFailureAction(failureDetails({ attemptCount: 0 }))).toEqual({
      action: "retry",
      reason: "first_soft_or_unknown"
    });
  });

  it("cancels an uncollectible invoice even when the decline itself is soft", () => {
    expect(
      decidePaymentFailureAction(
        failureDetails({
          invoiceStatus: "uncollectible",
          declineCode: "insufficient_funds",
          attemptCount: 1,
          nextPaymentAttemptUnix: 1_761_148_500
        })
      )
    ).toEqual({ action: "cancel", reason: "uncollectible" });
  });
});

describe("subscriptionStatusRequiresPaymentFailureCancel", () => {
  it("cancels unpaid and paused, and leaves past_due retrying", () => {
    expect(subscriptionStatusRequiresPaymentFailureCancel("unpaid")).toBe(true);
    expect(subscriptionStatusRequiresPaymentFailureCancel("paused")).toBe(true);
    expect(subscriptionStatusRequiresPaymentFailureCancel("past_due")).toBe(false);
    expect(subscriptionStatusRequiresPaymentFailureCancel("canceled")).toBe(false);
    expect(subscriptionStatusRequiresPaymentFailureCancel("active")).toBe(false);
  });
});

describe("formatPaymentCardLine and formatRetryInstant", () => {
  it("includes expiry only when both month and year are present", () => {
    expect(
      formatPaymentCardLine({
        cardBrand: "visa",
        cardLast4: "4242",
        cardExpMonth: 8,
        cardExpYear: 2028
      })
    ).toBe("Visa ending 4242 (exp 08/2028)");
    expect(
      formatPaymentCardLine({
        cardBrand: "visa",
        cardLast4: null,
        cardExpMonth: null,
        cardExpYear: null
      })
    ).toBe("Visa");
    expect(
      formatPaymentCardLine({
        cardBrand: "visa",
        cardLast4: "4242",
        cardExpMonth: 8,
        cardExpYear: null
      })
    ).toBe("Visa ending 4242");
    expect(formatPaymentCardLine(failureDetails({}))).toBeNull();
  });

  it("dedupes advice into the decline summary", () => {
    expect(
      formatPaymentFailureDetail(
        failureDetails({
          cardBrand: "visa",
          cardLast4: "4242",
          failureCode: "card_declined",
          declineCode: "insufficient_funds",
          adviceCode: "try_again_later"
        })
      )
    ).toBe("Visa ending 4242, declined (card_declined / insufficient_funds / try_again_later)");
  });

  it("formats the next retry in the business timezone", () => {
    const unix = Date.parse("2026-10-22T16:25:00.000Z") / 1000;
    const en = formatRetryInstant(unix, "America/Phoenix", "en");
    expect(en).toContain("October 22, 2026");
    expect(en).toContain("9:25");
    expect(en).toContain("MST");
    const es = formatRetryInstant(unix, "America/Phoenix", "es");
    expect(es.toLowerCase()).toContain("octubre");
    expect(es).toContain("MST");
  });
});

describe("loadPaymentFailureSnapshot", () => {
  it("skips lookup when the invoice already names the decline and the card", async () => {
    const retrievePaymentIntent = vi.fn();
    const details = await loadPaymentFailureSnapshot(
      {
        id: "in_ready",
        charge: {
          failure_code: "card_declined",
          outcome: { reason: "insufficient_funds" },
          payment_method_details: { card: { brand: "visa", last4: "4242" } }
        }
      },
      { retrievePaymentIntent }
    );
    expect(retrievePaymentIntent).not.toHaveBeenCalled();
    expect(details.cardLast4).toBe("4242");
    expect(details.declineCode).toBe("insufficient_funds");
  });

  it("reads an expanded PaymentIntent and an inline latest charge", async () => {
    const details = await loadPaymentFailureSnapshot(
      { id: "in_pi", payments: { data: [{ payment: { payment_intent: "pi_1" } }] } },
      {
        retrievePaymentIntent: async () => ({
          id: "pi_1",
          last_payment_error: {
            code: "card_declined",
            decline_code: "insufficient_funds",
            advice_code: "try_again_later",
            message: "Insufficient funds.",
            payment_method: { card: { brand: "visa", last4: "4242", exp_month: 8, exp_year: 2028 } }
          },
          latest_charge: {
            failure_code: "card_declined",
            payment_method_details: { card: { brand: "visa", last4: "4242" } }
          }
        })
      }
    );
    expect(details.declineCode).toBe("insufficient_funds");
    expect(details.cardLast4).toBe("4242");
    expect(details.adviceCode).toBe("try_again_later");
  });

  it("retrieves the charge when latest_charge is only an id", async () => {
    const retrieveCharge = vi.fn().mockResolvedValue({
      id: "ch_1",
      failure_code: "card_declined",
      outcome: { reason: "insufficient_funds" },
      payment_method_details: { card: { last4: "9999", brand: "mastercard" } }
    });
    const details = await loadPaymentFailureSnapshot(
      {
        id: "in_ch",
        payment_intent: "pi_2",
        payments: { data: [null, "skip", { payment: { charge: "ch_ignored" } }] }
      },
      {
        retrievePaymentIntent: async () => ({
          id: "pi_2",
          last_payment_error: { code: "card_declined", decline_code: "insufficient_funds" },
          latest_charge: "ch_1"
        }),
        retrieveCharge
      }
    );
    expect(retrieveCharge).toHaveBeenCalledWith("ch_1");
    expect(details.cardLast4).toBe("9999");
    expect(details.declineCode).toBe("insufficient_funds");
  });

  it("retrieves a charge id when there is no payment intent", async () => {
    const details = await loadPaymentFailureSnapshot(
      { id: "in_only_ch", charge: "ch_only" },
      {
        retrieveCharge: async () => ({
          failure_code: "processing_error",
          payment_method_details: { card: { brand: "visa", last4: "1111" } }
        })
      }
    );
    expect(details.failureCode).toBe("processing_error");
    expect(details.cardLast4).toBe("1111");
  });

  it("retrieves the invoice and does not loop back into invoice retrieve", async () => {
    const retrieveInvoice = vi.fn().mockResolvedValue({
      id: "in_nested",
      payments: { data: [{ payment: { payment_intent: { id: "pi_obj" } } }] }
    });
    const retrievePaymentIntent = vi.fn();
    const details = await loadPaymentFailureSnapshot(
      { id: "in_nested" },
      {
        retrieveInvoice,
        retrievePaymentIntent: async () => ({
          last_payment_error: {
            decline_code: "generic_decline",
            code: "card_declined",
            payment_method: { card: { last4: "2222", brand: "visa" } }
          }
        })
      }
    );
    expect(retrieveInvoice).toHaveBeenCalledTimes(1);
    expect(retrievePaymentIntent).not.toHaveBeenCalled();
    expect(details.cardLast4).toBe("2222");
    expect(details.invoiceId).toBe("in_nested");
  });

  it("keeps the webhook invoice when retrieve returns nothing", async () => {
    const details = await loadPaymentFailureSnapshot(
      { id: "in_empty", amount_due: 27900, currency: "usd" },
      { retrieveInvoice: async () => undefined }
    );
    expect(details.invoiceId).toBe("in_empty");
    expect(details.amountCents).toBe(27900);
    expect(details.declineCode).toBeNull();
  });

  it("logs lookup failures and still returns the thin invoice", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const thrown = await loadPaymentFailureSnapshot(
      { id: "in_throw", payment_intent: "pi_bad" },
      {
        retrievePaymentIntent: async () => {
          throw new Error("stripe down");
        }
      }
    );
    expect(thrown.invoiceId).toBe("in_throw");
    expect(warn).toHaveBeenCalledWith(
      "payment failure detail lookup failed",
      expect.objectContaining({ step: "payment_intent", error: "stripe down" })
    );

    const stringThrown = await loadPaymentFailureSnapshot(
      { charge: "ch_bad" },
      {
        retrieveCharge: async () => {
          throw "nope";
        }
      }
    );
    expect(stringThrown.invoiceId).toBe("");
    expect(warn).toHaveBeenCalledWith(
      "payment failure detail lookup failed",
      expect.objectContaining({ step: "charge", error: "nope" })
    );
    warn.mockRestore();
  });

  it("accepts an array payload and falls back to the sibling charge id", async () => {
    const details = await loadPaymentFailureSnapshot([] as never, {
      retrieveInvoice: async () => undefined
    });
    expect(details.invoiceId).toBe("");

    const retrieveCharge = vi.fn().mockResolvedValue({
      failure_code: "card_declined",
      outcome: { reason: "generic_decline" },
      payment_method_details: { card: { brand: "visa", last4: "3333" } }
    });
    const filled = await loadPaymentFailureSnapshot(
      { id: "in_side", payment_intent: "pi_side", charge: "ch_side" },
      {
        retrievePaymentIntent: async () => ({
          last_payment_error: { code: "card_declined", decline_code: "generic_decline" }
        }),
        retrieveCharge
      }
    );
    expect(retrieveCharge).toHaveBeenCalledWith("ch_side");
    expect(filled.cardLast4).toBe("3333");

    const missing = await loadPaymentFailureSnapshot(
      { id: "in_no_charge", payment_intent: "pi_nc" },
      {
        retrievePaymentIntent: async () => ({
          last_payment_error: { code: "processing_error" },
          latest_charge: null
        }),
        retrieveCharge: async () => ({ id: "unused" })
      }
    );
    expect(missing.failureCode).toBe("processing_error");
    expect(missing.cardLast4).toBeNull();

    const emptyCharge = await loadPaymentFailureSnapshot(
      { id: "in_empty_ch", payment_intent: "pi_ec" },
      {
        retrievePaymentIntent: async () => ({
          last_payment_error: { code: "card_declined", decline_code: "insufficient_funds" },
          latest_charge: "ch_empty"
        }),
        retrieveCharge: async () => null
      }
    );
    expect(emptyCharge.declineCode).toBe("insufficient_funds");
    expect(emptyCharge.cardLast4).toBeNull();
  });

  it("returns the thin invoice when no lookup client is configured", async () => {
    const details = await loadPaymentFailureSnapshot({ id: "in_nolookup", attempt_count: 1 });
    expect(details.invoiceId).toBe("in_nolookup");
    expect(details.declineCode).toBeNull();
  });

  it("ignores a later payment intent id when the invoice already has one", async () => {
    const retrievePaymentIntent = vi.fn().mockResolvedValue({
      last_payment_error: {
        code: "card_declined",
        decline_code: "generic_decline",
        payment_method: { card: { brand: "visa", last4: "4242", exp_month: 8.5, exp_year: 2028 } }
      }
    });
    const details = await loadPaymentFailureSnapshot(
      {
        id: "in_first_pi",
        payment_intent: "pi_first",
        payments: { data: [{ payment: { payment_intent: "pi_later", charge: { id: "ch_obj" } } }] }
      },
      { retrievePaymentIntent }
    );
    expect(retrievePaymentIntent).toHaveBeenCalledWith("pi_first");
    expect(details.cardExpMonth).toBeNull();
    expect(details.cardLast4).toBe("4242");
  });

  it("skips a charge retrieve that returns nothing", async () => {
    const details = await loadPaymentFailureSnapshot(
      { id: "in_null_ch", charge: "ch_missing" },
      { retrieveCharge: async () => null }
    );
    expect(details.cardLast4).toBeNull();
    expect(details.invoiceId).toBe("in_null_ch");
  });

  it("fills a missing invoice id from the retrieved invoice", async () => {
    const details = await loadPaymentFailureSnapshot(
      { payment_intent: { id: "pi_obj" } },
      {
        retrievePaymentIntent: async () => ({ id: "pi_from_obj" }),
        retrieveInvoice: async () => ({ id: "in_filled", status: "open" })
      }
    );
    expect(details.invoiceId).toBe("");
  });
});
