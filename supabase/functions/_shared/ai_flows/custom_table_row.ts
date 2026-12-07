/**
 * Custom-table row writes for the ai-flow worker (Edge runtime).
 *
 * The worker cannot import the Node-side custom-tables modules
 * (src/lib/custom-tables/* use the `@/` alias and server-only code, and the
 * Edge deploy boundary stops at supabase/functions), so the row-write rules
 * it needs live here, mirroring src/lib/custom-tables/core.ts (validation)
 * and src/lib/custom-tables/db.ts (storage) exactly. The mirror is pinned by
 * the parity tests in tests/ai-flows-add-table-row.test.ts: any drift between
 * this module and core.ts fails that suite, so change one and the test tells
 * you to change the other.
 *
 * The executor loads the table scoped to the run's business, so a tableId
 * from another business reads as "not found" (never leaked), validates the
 * rendered column values against the table's schema, and inserts (or, with
 * an upsert key, updates the matching row) into `custom_table_rows` with the
 * same columns `createCustomTableRow` writes.
 */

// Minimal structural Supabase client (same approach as _shared/chat_spend_cap.ts:
// PromiseLike, not Promise, so supabase-js's thenable PostgrestFilterBuilder
// satisfies the interface structurally).
//
// Mirrors supabase-js's two-stage builder: `from()` exposes the table verbs
// (select/insert/update), and only the result of those exposes the row
// filters. A second `.select()` (the `.insert(...).select("id")` shape)
// returns the transform builder, which can only finish the query
// (maybeSingle / await), never add more filters.
type DbResult = { data: unknown; error: { message: string } | null; count?: number | null };

interface TableRowTransformBuilder extends PromiseLike<DbResult> {
  maybeSingle(): PromiseLike<DbResult>;
}

interface TableRowFilterBuilder extends PromiseLike<DbResult> {
  eq(col: string, val: unknown): TableRowFilterBuilder;
  is(col: string, val: unknown): TableRowFilterBuilder;
  order(col: string, opts: { ascending: boolean }): TableRowFilterBuilder;
  limit(n: number): TableRowFilterBuilder;
  select(cols?: string, opts?: { count?: "exact"; head?: boolean }): TableRowTransformBuilder;
  maybeSingle(): PromiseLike<DbResult>;
}

interface TableRowQueryBuilder {
  select(cols?: string, opts?: { count?: "exact"; head?: boolean }): TableRowFilterBuilder;
  insert(values: Record<string, unknown>): TableRowFilterBuilder;
  update(values: Record<string, unknown>): TableRowFilterBuilder;
}

export interface CustomTableRowSupabase {
  from(table: string): TableRowQueryBuilder;
  /**
   * The custom_table_row_apply RPC (see
   * supabase/migrations/20260825194223_custom_table_row_apply.sql): the one
   * statement that merges a patch under the row lock. Same shape as
   * CircuitRpcDb in calendar_circuit.ts.
   */
  rpc(
    fn: "custom_table_row_apply",
    args: {
      p_table_id: string;
      p_row_id: string;
      p_patch: Record<string, unknown>;
      p_clear: string[];
      p_replace: boolean;
      p_set_contact: boolean;
      p_contact_id: string | null;
      p_edit_source: string | null;
      p_edit_actor: string | null;
    }
  ): PromiseLike<{ data: unknown; error: { message: string } | null }>;
}

/** Mirror of NIL_UUID in src/lib/ai-flows/scrub.ts: a scrubbed library copy's table. */
const NIL_UUID = "00000000-0000-0000-0000-000000000000";

// --- Field shapes (structural copies of src/lib/custom-tables/types.ts) ---

export const CUSTOM_TABLE_FIELD_TYPES = [
  "text",
  "long_text",
  "number",
  "date",
  "checkbox",
  "select",
  "multi_select"
] as const;

export type CustomTableFieldType = (typeof CUSTOM_TABLE_FIELD_TYPES)[number];

export type CustomTableField = {
  id: string;
  label: string;
  help?: string;
  type: CustomTableFieldType;
  options?: string[];
  required: boolean;
  enabled: boolean;
};

export type CustomTableFieldValue = string | number | boolean | string[];

// Caps, mirrored from src/lib/custom-tables/types.ts (same values, same names).
const FIELD_ID_PATTERN = /^[a-z0-9_]{1,40}$/;
const MAX_FIELDS_PER_TABLE = 20;
const MAX_FIELD_LABEL_LENGTH = 60;
const MAX_FIELD_HELP_LENGTH = 160;
const MAX_FIELD_OPTIONS = 20;
const MAX_OPTION_LENGTH = 80;
const MAX_TEXT_VALUE_LENGTH = 500;
const MAX_LONG_TEXT_VALUE_LENGTH = 2_000;
const MAX_SERIALIZED_ROW_BYTES = 16_000;
const MAX_NUMBER_VALUE = 1e15;
const MAX_ROWS_PER_TABLE = 5_000;
const DATE_VALUE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function fieldHasOptions(type: CustomTableFieldType): boolean {
  return type === "select" || type === "multi_select";
}

function cleanOptions(raw: unknown): string[] {
  return (Array.isArray(raw) ? raw : [])
    .filter((o): o is string => typeof o === "string")
    .map((o) => o.trim())
    .filter((o) => o.length > 0 && o.length <= MAX_OPTION_LENGTH)
    .filter((o, i, all) => all.indexOf(o) === i)
    .slice(0, MAX_FIELD_OPTIONS);
}

/**
 * Normalize the stored `fields` column. Mirror of parseTableFields in
 * src/lib/custom-tables/core.ts: junk entries are dropped rather than thrown.
 */
export function parseCustomTableFields(raw: unknown): CustomTableField[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const fields: CustomTableField[] = [];
  for (const entry of raw) {
    if (fields.length >= MAX_FIELDS_PER_TABLE) break;
    if (typeof entry !== "object" || entry === null) continue;
    const f = entry as Record<string, unknown>;
    const id = typeof f.id === "string" ? f.id : "";
    const label = typeof f.label === "string" ? f.label.trim() : "";
    const type = f.type as CustomTableFieldType;
    if (!FIELD_ID_PATTERN.test(id) || seen.has(id)) continue;
    if (!label || label.length > MAX_FIELD_LABEL_LENGTH) continue;
    if (!CUSTOM_TABLE_FIELD_TYPES.includes(type)) continue;

    let options: string[] | undefined;
    if (fieldHasOptions(type)) {
      options = cleanOptions(f.options);
      // A select with fewer than two choices is not a choice.
      if (options.length < 2) continue;
    }

    const help = typeof f.help === "string" ? f.help.trim().slice(0, MAX_FIELD_HELP_LENGTH) : "";
    seen.add(id);
    fields.push({
      id,
      label,
      ...(help ? { help } : {}),
      type,
      ...(options ? { options } : {}),
      required: f.required === true,
      // Absent reads as enabled, so definitions stored before the flag
      // existed keep working.
      enabled: f.enabled !== false
    });
  }
  return fields;
}

// --- Tier two: strict, for submitted values (mirror of core.ts) ---

export type RowValueErrorCode =
  | "required"
  | "wrong_type"
  | "too_long"
  | "out_of_range"
  | "bad_date"
  | "not_an_option"
  | "row_too_large";

export type RowValueError = { fieldId: string; code: RowValueErrorCode };

export type ValidateRowResult =
  | {
      ok: true;
      values: Record<string, CustomTableFieldValue>;
      cleared: string[];
    }
  | { ok: false; errors: RowValueError[] };

function validateOne(
  field: CustomTableField,
  raw: unknown
): { ok: true; value: CustomTableFieldValue } | { ok: false; code: RowValueErrorCode } {
  switch (field.type) {
    case "text":
    case "long_text": {
      if (typeof raw !== "string") return { ok: false, code: "wrong_type" };
      const max = field.type === "text" ? MAX_TEXT_VALUE_LENGTH : MAX_LONG_TEXT_VALUE_LENGTH;
      const trimmed = raw.trim();
      if (trimmed.length > max) return { ok: false, code: "too_long" };
      return { ok: true, value: trimmed };
    }
    case "number": {
      if (typeof raw !== "number" || !Number.isFinite(raw)) {
        return { ok: false, code: "wrong_type" };
      }
      if (Math.abs(raw) > MAX_NUMBER_VALUE) return { ok: false, code: "out_of_range" };
      return { ok: true, value: raw };
    }
    case "date": {
      if (typeof raw !== "string") return { ok: false, code: "wrong_type" };
      const trimmed = raw.trim();
      if (!DATE_VALUE_PATTERN.test(trimmed)) return { ok: false, code: "bad_date" };
      // Round-tripping catches "2026-02-31", which the pattern happily allows.
      const parsed = new Date(`${trimmed}T00:00:00Z`);
      if (Number.isNaN(parsed.getTime()) || !parsed.toISOString().startsWith(trimmed)) {
        return { ok: false, code: "bad_date" };
      }
      return { ok: true, value: trimmed };
    }
    case "checkbox": {
      if (typeof raw !== "boolean") return { ok: false, code: "wrong_type" };
      return { ok: true, value: raw };
    }
    case "select": {
      if (typeof raw !== "string") return { ok: false, code: "wrong_type" };
      const trimmed = raw.trim();
      const match = (field.options ?? []).find(
        (o) => o.toLowerCase() === trimmed.toLowerCase()
      );
      if (!match) return { ok: false, code: "not_an_option" };
      // Answer the OWNER's casing, not the writer's.
      return { ok: true, value: match };
    }
    case "multi_select": {
      if (!Array.isArray(raw)) return { ok: false, code: "wrong_type" };
      if (raw.some((v) => typeof v !== "string")) return { ok: false, code: "wrong_type" };
      const chosen: string[] = [];
      for (const entry of raw as string[]) {
        const match = (field.options ?? []).find(
          (o) => o.toLowerCase() === entry.trim().toLowerCase()
        );
        if (!match) return { ok: false, code: "not_an_option" };
        if (!chosen.includes(match)) chosen.push(match);
      }
      return { ok: true, value: chosen };
    }
  }
}

function isEmptyValue(raw: unknown): boolean {
  return (
    raw === undefined ||
    raw === null ||
    (typeof raw === "string" && raw.trim() === "") ||
    (Array.isArray(raw) && raw.length === 0)
  );
}

/**
 * Validate a submitted value bag against the table's columns. Mirror of
 * validateRowValues in src/lib/custom-tables/core.ts: unknown field ids are
 * DISCARDED rather than refused, required columns must be answered.
 */
export function validateCustomTableRowValues(
  fields: readonly CustomTableField[],
  raw: unknown,
  options: { partial?: boolean } = {}
): ValidateRowResult {
  const input = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const values: Record<string, CustomTableFieldValue> = {};
  const cleared: string[] = [];
  const errors: RowValueError[] = [];

  for (const field of fields) {
    if (!field.enabled) continue;
    const mentioned = Object.prototype.hasOwnProperty.call(input, field.id);
    const supplied = input[field.id];
    if (isEmptyValue(supplied)) {
      if (field.required && (mentioned || !options.partial)) {
        errors.push({ fieldId: field.id, code: "required" });
      } else if (mentioned) cleared.push(field.id);
      continue;
    }
    const checked = validateOne(field, supplied);
    if (!checked.ok) {
      errors.push({ fieldId: field.id, code: checked.code });
      continue;
    }
    values[field.id] = checked.value;
  }

  if (errors.length > 0) return { ok: false, errors };
  if (JSON.stringify(values).length > MAX_SERIALIZED_ROW_BYTES) {
    return { ok: false, errors: [{ fieldId: "", code: "row_too_large" }] };
  }
  return { ok: true, values, cleared };
}

/** Mirror of describeRowErrors in src/lib/custom-tables/core.ts. */
export function describeCustomTableRowErrors(
  fields: readonly CustomTableField[],
  errors: readonly RowValueError[]
): string {
  const parts = errors.map((err) => {
    const field = fields.find((f) => f.id === err.fieldId);
    const label = field?.label ?? "That row";
    switch (err.code) {
      case "required":
        return `${label} is required`;
      case "too_long":
        return `${label} is too long`;
      case "out_of_range":
        return `${label} is too big a number`;
      case "bad_date":
        return `${label} needs a date like 2026-09-01`;
      case "not_an_option": {
        const options = field?.options ?? [];
        return options.length > 0
          ? `${label} must be one of: ${options.join(", ")}`
          : `${label} is not one of the choices`;
      }
      case "row_too_large":
        return "That row holds too much text";
      default:
        return `${label} is the wrong kind of value`;
    }
  });
  return parts.join(". ") + ".";
}

/**
 * Turn a rendered template string into the value its column expects. Mirror
 * of coerceFieldValue in src/lib/custom-tables/core.ts: every value arrives
 * as a string (templates render to strings), and all coercion lives here.
 */
export function coerceCustomTableFieldValue(
  field: CustomTableField,
  raw: string
): { ok: true; value: CustomTableFieldValue } | { ok: false; code: RowValueErrorCode } {
  const trimmed = raw.trim();
  switch (field.type) {
    case "number": {
      const n = Number(trimmed.replace(/[$,\s]/g, ""));
      if (trimmed === "" || Number.isNaN(n)) return { ok: false, code: "wrong_type" };
      return validateOne(field, n);
    }
    case "checkbox": {
      const yes = ["true", "yes", "y", "1", "on", "checked"];
      const no = ["false", "no", "n", "0", "off", "unchecked"];
      const lowered = trimmed.toLowerCase();
      if (yes.includes(lowered)) return validateOne(field, true);
      if (no.includes(lowered)) return validateOne(field, false);
      return { ok: false, code: "wrong_type" };
    }
    case "multi_select": {
      const parts = trimmed
        .split(",")
        .map((p) => p.trim())
        .filter((p) => p.length > 0);
      return validateOne(field, parts);
    }
    default:
      return validateOne(field, trimmed);
  }
}

/**
 * Resolve a column by its id, or by the label the author saw in the table
 * picker. Mirror of resolveFieldReference in src/lib/custom-tables/core.ts:
 * an unrecognized column is an explicit error, never a silently dropped value.
 */
export function resolveCustomTableField(
  fields: readonly CustomTableField[],
  ref: string
): { ok: true; field: CustomTableField } | { ok: false; detail: "field_not_found" | "field_ambiguous" } {
  const needle = ref.trim().toLowerCase();
  if (!needle) return { ok: false, detail: "field_not_found" };
  const byId = fields.find((f) => f.id === needle);
  if (byId) return { ok: true, field: byId };
  const exact = fields.filter((f) => f.label.trim().toLowerCase() === needle);
  if (exact.length === 1) return { ok: true, field: exact[0] };
  if (exact.length > 1) return { ok: false, detail: "field_ambiguous" };
  return { ok: false, detail: "field_not_found" };
}

// --- Executor ---

export type AddTableRowInput = {
  /** UUID of the custom_tables row. */
  tableId: string;
  /** Rendered column values, keyed by column id or label. */
  values: Record<string, string>;
  /** Field id of the upsert key column, when the step upserts instead of inserting. */
  upsertKeyField?: string;
  /** E.164 of the lead, when the step links the row to a contact. */
  contactE164?: string;
};

export type AddTableRowResult =
  | { ok: true; rowId: string; updated: boolean }
  | { ok: false; error: string };

type LoadedTable = {
  id: string;
  name: string;
  rowLink: "standalone" | "contact";
  fields: CustomTableField[];
};

async function loadTable(
  supabase: CustomTableRowSupabase,
  businessId: string,
  tableId: string
): Promise<LoadedTable | null | { error: string }> {
  const { data, error } = await supabase
    .from("custom_tables")
    .select("id, business_id, name, row_link, fields")
    .eq("business_id", businessId)
    .eq("id", tableId)
    .is("deleted_at", null)
    .maybeSingle();
  if (error) return { error: `add_table_row: could not load the table: ${error.message}` };
  const row = data as {
    id?: string;
    name?: string;
    row_link?: string;
    fields?: unknown;
  } | null;
  if (!row || typeof row.id !== "string") return null;
  return {
    id: row.id,
    name: typeof row.name === "string" ? row.name : "table",
    rowLink: row.row_link === "contact" ? "contact" : "standalone",
    fields: parseCustomTableFields(row.fields)
  };
}

/**
 * Write one row to a business's custom table, from a flow step.
 *
 * Business scoping is enforced by the table load (business_id + id + live):
 * a tableId from another business reads as "not found", never leaked.
 * Column names are validated against the table's schema, values are coerced
 * per column type and required columns are enforced, and the row cap
 * (MAX_ROWS_PER_TABLE) is honored, all mirroring the dashboard tool path
 * (customTableAddRowTool + createCustomTableRow). With an upsert key, a
 * redelivery finds the row the first attempt wrote and updates it instead
 * of inserting a duplicate.
 */
export async function executeAddTableRow(
  supabase: CustomTableRowSupabase,
  businessId: string,
  input: AddTableRowInput
): Promise<AddTableRowResult> {
  // A scrubbed library copy carries the nil table until the owner picks one
  // of their own tables (see scrubDefinition): fail clearly here, naming the
  // fix, instead of reporting the nil UUID as "not found for this business".
  if (input.tableId === NIL_UUID) {
    return {
      ok: false,
      error: "add_table_row: no table is picked for this step; pick a table in the flow editor."
    };
  }
  const table = await loadTable(supabase, businessId, input.tableId);
  if (table && "error" in table) return { ok: false, error: table.error };
  if (!table) {
    return {
      ok: false,
      error: `add_table_row: table "${input.tableId}" was not found for this business.`
    };
  }
  if (table.fields.length === 0) {
    return { ok: false, error: `add_table_row: table "${table.name}" has no usable columns.` };
  }
  // Only enabled columns accept writes (a disabled column is not a column
  // the step can address, same as the dashboard tool path).
  const writable = table.fields.filter((f) => f.enabled);
  const labels = writable.map((f) => f.label).join(", ");

  // Resolve every mapped column, then coerce its rendered string.
  const coerced: Record<string, unknown> = {};
  for (const [key, rendered] of Object.entries(input.values)) {
    const found = resolveCustomTableField(writable, key);
    if (!found.ok) {
      return {
        ok: false,
        error:
          `add_table_row: "${table.name}" has no column called "${key}". ` +
          `Its columns are: ${labels}.`
      };
    }
    const value = coerceCustomTableFieldValue(found.field, rendered);
    if (!value.ok) {
      return {
        ok: false,
        error: `add_table_row: ${describeCustomTableRowErrors(writable, [
          { fieldId: found.field.id, code: value.code }
        ])}`
      };
    }
    coerced[found.field.id] = value.value;
  }
  const checked = validateCustomTableRowValues(writable, coerced);
  if (!checked.ok) {
    return {
      ok: false,
      error: `add_table_row: ${describeCustomTableRowErrors(writable, checked.errors)}`
    };
  }
  const values = checked.values;

  // Upsert key: resolved against the same columns, and must carry a value.
  let keyField: CustomTableField | null = null;
  let keyValue: CustomTableFieldValue | null = null;
  if (input.upsertKeyField) {
    const found = resolveCustomTableField(writable, input.upsertKeyField);
    if (!found.ok) {
      return {
        ok: false,
        error: `add_table_row: upsert key "${input.upsertKeyField}" is not a column of "${table.name}".`
      };
    }
    keyField = found.field;
    if (keyField.type === "multi_select") {
      return {
        ok: false,
        error: `add_table_row: upsert key "${keyField.label}" must be a single-value column.`
      };
    }
    const v = values[keyField.id];
    if (v === undefined) {
      return {
        ok: false,
        error:
          `add_table_row: upsert key "${keyField.label}" has no value to match on; ` +
          `map the column in values.`
      };
    }
    keyValue = v;
  }

  // Contact link: only a contact-linked table takes one, and the contact must
  // exist for this business (a lead that was never filed is a step failure
  // with a fix, not a silently unlinked row).
  let contactId: string | null = null;
  if (table.rowLink === "contact" && input.contactE164) {
    const { data, error } = await supabase
      .from("contacts")
      .select("id")
      .eq("business_id", businessId)
      .eq("customer_e164", input.contactE164)
      .maybeSingle();
    if (error) {
      return { ok: false, error: `add_table_row: could not look up the contact: ${error.message}` };
    }
    const contact = data as { id?: string } | null;
    if (!contact || typeof contact.id !== "string") {
      return {
        ok: false,
        error:
          `add_table_row: no contact with phone ${input.contactE164} exists for this business; ` +
          `file the contact first (for example with an upsert_customer step).`
      };
    }
    contactId = contact.id;
  }

  // Upsert: a redelivery finds the row the first attempt wrote and updates
  // it (merge, new values win) instead of inserting a duplicate. The merge
  // happens inside the custom_table_row_apply RPC, under the row lock:
  // reading field_values, merging in app code, and writing the whole bag
  // back lost a cell edited between the read and the write (grid, AI
  // coworker, or a second redelivery), the exact race updateCustomTableRow
  // in src/lib/custom-tables/db.ts avoids the same way.
  if (keyField && keyValue !== null) {
    const { data, error } = await supabase
      .from("custom_table_rows")
      .select("id")
      .eq("table_id", table.id)
      .eq(`field_values->>${keyField.id}`, String(keyValue))
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (error) {
      return {
        ok: false,
        error: `add_table_row: could not look up the existing row: ${error.message}`
      };
    }
    const existing = data as { id?: string } | null;
    if (existing && typeof existing.id === "string") {
      const { data: applied, error: applyError } = await supabase.rpc("custom_table_row_apply", {
        p_table_id: table.id,
        p_row_id: existing.id,
        p_patch: values,
        p_clear: [],
        p_replace: false,
        p_set_contact: contactId !== null,
        p_contact_id: contactId,
        p_edit_source: "aiflow",
        p_edit_actor: null
      });
      if (applyError) {
        return {
          ok: false,
          error: `add_table_row: could not update the row: ${applyError.message}`
        };
      }
      const appliedRows = (applied ?? []) as Array<{ id?: string }>;
      if (appliedRows.length > 0) {
        return { ok: true, rowId: existing.id, updated: true };
      }
      // The row was deleted between the lookup and the apply: the RPC
      // returns nothing for a missing row, so fall through to the insert
      // below and re-file it rather than reporting a phantom update.
    }
  }

  // Insert: honor the per-table row cap, same as createCustomTableRow.
  const { count, error: countError } = await supabase
    .from("custom_table_rows")
    .select("id", { count: "exact", head: true })
    .eq("table_id", table.id);
  if (countError) {
    return { ok: false, error: `add_table_row: could not count the rows: ${countError.message}` };
  }
  if ((count ?? 0) >= MAX_ROWS_PER_TABLE) {
    return {
      ok: false,
      error: `add_table_row: "${table.name}" is at ${MAX_ROWS_PER_TABLE} rows, which is the most a table can hold.`
    };
  }
  const { data: inserted, error: insertError } = await supabase
    .from("custom_table_rows")
    .insert({
      business_id: businessId,
      table_id: table.id,
      contact_id: contactId,
      field_values: values,
      created_by: null,
      edit_source: null,
      edit_actor: null
    })
    .select("id")
    .maybeSingle();
  if (insertError) {
    return { ok: false, error: `add_table_row: could not save the row: ${insertError.message}` };
  }
  const row = inserted as { id?: string } | null;
  if (!row || typeof row.id !== "string") {
    return { ok: false, error: "add_table_row: the row was not created." };
  }
  return { ok: true, rowId: row.id, updated: false };
}
