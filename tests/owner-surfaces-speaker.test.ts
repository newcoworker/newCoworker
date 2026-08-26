import { describe, expect, it, vi } from "vitest";
import {
  resolveSurfaceSpeaker,
  type ResolveSpeakerDeps
} from "@/lib/owner-surfaces/speaker";
import type { TeamMemberRow } from "@/lib/db/employees";

/**
 * Who is speaking on an owner-capable surface.
 *
 * The existing answer to this question lives in two places that cannot see
 * each other: telnyx-sms-inbound classifies the SMS sender in Deno, and
 * resolveContactNames labels numbers for the dashboard. WhatsApp had no
 * answer at all, so the owner reached their own SALES assistant.
 *
 * The fail direction is the opposite of staff_numbers.ts on purpose, and
 * that is the single most important property here. That module answers
 * "may we text/tag/dial this person", where guessing STAFF is safe because
 * it withholds an action. This module answers "does this person get
 * owner-power tools", where guessing OWNER hands send_sms, roster CRUD and
 * flow edits to whoever is on the other end. So a failed lookup resolves to
 * `customer`.
 */

const BIZ = "00000000-0000-0000-0000-000000000001";

function member(overrides: Partial<TeamMemberRow> = {}): TeamMemberRow {
  return {
    id: "m1",
    business_id: BIZ,
    name: "Dana Ruiz",
    phone_e164: "+15145550100",
    email: null,
    active: true,
    last_offered_at: null,
    weekly_schedule: null,
    preferred_windows: null,
    routing_enabled: true,
    named_routing_enabled: true,
    named_broadcast_enabled: true,
    team_broadcast_enabled: true,
    created_at: "2026-01-01T00:00:00Z",
    ...overrides
  };
}

/** Owner cell +15555550129, one active teammate on +15145550100. */
function deps(overrides: ResolveSpeakerDeps = {}): ResolveSpeakerDeps {
  return {
    fetchOwnerNumbers: vi.fn(async () => ["+15555550129"]),
    fetchRoster: vi.fn(async () => [member()]),
    fetchBusiness: vi.fn(async () => ({
      owner_name: "James Fung",
      owner_email: "redacted11@example.com"
    })),
    ...overrides
  };
}

describe("resolveSurfaceSpeaker, by phone", () => {
  it("calls an owner number the owner, named from the business", async () => {
    const speaker = await resolveSurfaceSpeaker(
      BIZ,
      { phoneE164: "+15555550129" },
      deps()
    );
    expect(speaker).toEqual({ kind: "owner", name: "James Fung", readFailed: false });
  });

  it("normalizes both sides, so a loose NANP form still matches", async () => {
    const speaker = await resolveSurfaceSpeaker(
      BIZ,
      { phoneE164: "(555) 555-0129" },
      deps()
    );
    expect(speaker.kind).toBe("owner");
  });

  it("calls an active roster number a teammate, named from the roster", async () => {
    const speaker = await resolveSurfaceSpeaker(
      BIZ,
      { phoneE164: "+15145550100" },
      deps()
    );
    expect(speaker).toEqual({ kind: "teammate", name: "Dana Ruiz", readFailed: false });
  });

  it("prefers the roster name but keeps the OWNER kind when a number is both", async () => {
    // The SMS path already does exactly this: a roster name is usually more
    // specific than the generic businesses.owner_name, but the KIND decides
    // which tools get declared, so owner has to win it.
    const speaker = await resolveSurfaceSpeaker(
      BIZ,
      { phoneE164: "+15555550129" },
      deps({ fetchRoster: async () => [member({ phone_e164: "+15555550129", name: "James F." })] })
    );
    expect(speaker).toEqual({ kind: "owner", name: "James F.", readFailed: false });
  });

  it("treats a DEACTIVATED roster member as a customer", async () => {
    // Deliberately stricter than staff_numbers.ts, which counts a
    // deactivated broker as staff so we never cold-call them. Withholding a
    // sales script is harmless; handing a former employee the roster and
    // flow-edit tools is not.
    const speaker = await resolveSurfaceSpeaker(
      BIZ,
      { phoneE164: "+15145550100" },
      deps({ fetchRoster: async () => [member({ active: false })] })
    );
    expect(speaker.kind).toBe("customer");
  });

  it("calls an unknown number a customer", async () => {
    const speaker = await resolveSurfaceSpeaker(
      BIZ,
      { phoneE164: "+16045551212" },
      deps()
    );
    expect(speaker).toEqual({ kind: "customer", name: null, readFailed: false });
  });
});

describe("resolveSurfaceSpeaker, by email", () => {
  it("matches the owner email case-insensitively", async () => {
    const speaker = await resolveSurfaceSpeaker(
      BIZ,
      { email: "redacted11@example.com" },
      deps()
    );
    expect(speaker.kind).toBe("owner");
  });

  it("matches a roster email case-insensitively", async () => {
    const speaker = await resolveSurfaceSpeaker(
      BIZ,
      { email: "DANA@kypads.com" },
      deps({ fetchRoster: async () => [member({ email: "dana@KYPads.com" })] })
    );
    expect(speaker).toEqual({ kind: "teammate", name: "Dana Ruiz", readFailed: false });
  });

  it("never matches a roster row whose email is blank", async () => {
    // A roster row with a whitespace email must not become a wildcard that
    // hands teammate powers to whoever writes in next.
    const speaker = await resolveSurfaceSpeaker(
      BIZ,
      { email: "stranger@example.com" },
      deps({ fetchRoster: async () => [member({ email: "  " })] })
    );
    expect(speaker.kind).toBe("customer");
  });
});

describe("resolveSurfaceSpeaker, fail-closed", () => {
  it("resolves to customer, flagged, when the owner-number read throws", async () => {
    const speaker = await resolveSurfaceSpeaker(
      BIZ,
      { phoneE164: "+15555550129" },
      deps({
        fetchOwnerNumbers: async () => {
          throw new Error("db down");
        }
      })
    );
    expect(speaker).toEqual({ kind: "customer", name: null, readFailed: true });
  });

  it("resolves to customer, flagged, when the roster read throws", async () => {
    const speaker = await resolveSurfaceSpeaker(
      BIZ,
      { phoneE164: "+15145550100" },
      deps({
        fetchRoster: async () => {
          throw new Error("db down");
        }
      })
    );
    expect(speaker).toEqual({ kind: "customer", name: null, readFailed: true });
  });

  it("survives a rejection that is not an Error", async () => {
    const speaker = await resolveSurfaceSpeaker(
      BIZ,
      { phoneE164: "+15555550129" },
      deps({ fetchRoster: async () => Promise.reject("roster exploded") })
    );
    expect(speaker).toEqual({ kind: "customer", name: null, readFailed: true });
  });

  it("resolves to customer when no identity is supplied at all", async () => {
    const speaker = await resolveSurfaceSpeaker(BIZ, {}, deps());
    expect(speaker).toEqual({ kind: "customer", name: null, readFailed: false });
  });

  it("does no lookups at all when there is no identity", async () => {
    const fetchOwnerNumbers = vi.fn(async () => ["+15555550129"]);
    await resolveSurfaceSpeaker(BIZ, { phoneE164: "  ", email: null }, deps({ fetchOwnerNumbers }));
    expect(fetchOwnerNumbers).not.toHaveBeenCalled();
  });
});

describe("resolveSurfaceSpeaker, names it cannot find", () => {
  it("still calls the owner the owner when the business row is unreadable", async () => {
    // The number is owner-verified on its own; a missing businesses row only
    // costs us the label, and inventing one would be worse than none.
    const speaker = await resolveSurfaceSpeaker(
      BIZ,
      { phoneE164: "+15555550129" },
      deps({ fetchBusiness: async () => null })
    );
    expect(speaker).toEqual({ kind: "owner", name: null, readFailed: false });
  });

  it("returns a null name rather than a blank one for the owner", async () => {
    const speaker = await resolveSurfaceSpeaker(
      BIZ,
      { phoneE164: "+15555550129" },
      deps({
        fetchRoster: async () => [member({ phone_e164: "+15555550129", name: "   " })],
        fetchBusiness: async () => ({ owner_name: "  ", owner_email: null })
      })
    );
    expect(speaker).toEqual({ kind: "owner", name: null, readFailed: false });
  });

  it("returns a null name rather than a blank one for a teammate", async () => {
    const speaker = await resolveSurfaceSpeaker(
      BIZ,
      { phoneE164: "+15145550100" },
      deps({ fetchRoster: async () => [member({ name: "  " })] })
    );
    expect(speaker).toEqual({ kind: "teammate", name: null, readFailed: false });
  });

  it("ignores a roster row that carries no phone at all", async () => {
    const speaker = await resolveSurfaceSpeaker(
      BIZ,
      { phoneE164: "+16045551212" },
      deps({ fetchRoster: async () => [member({ phone_e164: "" })] })
    );
    expect(speaker.kind).toBe("customer");
  });
});
