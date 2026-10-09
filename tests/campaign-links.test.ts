/**
 * Campaign click links: URL extraction, HTML rewrite, short-link minting,
 * and the /c/<code> redirect (first click stamps clicked_at and tags).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));
vi.mock("@/lib/customer-memory/db", () => ({
  updateCustomerOwnerFields: vi.fn()
}));
vi.mock("@/lib/contacts/edit-events", () => ({
  fireTagChangeEvents: vi.fn()
}));

import { updateCustomerOwnerFields } from "@/lib/customer-memory/db";
import { fireTagChangeEvents } from "@/lib/contacts/edit-events";
import { SITE_URL } from "@/lib/marketing/site-url";
import {
  campaignBodyBlocks,
  resolveCampaignClickRedirect,
  trackCampaignLinks
} from "@/lib/campaigns/links";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CAMPAIGN = "22222222-2222-4222-8222-222222222222";
const BASE = "https://app.test";
const UNSUB = "https://app.test/api/marketing/unsubscribe?bid=1&c=2&t=abc";

const updateTags = vi.mocked(updateCustomerOwnerFields);
const fireTags = vi.mocked(fireTagChangeEvents);

beforeEach(() => {
  vi.clearAllMocks();
  updateTags.mockResolvedValue(undefined);
  fireTags.mockResolvedValue(undefined);
});

describe("extract and rewrite", () => {
  it("keeps http(s) URLs, drops the unsubscribe link and our own redirects, longest first", async () => {
    const text = [
      "See https://ex.com/a and https://ex.com/a/b.",
      `Opt out: ${UNSUB}.`,
      "Already tracked: https://app.test/c/abcdefgh",
      "Again https://ex.com/a",
      "Plain http://insecure.example/x"
    ].join(" ");
    const { db, inserts } = linkDb([{ data: [{ id: "l1" }], error: null }]);
    const tracked = await trackCampaignLinks({
      ...trackInput,
      db,
      text,
      baseUrl: `${BASE}/`
    });
    expect(inserts.map((row) => (row as { original_url: string }).original_url)).toEqual([
      "http://insecure.example/x",
      "https://ex.com/a/b",
      "https://ex.com/a"
    ]);
    expect(tracked.text).toContain(`${BASE}/c/`);
    expect(tracked.text).not.toContain(`${BASE}//c/`);
    expect(tracked.text).toContain(UNSUB);
    expect(tracked.text).toContain("https://app.test/c/abcdefgh");

    const quiet = await trackCampaignLinks({
      ...trackInput,
      text: "no links",
      unsubscribeUrl: null,
      db: { from: () => { throw new Error("no insert"); } } as never
    });
    expect(quiet.text).toBe("no links");
    expect(quiet.replacements.size).toBe(0);
  });

  it("replaces the longer URL first so a prefix cannot eat it", async () => {
    let n = 0;
    const randomBytes = () => {
      const bytes = new Uint8Array(8);
      bytes[0] = n;
      n += 1;
      return bytes;
    };
    const { db } = linkDb([
      { data: [{ id: "long" }], error: null },
      { data: [{ id: "short" }], error: null }
    ]);
    const tracked = await trackCampaignLinks({
      ...trackInput,
      db,
      randomBytes,
      text: "Go https://ex.com/a/b and https://ex.com/a"
    });
    expect(tracked.text).toBe("Go https://app.test/c/aaaaaaaa and https://app.test/c/baaaaaaa");
  });

  it("linkifies a paragraph and escapes the text around the anchor", () => {
    const map = new Map([
      ["https://ex.com/a", "https://app.test/c/shortone"],
      ["https://ex.com/a/b?x=1&y=2", "https://app.test/c/longone1"]
    ]);
    const blocks = campaignBodyBlocks('Go https://ex.com/a/b?x=1&y=2 "now"\n<a>', map);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.kind).toBe("html");
    if (blocks[0]?.kind === "html") {
      expect(blocks[0].html).toContain('href="https://app.test/c/longone1"');
      expect(blocks[0].html).toContain("https://ex.com/a/b?x=1&amp;y=2");
      expect(blocks[0].html).toContain("&quot;now&quot;");
      expect(blocks[0].html).toContain("<br>&lt;a&gt;");
      expect(blocks[0].html).not.toContain("https://app.test/c/shortone");
    }
    const earlier = campaignBodyBlocks(
      "See https://ex.com/a then https://ex.com/a/b?x=1&y=2",
      map
    );
    expect(earlier[0]?.kind).toBe("html");
    if (earlier[0]?.kind === "html") {
      expect(earlier[0].html.indexOf("https://app.test/c/shortone")).toBeLessThan(
        earlier[0].html.indexOf("https://app.test/c/longone1")
      );
    }
    const start = campaignBodyBlocks("https://ex.com/a end", map);
    expect(start[0]?.kind).toBe("html");
    if (start[0]?.kind === "html") {
      expect(start[0].html).toContain(">https://ex.com/a</a> end");
    }
  });

  it("renders html blocks only for paragraphs that contain a tracked URL", () => {
    const map = new Map([["https://ex.com/a", "https://app.test/c/shortone"]]);
    expect(campaignBodyBlocks("", map)).toEqual([]);
    expect(campaignBodyBlocks("\n\nHi", map)).toEqual([{ kind: "text", text: "Hi" }]);
    const blocks = campaignBodyBlocks("Book https://ex.com/a\n\nThanks", map);
    expect(blocks[0]?.kind).toBe("html");
    expect(blocks[1]).toEqual({ kind: "text", text: "Thanks" });
    if (blocks[0]?.kind === "html") {
      expect(blocks[0].html).toContain('href="https://app.test/c/shortone"');
    }
  });
});

type InsertStep = {
  data?: unknown;
  error?: { message: string; code?: string } | null;
  throwValue?: unknown;
};

function linkDb(steps: InsertStep[]) {
  const inserts: unknown[] = [];
  let n = 0;
  const db = {
    from: (table: string) => {
      if (table !== "email_campaign_links") throw new Error(`unexpected ${table}`);
      return {
        insert: (row: unknown) => {
          inserts.push(row);
          const step = steps[Math.min(n, steps.length - 1)];
          n += 1;
          return {
            select: async () => {
              if (step?.throwValue) throw step.throwValue;
              return { data: step?.data ?? null, error: step?.error ?? null };
            }
          };
        }
      };
    }
  };
  return { db: db as never, inserts };
}

const trackInput = {
  baseUrl: BASE,
  businessId: BIZ,
  campaignId: CAMPAIGN,
  recipientId: "r1",
  contactId: "contact-1",
  text: "Book https://book.example/visit today",
  unsubscribeUrl: UNSUB
};

describe("trackCampaignLinks", () => {
  it("mints a code per URL and rewrites the text", async () => {
    const { db, inserts } = linkDb([{ data: [{ id: "l1" }], error: null }]);
    const tracked = await trackCampaignLinks({ ...trackInput, db });
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({
      business_id: BIZ,
      campaign_id: CAMPAIGN,
      recipient_id: "r1",
      contact_id: "contact-1",
      original_url: "https://book.example/visit"
    });
    expect(tracked.text).toMatch(/^Book https:\/\/app\.test\/c\/[a-z2-7]{8} today$/);
    expect(tracked.replacements.get("https://book.example/visit")).toBe(tracked.text.slice(5, -6));
  });

  it("retries a short-code collision and then uses the new code", async () => {
    let n = 0;
    const randomBytes = () => {
      const bytes = new Uint8Array(8);
      bytes[0] = n;
      n += 1;
      return bytes;
    };
    const { db, inserts } = linkDb([
      { data: null, error: { message: "dup", code: "23505" } },
      { data: [{ id: "l2" }], error: null }
    ]);
    const tracked = await trackCampaignLinks({ ...trackInput, db, randomBytes });
    expect(inserts).toHaveLength(2);
    expect((inserts[0] as { short_code: string }).short_code).toBe("aaaaaaaa");
    expect((inserts[1] as { short_code: string }).short_code).toBe("baaaaaaa");
    expect(tracked.text).toContain("https://app.test/c/baaaaaaa");
  });

  it("leaves the URL alone when the link cannot be stored", async () => {
    const blank = await trackCampaignLinks({ ...trackInput, db: linkDb([]).db, baseUrl: "  " });
    expect(blank.text).toBe(trackInput.text);
    expect(blank.replacements.size).toBe(0);

    const denied = await trackCampaignLinks({
      ...trackInput,
      db: linkDb([{ data: null, error: { message: "nope", code: "42501" } }]).db
    });
    expect(denied.text).toBe(trackInput.text);

    const empty = await trackCampaignLinks({
      ...trackInput,
      db: linkDb([{ data: [], error: null }]).db
    });
    expect(empty.replacements.size).toBe(0);

    const notArray = await trackCampaignLinks({
      ...trackInput,
      db: linkDb([{ data: { id: "l1" }, error: null }]).db
    });
    expect(notArray.replacements.size).toBe(0);

    const collisions = await trackCampaignLinks({
      ...trackInput,
      db: linkDb([{ data: null, error: { message: "dup", code: "23505" } }]).db
    });
    expect(collisions.replacements.size).toBe(0);

    const threw = await trackCampaignLinks({
      ...trackInput,
      db: linkDb([{ throwValue: new Error("db down") }]).db
    });
    expect(threw.text).toBe(trackInput.text);

    const threwString = await trackCampaignLinks({
      ...trackInput,
      db: linkDb([{ throwValue: "string down" }]).db
    });
    expect(threwString.text).toBe(trackInput.text);
  });
});

const LINK = {
  original_url: "https://book.example/visit",
  recipient_id: "r1",
  campaign_id: CAMPAIGN,
  contact_id: "contact-1",
  business_id: BIZ
};

function clickDb(opts: {
  link?: unknown;
  linkError?: { message: string } | null;
  linkThrow?: unknown;
  stamp?: { data: unknown; error: { message: string } | null };
  contact?: unknown;
  contactError?: { message: string } | null;
  fromThrow?: unknown;
}) {
  const calls: string[] = [];
  const db = {
    from: (table: string) => {
      calls.push(table);
      if (opts.fromThrow) throw opts.fromThrow;
      const chain: Record<string, unknown> = {};
      const self = () => chain;
      for (const method of ["select", "eq", "is", "update"]) chain[method] = vi.fn(self);
      if (table === "email_campaign_links") {
        chain.maybeSingle = async () => {
          if (opts.linkThrow) throw opts.linkThrow;
          return { data: opts.link === undefined ? LINK : opts.link, error: opts.linkError ?? null };
        };
      }
      if (table === "email_campaign_recipients") {
        (chain as { then: unknown }).then = (resolve: (value: unknown) => unknown) =>
          Promise.resolve(opts.stamp ?? { data: [{ id: "r1" }], error: null }).then(resolve);
      }
      if (table === "contacts") {
        chain.maybeSingle = async () => ({
          data: opts.contact === undefined ? null : opts.contact,
          error: opts.contactError ?? null
        });
      }
      return chain;
    }
  };
  return { db: db as never, calls };
}

const HUMAN = { code: "abcdefgh", method: "GET", userAgent: "Mozilla/5.0", appUrl: BASE };

describe("first click tagging", () => {
  const contact = {
    customer_e164: "+14155550100",
    tags: ["VIP"],
    alias_e164s: ["+14155550999"]
  };

  it("stamps the first click and fires tag_changed with a tag that fits 40 characters", async () => {
    const { db, calls } = clickDb({ contact });
    const result = await resolveCampaignClickRedirect(db, HUMAN);
    expect(result).toEqual({ location: LINK.original_url, status: 302 });
    expect(calls).toContain("email_campaign_recipients");
    const tag = "campaign:22222222:clicked";
    expect(tag.length).toBeLessThanOrEqual(40);
    expect(updateTags).toHaveBeenCalledWith(BIZ, "+14155550100", { tags: ["VIP", tag] }, db);
    expect(fireTags).toHaveBeenCalledWith(BIZ, {
      canonicalE164: "+14155550100",
      aliasE164s: ["+14155550999"],
      previousTags: ["VIP"],
      nextTags: ["VIP", tag]
    });
  });

  it("does not tag a repeat click, a missing contact, an existing tag, or a full tag list", async () => {
    const repeat = await resolveCampaignClickRedirect(
      clickDb({ stamp: { data: [], error: null } }).db,
      HUMAN
    );
    const nullStamp = await resolveCampaignClickRedirect(
      clickDb({ stamp: { data: null, error: null } }).db,
      HUMAN
    );
    expect(repeat.status).toBe(302);
    expect(nullStamp.status).toBe(302);
    expect(updateTags).not.toHaveBeenCalled();

    await resolveCampaignClickRedirect(clickDb({ contact: null }).db, HUMAN);
    expect(updateTags).not.toHaveBeenCalled();

    await resolveCampaignClickRedirect(
      clickDb({
        contact: {
          customer_e164: "email:jane@x.test",
          tags: [" campaign:22222222:clicked "],
          alias_e164s: null
        }
      }).db,
      HUMAN
    );
    expect(updateTags).not.toHaveBeenCalled();

    await resolveCampaignClickRedirect(
      clickDb({
        contact: {
          customer_e164: "+14155550100",
          tags: Array.from({ length: 25 }, (_, i) => `t${i}`),
          alias_e164s: []
        }
      }).db,
      HUMAN
    );
    expect(updateTags).not.toHaveBeenCalled();
  });

  it("treats a null tag list as empty and still adds the click tag", async () => {
    const { db } = clickDb({
      contact: { customer_e164: "+14155550100", tags: null, alias_e164s: null }
    });
    await resolveCampaignClickRedirect(db, HUMAN);
    expect(updateTags).toHaveBeenCalledWith(
      BIZ,
      "+14155550100",
      { tags: ["campaign:22222222:clicked"] },
      db
    );
    expect(fireTags).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ aliasE164s: [], previousTags: [] })
    );
  });

  it("still redirects when the stamp or the contact read fails", async () => {
    const stampFail = await resolveCampaignClickRedirect(
      clickDb({ stamp: { data: null, error: { message: "stamp" } } }).db,
      HUMAN
    );
    expect(stampFail).toEqual({ location: LINK.original_url, status: 302 });
    const contactFail = await resolveCampaignClickRedirect(
      clickDb({ contactError: { message: "contact" } }).db,
      HUMAN
    );
    expect(contactFail).toEqual({ location: LINK.original_url, status: 302 });
    expect(updateTags).not.toHaveBeenCalled();
  });
});

describe("resolveCampaignClickRedirect", () => {
  it("sends unknown codes and unsafe destinations home", async () => {
    const bad = await resolveCampaignClickRedirect(clickDb({}).db, {
      code: "nope",
      method: "GET",
      userAgent: "Mozilla/5.0",
      appUrl: BASE
    });
    expect(bad).toEqual({ location: BASE, status: 303 });

    const emptyHome = await resolveCampaignClickRedirect(clickDb({}).db, {
      code: "short",
      method: "GET",
      userAgent: "Mozilla/5.0",
      appUrl: "  "
    });
    expect(emptyHome).toEqual({ location: SITE_URL, status: 303 });

    const missing = await resolveCampaignClickRedirect(clickDb({ link: null }).db, {
      code: "abcdefgh",
      method: "GET",
      userAgent: "Mozilla/5.0",
      appUrl: BASE
    });
    expect(missing.status).toBe(303);

    const lookupError = await resolveCampaignClickRedirect(
      clickDb({ linkError: { message: "down" } }).db,
      { code: "abcdefgh", method: "GET", userAgent: "Mozilla/5.0", appUrl: BASE }
    );
    expect(lookupError.status).toBe(303);

    const lookupThrow = await resolveCampaignClickRedirect(clickDb({ fromThrow: new Error("down") }).db, {
      code: "abcdefgh",
      method: "GET",
      userAgent: "Mozilla/5.0",
      appUrl: BASE
    });
    expect(lookupThrow.status).toBe(303);

    const unsafe = await resolveCampaignClickRedirect(
      clickDb({ link: { ...LINK, original_url: "javascript:alert(1)" } }).db,
      { code: "abcdefgh", method: "GET", userAgent: "Mozilla/5.0", appUrl: BASE }
    );
    expect(unsafe).toEqual({ location: BASE, status: 303 });
  });

  it("redirects scanners and HEAD without counting, and still redirects when the write fails", async () => {
    const head = clickDb({ stamp: { data: null, error: { message: "should not run" } } });
    const headResult = await resolveCampaignClickRedirect(head.db, {
      code: "abcdefgh",
      method: "HEAD",
      userAgent: "Mozilla/5.0",
      appUrl: BASE
    });
    expect(headResult).toEqual({ location: LINK.original_url, status: 302 });
    expect(head.calls).not.toContain("email_campaign_recipients");

    const botDb = clickDb({ stamp: { data: null, error: { message: "should not run" } } });
    const bot = await resolveCampaignClickRedirect(botDb.db, {
      code: "abcdefgh",
      method: "GET",
      userAgent: "WhatsApp/2.1",
      appUrl: BASE
    });
    expect(bot).toEqual({ location: LINK.original_url, status: 302 });
    expect(botDb.calls).not.toContain("email_campaign_recipients");

    const noUaDb = clickDb({ stamp: { data: null, error: { message: "should not run" } } });
    const noUa = await resolveCampaignClickRedirect(noUaDb.db, {
      code: "abcdefgh",
      method: "GET",
      userAgent: null,
      appUrl: BASE
    });
    expect(noUa.status).toBe(302);
    expect(noUaDb.calls).not.toContain("email_campaign_recipients");

    const failed = await resolveCampaignClickRedirect(
      clickDb({ stamp: { data: null, error: { message: "stamp" } } }).db,
      { code: "abcdefgh", method: "GET", userAgent: "Mozilla/5.0", appUrl: BASE }
    );
    expect(failed).toEqual({ location: LINK.original_url, status: 302 });

    updateTags.mockRejectedValueOnce("string down");
    const stringFail = await resolveCampaignClickRedirect(clickDb({ contact: {
      customer_e164: "+14155550100",
      tags: [],
      alias_e164s: []
    } }).db, {
      code: "abcdefgh",
      method: "GET",
      userAgent: "Mozilla/5.0",
      appUrl: BASE
    });
    expect(stringFail).toEqual({ location: LINK.original_url, status: 302 });
  });

  it("counts a human GET", async () => {
    const { db } = clickDb({
      contact: { customer_e164: "+14155550100", tags: [], alias_e164s: [] }
    });
    const result = await resolveCampaignClickRedirect(db, {
      code: "abcdefgh",
      method: "GET",
      userAgent: "Mozilla/5.0",
      appUrl: BASE
    });
    expect(result).toEqual({ location: "https://book.example/visit", status: 302 });
    expect(updateTags).toHaveBeenCalled();
  });
});
