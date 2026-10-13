import { describe, expect, it, vi } from "vitest";
import { SITE_URL } from "@/lib/marketing/site-url";
import {
  SIGNUP_ATTRIBUTION_COOKIE,
  attributionEqual,
  attributionFromCookieHeader,
  captureSignupAttribution,
  copyAttributionMetadataToCustomer,
  describeSignupSource,
  formatAttributionSetCookie,
  mergeStoredAttribution,
  parseAttributionCookie,
  parseStoredAttribution,
  readCookieValue,
  signupAttributionAuthData,
  stripeMetadataFromAttribution,
  type SignupAttribution
} from "@/lib/marketing/signup-attribution";

const NOW = Date.parse("2026-10-13T18:00:00.000Z");
const OWN = ["example.test", "www.example.test", "localhost"];

function visit(over: Partial<Parameters<typeof captureSignupAttribution>[0]> = {}) {
  return captureSignupAttribution({
    previous: null,
    pathname: "/pricing",
    search: "",
    referrer: "",
    fbc: null,
    fbp: null,
    nowMs: NOW,
    ownHosts: OWN,
    ...over
  });
}

describe("captureSignupAttribution", () => {
  it("records a direct first visit, including an external referrer and landing page", () => {
    const attr = visit({
      referrer: "https://www.google.com/search?q=ai",
      pathname: "pricing",
      search: "plan=standard#details"
    });
    expect(attr.first).toEqual(attr.last);
    expect(attr.first.landing).toBe("/pricing?plan=standard");
    expect(attr.first.referrer).toBe("https://www.google.com/search?q=ai");
    expect(attr.captured_at).toBe(attr.first.at);
    expect(attr.first.utm_source).toBeUndefined();
  });

  it("drops own-site, non-http, and unparseable referrers, and ignores a junk pixel cookie", () => {
    const siteHost = new URL(SITE_URL).host;
    const dropped = visit({
      referrer: `https://${siteHost}/blog`,
      ownHosts: undefined,
      fbc: "not-an-fbc",
      fbp: "fb.1.nope"
    });
    expect(dropped.first.referrer).toBeUndefined();
    expect(dropped.first.fbc).toBeUndefined();
    expect(dropped.first.fbp).toBeUndefined();

    expect(visit({ referrer: "javascript:alert(1)" }).first.referrer).toBeUndefined();
    expect(visit({ referrer: "not a url" }).first.referrer).toBeUndefined();
    expect(visit({ referrer: "   " }).first.referrer).toBeUndefined();
  });

  it("keeps first touch and moves last touch only when a later visit has a campaign", () => {
    const first = visit({
      search: "?utm_source=newsletter",
      fbp: "fb.1.1710000000000.12345"
    });
    const signals = [
      "utm_source=facebook",
      "utm_medium=cpc",
      "utm_campaign=spring",
      "utm_content=video",
      "utm_term=ai coworker",
      "fbclid=AbC_123",
      "gclid=g-1"
    ];
    for (const signal of signals) {
      const next = captureSignupAttribution({
        previous: first,
        pathname: "/signup",
        search: `?${signal}`,
        referrer: "https://www.example.test/pricing",
        fbc: null,
        fbp: null,
        nowMs: NOW + 60_000,
        ownHosts: OWN
      });
      expect(next.first.utm_source).toBe("newsletter");
      expect(next.first.fbp).toBe("fb.1.1710000000000.12345");
      expect(next.last.at).not.toBe(first.last.at);
      expect(next.last.referrer).toBeUndefined();
    }

    const quiet = captureSignupAttribution({
      previous: first,
      pathname: "/onboard",
      search: "",
      referrer: "",
      fbc: null,
      fbp: "fb.1.1710000000001.99",
      nowMs: NOW + 120_000,
      ownHosts: OWN
    });
    expect(quiet.last.utm_source).toBe("newsletter");
    expect(quiet.last.at).toBe(first.last.at);
    // A pixel id already on the touch stays. A missing one is filled.
    expect(quiet.first.fbp).toBe(first.first.fbp);
    expect(quiet.last.fbp).toBe(first.last.fbp);

    const bare = visit({ search: "?utm_source=newsletter" });
    const filled = captureSignupAttribution({
      previous: bare,
      pathname: "/onboard",
      search: "",
      referrer: "",
      fbc: null,
      fbp: "fb.1.1710000000001.99",
      nowMs: NOW + 120_000,
      ownHosts: OWN
    });
    expect(filled.last.utm_source).toBe("newsletter");
    expect(filled.last.fbp).toBe("fb.1.1710000000001.99");
    expect(filled.first.fbp).toBe("fb.1.1710000000001.99");
  });

  it("synthesizes fbc from fbclid and prefers a valid _fbc cookie", () => {
    const synthesized = visit({
      search: "?fbclid=IwAR1abc&utm_source=facebook\u0000",
      nowMs: 1710000000123
    });
    expect(synthesized.first.utm_source).toBe("facebook");
    expect(synthesized.first.fbc).toBe("fb.1.1710000000123.IwAR1abc");

    const cookieWins = visit({
      search: "?fbclid=IwAR1abc",
      fbc: "fb.1.1710000000000.FromCookie",
      nowMs: 1710000000123
    });
    expect(cookieWins.first.fbc).toBe("fb.1.1710000000000.FromCookie");
    expect(cookieWins.first.fbclid).toBe("IwAR1abc");
  });

  it("does not synthesize fbc when the click id has characters Meta's cookie rejects", () => {
    const attr = visit({ search: "?fbclid=bad click", fbp: "fb.1.1710000000000.7" });
    expect(attr.first.fbclid).toBe("bad click");
    expect(attr.first.fbc).toBeUndefined();
    expect(attr.first.fbp).toBe("fb.1.1710000000000.7");
  });

  it("keeps a lead match on later visits and ignores a click id too short to form fbc", () => {
    const first = visit({ search: "?utm_source=newsletter" });
    first.meta_lead = {
      leadgen_id: "1993202861289031",
      matched_on: "email",
      submission_id: "sub-1"
    };
    first.captured_at = "";
    const next = captureSignupAttribution({
      previous: first,
      pathname: "/pricing#plans",
      search: "",
      referrer: "",
      fbc: "fb.1.1710000000000.Click",
      fbp: null,
      nowMs: NOW + 1000,
      ownHosts: OWN
    });
    expect(next.meta_lead?.submission_id).toBe("sub-1");
    expect(next.captured_at).toBe(first.first.at);
    expect(next.first.fbc).toBe("fb.1.1710000000000.Click");
    expect(next.last.utm_source).toBe("newsletter");

    const short = visit({ search: "?fbclid=IwAR1abc", nowMs: 5 });
    expect(short.first.fbclid).toBe("IwAR1abc");
    expect(short.first.fbc).toBeUndefined();
  });
});

describe("cookie parse and set", () => {
  it("round-trips a cookie and merges pixel cookies the header still carries", () => {
    const attr = visit({
      search: "?utm_source=google&utm_medium=cpc&gclid=g1",
      referrer: "https://news.example/post"
    });
    const set = formatAttributionSetCookie(attr, true);
    expect(set.startsWith(`${SIGNUP_ATTRIBUTION_COOKIE}=`)).toBe(true);
    expect(set).toContain(`Max-Age=${90 * 24 * 60 * 60}`);
    expect(set).toContain("Secure");
    expect(formatAttributionSetCookie(attr, false)).not.toContain("Secure");

    const value = set.split(";")[0].slice(SIGNUP_ATTRIBUTION_COOKIE.length + 1);
    const header = `${SIGNUP_ATTRIBUTION_COOKIE}=${value}; _fbp=fb.1.1710000000000.55; _fbc=fb.1.1710000000000.Click`;
    const merged = attributionFromCookieHeader(header);
    expect(merged?.first.utm_source).toBe("google");
    expect(merged?.first.gclid).toBe("g1");
    expect(merged?.last.fbp).toBe("fb.1.1710000000000.55");
    expect(merged?.first.fbc).toBe("fb.1.1710000000000.Click");
    expect(signupAttributionAuthData(header).signup_attribution?.first.utm_source).toBe("google");
  });

  it("keeps percent-encoded landing pages and referrers after the cookie is read", () => {
    const landing = "/offer?q=roof%20repair&note=%22quoted%22";
    const referrer = "https://news.example/a%26b%5C";
    const attr = visit({ pathname: "/offer", search: "?q=roof%20repair&note=%22quoted%22", referrer });
    expect(attr.first.landing).toBe(landing);
    expect(attr.first.referrer).toBe(referrer);
    const set = formatAttributionSetCookie(attr, false);
    const value = set.split(";")[0].slice(SIGNUP_ATTRIBUTION_COOKIE.length + 1);
    const header = `${SIGNUP_ATTRIBUTION_COOKIE}=${value}`;
    const read = attributionFromCookieHeader(header);
    expect(read?.first.landing).toBe(landing);
    expect(read?.first.referrer).toBe(referrer);
    expect(signupAttributionAuthData(header).signup_attribution?.first.landing).toBe(landing);
  });

  it("rejects junk cookies and ignores a pixel id that is not Meta's shape", () => {
    expect(parseAttributionCookie(null)).toBeNull();
    expect(parseAttributionCookie("not json")).toBeNull();
    expect(parseAttributionCookie("\"still-bad\"")).toBeNull();
    expect(parseAttributionCookie("%E0%A4%A")).toBeNull();
    expect(parseAttributionCookie(JSON.stringify({ first: { at: "" }, last: { at: "x" } }))).toBeNull();
    expect(parseAttributionCookie(JSON.stringify(["nope"]))).toBeNull();
    expect(attributionFromCookieHeader(null)).toBeNull();
    expect(attributionFromCookieHeader("ncw_attr=")).toBeNull();
    expect(signupAttributionAuthData("")).toEqual({});

    const raw = JSON.stringify({
      first: { at: "2026-10-13T18:00:00.000Z", fbc: "nope", fbp: "also-nope", utm_source: "  " },
      last: { at: "2026-10-13T18:00:00.000Z", ignored: 1 }
    });
    const parsed = parseAttributionCookie(encodeURIComponent(raw));
    expect(parsed?.first.fbc).toBeUndefined();
    expect(parsed?.first.fbp).toBeUndefined();
    expect(parsed?.first.utm_source).toBeUndefined();
    expect(readCookieValue("a=1; ncw_attr", "ncw_attr")).toBeNull();
    expect(readCookieValue("ncw_attr=%E0%A4%A", "ncw_attr")).toBe("%E0%A4%A");
    expect(readCookieValue(null, "ncw_attr")).toBeNull();
    expect(readCookieValue("other=1", "ncw_attr")).toBeNull();
    expect(parseAttributionCookie("null")).toBeNull();
    expect(parseAttributionCookie("1")).toBeNull();
    const quoted = `"${encodeURIComponent(
      JSON.stringify({
        first: { at: "2026-10-13T18:00:00.000Z", landing: "/pricing" },
        last: { at: "2026-10-13T18:00:00.000Z" }
      })
    )}"`;
    expect(parseAttributionCookie(quoted)?.first.landing).toBe("/pricing");
    expect(
      parseAttributionCookie(
        JSON.stringify({
          first: { at: "2026-10-13T18:00:00.000Z" },
          last: { at: "2026-10-13T18:00:00.000Z" },
          captured_at: "2026-10-01T00:00:00.000Z"
        })
      )?.captured_at
    ).toBe("2026-10-01T00:00:00.000Z");
    const bare = attributionFromCookieHeader(
      `${SIGNUP_ATTRIBUTION_COOKIE}=${encodeURIComponent(
        JSON.stringify({
          first: { at: "2026-10-13T18:00:00.000Z" },
          last: { at: "2026-10-13T18:00:00.000Z" }
        })
      )}`
    );
    expect(bare?.first.fbp).toBeUndefined();
    const clickOnly = attributionFromCookieHeader(
      `${SIGNUP_ATTRIBUTION_COOKIE}=${encodeURIComponent(
        JSON.stringify({
          first: { at: "2026-10-13T18:00:00.000Z" },
          last: { at: "2026-10-13T18:00:00.000Z" }
        })
      )}; _fbc=fb.1.1710000000000.Click`
    );
    expect(clickOnly?.last.fbc).toBe("fb.1.1710000000000.Click");
    expect(clickOnly?.last.fbp).toBeUndefined();
    const pixelOnly = attributionFromCookieHeader(
      `${SIGNUP_ATTRIBUTION_COOKIE}=${encodeURIComponent(
        JSON.stringify({
          first: { at: "2026-10-13T18:00:00.000Z" },
          last: { at: "2026-10-13T18:00:00.000Z" }
        })
      )}; _fbp=fb.1.1710000000000.55`
    );
    expect(pixelOnly?.last.fbp).toBe("fb.1.1710000000000.55");
    expect(pixelOnly?.last.fbc).toBeUndefined();
  });

  it("drops the long fields when the encoded cookie would exceed the budget", () => {
    const long = "x".repeat(500);
    const attr = visit({
      search: `?utm_source=${"s".repeat(250)}&utm_medium=${"m".repeat(250)}&utm_campaign=${"c".repeat(250)}&utm_content=${"n".repeat(250)}&utm_term=${"t".repeat(250)}&fbclid=${"f".repeat(250)}&gclid=${"g".repeat(250)}`,
      referrer: `https://example.com/${long}`,
      pathname: `/${"p".repeat(600)}`,
      fbc: `fb.1.${"1".repeat(13)}.${"C".repeat(180)}`,
      fbp: `fb.1.${"1".repeat(13)}.${"9".repeat(18)}`
    });
    const set = formatAttributionSetCookie(attr, false);
    const value = decodeURIComponent(set.split(";")[0].slice(SIGNUP_ATTRIBUTION_COOKIE.length + 1));
    expect(value.length).toBeLessThanOrEqual(3500);
    expect(value).not.toContain("example.com");
    const small = formatAttributionSetCookie(visit({ referrer: "https://news.example/a" }), false);
    expect(decodeURIComponent(small)).toContain("news.example");
  });
});

describe("stored attribution", () => {
  it("parses a stored row and rejects a lead match that is not a lead id", () => {
    const stored = parseStoredAttribution({
      first: { at: "2026-10-01T00:00:00.000Z", utm_source: "facebook" },
      last: { at: "2026-10-02T00:00:00.000Z", utm_source: "google" },
      captured_at: "2026-10-01T00:00:00.000Z",
      meta_lead: {
        leadgen_id: "1993202861289031",
        matched_on: "email",
        submission_id: "sub-1"
      }
    });
    expect(stored?.meta_lead?.matched_on).toBe("email");
    expect(
      parseStoredAttribution({
        first: { at: "2026-10-01T00:00:00.000Z" },
        last: { at: "2026-10-01T00:00:00.000Z" },
        meta_lead: { leadgen_id: "nope", matched_on: "fax", submission_id: "" }
      })?.meta_lead
    ).toBeUndefined();
    expect(parseStoredAttribution(null)).toBeNull();
    expect(parseStoredAttribution({ first: null, last: { at: "x" } })).toBeNull();
    expect(parseStoredAttribution("nope")).toBeNull();
    const longRef = `https://news.example/${"r".repeat(600)}`;
    const sliced = parseStoredAttribution({
      first: {
        at: "2026-10-01T00:00:00.000Z",
        referrer: longRef,
        landing: `/${"p".repeat(600)}`,
        utm_source: `${"s".repeat(250)}`,
        fbc: "   ",
        extra: 1
      },
      last: { at: "2026-10-02T00:00:00.000Z" }
    });
    expect(sliced?.first.referrer?.length).toBe(500);
    expect(sliced?.first.landing?.length).toBe(500);
    expect(sliced?.first.utm_source?.length).toBe(200);
    expect(sliced?.first.fbc).toBeUndefined();
    expect(sliced?.captured_at).toBe("2026-10-01T00:00:00.000Z");
    expect(
      parseStoredAttribution({
        first: { at: "2026-10-01T00:00:00.000Z" },
        last: { at: "2026-10-01T00:00:00.000Z" },
        captured_at: "   ",
        meta_lead: { leadgen_id: 1993202861289031, matched_on: "email", submission_id: "sub-1" }
      })?.meta_lead
    ).toBeUndefined();
    expect(
      parseStoredAttribution({
        first: { at: "2026-10-01T00:00:00.000Z" },
        last: { at: "2026-10-01T00:00:00.000Z" },
        meta_lead: { leadgen_id: "1993202861289031", matched_on: "email", submission_id: "" }
      })?.meta_lead
    ).toBeUndefined();
    expect(
      parseStoredAttribution({
        first: { at: "2026-10-01T00:00:00.000Z" },
        last: { at: "2026-10-01T00:00:00.000Z" },
        meta_lead: { leadgen_id: "1993202861289031", matched_on: "sms", submission_id: "sub-1" }
      })?.meta_lead
    ).toBeUndefined();
    expect(parseStoredAttribution({ first: { at: "2026-10-01T00:00:00.000Z" }, last: { at: "2026-10-01T00:00:00.000Z" }, meta_lead: "x" })?.captured_at).toBe(
      "2026-10-01T00:00:00.000Z"
    );
    expect(parseStoredAttribution({ first: { at: 12 }, last: { at: "2026-10-01T00:00:00.000Z" } })).toBeNull();
    expect(
      parseStoredAttribution({
        first: { at: "2026-10-01T00:00:00.000Z" },
        last: { at: "2026-10-01T00:00:00.000Z" },
        meta_lead: { leadgen_id: "1993202861289031", matched_on: "phone", submission_id: 44 }
      })?.meta_lead
    ).toBeUndefined();
  });

  it("keeps the stored first touch and only replaces last touch when the cookie is newer", () => {
    const existing: SignupAttribution = {
      first: { at: "2026-10-01T00:00:00.000Z", utm_source: "newsletter", landing: "/pricing" },
      last: { at: "2026-10-02T00:00:00.000Z", utm_source: "newsletter" },
      captured_at: "2026-10-01T00:00:00.000Z"
    };
    const newer = visit({
      search: "?utm_source=facebook&fbclid=IwAR1abc",
      nowMs: Date.parse("2026-10-13T00:00:00.000Z"),
      fbp: "fb.1.1710000000000.5"
    });
    const merged = mergeStoredAttribution(existing, newer, null, "2026-10-13T00:00:00.000Z");
    expect(merged?.first.utm_source).toBe("newsletter");
    expect(merged?.first.fbp).toBe("fb.1.1710000000000.5");
    expect(merged?.last.utm_source).toBe("facebook");
    expect(merged?.captured_at).toBe(existing.captured_at);

    const older = visit({ search: "?utm_source=bing", nowMs: Date.parse("2026-09-01T00:00:00.000Z") });
    const kept = mergeStoredAttribution(existing, older, null, "2026-10-13T00:00:00.000Z");
    expect(kept?.last.utm_source).toBe("newsletter");
    expect(attributionEqual(existing, mergeStoredAttribution(existing, null, null, "2026-10-13T00:00:00.000Z"))).toBe(
      true
    );

    const onlyLead = mergeStoredAttribution(
      null,
      null,
      { leadgen_id: "1993202861289031", matched_on: "phone", submission_id: "sub-9" },
      "2026-10-13T00:00:00.000Z"
    );
    expect(onlyLead?.meta_lead?.matched_on).toBe("phone");
    expect(onlyLead?.first.utm_source).toBeUndefined();
    expect(mergeStoredAttribution(null, null, null, "2026-10-13T00:00:00.000Z")).toBeNull();

    const withLead = mergeStoredAttribution(existing, null, {
      leadgen_id: "1993202861289031",
      matched_on: "email",
      submission_id: "sub-1"
    }, "2026-10-13T00:00:00.000Z");
    expect(withLead?.meta_lead?.matched_on).toBe("email");
    const preserved = mergeStoredAttribution(
      withLead,
      null,
      { leadgen_id: "123456789012345", matched_on: "phone", submission_id: "other" },
      "2026-10-13T00:00:00.000Z"
    );
    expect(preserved?.meta_lead?.submission_id).toBe("sub-1");

    const undated: SignupAttribution = {
      first: { at: "not-a-date", utm_source: "newsletter" },
      last: { at: "also-bad", utm_source: "newsletter" },
      captured_at: ""
    };
    const cookie: SignupAttribution = {
      first: { at: "nope", utm_source: "bing" },
      last: { at: "nope", utm_source: "bing" },
      captured_at: "nope"
    };
    const keptUndated = mergeStoredAttribution(undated, cookie, null, "2026-10-13T00:00:00.000Z");
    expect(keptUndated?.last.utm_source).toBe("newsletter");
    expect(keptUndated?.captured_at).toBe(undated.first.at);

    const onlyCookie = mergeStoredAttribution(
      null,
      { ...visit(), captured_at: "" },
      null,
      "2026-10-13T00:00:00.000Z"
    );
    expect(onlyCookie?.captured_at).toBe(onlyCookie?.first.at);
  });
});

describe("stripe metadata and admin description", () => {
  it("copies key fields and ignores empty ones", () => {
    const attr = visit({
      search: "?utm_source=facebook&utm_medium=cpc&utm_campaign=spring&utm_content=a&utm_term=b&fbclid=IwAR1abc&gclid=g1",
      referrer: "https://news.example/post",
      fbp: "fb.1.1710000000000.5"
    });
    attr.meta_lead = {
      leadgen_id: "1993202861289031",
      matched_on: "email",
      submission_id: "sub-1"
    };
    const meta = stripeMetadataFromAttribution(attr);
    expect(meta.attr_ft_source).toBe("facebook");
    expect(meta.attr_lt_campaign).toBe("spring");
    expect(meta.attr_fbclid).toBe("IwAR1abc");
    expect(meta.attr_fbp).toBe("fb.1.1710000000000.5");
    expect(meta.attr_meta_leadgen).toBe("1993202861289031");
    expect(meta.attr_referrer).toContain("news.example");
    expect(stripeMetadataFromAttribution(null)).toEqual({});
    const sparse = stripeMetadataFromAttribution({
      first: { at: "2026-10-01T00:00:00.000Z", fbclid: "from-first", gclid: "g-first", fbc: "fb.1.1710000000000.First" },
      last: { at: "2026-10-02T00:00:00.000Z" },
      captured_at: "2026-10-01T00:00:00.000Z"
    });
    expect(sparse.attr_fbclid).toBe("from-first");
    expect(sparse.attr_gclid).toBe("g-first");
    expect(sparse.attr_fbc).toBe("fb.1.1710000000000.First");
    expect(sparse.attr_ft_source).toBeUndefined();

    const long = stripeMetadataFromAttribution({
      ...attr,
      first: { ...attr.first, referrer: `https://news.example/${"r".repeat(800)}` }
    });
    expect(long.attr_referrer?.length).toBe(500);

  });

  it("updates the Stripe customer only when attribution keys are present", async () => {
    const update = vi.fn().mockResolvedValue({});
    const stripe = { customers: { update } };
    expect(await copyAttributionMetadataToCustomer(stripe, null, { attr_ft_source: "facebook" })).toBe(
      false
    );
    expect(update).not.toHaveBeenCalled();
    expect(await copyAttributionMetadataToCustomer(stripe, "cus_1", { businessId: "x" })).toBe(false);
    expect(await copyAttributionMetadataToCustomer(stripe, "cus_1", null)).toBe(false);
    expect(
      await copyAttributionMetadataToCustomer(stripe, "cus_1", { attr_ft_source: "facebook" })
    ).toBe(true);
    expect(update).toHaveBeenCalledWith("cus_1", { metadata: { attr_ft_source: "facebook" } });
    update.mockClear();
    expect(
      await copyAttributionMetadataToCustomer(stripe, "cus_1", {
        attr_ft_source: "facebook",
        attr_ft_medium: "  ",
        businessId: "nope",
        ["attr_" + "k".repeat(40)]: "too-long-key",
        attr_fbclid: "IwAR1abc"
      })
    ).toBe(true);
    expect(update).toHaveBeenCalledWith("cus_1", {
      metadata: { attr_ft_source: "facebook", attr_fbclid: "IwAR1abc" }
    });
  });

  it("answers whether the customer came from a Meta ad", () => {
    expect(describeSignupSource(null)).toEqual({
      recorded: false,
      metaAd: false,
      metaReason: null,
      rows: []
    });

    const lead = describeSignupSource({
      first: { at: "2026-10-01T00:00:00.000Z" },
      last: { at: "2026-10-01T00:00:00.000Z" },
      captured_at: "2026-10-01T00:00:00.000Z",
      meta_lead: { leadgen_id: "1993202861289031", matched_on: "phone", submission_id: "sub-1" }
    });
    expect(lead.metaAd).toBe(true);
    expect(lead.metaReason).toContain("1993202861289031");
    expect(lead.metaReason).toContain("phone");
    expect(lead.rows.map((row) => row.label)).toContain("Meta lead id");

    const click = describeSignupSource(
      visit({ search: "?fbclid=IwAR1abc", fbc: "fb.1.1710000000000.IwAR1abc" })
    );
    expect(click.metaAd).toBe(true);
    expect(click.metaReason).toContain("fbclid");

    const fbcOnly = describeSignupSource(
      visit({ fbc: "fb.1.1710000000000.IwAR1abc" })
    );
    expect(fbcOnly.metaAd).toBe(true);
    expect(fbcOnly.metaReason).toContain("fbc");

    const source = describeSignupSource(visit({ search: "?utm_source=instagram&utm_medium=paid" }));
    expect(source.metaAd).toBe(true);
    expect(source.metaReason).toContain("instagram");
    expect(source.rows[0].value).toContain("instagram");

    const google = describeSignupSource(visit({ search: "?gclid=g1" }));
    expect(google.metaAd).toBe(false);
    expect(google.rows.some((row) => row.label === "gclid")).toBe(true);
    expect(google.rows[0].value).toBe("Google click");

    const pixelOnly = describeSignupSource(visit({ fbp: "fb.1.1710000000000.5" }));
    expect(pixelOnly.metaAd).toBe(false);
    expect(pixelOnly.rows[0].value).toBe("Direct");

    const emailLead = describeSignupSource({
      first: { at: "2026-10-01T00:00:00.000Z", utm_source: "meta" },
      last: { at: "2026-10-02T00:00:00.000Z", utm_source: "fb", utm_medium: "cpc", utm_campaign: "fall" },
      captured_at: "2026-10-01T00:00:00.000Z",
      meta_lead: { leadgen_id: "123456789012345", matched_on: "email", submission_id: "sub-2" }
    });
    expect(emailLead.metaReason).toContain("email");
    expect(emailLead.rows[1].value).toBe("fb / cpc / fall");

    const firstOnly = describeSignupSource({
      first: {
        at: "2026-10-01T00:00:00.000Z",
        utm_source: "ig",
        fbclid: "IwAR1first",
        fbc: "fb.1.1710000000000.First",
        fbp: "fb.1.1710000000000.9",
        gclid: "g-first",
        landing: "/start",
        referrer: "https://news.example/a"
      },
      last: { at: "2026-10-02T00:00:00.000Z", utm_source: "newsletter" },
      captured_at: "2026-10-01T00:00:00.000Z"
    });
    expect(firstOnly.metaAd).toBe(true);
    expect(firstOnly.metaReason).toContain("fbclid");
    expect(firstOnly.rows.some((row) => row.value === "IwAR1first")).toBe(true);

    const sourceOnFirst = describeSignupSource({
      first: { at: "2026-10-01T00:00:00.000Z", utm_source: "meta" },
      last: { at: "2026-10-02T00:00:00.000Z", utm_source: "newsletter" },
      captured_at: "2026-10-01T00:00:00.000Z"
    });
    expect(sourceOnFirst.metaReason).toContain("meta");
  });
});
