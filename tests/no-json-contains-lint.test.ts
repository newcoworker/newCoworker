import { Linter } from "eslint";
import { describe, expect, it } from "vitest";
import rule from "../eslint/no-json-contains-object.mjs";

/**
 * The lint half of the JSON contains fix. PR #2183 called
 * .contains("attachments", [{ bucket }]). This rule fails that shape, and
 * the same shape passed to .filter / .not with the cs or cd operator,
 * and names containsJson() in the message.
 *
 * Primitive arrays stay legal: those are text[] columns, and Array.join
 * on strings is the SQL array literal supabase-js means to send.
 */

const linter = new Linter({ configType: "flat" });

function lint(code: string) {
  return linter.verify(code, [
    {
      plugins: {
        ncw: {
          rules: { "no-json-contains-object": rule as never }
        }
      },
      languageOptions: { ecmaVersion: "latest", sourceType: "module" },
      rules: { "ncw/no-json-contains-object": "error" }
    }
  ]);
}

function expectBlocked(code: string) {
  const messages = lint(code);
  expect(messages, code).toHaveLength(1);
  expect(messages[0]?.message).toContain("containsJson()");
  expect(messages[0]?.message).toContain("src/lib/supabase/json-contains.ts");
  expect(messages[0]?.message).toContain("[object Object]");
}

function expectClean(code: string) {
  expect(lint(code), code).toEqual([]);
}

describe("no-json-contains-object", () => {
  it("blocks the screenshot prune and doc-source shapes", () => {
    expectBlocked(
      'db.from("email_log").select("id").contains("attachments", [{ bucket: "aiflow-screenshots" }])'
    );
    expectBlocked(
      'db.from("email_log").select("id").contains("attachments", [{ storage_path: path }])'
    );
  });

  it("blocks a raw object or array of objects on filter and not", () => {
    expectBlocked('db.from("t").select("id").filter("attachments", "cs", { bucket: "x" })');
    expectBlocked('db.from("t").select("id").filter("attachments", "cd", [{ bucket: "x" }])');
    expectBlocked('db.from("t").select("id").not("attachments", "cs", [{ bucket: "x" }])');
    expectBlocked('db.from("t").select("id").filter("payload", "cs", [[{ run_id: "1" }]])');
  });

  it("follows a local binding to the array of objects", () => {
    expectBlocked(`
      const needle = [{ bucket: "aiflow-screenshots" }];
      db.from("email_log").select("id").contains("attachments", needle);
    `);
    expectBlocked(`
      const item = { bucket: "aiflow-screenshots" };
      db.from("email_log").select("id").contains("attachments", [item]);
    `);
    expectBlocked(`
      const needle = [{ bucket: "aiflow-screenshots" }];
      db.from("email_log").select("id").filter("attachments", "cs", needle);
    `);
  });

  it("allows primitive arrays, JSON text, and DOM contains", () => {
    expectClean('db.from("contacts").select("id").contains("tags", ["vip"])');
    expectClean('db.from("contacts").select("id").contains("alias_e164s", [e164])');
    expectClean('db.from("email_log").select("id").contains("labels", [options.label])');
    expectClean('db.from("system_logs").select("id").contains("payload", { run_id: runId })');
    expectClean(`
      const payload = { run_id: "run-1" };
      db.from("system_logs").select("id").contains("payload", payload);
    `);
    expectClean(`
      const tag = "vip";
      db.from("contacts").select("id").contains("tags", [tag]);
    `);
    expectClean(
      'db.from("ai_flows").select("id").filter("definition->steps", "cs", \'[{"type":"goal"}]\')'
    );
    expectClean(
      'db.from("runs").select("id").filter("context->routing->offered_all", "cs", JSON.stringify([from]))'
    );
    expectClean("headerRef.current.contains(event.target)");
    expectClean(
      'containsJson(db.from("email_log").select("id"), "attachments", [{ bucket: "aiflow-screenshots" }])'
    );
  });

  it("still sees an array of objects wrapped in a type assertion", () => {
    const reports: Array<{ messageId?: string; data?: { what?: string } }> = [];
    const visitor = rule.create({
      report(descriptor: { messageId?: string; data?: { what?: string } }) {
        reports.push(descriptor);
      }
    } as never);
    visitor.CallExpression({
      type: "CallExpression",
      callee: {
        type: "MemberExpression",
        computed: false,
        property: { type: "Identifier", name: "contains" }
      },
      arguments: [
        { type: "Literal", value: "attachments" },
        {
          type: "TSAsExpression",
          expression: {
            type: "ArrayExpression",
            elements: [{ type: "ObjectExpression", properties: [] }]
          }
        }
      ]
    });
    expect(reports).toHaveLength(1);
    expect(reports[0]?.messageId).toBe("jsonContains");
    expect(reports[0]?.data?.what).toBe("an array of objects");
  });
});
