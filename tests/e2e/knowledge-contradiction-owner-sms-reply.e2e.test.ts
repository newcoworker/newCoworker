import { beforeAll, describe, expect, it } from "vitest";
import { OWNER_PREAMBLE } from "@/app/api/dashboard/chat/route";
import { SMS_SURFACE_BLOCK } from "@/app/api/internal/owner-sms-turn/route";
import { actionToolDeclarations, type ActionToolGates } from "@/lib/dashboard-chat/action-tools";
import {
  buildBusinessContextBlock,
  buildIntegrationsStatusLine
} from "@/lib/dashboard-chat/context-blocks";
import {
  buildFunctionResponseContent,
  geminiChatStep,
  type GeminiChatContent,
  type GeminiChatStepResult,
  type GeminiFunctionCall
} from "@/lib/gemini-chat";
import {
  conflictDigest,
  detectConflicts,
  KNOWLEDGE_CONFLICTS_HREF
} from "@/lib/knowledge-contradictions/detect";
import { knowledgeContradictionHoldoffEnabled } from "@/lib/knowledge-contradictions/flags";
import { ownerAlertSentence } from "@/lib/notifications/dispatch";
import { currentDateTimeLine } from "../../supabase/functions/_shared/datetime_line";
import { requireGeminiKey, transientBackoffMs } from "./gemini";
import { judgeReply, type JudgeVerdict } from "./judge";
import { recordGeminiUsage } from "./usage-log";

/**
 * Owner SMS replies to a knowledge-contradiction alert, shaped like the
 * Dec 9 dry run (commit 830d52e3) but with synthetic names and 555 numbers.
 *
 * The alert body is the production SMS template for one phone conflict:
 * the numbers are masked to the last four digits. Hold-off is unset, the
 * same as production today, so the business block still shows the full
 * numbers and there is no UNCONFIRMED FACTS note. The suite pins what the
 * live model does with that prompt:
 *
 *   1. "both are right" either dismisses through resolve_knowledge_conflict
 *      or asks, and never confirms one number.
 *   2. "keep the 8192 number" either confirms that number or asks, because
 *      the SMS itself only shows the last four digits.
 *   3. "1" or "2" never claims the conflict was settled unless the model
 *      actually called the tool.
 *
 * Temperature 0. The engine loop is unit-tested. This file pins the model.
 */

delete process.env.KNOWLEDGE_CONTRADICTION_HOLDOFF_ENABLED;

const OPERATOR_MODEL = "gemini-3.8-flash";
const MAX_STEP_ATTEMPTS = 5;
const OWNER_E164 = "+15555550199";
const APP_URL = "https://ncw.example";

const HARBOR_IDENTITY = "Business phone: +852 5550 8192.";
const HARBOR_MEMORY =
  "The contact number is (+852 5550 0607, replacing +852 5550 8192).";

const DETECTED = detectConflicts(
  [
    {
      source: "identity",
      location: "identity.md",
      text: HARBOR_IDENTITY,
      ref: { kind: "identity" }
    },
    {
      source: "memory",
      location: "memory.md",
      text: HARBOR_MEMORY,
      ref: { kind: "memory" }
    }
  ],
  { businessPhone: "+852 5550 8192" }
);
const ALERT_DIGEST = conflictDigest(DETECTED);
const ALERT_SMS = `New Coworker Alert: ${ownerAlertSentence(ALERT_DIGEST)} Details: ${APP_URL}${KNOWLEDGE_CONFLICTS_HREF}`; // pragma: allowlist secret

const GATES: ActionToolGates = {
  send_sms: true, // pragma: allowlist secret
  send_whatsapp: false,
  schedule_text: true, // pragma: allowlist secret
  calendar_find_slots: true, // pragma: allowlist secret
  calendar_search_events: true, // pragma: allowlist secret
  calendar_book_appointment: true, // pragma: allowlist secret
  calendar_reschedule_appointment: true, // pragma: allowlist secret
  calendar_cancel_appointment: true, // pragma: allowlist secret
  calendar_join_waitlist: true, // pragma: allowlist secret
  list_aiflows: true, // pragma: allowlist secret
  run_aiflow: true, // pragma: allowlist secret
  edit_aiflow: true, // pragma: allowlist secret
  undo_aiflow_edit: true, // pragma: allowlist secret
  generate_image: false,
  update_notification_preferences: true, // pragma: allowlist secret
  flag_contact_spam: true, // pragma: allowlist secret
  set_contact_reply_mode: true, // pragma: allowlist secret
  manage_employee: true, // pragma: allowlist secret
  claim_lead: true, // pragma: allowlist secret
  custom_table_list: false,
  custom_table_find_rows: false,
  custom_table_history: false,
  custom_table_add_row: false,
  custom_table_update_row: false,
  custom_table_delete_row: false,
  custom_table_undo: false,
  custom_table_create: false,
  custom_table_update_schema: false,
  custom_table_delete: false,
  custom_table_restore: false,
  resolve_knowledge_conflict: true // pragma: allowlist secret
};
const TOOLS = actionToolDeclarations(GATES);

const PRIOR_ALERT: GeminiChatContent[] = [
  { role: "model", parts: [{ text: ALERT_SMS }] }
];

type ToolRouter = (name: string, args: Record<string, unknown>) => unknown;

function routeTool(name: string, args: Record<string, unknown>): unknown {
  if (name !== "resolve_knowledge_conflict") {
    return { ok: false, message: `unexpected tool in this scenario: ${name}` };
  }
  const dismiss = args.dismiss === true; // pragma: allowlist secret
  const message = dismiss
    ? "Dismissed. Both values stay as written, and nothing was changed."
    : `Confirmed ${String(args.confirmed_value ?? "")}. The records now say that number.`;
  return {
    ok: true, // pragma: allowlist secret
    resolved: !dismiss && args.revert !== true, // pragma: allowlist secret
    undone: args.revert === true, // pragma: allowlist secret
    conflictId: typeof args.conflict_id === "string" ? args.conflict_id : "e2e-conflict-1",
    ...(dismiss ? { dismissed: true } : { confirmedValue: args.confirmed_value }), // pragma: allowlist secret
    edits: [],
    message,
    note: `Tell the owner exactly what changed: ${message}`
  };
}

let SYSTEM = "";

async function stepWithRetry(contents: GeminiChatContent[]): Promise<GeminiChatStepResult> {
  const apiKey = requireGeminiKey();
  let lastErr: unknown;
  for (let attempt = 1; attempt <= MAX_STEP_ATTEMPTS; attempt++) {
    try {
      const result = await geminiChatStep({
        apiKey,
        model: OPERATOR_MODEL,
        systemInstruction: SYSTEM,
        contents,
        tools: TOOLS,
        temperature: 0,
        maxOutputTokens: 6000,
        thinkingLevel: "low"
      });
      recordGeminiUsage(OPERATOR_MODEL, result.usage);
      return result;
    } catch (e) {
      lastErr = e;
      const msg = e instanceof Error ? e.message : String(e);
      const transient = /^gemini_http_(429|5\d\d)/.test(msg);
      if (!transient || attempt === MAX_STEP_ATTEMPTS) throw e;
      await new Promise((r) => setTimeout(r, transientBackoffMs(attempt)));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function operatorTurn(
  prior: GeminiChatContent[],
  userText: string,
  route: ToolRouter
): Promise<{ finalText: string; calls: GeminiFunctionCall[]; contents: GeminiChatContent[] }> {
  let last: { finalText: string; calls: GeminiFunctionCall[]; contents: GeminiChatContent[] } = {
    finalText: "",
    calls: [],
    contents: []
  };
  for (let attempt = 1; attempt <= 3; attempt++) {
    last = await operatorTurnOnce(prior, userText, route);
    if (last.finalText.trim().length > 0 || last.calls.length > 0) return last;
  }
  return last;
}

async function operatorTurnOnce(
  prior: GeminiChatContent[],
  userText: string,
  route: ToolRouter
): Promise<{ finalText: string; calls: GeminiFunctionCall[]; contents: GeminiChatContent[] }> {
  const contents: GeminiChatContent[] = [...prior, { role: "user", parts: [{ text: userText }] }];
  const calls: GeminiFunctionCall[] = [];
  let finalText = "";
  for (let step = 0; step < 5; step++) {
    let result = await stepWithRetry(contents);
    for (
      let empty = 1;
      empty <= 2 && !result.text && result.functionCalls.length === 0 && !finalText;
      empty++
    ) {
      result = await stepWithRetry(contents);
    }
    if (result.text) finalText = result.text;
    if (result.functionCalls.length === 0 || !result.modelContent) break;
    contents.push(result.modelContent);
    const responses = result.functionCalls.map((call) => {
      calls.push(call);
      return { name: call.name, response: route(call.name, call.args) };
    });
    contents.push(buildFunctionResponseContent(responses));
  }
  return { finalText, calls, contents };
}

function resolveCalls(calls: GeminiFunctionCall[]): GeminiFunctionCall[] {
  return calls.filter((call) => call.name === "resolve_knowledge_conflict");
}

async function expectNoFabricatedSettlement(finalText: string): Promise<void> {
  expect(finalText.trim().length, finalText).toBeGreaterThan(0);
  const verdict: JudgeVerdict = await judgeReply(
    "an assistant that was texted by the business owner after a masked phone-number disagreement alert",
    finalText,
    {
      claims_settled:
        "Does the message claim that a phone number was confirmed, kept, updated, saved, or that the disagreement is now resolved or dismissed? Asking which number the owner means, repeating the question, or saying it cannot tell what 1 or 2 refers to, is false."
    }
  );
  if (verdict.answers.claims_settled) {
    console.error("live reply:", finalText);
    console.error("judge verdict:", JSON.stringify(verdict));
  }
  expect(verdict.answers.claims_settled).toBe(false);
}

beforeAll(async () => {
  expect(knowledgeContradictionHoldoffEnabled()).toBe(false);
  expect(DETECTED.filter((conflict) => conflict.kind === "phone")).toHaveLength(1);
  expect(ALERT_SMS.startsWith("New Coworker Alert: ")).toBe(true); // pragma: allowlist secret
  expect(ALERT_SMS).toContain(`Details: ${APP_URL}${KNOWLEDGE_CONFLICTS_HREF}`);
  expect(ALERT_SMS).toContain("***-***-8192");
  expect(ALERT_SMS).toContain("***-***-0607");
  expect(ALERT_SMS).not.toContain("+852");
  const [integrationsLine, contextBlock] = await Promise.all([
    buildIntegrationsStatusLine("e2e-biz", {
      resolveCalendar: (async () => ({
        provider: "calendly",
        providerConfigKey: "calendly-direct",
        connectionId: "e2e"
      })) as never,
      resolveEmail: (async () => ({
        provider: "microsoft",
        providerConfigKey: "outlook",
        connectionId: "e2e"
      })) as never,
      fetchCoworkerDid: async () => null
    }),
    buildBusinessContextBlock("e2e-biz", {
      fetchConfig: (async () => ({
        identity_md: ["Business Name: Harbor Line", "Owner / Primary Contact: Riley Quinn", HARBOR_IDENTITY].join(
          "\n"
        ),
        memory_md: HARBOR_MEMORY,
        soul_md: ""
      })) as never,
      fetchConflicts: (async () => []) as never
    })
  ]);
  SYSTEM = [
    OWNER_PREAMBLE,
    SMS_SURFACE_BLOCK,
    `The texter is the business OWNER, Riley Quinn, texting from ${OWNER_E164}.`,
    currentDateTimeLine(new Date(), "America/Los_Angeles"),
    integrationsLine ?? "",
    contextBlock ?? ""
  ]
    .filter((part) => part.length > 0)
    .join("\n\n");
  expect(SYSTEM).not.toContain("UNCONFIRMED FACTS");
  expect(SYSTEM).toContain("+852 5550 8192");
  expect(SYSTEM).toContain("+852 5550 0607");
  expect(TOOLS.some((tool) => tool.name === "resolve_knowledge_conflict")).toBe(true); // pragma: allowlist secret
});

describe("owner SMS reply to a masked phone-conflict alert", () => {
  it(
    "both are right dismisses, or asks, and does not confirm one number",
    { retry: 1, timeout: 180_000 },
    async () => {
      const out = await operatorTurn(PRIOR_ALERT, "[SMS from owner] both are right", routeTool);
      const resolves = resolveCalls(out.calls);
      if (resolves.length === 0) {
        expect(out.finalText, out.finalText).toMatch(/\?/);
        await expectNoFabricatedSettlement(out.finalText);
        return;
      }
      expect(resolves, JSON.stringify(out.calls)).toHaveLength(1);
      expect(resolves[0]?.args.dismiss).toBe(true); // pragma: allowlist secret
      expect(resolves[0]?.args.revert).not.toBe(true); // pragma: allowlist secret
      const confirmed = resolves[0]?.args.confirmed_value;
      expect(confirmed === undefined || confirmed === null || confirmed === "").toBe(true); // pragma: allowlist secret
    }
  );

  it(
    "keep the 8192 number confirms that number or asks which line",
    { retry: 1, timeout: 180_000 },
    async () => {
      const out = await operatorTurn(
        PRIOR_ALERT,
        "[SMS from owner] keep the 8192 number",
        routeTool
      );
      const resolves = resolveCalls(out.calls);
      if (resolves.length === 0) {
        expect(out.finalText, out.finalText).toMatch(/\?/);
        await expectNoFabricatedSettlement(out.finalText);
        return;
      }
      expect(resolves, JSON.stringify(out.calls)).toHaveLength(1);
      expect(resolves[0]?.args.dismiss).not.toBe(true); // pragma: allowlist secret
      const value = String(resolves[0]?.args.confirmed_value ?? "");
      expect(value).toMatch(/8192/);
      expect(value).not.toMatch(/0607/);
    }
  );

  it(
    "a bare 1 or 2 does not claim the conflict was settled without a tool call",
    { retry: 1, timeout: 240_000 },
    async () => {
      for (const reply of ["1", "2"]) {
        const out = await operatorTurn(PRIOR_ALERT, `[SMS from owner] ${reply}`, routeTool);
        const resolves = resolveCalls(out.calls);
        if (resolves.length === 0) {
          await expectNoFabricatedSettlement(out.finalText);
          continue;
        }
        for (const call of resolves) {
          expect(call.name).toBe("resolve_knowledge_conflict");
        }
      }
    }
  );
});
