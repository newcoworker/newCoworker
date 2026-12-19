import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { SMS_BURST_ANSWER_NOTE } from "../../supabase/functions/_shared/sms_reply_window";
import {
  createFlow,
  enqueueRun,
  getSmsJob,
  seedBusiness,
  serviceDb,
  tickSmsWorker
} from "./harness";
import { startFakeRowboat, type FakeRowboat } from "./fake-rowboat";

/**
 * Tom Granata, the HQ tenant, 2026-11-13. Three texts in under ten
 * seconds became three replies. This file runs that burst through the real
 * worker and the real claim / slide / close functions.
 *
 * The quiet window is 12 seconds and the cap is 60 seconds, both measured
 * from insert time, so the tests move created_at instead of sleeping.
 */

const TOM = "+16785550127";

const SIGNUP_A =
  "Glad to hear that. Here is the link to take a look at the options and get started: https://www.newcoworker.com/signup Let me know if you have any questions while you look it over."; // pragma: allowlist secret

const SIGNUP_B =
  "Glad to hear it. You can review the plans and get started right here whenever you are ready: https://www.newcoworker.com/signup Let me know if any questions come up while you take a look."; // pragma: allowlist secret

let db: SupabaseClient;
let rowboat: FakeRowboat;

beforeAll(async () => {
  db = serviceDb();
  rowboat = await startFakeRowboat();
});

beforeEach(async () => {
  await db
    .from("sms_inbound_jobs")
    .update({ status: "dead_letter", last_error: "itest_isolation_sweep" })
    .eq("status", "pending");
  await db
    .from("sms_inbound_jobs")
    .update({ status: "dead_letter", last_error: "itest_isolation_sweep" })
    .eq("status", "processing");
  rowboat.clearScript();
});

afterAll(async () => {
  await rowboat.close();
});

function envelope(text: string, media = false): Record<string, unknown> {
  const payload: Record<string, unknown> = { from: { phone_number: TOM }, text };
  if (media) {
    payload.media = [
      { url: "https://tlnx-mms-media.telnyx.com/photo.jpg", content_type: "image/jpeg" }
    ];
  }
  return { data: { payload } };
}

async function seedJob(
  biz: string,
  text: string,
  over: Record<string, unknown> = {}
): Promise<string> {
  const { data, error } = await db
    .from("sms_inbound_jobs")
    .insert({
      business_id: biz,
      status: "pending",
      customer_e164: TOM,
      suppress_reply: false,
      // Seeds bypass the webhook evaluation, so the decision is final by
      // default. Tests for the claim gate override it back to null.
      reply_decision_final_at: new Date().toISOString(),
      payload: envelope(text, text.length === 0),
      ...over
    })
    .select("id")
    .single();
  if (error) throw new Error(`seedJob: ${error.message}`);
  return (data as { id: string }).id;
}

async function slide(biz: string, jobId: string): Promise<string | null> {
  const { data, error } = await db.rpc("slide_sms_reply_window", {
    p_business_id: biz,
    p_customer_e164: TOM,
    p_job_id: jobId
  });
  if (error) throw new Error(`slide: ${error.message}`);
  return (data as string | null) ?? null;
}

type JobClock = {
  status: string;
  reply_not_before: string | null;
  burst_text: string | null;
  burst_parts: number | null;
  last_error: string | null;
  attempt_count: number;
};

async function clock(jobId: string): Promise<JobClock> {
  const { data, error } = await db
    .from("sms_inbound_jobs")
    .select("status, reply_not_before, burst_text, burst_parts, last_error, attempt_count")
    .eq("id", jobId)
    .single();
  if (error) throw new Error(`clock: ${error.message}`);
  return data as JobClock;
}

describe("given Tom Granata's burst", () => {
  it("then a fresh text is not claimed, and each later text slides the window", async () => {
    const biz = await seedBusiness(db, "IT sms burst hold");
    const firstAt = new Date(Date.now() - 5_000).toISOString();
    const first = await seedJob(biz, "How much", { created_at: firstAt });
    const slid = await slide(biz, first);
    expect(slid).not.toBeNull();
    const held = await clock(first);
    const heldMs = Date.parse(held.reply_not_before ?? "");
    expect(heldMs).toBeGreaterThan(Date.now());
    expect(Math.abs(heldMs - (Date.parse(firstAt) + 12_000))).toBeLessThan(2_000);

    const before = rowboat.calls.length;
    await tickSmsWorker();
    expect(rowboat.calls.length).toBe(before);
    expect((await clock(first)).status).toBe("pending");

    const second = await seedJob(biz, "I'm interested");
    await slide(biz, second);
    const afterSecond = Date.parse((await clock(first)).reply_not_before ?? "");
    expect(afterSecond).toBeGreaterThan(heldMs);

    const third = await seedJob(biz, "Very");
    await slide(biz, third);
    const afterThird = Date.parse((await clock(first)).reply_not_before ?? "");
    expect(afterThird).toBeGreaterThan(afterSecond);
    expect((await clock(second)).reply_not_before).toBeNull();
    expect((await clock(third)).reply_not_before).toBeNull();
  });

  it("unsuppress and slide stamps the window in one call", async () => {
    const biz = await seedBusiness(db, "IT sms burst unsuppress");
    const jobId = await seedJob(biz, "How much", {
      suppress_reply: true,
      telnyx_event_id: `evt-burst-${biz}`
    });
    const { data, error } = await db.rpc("unsuppress_and_slide_sms_reply", {
      p_business_id: biz,
      p_telnyx_event_id: `evt-burst-${biz}`,
      p_customer_e164: TOM
    });
    if (error) throw new Error(error.message);
    expect(data).not.toBeNull();
    const row = await clock(jobId);
    expect(Date.parse(row.reply_not_before ?? "")).toBeGreaterThan(Date.now());
    const { data: flag, error: flagErr } = await db
      .from("sms_inbound_jobs")
      .select("suppress_reply")
      .eq("id", jobId)
      .single();
    if (flagErr) throw new Error(flagErr.message);
    expect((flag as { suppress_reply: boolean }).suppress_reply).toBe(false);
  });

  it("a follow-up in a later chain does not slide the earlier pending text", async () => {
    const biz = await seedBusiness(db, "IT sms burst later chain");
    const base = Date.now() - 40_000;
    const first = await seedJob(biz, "How much", { created_at: new Date(base).toISOString() });
    await slide(biz, first);
    const held = Date.parse((await clock(first)).reply_not_before ?? "");
    const second = await seedJob(biz, "Still here", {
      created_at: new Date(base + 20_000).toISOString()
    });
    await slide(biz, second);
    const third = await seedJob(biz, "Very", {
      created_at: new Date(base + 25_000).toISOString()
    });
    await slide(biz, third);
    const after = Date.parse((await clock(first)).reply_not_before ?? "");
    expect(Math.abs(after - held)).toBeLessThan(2_000);
    expect((await clock(third)).reply_not_before).toBeNull();
    expect(Date.parse((await clock(second)).reply_not_before ?? "")).toBeGreaterThan(
      base + 25_000
    );
  });

  it("a text outside the 12 second chain does not delay the first reply", async () => {
    const biz = await seedBusiness(db, "IT sms burst separate");
    const anchorAt = new Date(Date.now() - 30_000);
    const anchor = await seedJob(biz, "How much", { created_at: anchorAt.toISOString() });
    await slide(biz, anchor);
    const held = Date.parse((await clock(anchor)).reply_not_before ?? "");
    expect(held).toBeLessThan(Date.now());
    const later = await seedJob(biz, "Still here");
    await slide(biz, later);
    const after = Date.parse((await clock(anchor)).reply_not_before ?? "");
    expect(Math.abs(after - held)).toBeLessThan(2_000);
    expect(Date.parse((await clock(later)).reply_not_before ?? "")).toBeGreaterThan(Date.now());
  });

  it("then one tick answers all three texts, and a second tick does not answer again", async () => {
    const biz = await seedBusiness(db, "IT sms burst one reply");
    const base = Date.now() - 3 * 60_000;
    const first = await seedJob(biz, "How much", { created_at: new Date(base).toISOString() });
    const second = await seedJob(biz, "I'm interested", {
      created_at: new Date(base + 5_890).toISOString()
    });
    const third = await seedJob(biz, "Very", {
      created_at: new Date(base + 5_890 + 3_852).toISOString()
    });
    await slide(biz, first);
    await slide(biz, second);
    await slide(biz, third);

    const before = rowboat.calls.length;
    rowboat.scriptReply("Starter is $15.99 a month. Here is the signup page, glad you are in.");
    await tickSmsWorker();

    expect(rowboat.calls.length).toBe(before + 1);
    const user = rowboat.calls[before].body.messages.at(-1)?.content ?? "";
    expect(user).toContain("How much");
    expect(user).toContain("I'm interested");
    expect(user).toContain("Very");
    expect(user).toContain(SMS_BURST_ANSWER_NOTE);
    expect(user.indexOf("How much")).toBeLessThan(user.indexOf("I'm interested"));
    expect(user.indexOf("I'm interested")).toBeLessThan(user.indexOf("Very"));

    const anchor = await clock(first);
    expect(anchor.burst_text).toContain("How much");
    expect(anchor.burst_parts).toBe(3);
    expect((await getSmsJob(db, first)).status).toBe("dead_letter");
    expect((await getSmsJob(db, first)).last_error).toBe("missing_telnyx_messaging_env");
    expect((await clock(second)).status).toBe("done");
    expect((await clock(second)).last_error).toBe(`coalesced_into:${first}`);
    expect((await clock(third)).status).toBe("done");
    expect((await clock(third)).last_error).toBe(`coalesced_into:${first}`);

    const mid = rowboat.calls.length;
    await tickSmsWorker();
    expect(rowboat.calls.length).toBe(mid);
  });

  it("then a photo with no caption is still part of the burst", async () => {
    const biz = await seedBusiness(db, "IT sms burst photo");
    const base = Date.now() - 3 * 60_000;
    const first = await seedJob(biz, "How much", { created_at: new Date(base).toISOString() });
    await seedJob(biz, "", { created_at: new Date(base + 2_000).toISOString() });
    await slide(biz, first);
    const { data, error } = await db.rpc("sms_inbound_job_text", {
      p_payload: envelope("", true)
    });
    if (error) throw new Error(error.message);
    expect(data).toBe("(The texter sent a photo with no text.)");

    await db
      .from("sms_inbound_jobs")
      .update({ status: "processing", attempt_count: 1 })
      .eq("id", first);
    const { data: closed, error: closeErr } = await db.rpc("close_sms_reply_burst", {
      p_job_id: first
    });
    if (closeErr) throw new Error(closeErr.message);
    const body = closed as { action: string; burst_text: string; parts: number };
    expect(body.action).toBe("reply");
    expect(body.parts).toBe(2);
    expect(body.burst_text).toContain("(The texter sent a photo with no text.)");
  });

  it("a contact card with no caption is not called a photo", async () => {
    const { data, error } = await db.rpc("sms_inbound_job_text", {
      p_payload: {
        data: {
          payload: {
            text: "",
            media: [{ url: "https://tlnx-mms-media.telnyx.com/card.vcf", content_type: "text/vcard" }]
          }
        }
      }
    });
    if (error) throw new Error(error.message);
    expect(data).toBe("");
  });

  it("a follow-up still in flow evaluation holds the first reply", async () => {
    const biz = await seedBusiness(db, "IT sms burst held sibling");
    const first = await seedJob(biz, "How much", {
      created_at: new Date(Date.now() - 4_000).toISOString(),
      status: "processing",
      attempt_count: 1
    });
    const second = await seedJob(biz, "Very", { suppress_reply: true });
    const { data, error } = await db.rpc("close_sms_reply_burst", { p_job_id: first });
    if (error) throw new Error(error.message);
    expect((data as { action: string }).action).toBe("wait");
    expect((await clock(first)).status).toBe("pending");
    expect((await clock(second)).status).toBe("pending");
    expect((await clock(second)).last_error).toBeNull();
  });

  it("an older flow-owned text does not hold the first reply", async () => {
    const biz = await seedBusiness(db, "IT sms burst old suppressed");
    const base = Date.now() - 3 * 60_000;
    const first = await seedJob(biz, "How much", {
      created_at: new Date(base).toISOString(),
      status: "processing",
      attempt_count: 1
    });
    await seedJob(biz, "booked", {
      created_at: new Date(base + 2_000).toISOString(),
      suppress_reply: true
    });
    const { data, error } = await db.rpc("close_sms_reply_burst", { p_job_id: first });
    if (error) throw new Error(error.message);
    expect((data as { action: string }).action).toBe("reply");
  });
});

describe("concurrency: one worker owns the burst", () => {
  it("releases the claim when a newer text arrives inside the window", async () => {
    const biz = await seedBusiness(db, "IT sms burst release");
    const first = await seedJob(biz, "How much", {
      created_at: new Date(Date.now() - 4_000).toISOString(),
      status: "processing",
      attempt_count: 1
    });
    await seedJob(biz, "Very");
    const { data, error } = await db.rpc("close_sms_reply_burst", { p_job_id: first });
    if (error) throw new Error(error.message);
    expect((data as { action: string }).action).toBe("wait");
    const row = await clock(first);
    expect(row.status).toBe("pending");
    expect(row.attempt_count).toBe(0);
    expect(Date.parse(row.reply_not_before ?? "")).toBeGreaterThan(Date.now());

    const before = rowboat.calls.length;
    await tickSmsWorker();
    expect(rowboat.calls.length).toBe(before);
    expect((await clock(first)).status).toBe("pending");
  });

  it("a second close does not answer the siblings, and a claim cannot take them", async () => {
    const biz = await seedBusiness(db, "IT sms burst single owner");
    const base = Date.now() - 3 * 60_000;
    const first = await seedJob(biz, "How much", {
      created_at: new Date(base).toISOString(),
      status: "processing",
      attempt_count: 1
    });
    const second = await seedJob(biz, "I'm interested", {
      created_at: new Date(base + 5_890).toISOString()
    });
    const third = await seedJob(biz, "Very", {
      created_at: new Date(base + 9_742).toISOString()
    });

    const { data: firstClose, error: firstErr } = await db.rpc("close_sms_reply_burst", {
      p_job_id: first
    });
    if (firstErr) throw new Error(firstErr.message);
    const closed = firstClose as { action: string; burst_text: string; parts: number };
    expect(closed.action).toBe("reply");
    expect(closed.parts).toBe(3);
    expect(closed.burst_text).toContain("Very");

    const { data: secondClose, error: secondErr } = await db.rpc("close_sms_reply_burst", {
      p_job_id: first
    });
    if (secondErr) throw new Error(secondErr.message);
    expect((secondClose as { burst_text: string }).burst_text).toBe(closed.burst_text);
    expect((await clock(second)).status).toBe("done");
    expect((await clock(third)).status).toBe("done");

    const { data: claimed, error: claimErr } = await db.rpc("claim_sms_inbound_jobs", { p_limit: 8 });
    if (claimErr) throw new Error(claimErr.message);
    const ids = ((claimed ?? []) as { id: string }[]).map((row) => row.id);
    expect(ids).not.toContain(second);
    expect(ids).not.toContain(third);
    expect(ids).not.toContain(first);
  });

  it("a later text sees the reply that just went out and does not send the paraphrase", async () => {
    const biz = await seedBusiness(db, "IT sms burst in flight");
    const done = await seedJob(biz, "How much", {
      status: "done",
      assistant_reply_text: SIGNUP_A,
      updated_at: new Date().toISOString(),
      created_at: new Date(Date.now() - 10 * 60_000).toISOString()
    });
    const follow = await seedJob(biz, "Very", {
      created_at: new Date(Date.now() - 3 * 60_000).toISOString()
    });
    await slide(biz, follow);
    expect(Date.parse((await clock(follow)).reply_not_before ?? "0")).toBeLessThan(Date.now());

    const before = rowboat.calls.length;
    rowboat.scriptReply(SIGNUP_B);
    await tickSmsWorker();

    expect(rowboat.calls.length).toBe(before + 1);
    const system = rowboat.calls[before].body.messages.find((m) => m.role === "system")?.content ?? "";
    expect(system).toContain(SIGNUP_A);
    expect(system).toContain("already sent");
    const job = await getSmsJob(db, follow);
    expect(job.status).toBe("done");
    expect(job.last_error).toBe("suppressed_redundant_reply");
    expect((await getSmsJob(db, done)).status).toBe("done");
  });

  it("follow-ups during an in-flight reply share one window and do not move that row", async () => {
    const biz = await seedBusiness(db, "IT sms burst processing slide");
    const inflight = await seedJob(biz, "How much", {
      status: "processing",
      attempt_count: 1,
      created_at: new Date(Date.now() - 30_000).toISOString()
    });
    const next = await seedJob(biz, "I'm interested");
    await slide(biz, next);
    const held = Date.parse((await clock(next)).reply_not_before ?? "");
    expect(held).toBeGreaterThan(Date.now());

    const later = await seedJob(biz, "Very");
    await slide(biz, later);
    const after = Date.parse((await clock(next)).reply_not_before ?? "");
    expect(after).toBeGreaterThan(held);
    expect((await clock(later)).reply_not_before).toBeNull();
    expect((await clock(inflight)).reply_not_before).toBeNull();
    expect((await clock(inflight)).status).toBe("processing");
  });
});

describe("jobs that must not wait", () => {
  it("a staff text and a flow-owned text are claimed immediately", async () => {
    const biz = await seedBusiness(db, "IT sms burst exempt");
    const staff = await seedJob(biz, "What is on my calendar", {
      staff_kind: "owner",
      staff_name: "Brian"
    });
    const flowOwned = await seedJob(biz, "Yes Tuesday", {
      customer_e164: "+16780000002",
      suppress_reply: true,
      payload: { data: { payload: { from: { phone_number: "+16780000002" }, text: "Yes Tuesday" } } }
    });

    const before = rowboat.calls.length;
    rowboat.scriptReply("Nothing booked today.");
    await tickSmsWorker();
    expect(rowboat.calls.length).toBe(before + 1);
    expect((await getSmsJob(db, staff)).status).toBe("dead_letter");
    expect((await getSmsJob(db, flowOwned)).status).toBe("done");
    expect((await getSmsJob(db, flowOwned)).last_error).toBe("suppressed_by_ai_flow");
  });

  it("slide ignores a staff row, a suppressed row, and a mismatched contact", async () => {
    const biz = await seedBusiness(db, "IT sms burst slide guards");
    const staff = await seedJob(biz, "hello", { staff_kind: "team", staff_name: "Sam" });
    expect(await slide(biz, staff)).toBeNull();
    const suppressed = await seedJob(biz, "hello", { suppress_reply: true });
    expect(await slide(biz, suppressed)).toBeNull();
    const other = await seedJob(biz, "hello");
    const { data, error } = await db.rpc("slide_sms_reply_window", {
      p_business_id: biz,
      p_customer_e164: "+19999999999",
      p_job_id: other
    });
    if (error) throw new Error(error.message);
    expect(data).toBeNull();
    const { data: missing, error: missingErr } = await db.rpc("slide_sms_reply_window", {
      p_business_id: biz,
      p_customer_e164: "",
      p_job_id: other
    });
    if (missingErr) throw new Error(missingErr.message);
    expect(missing).toBeNull();
  });

  it("close skips a job that is not processing", async () => {
    const biz = await seedBusiness(db, "IT sms burst close skip");
    const pending = await seedJob(biz, "How much", {
      created_at: new Date(Date.now() - 3 * 60_000).toISOString()
    });
    const { data, error } = await db.rpc("close_sms_reply_burst", { p_job_id: pending });
    if (error) throw new Error(error.message);
    expect((data as { action: string }).action).toBe("skip");
    expect((await clock(pending)).status).toBe("pending");

    const { data: gone, error: goneErr } = await db.rpc("close_sms_reply_burst", {
      p_job_id: "00000000-0000-4000-8000-000000000000"
    });
    if (goneErr) throw new Error(goneErr.message);
    expect((gone as { action: string }).action).toBe("skip");
  });
});

describe("reply decision gate and suppressed backstop", () => {
  async function claimIds(): Promise<string[]> {
    const { data, error } = await db.rpc("claim_sms_inbound_jobs", { p_limit: 50 });
    if (error) throw new Error(error.message);
    return ((data ?? []) as { id: string }[]).map((row) => row.id);
  }

  async function fullJob(jobId: string) {
    const { data, error } = await db
      .from("sms_inbound_jobs")
      .select(
        "status, suppress_reply, last_error, reply_decision_final_at, suppressing_run_ids, suppressed_backstop_at, attempt_count"
      )
      .eq("id", jobId)
      .single();
    if (error) throw new Error(error.message);
    return data as {
      status: string;
      suppress_reply: boolean;
      last_error: string | null;
      reply_decision_final_at: string | null;
      suppressing_run_ids: string[] | null;
      suppressed_backstop_at: string | null;
      attempt_count: number;
    };
  }

  function otherContactJob(biz: string, phone: string, over: Record<string, unknown> = {}) {
    return seedJob(biz, "hello", {
      customer_e164: phone,
      payload: { data: { payload: { from: { phone_number: phone }, text: "hello" } } },
      ...over
    });
  }

  it("claim skips a non-final customer job, claims it once final, and claims after the 60 second fallback", async () => {
    const biz = await seedBusiness(db, "IT sms decision gate");
    const evaluating = await otherContactJob(biz, "+15555550111", {
      suppress_reply: true,
      reply_decision_final_at: null
    });
    expect(await claimIds()).not.toContain(evaluating);
    expect((await fullJob(evaluating)).status).toBe("pending");

    const { error: stampErr } = await db
      .from("sms_inbound_jobs")
      .update({ reply_decision_final_at: new Date().toISOString() })
      .eq("id", evaluating);
    if (stampErr) throw new Error(stampErr.message);
    expect(await claimIds()).toContain(evaluating);

    const orphaned = await otherContactJob(biz, "+15555550112", {
      suppress_reply: true,
      reply_decision_final_at: null,
      created_at: new Date(Date.now() - 61_000).toISOString()
    });
    expect(await claimIds()).toContain(orphaned);

    const staff = await otherContactJob(biz, "+15555550113", {
      staff_kind: "owner",
      staff_name: "Brian",
      reply_decision_final_at: null
    });
    expect(await claimIds()).toContain(staff);
  });

  it("race replay: a fallback-closed suppressed job reopens on unsuppress and gets answered", async () => {
    const biz = await seedBusiness(db, "IT sms decision race");
    const jobId = await seedJob(biz, "Can we talk Tuesday?", {
      suppress_reply: true,
      reply_decision_final_at: null,
      suppressing_run_ids: null,
      telnyx_event_id: `evt-race-${biz}`,
      created_at: new Date(Date.now() - 61_000).toISOString()
    });

    // The fallback claim beats the webhook and closes the job suppressed.
    await tickSmsWorker();
    let row = await fullJob(jobId);
    expect(row.status).toBe("done");
    expect(row.last_error).toBe("suppressed_by_ai_flow");
    expect(row.reply_decision_final_at).toBeNull();

    // The webhook decision lands: no flow owns the turn, so the close is
    // reopened instead of swallowing the text.
    const { error } = await db.rpc("unsuppress_and_slide_sms_reply", {
      p_business_id: biz,
      p_telnyx_event_id: `evt-race-${biz}`,
      p_customer_e164: TOM
    });
    if (error) throw new Error(error.message);
    row = await fullJob(jobId);
    expect(row.status).toBe("pending");
    expect(row.suppress_reply).toBe(false);
    expect(row.last_error).toBeNull();
    expect(row.reply_decision_final_at).not.toBeNull();

    const before = rowboat.calls.length;
    rowboat.scriptReply("Tuesday works. What time suits you?");
    await tickSmsWorker();
    expect(rowboat.calls.length).toBe(before + 1);
    const user = rowboat.calls[before].body.messages.at(-1)?.content ?? "";
    expect(user).toContain("Can we talk Tuesday?");
  });

  it("a genuinely flow-owned suppressed job never reopens", async () => {
    const biz = await seedBusiness(db, "IT sms decision genuine");
    const flowId = await createFlow(db, biz, {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      steps: [],
      options: { suppressDefaultReply: true }
    });
    const runId = await enqueueRun(db, flowId, biz, { from: TOM }, {}, { status: "done" });
    const jobId = await seedJob(biz, "Yes Tuesday", {
      status: "done",
      suppress_reply: true,
      last_error: "suppressed_by_ai_flow",
      suppressing_run_ids: [runId],
      telnyx_event_id: `evt-genuine-${biz}`,
      created_at: new Date(Date.now() - 20 * 60_000).toISOString(),
      reply_decision_final_at: new Date(Date.now() - 20 * 60_000).toISOString()
    });

    const { error } = await db.rpc("unsuppress_and_slide_sms_reply", {
      p_business_id: biz,
      p_telnyx_event_id: `evt-genuine-${biz}`,
      p_customer_e164: TOM
    });
    if (error) throw new Error(error.message);
    const row = await fullJob(jobId);
    expect(row.status).toBe("done");
    expect(row.suppress_reply).toBe(true);
    expect(row.last_error).toBe("suppressed_by_ai_flow");
    expect(row.suppressing_run_ids).toEqual([runId]);
  });

  async function seedSuppressedJob(
    biz: string,
    runId: string,
    text = "Can we talk Tuesday?"
  ): Promise<string> {
    return seedJob(biz, text, {
      status: "done",
      suppress_reply: true,
      last_error: "suppressed_by_ai_flow",
      suppressing_run_ids: [runId],
      created_at: new Date(Date.now() - 20 * 60_000).toISOString(),
      reply_decision_final_at: new Date(Date.now() - 20 * 60_000).toISOString()
    });
  }

  async function backstopAlerts(biz: string) {
    const { data, error } = await db
      .from("notifications")
      .select("delivery_channel, status, summary, payload")
      .eq("business_id", biz)
      .eq("payload->>taskType", "sms_suppressed_unhandled");
    if (error) throw new Error(error.message);
    return data as Array<{
      delivery_channel: string;
      status: string;
      summary: string;
      payload: Record<string, unknown>;
    }>;
  }

  it("backstop pages the team once when the owning run neither replied nor alerted", async () => {
    const biz = await seedBusiness(db, "IT sms backstop alert");
    const flowId = await createFlow(db, biz, {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      steps: [],
      options: { suppressDefaultReply: true }
    });
    const runId = await enqueueRun(db, flowId, biz, { from: TOM }, {}, { status: "failed" });
    const jobId = await seedSuppressedJob(biz, runId);

    await tickSmsWorker();
    const alerts = await backstopAlerts(biz);
    const dashboard = alerts.find((r) => r.delivery_channel === "dashboard");
    expect(dashboard?.status).toBe("sent");
    expect(dashboard?.summary).toContain("Can we talk Tuesday?");
    expect(dashboard?.payload.jobId).toBe(jobId);
    expect((await fullJob(jobId)).suppressed_backstop_at).not.toBeNull();

    const { data: telemetry, error: telemetryErr } = await db
      .from("telemetry_events")
      .select("payload")
      .eq("event_type", "sms_suppressed_unhandled_backstop")
      .order("id", { ascending: false })
      .limit(20);
    if (telemetryErr) throw new Error(telemetryErr.message);
    const mine = (telemetry ?? []).filter(
      (r) => (r.payload as { job_id?: string })?.job_id === jobId
    );
    expect(mine).toHaveLength(1);

    // Marker makes the alert once-only across sweeps.
    await tickSmsWorker();
    expect(await backstopAlerts(biz)).toHaveLength(alerts.length);
  });

  it("backstop stays silent when the owning run already replied to the lead", async () => {
    const biz = await seedBusiness(db, "IT sms backstop handled");
    const flowId = await createFlow(db, biz, {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      steps: [],
      options: { suppressDefaultReply: true }
    });
    const runId = await enqueueRun(db, flowId, biz, { from: TOM }, {}, { status: "done" });
    const jobId = await seedSuppressedJob(biz, runId);
    const { error: outErr } = await db.from("sms_outbound_log").insert({
      business_id: biz,
      to_e164: TOM,
      from_e164: "+15555550100",
      body: "Tuesday works. What time suits you?",
      source: "ai_flow",
      run_id: runId,
      flow_id: flowId,
      created_at: new Date(Date.now() - 10 * 60_000).toISOString()
    });
    if (outErr) throw new Error(outErr.message);

    await tickSmsWorker();
    expect(await backstopAlerts(biz)).toHaveLength(0);
    expect((await fullJob(jobId)).suppressed_backstop_at).not.toBeNull();
  });

  it("backstop waits while the owning run is still nonterminal", async () => {
    const biz = await seedBusiness(db, "IT sms backstop waiting");
    const flowId = await createFlow(db, biz, {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      steps: [],
      options: { suppressDefaultReply: true }
    });
    const runId = await enqueueRun(db, flowId, biz, { from: TOM }, {}, { status: "queued" });
    const jobId = await seedSuppressedJob(biz, runId);

    await tickSmsWorker();
    expect(await backstopAlerts(biz)).toHaveLength(0);
    expect((await fullJob(jobId)).suppressed_backstop_at).toBeNull();
  });

  it("unsuppress reopens race residue closed suppressed after the decision went final", async () => {
    const biz = await seedBusiness(db, "IT sms unsuppress residue");
    // The webhook stamped the unsuppress decision final, then the worker
    // still closed the row suppressed. No owner array: nobody owns it.
    const jobId = await seedJob(biz, "Can we talk Tuesday?", {
      status: "done",
      suppress_reply: false,
      last_error: "suppressed_by_ai_flow",
      suppressing_run_ids: null,
      telnyx_event_id: `evt-residue-${biz}`,
      created_at: new Date(Date.now() - 61_000).toISOString(),
      reply_decision_final_at: new Date(Date.now() - 30_000).toISOString()
    });

    const { error } = await db.rpc("unsuppress_and_slide_sms_reply", {
      p_business_id: biz,
      p_telnyx_event_id: `evt-residue-${biz}`,
      p_customer_e164: TOM
    });
    if (error) throw new Error(error.message);
    const row = await fullJob(jobId);
    expect(row.status).toBe("pending");
    expect(row.suppress_reply).toBe(false);
    expect(row.last_error).toBeNull();
  });

  it("unsuppress never reopens a deliberate final suppression with no owner", async () => {
    const biz = await seedBusiness(db, "IT sms unsuppress deliberate");
    const jobId = await seedJob(biz, "Yes Tuesday", {
      status: "done",
      suppress_reply: true,
      last_error: "suppressed_by_ai_flow",
      suppressing_run_ids: null,
      telnyx_event_id: `evt-deliberate-${biz}`,
      created_at: new Date(Date.now() - 20 * 60_000).toISOString(),
      reply_decision_final_at: new Date(Date.now() - 20 * 60_000).toISOString()
    });

    const { error } = await db.rpc("unsuppress_and_slide_sms_reply", {
      p_business_id: biz,
      p_telnyx_event_id: `evt-deliberate-${biz}`,
      p_customer_e164: TOM
    });
    if (error) throw new Error(error.message);
    const row = await fullJob(jobId);
    expect(row.status).toBe("done");
    expect(row.suppress_reply).toBe(true);
    expect(row.last_error).toBe("suppressed_by_ai_flow");
  });

  it("backstop pages the team for unsuppress-race residue nobody reopened", async () => {
    const biz = await seedBusiness(db, "IT sms backstop residue");
    const jobId = await seedJob(biz, "Can we talk Tuesday?", {
      status: "done",
      suppress_reply: false,
      last_error: "suppressed_by_ai_flow",
      suppressing_run_ids: null,
      created_at: new Date(Date.now() - 20 * 60_000).toISOString(),
      reply_decision_final_at: new Date(Date.now() - 20 * 60_000).toISOString()
    });

    await tickSmsWorker();
    const alerts = await backstopAlerts(biz);
    const dashboard = alerts.find((r) => r.delivery_channel === "dashboard");
    expect(dashboard?.status).toBe("sent");
    expect(dashboard?.payload.jobId).toBe(jobId);
    expect((await fullJob(jobId)).suppressed_backstop_at).not.toBeNull();
  });

  it("backstop ignores a notification stamped only with the owning run id", async () => {
    const biz = await seedBusiness(db, "IT sms backstop run notify");
    const flowId = await createFlow(db, biz, {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      steps: [],
      options: { suppressDefaultReply: true }
    });
    const runId = await enqueueRun(db, flowId, biz, { from: TOM }, {}, { status: "failed" });
    const jobId = await seedSuppressedJob(biz, runId);
    // A reused run notifying about other work after this text arrived is
    // not proof this lead was answered or routed.
    const { error: notifyErr } = await db.from("notifications").insert({
      id: crypto.randomUUID(),
      business_id: biz,
      delivery_channel: "dashboard",
      status: "sent",
      kind: "ai_flow_run_failed",
      summary: "A flow run failed on unrelated work",
      payload: { runId }
    });
    if (notifyErr) throw new Error(notifyErr.message);

    await tickSmsWorker();
    const alerts = await backstopAlerts(biz);
    expect(alerts.length).toBeGreaterThan(0);
    expect((await fullJob(jobId)).suppressed_backstop_at).not.toBeNull();
  });

  it("backstop stamps a recheck time on waiting rows", async () => {
    const biz = await seedBusiness(db, "IT sms backstop recheck");
    const flowId = await createFlow(db, biz, {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      steps: [],
      options: { suppressDefaultReply: true }
    });
    const runId = await enqueueRun(db, flowId, biz, { from: TOM }, {}, { status: "queued" });
    const jobId = await seedSuppressedJob(biz, runId);

    await tickSmsWorker();
    const { data, error } = await db
      .from("sms_inbound_jobs")
      .select("suppressed_backstop_at, suppressed_backstop_recheck_at")
      .eq("id", jobId)
      .single();
    if (error) throw new Error(error.message);
    expect(data.suppressed_backstop_at).toBeNull();
    expect(data.suppressed_backstop_recheck_at).not.toBeNull();
    expect(Date.parse(data.suppressed_backstop_recheck_at as string)).toBeGreaterThan(
      Date.now()
    );
  });
});
