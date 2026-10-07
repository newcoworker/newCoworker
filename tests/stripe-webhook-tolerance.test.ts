import { describe, expect, it } from "vitest";
import Stripe from "stripe";
import { verifyWebhook } from "@/lib/stripe/client";

/**
 * Real stripe-node signature check, not the mocked client.
 *
 * stripe-node 23 applies Webhook.DEFAULT_TOLERANCE (300s) when `constructEvent`
 * is called without a tolerance, and treats an explicit `0` as "skip the
 * timestamp check". `verifyWebhook` must keep the default window: a fresh
 * signature is accepted, and one older than 300 seconds is rejected.
 */
describe("stripe webhook tolerance", () => {
  const secret = "whsec_tolerance_test";
  const payload = JSON.stringify({
    id: "evt_tolerance",
    object: "event",
    type: "ping"
  });

  it("accepts a signature inside the default 300 second window", () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_tolerance";
    const header = Stripe.webhooks.generateTestHeaderString({ payload, secret });
    const event = verifyWebhook(payload, header, secret);
    expect(event.id).toBe("evt_tolerance");
  });

  it("rejects a signature older than the default tolerance", () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_tolerance";
    const header = Stripe.webhooks.generateTestHeaderString({
      payload,
      secret,
      timestamp: Math.floor(Date.now() / 1000) - Stripe.webhooks.DEFAULT_TOLERANCE - 60
    });
    expect(() => verifyWebhook(payload, header, secret)).toThrow(
      /Timestamp outside the tolerance zone/
    );
  });
});
