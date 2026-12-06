import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FILE_FAILED_TO_RUN,
  decideNightlyVerdict,
  runCli,
  verdictAnnotations
} from "../.github/scripts/e2e-nightly-verdict";

/**
 * Run 43735803185, 2026-11-15. Pass 1 and pass 2 failed different tests.
 * The job went red because the verdict was the second pass's exit code.
 */
const CLEVER = "tests/e2e/clever-seller-name.e2e.test.ts";
const CLEVER_TITLE = "the self-name retry hint yields the seller on the new template";
const CLEVER_SUITE = "Clever second intro template: Donna 2026-07-31";
const BOOKING = "tests/e2e/sms-duplicate-replies.e2e.test.ts";
const BOOKING_TITLE =
  "tools available: books the pick itself, no refusal, no team deferral, no false booked claim";
const BOOKING_SUITE = "booking-pick negatives (PO block, PR #2205)";
const GREETING = "tests/e2e/business-name-greeting.e2e.test.ts";
const GREETING_TITLE = "still greets a real Spanish name";
const GREETING_SUITE = "business labels are not greeted as first names (live)";
const VOICE = "tests/e2e/voice-tools.e2e.test.ts";
const VOICE_TITLE = "a failed booking is never spoken of as booked, and no unconfirmed slot is booked";
const VOICE_SUITE = "voice booking failure (live model, real bridge declarations)";
const STABLE = "tests/e2e/voice-persona.e2e.test.ts";

interface Entry {
  file: string;
  ancestors: string[];
  title: string;
  status: string;
  failure?: string;
}

function report(entries: Entry[], extras: Record<string, unknown> = {}) {
  const byFile = new Map<string, Entry[]>();
  for (const entry of entries) {
    const list = byFile.get(entry.file) ?? [];
    list.push(entry);
    byFile.set(entry.file, list);
  }
  const testResults = [...byFile.entries()].map(([file, tests]) => ({
    name: `/repo/${file}`,
    status: tests.some((test) => test.status === "failed") ? "failed" : "passed",
    message: "",
    assertionResults: tests.map((test) => ({
      ancestorTitles: test.ancestors,
      title: test.title,
      fullName: [...test.ancestors, test.title].join(" "),
      status: test.status,
      failureMessages: test.failure ? [test.failure] : []
    }))
  }));
  const numFailedTests = entries.filter((entry) => entry.status === "failed").length;
  return {
    success: numFailedTests === 0,
    numFailedTests,
    numFailedTestSuites: testResults.filter((file) => file.status === "failed").length,
    testResults,
    ...extras
  };
}

function named(file: string, ancestors: string[], title: string, status: string, failure?: string): Entry {
  return { file, ancestors, title, status, failure };
}

const stable = named(STABLE, ["persona"], "uses the business name", "passed");

function incidentPasses() {
  const shared = [
    stable,
    named(CLEVER, [CLEVER_SUITE], "the sharpened description extracts the seller from the new template", "passed")
  ];
  const pass1 = report([
    ...shared,
    named(CLEVER, [CLEVER_SUITE], CLEVER_TITLE, "failed", "expected '' to be 'donna'"),
    named(BOOKING, [BOOKING_SUITE], BOOKING_TITLE, "failed", "expected reply not to contain 'someone from the team will confirm'"),
    named(GREETING, [GREETING_SUITE], GREETING_TITLE, "passed"),
    named(VOICE, [VOICE_SUITE], VOICE_TITLE, "passed")
  ]);
  const pass2 = report([
    ...shared,
    named(CLEVER, [CLEVER_SUITE], CLEVER_TITLE, "passed"),
    named(BOOKING, [BOOKING_SUITE], BOOKING_TITLE, "passed"),
    named(GREETING, [GREETING_SUITE], GREETING_TITLE, "failed", "expected 'Hi there!' to match /Mar[ií]a/"),
    named(VOICE, [VOICE_SUITE], VOICE_TITLE, "failed", "expected '2026-11-16T13:00:00.000Z' to be '2026-11-16T10:00:00.000Z'")
  ]);
  return { pass1, pass2 };
}

function names(items: { file: string; name: string }[]): string[] {
  return items.map((item) => `${item.file} > ${item.name}`).sort();
}

describe("decideNightlyVerdict", () => {
  it("treats run 43735803185 as flakes, because the two passes do not overlap", () => {
    const { pass1, pass2 } = incidentPasses();
    const verdict = decideNightlyVerdict(pass1, pass2, { pass1: 1, pass2: 1 });
    expect(verdict.red).toBe(false);
    expect(verdict.infra).toEqual([]);
    expect(verdict.persistent).toEqual([]);
    expect(names(verdict.flakes)).toEqual(
      [
        `${CLEVER} > ${CLEVER_SUITE} ${CLEVER_TITLE}`,
        `${BOOKING} > ${BOOKING_SUITE} ${BOOKING_TITLE}`,
        `${GREETING} > ${GREETING_SUITE} ${GREETING_TITLE}`,
        `${VOICE} > ${VOICE_SUITE} ${VOICE_TITLE}`
      ].sort()
    );
    expect(verdict.flakes.find((item) => item.file === CLEVER)?.pass1).toBe("failed");
    expect(verdict.flakes.find((item) => item.file === GREETING)?.pass2).toBe("failed");
    expect(verdict.summary).toContain("This job stays green.");
    expect(verdict.summary).toContain("Flakes failed on one pass only.");
    expect(verdict.summary).toContain("expected '' to be 'donna'");
    expect(verdict.summary).toContain(GREETING_TITLE);
    expect(verdict.summary).not.toContain("This job is red.");
    expect(verdict.summary.includes("\u2014")).toBe(false);
  });

  it("fails the job when the same test fails both passes, and still lists the flakes", () => {
    const pass1 = report([
      named(GREETING, [GREETING_SUITE], GREETING_TITLE, "failed", "no María"),
      named(CLEVER, [CLEVER_SUITE], CLEVER_TITLE, "failed", "empty")
    ]);
    const pass2 = report([
      named(GREETING, [GREETING_SUITE], GREETING_TITLE, "failed", "no María"),
      named(CLEVER, [CLEVER_SUITE], CLEVER_TITLE, "passed")
    ]);
    const verdict = decideNightlyVerdict(pass1, pass2);
    expect(verdict.red).toBe(true);
    expect(verdict.persistent.map((item) => item.file)).toEqual([GREETING]);
    expect(verdict.flakes.map((item) => item.file)).toEqual([CLEVER]);
    expect(verdict.summary).toContain("These tests failed on both passes.");
    expect(verdict.summary).toContain(CLEVER_TITLE);
  });

  it("counts a test missing from a pass as a failure, so a crash stays red", () => {
    const pass1 = report([
      named(GREETING, [GREETING_SUITE], GREETING_TITLE, "failed", "no María"),
      named(STABLE, ["persona"], "uses the business name", "passed")
    ]);
    const pass2 = report([named(STABLE, ["persona"], "uses the business name", "passed")]);
    const verdict = decideNightlyVerdict(pass1, pass2);
    expect(verdict.red).toBe(true);
    expect(verdict.persistent).toHaveLength(1);
    expect(verdict.persistent[0]?.pass1).toBe("failed");
    expect(verdict.persistent[0]?.pass2).toBe("missing");
    expect(verdict.summary).toContain("pass 2 missing, counted as failed");
    expect(verdict.flakes).toEqual([]);
  });

  it("treats a pass that omits a test the other pass passed as a one-pass flake", () => {
    const pass1 = report([named(GREETING, [GREETING_SUITE], GREETING_TITLE, "passed")]);
    const pass2 = report([named(STABLE, ["persona"], "uses the business name", "passed")]);
    const verdict = decideNightlyVerdict(pass1, pass2);
    expect(verdict.red).toBe(false);
    expect(verdict.persistent).toEqual([]);
    expect(verdict.flakes.map((item) => item.name).sort()).toEqual(
      [`${GREETING_SUITE} ${GREETING_TITLE}`, "persona uses the business name"].sort()
    );
  });

  it("fails the job when the same file crashes before collection on both passes", () => {
    const crashed = {
      success: false,
      numFailedTests: 0,
      numFailedTestSuites: 1,
      numTotalTests: 0,
      testResults: [
        {
          name: "/repo/tests/e2e/boom.e2e.test.ts",
          status: "failed",
          message: "boom collect",
          assertionResults: []
        }
      ]
    };
    const verdict = decideNightlyVerdict(crashed, crashed);
    expect(verdict.red).toBe(true);
    expect(verdict.persistent).toHaveLength(1);
    expect(verdict.persistent[0]?.name).toBe(FILE_FAILED_TO_RUN);
    expect(verdict.persistent[0]?.detail).toBe("boom collect");
    expect(verdict.flakes).toEqual([]);
  });

  it("does not turn a one-pass collection crash into a red file when the other pass ran the tests", () => {
    const pass1 = report([
      named(GREETING, [GREETING_SUITE], GREETING_TITLE, "passed"),
      named(GREETING, [GREETING_SUITE], "does not greet A & A as A", "failed", "greeted A")
    ]);
    const pass2 = {
      success: false,
      numFailedTests: 0,
      numFailedTestSuites: 1,
      testResults: [
        {
          name: `/repo/${GREETING}`,
          status: "failed",
          message: "worker exited",
          assertionResults: []
        }
      ]
    };
    const verdict = decideNightlyVerdict(pass1, pass2);
    expect(verdict.red).toBe(true);
    expect(verdict.persistent.map((item) => item.name)).toEqual([
      `${GREETING_SUITE} does not greet A & A as A`
    ]);
    expect(verdict.persistent[0]?.pass2).toBe("missing");
    const crash = verdict.flakes.find((item) => item.name === FILE_FAILED_TO_RUN);
    expect(crash?.pass2).toBe("failed");
    expect(crash?.pass1).toBe("passed");
    expect(verdict.flakes.some((item) => item.name.includes(GREETING_TITLE))).toBe(true);
  });

  it("treats a beforeAll crash (tests skipped, numFailedTests 0) as failures of those tests", () => {
    const hook = {
      success: false,
      numFailedTests: 0,
      numFailedTestSuites: 2,
      testResults: [
        {
          name: `/repo/${GREETING}`,
          status: "failed",
          message: "",
          assertionResults: [
            {
              ancestorTitles: [GREETING_SUITE],
              title: GREETING_TITLE,
              fullName: `${GREETING_SUITE} ${GREETING_TITLE}`,
              status: "skipped",
              failureMessages: []
            }
          ]
        }
      ]
    };
    const passed = report([named(GREETING, [GREETING_SUITE], GREETING_TITLE, "passed")]);
    const both = decideNightlyVerdict(hook, hook);
    expect(both.red).toBe(true);
    expect(both.persistent).toHaveLength(1);
    expect(both.infra).toEqual([]);

    const once = decideNightlyVerdict(hook, passed, { pass1: 1, pass2: 0 });
    expect(once.red).toBe(false);
    expect(once.flakes).toHaveLength(1);
    expect(once.flakes[0]?.pass1).toBe("failed");
    expect(once.infra).toEqual([]);
  });

  it("leaves an intentional skip alone when the file also has a real failure", () => {
    const file = {
      success: false,
      numFailedTests: 1,
      testResults: [
        {
          name: `/repo/${GREETING}`,
          status: "failed",
          message: "",
          assertionResults: [
            {
              ancestorTitles: [GREETING_SUITE],
              title: GREETING_TITLE,
              fullName: `${GREETING_SUITE} ${GREETING_TITLE}`,
              status: "failed",
              failureMessages: ["no María"]
            },
            {
              ancestorTitles: [GREETING_SUITE],
              title: "held for later",
              fullName: `${GREETING_SUITE} held for later`,
              status: "skipped",
              failureMessages: []
            }
          ]
        }
      ]
    };
    const verdict = decideNightlyVerdict(file, file);
    expect(verdict.persistent.map((item) => item.name)).toEqual([`${GREETING_SUITE} ${GREETING_TITLE}`]);
    expect(verdict.flakes).toEqual([]);
  });

  it("fails the job when a report is unusable, instead of treating every test as missing", () => {
    const good = report([named(GREETING, [GREETING_SUITE], GREETING_TITLE, "failed")]);
    expect(decideNightlyVerdict(null, good).red).toBe(true);
    expect(decideNightlyVerdict(null, good).persistent).toEqual([]);
    expect(decideNightlyVerdict(null, good).infra[0]).toContain("Pass 1 is not a JSON object");
    expect(decideNightlyVerdict({ testResults: [] }, good).infra.join("\n")).toContain(
      "Pass 1 collected no test files"
    );
    expect(decideNightlyVerdict({ success: false }, good).infra.join("\n")).toContain(
      "Pass 1 has no testResults array"
    );
  });

  it("fails the job when the process exit and the JSON report disagree", () => {
    const clean = report([named(STABLE, ["persona"], "uses the business name", "passed")]);
    const verdict = decideNightlyVerdict(clean, clean, { pass1: 1, pass2: 0 });
    expect(verdict.red).toBe(true);
    expect(verdict.infra[0]).toContain("Pass 1 exited 1");
    expect(verdict.persistent).toEqual([]);
  });

  it("does not call a real test failure an unexplained exit", () => {
    const { pass1, pass2 } = incidentPasses();
    const verdict = decideNightlyVerdict(pass1, pass2, { pass1: 1, pass2: 1 });
    expect(verdict.infra).toEqual([]);
  });

  it("fails the job when the report says it failed but no test failure can be named", () => {
    const lying = report([named(STABLE, ["persona"], "uses the business name", "passed")], {
      success: false
    });
    const clean = report([named(STABLE, ["persona"], "uses the business name", "passed")]);
    const verdict = decideNightlyVerdict(lying, clean);
    expect(verdict.red).toBe(true);
    expect(verdict.infra).toEqual(["Pass 1 reported a failure but no failed test was identified."]);
  });

  it("fails the job when pass 2 claims a failure no test explains, even if pass 1 only flaked", () => {
    // afterAll throws: the file is failed, every assertion passed, and
    // numFailedTests stays 0. Pass 1's named miss is a flake. That flake
    // must not hide the unnamed pass 2 failure.
    const pass1 = report([named(GREETING, [GREETING_SUITE], GREETING_TITLE, "failed", "no María")]);
    const pass2 = report([named(GREETING, [GREETING_SUITE], GREETING_TITLE, "passed")], {
      success: false,
      numFailedTests: 0,
      numFailedTestSuites: 1
    });
    const file = pass2.testResults[0] as { status: string; message: string };
    file.status = "failed";
    file.message = "afterAll hook failed";
    const verdict = decideNightlyVerdict(pass1, pass2, { pass1: 1, pass2: 1 });
    expect(verdict.red).toBe(true);
    expect(verdict.infra).toEqual(["Pass 2 reported a failure but no failed test was identified."]);
    expect(verdict.flakes.map((item) => item.file)).toEqual([GREETING]);
    expect(verdict.summary).toContain("Infra or gate failure. This job is red.");
    expect(verdict.summary).toContain(GREETING_TITLE);
  });

  it("treats an unknown assertion status as failed", () => {
    const odd = report([named(GREETING, [GREETING_SUITE], GREETING_TITLE, "broken")]);
    const passed = report([named(GREETING, [GREETING_SUITE], GREETING_TITLE, "passed")]);
    const verdict = decideNightlyVerdict(odd, passed);
    expect(verdict.red).toBe(false);
    expect(verdict.flakes[0]?.pass1).toBe("failed");
    const both = decideNightlyVerdict(odd, odd);
    expect(both.red).toBe(true);
  });

  it("escapes workflow-command characters in flake annotations", () => {
    const pass1 = report([
      named(GREETING, [GREETING_SUITE], "100% of the time\nline two", "failed")
    ]);
    const pass2 = report([named(GREETING, [GREETING_SUITE], "100% of the time\nline two", "passed")]);
    const verdict = decideNightlyVerdict(pass1, pass2);
    const lines = verdictAnnotations(verdict);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^::warning title=Nightly e2e flake::/);
    expect(lines[0]).toContain("%25");
    expect(lines[0]).toContain("%0A");
    expect(lines[0]?.includes("\n")).toBe(false);
    expect(lines.some((line) => line.startsWith("::error"))).toBe(false);
  });
});

describe("runCli", () => {
  it("writes the flake summary the email and the job summary share, and exits 0", () => {
    const { pass1, pass2 } = incidentPasses();
    const dir = mkdtempSync(join(tmpdir(), "e2e-verdict-"));
    const pass1Path = join(dir, "pass1.json");
    const pass2Path = join(dir, "pass2.json");
    writeFileSync(pass1Path, JSON.stringify(pass1));
    writeFileSync(pass2Path, JSON.stringify(pass2));
    const logged: string[] = [];
    const code = runCli([pass1Path, pass2Path, "1", "1"], {
      verdictPath: join(dir, "verdict.txt"),
      summaryPath: join(dir, "summary.md"),
      log: (line) => logged.push(line)
    });
    expect(code).toBe(0);
    const text = readFileSync(join(dir, "verdict.txt"), "utf8");
    expect(text).toBe(readFileSync(join(dir, "summary.md"), "utf8"));
    expect(text).toContain(CLEVER_TITLE);
    expect(text).toContain(BOOKING_TITLE);
    expect(text).toContain(GREETING_TITLE);
    expect(text).toContain(VOICE_TITLE);
    expect(text).toContain("This job stays green.");
    expect(logged.some((line) => line.startsWith("::warning "))).toBe(true);
    expect(logged.some((line) => line.startsWith("::error"))).toBe(false);
  });

  it("exits 1 and annotates an error when a test fails both passes", () => {
    const failed = report([named(GREETING, [GREETING_SUITE], GREETING_TITLE, "failed", "no María")]);
    const dir = mkdtempSync(join(tmpdir(), "e2e-verdict-"));
    const pass1Path = join(dir, "pass1.json");
    const pass2Path = join(dir, "pass2.json");
    writeFileSync(pass1Path, JSON.stringify(failed));
    writeFileSync(pass2Path, JSON.stringify(failed));
    const logged: string[] = [];
    const code = runCli([pass1Path, pass2Path, "1", "1"], {
      verdictPath: join(dir, "verdict.txt"),
      log: (line) => logged.push(line)
    });
    expect(code).toBe(1);
    expect(logged.some((line) => line.includes("::error") && line.includes(GREETING_TITLE))).toBe(true);
    expect(readFileSync(join(dir, "verdict.txt"), "utf8")).toContain("This job is red.");
  });

  it("exits 1 when a pass report cannot be read or is not JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "e2e-verdict-"));
    const pass2Path = join(dir, "pass2.json");
    writeFileSync(pass2Path, "{");
    const code = runCli([join(dir, "missing.json"), pass2Path], {
      verdictPath: join(dir, "verdict.txt"),
      log: () => {}
    });
    expect(code).toBe(1);
    const text = readFileSync(join(dir, "verdict.txt"), "utf8");
    expect(text).toContain("could not be read");
    expect(text).toContain("not valid JSON");
  });

  it("rejects a short argument list", () => {
    const dir = mkdtempSync(join(tmpdir(), "e2e-verdict-"));
    const code = runCli(["only-one.json"], {
      verdictPath: join(dir, "verdict.txt"),
      log: () => {}
    });
    expect(code).toBe(1);
    expect(readFileSync(join(dir, "verdict.txt"), "utf8")).toContain("Usage:");
  });
});

describe("nightly workflow wiring", () => {
  const workflow = readFileSync(".github/workflows/e2e-nightly.yml", "utf8");

  it("computes the verdict from two vitest JSON reports instead of the second exit code", () => {
    expect(workflow).toContain(
      "npm run test:e2e -- --reporter=default --reporter=json --outputFile.json=test-results/e2e-pass-1.json"
    );
    expect(workflow).toContain(
      "npm run test:e2e -- --reporter=default --reporter=json --outputFile.json=test-results/e2e-pass-2.json"
    );
    expect(workflow).toContain(
      'npx tsx .github/scripts/e2e-nightly-verdict.ts test-results/e2e-pass-1.json test-results/e2e-pass-2.json "$pass1" "$pass2"'
    );
    expect(workflow).toContain(
      "re-running the full suite once to separate a model wobble from real drift."
    );
    expect(workflow).toContain('VERDICT=$(cat "$VERDICT_FILE")');
    expect(workflow).toContain("--arg verdict");
    expect(workflow).toContain("e2e-nightly-verdict.txt");
  });

  it("retries the Spanish-name greeting by re-rolling the live call", () => {
    const src = readFileSync("tests/e2e/business-name-greeting.e2e.test.ts", "utf8");
    const beforeAll = src.slice(src.indexOf("beforeAll"), src.indexOf("it("));
    expect(beforeAll).not.toContain("María José Álvarez");
    const marker = 'it(\n    "still greets a real Spanish name"';
    const start = src.indexOf(marker);
    expect(start).toBeGreaterThan(0);
    const body = src.slice(start);
    expect(body).toContain("retry: 1");
    expect(body).toContain('greet("María José Álvarez")');
  });
});
