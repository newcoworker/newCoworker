import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, serviceDb } from "./harness";

/**
 * Per-thread dashboard chat turn lease, against the local stack.
 *
 * A mocked query builder cannot prove the ON CONFLICT WHERE, the token
 * match on release, or the job-finish trigger. Two overlapping claims
 * must produce one token, an expired row must be takeable, and a stale
 * release must not clear the newer holder.
 */

function leaseSecondsFromMigration(): number {
  const dir = join(__dirname, "../../supabase/migrations");
  const file = readdirSync(dir).find((name) => name.endsWith("_dashboard_chat_turn_lease.sql"));
  if (!file) throw new Error("dashboard chat turn lease migration is missing");
  const sql = readFileSync(join(dir, file), "utf8");
  const match = sql.match(/p_lease_seconds integer default (\d+)/);
  if (!match) throw new Error("lease default missing from migration");
  return Number(match[1]);
}

const LEASE_SECONDS = leaseSecondsFromMigration();

describe("dashboard chat turn lease (compare-and-set)", () => {
  const db = serviceDb();
  let businessId = "";

  beforeAll(async () => {
    businessId = await seedBusiness(db, "Dashboard chat turn lease itest");
  });

  afterAll(async () => {
    if (businessId) await db.from("businesses").delete().eq("id", businessId);
  });

  async function freshThread(): Promise<string> {
    const id = randomUUID();
    const { error } = await db.from("dashboard_chat_threads").insert({
      id,
      business_id: businessId,
      // Inactive so several threads can exist. The one-active index is
      // unrelated to the lease, which keys on thread id.
      is_active: false,
      title: "lease itest"
    });
    if (error) throw new Error(`seed thread: ${error.message}`);
    return id;
  }

  async function claim(threadId: string): Promise<string | null> {
    const { data, error } = await db.rpc("claim_dashboard_chat_turn", {
      p_thread_id: threadId,
      p_lease_seconds: LEASE_SECONDS
    });
    if (error) throw new Error(error.message);
    return (data as string | null) ?? null;
  }

  async function release(threadId: string, token: string): Promise<boolean> {
    const { data, error } = await db.rpc("release_dashboard_chat_turn", {
      p_thread_id: threadId,
      p_token: token
    });
    if (error) throw new Error(error.message);
    return data === true;
  }

  async function leaseRow(threadId: string): Promise<{
    token: string;
    locked_until: string;
    lease_seconds: number;
  } | null> {
    const { data, error } = await db
      .from("dashboard_chat_turn_leases")
      .select("token, locked_until, lease_seconds")
      .eq("thread_id", threadId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    return data as { token: string; locked_until: string; lease_seconds: number } | null;
  }

  it("grants the lease once, and a second caller gets null", async () => {
    const threadId = await freshThread();
    const [first, second] = await Promise.all([claim(threadId), claim(threadId)]);
    const tokens = [first, second].filter((token): token is string => token !== null);
    expect(tokens).toHaveLength(1);

    const again = await claim(threadId);
    expect(again).toBeNull();

    const row = await leaseRow(threadId);
    expect(row?.token).toBe(tokens[0]);
    expect(row?.lease_seconds).toBe(LEASE_SECONDS);
    expect(new Date(row!.locked_until).getTime()).toBeGreaterThan(Date.now() + 60_000);

    expect(await release(threadId, tokens[0])).toBe(true);
    expect(await leaseRow(threadId)).toBeNull();

    const after = await claim(threadId);
    expect(after).toEqual(expect.any(String));
    expect(after).not.toBe(tokens[0]);
  });

  it("lets an expired lease be taken over, and a stale release does not clear the new holder", async () => {
    const threadId = await freshThread();
    const original = await claim(threadId);
    expect(original).toEqual(expect.any(String));

    const { error: expireErr } = await db
      .from("dashboard_chat_turn_leases")
      .update({ locked_until: new Date(Date.now() - 3_600_000).toISOString() })
      .eq("thread_id", threadId);
    if (expireErr) throw new Error(expireErr.message);

    const taken = await claim(threadId);
    expect(taken).toEqual(expect.any(String));
    expect(taken).not.toBe(original);

    expect(await release(threadId, original!)).toBe(false);
    const row = await leaseRow(threadId);
    expect(row?.token).toBe(taken);

    expect(await release(threadId, taken!)).toBe(true);
    expect(await leaseRow(threadId)).toBeNull();
  });

  it("releases the lease when the holding job reaches done or error, not when it is requeued", async () => {
    const threadId = await freshThread();
    const token = await claim(threadId);
    expect(token).toEqual(expect.any(String));

    const { data: message, error: messageErr } = await db
      .from("dashboard_chat_messages")
      .insert({ thread_id: threadId, role: "user", content: "hello" })
      .select("id")
      .single();
    if (messageErr) throw new Error(messageErr.message);

    const { data: job, error: jobErr } = await db
      .from("dashboard_chat_jobs")
      .insert({
        business_id: businessId,
        thread_id: threadId,
        user_message_id: (message as { id: number }).id,
        turn_lease_token: token,
        input_messages: [{ role: "user", content: "hello" }]
      })
      .select("id")
      .single();
    if (jobErr) throw new Error(jobErr.message);
    const jobId = (job as { id: string }).id;

    const requeued = await db
      .from("dashboard_chat_jobs")
      .update({ status: "processing" })
      .eq("id", jobId);
    if (requeued.error) throw new Error(requeued.error.message);
    const backToQueued = await db
      .from("dashboard_chat_jobs")
      .update({ status: "queued", claimed_by: null, claimed_at: null })
      .eq("id", jobId);
    if (backToQueued.error) throw new Error(backToQueued.error.message);
    expect((await leaseRow(threadId))?.token).toBe(token);

    const done = await db
      .from("dashboard_chat_jobs")
      .update({ status: "done", completed_at: new Date().toISOString() })
      .eq("id", jobId);
    if (done.error) throw new Error(done.error.message);
    expect(await leaseRow(threadId)).toBeNull();
  });

  it("releases the lease when the holding job errors", async () => {
    const threadId = await freshThread();
    const token = await claim(threadId);
    expect(token).toEqual(expect.any(String));

    const { data: message, error: messageErr } = await db
      .from("dashboard_chat_messages")
      .insert({ thread_id: threadId, role: "user", content: "hello" })
      .select("id")
      .single();
    if (messageErr) throw new Error(messageErr.message);

    const { error: jobErr } = await db.from("dashboard_chat_jobs").insert({
      business_id: businessId,
      thread_id: threadId,
      user_message_id: (message as { id: number }).id,
      turn_lease_token: token,
      status: "processing",
      input_messages: [{ role: "user", content: "hello" }]
    });
    if (jobErr) throw new Error(jobErr.message);

    const failed = await db
      .from("dashboard_chat_jobs")
      .update({
        status: "error",
        error_code: "rowboat_timeout",
        error_detail: "itest",
        completed_at: new Date().toISOString()
      })
      .eq("thread_id", threadId);
    if (failed.error) throw new Error(failed.error.message);
    expect(await leaseRow(threadId)).toBeNull();
  });

  it("extends the lease when the worker claims the job, and does not extend a newer holder's lease", async () => {
    const threadId = await freshThread();
    const token = await claim(threadId);
    expect(token).toEqual(expect.any(String));

    const soon = new Date(Date.now() + 5_000).toISOString();
    const { error: shrinkErr } = await db
      .from("dashboard_chat_turn_leases")
      .update({ locked_until: soon })
      .eq("thread_id", threadId);
    if (shrinkErr) throw new Error(shrinkErr.message);

    const { data: message, error: messageErr } = await db
      .from("dashboard_chat_messages")
      .insert({ thread_id: threadId, role: "user", content: "hello" })
      .select("id")
      .single();
    if (messageErr) throw new Error(messageErr.message);

    const { error: jobErr } = await db.from("dashboard_chat_jobs").insert({
      business_id: businessId,
      thread_id: threadId,
      user_message_id: (message as { id: number }).id,
      turn_lease_token: token,
      input_messages: [{ role: "user", content: "hello" }]
    });
    if (jobErr) throw new Error(jobErr.message);

    const claimed = await db.rpc("claim_chat_job", {
      p_worker_id: "itest",
      p_business_id: businessId
    });
    if (claimed.error) throw new Error(claimed.error.message);
    const jobs = claimed.data as Array<{ thread_id: string; status: string; attempts: number }>;
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.thread_id).toBe(threadId);
    expect(jobs[0]?.status).toBe("processing");
    expect(jobs[0]?.attempts).toBe(1);

    const extended = await leaseRow(threadId);
    expect(extended?.token).toBe(token);
    expect(new Date(extended!.locked_until).getTime()).toBeGreaterThan(
      Date.now() + (LEASE_SECONDS - 30) * 1000
    );

    // A newer turn already replaced the token. Claiming some other queued
    // job must not push that newer lease out.
    const otherThread = await freshThread();
    const newer = await claim(otherThread);
    expect(newer).toEqual(expect.any(String));
    const { data: otherMessage, error: otherMessageErr } = await db
      .from("dashboard_chat_messages")
      .insert({ thread_id: otherThread, role: "user", content: "other" })
      .select("id")
      .single();
    if (otherMessageErr) throw new Error(otherMessageErr.message);
    const { error: otherJobErr } = await db.from("dashboard_chat_jobs").insert({
      business_id: businessId,
      thread_id: otherThread,
      user_message_id: (otherMessage as { id: number }).id,
      turn_lease_token: "77777777-7777-4777-8777-777777777777",
      input_messages: [{ role: "user", content: "other" }]
    });
    if (otherJobErr) throw new Error(otherJobErr.message);

    const before = await leaseRow(otherThread);
    const secondClaim = await db.rpc("claim_chat_job", {
      p_worker_id: "itest",
      p_business_id: businessId
    });
    if (secondClaim.error) throw new Error(secondClaim.error.message);
    const after = await leaseRow(otherThread);
    expect(after?.token).toBe(newer);
    expect(after?.locked_until).toBe(before?.locked_until);
  });
});
