import { describe, expect, it, vi } from "vitest";

import { recordImportedPhoneMismatch, upsertContactIdentity } from "@/lib/contacts/identity";

/**
 * Result-shape coverage for the shared identity core. The CSV importer's
 * suite (tests/csv-contacts.test.ts) drives every fold/race path through the
 * real caller; these tests pin what the core RETURNS (kind/via/contactId/
 * before) and the readColumns plumbing the Follow Up Boss importer relies on.
 * Same scripted-builder approach as that suite.
 */

const BIZ = "00000000-0000-0000-0000-000000000001";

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
    for (const m of ["select", "insert", "update", "delete", "eq", "or", "ilike", "limit"]) {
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

const PATCH = { updated_at: "2026-08-20T00:00:00Z", display_name: "Jane" };

describe("upsertContactIdentity", () => {
  it("update path: returns the matched row's id and the readColumns snapshot", async () => {
    const { db, log } = makeDb([
      { data: { id: "row-1", tags: ["VIP"], lead_source: "Zillow" }, error: null },
      { error: null }
    ]);
    const result = await upsertContactIdentity(db, BIZ, {
      key: "+16025551234",
      email: "jane@example.com",
      patch: PATCH,
      insert: {},
      readColumns: ["tags", "lead_source"]
    });
    expect(result).toEqual({
      kind: "updated",
      via: "update",
      contactId: "row-1",
      before: { id: "row-1", tags: ["VIP"], lead_source: "Zillow" }
    });
    expect(log[0].calls.find((c) => c.name === "select")?.args).toEqual([
      "id, customer_e164, tags, lead_source"
    ]);
  });

  it("dedupes readColumns already in the base select", async () => {
    const { db, log } = makeDb([{ data: { id: "row-1" }, error: null }, { error: null }]);
    await upsertContactIdentity(db, BIZ, {
      key: "+16025551234",
      email: null,
      patch: PATCH,
      insert: {},
      readColumns: ["id", "customer_e164", "tags"]
    });
    expect(log[0].calls.find((c) => c.name === "select")?.args).toEqual(["id, customer_e164, tags"]);
  });

  it("insert path: returns the created id from the insert's select", async () => {
    const { db, log } = makeDb([
      { data: null, error: null }, // lookup misses
      { data: [{ id: "new-1" }], error: null } // insert returns the row
    ]);
    const result = await upsertContactIdentity(db, BIZ, {
      key: "+16025551234",
      email: null,
      patch: PATCH,
      insert: { display_name: "Jane" }
    });
    expect(result).toEqual({ kind: "created", via: "insert", contactId: "new-1", before: null });
    expect(log[1].calls.find((c) => c.name === "insert")?.args[0]).toEqual({
      business_id: BIZ,
      customer_e164: "+16025551234",
      display_name: "Jane"
    });
    expect(log[1].calls.some((c) => c.name === "select")).toBe(true);
  });

  it("insert path: a row without an id still resolves (contactId null)", async () => {
    const { db } = makeDb([
      { data: null, error: null },
      { data: [{}], error: null }
    ]);
    const result = await upsertContactIdentity(db, BIZ, {
      key: "+16025551234",
      email: null,
      patch: PATCH,
      insert: {}
    });
    expect(result.contactId).toBeNull();
  });

  it("fold_merge path: reports the survivor's id and pre-patch row", async () => {
    // A short-code-keyed survivor has no real phone, so a new number still
    // folds in as its alias. A phone-keyed survivor with a different real
    // phone is a phone_mismatch now (see the phone_mismatch tests below),
    // not a fold.
    const survivor = { id: "match-1", customer_e164: "73339", type: "customer", tags: ["a"] };
    const { db, log, rpcCalls } = makeDb([
      { data: null, error: null }, // keyed lookup misses
      { data: [survivor], error: null }, // email match
      { error: null }, // bare temp insert
      { error: null }, // patch survivor
      { error: null } // merge rpc
    ]);
    const result = await upsertContactIdentity(db, BIZ, {
      key: "+16025551234",
      email: "jane@example.com",
      patch: PATCH,
      insert: {},
      readColumns: ["tags"]
    });
    expect(result).toEqual({
      kind: "updated",
      via: "fold_merge",
      contactId: "match-1",
      before: survivor
    });
    expect(log[1].calls.find((c) => c.name === "select")?.args).toEqual([
      "id, customer_e164, type, imported_phone_mismatches, tags"
    ]);
    expect(rpcCalls).toEqual([
      {
        fn: "merge_customer_memories",
        args: { p_business_id: BIZ, p_from_e164: "+16025551234", p_into_e164: "73339" }
      }
    ]);
  });

  it("fold_patch path: an email-keyed row patches the match in place", async () => {
    const match = { id: "match-2", customer_e164: "+15550008888", type: "customer" };
    const { db, rpcCalls } = makeDb([
      { data: null, error: null },
      { data: [match], error: null },
      { error: null } // patch only
    ]);
    const result = await upsertContactIdentity(db, BIZ, {
      key: "email:jane@example.com",
      email: "jane@example.com",
      patch: PATCH,
      insert: {}
    });
    expect(result).toEqual({
      kind: "updated",
      via: "fold_patch",
      contactId: "match-2",
      before: match
    });
    expect(rpcCalls).toEqual([]);
  });

  it("fold_promoted path: a failed merge promotes the temp row and returns its id", async () => {
    // Short-code survivor (the fold_merge case that still exists): the
    // merge fails, so the temp row is promoted to a standalone contact.
    const { db } = makeDb([
      { data: null, error: null },
      { data: [{ id: "match-1", customer_e164: "73339", type: "customer" }], error: null },
      { error: null }, // bare insert
      { error: null }, // patch survivor
      { error: { message: "target gone" } }, // merge fails
      { data: [{ id: "promoted-1" }], error: null } // promote update
    ]);
    const result = await upsertContactIdentity(db, BIZ, {
      key: "+16025551234",
      email: "jane@example.com",
      patch: PATCH,
      insert: {}
    });
    expect(result).toEqual({
      kind: "created",
      via: "fold_promoted",
      contactId: "promoted-1",
      before: null
    });
  });

  it("fold_promoted path: promote select without an id yields contactId null", async () => {
    // Short-code survivor (the fold_merge case that still exists).
    const { db } = makeDb([
      { data: null, error: null },
      { data: [{ id: "match-1", customer_e164: "73339", type: "customer" }], error: null },
      { error: null },
      { error: null },
      { error: { message: "target gone" } },
      { data: null, error: null }
    ]);
    const result = await upsertContactIdentity(db, BIZ, {
      key: "+16025551234",
      email: "jane@example.com",
      patch: PATCH,
      insert: {}
    });
    expect(result.via).toBe("fold_promoted");
    expect(result.contactId).toBeNull();
  });

  it("raced fold: retries as an update and reports raced_update with the row", async () => {
    // Short-code survivor (the fold_merge case that still exists): the bare
    // insert loses the race, so the row retries as an update.
    const { db } = makeDb([
      { data: null, error: null },
      { data: [{ id: "match-1", customer_e164: "73339", type: "customer" }], error: null },
      { error: { code: "23505", message: "dup" } }, // bare insert loses the race
      { data: { id: "raced-1", tags: [] }, error: null }, // retry lookup finds it
      { error: null } // retry update
    ]);
    const result = await upsertContactIdentity(db, BIZ, {
      key: "+16025551234",
      email: "jane@example.com",
      patch: PATCH,
      insert: {},
      readColumns: ["tags"]
    });
    expect(result).toEqual({
      kind: "updated",
      via: "raced_update",
      contactId: "raced-1",
      before: { id: "raced-1", tags: [] }
    });
  });

  it("declaredType other than customer skips the fold and creates directly", async () => {
    const { db, log } = makeDb([
      { data: null, error: null },
      { data: [{ id: "new-2" }], error: null }
    ]);
    const result = await upsertContactIdentity(db, BIZ, {
      key: "+16025551234",
      email: "jane@example.com",
      patch: PATCH,
      insert: {},
      declaredType: "tester"
    });
    expect(result.via).toBe("insert");
    // No ilike email-match query ever ran.
    expect(log.every((t) => !t.calls.some((c) => c.name === "ilike"))).toBe(true);
  });

  it("keeps a short code as an alias of an email-keyed contact", async () => {
    const survivor = { id: "email-1", customer_e164: "email:arcely@example.com", type: "customer" };
    const { db, rpcCalls } = makeDb([
      { data: null, error: null },
      { data: [survivor], error: null },
      { error: null },
      { error: null },
      { error: null }
    ]);
    const result = await upsertContactIdentity(db, BIZ, {
      key: "73339",
      email: "arcely@example.com",
      patch: PATCH,
      insert: {}
    });
    expect(result.via).toBe("fold_merge");
    expect(rpcCalls).toEqual([
      {
        fn: "merge_customer_memories",
        args: {
          p_business_id: BIZ,
          p_from_e164: "73339",
          p_into_e164: "email:arcely@example.com"
        }
      }
    ]);
  });

  it("promotes a phone onto an email-keyed match instead of aliasing it", async () => {
    const survivor = {
      id: "email-1",
      customer_e164: "email:arcely@example.com",
      type: "customer",
      tags: ["Member"]
    };
    const promoted = {
      id: "email-1",
      customer_e164: "+17205550118",
      tags: ["Member"],
      email: "arcely@example.com"
    };
    const { db, rpcCalls, log } = makeDb([
      { data: null, error: null },
      { data: [survivor], error: null },
      { data: promoted, error: null },
      { error: null }
    ]);
    const result = await upsertContactIdentity(db, BIZ, {
      key: "+17205550118",
      email: "arcely@example.com",
      patch: PATCH,
      insert: {},
      readColumns: ["tags"]
    });
    expect(result).toEqual({
      kind: "updated",
      via: "phone_promoted",
      contactId: "email-1",
      before: { ...survivor, ...promoted, id: "email-1" }
    });
    expect(rpcCalls).toEqual([
      {
        fn: "promote_email_contact_to_phone",
        args: {
          p_business_id: BIZ,
          p_email_key: "email:arcely@example.com",
          p_phone: "+17205550118"
        }
      }
    ]);
    expect(log.some((t) => t.calls.some((c) => c.name === "insert"))).toBe(false);
    expect(log[2].calls.find((c) => c.name === "eq")?.args).toEqual(["id", "email-1"]);
  });

  it("accepts a promote result returned as a one-element list, including a collision id", async () => {
    const { db } = makeDb([
      { data: null, error: null },
      {
        data: [{ id: "email-1", customer_e164: "email:arcely@example.com", type: "customer" }],
        error: null
      },
      { data: [{ id: "phone-9", customer_e164: "+17205550118", tags: ["A", "B"] }], error: null },
      { error: null }
    ]);
    const result = await upsertContactIdentity(db, BIZ, {
      key: "+17205550118",
      email: "arcely@example.com",
      patch: PATCH,
      insert: {}
    });
    expect(result.via).toBe("phone_promoted");
    expect(result.contactId).toBe("phone-9");
    expect(result.before).toMatchObject({ id: "phone-9", tags: ["A", "B"] });
  });

  it("creates the phone when the email-keyed match disappears before promotion", async () => {
    const { db, rpcCalls } = makeDb([
      { data: null, error: null },
      {
        data: [{ id: "email-1", customer_e164: "email:arcely@example.com", type: "customer" }],
        error: null
      },
      { error: { message: "promote_email_contact_to_phone: email-keyed contact not found" } },
      { data: [{ id: "new-phone" }], error: null }
    ]);
    const result = await upsertContactIdentity(db, BIZ, {
      key: "+17205550118",
      email: "arcely@example.com",
      patch: PATCH,
      insert: { display_name: "Arcely" }
    });
    expect(result).toEqual({
      kind: "created",
      via: "insert",
      contactId: "new-phone",
      before: null
    });
    expect(rpcCalls).toHaveLength(1);
  });

  it("throws when promotion fails for a reason other than a missing contact", async () => {
    const { db } = makeDb([
      { data: null, error: null },
      {
        data: [{ id: "email-1", customer_e164: "email:arcely@example.com", type: "customer" }],
        error: null
      },
      { error: { message: "promote_email_contact_to_phone: phone is not a usable E.164 number" } }
    ]);
    await expect(
      upsertContactIdentity(db, BIZ, {
        key: "+17205550118",
        email: "arcely@example.com",
        patch: PATCH,
        insert: {}
      })
    ).rejects.toThrow("phone is not a usable E.164 number");
  });

  it("throws when promotion returns no contact row", async () => {
    const missing = async (promoted: { data?: unknown; error?: unknown }) => {
      const { db } = makeDb([
        { data: null, error: null },
        {
          data: [{ id: "email-1", customer_e164: "email:arcely@example.com", type: "customer" }],
          error: null
        },
        promoted
      ]);
      await expect(
        upsertContactIdentity(db, BIZ, {
          key: "+17205550118",
          email: "arcely@example.com",
          patch: PATCH,
          insert: {}
        })
      ).rejects.toThrow("returned no contact");
    };
    await missing({ data: null, error: null });
    await missing({ data: { email: "arcely@example.com" }, error: null });
    await missing({ data: [], error: null });
  });

  it("throws when the post-promote patch fails", async () => {
    const { db } = makeDb([
      { data: null, error: null },
      {
        data: [{ id: "email-1", customer_e164: "email:arcely@example.com", type: "customer" }],
        error: null
      },
      { data: { id: "email-1" }, error: null },
      { error: { message: "patch down" } }
    ]);
    await expect(
      upsertContactIdentity(db, BIZ, {
        key: "+17205550118",
        email: "arcely@example.com",
        patch: PATCH,
        insert: {}
      })
    ).rejects.toThrow("patch down");
  });

  it("rekeys an email-keyed contact found by its phone alias before patching", async () => {
    const { db, rpcCalls, log } = makeDb([
      {
        data: { id: "email-1", customer_e164: "email:arcely@example.com", tags: ["Member"] },
        error: null
      },
      { data: { id: "phone-9", customer_e164: "+17205550118", tags: ["Member", "VIP"] }, error: null },
      { error: null }
    ]);
    const result = await upsertContactIdentity(db, BIZ, {
      key: "+17205550118",
      email: "arcely@example.com",
      patch: PATCH,
      insert: {},
      readColumns: ["tags"]
    });
    expect(result).toEqual({
      kind: "updated",
      via: "update",
      contactId: "phone-9",
      before: {
        id: "phone-9",
        customer_e164: "+17205550118",
        tags: ["Member", "VIP"]
      }
    });
    expect(rpcCalls[0]?.fn).toBe("promote_email_contact_to_phone");
    expect(log[1].calls.find((c) => c.name === "eq")?.args).toEqual(["id", "phone-9"]);
  });

  it("reports a vanished email-keyed alias as the re-import error", async () => {
    const { db } = makeDb([
      { data: { id: "email-1", customer_e164: "email:arcely@example.com" }, error: null },
      { error: { message: "promote_email_contact_to_phone: email-keyed contact not found" } }
    ]);
    await expect(
      upsertContactIdentity(db, BIZ, {
        key: "+17205550118",
        email: "arcely@example.com",
        patch: PATCH,
        insert: {}
      })
    ).rejects.toThrow("A concurrent change kept +17205550118 from being saved; re-import this row.");
  });

  it("phone_mismatch path: same email, different real phone does not fold into an alias", async () => {
    const survivor = {
      id: "match-1",
      customer_e164: "+15550009999",
      type: "customer",
      tags: ["a"],
      imported_phone_mismatches: [] as string[]
    };
    const { db, log, rpcCalls } = makeDb([
      { data: null, error: null }, // keyed lookup misses
      { data: [survivor], error: null }, // email match: exactly one customer
      { error: null }, // patch survivor
      { data: ["+16025551234"], error: null } // atomic append RPC returns the list
    ]);
    const result = await upsertContactIdentity(db, BIZ, {
      key: "+16025551234",
      email: "jane@example.com",
      patch: PATCH,
      insert: {},
      readColumns: ["tags"]
    });
    expect(result.kind).toBe("updated");
    expect(result.via).toBe("phone_mismatch");
    expect(result.contactId).toBe("match-1");
    expect(result.before).toEqual(survivor);
    expect(result.mismatch).toEqual({
      importedPhone: "+16025551234",
      establishedPhone: "+15550009999",
      contactId: "match-1"
    });
    // No bare temp-row insert, no merge RPC: the number is NOT folded in
    // as an alias (an alias is a number the business may text).
    expect(log.some((t) => t.calls.some((c) => c.name === "insert"))).toBe(false);
    // The number is recorded through the atomic append RPC, never a
    // read-modify-write direct update (two racing imports would lose one).
    expect(rpcCalls).toEqual([
      {
        fn: "append_imported_phone_mismatch",
        args: {
          p_business_id: BIZ,
          p_contact_id: "match-1",
          p_phone: "+16025551234"
        }
      }
    ]);
    expect(log).toHaveLength(3);
    expect(
      log.some((t) =>
        t.calls.some(
          (c) =>
            c.name === "update" &&
            c.args[0] &&
            typeof c.args[0] === "object" &&
            "imported_phone_mismatches" in (c.args[0] as Record<string, unknown>)
        )
      )
    ).toBe(false);
    // The row's fields still land on the survivor (same person, same email).
    const patchUpdate = log[2].calls.find((c) => c.name === "update");
    expect(patchUpdate?.args[0]).toEqual(PATCH);
    expect(log[2].calls.find((c) => c.name === "eq")?.args).toEqual(["id", "match-1"]);
  });

  it("phone_mismatch path: a patch failure surfaces instead of recording", async () => {
    const survivor = {
      id: "match-1",
      customer_e164: "+15550009999",
      type: "customer",
      imported_phone_mismatches: [] as string[]
    };
    const { db } = makeDb([
      { data: null, error: null },
      { data: [survivor], error: null },
      { error: { message: "patch down" } } // survivor patch fails
    ]);
    await expect(
      upsertContactIdentity(db, BIZ, {
        key: "+16025551234",
        email: "jane@example.com",
        patch: PATCH,
        insert: {}
      })
    ).rejects.toThrow("patch down");
  });

  it("phone_mismatch path: an RPC error is logged and the row still lands as phone_mismatch", async () => {
    const survivor = {
      id: "match-1",
      customer_e164: "+15550009999",
      type: "customer",
      imported_phone_mismatches: [] as string[]
    };
    const { db, rpcCalls } = makeDb([
      { data: null, error: null },
      { data: [survivor], error: null },
      { error: null }, // patch survivor
      { error: { message: "rpc down" } } // append RPC fails: best-effort only
    ]);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await upsertContactIdentity(db, BIZ, {
        key: "+16025551234",
        email: "jane@example.com",
        patch: PATCH,
        insert: {}
      });
      expect(result.via).toBe("phone_mismatch");
      expect(result.kind).toBe("updated");
      expect(result.contactId).toBe("match-1");
      expect(result.mismatch).toEqual({
        importedPhone: "+16025551234",
        establishedPhone: "+15550009999",
        contactId: "match-1"
      });
      expect(rpcCalls).toEqual([
        {
          fn: "append_imported_phone_mismatch",
          args: {
            p_business_id: BIZ,
            p_contact_id: "match-1",
            p_phone: "+16025551234"
          }
        }
      ]);
      // The failure is logged, but the row's outcome stands: the summary
      // still flags the mismatch, a failed record never turns a landed row
      // into an error.
      expect(errorSpy).toHaveBeenCalled();
      expect(String(errorSpy.mock.calls[0]?.[0] ?? "")).toContain(
        "append_imported_phone_mismatch"
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("phone_mismatch path: a non-Error RPC rejection is logged with String(err) and the row still lands", async () => {
    const survivor = {
      id: "match-1",
      customer_e164: "+15550009999",
      type: "customer",
      imported_phone_mismatches: [] as string[]
    };
    const { db: scriptedDb } = makeDb([
      { data: null, error: null },
      { data: [survivor], error: null },
      { error: null } // patch survivor
    ]);
    // The append RPC itself rejects with a raw string (not an Error): the
    // catch must still log it and the row must still land.
    const db = {
      ...(scriptedDb as unknown as Record<string, unknown>),
      rpc: async () => {
        throw "rpc blew up";
      }
    } as never;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await upsertContactIdentity(db, BIZ, {
        key: "+16025551234",
        email: "jane@example.com",
        patch: PATCH,
        insert: {}
      });
      expect(result.via).toBe("phone_mismatch");
      expect(errorSpy).toHaveBeenCalled();
      expect(String(errorSpy.mock.calls[0]?.[0] ?? "")).toContain("rpc blew up");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("phone_mismatch path: an already-recorded number goes through the RPC no-op, never a direct update", async () => {
    const survivor = {
      id: "match-1",
      customer_e164: "+15550009999",
      type: "customer",
      imported_phone_mismatches: ["+16025551234"]
    };
    const { db, log, rpcCalls } = makeDb([
      { data: null, error: null },
      { data: [survivor], error: null },
      { error: null }, // patch survivor
      { data: ["+16025551234"], error: null } // RPC returns the list unchanged
    ]);
    const result = await upsertContactIdentity(db, BIZ, {
      key: "+16025551234",
      email: "jane@example.com",
      patch: PATCH,
      insert: {}
    });
    expect(result.via).toBe("phone_mismatch");
    expect(result.mismatch).toEqual({
      importedPhone: "+16025551234",
      establishedPhone: "+15550009999",
      contactId: "match-1"
    });
    // The RPC dedupes server-side (a no-op when already present), so the
    // caller still calls it and never writes the column directly.
    expect(rpcCalls).toEqual([
      {
        fn: "append_imported_phone_mismatch",
        args: {
          p_business_id: BIZ,
          p_contact_id: "match-1",
          p_phone: "+16025551234"
        }
      }
    ]);
    expect(
      log.some((t) =>
        t.calls.some(
          (c) =>
            c.name === "update" &&
            c.args[0] &&
            typeof c.args[0] === "object" &&
            "imported_phone_mismatches" in (c.args[0] as Record<string, unknown>)
        )
      )
    ).toBe(false);
  });

  it("surfaces the concurrent-vanish race as the re-import error", async () => {
    const { db } = makeDb([
      { data: null, error: null }, // lookup misses
      { data: [], error: null }, // no email match
      { error: { code: "23505", message: "dup" } }, // insert loses the race
      { data: null, error: null } // retry lookup misses again
    ]);
    await expect(
      upsertContactIdentity(db, BIZ, {
        key: "+16025551234",
        email: "jane@example.com",
        patch: PATCH,
        insert: {}
      })
    ).rejects.toThrow("A concurrent change kept +16025551234 from being saved; re-import this row.");
  });
});

describe("recordImportedPhoneMismatch", () => {
  it("resolves to the updated list from the RPC", async () => {
    const { db, rpcCalls } = makeDb([
      { data: ["+15550001111", "+16025551234"], error: null }
    ]);
    const list = await recordImportedPhoneMismatch(db, BIZ, "match-1", "+16025551234");
    expect(list).toEqual(["+15550001111", "+16025551234"]);
    expect(rpcCalls).toEqual([
      {
        fn: "append_imported_phone_mismatch",
        args: {
          p_business_id: BIZ,
          p_contact_id: "match-1",
          p_phone: "+16025551234"
        }
      }
    ]);
  });

  it("throws on RPC error (the caller catches and logs)", async () => {
    const { db } = makeDb([
      { error: { message: "append_imported_phone_mismatch: contact not found" } }
    ]);
    await expect(
      recordImportedPhoneMismatch(db, BIZ, "gone", "+16025551234")
    ).rejects.toThrow("append_imported_phone_mismatch: contact not found");
  });

  it("two concurrent writes of the same number result in a single entry", async () => {
    // Fake RPC with the real RPC's semantics: appends serialize behind a
    // row lock and a number already present is a no-op. Two calls fired
    // concurrently must both resolve to a list holding the number once.
    // A true concurrent-DB proof lives in
    // tests/worker-integration/contact-import-phone-mismatch.itest.ts; the
    // local stack is not available here, so CI is the final word.
    let list: string[] = [];
    let chain: Promise<void> = Promise.resolve();
    const rpc = async (_fn: string, args: { p_phone: string }) => {
      const run = chain.then(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (!list.includes(args.p_phone)) list = [...list, args.p_phone];
        return { data: [...list], error: null };
      });
      chain = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    };
    const db = { rpc } as never;
    const [first, second] = await Promise.all([
      recordImportedPhoneMismatch(db, BIZ, "match-1", "+16025551234"),
      recordImportedPhoneMismatch(db, BIZ, "match-1", "+16025551234")
    ]);
    expect(first).toEqual(["+16025551234"]);
    expect(second).toEqual(["+16025551234"]);
    expect(list).toEqual(["+16025551234"]);
  });
});
