/**
 * Tests for the brand resolver (src/lib/brand-resolver.ts).
 *
 * The resolver is pure: given the business's brand config plus the
 * evidence the caller already has, it returns the canonical brand key
 * or null for the primary brand (fail-closed). These tests pin the
 * precedence order from the brief (tag, page_id, flow page, lead
 * source, inbound number, stored brand) and the fail-closed contract:
 * an unknown value never resolves to a brand the config does not know.
 */
import { describe, expect, it } from "vitest";
import { parseBrandConfig, type BrandConfig } from "@/lib/brand-config";
import { resolveConversationBrand } from "@/lib/brand-resolver";

const CONFIG = parseBrandConfig({
  brands: [
    {
      key: "fillrate",
      displayName: "Fillrate",
      tagMapping: { "fillrate-lead": "fillrate" },
      tagPrefixes: { "fillrate-": "fillrate" },
      pageIds: ["111"],
      numbers: ["+16025550142"]
    },
    {
      key: "hq",
      displayName: "HQ",
      tagMapping: { "hq-lead": "hq" },
      pageIds: ["222"],
      numbers: ["+16025550100"]
    }
  ]
}) as BrandConfig;

describe("resolveConversationBrand", () => {
  it("returns null for a null config or a config with no brands", () => {
    expect(resolveConversationBrand({ config: null })).toBeNull();
    expect(resolveConversationBrand({ config: { brands: [] } })).toBeNull();
  });

  it("returns null when there is no evidence at all", () => {
    expect(resolveConversationBrand({ config: CONFIG })).toBeNull();
  });

  it("resolves an exact contact-tag mapping", () => {
    expect(
      resolveConversationBrand({ config: CONFIG, contactTags: ["fillrate-lead"] })
    ).toBe("fillrate");
    expect(resolveConversationBrand({ config: CONFIG, contactTags: ["hq-lead"] })).toBe("hq");
  });

  it("matches contact tags case-insensitively", () => {
    expect(
      resolveConversationBrand({ config: CONFIG, contactTags: ["Fillrate-Lead"] })
    ).toBe("fillrate");
  });

  it("resolves a tag-prefix mapping", () => {
    expect(
      resolveConversationBrand({ config: CONFIG, contactTags: ["fillrate-vip"] })
    ).toBe("fillrate");
  });

  it("ignores tags that match no mapping", () => {
    expect(resolveConversationBrand({ config: CONFIG, contactTags: ["vip", ""] })).toBeNull();
    expect(resolveConversationBrand({ config: CONFIG, contactTags: [123 as never] })).toBeNull();
  });

  it("resolves the conversation's Meta page_id", () => {
    expect(resolveConversationBrand({ config: CONFIG, pageId: "111" })).toBe("fillrate");
    expect(resolveConversationBrand({ config: CONFIG, pageId: "222" })).toBe("hq");
    expect(resolveConversationBrand({ config: CONFIG, pageId: "999" })).toBeNull();
  });

  it("resolves the flow's Meta page_id when the conversation has none", () => {
    // "222" is the second brand, so the first brand's page check runs
    // and misses before the match lands.
    expect(resolveConversationBrand({ config: CONFIG, flowPageId: "222" })).toBe("hq");
  });

  it("a brand without page ids, numbers, or tags never matches live evidence", () => {
    const config = parseBrandConfig({
      brands: [{ key: "solo", displayName: "Solo" }]
    }) as BrandConfig;
    expect(resolveConversationBrand({ config, pageId: "111" })).toBeNull();
    expect(resolveConversationBrand({ config, flowPageId: "111" })).toBeNull();
    expect(resolveConversationBrand({ config, inboundNumber: "+16025550142" })).toBeNull();
  });

  it("prefers the conversation page_id over the flow page_id", () => {
    expect(
      resolveConversationBrand({ config: CONFIG, pageId: "222", flowPageId: "111" })
    ).toBe("hq");
  });

  it("prefers a contact tag over a page_id", () => {
    expect(
      resolveConversationBrand({
        config: CONFIG,
        contactTags: ["fillrate-lead"],
        pageId: "222"
      })
    ).toBe("fillrate");
  });

  it("resolves a lead source that names a brand key or display name", () => {
    expect(resolveConversationBrand({ config: CONFIG, contactLeadSource: "fillrate" })).toBe(
      "fillrate"
    );
    expect(resolveConversationBrand({ config: CONFIG, contactLeadSource: "Fillrate" })).toBe(
      "fillrate"
    );
    expect(resolveConversationBrand({ config: CONFIG, contactLeadSource: "HQ" })).toBe("hq");
    expect(resolveConversationBrand({ config: CONFIG, contactLeadSource: "facebook" })).toBeNull();
  });

  it("resolves a lead source that matches a display name but not a key", () => {
    const config = parseBrandConfig({
      brands: [
        { key: "vfm", displayName: "Vantage Flow Media" },
        { key: "hq", displayName: "HQ" }
      ]
    }) as BrandConfig;
    expect(
      resolveConversationBrand({ config, contactLeadSource: "Vantage Flow Media" })
    ).toBe("vfm");
    expect(resolveConversationBrand({ config, contactLeadSource: "vfm" })).toBe("vfm");
  });

  it("resolves an inbound number against a brand's configured numbers", () => {
    expect(
      resolveConversationBrand({ config: CONFIG, inboundNumber: "+16025550142" })
    ).toBe("fillrate");
    expect(
      resolveConversationBrand({ config: CONFIG, inboundNumber: "16025550142" })
    ).toBe("fillrate");
    expect(
      resolveConversationBrand({ config: CONFIG, inboundNumber: "+16025550100" })
    ).toBe("hq");
    expect(
      resolveConversationBrand({ config: CONFIG, inboundNumber: "+16025559999" })
    ).toBeNull();
  });

  it("falls back to the stored brand when no live source resolves", () => {
    expect(resolveConversationBrand({ config: CONFIG, storedBrand: "fillrate" })).toBe(
      "fillrate"
    );
  });

  it("ignores a stored brand the config no longer defines", () => {
    expect(resolveConversationBrand({ config: CONFIG, storedBrand: "ghost" })).toBeNull();
  });

  it("a live source beats the stored brand", () => {
    expect(
      resolveConversationBrand({
        config: CONFIG,
        contactTags: ["hq-lead"],
        storedBrand: "fillrate"
      })
    ).toBe("hq");
  });

  it("returns the canonical key for a stored brand in a different case", () => {
    expect(resolveConversationBrand({ config: CONFIG, storedBrand: "FillRate" })).toBe(
      "fillrate"
    );
  });
});
