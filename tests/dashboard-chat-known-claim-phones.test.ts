import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));

import { phoneLookupKey, resolveKnownClaimPhones } from "@/lib/dashboard-chat/known-claim-phones";
import { createSupabaseServiceClient } from "@/lib/supabase/server";

const BIZ = "11111111-1111-4111-8111-111111111111";

type Scripted = { data: unknown; error: { message: string } | null };

function script(results: Scripted[]) {
  const calls: Array<{ table: string; op: string; args: unknown[] }> = [];
  let idx = 0;
  const next = () => results[idx++] ?? { data: null, error: null };
  const from = (table: string) => {
    const builder: Record<string, unknown> = {};
    const chain = (op: string) => (...args: unknown[]) => {
      calls.push({ table, op, args });
      return builder;
    };
    for (const op of ["select", "eq", "or", "in"]) builder[op] = chain(op);
    builder.then = (resolve: (value: unknown) => unknown) => Promise.resolve(next()).then(resolve);
    return builder;
  };
  vi.mocked(createSupabaseServiceClient).mockResolvedValue({ from } as never);
  return calls;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("phoneLookupKey", () => {
  it("builds an E.164 key and refuses a number that is too short", () => {
    expect(phoneLookupKey("(612) 555-0100")).toBe("+16125550100");
    expect(phoneLookupKey("+1 612-555-0100")).toBe("+16125550100");
    expect(phoneLookupKey("+44 20 7946 0958")).toBe("+442079460958");
    expect(phoneLookupKey("612555010")).toBeNull();
  });
});

describe("resolveKnownClaimPhones", () => {
  it("does not query when nothing is long enough to be a phone", async () => {
    expect(await resolveKnownClaimPhones(BIZ, [])).toEqual([]);
    expect(await resolveKnownClaimPhones(BIZ, ["123", "abc"])).toEqual([]);
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("returns candidates that match a contact, an alias, an employee, or a booking guest", async () => {
    const calls = script([
      {
        data: [
          { customer_e164: "+16125550100", alias_e164s: [12, "+18136959464"] },
          { customer_e164: "555", alias_e164s: "not-an-array" },
          { customer_e164: 5, alias_e164s: null }
        ],
        error: null
      },
      { data: [{ phone_e164: "+19709480263" }, { phone_e164: 7 }], error: null },
      {
        data: [{ attendee_key: "phone:+16467876436" }, { attendee_key: null }],
        error: null
      }
    ]);
    const found = await resolveKnownClaimPhones(BIZ, [
      "+1 (612) 555-0100",
      "8136959464",
      "+19709480263",
      "+1 646-787-6436",
      "+1 612-555-0199",
      "123"
    ]);
    expect(found).toEqual([
      "+1 (612) 555-0100",
      "8136959464",
      "+19709480263",
      "+1 646-787-6436"
    ]);
    const filter = calls.find((call) => call.table === "contacts" && call.op === "or")
      ?.args[0] as string;
    expect(filter).toContain("customer_e164.eq.+16125550100");
    expect(filter).toContain("alias_e164s.cs.{+18136959464}");
    expect(filter.split("+16125550100").length - 1).toBe(2);
    const guestKeys = calls.find(
      (call) => call.table === "calendar_booking_dedupe" && call.op === "in"
    )?.args[1] as string[];
    expect(guestKeys).toContain("phone:+16467876436");
  });

  it("treats a null result set as no rows", async () => {
    script([
      { data: null, error: null },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    expect(await resolveKnownClaimPhones(BIZ, ["+16125550100"])).toEqual([]);
  });

  it("dedupes the same number written two ways before querying", async () => {
    const calls = script([
      { data: [], error: null },
      { data: [], error: null },
      { data: [], error: null }
    ]);
    expect(await resolveKnownClaimPhones(BIZ, ["+16125550100", "(612) 555-0100"])).toEqual([]);
    const filter = calls.find((call) => call.op === "or")?.args[0] as string;
    expect(filter.split("+16125550100").length - 1).toBe(2);
  });

  it("throws the failing query's message", async () => {
    script([{ data: null, error: { message: "contact down" } }]);
    await expect(resolveKnownClaimPhones(BIZ, ["+16125550100"])).rejects.toThrow(
      "contacts: contact down"
    );
    script([
      { data: [], error: null },
      { data: null, error: { message: "roster down" } }
    ]);
    await expect(resolveKnownClaimPhones(BIZ, ["+16125550100"])).rejects.toThrow(
      "employees: roster down"
    );
    script([
      { data: [], error: null },
      { data: [], error: null },
      { data: null, error: { message: "ledger down" } }
    ]);
    await expect(resolveKnownClaimPhones(BIZ, ["+16125550100"])).rejects.toThrow(
      "bookings: ledger down"
    );
  });
});
