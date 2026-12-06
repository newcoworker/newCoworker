import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __clearEdgeResidencyModeCache } from "../supabase/functions/_shared/residency";
import {
  CLINIC_SHEET_SOURCE,
  clinicNameUnresolved,
  clinicWelcomeEmailAlreadySent,
  isClinicSheetRun
} from "../supabase/functions/_shared/ai_flows/clinic_welcome_email";

const BIZ = "11111111-1111-4111-8111-111111111111";
const FLOW = "22222222-2222-4222-8222-222222222222";
const PHONE = "+14805550100";
const EMAIL = "ada@example.com";

type QueryResult = {
  data: unknown;
  error: { message: string } | null;
};
type Op = { method: string; args: unknown[] };

class FakeQuery {
  ops: Op[] = [];
  constructor(
    private db: FakeDb,
    private table: string
  ) {}
  select(columns: string) {
    this.ops.push({ method: "select", args: [columns] });
    return this;
  }
  eq(column: string, value: unknown) {
    this.ops.push({ method: "eq", args: [column, value] });
    return this;
  }
  ilike(column: string, value: unknown) {
    this.ops.push({ method: "ilike", args: [column, value] });
    return this;
  }
  filter(column: string, operator: string, value: unknown) {
    this.ops.push({ method: "filter", args: [column, operator, value] });
    return this;
  }
  in(column: string, values: unknown[]) {
    this.ops.push({ method: "in", args: [column, values] });
    return this;
  }
  is(column: string, value: unknown) {
    this.ops.push({ method: "is", args: [column, value] });
    return this;
  }
  not(column: string, op: string, value: unknown) {
    this.ops.push({ method: "not", args: [column, op, value] });
    return this;
  }
  order(column: string, opts: unknown) {
    this.ops.push({ method: "order", args: [column, opts] });
    return this;
  }
  limit(n: number) {
    this.ops.push({ method: "limit", args: [n] });
    this.db.queries.push({ table: this.table, ops: this.ops });
    const result = this.db.take(this.table);
    return {
      then(onFulfilled: (value: QueryResult) => unknown, onRejected?: (reason: unknown) => unknown) {
        return Promise.resolve(result).then(onFulfilled, onRejected);
      },
      maybeSingle() {
        return Promise.resolve(result);
      }
    };
  }
  maybeSingle() {
    this.db.queries.push({ table: this.table, ops: this.ops });
    return Promise.resolve(this.db.take(this.table));
  }
}

class FakeDb {
  queries: Array<{ table: string; ops: Op[] }> = [];
  constructor(private canned: Record<string, QueryResult[]> = {}) {}
  from(table: string) {
    return new FakeQuery(this, table);
  }
  take(table: string): QueryResult {
    const queue = this.canned[table];
    if (!queue || queue.length === 0) return { data: [], error: null };
    if (queue.length > 1) return queue.shift() as QueryResult;
    return queue[0];
  }
}

function row(id: string): QueryResult {
  return { data: [{ id }], error: null };
}
function empty(): QueryResult {
  return { data: [], error: null };
}
function failed(message: string): QueryResult {
  return { data: null, error: { message } };
}
function modeRow(mode: string): QueryResult {
  return { data: { data_residency_mode: mode }, error: null };
}
function tokenRow(): QueryResult {
  return { data: { token: "tok" }, error: null };
}

/** Central-mode db: the mode lookup answers supabase, the rest per case. */
function centralDb(extra: Record<string, QueryResult[]> = {}) {
  return new FakeDb({ businesses: [modeRow("supabase")], ...extra });
}

/** Vps-mode db: the mode lookup answers vps and the token is confirmed. */
function vpsDb(extra: Record<string, QueryResult[]> = {}) {
  return new FakeDb({
    businesses: [modeRow("vps")],
    vps_gateway_tokens: [tokenRow()],
    ...extra
  });
}

type BoxAnswer = Array<Record<string, unknown>> | "throw" | "okFalse";

function boxFetch(answers: BoxAnswer[]) {
  const seen: unknown[] = [];
  const stub = vi.fn(async (_url: string, init?: { body?: string }) => {
    seen.push(init?.body ? JSON.parse(init.body) : null);
    const next = answers.shift();
    if (next === "throw") throw new Error("box down");
    if (next === "okFalse") {
      return { ok: true, json: async () => ({ ok: false, error: "gone", message: "nope" }) };
    }
    return { ok: true, json: async () => ({ ok: true, rows: next ?? [] }) };
  });
  vi.stubGlobal("fetch", stub);
  return seen;
}

function identity(over: { phone?: string; email?: string } = {}) {
  return { businessId: BIZ, flowId: FLOW, phone: PHONE, email: EMAIL, ...over };
}

function tableQueries(db: FakeDb, table: string) {
  return db.queries.filter((q) => q.table === table);
}

function expectEmailQuery(
  query: { table: string; ops: Op[] },
  emailPattern: string,
  runIds?: string[]
) {
  expect(query.table).toBe("email_log");
  const match =
    runIds === undefined
      ? { method: "ilike", args: ["to_email", emailPattern] }
      : { method: "in", args: ["run_id", runIds] };
  expect(query.ops).toEqual([
    { method: "select", args: ["id"] },
    { method: "eq", args: ["business_id", BIZ] },
    { method: "eq", args: ["direction", "outbound"] },
    { method: "eq", args: ["flow_id", FLOW] },
    match,
    { method: "limit", args: [1] }
  ]);
}

function expectRunsQuery(query: { table: string; ops: Op[] }, phone: string) {
  expect(query.table).toBe("ai_flow_runs");
  expect(query.ops).toEqual([
    { method: "select", args: ["id"] },
    { method: "eq", args: ["business_id", BIZ] },
    { method: "eq", args: ["flow_id", FLOW] },
    { method: "filter", args: ["context->vars->>lead_phone", "eq", phone] },
    { method: "limit", args: [10] }
  ]);
}

function expectBoxEmailRequest(
  request: unknown,
  match: { to_email: string } | { run_id: string[] }
) {
  expect(request).toMatchObject({
    table: "email_log",
    columns: ["id"],
    filters: [
      { column: "business_id", op: "eq", value: BIZ },
      { column: "direction", op: "eq", value: "outbound" },
      { column: "flow_id", op: "eq", value: FLOW },
      "to_email" in match
        ? { column: "to_email", op: "ilike", value: match.to_email }
        : { column: "run_id", op: "in", value: match.run_id }
    ],
    limit: 1
  });
}

beforeEach(() => {
  __clearEdgeResidencyModeCache();
});

afterEach(() => {
  __clearEdgeResidencyModeCache();
  vi.unstubAllGlobals();
});

describe("isClinicSheetRun", () => {
  it("matches the clinic sheet source only", () => {
    expect(isClinicSheetRun({ from: CLINIC_SHEET_SOURCE })).toBe(true);
    expect(isClinicSheetRun({ from: "facebook_lead_ads" })).toBe(false);
    expect(isClinicSheetRun({})).toBe(false);
    expect(isClinicSheetRun(null)).toBe(false);
    expect(isClinicSheetRun(undefined)).toBe(false);
  });
});

describe("clinicNameUnresolved", () => {
  it("treats a blank or placeholder clinic name as unresolved", () => {
    for (const value of ["", "   ", "none", "None", "NONE", "n/a", "nA", "unknown", "null"]) {
      expect(clinicNameUnresolved(value)).toBe(true);
    }
    expect(clinicNameUnresolved(null)).toBe(true);
    expect(clinicNameUnresolved(undefined)).toBe(true);
    expect(clinicNameUnresolved(42)).toBe(true);
  });

  it("accepts a real clinic name", () => {
    expect(clinicNameUnresolved("Dane Functional Health")).toBe(false);
    expect(clinicNameUnresolved("Weight Loss Champion")).toBe(false);
    expect(clinicNameUnresolved("New Jersey Weight Loss Company")).toBe(false);
  });
});

describe("clinicWelcomeEmailAlreadySent, central tenant", () => {
  it("returns false without querying when there is no phone or email", async () => {
    const db = centralDb();
    expect(
      await clinicWelcomeEmailAlreadySent(db, identity({ phone: "  ", email: "" }))
    ).toBe(false);
    expect(db.queries).toEqual([]);
  });

  it("matches a prior welcome email by address", async () => {
    const db = centralDb({ email_log: [row("email-1")] });
    expect(await clinicWelcomeEmailAlreadySent(db, identity())).toBe(true);
    expect(tableQueries(db, "email_log")).toHaveLength(1);
    expectEmailQuery(tableQueries(db, "email_log")[0], EMAIL);
  });

  it("matches a prior welcome email when the address casing differs", async () => {
    const db = centralDb({ email_log: [row("email-1")] });
    expect(
      await clinicWelcomeEmailAlreadySent(db, identity({ email: "ADA@Example.com" }))
    ).toBe(true);
    expect(tableQueries(db, "email_log")).toHaveLength(1);
    expectEmailQuery(tableQueries(db, "email_log")[0], "ADA@Example.com");
  });

  it("escapes LIKE wildcards in the address so an underscore cannot match a different address", async () => {
    const db = centralDb({ email_log: [empty()], ai_flow_runs: [empty()] });
    expect(
      await clinicWelcomeEmailAlreadySent(db, identity({ email: "first_last@example.com" }))
    ).toBe(false);
    expectEmailQuery(tableQueries(db, "email_log")[0], "first\\_last@example.com");
  });

  it("normalizes a formatted phone to E.164 before the prior-run scan", async () => {
    const db = centralDb({ email_log: [empty()], ai_flow_runs: [empty()] });
    expect(
      await clinicWelcomeEmailAlreadySent(db, identity({ phone: "(480) 555-0100" }))
    ).toBe(false);
    expectRunsQuery(tableQueries(db, "ai_flow_runs")[0], PHONE);
  });

  it("falls back to the raw phone when it cannot normalize to E.164", async () => {
    const db = centralDb({ email_log: [empty()], ai_flow_runs: [empty()] });
    expect(
      await clinicWelcomeEmailAlreadySent(db, identity({ phone: "not-a-phone" }))
    ).toBe(false);
    expectRunsQuery(tableQueries(db, "ai_flow_runs")[0], "not-a-phone");
  });

  it("trims the address and phone before matching", async () => {
    const db = centralDb({ email_log: [empty()], ai_flow_runs: [empty()] });
    expect(
      await clinicWelcomeEmailAlreadySent(
        db,
        identity({ phone: `  ${PHONE}  `, email: `  ${EMAIL}  ` })
      )
    ).toBe(false);
    expectEmailQuery(tableQueries(db, "email_log")[0], EMAIL);
    expectRunsQuery(tableQueries(db, "ai_flow_runs")[0], PHONE);
  });

  it("throws when the mode lookup fails instead of falling back to central", async () => {
    const db = new FakeDb({
      businesses: [failed("db down")],
      email_log: [row("email-1")]
    });
    await expect(clinicWelcomeEmailAlreadySent(db, identity())).rejects.toThrow(
      "clinic welcome email lookup failed (businesses)"
    );
    expect(tableQueries(db, "email_log")).toHaveLength(0);
  });

  it("returns false on an address miss when there is no phone", async () => {
    const db = centralDb({ email_log: [empty()] });
    expect(await clinicWelcomeEmailAlreadySent(db, identity({ phone: "" }))).toBe(false);
    expect(tableQueries(db, "email_log")).toHaveLength(1);
    expect(tableQueries(db, "ai_flow_runs")).toHaveLength(0);
  });

  it("matches a prior run by phone after an address miss", async () => {
    const db = centralDb({
      email_log: [empty(), row("email-2")],
      ai_flow_runs: [{ data: [{ id: "run-9" }], error: null }]
    });
    expect(await clinicWelcomeEmailAlreadySent(db, identity())).toBe(true);
    expect(tableQueries(db, "email_log")).toHaveLength(2);
    expectEmailQuery(tableQueries(db, "email_log")[0], EMAIL);
    expectRunsQuery(tableQueries(db, "ai_flow_runs")[0], PHONE);
    expectEmailQuery(tableQueries(db, "email_log")[1], EMAIL, ["run-9"]);
  });

  it("returns false when no prior run matches the phone", async () => {
    const db = centralDb({ email_log: [empty()], ai_flow_runs: [empty()] });
    expect(await clinicWelcomeEmailAlreadySent(db, identity())).toBe(false);
    expect(tableQueries(db, "email_log")).toHaveLength(1);
    expectRunsQuery(tableQueries(db, "ai_flow_runs")[0], PHONE);
  });

  it("returns false when a prior run exists but sent no welcome email", async () => {
    const db = centralDb({
      email_log: [empty(), empty()],
      ai_flow_runs: [{ data: [{ id: "run-9" }], error: null }]
    });
    expect(await clinicWelcomeEmailAlreadySent(db, identity())).toBe(false);
    expect(tableQueries(db, "email_log")).toHaveLength(2);
    expectEmailQuery(tableQueries(db, "email_log")[1], EMAIL, ["run-9"]);
  });

  it("matches by phone when there is no email", async () => {
    const db = centralDb({
      email_log: [row("email-3")],
      ai_flow_runs: [{ data: [{ id: "run-9" }], error: null }]
    });
    expect(await clinicWelcomeEmailAlreadySent(db, identity({ email: "" }))).toBe(true);
    expect(tableQueries(db, "email_log")).toHaveLength(1);
    expectRunsQuery(tableQueries(db, "ai_flow_runs")[0], PHONE);
    expectEmailQuery(tableQueries(db, "email_log")[0], EMAIL, ["run-9"]);
  });

  it("ignores a prior run row without a string id", async () => {
    const db = centralDb({
      email_log: [empty()],
      ai_flow_runs: [{ data: [{ id: 42 }], error: null }]
    });
    expect(await clinicWelcomeEmailAlreadySent(db, identity())).toBe(false);
    expect(tableQueries(db, "ai_flow_runs")).toHaveLength(1);
    expect(tableQueries(db, "email_log")).toHaveLength(1);
  });

  it("treats a null email page as a miss", async () => {
    const db = centralDb({
      email_log: [{ data: null, error: null }],
      ai_flow_runs: [empty()]
    });
    expect(await clinicWelcomeEmailAlreadySent(db, identity())).toBe(false);
    expect(tableQueries(db, "email_log")).toHaveLength(1);
  });

  it("treats a null prior-run page as no prior run", async () => {
    const db = centralDb({
      email_log: [empty()],
      ai_flow_runs: [{ data: null, error: null }]
    });
    expect(await clinicWelcomeEmailAlreadySent(db, identity())).toBe(false);
    expect(tableQueries(db, "ai_flow_runs")).toHaveLength(1);
  });

  it("throws when the email lookup fails", async () => {
    const db = centralDb({ email_log: [failed("db down")] });
    await expect(clinicWelcomeEmailAlreadySent(db, identity())).rejects.toThrow(
      "clinic welcome email lookup failed (email_log)"
    );
    expect(tableQueries(db, "email_log")).toHaveLength(1);
  });

  it("throws when the prior-run lookup fails", async () => {
    const db = centralDb({ email_log: [empty()], ai_flow_runs: [failed("db down")] });
    await expect(clinicWelcomeEmailAlreadySent(db, identity())).rejects.toThrow(
      "clinic welcome email lookup failed (ai_flow_runs)"
    );
  });

  it("throws when the run email lookup fails", async () => {
    const db = centralDb({
      email_log: [empty(), failed("db down")],
      ai_flow_runs: [{ data: [{ id: "run-9" }], error: null }]
    });
    await expect(clinicWelcomeEmailAlreadySent(db, identity())).rejects.toThrow(
      "clinic welcome email lookup failed (email_log)"
    );
    expect(tableQueries(db, "email_log")).toHaveLength(2);
  });
});

describe("clinicWelcomeEmailAlreadySent, vps tenant", () => {
  it("matches a prior welcome email by address on the box", async () => {
    const seen = boxFetch([[{ id: "email-1" }]]);
    const db = vpsDb();
    expect(await clinicWelcomeEmailAlreadySent(db, identity())).toBe(true);
    expect(seen).toHaveLength(1);
    expectBoxEmailRequest(seen[0], { to_email: EMAIL });
    expect(tableQueries(db, "email_log")).toHaveLength(0);
  });

  it("matches a prior welcome email by address on the box when the casing differs", async () => {
    const seen = boxFetch([[{ id: "email-1" }]]);
    const db = vpsDb();
    expect(
      await clinicWelcomeEmailAlreadySent(db, identity({ email: "ADA@Example.com" }))
    ).toBe(true);
    expect(seen).toHaveLength(1);
    expectBoxEmailRequest(seen[0], { to_email: "ADA@Example.com" });
    expect(tableQueries(db, "email_log")).toHaveLength(0);
  });

  it("matches a prior run by phone on the box after an address miss", async () => {
    const seen = boxFetch([[], [{ id: "email-2" }]]);
    const db = vpsDb({ ai_flow_runs: [{ data: [{ id: "run-9" }], error: null }] });
    expect(await clinicWelcomeEmailAlreadySent(db, identity())).toBe(true);
    expect(seen).toHaveLength(2);
    expectBoxEmailRequest(seen[0], { to_email: EMAIL });
    expectBoxEmailRequest(seen[1], { run_id: ["run-9"] });
    expect(tableQueries(db, "email_log")).toHaveLength(0);
  });

  it("returns false when the box has no welcome email", async () => {
    const seen = boxFetch([[], []]);
    const db = vpsDb({ ai_flow_runs: [{ data: [{ id: "run-9" }], error: null }] });
    expect(await clinicWelcomeEmailAlreadySent(db, identity())).toBe(false);
    expect(seen).toHaveLength(2);
    expect(tableQueries(db, "email_log")).toHaveLength(0);
  });

  it("throws when the box read fails instead of sending blind", async () => {
    boxFetch(["throw"]);
    const db = vpsDb();
    await expect(clinicWelcomeEmailAlreadySent(db, identity())).rejects.toThrow(
      "clinic welcome email lookup failed (email_log)"
    );
    expect(tableQueries(db, "email_log")).toHaveLength(0);
  });

  it("throws when the box answers ok false", async () => {
    boxFetch(["okFalse"]);
    const db = vpsDb();
    await expect(clinicWelcomeEmailAlreadySent(db, identity())).rejects.toThrow(
      "clinic welcome email lookup failed (email_log)"
    );
  });
});
