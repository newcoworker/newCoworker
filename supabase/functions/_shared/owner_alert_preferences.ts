/**
 * Standing owner preferences for lead alerts.
 *
 * An owner who texts "always include buyer or seller and the full address"
 * used to get a confirmation while nothing was saved. Alert templates do not
 * read Memory. This table is what alert sending reads. The write happens
 * before the model replies, and the reply is rewritten when it claims a
 * change that did not land.
 *
 * Central on purpose, same class as owner_sms_deferred_asks. Not a
 * residency-moved table.
 */

export type AlertField = "lead_type" | "address" | "price" | "phone" | "email" | "source";

export type AlertPreferenceSource = "sms" | "chat" | "deferred_ask";

const FIELD_ORDER: AlertField[] = ["lead_type", "address", "price", "phone", "email", "source"];

const TABLE = "owner_standing_preferences";

export const UNSAVED_ALERT_REPLY =
  "I have not changed your lead alerts. Nothing was saved.";

const ALWAYS =
  /\b(always|from now on|going forward|moving forward|from here on|every single time|every time|next time|each time|whenever)\b/i;
const TELL_ME = /\b(let me know|tell me|show me)\b/i;
const EVERY_ALERT = /\bevery\b[\s\S]{0,80}\b(alerts?|notifications?|texts?)\b/i;

/**
 * "include the address" counts. Listing a property, showing a buyer a price,
 * "show them", and "add the property to my CRM" do not. Extra field words
 * still count as the same filing phrase, including a comma or a possessive
 * ("property, address", "property's address", and a curly apostrophe).
 * A later sentence that is not more field words cannot cancel an earlier
 * include.
 */
function includeNearField(text: string): boolean {
  const field =
    "buyer|seller|lead type|buying|selling|address|property|price|budget|dollar|phone|callback|email|source|website";
  const moreField =
    "address|property|price|budget|dollar|phone|callback|email|source|website|buyer|seller|buying|selling|number|info|information|details|lead|type";
  const pattern = new RegExp(
    `\\b(?:include|including|print|add)\\b(?!\\s+(?:them|him|her)\\b)(?:\\s+\\w+){0,6}?\\s+(?:${field})\\b|\\bshow\\b(?!\\s+(?:them|him|her|buyers?|sellers?|(?:a|the)\\s+(?:buyer|seller))\\b)(?:\\s+\\w+){0,6}?\\s+(?:${field})\\b`,
    "gi"
  );
  const filing = new RegExp(
    "^(?:" +
      "(?:['\\u2018\\u2019\\u02BC]s)?" +
      "[\\s,;]+" +
      "(?:(?:and|or)\\b[\\s,;]*)?" +
      "(?:(?:the|a|an|their|its|full|complete|entire)\\s+)?" +
      `(?:${moreField})\\b` +
      ")*\\W{0,3}to\\s+(?:my|the|our|their)\\s+(?:crm|file|sheet|database)\\b",
    "i"
  );
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const tail = text.slice(match.index + match[0].length);
    if (filing.test(tail)) continue;
    if (/\bprice\b/i.test(match[0]) && /^\W{0,3}list\b/i.test(tail)) continue;
    return true;
  }
  return false;
}

/**
 * "text buyers" and "text the lead" tell the coworker to message someone
 * else. Those are not a request about the alerts the owner receives.
 * "lead type", "lead source", "lead phone", "lead email", "lead address",
 * and "lead price" name a field, so they stay.
 */
function textVerbAimedAtSomeoneElse(text: string): string {
  return text.replace(
    /\btext(?:s|ed|ing)?\s+(?:(?:the|a|an)\s+)?(?:buyers?|sellers?|leads?(?!\s+(?:type|source|phone|email|address|price))|them|him|her|customers?|clients?|prospects?|homeowners?|agents?|people|everyone|somebody|someone|back)\b/gi,
    " "
  );
}

function mentionsAlert(text: string): boolean {
  if (/\b(alerts?|notifications?)\b/i.test(text)) return true;
  return /\btexts?\b/i.test(textVerbAimedAtSomeoneElse(text));
}

const FIELD_PATTERNS: Record<AlertField, RegExp> = {
  lead_type: /\b(buyer|seller|lead type|buying|selling)\b/i,
  address: /\b(address|property)\b/i,
  price: /\b(price|budget|dollar)\b/i,
  phone: /\bphone\b|\bcallback\b/i,
  email: /\bemail\b/i,
  source: /\b(lead source|website|web source|source)\b/i
};

export type PrefDb = {
  from: (table: string) => PrefQuery;
};

type PrefError = { code?: string; message: string } | null;

type PrefQuery = {
  select: (cols: string) => PrefFilter;
  insert: (row: Record<string, unknown>) => PromiseLike<{ error: PrefError }>;
  update: (row: Record<string, unknown>) => PrefUpdate;
};

type PrefFilter = {
  eq: (col: string, val: unknown) => PrefFilter;
  maybeSingle: () => PromiseLike<{ data: unknown; error: PrefError }>;
};

type PrefUpdate = {
  eq: (col: string, val: unknown) => PromiseLike<{ error: PrefError }>;
};

type PrefRow = {
  id: string;
  instruction: string;
  fields: string[];
};

function isAlertField(value: string): value is AlertField {
  return (FIELD_ORDER as string[]).includes(value);
}

export function parseStandingAlertInstruction(
  text: string
): { fields: AlertField[]; instruction: string } | null {
  const instruction = text.trim();
  if (!instruction) return null;
  // A recurring word (always, every time, next time, from now on, and the
  // same idea in other words), plus a field we can print, plus a sign that
  // the owner wants that field on what they receive: an alert word, "let me
  // know", or include/show/add sitting next to the field. "Always call
  // buyers back", "show them the price list", and "add the property to my
  // CRM" are not that. "Always mention alerts" names no field.
  const standing = ALWAYS.test(instruction) || EVERY_ALERT.test(instruction);
  const aboutReceipt =
    mentionsAlert(instruction) || TELL_ME.test(instruction) || includeNearField(instruction);
  if (!standing || !aboutReceipt) return null;
  const fields = FIELD_ORDER.filter((field) => FIELD_PATTERNS[field].test(instruction));
  if (fields.length === 0) return null;
  return { fields, instruction: instruction.slice(0, 2000) };
}

export function mergeAlertFields(parts: readonly (readonly AlertField[])[]): AlertField[] {
  const out: AlertField[] = [];
  for (const field of FIELD_ORDER) {
    if (parts.some((list) => list.includes(field))) out.push(field);
  }
  return out;
}

function mergeInstructions(parts: readonly string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.join("\n").slice(0, 2000);
}

export function standingPreferencePrompt(fields: readonly AlertField[]): string {
  return (
    `STANDING LEAD ALERT PREFERENCE SAVED THIS TURN: ${fields.join(", ")}. ` +
    "You may confirm that lead alerts will include these when the value is known. " +
    "You did not edit an automation, a flow, or a template. Do not say that you did."
  );
}

const FLOW_NOUN = /\b(automation|aiflow|template|the flow|this flow|your flow)\b/i;
const EDIT_VERB = /\b(updated|edited|changed|modified|rewrote|saved)\b/i;
const ALERT_NOUN = /\b(alerts?|address|buyer|seller|lead type)\b/i;

function claimsFlowEdit(paragraph: string): boolean {
  return FLOW_NOUN.test(paragraph) && EDIT_VERB.test(paragraph);
}

function claimsAlertChange(paragraph: string): boolean {
  if (!ALERT_NOUN.test(paragraph)) return false;
  if (/\bgoing forward\b/i.test(paragraph)) return true;
  if (/\bwill include\b/i.test(paragraph)) return true;
  if (/\b(updated|changed|saved)\b/i.test(paragraph)) return true;
  return false;
}

/**
 * Rewrite a reply only when this turn was a standing alert instruction and
 * the preference was not saved. A saved preference, a successful flow edit,
 * and every unrelated reply stay as the model wrote them.
 */
export function guardOwnerAlertReply(
  reply: string,
  opts: { applicable: boolean; saved: boolean }
): string {
  if (!opts.applicable || opts.saved) return reply;
  const next: string[] = [];
  for (const part of reply.split(/\n\n+/)) {
    const paragraph = part.trim();
    if (!paragraph) continue;
    if (claimsFlowEdit(paragraph) || claimsAlertChange(paragraph)) {
      if (!next.includes(UNSAVED_ALERT_REPLY)) next.push(UNSAVED_ALERT_REPLY);
      continue;
    }
    next.push(paragraph);
  }
  return next.join("\n\n");
}

function asRow(data: unknown): PrefRow | null {
  if (!data || typeof data !== "object") return null;
  const row = data as { id?: unknown; instruction?: unknown; fields?: unknown };
  if (typeof row.id !== "string") return null;
  const fields = Array.isArray(row.fields)
    ? row.fields.filter((field): field is string => typeof field === "string")
    : [];
  return {
    id: row.id,
    instruction: typeof row.instruction === "string" ? row.instruction : "",
    fields
  };
}

async function readActiveRow(db: PrefDb, businessId: string): Promise<PrefRow | null> {
  const { data, error } = await db
    .from(TABLE)
    .select("id, instruction, fields")
    .eq("business_id", businessId)
    .eq("active", true)
    .eq("kind", "alert_fields")
    .maybeSingle();
  if (error) throw new Error(error.message);
  return asRow(data);
}

export async function readStandingAlertFields(db: PrefDb, businessId: string): Promise<AlertField[]> {
  try {
    const row = await readActiveRow(db, businessId);
    if (!row) return [];
    return row.fields.filter(isAlertField);
  } catch {
    return [];
  }
}

export async function saveStandingAlertPreference(
  db: PrefDb,
  args: {
    businessId: string;
    instruction: string;
    fields: readonly AlertField[];
    source: AlertPreferenceSource;
  }
): Promise<{ saved: boolean }> {
  const instruction = args.instruction.trim().slice(0, 2000);
  if (!instruction) return { saved: false };
  try {
    const existing = await readActiveRow(db, args.businessId);
    const fields = mergeAlertFields([
      existing ? existing.fields.filter(isAlertField) : [],
      args.fields
    ]);
    const mergedInstruction = mergeInstructions([
      existing?.instruction ?? "",
      instruction
    ]);
    if (existing) {
      const updated = await db
        .from(TABLE)
        .update({
          instruction: mergedInstruction,
          fields,
          source: args.source,
          updated_at: new Date().toISOString()
        })
        .eq("id", existing.id);
      return { saved: !updated.error };
    }
    const inserted = await db.from(TABLE).insert({
      business_id: args.businessId,
      kind: "alert_fields",
      instruction: mergedInstruction,
      fields,
      source: args.source,
      active: true
    });
    if (!inserted.error) return { saved: true };
    if (inserted.error.code !== "23505") return { saved: false };
    const raced = await readActiveRow(db, args.businessId);
    if (!raced) return { saved: false };
    const retry = await db
      .from(TABLE)
      .update({
        instruction: mergeInstructions([raced.instruction, instruction]),
        fields: mergeAlertFields([raced.fields.filter(isAlertField), args.fields]),
        source: args.source,
        updated_at: new Date().toISOString()
      })
      .eq("id", raced.id);
    return { saved: !retry.error };
  } catch {
    return { saved: false };
  }
}

export async function prepareOwnerAlertTurn(args: {
  businessId: string;
  message: string;
  deferredAsks?: readonly { id: string; ask_text: string }[];
  source: "sms" | "chat";
  db?: PrefDb;
}): Promise<{
  saved: boolean;
  /** This turn asked for a standing alert preference, whether or not it saved. */
  applicable: boolean;
  fields: AlertField[];
  prompt: string | null;
  consumeIds: string[];
}> {
  const empty = {
    saved: false,
    applicable: false,
    fields: [] as AlertField[],
    prompt: null,
    consumeIds: [] as string[]
  };
  const pieces: { instruction: string; fields: AlertField[]; id?: string }[] = [];
  const current = parseStandingAlertInstruction(args.message);
  if (current) pieces.push(current);
  for (const ask of args.deferredAsks ?? []) {
    const parsed = parseStandingAlertInstruction(ask.ask_text);
    if (parsed) pieces.push({ ...parsed, id: ask.id });
  }
  if (pieces.length === 0) return empty;
  if (!args.db) return { ...empty, applicable: true };
  const fields = mergeAlertFields(pieces.map((piece) => piece.fields));
  const instruction = mergeInstructions(pieces.map((piece) => piece.instruction));
  const source: AlertPreferenceSource = current ? args.source : "deferred_ask";
  const saved = await saveStandingAlertPreference(args.db, {
    businessId: args.businessId,
    instruction,
    fields,
    source
  });
  if (!saved.saved) return { ...empty, applicable: true };
  return {
    saved: true,
    applicable: true,
    fields,
    prompt: standingPreferencePrompt(fields),
    consumeIds: pieces.flatMap((piece) => (piece.id ? [piece.id] : []))
  };
}

export type DeferredAskRow = {
  id: string;
  business_id: string;
  ask_text: string;
};

/**
 * Save standing preferences from open deferred asks and stamp consumed_at
 * on the ones that parsed and saved. Asks that are not alert instructions
 * stay open. Does not send a text.
 */
export async function applyDeferredAlertAsks(
  db: PrefDb,
  rows: readonly DeferredAskRow[]
): Promise<{ savedIds: string[]; skippedIds: string[] }> {
  const savedIds: string[] = [];
  const skippedIds: string[] = [];
  for (const row of rows) {
    const parsed = parseStandingAlertInstruction(row.ask_text);
    if (!parsed) {
      skippedIds.push(row.id);
      continue;
    }
    const saved = await saveStandingAlertPreference(db, {
      businessId: row.business_id,
      instruction: parsed.instruction,
      fields: parsed.fields,
      source: "deferred_ask"
    });
    if (!saved.saved) {
      skippedIds.push(row.id);
      continue;
    }
    const stamped = await db
      .from("owner_sms_deferred_asks")
      .update({ consumed_at: new Date().toISOString() })
      .eq("id", row.id);
    if (stamped.error) {
      skippedIds.push(row.id);
      continue;
    }
    savedIds.push(row.id);
  }
  return { savedIds, skippedIds };
}
