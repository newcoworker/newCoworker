/**
 * Booking-claim guard for Deno send paths that cannot import the Next app
 * (the AiFlow send_sms step, the scheduled-SMS sweep). The check itself is
 * the same availability-confirmation route the SMS worker already posts to,
 * so every customer-facing text path shares one verdict.
 *
 * A text that states a booked time ("I have you down for", "you're all
 * set", "Brett will call you ... at") needs a live booking for that contact
 * and that time. With no booking the route rewrites it to neutral wording
 * and alerts the team; this helper only routes the text there. A text that
 * states no booking never calls the route. When the route cannot be
 * reached, the helper fails closed the same way the SMS worker does: an
 * asserted booking gets the neutral handoff, a plain availability
 * affirmation gets the unverified rewrite.
 */

import {
  applyAvailabilityEvidence,
  neutralBookingHandoffReply,
  replyAssertsExistingBooking,
  replyNeedsAvailabilityCheck
} from "./availability_confirmation.ts";

export type BookingClaimGuardPath = "flow" | "scheduled_sms" | "worker";

export type BookingClaimGuardResult = {
  body: string;
  rewritten: boolean;
  reason: string;
};

export async function guardBookingClaimText(args: {
  businessId: string;
  body: string;
  customerText: string;
  customerPhone?: string | null;
  timezone?: string | null;
  platformBaseUrl: string;
  bearer: string;
  path: BookingClaimGuardPath;
  fetchFn?: typeof fetch;
  now?: Date;
}): Promise<BookingClaimGuardResult> {
  const needsRoute =
    replyAssertsExistingBooking(args.body) ||
    replyNeedsAvailabilityCheck(args.body, args.customerText);
  if (!needsRoute) {
    return { body: args.body, rewritten: false, reason: "not_a_confirmation" };
  }
  const base = args.platformBaseUrl.replace(/\/$/, "");
  const doFetch = args.fetchFn ?? fetch;
  const now = args.now ?? new Date();
  try {
    const res = await doFetch(`${base}/api/internal/availability-confirmation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${args.bearer}`
      },
      body: JSON.stringify({
        businessId: args.businessId,
        reply: args.body,
        customerText: args.customerText,
        timezone: args.timezone ?? null,
        ...(args.customerPhone ? { customerPhone: args.customerPhone } : {}),
        path: args.path
      }),
      signal: AbortSignal.timeout(15_000)
    });
    if (!res.ok) throw new Error(`availability confirmation answered ${res.status}`);
    const payload = (await res.json()) as {
      ok?: unknown;
      data?: { reply?: unknown; rewritten?: unknown; reason?: unknown };
    };
    const next = payload?.data?.reply;
    if (typeof next !== "string") throw new Error("availability confirmation reply missing");
    return {
      body: next,
      rewritten: payload.data?.rewritten === true,
      reason:
        typeof payload.data?.reason === "string" ? payload.data.reason : "guarded"
    };
  } catch (err) {
    console.error(
      "booking claim guard unreachable",
      err instanceof Error ? err.message : String(err)
    );
    if (replyAssertsExistingBooking(args.body)) {
      return {
        body: neutralBookingHandoffReply({
          reply: args.body,
          businessTimezone: args.timezone ?? null,
          now
        }),
        rewritten: true,
        reason: "guard_unreachable"
      };
    }
    const fallback = applyAvailabilityEvidence({
      reply: args.body,
      customerText: args.customerText,
      evidence: { status: "unverified", detail: "guard_unreachable" },
      businessTimezone: args.timezone ?? null,
      now
    });
    return { body: fallback.reply, rewritten: fallback.rewritten, reason: fallback.reason };
  }
}
