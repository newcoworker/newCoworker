/**
 * AST scan for reads of a residency-moved table.
 *
 * Backs tests/residency-read-coverage.test.ts and
 * debug/residency-read-report.ts, so the guard and the report can never
 * disagree about what is in the tree.
 *
 * WHY THE TYPESCRIPT PARSER AND NOT A REGEX: a regex over raw source gets
 * this wrong in both directions here. It misses `.from("contacts")` followed
 * by a comment before `.select(...)`, and it FALSELY matches the
 * `db.from("contacts")` written inside src/lib/contacts/lookup.ts's own
 * docblock. Stripping TS comments with another regex just moves the bug
 * (string literals containing `//`, template literals, regex literals). The
 * parser also gives two things a regex cannot: the enclosing function name,
 * which lets a registry key survive line churn, and structural matching of
 * `readMovedRows({ table: "..." })`, which is what makes "routed" mean
 * routed FOR THIS TABLE.
 *
 * That distinction is not academic. src/lib/db/email-log.ts imports the
 * routing layer and routes four of its readers, while
 * `threadsAnsweredByFlow` and `getEmailLogThreadIdentity` still read
 * `email_log` centrally. A file-level "does it import residency/read" check
 * calls that file clean. `email_log` is a PURGED table, so those two are
 * exactly the silent-incomplete reads the guard exists to find.
 *
 * Syntactic parse only (the TS 7.1 standalone parser: `API` from
 * `typescript/sync`, node guards from `typescript/ast`). No program: it
 * needs a tsconfig, the root tsconfig EXCLUDES supabase/functions, and it
 * costs tens of seconds. This runs over the whole tree in about a second.
 *
 * The parser is `@typescript/native`, the npm alias this repo uses for
 * the real TypeScript 7 package, so the imports below are the alias form
 * of `typescript/sync` and `typescript/ast`. The `typescript` package
 * itself still resolves to the TypeScript 6 API through its own alias
 * (`typescript: npm:@typescript/typescript6`), but only for ESLint now:
 * typescript-eslint (upstream typescript-eslint#13496) and
 * eslint-config-next 16.5.3 still require `typescript <6.1.0`. When they
 * support TS 7, flip the alias back to real TypeScript, drop
 * `@typescript/native`, and point these imports at `typescript/sync` and
 * `typescript/ast` in the same PR. Issue #2550 tracks that final flip.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import {
  getLeadingCommentRanges,
  isArrowFunction,
  isAsExpression,
  isBlock,
  isCallExpression,
  isFunctionDeclaration,
  isFunctionExpression,
  isIdentifier,
  isMethodDeclaration,
  isNoSubstitutionTemplateLiteral,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isStatement,
  isStringLiteral,
  isTypeAssertion,
  isVariableDeclaration,
  ScriptKind,
  type CallExpression,
  type Expression,
  type Node,
  type PropertyAccessExpression,
  type SourceFile
} from "@typescript/native/ast";
import { API } from "@typescript/native/sync";

import { RESIDENCY_MOVED_TABLES, type ResidencyMovedTable } from "@/lib/residency/tables";

/** Directories walked, relative to the repo root. */
export const SCAN_ROOTS = ["src", "supabase/functions", "vps/voice-bridge/src"] as const;

/**
 * Skipped, with the reason. The residency layer is the routing layer: it
 * reads moved tables by construction and cannot route through itself.
 *
 * NOTE on the roots above: `vps/voice-bridge/src` is scanned because the
 * bridge vendors its own mirrors of two shared loaders and reads moved
 * tables directly. It was invisible to this guard until 2026-08-21, which
 * is precisely how its purged reads sat unrouted after both other callers
 * were fixed. `vps/data-api` is NOT scanned and must not be: it IS the box
 * datastore's API and reads every moved table by definition.
 */
export const SCAN_EXCLUDED = ["src/lib/residency/"] as const;

/** PostgREST verbs. The first one in the chain decides read vs write. */
const READ_VERBS = new Set(["select"]);
const WRITE_VERBS = new Set(["insert", "update", "upsert", "delete"]);

/**
 * Routing helpers whose `table:` argument marks a site routed.
 *
 * Both sides, because the Deno edge workers cannot import `@/lib/*` and so
 * call their own mirror (supabase/functions/_shared/residency.ts). Listing
 * only the Next-side names made this guard blind to edge routing: it read a
 * newly-routed edge site as still-central debt and stayed green because the
 * registry entry was also still there, which is a false pass in both
 * directions at once.
 */
const ROUTING_HELPERS = new Set([
  "readMovedRows",
  "countMovedRows",
  "edgeReadMovedRows",
  "edgeReadMovedRowsOrNull",
  "edgeCountMovedRows",
  // The voice bridge reaches the datastore over loopback on the tenant's own
  // box, so it has a third mirror with its own names. Missing these made the
  // guard call a routed bridge read "still central debt", the same false
  // reading the edge names caused before them.
  "voiceReadMovedRowsOrNull"
]);

/** Opt-in marker for the shape where the box branch lives in a sibling helper. */
export const ROUTED_MARKER = "residency: routed";

export type ReadSite = {
  /** Repo-relative, POSIX separators. */
  file: string;
  /** Nearest enclosing named function, or "<module>" at top level. */
  fn: string;
  table: ResidencyMovedTable;
  /** Reporting only. Never part of a registry key. */
  line: number;
  routed: boolean;
};

export type DynamicSite = {
  file: string;
  fn: string;
  line: number;
  /** Source text of the non-literal argument, for the report. */
  argText: string;
  /** The PostgREST verb, so a dynamic write can be told from a dynamic read. */
  verb: string;
};

export type ScanResult = {
  sites: ReadSite[];
  dynamic: DynamicSite[];
  /** Write sites. Not gated, but a floor proves the verb classifier still splits. */
  writeSites: number;
  filesParsed: number;
};

/** Stable key for the registry: survives line churn, not renames. */
export function siteKey(s: { file: string; fn: string; table: string }): string {
  return `${s.file}::${s.fn}::${s.table}`;
}

function toPosix(p: string): string {
  return p.split(sep).join("/");
}

function sourceFilesUnder(root: string, dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (!name.endsWith(".ts") && !name.endsWith(".tsx")) continue;
    if (name.endsWith(".d.ts")) continue;
    const parentDir = toPosix(relative(root, entry.parentPath));
    const rel = `${parentDir}/${name}`;
    if (SCAN_EXCLUDED.some((ex) => rel.startsWith(ex))) continue;
    out.push(rel);
  }
  return out.sort();
}

/** Nearest enclosing named function-ish declaration. */
function enclosingFunctionName(node: Node): string {
  for (let n: Node | undefined = node; n; n = n.parent) {
    if (isFunctionDeclaration(n) && n.name) return n.name.text;
    if (isMethodDeclaration(n) && isIdentifier(n.name)) return n.name.text;
    if (
      (isFunctionExpression(n) || isArrowFunction(n)) &&
      n.parent &&
      isVariableDeclaration(n.parent) &&
      isIdentifier(n.parent.name)
    ) {
      return n.parent.name.text;
    }
  }
  return "<module>";
}

/**
 * Every enclosing function, innermost first. A site inside a `.map()` arrow
 * must still see the routing helper that sits in the exported function
 * around it, so the routed check walks outward rather than stopping at the
 * nearest one.
 */
function enclosingFunctionNodes(node: Node): Node[] {
  const out: Node[] = [];
  for (let n: Node | undefined = node; n; n = n.parent) {
    if (
      isFunctionDeclaration(n) ||
      isMethodDeclaration(n) ||
      isFunctionExpression(n) ||
      isArrowFunction(n)
    ) {
      out.push(n);
    }
  }
  return out;
}

/**
 * First PostgREST verb in the fluent chain hanging off this `.from(...)`.
 * `db.from(t).select(...)` parses as PropertyAccess(Call(from), "select"),
 * so walking parents finds the verbs in call order.
 */
function firstChainVerb(fromCall: CallExpression): string | undefined {
  let cur: Node = fromCall;
  for (let hops = 0; hops < 8; hops++) {
    const parent = cur.parent;
    if (!parent) return undefined;
    if (isPropertyAccessExpression(parent) && parent.expression === cur) {
      const name = parent.name.text;
      if (READ_VERBS.has(name) || WRITE_VERBS.has(name)) return name;
      cur = parent.parent && isCallExpression(parent.parent) ? parent.parent : parent;
      continue;
    }
    if (isCallExpression(parent) && parent.expression === cur) {
      cur = parent;
      continue;
    }
    return undefined;
  }
  return undefined;
}

/**
 * Receivers whose `.from()` is not a Supabase table call. `Array.from` and
 * `Buffer.from` alone accounted for most of the raw `.from(` hits in this
 * repo, and `db.storage.from(bucket)` is object storage.
 */
const NON_TABLE_FROM_RECEIVERS = new Set([
  "Array",
  "Buffer",
  "Object",
  "Uint8Array",
  "Int8Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "Map",
  "Set",
  "Date",
  "String",
  "Number"
]);

function isNonTableFrom(callee: PropertyAccessExpression): boolean {
  const obj = callee.expression;
  if (isPropertyAccessExpression(obj) && obj.name.text === "storage") return true;
  if (isIdentifier(obj) && NON_TABLE_FROM_RECEIVERS.has(obj.text)) return true;
  return false;
}

/** Unwrap `x as const` / `x as T` so a literal behind an assertion still reads as one. */
function unwrapAssertions(node: Expression): Expression {
  let cur: Expression = node;
  while (isAsExpression(cur) || isTypeAssertion(cur) || isParenthesizedExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

/**
 * Does this function route THIS table through the residency layer?
 *
 * Two facts must both hold inside the function: it calls a routing helper,
 * and it names this table in a `table:` property. They are checked
 * separately rather than as "the helper's argument literally says
 * table: 'x'", because the real call sites hoist the shared half of the
 * request into a `base` object and spread it
 * (src/lib/db/email-log.ts:381 does exactly this, with
 * `table: "email_log" as const`). Requiring the literal to sit in the
 * helper's own argument marked that function unrouted, which is a false
 * positive that would have put a correctly-routed reader on the debt list.
 *
 * Checked per function and per table, never per file: a file that routes one
 * reader tells you nothing about the reader next to it.
 */
function functionRoutesTable(fnNode: Node | undefined, table: string): boolean {
  if (!fnNode) return false;
  let callsHelper = false;
  let namesTable = false;
  const visit = (n: Node): void => {
    if (callsHelper && namesTable) return;
    if (isCallExpression(n)) {
      const name = isPropertyAccessExpression(n.expression)
        ? n.expression.name.text
        : isIdentifier(n.expression)
          ? n.expression.text
          : "";
      if (ROUTING_HELPERS.has(name)) callsHelper = true;
    }
    if (isPropertyAssignment(n)) {
      const key = isIdentifier(n.name)
        ? n.name.text
        : isStringLiteral(n.name)
          ? n.name.text
          : "";
      if (key === "table") {
        const init = unwrapAssertions(n.initializer);
        if (isStringLiteral(init) && init.text === table) namesTable = true;
      }
    }
    n.forEachChild(visit);
  };
  visit(fnNode);
  return callsHelper && namesTable;
}

/** `// residency: routed` on the statement containing the site. */
function hasRoutedMarker(sf: SourceFile, node: Node): boolean {
  for (let n: Node | undefined = node; n; n = n.parent) {
    if (!isStatement(n)) continue;
    const ranges = getLeadingCommentRanges(sf.text, n.getFullStart()) ?? [];
    for (const r of ranges) {
      if (sf.text.slice(r.pos, r.end).includes(ROUTED_MARKER)) return true;
    }
    if (isBlock(n.parent ?? n)) break;
  }
  return false;
}

export function scanResidencyReads(root: string): ScanResult {
  const movedTables = new Set<string>(RESIDENCY_MOVED_TABLES);
  const sites: ReadSite[] = [];
  const dynamic: DynamicSite[] = [];
  let writeSites = 0;
  let filesParsed = 0;

  // One standalone-parser session for the whole scan. Each parsed file is
  // a retained lease on that session, disposed as soon as its sites are
  // recorded, and the session itself is closed even if a file throws.
  const api = new API();
  try {
    for (const dir of SCAN_ROOTS) {
      for (const rel of sourceFilesUnder(root, dir)) {
        const text = readFileSync(join(root, rel), "utf8");
        // Cheap prefilter: a file with no `.from(` cannot contribute.
        if (!text.includes(".from(")) continue;
        const retained = api.createSourceFile(join(root, rel), text, {
          scriptKind: rel.endsWith(".tsx") ? ScriptKind.TSX : ScriptKind.TS
        });
        try {
          const sf = retained.sourceFile;
          filesParsed++;

          const visit = (node: Node): void => {
            if (
              isCallExpression(node) &&
              isPropertyAccessExpression(node.expression) &&
              node.expression.name.text === "from" &&
              node.arguments.length === 1 &&
              !isNonTableFrom(node.expression)
            ) {
              const arg = node.arguments[0];
              const verb = firstChainVerb(node);
              const line =
                sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
              const fn = enclosingFunctionName(node);
              const literal =
                isStringLiteral(arg) || isNoSubstitutionTemplateLiteral(arg)
                  ? arg.text
                  : undefined;

              if (literal === undefined) {
                // Unknown table, so the name proves nothing and a PostgREST
                // verb is the only evidence this is a table call at all.
                // Without one it is some other `.from()` and recording it
                // would bury the handful of real dynamic reads in noise.
                if (verb) {
                  dynamic.push({
                    file: rel,
                    fn,
                    line,
                    argText: arg.getText(sf),
                    verb
                  });
                }
              } else if (movedTables.has(literal)) {
                if (verb && WRITE_VERBS.has(verb)) {
                  writeSites++;
                } else {
                  // No verb found counts as a READ: an unrecognized call
                  // shape must demand a decision, not slip through as a
                  // write.
                  const fnNodes = enclosingFunctionNodes(node);
                  sites.push({
                    file: rel,
                    fn,
                    table: literal as ResidencyMovedTable,
                    line,
                    routed:
                      fnNodes.some((f) => functionRoutesTable(f, literal)) ||
                      hasRoutedMarker(sf, node)
                  });
                }
              }
            }
            node.forEachChild(visit);
          };
          visit(sf);
        } finally {
          retained.dispose();
        }
      }
    }
  } finally {
    api.close();
  }

  sites.sort((a, b) => siteKey(a).localeCompare(siteKey(b)) || a.line - b.line);
  dynamic.sort((a, b) => (a.file + a.fn).localeCompare(b.file + b.fn) || a.line - b.line);
  return { sites, dynamic, writeSites, filesParsed };
}
