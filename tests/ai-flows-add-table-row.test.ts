import { describe, expect, it } from "vitest";
import {
  AiFlowValidationError,
  TRIGGER_SCOPE_KEYS,
  parseAiFlowDefinition,
  validateDefinitionSemantics
} from "@/lib/ai-flows/schema";
import { LIBRARY_STRIPPED_PLACEHOLDER, NIL_UUID, scrubDefinition } from "@/lib/ai-flows/scrub";
import { varsProducedByStep } from "@/lib/ai-flows/tree";
import type { CustomTableField } from "@/lib/custom-tables/types";
import { planStep } from "../supabase/functions/_shared/ai_flows/steps";
import type { FlowStep } from "../supabase/functions/_shared/ai_flows/types";
import { simulateTestAction } from "../supabase/functions/_shared/ai_flows/test_mode";
import {
  coerceCustomTableFieldValue,
  describeCustomTableRowErrors,
  executeAddTableRow,
  parseCustomTableFields,
  validateCustomTableRowValues
} from "../supabase/functions/_shared/ai_flows/custom_table_row";

/**
 * add_table_row: a flow step that writes a row to one of the business's
 * custom tables. These tests pin the authoring validation, the pure planner,
 * the worker-side executor, and the test-run simulation.
 */

const BUSINESS_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_BUSINESS_ID = "33333333-3333-4333-8333-333333333333";
const TABLE_ID = "11111111-1111-4111-8111-111111111111";

const FIELDS: CustomTableField[] = [
  { id: "name", label: "Name", type: "text", required: true, enabled: true },
  { id: "email", label: "Email", type: "text", required: false, enabled: true },
  { id: "score", label: "Score", type: "number", required: false, enabled: true },
  { id: "subscribed", label: "Subscribed", type: "checkbox", required: false, enabled: true },
  {
    id: "status",
    label: "Status",
    type: "select",
    required: false,
    enabled: true,
    options: ["New", "Won"]
  },
  {
    id: "tags",
    label: "Tags",
    type: "multi_select",
    required: false,
    enabled: true,
    options: ["A", "B"]
  },
  { id: "dob", label: "Date of birth", type: "date", required: false, enabled: true }
];

const TABLE_ROW = {
  id: TABLE_ID,
  business_id: BUSINESS_ID,
  name: "Leads",
  description: null,
  icon: null,
  row_link: "standalone",
  fields: FIELDS,
  position: 0,
  deleted_at: null,
  created_at: "2026-12-01T00:00:00.000Z",
  updated_at: "2026-12-01T00:00:00.000Z"
};

function defWith(step: Record<string, unknown>, extraSteps: Record<string, unknown>[] = []) {
  return {
    version: 1,
    trigger: { channel: "webhook", conditions: [] },
    steps: [
      {
        id: "x1",
        type: "extract_text",
        fields: [{ name: "lead_phone" }, { name: "lead_name" }, { name: "lead_email" }]
      },
      { id: "t1", type: "add_table_row", ...step },
      ...extraSteps
    ]
  };
}

function issuesOf(input: unknown): string[] {
  try {
    parseAiFlowDefinition(input);
    return [];
  } catch (e) {
    if (e instanceof AiFlowValidationError) return e.issues;
    throw e;
  }
}

function semanticsOf(input: unknown): string[] {
  // parseAiFlowDefinition throws on ANY issue (shape or semantic), so the
  // issue list is collected through issuesOf rather than a second parse.
  return issuesOf(input);
}

// --- In-memory PostgREST-like fake ------------------------------------------

type FakeRow = Record<string, unknown>;

/** The chainable surface the executor uses, typed exactly so tsc checks the fake. */
type FakeBuilder = {
  select(_cols?: string, opts?: { count?: string; head?: boolean }): FakeBuilder;
  insert(values: Record<string, unknown>): FakeBuilder;
  update(values: Record<string, unknown>): FakeBuilder;
  eq(col: string, val: unknown): FakeBuilder;
  is(col: string, val: unknown): FakeBuilder;
  order(col: string, opts: { ascending: boolean }): FakeBuilder;
  limit(n: number): FakeBuilder;
  maybeSingle(): Promise<{ data: unknown; error: { message: string } | null }>;
  then(resolve: (v: unknown) => void, reject?: (e: unknown) => void): void;
};

function createFakeClient(seed: {
  tables?: FakeRow[];
  rows?: FakeRow[];
  contacts?: FakeRow[];
  /** Force a DB error on the matching table+op, to cover the executor's failure paths. */
  fail?: Array<{ table: string; op: "select" | "insert" | "update"; message?: string }>;
  /** Insert succeeds but returns no row, to cover the "row was not created" path. */
  insertNoId?: boolean;
  /** Head-count queries return a null count, to cover the `?? 0` fallback. */
  countNull?: boolean;
  /** Force the custom_table_row_upsert RPC to error, to cover the upsert failure path. */
  rpcFail?: string;
  /** Force the RPC to return no rows, covering the "row was not created" failure path. */
  rpcEmpty?: boolean;
  /** Force the RPC to return null data (no error), covering the `?? []` fallback. */
  rpcNullData?: boolean;
  /**
   * Delete the matched row between the RPC's lookup and its update, to
   * cover the grid-delete race: a grid hard delete does not take the
   * per-key advisory lock, so it can commit in that window.
   */
  rpcDeleteBetweenLookupAndUpdate?: boolean;
}) {
  const state = {
    tables: (seed.tables ?? []).map((r) => ({ ...r })),
    rows: (seed.rows ?? []).map((r) => ({ ...r })),
    contacts: (seed.contacts ?? []).map((r) => ({ ...r }))
  };
  let rowSeq = 100;
  const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  /** Mirror of the real custom_table_row_upsert: atomic lookup + merge-or-insert under a per-key lock. */
  async function rpc(
    fn: string,
    args: Record<string, unknown>
  ): Promise<{ data: unknown; error: { message: string } | null }> {
    rpcCalls.push({ fn, args });
    if (seed.rpcFail) return { data: null, error: { message: seed.rpcFail } };
    if (fn !== "custom_table_row_upsert") throw new Error(`unexpected rpc ${fn}`);
    if (seed.rpcEmpty) return { data: [], error: null };
    if (seed.rpcNullData) return { data: null, error: null };
    const keyField = args.p_key_field_id as string;
    const keyValue = String(args.p_key_value ?? "");
    const existing = state.rows
      .filter(
        (r) =>
          r.table_id === args.p_table_id &&
          String(((r.field_values as Record<string, unknown> | null) ?? {})[keyField] ?? "") ===
            keyValue
      )
      .sort((a, b) => (String(a.created_at ?? "") < String(b.created_at ?? "") ? -1 : 1))[0];
    if (existing) {
      // A grid hard delete does not take the per-key advisory lock, so it
      // can commit between the RPC's lookup and its update. The seed flag
      // deletes the matched row at exactly that point, so the test pins
      // the fix with synthetic fixtures only.
      if (seed.rpcDeleteBetweenLookupAndUpdate === true) {
        const at = state.rows.findIndex((r) => r.id === existing.id);
        if (at !== -1) state.rows.splice(at, 1);
      }
      // Mirror of the real UPDATE ... RETURNING: the update only lands
      // when the row is still there. When it vanished, fall through to
      // the insert branch below instead of reporting an update on the
      // deleted id.
      const target = state.rows.find((r) => r.id === existing.id);
      if (target) {
        const patch = (args.p_patch ?? {}) as Record<string, unknown>;
        const clear = (args.p_clear ?? []) as string[];
        const merged =
          args.p_replace === true
            ? { ...patch }
            : { ...((target.field_values as Record<string, unknown> | null) ?? {}), ...patch };
        for (const key of clear) delete merged[key];
        target.field_values = merged;
        if (args.p_set_contact === true) target.contact_id = args.p_contact_id ?? null;
        target.edit_source = args.p_edit_source ?? null;
        target.edit_actor = args.p_edit_actor ?? null;
        target.updated_at = new Date().toISOString();
        return { data: [{ row_id: target.id, was_update: true }], error: null };
      }
    }
    // Insert branch: the row cap is enforced here, not in the caller.
    if (
      state.rows.filter((r) => r.table_id === args.p_table_id).length >=
      (args.p_max_rows as number)
    ) {
      const tableName =
        (state.tables.find((t) => t.id === args.p_table_id)?.name as string | undefined) ??
        "table";
      return {
        data: null,
        error: {
          message: `"${tableName}" is at ${args.p_max_rows} rows, which is the most a table can hold.`
        }
      };
    }
    const row: FakeRow = {
      id: `row-${rowSeq++}`,
      business_id: args.p_business_id,
      table_id: args.p_table_id,
      contact_id: args.p_set_contact === true ? (args.p_contact_id ?? null) : null,
      field_values: { ...(args.p_patch as Record<string, unknown>) },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      edit_source: args.p_edit_source ?? null,
      edit_actor: args.p_edit_actor ?? null
    };
    state.rows.push(row);
    return { data: [{ row_id: row.id, was_update: false }], error: null };
  }
  function tableData(name: string): FakeRow[] {
    if (name === "custom_tables") return state.tables;
    if (name === "custom_table_rows") return state.rows;
    if (name === "contacts") return state.contacts;
    throw new Error(`unexpected table ${name}`);
  }
  function makeBuilder(table: string) {
    const q: {
      op: "select" | "insert" | "update";
      countOpts?: { count?: string; head?: boolean };
      payload?: Record<string, unknown>;
      filters: Array<(row: FakeRow) => boolean>;
      orderBy?: { col: string; asc: boolean };
      limitN?: number;
    } = { op: "select", filters: [] };
    function execute(): { data: unknown; error: { message: string } | null; count: number | null } {
      const data = tableData(table);
      const forced = (seed.fail ?? []).find((f) => f.table === table && f.op === q.op);
      if (forced) {
        return { data: null, error: { message: forced.message ?? "db down" }, count: 0 };
      }
      if (q.op === "insert") {
        const row: FakeRow = {
          id: `row-${rowSeq++}`,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          ...q.payload
        };
        data.push(row);
        if (seed.insertNoId) return { data: [], error: null, count: 0 };
        return { data: [row], error: null, count: 1 };
      }
      let list = data.filter((row) => q.filters.every((f) => f(row)));
      if (q.op === "update") {
        for (const row of list) {
          Object.assign(row, q.payload, { updated_at: new Date().toISOString() });
        }
        return { data: list, error: null, count: list.length };
      }
      if (q.orderBy) {
        const { col, asc } = q.orderBy;
        list = [...list].sort((a, b) => {
          const av = String(a[col] ?? "");
          const bv = String(b[col] ?? "");
          if (av === bv) return 0;
          return asc ? (av < bv ? -1 : 1) : av > bv ? -1 : 1;
        });
      }
      if (q.limitN !== undefined) list = list.slice(0, q.limitN);
      if (q.countOpts?.head) {
        return { data: null, error: null, count: seed.countNull ? null : list.length };
      }
      return { data: list, error: null, count: list.length };
    }
    const builder: FakeBuilder = {
      select(_cols?: string, opts?: { count?: string; head?: boolean }) {
        q.countOpts = opts;
        return builder;
      },
      insert(values: Record<string, unknown>) {
        q.op = "insert";
        q.payload = values;
        return builder;
      },
      update(values: Record<string, unknown>) {
        q.op = "update";
        q.payload = values;
        return builder;
      },
      eq(col: string, val: unknown) {
        q.filters.push((row) => {
          const m = /^(.+)->>(.+)$/.exec(col);
          if (m) {
            const bag = row[m[1]] as Record<string, unknown> | null;
            return String(bag?.[m[2]] ?? "") === String(val);
          }
          return row[col] === val;
        });
        return builder;
      },
      is(col: string, val: unknown) {
        q.filters.push((row) => (val === null ? row[col] == null : row[col] === val));
        return builder;
      },
      order(col: string, opts: { ascending: boolean }) {
        q.orderBy = { col, asc: opts.ascending };
        return builder;
      },
      limit(n: number) {
        q.limitN = n;
        return builder;
      },
      async maybeSingle() {
        const res = execute();
        if (res.error) return { data: null, error: res.error };
        const list = res.data as FakeRow[];
        return { data: list[0] ?? null, error: null };
      },
      then(resolve: (v: unknown) => void, reject?: (e: unknown) => void) {
        try {
          resolve(execute());
        } catch (e) {
          reject?.(e);
        }
      }
    };
    return builder;
  }
  return { from: (table: string) => makeBuilder(table), rpc, __state: state, __rpcCalls: rpcCalls };
}

describe("schema: add_table_row", () => {
  const base = {
    tableId: TABLE_ID,
    tableName: "Leads",
    values: { name: "{{vars.lead_name}}", email: "{{vars.lead_email}}" }
  };

  it("accepts a full step and registers the saveAs var", () => {
    const def = parseAiFlowDefinition(
      defWith(
        { ...base, upsertKeyField: "email", contactPhoneVar: "lead_phone", saveAs: "lead_row_id" },
        [
          {
            id: "after",
            type: "notify_owner",
            message: "Row: {{vars.lead_row_id}}",
            when: { var: "lead_phone", notEquals: "none" }
          }
        ]
      )
    );
    expect(def.steps).toHaveLength(3);
    expect(semanticsOf(defWith({ ...base, saveAs: "lead_row_id" }))).toEqual([]);
    const step = parseAiFlowDefinition(defWith({ ...base, saveAs: "lead_row_id" })).steps[1];
    expect(varsProducedByStep(step)).toEqual(["lead_row_id"]);
  });

  it("rejects a missing tableId and a non-uuid tableId", () => {
    expect(issuesOf(defWith({ tableName: "Leads", values: { name: "x" } }))).toEqual(
      expect.arrayContaining([expect.stringContaining("tableId")])
    );
    expect(issuesOf(defWith({ ...base, tableId: "not-a-uuid" }))).toEqual(
      expect.arrayContaining([expect.stringContaining("tableId")])
    );
  });

  it("rejects an empty values map and a value that is not a template string", () => {
    expect(issuesOf(defWith({ ...base, values: {} }))).toEqual(
      expect.arrayContaining([expect.stringContaining("values")])
    );
    expect(issuesOf(defWith({ ...base, values: { name: "" } }))).toEqual(
      expect.arrayContaining([expect.stringContaining("values")])
    );
  });

  it("rejects an upsert key that names no mapped column", () => {
    expect(semanticsOf(defWith({ ...base, upsertKeyField: "phone" }))).toEqual([
      expect.stringContaining('upserts on column "phone" which is not one of its mapped columns')
    ]);
  });

  it("rejects a contact phone var no earlier step produces", () => {
    expect(semanticsOf(defWith({ ...base, contactPhoneVar: "nope_phone" }))).toEqual([
      expect.stringContaining("contactPhoneVar {{vars.nope_phone}} which no earlier step produces")
    ]);
  });

  it("rejects a value template that references an unknown var", () => {
    expect(
      semanticsOf(defWith({ ...base, values: { name: "{{vars.nobody}}" } }))
    ).toEqual([expect.stringContaining("uses {{vars.nobody}} before any step produces it")]);
  });

  it("accepts Meta trigger fields in value templates (page_id, page_name)", () => {
    expect(
      semanticsOf(
        defWith({
          ...base,
          values: { name: "{{vars.lead_name}}", email: "{{trigger.page_name}}" }
        })
      )
    ).toEqual([]);
    expect(TRIGGER_SCOPE_KEYS).toContain("page_id");
    expect(TRIGGER_SCOPE_KEYS).toContain("page_name");
    expect(TRIGGER_SCOPE_KEYS).toContain("instagram_account_id");
  });
});

describe("planStep: add_table_row", () => {
  const step = {
    id: "t1",
    type: "add_table_row",
    tableId: TABLE_ID,
    tableName: "Leads",
    values: {
      name: "{{vars.lead_name}}",
      email: "{{vars.lead_email}}",
      score: "{{vars.lead_score}}",
      status: "New"
    },
    upsertKeyField: "email",
    contactPhoneVar: "lead_phone",
    saveAs: "lead_row_id"
  } as unknown as FlowStep;

  it("renders value templates, drops empties, and resolves the contact phone to E.164", () => {
    const plan = planStep(step, {
      vars: {
        lead_name: " Ada ",
        lead_email: "ada@example.com",
        lead_score: "",
        lead_phone: "(602) 555-0100"
      },
      trigger: { channel: "webhook", page_id: "123", page_name: "Acme" }
    });
    expect(plan).toEqual({
      ok: true,
      action: {
        kind: "add_table_row",
        tableId: TABLE_ID,
        tableName: "Leads",
        values: { name: "Ada", email: "ada@example.com", status: "New" },
        upsertKeyField: "email",
        contactE164: "+16025550100",
        saveAs: "lead_row_id"
      }
    });
  });

  it("fails when every value renders empty", () => {
    const plan = planStep(
      {
        ...step,
        values: { name: "{{vars.missing_name}}" },
        contactPhoneVar: undefined,
        upsertKeyField: undefined,
        saveAs: undefined
      } as unknown as FlowStep,
      { vars: {}, trigger: { channel: "webhook" } }
    );
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toContain("every value rendered empty");
  });

  it("fails when the contact phone var is set but not dialable", () => {
    const plan = planStep(
      { ...step, values: { name: "Ada" } } as unknown as FlowStep,
      { vars: { lead_phone: "not a phone", lead_name: "Ada" }, trigger: { channel: "webhook" } }
    );
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toContain("not a usable phone number");
  });

  it("plans without a contact link when no contact phone var is configured", () => {
    const plan = planStep(
      {
        ...step,
        contactPhoneVar: undefined,
        values: { name: "{{vars.lead_name}}" }
      } as unknown as FlowStep,
      { vars: { lead_name: "Ada" }, trigger: { channel: "webhook" } }
    );
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.action).not.toHaveProperty("contactE164");
  });

  it("plans a minimal step with no optional fields and an empty contact var", () => {
    const plan = planStep(
      {
        id: "t1",
        type: "add_table_row",
        tableId: TABLE_ID,
        values: { name: "{{vars.lead_name}}" },
        contactPhoneVar: "lead_phone"
      } as unknown as FlowStep,
      { vars: { lead_name: "Ada", lead_phone: "" }, trigger: { channel: "webhook" } }
    );
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.action).toEqual({
        kind: "add_table_row",
        tableId: TABLE_ID,
        values: { name: "Ada" }
      });
    }
  });

  it("treats a non-string contact var as no contact link", () => {
    const plan = planStep(
      {
        id: "t1",
        type: "add_table_row",
        tableId: TABLE_ID,
        values: { name: "{{vars.lead_name}}" },
        contactPhoneVar: "lead_phone"
      } as unknown as FlowStep,
      { vars: { lead_name: "Ada", lead_phone: 6025550100 }, trigger: { channel: "webhook" } }
    );
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.action).not.toHaveProperty("contactE164");
  });
});

describe("executeAddTableRow (worker-side executor)", () => {
  const input = {
    tableId: TABLE_ID,
    values: { name: "Ada", email: "ada@example.com", score: "42", subscribed: "yes" }
  };

  it("inserts a row with coerced values and returns its id", async () => {
    const client = createFakeClient({ tables: [TABLE_ROW] });
    const res = await executeAddTableRow(client as never, BUSINESS_ID, input);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("expected ok");
    expect(res.updated).toBe(false);
    expect(typeof res.rowId).toBe("string");
    expect(client.__state.rows).toHaveLength(1);
    const row = client.__state.rows[0];
    expect(row.business_id).toBe(BUSINESS_ID);
    expect(row.table_id).toBe(TABLE_ID);
    expect(row.field_values).toEqual({
      name: "Ada",
      email: "ada@example.com",
      score: 42,
      subscribed: true
    });
  });

  it("rejects a table from another business (same message as a missing table)", async () => {
    const client = createFakeClient({ tables: [{ ...TABLE_ROW, business_id: OTHER_BUSINESS_ID }] });
    const res = await executeAddTableRow(client as never, BUSINESS_ID, input);
    expect(res).toEqual({
      ok: false,
      error: `add_table_row: table "${TABLE_ID}" was not found for this business.`
    });
    expect(client.__state.rows).toHaveLength(0);
  });

  it("rejects a deleted table", async () => {
    const client = createFakeClient({
      tables: [{ ...TABLE_ROW, deleted_at: "2026-12-02T00:00:00.000Z" }]
    });
    const res = await executeAddTableRow(client as never, BUSINESS_ID, input);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("was not found for this business");
  });

  it("rejects an unknown column by name and lists the real columns", async () => {
    const client = createFakeClient({ tables: [TABLE_ROW] });
    const res = await executeAddTableRow(client as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { nickname: "Ada" }
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('has no column called "nickname"');
      expect(res.error).toContain("Name, Email, Score, Subscribed, Status, Tags, Date of birth");
    }
    expect(client.__state.rows).toHaveLength(0);
  });

  it("resolves a column by its label as well as its id", async () => {
    const client = createFakeClient({ tables: [TABLE_ROW] });
    const res = await executeAddTableRow(client as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { Name: "Ada" }
    });
    expect(res.ok).toBe(true);
    expect(client.__state.rows[0].field_values).toEqual({ name: "Ada" });
  });

  it("resolves a column by a label that is not its id, and refuses an ambiguous label", async () => {
    const client = createFakeClient({ tables: [TABLE_ROW] });
    // "Date of birth" is the dob column's label, not its id.
    const byLabel = await executeAddTableRow(client as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada", "Date of birth": "1990-05-01" }
    });
    expect(byLabel.ok).toBe(true);
    expect(client.__state.rows[0].field_values).toEqual({ name: "Ada", dob: "1990-05-01" });
    // Two columns sharing one label cannot be told apart.
    const ambiguousFields: CustomTableField[] = [
      { id: "first", label: "Name", type: "text", required: false, enabled: true },
      { id: "second", label: "Name", type: "text", required: false, enabled: true }
    ];
    const ambiguousClient = createFakeClient({
      tables: [{ ...TABLE_ROW, fields: ambiguousFields }]
    });
    const ambiguous = await executeAddTableRow(ambiguousClient as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { Name: "Ada" }
    });
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) {
      expect(ambiguous.error).toContain('has no column called "Name"');
    }
    // An empty column reference is not a column either.
    const empty = await executeAddTableRow(client as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada", "": "x" }
    });
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.error).toContain('has no column called ""');
  });

  it("fails the upsert when the key names no column of the table", async () => {
    const client = createFakeClient({ tables: [TABLE_ROW] });
    const res = await executeAddTableRow(client as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada", email: "ada@example.com" },
      upsertKeyField: "nope"
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('upsert key "nope" is not a column of "Leads"');
  });

  it("fails when the table has no usable columns", async () => {
    const client = createFakeClient({
      tables: [{ ...TABLE_ROW, fields: "not an array" }]
    });
    const res = await executeAddTableRow(client as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada" }
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('table "Leads" has no usable columns');
  });

  it("reports database failures instead of crashing", async () => {
    const load = createFakeClient({
      tables: [TABLE_ROW],
      fail: [{ table: "custom_tables", op: "select" }]
    });
    const loadErr = await executeAddTableRow(load as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada" }
    });
    expect(loadErr.ok).toBe(false);
    if (!loadErr.ok) expect(loadErr.error).toContain("could not load the table: db down");

    const linked = { ...TABLE_ROW, row_link: "contact" };
    const contactErr = createFakeClient({
      tables: [linked],
      contacts: [{ id: "c-1", business_id: BUSINESS_ID, customer_e164: "+16025550100" }],
      fail: [{ table: "contacts", op: "select" }]
    });
    const contactRes = await executeAddTableRow(contactErr as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada" },
      contactE164: "+16025550100"
    });
    expect(contactRes.ok).toBe(false);
    if (!contactRes.ok) expect(contactRes.error).toContain("could not look up the contact: db down");

    const seeded = {
      id: "row-1",
      table_id: TABLE_ID,
      field_values: { name: "Ada", email: "ada@example.com" },
      created_at: "2026-12-01T00:00:00.000Z"
    };
    const updateErr = createFakeClient({
      tables: [TABLE_ROW],
      rows: [seeded],
      rpcFail: "db down"
    });
    const updateRes = await executeAddTableRow(updateErr as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada", email: "ada@example.com" },
      upsertKeyField: "email"
    });
    expect(updateRes.ok).toBe(false);
    if (!updateRes.ok) expect(updateRes.error).toContain("could not upsert the row: db down");

    const countErr = createFakeClient({
      tables: [TABLE_ROW],
      fail: [{ table: "custom_table_rows", op: "select", message: "count failed" }]
    });
    const countRes = await executeAddTableRow(countErr as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada" }
    });
    expect(countRes.ok).toBe(false);
    if (!countRes.ok) expect(countRes.error).toContain("could not count the rows: count failed");

    const insertErr = createFakeClient({
      tables: [TABLE_ROW],
      fail: [{ table: "custom_table_rows", op: "insert" }]
    });
    const insertRes = await executeAddTableRow(insertErr as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada" }
    });
    expect(insertRes.ok).toBe(false);
    if (!insertRes.ok) expect(insertRes.error).toContain("could not save the row: db down");

    const noId = createFakeClient({ tables: [TABLE_ROW], insertNoId: true });
    const noIdRes = await executeAddTableRow(noId as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada" }
    });
    expect(noIdRes.ok).toBe(false);
    if (!noIdRes.ok) expect(noIdRes.error).toContain("the row was not created");
  });

  it("covers the remaining executor branches: nameless tables, linked upserts, null counts", async () => {
    // A table row with no usable name reads as "table" in error copy.
    const nameless = createFakeClient({ tables: [{ ...TABLE_ROW, name: 42 }] });
    const namelessRes = await executeAddTableRow(nameless as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { nope: "x" }
    });
    expect(namelessRes.ok).toBe(false);
    if (!namelessRes.ok) expect(namelessRes.error).toContain('"table" has no column called "nope"');

    // An upsert on a contact-linked table stamps the contact onto the update.
    const linked = { ...TABLE_ROW, row_link: "contact" };
    const contact = { id: "c-1", business_id: BUSINESS_ID, customer_e164: "+16025550100" };
    const linkedUpsert = createFakeClient({
      tables: [linked],
      rows: [{ id: "row-1", table_id: TABLE_ID, field_values: { name: "Ada", email: "ada@example.com" }, created_at: "2026-12-01T00:00:00.000Z" }],
      contacts: [contact]
    });
    const linkedRes = await executeAddTableRow(linkedUpsert as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada", email: "ada@example.com", score: "43" },
      upsertKeyField: "email",
      contactE164: "+16025550100"
    });
    expect(linkedRes.ok).toBe(true);
    if (linkedRes.ok) expect(linkedRes.updated).toBe(true);
    expect(linkedUpsert.__state.rows[0].contact_id).toBe("c-1");

    // A null row count reads as zero rows, so the insert proceeds.
    const nullCount = createFakeClient({ tables: [TABLE_ROW], countNull: true });
    const nullCountRes = await executeAddTableRow(nullCount as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada" }
    });
    expect(nullCountRes.ok).toBe(true);
  });

  it("rejects a bad value and a missing required column", async () => {
    const client = createFakeClient({ tables: [TABLE_ROW] });
    const bad = await executeAddTableRow(client as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada", score: "not a number" }
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain("Score is the wrong kind of value");
    const missing = await executeAddTableRow(client as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { email: "ada@example.com" }
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain("Name is required");
    expect(client.__state.rows).toHaveLength(0);
  });

  it("upserts by key column: a redelivery updates the same row instead of duplicating it", async () => {
    const client = createFakeClient({ tables: [TABLE_ROW] });
    const upsert = { ...input, upsertKeyField: "email" };
    const first = await executeAddTableRow(client as never, BUSINESS_ID, upsert);
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("expected ok");
    expect(first.updated).toBe(false);
    const second = await executeAddTableRow(client as never, BUSINESS_ID, {
      ...upsert,
      values: { ...input.values, score: "43" }
    });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error("expected ok");
    expect(second.updated).toBe(true);
    expect(second.rowId).toBe(first.rowId);
    expect(client.__state.rows).toHaveLength(1);
    expect(client.__state.rows[0].field_values).toEqual({
      name: "Ada",
      email: "ada@example.com",
      score: 43,
      subscribed: true
    });
  });

  it("upserts through the custom_table_row_upsert RPC, patching only the new values", async () => {
    // The lookup-then-insert race: the old code looked the row up, then
    // inserted when the lookup missed, so two overlapping runs could both
    // miss and both insert (field_values has no unique key). The lookup +
    // merge-or-insert now happens inside the RPC under a per-key advisory
    // lock, so the executor sends the key and the patch and never looks the
    // row up itself. The merge still patches only the new values, so a cell
    // edited in between survives.
    const seeded = {
      id: "row-1",
      table_id: TABLE_ID,
      field_values: { name: "Old", email: "ada@example.com", score: 99 },
      created_at: "2026-12-01T00:00:00.000Z"
    };
    const client = createFakeClient({ tables: [TABLE_ROW], rows: [seeded] });
    const res = await executeAddTableRow(client as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada", email: "ada@example.com" },
      upsertKeyField: "email"
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("expected ok");
    expect(res.updated).toBe(true);
    expect(res.rowId).toBe("row-1");
    expect(client.__rpcCalls).toHaveLength(1);
    const call = client.__rpcCalls[0];
    expect(call.fn).toBe("custom_table_row_upsert");
    expect(call.args.p_business_id).toBe(BUSINESS_ID);
    expect(call.args.p_table_id).toBe(TABLE_ID);
    expect(call.args.p_key_field_id).toBe("email");
    expect(call.args.p_key_value).toBe("ada@example.com");
    expect(call.args.p_patch).toEqual({ name: "Ada", email: "ada@example.com" });
    expect(call.args.p_clear).toEqual([]);
    expect(call.args.p_replace).toBe(false);
    expect(call.args.p_set_contact).toBe(false);
    expect(call.args.p_contact_id).toBeNull();
    expect(call.args.p_edit_source).toBe("aiflow");
    expect(call.args.p_edit_actor).toBeNull();
    expect(call.args.p_max_rows).toBe(5000);
    // The cell the patch never touched (score 99, edited in between) survives.
    expect(client.__state.rows[0].field_values).toEqual({
      name: "Ada",
      email: "ada@example.com",
      score: 99
    });
  });

  it("inserts a fresh row when the matched row is deleted between the lookup and the update", async () => {
    // Bugbot follow-up on the upsert RPC: the lookup found the row, but a
    // grid hard delete (which does not take the per-key advisory lock)
    // committed before the update, so the old code still returned the dead
    // id with was_update true and saveAs kept it. The RPC now checks
    // UPDATE ... RETURNING, and when no row comes back it inserts a fresh
    // row instead of reporting an update.
    const seeded = {
      id: "row-1",
      table_id: TABLE_ID,
      field_values: { name: "Old", email: "ada@example.com" },
      created_at: "2026-12-01T00:00:00.000Z"
    };
    const client = createFakeClient({
      tables: [TABLE_ROW],
      rows: [seeded],
      rpcDeleteBetweenLookupAndUpdate: true
    });
    const res = await executeAddTableRow(client as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada", email: "ada@example.com" },
      upsertKeyField: "email"
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("expected ok");
    expect(res.updated).toBe(false);
    expect(res.rowId).not.toBe("row-1");
    expect(client.__state.rows).toHaveLength(1);
    expect(client.__state.rows[0].id).toBe(res.rowId);
    expect(client.__state.rows[0].field_values).toEqual({
      name: "Ada",
      email: "ada@example.com"
    });
  });

  it("stamps the contact onto the RPC upsert on a contact-linked table", async () => {
    const linked = { ...TABLE_ROW, row_link: "contact" };
    const contact = { id: "c-1", business_id: BUSINESS_ID, customer_e164: "+16025550100" };
    const client = createFakeClient({
      tables: [linked],
      rows: [
        {
          id: "row-1",
          table_id: TABLE_ID,
          field_values: { name: "Ada", email: "ada@example.com" },
          created_at: "2026-12-01T00:00:00.000Z"
        }
      ],
      contacts: [contact]
    });
    const res = await executeAddTableRow(client as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada", email: "ada@example.com" },
      upsertKeyField: "email",
      contactE164: "+16025550100"
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("expected ok");
    expect(res.updated).toBe(true);
    expect(client.__rpcCalls).toHaveLength(1);
    expect(client.__rpcCalls[0].args.p_set_contact).toBe(true);
    expect(client.__rpcCalls[0].args.p_contact_id).toBe("c-1");
    expect(client.__state.rows[0].contact_id).toBe("c-1");
  });

  it("fails when the upsert RPC returns no row", async () => {
    // The RPC always returns exactly one row or raises; a bare empty result
    // means something is deeply wrong, so the executor fails clearly
    // instead of reporting ok with no row id.
    const seeded = {
      id: "row-1",
      table_id: TABLE_ID,
      field_values: { name: "Ada", email: "ada@example.com" },
      created_at: "2026-12-01T00:00:00.000Z"
    };
    const client = createFakeClient({ tables: [TABLE_ROW], rows: [seeded], rpcEmpty: true });
    const res = await executeAddTableRow(client as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada", email: "ada@example.com" },
      upsertKeyField: "email"
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("the row was not created");
    expect(client.__state.rows).toHaveLength(1);
  });

  it("fails when the upsert RPC returns no data at all", async () => {
    const seeded = {
      id: "row-1",
      table_id: TABLE_ID,
      field_values: { name: "Ada", email: "ada@example.com" },
      created_at: "2026-12-01T00:00:00.000Z"
    };
    const client = createFakeClient({ tables: [TABLE_ROW], rows: [seeded], rpcNullData: true });
    const res = await executeAddTableRow(client as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada", email: "ada@example.com" },
      upsertKeyField: "email"
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("the row was not created");
    expect(client.__state.rows).toHaveLength(1);
  });

  it("fails clearly when no table is picked (a scrubbed library copy)", async () => {
    const client = createFakeClient({ tables: [TABLE_ROW] });
    const res = await executeAddTableRow(client as never, BUSINESS_ID, {
      tableId: NIL_UUID,
      values: { name: "Ada" }
    });
    expect(res).toEqual({
      ok: false,
      error: "add_table_row: no table is picked for this step; pick a table in the flow editor."
    });
    expect(client.__state.rows).toHaveLength(0);
  });

  it("a scrubbed library copy still parses, and its step fails clearly until a table is picked", async () => {
    const scrubbed = scrubDefinition(
      parseAiFlowDefinition(
        defWith(
          {
            tableId: TABLE_ID,
            tableName: "Leads",
            values: { name: "{{vars.lead_name}}", email: "{{vars.lead_email}}" },
            upsertKeyField: "email",
            contactPhoneVar: "lead_phone",
            saveAs: "lead_row_id"
          },
          []
        )
      ),
      { knownNames: [] }
    );
    // The scrubbed copy is schema-valid (nil table, placeholder name and
    // templates), so installing it succeeds; the run fails clearly instead.
    const reparsed = parseAiFlowDefinition(scrubbed);
    const step = reparsed.steps.find((s) => s.type === "add_table_row");
    expect(step).toBeDefined();
    expect((step as { tableId: string }).tableId).toBe(NIL_UUID);
    expect((step as { tableName?: string }).tableName).toBe(LIBRARY_STRIPPED_PLACEHOLDER);
    const client = createFakeClient({ tables: [TABLE_ROW] });
    const res = await executeAddTableRow(client as never, BUSINESS_ID, {
      tableId: (step as { tableId: string }).tableId,
      values: { name: "Ada", email: "ada@example.com" }
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("no table is picked for this step");
  });

  it("fails the upsert when the key column has no value to match on", async () => {
    const client = createFakeClient({ tables: [TABLE_ROW] });
    const res = await executeAddTableRow(client as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada" },
      upsertKeyField: "email"
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("upsert key");
  });

  it("rejects a multi-select column as the upsert key", async () => {
    const client = createFakeClient({ tables: [TABLE_ROW] });
    const res = await executeAddTableRow(client as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada", tags: "A" },
      upsertKeyField: "tags"
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("single-value column");
  });

  it("refuses the insert when the table is at the row cap", async () => {
    const rows = Array.from({ length: 5000 }, (_, i) => ({
      id: `row-${i}`,
      business_id: BUSINESS_ID,
      table_id: TABLE_ID,
      contact_id: null,
      field_values: { name: `Row ${i}` },
      created_at: "2026-12-01T00:00:00.000Z",
      updated_at: "2026-12-01T00:00:00.000Z"
    }));
    const client = createFakeClient({ tables: [TABLE_ROW], rows });
    const res = await executeAddTableRow(client as never, BUSINESS_ID, input);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("is at 5000 rows");
    expect(client.__state.rows).toHaveLength(5000);
  });

  it("upserts at the row cap still update the existing row", async () => {
    // The cap is enforced inside the upsert RPC on the insert branch only:
    // a table at the cap must still update the row the key matches, or a
    // redelivery would start failing once the table fills up.
    const rows: FakeRow[] = Array.from({ length: 4999 }, (_, i) => ({
      id: `row-${i}`,
      business_id: BUSINESS_ID,
      table_id: TABLE_ID,
      contact_id: null,
      field_values: { name: `Row ${i}` },
      created_at: "2026-12-01T00:00:00.000Z",
      updated_at: "2026-12-01T00:00:00.000Z"
    }));
    rows.push({
      id: "row-ada",
      business_id: BUSINESS_ID,
      table_id: TABLE_ID,
      contact_id: null,
      field_values: { name: "Ada", email: "ada@example.com", score: 99 },
      created_at: "2026-12-01T00:00:00.000Z",
      updated_at: "2026-12-01T00:00:00.000Z"
    });
    const client = createFakeClient({ tables: [TABLE_ROW], rows });
    const res = await executeAddTableRow(client as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada", email: "ada@example.com", score: "43" },
      upsertKeyField: "email"
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("expected ok");
    expect(res.updated).toBe(true);
    expect(res.rowId).toBe("row-ada");
    expect(client.__state.rows).toHaveLength(5000);
    expect(client.__state.rows.find((r) => r.id === "row-ada")?.field_values).toEqual({
      name: "Ada",
      email: "ada@example.com",
      score: 43
    });
  });

  it("refuses the upsert insert when the table is at the row cap", async () => {
    const rows = Array.from({ length: 5000 }, (_, i) => ({
      id: `row-${i}`,
      business_id: BUSINESS_ID,
      table_id: TABLE_ID,
      contact_id: null,
      field_values: { name: `Row ${i}` },
      created_at: "2026-12-01T00:00:00.000Z",
      updated_at: "2026-12-01T00:00:00.000Z"
    }));
    const client = createFakeClient({ tables: [TABLE_ROW], rows });
    const res = await executeAddTableRow(client as never, BUSINESS_ID, {
      tableId: TABLE_ID,
      values: { name: "Ada", email: "ada@example.com" },
      upsertKeyField: "email"
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("is at 5000 rows");
    expect(client.__state.rows).toHaveLength(5000);
  });

  it("links the row to the contact on a contact-linked table, and fails when the contact is missing", async () => {
    const linked = { ...TABLE_ROW, row_link: "contact" };
    const contact = {
      id: "44444444-4444-4444-8444-444444444444",
      business_id: BUSINESS_ID,
      customer_e164: "+16025550100"
    };
    const withContact = createFakeClient({ tables: [linked], contacts: [contact] });
    const ok = await executeAddTableRow(withContact as never, BUSINESS_ID, {
      ...input,
      contactE164: "+16025550100"
    });
    expect(ok.ok).toBe(true);
    expect(withContact.__state.rows[0].contact_id).toBe(contact.id);
    const missing = createFakeClient({ tables: [linked], contacts: [] });
    const res = await executeAddTableRow(missing as never, BUSINESS_ID, {
      ...input,
      contactE164: "+16025550100"
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("no contact with phone +16025550100");
    expect(missing.__state.rows).toHaveLength(0);
  });

  it("ignores the contact phone on a standalone table", async () => {
    const client = createFakeClient({ tables: [TABLE_ROW], contacts: [] });
    const res = await executeAddTableRow(client as never, BUSINESS_ID, {
      ...input,
      contactE164: "+16025550100"
    });
    expect(res.ok).toBe(true);
    expect(client.__state.rows[0].contact_id).toBeNull();
  });
});

describe("worker-side validation mirrors src/lib/custom-tables/core", () => {
  it("parseCustomTableFields agrees with parseTableFields on good and junk input", async () => {
    const { parseTableFields } = await import("@/lib/custom-tables/core");
    const cases: unknown[] = [
      FIELDS,
      [{ id: "x", label: "X", type: "text", required: true }],
      [{ id: "x", label: "X", type: "bogus", required: true }],
      [{ label: "No id", type: "text" }],
      "not an array",
      null,
      [{ id: "x", label: "X", type: "select", required: false, options: ["A"] }],
      // More than the per-table cap: parsing stops at twenty.
      Array.from({ length: 21 }, (_, i) => ({
        id: `f${i}`,
        label: `Field ${i}`,
        type: "text",
        required: false
      })),
      // Junk entries are skipped, not thrown.
      [42, "x", null, { id: "ok", label: "Ok", type: "text", required: false }],
      // A label over the cap is dropped.
      [{ id: "long", label: "x".repeat(61), type: "text", required: false }],
      // Options that are not an array clean to nothing, so the select drops.
      [{ id: "x", label: "X", type: "select", required: false, options: "nope" }],
      // A non-string label reads as empty and drops the field.
      [{ id: "x", label: 42, type: "text", required: false }],
      // Help is kept when a string, dropped when not.
      [
        { id: "a", label: "A", type: "text", required: false, help: "Some help" },
        { id: "b", label: "B", type: "text", required: false, help: 42 }
      ]
    ];
    for (const raw of cases) {
      expect(parseCustomTableFields(raw)).toEqual(parseTableFields(raw));
    }
  });

  it("coerceCustomTableFieldValue agrees with coerceFieldValue on every field type", async () => {
    const { coerceFieldValue } = await import("@/lib/custom-tables/core");
    const raws: Record<string, string[]> = {
      name: ["Ada", "  ", "x".repeat(600)],
      score: ["42", " 42 ", "$1,234", "not a number", ""],
      subscribed: ["yes", "no", "TRUE", "off", "maybe", ""],
      status: ["New", "won", "Lost", ""],
      tags: ["A, B", "A", "Z", "A, A", ""],
      dob: ["2026-09-01", "2026-02-31", "09/01/2026", ""]
    };
    for (const field of FIELDS) {
      for (const raw of raws[field.id] ?? ["Ada"]) {
        expect(coerceCustomTableFieldValue(field, raw)).toEqual(coerceFieldValue(field, raw));
      }
    }
  });

  it("validateCustomTableRowValues agrees with validateRowValues on typed bags", async () => {
    const { validateRowValues, describeRowErrors } = await import("@/lib/custom-tables/core");
    const bags: Record<string, unknown>[] = [
      { name: "Ada", email: "ada@example.com", score: 42, subscribed: true },
      { name: "Ada", score: "not a number" },
      { name: "Ada", status: "Lost" },
      { email: "ada@example.com" },
      { name: "Ada", dob: "2026-02-31" },
      { name: "Ada", tags: ["A", "B"] },
      { name: "Ada", tags: ["Z"] },
      { name: "Ada", subscribed: "maybe" },
      { name: "" },
      { name: "Ada", unknown_column: "x" },
      { name: "Ada", score: Number.NaN },
      // Wrong-typed values, one per column kind.
      { name: 42 },
      { name: "Ada", score: 1e16 },
      { name: "Ada", dob: 42 },
      { name: "Ada", status: 42 },
      { name: "Ada", tags: "A" },
      { name: "Ada", tags: [42] },
      // Over the text cap.
      { name: "x".repeat(600) }
    ];
    for (const bag of bags) {
      const mine = validateCustomTableRowValues(FIELDS, bag);
      const theirs = validateRowValues(FIELDS, bag);
      expect(mine).toEqual(theirs);
      if (!mine.ok && !theirs.ok) {
        expect(describeCustomTableRowErrors(FIELDS, mine.errors)).toEqual(
          describeRowErrors(FIELDS, theirs.errors)
        );
      }
    }
    // A non-object bag reads as empty (a missing required column, not a crash).
    for (const raw of [null, "not an object", 42]) {
      expect(validateCustomTableRowValues(FIELDS, raw)).toEqual(validateRowValues(FIELDS, raw));
    }
    // Selects without an options list have no valid choice at all.
    const noOptions: CustomTableField[] = [
      { id: "name", label: "Name", type: "text", required: true, enabled: true },
      { id: "status", label: "Status", type: "select", required: false, enabled: true },
      { id: "tags", label: "Tags", type: "multi_select", required: false, enabled: true }
    ];
    for (const bag of [
      { name: "Ada", status: "New" },
      { name: "Ada", tags: ["A"] },
      { name: "Ada" }
    ]) {
      const mine = validateCustomTableRowValues(noOptions, bag);
      const theirs = validateRowValues(noOptions, bag);
      expect(mine).toEqual(theirs);
      if (!mine.ok && !theirs.ok) {
        expect(describeCustomTableRowErrors(noOptions, mine.errors)).toEqual(
          describeRowErrors(noOptions, theirs.errors)
        );
      }
    }
  });

  it("validateCustomTableRowValues skips disabled columns, clears blanks, and caps row size", async () => {
    const { validateRowValues, describeRowErrors } = await import("@/lib/custom-tables/core");
    // A disabled column accepts nothing and requires nothing.
    const withDisabled: CustomTableField[] = [
      ...FIELDS,
      { id: "archived", label: "Archived", type: "checkbox", required: true, enabled: false }
    ];
    const mine = validateCustomTableRowValues(withDisabled, { name: "Ada", archived: "yes" });
    expect(mine).toEqual(validateRowValues(withDisabled, { name: "Ada", archived: "yes" }));
    expect(mine.ok).toBe(true);
    // An explicitly blanked optional column lands in `cleared`, not in values.
    const cleared = validateCustomTableRowValues(FIELDS, { name: "Ada", email: "" });
    expect(cleared).toEqual(validateRowValues(FIELDS, { name: "Ada", email: "" }));
    if (cleared.ok) expect(cleared.cleared).toEqual(["email"]);
    // Twenty long-text columns at their cap exceed the serialized row cap.
    const wide: CustomTableField[] = Array.from({ length: 20 }, (_, i) => ({
      id: `f${i}`,
      label: `Field ${i}`,
      type: "long_text" as const,
      required: false,
      enabled: true
    }));
    const big = Object.fromEntries(wide.map((f) => [f.id, "x".repeat(2000)]));
    const oversized = validateCustomTableRowValues(wide, big);
    const theirsBig = validateRowValues(wide, big);
    expect(oversized).toEqual(theirsBig);
    expect(oversized.ok).toBe(false);
    if (!oversized.ok && !theirsBig.ok) {
      expect(describeCustomTableRowErrors(wide, oversized.errors)).toEqual(
        describeRowErrors(wide, theirsBig.errors)
      );
      expect(describeCustomTableRowErrors(wide, oversized.errors)).toContain("too much text");
    }
  });
});

describe("test-mode simulation: add_table_row", () => {
  it("simulates the write (never touches the CRM) and stamps saveAs empty", () => {
    const scope = { vars: {} as Record<string, unknown> };
    const result = simulateTestAction(
      {
        kind: "add_table_row",
        tableId: TABLE_ID,
        values: { name: "Ada" },
        saveAs: "lead_row_id"
      },
      scope
    );
    expect(result).toEqual({
      simulated: "add_table_row",
      tableId: TABLE_ID,
      values: { name: "Ada" },
      saved: { lead_row_id: "" }
    });
    expect(scope.vars.lead_row_id).toBe("");
  });

  it("reports the table name and upsert key, and stamps nothing without saveAs", () => {
    const scope = { vars: {} as Record<string, unknown> };
    const result = simulateTestAction(
      {
        kind: "add_table_row",
        tableId: TABLE_ID,
        tableName: "Leads",
        values: { name: "Ada", email: "ada@example.com" },
        upsertKeyField: "email"
      },
      scope
    );
    expect(result).toEqual({
      simulated: "add_table_row",
      tableId: TABLE_ID,
      tableName: "Leads",
      values: { name: "Ada", email: "ada@example.com" },
      upsertKeyField: "email"
    });
    expect(scope.vars).toEqual({});
  });
});
