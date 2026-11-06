import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SHORT_CODE_LENGTH,
  DEFAULT_SMS_SHORTENING_SETTINGS,
  deleteShortLinks,
  ensureUrlScheme,
  extractShortenableUrls,
  generateShortCode,
  isNeverShortenUrl,
  isOwnHostUrl,
  linkSmsLinksToOutboundLog,
  normalizeNeverShortenDomain,
  normalizeNeverShortenDomains,
  resolveSmsShorteningSettings,
  shortLinkUrl,
  shortenSmsBodyUrls,
  type RandomBytes,
  type ShortLinkSupabase,
  type SmsShorteningSettingsReader
} from "../supabase/functions/_shared/sms_short_links";

const BASE = "https://www.newcoworker.com";

/** Deterministic byte source: sequential values starting at `start`. */
function bytes(start: number): RandomBytes {
  let n = start;
  return (length: number) => {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) {
      out[i] = n;
      n += 1;
    }
    return out;
  };
}

type InsertOutcome = { error: { message: string; code?: string } | null };

function stubDb(outcomes: InsertOutcome[], deleteOutcome: InsertOutcome = { error: null }) {
  const inserts: Array<Record<string, unknown>> = [];
  const updates: Array<{ codes: string[]; row: Record<string, unknown> }> = [];
  const deletes: Array<{ column: string; values: string[] }> = [];
  let call = 0;
  const db: ShortLinkSupabase = {
    from: (table: string) => ({
      insert: (row: Record<string, unknown>) => {
        expect(table).toBe("sms_links");
        inserts.push(row);
        const outcome = outcomes[Math.min(call, outcomes.length - 1)];
        call += 1;
        return Promise.resolve(outcome);
      },
      update: (row: Record<string, unknown>) => ({
        in: (column: string, values: string[]) => {
          expect(table).toBe("sms_links");
          expect(column).toBe("short_code");
          updates.push({ codes: values, row });
          return Promise.resolve({ error: null });
        }
      }),
      delete: () => ({
        in: (column: string, values: string[]) => {
          expect(table).toBe("sms_links");
          deletes.push({ column, values });
          return Promise.resolve(deleteOutcome);
        }
      })
    })
  };
  return { db, inserts, updates, deletes };
}

const ok: InsertOutcome = { error: null };
const collision: InsertOutcome = { error: { message: "duplicate key", code: "23505" } };
const hardError: InsertOutcome = { error: { message: "permission denied", code: "42501" } };

afterEach(() => {
  vi.restoreAllMocks();
});

describe("generateShortCode", () => {
  it("produces 8 lowercase alphanumerics from the default crypto source", () => {
    const code = generateShortCode();
    expect(code).toHaveLength(SHORT_CODE_LENGTH);
    expect(code).toMatch(/^[a-z0-9]{8}$/);
  });

  it("is deterministic for an injected byte source (mask wraps large bytes)", () => {
    // 0..7 → first 8 alphabet chars; bytes ≥ 32 wrap via the power-of-two mask.
    expect(generateShortCode(bytes(0))).toBe("abcdefgh");
    expect(generateShortCode(bytes(250))).toBe(generateShortCode(bytes(250)));
  });
});

describe("shortLinkUrl", () => {
  it("joins base and code, trimming trailing slashes", () => {
    expect(shortLinkUrl(`${BASE}/`, "abc12345")).toBe(`${BASE}/s/abc12345`);
    expect(shortLinkUrl(BASE, "abc12345")).toBe(`${BASE}/s/abc12345`);
  });
});

describe("extractShortenableUrls", () => {
  const longUrl = "https://calendly.com/d/abc-def/30-minute-meeting?month=2026-08&utm_source=sms";

  it("finds long http(s) URLs and strips trailing sentence punctuation", () => {
    expect(extractShortenableUrls(`Book here: ${longUrl}.`, BASE)).toEqual([longUrl]);
    expect(extractShortenableUrls(`(${longUrl})`, BASE)).toEqual([longUrl]);
  });

  it("keeps a balanced closing paren that belongs to the URL", () => {
    const wiki = "https://en.wikipedia.org/wiki/Phoenix,_Arizona_(disambiguation_page)";
    expect(extractShortenableUrls(`see ${wiki} for info`, BASE)).toEqual([wiki]);
    // Wrapping parens around a paren-carrying URL: only the wrapper falls.
    expect(extractShortenableUrls(`(see ${wiki})`, BASE)).toEqual([wiki]);
    // Punctuation AFTER the balanced paren still falls: "...(bar))." → "(bar)".
    expect(extractShortenableUrls(`Really (${wiki}).`, BASE)).toEqual([wiki]);
  });

  it("skips URLs short enough that shortening would not shrink them", () => {
    expect(extractShortenableUrls("see https://x.co/a for info", BASE)).toEqual([]);
  });

  it("skips our own short links so they are never re-shortened", () => {
    const ours = `${BASE}/s/abc12345`;
    // Padded with a query string so it clears the length floor on its own.
    const oursLong = `${ours}?utm_source=sms&utm_medium=text&utm_campaign=x`;
    expect(extractShortenableUrls(`tap ${oursLong} now`, BASE)).toEqual([]);
  });

  it("dedupes repeats and returns longest-first for safe prefix replacement", () => {
    const shorter = "https://example.com/landing-page-for-the-offer";
    const longer = `${shorter}/with/a/much/deeper/path?ref=sms`;
    const urls = extractShortenableUrls(`${shorter} then ${longer} then ${shorter}`, BASE);
    expect(urls).toEqual([longer, shorter]);
  });

  it("returns [] when there are no URLs at all", () => {
    expect(extractShortenableUrls("plain text, no links", BASE)).toEqual([]);
  });

  const bareUrl = "calendly.com/james-kyp-ads/my-free-scale-plan";

  it("finds bare-domain URLs typed without a scheme", () => {
    expect(extractShortenableUrls(`grab a time here: ${bareUrl}`, BASE)).toEqual([bareUrl]);
    // Trailing sentence punctuation falls the same way as for scheme'd URLs.
    expect(extractShortenableUrls(`Book now: ${bareUrl}.`, BASE)).toEqual([bareUrl]);
    // Case-insensitive on the domain.
    expect(
      extractShortenableUrls("go Calendly.com/james-kyp-ads/my-free-scale-plan now", BASE)
    ).toEqual(["Calendly.com/james-kyp-ads/my-free-scale-plan"]);
  });

  it("does not treat an email's domain as a bare URL", () => {
    expect(extractShortenableUrls(`write john@${bareUrl} today`, BASE)).toEqual([]);
  });

  it("ignores dotted tokens that are not bare URLs", () => {
    // No path ⇒ not a match (also below the length floor by construction).
    expect(extractShortenableUrls("visit example.com for info", BASE)).toEqual([]);
    // Numeric final label (version-like) ⇒ not a match.
    expect(
      extractShortenableUrls("upgraded to 1.2.3/with-a-long-changelog-entry-attached", BASE)
    ).toEqual([]);
    // Mid-path dotted segment of a larger token ⇒ not a match.
    expect(extractShortenableUrls(`see docs/${bareUrl} in the repo`, BASE)).toEqual([]);
    // Malformed scheme ("https:" without "//") ⇒ the host segment must NOT
    // be swapped out from under the stray prefix.
    expect(extractShortenableUrls(`go https:${bareUrl} now`, BASE)).toEqual([]);
  });

  it("skips our own short links even when typed without the scheme or www", () => {
    const query = "?utm_source=sms&utm_medium=text&utm_campaign=x";
    for (const ours of [
      `www.newcoworker.com/s/abc12345${query}`,
      `newcoworker.com/s/abc12345${query}`,
      `https://newcoworker.com/s/abc12345${query}`,
      `HTTPS://WWW.NEWCOWORKER.COM/s/abc12345${query}`
    ]) {
      expect(extractShortenableUrls(`tap ${ours} now`, BASE)).toEqual([]);
    }
  });
});

describe("ensureUrlScheme", () => {
  it("prefixes https:// on bare URLs and leaves scheme'd ones alone", () => {
    expect(ensureUrlScheme("calendly.com/a/b")).toBe("https://calendly.com/a/b");
    expect(ensureUrlScheme("https://calendly.com/a/b")).toBe("https://calendly.com/a/b");
    expect(ensureUrlScheme("HTTP://calendly.com/a/b")).toBe("HTTP://calendly.com/a/b");
  });
});

describe("shortenSmsBodyUrls", () => {
  const longUrl = "https://calendly.com/d/abc-def/30-minute-meeting?month=2026-08&utm_source=sms";
  // NOTE: `bytes(0)` is stateful (sequential counter), so every test mints its
  // own instance to keep codes deterministic per test.
  const staticOpts = {
    businessId: "biz-1",
    source: "ai_flow",
    baseUrl: BASE
  };

  it("no-ops when the base URL is missing or not http(s)", async () => {
    const { db, inserts } = stubDb([ok]);
    for (const baseUrl of [null, undefined, "", "   ", "ftp://x.com"]) {
      const res = await shortenSmsBodyUrls(db, {
        ...staticOpts, randomBytes: bytes(0),
        baseUrl,
        text: `go ${longUrl}`
      });
      expect(res).toEqual({ text: `go ${longUrl}`, links: [] });
    }
    expect(inserts).toHaveLength(0);
  });

  it("replaces a long URL with a tracked short link and persists attribution", async () => {
    const { db, inserts } = stubDb([ok]);
    const res = await shortenSmsBodyUrls(db, {
      ...staticOpts, randomBytes: bytes(0),
      text: `Book here: ${longUrl}.`,
      toE164: "+16025550147",
      flowId: "flow-1",
      runId: "run-1"
    });
    expect(res.links).toEqual([{ shortCode: "abcdefgh", originalUrl: longUrl }]);
    expect(res.text).toBe(`Book here: ${BASE}/s/abcdefgh.`);
    expect(inserts).toEqual([
      {
        business_id: "biz-1",
        short_code: "abcdefgh",
        original_url: longUrl,
        to_e164: "+16025550147",
        source: "ai_flow",
        flow_id: "flow-1",
        run_id: "run-1",
        tracked: true
      }
    ]);
  });

  it("marks an owner notification's link untracked so its click is never counted", async () => {
    const { db, inserts } = stubDb([ok]);
    const res = await shortenSmsBodyUrls(db, {
      ...staticOpts,
      randomBytes: bytes(0),
      text: `Sales email in the team inbox: ${longUrl}.`,
      source: "owner_notify",
      toE164: "+16025550147",
      tracked: false
    });
    // Still shortened: the point is a text that fits, not a click that counts.
    expect(res.text).toBe(`Sales email in the team inbox: ${BASE}/s/abcdefgh.`);
    expect(inserts[0]).toMatchObject({ source: "owner_notify", tracked: false });
  });

  it("leaves a third-party portal link full on owner alerts but still shortens our own links", async () => {
    const { db, inserts } = stubDb([ok]);
    const portal = "https://agents.listwithclever.com/agent/dashboard/leads?filter=needs-action";
    const dashboard = `${BASE}/dashboard/flows/abc123/runs`;
    const res = await shortenSmsBodyUrls(db, {
      ...staticOpts,
      randomBytes: bytes(0),
      text: `Clever portal: ${portal} Dashboard: ${dashboard}`,
      source: "owner_notify",
      tracked: false,
      shortenExternalUrls: false
    });
    // The portal link stays readable so iMessage unfurls the real destination;
    // only the newcoworker.com link shrinks.
    expect(res.text).toBe(`Clever portal: ${portal} Dashboard: ${BASE}/s/abcdefgh`);
    expect(res.links).toEqual([{ shortCode: "abcdefgh", originalUrl: dashboard }]);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({ original_url: dashboard });
  });

  it("leaves a bare-domain portal link full on owner alerts", async () => {
    const { db, inserts } = stubDb([ok]);
    const bare = "agents.listwithclever.com/agent/dashboard/leads";
    const res = await shortenSmsBodyUrls(db, {
      ...staticOpts,
      randomBytes: bytes(0),
      text: `See ${bare}`,
      source: "owner_notify",
      tracked: false,
      shortenExternalUrls: false
    });
    expect(res).toEqual({ text: `See ${bare}`, links: [] });
    expect(inserts).toHaveLength(0);
  });

  it("still shortens third-party links by default and when the flag is true", async () => {
    const portal = "https://agents.listwithclever.com/agent/dashboard/leads";
    for (const shortenExternalUrls of [undefined, true]) {
      const { db, inserts } = stubDb([ok]);
      const res = await shortenSmsBodyUrls(db, {
        ...staticOpts,
        randomBytes: bytes(0),
        text: `See ${portal}`,
        source: "owner_notify",
        tracked: false,
        ...(shortenExternalUrls === undefined ? {} : { shortenExternalUrls })
      });
      expect(res.text).toBe(`See ${BASE}/s/abcdefgh`);
      expect(inserts).toHaveLength(1);
    }
  });

  it("shortens a bare-domain URL and stores it scheme-prefixed for the redirect", async () => {
    const bare = "calendly.com/james-kyp-ads/my-free-scale-plan";
    const { db, inserts } = stubDb([ok]);
    const res = await shortenSmsBodyUrls(db, {
      ...staticOpts, randomBytes: bytes(0),
      text: `You can grab a time here: ${bare}`
    });
    expect(res.text).toBe(`You can grab a time here: ${BASE}/s/abcdefgh`);
    expect(res.links).toEqual([{ shortCode: "abcdefgh", originalUrl: bare }]);
    expect(inserts[0]).toMatchObject({ original_url: `https://${bare}` });
  });

  it("defaults recipient/flow/run attribution to null when omitted", async () => {
    const { db, inserts } = stubDb([ok]);
    await shortenSmsBodyUrls(db, { ...staticOpts, randomBytes: bytes(0), text: longUrl });
    expect(inserts[0]).toMatchObject({ to_e164: null, flow_id: null, run_id: null });
  });

  it("replaces every occurrence of a repeated URL with one shared code", async () => {
    const { db, inserts } = stubDb([ok]);
    const res = await shortenSmsBodyUrls(db, {
      ...staticOpts, randomBytes: bytes(0),
      text: `${longUrl} and again ${longUrl}`
    });
    expect(inserts).toHaveLength(1);
    expect(res.text).toBe(`${BASE}/s/abcdefgh and again ${BASE}/s/abcdefgh`);
  });

  it("replaces prefix-overlapping URLs without corrupting the longer one", async () => {
    const { db } = stubDb([ok]);
    const shorter = "https://example.com/landing-page-for-the-offer";
    const longer = `${shorter}/with/a/much/deeper/path?ref=sms`;
    const res = await shortenSmsBodyUrls(db, {
      ...staticOpts, randomBytes: bytes(0),
      text: `${shorter} vs ${longer}`
    });
    // Longest-first: bytes(0) mints "abcdefgh" for the longer URL, then the
    // next sequential window for the shorter.
    expect(res.links).toHaveLength(2);
    expect(res.links[0].originalUrl).toBe(longer);
    expect(res.text).toContain(`${BASE}/s/abcdefgh`);
    expect(res.text).not.toContain("landing-page-for-the-offer");
  });

  it("leaves the URL untouched on a non-collision insert error", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { db } = stubDb([hardError]);
    const res = await shortenSmsBodyUrls(db, { ...staticOpts, randomBytes: bytes(0), text: `go ${longUrl}` });
    expect(res).toEqual({ text: `go ${longUrl}`, links: [] });
    expect(warn).toHaveBeenCalledWith(
      "sms_short_links: insert failed, leaving URL unshortened",
      "permission denied"
    );
  });

  it("retries a fresh code on unique collision and succeeds", async () => {
    const { db, inserts } = stubDb([collision, ok]);
    const res = await shortenSmsBodyUrls(db, { ...staticOpts, randomBytes: bytes(0), text: longUrl });
    expect(inserts).toHaveLength(2);
    expect(inserts[0].short_code).not.toBe(inserts[1].short_code);
    expect(res.links).toHaveLength(1);
    expect(res.links[0].shortCode).toBe(inserts[1].short_code);
  });

  it("gives up after exhausting collision retries", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { db, inserts } = stubDb([collision, collision, collision]);
    const res = await shortenSmsBodyUrls(db, { ...staticOpts, randomBytes: bytes(0), text: longUrl });
    expect(inserts).toHaveLength(3);
    expect(res).toEqual({ text: longUrl, links: [] });
    expect(warn).toHaveBeenCalledWith(
      "sms_short_links: exhausted code attempts, leaving URL unshortened"
    );
  });

  it("leaves the URL untouched when the insert throws (Error and non-Error)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const thrown of [new Error("network down"), "string failure"]) {
      const db: ShortLinkSupabase = {
        from: () => ({
          insert: () => Promise.reject(thrown),
          update: () => ({ in: () => Promise.resolve({ error: null }) }),
          delete: () => ({ in: () => Promise.resolve({ error: null }) })
        })
      };
      const res = await shortenSmsBodyUrls(db, { ...staticOpts, randomBytes: bytes(0), text: longUrl });
      expect(res).toEqual({ text: longUrl, links: [] });
    }
    expect(warn).toHaveBeenCalledWith(
      "sms_short_links: insert threw, leaving URL unshortened",
      "network down"
    );
    expect(warn).toHaveBeenCalledWith(
      "sms_short_links: insert threw, leaving URL unshortened",
      "string failure"
    );
  });

  it("returns the text unchanged when nothing is shortenable", async () => {
    const { db, inserts } = stubDb([ok]);
    const res = await shortenSmsBodyUrls(db, { ...staticOpts, randomBytes: bytes(0), text: "no links here" });
    expect(res).toEqual({ text: "no links here", links: [] });
    expect(inserts).toHaveLength(0);
  });
});

describe("linkSmsLinksToOutboundLog", () => {
  it("updates short codes with the outbound log id", async () => {
    const { db, updates } = stubDb([ok]);
    await linkSmsLinksToOutboundLog(db, ["abc12345", "ijklmnop"], "log-1");
    expect(updates).toEqual([
      { codes: ["abc12345", "ijklmnop"], row: { sms_outbound_log_id: "log-1" } }
    ]);
  });

  it("no-ops on empty codes or missing log id", async () => {
    const { db, updates } = stubDb([ok]);
    await linkSmsLinksToOutboundLog(db, [], "log-1");
    await linkSmsLinksToOutboundLog(db, ["abc12345"], null);
    expect(updates).toHaveLength(0);
  });

  it("warns on update errors and thrown failures without throwing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { db: errDb } = stubDb([ok]);
    errDb.from = () => ({
      insert: () => Promise.resolve({ error: null }),
      update: () => ({
        in: () => Promise.resolve({ error: { message: "denied" } })
      }),
      delete: () => ({ in: () => Promise.resolve({ error: null }) })
    });
    await linkSmsLinksToOutboundLog(errDb, ["abc12345"], "log-1");
    expect(warn).toHaveBeenCalledWith("sms_short_links: outbound log pairing failed", "denied");

    for (const thrown of [new Error("net down"), "string failure"]) {
      const throwing: ShortLinkSupabase = {
        from: () => ({
          insert: () => Promise.resolve({ error: null }),
          update: () => ({ in: () => Promise.reject(thrown) }),
          delete: () => ({ in: () => Promise.resolve({ error: null }) })
        })
      };
      await linkSmsLinksToOutboundLog(throwing, ["abc12345"], "log-1");
    }
    expect(warn).toHaveBeenCalledWith("sms_short_links: outbound log pairing threw", "net down");
    expect(warn).toHaveBeenCalledWith(
      "sms_short_links: outbound log pairing threw",
      "string failure"
    );
  });
});

describe("deleteShortLinks", () => {
  const links = [
    { shortCode: "abcdefgh", originalUrl: "https://x.co/1" },
    { shortCode: "ijklmnop", originalUrl: "https://x.co/2" }
  ];

  it("deletes the given codes and no-ops on an empty list", async () => {
    const { db, deletes } = stubDb([ok]);
    await deleteShortLinks(db, links);
    expect(deletes).toEqual([{ column: "short_code", values: ["abcdefgh", "ijklmnop"] }]);

    const { db: db2, deletes: deletes2 } = stubDb([ok]);
    await deleteShortLinks(db2, []);
    expect(deletes2).toHaveLength(0);
  });

  it("never throws: delete errors and thrown failures only warn", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { db } = stubDb([ok], { error: { message: "denied" } });
    await deleteShortLinks(db, links);
    expect(warn).toHaveBeenCalledWith("sms_short_links: cleanup delete failed", "denied");

    for (const thrown of [new Error("net down"), "string failure"]) {
      const throwing: ShortLinkSupabase = {
        from: () => ({
          insert: () => Promise.resolve({ error: null }),
          update: () => ({ in: () => Promise.resolve({ error: null }) }),
          delete: () => ({ in: () => Promise.reject(thrown) })
        })
      };
      await deleteShortLinks(throwing, links);
    }
    expect(warn).toHaveBeenCalledWith("sms_short_links: cleanup delete threw", "net down");
    expect(warn).toHaveBeenCalledWith("sms_short_links: cleanup delete threw", "string failure");
  });
});

describe("normalizeNeverShortenDomain", () => {
  it("normalizes scheme, case, www, path, query, port, and trailing dots away", () => {
    expect(normalizeNeverShortenDomain("https://WWW.Example.COM/path?x=1")).toBe("example.com");
    expect(normalizeNeverShortenDomain("example.com:8080/path")).toBe("example.com");
    expect(normalizeNeverShortenDomain("  Book.Example.com...  ")).toBe("book.example.com");
    expect(normalizeNeverShortenDomain("user@example.com/invite")).toBe("example.com");
    expect(normalizeNeverShortenDomain("sub-domain.example-site.co.uk")).toBe(
      "sub-domain.example-site.co.uk"
    );
  });

  it("rejects non-strings and anything that is not a dotted domain", () => {
    for (const bad of [
      123,
      null,
      undefined,
      "",
      "example",
      "exam_ple.com",
      "-example.com",
      "example.com-",
      "example..com",
      "192.168.1.1",
      `example.${"a".repeat(25)}`
    ]) {
      expect(normalizeNeverShortenDomain(bad)).toBeNull();
    }
  });
});

describe("normalizeNeverShortenDomains", () => {
  it("keeps valid entries in order, deduped, and drops invalid ones", () => {
    expect(
      normalizeNeverShortenDomains([
        "Example.COM",
        "www.example.com",
        "bad",
        "book.example.com",
        "example.com",
        42
      ])
    ).toEqual(["example.com", "book.example.com"]);
    expect(normalizeNeverShortenDomains([])).toEqual([]);
  });
});

describe("isNeverShortenUrl", () => {
  it("matches the domain, its www variant, and any subdomain, case-insensitively", () => {
    const domains = ["example.com"];
    expect(isNeverShortenUrl("https://example.com/a/very/long/booking/path", domains)).toBe(true);
    expect(isNeverShortenUrl("https://www.example.com/a/very/long/booking/path", domains)).toBe(
      true
    );
    expect(isNeverShortenUrl("https://book.example.com/a/very/long/booking/path", domains)).toBe(
      true
    );
    expect(isNeverShortenUrl("HTTPS://WWW.BOOK.EXAMPLE.COM/a/very/long/booking/path", domains)).toBe(
      true
    );
    expect(isNeverShortenUrl("book.example.com/a/very/long/booking/path", domains)).toBe(true);
    expect(isNeverShortenUrl("https://example.com:8443/a/very/long/booking/path", domains)).toBe(
      true
    );
    expect(isNeverShortenUrl("https://user@example.com/a/very/long/booking/path", domains)).toBe(
      true
    );
  });

  it("never matches a longer domain that merely ends the same way, or an empty host", () => {
    expect(isNeverShortenUrl("https://notexample.com/a/very/long/booking/path", ["example.com"])).toBe(
      false
    );
    expect(isNeverShortenUrl("https://other.com/a/very/long/booking/path", ["example.com"])).toBe(
      false
    );
    expect(isNeverShortenUrl("https://other.com/a/very/long/booking/path", [])).toBe(false);
    expect(isNeverShortenUrl("https://other.com/a/very/long/booking/path", ["bad"])).toBe(false);
    expect(isNeverShortenUrl("", ["example.com"])).toBe(false);
  });
});

describe("isOwnHostUrl", () => {
  it("matches the base host, its www variant, and its subdomains, but not lookalikes", () => {
    expect(isOwnHostUrl("https://www.newcoworker.com/dashboard", BASE)).toBe(true);
    expect(isOwnHostUrl("https://newcoworker.com/dashboard", BASE)).toBe(true);
    expect(isOwnHostUrl("https://app.newcoworker.com/dashboard", BASE)).toBe(true);
    expect(isOwnHostUrl("https://agents.listwithclever.com/a", BASE)).toBe(false);
    expect(isOwnHostUrl("https://notnewcoworker.com/a", BASE)).toBe(false);
    expect(isOwnHostUrl("https://newcoworker.com.evil.com/a", BASE)).toBe(false);
    expect(isOwnHostUrl("https://x.com/a", "")).toBe(false);
  });
});

describe("extractShortenableUrls with never-shorten domains", () => {
  const excluded = "https://calendly.com/d/abc-def/30-minute-meeting?month=2026-08&utm_source=sms";
  const kept = "https://example.com/landing-page-for-the-offer-with-extra-detail";

  it("skips excluded URLs and still extracts the rest", () => {
    expect(extractShortenableUrls(`book ${excluded} or see ${kept}`, BASE, ["calendly.com"])).toEqual([
      kept
    ]);
    expect(
      extractShortenableUrls(`book ${excluded}`, BASE, ["www.CALENDLY.com"])
    ).toEqual([]);
    expect(
      extractShortenableUrls(`book ${excluded}`, BASE, ["sub.calendly.com"])
    ).toEqual([excluded]);
  });
});

describe("shortenSmsBodyUrls with the off switch", () => {
  const longUrl = "https://calendly.com/d/abc-def/30-minute-meeting?month=2026-08&utm_source=sms";
  const otherUrl = "https://example.com/landing-page-for-the-offer-with-extra-detail";
  const staticOpts = {
    businessId: "biz-1",
    source: "ai_flow",
    baseUrl: BASE
  };

  it("sends every URL untouched and mints no rows when shortening is off", async () => {
    const { db, inserts } = stubDb([ok]);
    const res = await shortenSmsBodyUrls(db, {
      ...staticOpts,
      randomBytes: bytes(0),
      text: `go ${longUrl}`,
      shorteningEnabled: false
    });
    expect(res).toEqual({ text: `go ${longUrl}`, links: [] });
    expect(inserts).toHaveLength(0);
  });

  it("shortens normally when shortening is explicitly on", async () => {
    const { db, inserts } = stubDb([ok]);
    const res = await shortenSmsBodyUrls(db, {
      ...staticOpts,
      randomBytes: bytes(0),
      text: `go ${longUrl}`,
      shorteningEnabled: true
    });
    expect(res.links).toHaveLength(1);
    expect(res.text).toBe(`go ${BASE}/s/abcdefgh`);
    expect(inserts).toHaveLength(1);
  });

  it("sends excluded-domain URLs untouched while shortening everything else", async () => {
    const { db, inserts } = stubDb([ok]);
    const res = await shortenSmsBodyUrls(db, {
      ...staticOpts,
      randomBytes: bytes(0),
      text: `book ${longUrl} or see ${otherUrl}`,
      neverShortenDomains: ["calendly.com"]
    });
    expect(res.links).toHaveLength(1);
    expect(res.links[0].originalUrl).toBe(otherUrl);
    expect(res.text).toBe(`book ${longUrl} or see ${BASE}/s/abcdefgh`);
    expect(inserts).toHaveLength(1);
  });
});

describe("resolveSmsShorteningSettings", () => {
  function reader(result: { data: unknown; error: { message: string } | null } | "throw") {
    const calls: { table: string; columns: string; column: string; value: string }[] = [];
    const maybeSingle = vi.fn(() => {
      if (result === "throw") return Promise.reject(new Error("db down"));
      return Promise.resolve(result);
    });
    const eq = vi.fn((column: string, value: string) => {
      calls.push({ table: "businesses", columns: "", column, value });
      return { maybeSingle };
    });
    const select = vi.fn((columns: string) => {
      calls.push({ table: "businesses", columns, column: "", value: "" });
      return { eq };
    });
    const from = vi.fn((table: string) => {
      calls.push({ table, columns: "", column: "", value: "" });
      return { select };
    });
    const db = { from } as unknown as SmsShorteningSettingsReader;
    return { db, from, select, eq, maybeSingle, calls };
  }

  it("reads the businesses row for the right business and normalizes the list", async () => {
    const m = reader({
      data: {
        sms_shortening_enabled: false,
        sms_never_shorten_domains: ["WWW.Example.COM", "example.com", "bad", "book.example.com"]
      },
      error: null
    });
    await expect(resolveSmsShorteningSettings(m.db, "biz-1")).resolves.toEqual({
      shorteningEnabled: false,
      neverShortenDomains: ["example.com", "book.example.com"]
    });
    expect(m.from).toHaveBeenCalledWith("businesses");
    expect(m.select).toHaveBeenCalledWith("sms_shortening_enabled, sms_never_shorten_domains");
    expect(m.eq).toHaveBeenCalledWith("id", "biz-1");
  });

  it("keeps shortening on for true, null, and missing flags, and for non-array lists", async () => {
    const on = reader({ data: { sms_shortening_enabled: true, sms_never_shorten_domains: ["a.com"] }, error: null });
    await expect(resolveSmsShorteningSettings(on.db, "biz-1")).resolves.toEqual({
      shorteningEnabled: true,
      neverShortenDomains: ["a.com"]
    });
    const nulled = reader({ data: { sms_shortening_enabled: null }, error: null });
    await expect(resolveSmsShorteningSettings(nulled.db, "biz-1")).resolves.toEqual({
      shorteningEnabled: true,
      neverShortenDomains: []
    });
    const missing = reader({ data: {}, error: null });
    await expect(resolveSmsShorteningSettings(missing.db, "biz-1")).resolves.toEqual({
      shorteningEnabled: true,
      neverShortenDomains: []
    });
    const nonArray = reader({
      data: { sms_shortening_enabled: true, sms_never_shorten_domains: "example.com" },
      error: null
    });
    await expect(resolveSmsShorteningSettings(nonArray.db, "biz-1")).resolves.toEqual({
      shorteningEnabled: true,
      neverShortenDomains: []
    });
  });

  it("answers the defaults on a read error or a missing row, never throwing", async () => {
    const errored = reader({ data: null, error: { message: "denied" } });
    await expect(resolveSmsShorteningSettings(errored.db, "biz-1")).resolves.toEqual(
      DEFAULT_SMS_SHORTENING_SETTINGS
    );
    const missing = reader({ data: null, error: null });
    await expect(resolveSmsShorteningSettings(missing.db, "biz-1")).resolves.toEqual(
      DEFAULT_SMS_SHORTENING_SETTINGS
    );
  });

  it("answers the defaults and warns when the read throws (Error and non-Error)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const throwing = reader("throw");
    await expect(resolveSmsShorteningSettings(throwing.db, "biz-1")).resolves.toEqual(
      DEFAULT_SMS_SHORTENING_SETTINGS
    );
    expect(warn).toHaveBeenCalledWith(
      "sms_short_links: shortening settings read threw, keeping default settings",
      "db down"
    );

    const throwingDb = {
      from: () => {
        throw "string failure";
      }
    } as unknown as SmsShorteningSettingsReader;
    await expect(resolveSmsShorteningSettings(throwingDb, "biz-1")).resolves.toEqual(
      DEFAULT_SMS_SHORTENING_SETTINGS
    );
    expect(warn).toHaveBeenCalledWith(
      "sms_short_links: shortening settings read threw, keeping default settings",
      "string failure"
    );
  });
});
