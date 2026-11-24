/**
 * Lead-backlog import: a spreadsheet of backlog leads → one webhook flow
 * event per row.
 *
 * The owner uploads an Excel/CSV sheet on the import-leads page; the client
 * converts .xlsx to CSV text and POSTs it to
 * /api/dashboard/aiflows/lead-import, which parses here (`parseLeadBacklog`)
 * and, per row, either:
 *   - feeds it through `processWebhookFlowEvent`, the SAME path a
 *     Zapier/Make bridge event takes, so every enabled `webhook`-channel
 *     flow trigger-matches the row with zero flow changes, or
 *   - when the owner picked a TARGET FLOW (`flowId`), enqueues a run of that
 *     one flow directly, no webhook trigger required, the same "just run
 *     this flow with this input" contract as the Run-now button, with the
 *     row's fields as the trigger scope.
 *
 * Drip pacing: row N's runs carry `earliest_claim_at = now + N * interval`,
 * which the worker's claim RPC honors (the quiet-hours deferral mechanism),
 * so a 200-lead backlog releases over hours instead of blasting the tenant's
 * SMS/email budgets in one sweep.
 *
 * Idempotent per row: the dedupe key is the row's explicit id column
 * (event_id / lead_id / id, namespaced by the source label) or the payload
 * digest, so re-uploading the same sheet never double-enqueues.
 *
 * Service-role only. Owner authorization is the API route's job, same trust
 * model as src/lib/csv/contacts.ts.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { parseCsv } from "@/lib/csv/csv";
import { processWebhookFlowEvent, webhookEventKey } from "@/lib/ai-flows/webhook-events";
import { webhookTriggerScope } from "@/lib/ai-flows/trigger-eval";
import { enqueueAiFlowRun } from "@/lib/ai-flows/db";
import { recordSystemLog } from "@/lib/db/system-logs";
import { isPlausibleEmail } from "../../../supabase/functions/_shared/email_shape";
import type { PhoneMismatchDetail } from "@/lib/contacts/identity";
import { recordImportedPhoneMismatch, upsertContactIdentity } from "@/lib/contacts/identity";
import {
  emailIlikePattern,
  isDialableContactKey,
  isEmailContactKey
} from "../../../supabase/functions/_shared/contact_key";
import { normalizeE164 } from "../../../supabase/functions/_shared/normalize_e164";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** Each row can fan out SMS/email, so the cap is far below the CSV import's. */
export const MAX_BACKLOG_ROWS = 500;

export const DEFAULT_DRIP_INTERVAL_SECONDS = 60;
/** 1 hour between rows is already a ~3-week horizon at the row cap. */
export const MAX_DRIP_INTERVAL_SECONDS = 3600;

export const DEFAULT_BACKLOG_SOURCE = "backlog_import";

/**
 * Columns treated as the row's caller idempotency key, in precedence order.
 * (parseCsv normalizes headers to lowercase snake-ish keys.)
 */
const ID_COLUMNS = ["event_id", "lead_id", "id"] as const;

export type LeadBacklogParseResult =
  | { ok: true; headers: string[]; rows: Record<string, string>[] }
  | { ok: false; error: string };

/** Parse + bound the uploaded sheet (CSV text; .xlsx is converted client-side). */
export function parseLeadBacklog(csvText: string): LeadBacklogParseResult {
  const parsed = parseCsv(csvText);
  if (!parsed.ok) return parsed;
  if (parsed.rows.length === 0) {
    return { ok: false, error: "The sheet has a header but no lead rows." };
  }
  if (parsed.rows.length > MAX_BACKLOG_ROWS) {
    return {
      ok: false,
      error: `Too many rows (${parsed.rows.length}); the limit is ${MAX_BACKLOG_ROWS} per upload.`
    };
  }
  return { ok: true, headers: parsed.headers, rows: parsed.rows };
}

// ---------------------------------------------------------------------------
// Sheet ↔ flow fit check (preview heuristic)
//
// A flow's extract_text steps read the trigger text (the flattened row), so
// their field names, lead_name, lead_phone, lead_email, product…, are what
// the flow EXPECTS each lead to supply. The preview compares those against
// the sheet's columns/values and warns about fields the sheet doesn't appear
// to provide (e.g. a Telnyx billing report has phone-shaped values but no
// name/email/product), so the owner catches a wrong file before 49 runs try
// to mine it. Heuristic and advisory only, it never blocks the import.
// ---------------------------------------------------------------------------

/** Minimal structural view of a definition (works for any AiFlowDefinition). */
type StepLike = {
  type?: unknown;
  fields?: Array<{ name?: unknown }>;
  branches?: Array<{ steps?: StepLike[] }>;
  else?: StepLike[];
};
type DefinitionLike = {
  trigger?: { channel?: unknown };
  triggers?: Array<{ channel?: unknown }>;
  steps?: StepLike[];
};

/** True when the flow starts from a webhook event (primary OR extra trigger). */
export function flowHasWebhookTrigger(definition: unknown): boolean {
  const def = definition as DefinitionLike | null;
  if (def?.trigger?.channel === "webhook") return true;
  return (def?.triggers ?? []).some((t) => t?.channel === "webhook");
}

/**
 * The field names the flow's extract_text steps read from the trigger text,
 * i.e. what each imported row is expected to supply. Walks branch arms and
 * else-paths too; deduped in first-seen order. Only extract_text counts:
 * browse_extract reads a fetched page and email_extract reads a mailbox, so
 * their fields say nothing about the sheet.
 */
export function expectedTriggerFields(definition: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = (steps: StepLike[] | undefined) => {
    for (const step of steps ?? []) {
      if (step.type === "extract_text") {
        for (const f of step.fields ?? []) {
          if (typeof f.name === "string" && !seen.has(f.name)) {
            seen.add(f.name);
            out.push(f.name);
          }
        }
      }
      for (const arm of step.branches ?? []) walk(arm.steps);
      walk(step.else);
    }
  };
  walk((definition as DefinitionLike | null)?.steps);
  return out;
}

/** Tokens too generic to indicate a match on their own ("lead_phone" must
 *  match on "phone", not on "lead"). */
const GENERIC_FIELD_TOKENS = new Set([
  "lead",
  "customer",
  "client",
  "contact",
  "the",
  "a",
  "of",
  "digits",
  "value",
  "info",
  "detail",
  "details",
  "field",
  "data"
]);

/** Fold common synonyms onto one canonical token so a "mobile" column
 *  satisfies a lead_phone field. */
function canonicalToken(token: string): string {
  if (["mobile", "cell", "tel", "telephone", "phone"].includes(token)) return "phone";
  if (["mail", "email"].includes(token)) return "email";
  return token;
}

/** Split snake/camel/kebab identifiers into canonical lowercase tokens. */
function tokensOf(identifier: string): Set<string> {
  const parts = identifier
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return new Set(parts.map(canonicalToken));
}

const PHONE_VALUE_RE = /^\+?\d{7,15}$/;

/** How many sample rows the value-shape fallback scans. */
const FIT_SAMPLE_ROWS = 20;

/**
 * Which expected fields the sheet does NOT appear to supply. A field counts
 * as supplied when a column name shares a meaningful (non-generic) token with
 * it, or, for phone/email fields, when any sampled cell value has the right
 * shape (a billing export's number columns really do hold phones, even though
 * no column is called "phone").
 */
export function missingSheetFields(
  expectedFields: string[],
  headers: string[],
  rows: Record<string, string>[]
): string[] {
  const headerTokens = headers.map((h) => tokensOf(h));
  const sample = rows.slice(0, FIT_SAMPLE_ROWS);

  // Phone values get formatting characters stripped ("(602) 555-1234").
  // Deliberately NOT dots: stripping them would turn monetary decimals like
  // "0.004000" into 7-digit "phones" and mute the warning on billing sheets.
  const anyPhoneValue = (): boolean =>
    sample.some((row) =>
      Object.values(row).some((v) => PHONE_VALUE_RE.test(v.replace(/[\s()-]/g, "")))
    );
  const anyEmailValue = (): boolean =>
    sample.some((row) => Object.values(row).some((v) => isPlausibleEmail(v.trim())));

  return expectedFields.filter((field) => {
    const fieldTokens = [...tokensOf(field)].filter((t) => !GENERIC_FIELD_TOKENS.has(t));
    // A field named only in generic terms ("details") is unjudgeable, stay
    // quiet rather than warn on every sheet.
    if (fieldTokens.length === 0) return false;
    if (fieldTokens.some((t) => headerTokens.some((ht) => ht.has(t)))) return false;
    if (fieldTokens.includes("phone") && anyPhoneValue()) return false;
    if (fieldTokens.includes("email") && anyEmailValue()) return false;
    return true;
  });
}

export type LeadBacklogRowOutcome = {
  /** 1-based file row (row 1 is the header). */
  row: number;
  /**
   * enqueued, at least one flow run was queued for this row.
   * duplicate, a flow matched but the row was already enqueued earlier
   *             (same lead re-imported); nothing new was queued.
   * no_match, no enabled webhook flow's conditions matched the row.
   * skipped, the row had no non-empty cells to send.
   * error, this row's enqueue failed (see `errors`); other rows still apply.
   * held, the row's email matched a customer with a different real phone:
   *        it was not enqueued, so no flow run and no text went to either
   *        number (see `heldMismatches`); the owner reviews it.
   */
  status: "enqueued" | "duplicate" | "no_match" | "skipped" | "error" | "held";
  /** When the row's runs become claimable (absent = immediately). */
  earliestClaimAt?: string;
};

/**
 * Known phone/email column names for the mismatch hold. Only these are
 * read: a blocking decision must never rest on a guessed column (a value
 * scan would false-positive on a name or notes cell).
 */
const HOLD_PHONE_COLUMNS = [
  "phone",
  "lead_phone",
  "customer_phone",
  "contact_phone",
  "mobile",
  "cell",
  "tel",
  "telephone",
  "phone_number"
] as const;
const HOLD_EMAIL_COLUMNS = [
  "email",
  "lead_email",
  "customer_email",
  "contact_email",
  "email_address"
] as const;

/**
 * Phone-mismatch hold: a row whose email matches exactly one customer with
 * a DIFFERENT real phone is held, not enqueued. The flow would create a
 * duplicate contact at runtime (record_customer_interaction has no email
 * merge), and the imported number must never be texted. Fail-open: any
 * lookup failure enqueues the row exactly as it did before the hold
 * existed, so a broken lookup can never block a backlog.
 */
async function findPhoneMismatch(
  db: SupabaseClient,
  businessId: string,
  row: Record<string, string>,
  fileRow: number
): Promise<PhoneMismatchDetail | null> {
  try {
    const phoneCell = HOLD_PHONE_COLUMNS.map((c) => row[c] ?? "").find((v) => v.trim() !== "");
    const emailCell = HOLD_EMAIL_COLUMNS.map((c) => row[c] ?? "").find((v) => v.trim() !== "");
    if (!phoneCell || !emailCell) return null;
    const phone = normalizeE164(phoneCell);
    const email = emailCell.trim();
    if (!phone || !email) return null;
    const { data, error } = await db
      .from("contacts")
      .select("id, customer_e164, type")
      .eq("business_id", businessId)
      .ilike("email", emailIlikePattern(email))
      .limit(2);
    if (error) return null;
    const rows = (data ?? []) as Array<{ id?: string; customer_e164?: string; type?: string }>;
    if (rows.length !== 1 || rows[0].type !== "customer") return null;
    const established = rows[0].customer_e164;
    if (!established || !isDialableContactKey(established) || established === phone) return null;
    return {
      row: fileRow,
      contactId: rows[0].id,
      email,
      establishedPhone: established,
      importedPhone: phone
    };
  } catch {
    return null;
  }
}

/**
 * Placeholder promote: a row whose email matches exactly one email-keyed
 * customer (no real phone yet) and which carries a dialable phone
 * promotes that placeholder onto the phone BEFORE the row enqueues. The
 * flow runtime has no email merge, so without this the runtime would
 * create a duplicate contact. Only an email-keyed match promotes, so a
 * row with no placeholder match never creates a contact here. Fail-open:
 * any lookup/promote error logs and the row enqueues exactly as before.
 */
async function promoteEmailKeyedPlaceholder(
  db: SupabaseClient,
  businessId: string,
  row: Record<string, string>
): Promise<void> {
  try {
    const phoneCell = HOLD_PHONE_COLUMNS.map((c) => row[c] ?? "").find((v) => v.trim() !== "");
    const emailCell = HOLD_EMAIL_COLUMNS.map((c) => row[c] ?? "").find((v) => v.trim() !== "");
    if (!phoneCell || !emailCell) return;
    const phone = normalizeE164(phoneCell);
    const email = emailCell.trim();
    if (!phone || !email) return;
    const { data, error } = await db
      .from("contacts")
      .select("id, customer_e164, type")
      .eq("business_id", businessId)
      .ilike("email", emailIlikePattern(email))
      .limit(2);
    if (error) {
      console.warn("lead-backlog placeholder promote lookup failed, enqueuing as before", error);
      return;
    }
    const rows = (data ?? []) as Array<{ customer_e164?: string; type?: string }>;
    if (rows.length !== 1 || rows[0].type !== "customer") return;
    if (!isEmailContactKey(rows[0].customer_e164)) return;
    await upsertContactIdentity(db, businessId, {
      key: phone,
      email,
      patch: { updated_at: new Date().toISOString() },
      insert: { email }
    });
  } catch (e) {
    console.warn("lead-backlog placeholder promote failed, enqueuing as before", e);
  }
}

export type LeadBacklogImportSummary = {
  totalRows: number;
  enqueued: number;
  duplicates: number;
  unmatched: number;
  skipped: number;
  /** Rows held for a phone mismatch (never enqueued, no flow run, no text). */
  held: number;
  /** One entry per held row, for the owner to review. */
  heldMismatches: PhoneMismatchDetail[];
  /** Rows whose enqueue threw (transient DB failure etc.); safe to re-upload. */
  errors: { row: number; message: string }[];
  /** Enabled webhook flows each row was evaluated against. */
  flowsEvaluated: number;
  rows: LeadBacklogRowOutcome[];
};

export type LeadBacklogImportOptions = {
  /** Source label flows can scope with `from_matches`. */
  source?: string;
  /** Seconds between consecutive rows' release; 0 = all immediate. */
  dripIntervalSeconds?: number;
  /**
   * Target flow: enqueue a run of THIS flow per row instead of trigger-
   * matching webhook flows, so no webhook trigger is required. The route
   * validates the flow (exists, enabled, not voice) before calling here.
   */
  flowId?: string;
};

/** The row's explicit id-column key, namespaced by the source label so a
 *  sheet's short ids ("1", "2") can never collide with a live bridge's event
 *  ids. Undefined when the row has no id column. */
function rowExplicitId(row: Record<string, string>, source: string): string | undefined {
  for (const col of ID_COLUMNS) {
    const v = (row[col] ?? "").trim();
    if (v) return `${source}:${v}`;
  }
  return undefined;
}

/**
 * The row's idempotency key: the explicit id column when present, else the
 * payload digest. Digest-keyed rows that repeat within one upload get a
 * stable occurrence suffix (#1, #2, …) so two identical-looking rows still
 * fire independently, while a RE-upload of the same sheet regenerates the
 * same suffixes in the same order and stays fully deduped. Rows sharing an
 * EXPLICIT id are intentionally treated as the same lead (no suffix).
 */
function rowEventId(
  row: Record<string, string>,
  data: Record<string, unknown>,
  source: string,
  seen: Map<string, number>
): string {
  const explicit = rowExplicitId(row, source);
  const key = explicit ?? webhookEventKey({ source, data });
  const n = seen.get(key) ?? 0;
  seen.set(key, n + 1);
  if (explicit) return explicit;
  return n === 0 ? key : `${key}#${n}`;
}

function clampDripInterval(seconds: number | undefined): number {
  if (seconds === undefined || !Number.isFinite(seconds)) {
    return DEFAULT_DRIP_INTERVAL_SECONDS;
  }
  return Math.min(MAX_DRIP_INTERVAL_SECONDS, Math.max(0, Math.floor(seconds)));
}

/**
 * Feed each sheet row through the webhook flow-event path, staggering release
 * times. Rows apply independently (a bad row never blocks the rest, matching
 * the CSV contacts import's row-by-row semantics).
 */
export async function importLeadBacklog(
  businessId: string,
  rows: Record<string, string>[],
  options: LeadBacklogImportOptions = {},
  client?: SupabaseClient
): Promise<LeadBacklogImportSummary> {
  const db = client ?? (await createSupabaseServiceClient());
  const source = (options.source ?? "").trim().slice(0, 120) || DEFAULT_BACKLOG_SOURCE;
  const intervalS = clampDripInterval(options.dripIntervalSeconds);
  const baseMs = Date.now();

  const summary: LeadBacklogImportSummary = {
    totalRows: rows.length,
    enqueued: 0,
    duplicates: 0,
    unmatched: 0,
    skipped: 0,
    held: 0,
    heldMismatches: [],
    errors: [],
    flowsEvaluated: 0,
    rows: []
  };

  // Occurrence counts for digest-keyed rows (see rowEventId).
  const seenKeys = new Map<string, number>();
  // Drip slot: advances only when a row actually ENQUEUES, so skipped,
  // unmatched, duplicate, and failed rows never leave holes in the release
  // schedule (a re-imported sheet's few new leads start immediately, not
  // hours out).
  let slot = 0;
  for (let i = 0; i < rows.length; i++) {
    // 1-based file row: +1 for the header line, +1 for 0-index.
    const fileRow = i + 2;
    const data: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rows[i])) {
      if (v !== "") data[k] = v;
    }
    if (Object.keys(data).length === 0) {
      summary.skipped += 1;
      summary.rows.push({ row: fileRow, status: "skipped" });
      continue;
    }

    // Phone-mismatch hold: a row whose email already belongs to a customer
    // on a different real phone is held, not enqueued. Enqueueing it would
    // create a duplicate contact at flow runtime and could text the wrong
    // number. A held row never consumes a drip slot.
    const mismatch = await findPhoneMismatch(db, businessId, rows[i], fileRow);
    if (mismatch) {
      // Record the imported number on the established contact for owner
      // review. Best-effort: a record failure never un-holds the row.
      if (mismatch.contactId) {
        try {
          await recordImportedPhoneMismatch(
            db,
            businessId,
            mismatch.contactId,
            mismatch.importedPhone
          );
        } catch (e) {
          console.warn("lead-backlog mismatch record failed, row stays held", e);
        }
      }
      summary.held += 1;
      summary.heldMismatches.push(mismatch);
      summary.rows.push({ row: fileRow, status: "held" });
      continue;
    }

    // Promote an email-keyed placeholder onto the row phone before the row
    // enqueues, so the flow runtime does not create a duplicate contact.
    await promoteEmailKeyedPlaceholder(db, businessId, rows[i]);

    const earliestClaimAt =
      slot > 0 && intervalS > 0
        ? new Date(baseMs + slot * intervalS * 1000).toISOString()
        : undefined;

    // Rows apply independently, a transient failure on one row is reported
    // and the rest still land, matching the contacts CSV import's semantics.
    const eventId = rowEventId(rows[i], data, source, seenKeys);
    let result;
    try {
      if (options.flowId) {
        // Targeted mode: enqueue the chosen flow directly. Same scope shape
        // and dedupe key as the webhook path, the key goes through
        // webhookEventKey (trim + 180-char cap) exactly like
        // processWebhookFlowEvent does, so switching modes (or later adding
        // a webhook trigger) never re-fires an already-imported lead into
        // the same flow.
        const run = await enqueueAiFlowRun(
          {
            businessId,
            flowId: options.flowId,
            trigger: webhookTriggerScope({ source, data, eventId }),
            dedupeKey: `webhook:${webhookEventKey({ source, data, eventId })}`,
            ...(earliestClaimAt ? { earliestClaimAt } : {})
          },
          db
        );
        result = { enqueued: run ? 1 : 0, flowsEvaluated: 1, flowsMatched: 1 };
      } else {
        // Owner-initiated spreadsheet import, not an external webhook: the
        // Standard-tier webhook gate must not block it.
        result = await processWebhookFlowEvent(
          businessId,
          { source, data, eventId },
          db,
          { origin: "internal", ...(earliestClaimAt ? { earliestClaimAt } : {}) }
        );
      }
    } catch (e) {
      summary.errors.push({
        row: fileRow,
        message: e instanceof Error ? e.message : "Unexpected error"
      });
      summary.rows.push({ row: fileRow, status: "error" });
      continue;
    }
    summary.flowsEvaluated = result.flowsEvaluated;

    let status: LeadBacklogRowOutcome["status"];
    if (result.enqueued > 0) {
      status = "enqueued";
      summary.enqueued += 1;
      slot += 1;
    } else if (result.flowsMatched > 0) {
      status = "duplicate";
      summary.duplicates += 1;
    } else {
      status = "no_match";
      summary.unmatched += 1;
    }
    summary.rows.push({
      row: fileRow,
      status,
      ...(status === "enqueued" && earliestClaimAt ? { earliestClaimAt } : {})
    });
  }

  await recordSystemLog(
    {
      businessId,
      source: "aiflow",
      level: "info",
      event: "lead_backlog_import",
      message: `Lead backlog import: ${summary.enqueued}/${summary.totalRows} rows enqueued`,
      payload: {
        source_label: source,
        ...(options.flowId ? { target_flow_id: options.flowId } : {}),
        drip_interval_seconds: intervalS,
        total_rows: summary.totalRows,
        enqueued: summary.enqueued,
        duplicates: summary.duplicates,
        unmatched: summary.unmatched,
        skipped: summary.skipped,
        held: summary.held,
        errored: summary.errors.length,
        flows_evaluated: summary.flowsEvaluated
      }
    },
    db
  );

  return summary;
}
