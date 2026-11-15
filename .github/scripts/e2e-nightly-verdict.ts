/**
 * Decide whether an E2E Nightly run is red from the vitest JSON reports
 * of its two passes.
 *
 * Red only when the same test failed on both passes, or a pass that was
 * supposed to produce a report did not. A test that failed on only one
 * pass is a flake: named in the job summary and, when the job is red, in
 * the failure email. The process exit code is the job conclusion that
 * e2e-nightly-gate.sh reads on the next night. Exit 0 for flakes alone.
 * Exit 1 for a repeated test failure or a missing report.
 *
 * Pass 2 is the full suite (the workflow runs it). A file filter would
 * hide a test that failed only on pass 2, which is the flake this report
 * exists to name. Run 43735803185 is that shape.
 */

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const NON_FAILURE = new Set(["passed", "skipped", "pending", "todo", "disabled"]);

export const UNNAMED_RUN_FAILURE = "(vitest reported a failed run with no named test)";
export const SUITE_FAILURE_SUFFIX = "(suite failed before a named test)";

export interface VitestJsonReport {
  success?: unknown;
  testResults?: unknown;
}

export interface Flake {
  name: string;
  pass: 1 | 2;
}

/** `not-run` is only for a first pass whose process already exited 0. */
export type SecondPass =
  | { kind: "not-run" }
  | { kind: "missing" }
  | { kind: "report"; report: VitestJsonReport };

export interface NightlyVerdict {
  red: boolean;
  confirmed: string[];
  flakes: Flake[];
  reason: string;
}

function byName(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function repoRelative(filePath: string, root = process.cwd()): string {
  const norm = filePath.replaceAll("\\", "/");
  const base = root.replaceAll("\\", "/").replace(/\/+$/, "");
  if (base && (norm === base || norm.startsWith(`${base}/`))) {
    const rel = norm.slice(base.length).replace(/^\/+/, "");
    return rel || "(unknown file)";
  }
  const stripped = norm.replace(/^\.\//, "");
  return stripped || "(unknown file)";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function statusOf(value: unknown): string {
  return typeof value === "string" && value.length > 0 ? value : "failed";
}

function testLabel(assertion: Record<string, unknown>): string {
  if (typeof assertion.fullName === "string" && assertion.fullName.trim()) {
    return assertion.fullName.trim();
  }
  const ancestors = Array.isArray(assertion.ancestorTitles)
    ? assertion.ancestorTitles.filter((part): part is string => typeof part === "string" && part.length > 0)
    : [];
  const title = typeof assertion.title === "string" ? assertion.title.trim() : "";
  const joined = [...ancestors, title].filter(Boolean).join(" ");
  return joined || "(unnamed test)";
}

export function loadVitestReport(text: string): VitestJsonReport | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const record = asRecord(value);
  if (!record) return null;
  if (!Array.isArray(record.testResults) && typeof record.success !== "boolean") return null;
  return record;
}

/** Final vitest status per test. A retry that eventually passes is not a failure. */
export function failedTestNames(report: VitestJsonReport, root = process.cwd()): string[] {
  const names = new Set<string>();
  const files = Array.isArray(report.testResults) ? report.testResults : [];
  for (const entry of files) {
    const file = asRecord(entry);
    if (!file) continue;
    const filePath = repoRelative(typeof file.name === "string" ? file.name : "", root);
    const assertions = Array.isArray(file.assertionResults) ? file.assertionResults : [];
    let named = false;
    for (const entryAssertion of assertions) {
      const assertion = asRecord(entryAssertion);
      if (!assertion) continue;
      if (NON_FAILURE.has(statusOf(assertion.status))) continue;
      named = true;
      names.add(`${filePath} > ${testLabel(assertion)}`);
    }
    if (!named && file.status === "failed") {
      names.add(`${filePath} > ${SUITE_FAILURE_SUFFIX}`);
    }
  }
  if (names.size === 0 && report.success === false) names.add(UNNAMED_RUN_FAILURE);
  return [...names].sort(byName);
}

export function aggregateNightlyPasses(
  pass1: VitestJsonReport | null,
  pass2: SecondPass,
  root = process.cwd()
): NightlyVerdict {
  if (pass2.kind === "not-run") {
    return {
      red: false,
      confirmed: [],
      flakes: [],
      reason: "First pass passed. No second pass."
    };
  }

  const failed2 = pass2.kind === "report" ? failedTestNames(pass2.report, root) : [];
  if (pass1 === null) {
    return {
      red: true,
      confirmed: [],
      flakes: failed2.map((name) => ({ name, pass: 2 as const })),
      reason:
        pass2.kind === "missing"
          ? "Neither pass produced a vitest JSON report, so the run stays red."
          : "Pass 1 produced no vitest JSON report, so the run stays red."
    };
  }

  const failed1 = failedTestNames(pass1, root);
  if (pass2.kind === "missing") {
    return {
      red: true,
      confirmed: [],
      flakes: failed1.map((name) => ({ name, pass: 1 as const })),
      reason:
        "Pass 2 produced no vitest JSON report, so the run stays red. First-pass failures were not confirmed on a second pass."
    };
  }

  const set1 = new Set(failed1);
  const set2 = new Set(failed2);
  const confirmed = failed1.filter((name) => set2.has(name)).sort(byName);
  const flakes: Flake[] = [
    ...failed1.filter((name) => !set2.has(name)).map((name) => ({ name, pass: 1 as const })),
    ...failed2.filter((name) => !set1.has(name)).map((name) => ({ name, pass: 2 as const }))
  ];
  const red = confirmed.length > 0;
  let reason: string;
  if (red) reason = "A test failed on both passes.";
  else if (failed1.length === 0 && failed2.length === 0) reason = "Both passes passed.";
  else reason = "No test failed on both passes. Failures on only one pass are flakes.";
  return { red, confirmed, flakes, reason };
}

function closingLine(verdict: NightlyVerdict): string {
  if (!verdict.red) return "The run is green. A flake does not fail the nightly.";
  if (verdict.confirmed.length > 0) return "The run is red because a test failed on both passes.";
  return "The run is red because a pass did not produce a usable report, so the next nightly still retries.";
}

export function formatNightlyEmailDetail(verdict: NightlyVerdict): string {
  const lines: string[] = [verdict.reason];
  if (verdict.confirmed.length > 0) {
    lines.push("", "Failed on both passes:");
    for (const name of verdict.confirmed) lines.push(`- ${name}`);
  }
  if (verdict.flakes.length > 0) {
    lines.push("", "Flakes (failed on only one pass):");
    for (const flake of verdict.flakes) lines.push(`- pass ${flake.pass}: ${flake.name}`);
  }
  lines.push("", closingLine(verdict));
  return `${lines.join("\n")}\n`;
}

function mdCode(name: string): string {
  return name.replaceAll("`", "'");
}

export function formatNightlySummary(verdict: NightlyVerdict): string {
  const lines = ["### Nightly e2e verdict", "", verdict.reason];
  if (verdict.confirmed.length > 0) {
    lines.push("", "Failed on both passes:");
    for (const name of verdict.confirmed) lines.push(`- \`${mdCode(name)}\``);
  }
  if (verdict.flakes.length > 0) {
    lines.push("", "Flakes (failed on only one pass):");
    for (const flake of verdict.flakes) {
      lines.push(`- pass ${flake.pass}: \`${mdCode(flake.name)}\``);
    }
  }
  lines.push("", verdict.red ? "This run is red." : "This run is green.");
  return `${lines.join("\n")}\n`;
}

function workflowCommand(level: "notice" | "error", message: string): string {
  const safe = message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  return `::${level}::${safe}`;
}

export function formatNightlyNotices(verdict: NightlyVerdict): string[] {
  const lines: string[] = [];
  if (verdict.red && verdict.confirmed.length === 0) lines.push(workflowCommand("error", verdict.reason));
  for (const name of verdict.confirmed) {
    lines.push(workflowCommand("error", `Nightly confirmed failure (both passes): ${name}`));
  }
  for (const flake of verdict.flakes) {
    lines.push(workflowCommand("notice", `Nightly flake (pass ${flake.pass} only): ${flake.name}`));
  }
  return lines;
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index === -1 || index + 1 >= process.argv.length) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) return undefined;
  return value;
}

function readReportFile(path: string): VitestJsonReport | null {
  try {
    return loadVitestReport(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function main(): void {
  const pass1Path = arg("--pass1");
  if (!pass1Path) {
    console.error("e2e-nightly-verdict: --pass1 is required");
    process.exit(1);
  }
  const pass2Path = arg("--pass2");
  const askedForPass2 = process.argv.includes("--pass2");
  const pass1 = readReportFile(pass1Path);
  let pass2: SecondPass;
  if (!askedForPass2) pass2 = { kind: "not-run" };
  else if (!pass2Path) pass2 = { kind: "missing" };
  else {
    const report = readReportFile(pass2Path);
    pass2 = report ? { kind: "report", report } : { kind: "missing" };
  }

  const verdict = aggregateNightlyPasses(pass1, pass2);
  const summaryPath = arg("--summary");
  if (summaryPath) appendFileSync(summaryPath, formatNightlySummary(verdict));
  const emailPath = arg("--email");
  if (emailPath) writeFileSync(emailPath, formatNightlyEmailDetail(verdict));

  console.log(`e2e-nightly-verdict: ${verdict.red ? "red" : "green"}: ${verdict.reason}`);
  for (const line of formatNightlyNotices(verdict)) console.log(line);
  process.exit(verdict.red ? 1 : 0);
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(resolve(entry)).href) main();
