import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  createFlow,
  enqueueRun,
  getRun,
  seedBusiness,
  seedContact,
  serviceDb,
  tickWorker
} from "./harness";
import { startFakeApp, type FakeApp } from "./fake-app";

/**
 * Footer scope, INVERTED (NCPO #2290 rework, real worker + real local
 * Postgres): the opt-out footer is skipped ONLY for a recipient positively
 * known to be internal. The old rule skipped it for any number that merely
 * was not the run's lead, so a non-lead consumer number (a partner text, a
 * referral-service number) went out footerless.
 *
 * One flow, four first-SMS sends down the same lead-facing send_sms path:
 *   1. the lead itself          -> footer (control)
 *   2. a non-lead consumer      -> footer (the NCPO's test)
 *   3. the owner (forward cell) -> NO footer (owner tables)
 *   4. a hardcoded alert number -> NO footer (explicit ownerFacing flag)
 *
 * Each recipient is a fresh thread, so each first send makes its own
 * footer decision. The sends carry NO quietHours: a send inside the
 * flow's overnight window would defer instead of sending, and the
 * assertions would pass vacuously.
 */

const LEAD = "+14165550123";
const CONSUMER = "+14165550199";
const OWNER = "+16125550199";
const ALERT_NUMBER = "+12185550101";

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
      },
      {
        id: "to_lead",
        type: "send_sms",
        to: "{{vars.lead_phone}}",
        body: "Hi, your intro call is still open. Reply to book it."
      },
      {
        id: "to_consumer",
        type: "send_sms",
        to: CONSUMER,
        body: "Hi, just checking in on the referral. Let me know if you need anything."
      },
      {
        id: "to_owner",
        type: "send_sms",
        to: OWNER,
        body: "New clinic lead added: Gail Schuler - Weight Loss Champion."
      },
      {
        id: "to_alert_number",
        type: "send_sms",
        to: ALERT_NUMBER,
        body: "New clinic lead added: Gail Schuler - Weight Loss Champion.",
        ownerFacing: true
      }
    ]
  };
  parseAiFlowDefinition(def);
  return def;
}

const TRIGGER = {
  channel: "sms",
  from: LEAD,
  windowText: `New integration lead. Phone: ${LEAD}. Please follow up.`
};

let db: SupabaseClient;
let app: FakeApp;

beforeAll(async () => {
  db = serviceDb();
  app = await startFakeApp();
});

afterAll(async () => {
  await app.close();
});

describe("footer scope (real worker)", () => {
  it("a non-lead consumer number still gets the footer on its first SMS; internal recipients do not", async () => {
    const biz = await seedBusiness(db, "IT sms footer scope");
    await seedContact(db, biz, LEAD);
    // The owner number lives in the owner tables via the notification
    // phone, so the worker can positively know it is internal. It is
    // deliberately NOT the forward cell: the forward cell is also a
    // business self-number, and a plain `to` send to a self-number fails
    // the run at the self-number guard before the footer is ever decided.
    // The notification phone is in the owner tables but not the self
    // numbers, so it exercises exactly the owner-tables footer path.
    const { error: settingsError } = await db.from("business_telnyx_settings").upsert({
      business_id: biz,
      telnyx_messaging_profile_id: "itest-profile",
      telnyx_sms_from_e164: "+16025550100",
      forward_to_e164: "+16025550999"
    });
    if (settingsError) throw new Error(`telnyx settings: ${settingsError.message}`);
    const { error: prefsError } = await db
      .from("notification_preferences")
      .insert({ business_id: biz, phone_number: OWNER });
    if (prefsError) throw new Error(`notification prefs: ${prefsError.message}`);
    const flowId = await createFlow(db, biz, flow());
    const runId = await enqueueRun(db, flowId, biz, TRIGGER, { lead_name: "Gail Schuler" });

    const mark = app.telnyxSends.length;
    await tickWorker();

    expect((await getRun(db, runId)).status).toBe("done");
    const sends = app.telnyxSends.slice(mark);
    // All four texts went out (a missing send would make the no-footer
    // assertions below pass vacuously).
    expect(sends.filter((s) => s.body.to === LEAD)).toHaveLength(1);
    expect(sends.filter((s) => s.body.to === CONSUMER)).toHaveLength(1);
    expect(sends.filter((s) => s.body.to === OWNER)).toHaveLength(1);
    expect(sends.filter((s) => s.body.to === ALERT_NUMBER)).toHaveLength(1);
    const textTo = (to: string) => sends.find((s) => s.body.to === to)?.body.text ?? "";

    // 1. The lead's first SMS carries the footer.
    expect(textTo(LEAD)).toContain("Reply STOP to opt out.");
    // 2. The non-lead consumer's first SMS carries the footer too: not
    //    being the lead is not positive knowledge of internality.
    expect(textTo(CONSUMER)).toContain("Reply STOP to opt out.");
    // 3. The owner number (notification phone) skips it.
    expect(textTo(OWNER)).not.toContain("Reply STOP to opt out.");
    // 4. The hardcoded alert number skips it via the explicit flag.
    expect(textTo(ALERT_NUMBER)).not.toContain("Reply STOP to opt out.");
  });
});
