import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { smsGuardCustomerPhone } from "../supabase/functions/_shared/availability_confirmation";

/**
 * NCPO review, Nov 20 2026 (PR #2294, thread PRRT_kwDOOKLE_c66Sshw):
 * the SMS worker passed the texter's number to guardSmsReply on every
 * Rowboat turn, so a staff turn or the owner-fallback turn ran the
 * booking-link guard against the staff member's or owner's own phone.
 * Only a lead turn carries a lead's number to look bookings up against.
 */
const PHONE = "+13689997109";

describe("smsGuardCustomerPhone", () => {
  it("passes the texter's number on a lead turn", () => {
    expect(
      smsGuardCustomerPhone({ isStaff: false, ownerFallback: false, fromE164: PHONE })
    ).toBe(PHONE);
  });

  it("passes no phone on a staff turn", () => {
    expect(
      smsGuardCustomerPhone({ isStaff: true, ownerFallback: false, fromE164: PHONE })
    ).toBeUndefined();
  });

  it("passes no phone on the owner-fallback turn", () => {
    expect(
      smsGuardCustomerPhone({ isStaff: false, ownerFallback: true, fromE164: PHONE })
    ).toBeUndefined();
  });

  it("passes no phone when staff and fallback coincide", () => {
    expect(
      smsGuardCustomerPhone({ isStaff: true, ownerFallback: true, fromE164: PHONE })
    ).toBeUndefined();
  });
});

describe("sms-inbound-worker guardSmsReply wiring", () => {
  const worker = readFileSync(
    join(__dirname, "..", "supabase/functions/sms-inbound-worker/index.ts"),
    "utf8"
  );

  it("never passes the raw texter number as the guard phone", () => {
    expect(worker).not.toContain("customerPhone: fromE164");
  });

  it("routes the Rowboat guard call through smsGuardCustomerPhone", () => {
    expect(worker).toContain(
      "customerPhone: smsGuardCustomerPhone({ isStaff, ownerFallback, fromE164 })"
    );
  });
});
