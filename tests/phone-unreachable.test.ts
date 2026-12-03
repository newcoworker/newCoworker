import { describe, expect, it } from "vitest";
import {
  flagContactPhoneUnreachable,
  isContactPhoneUnreachable,
  numberNotReachableNotification,
  wrongNumberNotification
} from "../supabase/functions/_shared/phone_unreachable";
import { NUMBER_NOT_REACHABLE_PHRASE } from "../supabase/functions/_shared/voice_outbound";

const BIZ = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";
const PHONE = "+16025550123";

type DbResult = { data: unknown; error: { message: string; code?: string } | null };

function contactsClient(opts: {
  read?: DbResult;
  update?: DbResult;
  insert?: DbResult;
}) {
  const calls: string[] = [];
  let lastPatch: unknown = null;
  let lastInsert: unknown = null;
  const client = {
    from: (table: string) => {
      calls.push(table);
      return {
        select: (cols: string) => {
          calls.push(`select:${cols}`);
          return {
            eq: () => ({
              or: (filter: string) => {
                calls.push(filter);
                return {
                  limit: () => Promise.resolve(opts.read ?? { data: [], error: null })
                };
              }
            })
          };
        },
        update: (patch: unknown) => {
          calls.push("update");
          lastPatch = patch;
          return {
            eq: () => ({
              or: () => ({
                select: () => Promise.resolve(opts.update ?? { data: [], error: null })
              })
            })
          };
        },
        insert: (row: unknown) => {
          calls.push("insert");
          lastInsert = row;
          return Promise.resolve(opts.insert ?? { data: null, error: null });
        }
      };
    }
  };
  return {
    client,
    calls,
    patch: () => lastPatch,
    inserted: () => lastInsert
  };
}

describe("isContactPhoneUnreachable", () => {
  it("does not query a value that is not a dialable number", async () => {
    const { client, calls } = contactsClient({});
    await expect(isContactPhoneUnreachable(client, BIZ, "nope")).resolves.toBe(false);
    expect(calls).toEqual([]);
  });

  it("matches the primary number or an alias, and treats a stamped row as flagged", async () => {
    const { client, calls } = contactsClient({
      read: {
        data: [{ phone_unreachable_at: null }, { phone_unreachable_at: "2026-08-01T00:00:00.000Z" }],
        error: null
      }
    });
    await expect(isContactPhoneUnreachable(client, BIZ, ` ${PHONE} `)).resolves.toBe(true);
    expect(calls).toContain(`customer_e164.eq.${PHONE},alias_e164s.cs.{${PHONE}}`);
  });

  it("is false when no row carries a timestamp", async () => {
    const { client } = contactsClient({
      read: { data: [{ phone_unreachable_at: null }, { nope: 1 }], error: null }
    });
    await expect(isContactPhoneUnreachable(client, BIZ, PHONE)).resolves.toBe(false);
  });

  it("is false when the read returns a non-array", async () => {
    const { client } = contactsClient({ read: { data: { id: "x" }, error: null } });
    await expect(isContactPhoneUnreachable(client, BIZ, PHONE)).resolves.toBe(false);
  });

  it("throws when the lookup fails", async () => {
    const { client } = contactsClient({
      read: { data: null, error: { message: "db down" } }
    });
    await expect(isContactPhoneUnreachable(client, BIZ, PHONE)).rejects.toThrow(
      /phone_unreachable lookup: db down/
    );
  });
});

describe("flagContactPhoneUnreachable", () => {
  it("skips a non-dialable value", async () => {
    const { client, calls } = contactsClient({});
    await expect(flagContactPhoneUnreachable(client, BIZ, "123", "10010")).resolves.toBe("skipped");
    expect(calls).toEqual([]);
  });

  it("updates a matching contact and does not insert", async () => {
    const { client, calls, patch } = contactsClient({
      update: { data: [{ id: "c1" }], error: null }
    });
    await expect(flagContactPhoneUnreachable(client, BIZ, PHONE, "10010")).resolves.toBe("updated");
    expect(calls).not.toContain("insert");
    const written = patch() as { phone_unreachable_reason: string };
    expect(written.phone_unreachable_reason).toBe("10010");
    expect(typeof (patch() as { phone_unreachable_at: string }).phone_unreachable_at).toBe("string");
  });

  it("inserts a customer row when no contact matches, and clips a long reason", async () => {
    const reason = "r".repeat(90);
    const { client, calls, inserted } = contactsClient({
      update: { data: [], error: null },
      insert: { data: null, error: null }
    });
    await expect(flagContactPhoneUnreachable(client, BIZ, PHONE, reason)).resolves.toBe("inserted");
    expect(calls).toContain("insert");
    const row = inserted() as { customer_e164: string; phone_unreachable_reason: string };
    expect(row.customer_e164).toBe(PHONE);
    expect(row.phone_unreachable_reason).toHaveLength(80);
  });

  it("treats a null update payload as no match and inserts", async () => {
    const { client } = contactsClient({
      update: { data: null, error: null },
      insert: { data: null, error: null }
    });
    await expect(flagContactPhoneUnreachable(client, BIZ, PHONE, "10010")).resolves.toBe("inserted");
  });

  it("counts a unique-key race as updated", async () => {
    const { client } = contactsClient({
      update: { data: [], error: null },
      insert: { data: null, error: { message: "duplicate", code: "23505" } }
    });
    await expect(flagContactPhoneUnreachable(client, BIZ, PHONE, "10010")).resolves.toBe("updated");
  });

  it("throws when the update fails", async () => {
    const { client, calls } = contactsClient({
      update: { data: null, error: { message: "nope" } }
    });
    await expect(flagContactPhoneUnreachable(client, BIZ, PHONE, "10010")).rejects.toThrow(
      /flag unreachable phone: nope/
    );
    expect(calls).not.toContain("insert");
  });

  it("throws when the insert fails for a reason other than a race", async () => {
    const { client } = contactsClient({
      update: { data: [], error: null },
      insert: { data: null, error: { message: "denied", code: "42501" } }
    });
    await expect(flagContactPhoneUnreachable(client, BIZ, PHONE, "10010")).rejects.toThrow(
      /flag unreachable phone: denied/
    );
  });
});

describe("wrongNumberNotification", () => {
  it("asks the owner for a correct number and names the contact when known", () => {
    const note = wrongNumberNotification({
      id: "n2",
      businessId: BIZ,
      toE164: PHONE,
      flowId: "flow-1",
      contactName: "Ray Gonzales"
    });
    expect(note.kind).toBe("wrong_number");
    expect(note.delivery_channel).toBe("dashboard");
    expect(note.status).toBe("sent");
    expect(note.summary).toContain("Ray Gonzales");
    expect(note.summary).toContain(PHONE);
    expect(note.summary).toContain("correct number");
    expect(note.payload).toMatchObject({
      to_e164: PHONE,
      flow_id: "flow-1",
      reason: "wrong_number",
      contact_name: "Ray Gonzales"
    });
  });

  it("names the number alone when the contact has no name", () => {
    const note = wrongNumberNotification({
      id: "n3",
      businessId: BIZ,
      toE164: PHONE,
      flowId: "flow-1"
    });
    expect(note.summary).toContain(PHONE);
    expect(note.summary).toContain("correct number");
    expect(note.payload).toMatchObject({ reason: "wrong_number" });
  });
});

describe("numberNotReachableNotification", () => {
  it("uses the owner phrase as the summary", () => {
    expect(
      numberNotReachableNotification({
        id: "n1",
        businessId: BIZ,
        toE164: PHONE,
        flowId: "flow-1"
      })
    ).toEqual({
      id: "n1",
      business_id: BIZ,
      delivery_channel: "dashboard",
      status: "sent",
      kind: "number_not_reachable",
      summary: NUMBER_NOT_REACHABLE_PHRASE,
      payload: {
        summary: NUMBER_NOT_REACHABLE_PHRASE,
        to_e164: PHONE,
        flow_id: "flow-1",
        telnyx_code: "10010"
      }
    });
  });
});
