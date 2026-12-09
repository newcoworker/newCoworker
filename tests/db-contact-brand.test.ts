/**
 * Tests for the contact brand signals read (src/lib/db/contact-brand.ts).
 *
 * The Messenger engine resolves a conversation's brand from the contact's
 * tags and lead source; this is the only read of that evidence. The mock
 * Supabase chain mirrors the alias-aware lookup the SMS worker and voice
 * bridge use (the number itself or an alias_e164s entry).
 */
import { describe, expect, it, vi } from "vitest";

const clientSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => clientSpy())
}));

import { getContactBrandSignals } from "@/lib/db/contact-brand";

const BIZ = "11111111-1111-4111-8111-111111111111";
const PHONE = "+16025550199";

function mockClient(row: unknown, error: unknown = null) {
  const maybeSingle = vi.fn(async () => ({ data: row, error }));
  const chain = {
    from: vi.fn(() => chain),
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    or: vi.fn(() => chain),
    maybeSingle
  };
  clientSpy.mockResolvedValue(chain);
  return chain;
}

describe("getContactBrandSignals", () => {
  it("returns the contact's tags and lead source", async () => {
    const chain = mockClient({ tags: ["fillrate-lead", "vip"], lead_source: "facebook" });
    const signals = await getContactBrandSignals(BIZ, PHONE);
    expect(signals).toEqual({ tags: ["fillrate-lead", "vip"], leadSource: "facebook" });
    expect(chain.from).toHaveBeenCalledWith("contacts");
    expect(chain.select).toHaveBeenCalledWith("tags, lead_source");
    expect(chain.eq).toHaveBeenCalledWith("business_id", BIZ);
    expect(chain.or).toHaveBeenCalledWith(
      `customer_e164.eq.${PHONE},alias_e164s.cs.{${PHONE}}`
    );
  });

  it("returns null when there is no contact row", async () => {
    mockClient(null);
    expect(await getContactBrandSignals(BIZ, PHONE)).toBeNull();
  });

  it("returns null when the read errors (a lookup blip degrades to primary)", async () => {
    mockClient(null, { message: "db down" });
    expect(await getContactBrandSignals(BIZ, PHONE)).toBeNull();
  });

  it("treats a missing or non-array tags value as no tags", async () => {
    mockClient({ tags: null, lead_source: "facebook" });
    expect(await getContactBrandSignals(BIZ, PHONE)).toEqual({
      tags: [],
      leadSource: "facebook"
    });
    mockClient({ tags: "fillrate-lead", lead_source: null });
    expect(await getContactBrandSignals(BIZ, PHONE)).toEqual({ tags: [], leadSource: null });
  });

  it("filters non-string tag entries", async () => {
    mockClient({ tags: ["fillrate-lead", 7, null], lead_source: null });
    expect(await getContactBrandSignals(BIZ, PHONE)).toEqual({
      tags: ["fillrate-lead"],
      leadSource: null
    });
  });

  it("treats a blank or non-string lead source as no lead source", async () => {
    mockClient({ tags: [], lead_source: "   " });
    expect(await getContactBrandSignals(BIZ, PHONE)).toEqual({ tags: [], leadSource: null });
    mockClient({ tags: [], lead_source: 42 });
    expect(await getContactBrandSignals(BIZ, PHONE)).toEqual({ tags: [], leadSource: null });
  });

  it("refuses a value that is not E.164 before building the filter", async () => {
    // Lupe low (security) on PR #2470: customerE164 was interpolated
    // straight into the PostgREST .or() filter, so a value with commas,
    // parentheses or braces (e.g. from the model-produced capture_lead
    // phone argument) could add filter terms and steer which contact
    // row picks the brand.
    const chain = mockClient({ tags: ["fillrate-lead"], lead_source: "facebook" });
    expect(await getContactBrandSignals(BIZ, "+1,tags.cs.{fillrate-lead}")).toBeNull();
    expect(chain.or).not.toHaveBeenCalled();
    expect(await getContactBrandSignals(BIZ, "602-555-0199")).toBeNull();
    expect(chain.or).not.toHaveBeenCalled();
    expect(await getContactBrandSignals(BIZ, "+1")).toBeNull();
    expect(chain.or).not.toHaveBeenCalled();
  });
});
