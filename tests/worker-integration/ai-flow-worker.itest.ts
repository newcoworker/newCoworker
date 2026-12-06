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
import { awaitSafeHourMargin } from "./safe-hour-margin";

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
  const BIZ_DID = "+16025550123";
  const SELLER = "+16025550121";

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

  it("does not persist an inferred timezone onto contacts", async () => {
    // Bugbot c67K36I: the claim-start inference persists a unique
    // area-code zone even in test mode, so a test send created a real
    // contact row (or overwrote a live zone). No contact row exists
    // for the 416 lead, so on old code the persist inserts one.
    const biz = await seedBusiness(db, "IT testmode no tz persist");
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
    const { data: contacts } = await db
      .from("contacts")
      .select("id")
      .eq("business_id", biz)
      .eq("customer_e164", LEAD);
    expect(contacts ?? []).toHaveLength(0);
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
    // The stored zone is authoritative (owner source): the lead number
    // is a 416 Toronto number, so a weak stored zone would be overwritten
    // by area-code inference and the send would no longer defer on the
    // Los Angeles clock this test is built around.
    await seedContact(db, biz, LEAD, {
      timezone: "America/Los_Angeles",
      timezone_source: "owner"
    });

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

  it("reruns inference on a mid-claim phone change to a split number with no saved zone", async () => {
    const biz = await seedBusiness(db, "IT late phone 701 inference");
    const { error: bizErr } = await db
      .from("businesses")
      .update({ timezone: "America/New_York" })
      .eq("id", biz);
    expect(bizErr).toBeNull();
    // The 701 lead has a contact row but no stored zone, so the claim
    // starts with no clock and the mid-claim refresh must infer one.
    const LEAD_701 = "+17015550100";
    await seedContact(db, biz, LEAD_701);
    // A 2h window around the current Chicago hour: inside it on both
    // 701 candidate clocks (Chicago now, Denver an hour earlier), outside
    // it on the business clock (New York is an hour ahead of Chicago, so
    // its local time sits at the window end). An hour flip mid-test keeps
    // Denver inside, so the verdict cannot flip while the run executes.
    const chicagoHour = Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Chicago",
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
            noSendAfter: hh(chicagoHour - 1),
            resumeAt: hh(chicagoHour + 1)
          }
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    // Webhook run: no trigger sender, so the claim starts with no phone
    // key and no contact zone; the lead phone only appears when the
    // extract step runs.
    const runId = await enqueueRun(db, flowId, biz, {
      channel: "webhook",
      windowText: `New integration lead. Phone: ${LEAD_701}. Please follow up.`
    });

    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.context.vars?.lead_phone).toBe(LEAD_701);
    // Deferred on the multi-zone intersection, not sent on the business
    // clock: without the inference rerun the refresh leaves no zone and
    // the send goes out on New York time.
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

  it("uses America/Phoenix for a mid-claim phone change to a 602 number with no saved zone", async () => {
    const biz = await seedBusiness(db, "IT late phone 602 inference");
    const { error: bizErr } = await db
      .from("businesses")
      .update({ timezone: "America/New_York" })
      .eq("id", biz);
    expect(bizErr).toBeNull();
    const LEAD_602 = "+16025550100";
    await seedContact(db, biz, LEAD_602);
    // A 3h window centred on the current Phoenix hour: inside it on the
    // Phoenix clock, outside it on the business clock (New York is 2-3h
    // ahead of Phoenix, so its local time sits at or past the window end).
    const phoenixHour = Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Phoenix",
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
            noSendAfter: hh(phoenixHour - 1),
            resumeAt: hh(phoenixHour + 2)
          }
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    const runId = await enqueueRun(db, flowId, biz, {
      channel: "webhook",
      windowText: `New integration lead. Phone: ${LEAD_602}. Please follow up.`
    });

    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.context.vars?.lead_phone).toBe(LEAD_602);
    // Deferred on the inferred Phoenix clock, not sent on the business
    // clock: without the inference rerun the refresh leaves no zone and
    // the send goes out on New York time.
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
  const BUSINESS_DID = "+16025550123";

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

  /**
   * A locked-Denver quiet window that is open right now, so the send
   * reaches the stale-reminder check instead of deferring on quiet
   * hours: a 1h window starting 2h from the current Denver hour.
   */
  function denverOpenQuietHours(): {
    timezone: string;
    lockTimezone: boolean;
    noSendAfter: string;
    resumeAt: string;
  } {
    const denverHour = Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Denver",
        hour: "numeric",
        hourCycle: "h23"
      }).format(new Date())
    );
    const hh = (h: number) => `${(((h % 24) + 24) % 24).toString().padStart(2, "0")}:00`;
    return {
      timezone: "America/Denver",
      lockTimezone: true,
      noSendAfter: hh(denverHour + 2),
      resumeAt: hh(denverHour + 3)
    };
  }

  /**
   * An event start Chicago and Denver disagree about, for the stale
   * "today" check. Chicago and Denver midnights are 06:00 and 07:00
   * UTC, an hour apart. When now is before 06:00 UTC the next Chicago
   * midnight comes first: an event 30 min past it is tomorrow in
   * Chicago (skip) but still today in Denver (send). When now is
   * 06:00-07:00 UTC the next Denver midnight comes first: an event 30
   * min past it is tomorrow in Denver (skip) but still today in Chicago
   * (send). Returns the event start and whether the locked-Denver
   * decision sends. Waits out the minute before either midnight first,
   * so the worker's clock cannot straddle the boundary the expectation
   * was computed from.
   */
  async function denverVsChicagoEventStart(): Promise<{
    eventStart: string;
    denverSends: boolean;
  }> {
    const dayMs = 24 * 60 * 60_000;
    const hourMs = 60 * 60_000;
    for (;;) {
      const now = Date.now();
      const utcDayStart = Math.floor(now / dayMs) * dayMs;
      let nextChicago = utcDayStart + 6 * hourMs;
      if (nextChicago <= now) nextChicago += dayMs;
      let nextDenver = utcDayStart + 7 * hourMs;
      if (nextDenver <= now) nextDenver += dayMs;
      const nearestMidnight = Math.min(nextChicago, nextDenver);
      if (nearestMidnight - now > 60_000) {
        if (nextChicago < nextDenver) {
          return {
            eventStart: new Date(nextChicago + 30 * 60_000).toISOString(),
            denverSends: true
          };
        }
        return {
          eventStart: new Date(nextDenver + 30 * 60_000).toISOString(),
          denverSends: false
        };
      }
      await new Promise((resolve) =>
        setTimeout(resolve, nearestMidnight - now + 5_000)
      );
    }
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
    // the first phone's Los Angeles clock. The platform default first-touch
    // window does not gate this first send: an sms-triggered run is not
    // cold outreach, so the step's own quiet-hours gate decides on the
    // business clock and the send goes out. That still proves the business
    // clock decided: on the Los Angeles clock the step's own gate would have
    // deferred with sms_quiet_hours.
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
    // send goes out to the toRef contact. The platform default first-touch
    // window does not gate this first send: an sms-triggered run is not
    // cold outreach, so the step's own quiet-hours gate decides on the
    // business clock. That still proves the business clock decided: on the
    // Los Angeles clock the step's own gate would have deferred with
    // sms_quiet_hours.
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
    // The claim starts on the trigger sender's Los Angeles clock. The
    // stored zone is authoritative (owner source): FIRST is a 416 Toronto
    // number, so a weak stored zone would be overwritten by area-code
    // inference and the send would no longer defer on the Los Angeles
    // clock this test is built around.
    await seedContact(db, biz, FIRST, { timezone: "America/Los_Angeles", timezone_source: "owner" });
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

  it("area-code inference overrides a weak stored zone for the recipient clock", async () => {
    // #2307 follow-up (NCPO p193): the no-source test above seeds a 415 San
    // Francisco number, where area-code inference (415 -> Los Angeles) agrees
    // with the stored zone, so it cannot tell inference apart from the stored
    // row. This test seeds a 416 Toronto number with a stored Los Angeles zone
    // and no source, so only inference can move the clock: the send must wait
    // on Toronto's clock. The business clock is Los Angeles, the same as the
    // stored zone, so a deferral proves inference ran, not the stored row or
    // the business clock. Toronto runs 3h ahead of Los Angeles year-round, so
    // the current Los Angeles hour always sits outside the Toronto-centred
    // window: without inference the send goes out and this test fails.
    const biz = await seedBusiness(db, "IT inference overrides weak zone tz");
    const { error: bizErr } = await db
      .from("businesses")
      .update({ timezone: "America/Los_Angeles" })
      .eq("id", biz);
    expect(bizErr).toBeNull();
    await seedTelnyx(biz);
    await seedContact(db, biz, FIRST, { timezone: "America/Los_Angeles" });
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
          quietHours: recipientQuietHoursIn("America/Toronto")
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
      {}
    );

    await settleRun(runId);

    const run = await getRun(db, runId);
    // Inference (416 -> Toronto) overrides the weak stored Los Angeles zone,
    // so the send defers on Toronto's clock instead of going out on the
    // Los Angeles clock shared by the stored row and the business.
    expect(run.status).toBe("queued");
    expect(run.earliest_claim_at).not.toBeNull();
    const steps = await getSteps(db, runId);
    expect(steps.map((s) => [s.step_type, s.status])).toEqual([["send_sms", "pending"]]);
    expect((steps[0].result as { reason?: string }).reason).toBe("sms_quiet_hours");
    expect(await outboundTo(biz)).toEqual([]);
    // And the inference was persisted onto the row for the next claim.
    const { data: afterRow, error: afterErr } = await db
      .from("contacts")
      .select("timezone, timezone_source")
      .eq("business_id", biz)
      .eq("customer_e164", FIRST)
      .single();
    expect(afterErr).toBeNull();
    expect(afterRow).toMatchObject({ timezone: "America/Toronto", timezone_source: "area_code" });
  });

  it("the same 701 contact defers on the multi-zone intersection at claim start", async () => {
    // Round 12: the same contact (701, weak stored Los Angeles zone,
    // source location) must get the same clock on every path. At claim
    // start the phone key is the trigger sender, so the claim-start
    // inference runs: 701 is a split code (Chicago/Denver), so the send
    // defers on the multi-zone intersection instead of going out on the
    // weak stored Los Angeles zone or the business clock. This is the
    // reference path the mid-claim refresh and the toRef fallback must
    // match.
    const LEAD_701 = "+17015550100";
    const biz = await seedBusiness(db, "IT 701 claim start weak zone");
    const { error: bizErr } = await db
      .from("businesses")
      .update({ timezone: "America/New_York" })
      .eq("id", biz);
    expect(bizErr).toBeNull();
    await seedTelnyx(biz);
    await seedContact(db, biz, LEAD_701, {
      timezone: "America/Los_Angeles",
      timezone_source: "location"
    });
    // A 2h window around the current Chicago hour: inside it on both 701
    // candidate clocks, outside it on the weak stored Los Angeles clock
    // (2h behind Chicago) and on the business clock (New York is an hour
    // ahead of Chicago, so its local time sits at the window end).
    const chicagoHour = Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Chicago",
        hour: "numeric",
        hourCycle: "h23"
      }).format(new Date())
    );
    const hh = (h: number) => `${(((h % 24) + 24) % 24).toString().padStart(2, "0")}:00`;
    const flowId = await createFlow(
      db,
      biz,
      flow([
        {
          id: "text",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "Hi, following up",
          quietHours: {
            timezone: "recipient",
            noSendAfter: hh(chicagoHour - 1),
            resumeAt: hh(chicagoHour + 1)
          }
        }
      ])
    );
    const runId = await enqueueRun(db, flowId, biz, {
      channel: "sms",
      from: LEAD_701,
      windowText: `New integration lead. Phone: ${LEAD_701}. Please follow up.`
    });

    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.context.vars?.lead_phone).toBe(LEAD_701);
    expect(run.status).toBe("queued");
    expect(run.earliest_claim_at).not.toBeNull();
    const steps = await getSteps(db, runId);
    expect(steps.map((s) => [s.step_type, s.status])).toEqual([
      ["extract_text", "done"],
      ["send_sms", "pending"]
    ]);
    expect((steps[1].result as { reason?: string }).reason).toBe("sms_quiet_hours");
    expect(await outboundTo(biz)).toEqual([]);
  });

  it("the same 701 contact defers on the multi-zone intersection when the phone appears mid-claim", async () => {
    // Round 12: the same contact as the claim-start test, but the phone
    // only appears when the extract step runs. Before the fix the refresh
    // copied the weak stored Los Angeles zone straight through and the
    // send went out on it; after the fix the refresh runs the same
    // inference the claim start runs, so the 701 split code defers on the
    // multi-zone intersection.
    const LEAD_701 = "+17015550100";
    const biz = await seedBusiness(db, "IT 701 mid-claim weak zone");
    const { error: bizErr } = await db
      .from("businesses")
      .update({ timezone: "America/New_York" })
      .eq("id", biz);
    expect(bizErr).toBeNull();
    await seedTelnyx(biz);
    await seedContact(db, biz, LEAD_701, {
      timezone: "America/Los_Angeles",
      timezone_source: "location"
    });
    const chicagoHour = Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Chicago",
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
            noSendAfter: hh(chicagoHour - 1),
            resumeAt: hh(chicagoHour + 1)
          }
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    // Webhook run: no trigger sender, so the claim starts with no phone
    // key and no contact zone; the lead phone only appears when the
    // extract step runs.
    const runId = await enqueueRun(db, flowId, biz, {
      channel: "webhook",
      windowText: `New integration lead. Phone: ${LEAD_701}. Please follow up.`
    });

    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.context.vars?.lead_phone).toBe(LEAD_701);
    expect(run.status).toBe("queued");
    expect(run.earliest_claim_at).not.toBeNull();
    const steps = await getSteps(db, runId);
    expect(steps.map((s) => [s.step_type, s.status])).toEqual([
      ["extract_text", "done"],
      ["send_sms", "pending"]
    ]);
    expect((steps[1].result as { reason?: string }).reason).toBe("sms_quiet_hours");
    expect(await outboundTo(biz)).toEqual([]);
  });

  it("the same 701 contact defers on the multi-zone intersection when named only by a contact ref", async () => {
    // Round 12: the same contact as the claim-start test, but the
    // recipient is only named by a saved contact ref (no phone key
    // anywhere). Before the fix the toRef fallback copied the weak stored
    // Los Angeles zone straight through and the send went out on it; after
    // the fix it runs the same inference the claim start runs, so the 701
    // split code defers on the multi-zone intersection.
    const LEAD_701 = "+17015550100";
    const biz = await seedBusiness(db, "IT 701 toRef weak zone");
    const { error: bizErr } = await db
      .from("businesses")
      .update({ timezone: "America/New_York" })
      .eq("id", biz);
    expect(bizErr).toBeNull();
    await seedTelnyx(biz);
    await seedContact(db, biz, LEAD_701, {
      timezone: "America/Los_Angeles",
      timezone_source: "location"
    });
    const { data: contactRow, error: contactErr } = await db
      .from("contacts")
      .select("id")
      .eq("business_id", biz)
      .eq("customer_e164", LEAD_701)
      .single();
    expect(contactErr).toBeNull();
    const contactId = (contactRow as { id: string }).id;
    const chicagoHour = Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Chicago",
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
          id: "text",
          type: "send_sms",
          toRef: { source: "contact", id: contactId },
          body: "Hi, following up",
          quietHours: {
            timezone: "recipient",
            noSendAfter: hh(chicagoHour - 1),
            resumeAt: hh(chicagoHour + 1)
          }
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    // Webhook run: no trigger sender and no lead_phone in vars, so no
    // phone key names the recipient and the toRef fallback decides the
    // recipient clock.
    const runId = await enqueueRun(db, flowId, biz, {
      channel: "webhook",
      windowText: "New integration lead. Please follow up."
    });

    await settleRun(runId);

    const run = await getRun(db, runId);
    expect(run.status).toBe("queued");
    expect(run.earliest_claim_at).not.toBeNull();
    const steps = await getSteps(db, runId);
    expect(steps.map((s) => [s.step_type, s.status])).toEqual([["send_sms", "pending"]]);
    expect((steps[0].result as { reason?: string }).reason).toBe("sms_quiet_hours");
    expect(await outboundTo(biz)).toEqual([]);
  });

  it("a toRef contact is never inferred from the run's lead address", async () => {
    // Round 13: the same 701 contact as the round-12 toRef test, but
    // the run's vars carry a lead address in Ohio. Before the fix the
    // toRef fallback ran the shared inference with the lead address, so
    // the ref contact came out America/New_York with source address, that
    // zone was persisted onto their contacts row, and the send went out
    // on the New York clock. After the fix the toRef call passes no
    // address, so the saved contact is inferred only from its own stored
    // zone and phone: the 701 split code defers on the Chicago/Denver
    // intersection and the contacts row is never updated.
    const LEAD_701 = "+17015550100";
    const biz = await seedBusiness(db, "IT 701 toRef lead address");
    const { error: bizErr } = await db
      .from("businesses")
      .update({ timezone: "America/New_York" })
      .eq("id", biz);
    expect(bizErr).toBeNull();
    await seedTelnyx(biz);
    await seedContact(db, biz, LEAD_701, {
      timezone: "America/Los_Angeles",
      timezone_source: "location"
    });
    const { data: contactRow, error: contactErr } = await db
      .from("contacts")
      .select("id")
      .eq("business_id", biz)
      .eq("customer_e164", LEAD_701)
      .single();
    expect(contactErr).toBeNull();
    const contactId = (contactRow as { id: string }).id;
    const chicagoHour = Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Chicago",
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
          id: "text",
          type: "send_sms",
          toRef: { source: "contact", id: contactId },
          body: "Hi, following up",
          quietHours: {
            timezone: "recipient",
            noSendAfter: hh(chicagoHour - 1),
            resumeAt: hh(chicagoHour + 1)
          }
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    // Webhook run: no trigger sender and no lead_phone in vars, so no
    // phone key names the recipient and the toRef fallback decides the
    // recipient clock. The vars DO carry a lead address in Ohio, which
    // must not feed the saved contact's inference.
    const runId = await enqueueRun(
      db,
      flowId,
      biz,
      {
        channel: "webhook",
        windowText: "New integration lead. Please follow up."
      },
      { lead_address: "12 Main St, Columbus, Ohio" }
    );

    await settleRun(runId);

    const run = await getRun(db, runId);
    expect(run.status).toBe("queued");
    expect(run.earliest_claim_at).not.toBeNull();
    const steps = await getSteps(db, runId);
    expect(steps.map((s) => [s.step_type, s.status])).toEqual([["send_sms", "pending"]]);
    expect((steps[0].result as { reason?: string }).reason).toBe("sms_quiet_hours");
    expect(await outboundTo(biz)).toEqual([]);
    // The contacts row must still say what it said before the run: the
    // inference found no unique zone, so nothing was persisted.
    const { data: afterRow, error: afterErr } = await db
      .from("contacts")
      .select("timezone, timezone_source")
      .eq("business_id", biz)
      .eq("customer_e164", LEAD_701)
      .single();
    expect(afterErr).toBeNull();
    expect((afterRow as { timezone?: string | null }).timezone).toBe(
      "America/Los_Angeles"
    );
    expect((afterRow as { timezone_source?: string | null }).timezone_source).toBe(
      "location"
    );
  });

  it("a lead address extracted mid-claim re-runs inference on the new address", async () => {
    // Round 14: trigger from a 212 number, then an extract mid-claim sets
    // lead_address "Seattle, Washington". Before the fix the refresh only
    // ran when the phone key changed, so the send kept the claim-start New
    // York clock (outside the Seattle-centred quiet window) and went out.
    // After the fix the refresh also runs when the lead address changes,
    // so the send defers on the Los Angeles clock and the row is saved as
    // Los Angeles, source address.
    const LEAD_212 = "+12125550100";
    const biz = await seedBusiness(db, "IT 212 address mid-claim");
    const { error: bizErr } = await db
      .from("businesses")
      .update({ timezone: "America/New_York" })
      .eq("id", biz);
    expect(bizErr).toBeNull();
    await seedTelnyx(biz);
    await seedContact(db, biz, LEAD_212);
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
          id: "extract_address",
          type: "extract_text",
          fields: [{ name: "lead_address", description: "The lead's address" }]
        },
        {
          id: "text",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "Hi, following up",
          quietHours: recipientQuietHoursIn("America/Los_Angeles")
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    const runId = await enqueueRun(db, flowId, biz, {
      channel: "sms",
      from: LEAD_212,
      windowText: `New integration lead.\nPhone: ${LEAD_212}\nAddress: Seattle, Washington\nPlease follow up.`
    });

    await settleRun(runId);

    const run = await getRun(db, runId);
    expect(run.context.vars?.lead_phone).toBe(LEAD_212);
    expect(run.context.vars?.lead_address).toBe("Seattle, Washington");
    expect(run.status).toBe("queued");
    expect(run.earliest_claim_at).not.toBeNull();
    const steps = await getSteps(db, runId);
    expect(steps.map((s) => [s.step_type, s.status])).toEqual([
      ["extract_text", "done"],
      ["extract_text", "done"],
      ["send_sms", "pending"]
    ]);
    expect((steps[2].result as { reason?: string }).reason).toBe("sms_quiet_hours");
    expect(await outboundTo(biz)).toEqual([]);
    // The inference was re-run on the extracted address and persisted.
    const { data: afterRow, error: afterErr } = await db
      .from("contacts")
      .select("timezone, timezone_source")
      .eq("business_id", biz)
      .eq("customer_e164", LEAD_212)
      .single();
    expect(afterErr).toBeNull();
    expect(afterRow).toMatchObject({
      timezone: "America/Los_Angeles",
      timezone_source: "address"
    });
  });

  it("a 701 contact defers on the flow time window in every candidate zone", async () => {
    // Round 14: the same 701 contact (weak stored Los Angeles zone, source
    // location) with the business in New York and a fixed-offset window
    // New York is inside and Chicago/Denver are not. Before the fix the
    // flow timeWindow check resolved the window on the business clock
    // (the candidates were cleared with the contact zone), so the call
    // went ahead. After the fix the check decides across all candidate
    // zones: Chicago and Denver are both outside the window, so the run
    // defers with flow_time_window.
    const LEAD_701 = "+17015550100";
    const biz = await seedBusiness(db, "IT 701 flow window candidates");
    const { error: bizErr } = await db
      .from("businesses")
      .update({ timezone: "America/New_York" })
      .eq("id", biz);
    expect(bizErr).toBeNull();
    await seedContact(db, biz, LEAD_701, {
      timezone: "America/Los_Angeles",
      timezone_source: "location"
    });
    // A 30-minute window centred on the current New York time: New York
    // is inside it, Chicago (an hour behind) and Denver (two hours
    // behind) are not.
    const nyParts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hour: "numeric",
      minute: "numeric",
      hourCycle: "h23"
    }).formatToParts(new Date());
    const nyMinutes =
      Number(nyParts.find((p) => p.type === "hour")?.value ?? "0") * 60 +
      Number(nyParts.find((p) => p.type === "minute")?.value ?? "0");
    const hhmm = (m: number) => {
      const total = ((m % 1440) + 1440) % 1440;
      return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
    };
    const def = {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      options: { suppressDefaultReply: false },
      timeWindow: {
        timezone: "America/New_York",
        start: hhmm(nyMinutes - 15),
        end: hhmm(nyMinutes + 15)
      },
      steps: [
        {
          id: "extract",
          type: "extract_text",
          fields: [{ name: "lead_phone", description: "The lead's phone number" }]
        },
        {
          id: "call",
          type: "place_ai_call",
          toVar: "lead_phone",
          personaTemplate: "Hi, is now a good time?",
          notifyOwner: true
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    const runId = await enqueueRun(db, flowId, biz, {
      channel: "sms",
      from: LEAD_701,
      windowText: `New integration lead. Phone: ${LEAD_701}. Please follow up.`
    });

    await settleRun(runId);

    const run = await getRun(db, runId);
    expect(run.status).toBe("queued");
    expect(run.earliest_claim_at).not.toBeNull();
    const steps = await getSteps(db, runId);
    expect(steps.map((s) => [s.step_type, s.status])).toEqual([
      ["extract_text", "done"],
      ["place_ai_call", "pending"]
    ]);
    expect((steps[1].result as { reason?: string }).reason).toBe("flow_time_window");
  });

  it("a call step with a 'recipient' callWindow dials on the LA contact clock", async () => {
    // Round 15: place_ai_call fed callWindow through raw, so a documented
    // "recipient" timezone never resolved and outside: "skip" dropped the
    // call. After the fix the step resolves the window the way the flow
    // window does: the 213 contact's Los Angeles clock, with the multi-zone
    // check when the contact is ambiguous.
    const LEAD_213 = "+12135550100";
    const biz = await seedBusiness(db, "IT recipient callWindow");
    const { error: bizErr } = await db
      .from("businesses")
      .update({ timezone: "America/New_York" })
      .eq("id", biz);
    expect(bizErr).toBeNull();
    await seedTelnyx(biz);
    await seedContact(db, biz, LEAD_213);
    // A 3h window centred on the current Los Angeles hour: open on the LA
    // clock right now.
    const laHour = Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Los_Angeles",
        hour: "numeric",
        hourCycle: "h23"
      }).format(new Date())
    );
    const hh = (h: number) =>
      `${(((h % 24) + 24) % 24).toString().padStart(2, "0")}:00`;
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
          id: "call",
          type: "place_ai_call",
          toVar: "lead_phone",
          personaTemplate: "Hi, is now a good time?",
          notifyE164: BUSINESS_DID,
          callWindow: {
            timezone: "recipient",
            start: hh(laHour - 1),
            end: hh(laHour + 2),
            outside: "skip"
          }
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    const runId = await enqueueRun(db, flowId, biz, {
      channel: "sms",
      from: LEAD_213,
      windowText: `New integration lead. Phone: ${LEAD_213}. Please follow up.`
    });

    await settleRun(runId);

    const steps = await getSteps(db, runId);
    expect(steps.map((s) => s.step_type)).toEqual(["extract_text", "place_ai_call"]);
    expect(steps[0].status).toBe("done");
    // The call was not dropped by its own window. The itest business has
    // no Telnyx voice connection, so origination refuses with
    // no_telnyx_connection and the retryable branch releases the dial
    // ledger lock, which is why no ledger row remains. Reaching
    // origination at all is the proof: before the fix the step skipped
    // here with outside_call_window, and the step never ran.
    expect(steps[1].status).toBe("done");
    expect(steps[1].result).toEqual({ outcome: "not_placed", reason: "no_telnyx_connection" });
  });

  it("a call step with an unresolvable callWindow zone defers instead of skipping", async () => {
    // JeRa: an unresolvable callWindow zone fails closed as allowed: false,
    // and with outside: "skip" placeAiCallStep treated that like a known
    // closed window and dropped the call. Fail-closed is a one-hour
    // deferral, not a permanent skip; skip is only for a clock that is
    // actually outside the window. The 999 area code infers no candidate
    // zones, and the business has no timezone, so the "recipient" window
    // never resolves. On the old code the step skips here with
    // outside_call_window; after the fix the run defers with call_window
    // and the step stays pending.
    const LEAD_999 = "+19995550100";
    const biz = await seedBusiness(db, "IT unresolvable callWindow");
    await seedContact(db, biz, LEAD_999);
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
          id: "call",
          type: "place_ai_call",
          toVar: "lead_phone",
          personaTemplate: "Hi, is now a good time?",
          notifyE164: BUSINESS_DID,
          callWindow: {
            timezone: "recipient",
            start: "09:00",
            end: "17:00",
            outside: "skip"
          }
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    const runId = await enqueueRun(db, flowId, biz, {
      channel: "sms",
      from: LEAD_999,
      windowText: `New integration lead. Phone: ${LEAD_999}. Please follow up.`
    });

    await settleRun(runId);

    const run = await getRun(db, runId);
    expect(run.status).toBe("queued");
    expect(run.earliest_claim_at).not.toBeNull();
    const steps = await getSteps(db, runId);
    expect(steps.map((s) => [s.step_type, s.status])).toEqual([
      ["extract_text", "done"],
      ["place_ai_call", "pending"]
    ]);
    expect((steps[1].result as { reason?: string }).reason).toBe("call_window");
  });

  it("a locked quiet-hours window keeps the approval gate from offering the bypass", async () => {
    // Round 15: the approval-gate bypass passed candidateTimezones even
    // when the later send_sms step locked its zone, so a locked Denver
    // window on a 701 lead offered "bypass quiet hours" whenever EITHER
    // Chicago or Denver was inside quiet hours. After the fix the lock
    // wins: the bypass is offered only when the locked Denver clock is
    // inside quiet hours. Here Chicago is inside the 1h window and Denver
    // (an hour behind) is outside, so no bypass is offered.
    const LEAD_701 = "+17015550100";
    const biz = await seedBusiness(db, "IT locked gate bypass");
    const { error: bizErr } = await db
      .from("businesses")
      .update({ timezone: "America/New_York" })
      .eq("id", biz);
    expect(bizErr).toBeNull();
    await seedTelnyx(biz);
    await seedContact(db, biz, LEAD_701);
    // The 1h window is built from the current Chicago hour, so a rollover
    // between building it and deciding it flips the locked Denver clock
    // inside the window (NCPO reproduced it: built 23:59:55Z, decided
    // 00:00:05Z). Wait out the last 2 minutes of the hour first, then
    // re-read after the run settles and fail loudly if the hour moved.
    await awaitSafeHourMargin("America/Chicago");
    const chicagoHour = () =>
      Number(
        new Intl.DateTimeFormat("en-US", {
          timeZone: "America/Chicago",
          hour: "numeric",
          hourCycle: "h23"
        }).format(new Date())
      );
    const chiHour = chicagoHour();
    const hh = (h: number) =>
      `${(((h % 24) + 24) % 24).toString().padStart(2, "0")}:00`;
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
          id: "gate",
          type: "approval_gate",
          prompt: "Approve sending the follow-up text?"
        },
        {
          id: "text",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "Hi, following up",
          quietHours: {
            timezone: "America/Denver",
            lockTimezone: true,
            noSendAfter: hh(chiHour),
            resumeAt: hh(chiHour + 1)
          }
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    const runId = await enqueueRun(db, flowId, biz, {
      channel: "sms",
      from: LEAD_701,
      windowText: `New integration lead. Phone: ${LEAD_701}. Please follow up.`
    });

    await settleRun(runId);

    if (chicagoHour() !== chiHour) {
      throw new Error("hour rolled over mid-test; window invalid");
    }
    const run = await getRun(db, runId);
    expect(run.status).toBe("awaiting_approval");
    const options = (run.context as { approval?: { options?: unknown } }).approval
      ?.options as string[] | undefined;
    expect(options).toBeDefined();
    expect(options).not.toContain("bypass_quiet_hours");
  });

  it("an empty quiet-hours zone dates the today check in the flow window", async () => {
    const biz = await seedBusiness(db, "IT reminder flow window tz");
    // The 999 area code infers no candidate zones, and the business has
    // no timezone, so no quiet zone resolves: the stale check falls back
    // to the flow window (America/New_York) via calendarReminderZone.
    // The step carries no quiet hours on purpose: with an empty quiet
    // zone the quiet gate fails closed and the run would park for an
    // hour instead of ever reaching the stale check. The 416 lead used
    // before inferred America/Toronto, so the fixed 21:00-09:00 window
    // was closed at CI time and the run deferred instead of skipping.
    const LEAD_999 = "+19995550100";
    await seedContact(db, biz, LEAD_999);
    await seedTelnyx(biz);
    // The event is 25h out, a different New York day than now, so a
    // "today" reminder dated in the flow window must be skipped as stale.
    // A 3h window centred on the current New York hour: the flow-window
    // gate always allows, so only the stale check can skip the send.
    const nyHour = Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: "America/New_York",
        hour: "numeric",
        hourCycle: "h23"
      }).format(new Date())
    );
    const hh = (h: number) => `${(((h % 24) + 24) % 24).toString().padStart(2, "0")}:00`;
    const eventStart = new Date(Date.now() + 25 * 60 * 60_000).toISOString();
    const def = {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      options: { suppressDefaultReply: false },
      timeWindow: { timezone: "America/New_York", start: hh(nyHour - 1), end: hh(nyHour + 2) },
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
          body: "Reminder: your appointment is today at 2pm, don't forget to hop on!"
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    const runId = await enqueueRun(db, flowId, biz, {
      channel: "sms",
      from: LEAD_999,
      windowText: `New integration lead. Phone: ${LEAD_999}. Please follow up.`,
      starts_at: eventStart
    });

    // settleRun, not a single tickWorker: one tick claims at most 3 runs
    // across all businesses (CLAIM_LIMIT), so with the whole worker
    // integration suite ticking the same local stack the run may not be
    // claimed on the first tick and would still read "queued".
    await settleRun(runId);

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    const steps = await getSteps(db, runId);
    expect(steps.map((s) => [s.step_type, s.status])).toEqual([
      ["extract_text", "done"],
      ["send_sms", "skipped"]
    ]);
    expect((steps[1].result as { skipped?: string }).skipped).toBe("today_on_another_day");
    expect(await outboundTo(biz)).toEqual([]);
  }, 240_000);

  it("a locked Denver step dates the today check in Denver, not the contact Chicago clock", async () => {
    // Round 16 item 2: the stale-reminder check re-resolved the zone
    // without the author lock, so the contact's Chicago clock decided
    // the "today" day for a step locked to Denver. The event start is
    // picked so Chicago and Denver disagree about whether "today"
    // names the event's day (see denverVsChicagoEventStart), and the
    // quiet window is open now in Denver, so the send reaches the
    // stale check. On 02ac6feb the check uses Chicago and the outcome
    // is the opposite of the locked-Denver one, so this fails there.
    const LEAD_312 = "+13125550100";
    const biz = await seedBusiness(db, "IT locked stale Denver day");
    const { error: bizErr } = await db
      .from("businesses")
      .update({ timezone: "America/New_York" })
      .eq("id", biz);
    expect(bizErr).toBeNull();
    await seedTelnyx(biz);
    await seedContact(db, biz, LEAD_312, {
      timezone: "America/Chicago",
      timezone_source: "owner"
    });
    const { eventStart, denverSends } = await denverVsChicagoEventStart();
    const flowId = await createFlow(
      db,
      biz,
      flow([
        {
          id: "text",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "Reminder: your appointment is today at 2pm, don't forget to hop on!",
          quietHours: denverOpenQuietHours()
        }
      ])
    );
    const runId = await enqueueRun(db, flowId, biz, {
      channel: "sms",
      from: LEAD_312,
      windowText: `New integration lead. Phone: ${LEAD_312}. Please follow up.`,
      starts_at: eventStart
    });

    await settleRun(runId);

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    const steps = await getSteps(db, runId);
    expect(steps.map((s) => [s.step_type, s.status])).toEqual([
      ["extract_text", "done"],
      ["send_sms", denverSends ? "done" : "skipped"]
    ]);
    if (denverSends) {
      expect(await outboundTo(biz)).toEqual([LEAD_312]);
    } else {
      expect((steps[1].result as { skipped?: string }).skipped).toBe("today_on_another_day");
      expect(await outboundTo(biz)).toEqual([]);
    }
  });

  it("a locked step ignores the contact candidate zones in the today check", async () => {
    // Round 16 item 2: a 701 lead infers candidate zones Chicago and
    // Denver, and the stale-reminder check ran the "today" day check
    // per candidate, so Chicago's day decided the send even though the
    // step is locked to Denver. Same event-start construction as the
    // test above. In the 06:00-07:00 UTC window the candidate branch
    // and the locked decision agree (both skip on Denver), so the test
    // pins the skip there; in the other 23 hours the candidate branch
    // skips on Chicago while Denver sends, so the test fails first
    // there (on 02ac6feb the step is skipped with
    // today_on_another_day instead of sending).
    const LEAD_701 = "+17015550100";
    const biz = await seedBusiness(db, "IT locked stale ignores candidates");
    const { error: bizErr } = await db
      .from("businesses")
      .update({ timezone: "America/New_York" })
      .eq("id", biz);
    expect(bizErr).toBeNull();
    await seedTelnyx(biz);
    // No stored zone: the 701 area code infers candidates Chicago and Denver.
    await seedContact(db, biz, LEAD_701);
    const { eventStart, denverSends } = await denverVsChicagoEventStart();
    const flowId = await createFlow(
      db,
      biz,
      flow([
        {
          id: "text",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "Reminder: your appointment is today at 2pm, don't forget to hop on!",
          quietHours: denverOpenQuietHours()
        }
      ])
    );
    const runId = await enqueueRun(db, flowId, biz, {
      channel: "sms",
      from: LEAD_701,
      windowText: `New integration lead. Phone: ${LEAD_701}. Please follow up.`,
      starts_at: eventStart
    });

    await settleRun(runId);

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    const steps = await getSteps(db, runId);
    expect(steps.map((s) => [s.step_type, s.status])).toEqual([
      ["extract_text", "done"],
      ["send_sms", denverSends ? "done" : "skipped"]
    ]);
    if (denverSends) {
      expect(await outboundTo(biz)).toEqual([LEAD_701]);
    } else {
      expect((steps[1].result as { skipped?: string }).skipped).toBe("today_on_another_day");
      expect(await outboundTo(biz)).toEqual([]);
    }
  });
});

describe("HomeLight late details park at the last step", () => {
  const OWNER_CELL = "+16194800100";
  const TEAM_CELL = "+16194800200";
  const BUSINESS_DID = "+16025550123";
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
  const BUSINESS_DID = "+16025550123";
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
