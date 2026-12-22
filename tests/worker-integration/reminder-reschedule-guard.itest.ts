import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  createFlow,
  enqueueRun,
  getRun,
  getSteps,
  minutesAgo,
  seedBusiness,
  seedContact,
  serviceDb,
  tickWorker
} from "./harness";
import { startFakeApp, type FakeApp } from "./fake-app";

/**
 * Reminder reschedule guard (NCPO-132, KYP Dec 22 2026): the owner
 * texted the invitee the per-booking Calendly reschedule link asking
 * to move the call, and the calendar event_start reminder still sent
 * for the original time.
 *
 * The fix pinned here: before an event_start run's first customer
 * send, the worker checks for a reschedule or cancel signal tied to
 * THIS booking (the per-booking link in an outbound message, a
 * cancelled booking row, or a human move statement after the booking
 * was made). A hit skips the customer step, notifies the owner once,
 * and the run continues. A conditional confirmation, a generic
 * booking link, and the new booking after a reschedule all still
 * send. Non-event_start runs are unchanged.
 */

const OWNER = "+16025550999";
const RESCHEDULE_ID = "9f2c1a4b-1111-4222-8333-444455556666";
const CANCEL_ID = "8e1b0a3c-2222-4333-8444-555566667777";
const RESCHEDULE_URL = `https://calendly.com/reschedulings/${RESCHEDULE_ID}`;
const CANCEL_URL = `https://calendly.com/cancellations/${CANCEL_ID}`;

function reminderDefinition(over: Record<string, unknown> = {}) {
  return {
    version: 1,
    trigger: {
      channel: "calendar" as const,
      on: "event_start",
      leadMinutes: 60,
      calendar: "primary",
      conditions: []
    },
    steps: [
      {
        id: "s_reminder",
        type: "send_sms",
        to: "{{vars.invitee_phone}}",
        body: "Reminder: your strategy call starts in an hour."
      },
      { id: "s_note", type: "notify_owner", message: "Reminder step finished." }
    ],
    ...over
  };
}

async function seedSmsConfig(db: SupabaseClient, biz: string) {
  const { error } = await db.from("business_telnyx_settings").upsert({
    business_id: biz,
    telnyx_messaging_profile_id: "itest-profile",
    telnyx_sms_from_e164: "+16025550100",
    forward_to_e164: OWNER
  });
  if (error) throw new Error(`telnyx settings: ${error.message}`);
}

async function seedBookingRow(
  db: SupabaseClient,
  biz: string,
  lead: string,
  eventId: string,
  startsAt: string,
  over: Record<string, unknown> = {}
) {
  const { error } = await db.from("calendar_booking_dedupe").insert({
    business_id: biz,
    attendee_key: `phone:${lead}`,
    attendee_email: "invitee@example.com",
    start_at: startsAt,
    event_id: eventId,
    created_at: minutesAgo(3 * 24 * 60),
    ...over
  });
  if (error) throw new Error(`booking row: ${error.message}`);
}

async function seedOutboundSms(
  db: SupabaseClient,
  biz: string,
  lead: string,
  body: string,
  source: string,
  createdAt: string
) {
  const { error } = await db.from("sms_outbound_log").insert({
    business_id: biz,
    to_e164: lead,
    from_e164: "+16025550100",
    body,
    source,
    created_at: createdAt
  });
  if (error) throw new Error(`outbound sms: ${error.message}`);
}

async function enqueueReminderRun(
  db: SupabaseClient,
  flowId: string,
  biz: string,
  lead: string,
  eventId: string,
  startsAt: string,
  opts: { dedupeKey?: string; rescheduleUrl?: string } = {}
): Promise<string> {
  return enqueueRun(
    db,
    flowId,
    biz,
    {
      channel: "calendar",
      windowText: [
        "title: KYP Ads Free Strategy Call",
        `starts: ${startsAt}`,
        "organizer: owner@example.com",
        "attendee: Pat Invitee <invitee@example.com>",
        "invitee name: Pat Invitee",
        "invitee email: invitee@example.com",
        `invitee phone: ${lead}`,
        `reschedule link: ${opts.rescheduleUrl ?? RESCHEDULE_URL}`,
        `cancel link: ${CANCEL_URL}`
      ].join("\n"),
      url: null,
      from: "owner@example.com",
      event_id: eventId,
      event_title: "KYP Ads Free Strategy Call",
      calendar: "primary",
      starts_at: startsAt
    },
    { invitee_phone: lead, invitee_email: "invitee@example.com", invitee_name: "Pat Invitee" },
    { dedupe_key: opts.dedupeKey ?? `cal:${eventId}:${startsAt}` }
  );
}

let db: SupabaseClient;
let fakeApp: FakeApp;

beforeAll(async () => {
  db = serviceDb();
  fakeApp = await startFakeApp();
});

afterAll(async () => {
  await fakeApp.close();
});

beforeEach(async () => {
  await db
    .from("ai_flow_runs")
    .update({ earliest_claim_at: new Date(Date.now() + 60 * 60_000).toISOString() })
    .eq("status", "queued");
  fakeApp.clearScript();
});

describe("reminder reschedule guard (KYP Dec 22 shape)", () => {
  it("holds the reminder after the owner MCP text with the reschedule link", async () => {
    const biz = await seedBusiness(db, "IT reminder guard pardeep");
    const lead = "+17805550301";
    await seedContact(db, biz, lead, { display_name: "Pat Invitee" });
    await seedSmsConfig(db, biz);
    const flowId = await createFlow(db, biz, reminderDefinition());
    const startsAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const eventId = `EV-${flowId.slice(0, 8)}`;
    await seedBookingRow(db, biz, lead, eventId, startsAt);
    await seedOutboundSms(
      db,
      biz,
      lead,
      `Hi, something came up on our end. Can you move our call? ${RESCHEDULE_URL}`,
      "mcp",
      minutesAgo(24 * 60)
    );
    const runId = await enqueueReminderRun(db, flowId, biz, lead, eventId, startsAt);

    const sendsBefore = fakeApp.telnyxSends.length;
    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    const steps = await getSteps(db, runId);
    const reminder = steps.find((s) => s.step_index === 0);
    expect(reminder?.status).toBe("skipped");
    expect((reminder?.result as { skipped?: string })?.skipped).toBe(
      "reminder_superseded_by_reschedule_request"
    );
    // The run continued: the internal note step still ran.
    expect(steps.find((s) => s.step_index === 1)?.status).toBe("done");
    // Nothing to the invitee; the owner was told the reminder was held.
    const sends = fakeApp.telnyxSends.slice(sendsBefore);
    expect(sends.map((s) => s.body.to)).not.toContain(lead);
    expect(
      sends.some(
        (s) => s.body.to === OWNER && String(s.body.text ?? "").includes("Reminder held")
      )
    ).toBe(true);
    const { data: logs, error } = await db
      .from("system_logs")
      .select("event,payload")
      .eq("business_id", biz)
      .eq("event", "ai_flow_reminder_held_reschedule_requested");
    if (error) throw new Error(`system_logs read: ${error.message}`);
    expect(logs).toHaveLength(1);
    expect((logs?.[0]?.payload as { signal?: string })?.signal).toBe("per_booking_link");
  });

  it("a conditional confirmation with a generic booking link still sends", async () => {
    const biz = await seedBusiness(db, "IT reminder guard conditional");
    const lead = "+17805550302";
    await seedContact(db, biz, lead, { display_name: "Pat Invitee" });
    await seedSmsConfig(db, biz);
    const flowId = await createFlow(db, biz, reminderDefinition());
    const startsAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const eventId = `EV-${flowId.slice(0, 8)}`;
    await seedBookingRow(db, biz, lead, eventId, startsAt);
    await seedOutboundSms(
      db,
      biz,
      lead,
      "You are confirmed for tomorrow. Need to reschedule? " +
        "Book a new time here: https://calendly.com/kyp-ads/free-strategy-call",
      "owner_manual",
      minutesAgo(24 * 60)
    );
    const runId = await enqueueReminderRun(db, flowId, biz, lead, eventId, startsAt);

    const sendsBefore = fakeApp.telnyxSends.length;
    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    const sends = fakeApp.telnyxSends.slice(sendsBefore);
    expect(sends.map((s) => s.body.to)).toContain(lead);
  });

  it("the new booking after a reschedule still gets its reminder", async () => {
    const biz = await seedBusiness(db, "IT reminder guard rebooked");
    const lead = "+17805550303";
    await seedContact(db, biz, lead, { display_name: "Pat Invitee" });
    await seedSmsConfig(db, biz);
    const flowId = await createFlow(db, biz, reminderDefinition());
    const startsAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const eventId = `EV-${flowId.slice(0, 8)}`;
    // The new booking was made 12 hours ago, after the old booking's
    // reschedule link went out a day ago.
    await seedBookingRow(db, biz, lead, eventId, startsAt, {
      created_at: minutesAgo(12 * 60)
    });
    await seedOutboundSms(
      db,
      biz,
      lead,
      `Can you move our call? ${RESCHEDULE_URL}`,
      "mcp",
      minutesAgo(24 * 60)
    );
    const runId = await enqueueReminderRun(db, flowId, biz, lead, eventId, startsAt, {
      rescheduleUrl:
        "https://calendly.com/reschedulings/aaaa1111-2222-4333-8444-555566667777"
    });

    const sendsBefore = fakeApp.telnyxSends.length;
    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    const sends = fakeApp.telnyxSends.slice(sendsBefore);
    expect(sends.map((s) => s.body.to)).toContain(lead);
  });

  it("a cancelled booking row holds the reminder with the cancelled reason", async () => {
    const biz = await seedBusiness(db, "IT reminder guard cancelled");
    const lead = "+17805550304";
    await seedContact(db, biz, lead, { display_name: "Pat Invitee" });
    await seedSmsConfig(db, biz);
    const flowId = await createFlow(db, biz, reminderDefinition());
    const startsAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const eventId = `EV-${flowId.slice(0, 8)}`;
    await seedBookingRow(db, biz, lead, eventId, startsAt, {
      cancelled_at: minutesAgo(24 * 60),
      cancelled_source: "mcp"
    });
    const runId = await enqueueReminderRun(db, flowId, biz, lead, eventId, startsAt);

    const sendsBefore = fakeApp.telnyxSends.length;
    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    const reminder = (await getSteps(db, runId)).find((s) => s.step_index === 0);
    expect((reminder?.result as { skipped?: string })?.skipped).toBe(
      "reminder_superseded_by_cancelled"
    );
    const sends = fakeApp.telnyxSends.slice(sendsBefore);
    expect(sends.map((s) => s.body.to)).not.toContain(lead);
  });

  it("an event_created run of a mixed flow is never gated", async () => {
    const biz = await seedBusiness(db, "IT reminder guard created run");
    const lead = "+17805550305";
    await seedContact(db, biz, lead, { display_name: "Pat Invitee" });
    await seedSmsConfig(db, biz);
    const def = reminderDefinition() as Record<string, unknown>;
    def.triggers = [
      {
        channel: "calendar",
        on: "event_created",
        calendar: "primary",
        conditions: []
      }
    ];
    const flowId = await createFlow(db, biz, def);
    const startsAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const eventId = `EV-${flowId.slice(0, 8)}`;
    await seedBookingRow(db, biz, lead, eventId, startsAt);
    await seedOutboundSms(
      db,
      biz,
      lead,
      `Can you move our call? ${RESCHEDULE_URL}`,
      "mcp",
      minutesAgo(24 * 60)
    );
    const runId = await enqueueReminderRun(db, flowId, biz, lead, eventId, startsAt, {
      dedupeKey: `cal:${eventId}`
    });

    const sendsBefore = fakeApp.telnyxSends.length;
    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    const sends = fakeApp.telnyxSends.slice(sendsBefore);
    expect(sends.map((s) => s.body.to)).toContain(lead);
  });

  it("an email-only reminder is held by a human email with the cancel link", async () => {
    const biz = await seedBusiness(db, "IT reminder guard email");
    const lead = "+17805550306";
    await seedContact(db, biz, lead, { display_name: "Pat Invitee" });
    await seedSmsConfig(db, biz);
    const flowId = await createFlow(
      db,
      biz,
      reminderDefinition({
        steps: [
          {
            id: "s_reminder",
            type: "send_email",
            to: "{{vars.invitee_email}}",
            subject: "Reminder: your strategy call",
            body: "Your strategy call starts in an hour."
          },
          { id: "s_note", type: "notify_owner", message: "Reminder step finished." }
        ]
      })
    );
    const startsAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const eventId = `EV-${flowId.slice(0, 8)}`;
    await seedBookingRow(db, biz, lead, eventId, startsAt);
    const { error } = await db.from("email_log").insert({
      business_id: biz,
      direction: "outbound",
      to_email: "invitee@example.com",
      from_email: "owner@example.com",
      subject: "Our call",
      body_preview: `We have to cancel our call. Cancel here: ${CANCEL_URL}`,
      body_full: `We have to cancel our call. Cancel here: ${CANCEL_URL}`,
      source: "owner_mailbox",
      created_at: minutesAgo(24 * 60)
    });
    if (error) throw new Error(`email log: ${error.message}`);
    const runId = await enqueueReminderRun(db, flowId, biz, lead, eventId, startsAt);

    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    const reminder = (await getSteps(db, runId)).find((s) => s.step_index === 0);
    expect(reminder?.status).toBe("skipped");
    expect((reminder?.result as { skipped?: string })?.skipped).toBe(
      "reminder_superseded_by_cancelled"
    );
  });
});
