import { beforeAll, describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import { GOAL_NOT_MET_SKIP } from "../../supabase/functions/_shared/ai_flows/goal_events";
import {
  HOMELIGHT_CONTACT_MISSING_VAR,
  HOMELIGHT_LATE_DETAILS_SENT_VAR
} from "../../supabase/functions/_shared/ai_flows/homelight_contact_retry";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  ageRun,
  createFlow,
  enqueueRun,
  getContactTags,
  getRun,
  getSteps,
  minutesAgo,
  seedBusiness,
  seedContact,
  serviceDb,
  tickWorker
} from "./harness";

/**
 * The REAL ai-flow-worker against a REAL local Postgres: run claiming,
 * persistence, revision bumps, wait_for_reply park + timeout resume (the
 * `resume_overdue_reply_waits` RPC), sleep deferral via earliest_claim_at,
 * stale-lease reclaim, and test-mode simulation, the layer the in-process
 * suites cannot reach (the Truly incident's dead-end lived exactly in this
 * park/resume state machine).
 *
 * Each test seeds its own business so scenarios are isolated; the local
 * stack is throwaway (fresh `supabase start` per CI run).
 */

const LEAD = "+14165550123";

/**
 * Schema-validated fixture (a broken fixture must fail loudly here). Every
 * flow opens with the extract step real flows use, the semantic validator
 * requires {{vars.lead_phone}} to be produced before it is consumed, and
 * with no GOOGLE_API_KEY in the served worker the extraction falls back to
 * the regex phone scan over the trigger windowText (also a real prod path).
 */
function flow(steps: unknown[]): Record<string, unknown> {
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

let db: SupabaseClient;

beforeAll(() => {
  db = serviceDb();
});

describe("run persistence", () => {
  it("executes a run to done: step rows, contact write, current_step, revision bump", async () => {
    const biz = await seedBusiness(db, "IT persistence");
    await seedContact(db, biz, LEAD);
    const flowId = await createFlow(
      db,
      biz,
      flow([
        { id: "tag", type: "update_contact", addTags: ["Integration"], phoneVar: "lead_phone" },
        { id: "milestone", type: "goal", label: "Reached", events: [{ kind: "replied" }] }
      ])
    );
    // vars deliberately empty: lead_phone must come from the extract step's
    // keyless regex fallback over the trigger windowText (a real prod path).
    const runId = await enqueueRun(db, flowId, biz, TRIGGER);
    const before = await getRun(db, runId);

    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    expect(run.current_step).toBe(3);
    expect(run.last_error).toBeNull();
    expect(run.revision).toBeGreaterThan(before.revision);
    expect(run.context.vars?.lead_phone).toBe(LEAD);

    const steps = await getSteps(db, runId);
    // Walking into a goal without a real event is not a conversion.
    expect(steps.map((s) => [s.step_type, s.status])).toEqual([
      ["extract_text", "done"],
      ["update_contact", "done"],
      ["goal", "skipped"]
    ]);
    expect((steps[2].result as { skipped?: string }).skipped).toBe(GOAL_NOT_MET_SKIP);
    expect((steps[2].result as { reached_via?: string }).reached_via).toBeUndefined();
    expect(await getContactTags(db, biz, LEAD)).toContain("Integration");
  });

  it("a disabled flow's queued run is canceled, not executed", async () => {
    const biz = await seedBusiness(db, "IT disabled");
    const flowId = await createFlow(
      db,
      biz,
      flow([{ id: "milestone", type: "goal", label: "Never", events: [{ kind: "replied" }] }]),
      false
    );
    const runId = await enqueueRun(db, flowId, biz, TRIGGER);
    await tickWorker();
    const run = await getRun(db, runId);
    expect(run.status).toBe("canceled");
    expect((await getSteps(db, runId)).every((s) => s.status !== "done")).toBe(true);
  });
});

describe("wait_for_reply park + timeout (resume_overdue_reply_waits RPC)", () => {
  it("parks awaiting_reply with a respond-by deadline, then times out into the no-reply branch", async () => {
    const biz = await seedBusiness(db, "IT waits");
    await seedContact(db, biz, LEAD);
    const flowId = await createFlow(
      db,
      biz,
      flow([
        {
          id: "wait",
          type: "wait_for_reply",
          saveAs: "reply",
          phoneVar: "lead_phone",
          timeoutMinutes: 30
        },
        {
          id: "tag_noreply",
          type: "update_contact",
          when: { var: "reply", equals: "no_reply" },
          addTags: ["NoReply"],
          phoneVar: "lead_phone"
        },
        {
          id: "tag_replied",
          type: "update_contact",
          when: { var: "reply", notEquals: "no_reply" },
          addTags: ["Replied"],
          phoneVar: "lead_phone"
        }
      ])
    );
    const runId = await enqueueRun(db, flowId, biz, TRIGGER);

    await tickWorker();
    const parked = await getRun(db, runId);
    expect(parked.status).toBe("awaiting_reply");
    expect(parked.respond_by_at).not.toBeNull();
    expect(new Date(parked.respond_by_at!).getTime()).toBeGreaterThan(Date.now());
    expect(parked.context.waiting_reply).toMatchObject({ from: LEAD });

    // Nothing to do while the deadline is in the future.
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("awaiting_reply");

    // Age the deadline into the past: the next tick's RPC resumes it with
    // the no-reply sentinel and the flow takes the no-reply arm.
    await ageRun(db, runId, { respond_by_at: minutesAgo(5) });
    await tickWorker();
    const done = await getRun(db, runId);
    expect(done.status).toBe("done");
    expect(done.context.vars?.reply).toBe("no_reply");
    const tags = await getContactTags(db, biz, LEAD);
    expect(tags).toContain("NoReply");
    expect(tags).not.toContain("Replied");
    const steps = await getSteps(db, runId);
    expect(steps.find((s) => s.step_index === 2 + STEP_OFFSET)?.status).toBe("skipped");
  });
});

describe("sleep deferral (earliest_claim_at)", () => {
  it("defers the run instead of busy-waiting, and resumes once the deferral lapses", async () => {
    const biz = await seedBusiness(db, "IT sleep");
    await seedContact(db, biz, LEAD);
    const flowId = await createFlow(
      db,
      biz,
      flow([
        { id: "nap", type: "sleep", minutes: 45 },
        { id: "tag_awake", type: "update_contact", addTags: ["Awake"], phoneVar: "lead_phone" }
      ])
    );
    const runId = await enqueueRun(db, flowId, biz, TRIGGER);

    await tickWorker();
    const deferred = await getRun(db, runId);
    expect(deferred.status).toBe("queued");
    expect(deferred.earliest_claim_at).not.toBeNull();
    const resumeMs = new Date(deferred.earliest_claim_at!).getTime();
    expect(resumeMs).toBeGreaterThan(Date.now() + 40 * 60_000);
    // The sleep marker is stamped so re-entry never re-sleeps.
    expect(Object.keys(deferred.context.vars ?? {}).some((k) => k.startsWith("__slept"))).toBe(
      true
    );

    // Still deferred: a tick must NOT claim it early.
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("queued");
    expect((await getContactTags(db, biz, LEAD)).includes("Awake")).toBe(false);

    await ageRun(db, runId, { earliest_claim_at: minutesAgo(1) });
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");
    expect(await getContactTags(db, biz, LEAD)).toContain("Awake");
  });
});

describe("stale-lease reclaim (reclaim_stale_ai_flow_runs RPC)", () => {
  it("a run stuck 'running' on a dead lease is reclaimed and finishes", async () => {
    const biz = await seedBusiness(db, "IT reclaim");
    const flowId = await createFlow(
      db,
      biz,
      flow([{ id: "milestone", type: "goal", label: "Reached", events: [{ kind: "replied" }] }])
    );
    const runId = await enqueueRun(db, flowId, biz, TRIGGER, {}, { status: "running" });
    await ageRun(db, runId, { claimed_at: minutesAgo(20) });

    await tickWorker();
    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
  });
});

describe("group_lead_phone seeding gate (worker executeRun)", () => {
  // A referral-style group thread: the service's DID sent the intro, the
  // business DID and the lead (seller) are the other two participants. The
  // lead's number appears NOWHERE in the message text, the roster is the
  // only way to identify it, which is exactly why the var exists.
  const SERVICE = "+13144708990";
  const BIZ_DID = "+16028053377";
  const SELLER = "+16025551234";

  /**
   * A flow whose SMS trigger PINS the sender to the service via from_matches,
   * with a single pure goal step (the seeding happens at run start, before any
   * step, and is persisted in context.vars). Not the shared flow() helper,
   * that one hard-codes an empty-conditions trigger.
   */
  function pinnedGroupFlow(): Record<string, unknown> {
    const def = {
      version: 1,
      trigger: {
        channel: "sms",
        conditions: [{ type: "from_matches", value: "3144708990" }]
      },
      options: { suppressDefaultReply: false },
      steps: [{ id: "milestone", type: "goal", label: "Seeded", events: [{ kind: "replied" }] }]
    };
    parseAiFlowDefinition(def);
    return def;
  }

  const groupTrigger = (from: string) => ({
    channel: "sms",
    from,
    to: BIZ_DID,
    participants: [SERVICE, BIZ_DID, SELLER],
    group: true,
    windowText: "New referral, connecting you with a seller in your area."
  });

  it("service-sent (sender pinned): seeds the seller as group_lead_phone", async () => {
    const biz = await seedBusiness(db, "IT group pinned");
    const flowId = await createFlow(db, biz, pinnedGroupFlow());
    const runId = await enqueueRun(db, flowId, biz, groupTrigger(SERVICE));

    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    // Roster minus the pinned sender (service) minus our own DID = the seller.
    expect(run.context.vars?.group_lead_phone).toBe(SELLER);
  });

  it("lead-sent group message: group_lead_phone stays empty (the bug-2 gate)", async () => {
    // The failure this gate closes: the LEAD themselves sends the matched
    // group message. The sender is no longer the pinned service, so the
    // roster remainder would be the SERVICE, a stranger this var must never
    // carry (it can be texted). senderPinnedByFromMatches sees from != the
    // from_matches value and refuses to seed. (enqueueRun inserts the run
    // directly, exercising the worker gate regardless of trigger eval.)
    const biz = await seedBusiness(db, "IT group leadsent");
    const flowId = await createFlow(db, biz, pinnedGroupFlow());
    const runId = await enqueueRun(db, flowId, biz, groupTrigger(SELLER));

    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    expect(run.context.vars?.group_lead_phone).toBe("");
  });

  it("no from_matches pin at all: group_lead_phone stays empty", async () => {
    const biz = await seedBusiness(db, "IT group unpinned");
    const def = {
      version: 1,
      trigger: {
        channel: "sms",
        conditions: [{ type: "contains", value: "referral", caseInsensitive: true }]
      },
      options: { suppressDefaultReply: false },
      steps: [{ id: "milestone", type: "goal", label: "Seeded", events: [{ kind: "replied" }] }]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    // Even the service as sender must not seed without a declared pin.
    const runId = await enqueueRun(db, flowId, biz, groupTrigger(SERVICE));

    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    expect(run.context.vars?.group_lead_phone).toBe("");
  });
});

describe("test-mode runs", () => {
  it("simulates side effects (no real sends) and bypasses the enabled check", async () => {
    const biz = await seedBusiness(db, "IT testmode");
    const flowId = await createFlow(
      db,
      biz,
      flow([
        { id: "text", type: "send_sms", to: "{{vars.lead_phone}}", body: "Hi {{vars.lead_phone}}!" }
      ]),
      false // disabled, test runs must still execute
    );
    const runId = await enqueueRun(db, flowId, biz, { ...TRIGGER, test_mode: true });
    await tickWorker();
    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    const steps = await getSteps(db, runId);
    const send = steps[STEP_OFFSET];
    expect(send.status).toBe("done");
    expect((send.result as { simulated?: string }).simulated).toBe("send_sms");
    expect((send.result as { body?: string }).body).toBe(`Hi ${LEAD}!`);

    // No real outbound was logged, the send never left the simulator.
    const { data: outbound } = await db
      .from("sms_outbound_log")
      .select("id")
      .eq("business_id", biz);
    expect(outbound ?? []).toHaveLength(0);
  });
});

describe("contact timezone refresh after a late phone (same claim)", () => {
  it("defers the send on the lead clock when the phone is extracted mid-run", async () => {
    const biz = await seedBusiness(db, "IT late phone tz");
    // Business clock (New York) is 3h ahead of the contact clock (Los
    // Angeles); both observe DST on the same dates, so the offset is stable.
    const { error: bizErr } = await db
      .from("businesses")
      .update({ timezone: "America/New_York" })
      .eq("id", biz);
    expect(bizErr).toBeNull();
    await seedContact(db, biz, LEAD, { timezone: "America/Los_Angeles" });

    // A 3h quiet window centred on the current Los Angeles hour: inside it
    // on the contact clock, outside it on the business clock (New York is
    // 3h ahead, so its local time sits an hour past the window end). Every
    // margin is at least an hour, so the verdict cannot flip while the run
    // executes a few seconds later.
    const laHour = Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Los_Angeles",
        hour: "numeric",
        hourCycle: "h23"
      }).format(new Date())
    );
    const hh = (h: number) => `${(((h % 24) + 24) % 24).toString().padStart(2, "0")}:00`;
    const def = {
      version: 1,
      trigger: { channel: "webhook", conditions: [] },
      options: { suppressDefaultReply: false },
      steps: [
        {
          id: "extract",
          type: "extract_text",
          fields: [{ name: "lead_phone", description: "The lead's phone number" }]
        },
        {
          id: "text",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "Hi, following up",
          quietHours: {
            timezone: "recipient",
            noSendAfter: hh(laHour - 1),
            resumeAt: hh(laHour + 2)
          }
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    // Webhook run: no trigger sender, so the claim starts with no phone key
    // and no contact zone; the lead phone only appears when the extract
    // step runs.
    const runId = await enqueueRun(db, flowId, biz, {
      channel: "webhook",
      windowText: `New integration lead. Phone: ${LEAD}. Please follow up.`
    });

    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.context.vars?.lead_phone).toBe(LEAD);
    // Deferred on the contact clock, not sent on the business clock.
    expect(run.status).toBe("queued");
    expect(run.earliest_claim_at).not.toBeNull();
    const steps = await getSteps(db, runId);
    expect(steps.map((s) => [s.step_type, s.status])).toEqual([
      ["extract_text", "done"],
      ["send_sms", "pending"]
    ]);
    expect((steps[1].result as { reason?: string }).reason).toBe("sms_quiet_hours");
    const { data: outbound } = await db
      .from("sms_outbound_log")
      .select("id")
      .eq("business_id", biz);
    expect(outbound ?? []).toHaveLength(0);
  });

  const FIRST = "+14165550124";
  const OTHER = "+14165550125";
  const BUSINESS_DID = "+16028053377";

  async function seedTelnyx(biz: string): Promise<void> {
    const { error } = await db.from("business_telnyx_settings").insert({
      business_id: biz,
      telnyx_messaging_profile_id: "itest-profile",
      telnyx_sms_from_e164: BUSINESS_DID
    });
    if (error) throw new Error(`telnyx settings: ${error.message}`);
  }

  async function settleRun(runId: string): Promise<void> {
    for (let i = 0; i < 10; i++) {
      await tickWorker();
      const status = (await getRun(db, runId)).status;
      if (status !== "queued" && status !== "running") break;
    }
  }

  /** A 3h quiet window centred on the current hour in the given zone (see the first test). */
  function recipientQuietHoursIn(
    timeZone: string
  ): { timezone: string; noSendAfter: string; resumeAt: string } {
    const zoneHour = Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone,
        hour: "numeric",
        hourCycle: "h23"
      }).format(new Date())
    );
    const hh = (h: number) => `${(((h % 24) + 24) % 24).toString().padStart(2, "0")}:00`;
    return { timezone: "recipient", noSendAfter: hh(zoneHour - 1), resumeAt: hh(zoneHour + 2) };
  }

  /** A 3h quiet window centred on the current Los Angeles hour (see the first test). */
  function recipientQuietHours(): { timezone: string; noSendAfter: string; resumeAt: string } {
    return recipientQuietHoursIn("America/Los_Angeles");
  }

  async function outboundTo(biz: string): Promise<string[]> {
    const { data, error } = await db
      .from("sms_outbound_log")
      .select("to_e164")
      .eq("business_id", biz);
    if (error) throw new Error(`sms_outbound_log read: ${error.message}`);
    return (data ?? []).map((r) => (r as { to_e164: string }).to_e164);
  }

  it("clears the first phone's zone when a later phone has no zone", async () => {
    const biz = await seedBusiness(db, "IT late phone no zone");
    const { error: bizErr } = await db
      .from("businesses")
      .update({ timezone: "America/New_York" })
      .eq("id", biz);
    expect(bizErr).toBeNull();
    await seedTelnyx(biz);
    // The claim starts on the first phone's Los Angeles clock...
    await seedContact(db, biz, FIRST, { timezone: "America/Los_Angeles" });
    // ...and the lead phone extracted mid-run has no contact row at all.
    const flowId = await createFlow(
      db,
      biz,
      flow([
        {
          id: "text",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "Hi, following up",
          quietHours: recipientQuietHours()
        }
      ])
    );
    const runId = await enqueueRun(db, flowId, biz, {
      channel: "sms",
      from: FIRST,
      windowText: `New integration lead. Phone: ${LEAD}. Please follow up.`
    });

    await settleRun(runId);

    const run = await getRun(db, runId);
    expect(run.context.vars?.lead_phone).toBe(LEAD);
    // The new phone has no stored zone, so quiet hours fall through to the
    // business clock (New York, outside the window) instead of deferring on
    // the first phone's Los Angeles clock.
    expect(run.status).toBe("done");
    const steps = await getSteps(db, runId);
    expect(steps.map((s) => [s.step_type, s.status])).toEqual([
      ["extract_text", "done"],
      ["send_sms", "done"]
    ]);
    expect(await outboundTo(biz)).toEqual([LEAD]);
  });

  it("does not borrow the clock of a send_sms toRef contact when a phone key exists", async () => {
    const biz = await seedBusiness(db, "IT phone key beats toRef tz");
    const { error: bizErr } = await db
      .from("businesses")
      .update({ timezone: "America/New_York" })
      .eq("id", biz);
    expect(bizErr).toBeNull();
    await seedTelnyx(biz);
    // The phone key's own row has no zone...
    await seedContact(db, biz, LEAD);
    // ...while the send step points at a different saved contact who does.
    await seedContact(db, biz, OTHER, { timezone: "America/Los_Angeles" });
    const { data: otherRow, error: otherErr } = await db
      .from("contacts")
      .select("id")
      .eq("business_id", biz)
      .eq("customer_e164", OTHER)
      .single();
    expect(otherErr).toBeNull();
    const otherId = (otherRow as { id: string }).id;
    const flowId = await createFlow(
      db,
      biz,
      flow([
        {
          id: "text",
          type: "send_sms",
          toRef: { source: "contact", id: otherId },
          body: "Hi, following up",
          quietHours: recipientQuietHours()
        }
      ])
    );
    const runId = await enqueueRun(db, flowId, biz, {
      ...TRIGGER,
      windowText: `New integration lead. Phone: ${LEAD}. Please follow up.`
    });

    await settleRun(runId);

    const run = await getRun(db, runId);
    expect(run.context.vars?.lead_phone).toBe(LEAD);
    // The phone key names the recipient, so the toRef contact's Los Angeles
    // clock must not decide quiet hours; the business clock does, and the
    // send goes out to the toRef contact.
    expect(run.status).toBe("done");
    const steps = await getSteps(db, runId);
    expect(steps.map((s) => [s.step_type, s.status])).toEqual([
      ["extract_text", "done"],
      ["send_sms", "done"]
    ]);
    expect(await outboundTo(biz)).toEqual([OTHER]);
  });

  it("a sentinel lead_phone does not clear the trigger sender's zone", async () => {
    const biz = await seedBusiness(db, "IT sentinel phone tz");
    const { error: bizErr } = await db
      .from("businesses")
      .update({ timezone: "America/New_York" })
      .eq("id", biz);
    expect(bizErr).toBeNull();
    await seedTelnyx(biz);
    // The claim starts on the trigger sender's Los Angeles clock...
    await seedContact(db, biz, FIRST, { timezone: "America/Los_Angeles" });
    const { data: firstRow, error: firstErr } = await db
      .from("contacts")
      .select("id")
      .eq("business_id", biz)
      .eq("customer_e164", FIRST)
      .single();
    expect(firstErr).toBeNull();
    const firstId = (firstRow as { id: string }).id;
    // ...with a flow that texts that same saved contact. No extract step:
    // lead_phone arrives in vars as the "none" sentinel an extract that
    // found no number publishes (see sanitizeExtractedPhone).
    const def = {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      options: { suppressDefaultReply: false },
      steps: [
        {
          id: "text",
          type: "send_sms",
          toRef: { source: "contact", id: firstId },
          body: "Hi, following up",
          quietHours: recipientQuietHours()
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
        from: FIRST,
        windowText: "Hi, I am interested in selling my home. Please call me back."
      },
      { lead_phone: "none" }
    );

    await settleRun(runId);

    const run = await getRun(db, runId);
    // The sentinel names no contact, so the mid-claim refresh must not
    // look it up and clear the sender's Los Angeles clock: the send defers
    // on that clock instead of going out on the business (New York) clock.
    expect(run.status).toBe("queued");
    expect(run.earliest_claim_at).not.toBeNull();
    const steps = await getSteps(db, runId);
    expect(steps.map((s) => [s.step_type, s.status])).toEqual([["send_sms", "pending"]]);
    expect((steps[0].result as { reason?: string }).reason).toBe("sms_quiet_hours");
    expect(await outboundTo(biz)).toEqual([]);
  });

  it("other no-value spellings ('n/a', 'na', 'null', 'unknown') do not clear the trigger sender's zone", async () => {
    // #2262 r5 item 1: phoneKeyValue used to drop only "none", so a
    // lead_phone of "n/a", "na", "null" or "unknown" counted as a phone
    // key, looked up no contact row, and cleared the sender's Los Angeles
    // clock. Same setup as the "none" test above, one run per spelling.
    // The stored zone is authoritative (owner source): FIRST is a 416
    // Toronto number, so on #2307's code a weak stored zone would be
    // overwritten by area-code inference and the send would no longer
    // defer on the Los Angeles clock this test is built around.
    for (const sentinel of ["n/a", "na", "null", "unknown"]) {
      const biz = await seedBusiness(db, `IT sentinel phone tz ${sentinel}`);
      const { error: bizErr } = await db
        .from("businesses")
        .update({ timezone: "America/New_York" })
        .eq("id", biz);
      expect(bizErr).toBeNull();
      await seedTelnyx(biz);
      await seedContact(db, biz, FIRST, {
        timezone: "America/Los_Angeles",
        timezone_source: "owner"
      });
      const { data: firstRow, error: firstErr } = await db
        .from("contacts")
        .select("id")
        .eq("business_id", biz)
        .eq("customer_e164", FIRST)
        .single();
      expect(firstErr).toBeNull();
      const firstId = (firstRow as { id: string }).id;
      const def = {
        version: 1,
        trigger: { channel: "sms", conditions: [] },
        options: { suppressDefaultReply: false },
        steps: [
          {
            id: "text",
            type: "send_sms",
            toRef: { source: "contact", id: firstId },
            body: "Hi, following up",
            quietHours: recipientQuietHours()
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
          from: FIRST,
          windowText: "Hi, I am interested in selling my home. Please call me back."
        },
        { lead_phone: sentinel }
      );

      await settleRun(runId);

      const run = await getRun(db, runId);
      // The sentinel names no contact, so the mid-claim refresh must not
      // look it up and clear the sender's Los Angeles clock: the send
      // defers on that clock instead of going out on the business clock.
      expect(run.status).toBe("queued");
      expect(run.earliest_claim_at).not.toBeNull();
      const steps = await getSteps(db, runId);
      expect(steps.map((s) => [s.step_type, s.status])).toEqual([["send_sms", "pending"]]);
      expect((steps[0].result as { reason?: string }).reason).toBe("sms_quiet_hours");
      expect(await outboundTo(biz)).toEqual([]);
    }
  });

  it("a stored zone with no timezone_source is used for the recipient clock", async () => {
    // #2262 r5 item 1 follow-up: the sentinel tests seed the contact with
    // timezone_source "owner" so #2307's area-code inference cannot
    // override the stored zone. This test keeps a run with NO
    // timezone_source covered instead of seeded around: the contact is a
    // 415 San Francisco number with a stored Los Angeles zone and no
    // source, so on #2307's code area-code inference (415 -> Los Angeles)
    // agrees with the stored zone and the send still defers on it. The
    // business clock is New York, so deferral proves the recipient clock
    // was used, not the business one.
    const SF = "+14155550199";
    const biz = await seedBusiness(db, "IT no-source zone tz");
    const { error: bizErr } = await db
      .from("businesses")
      .update({ timezone: "America/New_York" })
      .eq("id", biz);
    expect(bizErr).toBeNull();
    await seedTelnyx(biz);
    await seedContact(db, biz, SF, { timezone: "America/Los_Angeles" });
    const { data: sfRow, error: sfErr } = await db
      .from("contacts")
      .select("id")
      .eq("business_id", biz)
      .eq("customer_e164", SF)
      .single();
    expect(sfErr).toBeNull();
    const sfId = (sfRow as { id: string }).id;
    const def = {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      options: { suppressDefaultReply: false },
      steps: [
        {
          id: "text",
          type: "send_sms",
          toRef: { source: "contact", id: sfId },
          body: "Hi, following up",
          quietHours: recipientQuietHoursIn("America/Los_Angeles")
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
        from: SF,
        windowText: "Hi, I am interested in selling my home. Please call me back."
      },
      {}
    );

    await settleRun(runId);

    const run = await getRun(db, runId);
    // The stored Los Angeles zone dates the send even with no source on
    // the row: it defers on that clock instead of going out on the
    // business (New York) clock.
    expect(run.status).toBe("queued");
    expect(run.earliest_claim_at).not.toBeNull();
    const steps = await getSteps(db, runId);
    expect(steps.map((s) => [s.step_type, s.status])).toEqual([["send_sms", "pending"]]);
    expect((steps[0].result as { reason?: string }).reason).toBe("sms_quiet_hours");
    expect(await outboundTo(biz)).toEqual([]);
  });

  it("an empty quiet-hours zone dates the today check in the flow window", async () => {
    const biz = await seedBusiness(db, "IT reminder flow window tz");
    // No business timezone and no contact timezone: quiet hours resolve
    // to "", so only the flow window can date the reminder.
    await seedContact(db, biz, LEAD);
    await seedTelnyx(biz);
    // The event is 25h out, a different New York day than now, so a
    // "today" reminder dated in the flow window must be skipped as stale.
    const eventStart = new Date(Date.now() + 25 * 60 * 60_000).toISOString();
    const def = {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      options: { suppressDefaultReply: false },
      timeWindow: { timezone: "America/New_York", start: "00:00", end: "23:59" },
      steps: [
        {
          id: "extract",
          type: "extract_text",
          fields: [{ name: "lead_phone", description: "The lead's phone number" }]
        },
        {
          id: "text",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "Reminder: your appointment is today at 2pm, don't forget to hop on!",
          quietHours: { timezone: "recipient", noSendAfter: "21:00", resumeAt: "09:00" }
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    const runId = await enqueueRun(db, flowId, biz, { ...TRIGGER, starts_at: eventStart });

    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    const steps = await getSteps(db, runId);
    expect(steps.map((s) => [s.step_type, s.status])).toEqual([
      ["extract_text", "done"],
      ["send_sms", "skipped"]
    ]);
    expect((steps[1].result as { skipped?: string }).skipped).toBe("today_on_another_day");
    expect(await outboundTo(biz)).toEqual([]);
  });
});

describe("HomeLight late details park at the last step", () => {
  const OWNER_CELL = "+16194800100";
  const TEAM_CELL = "+16194800200";
  const BUSINESS_DID = "+16028053377";
  const JOSEPH_EMAIL = "joseph.king@example.com";
  const JOSEPH_ADDRESS = "1234 E Main St, Mesa, AZ 85205";

  /** Phoenix hour now, as a zero-padded "HH:00" wall time. */
  function phoenixHour(offset: number): string {
    const hour = Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Phoenix",
        hour: "numeric",
        hourCycle: "h23"
      }).format(new Date())
    );
    return `${(((hour + offset) % 24 + 24) % 24).toString().padStart(2, "0")}:00`;
  }

  /** A one-hour Phoenix window that ended two hours ago: closed right now. */
  function closedWindow(): { timezone: string; start: string; end: string } {
    return { timezone: "America/Phoenix", start: phoenixHour(-3), end: phoenixHour(-2) };
  }

  /** A three-hour Phoenix window around now: open right now. */
  function openWindow(): { timezone: string; start: string; end: string } {
    return { timezone: "America/Phoenix", start: phoenixHour(-1), end: phoenixHour(2) };
  }

  /** The extract-only flow, with a flow-level time window. */
  function hlDef(timeWindow: { timezone: string; start: string; end: string }): Record<string, unknown> {
    const def = {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      options: { suppressDefaultReply: false },
      timeWindow,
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

  async function outboundTo(biz: string): Promise<string[]> {
    const { data, error } = await db
      .from("sms_outbound_log")
      .select("to_e164")
      .eq("business_id", biz);
    if (error) throw new Error(`sms_outbound_log read: ${error.message}`);
    return (data ?? []).map((r) => (r as { to_e164: string }).to_e164);
  }

  it("parks at the last step and still sends on resume", async () => {
    const biz = await seedBusiness(db, "IT homelight late details last step");
    const { error: telnyxErr } = await db.from("business_telnyx_settings").insert({
      business_id: biz,
      telnyx_messaging_profile_id: "itest-profile",
      telnyx_sms_from_e164: BUSINESS_DID,
      forward_to_e164: OWNER_CELL
    });
    if (telnyxErr) throw new Error(`telnyx settings: ${telnyxErr.message}`);
    const { data: member, error: rosterErr } = await db
      .from("ai_flow_team_members")
      .insert({ business_id: biz, name: "Team Tess", phone_e164: TEAM_CELL, active: true })
      .select("id")
      .single();
    if (rosterErr) throw new Error(`roster: ${rosterErr.message}`);
    await seedContact(db, biz, LEAD, { owner_employee_id: member.id });

    const flowId = await createFlow(db, biz, hlDef(closedWindow()));
    const runVars = {
      lead_first_name: "Joseph",
      lead_phone: LEAD,
      lead_email: JOSEPH_EMAIL,
      lead_address: JOSEPH_ADDRESS,
      [HOMELIGHT_CONTACT_MISSING_VAR]: "yes"
    };
    const runId = await enqueueRun(db, flowId, biz, TRIGGER, runVars);

    // The extract step is the only step, so the park lands at
    // current_step == step count and the run must not complete yet.
    await tickWorker();
    const parked = await getRun(db, runId);
    expect(parked.status).toBe("queued");
    expect(parked.current_step).toBe(1);
    expect(parked.earliest_claim_at).not.toBeNull();
    expect(new Date(parked.earliest_claim_at!).getTime()).toBeGreaterThan(Date.now());
    expect(await outboundTo(biz)).toEqual([]);

    // Reopen the window and resume: the run must send both texts once,
    // stamp the sent var, clear the missing flag, and complete.
    const { error: flowErr } = await db
      .from("ai_flows")
      .update({ definition: hlDef(openWindow()) })
      .eq("id", flowId);
    if (flowErr) throw new Error(`flow update: ${flowErr.message}`);
    await ageRun(db, runId, { earliest_claim_at: minutesAgo(1) });
    for (let i = 0; i < 10; i++) {
      await tickWorker();
      if ((await getRun(db, runId)).status !== "queued") break;
    }
    const done = await getRun(db, runId);
    expect(done.status).toBe("done");
    const sent = await outboundTo(biz);
    expect(sent).toHaveLength(2);
    expect(sent).toContain(OWNER_CELL);
    expect(sent).toContain(TEAM_CELL);
    const vars = done.context.vars as Record<string, unknown>;
    expect(vars[HOMELIGHT_LATE_DETAILS_SENT_VAR]).toBe("late_details_sent");
    expect(vars[HOMELIGHT_CONTACT_MISSING_VAR]).toBeUndefined();
  });
});

describe("HomeLight late details park after the epilogue", () => {
  const OWNER_CELL = "+16194800100";
  const TEAM_CELL = "+16194800200";
  const BUSINESS_DID = "+16028053377";
  const JOSEPH_EMAIL = "joseph.king@example.com";
  const JOSEPH_ADDRESS = "1234 E Main St, Mesa, AZ 85205";

  /** Phoenix hour now, as a zero-padded "HH:00" wall time. */
  function phoenixHour(offset: number): string {
    const hour = Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Phoenix",
        hour: "numeric",
        hourCycle: "h23"
      }).format(new Date())
    );
    return `${(((hour + offset) % 24 + 24) % 24).toString().padStart(2, "0")}:00`;
  }

  /** A one-hour Phoenix window that ended two hours ago: closed right now. */
  function closedWindow(): { timezone: string; start: string; end: string } {
    return { timezone: "America/Phoenix", start: phoenixHour(-3), end: phoenixHour(-2) };
  }

  /** A three-hour Phoenix window around now: open right now. */
  function openWindow(): { timezone: string; start: string; end: string } {
    return { timezone: "America/Phoenix", start: phoenixHour(-1), end: phoenixHour(2) };
  }

  async function outboundTo(biz: string): Promise<string[]> {
    const { data, error } = await db
      .from("sms_outbound_log")
      .select("to_e164")
      .eq("business_id", biz);
    if (error) throw new Error(`sms_outbound_log read: ${error.message}`);
    return (data ?? []).map((r) => (r as { to_e164: string }).to_e164);
  }

  async function seedHomeLightBiz(name: string): Promise<{ biz: string; memberId: string }> {
    const biz = await seedBusiness(db, name);
    const { error: telnyxErr } = await db.from("business_telnyx_settings").insert({
      business_id: biz,
      telnyx_messaging_profile_id: "itest-profile",
      telnyx_sms_from_e164: BUSINESS_DID,
      forward_to_e164: OWNER_CELL
    });
    if (telnyxErr) throw new Error(`telnyx settings: ${telnyxErr.message}`);
    const { data: member, error: rosterErr } = await db
      .from("ai_flow_team_members")
      .insert({ business_id: biz, name: "Team Tess", phone_e164: TEAM_CELL, active: true })
      .select("id")
      .single();
    if (rosterErr) throw new Error(`roster: ${rosterErr.message}`);
    await seedContact(db, biz, LEAD, { owner_employee_id: member.id });
    return { biz, memberId: member.id };
  }

  /** The run already told the team the details were missing, and now has them. */
  function readyVars(): Record<string, unknown> {
    return {
      lead_first_name: "Joseph",
      lead_name: "Joseph King",
      lead_phone: LEAD,
      lead_email: JOSEPH_EMAIL,
      lead_address: JOSEPH_ADDRESS,
      [HOMELIGHT_CONTACT_MISSING_VAR]: "yes"
    };
  }

  it("a step with skipNextStep that trips the park resumes after the skipped steps", async () => {
    const { biz } = await seedHomeLightBiz("IT homelight park skipNextStep");
    const def = {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      options: { suppressDefaultReply: false },
      timeWindow: closedWindow(),
      steps: [
        {
          id: "gate",
          type: "approval_gate",
          prompt: "Approve the follow-up?",
          guardsNextSteps: 1
        },
        { id: "guarded", type: "goal", label: "Guarded", events: [{ kind: "replied" }] },
        { id: "after", type: "goal", label: "After", events: [{ kind: "replied" }] }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    const runVars = readyVars();
    // The owner already answered "skip" at the gate: the guarded step must
    // be recorded skipped by the epilogue before the run parks.
    const runId = await enqueueRun(db, flowId, biz, TRIGGER, runVars, {
      context: { trigger: TRIGGER, vars: runVars, approval: { decision: "skip" } }
    });

    await tickWorker();
    const parked = await getRun(db, runId);
    expect(parked.status).toBe("queued");
    // The park re-queues AFTER the guarded step, not at it: the epilogue
    // recorded the guarded step skipped before the park.
    expect(parked.current_step).toBe(2);
    expect(parked.earliest_claim_at).not.toBeNull();
    const parkedSteps = await getSteps(db, runId);
    expect(parkedSteps.map((s) => [s.step_type, s.status])).toEqual([
      ["approval_gate", "done"],
      ["goal", "skipped"]
    ]);
    expect((parkedSteps[1].result as { skipped?: string }).skipped).toBe("approval_skipped");
    expect(await outboundTo(biz)).toEqual([]);

    // Reopen the window and resume: the run continues after the guarded
    // step, delivers the late details once, and completes.
    const { error: flowErr } = await db
      .from("ai_flows")
      .update({
        definition: {
          version: 1,
          trigger: { channel: "sms", conditions: [] },
          options: { suppressDefaultReply: false },
          timeWindow: openWindow(),
          steps: def.steps
        }
      })
      .eq("id", flowId);
    if (flowErr) throw new Error(`flow update: ${flowErr.message}`);
    await ageRun(db, runId, { earliest_claim_at: minutesAgo(1) });
    for (let i = 0; i < 10; i++) {
      await tickWorker();
      if ((await getRun(db, runId)).status !== "queued") break;
    }
    const done = await getRun(db, runId);
    expect(done.status).toBe("done");
    const steps = await getSteps(db, runId);
    expect(steps.map((s) => [s.step_type, s.status])).toEqual([
      ["approval_gate", "done"],
      ["goal", "skipped"],
      ["goal", "skipped"]
    ]);
    expect((steps[1].result as { skipped?: string }).skipped).toBe("approval_skipped");
    expect((steps[2].result as { skipped?: string }).skipped).toBe(GOAL_NOT_MET_SKIP);
    const sent = await outboundTo(biz);
    expect(sent).toHaveLength(2);
    expect(sent).toContain(OWNER_CELL);
    expect(sent).toContain(TEAM_CELL);
    const vars = done.context.vars as Record<string, unknown>;
    expect(vars[HOMELIGHT_LATE_DETAILS_SENT_VAR]).toBe("late_details_sent");
    expect(vars[HOMELIGHT_CONTACT_MISSING_VAR]).toBeUndefined();
  });

  it("a step with endRun that trips the park ends the run and still delivers once", async () => {
    const { biz } = await seedHomeLightBiz("IT homelight park endRun");
    const def = {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      options: { suppressDefaultReply: false },
      timeWindow: closedWindow(),
      steps: [
        {
          id: "route",
          type: "route_to_team",
          offerTemplate: "Lead for you",
          ownerFallbackTemplate: "Back to you"
        },
        { id: "after", type: "goal", label: "After", events: [{ kind: "replied" }] }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    const runVars = readyVars();
    // A teammate claimed late (after the offer window lapsed): the route
    // step finalizes with endRun, so the steps after it must never replay.
    const runId = await enqueueRun(db, flowId, biz, TRIGGER, runVars, {
      context: {
        trigger: TRIGGER,
        vars: runVars,
        routing: {
          last_event: "claim",
          late_claim: true,
          claimed_by: TEAM_CELL,
          claimed_name: "Team Tess"
        }
      }
    });

    await tickWorker();
    const parked = await getRun(db, runId);
    expect(parked.status).toBe("queued");
    // The park re-queues at the end of the run (the endRun jump), not at
    // the step after route_to_team: nothing after it may replay.
    expect(parked.current_step).toBe(2);
    expect(parked.earliest_claim_at).not.toBeNull();
    const parkedSteps = await getSteps(db, runId);
    expect(parkedSteps.map((s) => [s.step_type, s.status])).toEqual([["route_to_team", "done"]]);
    // The late-claim owner notice went out during the route step.
    expect(await outboundTo(biz)).toEqual([OWNER_CELL]);

    // Reopen the window and resume: the run ends without replaying the
    // step after route_to_team, and the late details still go out once.
    const { error: flowErr } = await db
      .from("ai_flows")
      .update({
        definition: {
          version: 1,
          trigger: { channel: "sms", conditions: [] },
          options: { suppressDefaultReply: false },
          timeWindow: openWindow(),
          steps: def.steps
        }
      })
      .eq("id", flowId);
    if (flowErr) throw new Error(`flow update: ${flowErr.message}`);
    await ageRun(db, runId, { earliest_claim_at: minutesAgo(1) });
    for (let i = 0; i < 10; i++) {
      await tickWorker();
      if ((await getRun(db, runId)).status !== "queued") break;
    }
    const done = await getRun(db, runId);
    expect(done.status).toBe("done");
    expect(done.current_step).toBe(2);
    const steps = await getSteps(db, runId);
    // The step after route_to_team never ran: no replay.
    expect(steps.map((s) => [s.step_type, s.status])).toEqual([["route_to_team", "done"]]);
    const sent = await outboundTo(biz);
    // Late-claim notice to the owner, then the late details to owner + team.
    expect(sent).toHaveLength(3);
    expect(sent.filter((to) => to === OWNER_CELL)).toHaveLength(2);
    expect(sent).toContain(TEAM_CELL);
    const vars = done.context.vars as Record<string, unknown>;
    expect(vars[HOMELIGHT_LATE_DETAILS_SENT_VAR]).toBe("late_details_sent");
    expect(vars[HOMELIGHT_CONTACT_MISSING_VAR]).toBeUndefined();
  });

  it("a normal step parks at index+1 as today", async () => {
    const { biz } = await seedHomeLightBiz("IT homelight park normal step");
    const def = {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      options: { suppressDefaultReply: false },
      timeWindow: closedWindow(),
      steps: [
        {
          id: "extract",
          type: "extract_text",
          fields: [{ name: "lead_phone", description: "The lead's phone number" }]
        },
        { id: "after", type: "update_contact", addTags: ["ParkAfter"], phoneVar: "lead_phone" }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    const runId = await enqueueRun(db, flowId, biz, TRIGGER, readyVars());

    await tickWorker();
    const parked = await getRun(db, runId);
    expect(parked.status).toBe("queued");
    expect(parked.current_step).toBe(1);
    expect(parked.earliest_claim_at).not.toBeNull();
    expect(await outboundTo(biz)).toEqual([]);

    // Reopen the window and resume: the next step runs, the late details
    // go out once, and the run completes.
    const { error: flowErr } = await db
      .from("ai_flows")
      .update({
        definition: {
          version: 1,
          trigger: { channel: "sms", conditions: [] },
          options: { suppressDefaultReply: false },
          timeWindow: openWindow(),
          steps: def.steps
        }
      })
      .eq("id", flowId);
    if (flowErr) throw new Error(`flow update: ${flowErr.message}`);
    await ageRun(db, runId, { earliest_claim_at: minutesAgo(1) });
    for (let i = 0; i < 10; i++) {
      await tickWorker();
      if ((await getRun(db, runId)).status !== "queued") break;
    }
    const done = await getRun(db, runId);
    expect(done.status).toBe("done");
    const steps = await getSteps(db, runId);
    expect(steps.map((s) => [s.step_type, s.status])).toEqual([
      ["extract_text", "done"],
      ["update_contact", "done"]
    ]);
    expect(await getContactTags(db, biz, LEAD)).toContain("ParkAfter");
    const sent = await outboundTo(biz);
    expect(sent).toHaveLength(2);
    expect(sent).toContain(OWNER_CELL);
    expect(sent).toContain(TEAM_CELL);
    const vars = done.context.vars as Record<string, unknown>;
    expect(vars[HOMELIGHT_LATE_DETAILS_SENT_VAR]).toBe("late_details_sent");
    expect(vars[HOMELIGHT_CONTACT_MISSING_VAR]).toBeUndefined();
  });
});
