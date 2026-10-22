import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, serviceDb } from "./harness";

/**
 * The warm-call lead follow-up claim, against the local stack.
 *
 * call.hangup and call.ended both reach the ring-out branch, and the
 * summary delivery can race the hangup on a voicemail. A mocked builder
 * cannot prove the WHERE clause: two in-flight handlers both seeing the
 * claim unset is the race this compare-and-set exists to close.
 */
describe("voice_claim_warm_lead_followup (compare-and-set)", () => {
  const db = serviceDb();
  let businessId = "";
  const ids = {
    fresh: `v3:itest-warm-lead-${randomUUID()}`,
    race: `v3:itest-warm-lead-race-${randomUUID()}`,
    missing: `v3:itest-warm-lead-missing-${randomUUID()}`
  };

  beforeAll(async () => {
    businessId = await seedBusiness(db, "Warm lead follow-up claim itest");
    const rows = [ids.fresh, ids.race].map((callControlId) => ({
      call_control_id: callControlId,
      business_id: businessId,
      from_e164: "+14805551212",
      chain_from_e164: "+14805551212",
      status: "ai_intake",
      context: { warm_call: { role: "owner" } }
    }));
    const { error } = await db.from("voice_handoff_sessions").insert(rows);
    if (error) throw new Error(`seed sessions: ${error.message}`);
  });

  afterAll(async () => {
    await db.from("voice_handoff_sessions").delete().in("call_control_id", Object.values(ids));
    await db.from("businesses").delete().eq("id", businessId);
  });

  it("grants the claim once, and refuses a second caller", async () => {
    const first = await db.rpc("voice_claim_warm_lead_followup", {
      p_call_control_id: ids.fresh
    });
    if (first.error) throw new Error(first.error.message);
    expect(first.data).toBe(true);

    const second = await db.rpc("voice_claim_warm_lead_followup", {
      p_call_control_id: ids.fresh
    });
    if (second.error) throw new Error(second.error.message);
    expect(second.data).toBe(false);

    const { data } = await db
      .from("voice_handoff_sessions")
      .select("context")
      .eq("call_control_id", ids.fresh)
      .single();
    expect((data as { context: Record<string, unknown> }).context.warm_lead_followup_claimed).toBe(
      true
    );
  });

  it("lets a released claim be taken again", async () => {
    const released = await db.rpc("voice_release_warm_lead_followup", {
      p_call_control_id: ids.fresh
    });
    if (released.error) throw new Error(released.error.message);

    const { data: after } = await db
      .from("voice_handoff_sessions")
      .select("context")
      .eq("call_control_id", ids.fresh)
      .single();
    expect(
      (after as { context: Record<string, unknown> }).context.warm_lead_followup_claimed
    ).not.toBe(true);

    const again = await db.rpc("voice_claim_warm_lead_followup", {
      p_call_control_id: ids.fresh
    });
    if (again.error) throw new Error(again.error.message);
    expect(again.data).toBe(true);
  });

  it("returns false when there is no session row", async () => {
    const { data, error } = await db.rpc("voice_claim_warm_lead_followup", {
      p_call_control_id: ids.missing
    });
    if (error) throw new Error(error.message);
    expect(data).toBe(false);
  });

  it("lets only one of two concurrent callers win", async () => {
    const [a, b] = await Promise.all([
      db.rpc("voice_claim_warm_lead_followup", { p_call_control_id: ids.race }),
      db.rpc("voice_claim_warm_lead_followup", { p_call_control_id: ids.race })
    ]);
    if (a.error) throw new Error(a.error.message);
    if (b.error) throw new Error(b.error.message);
    expect([a.data, b.data].filter((v) => v === true)).toHaveLength(1);
    expect([a.data, b.data].filter((v) => v === false)).toHaveLength(1);
  });
});
