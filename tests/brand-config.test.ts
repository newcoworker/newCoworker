/**
 * Tests for the per-business brand config parser (src/lib/brand-config.ts).
 *
 * The parser is the only way to read `businesses.brand_config`: anything
 * malformed parses to null (fail-closed, the conversation gets the primary
 * brand only and no other brand's sections leak). These tests pin the
 * parse + normalization contract the resolver depends on.
 */
import { describe, expect, it } from "vitest";
import { brandPersonaNames, parseBrandConfig } from "@/lib/brand-config";

const FILLRATE_CONFIG = {
  brands: [
    {
      key: "fillrate",
      displayName: "Fillrate",
      tagMapping: { "fillrate-lead": "fillrate" },
      tagPrefixes: { "fillrate-": "fillrate" },
      pageIds: ["111"],
      numbers: ["+16025550142"],
      personaNames: ["Samantha"]
    },
    {
      key: "hq",
      displayName: "HQ",
      pageIds: ["222"]
    }
  ]
};

describe("parseBrandConfig", () => {
  it("parses a well-formed config and keeps every field", () => {
    const config = parseBrandConfig(FILLRATE_CONFIG);
    expect(config).not.toBeNull();
    expect(config!.brands).toHaveLength(2);
    expect(config!.brands[0]).toEqual({
      key: "fillrate",
      displayName: "Fillrate",
      tagMapping: { "fillrate-lead": "fillrate" },
      tagPrefixes: { "fillrate-": "fillrate" },
      pageIds: ["111"],
      numbers: ["+16025550142"],
      personaNames: ["Samantha"]
    });
    expect(config!.brands[1]).toEqual({ key: "hq", displayName: "HQ", pageIds: ["222"] });
  });

  it("returns null for a missing config", () => {
    expect(parseBrandConfig(null)).toBeNull();
    expect(parseBrandConfig(undefined)).toBeNull();
    expect(parseBrandConfig("fillrate")).toBeNull();
    expect(parseBrandConfig(42)).toBeNull();
    expect(parseBrandConfig([])).toBeNull();
  });

  it("returns null when brands is missing or not an array", () => {
    expect(parseBrandConfig({})).toBeNull();
    expect(parseBrandConfig({ brands: "fillrate" })).toBeNull();
    expect(parseBrandConfig({ brands: [] })).toBeNull();
  });

  it("skips brand entries without a key or display name", () => {
    const config = parseBrandConfig({
      brands: [
        { displayName: "No key" },
        { key: "no-name" },
        { key: "  ", displayName: "Blank key" },
        { key: "fillrate", displayName: "Fillrate" }
      ]
    });
    expect(config!.brands).toHaveLength(1);
    expect(config!.brands[0].key).toBe("fillrate");
  });

  it("normalizes brand keys to lowercase and trims display names", () => {
    const config = parseBrandConfig({
      brands: [{ key: "  FillRate ", displayName: "  Fillrate  " }]
    });
    expect(config!.brands[0].key).toBe("fillrate");
    expect(config!.brands[0].displayName).toBe("Fillrate");
  });

  it("lowercases tag-mapping keys and values so tags match case-insensitively", () => {
    const config = parseBrandConfig({
      brands: [
        {
          key: "Fillrate",
          displayName: "Fillrate",
          tagMapping: { "Fillrate-Lead": "FillRate" },
          tagPrefixes: { "Fillrate-": "FillRate" }
        }
      ]
    });
    expect(config!.brands[0].tagMapping).toEqual({ "fillrate-lead": "fillrate" });
    expect(config!.brands[0].tagPrefixes).toEqual({ "fillrate-": "fillrate" });
  });

  it("drops mapping entries that point at a brand key with no definition", () => {
    const config = parseBrandConfig({
      brands: [
        {
          key: "fillrate",
          displayName: "Fillrate",
          tagMapping: { "fillrate-lead": "fillrate", "ghost-lead": "ghost" },
          tagPrefixes: { "fillrate-": "fillrate", "ghost-": "ghost" }
        }
      ]
    });
    expect(config!.brands[0].tagMapping).toEqual({ "fillrate-lead": "fillrate" });
    expect(config!.brands[0].tagPrefixes).toEqual({ "fillrate-": "fillrate" });
  });

  it("skips mapping entries with an empty key or a non-string value", () => {
    const config = parseBrandConfig({
      brands: [
        {
          key: "fillrate",
          displayName: "Fillrate",
          tagMapping: { "": "fillrate", "fillrate-lead": "fillrate", "bad": 42 }
        }
      ]
    });
    expect(config!.brands[0].tagMapping).toEqual({ "fillrate-lead": "fillrate" });
  });

  it("drops a mapping whose entries are all invalid", () => {
    const config = parseBrandConfig({
      brands: [
        {
          key: "fillrate",
          displayName: "Fillrate",
          tagMapping: { "": "fillrate", "bad": 42 },
          tagPrefixes: { "": "fillrate" }
        }
      ]
    });
    expect(config!.brands[0].tagMapping).toBeUndefined();
    expect(config!.brands[0].tagPrefixes).toBeUndefined();
  });

  it("drops a mapping object that becomes empty after pruning unknown brands", () => {
    const config = parseBrandConfig({
      brands: [
        {
          key: "fillrate",
          displayName: "Fillrate",
          tagMapping: { "ghost-lead": "ghost" },
          tagPrefixes: { "ghost-": "ghost" }
        }
      ]
    });
    expect(config!.brands[0].tagMapping).toBeUndefined();
    expect(config!.brands[0].tagPrefixes).toBeUndefined();
  });

  it("drops non-string array entries and empty arrays", () => {
    const config = parseBrandConfig({
      brands: [
        {
          key: "fillrate",
          displayName: "Fillrate",
          pageIds: ["111", 222, "  ", null],
          numbers: [],
          personaNames: ["Samantha", "", 7]
        }
      ]
    });
    expect(config!.brands[0].pageIds).toEqual(["111"]);
    expect(config!.brands[0].numbers).toBeUndefined();
    expect(config!.brands[0].personaNames).toEqual(["Samantha"]);
  });

  it("returns null when every brand entry is skipped", () => {
    expect(parseBrandConfig({ brands: [{ key: "x" }] })).toBeNull();
    expect(parseBrandConfig({ brands: ["fillrate"] })).toBeNull();
  });
});

describe("brandPersonaNames", () => {
  it("collects persona names across brands, deduplicated", () => {
    const config = parseBrandConfig({
      brands: [
        { key: "fillrate", displayName: "Fillrate", personaNames: ["Samantha"] },
        { key: "hq", displayName: "HQ", personaNames: ["Samantha", "Quinn"] }
      ]
    });
    expect(brandPersonaNames(config)).toEqual(["Samantha", "Quinn"]);
  });

  it("returns an empty list for a null config or brands without persona names", () => {
    expect(brandPersonaNames(null)).toEqual([]);
    expect(brandPersonaNames(parseBrandConfig(FILLRATE_CONFIG))).toEqual(["Samantha"]);
    expect(brandPersonaNames(parseBrandConfig({ brands: [{ key: "hq", displayName: "HQ" }] }))).toEqual(
      []
    );
  });
});
