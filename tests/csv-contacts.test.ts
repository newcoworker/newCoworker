import { beforeEach, describe, expect, it, vi } from "vitest";

const defaultClientSpy = vi.fn();
// Mock the default-client factory so calls WITHOUT the `client` arg exercise
// the `client ?? (await createSupabaseServiceClient())` fallback.
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => defaultClientSpy())
}));
vi.mock("@/lib/ai-flows/contact-event-hooks", () => ({ fireContactEvent: vi.fn() }));

import {
  CONTACTS_EXPORT_HEADERS,
  MAX_IMPORT_ROWS,
  contactsCsvTemplate,
  exportContactsCsv,
  importContactsCsv
} from "../src/lib/csv/contacts";
import { fireContactEvent } from "@/lib/ai-flows/contact-event-hooks";
import { parseCsv } from "../src/lib/csv/csv";

/**
 * Coverage for src/lib/csv/contacts.ts. Same mocked-PostgREST approach as
 * tests/customer-memory-db.test.ts: a chainable builder that records calls
 * and pops scripted `{ data, error }` results at each terminal await.
 */

const BIZ = "00000000-0000-0000-0000-000000000001";

type CallLog = { name: string; args: unknown[] };
type Scripted = { data?: unknown; error?: unknown } | (() => never);

function makeDb(results: Scripted[]) {
  const log: { table: string; calls: CallLog[] }[] = [];
  const rpcCalls: Array<{ fn: string; args: unknown }> = [];
  let idx = 0;
  const next = () => {
    const r = results[idx++] ?? { data: null, error: null };
    if (typeof r === "function") r();
    return r as { data?: unknown; error?: unknown };
  };
  const rpc = async (fn: string, args: unknown) => {
    rpcCalls.push({ fn, args });
    return next();
  };
  const from = (table: string) => {
    const calls: CallLog[] = [];
    log.push({ table, calls });
    const builder: Record<string, unknown> = {};
    for (const m of ["select", "insert", "update", "delete", "eq", "or", "ilike", "order", "range", "limit"]) {
      builder[m] = (...args: unknown[]) => {
        calls.push({ name: m, args });
        return builder;
      };
    }
    builder["maybeSingle"] = async () => {
      calls.push({ name: "maybeSingle", args: [] });
      return next();
    };
    // Chains awaited without a terminal method (insert/update) resolve here.
    builder["then"] = (
      resolve: (v: unknown) => unknown,
      reject: (e: unknown) => unknown
    ) => {
      let value: unknown;
      try {
        value = next();
      } catch (e) {
        return Promise.reject(e).catch(reject);
      }
      return Promise.resolve(value).then(resolve);
    };
    return builder;
  };
  return { db: { from, rpc } as never, log, rpcCalls };
}

function contactRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "row-1",
    customer_e164: "+15550001111",
    display_name: "Jane Doe",
    type: "customer",
    email: "jane@example.com",
    sms_reply_mode: "auto",
    pinned_md: "VIP, prefers texts",
    tags: ["VIP", "spanish"],
    alias_e164s: ["+15550009999"],
    last_channel: "sms",
    last_interaction_at: "2026-06-01T00:00:00Z",
    total_interaction_count: 7,
    created_at: "2026-05-01T00:00:00Z",
    birthday: "1990-03-05",
    ...overrides
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("exportContactsCsv", () => {
  it("writes the header plus one line per contact, with null fields as empty", async () => {
    const { db, log } = makeDb([
      {
        data: [
          contactRow(),
          contactRow({
            id: "row-2",
            customer_e164: "+15550002222",
            display_name: null,
            email: null,
            pinned_md: null,
            tags: null,
            alias_e164s: null,
            last_channel: null,
            last_interaction_at: null,
            birthday: null
          })
        ],
        error: null
      }
    ]);
    const csv = await exportContactsCsv(BIZ, db);
    const parsed = parseCsv(csv);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.headers).toEqual([...CONTACTS_EXPORT_HEADERS]);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]).toMatchObject({
      phone: "+15550001111",
      name: "Jane Doe",
      tags: "VIP, spanish",
      aliases: "+15550009999",
      total_interactions: "7",
      birthday: "1990-03-05"
    });
    expect(parsed.rows[1]).toMatchObject({
      phone: "+15550002222",
      name: "",
      email: "",
      tags: "",
      aliases: "",
      last_channel: "",
      birthday: ""
    });
    // Wire shape: contacts table, business filter, created_at order, range page.
    expect(log[0].table).toBe("contacts");
    expect(log[0].calls.find((c) => c.name === "eq")?.args).toEqual(["business_id", BIZ]);
    expect(log[0].calls.find((c) => c.name === "range")?.args).toEqual([0, 999]);
  });

  it("paginates past a full first page", async () => {
    const fullPage = Array.from({ length: 1000 }, (_, i) =>
      contactRow({ id: `row-${i}`, customer_e164: `+1555000${String(i).padStart(4, "0")}` })
    );
    const { db, log } = makeDb([
      { data: fullPage, error: null },
      { data: [contactRow({ id: "row-last", customer_e164: "+15559990000" })], error: null }
    ]);
    const csv = await exportContactsCsv(BIZ, db);
    const parsed = parseCsv(csv);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.rows).toHaveLength(1001);
    expect(log[1].calls.find((c) => c.name === "range")?.args).toEqual([1000, 1999]);
  });

  it("treats a null data page as empty", async () => {
    const { db } = makeDb([{ data: null, error: null }]);
    const csv = await exportContactsCsv(BIZ, db);
    const parsed = parseCsv(csv);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.rows).toHaveLength(0);
  });

  it("throws on a query error", async () => {
    const { db } = makeDb([{ data: null, error: { message: "boom" } }]);
    await expect(exportContactsCsv(BIZ, db)).rejects.toThrow("exportContactsCsv: boom");
  });

  it("falls back to the default service client when none is passed", async () => {
    const { db } = makeDb([{ data: [], error: null }]);
    defaultClientSpy.mockReturnValue(db);
    await exportContactsCsv(BIZ);
    expect(defaultClientSpy).toHaveBeenCalledTimes(1);
  });
});

describe("contactsCsvTemplate", () => {
  it("has the importable headers and both example rows", () => {
    const parsed = parseCsv(contactsCsvTemplate());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.headers).toEqual([
      "phone",
      "name",
      "type",
      "email",
      "sms_reply_mode",
      "pinned_notes",
      "tags",
      "birthday"
    ]);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0].phone).toBe("+16025550121");
    // The email-only example: a blank phone with an address is a valid row,
    // and showing it is how an owner finds out.
    expect(parsed.rows[1].phone).toBe("");
    expect(parsed.rows[1].email).toBe("sam@example.com");
    expect(parsed.rows[0].birthday).toBe("1990-03-05");
    expect(parsed.rows[1].birthday).toBe("03/05");
  });
});

describe("importContactsCsv", () => {
  it("reports a structural parse failure as a row-0 error", async () => {
    const { db } = makeDb([]);
    const summary = await importContactsCsv(BIZ, 'phone\n"+1555', db);
    expect(summary.totalRows).toBe(0);
    expect(summary.errors[0].row).toBe(0);
    expect(summary.errors[0].message).toMatch(/Unterminated/);
  });

  it("requires a phone or an email column", async () => {
    const { db } = makeDb([]);
    const summary = await importContactsCsv(BIZ, "name\nJane", db);
    expect(summary.errors).toEqual([
      { row: 1, message: 'Missing required column: "phone" or "email".' }
    ]);
  });

  it("rejects files over the row cap", async () => {
    const lines = ["phone", ...Array.from({ length: MAX_IMPORT_ROWS + 1 }, () => "+16025550121")];
    const { db } = makeDb([]);
    const summary = await importContactsCsv(BIZ, lines.join("\n"), db);
    expect(summary.errors[0].message).toMatch(/Too many rows \(2001\)/);
    expect(summary.totalRows).toBe(0);
  });

  it("creates a new contact, normalizing a 10-digit US number", async () => {
    const { db, log } = makeDb([
      { data: null, error: null }, // lookup: no existing
      { data: [], error: null }, // email fold scan: nobody has this email
      { data: null, error: null } // insert ok
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone,name,type,email,sms_reply_mode,pinned_notes\n(602) 555-0121,Jane,customer,jane@example.com,suppress,VIP",
      db
    );
    expect(summary).toMatchObject({ totalRows: 1, created: 1, updated: 0, skipped: 0 });
    // A created row fires the contact_created trigger hook (best-effort).
    // The dedupe key is timestamped per creation (a re-imported number after
    // a delete must refire), so match its shape rather than an exact value.
    expect(fireContactEvent).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({
        kind: "contact_created",
        contact: { e164: "+16025550121", name: "Jane", email: "jane@example.com" },
        dedupeKey: expect.stringMatching(/^ce:created:\+16025550121:\d+$/)
      })
    );
    expect(summary.errors).toEqual([]);
    const insert = log[2].calls.find((c) => c.name === "insert");
    expect(insert?.args[0]).toMatchObject({
      business_id: BIZ,
      customer_e164: "+16025550121",
      display_name: "Jane",
      name_source: "manual",
      email: "jane@example.com",
      type: "customer",
      sms_reply_mode: "suppress",
      pinned_md: "VIP"
    });
  });

  const ONE_MATCH = {
    data: [{ id: "match-1", customer_e164: "+16025559999", type: "customer" }],
    error: null
  };

  // Short-code-keyed match: the fold_merge case that still exists (a
  // phone-keyed match with a different real phone is a phone_mismatch now,
  // so the fold error paths below need a target with no real phone).
  const ONE_SHORT_CODE_MATCH = {
    data: [{ id: "match-1", customer_e164: "73339", type: "customer" }],
    error: null
  };

  it("flags a new number sharing an email with a phone-keyed customer instead of folding it in", async () => {
    const { db, log, rpcCalls } = makeDb([
      { data: null, error: null }, // phone lookup: nothing
      ONE_MATCH, // email scan: exactly one customer match (phone-keyed)
      { data: null, error: null }, // survivor patch ok
      { data: null, error: null } // mismatch record ok
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone,name,email\n+16025550121,Jane Doe,jo_hn@example.com",
      db
    );
    // Same email, different real phone: a mismatch, not a silent fold. The
    // row lands on the existing contact (updated) and is flagged; no second
    // contact is created and the number is not folded in as an alias.
    expect(summary).toMatchObject({
      created: 0,
      updated: 1,
      merged: 0,
      mismatched: 1,
      mismatches: [
        {
          row: 2,
          email: "jo_hn@example.com",
          establishedPhone: "+16025559999",
          importedPhone: "+16025550121"
        }
      ],
      skipped: 0
    });
    expect(summary.errors).toEqual([]);
    // The email match is a LITERAL (ILIKE metacharacters escaped) capped at 2.
    expect(log[1].calls.find((c) => c.name === "ilike")?.args).toEqual([
      "email",
      "jo\\_hn@example.com"
    ]);
    expect(log[1].calls.find((c) => c.name === "limit")?.args).toEqual([2]);
    // No bare temp-row insert: nothing is created for the imported number.
    expect(log.some((t) => t.calls.some((c) => c.name === "insert"))).toBe(false);
    // CSV cells land on the SURVIVOR (same person, same email)…
    const patchUpdate = log[2].calls.find((c) => c.name === "update");
    expect(patchUpdate?.args[0]).toMatchObject({
      display_name: "Jane Doe",
      name_source: "manual",
      email: "jo_hn@example.com"
    });
    expect(log[2].calls.find((c) => c.name === "eq")?.args).toEqual(["id", "match-1"]);
    // …the imported number is recorded for review through the atomic
    // append RPC (never a direct update), and no merge runs.
    expect(rpcCalls).toEqual([
      {
        fn: "append_imported_phone_mismatch",
        args: {
          p_business_id: BIZ,
          p_contact_id: "match-1",
          p_phone: "+16025550121"
        }
      }
    ]);
    // No contact_created event (nothing was created) and no event is ever
    // addressed to the imported number.
    expect(fireContactEvent).not.toHaveBeenCalled();
  });

  it("merges a phone onto an email-keyed placeholder and counts it as merged", async () => {
    const { db } = makeDb([
      { data: null, error: null },
      {
        data: [{ id: "email-1", customer_e164: "email:arcely@example.com", type: "customer" }],
        error: null
      },
      {
        data: {
          id: "email-1",
          customer_e164: "+17205550118",
          email: "arcely@example.com",
          tags: []
        },
        error: null
      },
      { error: null }
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone,name,email\n+17205550118,Arcely,arcely@example.com",
      db
    );
    expect(summary).toMatchObject({
      created: 0,
      updated: 1,
      merged: 1,
      mismatched: 0,
      skipped: 0,
      errors: []
    });
  });

  it("creates a new contact when the email matches nobody", async () => {
    const { db, log } = makeDb([
      { data: null, error: null }, // lookup: no existing
      { data: [], error: null }, // email fold scan: nobody has this email
      { data: null, error: null } // insert ok
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone,name,email\n+16025550121,Jane,jane@example.com",
      db
    );
    expect(summary).toMatchObject({
      totalRows: 1,
      created: 1,
      updated: 0,
      merged: 0,
      mismatched: 0,
      skipped: 0,
      errors: []
    });
    expect(log[2].calls.find((c) => c.name === "insert")?.args[0]).toMatchObject({
      business_id: BIZ,
      customer_e164: "+16025550121",
      email: "jane@example.com"
    });
  });

  it("reports a row that changes the email on an existing contact (same phone)", async () => {
    const { db } = makeDb([
      {
        data: { id: "c1", customer_e164: "+16025550121", email: "old@example.com", tags: [] },
        error: null
      }, // keyed lookup: the phone already exists
      { data: null, error: null } // update ok
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone,name,email\n+16025550121,Jane,new@example.com",
      db
    );
    // Same phone, different email: current behavior (the row's email wins)
    // is kept, and the change is reported.
    expect(summary).toMatchObject({
      totalRows: 1,
      created: 0,
      updated: 1,
      merged: 0,
      mismatched: 0,
      emailChanged: 1,
      emailChanges: [{ row: 2, from: "old@example.com", to: "new@example.com" }],
      skipped: 0,
      errors: []
    });
  });

  it("re-importing the same row updates instead of creating a duplicate", async () => {
    const { db, log } = makeDb([
      // First import: create.
      { data: null, error: null }, // lookup misses
      { data: [], error: null }, // email scan: nobody
      { data: [{ id: "new-1" }], error: null }, // insert
      // Second import: the phone now exists, so it updates.
      {
        data: { id: "new-1", customer_e164: "+16025550121", tags: [] },
        error: null
      }, // lookup finds it
      { error: null } // update
    ]);
    const first = await importContactsCsv(
      BIZ,
      "phone,name,email\n+16025550121,Jane,jane@example.com",
      db
    );
    expect(first).toMatchObject({ created: 1, updated: 0, merged: 0, mismatched: 0 });
    const second = await importContactsCsv(
      BIZ,
      "phone,name,email\n+16025550121,Jane,jane@example.com",
      db
    );
    expect(second).toMatchObject({
      created: 0,
      updated: 1,
      merged: 0,
      mismatched: 0,
      skipped: 0,
      errors: []
    });
    // No second insert ran.
    expect(log.filter((t) => t.calls.some((c) => c.name === "insert"))).toHaveLength(1);
  });

  it("enrolls a mismatched row's tags on the established number, never the imported one", async () => {
    const { db } = makeDb([
      { data: null, error: null }, // lookup misses
      {
        data: [
          {
            id: "match-1",
            customer_e164: "+15550009999",
            type: "customer",
            tags: ["VIP"],
            imported_phone_mismatches: []
          }
        ],
        error: null
      }, // email match
      { error: null }, // patch survivor
      { data: ["+16025550121"], error: null }, // mismatch record via append RPC
      { error: null } // tag merge update
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone,name,email,tags\n+16025550121,Jane,jane@example.com,Member",
      db
    );
    expect(summary).toMatchObject({ created: 0, updated: 1, mismatched: 1 });
    // The tag lands on the established contact and the tag_changed event is
    // addressed to the established number: no flow ever enrolls (or texts)
    // the imported number.
    expect(fireContactEvent).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({
        kind: "tag_changed",
        contact: expect.objectContaining({ e164: "+15550009999" }),
        tag: "Member",
        change: "added"
      })
    );
    expect(fireContactEvent).not.toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({
        contact: expect.objectContaining({ e164: "+16025550121" })
      })
    );
  });

  it("promotes a phone onto an email-keyed contact instead of storing it as an alias", async () => {
    const { db, rpcCalls, log } = makeDb([
      { data: null, error: null },
      {
        data: [{ id: "email-1", customer_e164: "email:arcely@example.com", type: "customer" }],
        error: null
      },
      {
        data: {
          id: "email-1",
          customer_e164: "+17205550118",
          email: "arcely@example.com",
          tags: []
        },
        error: null
      },
      { error: null }
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone,name,email\n+17205550118,Arcely,arcely@example.com",
      db
    );
    expect(summary).toMatchObject({ created: 0, updated: 1, skipped: 0, errors: [] });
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
    expect(log.some((table) => table.calls.some((call) => call.name === "insert"))).toBe(false);
    const patch = log[log.length - 1].calls.find((call) => call.name === "update");
    expect(patch?.args[0]).toMatchObject({
      display_name: "Arcely",
      email: "arcely@example.com"
    });
  });

  it("rekeys an email-keyed contact when a later row addresses it by phone", async () => {
    const { db, rpcCalls } = makeDb([
      {
        data: { id: "email-1", customer_e164: "email:arcely@example.com" },
        error: null
      },
      { data: { id: "email-1", customer_e164: "+17205550118" }, error: null },
      { error: null }
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone,name,email\n+17205550118,Arcely,arcely@example.com",
      db
    );
    expect(summary).toMatchObject({ created: 0, updated: 1, skipped: 0, errors: [] });
    expect(rpcCalls[0]?.fn).toBe("promote_email_contact_to_phone");
  });

  it("treats a null fold-scan page as no match and creates normally", async () => {
    const { db } = makeDb([
      { data: null, error: null },
      { data: null, error: null }, // fold scan: null page
      { data: null, error: null } // insert
    ]);
    const summary = await importContactsCsv(BIZ, "phone,email\n+16025550121,a@b.co", db);
    expect(summary).toMatchObject({ created: 1, updated: 0 });
  });

  it("falls back to the raced-update path when the fold's insert hits a unique violation", async () => {
    const { db, log, rpcCalls } = makeDb([
      { data: null, error: null }, // phone lookup: nothing yet
      ONE_SHORT_CODE_MATCH, // email scan
      { data: null, error: { code: "23505", message: "duplicate key" } }, // insert races
      { data: { id: "raced-row" }, error: null }, // re-lookup finds the winner
      { data: null, error: null } // update applies the row's fields
    ]);
    const summary = await importContactsCsv(BIZ, "phone,email\n+16025550121,a@b.co", db);
    expect(summary).toMatchObject({ created: 0, updated: 1, skipped: 0 });
    // No merge once the number turned out to already have a primary row.
    expect(rpcCalls).toEqual([]);
    expect(log[4].calls.find((c) => c.name === "eq")?.args).toEqual(["id", "raced-row"]);
  });

  it("keeps the row as a standalone create when the merge RPC fails mid-fold", async () => {
    const { db, log } = makeDb([
      { data: null, error: null },
      ONE_SHORT_CODE_MATCH,
      { data: null, error: null }, // bare insert ok
      { data: null, error: null }, // survivor patch ok
      { data: null, error: { message: "target vanished" } }, // merge fails
      { data: null, error: null } // temp-row promotion ok
    ]);
    const summary = await importContactsCsv(BIZ, "phone,email\n+16025550121,a@b.co", db);
    expect(summary).toMatchObject({ created: 1, updated: 0, skipped: 0 });
    expect(summary.errors).toEqual([]);
    // The bare temp row is promoted to a full contact with the CSV fields.
    const promote = log[4].calls.find((c) => c.name === "update");
    expect(promote?.args[0]).toMatchObject({ email: "a@b.co" });
    expect(log[4].calls.map((c) => c.name)).toContain("eq");
    // It IS a creation in this outcome, the trigger hook fires.
    expect(fireContactEvent).toHaveBeenCalledTimes(1);
  });

  it("surfaces a promotion error after a failed merge", async () => {
    const { db } = makeDb([
      { data: null, error: null },
      ONE_SHORT_CODE_MATCH,
      { data: null, error: null }, // bare insert ok
      { data: null, error: null }, // survivor patch ok
      { data: null, error: { message: "target vanished" } }, // merge fails
      { data: null, error: { message: "promote down" } } // promotion fails
    ]);
    const summary = await importContactsCsv(BIZ, "phone,email\n+16025550121,a@b.co", db);
    expect(summary).toMatchObject({ created: 0, updated: 0, skipped: 1 });
    expect(summary.errors).toEqual([{ row: 2, message: "promote down" }]);
  });

  it("surfaces a hard insert error inside the fold", async () => {
    const { db } = makeDb([
      { data: null, error: null },
      ONE_SHORT_CODE_MATCH,
      { data: null, error: { code: "999", message: "insert down" } }
    ]);
    const summary = await importContactsCsv(BIZ, "phone,email\n+16025550121,a@b.co", db);
    expect(summary).toMatchObject({ created: 0, updated: 0, skipped: 1 });
    expect(summary.errors).toEqual([{ row: 2, message: "insert down" }]);
  });

  it("creates instead of folding when the email is ambiguous (2+ matches)", async () => {
    const { db, log } = makeDb([
      { data: null, error: null },
      {
        data: [
          { id: "m1", customer_e164: "+16025559998", type: "customer" },
          { id: "m2", customer_e164: "+16025559999", type: "customer" }
        ],
        error: null
      },
      { data: null, error: null } // insert
    ]);
    const summary = await importContactsCsv(BIZ, "phone,email\n+16025550121,a@b.co", db);
    expect(summary).toMatchObject({ created: 1, updated: 0 });
    expect(log[2].calls.some((c) => c.name === "insert")).toBe(true);
  });

  it("creates instead of folding when the email match is not a customer profile", async () => {
    const { db } = makeDb([
      { data: null, error: null },
      {
        data: [{ id: "m1", customer_e164: "+16025559999", type: "company" }],
        error: null
      },
      { data: null, error: null }
    ]);
    const summary = await importContactsCsv(BIZ, "phone,email\n+16025550121,a@b.co", db);
    expect(summary).toMatchObject({ created: 1, updated: 0 });
  });

  it("skips the email fold entirely when the row re-types the contact", async () => {
    const { db, log } = makeDb([
      { data: null, error: null }, // phone lookup
      { data: null, error: null } // insert (no fold scan in between)
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone,type,email\n+16025550121,tester,a@b.co",
      db
    );
    expect(summary).toMatchObject({ created: 1, updated: 0 });
    // Only two table interactions: lookup + insert.
    expect(log).toHaveLength(2);
    expect(log[1].calls.some((c) => c.name === "insert")).toBe(true);
  });

  it("reports fold scan and survivor-patch errors per row, undoing the temp row", async () => {
    const { db, log } = makeDb([
      { data: null, error: null }, // row 1 lookup
      { data: null, error: { message: "scan down" } }, // row 1 fold scan fails
      { data: null, error: null }, // row 2 lookup
      ONE_SHORT_CODE_MATCH,
      { data: null, error: null }, // row 2 bare temp insert ok
      { data: null, error: { message: "patch down" } }, // row 2 survivor patch fails (pre-merge)
      { data: null, error: null } // row 2 temp-row undo delete ok
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone,email\n+16025551111,a@b.co\n+16025552222,a@b.co",
      db
    );
    expect(summary).toMatchObject({ created: 0, updated: 0, skipped: 2 });
    expect(summary.errors).toEqual([
      { row: 2, message: "scan down" },
      { row: 3, message: "patch down" }
    ]);
    // The bare temp row is deleted again so a RE-IMPORT retries the fold
    // instead of taking the plain phone-update path forever.
    const undo = log[log.length - 1];
    expect(undo.calls.some((c) => c.name === "delete")).toBe(true);
    expect(undo.calls.find((c) => c.name === "eq" && c.args[0] === "customer_e164")?.args).toEqual([
      "customer_e164",
      "+16025552222"
    ]);
  });

  it("reports both failures when the temp-row undo also fails", async () => {
    const { db } = makeDb([
      { data: null, error: null },
      ONE_SHORT_CODE_MATCH,
      { data: null, error: null }, // bare insert ok
      { data: null, error: { message: "patch down" } }, // patch fails
      { data: null, error: { message: "undo down" } } // undo fails too
    ]);
    const summary = await importContactsCsv(BIZ, "phone,email\n+16025550121,a@b.co", db);
    expect(summary.errors).toEqual([
      { row: 2, message: "patch down (temp row cleanup also failed: undo down)" }
    ]);
  });

  it("creates with nulls when optional cells are blank (no manual name_source)", async () => {
    const { db, log } = makeDb([
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const summary = await importContactsCsv(BIZ, "phone\n+16025550121", db);
    expect(summary.created).toBe(1);
    const insert = log[1].calls.find((c) => c.name === "insert");
    expect(insert?.args[0]).toEqual({
      business_id: BIZ,
      customer_e164: "+16025550121",
      display_name: null,
      email: null,
      pinned_md: null
    });
  });

  it("updates an existing contact (alias-aware lookup) with only the provided cells", async () => {
    const { db, log } = makeDb([
      { data: { id: "existing-1" }, error: null },
      { data: null, error: null }
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone,name,email\n+16025550121,Jane Doe,jane@example.com",
      db
    );
    expect(summary).toMatchObject({ created: 0, updated: 1, skipped: 0 });
    // Lookup matched primary OR alias.
    expect(log[0].calls.find((c) => c.name === "or")?.args[0]).toBe(
      "customer_e164.eq.+16025550121,alias_e164s.cs.{+16025550121}"
    );
    const update = log[1].calls.find((c) => c.name === "update");
    expect(update?.args[0]).toMatchObject({
      display_name: "Jane Doe",
      name_source: "manual",
      email: "jane@example.com"
    });
    expect(update?.args[0]).not.toHaveProperty("type");
    expect(update?.args[0]).not.toHaveProperty("pinned_md");
    expect(log[1].calls.find((c) => c.name === "eq")?.args).toEqual(["id", "existing-1"]);
  });

  it("updates with only updated_at when every optional cell is blank", async () => {
    const { db, log } = makeDb([
      { data: { id: "existing-1" }, error: null },
      { data: null, error: null }
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone,name,type,email,sms_reply_mode,pinned_notes\n+16025550121,,,,,",
      db
    );
    expect(summary.updated).toBe(1);
    const patch = log[1].calls.find((c) => c.name === "update")?.args[0] as Record<string, unknown>;
    expect(Object.keys(patch)).toEqual(["updated_at"]);
  });

  it("applies type and sms_reply_mode updates when provided", async () => {
    const { db, log } = makeDb([
      { data: { id: "existing-1" }, error: null },
      { data: null, error: null }
    ]);
    await importContactsCsv(
      BIZ,
      "phone,type,sms_reply_mode,pinned_notes\n+16025550121,tester,forward_owner,Note here",
      db
    );
    const patch = log[1].calls.find((c) => c.name === "update")?.args[0] as Record<string, unknown>;
    expect(patch).toMatchObject({
      type: "tester",
      sms_reply_mode: "forward_owner",
      pinned_md: "Note here"
    });
  });

  it("skips rows with an invalid phone, email, type, or sms_reply_mode", async () => {
    const { db } = makeDb([]);
    const summary = await importContactsCsv(
      BIZ,
      [
        "phone,name,type,email,sms_reply_mode",
        "not-a-phone,Jane,,,",
        "+16025550121,Jane,,bad-email,",
        "+16025550121,Jane,alien,,",
        "+16025550121,Jane,,,shout"
      ].join("\n"),
      db
    );
    expect(summary).toMatchObject({ totalRows: 4, created: 0, updated: 0, skipped: 4 });
    expect(summary.errors.map((e) => e.row)).toEqual([2, 3, 4, 5]);
    expect(summary.errors[0].message).toMatch(/^phone:/);
    expect(summary.errors[1].message).toMatch(/^email:/);
    expect(summary.errors[2].message).toMatch(/^type:/);
    expect(summary.errors[3].message).toMatch(/^sms_reply_mode:/);
  });

  it("creates a contact keyed by the address when the row has no phone", async () => {
    // The ReferralExchange / Realtor.com shape: a lead with an address and no
    // number. Before email keys this row was an error and the lead never
    // existed as a contact at all.
    const { db, log } = makeDb([
      { data: null, error: null }, // key lookup: nothing
      { data: [], error: null }, // email scan: nobody has this address
      { data: null, error: null } // insert ok
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone,name,email\n,Valerie Marino,redacted20@example.com",
      db
    );
    expect(summary).toMatchObject({ totalRows: 1, created: 1, skipped: 0 });
    expect(summary.errors).toEqual([]);
    const insert = log[2].calls.find((c) => c.name === "insert");
    expect(insert?.args[0]).toMatchObject({
      customer_e164: "email:redacted20@example.com",
      display_name: "Valerie Marino",
      // Both, always: the DB constraint contacts_email_key_matches_email.
      email: "redacted20@example.com"
    });
  });

  it("imports a file with no phone column at all", async () => {
    // The header check now accepts phone OR email, so a file that only ever
    // had addresses is importable end to end.
    const { db, log } = makeDb([
      { data: null, error: null }, // key lookup: nothing
      { data: [], error: null }, // email scan: no match
      { data: null, error: null } // insert ok
    ]);
    const summary = await importContactsCsv(BIZ, "name,email\nSam Okoye,sam@example.com", db);
    expect(summary).toMatchObject({ totalRows: 1, created: 1, skipped: 0 });
    expect(summary.errors).toEqual([]);
    const insert = log[2].calls.find((c) => c.name === "insert");
    expect(insert?.args[0]).toMatchObject({
      customer_e164: "email:sam@example.com",
      email: "sam@example.com"
    });
  });

  it("matches an email key exactly, never through the alias filter", async () => {
    const { db, log } = makeDb([
      { data: { id: "row-9" }, error: null }, // key lookup hits
      { data: null, error: null } // update ok
    ]);
    const summary = await importContactsCsv(BIZ, "phone,name,email\n,Val,redacted19@example.com", db);
    expect(summary).toMatchObject({ updated: 1 });
    expect(log[0].calls.some((c) => c.name === "or")).toBe(false);
    expect(log[0].calls.filter((c) => c.name === "eq").map((c) => c.args)).toContainEqual([
      "customer_e164",
      "email:redacted19@example.com"
    ]);
  });

  it("round-trips an exported email-keyed contact whose phone cell holds the key", async () => {
    // exportContactsCsv writes the raw key into the `phone` column, so a file
    // we produced has to re-import as the same contact, not as an error row.
    const { db, log } = makeDb([
      { data: { id: "row-9" }, error: null }, // key lookup hits
      { data: null, error: null } // update ok
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone,name,email\nemail:redacted19@example.com,Val,redacted19@example.com",
      db
    );
    expect(summary).toMatchObject({ totalRows: 1, updated: 1, skipped: 0 });
    expect(log[0].calls.filter((c) => c.name === "eq").map((c) => c.args)).toContainEqual([
      "customer_e164",
      "email:redacted19@example.com"
    ]);
  });

  it("resolves an email-keyed row onto the existing customer who already has that address", async () => {
    // No merge here, and no second row: the address IS the row's identity and
    // the match already carries it, so this is one person reached one way.
    const { db, log, rpcCalls } = makeDb([
      { data: null, error: null }, // key lookup: no email-keyed row
      ONE_MATCH, // email scan: one phone-keyed customer has the address
      { data: null, error: null } // patch the match
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone,name,email\n,Val,redacted19@example.com",
      db
    );
    expect(summary).toMatchObject({ totalRows: 1, created: 0, updated: 1, skipped: 0 });
    // Neither a temp row nor merge_customer_memories: those are for a second
    // NUMBER joining a person, which an email key never is.
    expect(rpcCalls).toEqual([]);
    expect(log[2].calls.filter((c) => c.name === "eq").map((c) => c.args)).toContainEqual([
      "id",
      "match-1"
    ]);
    expect(fireContactEvent).not.toHaveBeenCalled();
  });

  it("surfaces a patch failure when resolving an email-keyed row onto an existing customer", async () => {
    const { db } = makeDb([
      { data: null, error: null },
      ONE_MATCH,
      { data: null, error: { message: "patch blew up" } }
    ]);
    const summary = await importContactsCsv(BIZ, "phone,name,email\n,Val,redacted19@example.com", db);
    expect(summary).toMatchObject({ created: 0, updated: 0, skipped: 1 });
    expect(summary.errors[0].message).toMatch(/patch blew up/);
  });

  it("skips a row with neither a usable phone nor an address", async () => {
    const { db } = makeDb([]);
    const summary = await importContactsCsv(BIZ, "phone,name,email\n,Nobody,", db);
    expect(summary).toMatchObject({ totalRows: 1, skipped: 1 });
    expect(summary.errors[0].message).toMatch(/no email address to identify this contact by/);
  });

  it("applies the row as an update after an insert unique-violation race", async () => {
    const { db, log } = makeDb([
      { data: null, error: null }, // first lookup: nothing yet
      { data: null, error: { code: "23505", message: "duplicate key" } }, // insert races
      { data: { id: "raced-row" }, error: null }, // re-lookup finds the winner
      { data: null, error: null } // update applies the row's fields
    ]);
    const summary = await importContactsCsv(BIZ, "phone,name\n+16025550121,Jane", db);
    expect(summary).toMatchObject({ created: 0, updated: 1, skipped: 0 });
    expect(summary.errors).toEqual([]);
    const update = log[3].calls.find((c) => c.name === "update");
    expect(update?.args[0]).toMatchObject({ display_name: "Jane", name_source: "manual" });
  });

  it("reports the row when the racing profile vanishes before the retry", async () => {
    const { db } = makeDb([
      { data: null, error: null }, // first lookup: nothing
      { data: null, error: { code: "23505", message: "duplicate key" } }, // insert races
      { data: null, error: null } // re-lookup: gone again (concurrent delete/merge)
    ]);
    const summary = await importContactsCsv(BIZ, "phone\n+16025550121", db);
    expect(summary).toMatchObject({ created: 0, updated: 0, skipped: 1 });
    expect(summary.errors[0].message).toMatch(/concurrent change kept \+16025550121/);
  });

  it("reports lookup, update, and insert errors per row and keeps going", async () => {
    const { db } = makeDb([
      { data: null, error: { message: "select down" } }, // row 1 lookup fails
      { data: { id: "x" }, error: null }, // row 2 lookup ok
      { data: null, error: { message: "update down" } }, // row 2 update fails
      { data: null, error: null }, // row 3 lookup ok (no existing)
      { data: null, error: { code: "999", message: "insert down" } } // row 3 insert fails
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone\n+16025551111\n+16025552222\n+16025553333",
      db
    );
    expect(summary).toMatchObject({ totalRows: 3, created: 0, updated: 0, skipped: 3 });
    expect(summary.errors).toEqual([
      { row: 2, message: "select down" },
      { row: 3, message: "update down" },
      { row: 4, message: "insert down" }
    ]);
  });

  it("labels a non-Error throw as unexpected", async () => {
    const { db } = makeDb([
      () => {
        throw "string failure";
      }
    ]);
    const summary = await importContactsCsv(BIZ, "phone\n+16025550121", db);
    expect(summary.errors).toEqual([{ row: 2, message: "Unexpected error" }]);
  });

  it("stores tags on a new contact", async () => {
    const { db, log } = makeDb([
      { data: null, error: null },
      { data: [], error: null },
      { data: null, error: null }
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone,name,email,tags\n+16025550121,Jane,jane@example.com,\"Member, VIP\"",
      db
    );
    expect(summary).toMatchObject({ created: 1, updated: 0, skipped: 0 });
    const insert = log[2].calls.find((c) => c.name === "insert");
    expect(insert?.args[0]).toMatchObject({ tags: ["Member", "VIP"] });
    expect(fireContactEvent).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({
        kind: "contact_created",
        contact: expect.objectContaining({ tags: ["Member", "VIP"] })
      })
    );
  });

  it("merges new tags onto an existing contact and fires tag_changed", async () => {
    const { db, log } = makeDb([
      { data: { id: "c1", tags: ["VIP"] }, error: null },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const summary = await importContactsCsv(BIZ, "phone,tags\n+16025550121,Member", db);
    expect(summary).toMatchObject({ created: 0, updated: 1, skipped: 0 });
    const tagUpdate = log[2].calls.find((c) => c.name === "update");
    expect(tagUpdate?.args[0]).toMatchObject({ tags: ["VIP", "Member"] });
    expect(fireContactEvent).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({
        kind: "tag_changed",
        tag: "Member",
        change: "added",
        contact: { e164: "+16025550121", tags: ["VIP", "Member"] }
      })
    );
  });

  it("does not re-add a tag the contact already has", async () => {
    const { db, log } = makeDb([
      { data: { id: "c1", tags: ["member"] }, error: null },
      { data: null, error: null }
    ]);
    const summary = await importContactsCsv(BIZ, "phone,tags\n+16025550121,Member", db);
    expect(summary).toMatchObject({ updated: 1, skipped: 0 });
    expect(log).toHaveLength(2);
    expect(fireContactEvent).not.toHaveBeenCalled();
  });

  it("leaves tags alone when the tags cell is blank", async () => {
    const { db, log } = makeDb([
      { data: { id: "c1", tags: ["VIP"] }, error: null },
      { data: null, error: null }
    ]);
    const summary = await importContactsCsv(BIZ, "phone,name,tags\n+16025550121,Jane,", db);
    expect(summary).toMatchObject({ updated: 1, skipped: 0 });
    expect(log).toHaveLength(2);
    const update = log[1].calls.find((c) => c.name === "update");
    expect(update?.args[0]).not.toHaveProperty("tags");
  });

  it("reports a tag-merge failure on that row and keeps going", async () => {
    const { db } = makeDb([
      { data: { id: "c1", tags: [] }, error: null },
      { data: null, error: null },
      { data: null, error: { message: "tag write failed" } }
    ]);
    const summary = await importContactsCsv(BIZ, "phone,tags\n+16025550121,Member", db);
    expect(summary).toMatchObject({ updated: 0, skipped: 1 });
    expect(summary.errors[0].message).toMatch(/tag write failed/);
  });

  it("accepts a 450-row list of name, email, phone, and tags", async () => {
    const rows = 450;
    const scripted: Scripted[] = [];
    for (let i = 0; i < rows; i++) {
      scripted.push({ data: null, error: null });
      scripted.push({ data: [], error: null });
      scripted.push({ data: null, error: null });
    }
    const { db, log } = makeDb(scripted);
    const lines = ["phone,name,email,tags"];
    for (let i = 0; i < rows; i++) {
      lines.push(`+1602555${String(1000 + i)},Person ${i},p${i}@example.com,Member`);
    }
    const summary = await importContactsCsv(BIZ, lines.join("\n"), db);
    expect(summary).toMatchObject({ totalRows: rows, created: rows, updated: 0, skipped: 0 });
    expect(summary.errors).toEqual([]);
    const insert = log[2].calls.find((c) => c.name === "insert");
    expect(insert?.args[0]).toMatchObject({ tags: ["Member"], display_name: "Person 0" });
  });

  it("falls back to the default service client when none is passed", async () => {
    const { db } = makeDb([
      { data: null, error: null },
      { data: null, error: null }
    ]);
    defaultClientSpy.mockReturnValue(db);
    const summary = await importContactsCsv(BIZ, "phone\n+16025550121");
    expect(summary.created).toBe(1);
    expect(defaultClientSpy).toHaveBeenCalledTimes(1);
  });
});

describe("importContactsCsv birthday column", () => {
  it("stores the birthday on create, in any accepted format", async () => {
    const { db, log } = makeDb([
      { data: null, error: null },
      { data: [], error: null },
      { data: null, error: null }
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone,name,email,birthday\n+16025550121,Jane,jane@example.com,3/5/1990",
      db
    );
    expect(summary).toMatchObject({ created: 1, skipped: 0, warnings: [] });
    expect(log[2].calls.find((c) => c.name === "insert")?.args[0]).toMatchObject({
      birthday: "1990-03-05"
    });
  });

  it("stores a placeholder year for a month/day-only birthday on update", async () => {
    const { db, log } = makeDb([
      { data: { id: "existing-1" }, error: null },
      { data: null, error: null }
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone,birthday\n+16025550121,March 5",
      db
    );
    expect(summary).toMatchObject({ updated: 1, warnings: [] });
    expect(log[1].calls.find((c) => c.name === "update")?.args[0]).toMatchObject({
      birthday: "1600-03-05"
    });
  });

  it.each(["birth_date", "birthdate", "dob", "date_of_birth"])(
    "accepts the %s alias header",
    async (header) => {
      const { db, log } = makeDb([
        { data: { id: "existing-1" }, error: null },
        { data: null, error: null }
      ]);
      const summary = await importContactsCsv(
        BIZ,
        `phone,${header}\n+16025550121,1990-03-05`,
        db
      );
      expect(summary.updated).toBe(1);
      expect(log[1].calls.find((c) => c.name === "update")?.args[0]).toMatchObject({
        birthday: "1990-03-05"
      });
    }
  );

  it("applies the row and warns when the birthday does not parse", async () => {
    const { db, log } = makeDb([
      { data: { id: "existing-1" }, error: null },
      { data: null, error: null }
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone,name,birthday\n+16025550121,Jane,02/30/1990",
      db
    );
    expect(summary).toMatchObject({ updated: 1, skipped: 0, errors: [] });
    expect(summary.warnings).toEqual([
      { row: 2, message: 'birthday: "02/30/1990" is not a valid date, so it was not saved.' }
    ]);
    const patch = log[1].calls.find((c) => c.name === "update")?.args[0] as Record<
      string,
      unknown
    >;
    expect(patch).toMatchObject({ display_name: "Jane" });
    expect(patch).not.toHaveProperty("birthday");
  });

  it("warns on a future birthday and still applies the row", async () => {
    const { db } = makeDb([
      { data: null, error: null },
      { data: [], error: null },
      { data: null, error: null }
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone,email,birthday\n+16025550121,jane@example.com,2999-01-01",
      db
    );
    expect(summary).toMatchObject({ created: 1, skipped: 0 });
    expect(summary.warnings).toEqual([
      { row: 2, message: 'birthday: "2999-01-01" is in the future, so it was not saved.' }
    ]);
  });

  it("leaves the birthday alone when the cell is blank", async () => {
    const { db, log } = makeDb([
      { data: { id: "existing-1" }, error: null },
      { data: null, error: null }
    ]);
    const summary = await importContactsCsv(BIZ, "phone,name,birthday\n+16025550121,Jane,", db);
    expect(summary).toMatchObject({ updated: 1, warnings: [] });
    const patch = log[1].calls.find((c) => c.name === "update")?.args[0] as Record<
      string,
      unknown
    >;
    expect(patch).not.toHaveProperty("birthday");
  });

  it("writes the birthday to the established contact on an email-merged row", async () => {
    const { db, log } = makeDb([
      { data: null, error: null },
      {
        data: [{ id: "email-1", customer_e164: "email:arcely@example.com", type: "customer" }],
        error: null
      },
      {
        data: {
          id: "email-1",
          customer_e164: "+17205550118",
          email: "arcely@example.com",
          tags: []
        },
        error: null
      },
      { error: null }
    ]);
    const summary = await importContactsCsv(
      BIZ,
      "phone,name,email,birthday\n+17205550118,Arcely,arcely@example.com,1990-03-05",
      db
    );
    expect(summary).toMatchObject({ updated: 1, merged: 1, warnings: [] });
    const patchCall = log
      .flatMap((entry) => entry.calls)
      .find(
        (c) =>
          c.name === "update" &&
          typeof c.args[0] === "object" &&
          c.args[0] !== null &&
          "birthday" in (c.args[0] as Record<string, unknown>)
      );
    expect(patchCall?.args[0]).toMatchObject({ birthday: "1990-03-05" });
  });

  it("round-trips: an exported birthday re-imports onto the same contact", async () => {
    const exported = await exportContactsCsv(
      BIZ,
      makeDb([{ data: [contactRow()], error: null }]).db
    );
    const { db, log } = makeDb([
      { data: { id: "row-1" }, error: null },
      { data: null, error: null }
    ]);
    const summary = await importContactsCsv(BIZ, exported, db);
    expect(summary).toMatchObject({ updated: 1, skipped: 0, warnings: [] });
    expect(log[1].calls.find((c) => c.name === "update")?.args[0]).toMatchObject({
      birthday: "1990-03-05"
    });
  });
});
