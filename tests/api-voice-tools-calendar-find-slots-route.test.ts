import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/rowboat/gateway-token", () => ({
  verifyGatewayTokenForBusiness: vi.fn().mockResolvedValue(true)
}));

vi.mock("@/lib/db/agent-tool-settings", () => ({
  isAgentToolEnabled: vi.fn()
}));

vi.mock("@/lib/calendar-tools/handlers", () => ({
  findCalendarSlots: vi.fn()
}));

import { POST } from "@/app/api/voice/tools/calendar/find-slots/route";
import { verifyGatewayTokenForBusiness } from "@/lib/rowboat/gateway-token";
import { isAgentToolEnabled } from "@/lib/db/agent-tool-settings";
import { findCalendarSlots } from "@/lib/calendar-tools/handlers";

const BIZ = "11111111-1111-4111-8111-111111111111";

function req() {
  return new Request("http://localhost/api/voice/tools/calendar/find-slots", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer gw" },
    body: JSON.stringify({
      businessId: BIZ,
      callerE164: "+16138540807",
      args: { purpose: "gel manicure", durationMinutes: 30 }
    })
  });
}

describe("POST /api/voice/tools/calendar/find-slots", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(verifyGatewayTokenForBusiness).mockResolvedValue(true);
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
  });

  it("stamps an id on every returned slot", async () => {
    vi.mocked(findCalendarSlots).mockResolvedValue({
      ok: true,
      data: {
        timezone: "UTC",
        slots: [
          { startIso: "2026-11-16T10:00:00.000Z", endIso: "2026-11-16T10:30:00.000Z" },
          { startIso: "2026-11-16T13:00:00.000Z", endIso: "2026-11-16T13:30:00.000Z" }
        ]
      }
    });
    const res = await POST(req());
    const body = await res.json();
    expect(body.data.slots.map((slot: { id: string }) => slot.id)).toEqual(["s1", "s2"]);
  });
});
