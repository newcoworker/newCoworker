import { describe, expect, it, vi } from "vitest";
import { smsCallerTextForBooking } from "@/lib/calendar-tools/sms-booking-caller";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => {
    throw new Error("no client");
  })
}));

function chain(result: { data: unknown; error: { message: string } | null }) {
  const query = {
    select: vi.fn(() => query),
    eq: vi.fn(() => query),
    is: vi.fn(() => query),
    order: vi.fn(() => query),
    limit: vi.fn(async () => result)
  };
  return { from: vi.fn(() => query), query };
}

describe("smsCallerTextForBooking", () => {
  it("returns nothing when the phone is blank", async () => {
    await expect(smsCallerTextForBooking("biz", "  ")).resolves.toBe("");
    await expect(smsCallerTextForBooking("biz", null)).resolves.toBe("");
  });

  it("joins customer texts oldest first and skips blanks", async () => {
    const { from, query } = chain({
      data: [
        { payload: { data: { payload: { text: "13:00 UTC works" } } }, created_at: "2" },
        { payload: { data: { payload: { text: "   " } } }, created_at: "1" },
        null,
        { created_at: "0" },
        { payload: null, created_at: "0" },
        { payload: { data: { payload: { text: "tomorrow please" } } }, created_at: "0" }
      ],
      error: null
    });
    const text = await smsCallerTextForBooking("biz", " +15551212 ", { from } as never);
    expect(text).toBe("tomorrow please\n13:00 UTC works");
    expect(query.eq).toHaveBeenCalledWith("customer_e164", "+15551212");
    expect(query.is).toHaveBeenCalledWith("staff_kind", null);
    expect(query.is).toHaveBeenCalledWith("deleted_at", null);
  });

  it("fails open when no client is injected", async () => {
    await expect(smsCallerTextForBooking("biz", "+15551212")).resolves.toBe("");
  });

  it("fails open on a query error or a thrown client", async () => {
    const broken = chain({ data: null, error: { message: "down" } });
    await expect(smsCallerTextForBooking("biz", "+1555", { from: broken.from } as never)).resolves.toBe("");
    const throwing = {
      from: () => {
        throw new Error("no table");
      }
    };
    await expect(smsCallerTextForBooking("biz", "+1555", throwing as never)).resolves.toBe("");
    const notArray = chain({ data: { nope: true }, error: null });
    await expect(smsCallerTextForBooking("biz", "+1555", { from: notArray.from } as never)).resolves.toBe("");
  });
});
