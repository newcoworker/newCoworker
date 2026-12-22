/**
 * Analytics CSV export route: revenue is owner-only money, the other
 * kinds keep the view_dashboard gate.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  getAuthUser: vi.fn(),
  requireBusinessRole: vi.fn(async () => undefined)
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));
vi.mock("@/lib/analytics/dashboard-analytics", () => ({
  getDailyUsageSeries: vi.fn(async () => ({ days: [], clipped: false }))
}));
vi.mock("@/lib/analytics/flow-funnels", () => ({
  getFlowFunnels: vi.fn(async () => ({ rows: [], clipped: false }))
}));
vi.mock("@/lib/analytics/sms-link-stats", () => ({
  getSmsLinkStats: vi.fn(async () => ({ links: [], clipped: false })),
  listLinkClickEventsForBusiness: vi.fn(async () => ({ events: [], clipped: false }))
}));
vi.mock("@/lib/analytics/booking-analytics", () => ({
  getBookingAnalytics: vi.fn(async () => ({
    byPage: [],
    bySource: [],
    byAssignee: [],
    byRef: [],
    byTag: [],
    smsLinkGroups: [],
    clipped: false
  }))
}));
vi.mock("@/lib/analytics/square-revenue", () => ({
  getSquareRevenueOverview: vi.fn(async () => null)
}));

import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { GET } from "@/app/api/dashboard/analytics/export/route";

const BIZ = "11111111-1111-4111-8111-111111111111";

function mockBusiness(tier: string | null = "standard") {
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "eq"]) chain[m] = vi.fn(() => chain);
  chain.maybeSingle = vi.fn(async () => ({
    data: tier === null ? null : { tier },
    error: null
  }));
  vi.mocked(createSupabaseServiceClient).mockResolvedValue({
    from: vi.fn(() => chain)
  } as never);
}

function request(kind: string) {
  return new Request(
    `https://app.example.com/api/dashboard/analytics/export?businessId=${BIZ}&kind=${kind}`
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireBusinessRole).mockResolvedValue(undefined as never);
  vi.mocked(getAuthUser).mockResolvedValue({ email: "owner@example.com", isAdmin: false } as never);
  mockBusiness();
});

describe("analytics export route revenue gate", () => {
  it("requires manage_billing (owner) for kind=revenue", async () => {
    const res = await GET(request("revenue"));
    expect(res.status).toBe(200);
    expect(requireBusinessRole).toHaveBeenCalledWith(BIZ, "manage_billing");
    expect(res.headers.get("content-disposition")).toContain("square-revenue-30d.csv");
    const body = await res.text();
    expect(body).toContain("section,label,currency");
  });

  it("keeps view_dashboard for the other kinds", async () => {
    const res = await GET(request("daily"));
    expect(res.status).toBe(200);
    expect(requireBusinessRole).toHaveBeenCalledWith(BIZ, "view_dashboard");
  });

  it("admins bypass the role check", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({ email: "admin@example.com", isAdmin: true } as never);
    const res = await GET(request("revenue"));
    expect(res.status).toBe(200);
    expect(requireBusinessRole).not.toHaveBeenCalled();
  });

  it("still tier-gates revenue", async () => {
    mockBusiness("starter");
    const res = await GET(request("revenue"));
    expect(res.status).toBe(403);
  });
});
