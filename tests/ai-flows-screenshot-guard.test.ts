import { describe, expect, it } from "vitest";
import {
  MAX_ATTACH_SCREENSHOTS,
  SCREENSHOT_REGISTRY_VAR,
  flowMediaSent,
  latestScreenshotPath,
  parseScreenshotRegistry,
  publishNamedScreenshot,
  selectScreenshotPaths,
  tenantScreenshotPath
} from "../supabase/functions/_shared/ai_flows/screenshot_guard";

/**
 * screenshot_path tenant guard: the var is worker-written in the normal
 * case, but it shares scope.vars with extraction outputs (whose VALUES
 * inbound text controls), so the consuming sinks accept only paths under
 * the run's own business prefix, a crafted value naming another tenant's
 * `businessId/runId/step-N.jpg` reads as "no screenshot".
 */

const BIZ = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

describe("tenantScreenshotPath", () => {
  it("passes the worker-written shape for this business", () => {
    expect(tenantScreenshotPath(BIZ, `${BIZ}/run-1/step-3.jpg`)).toBe(
      `${BIZ}/run-1/step-3.jpg`
    );
    expect(tenantScreenshotPath(BIZ, `  ${BIZ}/run-1/step-3-before.jpg  `)).toBe(
      `${BIZ}/run-1/step-3-before.jpg`
    );
  });

  it("rejects another tenant's path, prefix tricks, and traversal shapes", () => {
    expect(tenantScreenshotPath(BIZ, `${OTHER}/run-9/step-1.jpg`)).toBe("");
    // A path merely STARTING with the business id string but under a longer
    // segment must not pass ("<biz>x/..." is not "<biz>/...").
    expect(tenantScreenshotPath(BIZ, `${BIZ}x/run-1/step-1.jpg`)).toBe("");
    expect(tenantScreenshotPath(BIZ, `${BIZ}/../${OTHER}/run-9/step-1.jpg`)).toBe("");
    expect(tenantScreenshotPath(BIZ, `${BIZ}\\run-1\\step-1.jpg`)).toBe("");
  });

  it("treats non-strings and empties as no screenshot", () => {
    expect(tenantScreenshotPath(BIZ, undefined)).toBe("");
    expect(tenantScreenshotPath(BIZ, null)).toBe("");
    expect(tenantScreenshotPath(BIZ, 42)).toBe("");
    expect(tenantScreenshotPath(BIZ, "")).toBe("");
    expect(tenantScreenshotPath(BIZ, "   ")).toBe("");
  });
});

describe("latestScreenshotPath", () => {
  const run = "run-1";
  const shot = (step: string) => `${BIZ}/${run}/${step}`;

  it("keeps the later step, and the plain shot over that step's before variant", () => {
    expect(
      latestScreenshotPath(BIZ, [
        shot("step-2.jpg"),
        shot("step-4-before.jpg"),
        shot("step-3.jpg"),
        shot("step-3-before.png")
      ])
    ).toBe(shot("step-4-before.jpg"));
    expect(
      latestScreenshotPath(BIZ, [shot("step-3-before.jpg"), shot("step-3.jpg"), shot("step-1.jpeg")])
    ).toBe(shot("step-3.jpg"));
  });

  it("ignores another tenant, a non-image, and a non-string", () => {
    expect(
      latestScreenshotPath(BIZ, [
        `${OTHER}/run-9/step-9.jpg`,
        `${BIZ}/${run}/notes.txt`,
        null,
        shot("step-2.JPG")
      ])
    ).toBe(shot("step-2.JPG"));
    expect(latestScreenshotPath(BIZ, [])).toBe("");
  });
});

describe("flowMediaSent", () => {
  it("is true only when some url is a non-empty string", () => {
    expect(flowMediaSent(null)).toBe(false);
    expect(flowMediaSent(undefined)).toBe(false);
    expect(flowMediaSent([])).toBe(false);
    expect(flowMediaSent([null, ""])).toBe(false);
    expect(flowMediaSent([null, "https://signed.example/shot.jpg"])).toBe(true);
  });
});


describe("named screenshot registry", () => {
  const shot = (n: number) => `${BIZ}/run-1/step-${n}.jpg`;

  it("publishes in capture order, replaces in place, and clears on empty path", () => {
    let reg = publishNamedScreenshot(undefined, "lead_info", shot(1));
    reg = publishNamedScreenshot(reg, "houses", shot(3));
    reg = publishNamedScreenshot(reg, "more_info", shot(2));
    expect(parseScreenshotRegistry(reg)).toEqual([
      { name: "lead_info", path: shot(1) },
      { name: "houses", path: shot(3) },
      { name: "more_info", path: shot(2) }
    ]);
    // Re-publish keeps the original slot with the new path.
    reg = publishNamedScreenshot(reg, "houses", shot(4));
    expect(parseScreenshotRegistry(reg).map((e) => e.name)).toEqual([
      "lead_info",
      "houses",
      "more_info"
    ]);
    expect(parseScreenshotRegistry(reg)[1].path).toBe(shot(4));
    // A failed re-capture (empty path) removes the name entirely.
    reg = publishNamedScreenshot(reg, "houses", "");
    expect(parseScreenshotRegistry(reg).map((e) => e.name)).toEqual(["lead_info", "more_info"]);
    // Clearing a name that was never published leaves the registry unchanged.
    expect(publishNamedScreenshot(reg, "never_published", "   ")).toBe(reg);
    expect(SCREENSHOT_REGISTRY_VAR).toBe("__screenshot_paths");
  });

  it("parses tolerantly: malformed values and entries read as absent", () => {
    expect(parseScreenshotRegistry(undefined)).toEqual([]);
    expect(parseScreenshotRegistry("")).toEqual([]);
    expect(parseScreenshotRegistry("not json")).toEqual([]);
    expect(parseScreenshotRegistry("{}")).toEqual([]);
    expect(
      parseScreenshotRegistry([
        { name: "a", path: shot(1) },
        { name: "a", path: shot(2) },
        { name: "", path: shot(3) },
        { name: "b" },
        "junk",
        null,
        { name: " c ", path: ` ${shot(4)} ` }
      ])
    ).toEqual([
      { name: "a", path: shot(1) },
      { name: "c", path: shot(4) }
    ]);
  });

  it("caps the registry, dropping the oldest names", () => {
    let reg: string | undefined;
    for (let i = 1; i <= 12; i++) reg = publishNamedScreenshot(reg, `shot_${i}`, shot(i));
    const entries = parseScreenshotRegistry(reg);
    expect(entries).toHaveLength(10);
    expect(entries[0].name).toBe("shot_3");
    expect(entries[9].name).toBe("shot_12");
  });
});

describe("selectScreenshotPaths", () => {
  const shot = (n: number) => `${BIZ}/run-1/step-${n}.jpg`;
  const registry = JSON.stringify([
    { name: "lead_info", path: shot(1) },
    { name: "more_info", path: shot(2) },
    { name: "houses", path: shot(3) },
    { name: "extra", path: shot(4) }
  ]);

  it("undefined attach is the legacy single latest shot, tenant-guarded", () => {
    expect(selectScreenshotPaths(BIZ, registry, undefined, shot(3))).toEqual([shot(3)]);
    expect(selectScreenshotPaths(BIZ, registry, undefined, `${OTHER}/run-9/step-1.jpg`)).toEqual(
      []
    );
    expect(selectScreenshotPaths(BIZ, registry, undefined, "")).toEqual([]);
    expect(selectScreenshotPaths(BIZ, registry, undefined, undefined)).toEqual([]);
  });

  it("a name list attaches in list order, skipping missing names", () => {
    expect(
      selectScreenshotPaths(BIZ, registry, ["houses", "lead_info", "never_published"], shot(3))
    ).toEqual([shot(3), shot(1)]);
  });

  it('"all" attaches capture order capped at three, latest appended when unnamed', () => {
    expect(MAX_ATTACH_SCREENSHOTS).toBe(3);
    expect(selectScreenshotPaths(BIZ, registry, "all", shot(3))).toEqual([
      shot(1),
      shot(2),
      shot(3)
    ]);
    const two = JSON.stringify([
      { name: "lead_info", path: shot(1) },
      { name: "houses", path: shot(3) }
    ]);
    // Latest is the houses shot already: no duplicate.
    expect(selectScreenshotPaths(BIZ, two, "all", shot(3))).toEqual([shot(1), shot(3)]);
    // Latest came from a later unnamed step: appended last.
    expect(selectScreenshotPaths(BIZ, two, "all", shot(5))).toEqual([shot(1), shot(3), shot(5)]);
    // No registry at all: the unnamed latest still rides.
    expect(selectScreenshotPaths(BIZ, undefined, "all", shot(5))).toEqual([shot(5)]);
  });

  it("tenant guard drops crafted registry paths for another business", () => {
    const crafted = JSON.stringify([
      { name: "lead_info", path: `${OTHER}/run-9/step-1.jpg` },
      { name: "houses", path: shot(3) },
      { name: "sneaky", path: `${BIZ}/../${OTHER}/run-9/step-2.jpg` }
    ]);
    expect(selectScreenshotPaths(BIZ, crafted, ["lead_info", "houses", "sneaky"], "")).toEqual([
      shot(3)
    ]);
    expect(selectScreenshotPaths(BIZ, crafted, "all", "")).toEqual([shot(3)]);
  });

  it("dedupes identical paths under different names", () => {
    const dup = JSON.stringify([
      { name: "a", path: shot(1) },
      { name: "b", path: shot(1) }
    ]);
    expect(selectScreenshotPaths(BIZ, dup, ["a", "b"], "")).toEqual([shot(1)]);
  });
});
