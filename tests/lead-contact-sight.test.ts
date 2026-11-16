import { describe, expect, it } from "vitest";
import {
  applyPastedContactIdentity,
  saveLeadOnFirstSight
} from "../supabase/functions/_shared/ai_flows/lead_contact_sight";

const BIZ_A = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";
const BIZ_B = "11111111-1111-1111-1111-111111111111";

type Row = {
  id: string;
  business_id: string;
  customer_e164: string;
  display_name: string | null;
  email: string | null;
  tags: string[] | null;
  type: string;
  name_source: string | null;
};

function fakeContacts(seed: Row[] = []) {
  const rows = seed.map((row) => ({ ...row }));
  let seq = seed.length;
  const seenBusinessIds: string[] = [];

  function remember(businessId: string | undefined) {
    if (businessId) seenBusinessIds.push(businessId);
  }

  function find(businessId: string | undefined, pred: (row: Row) => boolean): Row | null {
    return rows.find((row) => row.business_id === businessId && pred(row)) ?? null;
  }

  const api = {
    from(table: string) {
      if (table !== "contacts") throw new Error(`unexpected table ${table}`);
      const state: {
        businessId?: string;
        key?: string;
        id?: string;
        insert?: Record<string, unknown>;
        update?: Record<string, unknown>;
      } = {};
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      builder.select = chain;
      builder.limit = chain;
      builder.or = (filter: string) => {
        const match = String(filter).match(/customer_e164\.eq\.(\+\d+)/);
        if (match) state.key = match[1];
        return builder;
      };
      builder.eq = (col: string, val: string) => {
        if (col === "business_id") state.businessId = val;
        if (col === "customer_e164") state.key = val;
        if (col === "id") state.id = val;
        return builder;
      };
      builder.insert = (row: Record<string, unknown>) => {
        state.insert = row;
        return builder;
      };
      builder.update = (patch: Record<string, unknown>) => {
        state.update = patch;
        return builder;
      };
      const finish = () => {
        remember(state.businessId);
        if (state.insert) {
          const businessId = String(state.insert.business_id ?? "");
          const key = String(state.insert.customer_e164 ?? "");
          if (businessId !== state.businessId && state.businessId) {
            return { data: null, error: { message: "business mismatch" } };
          }
          if (rows.some((row) => row.business_id === businessId && row.customer_e164 === key)) {
            return { data: null, error: { code: "23505", message: "duplicate" } };
          }
          const row: Row = {
            id: `new-${++seq}`,
            business_id: businessId,
            customer_e164: key,
            display_name: (state.insert.display_name as string | null) ?? null,
            email: (state.insert.email as string | null) ?? null,
            tags: [],
            type: String(state.insert.type ?? "customer"),
            name_source: String(state.insert.name_source ?? "auto")
          };
          rows.push(row);
          return { data: row, error: null };
        }
        if (state.update) {
          const row = rows.find((item) => item.id === state.id && item.business_id === state.businessId);
          if (row) {
            if (state.update.display_name) row.display_name = String(state.update.display_name);
            if (state.update.email) row.email = String(state.update.email);
            if (state.update.customer_e164) {
              const key = String(state.update.customer_e164);
              const clash = rows.some(
                (item) =>
                  item.id !== row.id &&
                  item.business_id === row.business_id &&
                  item.customer_e164 === key
              );
              if (clash) return { data: null, error: { code: "23505", message: "duplicate" } };
              row.customer_e164 = key;
            }
          }
          return { data: row ?? null, error: null };
        }
        const row = state.id
          ? rows.find((item) => item.id === state.id && item.business_id === state.businessId) ?? null
          : find(state.businessId, (item) => !state.key || item.customer_e164 === state.key);
        return { data: row, error: null };
      };
      builder.maybeSingle = () => Promise.resolve(finish());
      builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve(finish()).then(resolve, reject);
      return builder;
    },
    rpc(
      name: string,
      args: { p_business_id?: string; p_email?: string; p_email_key?: string; p_phone?: string }
    ) {
      if (name === "promote_email_contact_to_phone") {
        remember(args.p_business_id);
        const emailKey = String(args.p_email_key ?? "");
        const phone = String(args.p_phone ?? "");
        const emailRow = rows.find(
          (item) => item.business_id === args.p_business_id && item.customer_e164 === emailKey
        );
        if (!emailRow) {
          return Promise.resolve({
            data: null,
            error: {
              message: `promote_email_contact_to_phone: email-keyed contact ${emailKey} not found`
            }
          });
        }
        const phoneRow = rows.find(
          (item) =>
            item.business_id === args.p_business_id &&
            item.customer_e164 === phone &&
            item.id !== emailRow.id
        );
        if (phoneRow) {
          if (!(phoneRow.email ?? "").trim() && emailRow.email) phoneRow.email = emailRow.email;
          const tags = [...(phoneRow.tags ?? [])];
          for (const tag of emailRow.tags ?? []) {
            if (typeof tag === "string" && tag && !tags.some((have) => have.toLowerCase() === tag.toLowerCase())) {
              tags.push(tag);
            }
          }
          phoneRow.tags = tags;
          const index = rows.indexOf(emailRow);
          if (index >= 0) rows.splice(index, 1);
          return Promise.resolve({ data: phoneRow, error: null });
        }
        emailRow.customer_e164 = phone;
        return Promise.resolve({ data: emailRow, error: null });
      }
      if (name !== "find_contact_by_lower_email") {
        return Promise.resolve({ data: null, error: { message: name } });
      }
      remember(args.p_business_id);
      const email = String(args.p_email ?? "").toLowerCase();
      const row =
        rows.find(
          (item) => item.business_id === args.p_business_id && (item.email ?? "").toLowerCase() === email
        ) ?? null;
      return Promise.resolve({ data: row ? [row] : [], error: null });
    }
  };

  return { api, rows, seenBusinessIds };
}

const notStaff = async () => false;

describe("saveLeadOnFirstSight identity", () => {
  it("waits until there is a real name and a phone or email", async () => {
    const db = fakeContacts();
    const short = await saveLeadOnFirstSight(db.api, {
      businessId: BIZ_A,
      vars: { lead_name: "P", lead_phone: "+19709855973" },
      isStaff: notStaff
    });
    const none = await saveLeadOnFirstSight(db.api, {
      businessId: BIZ_A,
      vars: { lead_name: "none", lead_phone: "+19709855973" },
      isStaff: notStaff
    });
    const nameless = await saveLeadOnFirstSight(db.api, {
      businessId: BIZ_A,
      vars: { lead_name: "Patrick Dobbs" },
      isStaff: notStaff
    });
    expect(short.kind).toBe("waiting");
    expect(none.kind).toBe("waiting");
    expect(nameless.kind).toBe("waiting");
    expect(db.rows).toHaveLength(0);
  });
});

describe("saveLeadOnFirstSight", () => {
  it("files one contact and records the id on the run", async () => {
    const db = fakeContacts();
    const vars: Record<string, unknown> = {
      lead_name: "Patrick Dobbs",
      lead_phone: "+19709855973",
      lead_email: "dobbs.3@hotmail.com"
    };
    const saved = await saveLeadOnFirstSight(db.api, { businessId: BIZ_A, vars, isStaff: notStaff });
    expect(saved.kind).toBe("saved");
    expect(vars.__lead_contact_id).toBe(db.rows[0]?.id);
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0]?.business_id).toBe(BIZ_A);
    const again = await saveLeadOnFirstSight(db.api, { businessId: BIZ_A, vars, isStaff: notStaff });
    expect(again).toMatchObject({ kind: "already", contactId: db.rows[0]?.id });
    expect(db.rows).toHaveLength(1);
  });

  it("keeps two businesses apart and does not overwrite an owner-typed name", async () => {
    const db = fakeContacts([
      {
        id: "manual-1",
        business_id: BIZ_A,
        customer_e164: "+19709855973",
        display_name: "Pat D.",
        email: null,
        tags: ["Keep"],
        type: "customer",
        name_source: "manual"
      }
    ]);
    const vars: Record<string, unknown> = {
      lead_name: "Patrick Dobbs",
      lead_phone: "+19709855973",
      lead_email: "dobbs.3@hotmail.com"
    };
    const saved = await saveLeadOnFirstSight(db.api, { businessId: BIZ_A, vars, isStaff: notStaff });
    expect(saved.kind).toBe("saved");
    expect(db.rows[0]?.display_name).toBe("Pat D.");
    expect(db.rows[0]?.email).toBe("dobbs.3@hotmail.com");
    expect(db.rows[0]?.tags).toEqual(["Keep"]);

    const other: Record<string, unknown> = {
      lead_name: "Patrick Dobbs",
      lead_phone: "+19709855973",
      lead_email: "other@example.com"
    };
    await saveLeadOnFirstSight(db.api, { businessId: BIZ_B, vars: other, isStaff: notStaff });
    expect(db.rows.map((row) => row.business_id).sort()).toEqual([BIZ_A, BIZ_B].sort());
    expect(db.rows.filter((row) => row.business_id === BIZ_A)).toHaveLength(1);
    expect(db.seenBusinessIds.every((id) => id === BIZ_A || id === BIZ_B)).toBe(true);
  });

  it("resolves a duplicate insert to the row that won", async () => {
    const db = fakeContacts();
    const first: Record<string, unknown> = {
      lead_name: "Patrick Dobbs",
      lead_phone: "+19709855973",
      lead_email: "dobbs.3@hotmail.com"
    };
    const second: Record<string, unknown> = { ...first };
    const [a, b] = await Promise.all([
      saveLeadOnFirstSight(db.api, { businessId: BIZ_A, vars: first, isStaff: notStaff }),
      saveLeadOnFirstSight(db.api, { businessId: BIZ_A, vars: second, isStaff: notStaff })
    ]);
    expect(db.rows).toHaveLength(1);
    expect(a).toMatchObject({ kind: "saved", contactId: db.rows[0]?.id });
    expect(b).toMatchObject({ kind: "saved", contactId: db.rows[0]?.id });
  });

  it("skips a staff number and does not send by writing only the contact row", async () => {
    const db = fakeContacts();
    const vars: Record<string, unknown> = {
      lead_name: "Amy Laidlaw",
      lead_phone: "+15555550135"
    };
    const skipped = await saveLeadOnFirstSight(db.api, {
      businessId: BIZ_A,
      vars,
      isStaff: async () => true
    });
    expect(skipped).toEqual({ kind: "skipped", reason: "staff" });
    expect(db.rows).toHaveLength(0);
    const emailOnly: Record<string, unknown> = {
      lead_first_name: "Patrick",
      lead_email: "dobbs.3@hotmail.com"
    };
    const filed = await saveLeadOnFirstSight(db.api, {
      businessId: BIZ_A,
      vars: emailOnly,
      isStaff: notStaff
    });
    expect(filed.kind).toBe("saved");
    expect(db.rows[0]?.customer_e164).toBe("email:dobbs.3@hotmail.com");
  });

  it("files a prospect, an invitee, and a clinic client under their own var names", async () => {
    const prospect = fakeContacts();
    const saved = await saveLeadOnFirstSight(prospect.api, {
      businessId: BIZ_A,
      vars: { prospect_name: "Rio Mesa", prospect_phone: "+14805550100", prospect_email: "rio@example.com" },
      isStaff: notStaff
    });
    expect(saved.kind).toBe("saved");
    expect(prospect.rows[0]?.display_name).toBe("Rio Mesa");
    expect(prospect.rows[0]?.customer_e164).toBe("+14805550100");

    const invitee = fakeContacts();
    await saveLeadOnFirstSight(invitee.api, {
      businessId: BIZ_A,
      vars: { invitee_first_name: "Kav", invitee_phone: "+14805550101", invitee_email: "kav@example.com" },
      isStaff: notStaff
    });
    expect(invitee.rows[0]?.display_name).toBe("Kav");

    const client = fakeContacts();
    await saveLeadOnFirstSight(client.api, {
      businessId: BIZ_A,
      vars: { client_first_name: "Nora", guest_phone: "+14805550102" },
      isStaff: notStaff
    });
    expect(client.rows[0]?.customer_e164).toBe("+14805550102");

    const staffPhone = fakeContacts();
    const skipped = await saveLeadOnFirstSight(staffPhone.api, {
      businessId: BIZ_A,
      vars: { lead_name: "Amy Laidlaw", claimed_agent_phone: "+15555550135" },
      isStaff: notStaff
    });
    expect(skipped.kind).toBe("waiting");
    expect(staffPhone.rows).toHaveLength(0);
  });

  it("resolves two email-only inserts to one row", async () => {
    const db = fakeContacts();
    const first: Record<string, unknown> = {
      lead_name: "Patrick Dobbs",
      lead_email: "dobbs.3@hotmail.com"
    };
    const second: Record<string, unknown> = {
      lead_name: "Patrick Dobbs",
      lead_email: "Dobbs.3@hotmail.com"
    };
    const [a, b] = await Promise.all([
      saveLeadOnFirstSight(db.api, { businessId: BIZ_A, vars: first, isStaff: notStaff }),
      saveLeadOnFirstSight(db.api, { businessId: BIZ_A, vars: second, isStaff: notStaff })
    ]);
    expect(db.rows).toHaveLength(1);
    expect(a).toMatchObject({ kind: "saved", contactId: db.rows[0]?.id });
    expect(b).toMatchObject({ kind: "saved", contactId: db.rows[0]?.id });
    expect(db.rows[0]?.customer_e164).toBe("email:dobbs.3@hotmail.com");
  });

  it("does not rename a contact that belongs to another business", async () => {
    const db = fakeContacts([
      {
        id: "c-other",
        business_id: BIZ_B,
        customer_e164: "+19709855973",
        display_name: "Other Business",
        email: null,
        tags: [],
        type: "customer",
        name_source: "auto"
      }
    ]);
    const result = await applyPastedContactIdentity(db.api, {
      businessId: BIZ_A,
      row: {
        id: "c-other",
        display_name: "Other Business",
        customer_e164: "+19709855973",
        email: null,
        tags: [],
        type: "customer",
        name_source: "auto"
      },
      name: "Patrick Dobbs",
      email: "dobbs.3@hotmail.com"
    });
    expect(result.name).toBe("Other Business");
    expect(db.rows[0]?.display_name).toBe("Other Business");
    expect(db.rows[0]?.email).toBeNull();
  });

  it("waits when the run has no vars object", async () => {
    const db = fakeContacts();
    const waiting = await saveLeadOnFirstSight(db.api, {
      businessId: BIZ_A,
      vars: undefined as unknown as Record<string, unknown>,
      isStaff: notStaff
    });
    expect(waiting.kind).toBe("waiting");
    expect(db.rows).toHaveLength(0);
  });

  it("ignores an undialable phone and an unsafe email, and still files the real one", async () => {
    const byEmail = fakeContacts();
    const filed = await saveLeadOnFirstSight(byEmail.api, {
      businessId: BIZ_A,
      vars: { lead_name: "Patrick Dobbs", lead_phone: "call me", lead_email: "dobbs.3@hotmail.com" },
      isStaff: notStaff
    });
    expect(filed.kind).toBe("saved");
    expect(byEmail.rows[0]?.customer_e164).toBe("email:dobbs.3@hotmail.com");

    const byPhone = fakeContacts();
    const phone = await saveLeadOnFirstSight(byPhone.api, {
      businessId: BIZ_A,
      vars: { lead_name: "Patrick Dobbs", lead_phone: "+19709855973", lead_email: "not an email" },
      isStaff: notStaff
    });
    expect(phone.kind).toBe("saved");
    expect(byPhone.rows[0]?.customer_e164).toBe("+19709855973");
    expect(byPhone.rows[0]?.email).toBeNull();
  });

  it("skips a staff contact, remembers the number, and does not ask again", async () => {
    const db = fakeContacts([
      {
        id: "owner-row",
        business_id: BIZ_A,
        customer_e164: "+15555550135",
        display_name: "Amy Laidlaw",
        email: null,
        tags: null,
        type: "owner",
        name_source: "auto"
      }
    ]);
    const vars: Record<string, unknown> = { lead_name: "Amy Laidlaw", lead_phone: "+15555550135" };
    let staffChecks = 0;
    const isStaff = async () => {
      staffChecks += 1;
      return false;
    };
    const first = await saveLeadOnFirstSight(db.api, { businessId: BIZ_A, vars, isStaff });
    const second = await saveLeadOnFirstSight(db.api, { businessId: BIZ_A, vars, isStaff });
    expect(first).toEqual({ kind: "skipped", reason: "staff" });
    expect(second).toEqual({ kind: "skipped", reason: "staff" });
    expect(staffChecks).toBe(1);
    expect(vars.__lead_contact_staff_phone).toBe("+15555550135");
    expect(db.rows).toHaveLength(1);
  });

  it("skips an employee found by email when the lead has no phone", async () => {
    const db = fakeContacts([
      {
        id: "emp-row",
        business_id: BIZ_A,
        customer_e164: "+15555550135",
        display_name: "Amy Laidlaw",
        email: "amy@example.com",
        tags: [],
        type: "employee",
        name_source: "auto"
      }
    ]);
    const vars: Record<string, unknown> = { lead_name: "Amy Laidlaw", lead_email: "amy@example.com" };
    const skipped = await saveLeadOnFirstSight(db.api, { businessId: BIZ_A, vars, isStaff: notStaff });
    expect(skipped).toEqual({ kind: "skipped", reason: "staff" });
    expect(vars.__lead_contact_staff_phone).toBeUndefined();
  });

  it("replaces an automatic initial with the full name and leaves a set email", async () => {
    const db = fakeContacts([
      {
        id: "abbr",
        business_id: BIZ_A,
        customer_e164: "+19709855973",
        display_name: "P. Dobbs",
        email: "dobbs.3@hotmail.com",
        tags: ["Keep", 1 as unknown as string],
        type: "customer",
        name_source: null
      }
    ]);
    const saved = await saveLeadOnFirstSight(db.api, {
      businessId: BIZ_A,
      vars: { lead_name: "Patrick Dobbs", lead_phone: "+19709855973" },
      isStaff: notStaff
    });
    expect(saved).toMatchObject({ kind: "saved", name: "Patrick Dobbs", email: "dobbs.3@hotmail.com" });
    expect(db.rows[0]?.display_name).toBe("Patrick Dobbs");
    expect(db.rows[0]?.email).toBe("dobbs.3@hotmail.com");
  });

  it("fills a blank automatic name", async () => {
    const db = fakeContacts([
      {
        id: "blank",
        business_id: BIZ_A,
        customer_e164: "+19709855973",
        display_name: null,
        email: null,
        tags: [],
        type: "customer",
        name_source: "auto"
      }
    ]);
    const saved = await saveLeadOnFirstSight(db.api, {
      businessId: BIZ_A,
      vars: { lead_name: "Patrick Dobbs", lead_phone: "+19709855973", lead_email: "dobbs.3@hotmail.com" },
      isStaff: notStaff
    });
    expect(saved).toMatchObject({ kind: "saved", name: "Patrick Dobbs", phone: "+19709855973" });
    expect(db.rows[0]?.display_name).toBe("Patrick Dobbs");
    expect(db.rows[0]?.email).toBe("dobbs.3@hotmail.com");
  });

  it("moves a pre-existing email-keyed contact onto the phone once it is known", async () => {
    const db = fakeContacts([
      {
        id: "email-keyed",
        business_id: BIZ_A,
        customer_e164: "email:dobbs.3@hotmail.com",
        display_name: "Patrick Dobbs",
        email: "dobbs.3@hotmail.com",
        tags: [],
        type: "customer",
        name_source: "auto"
      }
    ]);
    const saved = await saveLeadOnFirstSight(db.api, {
      businessId: BIZ_A,
      vars: { lead_name: "Patrick Dobbs", lead_phone: "+19709855973", lead_email: "dobbs.3@hotmail.com" },
      isStaff: notStaff
    });
    expect(saved).toMatchObject({ kind: "saved", phone: "+19709855973" });
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0]?.customer_e164).toBe("+19709855973");
    expect(db.rows[0]?.email).toBe("dobbs.3@hotmail.com");
  });

  it("fills the phone onto an already filed email-only contact on a later step", async () => {
    const db = fakeContacts();
    const vars: Record<string, unknown> = {
      lead_name: "Patrick Dobbs",
      lead_email: "dobbs.3@hotmail.com"
    };
    const first = await saveLeadOnFirstSight(db.api, { businessId: BIZ_A, vars, isStaff: notStaff });
    expect(first.kind).toBe("saved");
    expect(db.rows[0]?.customer_e164).toBe("email:dobbs.3@hotmail.com");
    vars.lead_phone = "+19709855973";
    const again = await saveLeadOnFirstSight(db.api, { businessId: BIZ_A, vars, isStaff: notStaff });
    expect(again).toMatchObject({ kind: "already", contactId: db.rows[0]?.id });
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0]?.customer_e164).toBe("+19709855973");
  });

  it("never overwrites a dialable phone key, a short code, or another contact's number", async () => {
    const db = fakeContacts([
      {
        id: "phone-keyed",
        business_id: BIZ_A,
        customer_e164: "+16025551234",
        display_name: "Patrick Dobbs",
        email: "dobbs.3@hotmail.com",
        tags: [],
        type: "customer",
        name_source: "auto"
      },
      {
        id: "other-phone",
        business_id: BIZ_A,
        customer_e164: "+19709855973",
        display_name: "Someone Else",
        email: "else@example.com",
        tags: [],
        type: "customer",
        name_source: "auto"
      },
      {
        id: "short-code",
        business_id: BIZ_A,
        customer_e164: "73339",
        display_name: "Short Code Lead",
        email: "short@example.com",
        tags: [],
        type: "customer",
        name_source: "auto"
      }
    ]);
    const phoneVars: Record<string, unknown> = {
      __lead_contact_id: "phone-keyed",
      lead_name: "Patrick Dobbs",
      lead_phone: "+19709855973",
      lead_email: "dobbs.3@hotmail.com"
    };
    const phoneAgain = await saveLeadOnFirstSight(db.api, {
      businessId: BIZ_A,
      vars: phoneVars,
      isStaff: notStaff
    });
    expect(phoneAgain).toMatchObject({ kind: "already", contactId: "phone-keyed" });
    expect(db.rows.find((row) => row.id === "phone-keyed")?.customer_e164).toBe("+16025551234");
    const codeVars: Record<string, unknown> = {
      __lead_contact_id: "short-code",
      lead_name: "Short Code Lead",
      lead_phone: "+19709855973",
      lead_email: "short@example.com"
    };
    const codeAgain = await saveLeadOnFirstSight(db.api, {
      businessId: BIZ_A,
      vars: codeVars,
      isStaff: notStaff
    });
    expect(codeAgain).toMatchObject({ kind: "already", contactId: "short-code" });
    expect(db.rows.find((row) => row.id === "short-code")?.customer_e164).toBe("73339");
  });

  it("merges an email-keyed contact into the contact that already holds the phone", async () => {
    const db = fakeContacts([
      {
        id: "email-keyed",
        business_id: BIZ_A,
        customer_e164: "email:dobbs.3@hotmail.com",
        display_name: "Patrick Dobbs",
        email: "dobbs.3@hotmail.com",
        tags: ["FromEmail"],
        type: "customer",
        name_source: "auto"
      },
      {
        id: "other-phone",
        business_id: BIZ_A,
        customer_e164: "+19709855973",
        display_name: "Someone Else",
        email: "else@example.com",
        tags: ["FromPhone"],
        type: "customer",
        name_source: "auto"
      }
    ]);
    const vars: Record<string, unknown> = {
      __lead_contact_id: "email-keyed",
      lead_name: "Patrick Dobbs",
      lead_phone: "+19709855973",
      lead_email: "dobbs.3@hotmail.com"
    };
    const again = await saveLeadOnFirstSight(db.api, { businessId: BIZ_A, vars, isStaff: notStaff });
    expect(again).toMatchObject({ kind: "already", contactId: "other-phone" });
    expect(vars.__lead_contact_id).toBe("other-phone");
    expect(db.rows.find((row) => row.id === "email-keyed")).toBeUndefined();
    expect(db.rows.find((row) => row.id === "other-phone")).toMatchObject({
      customer_e164: "+19709855973",
      email: "else@example.com",
      tags: ["FromPhone", "FromEmail"]
    });
  });

  it("does not backfill a phone onto a contact from another business", async () => {
    const db = fakeContacts([
      {
        id: "email-keyed-a",
        business_id: BIZ_A,
        customer_e164: "email:dobbs.3@hotmail.com",
        display_name: "Patrick Dobbs",
        email: "dobbs.3@hotmail.com",
        tags: [],
        type: "customer",
        name_source: "auto"
      }
    ]);
    const vars: Record<string, unknown> = {
      __lead_contact_id: "email-keyed-a",
      lead_name: "Patrick Dobbs",
      lead_phone: "+19709855973",
      lead_email: "dobbs.3@hotmail.com"
    };
    const again = await saveLeadOnFirstSight(db.api, { businessId: BIZ_B, vars, isStaff: notStaff });
    expect(again).toMatchObject({ kind: "already", contactId: "email-keyed-a" });
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0]?.customer_e164).toBe("email:dobbs.3@hotmail.com");
  });

  it("does not backfill a staff number onto an already filed contact", async () => {
    const db = fakeContacts([
      {
        id: "email-keyed",
        business_id: BIZ_A,
        customer_e164: "email:dobbs.3@hotmail.com",
        display_name: "Patrick Dobbs",
        email: "dobbs.3@hotmail.com",
        tags: [],
        type: "customer",
        name_source: "auto"
      }
    ]);
    const vars: Record<string, unknown> = {
      __lead_contact_id: "email-keyed",
      lead_name: "Patrick Dobbs",
      lead_phone: "+15555550135",
      lead_email: "dobbs.3@hotmail.com"
    };
    const again = await saveLeadOnFirstSight(db.api, {
      businessId: BIZ_A,
      vars,
      isStaff: async () => true
    });
    expect(again).toMatchObject({ kind: "already", contactId: "email-keyed" });
    expect(db.rows[0]?.customer_e164).toBe("email:dobbs.3@hotmail.com");
    expect(vars.__lead_contact_staff_phone).toBe("+15555550135");
  });
});

function scripted(steps: Array<{ data?: unknown; error?: unknown }>) {
  let i = 0;
  const take = () => Promise.resolve(steps[i++] ?? { data: null, error: { message: "no scripted step" } });
  return {
    from() {
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      for (const name of ["select", "eq", "or", "limit", "insert", "update"]) builder[name] = chain;
      builder.maybeSingle = () => take();
      builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        take().then(resolve, reject);
      return builder;
    },
    rpc() {
      return take();
    }
  };
}

const customer = {
  id: "row-1",
  display_name: "Patrick Dobbs",
  customer_e164: "+19709855973",
  email: "dobbs.3@hotmail.com",
  tags: ["Keep"],
  type: "customer",
  name_source: "auto"
};

describe("saveLeadOnFirstSight failures", () => {
  const vars = { lead_name: "Patrick Dobbs", lead_phone: "+19709855973", lead_email: "dobbs.3@hotmail.com" };

  it("reports a lookup error, including one that is not an Error", async () => {
    const asError = await saveLeadOnFirstSight(scripted([{ data: null, error: new Error("db down") }]), {
      businessId: BIZ_A,
      vars: { ...vars },
      isStaff: notStaff
    });
    expect(asError).toEqual({ kind: "error", message: "db down" });

    const asString = await saveLeadOnFirstSight(scripted([{ data: null, error: "db down" }]), {
      businessId: BIZ_A,
      vars: { ...vars },
      isStaff: notStaff
    });
    expect(asString).toEqual({ kind: "error", message: "db down" });
  });

  it("reports an email-key lookup error and a lowercase-email lookup error", async () => {
    const keyError = await saveLeadOnFirstSight(scripted([{ data: null, error: new Error("key down") }]), {
      businessId: BIZ_A,
      vars: { lead_name: "Patrick Dobbs", lead_email: "dobbs.3@hotmail.com" },
      isStaff: notStaff
    });
    expect(keyError).toEqual({ kind: "error", message: "key down" });

    const rpcError = await saveLeadOnFirstSight(
      scripted([
        { data: null, error: null },
        { data: null, error: new Error("rpc down") }
      ]),
      {
        businessId: BIZ_A,
        vars: { lead_name: "Patrick Dobbs", lead_email: "dobbs.3@hotmail.com" },
        isStaff: notStaff
      }
    );
    expect(rpcError).toEqual({ kind: "error", message: "rpc down" });
  });

  it("accepts a contact row that is not a list and a row that is not an object", async () => {
    const objectRpc = await saveLeadOnFirstSight(
      scripted([
        { data: null, error: null },
        { data: customer, error: null }
      ]),
      {
        businessId: BIZ_A,
        vars: { lead_name: "Patrick Dobbs", lead_email: "dobbs.3@hotmail.com" },
        isStaff: notStaff
      }
    );
    expect(objectRpc).toMatchObject({ kind: "saved", contactId: "row-1" });

    const notObject = await saveLeadOnFirstSight(
      scripted([
        { data: 1, error: null },
        { data: customer, error: null }
      ]),
      {
        businessId: BIZ_A,
        vars: { lead_name: "Patrick Dobbs", lead_phone: "+19709855973" },
        isStaff: notStaff
      }
    );
    expect(notObject).toMatchObject({ kind: "saved", contactId: "row-1", name: "Patrick Dobbs" });
  });

  it("ignores a lookup row with no id and keeps a blank manual name", async () => {
    const blankManual = {
      id: "blank-manual",
      display_name: null,
      customer_e164: null,
      email: "dobbs.3@hotmail.com",
      tags: [],
      type: null,
      name_source: "manual"
    };
    const kept = await saveLeadOnFirstSight(
      scripted([
        { data: null, error: null },
        { data: blankManual, error: null }
      ]),
      {
        businessId: BIZ_A,
        vars: { lead_name: "Patrick Dobbs", lead_email: "dobbs.3@hotmail.com" },
        isStaff: notStaff
      }
    );
    expect(kept).toMatchObject({
      kind: "saved",
      contactId: "blank-manual",
      name: "Patrick Dobbs",
      phone: "",
      email: "dobbs.3@hotmail.com"
    });

    const skippedId = await saveLeadOnFirstSight(
      scripted([
        { data: { display_name: "Nobody" }, error: null },
        { data: customer, error: null }
      ]),
      {
        businessId: BIZ_A,
        vars: { lead_name: "Patrick Dobbs", lead_phone: "+19709855973" },
        isStaff: notStaff
      }
    );
    expect(skippedId).toMatchObject({ kind: "saved", contactId: "row-1" });
  });

  it("says the contact was not saved when the insert returns nothing", async () => {
    const missing = await saveLeadOnFirstSight(
      scripted([
        { data: null, error: null },
        { data: null, error: null }
      ]),
      {
        businessId: BIZ_A,
        vars: { lead_name: "Patrick Dobbs", lead_phone: "+19709855973" },
        isStaff: notStaff
      }
    );
    expect(missing).toEqual({ kind: "error", message: "contact was not saved" });
  });

  it("reports an insert error that is not a duplicate", async () => {
    const failed = await saveLeadOnFirstSight(
      scripted([
        { data: null, error: null },
        { data: null, error: Object.assign(new Error("missing"), { code: "42P01" }) }
      ]),
      {
        businessId: BIZ_A,
        vars: { lead_name: "Patrick Dobbs", lead_phone: "+19709855973" },
        isStaff: notStaff
      }
    );
    expect(failed).toEqual({ kind: "error", message: "missing" });
  });

  it("reports an update error", async () => {
    const failed = await saveLeadOnFirstSight(
      scripted([
        { data: { ...customer, display_name: null, email: null }, error: null },
        { data: null, error: new Error("update failed") }
      ]),
      {
        businessId: BIZ_A,
        vars: { ...vars },
        isStaff: notStaff
      }
    );
    expect(failed).toEqual({ kind: "error", message: "update failed" });
  });

  it("skips a staff row that won the insert race, with or without a phone", async () => {
    const staff = { ...customer, type: "employee", display_name: "Amy Laidlaw" };
    const withPhone = await saveLeadOnFirstSight(
      scripted([
        { data: null, error: null },
        { data: null, error: { code: "23505", message: "duplicate" } },
        { data: staff, error: null }
      ]),
      {
        businessId: BIZ_A,
        vars: { lead_name: "Amy Laidlaw", lead_phone: "+15555550135" },
        isStaff: notStaff
      }
    );
    expect(withPhone).toEqual({ kind: "skipped", reason: "staff" });

    const emailOnlyVars: Record<string, unknown> = {
      lead_name: "Amy Laidlaw",
      lead_email: "amy@example.com"
    };
    const emailOnly = await saveLeadOnFirstSight(
      scripted([
        { data: null, error: null },
        { data: [], error: null },
        { data: null, error: { code: "23505", message: "duplicate" } },
        { data: null, error: null },
        { data: [staff], error: null }
      ]),
      { businessId: BIZ_A, vars: emailOnlyVars, isStaff: notStaff }
    );
    expect(emailOnly).toEqual({ kind: "skipped", reason: "staff" });
    expect(emailOnlyVars.__lead_contact_staff_phone).toBeUndefined();
  });
});

describe("applyPastedContactIdentity", () => {
  it("leaves a manual name and an existing email untouched", async () => {
    let updates = 0;
    const db = {
      from() {
        updates += 1;
        throw new Error("no update");
      }
    };
    const result = await applyPastedContactIdentity(db, {
      businessId: BIZ_A,
      row: {
        id: "manual-1",
        display_name: "Pat D.",
        customer_e164: "+19709855973",
        email: "dobbs.3@hotmail.com",
        tags: ["Keep"],
        type: "customer",
        name_source: "manual"
      },
      name: "Patrick Dobbs",
      email: "other@example.com"
    });
    expect(result).toMatchObject({ contactId: "manual-1", name: "Pat D.", phone: "+19709855973", tags: ["Keep"] });
    expect(updates).toBe(0);
  });

  it("writes a blank name and skips a row with no id", async () => {
    const db = fakeContacts();
    const named = await applyPastedContactIdentity(db.api, {
      businessId: BIZ_A,
      row: {
        id: "blank",
        display_name: null,
        customer_e164: null,
        email: "dobbs.3@hotmail.com",
        tags: null,
        type: "customer",
        name_source: null
      },
      name: "Patrick Dobbs",
      email: ""
    });
    expect(named).toMatchObject({ contactId: "blank", name: "Patrick Dobbs", phone: "", tags: [] });

    const noId = await applyPastedContactIdentity(db.api, {
      businessId: BIZ_A,
      row: {
        display_name: null,
        customer_e164: null,
        email: null,
        tags: [],
        type: "customer",
        name_source: "auto"
      },
      name: "Patrick Dobbs",
      email: "dobbs.3@hotmail.com"
    });
    expect(noId.contactId).toBe("");
    expect(noId.name).toBe("Patrick Dobbs");
  });

  it("upgrades an initial and refuses an unsafe email", async () => {
    const db = fakeContacts([
      {
        id: "abbr",
        business_id: BIZ_A,
        customer_e164: "+19709855973",
        display_name: "P. Dobbs",
        email: "dobbs.3@hotmail.com",
        tags: [],
        type: "customer",
        name_source: "auto"
      }
    ]);
    const result = await applyPastedContactIdentity(db.api, {
      businessId: BIZ_A,
      row: {
        id: "abbr",
        display_name: "P. Dobbs",
        customer_e164: "+19709855973",
        email: "dobbs.3@hotmail.com",
        tags: [],
        type: "customer",
        name_source: "auto"
      },
      name: "Patrick Dobbs",
      email: "not an email"
    });
    expect(result.name).toBe("Patrick Dobbs");
    expect(db.rows[0]?.display_name).toBe("Patrick Dobbs");
    expect(db.rows[0]?.email).toBe("dobbs.3@hotmail.com");
  });

  it("reports a failed name update", async () => {
    await expect(
      applyPastedContactIdentity(scripted([{ error: new Error("update failed") }]), {
        businessId: BIZ_A,
        row: {
          id: "blank",
          display_name: null,
          email: null,
          tags: [],
          type: "customer",
          name_source: "auto"
        },
        name: "Patrick Dobbs",
        email: "dobbs.3@hotmail.com"
      })
    ).rejects.toThrow("update failed");
  });
});

describe("saveLeadOnFirstSight phone backfill coverage", () => {
  const emailKeyedRow = {
    id: "email-keyed",
    business_id: BIZ_A,
    customer_e164: "email:dobbs.3@hotmail.com",
    display_name: "Patrick Dobbs",
    email: "dobbs.3@hotmail.com",
    tags: [],
    type: "customer",
    name_source: "auto"
  };

  it("reports a promote failure from the main flow", async () => {
    const failed = await saveLeadOnFirstSight(
      scripted([
        { data: null, error: null },
        { data: { ...emailKeyedRow, name_source: "manual" }, error: null },
        { data: null, error: Object.assign(new Error("phone fill down"), { code: "42P01" }) }
      ]),
      {
        businessId: BIZ_A,
        vars: {
          lead_name: "Patrick Dobbs",
          lead_phone: "+19709855973",
          lead_email: "dobbs.3@hotmail.com"
        },
        isStaff: notStaff
      }
    );
    expect(failed).toEqual({ kind: "error", message: "phone fill down" });
  });

  it("reports a promote failure that is not an Error object", async () => {
    const failed = await saveLeadOnFirstSight(
      scripted([
        { data: null, error: null },
        { data: { ...emailKeyedRow, name_source: "manual" }, error: null },
        { data: null, error: { message: "rpc down" } }
      ]),
      {
        businessId: BIZ_A,
        vars: {
          lead_name: "Patrick Dobbs",
          lead_phone: "+19709855973",
          lead_email: "dobbs.3@hotmail.com"
        },
        isStaff: notStaff
      }
    );
    expect(failed).toEqual({ kind: "error", message: "rpc down" });
  });

  it("reports an empty promote result", async () => {
    const failed = await saveLeadOnFirstSight(
      scripted([
        { data: null, error: null },
        { data: emailKeyedRow, error: null },
        { data: null, error: null }
      ]),
      {
        businessId: BIZ_A,
        vars: {
          lead_name: "Patrick Dobbs",
          lead_phone: "+19709855973",
          lead_email: "dobbs.3@hotmail.com"
        },
        isStaff: notStaff
      }
    );
    expect(failed).toEqual({
      kind: "error",
      message: "promote_email_contact_to_phone returned no contact"
    });
  });

  it("accepts a promote result returned as a one-element list", async () => {
    const saved = await saveLeadOnFirstSight(
      scripted([
        { data: null, error: null },
        { data: emailKeyedRow, error: null },
        { data: [{ id: "surv", customer_e164: "+19709855973" }], error: null }
      ]),
      {
        businessId: BIZ_A,
        vars: {
          lead_name: "Patrick Dobbs",
          lead_phone: "+19709855973",
          lead_email: "dobbs.3@hotmail.com"
        },
        isStaff: notStaff
      }
    );
    expect(saved).toMatchObject({ kind: "saved", contactId: "surv", phone: "+19709855973" });
  });

  it("uses the dialed phone when the promote row omits customer_e164", async () => {
    const saved = await saveLeadOnFirstSight(
      scripted([
        { data: null, error: null },
        { data: emailKeyedRow, error: null },
        { data: { id: "surv", customer_e164: "  " }, error: null }
      ]),
      {
        businessId: BIZ_A,
        vars: {
          lead_name: "Patrick Dobbs",
          lead_phone: "+19709855973",
          lead_email: "dobbs.3@hotmail.com"
        },
        isStaff: notStaff
      }
    );
    expect(saved).toMatchObject({ kind: "saved", contactId: "surv", phone: "+19709855973" });
  });

  it("uses the dialed phone when the promote row has no customer_e164 field", async () => {
    const saved = await saveLeadOnFirstSight(
      scripted([
        { data: null, error: null },
        { data: emailKeyedRow, error: null },
        { data: { id: "surv" }, error: null }
      ]),
      {
        businessId: BIZ_A,
        vars: {
          lead_name: "Patrick Dobbs",
          lead_phone: "+19709855973",
          lead_email: "dobbs.3@hotmail.com"
        },
        isStaff: notStaff
      }
    );
    expect(saved).toMatchObject({ kind: "saved", contactId: "surv", phone: "+19709855973" });
  });

  it("reports a promote failure that carries no message", async () => {
    const failed = await saveLeadOnFirstSight(
      scripted([
        { data: null, error: null },
        { data: emailKeyedRow, error: null },
        { data: null, error: {} }
      ]),
      {
        businessId: BIZ_A,
        vars: {
          lead_name: "Patrick Dobbs",
          lead_phone: "+19709855973",
          lead_email: "dobbs.3@hotmail.com"
        },
        isStaff: notStaff
      }
    );
    expect(failed).toEqual({
      kind: "error",
      message: "promote_email_contact_to_phone failed"
    });
  });

  it("reports a keyless phone fill error and leaves a taken number alone", async () => {
    const failed = await saveLeadOnFirstSight(
      scripted([
        { data: null, error: null },
        { data: { ...emailKeyedRow, customer_e164: null }, error: null },
        { data: null, error: Object.assign(new Error("phone fill down"), { code: "42P01" }) }
      ]),
      {
        businessId: BIZ_A,
        vars: {
          lead_name: "Patrick Dobbs",
          lead_phone: "+19709855973",
          lead_email: "dobbs.3@hotmail.com"
        },
        isStaff: notStaff
      }
    );
    expect(failed).toEqual({ kind: "error", message: "phone fill down" });

    const db = fakeContacts([
      { ...emailKeyedRow, customer_e164: null as unknown as string },
      {
        id: "other-phone",
        business_id: BIZ_A,
        customer_e164: "+19709855973",
        display_name: "Someone Else",
        email: "else@example.com",
        tags: [],
        type: "customer",
        name_source: "auto"
      }
    ]);
    const vars: Record<string, unknown> = {
      __lead_contact_id: "email-keyed",
      lead_name: "Patrick Dobbs",
      lead_phone: "+19709855973",
      lead_email: "dobbs.3@hotmail.com"
    };
    const again = await saveLeadOnFirstSight(db.api, { businessId: BIZ_A, vars, isStaff: notStaff });
    expect(again).toMatchObject({ kind: "already", contactId: "email-keyed" });
    expect(db.rows.find((row) => row.id === "email-keyed")?.customer_e164).toBeNull();
    expect(db.rows.find((row) => row.id === "other-phone")?.customer_e164).toBe("+19709855973");
  });

  it("keeps a dialable phone key found by email in the main flow", async () => {
    const saved = await saveLeadOnFirstSight(
      scripted([
        { data: null, error: null },
        {
          data: { ...emailKeyedRow, name_source: "manual", customer_e164: "+16025551234" },
          error: null
        }
      ]),
      {
        businessId: BIZ_A,
        vars: {
          lead_name: "Patrick Dobbs",
          lead_phone: "+19709855973",
          lead_email: "dobbs.3@hotmail.com"
        },
        isStaff: notStaff
      }
    );
    expect(saved).toMatchObject({ kind: "saved", contactId: "email-keyed", phone: "+16025551234" });
  });

  it("skips the backfill when the filed contact has no phone yet", async () => {
    const db = fakeContacts([emailKeyedRow]);
    const vars: Record<string, unknown> = {
      __lead_contact_id: "email-keyed",
      lead_name: "Patrick Dobbs",
      lead_email: "dobbs.3@hotmail.com"
    };
    const again = await saveLeadOnFirstSight(db.api, { businessId: BIZ_A, vars, isStaff: notStaff });
    expect(again).toMatchObject({ kind: "already", contactId: "email-keyed" });
    expect(db.rows[0]?.customer_e164).toBe("email:dobbs.3@hotmail.com");
  });

  it("keeps the filed contact when the backfill select errors", async () => {
    const again = await saveLeadOnFirstSight(scripted([{ data: null, error: new Error("select down") }]), {
      businessId: BIZ_A,
      vars: {
        __lead_contact_id: "email-keyed",
        lead_name: "Patrick Dobbs",
        lead_phone: "+19709855973",
        lead_email: "dobbs.3@hotmail.com"
      },
      isStaff: notStaff
    });
    expect(again).toMatchObject({ kind: "already", contactId: "email-keyed" });
  });

  it("skips the backfill when the staff phone var already matches, without asking isStaff", async () => {
    const db = fakeContacts([emailKeyedRow]);
    let staffChecks = 0;
    const vars: Record<string, unknown> = {
      __lead_contact_id: "email-keyed",
      lead_name: "Patrick Dobbs",
      lead_phone: "+19709855973",
      lead_email: "dobbs.3@hotmail.com",
      __lead_contact_staff_phone: "+19709855973"
    };
    const again = await saveLeadOnFirstSight(db.api, {
      businessId: BIZ_A,
      vars,
      isStaff: async () => {
        staffChecks += 1;
        return false;
      }
    });
    expect(again).toMatchObject({ kind: "already", contactId: "email-keyed" });
    expect(db.rows[0]?.customer_e164).toBe("email:dobbs.3@hotmail.com");
    expect(staffChecks).toBe(0);
  });

  it("fills the phone when the staff phone var is not a string", async () => {
    const db = fakeContacts([emailKeyedRow]);
    const vars: Record<string, unknown> = {
      __lead_contact_id: "email-keyed",
      lead_name: "Patrick Dobbs",
      lead_phone: "+19709855973",
      lead_email: "dobbs.3@hotmail.com",
      __lead_contact_staff_phone: 42
    };
    const again = await saveLeadOnFirstSight(db.api, { businessId: BIZ_A, vars, isStaff: notStaff });
    expect(again).toMatchObject({ kind: "already", contactId: "email-keyed" });
    expect(db.rows[0]?.customer_e164).toBe("+19709855973");
  });

  it("keeps the filed contact when the staff lookup throws", async () => {
    const db = fakeContacts([emailKeyedRow]);
    const vars: Record<string, unknown> = {
      __lead_contact_id: "email-keyed",
      lead_name: "Patrick Dobbs",
      lead_phone: "+19709855973",
      lead_email: "dobbs.3@hotmail.com"
    };
    const again = await saveLeadOnFirstSight(db.api, {
      businessId: BIZ_A,
      vars,
      isStaff: async () => {
        throw new Error("staff lookup down");
      }
    });
    expect(again).toMatchObject({ kind: "already", contactId: "email-keyed" });
    expect(db.rows[0]?.customer_e164).toBe("email:dobbs.3@hotmail.com");
    expect(vars.__lead_contact_staff_phone).toBeUndefined();
  });

  it("keeps the filed contact when the backfill select itself throws", async () => {
    const throwing = {
      from() {
        const builder: Record<string, unknown> = {};
        const chain = () => builder;
        builder.select = chain;
        builder.eq = chain;
        builder.maybeSingle = () => Promise.reject(new Error("select exploded"));
        return builder;
      }
    };
    const again = await saveLeadOnFirstSight(throwing, {
      businessId: BIZ_A,
      vars: {
        __lead_contact_id: "email-keyed",
        lead_name: "Patrick Dobbs",
        lead_phone: "+19709855973",
        lead_email: "dobbs.3@hotmail.com"
      },
      isStaff: notStaff
    });
    expect(again).toMatchObject({ kind: "already", contactId: "email-keyed" });
  });

  it("fills the phone onto a filed contact with no stored key", async () => {
    const db = fakeContacts([
      { ...emailKeyedRow, customer_e164: null as unknown as string }
    ]);
    const vars: Record<string, unknown> = {
      __lead_contact_id: "email-keyed",
      lead_name: "Patrick Dobbs",
      lead_phone: "+19709855973",
      lead_email: "dobbs.3@hotmail.com"
    };
    const again = await saveLeadOnFirstSight(db.api, { businessId: BIZ_A, vars, isStaff: notStaff });
    expect(again).toMatchObject({ kind: "already", contactId: "email-keyed" });
    expect(db.rows[0]?.customer_e164).toBe("+19709855973");
  });
});
