/**
 * Nightly e2e verdict. A test is red only when it fails both full-suite
 * passes. A one-pass miss is a flake: a warning annotation and a line in
 * the failure/flake summary, not a failed job.
 *
 * WHY AN INTERSECTION. The workflow reruns the whole suite once when the
 * first pass fails, to separate a model wobble from real drift. The old
 * verdict was the second pass's exit code, so two passes that failed
 * different tests still paged the admin. Run 43735803185 (2026-11-15) did
 * that: pass 1 failed clever-seller-name and sms-duplicate-replies
 * booking-pick, pass 2 failed business-name-greeting (María) and
 * voice-tools (wrong slot), and nothing failed both.
 *
 * A test missing from a pass counts as a failure on that pass. A worker
 * crash that drops the test must not look like a flake of the pass that
 * did run it. A pass that produces no usable vitest JSON report is infra
 * and fails the job on its own: there is nothing to intersect.
 *
 * Vitest's JSON reporter marks a beforeAll throw as a failed file whose
 * tests are "skipped" and whose numFailedTests stays 0. Those skips are
 * failures. A file that failed with no assertions at all (it threw while
 * being collected) is one synthetic failure, `<file failed to run>`, so
 * the same crash on both passes is still red.
 */

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Identity of a file that threw before any test was collected. */
export const FILE_FAILED_TO_RUN = "<file failed to run>";

export type PassStatus = "passed" | "failed" | "skipped" | "missing";

export interface VerdictItem {
  file: string;
  name: string;
  pass1: PassStatus;
  pass2: PassStatus;
  /** First line of the assertion or file error, when the report had one. */
  detail?: string;
}

export interface NightlyVerdict {
  /** True when a test failed both passes, or a pass is unusable infra. */
  red: boolean;
  infra: string[];
  persistent: VerdictItem[];
  flakes: VerdictItem[];
  summary: string;
}

export interface PassExits {
  pass1?: number;
  pass2?: number;
}

export interface CliIo {
  verdictPath: string;
  summaryPath?: string;
  log: (line: string) => void;
}

interface VitestAssertion {
  ancestorTitles?: string[];
  fullName?: string;
  status?: string;
  title?: string;
  failureMessages?: string[] | null;
}

interface VitestFileResult {
  name?: string;
  status?: string;
  message?: string;
  assertionResults?: VitestAssertion[];
}

interface VitestJsonReport {
  success?: boolean;
  numFailedTests?: number;
  numFailedTestSuites?: number;
  testResults?: VitestFileResult[];
}

interface Row {
  file: string;
  name: string;
  status: "passed" | "failed" | "skipped";
  detail?: string;
}

export function displayFile(name: string): string {
  const norm = name.replaceAll("\\", "/");
  const e2e = norm.lastIndexOf("/tests/e2e/");
  if (e2e >= 0) return norm.slice(e2e + 1);
  const tests = norm.lastIndexOf("/tests/");
  if (tests >= 0) return norm.slice(tests + 1);
  const slash = norm.lastIndexOf("/");
  return slash >= 0 ? norm.slice(slash + 1) : norm;
}

export function escapeWorkflowData(text: string): string {
  return text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

function isFailing(status: PassStatus): boolean {
  return status === "failed" || status === "missing";
}

function normalizeStatus(status: string | undefined): "passed" | "failed" | "skipped" {
  if (status === "passed") return "passed";
  if (status === "skipped" || status === "pending" || status === "todo") return "skipped";
  // Unknown, including a missing status, counts as failed so a new reporter
  // value cannot hide a red test.
  return "failed";
}

function firstLine(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const stripped = text.replaceAll(/\u001b\[[0-9;]*m/g, "");
  const line = stripped
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find(Boolean);
  if (!line) return undefined;
  return line.length > 180 ? `${line.slice(0, 177)}...` : line;
}

function assertionName(assertion: VitestAssertion): string {
  const full = assertion.fullName?.trim();
  if (full) return full;
  const parts = [...(assertion.ancestorTitles ?? []), assertion.title ?? ""]
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.join(" ") || "(unnamed test)";
}

function rowKey(file: string, name: string): string {
  return `${file}\n${name}`;
}

function collect(report: VitestJsonReport): Map<string, Row> {
  const map = new Map<string, Row>();
  for (const file of report.testResults ?? []) {
    if (!file || typeof file !== "object") continue;
    const filePath = displayFile(typeof file.name === "string" ? file.name : "(unknown file)");
    const assertions = Array.isArray(file.assertionResults) ? file.assertionResults : [];
    const normalized = assertions
      .filter((assertion): assertion is VitestAssertion => Boolean(assertion) && typeof assertion === "object")
      .map((assertion) => ({ assertion, status: normalizeStatus(assertion.status) }));
    const anyFailed = normalized.some((entry) => entry.status === "failed");
    // beforeAll throws land here: the file is failed, every test is skipped,
    // and numFailedTests is 0. Promote those skips. A file that also has a
    // real failed assertion keeps its intentional skips as skips.
    const promoteSkips = file.status === "failed" && !anyFailed && normalized.length > 0;

    if (normalized.length === 0) {
      if (file.status === "failed") {
        map.set(rowKey(filePath, FILE_FAILED_TO_RUN), {
          file: filePath,
          name: FILE_FAILED_TO_RUN,
          status: "failed",
          detail: firstLine(file.message)
        });
      }
      continue;
    }

    for (const { assertion, status } of normalized) {
      const finalStatus = promoteSkips && status === "skipped" ? "failed" : status;
      const name = assertionName(assertion);
      const detail =
        finalStatus === "failed" ? firstLine(assertion.failureMessages?.[0] ?? undefined) : undefined;
      map.set(rowKey(filePath, name), { file: filePath, name, status: finalStatus, detail });
    }
  }
  return map;
}

function fileRan(rows: Map<string, Row>, file: string): boolean {
  for (const row of rows.values()) {
    if (row.file === file && row.name !== FILE_FAILED_TO_RUN) return true;
  }
  return false;
}

function merge(pass1: Map<string, Row>, pass2: Map<string, Row>): VerdictItem[] {
  const items: VerdictItem[] = [];
  const ids = new Set([...pass1.keys(), ...pass2.keys()]);
  for (const id of ids) {
    const left = pass1.get(id);
    const right = pass2.get(id);
    const file = (left ?? right)!.file;
    const name = (left ?? right)!.name;
    let status1: PassStatus = left?.status ?? "missing";
    let status2: PassStatus = right?.status ?? "missing";
    // A collection crash is a one-pass flake when the other pass actually
    // ran the file. The individual tests carry missing=failed on their own.
    // Treating the synthetic row as missing on the pass that ran the file
    // would make every one-pass crash red.
    if (name === FILE_FAILED_TO_RUN) {
      if (!left && fileRan(pass1, file)) status1 = "passed";
      if (!right && fileRan(pass2, file)) status2 = "passed";
    }
    const details = [left?.detail, right?.detail].filter((detail): detail is string => Boolean(detail));
    items.push({
      file,
      name,
      pass1: status1,
      pass2: status2,
      detail: details.length > 0 ? [...new Set(details)].join(" | ") : undefined
    });
  }
  return items;
}

function byName(a: VerdictItem, b: VerdictItem): number {
  return a.file.localeCompare(b.file) || a.name.localeCompare(b.name);
}

function flakeOrder(a: VerdictItem, b: VerdictItem): number {
  const passA = isFailing(a.pass1) ? 1 : 2;
  const passB = isFailing(b.pass1) ? 1 : 2;
  return passA - passB || byName(a, b);
}

function parseReport(value: unknown, label: string): { report?: VitestJsonReport; infra?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { infra: `${label} is not a JSON object.` };
  }
  const report = value as VitestJsonReport;
  if (!Array.isArray(report.testResults)) {
    return { infra: `${label} has no testResults array.` };
  }
  if (report.testResults.length === 0) {
    return { infra: `${label} collected no test files.` };
  }
  return { report };
}

function reportClaimsFailure(report: VitestJsonReport): boolean {
  return report.success === false || (report.numFailedTests ?? 0) > 0 || (report.numFailedTestSuites ?? 0) > 0;
}

function unexplainedExit(
  label: string,
  code: number | undefined,
  report: VitestJsonReport,
  sawFailure: boolean
): string | null {
  if (code === undefined || code === 0) return null;
  if (sawFailure || reportClaimsFailure(report)) return null;
  return `${label} exited ${code} but the JSON report shows no failed test.`;
}

function sidePhrase(status: PassStatus, pass: 1 | 2): string {
  if (status === "missing") return `pass ${pass} missing, counted as failed`;
  if (status === "failed") return `pass ${pass} failed`;
  if (status === "passed") return `pass ${pass} passed`;
  return `pass ${pass} skipped`;
}

function formatItem(item: VerdictItem): string {
  const detail = item.detail ? `: ${item.detail}` : "";
  return `\`${item.file}\` > ${item.name} (${sidePhrase(item.pass1, 1)}, ${sidePhrase(item.pass2, 2)})${detail}`;
}

export function formatVerdict(verdict: Pick<NightlyVerdict, "infra" | "persistent" | "flakes">): string {
  const lines: string[] = ["### Nightly e2e failure and flake summary", ""];
  if (verdict.infra.length > 0) {
    lines.push("Infra or gate failure. This job is red.");
    lines.push("");
    for (const message of verdict.infra) lines.push(`- ${message}`);
    lines.push("");
  }
  if (verdict.persistent.length > 0) {
    lines.push("These tests failed on both passes. This job is red.");
    lines.push("");
    for (const item of verdict.persistent) lines.push(`- ${formatItem(item)}`);
    lines.push("");
  } else if (verdict.infra.length === 0) {
    lines.push("No test failed both passes. This job stays green.");
    lines.push("");
  }
  if (verdict.flakes.length > 0) {
    lines.push("Flakes failed on one pass only. They do not fail this job.");
    lines.push("");
    for (const item of verdict.flakes) lines.push(`- ${formatItem(item)}`);
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function withSummary(partial: Omit<NightlyVerdict, "summary">): NightlyVerdict {
  return { ...partial, summary: formatVerdict(partial) };
}

export function decideNightlyVerdict(pass1: unknown, pass2: unknown, exits?: PassExits): NightlyVerdict {
  const left = parseReport(pass1, "Pass 1");
  const right = parseReport(pass2, "Pass 2");
  const unreadable = [left.infra, right.infra].filter((message): message is string => Boolean(message));
  if (unreadable.length > 0 || !left.report || !right.report) {
    return withSummary({ red: true, infra: unreadable, persistent: [], flakes: [] });
  }

  const items = merge(collect(left.report), collect(right.report));
  const persistent = items.filter((item) => isFailing(item.pass1) && isFailing(item.pass2)).sort(byName);
  const flakes = items.filter((item) => isFailing(item.pass1) !== isFailing(item.pass2)).sort(flakeOrder);
  const saw1 = items.some((item) => isFailing(item.pass1));
  const saw2 = items.some((item) => isFailing(item.pass2));
  const infra = [
    unexplainedExit("Pass 1", exits?.pass1, left.report, saw1),
    unexplainedExit("Pass 2", exits?.pass2, right.report, saw2)
  ].filter((message): message is string => Boolean(message));

  // Per pass. A named flake on one pass must not hide a failure the other
  // pass reported without a failed assertion (an afterAll throw: success
  // is false, every test passed, numFailedTests stays 0). unexplainedExit
  // returns early when the report already claims failure, so this is the
  // path that keeps that shape red.
  if (reportClaimsFailure(left.report) && !saw1) {
    infra.push("Pass 1 reported a failure but no failed test was identified.");
  }
  if (reportClaimsFailure(right.report) && !saw2) {
    infra.push("Pass 2 reported a failure but no failed test was identified.");
  }

  return withSummary({
    red: infra.length > 0 || persistent.length > 0,
    infra,
    persistent,
    flakes
  });
}

export function verdictAnnotations(verdict: NightlyVerdict): string[] {
  const lines: string[] = [];
  for (const message of verdict.infra) {
    lines.push(`::error title=${escapeWorkflowData("Nightly e2e infra")}::${escapeWorkflowData(message)}`);
  }
  for (const item of verdict.persistent) {
    lines.push(
      `::error title=${escapeWorkflowData("Nightly e2e failed both passes")}::${escapeWorkflowData(`${item.file} > ${item.name}`)}`
    );
  }
  for (const item of verdict.flakes) {
    const pass = isFailing(item.pass1) ? 1 : 2;
    lines.push(
      `::warning title=${escapeWorkflowData("Nightly e2e flake")}::${escapeWorkflowData(`pass ${pass}: ${item.file} > ${item.name}`)}`
    );
  }
  return lines;
}

export function verdictFromJsonText(pass1: string, pass2: string, exits?: PassExits): NightlyVerdict {
  const infra: string[] = [];
  let left: unknown;
  let right: unknown;
  try {
    left = JSON.parse(pass1) as unknown;
  } catch {
    infra.push("Pass 1 report is not valid JSON.");
  }
  try {
    right = JSON.parse(pass2) as unknown;
  } catch {
    infra.push("Pass 2 report is not valid JSON.");
  }
  if (infra.length > 0) return withSummary({ red: true, infra, persistent: [], flakes: [] });
  return decideNightlyVerdict(left, right, exits);
}

export function cliArgs(
  argv: string[]
): { pass1: string; pass2: string; exits: PassExits } | { error: string } {
  if (argv.length < 2) {
    return {
      error: "Usage: e2e-nightly-verdict.ts <pass1.json> <pass2.json> [pass1Exit] [pass2Exit]"
    };
  }
  const exits: PassExits = {};
  if (argv[2] !== undefined) {
    const code = Number(argv[2]);
    if (!Number.isInteger(code)) return { error: `Pass 1 exit code is not an integer: ${argv[2]}` };
    exits.pass1 = code;
  }
  if (argv[3] !== undefined) {
    const code = Number(argv[3]);
    if (!Number.isInteger(code)) return { error: `Pass 2 exit code is not an integer: ${argv[3]}` };
    exits.pass2 = code;
  }
  return { pass1: argv[0]!, pass2: argv[1]!, exits };
}

function readReport(path: string, label: string): { text: string } | { error: string } {
  try {
    return { text: readFileSync(path, "utf8") };
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "error";
    return { error: `${label} report could not be read (${code}): ${path}` };
  }
}

export function publishVerdict(verdict: NightlyVerdict, io: CliIo): void {
  for (const line of verdictAnnotations(verdict)) io.log(line);
  io.log(verdict.summary);
  if (io.summaryPath) {
    mkdirSync(dirname(io.summaryPath), { recursive: true });
    appendFileSync(io.summaryPath, verdict.summary.endsWith("\n") ? verdict.summary : `${verdict.summary}\n`);
  }
  mkdirSync(dirname(io.verdictPath), { recursive: true });
  writeFileSync(io.verdictPath, verdict.summary);
}

/** Exit code for the workflow step. 1 when the job should be red. */
export function runCli(argv: string[], io: CliIo): number {
  const parsed = cliArgs(argv);
  if ("error" in parsed) {
    publishVerdict(withSummary({ red: true, infra: [parsed.error], persistent: [], flakes: [] }), io);
    return 1;
  }
  const pass1 = readReport(parsed.pass1, "Pass 1");
  const pass2 = readReport(parsed.pass2, "Pass 2");
  if ("text" in pass1 && "text" in pass2) {
    const verdict = verdictFromJsonText(pass1.text, pass2.text, parsed.exits);
    publishVerdict(verdict, io);
    return verdict.red ? 1 : 0;
  }
  // A missing file and a corrupt sibling are both infra. Report each one
  // instead of stopping at the first, so the email names every bad pass.
  const infra: string[] = [];
  if ("error" in pass1) infra.push(pass1.error);
  else infra.push(...jsonInfra(pass1.text, "Pass 1"));
  if ("error" in pass2) infra.push(pass2.error);
  else infra.push(...jsonInfra(pass2.text, "Pass 2"));
  publishVerdict(withSummary({ red: true, infra, persistent: [], flakes: [] }), io);
  return 1;
}

function jsonInfra(text: string, label: string): string[] {
  try {
    JSON.parse(text);
    return [];
  } catch {
    return [`${label} report is not valid JSON.`];
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(resolve(entry)).href) {
  const code = runCli(process.argv.slice(2), {
    verdictPath: "test-results/e2e-nightly-verdict.txt",
    summaryPath: process.env.GITHUB_STEP_SUMMARY,
    log: (line) => console.log(line)
  });
  process.exit(code);
}
