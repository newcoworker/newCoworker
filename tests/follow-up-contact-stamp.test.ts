import { afterEach, describe, expect, it, vi } from "vitest";
import { followUpStampThenTag } from "../supabase/functions/_shared/ai_flows/follow_up_contact_stamp";

const BIZ = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";
const RUN = "c8a55c1b-11e0-4545-80d4-76a9ef404926";
const CONTACT = "3173894d-8c70-4b6e-a72a-c69f7dd991f0";

type Step = { data?: unknown; error?: unknown };

function runDb(steps: Step[]) {
  const updates: Array<Record<string, unknown>> = [];
  const eqs: string[] = [];
  let n = 0;
  const take = () => steps[n++] ?? { data: null, error: { message: "no scripted step" } };
  return {
    updates,
    eqs,
    from(table: string) {
      if (table !== "ai_flow_runs") throw new Error(`unexpected table ${table}`);
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      builder.update = (payload: Record<string, unknown>) => {
        updates.push(payload);
        return builder;
      };
      builder.eq = (col: string, val: unknown) => {
        eqs.push(`${col}=${String(val)}`);
        return builder;
      };
      builder.select = chain;
      builder.maybeSingle = () => Promise.resolve(take());
      builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve(take()).then(resolve, reject);
      return builder;
    }
  };
}

function stampArgs(context: Record<string, unknown> = { vars: { lead_name: "Patrick Dobbs" } }) {
  return {
    businessId: BIZ,
    runId: RUN,
    revision: 4,
    context,
    contactId: CONTACT
  };
}

const logs: string[] = [];
const spy = vi.spyOn(console, "error").mockImplementation((message?: unknown) => {
  logs.push(String(message));
});

afterEach(() => {
  logs.length = 0;
  spy.mockClear();
});

function events(): Array<Record<string, unknown>> {
  return logs.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("followUpStampThenTag", () => {
  it("retries once on the new revision and merges only the contact id", async () => {
    const db = runDb([
      { data: [], error: null },
      {
        data: {
          revision: 9,
          context: { kept: "yes", vars: { lead_phone: "+19709855973", other: "stay" } }
        },
        error: null
      },
      { data: [{ id: RUN }], error: null }
    ]);
    let tags = 0;
    const result = await followUpStampThenTag(
      db,
      stampArgs({ stale: true, vars: { lead_name: "Patrick Dobbs" } }),
      async () => {
        tags += 1;
        return "tagged";
      }
    );
    expect(result).toBe("tagged");
    expect(tags).toBe(1);
    expect(db.updates).toHaveLength(2);
    expect(db.updates[1]?.context).toEqual({
      kept: "yes",
      vars: { lead_phone: "+19709855973", other: "stay", __lead_contact_id: CONTACT }
    });
    expect(JSON.stringify(db.updates[1]?.context)).not.toContain("stale");
    expect(db.eqs).toContain("revision=4");
    expect(db.eqs).toContain("revision=9");
    expect(db.eqs.filter((eq) => eq === `business_id=${BIZ}`).length).toBeGreaterThan(0);

    const bare = runDb([
      { data: [], error: null },
      { data: { revision: 5, context: null }, error: null },
      { data: [{ id: RUN }], error: null }
    ]);
    await followUpStampThenTag(bare, stampArgs(), async () => {
      tags += 1;
    });
    expect(bare.updates[1]?.context).toEqual({ vars: { __lead_contact_id: CONTACT } });

    const noVars = runDb([
      { data: [], error: null },
      { data: { revision: 6, context: { vars: "nope" } }, error: null },
      { data: [{ id: RUN }], error: null }
    ]);
    await followUpStampThenTag(noVars, stampArgs(), async () => {
      tags += 1;
    });
    expect(noVars.updates[1]?.context).toEqual({
      vars: { __lead_contact_id: CONTACT }
    });

    const textContext = runDb([
      { data: [], error: null },
      { data: { revision: 7, context: "nope" }, error: null },
      { data: [{ id: RUN }], error: null }
    ]);
    await followUpStampThenTag(textContext, stampArgs(), async () => {
      tags += 1;
    });
    expect(textContext.updates[1]?.context).toEqual({ vars: { __lead_contact_id: CONTACT } });
    expect(tags).toBe(4);
  });

  it("logs both failed attempts and still writes the tag", async () => {
    const db = runDb([
      { data: null, error: { message: "db down" } },
      { data: { revision: 8, context: { vars: { lead_name: "Patrick Dobbs" } } }, error: null },
      { data: [], error: {} }
    ]);
    let tags = 0;
    await followUpStampThenTag(db, stampArgs(), async () => {
      tags += 1;
    });
    expect(tags).toBe(1);
    expect(db.updates).toHaveLength(2);
    const failed = events().filter((event) => event.event === "follow_up_contact_id_stamp_failed");
    expect(failed).toEqual([
      {
        event: "follow_up_contact_id_stamp_failed",
        business_id: BIZ,
        run_id: RUN,
        contact_id: CONTACT,
        revision: 4,
        attempt: 1,
        message: "db down"
      },
      {
        event: "follow_up_contact_id_stamp_failed",
        business_id: BIZ,
        run_id: RUN,
        contact_id: CONTACT,
        revision: 8,
        attempt: 2,
        message: "[object Object]"
      }
    ]);
  });

  it("logs a failed re-read and still writes the tag", async () => {
    const denied = runDb([
      { data: [], error: null },
      { data: null, error: "gone" }
    ]);
    let tags = 0;
    await followUpStampThenTag(denied, stampArgs(), async () => {
      tags += 1;
    });
    expect(tags).toBe(1);
    expect(denied.updates).toHaveLength(1);
    expect(events()).toEqual([
      {
        event: "follow_up_contact_id_stamp_failed",
        business_id: BIZ,
        run_id: RUN,
        contact_id: CONTACT,
        revision: 4,
        attempt: 1,
        message: "revision moved"
      },
      {
        event: "follow_up_contact_id_stamp_reread_failed",
        business_id: BIZ,
        run_id: RUN,
        contact_id: CONTACT,
        message: "gone"
      }
    ]);

    logs.length = 0;
    const missing = runDb([
      { data: [], error: null },
      { data: null, error: null }
    ]);
    await followUpStampThenTag(missing, stampArgs(), async () => {
      tags += 1;
    });
    expect(tags).toBe(2);
    expect(missing.updates).toHaveLength(1);
    expect(events().some((event) => event.event === "follow_up_contact_id_stamp_reread_failed" && event.message === "run missing")).toBe(true);

    logs.length = 0;
    const badRevision = runDb([
      { data: [], error: null },
      { data: { revision: "9", context: { vars: {} } }, error: null }
    ]);
    await followUpStampThenTag(badRevision, stampArgs(), async () => {
      tags += 1;
    });
    expect(tags).toBe(3);
    expect(badRevision.updates).toHaveLength(1);
    expect(events().some((event) => event.event === "follow_up_contact_id_stamp_reread_failed")).toBe(true);
  });

  it("returns without a log when the first stamp lands", async () => {
    const db = runDb([{ data: [{ id: RUN }], error: null }]);
    let tags = 0;
    await followUpStampThenTag(db, stampArgs(), async () => {
      tags += 1;
    });
    expect(tags).toBe(1);
    expect(db.updates).toHaveLength(1);
    expect(events()).toEqual([]);
  });
});
