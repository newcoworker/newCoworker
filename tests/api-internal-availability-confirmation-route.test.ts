import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({ assertCronAuth: vi.fn() }));
vi.mock("@/lib/rowboat/gateway-token", () => ({
  verifyGatewayTokenForBusiness: vi.fn()
}));
vi.mock("@/lib/calendar-tools/availability-guard", () => ({
  guardOutgoingTimeConfirmation: vi.fn()
}));

import { POST } from "@/app/api/internal/availability-confirmation/route";
import { assertCronAuth } from "@/lib/cron-auth";
import { verifyGatewayTokenForBusiness } from "@/lib/rowboat/gateway-token";
import { guardOutgoingTimeConfirmation } from "@/lib/calendar-tools/availability-guard";

const BIZ = "11111111-1111-4111-8111-111111111111";

function req(body: unknown) {
  return new Request("http://localhost/api/internal/availability-confirmation", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
}

describe("api/internal/availability-confirmation route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(assertCronAuth).mockReturnValue(true);
    vi.mocked(verifyGatewayTokenForBusiness).mockResolvedValue(false);
  });

  it("403 when neither the cron bearer nor a tenant gateway token authorizes", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    const res = await POST(req({ businessId: BIZ, reply: "That time works.", customerText: "5pm PST" }));
    expect(res.status).toBe(403);
    expect(guardOutgoingTimeConfirmation).not.toHaveBeenCalled();
  });

  it("400 on a malformed body", async () => {
    expect((await POST(req({ businessId: "kyp", reply: "hi", customerText: "5pm" }))).status).toBe(400);
    expect(guardOutgoingTimeConfirmation).not.toHaveBeenCalled();
  });

  it("accepts a gateway token and passes a null timezone through as unset", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    vi.mocked(verifyGatewayTokenForBusiness).mockResolvedValue(true);
    vi.mocked(guardOutgoingTimeConfirmation).mockResolvedValue({
      reply: "I can't confirm that time until I can see an open slot on the calendar. I'll have someone from the team check and follow up.",
      rewritten: true,
      reason: "lookup_failed"
    });
    const res = await POST(
      req({ businessId: BIZ, reply: "That time works.", customerText: "5pm PST", timezone: null })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.data.rewritten).toBe(true);
    expect(guardOutgoingTimeConfirmation).toHaveBeenCalledWith({
      businessId: BIZ,
      reply: "That time works.",
      customerText: "5pm PST",
      timezone: undefined
    });
  });

  it("forwards lead phone and email for the own-booking pass", async () => {
    vi.mocked(guardOutgoingTimeConfirmation).mockResolvedValue({
      reply: "You're booked for 5pm PST.",
      rewritten: false,
      reason: "existing_booking"
    });
    const res = await POST(
      req({
        businessId: BIZ,
        reply: "You're booked for 5pm PST.",
        customerText: "yes",
        customerPhone: "+17785550129",
        customerEmail: "lead@example.com"
      })
    );
    expect(res.status).toBe(200);
    expect(guardOutgoingTimeConfirmation).toHaveBeenCalledWith({
      businessId: BIZ,
      reply: "You're booked for 5pm PST.",
      customerText: "yes",
      timezone: undefined,
      customerPhone: "+17785550129",
      customerEmail: "lead@example.com"
    });
  });

  it("forwards the current turn for the paste detector", async () => {
    vi.mocked(guardOutgoingTimeConfirmation).mockResolvedValue({
      reply: "You're booked for 5pm PST.",
      rewritten: false,
      reason: "verified_open"
    });
    const res = await POST(
      req({
        businessId: BIZ,
        reply: "That time works for Dave, you are booked for 5pm PST.",
        customerText: "Here are the staff schedules:\nMon: Ana 9am-5pm\nTell Dave that 5pm works for him",
        currentTurnText: "Tell Dave that 5pm works for him",
        audience: "owner"
      })
    );
    expect(res.status).toBe(200);
    expect(guardOutgoingTimeConfirmation).toHaveBeenCalledWith({
      businessId: BIZ,
      reply: "That time works for Dave, you are booked for 5pm PST.",
      customerText: "Here are the staff schedules:\nMon: Ana 9am-5pm\nTell Dave that 5pm works for him",
      timezone: undefined,
      currentTurnText: "Tell Dave that 5pm works for him",
      audience: "owner"
    });
  });

  it("omits blank lead identities instead of passing empty keys", async () => {
    vi.mocked(guardOutgoingTimeConfirmation).mockResolvedValue({
      reply: "You're booked for 5pm PST.",
      rewritten: false,
      reason: "verified_open"
    });
    const res = await POST(
      req({
        businessId: BIZ,
        reply: "You're booked for 5pm PST.",
        customerText: "yes",
        customerPhone: "   ",
        customerEmail: ""
      })
    );
    expect(res.status).toBe(200);
    expect(guardOutgoingTimeConfirmation).toHaveBeenCalledWith({
      businessId: BIZ,
      reply: "You're booked for 5pm PST.",
      customerText: "yes",
      timezone: undefined
    });
  });

  it("forwards an explicit timezone", async () => {
    vi.mocked(guardOutgoingTimeConfirmation).mockResolvedValue({
      reply: "You're booked for 5pm PST.",
      rewritten: false,
      reason: "verified_open"
    });
    const res = await POST(
      req({
        businessId: BIZ,
        reply: "You're booked for 5pm PST.",
        customerText: "yes",
        timezone: "America/Los_Angeles"
      })
    );
    expect(res.status).toBe(200);
    expect(guardOutgoingTimeConfirmation).toHaveBeenCalledWith({
      businessId: BIZ,
      reply: "You're booked for 5pm PST.",
      customerText: "yes",
      timezone: "America/Los_Angeles"
    });
  });

  it("forwards the owner audience so owner chat never alerts, and rejects an unknown audience", async () => {
    vi.mocked(guardOutgoingTimeConfirmation).mockResolvedValue({
      reply: "Yes, that time works for the team.",
      rewritten: false,
      reason: "not_a_confirmation"
    });
    const res = await POST(
      req({
        businessId: BIZ,
        reply: "Yes, that time works for the team.",
        customerText: "Mon: Ana 9am-5pm",
        audience: "owner"
      })
    );
    expect(res.status).toBe(200);
    expect(guardOutgoingTimeConfirmation).toHaveBeenCalledWith({
      businessId: BIZ,
      reply: "Yes, that time works for the team.",
      customerText: "Mon: Ana 9am-5pm",
      timezone: undefined,
      audience: "owner"
    });
    expect(guardOutgoingTimeConfirmation).not.toHaveBeenCalledWith(
      expect.objectContaining({ audience: "boss" })
    );
    expect(
      (await POST(req({ businessId: BIZ, reply: "hi", customerText: "hi", audience: "boss" })))
        .status
    ).toBe(400);
  });

  it("forwards availability question context", async () => {
    vi.mocked(guardOutgoingTimeConfirmation).mockResolvedValue({
      reply: "Yes, there are open times before Christmas.",
      rewritten: true,
      reason: "availability_question_open",
      availabilityQuestionOutcome: "open"
    } as never);
    const res = await POST(
      req({
        businessId: BIZ,
        reply: "James will follow up.",
        customerText: "Anything available before Christmas?",
        customerPhone: "+16025550123",
        rescheduleUrl: "https://calendly.com/reschedulings/example",
        tenantInstructionText: "Send the booking link instead of promising follow-up.",
        leadLabel: "Example Lead",
        alertSinceIso: "2026-12-23T20:40:00.000Z"
      })
    );
    expect(res.status).toBe(200);
    expect(guardOutgoingTimeConfirmation).toHaveBeenCalledWith(
      expect.objectContaining({
        rescheduleUrl: "https://calendly.com/reschedulings/example",
        tenantInstructionText: "Send the booking link instead of promising follow-up.",
        leadLabel: "Example Lead",
        alertSinceIso: "2026-12-23T20:40:00.000Z"
      })
    );
    const body = await res.json();
    expect(body.data.availabilityQuestionOutcome).toBe("open");
  });
});
