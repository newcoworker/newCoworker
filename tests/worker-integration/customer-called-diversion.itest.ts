import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import { pauseLeadAutomationOnCall } from "../../supabase/functions/_shared/ai_flows/customer_called";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  ageRun,
  createFlow,
  enqueueRun,
  getRun,
  getSteps,
  minutesAgo,
  seedBusiness,
  seedContact,
  seedContactInFirstTouchWindow,
  serviceDb,
  tickWorker
} from "./harness";
import { startFakeApp, type FakeApp } from "./fake-app";

/**
 * Customer-called run-level diversion (real worker + real local Postgres).
 *
 * The NCPO's #2290 rework: a lead who phones in must stop getting automated
 * texts even when the flow never authored a customer_called arm. The
 * branch-else hook (#2290) catches a gate that falls to else; the run-level
 * gate (stamped __customer_called_at + first lead-facing step) catches the
 * shapes the hook cannot see: a notEquals / contains arm that MATCHES the
 * sentinel, and a send guarded only by `when`.
 *
 * On a resumed wait the gate fires AT the wait itself: wait_for_reply is a
 * lead-facing step (the NCPO spec lists it), so the run diverts before
 * classify or the branch ever run, and the intent var stays unset. The
 * branch hook is not what diverts these shapes; it remains for a sentinel
 * that arrives without the stamp.
 *
 * Scenarios (i)-(v) fail on main (no hook, no gate, no stamp): the
 * nudge / last-note / deferred-run text goes out to the lead. They pass
 * with the rework: the run completes, the owner gets exactly one summary
 * alert, and nothing is sent to the lead.
 *
 * Round 2 (D1) adds (iv): the send goes to {{trigger.from}} before any
 * step produces lead_phone. (iv) seeds the already-filed lead phone at
 * enqueue (see the round 5 note below), so the gate matches the send on
 * the lead_phone var, NOT on the __customer_called_from stamp: the
 * stamp-alone path is pinned by (xv), not by (iv). (v) pins D4: with
 * a forwarding number but no messaging profile, the owner alert returns
 * notified null, and the diversion must still write the
 * ai_flow_customer_called_owner_alert_failed row.
 *
 * P1 (Brian, Nov 20 2026) replaces the round-2 stamp scope with the
 * lead-follow-up scope (flowIsLeadFollowUp): when a contact calls in,
 * ONLY pending lead follow-up automations stop. (vii) pins an
 * owner-alert flow that keeps running. (viii) pins a calendar-triggered
 * appointment reminder that keeps running, and (ix) a schedule-triggered
 * billing run that keeps running. Both carry a wait_for_reply, so they
 * fail on the round-2 scope (which stamped any flow with a wait) and
 * pass on the P1 scope. Round 3 narrows the scope further: a flow is
 * lead follow-up only when it contains wait_for_reply, place_ai_call,
 * warm_call or follow_up_cadence. (vi) pins the other half of that
 * call: a pure-send promo (BA "Black Friday 2026 VIP Early Access")
 * keeps running. (x) pins KYP's webhook "Booking confirmation (SMS +
 * email)", which keeps running too.
 *
 * Round 3 also fixes partner numbers being treated as the lead: a
 * partner-fed flow's trigger.from is the partner's line, not the
 * lead's. (xi) pins a HomeLight-shaped flow where the partner calls
 * before the run is ever claimed: the routed-partner denylist leaves
 * the run untouched, and the run then proceeds to its wait.
 *
 * Round 5 fails closed when the lead phone is not yet known: a
 * partner line that is in neither routing table (HomeLight's
 * texting line +14159157879, the sender on the referral SMS) must
 * not stamp runs whose lead is not yet extracted. (xii) pins that
 * shape: the partner calls, the run is untouched, and no owner
 * alert goes out. Because the pause now needs a known lead phone,
 * (iii), (iv) and (v) seed the already-filed lead phone at enqueue,
 * so the call still matches a known lead and the defer still lands.
 *
 * Round 6 fixes three threads. (xiii) pins the branch-else hook
 * staying out of flows that author their own customer_called
 * handling: a declined-only gate ahead of a later customer_called
 * arm must not end the run at the first gate. (xiv) pins isLeadEmail
 * counting trigger.from only when the flow does not deal in lead
 * phones: on a stamped lead-phone flow a send to the partner
 * address goes out, while a send to vars.lead_email still diverts.
 * (xv) pins the stamp-alone path isLeadFacingStep takes: with no
 * lead_phone var and no trigger.from match, a send to the caller is
 * still lead-facing through __customer_called_from alone. The worker
 * file is not importable by the unit suite (Deno.env at top level,
 * serve() on import), so this behavioral scenario is the coverage
 * for that path; the unit suite pins the wiring in
 * tests/ai-flows-customer-called-diversion.test.ts.
 *
 * The nudge/last-note steps carry NO quietHours on purpose: a send inside
 * the flow's overnight window would defer instead of sending, and the
 * "no text to the lead" assertion would pass vacuously on main too.
 *
 * The (iii)/(iv)/(v) flows are lead follow-up (they wait for a reply),
 * so the P1 stamp scope stamps them. (vi), (vii), (viii), (ix) and (x)
 * are not lead follow-up (pure sends, an owner alert, operational
 * triggers, a webhook booking confirmation), so the scope leaves them
 * alone. (xi) is lead follow-up, but the caller is a routed partner,
 * so the denylist leaves it alone.
 */

const LEAD = "+14165550123";
const OWNER = "+16125550199";

function flow(steps: unknown[]): Record<string, unknown> {
  const def = {
    version: 1,
    trigger: { channel: "sms", conditions: [] },
    options: { suppressDefaultReply: false },
    steps: [
      {
        id: "extract",
        type: "extract_text",
        // Both fields, as in the live 4ad64fd1 flow: the notify_owner
        // messages below use {{vars.lead_name}}, and the definition
        // validator rejects a var no earlier step produces.
        fields: [
          { name: "lead_phone", description: "The lead's phone number" },
          { name: "lead_name", description: "The lead's name" }
        ]
      },
      ...steps
    ]
  };
  parseAiFlowDefinition(def);
  return def;
}

/** Steps in `flow()` fixtures sit after the extract step at index 0. */
const STEP_OFFSET = 1;

const TRIGGER = {
  channel: "sms",
  from: LEAD,
  windowText: `New integration lead. Phone: ${LEAD}. Please follow up.`
};

const CLASSIFY_CATEGORIES = [
  {
    value: "declined",
    description: "They do not want the call, asked to stop, or said they are not interested."
  },
  {
    value: "still_open",
    description: "They did not refuse. This includes booking later, a question, or an unclear reply."
  }
];

let db: SupabaseClient;
let app: FakeApp;

beforeAll(async () => {
  db = serviceDb();
  app = await startFakeApp();
});

afterAll(async () => {
  await app.close();
});

/**
 * Seed the SMS config the same way the other worker itests do
 * (notify-owner-email-fallback.itest.ts): without a messaging profile,
 * `messagingConfig` returns null and notify_owner returns early, so the
 * diversion alert under test would never be reached.
 */
async function seedSmsConfig(biz: string) {
  const { error } = await db.from("business_telnyx_settings").upsert({
    business_id: biz,
    telnyx_messaging_profile_id: "itest-profile",
    telnyx_sms_from_e164: "+16025550100",
    forward_to_e164: OWNER
  });
  if (error) throw new Error(`telnyx settings: ${error.message}`);
}

/** Telnyx sends recorded since `mark` (the fake app is shared per file). */
function sendsSince(mark: number) {
  return app.telnyxSends.slice(mark);
}

describe("customer-called diversion (real worker)", () => {
  it("(i) Gail shape: a round 1 wait gets customer_called, the run diverts at the resumed wait, no nudge goes out", async () => {
    const biz = await seedBusiness(db, "IT customer-called Gail");
    await seedContact(db, biz, LEAD);
    await seedSmsConfig(biz);
    const flowId = await createFlow(
      db,
      biz,
      flow([
        {
          id: "s_text_mountain_r1_wait",
          type: "wait_for_reply",
          phoneVar: "lead_phone",
          saveAs: "s_text_mountain_reply_1",
          timeoutMinutes: 1440
        },
        {
          id: "s_text_mountain_r1_classify",
          type: "classify",
          textVar: "s_text_mountain_reply_1",
          saveAs: "s_text_mountain_intent_1",
          when: { var: "s_text_mountain_reply_1", notEquals: "no_reply" },
          question: "Did this person clearly decline, or ask us to stop contacting them?",
          categories: CLASSIFY_CATEGORIES
        },
        {
          id: "s_text_mountain_r1_gate",
          type: "branch",
          question: "Did they decline?",
          branches: [
            {
              id: "s_text_mountain_r1_arm_declined",
              label: "Declined",
              condition: { var: "s_text_mountain_intent_1", equals: "declined" },
              steps: [
                {
                  id: "s_text_mountain_r1_closed",
                  type: "notify_owner",
                  message: "Closed, they declined. Name: {{vars.lead_name}}. Phone: {{vars.lead_phone}}."
                }
              ]
            }
          ],
          else: [
            {
              id: "s_text_mountain_nudge",
              type: "send_sms",
              to: "{{vars.lead_phone}}",
              body: "So your intro call is still open. You can book it here: https://cal.com/coachbrett/intro-to-10-day-wellness-coaching"
            }
          ]
        }
      ])
    );
    const runId = await enqueueRun(db, flowId, biz, TRIGGER, { lead_name: "Gail Schuler" });

    // First tick parks the run at the round 1 wait.
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("awaiting_reply");

    // Gail phones in: the parked wait resolves with the sentinel and the
    // run-level stamp lands alongside it.
    const paused = await pauseLeadAutomationOnCall(db, biz, LEAD, Date.now());
    expect(paused.resumedWaits).toBe(1);
    const resumed = await getRun(db, runId);
    expect(resumed.context.vars?.s_text_mountain_reply_1).toBe("customer_called");
    expect(typeof resumed.context.vars?.__customer_called_at).toBe("string");
    // The resumed run must be claimable on the next tick: the defer scan
    // runs before the resume, so it never re-defers the run it just woke.
    expect(resumed.earliest_claim_at).toBeNull();

    const mark = app.telnyxSends.length;
    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    // The gate fires at the resumed wait itself: wait_for_reply IS a
    // lead-facing step (the NCPO spec lists it), so the run diverts before
    // classify ever runs and the intent var stays unset. What matters is
    // the diversion, not the intent.
    expect(run.context.vars?.s_text_mountain_intent_1).toBeUndefined();
    expect(run.context.vars?.__customer_called_owner_alerted).toBe("1");

    // No nudge to the lead, exactly one summary alert to the owner, and
    // the raw sentinel token never reaches the owner.
    const sends = sendsSince(mark);
    expect(sends.filter((s) => s.body.to === LEAD)).toHaveLength(0);
    const ownerSends = sends.filter((s) => s.body.to === OWNER);
    expect(ownerSends).toHaveLength(1);
    expect(ownerSends[0].body.text ?? "").toContain("called in");
    expect(ownerSends[0].body.text ?? "").not.toContain("customer_called");

    const steps = await getSteps(db, runId);
    // The classify step never ran either: the divert records every
    // remaining step from the resumed wait onward as stood down.
    const classify = steps.find((s) => s.step_index === 1 + STEP_OFFSET);
    expect(classify?.step_type).toBe("classify");
    expect(classify?.status).toBe("skipped");
    expect((classify?.result as { skipped?: string }).skipped).toBe("customer_called");
    const nudge = steps.find((s) => s.step_index === 4 + STEP_OFFSET);
    expect(nudge?.step_type).toBe("send_sms");
    expect(nudge?.status).toBe("skipped");
    expect((nudge?.result as { skipped?: string }).skipped).toBe("customer_called");
  });

  it("(ii) 4ad64fd1 round 2 shape: the last-note SMS is not sent and the owner gets exactly one summary alert", async () => {
    const biz = await seedBusiness(db, "IT customer-called round 2");
    await seedContact(db, biz, LEAD);
    await seedSmsConfig(biz);
    const flowId = await createFlow(
      db,
      biz,
      flow([
        {
          id: "s_text_mountain_r2_wait",
          type: "wait_for_reply",
          phoneVar: "lead_phone",
          saveAs: "s_text_mountain_reply_2",
          timeoutMinutes: 2880
        },
        {
          id: "s_text_mountain_r2_classify",
          type: "classify",
          textVar: "s_text_mountain_reply_2",
          saveAs: "s_text_mountain_intent_2",
          when: { var: "s_text_mountain_reply_2", notEquals: "no_reply" },
          question: "Did this person clearly decline, or ask us to stop contacting them?",
          categories: CLASSIFY_CATEGORIES
        },
        {
          id: "s_text_mountain_r2_closed",
          type: "notify_owner",
          when: { var: "s_text_mountain_intent_2", equals: "declined" },
          message: "Closed, they declined. Name: {{vars.lead_name}}. Phone: {{vars.lead_phone}}."
        },
        // Live flow 4ad64fd1's s_text_mountain_last: guarded only by
        // `when intent_2 notEquals declined`. The sentinel IS not
        // declined, so the guard passes and, without the run-level gate,
        // this text goes out after the call.
        {
          id: "s_text_mountain_last",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "Last note: your intro call is still open, reply to book it.",
          when: { var: "s_text_mountain_intent_2", notEquals: "declined" }
        }
      ])
    );
    const runId = await enqueueRun(db, flowId, biz, TRIGGER, { lead_name: "Gail Schuler" });

    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("awaiting_reply");

    const paused = await pauseLeadAutomationOnCall(db, biz, LEAD, Date.now());
    expect(paused.resumedWaits).toBe(1);
    // The resumed run must be claimable on the next tick (see (i)).
    expect((await getRun(db, runId)).earliest_claim_at).toBeNull();

    const mark = app.telnyxSends.length;
    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    // Same as (i): the gate fires at the resumed wait, classify never runs.
    expect(run.context.vars?.s_text_mountain_intent_2).toBeUndefined();

    const sends = sendsSince(mark);
    expect(sends.filter((s) => s.body.to === LEAD)).toHaveLength(0);
    const ownerSends = sends.filter((s) => s.body.to === OWNER);
    expect(ownerSends).toHaveLength(1);
    expect(ownerSends[0].body.text ?? "").not.toContain("customer_called");

    const steps = await getSteps(db, runId);
    // Flat order: extract(0), r2_wait(1), r2_classify(2), r2_closed(3), last(4).
    const classify = steps.find((s) => s.step_index === 1 + STEP_OFFSET);
    expect(classify?.step_type).toBe("classify");
    expect(classify?.status).toBe("skipped");
    expect((classify?.result as { skipped?: string }).skipped).toBe("customer_called");
    const last = steps.find((s) => s.step_index === 3 + STEP_OFFSET);
    expect(last?.step_type).toBe("send_sms");
    expect(last?.status).toBe("skipped");
    expect((last?.result as { skipped?: string }).skipped).toBe("customer_called");
    // The declined-only owner step never fired either (its `when` was
    // unmet); the diversion's single alert is the only owner text.
    const closed = steps.find((s) => s.step_index === 2 + STEP_OFFSET);
    expect(closed?.step_type).toBe("notify_owner");
    expect(closed?.status).toBe("skipped");
  });

  it("(iii) a queued run deferred by a call sends nothing more when it wakes", async () => {
    const biz = await seedBusiness(db, "IT customer-called deferred");
    await seedContact(db, biz, LEAD);
    await seedSmsConfig(biz);
    const flowId = await createFlow(
      db,
      biz,
      flow([
        {
          id: "nudge",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "Hi, your intro call is still open. Reply to book it."
        },
        // Lead-pursuit scope (NCPO #2290 round 2, D1): the defer stamps
        // only flows with a wait_for_reply or place_ai_call, so the
        // trailing wait keeps this scenario in scope. The run never
        // reaches it: the gate fires at the nudge.
        {
          id: "wait",
          type: "wait_for_reply",
          phoneVar: "lead_phone",
          saveAs: "reply_1",
          timeoutMinutes: 1440
        }
      ])
    );
    const runId = await enqueueRun(db, flowId, biz, TRIGGER, { lead_name: "Gail Schuler", lead_phone: LEAD });

    // The call comes in before the run is ever claimed: the queued run
    // defers two hours AND carries the stamp into its wake. The lead
    // phone is already filed, so the call matches a known lead (round
    // 5 fails closed on an unknown lead phone; the pre-extraction
    // case is (xii)).
    const paused = await pauseLeadAutomationOnCall(db, biz, LEAD, Date.now());
    expect(paused.deferredRuns).toBe(1);
    const deferred = await getRun(db, runId);
    expect(deferred.status).toBe("queued");
    expect(new Date(deferred.earliest_claim_at!).getTime()).toBeGreaterThan(Date.now());
    expect(typeof deferred.context.vars?.__customer_called_at).toBe("string");

    // Wake it now: the gate stands in front of the nudge.
    await ageRun(db, runId, { earliest_claim_at: minutesAgo(5) });
    const mark = app.telnyxSends.length;
    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");

    const sends = sendsSince(mark);
    expect(sends.filter((s) => s.body.to === LEAD)).toHaveLength(0);
    const ownerSends = sends.filter((s) => s.body.to === OWNER);
    expect(ownerSends).toHaveLength(1);

    const steps = await getSteps(db, runId);
    // Flat order: extract(0), nudge(1).
    const nudge = steps.find((s) => s.step_index === STEP_OFFSET);
    expect(nudge?.step_type).toBe("send_sms");
    expect(nudge?.status).toBe("skipped");
    expect((nudge?.result as { skipped?: string }).skipped).toBe("customer_called");
  });

  it("(iv) an SMS-triggered flow texting {{trigger.from}} diverts on the filed lead phone, with no lead_phone var produced at send time (D1)", async () => {
    const biz = await seedBusiness(db, "IT customer-called trigger-from");
    await seedContact(db, biz, LEAD);
    await seedSmsConfig(biz);
    // The send comes FIRST: at send time no step has produced
    // lead_phone, but the lead phone is already filed at enqueue
    // (round 5 fails closed on an unknown lead phone, so the pause
    // can only match a known lead), and the send goes to
    // {{trigger.from}}, which equals that filed number. The gate
    // therefore matches on the lead_phone var; it does NOT exercise
    // the __customer_called_from stamp path here. That path is
    // pinned by (xv), which stamps a run with no lead_phone var at
    // all. The trailing wait makes the flow lead-pursuit, so the D1
    // scope default stamps it.
    const def = {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      options: { suppressDefaultReply: false },
      steps: [
        {
          id: "nudge",
          type: "send_sms",
          to: "{{trigger.from}}",
          body: "Hi, your intro call is still open. Reply to book it."
        },
        {
          id: "extract",
          type: "extract_text",
          fields: [
            { name: "lead_phone", description: "The lead's phone number" },
            { name: "lead_name", description: "The lead's name" }
          ]
        },
        {
          id: "wait",
          type: "wait_for_reply",
          phoneVar: "lead_phone",
          saveAs: "reply_1",
          timeoutMinutes: 1440
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    // The lead phone is already filed at enqueue, so the call matches
    // a known lead (round 5 fails closed on an unknown lead phone;
    // the pre-extraction case is (xii)). The send itself still goes
    // to {{trigger.from}}, which is the filed lead phone, so the gate
    // matches on the lead_phone var. The stamp is present too, but
    // the stamp-alone path is (xv)'s job, not this test's.
    const runId = await enqueueRun(db, flowId, biz, TRIGGER, { lead_name: "Gail Schuler", lead_phone: LEAD });

    // The call comes in before the run is ever claimed: the queued run
    // defers two hours AND carries the stamp (and the caller number)
    // into its wake.
    const paused = await pauseLeadAutomationOnCall(db, biz, LEAD, Date.now());
    expect(paused.deferredRuns).toBe(1);
    const deferred = await getRun(db, runId);
    expect(deferred.status).toBe("queued");
    expect(typeof deferred.context.vars?.__customer_called_at).toBe("string");
    expect(deferred.context.vars?.__customer_called_from).toBe(LEAD);

    // Wake it now: the gate stands in front of the nudge.
    await ageRun(db, runId, { earliest_claim_at: minutesAgo(5) });
    const mark = app.telnyxSends.length;
    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");

    const sends = sendsSince(mark);
    expect(sends.filter((s) => s.body.to === LEAD)).toHaveLength(0);
    const ownerSends = sends.filter((s) => s.body.to === OWNER);
    expect(ownerSends).toHaveLength(1);

    const steps = await getSteps(db, runId);
    // Flat order: nudge(0), extract(1), wait(2).
    const nudge = steps.find((s) => s.step_index === 0);
    expect(nudge?.step_type).toBe("send_sms");
    expect(nudge?.status).toBe("skipped");
    expect((nudge?.result as { skipped?: string }).skipped).toBe("customer_called");
  });

  it("(v) a diversion whose owner alert reaches nobody still writes the failed-alert row (D4)", async () => {
    const biz = await seedBusiness(db, "IT customer-called owner alert failed");
    await seedContact(db, biz, LEAD);
    // A forwarding number and deliberately NO messaging profile: the
    // reachable owner number hits the `if (!cfg)` guard and notify_owner
    // returns { notified: null }, the D4 shape. (No settings at all
    // would NOT work: the no_phone branch routes to email through the
    // served notifications function and returns notified "email", so the
    // row is correctly never written. The no-messaging-config path is
    // the one that returns null here, same shape as
    // notify-owner-email-fallback.itest.ts's seedForwardOnly.)
    const { error: seedErr } = await db
      .from("business_telnyx_settings")
      .upsert({ business_id: biz, forward_to_e164: OWNER });
    if (seedErr) throw new Error(`telnyx settings: ${seedErr.message}`);
    const flowId = await createFlow(
      db,
      biz,
      flow([
        {
          id: "nudge",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "Hi, your intro call is still open. Reply to book it."
        },
        {
          id: "wait",
          type: "wait_for_reply",
          phoneVar: "lead_phone",
          saveAs: "reply_1",
          timeoutMinutes: 1440
        }
      ])
    );
    const runId = await enqueueRun(db, flowId, biz, TRIGGER, { lead_name: "Gail Schuler", lead_phone: LEAD });

    // The lead phone is already filed, so the call matches a known
    // lead (round 5 fails closed on an unknown lead phone; the
    // pre-extraction case is (xii)).
    const paused = await pauseLeadAutomationOnCall(db, biz, LEAD, Date.now());
    expect(paused.deferredRuns).toBe(1);

    await ageRun(db, runId, { earliest_claim_at: minutesAgo(5) });
    const mark = app.telnyxSends.length;
    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    expect(run.context.vars?.__customer_called_owner_alerted).toBe("1");

    // No text to the lead, and no owner text either: the alert had
    // nowhere to go. The loss is recorded on the dashboard leg.
    const sends = sendsSince(mark);
    expect(sends.filter((s) => s.body.to === LEAD)).toHaveLength(0);
    expect(sends.filter((s) => s.body.to === OWNER)).toHaveLength(0);

    const { data: rows, error } = await db
      .from("system_logs")
      .select("id")
      .eq("business_id", biz)
      .eq("event", "ai_flow_customer_called_owner_alert_failed");
    if (error) throw new Error(`system_logs read: ${error.message}`);
    expect((rows ?? []).length).toBe(1);

    const steps = await getSteps(db, runId);
    const nudge = steps.find((s) => s.step_index === STEP_OFFSET);
    expect(nudge?.step_type).toBe("send_sms");
    expect(nudge?.status).toBe("skipped");
    expect((nudge?.result as { skipped?: string }).skipped).toBe("customer_called");
  });

  it("(vi) P1-a (round 3): a pure-send promo keeps running when the contact calls", async () => {
    const biz = await seedBusiness(db, "IT customer-called pure-send promo");
    await seedContact(db, biz, LEAD);
    await seedSmsConfig(biz);
    // BA's "Black Friday 2026 VIP Early Access": sends only, no wait,
    // no call. Under the round-3 P1 scope a pure-send flow is not lead
    // follow-up, so the call leaves it alone and both nudges go out.
    const flowId = await createFlow(
      db,
      biz,
      flow([
        {
          id: "promo_1",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "Black Friday VIP Early Access: 20% off your intro call package."
        },
        {
          id: "promo_2",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "One more note: the early-access link is still open."
        }
      ])
    );
    const runId = await enqueueRun(db, flowId, biz, TRIGGER, { lead_name: "Gail Schuler" });

    const paused = await pauseLeadAutomationOnCall(db, biz, LEAD, Date.now());
    expect(paused).toEqual({ resumedWaits: 0, deferredRuns: 0, tagged: false });
    const untouched = await getRun(db, runId);
    expect(untouched.status).toBe("queued");
    expect(untouched.context.vars?.__customer_called_at).toBeUndefined();
    expect(untouched.earliest_claim_at).toBeNull();

    const mark = app.telnyxSends.length;
    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");

    const sends = sendsSince(mark);
    const leadSends = sends.filter((s) => s.body.to === LEAD);
    expect(leadSends).toHaveLength(2);
    expect(leadSends[0].body.text ?? "").toContain("Black Friday");
    expect(sends.filter((s) => s.body.to === OWNER)).toHaveLength(0);

    const steps = await getSteps(db, runId);
    // Flat order: extract(0), promo_1(1), promo_2(2). Both ran, neither
    // was stood down.
    for (const stepIndex of [STEP_OFFSET, STEP_OFFSET + 1]) {
      const step = steps.find((s) => s.step_index === stepIndex);
      expect(step?.step_type).toBe("send_sms");
      expect(step?.status).toBe("done");
    }
  });

  it("(vii) P1-b: a standalone owner-alert flow keeps running after the same contact calls in", async () => {
    const biz = await seedBusiness(db, "IT customer-called owner alert");
    await seedContact(db, biz, LEAD);
    await seedSmsConfig(biz);
    // No pursuit step at all: the flow only pages the owner. The call
    // must not defer it, stamp it, or divert it.
    const flowId = await createFlow(
      db,
      biz,
      flow([
        {
          id: "alert_owner",
          type: "notify_owner",
          message: "Heads up: a lead just called in."
        }
      ])
    );
    const runId = await enqueueRun(db, flowId, biz, TRIGGER, { lead_name: "Gail Schuler" });

    const paused = await pauseLeadAutomationOnCall(db, biz, LEAD, Date.now());
    expect(paused).toEqual({ resumedWaits: 0, deferredRuns: 0, tagged: false });
    const untouched = await getRun(db, runId);
    expect(untouched.status).toBe("queued");
    expect(untouched.context.vars?.__customer_called_at).toBeUndefined();
    expect(untouched.earliest_claim_at).toBeNull();

    const mark = app.telnyxSends.length;
    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    const sends = sendsSince(mark);
    expect(sends.filter((s) => s.body.to === LEAD)).toHaveLength(0);
    const ownerSends = sends.filter((s) => s.body.to === OWNER);
    expect(ownerSends).toHaveLength(1);
    expect(ownerSends[0].body.text ?? "").toContain("called in");
  });

  it("(viii) P1-c: a calendar-triggered appointment reminder keeps running after the same contact calls in", async () => {
    const biz = await seedBusiness(db, "IT customer-called reminder");
    await seedContact(db, biz, LEAD);
    await seedSmsConfig(biz);
    // Calendar trigger (event_start): the appointment lifecycle, not a
    // sales cadence. The confirmation wait would have made this flow
    // lead-pursuit under the round-2 scope, so the reminder would have
    // been stamped and diverted. Under P1 it keeps running.
    const def = {
      version: 1,
      trigger: { channel: "calendar", on: "event_start", leadMinutes: 60, conditions: [] },
      options: { suppressDefaultReply: false },
      steps: [
        {
          id: "extract",
          type: "extract_text",
          fields: [
            { name: "lead_phone", description: "The lead's phone number" },
            { name: "lead_name", description: "The lead's name" }
          ]
        },
        {
          id: "reminder",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "Reminder: your appointment is tomorrow at 2:00 PM. Reply YES to confirm."
        },
        {
          id: "confirm_wait",
          type: "wait_for_reply",
          phoneVar: "lead_phone",
          saveAs: "reply_1",
          timeoutMinutes: 1440
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    // The run is matched by its lead_phone var (a calendar per-guest run
    // carries the organizer email as trigger.from, not the guest), seeded
    // here as a run that already filed the attendee would carry it.
    const runId = await enqueueRun(
      db,
      flowId,
      biz,
      {
        channel: "calendar",
        from: "owner@example.com",
        guest_phone: LEAD,
        windowText: `Appointment with Gail Schuler. Phone: ${LEAD}. Tomorrow 2:00 PM.`
      },
      { lead_name: "Gail Schuler", lead_phone: LEAD }
    );

    const paused = await pauseLeadAutomationOnCall(db, biz, LEAD, Date.now());
    expect(paused).toEqual({ resumedWaits: 0, deferredRuns: 0, tagged: false });
    const untouched = await getRun(db, runId);
    expect(untouched.status).toBe("queued");
    expect(untouched.context.vars?.__customer_called_at).toBeUndefined();
    expect(untouched.earliest_claim_at).toBeNull();

    const mark = app.telnyxSends.length;
    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("awaiting_reply");
    const sends = sendsSince(mark);
    const leadSends = sends.filter((s) => s.body.to === LEAD);
    expect(leadSends).toHaveLength(1);
    // Booking-confirmation guard (PR #2443): this flow carries no live
    // booking in the harness, so the unbacked reminder is rewritten to
    // the neutral handoff instead of going out as written. The diversion
    // pin is the run continuing and the send itself, not the old copy.
    expect(leadSends[0].body.text ?? "").toContain(
      "Thanks, I've passed that time to the team and they'll confirm shortly."
    );
    expect(leadSends[0].body.text ?? "").not.toContain("Reminder");
    expect(sends.filter((s) => s.body.to === OWNER)).toHaveLength(0);
  });

  it("(ix) P1-d: a schedule-triggered billing run keeps running after the same contact calls in", async () => {
    const biz = await seedBusiness(db, "IT customer-called billing");
    await seedContact(db, biz, LEAD);
    await seedSmsConfig(biz);
    // Schedule trigger (hourly sweep): operational, not a sales cadence.
    // The payment-confirmation wait would have made this flow
    // lead-pursuit under the round-2 scope. Under P1 it keeps running.
    const def = {
      version: 1,
      trigger: { channel: "schedule", everyMinutes: 60 },
      options: { suppressDefaultReply: false },
      steps: [
        {
          id: "extract",
          type: "extract_text",
          fields: [
            { name: "lead_phone", description: "The lead's phone number" },
            { name: "lead_name", description: "The lead's name" }
          ]
        },
        {
          id: "billing_note",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "Your monthly invoice is ready. Reply if you have a question about the charge."
        },
        {
          id: "confirm_wait",
          type: "wait_for_reply",
          phoneVar: "lead_phone",
          saveAs: "reply_1",
          timeoutMinutes: 1440
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    // A schedule run carries no sender: the run is matched by its
    // lead_phone var, as a run that already filed the contact would
    // carry it.
    const runId = await enqueueRun(
      db,
      flowId,
      biz,
      {
        channel: "schedule",
        windowText: `Monthly billing run. Invoice for Gail Schuler. Phone: ${LEAD}.`
      },
      { lead_name: "Gail Schuler", lead_phone: LEAD }
    );

    const paused = await pauseLeadAutomationOnCall(db, biz, LEAD, Date.now());
    expect(paused).toEqual({ resumedWaits: 0, deferredRuns: 0, tagged: false });
    const untouched = await getRun(db, runId);
    expect(untouched.status).toBe("queued");
    expect(untouched.context.vars?.__customer_called_at).toBeUndefined();
    expect(untouched.earliest_claim_at).toBeNull();

    const mark = app.telnyxSends.length;
    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("awaiting_reply");
    const sends = sendsSince(mark);
    const leadSends = sends.filter((s) => s.body.to === LEAD);
    expect(leadSends).toHaveLength(1);
    expect(leadSends[0].body.text ?? "").toContain("invoice");
    expect(sends.filter((s) => s.body.to === OWNER)).toHaveLength(0);
  });

  it("(x) P1-e (round 3): a webhook booking confirmation keeps running when the contact calls", async () => {
    const biz = await seedBusiness(db, "IT customer-called booking confirmation");
    await seedContactInFirstTouchWindow(db, biz, LEAD);
    await seedSmsConfig(biz);
    // KYP's webhook "Booking confirmation (SMS + email)": sends only, no
    // wait, no call. Under the round-3 P1 scope it is not lead
    // follow-up, so the call leaves it alone and both confirmations go
    // out.
    const EMAIL = "gail@example.com";
    const def = {
      version: 1,
      trigger: { channel: "webhook", conditions: [] },
      options: { suppressDefaultReply: false },
      steps: [
        {
          id: "extract",
          type: "extract_text",
          fields: [
            { name: "lead_phone", description: "The lead's phone number" },
            { name: "lead_name", description: "The lead's name" },
            { name: "lead_email", description: "The lead's email address" }
          ]
        },
        {
          id: "confirm_sms",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "Booking confirmation: your appointment is tomorrow at 2:00 PM. Reply YES to confirm."
        },
        {
          id: "confirm_email",
          type: "send_email",
          to: "{{vars.lead_email}}",
          subject: "Booking confirmation",
          body: "Your appointment is confirmed for tomorrow at 2:00 PM."
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    // A webhook run carries the delivery source as trigger.from, not the
    // lead: the run is matched by its lead_phone var, seeded here as a
    // run that already filed the contact would carry it.
    const runId = await enqueueRun(
      db,
      flowId,
      biz,
      {
        channel: "webhook",
        from: "booking_system",
        windowText: `New booking for Gail Schuler.\nPhone: ${LEAD}\nEmail: ${EMAIL}\nTomorrow 2:00 PM.`
      },
      { lead_name: "Gail Schuler", lead_phone: LEAD, lead_email: EMAIL }
    );

    const paused = await pauseLeadAutomationOnCall(db, biz, LEAD, Date.now());
    expect(paused).toEqual({ resumedWaits: 0, deferredRuns: 0, tagged: false });
    const untouched = await getRun(db, runId);
    expect(untouched.status).toBe("queued");
    expect(untouched.context.vars?.__customer_called_at).toBeUndefined();
    expect(untouched.earliest_claim_at).toBeNull();

    const mark = app.telnyxSends.length;
    const emailMark = app.resendSends.length;
    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    const sends = sendsSince(mark);
    const leadSends = sends.filter((s) => s.body.to === LEAD);
    expect(leadSends).toHaveLength(1);
    // Booking-confirmation guard (PR #2443): this flow carries no live
    // booking in the harness, so the unbacked confirmation is rewritten
    // to the neutral handoff instead of going out as written. The email
    // below still carries the confirmation subject: email is not guarded.
    expect(leadSends[0].body.text ?? "").toContain(
      "Thanks, I've passed that time to the team and they'll confirm shortly."
    );
    expect(leadSends[0].body.text ?? "").not.toContain("Booking confirmation");
    expect(sends.filter((s) => s.body.to === OWNER)).toHaveLength(0);
    const emails = app.resendSends.slice(emailMark);
    expect(emails).toHaveLength(1);
    expect(emails[0].body.to).toBe(EMAIL);
    expect(emails[0].body.subject ?? "").toContain("Booking confirmation");

    const steps = await getSteps(db, runId);
    for (const stepIndex of [STEP_OFFSET, STEP_OFFSET + 1]) {
      const step = steps.find((s) => s.step_index === stepIndex);
      expect(step?.status).toBe("done");
    }
  });

  it("(xi) round 3: a HomeLight-shaped flow where the routed call line calls leaves the run untouched", async () => {
    const biz = await seedBusiness(db, "IT customer-called homelight partner");
    // The lead is Salma, a HomeLight referral; the caller is HomeLight's
    // call line +14159851909, a routed partner, not the lead. (The
    // texting line +14159157879 is in neither routing table; the
    // unrouted-texting-line case is (xii).)
    const PARTNER = "+14159851909";
    const SALES_LEAD = "+14805550199";
    await seedContact(db, biz, SALES_LEAD);
    await seedSmsConfig(biz);
    // HomeLight's line lives in voice_handoff_chains (rings Dave, then
    // Amy, then AI): the denylist reads it there.
    const { error: chainErr } = await db.from("voice_handoff_chains").insert({
      business_id: biz,
      from_e164: PARTNER,
      steps: [{ to_e164: OWNER, ring_secs: 20 }],
      enabled: true
    });
    if (chainErr) throw new Error(`handoff chain: ${chainErr.message}`);
    const flowId = await createFlow(
      db,
      biz,
      flow([
        {
          id: "nudge",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "Hi, your intro call is still open. Reply to book it."
        },
        {
          id: "wait",
          type: "wait_for_reply",
          phoneVar: "lead_phone",
          saveAs: "reply_1",
          timeoutMinutes: 1440
        }
      ])
    );
    const runId = await enqueueRun(
      db,
      flowId,
      biz,
      {
        channel: "sms",
        from: PARTNER,
        windowText: `New HomeLight Referral: Salma - $250K seller in Mesa, AZ. Phone: ${SALES_LEAD}.`
      },
      { lead_name: "Salma" }
    );

    // The partner calls before the run is ever claimed: lead_phone is
    // not yet extracted, so without the denylist the trigger.from
    // fallback would defer this run. The denylist stops the pause
    // outright: nothing is deferred, resumed, or tagged.
    const paused = await pauseLeadAutomationOnCall(db, biz, PARTNER, Date.now());
    expect(paused).toEqual({ resumedWaits: 0, deferredRuns: 0, tagged: false });
    const untouched = await getRun(db, runId);
    expect(untouched.status).toBe("queued");
    expect(untouched.context.vars?.__customer_called_at).toBeUndefined();
    expect(untouched.earliest_claim_at).toBeNull();

    const mark = app.telnyxSends.length;
    await tickWorker();

    // The run proceeds: the nudge goes to the lead (not the partner),
    // and the run parks at its wait.
    const run = await getRun(db, runId);
    expect(run.status).toBe("awaiting_reply");
    const sends = sendsSince(mark);
    const leadSends = sends.filter((s) => s.body.to === SALES_LEAD);
    expect(leadSends).toHaveLength(1);
    expect(leadSends[0].body.text ?? "").toContain("intro call");
    expect(sends.filter((s) => s.body.to === PARTNER)).toHaveLength(0);
    expect(sends.filter((s) => s.body.to === OWNER)).toHaveLength(0);
  });

  it("(xii) round 5: a HomeLight-shaped flow where the unrouted texting line calls leaves the run untouched when the lead phone is not yet extracted", async () => {
    const biz = await seedBusiness(db, "IT customer-called homelight texting line");
    // The lead is Salma, a HomeLight referral; the caller is
    // HomeLight's texting line +14159157879, the sender on the
    // referral SMS. In prod it is in NEITHER routing table: the
    // handoff chain holds the call line +14159851909 instead. The
    // lead phone is not yet extracted, so on the round 4 head the
    // trigger.from match stamps and defers this run and the owner
    // gets a "called in" alert for a lead who never called. Round 5
    // fails closed: an unknown lead phone is not the lead.
    const PARTNER = "+14159157879";
    const SALES_LEAD = "+14805550199";
    await seedContact(db, biz, SALES_LEAD);
    await seedSmsConfig(biz);
    const flowId = await createFlow(
      db,
      biz,
      flow([
        {
          id: "nudge",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "Hi, your intro call is still open. Reply to book it."
        },
        {
          id: "wait",
          type: "wait_for_reply",
          phoneVar: "lead_phone",
          saveAs: "reply_1",
          timeoutMinutes: 1440
        }
      ])
    );
    const runId = await enqueueRun(
      db,
      flowId,
      biz,
      {
        channel: "sms",
        from: PARTNER,
        windowText: `New HomeLight Referral: Salma - $250K seller in Mesa, AZ. Phone: ${SALES_LEAD}.`
      },
      { lead_name: "Salma" }
    );

    // The partner calls before the run is ever claimed: lead_phone is
    // not yet extracted and the caller is in no routing table, so
    // nothing is deferred, resumed, or tagged.
    const paused = await pauseLeadAutomationOnCall(db, biz, PARTNER, Date.now());
    expect(paused).toEqual({ resumedWaits: 0, deferredRuns: 0, tagged: false });
    const untouched = await getRun(db, runId);
    expect(untouched.status).toBe("queued");
    expect(untouched.context.vars?.__customer_called_at).toBeUndefined();
    expect(untouched.earliest_claim_at).toBeNull();

    const mark = app.telnyxSends.length;
    await tickWorker();

    // The run proceeds: the nudge goes to the lead (not the partner),
    // the run parks at its wait, and no owner "called in" alert goes
    // out for a lead who never called.
    const run = await getRun(db, runId);
    expect(run.status).toBe("awaiting_reply");
    const sends = sendsSince(mark);
    const leadSends = sends.filter((s) => s.body.to === SALES_LEAD);
    expect(leadSends).toHaveLength(1);
    expect(leadSends[0].body.text ?? "").toContain("intro call");
    expect(sends.filter((s) => s.body.to === PARTNER)).toHaveLength(0);
    expect(sends.filter((s) => s.body.to === OWNER)).toHaveLength(0);
  });

  it("round 6 (xiii): a declined-only gate ahead of a customer_called arm does not end the run at the first gate", async () => {
    const biz = await seedBusiness(db, "IT customer-called own handling");
    await seedContact(db, biz, LEAD);
    await seedSmsConfig(biz);
    // The classify step reads {{vars.reply}}, which the extract fills
    // with the "customer_called" sentinel from a labeled Reply line in
    // the window text, so no model call runs (the planner pre-resolves
    // the sentinel). The extract's raw fallback also fills lead_phone
    // and lead_name from the labeled lines, so the trailing wait parks
    // on the real lead number and the run ends awaiting_reply. On the
    // round 5 head the branch-else hook ended the run at gate1, before
    // gate2 ever ran: the gate2 note never went out and the owner got
    // a "called in" divert alert instead.
    const def = {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      options: { suppressDefaultReply: false },
      steps: [
        {
          id: "extract",
          type: "extract_text",
          fields: [
            { name: "lead_phone", description: "The lead's phone number" },
            { name: "lead_name", description: "The lead's name" },
            { name: "reply", description: "The lead's reply text" }
          ]
        },
        {
          id: "intent",
          type: "classify",
          textVar: "reply",
          question: "What did the lead say?",
          categories: CLASSIFY_CATEGORIES,
          saveAs: "intent_1"
        },
        {
          id: "gate1",
          type: "branch",
          question: "Did they decline?",
          branches: [
            {
              id: "declined",
              label: "Declined",
              condition: { var: "intent_1", equals: "declined" },
              steps: [
                {
                  id: "declined_note",
                  type: "notify_owner",
                  message: "Gate1 declined arm reached for {{vars.lead_name}}."
                }
              ]
            }
          ],
          else: [
            {
              id: "gate1_else_note",
              type: "notify_owner",
              message: "Gate1 else path reached for {{vars.lead_name}}."
            }
          ]
        },
        {
          id: "gate2",
          type: "branch",
          question: "Did they call in?",
          branches: [
            {
              id: "handled",
              label: "Called in",
              condition: { var: "intent_1", equals: "customer_called" },
              steps: [
                {
                  id: "gate2_note",
                  type: "notify_owner",
                  message: "Gate2 called-in arm handled the call from {{vars.lead_name}}."
                }
              ]
            }
          ],
          else: []
        },
        {
          id: "wait",
          type: "wait_for_reply",
          phoneVar: "lead_phone",
          saveAs: "reply_1",
          timeoutMinutes: 1440
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    const runId = await enqueueRun(
      db,
      flowId,
      biz,
      {
        channel: "sms",
        from: LEAD,
        windowText: `Phone: ${LEAD}\nName: Gail Schuler\nReply: customer_called`
      },
      { lead_name: "Gail Schuler", lead_phone: LEAD }
    );

    const paused = await pauseLeadAutomationOnCall(db, biz, LEAD, Date.now());
    expect(paused.deferredRuns).toBe(1);
    const deferred = await getRun(db, runId);
    expect(typeof deferred.context.vars?.__customer_called_at).toBe("string");
    expect(deferred.context.vars?.__customer_called_from).toBe(LEAD);

    await ageRun(db, runId, { earliest_claim_at: minutesAgo(5) });
    const mark = app.telnyxSends.length;
    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("awaiting_reply");
    const sends = sendsSince(mark);
    const ownerSends = sends.filter((s) => s.body.to === OWNER);
    expect(ownerSends).toHaveLength(2);
    // toContain on the joined string, not on the array: the planner
    // prepends a "Lead type:" header to every owner alert, so no array
    // element ever equals the bare sentence. The gate2 note says
    // "called-in", not the customer_called token: the owner-alert guard
    // rewrites that token to the call summary (or the missing-summary
    // sentence) before the text goes out.
    const ownerText = ownerSends.map((s) => s.body.text ?? "").join("\n");
    expect(ownerText).toContain("Gate1 else path reached for Gail Schuler.");
    expect(ownerText).toContain("Gate2 called-in arm handled the call from Gail Schuler.");
    expect(ownerSends.filter((s) => (s.body.text ?? "").includes("called in"))).toHaveLength(0);
    expect(sends.filter((s) => s.body.to === LEAD)).toHaveLength(0);

    const steps = await getSteps(db, runId);
    // Flat order: extract(0), intent(1), gate1(2), declined_note(3),
    // gate1_else_note(4), gate2(5), gate2_note(6), wait(7). The
    // declined arm never runs; both notes do; the wait parks.
    const declinedNote = steps.find((s) => s.step_index === 3);
    expect(declinedNote?.step_type).toBe("notify_owner");
    expect(declinedNote?.status).toBe("skipped");
    const gate2Note = steps.find((s) => s.step_index === 6);
    expect(gate2Note?.step_type).toBe("notify_owner");
    expect(gate2Note?.status).toBe("done");
    const wait = steps.find((s) => s.step_index === 7);
    expect(wait?.step_type).toBe("wait_for_reply");
    expect(wait?.status).toBe("pending");
  });

  it("round 6 (xiv): on a stamped lead-phone flow, an email to the partner goes out while an email to the lead still diverts", async () => {
    const biz = await seedBusiness(db, "IT customer-called partner email");
    await seedContact(db, biz, LEAD);
    await seedSmsConfig(biz);
    const PARTNER_EMAIL = "partner@agency.example.com";
    const LEAD_EMAIL = "lead@example.com";
    // Partner-fed: the referral email arrives from the partner's
    // address, and the flow emails the partner back first, then the
    // lead. On the round 5 head the run-level gate treated
    // trigger.from as the lead, so it ended the run on the partner
    // email and the partner never got a reply.
    const def = {
      version: 1,
      trigger: { channel: "email", connectionId: "11111111-1111-4111-8111-111111111111", conditions: [] },
      options: { suppressDefaultReply: false },
      steps: [
        {
          id: "extract",
          type: "extract_text",
          fields: [
            { name: "lead_phone", description: "The lead's phone number" },
            { name: "lead_name", description: "The lead's name" },
            { name: "lead_email", description: "The lead's email address" }
          ]
        },
        {
          id: "partner_email",
          type: "send_email",
          to: "{{trigger.from}}",
          subject: "Partner heads-up",
          body: "A new referral came in for Gail Schuler."
        },
        {
          id: "lead_email",
          type: "send_email",
          to: "{{vars.lead_email}}",
          subject: "Lead follow-up",
          body: "Hi Gail, your intro call is still open."
        },
        {
          id: "wait",
          type: "wait_for_reply",
          phoneVar: "lead_phone",
          saveAs: "reply_1",
          timeoutMinutes: 1440
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    const runId = await enqueueRun(
      db,
      flowId,
      biz,
      {
        channel: "email",
        from: PARTNER_EMAIL,
        // One labeled line per field, as in (x): LINE_RE matches one
        // label per line, so a single-line window text never yields an
        // "email" bag key and the extract clobbers the seeded lead
        // email to "" (the lead step then skips for no_recipient_email
        // instead of diverting). No trailing period after the address.
        windowText: `New partner referral.\nPhone: ${LEAD}\nEmail: ${LEAD_EMAIL}`
      },
      { lead_name: "Gail Schuler", lead_phone: LEAD, lead_email: LEAD_EMAIL }
    );

    const paused = await pauseLeadAutomationOnCall(db, biz, LEAD, Date.now());
    expect(paused.deferredRuns).toBe(1);
    const deferred = await getRun(db, runId);
    expect(typeof deferred.context.vars?.__customer_called_at).toBe("string");
    expect(deferred.context.vars?.__customer_called_from).toBe(LEAD);

    await ageRun(db, runId, { earliest_claim_at: minutesAgo(5) });
    const mark = app.telnyxSends.length;
    const emailMark = app.resendSends.length;
    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    const emails = app.resendSends.slice(emailMark);
    expect(emails.filter((e) => e.body.to === PARTNER_EMAIL)).toHaveLength(1);
    expect(emails.filter((e) => e.body.to === LEAD_EMAIL)).toHaveLength(0);
    const sends = sendsSince(mark);
    expect(sends.filter((s) => s.body.to === LEAD)).toHaveLength(0);
    const ownerSends = sends.filter((s) => s.body.to === OWNER);
    expect(ownerSends).toHaveLength(1);
    expect(ownerSends[0].body.text ?? "").toContain("called in");

    const steps = await getSteps(db, runId);
    // Flat order: extract(0), partner_email(1), lead_email(2), wait(3).
    const partnerStep = steps.find((s) => s.step_index === 1);
    expect(partnerStep?.step_type).toBe("send_email");
    expect(partnerStep?.status).toBe("done");
    const leadStep = steps.find((s) => s.step_index === 2);
    expect(leadStep?.step_type).toBe("send_email");
    expect(leadStep?.status).toBe("skipped");
    expect((leadStep?.result as { skipped?: string }).skipped).toBe("customer_called");
  });

  it("round 6 (xv): a send to the caller diverts on the __customer_called_from stamp alone, with no lead_phone var", async () => {
    const biz = await seedBusiness(db, "IT customer-called stamp alone");
    await seedContact(db, biz, LEAD);
    await seedSmsConfig(biz);
    // Same shape as (iv) but the run is enqueued WITHOUT lead_phone
    // in vars, and the stamp is written directly onto the run row:
    // pauseLeadAutomationOnCall cannot stamp it, because round 5
    // fails closed on an unknown lead phone. The gate must still
    // treat the send to {{trigger.from}} as lead-facing through
    // __customer_called_from alone. This passes on the round 5 head
    // too: it is coverage for the stamp path, not a fix test.
    const def = {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      options: { suppressDefaultReply: false },
      steps: [
        {
          id: "nudge",
          type: "send_sms",
          to: "{{trigger.from}}",
          body: "Hi, your intro call is still open. Reply to book it."
        },
        {
          id: "extract",
          type: "extract_text",
          fields: [
            { name: "lead_phone", description: "The lead's phone number" },
            { name: "lead_name", description: "The lead's name" }
          ]
        },
        {
          id: "wait",
          type: "wait_for_reply",
          phoneVar: "lead_phone",
          saveAs: "reply_1",
          timeoutMinutes: 1440
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    const runId = await enqueueRun(db, flowId, biz, TRIGGER, { lead_name: "Gail Schuler" });

    const stamped = await getRun(db, runId);
    const { error: stampErr } = await db
      .from("ai_flow_runs")
      .update({
        context: {
          ...stamped.context,
          vars: {
            ...stamped.context.vars,
            __customer_called_at: new Date().toISOString(),
            __customer_called_from: LEAD
          }
        }
      })
      .eq("id", runId);
    if (stampErr) throw new Error(`stamp run: ${stampErr.message}`);

    const mark = app.telnyxSends.length;
    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    const sends = sendsSince(mark);
    expect(sends.filter((s) => s.body.to === LEAD)).toHaveLength(0);
    const ownerSends = sends.filter((s) => s.body.to === OWNER);
    expect(ownerSends).toHaveLength(1);
    expect(ownerSends[0].body.text ?? "").toContain("called in");

    const steps = await getSteps(db, runId);
    const nudge = steps.find((s) => s.step_index === 0);
    expect(nudge?.step_type).toBe("send_sms");
    expect(nudge?.status).toBe("skipped");
    expect((nudge?.result as { skipped?: string }).skipped).toBe("customer_called");
  });
});
