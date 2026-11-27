import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { composeIntakeLeadSms } from "../vps/voice-bridge/src/intake";
import {
  findInheritedStreetAddress,
  flowHasFollowUpCall,
  inheritLeadAddressFromPriorRuns,
  resolveLeadIdentityForInherit,
  runNeedsLeadAddress,
  type LeadIdentity
} from "../supabase/functions/_shared/ai_flows/lead_address_inherit";

const ROOT = join(__dirname, "..");
const STREET = "1234 E Test St, Tempe, AZ 85281";
const LEAD_PHONE = "+14805551212";
const LEAD_EMAIL = "lead@example.com";

function priorRow(vars: Record<string, unknown>, testMode = false) {
  return {
    id: "prior-run",
    context: { trigger: testMode ? { test_mode: true } : {}, vars }
  };
}

describe("follow-up cadence inherits the intake street address", () => {
  it("returns the street from the newest matching prior run (phone match)", () => {
    const found = findInheritedStreetAddress(
      { lead_phone: LEAD_PHONE, lead_address: "not given" },
      [
        priorRow({ lead_phone: LEAD_PHONE, lead_address: STREET }),
        priorRow({ lead_phone: LEAD_PHONE, lead_address: "99 Other St, Mesa, AZ 85201" })
      ]
    );
    expect(found).toBe(STREET);
  });

  it("skips a prior run whose address is the not-given sentinel", () => {
    const found = findInheritedStreetAddress(
      { lead_phone: LEAD_PHONE, lead_address: "not given" },
      [
        priorRow({ lead_phone: LEAD_PHONE, lead_address: "not given" }),
        priorRow({ lead_phone: LEAD_PHONE, lead_address: STREET })
      ]
    );
    expect(found).toBe(STREET);
  });

  it("skips a prior run with only a coarse city and ZIP, no street", () => {
    const found = findInheritedStreetAddress(
      { lead_phone: LEAD_PHONE },
      [
        priorRow({ lead_phone: LEAD_PHONE, lead_address: "Mesa, AZ 85209" }),
        priorRow({ lead_phone: LEAD_PHONE, lead_address: STREET })
      ]
    );
    expect(found).toBe(STREET);
  });

  it("skips a test-mode prior run, even when it carries a street", () => {
    const found = findInheritedStreetAddress(
      { lead_phone: LEAD_PHONE },
      [priorRow({ lead_phone: LEAD_PHONE, lead_address: STREET }, true)]
    );
    expect(found).toBe("");
  });

  it("matches on email when the run has no phone", () => {
    const found = findInheritedStreetAddress(
      { lead_email: LEAD_EMAIL },
      [priorRow({ lead_email: LEAD_EMAIL, property_address: STREET })]
    );
    expect(found).toBe(STREET);
  });

  it("returns empty when no prior run matches the lead", () => {
    const found = findInheritedStreetAddress(
      { lead_phone: LEAD_PHONE },
      [priorRow({ lead_phone: "+14805559999", lead_address: STREET })]
    );
    expect(found).toBe("");
  });

  it("returns empty when the current run already has a real street", () => {
    expect(runNeedsLeadAddress({ lead_address: STREET })).toBe(false);
    const found = findInheritedStreetAddress(
      { lead_phone: LEAD_PHONE, lead_address: STREET },
      [priorRow({ lead_phone: LEAD_PHONE, lead_address: "99 Other St, Mesa, AZ 85201" })]
    );
    expect(found).toBe("");
  });

  it("needs an address when the current value is the not-given sentinel", () => {
    expect(runNeedsLeadAddress({ lead_address: "not given" })).toBe(true);
    expect(runNeedsLeadAddress({})).toBe(true);
    expect(runNeedsLeadAddress({ lead_address: "Mesa, AZ 85209" })).toBe(true);
  });

  it("returns empty when the run has neither a phone nor an email to match on", () => {
    const found = findInheritedStreetAddress(
      { lead_address: "not given" },
      [priorRow({ lead_phone: LEAD_PHONE, lead_address: STREET })]
    );
    expect(found).toBe("");
    expect(findInheritedStreetAddress(null, [])).toBe("");
    expect(runNeedsLeadAddress(null)).toBe(true);
  });

  it("skips a prior row with no trigger or no vars", () => {
    const found = findInheritedStreetAddress(
      { lead_phone: LEAD_PHONE },
      [
        { id: "no-vars", context: { trigger: {} } },
        { id: "no-trigger", context: { vars: { lead_phone: LEAD_PHONE, lead_address: STREET } } },
        priorRow({ lead_phone: LEAD_PHONE, lead_address: STREET })
      ]
    );
    expect(found).toBe(STREET);
  });

  it("a short phone number matches nothing", () => {
    const found = findInheritedStreetAddress(
      { lead_phone: "5551212" },
      [priorRow({ lead_phone: "5551212", lead_address: STREET })]
    );
    expect(found).toBe("");
  });

  it("the async lookup skips the query when the run already has a street", async () => {
    const exploding = {
      from: () => {
        throw new Error("must not query");
      }
    };
    const found = await inheritLeadAddressFromPriorRuns(
      exploding as never,
      "business-id",
      "run-id",
      { lead_phone: LEAD_PHONE, lead_address: STREET },
      { phone10: "4805551212", phoneE164: "+14805551212", email: "" }
    );
    expect(found).toBe("");
  });

  it("the async lookup fails open when the client throws", async () => {
    const throwing = {
      from: () => ({
        select: () => ({
          eq: () => ({
            neq: () => ({
              or: () => ({
                order: () => ({
                  limit: async () => {
                    throw new Error("boom");
                  }
                })
              })
            })
          })
        })
      })
    };
    const found = await inheritLeadAddressFromPriorRuns(
      throwing as never,
      "business-id",
      "run-id",
      { lead_phone: LEAD_PHONE },
      { phone10: "4805551212", phoneE164: "+14805551212", email: "" }
    );
    expect(found).toBe("");
  });

  it("the async lookup returns empty when the query returns no rows", async () => {
    const empty = {
      from: () => ({
        select: () => ({
          eq: () => ({
            neq: () => ({
              or: () => ({
                order: () => ({ limit: async () => ({ data: null, error: null }) })
              })
            })
          })
        })
      })
    };
    const found = await inheritLeadAddressFromPriorRuns(
      empty as never,
      "business-id",
      "run-id",
      { lead_phone: LEAD_PHONE },
      { phone10: "4805551212", phoneE164: "+14805551212", email: "" }
    );
    expect(found).toBe("");
  });

  it("the worker only inherits for flows with a follow-up cadence or a call step", () => {
    const cadence = { steps: [{ id: "s1", type: "follow_up_cadence" }] };
    const call = { steps: [{ id: "s1", type: "place_ai_call" }] };
    const plain = { steps: [{ id: "s1", type: "send_sms" }] };
    expect(flowHasFollowUpCall(cadence as never)).toBe(true);
    expect(flowHasFollowUpCall(call as never)).toBe(true);
    expect(flowHasFollowUpCall(plain as never)).toBe(false);
    expect(flowHasFollowUpCall({ steps: [] } as never)).toBe(false);
    expect(flowHasFollowUpCall({} as never)).toBe(false);
    expect(flowHasFollowUpCall(null)).toBe(false);
  });

  it("finds a call or cadence step nested in a branch arm or an else", () => {
    // L_Nf: the walk is recursive the way flowIsLeadFollowUp walks it,
    // because the pursuit step can sit inside a branch arm or an else.
    const inArm = {
      steps: [
        {
          id: "b1",
          type: "branch",
          branches: [{ condition: {}, steps: [{ id: "s1", type: "place_ai_call" }] }],
          else: []
        }
      ]
    };
    const inElse = {
      steps: [
        {
          id: "b1",
          type: "branch",
          branches: [],
          else: [{ id: "s1", type: "follow_up_cadence" }]
        }
      ]
    };
    const nested = {
      steps: [
        {
          id: "b1",
          type: "branch",
          branches: [
            {
              condition: {},
              steps: [
                {
                  id: "b2",
                  type: "branch",
                  branches: [{ condition: {}, steps: [{ id: "s1", type: "place_ai_call" }] }]
                }
              ]
            }
          ]
        }
      ]
    };
    const none = {
      steps: [
        {
          id: "b1",
          type: "branch",
          branches: [{ condition: {}, steps: [{ id: "s1", type: "send_sms" }] }],
          else: [{ id: "s2", type: "send_sms" }]
        }
      ]
    };
    expect(flowHasFollowUpCall(inArm as never)).toBe(true);
    expect(flowHasFollowUpCall(inElse as never)).toBe(true);
    expect(flowHasFollowUpCall(nested as never)).toBe(true);
    expect(flowHasFollowUpCall(none as never)).toBe(false);
  });

  it("the async lookup fails open to empty on a read error", async () => {
    const failing = {
      from: () => ({
        select: () => ({
          eq: () => ({
            neq: () => ({
              or: () => ({
                order: () => ({ limit: async () => ({ data: null, error: { message: "boom" } }) })
              })
            })
          })
        })
      })
    };
    const found = await inheritLeadAddressFromPriorRuns(
      failing as never,
      "business-id",
      "run-id",
      { lead_phone: LEAD_PHONE },
      { phone10: "4805551212", phoneE164: "+14805551212", email: "" }
    );
    expect(found).toBe("");
  });

  it("the async lookup returns the street from the queried rows", async () => {
    const rows = [priorRow({ lead_phone: LEAD_PHONE, lead_address: STREET })];
    const client = {
      from: () => ({
        select: () => ({
          eq: () => ({
            neq: () => ({
              or: () => ({
                order: () => ({ limit: async () => ({ data: rows, error: null }) })
              })
            })
          })
        })
      })
    };
    const found = await inheritLeadAddressFromPriorRuns(
      client as never,
      "business-id",
      "run-id",
      { lead_phone: LEAD_PHONE, lead_address: "not given" },
      { phone10: "4805551212", phoneE164: "+14805551212", email: "" }
    );
    expect(found).toBe(STREET);
  });
});

describe("owner call summary carries the inherited address", () => {
  it("prints an Address line when the run vars hold the inherited street", () => {
    const summary = composeIntakeLeadSms({
      businessName: "Amy Laidlaw Real Estate",
      lead: {},
      transcript: "",
      maxChars: 3000,
      callDirection: "outbound",
      leadE164: LEAD_PHONE,
      known: { name: "Test Lead" },
      runVars: { lead_type: "selling", lead_address: STREET }
    });
    expect(summary).toContain(`Address: ${STREET}`);
  });

  it("prints no Address line when the run vars only hold the not-given sentinel", () => {
    const summary = composeIntakeLeadSms({
      businessName: "Amy Laidlaw Real Estate",
      lead: {},
      transcript: "",
      maxChars: 3000,
      callDirection: "outbound",
      leadE164: LEAD_PHONE,
      known: { name: "Test Lead" },
      runVars: { lead_type: "selling", lead_address: "not given" }
    });
    expect(summary).not.toContain("Address:");
  });
});

describe("lead address inheritance wiring", () => {
  it("the ai-flow worker seeds the inherited street at run start", () => {
    const worker = readFileSync(
      join(ROOT, "supabase/functions/ai-flow-worker/index.ts"),
      "utf8"
    );
    expect(worker).toContain("inheritLeadAddressFromPriorRuns");
    expect(worker).toContain("lead_address");
  });

  it("the worker resolves the lead identity and re-runs inherit mid-claim, gated on test mode", () => {
    const worker = readFileSync(
      join(ROOT, "supabase/functions/ai-flow-worker/index.ts"),
      "utf8"
    );
    expect(worker).toContain("resolveLeadIdentityForInherit");
    expect(worker).toContain("lastInheritVarsKey");
    const gated = worker.match(
      /!testMode\s+&&\s+flowHasFollowUpCall\(def\)\s+&&\s+runNeedsLeadAddress\(scope\.vars\)/g
    );
    expect(gated).not.toBeNull();
    expect(gated!.length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Combined round: identity resolution, per-lead prior-run query, mid-claim hook
// ---------------------------------------------------------------------------

type FakeClientOptions = {
  contactById?: Record<string, unknown> | null;
  contactByPhone?: Record<string, unknown> | null;
  contactsByEmail?: Array<Record<string, unknown>> | null;
  priorRows?: Array<Record<string, unknown>>;
  priorError?: { message: string } | null;
  throwOnQuery?: boolean;
  calls: string[];
};

/**
 * Minimal PostgREST-shaped fake: every filter method returns the chain, and
 * maybeSingle/limit resolve from the configured rows. Every call is recorded
 * in opts.calls so tests can assert which filter the query actually used.
 */
function fakeSupabase(opts: FakeClientOptions) {
  const calls = opts.calls;
  function chain(table: string) {
    const seen: string[] = [];
    const api: Record<string, unknown> = new Proxy(
      {},
      {
        get(_target, prop: string) {
          if (prop === "then") return undefined;
          if (prop === "maybeSingle") {
            return async () => {
              calls.push(`${table}.maybeSingle[${seen.join(" | ")}]`);
              if (table !== "contacts") return { data: null, error: null };
              if (seen.some((s) => s.startsWith("eq:id,"))) {
                return { data: opts.contactById ?? null, error: null };
              }
              if (
                seen.some((s) => s.startsWith("or:")) ||
                seen.some((s) => s.startsWith("eq:customer_e164,"))
              ) {
                return { data: opts.contactByPhone ?? null, error: null };
              }
              return { data: null, error: null };
            };
          }
          if (prop === "limit") {
            return async () => {
              calls.push(`${table}.limit[${seen.join(" | ")}]`);
              if (table === "contacts") {
                return {
                  data: opts.contactsByEmail === undefined ? [] : opts.contactsByEmail,
                  error: null
                };
              }
              if (opts.priorError) return { data: null, error: opts.priorError };
              return { data: opts.priorRows ?? [], error: null };
            };
          }
          return (...args: unknown[]) => {
            seen.push(`${prop}:${args.map((a) => String(a)).join(",")}`);
            return api;
          };
        }
      }
    );
    return api;
  }
  return {
    from: (table: string) => {
      calls.push(`from:${table}`);
      if (opts.throwOnQuery) throw new Error("boom");
      return chain(table);
    }
  };
}

const PHONE_IDENTITY: LeadIdentity = {
  phone10: "4805551212",
  phoneE164: "+14805551212",
  email: ""
};

/**
 * PostgREST-shaped fake that actually applies the .or() arms, the way the
 * database does: a stored lead_phone in a formatted shape never matches a
 * canonical-form .eq. arm. A query with no .or() returns every row, the
 * way the old unfiltered newest-20 query does.
 */
function filteringFakeSupabase(priorRows: Array<Record<string, unknown>>, calls: string[]) {
  function rowVars(row: Record<string, unknown>): Record<string, unknown> {
    const context = row.context as { vars?: Record<string, unknown> } | undefined;
    return context?.vars ?? {};
  }
  function applyArm(row: Record<string, unknown>, arm: string): boolean {
    const phoneEq = arm.match(/^context->vars->>lead_phone\.eq\.(.+)$/);
    if (phoneEq) return rowVars(row).lead_phone === phoneEq[1];
    const emailIlike = arm.match(/^context->vars->>lead_email\.ilike\.(.+)$/);
    if (emailIlike) {
      const stored = rowVars(row).lead_email;
      return typeof stored === "string" && stored.toLowerCase() === emailIlike[1].toLowerCase();
    }
    return false;
  }
  return {
    from: (table: string) => {
      calls.push(`from:${table}`);
      const seen: string[] = [];
      const api: Record<string, unknown> = new Proxy(
        {},
        {
          get(_target, prop: string) {
            if (prop === "then") return undefined;
            if (prop === "limit") {
              return async () => {
                calls.push(`${table}.limit[${seen.join(" | ")}]`);
                const orStep = seen.find((s) => s.startsWith("or:"));
                if (!orStep) return { data: priorRows, error: null };
                const arms = orStep.slice(3).split(",");
                return {
                  data: priorRows.filter((row) => arms.some((arm) => applyArm(row, arm))),
                  error: null
                };
              };
            }
            return (...args: unknown[]) => {
              seen.push(`${prop}:${args.map((a) => String(a)).join(",")}`);
              return api;
            };
          }
        }
      );
      return api;
    }
  };
}
const EMAIL_IDENTITY: LeadIdentity = { phone10: "", phoneE164: "", email: "lead@example.com" };

/**
 * Fake whose ai_flow_runs limit resolves from a per-call script, so the
 * filtered query and the fallback query can return different results. The
 * filtered query goes through .or(), the fallback does not, so both chain
 * shapes resolve through the same per-call counter.
 */
function sequencedRunsFake(
  results: Array<{ data: unknown; error: { message: string } | null }>,
  calls: string[]
) {
  let n = 0;
  const next = async () => {
    const result = results[Math.min(n, results.length - 1)];
    n += 1;
    calls.push(`ai_flow_runs.limit#${n}`);
    return result;
  };
  const order = () => ({ limit: next });
  const neq = () => ({ or: () => ({ order }), order });
  return {
    from: (table: string) => {
      calls.push(`from:${table}`);
      return { select: () => ({ eq: () => ({ neq }) }) };
    }
  };
}
const OTHER_PHONE = "+14805559999";
const TAG_TRIGGER = {
  channel: "tag_changed",
  from: LEAD_PHONE,
  contact_email: "lead@example.com"
};

describe("combined round: identity resolution and per-lead prior-run query", () => {
  it("(1) empty vars plus a real tag_changed trigger inherits the intake street and the summary shows an Address line", async () => {
    const calls: string[] = [];
    const client = fakeSupabase({
      contactByPhone: { customer_e164: LEAD_PHONE, email: "lead@example.com" },
      priorRows: [priorRow({ lead_phone: LEAD_PHONE, lead_address: STREET })],
      calls
    });
    const identity = await resolveLeadIdentityForInherit(
      client as never,
      "business-id",
      {},
      TAG_TRIGGER
    );
    expect(identity).toEqual({
      phone10: "4805551212",
      phoneE164: "+14805551212",
      email: "lead@example.com"
    });
    const street = await inheritLeadAddressFromPriorRuns(
      client as never,
      "business-id",
      "run-id",
      {},
      identity
    );
    expect(street).toBe(STREET);
    const summary = composeIntakeLeadSms({
      businessName: "Amy Laidlaw Real Estate",
      lead: {},
      transcript: "",
      maxChars: 3000,
      callDirection: "outbound",
      leadE164: LEAD_PHONE,
      known: { name: "Test Lead" },
      runVars: { lead_type: "selling", lead_address: street }
    });
    expect(summary).toContain(`Address: ${STREET}`);
  });

  it("(2) a matching intake older than 20 newer unrelated runs still inherits", async () => {
    const calls: string[] = [];
    const unrelated = Array.from({ length: 20 }, (_v, i) =>
      priorRow({ lead_phone: `+1480555${String(2000 + i)}`, lead_address: `${100 + i} Other St` })
    );
    const client = fakeSupabase({
      priorRows: [...unrelated, priorRow({ lead_phone: LEAD_PHONE, lead_address: STREET })],
      calls
    });
    const street = await inheritLeadAddressFromPriorRuns(
      client as never,
      "business-id",
      "run-id",
      { lead_phone: LEAD_PHONE },
      PHONE_IDENTITY
    );
    expect(street).toBe(STREET);
    const orCall = calls.find((c) => c.includes("ai_flow_runs.limit"));
    expect(orCall).toContain("context->vars->>lead_phone.eq.+14805551212");
    expect(orCall).toContain("context->vars->>lead_phone.eq.4805551212");
  });

  it("(3) a different contact never inherits, and the query is scoped to this business", async () => {
    const calls: string[] = [];
    const client = fakeSupabase({
      priorRows: [priorRow({ lead_phone: OTHER_PHONE, lead_address: "9 Other St" })],
      calls
    });
    const street = await inheritLeadAddressFromPriorRuns(
      client as never,
      "business-id",
      "run-id",
      { lead_phone: LEAD_PHONE },
      PHONE_IDENTITY
    );
    expect(street).toBe("");
    const orCall = calls.find((c) => c.includes("ai_flow_runs.limit"));
    expect(orCall).toContain("eq:business_id,business-id");
    expect(orCall).toContain("neq:id,run-id");
  });

  it("(4) coarse and not-given rows are skipped in favor of an older real street, and a current not-given run still inherits", async () => {
    const rows = [
      priorRow({ lead_phone: LEAD_PHONE, lead_address: "Phoenix, AZ 85004" }),
      priorRow({ lead_phone: LEAD_PHONE, lead_address: "not given" }),
      priorRow({ lead_phone: LEAD_PHONE, lead_address: STREET })
    ];
    expect(
      findInheritedStreetAddress(
        { lead_phone: LEAD_PHONE, lead_address: "not given" },
        rows
      )
    ).toBe(STREET);
    const calls: string[] = [];
    const client = fakeSupabase({ priorRows: rows, calls });
    const street = await inheritLeadAddressFromPriorRuns(
      client as never,
      "business-id",
      "run-id",
      { lead_phone: LEAD_PHONE, lead_address: "not given" },
      PHONE_IDENTITY
    );
    expect(street).toBe(STREET);
  });

  it("(5) an email: trigger.from with only contact_email inherits", async () => {
    const calls: string[] = [];
    const client = fakeSupabase({
      contactsByEmail: [{ customer_e164: "email:lead@example.com", email: "lead@example.com" }],
      priorRows: [priorRow({ lead_email: "lead@example.com", lead_address: STREET })],
      calls
    });
    const trigger = {
      channel: "tag_changed",
      from: "email:lead@example.com",
      contact_email: "lead@example.com"
    };
    const identity = await resolveLeadIdentityForInherit(client as never, "business-id", {}, trigger);
    expect(identity.phone10).toBe("");
    expect(identity.email).toBe("lead@example.com");
    const street = await inheritLeadAddressFromPriorRuns(
      client as never,
      "business-id",
      "run-id",
      {},
      identity
    );
    expect(street).toBe(STREET);
    expect(calls.some((c) => c.includes("ilike:email"))).toBe(true);
  });

  it("(6) an SMS or partner trigger with empty vars does not use the sender number", async () => {
    for (const channel of ["sms", "webhook"]) {
      const calls: string[] = [];
      const client = fakeSupabase({ priorRows: [priorRow({ lead_phone: OTHER_PHONE, lead_address: STREET })], calls });
      const identity = await resolveLeadIdentityForInherit(client as never, "business-id", {}, {
        channel,
        from: OTHER_PHONE
      });
      expect(identity).toEqual({ phone10: "", phoneE164: "", email: "" });
      const street = await inheritLeadAddressFromPriorRuns(
        client as never,
        "business-id",
        "run-id",
        {},
        identity
      );
      expect(street).toBe("");
      expect(calls).not.toContain("from:ai_flow_runs");
    }
  });

  it("(7) a query error during identity resolution fails open to empty without throwing", async () => {
    const calls: string[] = [];
    const client = fakeSupabase({ throwOnQuery: true, calls });
    const identity = await resolveLeadIdentityForInherit(
      client as never,
      "business-id",
      {},
      TAG_TRIGGER
    );
    // The contacts reads fail, so the raw trigger values are the fallback.
    expect(identity).toEqual({
      phone10: "4805551212",
      phoneE164: "+14805551212",
      email: "lead@example.com"
    });
    const street = await inheritLeadAddressFromPriorRuns(
      client as never,
      "business-id",
      "run-id",
      {},
      identity
    );
    expect(street).toBe("");
  });

  it("(8) test_mode prior rows never inherit, and the worker gates both inherit calls on test mode", () => {
    const rows = [priorRow({ lead_phone: LEAD_PHONE, lead_address: STREET }, true)];
    expect(findInheritedStreetAddress({ lead_phone: LEAD_PHONE }, rows)).toBe("");
    const worker = readFileSync(join(ROOT, "supabase/functions/ai-flow-worker/index.ts"), "utf8");
    expect(worker).toContain("resolveLeadIdentityForInherit");
    expect(worker).toContain("lastInheritVarsKey");
  });

  it("vars identity wins and needs no database read", async () => {
    const exploding = {
      from: () => {
        throw new Error("must not query");
      }
    };
    const identity = await resolveLeadIdentityForInherit(exploding as never, "business-id", {
      lead_phone: LEAD_PHONE,
      lead_email: "Lead@Example.com"
    });
    expect(identity).toEqual({
      phone10: "4805551212",
      phoneE164: "+14805551212",
      email: "lead@example.com"
    });
  });

  it("a filed contact id fills the blanks from that row", async () => {
    const calls: string[] = [];
    const client = fakeSupabase({
      contactById: { customer_e164: LEAD_PHONE, email: "lead@example.com" },
      calls
    });
    const identity = await resolveLeadIdentityForInherit(client as never, "business-id", {
      __lead_contact_id: "contact-row-id"
    });
    expect(identity).toEqual({
      phone10: "4805551212",
      phoneE164: "+14805551212",
      email: "lead@example.com"
    });
    expect(calls.some((c) => c.includes("eq:id,contact-row-id"))).toBe(true);
  });

  it("a missing contact id falls through to the trigger fallback", async () => {
    const calls: string[] = [];
    const client = fakeSupabase({ contactById: null, calls });
    const identity = await resolveLeadIdentityForInherit(client as never, "business-id", {
      __lead_contact_id: "gone-row-id"
    }, TAG_TRIGGER);
    expect(identity).toEqual({
      phone10: "4805551212",
      phoneE164: "+14805551212",
      email: "lead@example.com"
    });
  });

  it("a failing contact id lookup fails open to the vars identity", async () => {
    const exploding = {
      from: () => {
        throw new Error("boom");
      }
    };
    const identity = await resolveLeadIdentityForInherit(exploding as never, "business-id", {
      lead_phone: LEAD_PHONE,
      __lead_contact_id: "contact-row-id"
    });
    expect(identity).toEqual(PHONE_IDENTITY);
  });

  it("contact_created and owner_assigned triggers resolve the same way as tag_changed", async () => {
    for (const channel of ["contact_created", "owner_assigned"]) {
      const calls: string[] = [];
      const client = fakeSupabase({ calls });
      const identity = await resolveLeadIdentityForInherit(client as never, "business-id", {}, {
        channel,
        from: LEAD_PHONE,
        contact_email: "lead@example.com"
      });
      expect(identity).toEqual({
        phone10: "4805551212",
        phoneE164: "+14805551212",
        email: "lead@example.com"
      });
    }
  });

  it("an email lookup fills the email when the phone lookup misses", async () => {
    const calls: string[] = [];
    const client = fakeSupabase({
      contactByPhone: null,
      contactsByEmail: [{ customer_e164: LEAD_PHONE, email: "lead@example.com" }],
      calls
    });
    const identity = await resolveLeadIdentityForInherit(client as never, "business-id", {}, TAG_TRIGGER);
    expect(identity).toEqual({
      phone10: "4805551212",
      phoneE164: "+14805551212",
      email: "lead@example.com"
    });
  });

  it("an email-only identity queries only the email arm", async () => {
    const calls: string[] = [];
    const client = fakeSupabase({
      priorRows: [priorRow({ lead_email: "lead@example.com", lead_address: STREET })],
      calls
    });
    const street = await inheritLeadAddressFromPriorRuns(
      client as never,
      "business-id",
      "run-id",
      { lead_email: "lead@example.com" },
      EMAIL_IDENTITY
    );
    expect(street).toBe(STREET);
    const orCall = calls.find((c) => c.includes("ai_flow_runs.limit"));
    expect(orCall).toContain("context->vars->>lead_email.ilike.lead@example.com");
    expect(orCall).not.toContain("lead_phone");
  });

  it("falls back to the in-memory match when the filter misses a formatted stored phone", async () => {
    // L_Nf, lead_phone: the filter only matches the canonical stored
    // forms, but an extraction can store lead_phone formatted, so the
    // intake row never matches a .eq. arm. The fallback re-runs the old
    // unfiltered newest-20 query and matches in memory, where phoneKey
    // normalizes both sides.
    const calls: string[] = [];
    const client = filteringFakeSupabase(
      [priorRow({ lead_phone: "(480) 555-1212", lead_address: STREET })],
      calls
    );
    const street = await inheritLeadAddressFromPriorRuns(
      client as never,
      "business-id",
      "run-id",
      { lead_phone: LEAD_PHONE, lead_address: "not given" },
      PHONE_IDENTITY
    );
    expect(street).toBe(STREET);
    const limits = calls.filter((c) => c.includes("ai_flow_runs.limit"));
    expect(limits).toHaveLength(2);
    expect(limits[0]).toContain("or:");
    expect(limits[1]).not.toContain("or:");
  });

  it("falls back even when the filter returns rows, if none of them holds a street", async () => {
    const calls: string[] = [];
    const client = filteringFakeSupabase(
      [
        priorRow({ lead_phone: "(480) 555-1212", lead_address: STREET }),
        priorRow({ lead_email: "lead@example.com", lead_address: "not given" })
      ],
      calls
    );
    const street = await inheritLeadAddressFromPriorRuns(
      client as never,
      "business-id",
      "run-id",
      { lead_phone: LEAD_PHONE, lead_email: "lead@example.com", lead_address: "not given" },
      { phone10: "4805551212", phoneE164: "+14805551212", email: "lead@example.com" }
    );
    expect(street).toBe(STREET);
    const limits = calls.filter((c) => c.includes("ai_flow_runs.limit"));
    expect(limits).toHaveLength(2);
  });

  it("a failing fallback query returns empty and logs", async () => {
    // Round 2 item 1: the fallback error branch (lead_address_inherit.ts
    // 357-358) had no test, so Test Suite failed the file on coverage.
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const calls: string[] = [];
      const client = sequencedRunsFake(
        [
          { data: [], error: null },
          { data: null, error: { message: "fallback boom" } }
        ],
        calls
      );
      const found = await inheritLeadAddressFromPriorRuns(
        client as never,
        "business-id",
        "run-id",
        { lead_phone: LEAD_PHONE, lead_address: "not given" },
        PHONE_IDENTITY
      );
      expect(found).toBe("");
      expect(calls.filter((c) => c.startsWith("ai_flow_runs.limit"))).toHaveLength(2);
      expect(errorSpy).toHaveBeenCalledWith(
        "lead address inherit: prior run fallback lookup",
        { message: "fallback boom" }
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("a fallback query returning null data returns empty", async () => {
    const calls: string[] = [];
    const client = sequencedRunsFake(
      [
        { data: [], error: null },
        { data: null, error: null }
      ],
      calls
    );
    const found = await inheritLeadAddressFromPriorRuns(
      client as never,
      "business-id",
      "run-id",
      { lead_phone: LEAD_PHONE, lead_address: "not given" },
      PHONE_IDENTITY
    );
    expect(found).toBe("");
    expect(calls.filter((c) => c.startsWith("ai_flow_runs.limit"))).toHaveLength(2);
  });

  it("the fallback is skipped for an email-only identity with no street", async () => {
    // Covers the !identity.phone10 early return at the fallback point:
    // an email-only identity never needs the unfiltered query.
    const calls: string[] = [];
    const client = sequencedRunsFake([{ data: [], error: null }], calls);
    const found = await inheritLeadAddressFromPriorRuns(
      client as never,
      "business-id",
      "run-id",
      { lead_email: "lead@example.com", lead_address: "not given" },
      EMAIL_IDENTITY
    );
    expect(found).toBe("");
    expect(calls.filter((c) => c.startsWith("ai_flow_runs.limit"))).toHaveLength(1);
  });

  it("the follow-up walk skips null steps and null branch arms", () => {
    // Covers the null guards in the walk, so a malformed flow shape
    // never throws and the scan keeps going.
    expect(flowHasFollowUpCall({ steps: [null, { type: "send_sms" }] } as never)).toBe(false);
    expect(
      flowHasFollowUpCall({
        steps: [
          {
            type: "branch",
            branches: [null],
            else: [{ type: "place_ai_call" }]
          }
        ]
      } as never)
    ).toBe(true);
    expect(
      flowHasFollowUpCall({
        steps: [
          {
            type: "branch",
            branches: null,
            else: [{ type: "follow_up_cadence" }]
          }
        ]
      } as never)
    ).toBe(true);
  });

  it("does not run the fallback when the filtered query finds the street", async () => {
    const calls: string[] = [];
    const client = filteringFakeSupabase(
      [priorRow({ lead_phone: LEAD_PHONE, lead_address: STREET })],
      calls
    );
    const street = await inheritLeadAddressFromPriorRuns(
      client as never,
      "business-id",
      "run-id",
      { lead_phone: LEAD_PHONE, lead_address: "not given" },
      PHONE_IDENTITY
    );
    expect(street).toBe(STREET);
    expect(calls.filter((c) => c === "from:ai_flow_runs")).toHaveLength(1);
  });

  it("an unsafe email with no phone makes no query at all", async () => {
    const calls: string[] = [];
    const client = fakeSupabase({ calls });
    const street = await inheritLeadAddressFromPriorRuns(
      client as never,
      "business-id",
      "run-id",
      { lead_email: "a,b@example.com" },
      { phone10: "", phoneE164: "", email: "a,b@example.com" }
    );
    expect(street).toBe("");
    expect(calls).not.toContain("from:ai_flow_runs");
  });

  it("a 10-digit-only identity queries the 10-digit arm", async () => {
    const calls: string[] = [];
    const client = fakeSupabase({
      priorRows: [priorRow({ lead_phone: "4805551212", lead_address: STREET })],
      calls
    });
    const street = await inheritLeadAddressFromPriorRuns(
      client as never,
      "business-id",
      "run-id",
      { lead_phone: "4805551212" },
      { phone10: "4805551212", phoneE164: "", email: "" }
    );
    expect(street).toBe(STREET);
    const orCall = calls.find((c) => c.includes("ai_flow_runs.limit"));
    expect(orCall).toContain("context->vars->>lead_phone.eq.4805551212");
  });

  it("a tag_changed trigger with no contact_email resolves phone and email from the row", async () => {
    const calls: string[] = [];
    const client = fakeSupabase({
      contactByPhone: { customer_e164: LEAD_PHONE, email: "lead@example.com" },
      calls
    });
    const identity = await resolveLeadIdentityForInherit(client as never, "business-id", {}, {
      channel: "tag_changed",
      from: LEAD_PHONE
    });
    expect(identity).toEqual({
      phone10: "4805551212",
      phoneE164: "+14805551212",
      email: "lead@example.com"
    });
  });

  it("an email-key trigger.from falls back to a plain customer_e164 match and fills the email", async () => {
    const calls: string[] = [];
    const client = fakeSupabase({
      contactByPhone: { customer_e164: "email:lead@example.com", email: "lead@example.com" },
      calls
    });
    const identity = await resolveLeadIdentityForInherit(client as never, "business-id", {}, {
      channel: "tag_changed",
      from: "email:lead@example.com"
    });
    expect(identity).toEqual({ phone10: "", phoneE164: "", email: "lead@example.com" });
    expect(calls.some((c) => c.includes("eq:customer_e164,email:lead@example.com"))).toBe(true);
  });

  it("an email-keyed contact row never fills the phone (lrPY)", async () => {
    // Bugbot lrPY: fillIdentityFromContactRow ran phoneKey on
    // customer_e164 without checking isEmailContactKey, so an email key
    // whose address holds 10+ digits was treated as that phone and
    // inherit could attach another lead's street.
    const calls: string[] = [];
    const client = fakeSupabase({
      contactById: {
        customer_e164: "email:lead5551234567@example.com",
        email: "lead5551234567@example.com"
      },
      calls
    });
    const identity = await resolveLeadIdentityForInherit(client as never, "business-id", {
      __lead_contact_id: "contact-row-id"
    });
    expect(identity).toEqual({
      phone10: "",
      phoneE164: "",
      email: "lead5551234567@example.com"
    });
  });

  it("a contact row with a non-E.164 phone fills phone10 without an E.164 form", async () => {
    // Covers the normalizeE164-miss arm inside fillIdentityFromContactRow.
    const calls: string[] = [];
    const client = fakeSupabase({
      contactById: { customer_e164: "4420712345678" },
      calls
    });
    const identity = await resolveLeadIdentityForInherit(client as never, "business-id", {
      __lead_contact_id: "contact-row-id"
    });
    expect(identity).toEqual({ phone10: "0712345678", phoneE164: "", email: "" });
  });

  it("an email lookup that returns no data falls back to the raw contact email", async () => {
    const calls: string[] = [];
    const client = fakeSupabase({ contactByPhone: null, contactsByEmail: null, calls });
    const identity = await resolveLeadIdentityForInherit(client as never, "business-id", {}, TAG_TRIGGER);
    expect(identity).toEqual({
      phone10: "4805551212",
      phoneE164: "+14805551212",
      email: "lead@example.com"
    });
  });

  it("a long digit-only trigger key fills phone10 without an E.164 form", async () => {
    const calls: string[] = [];
    const client = fakeSupabase({ contactByPhone: null, calls });
    const identity = await resolveLeadIdentityForInherit(client as never, "business-id", {}, {
      channel: "tag_changed",
      from: "4420712345678"
    });
    expect(identity).toEqual({ phone10: "0712345678", phoneE164: "", email: "" });
  });

  it("a contact row without a phone still fills the email", async () => {
    const calls: string[] = [];
    const client = fakeSupabase({ contactById: { email: "lead@example.com" }, calls });
    const identity = await resolveLeadIdentityForInherit(client as never, "business-id", {
      __lead_contact_id: "contact-row-id"
    });
    expect(identity).toEqual({ phone10: "", phoneE164: "", email: "lead@example.com" });
  });

  it("a contact row without an email still fills the phone", async () => {
    const calls: string[] = [];
    const client = fakeSupabase({ contactById: { customer_e164: LEAD_PHONE }, calls });
    const identity = await resolveLeadIdentityForInherit(client as never, "business-id", {
      __lead_contact_id: "contact-row-id"
    });
    expect(identity).toEqual(PHONE_IDENTITY);
  });

  it("a contact-event trigger with a complete vars identity makes no contacts read", async () => {
    const exploding = {
      from: () => {
        throw new Error("must not query");
      }
    };
    const identity = await resolveLeadIdentityForInherit(exploding as never, "business-id", {
      lead_phone: LEAD_PHONE,
      lead_email: "lead@example.com"
    }, TAG_TRIGGER);
    expect(identity).toEqual({
      phone10: "4805551212",
      phoneE164: "+14805551212",
      email: "lead@example.com"
    });
  });

  it("a vars phone skips the trigger phone lookup but the trigger email lookup still fills the email", async () => {
    const calls: string[] = [];
    const client = fakeSupabase({
      contactsByEmail: [{ customer_e164: LEAD_PHONE, email: "lead@example.com" }],
      calls
    });
    const identity = await resolveLeadIdentityForInherit(client as never, "business-id", {
      lead_phone: LEAD_PHONE
    }, TAG_TRIGGER);
    expect(identity).toEqual({
      phone10: "4805551212",
      phoneE164: "+14805551212",
      email: "lead@example.com"
    });
    expect(calls).not.toContain("from:ai_flow_runs");
    expect(calls.some((c) => c.includes("ilike:email"))).toBe(true);
  });

  it("a contact-event trigger with no from still resolves from contact_email", async () => {
    const calls: string[] = [];
    const client = fakeSupabase({
      contactsByEmail: [{ customer_e164: LEAD_PHONE, email: "lead@example.com" }],
      calls
    });
    const identity = await resolveLeadIdentityForInherit(client as never, "business-id", {}, {
      channel: "tag_changed",
      contact_email: "lead@example.com"
    });
    expect(identity).toEqual({
      phone10: "4805551212",
      phoneE164: "+14805551212",
      email: "lead@example.com"
    });
  });

  it("find uses the identity override instead of the vars identity", () => {
    const rows = [priorRow({ lead_phone: LEAD_PHONE, lead_address: STREET })];
    expect(
      findInheritedStreetAddress({ lead_phone: OTHER_PHONE }, rows, PHONE_IDENTITY)
    ).toBe(STREET);
    expect(findInheritedStreetAddress({ lead_phone: LEAD_PHONE }, rows, {
      phone10: "",
      phoneE164: "",
      email: ""
    })).toBe("");
  });
});
