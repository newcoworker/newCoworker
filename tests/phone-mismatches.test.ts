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
      { data: { id: "contact-1", customer_e164: IMPORTED, imported_phone_mismatches: [OTHER] }, error: null } // merge rpc
    ]);
    const result = await applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED);
    expect(result.newE164).toBe(IMPORTED);
    expect(result.remaining).toEqual([OTHER]);
    // The carry and the linked-row re-point ride inside the merge RPC
    // (lupe data-loss round), so there is no post-merge update at all:
    // a failure inside the RPC rolls the merge back with it.
    expect(rpcCalls).toContainEqual({
      fn: "merge_customer_memories",
      args: {
        p_business_id: BIZ,
        p_from_e164: ESTABLISHED,
        p_into_e164: IMPORTED,
        p_carried: { imported_phone_mismatches: [OTHER] },
        p_repoint_linked: true
      }
    });
    const insert = log.flatMap((t) => t.calls).find((c) => c.name === "insert");
    expect(insert?.args[0]).toEqual({ business_id: BIZ, customer_e164: IMPORTED });
    const updates = log.flatMap((t) => t.calls).filter((c) => c.name === "update");
    expect(updates).toEqual([]);
  });

  it("carries tags, owner, birthday, reply mode, language, lead source, never_auto_follow_up, and DNC flags to the survivor inside the merge RPC, and re-points linked rows there (lupe data-loss round)", async () => {
    const { db, log, rpcCalls } = makeDb([
      loadResult(CARRY_ROW), // load contact, with carry-over fields set
      optOutAbsent(), // sms_is_opted_out
      dncAbsent(), // do-not-contact read on the imported number
      { data: null, error: null }, // no other contact owns the number
      { data: [{ id: "bare-1" }], error: null }, // bare temp row insert
      { data: { id: "contact-1", customer_e164: IMPORTED, imported_phone_mismatches: [OTHER] }, error: null } // merge rpc
    ]);
    const result = await applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED);
    expect(result.newE164).toBe(IMPORTED);
    expect(result.remaining).toEqual([OTHER]);
    // The survivor keeps the old profile's fields (the merge RPC does not
    // copy these; the bare row has only defaults), and the linked rows land
    // on the survivor — both atomically inside the RPC, so a failure
    // cannot leave a bare survivor or orphaned rows.
    expect(rpcCalls).toContainEqual({
      fn: "merge_customer_memories",
      args: {
        p_business_id: BIZ,
        p_from_e164: ESTABLISHED,
        p_into_e164: IMPORTED,
        p_carried: {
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
        },
        p_repoint_linked: true
      }
    });
    // No post-merge carry update and no separate re-point updates: the
    // RPC owns both now.
    const updates = log.flatMap((t) => t.calls).filter((c) => c.name === "update");
    expect(updates).toEqual([]);
  });

  it("carries marketing_unsubscribed_at with the DNC flags to the survivor inside the merge RPC (Bugbot round 4, Ewm3)", async () => {
    const { db, rpcCalls } = makeDb([
      loadResult({ ...CARRY_ROW, marketing_unsubscribed_at: "2026-11-15T10:00:00Z" }),
      optOutAbsent(), // sms_is_opted_out
      dncAbsent(), // do-not-contact read on the imported number
      { data: null, error: null }, // no other contact owns the number
      { data: [{ id: "bare-1" }], error: null }, // bare temp row insert
      { data: { id: "contact-1", customer_e164: IMPORTED, imported_phone_mismatches: [OTHER] }, error: null } // merge rpc
    ]);
    const result = await applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED);
    expect(result.newE164).toBe(IMPORTED);
    expect(result.remaining).toEqual([OTHER]);
    // An unsubscribed contact must stay unsubscribed after Use this
    // number: without the stamp in p_carried the survivor is treated as
    // subscribed again. The RPC handles the key inside the existing
    // unmerged migration (same stamp, no new migration).
    expect(rpcCalls).toContainEqual({
      fn: "merge_customer_memories",
      args: {
        p_business_id: BIZ,
        p_from_e164: ESTABLISHED,
        p_into_e164: IMPORTED,
        p_carried: expect.objectContaining({
          marketing_unsubscribed_at: "2026-11-15T10:00:00Z"
        }),
        p_repoint_linked: true
      }
    });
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
      { data: null, error: { message: "merge failed" } }, // merge rpc
      { error: null } // bare row cleanup delete
    ]);
    await expect(applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toThrow(
      /merge failed/
    );
    expect(log.flatMap((t) => t.calls).some((c) => c.name === "delete")).toBe(true);
  });

  it("includes a failed bare-row cleanup delete in the thrown error, with the merge error primary (SSYI)", async () => {
    const { db, log } = makeDb([
      loadResult(),
      optOutAbsent(),
      dncAbsent(),
      { data: null, error: null }, // no other contact owns the number
      { data: [{ id: "bare-1" }], error: null }, // bare temp row insert
      { data: null, error: { message: "merge failed" } }, // merge rpc
      // supabase-js returns { error } instead of throwing, so a failed
      // delete (RLS denied 42501) must be read, not swallowed: the empty
      // contact would otherwise keep owning +16025550002.
      { data: null, error: { code: "42501", message: "permission denied for table contacts" } }
    ]);
    let caught: unknown;
    try {
      await applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toMatch(/merge failed/);
    expect(message).toMatch(
      /bare-row cleanup also failed: permission denied for table contacts/
    );
    // The merge error stays primary: it comes first.
    expect(message.indexOf("merge failed")).toBeLessThan(
      message.indexOf("bare-row cleanup also failed")
    );
    expect(log.flatMap((t) => t.calls).some((c) => c.name === "delete")).toBe(true);
  });

  it("returns the live remaining list from the merge survivor, keeping a concurrently appended number (SSYT)", async () => {
    const NEW = "+16025550004";
    const { db, rpcCalls } = makeDb([
      loadResult(), // snapshot list [IMPORTED, OTHER]
      optOutAbsent(),
      dncAbsent(),
      { data: null, error: null }, // no other contact owns the number
      { data: [{ id: "bare-1" }], error: null }, // bare temp row insert
      // The merge RPC derives the remaining list from the live from-list
      // under its row lock, so the survivor carries the number appended
      // concurrently (+16025550004), not just the snapshot remainder.
      {
        data: {
          id: "contact-1",
          customer_e164: IMPORTED,
          imported_phone_mismatches: [OTHER, NEW]
        },
        error: null
      }
    ]);
    const result = await applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED);
    expect(result.newE164).toBe(IMPORTED);
    expect(result.remaining).toEqual([OTHER, NEW]);
    // The carried payload still signals the remaining mismatches; the RPC
    // derives the live list under its row lock.
    expect(rpcCalls).toContainEqual({
      fn: "merge_customer_memories",
      args: expect.objectContaining({
        p_carried: { imported_phone_mismatches: [OTHER] }
      })
    });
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

  it("throws when the merge RPC errors (carry + re-point roll back with it, so no bare survivor is left), and removes the bare temp row", async () => {
    const { db, log, rpcCalls } = makeDb([
      loadResult(CARRY_ROW), // load contact, with carry-over fields set
      optOutAbsent(),
      dncAbsent(),
      { data: null, error: null },
      { data: [{ id: "bare-1" }], error: null },
      { data: null, error: { message: "carry down" } }, // merge rpc fails inside
      { error: null } // bare row cleanup delete
    ]);
    await expect(applyMismatchNumber(db, BIZ, ESTABLISHED, IMPORTED)).rejects.toThrow(
      /carry down/
    );
    // The carried payload went INTO the RPC call, so the failure happened
    // before anything was half-applied: the old contact is intact and a
    // retry can still run the carry.
    const mergeCall = rpcCalls.find((c) => c.fn === "merge_customer_memories");
    expect(mergeCall?.args).toMatchObject({
      p_carried: expect.objectContaining({ tags: ["vip", "sms-only"] }),
      p_repoint_linked: true
    });
    const deletes = log.flatMap((t) => t.calls).filter((c) => c.name === "delete");
    expect(deletes).toHaveLength(1);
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

  it("loads by plain eq when the customer key is an email key", async () => {
    const { db, log, rpcCalls } = makeDb([
      loadResult(),
      optOutAbsent(),
      dncAbsent(),
      { data: null, error: null },
      { data: [{ id: "bare-1" }], error: null },
      { data: { id: "contact-1", customer_e164: IMPORTED, imported_phone_mismatches: [OTHER] }, error: null }
    ]);
    const result = await applyMismatchNumber(db, BIZ, "email:jane@example.com", IMPORTED);
    expect(result.newE164).toBe(IMPORTED);
    expect(result.remaining).toEqual([OTHER]);
    // The merge still rekeys from the contact's own number; only the
    // load used the plain-eq path for the email key.
    expect(rpcCalls).toContainEqual({
      fn: "merge_customer_memories",
      args: {
        p_business_id: BIZ,
        p_from_e164: ESTABLISHED,
        p_into_e164: IMPORTED,
        p_carried: { imported_phone_mismatches: [OTHER] },
        p_repoint_linked: true
      }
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
      { error: null }, // alias update (alias_e164s only; the mismatch list is removed atomically below)
      { data: [OTHER], error: null } // atomic remove returns the live list
    ]);
    const result = await addMismatchAsAlias(db, BIZ, ESTABLISHED, IMPORTED);
    expect(result.aliases).toEqual([IMPORTED]);
    expect(result.remaining).toEqual([OTHER]);
    expect(rpcCalls).toContainEqual({
      fn: "remove_imported_phone_mismatch",
      args: { p_business_id: BIZ, p_contact_id: "contact-1", p_phone: IMPORTED }
    });
    const update = log.flatMap((t) => t.calls).find((c) => c.name === "update");
    expect(update?.args[0]).toEqual({ alias_e164s: [IMPORTED] });
  });

  it("keeps a concurrently appended number when adding as alias (SSYT)", async () => {
    const NEW = "+16025550004";
    const { db, rpcCalls } = makeDb([
      loadResult(), // snapshot list [IMPORTED, OTHER]
      { data: null, error: null }, // no other contact owns the number
      { error: null }, // alias update
      // The atomic remove reads the live list under a row lock, so the
      // number appended concurrently (+16025550004) survives; writing the
      // snapshot remainder would lose it.
      { data: [OTHER, NEW], error: null }
    ]);
    const result = await addMismatchAsAlias(db, BIZ, ESTABLISHED, IMPORTED);
    expect(result.aliases).toEqual([IMPORTED]);
    expect(result.remaining).toEqual([OTHER, NEW]);
    expect(rpcCalls).toContainEqual({
      fn: "remove_imported_phone_mismatch",
      args: { p_business_id: BIZ, p_contact_id: "contact-1", p_phone: IMPORTED }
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
      { error: null }, // alias update
      { data: [OTHER], error: null } // atomic remove returns the live list
    ]);
    const result = await addMismatchAsAlias(db, BIZ, ESTABLISHED, IMPORTED);
    expect(result.aliases).toEqual([IMPORTED]);
    expect(result.remaining).toEqual([OTHER]);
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
    const { db, rpcCalls } = makeDb([
      loadResult(),
      { data: [OTHER], error: null } // atomic remove returns the live list
    ]);
    const result = await dismissMismatchPhone(db, BIZ, ESTABLISHED, IMPORTED);
    expect(result).toEqual([OTHER]);
    expect(rpcCalls).toContainEqual({
      fn: "remove_imported_phone_mismatch",
      args: { p_business_id: BIZ, p_contact_id: "contact-1", p_phone: IMPORTED }
    });
  });

  it("keeps a concurrently appended number when dismissing (SSYT)", async () => {
    const NEW = "+16025550004";
    const { db, rpcCalls } = makeDb([
      loadResult(), // snapshot list [IMPORTED, OTHER]
      // The atomic remove reads the live list under a row lock, so the
      // number appended concurrently (+16025550004) survives; writing the
      // snapshot remainder would lose it.
      { data: [OTHER, NEW], error: null }
    ]);
    const result = await dismissMismatchPhone(db, BIZ, ESTABLISHED, IMPORTED);
    expect(result).toEqual([OTHER, NEW]);
    expect(rpcCalls).toContainEqual({
      fn: "remove_imported_phone_mismatch",
      args: { p_business_id: BIZ, p_contact_id: "contact-1", p_phone: IMPORTED }
    });
  });

  it("throws not_pending when the number is not on the review list", async () => {
    const { db, log } = makeDb([loadResult()]);
    await expect(
      dismissMismatchPhone(db, BIZ, ESTABLISHED, "+16025559999")
    ).rejects.toMatchObject({ reason: "not_pending" });
    expect(log.flatMap((t) => t.calls).some((c) => c.name === "update")).toBe(false);
  });

  it("throws when the atomic remove errors", async () => {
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
