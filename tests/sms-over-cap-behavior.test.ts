import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  LOCAL_HANDOFF_LINE as DENO_HANDOFF_LINE,
  LOCAL_TURN_HONEST_MESSAGE as DENO_HONEST_MESSAGE,
  classifyLocalTurn,
  localReplyPassesFilter,
  parseOverCapBehavior
} from "../supabase/functions/_shared/local_gate";
import { LOCAL_HANDOFF_LINE, LOCAL_TURN_HONEST_MESSAGE } from "../src/lib/dashboard-chat/local-gate";
import { splitTrailingOptOut } from "../supabase/functions/_shared/ai_flows/compliance";

// The Deno mirror (supabase/functions/_shared/local_gate.ts) is the copy the
// SMS worker imports: same exports, same behavior as the Next.js original,
// no imports. These tests pin the behavior on the Deno copy itself (the
// shared Brett regression fixtures live in tests/local-gate.test.ts).

describe("Deno local gate mirrors the Next.js original", () => {
  it("exports the identical honest message", () => {
    expect(DENO_HONEST_MESSAGE).toBe(LOCAL_TURN_HONEST_MESSAGE);
  });

  it("exports the identical handoff line", () => {
    expect(DENO_HANDOFF_LINE).toBe(LOCAL_HANDOFF_LINE);
    expect(DENO_HANDOFF_LINE).toBe("Let me have someone get back to you.");
  });

  it("the honest message carries no em dash or en dash", () => {
    expect(DENO_HONEST_MESSAGE).not.toContain("—");
    expect(DENO_HONEST_MESSAGE).not.toContain("–");
  });

  it("parses the over-cap choice the same way (null is local, unknown falls back to local)", () => {
    expect(parseOverCapBehavior(null)).toBe("local");
    expect(parseOverCapBehavior(undefined)).toBe("local");
    expect(parseOverCapBehavior("local")).toBe("local");
    expect(parseOverCapBehavior("pause")).toBe("pause");
    expect(parseOverCapBehavior("banana")).toBe("local");
  });
});

describe("classifyLocalTurn (Deno copy)", () => {
  it("lets greetings and acknowledgements through", () => {
    expect(classifyLocalTurn("Hi")).toBe("simple");
    expect(classifyLocalTurn("Hey, good morning")).toBe("simple");
    expect(classifyLocalTurn("Thanks, got it")).toBe("simple");
    expect(classifyLocalTurn("Sounds good")).toBe("simple");
  });

  it("lets short factual questions through", () => {
    expect(classifyLocalTurn("What time do you open?")).toBe("simple");
    expect(classifyLocalTurn("Are you open on Sundays?")).toBe("simple");
  });

  it("refuses flow and automation work", () => {
    expect(classifyLocalTurn("Create a flow that texts new leads")).toBe("complex");
    expect(classifyLocalTurn("Can you update the automation?")).toBe("complex");
  });

  it("refuses scheduling, pricing, and lead lookups", () => {
    expect(classifyLocalTurn("Schedule a call for tomorrow")).toBe("complex");
    expect(classifyLocalTurn("How much does it cost?")).toBe("complex");
    expect(classifyLocalTurn("Look up the lead from yesterday")).toBe("complex");
    expect(classifyLocalTurn("Where is this lead from?")).toBe("complex");
    expect(classifyLocalTurn("Text the lead back")).toBe("complex");
  });

  it("refuses memory writes, URLs, sheets, and conversation references", () => {
    expect(classifyLocalTurn("Remember this for later")).toBe("complex");
    expect(classifyLocalTurn("Check https://example.com for me")).toBe("complex");
    expect(classifyLocalTurn("Put it in the spreadsheet")).toBe("complex");
    expect(classifyLocalTurn("What did you say?")).toBe("complex");
    expect(classifyLocalTurn("What did you just say?")).toBe("complex");
    expect(classifyLocalTurn("What do you mean?")).toBe("complex");
  });

  it("refuses multi-sentence and long messages", () => {
    // A greeting does not short-circuit the length check: a second sentence
    // still makes the turn complex.
    expect(classifyLocalTurn("Hi. Can you add the sheet to the airflow?")).toBe("complex");
    expect(classifyLocalTurn("What time do you open? And do you deliver?")).toBe("complex");
    expect(classifyLocalTurn("x".repeat(201))).toBe("complex");
    expect(classifyLocalTurn("")).toBe("complex");
  });
});

describe("localReplyPassesFilter (Deno copy)", () => {
  it("passes a plain reply", () => {
    expect(localReplyPassesFilter("We open at 9 AM on weekdays.")).toBe(true);
  });

  it("rejects code fences, tool-call syntax, and JSON objects", () => {
    expect(localReplyPassesFilter("Here is the fix:\n```python\nprint(1)\n```")).toBe(false);
    expect(localReplyPassesFilter("I will call dashboard_run_aiflow now")).toBe(false);
    expect(localReplyPassesFilter('Done: {"flow_id": "abc"}')).toBe(false);
  });

  it("rejects the [Customer] echo and write claims", () => {
    expect(localReplyPassesFilter("[Customer] hello there")).toBe(false);
    expect(localReplyPassesFilter("I have already saved it for you")).toBe(false);
    expect(localReplyPassesFilter("We just updated your booking")).toBe(false);
  });

  it("rejects an empty reply", () => {
    expect(localReplyPassesFilter("   ")).toBe(false);
  });
});

// The pause/local branching lives inline in the SMS worker (no seam to unit
// test in isolation), so the wiring is pinned by source assertions, the
// same style as the ai-flow-worker spend-gate tests in
// tests/sms-chat-spend-cap.test.ts.

describe("sms-inbound-worker over-cap wiring", () => {
  const src = readFileSync("supabase/functions/sms-inbound-worker/index.ts", "utf8");

  it("reads the tenant behavior at the over-cap paths", () => {
    expect(src).toContain("resolveOverCapBehavior(supabase, job.business_id)");
  });

  it("suppresses customer turns in pause mode with a pause-specific reason", () => {
    expect(src).toContain('suppressReason = "suppressed_over_ai_budget_paused"');
  });

  it("suppresses complex customer asks in local mode after the once-per-period handoff already went out", () => {
    expect(src).toContain('suppressReason = "suppressed_over_ai_budget_local_complex"');
    expect(src).toContain("localHandoffAlreadySent(supabase, job.business_id, fromE164, cap.periodStart)");
  });

  it("sends the handoff line once per conversation per cap period for a complex customer ask", () => {
    expect(src).toContain("skipRowboatReply = LOCAL_HANDOFF_LINE;");
    expect(src).toContain("sms_chat_spend_over_cap_local_handoff");
    expect(src).toContain("localHandoffAlreadySent");
    // The dedupe no longer exact-matches assistant_reply_text: the outbound
    // guard appends an opt-out footer before the line is persisted, so the
    // footer-tolerant comparison lives in localHandoffAlreadySent (pinned
    // below) instead of an .eq on the raw line.
    expect(src).toContain('.gte("created_at", periodStart)');
  });

  it("sends the handoff line once for a simple customer SMS on a no-local host instead of refusing silently", () => {
    // A no-local host (turnPlan.refuse) has no local model to answer even
    // a simple turn, so the customer gets the same once-per-period
    // handoff treatment as a complex ask, then silence.
    expect(src).toContain(
      '!isStaff && (turnPlan.refuse || classifyLocalTurn(userText) === "complex")'
    );
  });

  it("gives complex owner asks the flat line instead of a local turn", () => {
    expect(src).toContain('classifyLocalTurn(userText) === "complex"');
  });

  it("filters local replies and swaps a rejected customer reply for the handoff line once per period, without falling back to Gemini", () => {
    expect(src).toContain('!localReplyPassesFilter(reply)');
    expect(src).toContain('p_last_error: "suppressed_over_ai_budget_local_filter"');
    expect(src).toContain("reply = LOCAL_HANDOFF_LINE;");
  });

  it("fires the chat_spend alert at over-cap detection with the behavior attached", () => {
    expect(src).toContain('kind: "chat_spend"');
    expect(src).toContain('payload: { surface: "sms", over_cap_behavior:');
  });

  it("never runs a model call for a flat-line owner turn or a handoff turn", () => {
    expect(src).toContain("skipRowboatCall");
    expect(src).toContain("let skipRowboatReply = OWNER_SMS_OVER_CAP_MESSAGE;");
    expect(src).toContain("reply: skipRowboatReply,");
  });
});

describe("notifications receiver over-cap copy", () => {
  const src = readFileSync("supabase/functions/notifications/index.ts", "utf8");

  it("branches the chat_spend summary on the stamped behavior", () => {
    expect(src).toContain("chatSpendCapSummary(String(record.log_payload?.over_cap_behavior");
  });

  it("tells paused owners replies stopped and where the choice lives", () => {
    expect(src).toContain("AI chat budget reached; AI replies are paused until you buy more usage.");
    expect(src).toContain("below Your Phone on your dashboard");
  });

  it("keeps the local text for older alerts and appends the setting location", () => {
    expect(src).toContain(
      "AI chat budget reached; replies switched to the slower local model. Buy a Gemini pack from Billing to restore. You can change this choice below Your Phone on your dashboard."
    );
  });
});

// Bugbot #2291 review threads (Nov 21, 2026): the filtered-reply
// suppression path skipped customer history logging, and the handoff
// dedupe exact-matched a reply the outbound guard had footered.

describe("filtered local reply suppression still logs the customer", () => {
  const src = readFileSync("supabase/functions/sms-inbound-worker/index.ts", "utf8");

  it("stamps customer_e164 and records the interaction when a filtered local reply is suppressed", () => {
    const start = src.indexOf('p_last_error: "suppressed_over_ai_budget_local_filter"');
    expect(start).toBeGreaterThan(-1);
    const branch = src.slice(start, start + 1500);
    expect(branch).toContain("customer_e164: fromE164");
    expect(branch).toContain('"record_customer_interaction"');
  });
});

describe("local handoff dedupe tolerates the appended opt-out footer", () => {
  const src = readFileSync("supabase/functions/sms-inbound-worker/index.ts", "utf8");

  it("strips the English and Spanish opt-out footers back to the handoff line", () => {
    for (const footer of ["Reply STOP to opt out.", "Responde ALTO para cancelar."]) {
      const persisted = `${LOCAL_HANDOFF_LINE} ${footer}`;
      expect(splitTrailingOptOut(persisted)?.content).toBe(LOCAL_HANDOFF_LINE);
    }
    expect(splitTrailingOptOut(LOCAL_HANDOFF_LINE)?.content ?? LOCAL_HANDOFF_LINE).toBe(
      LOCAL_HANDOFF_LINE
    );
    expect(splitTrailingOptOut("We open at 9 AM on weekdays.")).toBeNull();
  });

  it("the worker dedupe strips the footer before comparing instead of exact-matching", () => {
    const start = src.indexOf("async function localHandoffAlreadySent");
    expect(start).toBeGreaterThan(-1);
    const fn = src.slice(start, src.indexOf("async function finalizeDeliveredReply", start));
    expect(fn).not.toContain('.eq("assistant_reply_text", LOCAL_HANDOFF_LINE)');
    expect(fn).toContain("splitTrailingOptOut");
    expect(fn).toContain("LOCAL_HANDOFF_LINE");
  });
});
