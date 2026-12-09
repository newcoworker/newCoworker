/**
 * Adding a prospect must skip an email, phone, or contact already
 * unsubscribed on this business's outreach ledger.
 */
import { describe, expect, it } from "vitest";
import { OUTREACH_SCAN_LIMIT, unsubscribedProspectBlocks } from "@/lib/outreach/db";

const BIZ = "11111111-1111-4111-8111-111111111111";

type Filters = Record<string, string>;

function ledger(answer: (filters: Filters, how: "one" | "list") => unknown) {
  return {
    from: () => {
      const filters: Filters = {};
      const api = {
        select: () => api,
        eq: (column: string, value: string) => {
          filters[column] = value;
          return api;
        },
        or: (expr: string) => {
          filters.or = expr;
          return api;
        },
        not: (column: string, _op: string, value: unknown) => {
          filters[`not:${column}`] = String(value);
          return api;
        },
        limit: () => api,
        maybeSingle: () => {
          // An answer may return { __error } to model a read that comes
          // back with an error instead of a row.
          const out = answer(filters, "one") as { __error?: unknown } | null;
          if (out && typeof out === "object" && typeof out.__error === "string") {
            return Promise.resolve({ data: null, error: { message: out.__error } });
          }
          return Promise.resolve({ data: out, error: null });
        },
        then: (resolve: (value: unknown) => unknown) =>
          Promise.resolve({ data: answer(filters, "list"), error: null }).then(resolve)
      };
      return api;
    }
  } as never;
}

describe("unsubscribedProspectBlocks", () => {
  it("blocks an email that already belongs to an unsubscribed row", async () => {
    let calls = 0;
    const db = ledger((filters, how) => {
      calls += 1;
      if (how === "one" && filters.email === "owner@acme.com") return { status: "unsubscribed" };
      return null;
    });
    expect(
      await unsubscribedProspectBlocks(BIZ, { email: " Owner@Acme.com " }, db)
    ).toEqual({ blocked: true, uncertain: false, detail: "this email is already unsubscribed" });
    expect(calls).toBe(1);
  });

  it("does not block an email that is on the ledger in some other status", async () => {
    const db = ledger((filters, how) => {
      if (how === "one") return { status: "sent" };
      if (filters.contact_id) return [];
      return [];
    });
    expect(
      await unsubscribedProspectBlocks(BIZ, { email: "owner@acme.com" }, db)
    ).toEqual({ blocked: false, uncertain: false, detail: null });
  });

  it("blocks a contact id that an unsubscribed row already carries", async () => {
    const db = ledger((filters) => {
      if (filters.contact_id === "contact-1") return [{ id: "p1" }];
      return null;
    });
    expect(
      await unsubscribedProspectBlocks(BIZ, { contactId: " contact-1 " }, db)
    ).toEqual({ blocked: true, uncertain: false, detail: "this contact is already unsubscribed" });
  });

  it("blocks a tag-only do-not-contact contact by contact id", async () => {
    const db = ledger((filters) => {
      if (filters.contact_id) return null; // not on the outreach ledger
      if (filters.id === "contact-1") {
        return { do_not_contact: false, tags: ["Opted out", "Do Not Contact"] };
      }
      return null;
    });
    expect(await unsubscribedProspectBlocks(BIZ, { contactId: " contact-1 " }, db)).toEqual({
      blocked: true,
      uncertain: false,
      detail: "this contact asked not to be contacted"
    });
  });

  it("blocks a tag-only do-not-contact contact by email", async () => {
    const db = ledger((_filters, how) => {
      if (how === "one") return null; // not on the outreach ledger
      return [{ do_not_contact: false, tags: ["Do Not Contact"] }];
    });
    expect(await unsubscribedProspectBlocks(BIZ, { email: "margarita@example.com" }, db)).toEqual({
      blocked: true,
      uncertain: false,
      detail: "this contact asked not to be contacted"
    });
  });

  it("blocks a tag-only do-not-contact contact by phone", async () => {
    const db = ledger((filters) => {
      if (filters["not:phone"] === "null") return []; // no unsubscribed rows
      if (filters.business_id) return [{ do_not_contact: false, tags: ["dnc"] }];
      return null;
    });
    expect(await unsubscribedProspectBlocks(BIZ, { phone: "(602) 555-0100" }, db)).toEqual({
      blocked: true,
      uncertain: false,
      detail: "this contact asked not to be contacted"
    });
  });

  it("fails closed when the email do-not-contact lookup throws", async () => {
    const db = ledger((filters, how) => {
      if (how === "one") return { status: "sent" }; // on the ledger, not unsubscribed
      if (filters.or) throw new Error("dnc down"); // the DNC lookup reads with .or
      return null;
    });
    expect(await unsubscribedProspectBlocks(BIZ, { email: "owner@acme.com" }, db)).toEqual({
      blocked: true,
      uncertain: true,
      detail: "could not confirm this contact is not unsubscribed"
    });
  });

  it("fails closed when the contact do-not-contact read errors", async () => {
    const db = ledger((filters) => {
      if (filters.contact_id) return null; // not on the outreach ledger
      if (filters.id === "contact-1") return { __error: "down" };
      return null;
    });
    expect(await unsubscribedProspectBlocks(BIZ, { contactId: "contact-1" }, db)).toEqual({
      blocked: true,
      uncertain: true,
      detail: "could not confirm this contact is not unsubscribed"
    });
  });

  it("fails closed when the phone do-not-contact lookup throws", async () => {
    const db = ledger((filters) => {
      if (filters["not:phone"] === "null") return []; // no unsubscribed rows
      if (filters.or) throw new Error("dnc down"); // the DNC lookup reads with .or
      return null;
    });
    expect(await unsubscribedProspectBlocks(BIZ, { phone: "+16025550100" }, db)).toEqual({
      blocked: true,
      uncertain: true,
      detail: "could not confirm this contact is not unsubscribed"
    });
  });

  it("allows a phone the dialer cannot coerce to E.164", async () => {
    // Ten digits with a leading zero never coerce, so the phone scan runs
    // (digits alone are enough to scan) but there is no E.164 value for
    // the contact lookup to match.
    const db = ledger((filters) => {
      if (filters["not:phone"] === "null") return []; // no unsubscribed rows
      return null;
    });
    expect(await unsubscribedProspectBlocks(BIZ, { phone: "0000000000" }, db)).toEqual({
      blocked: false,
      uncertain: false,
      detail: null
    });
  });

  it("blocks a phone whether it is stored raw or as E.164", async () => {
    const db = ledger((filters, how) => {
      if (how === "list" && filters["not:phone"] === "null") {
        return [{ phone: "+16025550100" }];
      }
      return null;
    });
    expect(
      await unsubscribedProspectBlocks(BIZ, { phone: "(602) 555-0100" }, db)
    ).toEqual({ blocked: true, uncertain: false, detail: "this phone is already unsubscribed" });
  });

  it("blocks when the phone scan hits the cap without a match", async () => {
    const db = ledger(() => Array.from({ length: OUTREACH_SCAN_LIMIT }, () => ({ phone: "+1999" })));
    expect(await unsubscribedProspectBlocks(BIZ, { phone: "+16025550100" }, db)).toEqual({
      blocked: true,
      uncertain: true,
      detail: "could not confirm this contact is not unsubscribed"
    });
  });

  it("still names a phone match when the page is full", async () => {
    const rows = Array.from({ length: OUTREACH_SCAN_LIMIT }, () => ({ phone: "+1999" }));
    rows[OUTREACH_SCAN_LIMIT - 1] = { phone: "(602) 555-0100" };
    const db = ledger(() => rows);
    expect(await unsubscribedProspectBlocks(BIZ, { phone: "+16025550100" }, db)).toEqual({
      blocked: true,
      uncertain: false,
      detail: "this phone is already unsubscribed"
    });
  });

  it("fails closed when a read errors, and allows an identity with nothing to check", async () => {
    const throwing = {
      from: () => {
        throw new Error("down");
      }
    } as never;
    expect(await unsubscribedProspectBlocks(BIZ, { email: "a@b.com" }, throwing)).toEqual({
      blocked: true,
      uncertain: true,
      detail: "could not confirm this contact is not unsubscribed"
    });

    const errored = {
      from: () => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              eq: () => ({
                limit: () => Promise.resolve({ data: null, error: { message: "down" } })
              }),
              not: () => ({
                limit: () => Promise.resolve({ data: null, error: { message: "down" } })
              })
            })
          })
        })
      })
    } as never;
    expect(await unsubscribedProspectBlocks(BIZ, { contactId: "c1" }, errored)).toEqual({
      blocked: true,
      uncertain: true,
      detail: "could not confirm this contact is not unsubscribed"
    });
    expect(await unsubscribedProspectBlocks(BIZ, { phone: "   " }, errored)).toEqual({
      blocked: false,
      uncertain: false,
      detail: null
    });
    expect(await unsubscribedProspectBlocks(BIZ, { phone: "call me" }, errored)).toEqual({
      blocked: false,
      uncertain: false,
      detail: null
    });

    const phoneError = {
      from: () => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              not: () => ({
                limit: () => Promise.resolve({ data: null, error: { message: "down" } })
              })
            })
          })
        })
      })
    } as never;
    expect(await unsubscribedProspectBlocks(BIZ, { phone: "+16025550100" }, phoneError)).toEqual({
      blocked: true,
      uncertain: true,
      detail: "could not confirm this contact is not unsubscribed"
    });
    const phoneNull = {
      from: () => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              not: () => ({
                limit: () => Promise.resolve({ data: null, error: null })
              })
            }),
            // The DNC lookup after the scan reads with an .or filter.
            or: () => ({
              limit: () => Promise.resolve({ data: null, error: null })
            })
          })
        })
      })
    } as never;
    expect(await unsubscribedProspectBlocks(BIZ, { phone: "+16025550100" }, phoneNull)).toEqual({
      blocked: false,
      uncertain: false,
      detail: null
    });
  });

  it("allows a contact and a phone that are not on the unsubscribed list", async () => {
    const db = ledger((filters, how) => {
      if (how === "one") return { status: "sent" };
      if (filters.contact_id) return [];
      if (filters["not:phone"] === "null") return [{ phone: "+19995550100" }];
      return [];
    });
    expect(
      await unsubscribedProspectBlocks(
        BIZ,
        { email: "owner@acme.com", contactId: "contact-9", phone: "(602) 555-0199" },
        db
      )
    ).toEqual({ blocked: false, uncertain: false, detail: null });

    const odd = ledger((filters) => {
      if (filters.contact_id) return { id: "not-a-list" };
      return [];
    });
    expect(await unsubscribedProspectBlocks(BIZ, { contactId: "contact-9" }, odd)).toEqual({
      blocked: false,
      uncertain: false,
      detail: null
    });
  });

  it("compares phones that are not dialable the same way", async () => {
    const db = ledger(() => [
      { phone: null },
      { phone: "call me" },
      { phone: "0000000000" }
    ]);
    expect(await unsubscribedProspectBlocks(BIZ, { phone: "0000000000" }, db)).toEqual({
      blocked: true,
      uncertain: false,
      detail: "this phone is already unsubscribed"
    });
    const short = ledger(() => [{ phone: "+19995550100" }]);
    expect(await unsubscribedProspectBlocks(BIZ, { phone: "+4412345" }, short)).toEqual({
      blocked: false,
      uncertain: false,
      detail: null
    });
  });
});
