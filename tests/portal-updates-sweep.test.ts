import { describe, expect, it, vi, beforeEach } from "vitest";

// The tag-write hooks have their own suites; here we only assert they are
// invoked with the right arguments, in the shared-mechanism shape.
const applyGoalEvent = vi.fn(async (..._args: unknown[]) => ({ jumpedRuns: 0 }));
const enqueueContactEventRuns = vi.fn(async (..._args: unknown[]) => 0);
const staffNumberCheck = vi.fn(
  async (..._args: unknown[]) => ({ staff: false, readFailed: false })
);
const systemLog = vi.fn(async (..._args: unknown[]) => {});
vi.mock("../supabase/functions/_shared/ai_flows/goal_events.ts", () => ({
  applyGoalEvent: (...args: unknown[]) => applyGoalEvent(...args)
}));
vi.mock("../supabase/functions/_shared/ai_flows/contact_events.ts", async (importOriginal) => {
  const orig = await importOriginal<
    typeof import("../supabase/functions/_shared/ai_flows/contact_events.ts")
  >();
  return {
    ...orig,
    enqueueContactEventRuns: (...args: unknown[]) => enqueueContactEventRuns(...args)
  };
});
vi.mock("../supabase/functions/_shared/ai_flows/staff_numbers.ts", () => ({
  staffNumberCheck: (...args: unknown[]) => staffNumberCheck(...args)
}));
vi.mock("../supabase/functions/_shared/system_log.ts", () => ({
  systemLog: (...args: unknown[]) => systemLog(...args)
}));

import {
  applyPortalTagChange,
  claimPendingPortalUpdates,
  enqueuePortalUpdate,
  enqueuePortalUpdateForTransition,
  executePortalBrowse,
  findContactPartnerLinks,
  findPortalContact,
  PORTAL_MAX_ATTEMPTS,
  portalUpdateContactKey,
  portalWritebackEnabled,
  portalWritebackEnabledBusinessIds,
  processPortalUpdate,
  recordPartnerLink,
  runPortalUpdateSweep,
  storePortalScreenshot,
  supersedeOlderPortalUpdates,
  type PortalUpdateRow
} from "../supabase/functions/_shared/portal_updates";

const NOW = Date.parse("2026-11-20T12:00:00.000Z");
const BIZ = "biz-a";
const BIZ_OFF = "biz-off";
const RUN = "11111111-1111-1111-1111-111111111111";
const FLOW = "22222222-2222-2222-2222-222222222222";
const CONTACT_ID = "33333333-3333-3333-3333-333333333333";
const PHONE = "+14805551234";
const EMAIL = "jim@example.com";
const LEAD_URL = "https://www.referralexchange.com/leads/123";

type Scripted = { data?: unknown; error?: unknown } | { throw: unknown };

function makeDb(results: Scripted[]) {
  const calls: Array<{ table: string; name: string; args: unknown[] }> = [];
  const tables: string[] = [];
  let idx = 0;
  const from = (table: string) => {
    tables.push(table);
    const builder: Record<string, unknown> = {};
    for (const m of [
      "select",
      "update",
      "insert",
      "upsert",
      "eq",
      "in",
      "or",
      "order",
      "range",
      "limit",
      "lte",
      "ilike",
      "maybeSingle"
    ]) {
      builder[m] = (...args: unknown[]) => {
        calls.push({ table, name: m, args });
        return builder;
      };
    }
    builder["then"] = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
      const r = results[idx++] ?? { data: null, error: { message: "unscripted query" } };
      if ("throw" in r) return Promise.reject(r.throw).then(resolve, reject);
      return Promise.resolve({
        data: "data" in r ? r.data : null,
        error: (r as { error?: unknown }).error ?? null
      }).then(resolve, reject);
    };
    return builder;
  };
  const storageUpload = vi.fn(
    async (..._args: unknown[]): Promise<{ error: { message: string } | null }> => ({
      error: null
    })
  );
  const db = {
    from,
    storage: { from: (_bucket: string) => ({ upload: storageUpload }) }
  };
  return { db, calls, tables, storageUpload };
}

const contactRow = (over: Record<string, unknown> = {}) => ({
  id: CONTACT_ID,
  tags: ["Needs Follow Up"],
  type: "customer",
  customer_e164: PHONE,
  alias_e164s: [],
  email: EMAIL,
  ...over
});

const linkRow = (over: Record<string, unknown> = {}) => ({
  partner: "referral_exchange",
  lead_url: LEAD_URL,
  external_id: "123",
  ...over
});

const updateRow = (over: Record<string, unknown> = {}): PortalUpdateRow => ({
  id: "44444444-4444-4444-4444-444444444444",
  business_id: BIZ,
  run_id: RUN,
  flow_id: FLOW,
  contact_id: null,
  partner: null,
  state: "nurture",
  reason: "paused",
  conversion_kind: null,
  reached: false,
  first_name: "Jim",
  next_touch_at: "2026-12-20T09:00:00.000Z",
  lead_phone: PHONE,
  lead_email: EMAIL,
  lead_url: null,
  idempotency_key: `${RUN}:nurture:none`,
  status: "pending",
  attempts: 0,
  next_attempt_at: null,
  planned_actions: null,
  last_error: null,
  screenshot_path: null,
  dry_run: false,
  stop_tag: null,
  created_at: "2026-11-20T11:00:00.000Z",
  ...over
});

const okFetch = (body: Record<string, unknown>) =>
  (async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body)
  })) as unknown as typeof fetch;

beforeEach(() => {
  applyGoalEvent.mockClear();
  enqueueContactEventRuns.mockClear();
  staffNumberCheck.mockClear();
  staffNumberCheck.mockResolvedValue({ staff: false, readFailed: false });
  systemLog.mockClear();
});

describe("portalWritebackEnabled", () => {
  it("reads the flag, defaulting off on a missing row, an error, or a throw", async () => {
    const { db } = makeDb([{ data: { portal_status_writeback_enabled: true } }]);
    expect(await portalWritebackEnabled(db, BIZ)).toBe(true);
    const off = makeDb([{ data: { portal_status_writeback_enabled: false } }]);
    expect(await portalWritebackEnabled(off.db, BIZ)).toBe(false);
    const missing = makeDb([{ data: null }]);
    expect(await portalWritebackEnabled(missing.db, BIZ)).toBe(false);
    const err = makeDb([{ data: null, error: { message: "boom" } }]);
    expect(await portalWritebackEnabled(err.db, BIZ)).toBe(false);
    const throwing = makeDb([{ throw: new Error("down") }]);
    expect(await portalWritebackEnabled(throwing.db, BIZ)).toBe(false);
  });
});

describe("findPortalContact", () => {
  it("returns null with no usable key, without querying", async () => {
    const { db, calls } = makeDb([]);
    expect(await findPortalContact(db, BIZ, null, null)).toBeNull();
    expect(await findPortalContact(db, BIZ, "", "  ")).toBeNull();
    expect(calls).toEqual([]);
  });

  it("finds a contact by phone, alias-aware, and by email fallback", async () => {
    const { db } = makeDb([{ data: contactRow() }]);
    expect(await findPortalContact(db, BIZ, PHONE, null)).toEqual(contactRow());
    const byEmail = makeDb([{ data: contactRow() }]);
    expect(await findPortalContact(byEmail.db, BIZ, null, EMAIL)).toEqual(contactRow());
  });

  it("returns null on a read error or a throw", async () => {
    const err = makeDb([{ data: null, error: { message: "boom" } }]);
    expect(await findPortalContact(err.db, BIZ, PHONE, null)).toBeNull();
    const throwing = makeDb([{ throw: new Error("down") }]);
    expect(await findPortalContact(throwing.db, BIZ, PHONE, null)).toBeNull();
  });
});

describe("findContactPartnerLinks", () => {
  it("returns the contact and its links", async () => {
    const { db } = makeDb([{ data: contactRow() }, { data: [linkRow()] }]);
    const out = await findContactPartnerLinks(db, BIZ, PHONE, null);
    expect(out.contact).toEqual(contactRow());
    expect(out.links).toEqual([
      { partner: "referral_exchange", leadUrl: LEAD_URL, externalId: "123" }
    ]);
  });

  it("returns no links when the contact is missing or the links read fails", async () => {
    const noContact = makeDb([{ data: null }]);
    expect(await findContactPartnerLinks(noContact.db, BIZ, PHONE, null)).toEqual({
      contact: null,
      links: []
    });
    const linksErr = makeDb([
      { data: contactRow() },
      { data: null, error: { message: "boom" } }
    ]);
    const out = await findContactPartnerLinks(linksErr.db, BIZ, PHONE, null);
    expect(out).toEqual({ contact: contactRow(), links: [] });
    const linksThrow = makeDb([{ data: contactRow() }, { throw: new Error("down") }]);
    expect(await findContactPartnerLinks(linksThrow.db, BIZ, PHONE, null)).toEqual({
      contact: contactRow(),
      links: []
    });
  });

  it("drops malformed link rows", async () => {
    const { db } = makeDb([
      { data: contactRow() },
      { data: [linkRow(), { partner: "realtor", lead_url: LEAD_URL }, { partner: "clever" }] }
    ]);
    const out = await findContactPartnerLinks(db, BIZ, PHONE, null);
    expect(out.links).toHaveLength(1);
  });
});

describe("recordPartnerLink", () => {
  it("refuses an unknown partner, a missing URL, or a missing contact", async () => {
    const { db, calls } = makeDb([]);
    expect(
      await recordPartnerLink(db, {
        businessId: BIZ,
        partner: null,
        leadUrl: LEAD_URL,
        externalId: "",
        phone: PHONE,
        email: null
      })
    ).toEqual({ written: false, reason: "unknown_partner" });
    expect(
      await recordPartnerLink(db, {
        businessId: BIZ,
        partner: "referral_exchange",
        leadUrl: "  ",
        externalId: "",
        phone: PHONE,
        email: null
      })
    ).toEqual({ written: false, reason: "no_url" });
    expect(calls).toEqual([]);
    const noContact = makeDb([{ data: null }]);
    expect(
      await recordPartnerLink(noContact.db, {
        businessId: BIZ,
        partner: "referral_exchange",
        leadUrl: LEAD_URL,
        externalId: "",
        phone: PHONE,
        email: null
      })
    ).toEqual({ written: false, reason: "no_contact" });
  });

  it("upserts the link on the contact, and logs a failed write", async () => {
    const { db, calls } = makeDb([{ data: contactRow() }, { data: null, error: null }]);
    expect(
      await recordPartnerLink(db, {
        businessId: BIZ,
        partner: "referral_exchange",
        leadUrl: LEAD_URL,
        externalId: "123",
        phone: PHONE,
        email: null
      })
    ).toEqual({ written: true });
    expect(calls.filter((c) => c.table === "contact_partner_links")).toHaveLength(1);
    expect(calls.find((c) => c.name === "upsert")?.args[0]).toMatchObject({
      business_id: BIZ,
      contact_id: CONTACT_ID,
      partner: "referral_exchange",
      lead_url: LEAD_URL,
      external_id: "123"
    });
    const failing = makeDb([
      { data: contactRow() },
      { data: null, error: { message: "denied" } }
    ]);
    expect(
      await recordPartnerLink(failing.db, {
        businessId: BIZ,
        partner: "referral_exchange",
        leadUrl: LEAD_URL,
        externalId: "",
        phone: PHONE,
        email: null
      })
    ).toEqual({ written: false, reason: "write_failed" });
    expect(systemLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ event: "portal_partner_link_write_failed" })
    );
    const throwing = makeDb([{ data: contactRow() }, { throw: new Error("down") }]);
    expect(
      await recordPartnerLink(throwing.db, {
        businessId: BIZ,
        partner: "referral_exchange",
        leadUrl: LEAD_URL,
        externalId: "",
        phone: PHONE,
        email: null
      })
    ).toEqual({ written: false, reason: "write_failed" });
  });
});

describe("enqueuePortalUpdate", () => {
  const input = {
    businessId: BIZ,
    runId: RUN,
    flowId: FLOW,
    state: "ended" as const,
    reason: "not_interested",
    reached: true,
    firstName: "Jim",
    nextTouchAt: null,
    leadPhone: PHONE,
    leadEmail: EMAIL,
    links: [{ partner: "referral_exchange" as const, leadUrl: LEAD_URL }]
  };

  it("enqueues one row per link, and one partner-less row with no links", async () => {
    const { db, calls } = makeDb([{ data: null, error: null }]);
    expect(await enqueuePortalUpdate(db, input)).toEqual({ enqueued: 1, duplicates: 0 });
    expect(calls.find((c) => c.name === "insert")?.args[0]).toMatchObject({
      business_id: BIZ,
      run_id: RUN,
      state: "ended",
      partner: "referral_exchange",
      idempotency_key: `${RUN}:ended:referral_exchange`,
      status: "pending"
    });
    const noLinks = makeDb([{ data: null, error: null }]);
    expect(await enqueuePortalUpdate(noLinks.db, { ...input, links: [] })).toEqual({
      enqueued: 1,
      duplicates: 0
    });
    expect(noLinks.calls.find((c) => c.name === "insert")?.args[0]).toMatchObject({
      partner: null,
      idempotency_key: `${RUN}:ended:none`
    });
  });

  it("counts a 23505 repeat as a duplicate, and throws on any other error", async () => {
    const dup = makeDb([{ data: null, error: { code: "23505", message: "dup" } }]);
    expect(await enqueuePortalUpdate(dup.db, input)).toEqual({ enqueued: 0, duplicates: 1 });
    const failing = makeDb([{ data: null, error: { code: "500", message: "boom" } }]);
    await expect(enqueuePortalUpdate(failing.db, input)).rejects.toThrow(
      "portal_updates enqueue: boom"
    );
  });

  it("stores a custom stop tag on the enqueued row, and null for a blank one", async () => {
    const { db, calls } = makeDb([{ data: null, error: null }]);
    expect(await enqueuePortalUpdate(db, { ...input, stopTag: "Sold" })).toEqual({
      enqueued: 1,
      duplicates: 0
    });
    expect(calls.find((c) => c.name === "insert")?.args[0]).toMatchObject({
      stop_tag: "Sold"
    });
    const blank = makeDb([{ data: null, error: null }]);
    expect(await enqueuePortalUpdate(blank.db, { ...input, stopTag: "   " })).toEqual({
      enqueued: 1,
      duplicates: 0
    });
    expect(blank.calls.find((c) => c.name === "insert")?.args[0]).toMatchObject({
      stop_tag: null
    });
  });
});

describe("enqueuePortalUpdateForTransition", () => {
  const input = {
    businessId: BIZ,
    runId: RUN,
    flowId: FLOW,
    transition: "ended" as const,
    reason: "not_interested",
    reached: true,
    firstName: "Jim",
    nextTouchAt: null,
    leadPhone: PHONE,
    leadEmail: EMAIL,
    conversionKind: undefined
  };

  it("maps entered to nurture and enqueues per link found", async () => {
    const { db } = makeDb([
      { data: { portal_status_writeback_enabled: true } },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: null, error: null }
    ]);
    const out = await enqueuePortalUpdateForTransition(db, {
      ...input,
      transition: "entered",
      reason: "paused"
    });
    expect(out).toEqual({ enqueued: 1, duplicates: 0 });
  });

  it("queues nothing when the flag is off, without reading links", async () => {
    const { db, calls } = makeDb([{ data: { portal_status_writeback_enabled: false } }]);
    const out = await enqueuePortalUpdateForTransition(db, input);
    expect(out).toEqual({ enqueued: 0, duplicates: 0 });
    expect(calls.filter((c) => c.table !== "business_configs")).toEqual([]);
    expect(calls).toHaveLength(3);
  });

  it("queues nothing when the flag read fails", async () => {
    const { db } = makeDb([{ data: null, error: { message: "boom" } }]);
    expect(await enqueuePortalUpdateForTransition(db, input)).toEqual({
      enqueued: 0,
      duplicates: 0
    });
  });

  it("never throws: a failed enqueue is logged and swallowed", async () => {
    const { db } = makeDb([
      { data: { portal_status_writeback_enabled: true } },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: null, error: { code: "500", message: "boom" } }
    ]);
    expect(await enqueuePortalUpdateForTransition(db, input)).toEqual({
      enqueued: 0,
      duplicates: 0
    });
    expect(systemLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ event: "portal_transition_enqueue_failed" })
    );
  });
});

describe("portalWritebackEnabledBusinessIds", () => {
  it("returns the set of flag-on business ids, dropping malformed rows", async () => {
    const { db } = makeDb([
      {
        data: [
          { business_id: BIZ },
          { business_id: BIZ_OFF },
          { business_id: 42 },
          { business_id: null },
          {}
        ]
      }
    ]);
    expect(await portalWritebackEnabledBusinessIds(db)).toEqual(new Set([BIZ, BIZ_OFF]));
  });

  it("returns an empty set on an error, a throw, or a non-array page", async () => {
    const err = makeDb([{ data: null, error: { message: "boom" } }]);
    expect(await portalWritebackEnabledBusinessIds(err.db)).toEqual(new Set());
    const throwing = makeDb([{ throw: new Error("down") }]);
    expect(await portalWritebackEnabledBusinessIds(throwing.db)).toEqual(new Set());
    const noPage = makeDb([{ data: null }]);
    expect(await portalWritebackEnabledBusinessIds(noPage.db)).toEqual(new Set());
  });
});

describe("portalUpdateContactKey", () => {
  it("prefers the contact id, then the normalized phone, then the email", () => {
    expect(portalUpdateContactKey(updateRow({ contact_id: CONTACT_ID }))).toBe(
      `id:${CONTACT_ID}`
    );
    expect(portalUpdateContactKey(updateRow({ lead_phone: "(480) 555-1234" }))).toBe(
      "phone:+14805551234"
    );
    expect(
      portalUpdateContactKey(updateRow({ lead_phone: null, lead_email: "JIM@Example.com" }))
    ).toBe("email:jim@example.com");
    expect(
      portalUpdateContactKey(updateRow({ lead_phone: "555-1234", lead_email: EMAIL }))
    ).toBe("email:jim@example.com");
    expect(portalUpdateContactKey(updateRow({ lead_phone: null, lead_email: null }))).toBeNull();
  });
});

describe("supersedeOlderPortalUpdates", () => {
  it("keeps only the latest update per contact and partner, superseding the rest", async () => {
    const older = updateRow({
      id: "11111111-1111-1111-1111-111111111111",
      created_at: "2026-11-20T10:00:00.000Z"
    });
    const latest = updateRow({
      id: "22222222-2222-2222-2222-222222222222",
      created_at: "2026-11-20T11:00:00.000Z"
    });
    const otherContact = updateRow({
      id: "33333333-3333-3333-3333-333333333333",
      lead_phone: "+14805551235"
    });
    const { db, calls } = makeDb([{ data: null, error: null }]);
    const out = await supersedeOlderPortalUpdates(db, [older, latest, otherContact], NOW);
    expect(out.kept).toEqual([latest, otherContact]);
    expect(out.superseded).toEqual([older]);
    const update = calls.find(
      (c) => c.table === "portal_updates" && c.name === "update"
    );
    expect(update?.args[0]).toMatchObject({ status: "superseded", last_error: "superseded" });
    expect(calls.find((c) => c.name === "in")?.args).toEqual(["id", [older.id]]);
  });

  it("breaks a created_at tie by id, and leaves ungrouped rows alone", async () => {
    const first = updateRow({
      id: "11111111-1111-1111-1111-111111111111",
      created_at: "2026-11-20T11:00:00.000Z"
    });
    const second = updateRow({
      id: "22222222-2222-2222-2222-222222222222",
      created_at: "2026-11-20T11:00:00.000Z"
    });
    const third = updateRow({
      id: "33333333-3333-3333-3333-333333333333",
      created_at: "2026-11-20T11:00:00.000Z"
    });
    const noKey = updateRow({
      id: "44444444-4444-4444-4444-444444444444",
      lead_phone: null,
      lead_email: null
    });
    const { db } = makeDb([{ data: null, error: null }]);
    const out = await supersedeOlderPortalUpdates(db, [third, first, second, noKey], NOW);
    expect(out.kept).toEqual([noKey, third]);
    expect(out.superseded).toEqual([second, first]);
  });

  it("keeps the latest of three updates for the same contact", async () => {
    const oldest = updateRow({
      id: "11111111-1111-1111-1111-111111111111",
      created_at: "2026-11-20T10:00:00.000Z"
    });
    const middle = updateRow({
      id: "22222222-2222-2222-2222-222222222222",
      created_at: "2026-11-20T11:00:00.000Z"
    });
    const latest = updateRow({
      id: "33333333-3333-3333-3333-333333333333",
      created_at: "2026-11-20T12:00:00.000Z"
    });
    const { db } = makeDb([{ data: null, error: null }]);
    const out = await supersedeOlderPortalUpdates(db, [latest, middle, oldest], NOW);
    expect(out.kept).toEqual([latest]);
    expect(out.superseded).toEqual([middle, oldest]);
  });

  it("keeps everything when the supersede write errors or throws", async () => {
    const rows = [
      updateRow({
        id: "11111111-1111-1111-1111-111111111111",
        created_at: "2026-11-20T10:00:00.000Z"
      }),
      updateRow({
        id: "22222222-2222-2222-2222-222222222222",
        created_at: "2026-11-20T11:00:00.000Z"
      })
    ];
    const errDb = makeDb([{ data: null, error: { message: "boom" } }]);
    expect(await supersedeOlderPortalUpdates(errDb.db, rows, NOW)).toEqual({
      kept: rows,
      superseded: []
    });
    const throwDb = makeDb([{ throw: new Error("down") }]);
    expect(await supersedeOlderPortalUpdates(throwDb.db, rows, NOW)).toEqual({
      kept: rows,
      superseded: []
    });
  });
});

describe("claimPendingPortalUpdates", () => {
  it("claims only rows the conditional update actually moved", async () => {
    const row = updateRow();
    const { db } = makeDb([{ data: [] }, { data: [row] }, { data: [row] }]);
    expect(await claimPendingPortalUpdates(db, 25, NOW)).toEqual([row]);
  });

  it("reclaims a row stuck in processing for 15 minutes or more", async () => {
    const stale = updateRow({ status: "processing" });
    const { db, calls } = makeDb([
      { data: [stale] },
      { data: [] },
      { data: [stale] }
    ]);
    expect(await claimPendingPortalUpdates(db, 25, NOW)).toEqual([stale]);
    const lte = calls.filter((c) => c.name === "lte");
    expect(lte).toHaveLength(2);
    for (const call of lte) {
      expect(call.args[0]).toBe("updated_at");
      expect(call.args[1]).toBe(new Date(NOW - 15 * 60_000).toISOString());
    }
  });

  it("increments attempts when reclaiming a stuck row", async () => {
    const stale = updateRow({ status: "processing", attempts: 0 });
    const { db, calls } = makeDb([
      { data: [stale] },
      { data: [] },
      { data: [{ ...stale, attempts: 1 }] }
    ]);
    expect(await claimPendingPortalUpdates(db, 25, NOW)).toEqual([
      { ...stale, attempts: 1 }
    ]);
    const update = calls.find((c) => c.name === "update");
    expect(update?.args[0]).toEqual({
      status: "processing",
      attempts: 1,
      updated_at: new Date(NOW).toISOString()
    });
  });

  it("fails a stuck row after PORTAL_MAX_ATTEMPTS instead of reclaiming it", async () => {
    const stale = updateRow({
      status: "processing",
      attempts: PORTAL_MAX_ATTEMPTS - 1
    });
    const { db, calls } = makeDb([
      { data: [stale] },
      { data: [] },
      { data: [{ ...stale, status: "failed", attempts: PORTAL_MAX_ATTEMPTS }] }
    ]);
    expect(await claimPendingPortalUpdates(db, 25, NOW)).toEqual([
      { ...stale, status: "failed", attempts: PORTAL_MAX_ATTEMPTS }
    ]);
    const update = calls.find((c) => c.name === "update");
    expect(update?.args[0]).toEqual({
      status: "failed",
      attempts: PORTAL_MAX_ATTEMPTS,
      last_error: "retry_exhausted: stuck_in_processing",
      updated_at: new Date(NOW).toISOString()
    });
  });

  it("returns nothing when the exhausted reclaim update returns no rows", async () => {
    const stale = updateRow({
      status: "processing",
      attempts: PORTAL_MAX_ATTEMPTS - 1
    });
    const emptyPage = makeDb([{ data: [stale] }, { data: [] }, { data: [] }]);
    expect(await claimPendingPortalUpdates(emptyPage.db, 25, NOW)).toEqual([]);
    const nullPage = makeDb([{ data: [stale] }, { data: [] }, { data: null }]);
    expect(await claimPendingPortalUpdates(nullPage.db, 25, NOW)).toEqual([]);
  });

  it("claims nothing for an empty business set, without querying", async () => {
    const { db, calls } = makeDb([]);
    expect(await claimPendingPortalUpdates(db, 25, NOW, new Set())).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("scopes the claim to the given businesses", async () => {
    const row = updateRow();
    const { db, calls } = makeDb([{ data: [] }, { data: [row] }, { data: [row] }]);
    expect(await claimPendingPortalUpdates(db, 25, NOW, new Set([BIZ]))).toEqual([row]);
    const ins = calls.filter((c) => c.name === "in");
    expect(ins).toHaveLength(3);
    expect(ins[0].args).toEqual(["business_id", [BIZ]]);
    expect(ins[1].args).toEqual(["business_id", [BIZ]]);
    expect(ins[2].args).toEqual(["id", [row.id]]);
  });

  it("returns nothing on a read error, an empty page, a claim error, or a throw", async () => {
    const staleErr = makeDb([{ data: null, error: { message: "boom" } }]);
    expect(await claimPendingPortalUpdates(staleErr.db, 25, NOW)).toEqual([]);
    const pendingErr = makeDb([{ data: [] }, { data: null, error: { message: "boom" } }]);
    expect(await claimPendingPortalUpdates(pendingErr.db, 25, NOW)).toEqual([]);
    const empty = makeDb([{ data: [] }, { data: [] }]);
    expect(await claimPendingPortalUpdates(empty.db, 25, NOW)).toEqual([]);
    const claimErr = makeDb([
      { data: [] },
      { data: [updateRow()] },
      { data: null, error: { message: "boom" } }
    ]);
    expect(await claimPendingPortalUpdates(claimErr.db, 25, NOW)).toEqual([]);
    const throwing = makeDb([{ throw: new Error("down") }]);
    expect(await claimPendingPortalUpdates(throwing.db, 25, NOW)).toEqual([]);
  });

  it("returns the pending rows when the stale reclaim write fails", async () => {
    const stale = updateRow({
      id: "11111111-1111-1111-1111-111111111111",
      status: "processing"
    });
    const fresh = updateRow();
    const { db } = makeDb([
      { data: [stale] },
      { data: [fresh] },
      { data: [fresh] },
      { data: null, error: { message: "boom" } }
    ]);
    expect(await claimPendingPortalUpdates(db, 25, NOW)).toEqual([fresh]);
  });

  it("returns only the pending rows when the stale reclaim write returns no page", async () => {
    const stale = updateRow({
      id: "11111111-1111-1111-1111-111111111111",
      status: "processing"
    });
    const fresh = updateRow();
    const { db } = makeDb([
      { data: [stale] },
      { data: [fresh] },
      { data: [fresh] },
      { data: null }
    ]);
    expect(await claimPendingPortalUpdates(db, 25, NOW)).toEqual([fresh]);
  });

  it("returns nothing when the claim page or the claim write is not an array", async () => {
    const noPage = makeDb([{ data: null, error: null }, { data: null, error: null }]);
    expect(await claimPendingPortalUpdates(noPage.db, 25, NOW)).toEqual([]);
    const noClaim = makeDb([
      { data: [] },
      { data: [updateRow()] },
      { data: null }
    ]);
    expect(await claimPendingPortalUpdates(noClaim.db, 25, NOW)).toEqual([]);
  });

  it("drops malformed rows", async () => {
    const row = updateRow();
    const { db } = makeDb([
      { data: [] },
      { data: [row, { id: 1, business_id: BIZ, state: "bogus" }] },
      { data: [row] }
    ]);
    expect(await claimPendingPortalUpdates(db, 25, NOW)).toEqual([row]);
  });
});

describe("executePortalBrowse", () => {
  const deps = {
    nowMs: NOW,
    renderUrl: "https://render.example/render",
    renderToken: "tok",
    fetchImpl: okFetch({ actionsCompleted: 5, finalUrl: LEAD_URL })
  };
  const input = {
    businessId: BIZ,
    url: LEAD_URL,
    integrationLabel: "Referral Exchange",
    actions: [
      { kind: "click_text", target: "Leave an update" },
      { kind: "click_text", target: "No interaction yet" },
      { kind: "click_text", target: "I am still trying to contact" },
      { kind: "fill_selector", target: 'textarea[name="message"]', valueTemplate: "x" },
      { kind: "click_selector", target: ".submit" }
    ] as never
  };

  it("posts the planned actions and reports success", async () => {
    const seen: Array<{ url: string; init: Record<string, unknown> }> = [];
    const fetchImpl = (async (url: string, init: Record<string, unknown>) => {
      seen.push({ url, init });
      return { ok: true, status: 200, text: async () => JSON.stringify({ actionsCompleted: 5, finalUrl: LEAD_URL }) };
    }) as unknown as typeof fetch;
    const out = await executePortalBrowse({ ...deps, fetchImpl }, input);
    expect(out).toEqual({ ok: true, finalUrl: LEAD_URL, actionsCompleted: 5 });
    expect(seen).toHaveLength(1);
    const body = JSON.parse(String(seen[0].init.body));
    expect(body).toMatchObject({
      url: LEAD_URL,
      businessId: BIZ,
      auth: { integrationLabel: "Referral Exchange" },
      screenshot: true
    });
    expect(body.actions).toHaveLength(5);
    expect(seen[0].init.headers).toMatchObject({ Authorization: "Bearer tok" });
  });

  it("refuses to call without a render URL", async () => {
    expect(await executePortalBrowse({ ...deps, renderUrl: null }, input)).toEqual({
      ok: false,
      kind: "transient",
      error: "render_not_configured"
    });
  });

  it("treats a fetch throw and a non-2xx as transient", async () => {
    const throwing = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    expect(await executePortalBrowse({ ...deps, fetchImpl: throwing }, input)).toEqual({
      ok: false,
      kind: "transient",
      error: "down"
    });
    const http = (async () => ({
      ok: false,
      status: 502,
      text: async () => "error code: 502"
    })) as unknown as typeof fetch;
    expect(await executePortalBrowse({ ...deps, fetchImpl: http }, input)).toEqual({
      ok: false,
      kind: "transient",
      error: "render_http_502"
    });
  });

  it("classifies render error codes the way browse_action does", async () => {
    const login = await executePortalBrowse(
      {
        ...deps,
        fetchImpl: okFetch({
          error: "login_failed",
          detail: "bad password",
          screenshotBase64: "aGVsbG8="
        })
      },
      input
    );
    expect(login).toEqual({
      ok: false,
      kind: "login",
      error: "login_failed: bad password",
      screenshotBase64: "aGVsbG8="
    });
    const action = await executePortalBrowse(
      { ...deps, fetchImpl: okFetch({ error: "action_failed", detail: "no such button" }) },
      input
    );
    expect(action).toEqual({
      ok: false,
      kind: "action",
      error: "action_failed: no such button"
    });
    const transient = await executePortalBrowse(
      { ...deps, fetchImpl: okFetch({ error: "render_failed", detail: "timeout" }) },
      input
    );
    expect(transient).toEqual({
      ok: false,
      kind: "transient",
      error: "render_failed: timeout"
    });
  });

  it("treats an unparseable body and a partial completion as failures", async () => {
    const garbage = (async () => ({
      ok: true,
      status: 200,
      text: async () => "{not json"
    })) as unknown as typeof fetch;
    expect(await executePortalBrowse({ ...deps, fetchImpl: garbage }, input)).toEqual({
      ok: false,
      kind: "transient",
      error: "unparseable_render_response"
    });
    const partial = await executePortalBrowse(
      { ...deps, fetchImpl: okFetch({ actionsCompleted: 3, finalUrl: LEAD_URL }) },
      input
    );
    expect(partial).toEqual({
      ok: false,
      kind: "action",
      error: "partial_actions: 3 of 5 completed"
    });
  });

  it("falls back to the global fetch when none is injected", async () => {
    const out = await executePortalBrowse(
      { nowMs: NOW, renderUrl: "http://127.0.0.1:1/render", renderToken: "" },
      input
    );
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.kind).toBe("transient");
  });
});

describe("storePortalScreenshot", () => {
  it("stores a failure shot and returns its path", async () => {
    const { db, storageUpload } = makeDb([]);
    expect(
      await storePortalScreenshot(db, BIZ, "row-1", Buffer.from("hello").toString("base64"))
    ).toBe(`portal-updates/${BIZ}/row-1.jpg`);
    expect(storageUpload).toHaveBeenCalledWith(
      `portal-updates/${BIZ}/row-1.jpg`,
      expect.any(Blob),
      { contentType: "image/jpeg", upsert: true }
    );
  });

  it("returns empty with no shot, a storage error, or a throw", async () => {
    const { db } = makeDb([]);
    expect(await storePortalScreenshot(db, BIZ, "row-1", undefined)).toBe("");
    const failing = makeDb([]);
    failing.storageUpload.mockResolvedValue({ error: { message: "denied" } });
    expect(
      await storePortalScreenshot(failing.db, BIZ, "row-1", Buffer.from("hello").toString("base64"))
    ).toBe("");
    const throwing = makeDb([]);
    throwing.storageUpload.mockRejectedValue(new Error("down"));
    expect(
      await storePortalScreenshot(throwing.db, BIZ, "row-1", Buffer.from("hello").toString("base64"))
    ).toBe("");
  });
});

describe("applyPortalTagChange", () => {
  const contact = contactRow();

  it("writes the tag change through the shared hooks, then persists a merge", async () => {
    const { db, calls } = makeDb([
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null }
    ]);
    const out = await applyPortalTagChange(db, {
      businessId: BIZ,
      contact,
      flowId: FLOW,
      runId: RUN,
      state: "nurture",
      nowMs: NOW
    });
    expect(out).toEqual({ applied: true, added: ["Nurture"], removed: ["Needs Follow Up"], droppedAtCap: [] });
    expect(applyGoalEvent).toHaveBeenCalledWith(db, BIZ, PHONE, {
      kind: "tag_added",
      tag: "Nurture",
      dedupeKey: `ce:portal:${RUN}:nurture:added`
    });
    expect(enqueueContactEventRuns).toHaveBeenCalledWith(
      db,
      BIZ,
      expect.objectContaining({
        kind: "tag_changed",
        tag: "Nurture",
        change: "added",
        sourceFlowId: FLOW,
        dedupeKey: `ce:portal:${RUN}:nurture:added`
      })
    );
    expect(enqueueContactEventRuns).toHaveBeenCalledWith(
      db,
      BIZ,
      expect.objectContaining({
        kind: "tag_changed",
        tag: "Needs Follow Up",
        change: "removed",
        sourceFlowId: FLOW,
        dedupeKey: `ce:portal:${RUN}:needs follow up:removed`
      })
    );
    const update = calls.find((c) => c.name === "update" && c.table === "contacts");
    expect(update?.args[0]).toMatchObject({ tags: ["Nurture"] });
  });

  it("skips staff contacts and reads that fail, and reports no change", async () => {
    const { db } = makeDb([]);
    staffNumberCheck.mockResolvedValueOnce({ staff: true, readFailed: false });
    expect(
      await applyPortalTagChange(db, {
        businessId: BIZ,
        contact,
        flowId: FLOW,
        runId: RUN,
        state: "nurture",
        nowMs: NOW
      })
    ).toEqual({ applied: false, reason: "staff_contact_protected" });
    staffNumberCheck.mockResolvedValueOnce({ staff: false, readFailed: true });
    expect(
      await applyPortalTagChange(db, {
        businessId: BIZ,
        contact,
        flowId: FLOW,
        runId: RUN,
        state: "nurture",
        nowMs: NOW
      })
    ).toEqual({ applied: false, reason: "staff_contact_protected" });
    expect(
      await applyPortalTagChange(db, {
        businessId: BIZ,
        contact: contactRow({ tags: ["Seller"] }),
        flowId: FLOW,
        runId: RUN,
        state: "ended",
        nowMs: NOW
      })
    ).toEqual({ applied: false, reason: "no_change" });
    expect(applyGoalEvent).not.toHaveBeenCalled();
    expect(enqueueContactEventRuns).not.toHaveBeenCalled();
  });

  it("still persists when the contact has no numbers to announce to", async () => {
    const { db } = makeDb([
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null }
    ]);
    const out = await applyPortalTagChange(db, {
      businessId: BIZ,
      contact: contactRow({ customer_e164: null, alias_e164s: null }),
      flowId: FLOW,
      runId: RUN,
      state: "nurture",
      nowMs: NOW
    });
    expect(out.applied).toBe(true);
    expect(applyGoalEvent).not.toHaveBeenCalled();
    expect(enqueueContactEventRuns).not.toHaveBeenCalled();
  });

  it("reports a failed re-read or a failed write", async () => {
    const rereadErr = makeDb([{ data: null, error: { message: "denied" } }]);
    expect(
      await applyPortalTagChange(rereadErr.db, {
        businessId: BIZ,
        contact,
        flowId: FLOW,
        runId: RUN,
        state: "nurture",
        nowMs: NOW
      })
    ).toEqual({ applied: false, reason: "contact_reread_failed: denied" });
    const writeErr = makeDb([
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: { message: "denied" } }
    ]);
    expect(
      await applyPortalTagChange(writeErr.db, {
        businessId: BIZ,
        contact,
        flowId: FLOW,
        runId: RUN,
        state: "nurture",
        nowMs: NOW
      })
    ).toEqual({ applied: false, reason: "contact_write_failed: denied" });
  });

  it("reports a tag dropped at the 25-tag cap", async () => {
    const full = Array.from({ length: 25 }, (_, i) => `Tag ${i}`);
    const { db } = makeDb([{ data: { tags: full } }, { data: null, error: null }]);
    const out = await applyPortalTagChange(db, {
      businessId: BIZ,
      contact: contactRow({ tags: full }),
      flowId: FLOW,
      runId: RUN,
      state: "nurture",
      nowMs: NOW
    });
    expect(out).toEqual({
      applied: true,
      added: [],
      removed: [],
      droppedAtCap: ["Nurture"]
    });
  });
});

describe("processPortalUpdate", () => {
  const deps = {
    nowMs: NOW,
    renderUrl: "https://render.example/render",
    renderToken: "tok",
    fetchImpl: okFetch({ actionsCompleted: 10, finalUrl: LEAD_URL })
  };

  it("posts a nurture update: link, tags, render, row", async () => {
    const { db, calls } = makeDb([
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const out = await processPortalUpdate(db, updateRow(), deps);
    expect(out).toEqual({
      outcome: "posted",
      rowId: updateRow().id,
      businessId: BIZ,
      partner: "referral_exchange"
    });
    expect(applyGoalEvent).toHaveBeenCalledTimes(1);
    expect(enqueueContactEventRuns).toHaveBeenCalledTimes(2);
    const rowUpdate = calls.filter((c) => c.table === "portal_updates" && c.name === "update");
    expect(rowUpdate).toHaveLength(1);
    expect(rowUpdate[0].args[0]).toMatchObject({ status: "posted" });
    expect((rowUpdate[0].args[0] as Record<string, unknown>).posted_at).toBe(
      new Date(NOW).toISOString()
    );
  });

  it("skips a missing contact or a missing link, logging the skip", async () => {
    const noContact = makeDb([{ data: null }, { data: null, error: null }]);
    expect(await processPortalUpdate(noContact.db, updateRow(), deps)).toEqual({
      outcome: "skipped",
      rowId: updateRow().id,
      businessId: BIZ,
      reason: "missing_contact"
    });
    expect(systemLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ event: "portal_update_skipped" })
    );
    systemLog.mockClear();
    const noLink = makeDb([
      { data: contactRow() },
      { data: contactRow() },
      { data: [] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    expect(await processPortalUpdate(noLink.db, updateRow(), deps)).toEqual({
      outcome: "skipped",
      rowId: updateRow().id,
      businessId: BIZ,
      reason: "missing_link"
    });
  });

  it("skips an ambiguous partner and an unsupported plan", async () => {
    const ambiguous = makeDb([
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow(), linkRow({ partner: "homelight" })] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    expect(await processPortalUpdate(ambiguous.db, updateRow(), deps)).toEqual({
      outcome: "skipped",
      rowId: updateRow().id,
      businessId: BIZ,
      reason: "ambiguous_partner"
    });
    const unsupported = makeDb([
      { data: contactRow() },
      { data: linkRow({ partner: "homelight" }) },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    expect(
      await processPortalUpdate(
        unsupported.db,
        updateRow({ partner: "homelight" }),
        deps
      )
    ).toEqual({
      outcome: "skipped",
      rowId: updateRow().id,
      businessId: BIZ,
      reason: "partner_not_supported"
    });
    const noKind = makeDb([
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    expect(
      await processPortalUpdate(
        noKind.db,
        updateRow({ state: "converted", reason: "converted" }),
        deps
      )
    ).toEqual({
      outcome: "skipped",
      rowId: updateRow().id,
      businessId: BIZ,
      reason: "conversion_kind_missing"
    });
  });

  it("resolves the contact by id when the row carries one, and a blank link URL skips", async () => {
    const byId = makeDb([
      { data: contactRow() },
      { data: linkRow({ lead_url: "   " }) },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    // Partner set on the row: contact by id, then the link read.
    const row = updateRow({ contact_id: CONTACT_ID, partner: "referral_exchange" });
    expect(await processPortalUpdate(byId.db, row, deps)).toEqual({
      outcome: "skipped",
      rowId: row.id,
      businessId: BIZ,
      reason: "missing_link"
    });
  });

  it("skips a Clever URL saved under the ReferralExchange label as host_mismatch", async () => {
    const { db } = makeDb([
      { data: contactRow() },
      { data: linkRow({ lead_url: "https://www.clever.com/leads/9", external_id: "9" }) },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const row = updateRow({ partner: "referral_exchange" });
    const out = await processPortalUpdate(db, row, deps);
    expect(out).toEqual({
      outcome: "skipped",
      rowId: row.id,
      businessId: BIZ,
      reason: "host_mismatch"
    });
  });

  it("applies the tag plan before skipping a missing link", async () => {
    const { db, calls } = makeDb([
      { data: contactRow() },
      { data: contactRow() },
      { data: [] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const out = await processPortalUpdate(db, updateRow(), deps);
    expect(out).toEqual({
      outcome: "skipped",
      rowId: updateRow().id,
      businessId: BIZ,
      reason: "missing_link"
    });
    // Tags first: Nurture added and Needs Follow Up dropped, before the
    // skip is written. The sweep is the only path that carries the
    // transition, so a skipped post must still tag the contact.
    expect(applyGoalEvent).toHaveBeenCalledTimes(1);
    expect(enqueueContactEventRuns).toHaveBeenCalledTimes(2);
    const contactUpdate = calls.filter((c) => c.table === "contacts" && c.name === "update");
    expect(contactUpdate).toHaveLength(1);
    expect(contactUpdate[0].args[0]).toMatchObject({ tags: ["Nurture"] });
    const contactIdx = calls.indexOf(contactUpdate[0]);
    const rowUpdate = calls.filter((c) => c.table === "portal_updates" && c.name === "update");
    expect(rowUpdate).toHaveLength(1);
    expect(rowUpdate[0].args[0]).toMatchObject({ status: "skipped" });
    expect(calls.indexOf(rowUpdate[0])).toBeGreaterThan(contactIdx);
  });

  it("applies the tag plan before skipping an unsupported partner", async () => {
    const { db, calls } = makeDb([
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow({ partner: "clever", lead_url: "https://www.clever.com/leads/9", external_id: "9" })] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const out = await processPortalUpdate(db, updateRow(), deps);
    expect(out).toEqual({
      outcome: "skipped",
      rowId: updateRow().id,
      businessId: BIZ,
      reason: "partner_not_supported"
    });
    expect(applyGoalEvent).toHaveBeenCalledTimes(1);
    expect(enqueueContactEventRuns).toHaveBeenCalledTimes(2);
    const contactUpdate = calls.filter((c) => c.table === "contacts" && c.name === "update");
    expect(contactUpdate).toHaveLength(1);
    expect(contactUpdate[0].args[0]).toMatchObject({ tags: ["Nurture"] });
  });

  it("applies the tag plan before skipping a host mismatch", async () => {
    const { db, calls } = makeDb([
      { data: contactRow() },
      { data: linkRow({ lead_url: "https://www.clever.com/leads/9", external_id: "9" }) },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const row = updateRow({ partner: "referral_exchange" });
    const out = await processPortalUpdate(db, row, deps);
    expect(out).toEqual({
      outcome: "skipped",
      rowId: row.id,
      businessId: BIZ,
      reason: "host_mismatch"
    });
    expect(applyGoalEvent).toHaveBeenCalledTimes(1);
    expect(enqueueContactEventRuns).toHaveBeenCalledTimes(2);
    const contactUpdate = calls.filter((c) => c.table === "contacts" && c.name === "update");
    expect(contactUpdate).toHaveLength(1);
    expect(contactUpdate[0].args[0]).toMatchObject({ tags: ["Nurture"] });
  });

  it("still tags first when a supported plan fails the render", async () => {
    const failingFetch = okFetch({ error: "render_failed", detail: "timeout" });
    const { db, calls } = makeDb([
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const out = await processPortalUpdate(db, updateRow(), { ...deps, fetchImpl: failingFetch });
    expect(out.outcome).toBe("failed");
    // The render failed, but the tag plan still ran first: the contact
    // carries the transition even though the portal post did not go out.
    expect(applyGoalEvent).toHaveBeenCalledTimes(1);
    const contactUpdate = calls.filter((c) => c.table === "contacts" && c.name === "update");
    expect(contactUpdate).toHaveLength(1);
    expect(contactUpdate[0].args[0]).toMatchObject({ tags: ["Nurture"] });
  });

  it("cannot tag a missing contact, and still logs the skip", async () => {
    const { db } = makeDb([{ data: null }, { data: null, error: null }]);
    const out = await processPortalUpdate(db, updateRow(), deps);
    expect(out).toEqual({
      outcome: "skipped",
      rowId: updateRow().id,
      businessId: BIZ,
      reason: "missing_contact"
    });
    expect(applyGoalEvent).not.toHaveBeenCalled();
    expect(enqueueContactEventRuns).not.toHaveBeenCalled();
  });

  it("still skips when the tag change fails, and reports the tag error", async () => {
    staffNumberCheck.mockResolvedValueOnce({ staff: true, readFailed: false });
    const { db, calls } = makeDb([
      { data: contactRow() },
      { data: contactRow() },
      { data: [] },
      { data: null, error: null }
    ]);
    const out = await processPortalUpdate(db, updateRow(), deps);
    expect(out).toEqual({
      outcome: "skipped",
      rowId: updateRow().id,
      businessId: BIZ,
      reason: "missing_link",
      tagError: "staff_contact_protected"
    });
    // The tag failure never blocks the skip: the row still lands skipped,
    // and no tag write was attempted for the protected contact.
    const portalUpdate = calls.filter((c) => c.table === "portal_updates" && c.name === "update");
    expect(portalUpdate).toHaveLength(1);
    expect(portalUpdate[0].args[0]).toMatchObject({ status: "skipped" });
    expect(applyGoalEvent).not.toHaveBeenCalled();
  });

  it("names the custom stop tag in the posted note", async () => {
    const { db, calls } = makeDb([
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const row = updateRow({
      state: "converted",
      reason: "converted",
      conversion_kind: "claimed",
      reached: true,
      stop_tag: "Sold"
    });
    const out = await processPortalUpdate(db, row, deps);
    expect(out).toEqual({
      outcome: "posted",
      rowId: row.id,
      businessId: BIZ,
      partner: "referral_exchange"
    });
    const rowUpdate = calls.filter((c) => c.table === "portal_updates" && c.name === "update");
    const actions = (rowUpdate[0].args[0] as Record<string, unknown>)
      .planned_actions as Array<Record<string, unknown>>;
    const note = actions.find((a) => a.kind === "fill_selector");
    expect(note?.valueTemplate).toBe('The lead was tagged "Sold" and we are following up directly.');
  });

  it("records a dry run without posting or tagging", async () => {
    const { db, calls } = makeDb([
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: null, error: null }
    ]);
    const out = await processPortalUpdate(db, updateRow({ dry_run: true }), deps);
    expect(out).toEqual({
      outcome: "dry_run",
      rowId: updateRow().id,
      businessId: BIZ,
      partner: "referral_exchange"
    });
    expect(applyGoalEvent).not.toHaveBeenCalled();
    expect(enqueueContactEventRuns).not.toHaveBeenCalled();
    const rowUpdate = calls.filter((c) => c.table === "portal_updates" && c.name === "update");
    expect(rowUpdate[0].args[0]).toMatchObject({ status: "dry_run" });
    expect(
      Array.isArray((rowUpdate[0].args[0] as Record<string, unknown>).planned_actions)
    ).toBe(true);
  });

  it("never writes tags on a dry-run missing-link skip", async () => {
    const { db, calls } = makeDb([
      { data: contactRow() },
      { data: contactRow() },
      { data: [] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const out = await processPortalUpdate(db, updateRow({ dry_run: true }), deps);
    expect(out).toEqual({
      outcome: "skipped",
      rowId: updateRow().id,
      businessId: BIZ,
      reason: "missing_link"
    });
    // A dry run must never write tags, even though a live skip tags first.
    expect(applyGoalEvent).not.toHaveBeenCalled();
    expect(enqueueContactEventRuns).not.toHaveBeenCalled();
    const contactUpdate = calls.filter((c) => c.table === "contacts" && c.name === "update");
    expect(contactUpdate).toHaveLength(0);
    const rowUpdate = calls.filter((c) => c.table === "portal_updates" && c.name === "update");
    expect(rowUpdate).toHaveLength(1);
    expect(rowUpdate[0].args[0]).toMatchObject({ status: "skipped" });
  });

  it("never writes tags on a dry-run host-mismatch skip", async () => {
    const { db, calls } = makeDb([
      { data: contactRow() },
      { data: linkRow({ lead_url: "https://www.clever.com/leads/9", external_id: "9" }) },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const row = updateRow({ partner: "referral_exchange", dry_run: true });
    const out = await processPortalUpdate(db, row, deps);
    expect(out).toEqual({
      outcome: "skipped",
      rowId: row.id,
      businessId: BIZ,
      reason: "host_mismatch"
    });
    expect(applyGoalEvent).not.toHaveBeenCalled();
    expect(enqueueContactEventRuns).not.toHaveBeenCalled();
    const contactUpdate = calls.filter((c) => c.table === "contacts" && c.name === "update");
    expect(contactUpdate).toHaveLength(0);
  });

  it("never writes tags on a dry-run unsupported-partner skip", async () => {
    const { db, calls } = makeDb([
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow({ partner: "clever", lead_url: "https://www.clever.com/leads/9", external_id: "9" })] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const out = await processPortalUpdate(db, updateRow({ dry_run: true }), deps);
    expect(out).toEqual({
      outcome: "skipped",
      rowId: updateRow().id,
      businessId: BIZ,
      reason: "partner_not_supported"
    });
    expect(applyGoalEvent).not.toHaveBeenCalled();
    expect(enqueueContactEventRuns).not.toHaveBeenCalled();
    const contactUpdate = calls.filter((c) => c.table === "contacts" && c.name === "update");
    expect(contactUpdate).toHaveLength(0);
  });

  it("still posts when the tag write is refused, recording the tag error", async () => {
    staffNumberCheck.mockResolvedValueOnce({ staff: true, readFailed: false });
    const { db } = makeDb([
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: null, error: null }
    ]);
    const out = await processPortalUpdate(
      db,
      updateRow({ state: "ended", reason: "not_interested", reached: true }),
      { ...deps, fetchImpl: okFetch({ actionsCompleted: 5, finalUrl: LEAD_URL }) }
    );
    expect(out).toEqual({
      outcome: "posted",
      rowId: updateRow().id,
      businessId: BIZ,
      partner: "referral_exchange",
      tagError: "staff_contact_protected"
    });
  });

  it("retries a transient failure with backoff, then fails it terminally", async () => {
    const transientFetch = okFetch({ error: "render_failed", detail: "timeout" });
    const retrying = makeDb([
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const out = await processPortalUpdate(
      retrying.db,
      updateRow(),
      { ...deps, fetchImpl: transientFetch }
    );
    expect(out).toEqual({
      outcome: "failed",
      rowId: updateRow().id,
      businessId: BIZ,
      partner: "referral_exchange",
      reason: "render_failed: timeout",
      permanent: false,
      firstName: "Jim"
    });
    const exhausted = makeDb([
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const done = await processPortalUpdate(
      exhausted.db,
      updateRow({ attempts: 4 }),
      { ...deps, fetchImpl: transientFetch }
    );
    expect(done).toEqual({
      outcome: "failed",
      rowId: updateRow().id,
      businessId: BIZ,
      partner: "referral_exchange",
      reason: "retry_exhausted: render_failed: timeout",
      permanent: false,
      firstName: "Jim"
    });
  });

  it("fails a login permanently, storing the failure screenshot", async () => {
    const loginFetch = okFetch({
      error: "login_failed",
      detail: "bad password",
      screenshotBase64: Buffer.from("hello").toString("base64")
    });
    const { db, storageUpload, calls } = makeDb([
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const out = await processPortalUpdate(db, updateRow(), { ...deps, fetchImpl: loginFetch });
    expect(out).toEqual({
      outcome: "failed",
      rowId: updateRow().id,
      businessId: BIZ,
      partner: "referral_exchange",
      reason: "login_failed: bad password",
      permanent: true,
      screenshotPath: `portal-updates/${BIZ}/${updateRow().id}.jpg`,
      firstName: "Jim"
    });
    expect(storageUpload).toHaveBeenCalledTimes(1);
    const rowUpdate = calls.filter((c) => c.table === "portal_updates" && c.name === "update");
    expect(rowUpdate[0].args[0]).toMatchObject({
      status: "failed",
      screenshot_path: `portal-updates/${BIZ}/${updateRow().id}.jpg`
    });
  });

  it("fails an action error permanently with no screenshot to store", async () => {
    const actionFetch = okFetch({ error: "action_failed", detail: "no such button" });
    const { db, storageUpload } = makeDb([
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const out = await processPortalUpdate(db, updateRow(), { ...deps, fetchImpl: actionFetch });
    expect(out.outcome).toBe("failed");
    if (out.outcome === "failed") {
      expect(out.permanent).toBe(true);
      expect(out.screenshotPath).toBeUndefined();
    }
    expect(storageUpload).not.toHaveBeenCalled();
  });
});

describe("runPortalUpdateSweep", () => {
  const deps = {
    nowMs: NOW,
    renderUrl: "https://render.example/render",
    renderToken: "tok",
    fetchImpl: okFetch({ actionsCompleted: 10, finalUrl: LEAD_URL })
  };

  it("does nothing with no due rows", async () => {
    const { db } = makeDb([
      { data: [{ business_id: BIZ }] },
      { data: [] },
      { data: [] }
    ]);
    expect(await runPortalUpdateSweep(db, deps)).toEqual({
      claimed: 0,
      processed: 0,
      posted: 0,
      dryRun: 0,
      flagSkipped: 0,
      superseded: 0,
      budgetStopped: false,
      skipped: [],
      failed: [],
      tagErrors: []
    });
  });

  it("holds flag-off rows pending and processes flag-on rows", async () => {
    const rowOn = updateRow();
    const rowOff = updateRow({
      id: "55555555-5555-5555-5555-555555555555",
      business_id: BIZ_OFF
    });
    const { db, calls } = makeDb([
      { data: [{ business_id: BIZ }] },
      { data: [] },
      { data: [rowOn, rowOff] },
      { data: [rowOn, rowOff] },
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const out = await runPortalUpdateSweep(db, deps);
    expect(out.claimed).toBe(2);
    expect(out.processed).toBe(1);
    expect(out.posted).toBe(1);
    expect(out.flagSkipped).toBe(1);
    expect(out.superseded).toBe(0);
    expect(out.budgetStopped).toBe(false);
    expect(out.skipped).toEqual([]);
    expect(out.failed).toEqual([]);
    const release = calls.filter(
      (c) =>
        c.table === "portal_updates" &&
        c.name === "update" &&
        (c.args[0] as { status?: string } | undefined)?.status === "pending"
    );
    expect(release).toHaveLength(1);
  });

  it("aggregates posted, dry-run, skipped and failed outcomes", async () => {
    const postedRow = updateRow();
    const dryRow = updateRow({
      id: "66666666-6666-6666-6666-666666666666",
      lead_phone: "+14805551235",
      dry_run: true
    });
    const skippedRow = updateRow({
      id: "77777777-7777-7777-7777-777777777777",
      lead_phone: "+14805551236"
    });
    const failedRow = updateRow({
      id: "88888888-8888-8888-8888-888888888888",
      lead_phone: "+14805551237"
    });
    const { db } = makeDb([
      { data: [{ business_id: BIZ }] },
      { data: [] },
      { data: [postedRow, dryRow, skippedRow, failedRow] },
      { data: [postedRow, dryRow, skippedRow, failedRow] },
      // postedRow: contact, contact, links, reread, tag update, row update
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null },
      // dryRow: contact, contact, links, row update
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: null, error: null },
      // skippedRow: no contact, row update
      { data: null },
      { data: null, error: null },
      // failedRow: contact, contact, links, reread, tag update, row update
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    // The posted row renders first and succeeds; the failed row renders
    // second and hits a login failure. Dry-run and skipped rows never fetch.
    let renderCalls = 0;
    const out = await runPortalUpdateSweep(db, {
      ...deps,
      fetchImpl: (async () => {
        renderCalls += 1;
        if (renderCalls === 1) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ actionsCompleted: 10, finalUrl: LEAD_URL })
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ error: "login_failed", detail: "bad password" })
        };
      }) as unknown as typeof fetch
    });
    expect(out.claimed).toBe(4);
    expect(out.processed).toBe(4);
    expect(out.posted).toBe(1);
    expect(out.dryRun).toBe(1);
    expect(out.superseded).toBe(0);
    expect(out.budgetStopped).toBe(false);
    expect(out.skipped).toEqual([
      { rowId: skippedRow.id, businessId: BIZ, reason: "missing_contact" }
    ]);
    expect(out.failed).toHaveLength(1);
    expect(out.failed[0]).toMatchObject({
      rowId: failedRow.id,
      businessId: BIZ,
      permanent: true,
      reason: "login_failed: bad password"
    });
    expect(renderCalls).toBe(2);
  });

  it("fails a row that throws mid-process instead of dying the sweep", async () => {
    // The throw is on the by-id contact read, the one lookup
    // resolvePortalLink does not guard: the phone lookup catches its own
    // errors, so a throw there would read as a missing contact instead.
    const row = updateRow({ contact_id: CONTACT_ID });
    const { db } = makeDb([
      { data: [{ business_id: BIZ }] },
      { data: [] },
      { data: [row] },
      { data: [row] },
      { throw: new Error("contacts down") },
      { data: null, error: null }
    ]);
    const out = await runPortalUpdateSweep(db, deps);
    expect(out.claimed).toBe(1);
    expect(out.processed).toBe(1);
    expect(out.failed).toEqual([
      {
        rowId: row.id,
        businessId: BIZ,
        partner: null,
        reason: "sweep_error: contacts down",
        permanent: false
      }
    ]);
  });

  it("reports a stuck row that exhausts retries instead of dropping it silently", async () => {
    const stale = updateRow({
      id: "99999999-9999-9999-9999-999999999999",
      status: "processing",
      attempts: PORTAL_MAX_ATTEMPTS - 1
    });
    const fresh = updateRow();
    const { db } = makeDb([
      { data: [{ business_id: BIZ }] },
      { data: [stale] },
      { data: [fresh] },
      { data: [fresh] },
      { data: [{ ...stale, status: "failed", attempts: PORTAL_MAX_ATTEMPTS }] },
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const out = await runPortalUpdateSweep(db, deps);
    expect(out.claimed).toBe(2);
    expect(out.processed).toBe(1);
    expect(out.posted).toBe(1);
    expect(out.superseded).toBe(0);
    expect(out.budgetStopped).toBe(false);
    expect(out.failed).toEqual([
      {
        rowId: stale.id,
        businessId: BIZ,
        partner: null,
        reason: "retry_exhausted: stuck_in_processing",
        permanent: true,
        firstName: "Jim"
      }
    ]);
  });

  it("reports an exhausted stuck row and stops when it is the only row", async () => {
    const stale = updateRow({
      id: "99999999-9999-9999-9999-999999999999",
      status: "processing",
      attempts: PORTAL_MAX_ATTEMPTS - 1,
      first_name: null,
      screenshot_path: "portal-updates/biz-a/row.jpg"
    });
    const { db } = makeDb([
      { data: [{ business_id: BIZ }] },
      { data: [stale] },
      { data: [] },
      { data: [{ ...stale, status: "failed", attempts: PORTAL_MAX_ATTEMPTS }] }
    ]);
    const out = await runPortalUpdateSweep(db, deps);
    expect(out.claimed).toBe(1);
    expect(out.processed).toBe(0);
    expect(out.posted).toBe(0);
    expect(out.superseded).toBe(0);
    expect(out.budgetStopped).toBe(false);
    expect(out.failed).toEqual([
      {
        rowId: stale.id,
        businessId: BIZ,
        partner: null,
        reason: "retry_exhausted: stuck_in_processing",
        permanent: true,
        screenshotPath: "portal-updates/biz-a/row.jpg"
      }
    ]);
  });

  it("posts only the latest update for a contact and supersedes the older ones", async () => {
    const older = updateRow({
      id: "11111111-1111-1111-1111-111111111111",
      created_at: "2026-11-20T10:00:00.000Z"
    });
    const latest = updateRow({
      id: "22222222-2222-2222-2222-222222222222",
      created_at: "2026-11-20T11:00:00.000Z"
    });
    const { db, calls } = makeDb([
      { data: [{ business_id: BIZ }] },
      { data: [] },
      { data: [older, latest] },
      { data: [older, latest] },
      { data: null, error: null },
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const out = await runPortalUpdateSweep(db, deps);
    expect(out.claimed).toBe(2);
    expect(out.processed).toBe(1);
    expect(out.posted).toBe(1);
    expect(out.superseded).toBe(1);
    expect(out.budgetStopped).toBe(false);
    const supersede = calls.filter(
      (c) =>
        c.table === "portal_updates" &&
        c.name === "update" &&
        (c.args[0] as { status?: string } | undefined)?.status === "superseded"
    );
    expect(supersede).toHaveLength(1);
    const supersedeIdx = calls.indexOf(supersede[0]);
    const supersedeIn = calls.slice(supersedeIdx).find((c) => c.name === "in");
    expect(supersedeIn?.args).toEqual(["id", [older.id]]);
  });

  it("stops at the sweep budget and releases the unprocessed rows", async () => {
    const rows = [0, 1, 2].map((i) =>
      updateRow({
        id: `44444444-4444-4444-4444-44444444444${i}`,
        lead_phone: `+1480555123${i}`
      })
    );
    const { db, calls } = makeDb([
      { data: [{ business_id: BIZ }] },
      { data: [] },
      { data: rows },
      { data: rows },
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    let clock = NOW;
    const out = await runPortalUpdateSweep(db, {
      ...deps,
      nowImpl: () => clock,
      fetchImpl: (async () => {
        clock += 100_000;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ actionsCompleted: 10, finalUrl: LEAD_URL })
        };
      }) as unknown as typeof fetch
    });
    expect(out.claimed).toBe(3);
    expect(out.processed).toBe(1);
    expect(out.posted).toBe(1);
    expect(out.superseded).toBe(0);
    expect(out.budgetStopped).toBe(true);
    const release = calls.filter(
      (c) =>
        c.table === "portal_updates" &&
        c.name === "update" &&
        (c.args[0] as { status?: string } | undefined)?.status === "pending"
    );
    expect(release).toHaveLength(1);
    const releaseIdx = calls.indexOf(release[0]);
    const releaseIn = calls.slice(releaseIdx).find((c) => c.name === "in");
    expect(releaseIn?.args).toEqual(["id", [rows[1].id, rows[2].id]]);
  });
});

describe("portal updates coverage", () => {
  const browseDeps = {
    nowMs: NOW,
    renderUrl: "https://render.example/render",
    renderToken: "",
    fetchImpl: okFetch({ actionsCompleted: 5, finalUrl: LEAD_URL })
  };
  const browseInput = {
    businessId: BIZ,
    url: LEAD_URL,
    integrationLabel: "Referral Exchange",
    actions: [
      { kind: "click_text", target: "Leave an update" },
      { kind: "click_text", target: "No interaction yet" },
      { kind: "click_text", target: "I am still trying to contact" },
      { kind: "fill_selector", target: 'textarea[name="message"]', valueTemplate: "x" },
      { kind: "click_selector", target: ".submit" }
    ] as never
  };
  const processDeps = {
    nowMs: NOW,
    renderUrl: "https://render.example/render",
    renderToken: "tok",
    fetchImpl: okFetch({ actionsCompleted: 10, finalUrl: LEAD_URL })
  };

  it("covers the empty body, non-2xx screenshot, detail-less error, partial screenshot, and non-Error throw", async () => {
    const empty = (async () => ({
      ok: true,
      status: 200,
      text: async () => ""
    })) as unknown as typeof fetch;
    expect(await executePortalBrowse({ ...browseDeps, fetchImpl: empty }, browseInput)).toEqual({
      ok: false,
      kind: "transient",
      error: "unparseable_render_response"
    });
    const httpShot = (async () => ({
      ok: false,
      status: 502,
      text: async () => JSON.stringify({ screenshotBase64: "aGVsbG8=" })
    })) as unknown as typeof fetch;
    expect(
      await executePortalBrowse({ ...browseDeps, fetchImpl: httpShot }, browseInput)
    ).toEqual({
      ok: false,
      kind: "transient",
      error: "render_http_502",
      screenshotBase64: "aGVsbG8="
    });
    expect(
      await executePortalBrowse(
        { ...browseDeps, fetchImpl: okFetch({ error: "action_failed" }) },
        browseInput
      )
    ).toEqual({ ok: false, kind: "action", error: "action_failed" });
    expect(
      await executePortalBrowse(
        {
          ...browseDeps,
          fetchImpl: okFetch({
            actionsCompleted: 3,
            finalUrl: LEAD_URL,
            screenshotBase64: "aGVsbG8="
          })
        },
        browseInput
      )
    ).toEqual({
      ok: false,
      kind: "action",
      error: "partial_actions: 3 of 5 completed",
      screenshotBase64: "aGVsbG8="
    });
    const throwing = (async () => {
      throw "boom";
    }) as unknown as typeof fetch;
    expect(
      await executePortalBrowse({ ...browseDeps, fetchImpl: throwing }, browseInput)
    ).toEqual({ ok: false, kind: "transient", error: "boom" });
  });

  it("resolves a {businessId} placeholder in the render URL per row", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: string) => {
      seen.push(url);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ actionsCompleted: 5, finalUrl: LEAD_URL })
      };
    }) as unknown as typeof fetch;
    const out = await executePortalBrowse(
      { ...browseDeps, renderUrl: "https://render-{businessId}.example/render", fetchImpl },
      browseInput
    );
    expect(out).toEqual({ ok: true, finalUrl: LEAD_URL, actionsCompleted: 5 });
    expect(seen).toEqual(["https://render-biz-a.example/render"]);
  });

  it("coerces every row field and every status through the claim", async () => {
    const statuses = [
      "pending",
      "processing",
      "posted",
      "skipped",
      "failed",
      "dry_run",
      "superseded",
      "bogus"
    ] as const;
    const kinds = ["booked", "listed", "claimed", null, null, null, null, null] as const;
    const rows = statuses.map((status, i) =>
      updateRow({
        id: `44444444-4444-4444-4444-44444444444${i}`,
        status,
        conversion_kind: kinds[i]
      })
    );
    // One row with every string field populated, for the true arms.
    rows.push(
      updateRow({
        id: "66666666-6666-6666-6666-666666666666",
        lead_url: LEAD_URL,
        next_attempt_at: "2026-11-20T13:00:00.000Z",
        last_error: "boom",
        screenshot_path: "portal-updates/biz-a/row.jpg",
        stop_tag: "Sold"
      })
    );
    const mistyped = {
      id: "55555555-5555-5555-5555-555555555555",
      business_id: BIZ,
      run_id: 1,
      flow_id: 2,
      contact_id: 3,
      partner: "realtor",
      state: "nurture",
      reason: 4,
      conversion_kind: "bogus",
      reached: "yes",
      first_name: 5,
      next_touch_at: 6,
      lead_phone: 7,
      lead_email: 8,
      lead_url: 9,
      idempotency_key: 10,
      status: "bogus",
      attempts: "3",
      next_attempt_at: 11,
      planned_actions: 5,
      last_error: 12,
      screenshot_path: 13,
      dry_run: "yes",
      stop_tag: 5,
      created_at: 14
    };
    const raw = [...rows, mistyped, null, "junk", { id: 1, business_id: BIZ, state: "bogus" }];
    const { db } = makeDb([{ data: [] }, { data: raw }, { data: raw }, { data: raw }]);
    const expected = rows.map((r, i) => (i === 7 ? { ...r, status: "pending" } : r));
    expected.push({
      id: mistyped.id,
      business_id: BIZ,
      run_id: null,
      flow_id: null,
      contact_id: null,
      partner: null,
      state: "nurture",
      reason: null,
      conversion_kind: null,
      reached: false,
      first_name: null,
      next_touch_at: null,
      lead_phone: null,
      lead_email: null,
      lead_url: null,
      idempotency_key: "",
      status: "pending",
      attempts: 0,
      next_attempt_at: null,
      planned_actions: 5,
      last_error: null,
      screenshot_path: null,
      dry_run: false,
      stop_tag: null,
      created_at: ""
    } as unknown as PortalUpdateRow);
    expect(await claimPendingPortalUpdates(db, 25, NOW)).toEqual(expected);
  });

  it("coerces a malformed contact row and drops a row without a string id", async () => {
    const bad = makeDb([
      {
        data: {
          id: CONTACT_ID,
          tags: "nope",
          type: 5,
          customer_e164: 5,
          alias_e164s: "nope",
          email: 5
        }
      }
    ]);
    expect(await findPortalContact(bad.db, BIZ, PHONE, null)).toEqual({
      id: CONTACT_ID,
      tags: null,
      type: null,
      customer_e164: null,
      alias_e164s: null,
      email: null
    });
    const noId = makeDb([{ data: { id: 123, tags: [] } }]);
    expect(await findPortalContact(noId.db, BIZ, PHONE, null)).toBeNull();
    const nullRow = makeDb([{ data: null }]);
    expect(await findPortalContact(nullRow.db, BIZ, PHONE, null)).toBeNull();
  });

  it("drops malformed links and tolerates a non-array links page", async () => {
    const { db } = makeDb([
      { data: contactRow() },
      {
        data: [
          null,
          "junk",
          { partner: "realtor", lead_url: LEAD_URL },
          { partner: "clever" },
          linkRow(),
          { partner: "referral_exchange", lead_url: LEAD_URL, external_id: 5 }
        ]
      }
    ]);
    expect(await findContactPartnerLinks(db, BIZ, PHONE, null)).toEqual({
      contact: contactRow(),
      links: [
        { partner: "referral_exchange", leadUrl: LEAD_URL, externalId: "123" },
        { partner: "referral_exchange", leadUrl: LEAD_URL, externalId: null }
      ]
    });
    const noPage = makeDb([{ data: contactRow() }, { data: null }]);
    expect(await findContactPartnerLinks(noPage.db, BIZ, PHONE, null)).toEqual({
      contact: contactRow(),
      links: []
    });
  });

  it("logs a non-Error enqueue throw with its string value", async () => {
    const { db } = makeDb([
      { data: { portal_status_writeback_enabled: true } },
      { data: contactRow() },
      { data: [linkRow()] },
      { throw: "boom" }
    ]);
    expect(
      await enqueuePortalUpdateForTransition(db, {
        businessId: BIZ,
        runId: RUN,
        flowId: FLOW,
        transition: "ended",
        reason: "not_interested",
        reached: true,
        firstName: "Jim",
        nextTouchAt: null,
        leadPhone: PHONE,
        leadEmail: EMAIL,
        conversionKind: undefined
      })
    ).toEqual({ enqueued: 0, duplicates: 0 });
    expect(systemLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ message: expect.stringContaining("boom") })
    );
  });

  it("still reports posted when the final row write errors or throws", async () => {
    const postedSeq = (last: Scripted) => [
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      last
    ];
    const errDb = makeDb(postedSeq({ data: null, error: { message: "boom" } }));
    expect(await processPortalUpdate(errDb.db, updateRow(), processDeps)).toMatchObject({
      outcome: "posted"
    });
    const throwDb = makeDb(postedSeq({ throw: new Error("down") }));
    expect(await processPortalUpdate(throwDb.db, updateRow(), processDeps)).toMatchObject({
      outcome: "posted"
    });
  });

  it("logs a release error or throw and still reports the flag skip", async () => {
    const rowOff = updateRow({
      id: "55555555-5555-5555-5555-555555555555",
      business_id: BIZ_OFF
    });
    const errDb = makeDb([
      { data: [{ business_id: BIZ }] },
      { data: [] },
      { data: [rowOff] },
      { data: [rowOff] },
      { data: null, error: { message: "boom" } }
    ]);
    const errOut = await runPortalUpdateSweep(errDb.db, processDeps);
    expect(errOut.flagSkipped).toBe(1);
    expect(errOut.processed).toBe(0);
    const throwDb = makeDb([
      { data: [{ business_id: BIZ }] },
      { data: [] },
      { data: [rowOff] },
      { data: [rowOff] },
      { throw: new Error("down") }
    ]);
    const throwOut = await runPortalUpdateSweep(throwDb.db, processDeps);
    expect(throwOut.flagSkipped).toBe(1);
    expect(throwOut.processed).toBe(0);
  });

  it("skips when the partner link read errors", async () => {
    const { db } = makeDb([
      { data: contactRow() },
      { data: null, error: { message: "boom" } },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const row = updateRow({ contact_id: CONTACT_ID, partner: "referral_exchange" });
    expect(await processPortalUpdate(db, row, processDeps)).toEqual({
      outcome: "skipped",
      rowId: row.id,
      businessId: BIZ,
      reason: "missing_link"
    });
  });

  it("falls back to the phone lookup when the by-id read errors", async () => {
    const { db } = makeDb([
      { data: null, error: { message: "denied" } },
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const row = updateRow({ contact_id: CONTACT_ID });
    expect(await processPortalUpdate(db, row, processDeps)).toMatchObject({
      outcome: "posted"
    });
  });

  it("reports a failed row with a screenshot in the sweep summary", async () => {
    const row = updateRow();
    const { db, storageUpload } = makeDb([
      { data: [{ business_id: BIZ }] },
      { data: [] },
      { data: [row] },
      { data: [row] },
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const out = await runPortalUpdateSweep(db, {
      ...processDeps,
      fetchImpl: okFetch({
        error: "login_failed",
        detail: "bad password",
        screenshotBase64: Buffer.from("hello").toString("base64")
      })
    });
    expect(storageUpload).toHaveBeenCalledTimes(1);
    expect(out.failed).toEqual([
      {
        rowId: row.id,
        businessId: BIZ,
        partner: "referral_exchange",
        reason: "login_failed: bad password",
        permanent: true,
        screenshotPath: `portal-updates/${BIZ}/${row.id}.jpg`,
        firstName: "Jim"
      }
    ]);
  });

  it("skips when the only link on file has a blank URL", async () => {
    const { db } = makeDb([
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow({ lead_url: "   " })] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    expect(await processPortalUpdate(db, updateRow(), processDeps)).toEqual({
      outcome: "skipped",
      rowId: updateRow().id,
      businessId: BIZ,
      reason: "missing_link"
    });
  });

  it("skips with a null run id and posts with a null reason and first name", async () => {
    const noContact = makeDb([{ data: null }, { data: null, error: null }]);
    expect(
      await processPortalUpdate(noContact.db, updateRow({ run_id: null }), processDeps)
    ).toEqual({
      outcome: "skipped",
      rowId: updateRow().id,
      businessId: BIZ,
      reason: "missing_contact"
    });
    expect(systemLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ message: expect.stringContaining("for run unknown") })
    );
    const posted = makeDb([
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    expect(
      await processPortalUpdate(
        posted.db,
        updateRow({ reason: null, first_name: null }),
        processDeps
      )
    ).toMatchObject({ outcome: "posted" });
  });

  it("fails transiently, terminally, and permanently without a first name", async () => {
    const transientFetch = okFetch({ error: "render_failed", detail: "timeout" });
    const seq = () => [
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ];
    const retrying = makeDb(seq());
    expect(
      await processPortalUpdate(retrying.db, updateRow({ first_name: null }), {
        ...processDeps,
        fetchImpl: transientFetch
      })
    ).toEqual({
      outcome: "failed",
      rowId: updateRow().id,
      businessId: BIZ,
      partner: "referral_exchange",
      reason: "render_failed: timeout",
      permanent: false
    });
    const exhausted = makeDb(seq());
    expect(
      await processPortalUpdate(exhausted.db, updateRow({ attempts: 4, first_name: null }), {
        ...processDeps,
        fetchImpl: transientFetch
      })
    ).toEqual({
      outcome: "failed",
      rowId: updateRow().id,
      businessId: BIZ,
      partner: "referral_exchange",
      reason: "retry_exhausted: render_failed: timeout",
      permanent: false
    });
    const loginFetch = okFetch({
      error: "login_failed",
      detail: "bad password",
      screenshotBase64: Buffer.from("hello").toString("base64")
    });
    const login = makeDb(seq());
    expect(
      await processPortalUpdate(login.db, updateRow({ first_name: null }), {
        ...processDeps,
        fetchImpl: loginFetch
      })
    ).toEqual({
      outcome: "failed",
      rowId: updateRow().id,
      businessId: BIZ,
      partner: "referral_exchange",
      reason: "login_failed: bad password",
      permanent: true,
      screenshotPath: `portal-updates/${BIZ}/${updateRow().id}.jpg`
    });
  });

  it("counts a posted row with a tag error in the sweep summary", async () => {
    staffNumberCheck.mockResolvedValueOnce({ staff: true, readFailed: false });
    const row = updateRow({ state: "ended", reason: "not_interested", reached: true });
    const { db } = makeDb([
      { data: [{ business_id: BIZ }] },
      { data: [] },
      { data: [row] },
      { data: [row] },
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: null, error: null }
    ]);
    const out = await runPortalUpdateSweep(db, processDeps);
    expect(out.posted).toBe(1);
    expect(out.tagErrors).toEqual([
      { rowId: row.id, businessId: BIZ, reason: "staff_contact_protected" }
    ]);
  });

  it("counts a skipped row with a tag error in the sweep summary", async () => {
    staffNumberCheck.mockResolvedValueOnce({ staff: true, readFailed: false });
    const row = updateRow();
    const { db } = makeDb([
      { data: [{ business_id: BIZ }] },
      { data: [] },
      { data: [row] },
      { data: [row] },
      { data: contactRow() },
      { data: contactRow() },
      { data: [] },
      { data: null, error: null }
    ]);
    const out = await runPortalUpdateSweep(db, processDeps);
    expect(out.skipped).toEqual([
      { rowId: row.id, businessId: BIZ, reason: "missing_link" }
    ]);
    expect(out.tagErrors).toEqual([
      { rowId: row.id, businessId: BIZ, reason: "staff_contact_protected" }
    ]);
  });

  it("reports a failed row with no screenshot or first name", async () => {
    const row = updateRow({ first_name: null });
    const { db } = makeDb([
      { data: [{ business_id: BIZ }] },
      { data: [] },
      { data: [row] },
      { data: [row] },
      { data: contactRow() },
      { data: contactRow() },
      { data: [linkRow()] },
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const out = await runPortalUpdateSweep(db, {
      ...processDeps,
      fetchImpl: okFetch({ error: "action_failed", detail: "no such button" })
    });
    expect(out.failed).toEqual([
      {
        rowId: row.id,
        businessId: BIZ,
        partner: "referral_exchange",
        reason: "action_failed: no such button",
        permanent: true
      }
    ]);
  });

  it("reports a non-Error sweep throw", async () => {
    const row = updateRow({ contact_id: CONTACT_ID });
    const { db } = makeDb([
      { data: [{ business_id: BIZ }] },
      { data: [] },
      { data: [row] },
      { data: [row] },
      { throw: "boom" },
      { data: null, error: null }
    ]);
    const out = await runPortalUpdateSweep(db, processDeps);
    expect(out.failed).toEqual([
      {
        rowId: row.id,
        businessId: BIZ,
        partner: null,
        reason: "sweep_error: boom",
        permanent: false
      }
    ]);
  });

  it("covers the null-tags, null run id, alias-primary, null flow id, and null reread branches", async () => {
    const nullTags = makeDb([
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null }
    ]);
    expect(
      await applyPortalTagChange(nullTags.db, {
        businessId: BIZ,
        contact: contactRow({ tags: null }),
        flowId: FLOW,
        runId: RUN,
        state: "nurture",
        nowMs: NOW
      })
    ).toEqual({
      applied: true,
      added: ["Nurture"],
      removed: ["Needs Follow Up"],
      droppedAtCap: []
    });
    const alias = makeDb([
      { data: { tags: ["Needs Follow Up"] } },
      { data: null, error: null }
    ]);
    expect(
      await applyPortalTagChange(alias.db, {
        businessId: BIZ,
        contact: contactRow({ customer_e164: null, alias_e164s: [PHONE] }),
        flowId: null,
        runId: null,
        state: "nurture",
        nowMs: NOW
      })
    ).toEqual({
      applied: true,
      added: ["Nurture"],
      removed: ["Needs Follow Up"],
      droppedAtCap: []
    });
    expect(applyGoalEvent).toHaveBeenCalledWith(
      alias.db,
      BIZ,
      PHONE,
      expect.objectContaining({ dedupeKey: "ce:portal:none:nurture:added" })
    );
    expect(enqueueContactEventRuns).toHaveBeenCalledWith(
      alias.db,
      BIZ,
      expect.objectContaining({
        contact: expect.objectContaining({ e164: PHONE }),
        dedupeKey: "ce:portal:none:nurture:added"
      })
    );
    expect(enqueueContactEventRuns).not.toHaveBeenCalledWith(
      alias.db,
      BIZ,
      expect.objectContaining({ sourceFlowId: expect.anything() })
    );
    const noReread = makeDb([
      { data: null, error: null },
      { data: null, error: null }
    ]);
    expect(
      await applyPortalTagChange(noReread.db, {
        businessId: BIZ,
        contact: contactRow(),
        flowId: FLOW,
        runId: RUN,
        state: "nurture",
        nowMs: NOW
      })
    ).toEqual({ applied: true, added: ["Nurture"], removed: [], droppedAtCap: [] });
  });
});
