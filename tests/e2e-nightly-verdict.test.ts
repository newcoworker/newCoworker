import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SUITE_FAILURE_SUFFIX,
  UNNAMED_RUN_FAILURE,
  aggregateNightlyPasses,
  failedTestNames,
  formatNightlyEmailDetail,
  formatNightlyNotices,
  formatNightlySummary,
  loadVitestReport,
  repoRelative,
  type VitestJsonReport
} from "../.github/scripts/e2e-nightly-verdict";

/**
 * E2E Nightly used to fail the job whenever pass 2 exited non-zero.
 * Run 43735803185 failed different tests on each pass, and every one of
 * those tests passed on the other pass. The run is red only when the same
 * test failed both times. One-off names stay in the summary and the email.
 */

const ROOT = "/repo";
const EM_DASH = "\u2014";

const sandboxes: string[] = [];
afterEach(() => {
  for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function report(
  files: Array<{
    name: string;
    status?: "passed" | "failed";
    success?: boolean;
    tests?: Array<{ fullName?: string; title?: string; ancestorTitles?: string[]; status: string }>;
  }>,
  success?: boolean
): VitestJsonReport {
  const testResults = files.map((file) => {
    const tests = file.tests ?? [];
    const anyFailed = tests.some((test) => test.status === "failed") || file.status === "failed";
    return {
      name: file.name,
      status: file.status ?? (anyFailed ? "failed" : "passed"),
      assertionResults: tests.map((test) => ({
        fullName: test.fullName,
        title: test.title,
        ancestorTitles: test.ancestorTitles,
        status: test.status,
        failureMessages: test.status === "failed" ? ["boom"] : []
      }))
    };
  });
  const failed = testResults.some((file) => file.status === "failed");
  return { success: success ?? !failed, testResults };
}

function file(name: string): string {
  return `${ROOT}/${name}`;
}

describe("repoRelative", () => {
  it("strips the runner checkout prefix and keeps an already-relative path", () => {
    expect(repoRelative(`${ROOT}/tests/e2e/a.e2e.test.ts`, ROOT)).toBe("tests/e2e/a.e2e.test.ts");
    expect(repoRelative("tests/e2e/a.e2e.test.ts", ROOT)).toBe("tests/e2e/a.e2e.test.ts");
    expect(repoRelative("C:\\repo\\tests\\e2e\\a.e2e.test.ts", "C:\\repo")).toBe("tests/e2e/a.e2e.test.ts");
  });
});

describe("failedTestNames", () => {
  it("counts a failed assertion and ignores passed and skipped ones", () => {
    const names = failedTestNames(
      report([
        {
          name: file("tests/e2e/a.e2e.test.ts"),
          tests: [
            { fullName: "suite kept", status: "passed" },
            { fullName: "suite dropped", status: "skipped" },
            { fullName: "suite broke", status: "failed" }
          ]
        }
      ]),
      ROOT
    );
    expect(names).toEqual(["tests/e2e/a.e2e.test.ts > suite broke"]);
  });

  it("builds the label from ancestors when fullName is absent", () => {
    const names = failedTestNames(
      report([
        {
          name: file("tests/e2e/a.e2e.test.ts"),
          tests: [{ ancestorTitles: ["outer", "inner"], title: "case", status: "failed" }]
        }
      ]),
      ROOT
    );
    expect(names).toEqual(["tests/e2e/a.e2e.test.ts > outer inner case"]);
  });

  it("treats an unknown status as a failure", () => {
    const names = failedTestNames(
      report([
        {
          name: file("tests/e2e/a.e2e.test.ts"),
          tests: [{ fullName: "odd", status: "broken" }]
        }
      ]),
      ROOT
    );
    expect(names).toEqual(["tests/e2e/a.e2e.test.ts > odd"]);
  });

  it("names a file whose hook failed before any test result", () => {
    // vitest JSON for a beforeAll throw: file status failed, tests skipped,
    // numFailedTests 0, success false.
    const names = failedTestNames(
      report(
        [
          {
            name: file("tests/e2e/a.e2e.test.ts"),
            status: "failed",
            tests: [{ fullName: "suite child", status: "skipped" }]
          }
        ],
        false
      ),
      ROOT
    );
    expect(names).toEqual([`tests/e2e/a.e2e.test.ts > ${SUITE_FAILURE_SUFFIX}`]);
  });

  it("does not add a suite identity when a named test in that file failed", () => {
    const names = failedTestNames(
      report([
        {
          name: file("tests/e2e/a.e2e.test.ts"),
          status: "failed",
          tests: [
            { fullName: "one", status: "failed" },
            { fullName: "two", status: "passed" }
          ]
        }
      ]),
      ROOT
    );
    expect(names).toEqual(["tests/e2e/a.e2e.test.ts > one"]);
  });

  it("names a failed run that listed no tests", () => {
    expect(failedTestNames({ success: false, testResults: [] }, ROOT)).toEqual([UNNAMED_RUN_FAILURE]);
  });
});

describe("loadVitestReport", () => {
  it("accepts a vitest JSON object and rejects garbage", () => {
    expect(loadVitestReport('{"success":true,"testResults":[]}')?.success).toBe(true);
    expect(loadVitestReport("not json")).toBeNull();
    expect(loadVitestReport("[]")).toBeNull();
    expect(loadVitestReport('{"foo":1}')).toBeNull();
  });
});

describe("aggregateNightlyPasses", () => {
  const clever = report([
    {
      name: file("tests/e2e/clever-seller-name.e2e.test.ts"),
      tests: [{ fullName: "seller name", status: "failed" }]
    },
    {
      name: file("tests/e2e/sms-duplicate-replies.e2e.test.ts"),
      tests: [{ fullName: "booking pick", status: "failed" }]
    },
    {
      name: file("tests/e2e/business-name-greeting.e2e.test.ts"),
      tests: [{ fullName: "still greets a real Spanish name", status: "passed" }]
    },
    {
      name: file("tests/e2e/voice-tools.e2e.test.ts"),
      tests: [{ fullName: "wrong slot", status: "passed" }]
    }
  ]);
  const other = report([
    {
      name: file("tests/e2e/clever-seller-name.e2e.test.ts"),
      tests: [{ fullName: "seller name", status: "passed" }]
    },
    {
      name: file("tests/e2e/sms-duplicate-replies.e2e.test.ts"),
      tests: [{ fullName: "booking pick", status: "passed" }]
    },
    {
      name: file("tests/e2e/business-name-greeting.e2e.test.ts"),
      tests: [{ fullName: "still greets a real Spanish name", status: "failed" }]
    },
    {
      name: file("tests/e2e/voice-tools.e2e.test.ts"),
      tests: [{ fullName: "wrong slot", status: "failed" }]
    }
  ]);

  it("stays green when each pass fails different tests, and names every flake", () => {
    const verdict = aggregateNightlyPasses(clever, { kind: "report", report: other }, ROOT);
    expect(verdict.red).toBe(false);
    expect(verdict.confirmed).toEqual([]);
    expect(verdict.flakes).toEqual([
      { pass: 1, name: "tests/e2e/clever-seller-name.e2e.test.ts > seller name" },
      { pass: 1, name: "tests/e2e/sms-duplicate-replies.e2e.test.ts > booking pick" },
      { pass: 2, name: "tests/e2e/business-name-greeting.e2e.test.ts > still greets a real Spanish name" },
      { pass: 2, name: "tests/e2e/voice-tools.e2e.test.ts > wrong slot" }
    ]);
  });

  it("is red when the same test failed on both passes, and still lists the one-off", () => {
    const pass1 = report([
      {
        name: file("tests/e2e/a.e2e.test.ts"),
        tests: [
          { fullName: "repeated", status: "failed" },
          { fullName: "only once", status: "failed" }
        ]
      }
    ]);
    const pass2 = report([
      {
        name: file("tests/e2e/a.e2e.test.ts"),
        tests: [
          { fullName: "repeated", status: "failed" },
          { fullName: "only once", status: "passed" }
        ]
      },
      {
        name: file("tests/e2e/b.e2e.test.ts"),
        tests: [{ fullName: "other pass", status: "failed" }]
      }
    ]);
    const verdict = aggregateNightlyPasses(pass1, { kind: "report", report: pass2 }, ROOT);
    expect(verdict.red).toBe(true);
    expect(verdict.confirmed).toEqual(["tests/e2e/a.e2e.test.ts > repeated"]);
    expect(verdict.flakes).toEqual([
      { pass: 1, name: "tests/e2e/a.e2e.test.ts > only once" },
      { pass: 2, name: "tests/e2e/b.e2e.test.ts > other pass" }
    ]);
  });

  it("does not treat two different failures in the same file as one repeated failure", () => {
    const pass1 = report([
      {
        name: file("tests/e2e/a.e2e.test.ts"),
        status: "failed",
        tests: [
          { fullName: "one", status: "failed" },
          { fullName: "two", status: "passed" }
        ]
      }
    ]);
    const pass2 = report([
      {
        name: file("tests/e2e/a.e2e.test.ts"),
        status: "failed",
        tests: [
          { fullName: "one", status: "passed" },
          { fullName: "two", status: "failed" }
        ]
      }
    ]);
    const verdict = aggregateNightlyPasses(pass1, { kind: "report", report: pass2 }, ROOT);
    expect(verdict.red).toBe(false);
    expect(verdict.confirmed).toEqual([]);
    expect(verdict.flakes.map((flake) => flake.name)).toEqual([
      "tests/e2e/a.e2e.test.ts > one",
      "tests/e2e/a.e2e.test.ts > two"
    ]);
  });

  it("is red when the same file fails its hook on both passes", () => {
    const hook = report(
      [
        {
          name: file("tests/e2e/a.e2e.test.ts"),
          status: "failed",
          tests: [{ fullName: "child", status: "skipped" }]
        }
      ],
      false
    );
    const verdict = aggregateNightlyPasses(hook, { kind: "report", report: hook }, ROOT);
    expect(verdict.red).toBe(true);
    expect(verdict.confirmed).toEqual([`tests/e2e/a.e2e.test.ts > ${SUITE_FAILURE_SUFFIX}`]);
  });

  it("matches the same test when the reports use absolute paths", () => {
    const failed = report([
      { name: file("tests/e2e/a.e2e.test.ts"), tests: [{ fullName: "same", status: "failed" }] }
    ]);
    const verdict = aggregateNightlyPasses(failed, { kind: "report", report: failed }, ROOT);
    expect(verdict.confirmed).toEqual(["tests/e2e/a.e2e.test.ts > same"]);
  });

  it("stays green when the first pass is the whole story", () => {
    const failed = report([
      { name: file("tests/e2e/a.e2e.test.ts"), tests: [{ fullName: "same", status: "failed" }] }
    ]);
    const verdict = aggregateNightlyPasses(failed, { kind: "not-run" }, ROOT);
    expect(verdict.red).toBe(false);
    expect(verdict.flakes).toEqual([]);
    expect(verdict.reason).toBe("First pass passed. No second pass.");
  });

  it("stays red when pass 2 wrote no report, without calling pass 1 failures confirmed", () => {
    const failed = report([
      { name: file("tests/e2e/a.e2e.test.ts"), tests: [{ fullName: "same", status: "failed" }] }
    ]);
    const verdict = aggregateNightlyPasses(failed, { kind: "missing" }, ROOT);
    expect(verdict.red).toBe(true);
    expect(verdict.confirmed).toEqual([]);
    expect(verdict.flakes).toEqual([{ pass: 1, name: "tests/e2e/a.e2e.test.ts > same" }]);
    expect(verdict.reason).toContain("Pass 2 produced no vitest JSON report");
  });

  it("stays red when pass 1 wrote no report", () => {
    const pass2 = report([
      { name: file("tests/e2e/a.e2e.test.ts"), tests: [{ fullName: "later", status: "failed" }] }
    ]);
    const verdict = aggregateNightlyPasses(null, { kind: "report", report: pass2 }, ROOT);
    expect(verdict.red).toBe(true);
    expect(verdict.confirmed).toEqual([]);
    expect(verdict.flakes).toEqual([{ pass: 2, name: "tests/e2e/a.e2e.test.ts > later" }]);
  });

  it("stays red when neither pass wrote a report", () => {
    const verdict = aggregateNightlyPasses(null, { kind: "missing" }, ROOT);
    expect(verdict.red).toBe(true);
    expect(verdict.confirmed).toEqual([]);
    expect(verdict.flakes).toEqual([]);
  });

  it("is green when both passes passed", () => {
    const clean = report([
      { name: file("tests/e2e/a.e2e.test.ts"), tests: [{ fullName: "ok", status: "passed" }] }
    ]);
    const verdict = aggregateNightlyPasses(clean, { kind: "report", report: clean }, ROOT);
    expect(verdict.red).toBe(false);
    expect(verdict.reason).toBe("Both passes passed.");
  });
});

describe("nightly verdict text", () => {
  it("puts flake names in the summary and the email, with no em dash", () => {
    const verdict = aggregateNightlyPasses(
      report([{ name: file("tests/e2e/a.e2e.test.ts"), tests: [{ fullName: "one", status: "failed" }] }]),
      {
        kind: "report",
        report: report([
          { name: file("tests/e2e/a.e2e.test.ts"), tests: [{ fullName: "one", status: "passed" }] },
          { name: file("tests/e2e/b.e2e.test.ts"), tests: [{ fullName: "two", status: "failed" }] }
        ])
      },
      ROOT
    );
    const email = formatNightlyEmailDetail(verdict);
    const summary = formatNightlySummary(verdict);
    expect(email).toContain("pass 1: tests/e2e/a.e2e.test.ts > one");
    expect(email).toContain("pass 2: tests/e2e/b.e2e.test.ts > two");
    expect(email).toContain("The run is green.");
    expect(summary).toContain("### Nightly e2e verdict");
    expect(summary).toContain("`tests/e2e/a.e2e.test.ts > one`");
    expect(summary).toContain("This run is green.");
    expect(email.includes(EM_DASH)).toBe(false);
    expect(summary.includes(EM_DASH)).toBe(false);
    expect(formatNightlyNotices(verdict)).toEqual([
      "::notice::Nightly flake (pass 1 only): tests/e2e/a.e2e.test.ts > one",
      "::notice::Nightly flake (pass 2 only): tests/e2e/b.e2e.test.ts > two"
    ]);
  });

  it("names a confirmed failure in the email and escapes notice text", () => {
    const verdict = aggregateNightlyPasses(
      report([
        { name: file("tests/e2e/a.e2e.test.ts"), tests: [{ fullName: "100% line\nnext", status: "failed" }] }
      ]),
      {
        kind: "report",
        report: report([
          { name: file("tests/e2e/a.e2e.test.ts"), tests: [{ fullName: "100% line\nnext", status: "failed" }] }
        ])
      },
      ROOT
    );
    expect(verdict.red).toBe(true);
    expect(formatNightlyEmailDetail(verdict)).toContain("Failed on both passes:");
    expect(formatNightlyEmailDetail(verdict)).toContain("tests/e2e/a.e2e.test.ts > 100% line\nnext");
    expect(formatNightlyNotices(verdict)).toEqual([
      "::error::Nightly confirmed failure (both passes): tests/e2e/a.e2e.test.ts > 100%25 line%0Anext"
    ]);
  });
});

describe("e2e-nightly-verdict CLI", () => {
  const tsx = join(__dirname, "..", "node_modules", "tsx", "dist", "cli.mjs");
  const script = join(__dirname, "..", ".github", "scripts", "e2e-nightly-verdict.ts");

  function writeReport(dir: string, name: string, body: VitestJsonReport | string): string {
    const path = join(dir, name);
    writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
    return path;
  }

  function cwdReport(fullName: string, status: string, fileName: string): VitestJsonReport {
    return report([
      {
        name: join(process.cwd(), "tests/e2e", fileName),
        tests: [{ fullName, status }]
      }
    ]);
  }

  function run(args: string[]): { status: number | null; stdout: string; summary: string; email: string } {
    const dir = mkdtempSync(join(tmpdir(), "e2e-nightly-verdict-"));
    sandboxes.push(dir);
    const summary = join(dir, "summary.md");
    const email = join(dir, "email.txt");
    const result = spawnSync(process.execPath, [tsx, script, ...args, "--summary", summary, "--email", email], {
      encoding: "utf8"
    });
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      summary: readFileSync(summary, "utf8"),
      email: readFileSync(email, "utf8")
    };
  }

  it("exits 0 for the two-pass mismatch and writes both reports", () => {
    const dir = mkdtempSync(join(tmpdir(), "e2e-nightly-verdict-"));
    sandboxes.push(dir);
    const pass1 = writeReport(dir, "pass1.json", cwdReport("one", "failed", "a.e2e.test.ts"));
    const pass2 = writeReport(dir, "pass2.json", cwdReport("two", "failed", "b.e2e.test.ts"));
    const summary = join(dir, "summary.md");
    const email = join(dir, "email.txt");
    const result = spawnSync(
      process.execPath,
      [tsx, script, "--pass1", pass1, "--pass2", pass2, "--summary", summary, "--email", email],
      { encoding: "utf8" }
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("::notice::Nightly flake (pass 1 only):");
    expect(result.stdout).toContain("tests/e2e/a.e2e.test.ts > one");
    expect(readFileSync(summary, "utf8")).toContain("tests/e2e/b.e2e.test.ts > two");
    expect(readFileSync(email, "utf8")).toContain("tests/e2e/a.e2e.test.ts > one");
    expect(readFileSync(email, "utf8")).toContain("The run is green.");
  });

  it("exits 1 when the same test failed on both passes", () => {
    const dir = mkdtempSync(join(tmpdir(), "e2e-nightly-verdict-"));
    sandboxes.push(dir);
    const body = cwdReport("same", "failed", "a.e2e.test.ts");
    const ran = run([
      "--pass1",
      writeReport(dir, "pass1.json", body),
      "--pass2",
      writeReport(dir, "pass2.json", body)
    ]);
    expect(ran.status).toBe(1);
    expect(ran.email).toContain("Failed on both passes:");
    expect(ran.email).toContain("tests/e2e/a.e2e.test.ts > same");
    expect(ran.stdout).toContain("::error::Nightly confirmed failure (both passes):");
  });

  it("exits 1 when pass 2 is not JSON, which keeps the gate on a real failure", () => {
    const dir = mkdtempSync(join(tmpdir(), "e2e-nightly-verdict-"));
    sandboxes.push(dir);
    const ran = run([
      "--pass1",
      writeReport(dir, "pass1.json", cwdReport("same", "failed", "a.e2e.test.ts")),
      "--pass2",
      writeReport(dir, "pass2.json", "not a report")
    ]);
    expect(ran.status).toBe(1);
    expect(ran.email).toContain("Pass 2 produced no vitest JSON report");
    expect(ran.email).not.toContain("Failed on both passes:");
  });

  it("exits 0 when only pass 1 is given", () => {
    const dir = mkdtempSync(join(tmpdir(), "e2e-nightly-verdict-"));
    sandboxes.push(dir);
    const ran = run(["--pass1", writeReport(dir, "pass1.json", cwdReport("ok", "passed", "a.e2e.test.ts"))]);
    expect(ran.status).toBe(0);
    expect(ran.summary).toContain("First pass passed. No second pass.");
  });
});

describe("nightly workflow wiring", () => {
  it("re-runs the full suite and decides the job conclusion in the verdict script", () => {
    const yml = readFileSync(join(__dirname, "..", ".github", "workflows", "e2e-nightly.yml"), "utf8");
    expect(yml).toContain(".github/scripts/e2e-nightly-verdict.ts");
    expect(yml).toContain("--pass2");
    expect(yml.match(/npm run test:e2e --/g)).toHaveLength(2);
    expect(yml).not.toContain("testNamePattern");
    expect(yml).toContain("e2e-nightly-email.txt");
  });

  it("retries the Spanish-name greeting from inside the test", () => {
    const src = readFileSync(join(__dirname, "e2e", "business-name-greeting.e2e.test.ts"), "utf8");
    const start = src.indexOf("still greets a real Spanish name");
    expect(start).toBeGreaterThan(0);
    const window = src.slice(start, start + 600);
    expect(window).toContain("retry: 1");
    expect(window).toContain('greet("María José Álvarez")');
    expect(src.slice(0, start)).not.toContain('greet("María José Álvarez")');
  });
});
