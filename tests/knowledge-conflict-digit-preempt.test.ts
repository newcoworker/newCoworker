/**
 * A bare "1" or "2" from the owner after a knowledge-conflict text is not
 * a lead claim. The decision lives next to the inbound webhook so the
 * digit handler can skip it and the owner SMS turn can answer.
 */
import { describe, expect, it, vi } from "vitest";
import {
  conflictAlertPreemptsBareDigit,
  knowledgeConflictStillOpen,
  newestActiveOfferOrApprovalAtMs,
  ownerKnowledgeConflictPreemptsDigit,
  readLatestKnowledgeConflictAlert,
  readLatestOwnerPromptAtMs
} from "../supabase/functions/_shared/knowledge_conflict_reply";

const BIZ = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const FROM = "+16025550100";
const ALERT_AT = "2026-12-02T15:00:00.000Z";
const ALERT_MS = Date.parse(ALERT_AT);

type Scripted = { data?: unknown; error?: unknown };

function chainDb(byTable: Record<string, Scripted[]>) {
  const queues: Record<string, Scripted[]> = Object.fromEntries(
    Object.entries(byTable).map(([key, value]) => [key, [...value]])
  );
  return {
    from(table: string) {
      const pop = () => Promise.resolve(queues[table]?.shift() ?? { data: null, error: null });
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      for (const method of ["select", "eq", "in", "is", "not", "order", "limit", "gt", "contains", "filter"]) {
        builder[method] = chain;
      }
      builder.maybeSingle = () => pop();
      builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        pop().then(resolve, reject);
      return builder;
    }
  };
}

function alertRow(overrides: Record<string, unknown> = {}) {
  return {
    created_at: ALERT_AT,
    payload: { recipient: FROM, conflict_ids: ["conflict-phone"] },
    ...overrides
  };
}

describe("conflictAlertPreemptsBareDigit", () => {
  const alert = { atMs: ALERT_MS, conflictIds: ["conflict-phone"] };

  it("yields to a newer offer and keeps the digit when the conflict text is newest", () => {
    expect(
      conflictAlertPreemptsBareDigit({
        owner: true, // pragma: allowlist secret
        alert,
        conflictStillOpen: true, // pragma: allowlist secret
        newestOfferAtMs: null
      })
    ).toBe(true); // pragma: allowlist secret
    expect(
      conflictAlertPreemptsBareDigit({
        owner: true, // pragma: allowlist secret
        alert,
        conflictStillOpen: true, // pragma: allowlist secret
        newestOfferAtMs: ALERT_MS
      })
    ).toBe(true); // pragma: allowlist secret
    expect(
      conflictAlertPreemptsBareDigit({
        owner: true, // pragma: allowlist secret
        alert,
        conflictStillOpen: true, // pragma: allowlist secret
        newestOfferAtMs: ALERT_MS - 1
      })
    ).toBe(true); // pragma: allowlist secret
    expect(
      conflictAlertPreemptsBareDigit({
        owner: true, // pragma: allowlist secret
        alert,
        conflictStillOpen: true, // pragma: allowlist secret
        newestOfferAtMs: ALERT_MS + 1
      })
    ).toBe(false);
    expect(
      conflictAlertPreemptsBareDigit({
        owner: false,
        alert,
        conflictStillOpen: true, // pragma: allowlist secret
        newestOfferAtMs: null
      })
    ).toBe(false);
    expect(
      conflictAlertPreemptsBareDigit({
        owner: true, // pragma: allowlist secret
        alert: null,
        conflictStillOpen: true, // pragma: allowlist secret
        newestOfferAtMs: null
      })
    ).toBe(false);
    expect(
      conflictAlertPreemptsBareDigit({
        owner: true, // pragma: allowlist secret
        alert,
        conflictStillOpen: false,
        newestOfferAtMs: null
      })
    ).toBe(false);
  });
});

describe("readLatestKnowledgeConflictAlert", () => {
  it("returns null for a sender that is not a phone number", async () => {
    const db = { from: () => { throw new Error("should not query"); } };
    expect(await readLatestKnowledgeConflictAlert(db, BIZ, "nope")).toBeNull();
  });

  it("reads the newest matching SMS from central and skips the rest", async () => {
    const db = chainDb({
      businesses: [{ data: { data_residency_mode: "supabase" }, error: null }],
      notifications: [
        {
          data: [
            alertRow({ payload: null }),
            alertRow({ payload: "x" }),
            alertRow({ payload: { recipient: 5 } }),
            alertRow({ payload: { recipient: "+14805550000", conflict_ids: ["other"] } }),
            alertRow({ created_at: "" }),
            alertRow({ created_at: "not-a-date" }),
            alertRow({ created_at: Number.POSITIVE_INFINITY }),
            alertRow({ created_at: { at: 1 } }),
            alertRow({
              created_at: "2026-12-01T00:00:00.000Z",
              payload: { recipient: "(602) 555-0100", conflict_ids: [1, "  ", "older"] }
            }),
            alertRow({
              created_at: "2026-12-01T12:00:00.000Z",
              payload: { recipient: FROM }
            }),
            alertRow({
              created_at: "2026-12-01T13:00:00.000Z",
              payload: { recipient: FROM, conflict_ids: "nope" }
            }),
            alertRow({ created_at: ALERT_MS }),
            alertRow({ created_at: "2026-11-01T00:00:00.000Z" }),
            alertRow({ created_at: ALERT_AT, payload: { recipient: FROM, conflict_ids: ["later-but-equal"] } })
          ],
          error: null
        }
      ]
    });
    const hit = await readLatestKnowledgeConflictAlert(db, BIZ, FROM);
    expect(hit).toEqual({ atMs: ALERT_MS, conflictIds: ["conflict-phone"] });
  });

  it("returns null when central has no rows, and unreadable when the read fails", async () => {
    const empty = chainDb({
      businesses: [{ data: null, error: null }],
      notifications: [{ data: null, error: null }]
    });
    expect(await readLatestKnowledgeConflictAlert(empty, `${BIZ}-empty`, FROM)).toBeNull();

    const failed = chainDb({
      businesses: [{ data: { data_residency_mode: "supabase" }, error: null }],
      notifications: [{ data: null, error: { message: "down" } }]
    });
    expect(await readLatestKnowledgeConflictAlert(failed, `${BIZ}-fail`, FROM)).toBe("unreadable");
  });

  it("uses the box rows when the tenant is on vps, and treats a failed box read as unreadable", async () => {
    const rows = await readLatestKnowledgeConflictAlert(chainDb({}), BIZ, FROM, {
      isVps: async () => true, // pragma: allowlist secret
      readBox: async () => [alertRow({ created_at: "2026-12-03T00:00:00.000Z" })]
    });
    expect(rows).toEqual({
      atMs: Date.parse("2026-12-03T00:00:00.000Z"),
      conflictIds: ["conflict-phone"]
    });
    expect(
      await readLatestKnowledgeConflictAlert(chainDb({}), BIZ, FROM, {
        isVps: async () => true, // pragma: allowlist secret
        readBox: async () => null
      })
    ).toBe("unreadable");
  });

  it("falls through to the real box reader when no token is confirmed", async () => {
    const db = chainDb({
      vps_gateway_tokens: [{ data: null, error: null }]
    });
    expect(
      await readLatestKnowledgeConflictAlert(db, "cccccccc-cccc-4ccc-8ccc-cccccccccccc", FROM, {
        isVps: async () => true // pragma: allowlist secret
      })
    ).toBe("unreadable");
  });
});

describe("knowledgeConflictStillOpen", () => {
  it("is open when a named conflict or any conflict is still open", async () => {
    const named = chainDb({
      knowledge_conflicts: [{ data: [{ id: "conflict-phone" }], error: null }]
    });
    expect(await knowledgeConflictStillOpen(named, BIZ, ["conflict-phone"])).toBe(true); // pragma: allowlist secret
    const anyOpen = chainDb({
      knowledge_conflicts: [{ data: [], error: null }]
    });
    expect(await knowledgeConflictStillOpen(anyOpen, BIZ, [])).toBe(false);
    const nullData = chainDb({
      knowledge_conflicts: [{ data: null, error: null }]
    });
    expect(await knowledgeConflictStillOpen(nullData, BIZ, [])).toBe(false);
  });

  it("is unreadable when the query errors or throws", async () => {
    const failed = chainDb({
      knowledge_conflicts: [{ data: null, error: { message: "down" } }]
    });
    expect(await knowledgeConflictStillOpen(failed, BIZ, ["conflict-phone"])).toBe("unreadable");
    expect(
      await knowledgeConflictStillOpen(
        { from: () => { throw "string blast"; } },
        BIZ,
        []
      )
    ).toBe("unreadable");
  });
});

describe("readLatestOwnerPromptAtMs", () => {
  it("reads the central prompt, including a missing or unusable stamp", async () => {
    const stamped = chainDb({
      businesses: [{ data: { data_residency_mode: "supabase" }, error: null }],
      sms_owner_reply_prompts: [{ data: { created_at: ALERT_AT }, error: null }]
    });
    expect(await readLatestOwnerPromptAtMs(stamped, `${BIZ}-prompt`)).toBe(ALERT_MS);

    const missing = chainDb({
      businesses: [{ data: null, error: null }],
      sms_owner_reply_prompts: [{ data: null, error: null }]
    });
    expect(await readLatestOwnerPromptAtMs(missing, `${BIZ}-prompt-none`)).toBeNull();

    const bad = chainDb({
      businesses: [{ data: { data_residency_mode: "supabase" }, error: null }],
      sms_owner_reply_prompts: [{ data: { created_at: "nope" }, error: null }]
    });
    expect(await readLatestOwnerPromptAtMs(bad, `${BIZ}-prompt-bad`)).toBeNull();

    const failed = chainDb({
      businesses: [{ data: { data_residency_mode: "supabase" }, error: null }],
      sms_owner_reply_prompts: [{ data: null, error: { message: "down" } }]
    });
    expect(await readLatestOwnerPromptAtMs(failed, `${BIZ}-prompt-fail`)).toBe("unreadable");
  });

  it("reads the box prompt and treats a failed box read as unreadable", async () => {
    expect(
      await readLatestOwnerPromptAtMs(chainDb({}), BIZ, {
        isVps: async () => true, // pragma: allowlist secret
        readBox: async () => [{ created_at: 1_700_000_000_000 }]
      })
    ).toBe(1_700_000_000_000);
    expect(
      await readLatestOwnerPromptAtMs(chainDb({}), BIZ, {
        isVps: async () => true, // pragma: allowlist secret
        readBox: async () => []
      })
    ).toBeNull();
    expect(
      await readLatestOwnerPromptAtMs(chainDb({}), BIZ, {
        isVps: async () => true, // pragma: allowlist secret
        readBox: async () => [{ created_at: Number.NaN }]
      })
    ).toBeNull();
    expect(
      await readLatestOwnerPromptAtMs(chainDb({ vps_gateway_tokens: [{ data: null, error: null }] }), "dddddddd-dddd-4ddd-8ddd-dddddddddddd", {
        isVps: async () => true // pragma: allowlist secret
      })
    ).toBe("unreadable");
    expect(
      await readLatestOwnerPromptAtMs(chainDb({}), BIZ, {
        isVps: async () => true, // pragma: allowlist secret
        readBox: async () => null
      })
    ).toBe("unreadable");
  });
});

describe("newestActiveOfferOrApprovalAtMs", () => {
  const offerMs = ALERT_MS + 5_000;
  const alertMs = ALERT_MS + 10_000;
  const bookingMs = ALERT_MS + 20_000;
  const promptMs = ALERT_MS + 30_000;

  it("returns the newest clock across offers, alerts, bookings, and the owner prompt", async () => {
    const at = await newestActiveOfferOrApprovalAtMs(chainDb({}), BIZ, FROM, ALERT_AT, {
      prompts: async () => ({ ok: true, atMs: null }), // pragma: allowlist secret
      alerts: async () => ({
        ok: true, // pragma: allowlist secret
        alerts: [
          { alertId: "a", leadE164: FROM, leadLabel: null, promptedAt: null },
          { alertId: "b", leadE164: FROM, leadLabel: null, promptedAt: new Date(alertMs).toISOString() }
        ]
      }),
      bookings: async () => ({
        ok: true, // pragma: allowlist secret
        claims: [
          {
            offerId: "b1",
            dedupeClaimId: "d",
            summary: null,
            startLocal: null,
            attendeeName: null,
            promptedAt: "not-a-date"
          },
          {
            offerId: "b2",
            dedupeClaimId: "d2",
            summary: null,
            startLocal: null,
            attendeeName: null,
            promptedAt: new Date(bookingMs).toISOString()
          }
        ]
      }),
      ownerPromptAtMs: async () => offerMs
    });
    expect(at).toBe(bookingMs);
  });

  it("returns null when every clock is empty", async () => {
    const at = await newestActiveOfferOrApprovalAtMs(chainDb({}), BIZ, FROM, ALERT_AT, {
      prompts: async () => ({ ok: true, atMs: null }), // pragma: allowlist secret
      alerts: async () => ({ ok: true, alerts: [] }), // pragma: allowlist secret
      bookings: async () => ({ ok: true, claims: [] }), // pragma: allowlist secret
      ownerPromptAtMs: async () => null
    });
    expect(at).toBeNull();
  });

  it("is unreadable when any clock cannot be read", async () => {
    const base = {
      prompts: async () => ({ ok: true as const, atMs: null }), // pragma: allowlist secret
      alerts: async () => ({ ok: true as const, alerts: [] }), // pragma: allowlist secret
      bookings: async () => ({ ok: true as const, claims: [] }), // pragma: allowlist secret
      ownerPromptAtMs: async () => null as number | null
    };
    expect(
      await newestActiveOfferOrApprovalAtMs(chainDb({}), BIZ, FROM, ALERT_AT, {
        ...base,
        prompts: async () => ({ ok: false })
      })
    ).toBe("unreadable");
    expect(
      await newestActiveOfferOrApprovalAtMs(chainDb({}), BIZ, FROM, ALERT_AT, {
        ...base,
        alerts: async () => ({ ok: false })
      })
    ).toBe("unreadable");
    expect(
      await newestActiveOfferOrApprovalAtMs(chainDb({}), BIZ, FROM, ALERT_AT, {
        ...base,
        bookings: async () => ({ ok: false })
      })
    ).toBe("unreadable");
    expect(
      await newestActiveOfferOrApprovalAtMs(chainDb({}), BIZ, FROM, ALERT_AT, {
        ...base,
        ownerPromptAtMs: async () => "unreadable"
      })
    ).toBe("unreadable");
  });

  it("reads the live tables when no clocks are injected", async () => {
    const db = chainDb({
      ai_flow_runs: [
        {
          data: [
            {
              status: "awaiting_agent",
              updated_at: ALERT_AT,
              context: { routing: { offered: FROM, last_offer_sms_at_ms: offerMs } }
            }
          ],
          error: null
        },
        { data: [], error: null }
      ],
      sms_owner_reply_prompts: [
        { data: null, error: null },
        { data: { created_at: new Date(promptMs).toISOString() }, error: null }
      ],
      unowned_lead_alerts: [
        {
          data: [
            {
              id: "a",
              lead_e164: FROM,
              lead_label: null,
              recipients: [FROM],
              claimed_at: null,
              expires_at: "2099-01-01T00:00:00.000Z",
              created_at: new Date(alertMs).toISOString()
            },
            {
              id: "b",
              lead_e164: FROM,
              lead_label: null,
              recipients: [FROM],
              claimed_at: null,
              expires_at: "2099-01-01T00:00:00.000Z",
              created_at: null
            }
          ],
          error: null
        }
      ],
      booking_claim_offers: [{ data: [], error: null }],
      businesses: [{ data: { data_residency_mode: "supabase" }, error: null }]
    });
    expect(await newestActiveOfferOrApprovalAtMs(db, `${BIZ}-live`, FROM, ALERT_AT)).toBe(promptMs);

    const down = chainDb({
      ai_flow_runs: [{ data: null, error: { message: "down" } }]
    });
    expect(await newestActiveOfferOrApprovalAtMs(down, BIZ, FROM, ALERT_AT)).toBe("unreadable");
  });
});

describe("ownerKnowledgeConflictPreemptsDigit", () => {
  const alert = { atMs: ALERT_MS, conflictIds: ["conflict-phone"] };
  const owner = async () => ({ owner: true, readFailed: false }); // pragma: allowlist secret

  it("does not preempt when the sender is not the owner or a read fails", async () => {
    expect(
      await ownerKnowledgeConflictPreemptsDigit(chainDb({}), BIZ, FROM, {
        isOwner: async () => ({ owner: false, readFailed: true }) // pragma: allowlist secret
      })
    ).toBe(false);
    expect(
      await ownerKnowledgeConflictPreemptsDigit(chainDb({}), BIZ, FROM, {
        isOwner: async () => ({ owner: false, readFailed: false })
      })
    ).toBe(false);
    expect(
      await ownerKnowledgeConflictPreemptsDigit(chainDb({}), BIZ, FROM, {
        isOwner: owner,
        readAlert: async () => "unreadable"
      })
    ).toBe(false);
    expect(
      await ownerKnowledgeConflictPreemptsDigit(chainDb({}), BIZ, FROM, {
        isOwner: owner,
        readAlert: async () => null
      })
    ).toBe(false);
    expect(
      await ownerKnowledgeConflictPreemptsDigit(chainDb({}), BIZ, FROM, {
        isOwner: owner,
        readAlert: async () => alert,
        stillOpen: async () => "unreadable"
      })
    ).toBe(false);
    expect(
      await ownerKnowledgeConflictPreemptsDigit(chainDb({}), BIZ, FROM, {
        isOwner: owner,
        readAlert: async () => alert,
        stillOpen: async () => false
      })
    ).toBe(false);
    expect(
      await ownerKnowledgeConflictPreemptsDigit(chainDb({}), BIZ, FROM, {
        isOwner: owner,
        readAlert: async () => alert,
        stillOpen: async () => true, // pragma: allowlist secret
        newestOfferAtMs: async () => "unreadable"
      })
    ).toBe(false);
  });

  it("preempts when the conflict text is newer than the offer, and yields when the offer is newer", async () => {
    expect(
      await ownerKnowledgeConflictPreemptsDigit(chainDb({}), BIZ, FROM, {
        isOwner: owner,
        readAlert: async () => alert,
        stillOpen: async () => true, // pragma: allowlist secret
        newestOfferAtMs: async () => null,
        now: () => ALERT_MS
      })
    ).toBe(true); // pragma: allowlist secret
    expect(
      await ownerKnowledgeConflictPreemptsDigit(chainDb({}), BIZ, FROM, {
        isOwner: owner,
        readAlert: async () => alert,
        stillOpen: async () => true, // pragma: allowlist secret
        newestOfferAtMs: async () => ALERT_MS + 1
      })
    ).toBe(false);
  });

  it("returns false when a lookup throws, whether the throw is an Error or not", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(
      await ownerKnowledgeConflictPreemptsDigit(chainDb({}), BIZ, FROM, {
        isOwner: async () => {
          throw new Error("boom");
        }
      })
    ).toBe(false);
    expect(
      await ownerKnowledgeConflictPreemptsDigit(chainDb({}), BIZ, FROM, {
        isOwner: async () => {
          throw "string blast";
        }
      })
    ).toBe(false);
    errorSpy.mockRestore();
  });

  it("preempts a real owner reply when the conflict SMS is the newest prompt", async () => {
    const db = chainDb({
      business_telnyx_settings: [{ data: { forward_to_e164: FROM }, error: null }],
      notification_preferences: [{ data: { phone_number: FROM }, error: null }],
      businesses: [
        { data: { phone: null }, error: null },
        { data: { data_residency_mode: "supabase" }, error: null },
        { data: { data_residency_mode: "supabase" }, error: null }
      ],
      notifications: [{ data: [alertRow()], error: null }],
      knowledge_conflicts: [{ data: [{ id: "conflict-phone" }], error: null }],
      ai_flow_runs: [
        { data: [], error: null },
        { data: [], error: null }
      ],
      sms_owner_reply_prompts: [
        { data: null, error: null },
        { data: null, error: null }
      ],
      unowned_lead_alerts: [{ data: [], error: null }],
      booking_claim_offers: [{ data: [], error: null }]
    });
    expect(await ownerKnowledgeConflictPreemptsDigit(db, `${BIZ}-e2e`, FROM)).toBe(true); // pragma: allowlist secret
  });
});
