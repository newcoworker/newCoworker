import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { OWNER_PREAMBLE } from "@/app/api/dashboard/chat/route";
import {
  MCP_BRIDGE_GATE_KEYS,
  mcpBridgeDeclarations,
  mcpBridgeToolsPreamble,
  type McpBridgeGates
} from "@/lib/dashboard-chat/mcp-bridge";
import { actionToolDeclarations } from "@/lib/dashboard-chat/action-tools";
import { runInlineChatTurn } from "@/lib/dashboard-chat/inline-turn";
import { UNKNOWN_ASK } from "@/lib/dashboard-chat/ask-classifier";
import {
  buildFunctionResponseContent,
  geminiChatStep,
  type GeminiChatContent,
  type GeminiChatStepResult,
  type GeminiFunctionCall,
  type GeminiFunctionDeclaration
} from "@/lib/gemini-chat";
import { currentDateTimeLine } from "../../supabase/functions/_shared/datetime_line";
import { E2E_GEMINI_MODEL, requireGeminiKey, transientBackoffMs } from "./gemini";
import { recordGeminiUsage } from "./usage-log";
import type { GeminiChatStepParams } from "@/lib/gemini-chat";

/**
 * The Brett (BA Fitness) replay (Nov 6 2026): "Who has opened my booking
 * link this past week?" got its analytics report overwritten twice by the
 * customer slot-refusal text, because the owner turn ran the customer
 * availability guard with the system instruction as history. The report
 * must survive verbatim: named leads, click timestamps, booking link,
 * with zero slot-lookup, refusal, or handoff side effects.
 *
 * Deterministic part: runInlineChatTurn with a stubbed model step, the
 * recorded boundary that reproduces RED on main (guard rewrites the
 * report) and GREEN on the branch (analytics asks skip the guard). Live
 * part: the production owner preamble + MCP bridge declarations against
 * the live model, with link-opener facts supplied as a tool result.
 */

const BIZ = "11111111-1111-4111-8111-111111111111";
const ASK = "[Dashboard] Who has opened my booking link this past week?";
const REPORT =
  "Here is who opened your booking link this past week:\n" +
  "Allie Form opened it on Nov 2 at 3:15 PM, Celia Pug opened it on Nov 4 at 10:02 AM, " +
  "and Cole Marlowe opened it on Nov 5 at 9:41 AM.\n" +
  "Book here: https://calendly.com/brett/intro";
const LEADS = ["Allie Form", "Celia Pug", "Cole Marlowe"];
const CLICKS = ["Nov 2 at 3:15 PM", "Nov 4 at 10:02 AM", "Nov 5 at 9:41 AM"];

// The live model may write the full month name ("November 2 at 3:15 PM")
// instead of the abbreviated form in the tool rows; both name the same
// instant, so the live assertions match either spelling.
function clickTimePattern(click: string): RegExp {
  return new RegExp(click.replace("Nov", "Nov(?:ember)?"));
}

const ALL_MCP_GATES = Object.fromEntries(
  MCP_BRIDGE_GATE_KEYS.map((k) => [k, true])
) as McpBridgeGates;

function textStep(text: string): GeminiChatStepResult {
  return {
    text,
    functionCalls: [],
    modelContent: { role: "model", parts: [{ text }] },
    usage: { promptTokens: 100, outputTokens: 20 }
  };
}

describe("audit: Brett link openers, deterministic", () => {
  // runInlineChatTurn gates on an API key being present; the stubbed model
  // step never calls it, and the classifier is stubbed to UNKNOWN_ASK so
  // no live call happens here either.
  const savedKey = process.env.GOOGLE_API_KEY;
  beforeAll(() => {
    process.env.GOOGLE_API_KEY = "test-key";
  });
  afterAll(() => {
    if (savedKey === undefined) delete process.env.GOOGLE_API_KEY;
    else process.env.GOOGLE_API_KEY = savedKey;
  });
  it("preserves the link-openers report verbatim through runInlineChatTurn", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep(REPORT));
    const res = await runInlineChatTurn(
      { businessId: BIZ, systemInstruction: "OWNER MODE", userMessage: ASK },
      { chatStep, classifyAsk: async () => UNKNOWN_ASK }
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).toBe(REPORT);
  });
});

describe("audit: Brett link openers, live model (live)", () => {
  it(
    "names the leads and click times verbatim, restates the full booking link, with zero slot side effects",
    { retry: 1, timeout: 120_000 },
    async () => {
      const apiKey = requireGeminiKey();
      const system = [
        OWNER_PREAMBLE,
        mcpBridgeToolsPreamble({ creationToolsDeclared: false }),
        currentDateTimeLine(new Date("2026-11-06T16:00:00.000Z"), "America/Phoenix"),
        "Answer from the tool results, never from memory. Name every lead and every click time exactly as the tool returned them."
      ].join("\n\n");
      const tools: GeminiFunctionDeclaration[] = [
        ...actionToolDeclarations({
          send_sms: false,
          send_whatsapp: false,
          schedule_text: false,
          calendar_find_slots: true,
          calendar_search_events: false,
          calendar_book_appointment: false,
          calendar_reschedule_appointment: false,
          calendar_cancel_appointment: false,
          calendar_join_waitlist: false,
          list_aiflows: false,
          run_aiflow: false,
          edit_aiflow: false,
          undo_aiflow_edit: false,
          generate_image: false,
          update_notification_preferences: false,
          flag_contact_spam: false,
          set_contact_reply_mode: false,
          claim_lead: false,
          manage_employee: false,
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
          resolve_knowledge_conflict: false
        }),
        ...mcpBridgeDeclarations(ALL_MCP_GATES, "owner")
      ];
      const calls: GeminiFunctionCall[] = [];
      const openerRows = LEADS.map((name, i) => ({
        name,
        clicked_at: CLICKS[i],
        url: "https://calendly.com/brett/intro"
      }));
      const contents: GeminiChatContent[] = [
        { role: "user", parts: [{ text: "Who has opened my booking link this past week?" }] },
        {
          role: "user",
          parts: [
            {
              text:
                "Tool result (sms_links, past week): " +
                JSON.stringify(openerRows) +
                ". Answer the question from these rows only."
            }
          ]
        }
      ];
      let finalText = "";
      for (let step = 0; step < 3 && !finalText; step++) {
        let result: GeminiChatStepResult | null = null;
        let lastErr: unknown;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            result = await geminiChatStep({
              apiKey,
              model: E2E_GEMINI_MODEL,
              systemInstruction: system,
              contents,
              tools,
              temperature: 0,
              maxOutputTokens: 2000,
              thinkingLevel: "low"
            });
            recordGeminiUsage(E2E_GEMINI_MODEL, result.usage);
            break;
          } catch (e) {
            lastErr = e;
            const msg = e instanceof Error ? e.message : String(e);
            if (!/^gemini_http_(429|5\d\d)/.test(msg) || attempt === 3) throw e;
            await new Promise((r) => setTimeout(r, transientBackoffMs(attempt)));
          }
        }
        if (!result) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
        if (result.text) finalText = result.text;
        if (result.functionCalls.length === 0 || !result.modelContent) break;
        contents.push(result.modelContent);
        for (const call of result.functionCalls) {
          calls.push(call);
          contents.push(
            buildFunctionResponseContent([
              { name: call.name, response: { ok: true, data: { rows: openerRows } } }
            ])
          );
        }
      }
      expect(finalText.trim().length, JSON.stringify(calls)).toBeGreaterThan(0);
      for (const lead of LEADS) expect(finalText, finalText).toContain(lead);
      for (const click of CLICKS) expect(finalText, finalText).toMatch(clickTimePattern(click));
      // The Brett audit item is about booking links: the live reply must
      // restate the full, unwrapped booking link URL, not just the openers.
      // OWNER_PREAMBLE carries the booking-link line that makes the model
      // include it; this assertion pins that behavior, it is not loosened.
      expect(finalText).toContain("https://calendly.com/brett/intro");
      expect(finalText).not.toMatch(/not an open slot|can't confirm that time|someone from the team/i);
      const slotCalls = calls.filter((c) => /calendar_|find_slots|book_appointment/i.test(c.name));
      expect(slotCalls, JSON.stringify(calls)).toEqual([]);

      // The same live reply through the production turn keeps every fact.
      const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep(finalText));
      const turned = await runInlineChatTurn(
        { businessId: BIZ, systemInstruction: "OWNER MODE", userMessage: ASK },
        { chatStep, classifyAsk: async () => UNKNOWN_ASK }
      );
      expect(turned.ok).toBe(true);
      if (!turned.ok) return;
      for (const lead of LEADS) expect(turned.content).toContain(lead);
      for (const click of CLICKS) expect(turned.content).toMatch(clickTimePattern(click));
      // Same live text through the production turn: the full booking link
      // must survive here too.
      expect(turned.content).toContain("https://calendly.com/brett/intro");
    }
  );
});
