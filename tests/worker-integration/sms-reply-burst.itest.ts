import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { SMS_BURST_ANSWER_NOTE } from "../../supabase/functions/_shared/sms_reply_window";
import { getSmsJob, seedBusiness, serviceDb, tickSmsWorker } from "./harness";
import { startFakeRowboat, type FakeRowboat } from "./fake-rowboat";

/**
 * Tom Granata, the HQ tenant, 2026-11-13. Three texts in under ten
 * seconds became three replies. This file runs that burst through the real
 * worker and the real claim / slide / close functions.
 *
 * The quiet window is 12 seconds and the cap is 60 seconds, both measured
 * from insert time, so the tests move created_at instead of sleeping.
 */

const TOM = "+15555550140";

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
