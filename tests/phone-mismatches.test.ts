import { describe, expect, it } from "vitest";

import {
  addMismatchAsAlias,
  dismissMismatchPhone,
  listContactsWithPhoneMismatches,
  MismatchRefusedError,
  applyMismatchNumber
} from "@/lib/contacts/phone-mismatches";
import {
  mismatchPhones,
  type CustomerMemoryRow
} from "@/lib/customer-memory/types";

/**
 * Fail-first coverage for the imported-phone review actions (PR #2320
 * item 3) and the optional mismatches field (item 6). Same scripted-builder
 * approach as tests/contacts-identity.test.ts: every Supabase call consumes
 * the next scripted result in call order, so the call sequence is pinned.
 * All numbers and addresses are synthetic fixtures.
 */

const BIZ = "00000000-0000-0000-0000-000000000001";
const ESTABLISHED = "+16025550001";
const IMPORTED = "+16025550002";
const OTHER = "+16025550003";

type CallLog = { name: string; args: unknown[] };
type Scripted = { data?: unknown; error?: unknown };

function makeDb(results: Scripted[]) {
  const log: { table: string; calls: CallLog[] }[] = [];
  const rpcCalls: Array<{ fn: string; args: unknown }> = [];
  let idx = 0;
  const next = () => results[idx++] ?? { data: null, error: null };
  const rpc = async (fn: string, args: unknown) => {
    rpcCalls.push({ fn, args });
    return next();
  };
  const from = (table: string) => {
    const calls: CallLog[] = [];
    log.push({ table, calls });
    const builder: Record<string, unknown> = {};
    for (const m of [
      "select",
      "insert",
      "update",
      "delete",
      "eq",
      "or",
      "ilike",
      "in",
      "limit",
      "neq",
      "order"
    ]) {
      builder[m] = (...args: unknown[]) => {
        calls.push({ name: m, args });
        return builder;
      };
    }
    builder["maybeSingle"] = async () => {
      calls.push({ name: "maybeSingle", args: [] });
      return next();
    };
    builder["then"] = (resolve: (v: unknown) => unknown) => Promise.resolve(next()).then(resolve);
    return builder;
  };
  return { db: { from, rpc } as never, log, rpcCalls };
}

const CONTACT_ROW = {
  id: "contact-1",
  customer_e164: ESTABLISHED,
  display_name: "Jane Example",
  imported_phone_mismatches: [IMPORTED, OTHER],
  alias_e164s: [] as string[]
};

function loadResult(row: unknown = CONTACT_ROW) {
  return { data: row, error: null };
}

function dncAbsent() {
  return { data: [], error: null };
}

function optOutAbsent() {
  return { data: false, error: null };
}

/** One empty linked-rows capture per re-point table (no rows to carry). */
function emptyCaptures() {
  return Array.from({ length: 8 }, () => ({ data: [], error: null }));
}

/** One error-free re-point update per re-point table. */
function repointOks() {
  return Array.from({ length: 8 }, () => ({ error: null }));
}

/** Linked rows to re-point, one per table, in re-point order. */
function captureWithRows() {
  return [
    { data: [{ id: "deal-1" }], error: null }, // deals
    { data: [{ id: "note-1" }, { id: "note-2" }], error: null }, // contact_notes
    { data: [{ id: "todo-1" }], error: null }, // todos
    { data: [{ id: "zoom-1" }], error: null }, // zoom_transcript_imports
    { data: [{ id: "row-1" }], error: null }, // custom_table_rows
    { data: [{ id: "prospect-1" }], error: null }, // outreach_prospects
    { data: [{ id: "recip-1" }], error: null }, // email_campaign_recipients
    { data: [{ id: "link-1" }], error: null } // email_campaign_links
  ];
}

const CARRY_ROW = {
  ...CONTACT_ROW,
  tags: ["vip", "sms-only"],
  owner_employee_id: "employee-1",
  birthday: "1990-05-04",
  sms_reply_mode: "suppress",
  preferred_language: "es",
  language_source: "owner_set",
  lead_source: "referral",
  never_auto_follow_up: true,
  do_not_contact: true,
  do_not_contact_at: "2026-11-20T00:00:00Z",
  do_not_contact_reason: "asked not to be contacted",
  do_not_contact_quote: "stop calling me",
  do_not_contact_source: "voice_call",
  do_not_contact_source_id: "call-1"
};

describe("applyMismatchNumber", () => {
  it("rekeys onto the imported number keeping history (bare row + merge, old number becomes alias)", async () => {
    const { db, log, rpcCalls } = makeDb([
      loadResult(), // load contact
      optOutAbsent(), // sms_is_opted_out
      dncAbsent(), // do-not-contact read
      { data: null, error: null }, // no other contact owns the number
      { data: [{ id: "bare-1" }], error: null }, // bare temp row insert
      ...emptyCaptures(), // no linked rows to re-point
      { data: { id: "contact-1", customer_e164: IMPORTED }, error: null }, // merge rpc
      { error: null } // carry remaining mismatches to the survivor
    ]);
    const result = await applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED);
    expect(result.newE164).toBe(IMPORTED);
    expect(result.remaining).toEqual([OTHER]);
    expect(rpcCalls).toContainEqual({
      fn: "merge_customer_memories",
      args: { p_business_id: BIZ, p_from_e164: ESTABLISHED, p_into_e164: IMPORTED }
    });
    const insert = log.flatMap((t) => t.calls).find((c) => c.name === "insert");
    expect(insert?.args[0]).toEqual({ business_id: BIZ, customer_e164: IMPORTED });
    const updates = log.flatMap((t) => t.calls).filter((c) => c.name === "update");
    expect(updates[updates.length - 1]?.args[0]).toEqual({
      imported_phone_mismatches: [OTHER]
    });
  });

  it("carries tags, owner, birthday, reply mode, language, lead source, never_auto_follow_up, and DNC flags to the survivor, and re-points linked rows (Bugbot round 3, item 1)", async () => {
    const { db, log } = makeDb([
      loadResult(CARRY_ROW), // load contact, with carry-over fields set
      optOutAbsent(), // sms_is_opted_out
      dncAbsent(), // do-not-contact read on the imported number
      { data: null, error: null }, // no other contact owns the number
      { data: [{ id: "bare-1" }], error: null }, // bare temp row insert
      ...captureWithRows(), // linked rows to re-point
      { data: { id: "contact-1", customer_e164: IMPORTED }, error: null }, // merge rpc
      { error: null }, // carry fields + remaining mismatches to the survivor
      ...repointOks() // re-point the linked rows to the survivor
    ]);
    const result = await applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED);
    expect(result.newE164).toBe(IMPORTED);
    expect(result.remaining).toEqual([OTHER]);
    // The survivor keeps the old profile's fields (the merge RPC does not
    // copy these; the bare row has only defaults).
    const updates = log.flatMap((t) => t.calls).filter((c) => c.name === "update");
    const carry = updates.find(
      (c) =>
        (c.args[0] as Record<string, unknown>).imported_phone_mismatches !== undefined
    );
    expect(carry?.args[0]).toEqual({
      tags: ["vip", "sms-only"],
      owner_employee_id: "employee-1",
      birthday: "1990-05-04",
      sms_reply_mode: "suppress",
      preferred_language: "es",
      language_source: "owner_set",
      lead_source: "referral",
      never_auto_follow_up: true,
      do_not_contact: true,
      do_not_contact_at: "2026-11-20T00:00:00Z",
      do_not_contact_reason: "asked not to be contacted",
      do_not_contact_quote: "stop calling me",
      do_not_contact_source: "voice_call",
      do_not_contact_source_id: "call-1",
      imported_phone_mismatches: [OTHER]
    });
    // Every linked row lands on the survivor (the merge deletes the old
    // row, and the FKs would SET NULL without the re-point).
    const repointed = new Map<string, unknown[]>();
    for (const entry of log) {
      for (const call of entry.calls) {
        if (call.name === "in") repointed.set(entry.table, call.args);
      }
    }
    expect([...repointed.keys()].sort()).toEqual(
      [
        "contact_notes",
        "custom_table_rows",
        "deals",
        "email_campaign_links",
        "email_campaign_recipients",
        "outreach_prospects",
        "todos",
        "zoom_transcript_imports"
      ].sort()
    );
    expect(repointed.get("contact_notes")).toEqual(["id", ["note-1", "note-2"]]);
    expect(repointed.get("deals")).toEqual(["id", ["deal-1"]]);
    const repointUpdates = updates.filter(
      (c) => (c.args[0] as Record<string, unknown>).contact_id === "contact-1"
    );
    expect(repointUpdates).toHaveLength(8);
  });

  it("refuses when the number is opted out, and performs no rekey", async () => {
    const { db, rpcCalls } = makeDb([
      loadResult(),
      { data: true, error: null } // sms_is_opted_out
    ]);
    let caught: unknown;
    try {
      await applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(MismatchRefusedError);
    expect(caught).toMatchObject({ reason: "opted_out" });
    expect(rpcCalls.filter((c) => c.fn === "merge_customer_memories")).toEqual([]);
  });

  it("refuses when the number is on do-not-contact, and performs no rekey", async () => {
    const { db, rpcCalls } = makeDb([
      loadResult(),
      optOutAbsent(),
      {
        data: [
          {
            do_not_contact: true,
            do_not_contact_at: "2026-11-20T00:00:00Z",
            do_not_contact_reason: null,
            do_not_contact_quote: "stop calling me",
            do_not_contact_source: "sms",
            do_not_contact_source_id: null
          }
        ],
        error: null
      }
    ]);
    await expect(applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toMatchObject({
      reason: "do_not_contact"
    });
    expect(rpcCalls.filter((c) => c.fn === "merge_customer_memories")).toEqual([]);
  });

  it("fails closed when the opt-out check errors, and performs no rekey", async () => {
    const { db, rpcCalls } = makeDb([
      loadResult(),
      { data: null, error: { message: "opt-out read failed" } }
    ]);
    await expect(applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toThrow(
      /opt-out/i
    );
    expect(rpcCalls.filter((c) => c.fn === "merge_customer_memories")).toEqual([]);
  });

  it("refuses when another contact already owns the number", async () => {
    const { db, rpcCalls } = makeDb([
      loadResult(),
      optOutAbsent(),
      dncAbsent(),
      { data: { id: "contact-2" }, error: null } // owned by someone else
    ]);
    await expect(applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toMatchObject({
      reason: "already_exists"
    });
    expect(rpcCalls.filter((c) => c.fn === "merge_customer_memories")).toEqual([]);
  });

  it("refuses when the number is not waiting for review on this contact", async () => {
    const { db } = makeDb([
      loadResult({ ...CONTACT_ROW, imported_phone_mismatches: [OTHER] })
    ]);
    await expect(applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toMatchObject({
      reason: "not_pending"
    });
  });

  it("refuses when the number already belongs to another contact (bare-row insert conflict)", async () => {
    const { db, rpcCalls } = makeDb([
      loadResult(),
      optOutAbsent(),
      dncAbsent(),
      { data: null, error: null }, // no other contact owns the number
      { data: null, error: { code: "23505", message: "duplicate key value" } } // bare row insert races
    ]);
    await expect(applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toMatchObject({
      reason: "already_exists"
    });
    expect(rpcCalls.filter((c) => c.fn === "merge_customer_memories")).toEqual([]);
  });

  it("throws when the bare-row insert fails for another reason", async () => {
    const { db, rpcCalls } = makeDb([
      loadResult(),
      optOutAbsent(),
      dncAbsent(),
      { data: null, error: null }, // no other contact owns the number
      { data: null, error: { code: "XX000", message: "insert blew up" } }
    ]);
    await expect(applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toThrow(
      /insert blew up/
    );
    expect(rpcCalls.filter((c) => c.fn === "merge_customer_memories")).toEqual([]);
  });

  it("removes the bare temp row when the merge fails", async () => {
    const { db, log } = makeDb([
      loadResult(),
      optOutAbsent(),
      dncAbsent(),
      { data: null, error: null },
      { data: [{ id: "bare-1" }], error: null },
      ...emptyCaptures(), // no linked rows to re-point
      { data: null, error: { message: "merge failed" } }, // merge rpc
      { error: null } // bare row cleanup delete
    ]);
    await expect(applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toThrow(
      /merge failed/
    );
    expect(log.flatMap((t) => t.calls).some((c) => c.name === "delete")).toBe(true);
  });

  it("refuses a non-E.164 number before any read", async () => {
    const { db, log } = makeDb([]);
    await expect(applyMismatchNumber(db, BIZ, ESTABLISHED, "not-a-phone")).rejects.toThrow(
      /Not an E\.164 phone number/
    );
    expect(log).toEqual([]);
  });

  it("throws when the contact load itself errors", async () => {
    const { db } = makeDb([{ data: null, error: { message: "load down" } }]);
    await expect(applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toThrow(
      /loadMismatchContact: load down/
    );
  });

  it("throws not_found when the load returns no row", async () => {
    const { db } = makeDb([{ data: null, error: null }]);
    await expect(applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toMatchObject({
      reason: "not_found"
    });
  });

  it("throws not_found when the loaded row has no string id", async () => {
    const { db } = makeDb([
      { data: { customer_e164: ESTABLISHED, imported_phone_mismatches: [IMPORTED] }, error: null }
    ]);
    await expect(applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toMatchObject({
      reason: "not_found"
    });
  });

  it("falls back to the passed key for a non-string customer_e164, and to empty lists for non-array columns", async () => {
    const { db } = makeDb([
      loadResult({
        id: "contact-1",
        customer_e164: 123,
        imported_phone_mismatches: null,
        alias_e164s: null
      })
    ]);
    await expect(applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toMatchObject({
      reason: "not_pending"
    });
  });

  it("throws when the owner check errors", async () => {
    const { db } = makeDb([
      loadResult(),
      optOutAbsent(),
      dncAbsent(),
      { data: null, error: { message: "owner check down" } }
    ]);
    await expect(applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toThrow(
      /applyMismatchNumber: owner check down/
    );
  });

  it("throws when carrying the remaining mismatches to the survivor errors", async () => {
    const { db } = makeDb([
      loadResult(),
      optOutAbsent(),
      dncAbsent(),
      { data: null, error: null },
      { data: [{ id: "bare-1" }], error: null },
      ...emptyCaptures(), // no linked rows to re-point
      { data: { id: "contact-1", customer_e164: IMPORTED }, error: null },
      { data: null, error: { message: "carry down" } }
    ]);
    await expect(applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toThrow(
      /applyMismatchNumber: carry down/
    );
  });

  it("refuses a do-not-contact number with no quote, and performs no rekey", async () => {
    const { db, rpcCalls } = makeDb([
      loadResult(),
      optOutAbsent(),
      {
        data: [
          {
            do_not_contact: true,
            do_not_contact_at: "2026-11-20T00:00:00Z",
            do_not_contact_reason: null,
            do_not_contact_quote: null,
            do_not_contact_source: "sms",
            do_not_contact_source_id: null
          }
        ],
        error: null
      }
    ]);
    await expect(applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toMatchObject({
      reason: "do_not_contact"
    });
    expect(rpcCalls.filter((c) => c.fn === "merge_customer_memories")).toEqual([]);
  });

  it("throws when a linked-rows capture errors, and removes the bare temp row", async () => {
    const { db, log } = makeDb([
      loadResult(),
      optOutAbsent(),
      dncAbsent(),
      { data: null, error: null },
      { data: [{ id: "bare-1" }], error: null },
      { data: null, error: { message: "capture down" } }, // first capture errors
      { error: null } // bare row cleanup delete
    ]);
    await expect(applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toThrow(
      /applyMismatchNumber: capture down/
    );
    const deletes = log.flatMap((t) => t.calls).filter((c) => c.name === "delete");
    expect(deletes).toHaveLength(1);
  });

  it("treats a null capture page as no linked rows, and drops non-string ids", async () => {
    const { db, log } = makeDb([
      loadResult(),
      optOutAbsent(),
      dncAbsent(),
      { data: null, error: null },
      { data: [{ id: "bare-1" }], error: null },
      { data: null, error: null }, // deals: null page
      { data: [{ id: "note-1" }, { id: 42 }], error: null }, // contact_notes
      ...emptyCaptures().slice(0, 6), // the other six tables
      { data: { id: "contact-1", customer_e164: IMPORTED }, error: null },
      { error: null }, // carry
      { error: null } // re-point contact_notes only
    ]);
    const result = await applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED);
    expect(result.newE164).toBe(IMPORTED);
    const repointed = new Map<string, unknown[]>();
    for (const entry of log) {
      for (const call of entry.calls) {
        if (call.name === "in") repointed.set(entry.table, call.args);
      }
    }
    expect([...repointed.keys()]).toEqual(["contact_notes"]);
    expect(repointed.get("contact_notes")).toEqual(["id", ["note-1"]]);
  });

  it("throws when a re-point update errors", async () => {
    const { db } = makeDb([
      loadResult(),
      optOutAbsent(),
      dncAbsent(),
      { data: null, error: null },
      { data: [{ id: "bare-1" }], error: null },
      ...captureWithRows(),
      { data: { id: "contact-1", customer_e164: IMPORTED }, error: null },
      { error: null }, // carry
      { error: { message: "repoint down" } } // first re-point (deals) errors
    ]);
    await expect(applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toThrow(
      /applyMismatchNumber: repoint down/
    );
  });

  it("loads by plain eq when the customer key is an email key", async () => {
    const { db, log, rpcCalls } = makeDb([
      loadResult(),
      optOutAbsent(),
      dncAbsent(),
      { data: null, error: null },
      { data: [{ id: "bare-1" }], error: null },
      ...emptyCaptures(), // no linked rows to re-point
      { data: { id: "contact-1", customer_e164: IMPORTED }, error: null },
      { error: null }
    ]);
    const result = await applyMismatchNumber(db, BIZ, "email:jane@example.com", IMPORTED);
    expect(result.newE164).toBe(IMPORTED);
    expect(result.remaining).toEqual([OTHER]);
    // The merge still rekeys from the contact's own number; only the
    // load used the plain-eq path for the email key.
    expect(rpcCalls).toContainEqual({
      fn: "merge_customer_memories",
      args: { p_business_id: BIZ, p_from_e164: ESTABLISHED, p_into_e164: IMPORTED }
    });
    const eq = log
      .flatMap((t) => t.calls)
      .find((c) => c.name === "eq" && c.args[0] === "customer_e164");
    expect(eq?.args).toEqual(["customer_e164", "email:jane@example.com"]);
  });
});

describe("addMismatchAsAlias", () => {
  it("adds the number as an alias without rekeying, and clears it from review", async () => {
    const { db, log, rpcCalls } = makeDb([
      loadResult(),
      { data: null, error: null }, // no other contact owns the number
      { error: null } // alias + mismatches update
    ]);
    const result = await addMismatchAsAlias(db, BIZ, ESTABLISHED, IMPORTED);
    expect(result.aliases).toEqual([IMPORTED]);
    expect(result.remaining).toEqual([OTHER]);
    expect(rpcCalls).toEqual([]);
    const update = log.flatMap((t) => t.calls).find((c) => c.name === "update");
    expect(update?.args[0]).toEqual({
      alias_e164s: [IMPORTED],
      imported_phone_mismatches: [OTHER]
    });
  });

  it("refuses already_exists when another contact owns the number as a primary, and leaves it on the review list (Bugbot round 3, item 2)", async () => {
    const { db, log } = makeDb([
      loadResult(),
      { data: { id: "contact-2" }, error: null } // owned by someone else
    ]);
    await expect(addMismatchAsAlias(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toMatchObject({
      reason: "already_exists"
    });
    expect(log.flatMap((t) => t.calls).some((c) => c.name === "update")).toBe(false);
  });

  it("refuses already_exists when another contact owns the number as an alias, and leaves it on the review list (Bugbot round 3, item 2)", async () => {
    const { db, log } = makeDb([
      loadResult(),
      { data: { id: "contact-2" }, error: null } // another contact's alias
    ]);
    await expect(addMismatchAsAlias(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toMatchObject({
      reason: "already_exists"
    });
    expect(log.flatMap((t) => t.calls).some((c) => c.name === "update")).toBe(false);
  });

  it("does not duplicate an alias that is already on the profile", async () => {
    const { db, log } = makeDb([
      loadResult({ ...CONTACT_ROW, alias_e164s: [IMPORTED] }),
      { data: { id: "contact-1" }, error: null }, // this contact itself owns it
      { error: null }
    ]);
    const result = await addMismatchAsAlias(db, BIZ, ESTABLISHED, IMPORTED);
    expect(result.aliases).toEqual([IMPORTED]);
    const update = log.flatMap((t) => t.calls).find((c) => c.name === "update");
    expect((update?.args[0] as { alias_e164s: string[] }).alias_e164s).toEqual([IMPORTED]);
  });

  it("throws when the ownership check errors", async () => {
    const { db } = makeDb([
      loadResult(),
      { data: null, error: { message: "owner check down" } }
    ]);
    await expect(addMismatchAsAlias(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toThrow(
      /addMismatchAsAlias: owner check down/
    );
  });

  it("throws when the alias update errors", async () => {
    const { db } = makeDb([
      loadResult(),
      { data: null, error: null }, // no other contact owns the number
      { data: null, error: { message: "alias update down" } }
    ]);
    await expect(addMismatchAsAlias(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toThrow(
      /addMismatchAsAlias: alias update down/
    );
  });
});

describe("dismissMismatchPhone", () => {
  it("clears only that number, keeping the other pending mismatch", async () => {
    const { db, log } = makeDb([
      loadResult(),
      { error: null }
    ]);
    const result = await dismissMismatchPhone(db, BIZ, ESTABLISHED, IMPORTED);
    expect(result).toEqual([OTHER]);
    const update = log.flatMap((t) => t.calls).find((c) => c.name === "update");
    expect(update?.args[0]).toEqual({ imported_phone_mismatches: [OTHER] });
  });

  it("throws not_pending when the number is not on the review list", async () => {
    const { db, log } = makeDb([loadResult()]);
    await expect(
      dismissMismatchPhone(db, BIZ, ESTABLISHED, "+16025559999")
    ).rejects.toMatchObject({ reason: "not_pending" });
    expect(log.flatMap((t) => t.calls).some((c) => c.name === "update")).toBe(false);
  });

  it("throws when the dismiss update errors", async () => {
    const { db } = makeDb([
      loadResult(),
      { data: null, error: { message: "dismiss down" } }
    ]);
    await expect(dismissMismatchPhone(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toThrow(
      /dismissMismatchPhone: dismiss down/
    );
  });
});

describe("listContactsWithPhoneMismatches", () => {
  it("returns only contacts with a non-empty mismatches list", async () => {
    const { db, log } = makeDb([
      {
        data: [
          { customer_e164: ESTABLISHED, display_name: "Jane Example", imported_phone_mismatches: [IMPORTED] },
          { customer_e164: "+16025550009", display_name: null, imported_phone_mismatches: [OTHER] }
        ],
        error: null
      }
    ]);
    const rows = await listContactsWithPhoneMismatches(db, BIZ);
    expect(rows).toEqual([
      { customerE164: ESTABLISHED, displayName: "Jane Example", mismatches: [IMPORTED] },
      { customerE164: "+16025550009", displayName: null, mismatches: [OTHER] }
    ]);
    const neq = log.flatMap((t) => t.calls).find((c) => c.name === "neq");
    expect(neq?.args).toEqual(["imported_phone_mismatches", "{}"]);
  });

  it("throws when the list query errors", async () => {
    const { db } = makeDb([{ data: null, error: { message: "list down" } }]);
    await expect(listContactsWithPhoneMismatches(db, BIZ)).rejects.toThrow(
      /listContactsWithPhoneMismatches: list down/
    );
  });

  it("returns an empty list when no rows come back", async () => {
    const { db } = makeDb([{ data: null, error: null }]);
    await expect(listContactsWithPhoneMismatches(db, BIZ)).resolves.toEqual([]);
  });

  it("falls back to empty strings for non-string row fields, and drops those rows", async () => {
    const { db } = makeDb([
      {
        data: [
          { customer_e164: 123, display_name: 456, imported_phone_mismatches: [IMPORTED] },
          { customer_e164: ESTABLISHED, display_name: "Jane Example", imported_phone_mismatches: [IMPORTED] }
        ],
        error: null
      }
    ]);
    const rows = await listContactsWithPhoneMismatches(db, BIZ);
    expect(rows).toEqual([
      { customerE164: ESTABLISHED, displayName: "Jane Example", mismatches: [IMPORTED] }
    ]);
  });
});

describe("mismatchPhones (item 6: view-shaped rows carry no field)", () => {
  it("treats a view-shaped row with no mismatches field as empty", () => {
    // A row built from the customer_memories VIEW never selects
    // imported_phone_mismatches, so the field is absent, not [].
    const viewRow: Pick<CustomerMemoryRow, "customer_e164" | "imported_phone_mismatches"> = {
      customer_e164: ESTABLISHED
    };
    expect(mismatchPhones(viewRow)).toEqual([]);
  });

  it("passes the real value through for a contacts-table row", () => {
    const row: Pick<CustomerMemoryRow, "customer_e164" | "imported_phone_mismatches"> = {
      customer_e164: ESTABLISHED,
      imported_phone_mismatches: [IMPORTED]
    };
    expect(mismatchPhones(row)).toEqual([IMPORTED]);
  });
});
