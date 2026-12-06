/**
 * A contact tag reading "DNC" blocks outbound sends the same way the
 * contacts.do_not_contact flag does (NCPO brief, Dec 4 2026).
 *
 * Case: Margarita Romero (KYP 056034a7) texted "Stop out" on Nov 26, carries
 * the tags "Opted out" and "Do Not Contact", but the flag is off and there
 * is no sms_opt_outs row, so every outbound gate let her through.
 *
 * Fail-first: tagsHaveDncTag, the tag-aware isContactDoNotContact, and the
 * email variant isContactEmailDoNotContact do not exist yet on main.
 *
 * Follow-up (NCPO brief, Dec 4 2026, snapshot 2026-12-04T2352.json): the
 * tag "Opted out" (and "Opt out" / "Opted-out" spellings, case and
 * whitespace insensitive) blocks sends the same way the DNC tags do.
 * "Contacted" stays allowed.
 */
import { describe, expect, it } from "vitest";
import {
  checkContactDoNotContact,
  checkContactEmailDoNotContact,
  contactDoNotContactMatch,
  isContactDoNotContact,
  isContactEmailDoNotContact,
  tagsHaveDncTag
} from "../supabase/functions/_shared/do_not_contact";

const BIZ = "11111111-1111-4111-8111-111111111111";
const PHONE = "+13025659889";
const EMAIL = "margarita@example.com";

type DbResult = { data: unknown; error: { message: string; code?: string } | null };

/**
 * Minimal query-builder stand-in: records the select columns and the
 * or-filter so the tests can assert the lookup reads tags (phone) and the
 * email ilike plus the email: key row (email), then answers with the
 * scripted rows in order.
 */
function client(results: DbResult[]) {
  const calls: Array<{ select: string; or?: string; limit?: number }> = [];
  let i = 0;
  return {
    calls,
    from() {
      let selectColumns = "";
      let orFilter: string | undefined;
      const b: Record<string, unknown> = {};
      const self = () => b;
      b.select = (columns: string) => {
        selectColumns = columns;
        return b;
      };
      b.eq = self;
      b.ilike = self;
      b.or = (value: string) => {
        orFilter = value;
        return b;
      };
      b.limit = (n: number) => {
        calls.push({ select: selectColumns, or: orFilter, limit: n });
        return b;
      };
      b.then = (resolve: (v: unknown) => unknown) => {
        const result = results[i++] ?? {
          data: null,
          error: { message: "unscripted" }
        };
        return Promise.resolve(result).then(resolve);
      };
      return b;
    }
  };
}

const ok = (data: unknown): DbResult => ({ data, error: null });
const bad = (message: string): DbResult => ({ data: null, error: { message } });

describe("tagsHaveDncTag", () => {
  it("matches the full spelling, the abbreviation, and punctuation variants", () => {
    for (const tag of [
      "Do Not Contact",
      "do not contact",
      "DO NOT CONTACT",
      "Do-Not-Contact",
      "dnc",
      "DNC",
      " DNC ",
      "D.N.C.",
      "dNc",
      "Do Not  Contact"
    ]) {
      expect(tagsHaveDncTag([tag])).toBe(true);
    }
    // A tag list matches when ANY tag matches, and the other tags do not matter.
    expect(tagsHaveDncTag(["Unsubscribed", "Do Not Contact"])).toBe(true);
    expect(tagsHaveDncTag(["VIP", "dnc"])).toBe(true);
  });

  it("matches the Opted out family: every spelling, case and whitespace variant", () => {
    for (const tag of [
      "Opted out",
      "opted out",
      "OPTED OUT",
      "Opt out",
      "opt out",
      "OPT OUT",
      "Opted-out",
      "opted-out",
      "OPTED-OUT",
      "Opt-out",
      "  Opted out  ",
      "Opted  Out",
      "Opt  Out",
      "OptedOut",
      "OptOut"
    ]) {
      expect(tagsHaveDncTag([tag])).toBe(true);
    }
    // "Contacted" stays allowed even next to an opted-out tag.
    expect(tagsHaveDncTag(["Contacted", "Opted out"])).toBe(true);
  });

  it("never matches by substring, and never matches other tags", () => {
    for (const tag of [
      "Contacted",
      "contacted",
      "DNC list",
      "Do Not Contact List",
      "Unsubscribed",
      "Do Not Call",
      "No Contact",
      ""
    ]) {
      expect(tagsHaveDncTag([tag])).toBe(false);
    }
    expect(tagsHaveDncTag(["Contacted"])).toBe(false);
    expect(tagsHaveDncTag([])).toBe(false);
  });

  it("ignores non-string values and non-array input", () => {
    expect(tagsHaveDncTag([123, null, undefined, { tag: "dnc" }])).toBe(false);
    expect(tagsHaveDncTag(null)).toBe(false);
    expect(tagsHaveDncTag(undefined)).toBe(false);
    expect(tagsHaveDncTag("dnc")).toBe(false);
    expect(tagsHaveDncTag(["dnc", 5])).toBe(true);
  });
});

describe("contactDoNotContactMatch", () => {
  it("reports flag first, then tag, then clear", () => {
    expect(contactDoNotContactMatch([{ do_not_contact: true, tags: [] }])).toEqual({
      blocked: true,
      matchedBy: "flag"
    });
    expect(
      contactDoNotContactMatch([{ do_not_contact: false, tags: ["Do Not Contact"] }])
    ).toEqual({ blocked: true, matchedBy: "tag" });
    expect(contactDoNotContactMatch([{ do_not_contact: false, tags: ["Contacted"] }])).toEqual({
      blocked: false,
      matchedBy: null
    });
    expect(contactDoNotContactMatch([])).toEqual({ blocked: false, matchedBy: null });
  });

  it("counts a tag on any matched row, including an alias duplicate", () => {
    expect(
      contactDoNotContactMatch([
        { do_not_contact: false, tags: ["Contacted"] },
        { do_not_contact: false, tags: ["dnc"] }
      ])
    ).toEqual({ blocked: true, matchedBy: "tag" });
  });
});

describe("isContactDoNotContact with tags", () => {
  it("blocks the Margarita case: flag off, tags carry the full spelling", async () => {
    const rows = [{ do_not_contact: false, tags: ["Opted out", "Do Not Contact"] }];
    const db = client([ok(rows)]);
    await expect(isContactDoNotContact(db, BIZ, PHONE)).resolves.toBe(true);
    expect(db.calls[0]?.select).toContain("tags");
    const detail = client([ok(rows)]);
    await expect(checkContactDoNotContact(detail, BIZ, PHONE)).resolves.toEqual({
      blocked: true,
      matchedBy: "tag"
    });
  });

  it("blocks a contact tagged only Opted out: flag off, no DNC tag", async () => {
    const rows = [{ do_not_contact: false, tags: ["Opted out"] }];
    const db = client([ok(rows)]);
    await expect(isContactDoNotContact(db, BIZ, PHONE)).resolves.toBe(true);
    const detail = client([ok(rows)]);
    await expect(checkContactDoNotContact(detail, BIZ, PHONE)).resolves.toEqual({
      blocked: true,
      matchedBy: "tag"
    });
  });

  it("still blocks on the flag alone, and still allows a merely contacted lead", async () => {
    const flagged = client([ok([{ do_not_contact: true, tags: [] }])]);
    await expect(isContactDoNotContact(flagged, BIZ, PHONE)).resolves.toBe(true);
    const flaggedDetail = client([ok([{ do_not_contact: true, tags: [] }])]);
    await expect(checkContactDoNotContact(flaggedDetail, BIZ, PHONE)).resolves.toEqual({
      blocked: true,
      matchedBy: "flag"
    });

    const contacted = client([ok([{ do_not_contact: false, tags: ["Contacted"] }])]);
    await expect(isContactDoNotContact(contacted, BIZ, PHONE)).resolves.toBe(false);
  });

  it("blocks when only the alias duplicate row carries the tag", async () => {
    const rows = [
      { do_not_contact: false, tags: ["Contacted"] },
      { do_not_contact: false, tags: ["DNC"] }
    ];
    const db = client([ok(rows)]);
    await expect(isContactDoNotContact(db, BIZ, PHONE)).resolves.toBe(true);
    const detail = client([ok(rows)]);
    await expect(checkContactDoNotContact(detail, BIZ, PHONE)).resolves.toEqual({
      blocked: true,
      matchedBy: "tag"
    });
  });

  it("still throws on a lookup error so callers fail closed", async () => {
    const db = client([bad("db down")]);
    await expect(isContactDoNotContact(db, BIZ, PHONE)).rejects.toThrow(
      /do_not_contact lookup: db down/
    );
    const detail = client([bad("db down")]);
    await expect(checkContactDoNotContact(detail, BIZ, PHONE)).rejects.toThrow(
      /do_not_contact lookup: db down/
    );
  });
});

describe("isContactEmailDoNotContact", () => {
  it("blocks a tag-only contact matched by email, case-insensitively", async () => {
    const db = client([
      ok([{ do_not_contact: false, tags: ["Do Not Contact"] }])
    ]);
    await expect(isContactEmailDoNotContact(db, BIZ, "  Margarita@Example.com ")).resolves.toBe(
      true
    );
    expect(db.calls[0]?.or).toContain("email.ilike.");
    expect(db.calls[0]?.or).toContain("customer_e164.eq.email:margarita@example.com");
    const detail = client([ok([{ do_not_contact: false, tags: ["Do Not Contact"] }])]);
    await expect(checkContactEmailDoNotContact(detail, BIZ, EMAIL)).resolves.toEqual({
      blocked: true,
      matchedBy: "tag"
    });
  });

  it("blocks a tag-only contact tagged only Opt out, matched by email", async () => {
    const db = client([ok([{ do_not_contact: false, tags: ["Opt out"] }])]);
    await expect(isContactEmailDoNotContact(db, BIZ, EMAIL)).resolves.toBe(true);
    const detail = client([ok([{ do_not_contact: false, tags: ["Opted-out"] }])]);
    await expect(checkContactEmailDoNotContact(detail, BIZ, EMAIL)).resolves.toEqual({
      blocked: true,
      matchedBy: "tag"
    });
  });

  it("blocks on the flag alone and allows an unflagged, untagged address", async () => {
    const flagged = client([ok([{ do_not_contact: true, tags: [] }])]);
    await expect(isContactEmailDoNotContact(flagged, BIZ, EMAIL)).resolves.toBe(true);
    const flaggedDetail = client([ok([{ do_not_contact: true, tags: [] }])]);
    await expect(checkContactEmailDoNotContact(flaggedDetail, BIZ, EMAIL)).resolves.toEqual({
      blocked: true,
      matchedBy: "flag"
    });

    const clear = client([ok([{ do_not_contact: false, tags: ["Contacted"] }])]);
    await expect(isContactEmailDoNotContact(clear, BIZ, EMAIL)).resolves.toBe(false);
  });

  it("matches a row keyed email:<address> with no email-column hit", async () => {
    const db = client([ok([{ do_not_contact: false, tags: ["dnc"] }])]);
    await expect(isContactEmailDoNotContact(db, BIZ, EMAIL)).resolves.toBe(true);
    expect(db.calls[0]?.or).toContain(`customer_e164.eq.email:${EMAIL}`);
  });

  it("fails closed when the address cannot be a contact key, without querying", async () => {
    // A comma, asterisk, or paren is a filter metacharacter, so
    // emailContactKey refuses the address. `*` cannot be escaped at all
    // (PostgREST translates it to `%` before SQL sees it) and `,` `(` `)`
    // would split an .or() filter, so the lookup fails closed: the send is
    // suppressed and no query is issued at all.
    for (const address of [
      "a,b@example.com",
      "a*b@example.com",
      "a(b)@example.com",
      "a)b@example.com"
    ]) {
      const db = client([ok([{ do_not_contact: false, tags: ["Do Not Contact"] }])]);
      await expect(isContactEmailDoNotContact(db, BIZ, address)).resolves.toBe(true);
      expect(db.calls).toHaveLength(0);
      const detail = client([]);
      await expect(checkContactEmailDoNotContact(detail, BIZ, address)).resolves.toEqual({
        blocked: true,
        matchedBy: null
      });
      expect(detail.calls).toHaveLength(0);
    }
  });

  it("never matches a bare string, and never queries for one", async () => {
    const db = client([]);
    await expect(isContactEmailDoNotContact(db, BIZ, "not-an-email")).resolves.toBe(false);
    await expect(isContactEmailDoNotContact(db, BIZ, "   ")).resolves.toBe(false);
    expect(db.calls).toHaveLength(0);
  });

  it("throws on a lookup error so callers fail closed", async () => {
    const db = client([bad("db down")]);
    await expect(isContactEmailDoNotContact(db, BIZ, EMAIL)).rejects.toThrow(
      /do_not_contact email lookup: db down/
    );
  });
});
