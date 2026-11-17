import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import {
  createFlow,
  enqueueRun,
  getRun,
  getSteps,
  seedBusiness,
  serviceDb,
  tickWorker
} from "./harness";
import { startFakeApp, type FakeApp } from "./fake-app";

/**
 * Clinic welcome email guard, end to end (PR #2272 follow-up): the real
 * ai-flow-worker against real Postgres. A re-run of a clinic-sheet patient
 * who already got the welcome email must SKIP the send_email step and send
 * nothing: no Resend call, no new email_log row.
 *
 * Two shapes of "already sent", one per test:
 *   - same address, different casing (the email match is case-insensitive);
 *   - same phone on a prior run of the same flow, the re-run carrying the
 *     number formatted differently (the phone is normalized to E.164
 *     before the prior-run scan).
 *
 * The flow is the clinic-sheet shape in miniature: a webhook trigger whose
 * run trigger carries from clinic_google_sheet, a resolved clinic_name,
 * and a single send_email step, the welcome letter.
 */

const EMAIL = "ada@example.com";
const PHONE = "+14805550100";

function welcomeFlow(to: string): Record<string, unknown> {
  const def = {
    version: 1,
    trigger: { channel: "webhook", conditions: [] },
    steps: [
      {
        id: "welcome",
        type: "send_email",
        to,
        subject: "Welcome to your 10-Day Jumpstart",
        body: "Welcome to Weight Loss Champion! Your 10-Day Jumpstart starts now."
      }
    ]
  };
  parseAiFlowDefinition(def);
  return def;
}

/** The run trigger a clinic-sheet poll/webhook delivery enqueues. */
const TRIGGER = {
  channel: "webhook",
  from: "clinic_google_sheet",
  windowText: "New clinic patient"
};

let db: SupabaseClient;
let app: FakeApp;

beforeAll(async () => {
  db = serviceDb();
  app = await startFakeApp();
});

beforeEach(() => {
  app.clearScript();
  app.telnyxSends.length = 0;
  app.resendSends.length = 0;
});

afterAll(async () => {
  await app.close();
});

async function settleRun(runId: string): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await tickWorker();
    const status = (await getRun(db, runId)).status;
    if (status !== "queued" && status !== "running") break;
  }
}

async function seedWelcomeEmail(
  biz: string,
  flowId: string,
  toEmail: string,
  runId: string
): Promise<void> {
  const { error } = await db.from("email_log").insert({
    business_id: biz,
    direction: "outbound",
    to_email: toEmail,
    from_email: "welcome@newcoworker.example",
    subject: "Welcome to your 10-Day Jumpstart",
    body_preview: "Welcome!",
    body_full: "Welcome!",
    source: "ai_flow",
    run_id: runId,
    flow_id: flowId
  });
  if (error) throw new Error(`seed email_log: ${error.message}`);
}

async function emailLogCount(biz: string, flowId: string): Promise<number> {
  const { data, error } = await db
    .from("email_log")
    .select("id")
    .eq("business_id", biz)
    .eq("flow_id", flowId);
  if (error) throw new Error(`email_log read: ${error.message}`);
  return (data ?? []).length;
}

async function expectSkippedWelcome(runId: string, biz: string, flowId: string): Promise<void> {
  const run = await getRun(db, runId);
  expect(run.status).toBe("done");
  expect(run.last_error).toBeNull();
  const steps = await getSteps(db, runId);
  expect(steps).toHaveLength(1);
  expect(steps[0]?.step_type).toBe("send_email");
  expect(steps[0]?.status).toBe("skipped");
  expect(steps[0]?.result).toMatchObject({ skipped: "clinic_welcome_already_sent" });
  // Sends nothing: no Resend call, no new email_log row.
  expect(app.resendSends).toHaveLength(0);
  expect(await emailLogCount(biz, flowId)).toBe(1);
}

describe("clinic welcome email guard (real worker)", () => {
  it("skips the welcome email and sends nothing when the same address already got it, casing aside", async () => {
    const biz = await seedBusiness(db, "IT clinic welcome dup email");
    // The step sends to the address in different casing than the prior row.
    const flowId = await createFlow(db, biz, welcomeFlow("ADA@Example.com"));
    await seedWelcomeEmail(biz, flowId, EMAIL, randomUUID());
    expect(await emailLogCount(biz, flowId)).toBe(1);

    const runId = await enqueueRun(db, flowId, biz, TRIGGER, {
      clinic_name: "Weight Loss Champion",
      lead_phone: PHONE,
      lead_email: EMAIL,
      lead_name: "Ada"
    });
    await settleRun(runId);

    await expectSkippedWelcome(runId, biz, flowId);
  });

  it("skips on a prior run for the same phone even when the re-run formats it differently", async () => {
    const biz = await seedBusiness(db, "IT clinic welcome dup phone");
    const flowId = await createFlow(db, biz, welcomeFlow("ada2@example.com"));

    // Prior run of the same flow for the same patient, phone stored E.164,
    // and the welcome it sent. History, not work: inserted already done so
    // no tick claims it.
    const priorRun = await enqueueRun(
      db,
      flowId,
      biz,
      TRIGGER,
      {
        clinic_name: "Weight Loss Champion",
        lead_phone: PHONE,
        lead_email: EMAIL,
        lead_name: "Ada"
      },
      { status: "done" }
    );
    await seedWelcomeEmail(biz, flowId, EMAIL, priorRun);
    expect(await emailLogCount(biz, flowId)).toBe(1);

    // Re-run: same patient, same number formatted differently, and a
    // different address, so only the normalized phone match can catch it.
    const runId = await enqueueRun(db, flowId, biz, TRIGGER, {
      clinic_name: "Weight Loss Champion",
      lead_phone: "(480) 555-0100",
      lead_email: "ada2@example.com",
      lead_name: "Ada"
    });
    await settleRun(runId);

    await expectSkippedWelcome(runId, biz, flowId);
  });
});
