import { describe, expect, it } from "vitest";
import { saveLeadOnFirstSight } from "../supabase/functions/_shared/ai_flows/lead_contact_sight";

const BIZ_A = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";
const BIZ_B = "11111111-1111-1111-1111-111111111111";

type Row = {
  id: string;
  business_id: string;
  customer_e164: string;
  display_name: string | null;
  email: string | null;
  tags: string[];
  type: string;
  name_source: string;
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
          if (!row) return { data: null, error: { message: "missing" } };
          if (state.update.display_name) row.display_name = String(state.update.display_name);
          if (state.update.email) row.email = String(state.update.email);
          return { data: row, error: null };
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
    rpc(name: string, args: { p_business_id?: string; p_email?: string }) {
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
      lead_phone: "+16026951142"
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
});
