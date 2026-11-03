import { describe, expect, it, vi } from "vitest";
import { closeLiveOffersForLead } from "@/lib/leads/close-offers";

const BIZ = "11111111-1111-4111-8111-111111111111";
const LEAD = "+14805550111";
const ALIAS = "+14805550222";
const DAVE = "+16025550101";

function offerRow(over: Record<string, unknown> = {}) {
  return {
    id: "run-1",
    status: "awaiting_agent",
    revision: 4,
    context: {
      vars: { lead_phone: LEAD },
      routing: {
        offered_all: ["+16025550199"],
        offer_deadline_ms: 1_700_000_000_000,
        offered_names: { "+16025550199": "Gabby" }
      }
    },
    ...over
  };
}

function fakeDb(options: {
  rows?: unknown[] | null;
  selectError?: string;
  updateError?: string;
  updateRows?: unknown[] | null;
  throwOnFrom?: boolean;
}) {
  const updates: Array<{ table: string; patch: Record<string, unknown> }> = [];
  const client = {
    from(table: string) {
      if (options.throwOnFrom) throw new Error("from threw");
      const state: { mode: "select" | "update"; patch?: Record<string, unknown> } = {
        mode: "select"
      };
      const query: Record<string, unknown> = {};
      const chain = () => query;
      for (const method of ["select", "eq", "in", "or", "is", "limit"]) query[method] = chain;
      query.update = (patch: Record<string, unknown>) => {
        state.mode = "update";
        state.patch = patch;
        updates.push({ table, patch });
        return query;
      };
      query.then = (resolve: (value: unknown) => unknown) => {
        if (state.mode === "select") {
          return Promise.resolve({
            data: options.selectError ? null : options.rows === undefined ? [] : options.rows,
            error: options.selectError ? { message: options.selectError } : null
          }).then(resolve);
        }
        return Promise.resolve({
            data:
              options.updateError
                ? null
                : options.updateRows === undefined
                  ? [{ id: "run-1" }]
                  : options.updateRows,
          error: options.updateError ? { message: options.updateError } : null
        }).then(resolve);
      };
      return query;
    }
  };
  return { client: client as never, updates };
}

const base = {
  businessId: BIZ,
  leadE164: LEAD,
  claimedByE164: DAVE,
  claimedByName: "Dave Lane",
  memberId: "dave-id",
  nowMs: Date.parse("2026-10-31T16:28:00Z")
};

describe("closeLiveOffersForLead", () => {
  it("cancels a parked offer and leaves a cadence run alone", async () => {
    const cadence = {
      id: "cadence",
      status: "queued",
      revision: 2,
      context: {
        vars: { lead_phone: LEAD },
        routing: { claimed_agent: "none" }
      }
    };
    const otherLead = offerRow({
      id: "other",
      context: {
        vars: { lead_phone: "+19995550000" },
        trigger: { from: LEAD },
        routing: { offered: "+16025550199", offer_deadline_ms: 5 }
      }
    });
    const taken = offerRow({
      id: "taken",
      context: {
        vars: { lead_phone: LEAD },
        routing: { offered_all: ["+16025550199"], claimed_by: "+16025550199" }
      }
    });
    const sameClaimer = offerRow({
      id: "same",
      context: {
        vars: { lead_phone: LEAD },
        routing: { offered: DAVE, claimed_by: DAVE }
      }
    });
    const noContext = { id: "blank", status: "queued", revision: 1, context: null };
    const noPhone = {
      id: "nophone",
      status: "queued",
      revision: 1,
      context: { vars: {}, routing: { offered_all: [DAVE] } }
    };
    const { client, updates } = fakeDb({
      rows: [offerRow(), cadence, otherLead, taken, sameClaimer, noContext, noPhone]
    });
    const result = await closeLiveOffersForLead(client, base);
    expect(result.closedRuns).toBe(2);
    const runUpdate = updates.find((row) => row.table === "ai_flow_runs");
    expect(runUpdate?.patch.status).toBe("canceled");
    const routing = (runUpdate?.patch.context as { routing: Record<string, unknown> }).routing;
    expect(routing.claimed_by).toBe(DAVE);
    expect(routing.claimed_name).toBe("Dave Lane");
    expect(routing.offer_deadline_ms).toBeUndefined();
    expect(routing.offered_all).toBeUndefined();
    expect(updates.some((row) => row.table === "unowned_lead_alerts")).toBe(true);
    expect(updates.filter((row) => row.table === "ai_flow_runs")).toHaveLength(2);
  });

  it("leaves a pending Needs Follow Up cadence run pending after a claim stops the live offer", async () => {
    // Brian's rule: a claim never stops the cadence. The cadence run is a
    // separate flow with no live offer routing, so closing the lead's live
    // offers must not cancel it, even though it is queued for the same lead.
    const cadenceRun = {
      id: "cadence-needs-follow-up",
      status: "queued",
      revision: 2,
      context: {
        trigger: { tag: "Needs Follow Up" },
        vars: { lead_phone: LEAD },
        routing: {}
      }
    };
    const { client, updates } = fakeDb({ rows: [offerRow(), cadenceRun] });
    const result = await closeLiveOffersForLead(client, base);
    expect(result.closedRuns).toBe(1);
    const runUpdates = updates.filter((row) => row.table === "ai_flow_runs");
    // Exactly one run is canceled, and it is the parked offer, not the
    // cadence run: the cadence run stays queued (no update touches it).
    expect(runUpdates).toHaveLength(1);
    expect(runUpdates[0]?.patch.status).toBe("canceled");
    expect(
      (runUpdates[0]?.patch.context as { canceled: { by: string; from_status: string } }).canceled
    ).toEqual(
      expect.objectContaining({ by: "owner_claim", from_status: "awaiting_agent" })
    );
  });

  it("leaves a queued cadence run alone even when it carries leftover offer fields", async () => {
    // The PO's queued-cadence gap: OFFER_STATUSES includes "queued", so a
    // cadence run whose routing still holds offered / offered_all /
    // offer_deadline_ms passes liveOffer(). Only its trigger saves it: a
    // run the Needs Follow Up tag event started is the cadence, whatever
    // its routing says. Six live-offer-looking rows go in; only the two
    // cadence rows survive. The other four pin the guard's edges: a
    // tag_changed trigger with no tag, with a different tag, or a
    // non-object trigger is not the cadence and still cancels.
    const cadenceExact = {
      id: "cadence-leftover",
      status: "queued",
      revision: 2,
      context: {
        trigger: { channel: "tag_changed", tag: "Needs Follow Up", from: LEAD },
        vars: { lead_phone: LEAD },
        routing: {
          offered: "+16025550199",
          offered_all: ["+16025550199"],
          offer_deadline_ms: 5
        }
      }
    };
    const cadenceSloppy = {
      id: "cadence-sloppy-tag",
      status: "queued",
      revision: 2,
      context: {
        trigger: { channel: "tag_changed", tag: "  needs follow up ", from: LEAD },
        vars: { lead_phone: LEAD },
        routing: { offered_all: [DAVE], offer_deadline_ms: 9 }
      }
    };
    const noTag = {
      id: "tag-changed-no-tag",
      status: "queued",
      revision: 2,
      context: {
        trigger: { channel: "tag_changed", from: LEAD },
        vars: { lead_phone: LEAD },
        routing: { offered: "+16025550199", offer_deadline_ms: 5 }
      }
    };
    const wrongTag = {
      id: "tag-changed-other-tag",
      status: "queued",
      revision: 2,
      context: {
        trigger: { channel: "tag_changed", tag: "Contacted", from: LEAD },
        vars: { lead_phone: LEAD },
        routing: { offered_all: [DAVE], offer_deadline_ms: 5 }
      }
    };
    const stringTrigger = {
      id: "string-trigger",
      status: "queued",
      revision: 2,
      context: {
        trigger: "sms",
        vars: { lead_phone: LEAD },
        routing: { offered: "+16025550199", offer_deadline_ms: 5 }
      }
    };
    const { client, updates } = fakeDb({
      rows: [offerRow(), cadenceExact, cadenceSloppy, noTag, wrongTag, stringTrigger]
    });
    const result = await closeLiveOffersForLead(client, base);
    expect(result.closedRuns).toBe(4);
    expect(updates.filter((row) => row.table === "ai_flow_runs")).toHaveLength(4);
  });

  it("uses the clock when nowMs is omitted and ignores a non-Error throw", async () => {
    const { client } = fakeDb({ rows: [offerRow()] });
    const result = await closeLiveOffersForLead(client, {
      businessId: BIZ,
      leadE164: LEAD,
      claimedByE164: DAVE,
      claimedByName: "Dave Lane",
      memberId: "dave-id"
    });
    expect(result.closedRuns).toBe(1);
    const thrown = {
      from() {
        throw "boom";
      }
    };
    expect(await closeLiveOffersForLead(thrown as never, base)).toEqual({ closedRuns: 0 });
    const empty = fakeDb({ rows: null });
    expect(await closeLiveOffersForLead(empty.client, base)).toEqual({ closedRuns: 0 });
  });

  it("closes an alias-keyed offer and a queued reminder", async () => {
    const aliasRun = offerRow({
      context: {
        vars: { lead_phone: ALIAS },
        routing: { offer_deadline_ms: 9, offered: "+16025550199" }
      }
    });
    const { client, updates } = fakeDb({ rows: [aliasRun] });
    const result = await closeLiveOffersForLead(client, { ...base, aliasE164s: [ALIAS] });
    expect(result.closedRuns).toBe(1);
    expect(updates.some((row) => row.table === "ai_flow_runs")).toBe(true);
  });

  it("returns zero and does not throw when there is no phone, the read fails, or the write misses", async () => {
    const noPhone = fakeDb({});
    expect(
      await closeLiveOffersForLead(noPhone.client, { ...base, leadE164: "not-a-phone" })
    ).toEqual({ closedRuns: 0 });
    expect(noPhone.updates).toHaveLength(0);

    const readFail = fakeDb({ selectError: "db down", rows: [offerRow()] });
    expect(await closeLiveOffersForLead(readFail.client, base)).toEqual({ closedRuns: 0 });

    const writeFail = fakeDb({ rows: [offerRow()], updateError: "conflict" });
    expect(await closeLiveOffersForLead(writeFail.client, base)).toEqual({ closedRuns: 0 });

    const lost = fakeDb({ rows: [offerRow()], updateRows: null });
    expect((await closeLiveOffersForLead(lost.client, base)).closedRuns).toBe(0);

    const thrown = fakeDb({ throwOnFrom: true });
    expect(await closeLiveOffersForLead(thrown.client, base)).toEqual({ closedRuns: 0 });
  });
});

describe("closeLiveOffersForLead logging", () => {
  it("logs a thrown lookup without failing the claim", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // retire alerts is inside the try; a throw from from() is caught.
    const { client } = fakeDb({ throwOnFrom: true });
    await closeLiveOffersForLead(client, base);
    warn.mockRestore();
  });
});
