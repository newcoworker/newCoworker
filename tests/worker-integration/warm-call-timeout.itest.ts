import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import { createFlow, enqueueRun, getRun, minutesAgo, seedBusiness, serviceDb } from "./harness";

/**
 * resume_overdue_call_waits is shared with place_ai_call. A warm call parks
 * on the same awaiting_call status, but a lost webhook must NOT write
 * no_answer: the booking text gates on warm_call_outcome_continue, and a
 * missing companion would drop the lead. A lapsed warm park writes failed
 * plus continue=yes. Every other parked call still gets no_answer.
 */

const LEAD = "+14165550177";

function flow(): Record<string, unknown> {
  const def = {
    version: 1,
    trigger: { channel: "sms", conditions: [] },
    options: { suppressDefaultReply: false },
    steps: [
      {
        id: "extract",
        type: "extract_text",
        fields: [{ name: "lead_phone", description: "The lead's phone number" }]
      }
    ]
  };
  parseAiFlowDefinition(def);
  return def;
}

let db: SupabaseClient;

beforeAll(() => {
  db = serviceDb();
});

async function park(
  businessId: string,
  flowId: string,
  marker: string,
  saveAs: string,
  respondBy: string
): Promise<string> {
  return enqueueRun(
    db,
    flowId,
    businessId,
    { channel: "sms", from: LEAD, windowText: "parked call" },
    { lead_phone: LEAD },
    {
      status: "awaiting_call",
      respond_by_at: respondBy,
      context: {
        trigger: { channel: "sms", from: LEAD },
        vars: { lead_phone: LEAD },
        waiting_call: {
          to: LEAD,
          call_control_id: `cc-${marker}`,
          save_as: saveAs,
          marker,
          step_index: 1
        }
      }
    }
  );
}

describe("resume_overdue_call_waits warm-call marker", () => {
  it("writes failed plus continue=yes for a lapsed warm call, and no_answer for every other call", async () => {
    const biz = await seedBusiness(db, "IT warm call timeout");
    const flowId = await createFlow(db, biz, flow());
    const past = minutesAgo(2);
    const future = new Date(Date.now() + 30 * 60_000).toISOString();

    const warmId = await park(biz, flowId, "__warm_s_warm", "warm_call_outcome", past);
    const callId = await park(biz, flowId, "__called_s_call", "call_outcome", past);
    const waitingId = await park(biz, flowId, "__warm_s_later", "warm_call_outcome", future);

    const { error } = await db.rpc("resume_overdue_call_waits");
    expect(error).toBeNull();

    const warm = await getRun(db, warmId);
    expect(warm.status).toBe("queued");
    expect(warm.respond_by_at).toBeNull();
    const warmVars = warm.context.vars ?? {};
    expect(warmVars.warm_call_outcome).toBe("failed");
    expect(warmVars.warm_call_outcome_continue).toBe("yes");
    expect(warmVars.__warm_s_warm).toBe("1");
    expect((warm.context as { waiting_call?: { result?: string } }).waiting_call?.result).toBe(
      "timeout"
    );

    const call = await getRun(db, callId);
    expect(call.status).toBe("queued");
    const callVars = call.context.vars ?? {};
    expect(callVars.call_outcome).toBe("no_answer");
    expect(callVars.call_outcome_reason).toBe("");
    expect(callVars.call_outcome_label).toBe("no answer yet");
    expect(callVars.__called_s_call).toBe("1");

    const waiting = await getRun(db, waitingId);
    expect(waiting.status).toBe("awaiting_call");
    expect(waiting.context.vars?.warm_call_outcome).toBeUndefined();
  });
});
