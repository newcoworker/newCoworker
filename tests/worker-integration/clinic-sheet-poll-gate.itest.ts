import { beforeEach, describe, expect, it } from "vitest";
import { serviceDb } from "./harness";

/**
 * Clinic sheet poll lease, against the local stack.
 *
 * A mocked query builder cannot prove that two overlapping claims produce
 * one winner, that a live locked_until blocks even after the 45 second gap
 * is backdated, that release leaves started_at in place, or that not_before
 * comes back as backoff.
 */

type ClaimRow = {
  claimed?: boolean;
  token?: string;
  skip_reason?: string;
  tab_titles?: Record<string, string>;
};

describe("clinic sheet poll gate (lease, gap, backoff)", () => {
  const db = serviceDb();

  async function reset(): Promise<void> {
    const { error } = await db
      .from("clinic_sheet_poll_gate")
      .update({
        started_at: null,
        locked_until: null,
        token: null,
        not_before: null,
        tab_titles: {}
      })
      .eq("id", 1);
    if (error) throw new Error(`reset gate: ${error.message}`);
  }

  async function claim(): Promise<ClaimRow> {
    const { data, error } = await db.rpc("claim_clinic_sheet_poll");
    if (error) throw new Error(`claim: ${error.message}`);
    return (data ?? {}) as ClaimRow;
  }

  async function release(token: string): Promise<boolean> {
    const { data, error } = await db.rpc("release_clinic_sheet_poll", { p_token: token });
    if (error) throw new Error(`release: ${error.message}`);
    return data === true;
  }

  async function gate(): Promise<{
    started_at: string | null;
    locked_until: string | null;
    token: string | null;
    not_before: string | null;
    tab_titles: Record<string, string>;
  }> {
    const { data, error } = await db
      .from("clinic_sheet_poll_gate")
      .select("started_at, locked_until, token, not_before, tab_titles")
      .eq("id", 1)
      .single();
    if (error) throw new Error(`read gate: ${error.message}`);
    return data as {
      started_at: string | null;
      locked_until: string | null;
      token: string | null;
      not_before: string | null;
      tab_titles: Record<string, string>;
    };
  }

  beforeEach(async () => {
    await reset();
  });

  it("grants the lease to one of several overlapping claims", async () => {
    const rows = await Promise.all(Array.from({ length: 8 }, () => claim()));
    const winners = rows.filter((row) => row.claimed === true);
    expect(winners).toHaveLength(1);
    expect(winners[0].token).toEqual(expect.any(String));
    expect(rows.filter((row) => row.skip_reason === "overlap")).toHaveLength(7);

    const held = await gate();
    expect(held.token).toBe(winners[0].token);
    expect(new Date(held.locked_until ?? 0).getTime()).toBeGreaterThan(Date.now() + 60_000);
    expect(new Date(held.locked_until ?? 0).getTime()).toBeLessThan(Date.now() + 80_000);

    const again = await claim();
    expect(again).toMatchObject({ claimed: false, skip_reason: "overlap" });
  });

  it("keeps the lease while a poll is in flight, then keeps the 45 second gap after release", async () => {
    const first = await claim();
    expect(first.claimed).toBe(true);

    const aged = new Date(Date.now() - 10 * 60_000).toISOString();
    const { error: ageErr } = await db
      .from("clinic_sheet_poll_gate")
      .update({ started_at: aged })
      .eq("id", 1);
    if (ageErr) throw new Error(ageErr.message);

    const stillHeld = await claim();
    expect(stillHeld).toMatchObject({ claimed: false, skip_reason: "overlap" });

    expect(await release(first.token ?? "")).toBe(true);
    const released = await gate();
    expect(new Date(released.locked_until ?? 0).getTime()).toBeLessThanOrEqual(Date.now() + 2_000);
    // The driver returns the same instant with a numeric offset, not the Z form we wrote.
    expect(Date.parse(released.started_at ?? "")).toBe(Date.parse(aged));

    // started_at is already older than 45 seconds, so release does not invent a new gap.
    const afterAgedRelease = await claim();
    expect(afterAgedRelease.claimed).toBe(true);
    expect(afterAgedRelease.token).not.toBe(first.token);

    // A fast poll that releases while started_at is still recent must skip the next tick.
    expect(await release(afterAgedRelease.token ?? "")).toBe(true);
    const tooSoon = await claim();
    expect(tooSoon).toMatchObject({ claimed: false, skip_reason: "overlap" });

    const { error: gapErr } = await db
      .from("clinic_sheet_poll_gate")
      .update({ started_at: aged, locked_until: aged })
      .eq("id", 1);
    if (gapErr) throw new Error(gapErr.message);

    const next = await claim();
    expect(next.claimed).toBe(true);
    expect(next.token).toEqual(expect.any(String));
    expect(next.token).not.toBe(afterAgedRelease.token);
  });

  it("reports backoff while not_before is in the future, then allows a claim", async () => {
    const pause = new Date(Date.now() + 120_000).toISOString();
    const { error } = await db
      .from("clinic_sheet_poll_gate")
      .update({ not_before: pause })
      .eq("id", 1);
    if (error) throw new Error(error.message);

    const paused = await claim();
    expect(paused).toMatchObject({ claimed: false, skip_reason: "backoff" });
    const row = await gate();
    expect(row.started_at).toBeNull();
    expect(row.token).toBeNull();

    const open = new Date(Date.now() - 1_000).toISOString();
    const { error: clearErr } = await db
      .from("clinic_sheet_poll_gate")
      .update({ not_before: open })
      .eq("id", 1);
    if (clearErr) throw new Error(clearErr.message);
    const held = await claim();
    expect(held.claimed).toBe(true);

    const { error: bothErr } = await db
      .from("clinic_sheet_poll_gate")
      .update({ not_before: pause })
      .eq("id", 1);
    if (bothErr) throw new Error(bothErr.message);
    const both = await claim();
    expect(both).toMatchObject({ claimed: false, skip_reason: "backoff" });

    // not_before is past, and the lease is older than the 45 second gap, so the next claim can win.
    const aged = new Date(Date.now() - 10 * 60_000).toISOString();
    const { error: resumeErr } = await db
      .from("clinic_sheet_poll_gate")
      .update({
        not_before: open,
        started_at: aged,
        locked_until: aged
      })
      .eq("id", 1);
    if (resumeErr) throw new Error(resumeErr.message);
    const resumed = await claim();
    expect(resumed.claimed).toBe(true);
  });

  it("does not let a stale release clear the newer holder, and returns remembered tab titles", async () => {
    const titles = { "sheet-1:7": "Zapier_data" };
    const { error } = await db
      .from("clinic_sheet_poll_gate")
      .update({ tab_titles: titles })
      .eq("id", 1);
    if (error) throw new Error(error.message);

    const original = await claim();
    expect(original.claimed).toBe(true);
    expect(original.tab_titles).toEqual(titles);

    const aged = new Date(Date.now() - 10 * 60_000).toISOString();
    const { error: ageErr } = await db
      .from("clinic_sheet_poll_gate")
      .update({ started_at: aged, locked_until: aged })
      .eq("id", 1);
    if (ageErr) throw new Error(ageErr.message);

    const taken = await claim();
    expect(taken.claimed).toBe(true);
    expect(taken.token).not.toBe(original.token);
    expect(taken.tab_titles).toEqual(titles);

    expect(await release(original.token ?? "")).toBe(false);
    expect((await gate()).token).toBe(taken.token);

    expect(await release(taken.token ?? "")).toBe(true);
    expect((await gate()).token).toBe(taken.token);
  });
});
