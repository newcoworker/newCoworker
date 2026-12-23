/**
 * Source pins + unit tests for the transfer-initiated stamp
 * (vps/voice-bridge/src/transfer-stamps.ts, wired in
 * vps/voice-bridge/src/index.ts).
 *
 * The bug these pin: stampTransferInitiated did a read-modify-write on
 * the shared voice_handoff_sessions context (read the context, then
 * write it back with transfer_initiated added), and its comment claimed
 * the bridge was the only writer of the flag. That is no longer true:
 * machine_detected, voicemail_spoken, silence_hangup and transfer_failed
 * all write the same context through the atomic
 * voice_session_context_merge RPC, so a stamp that landed between the
 * read and the write could be overwritten, and call-end reads those
 * stamps to pick the outcome and reason.
 *
 * The fix makes stampTransferInitiated call the same atomic RPC exactly
 * like stampTransferFailed, and logs the RPC error without throwing.
 * The stamp lives in its own module (transfer-stamps.ts) because index.ts
 * is the bridge runtime and is not importable by the unit suite (its
 * top-level main() starts the server); the extracted function is the
 * importable unit under test, matching the ivr-gate-press.ts precedent.
 *
 * Synthetic data only. No prod data.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  clearSingleLegTransfer,
  recordSingleLegTransfer,
  stampTransferInitiated
} from "../vps/voice-bridge/src/transfer-stamps";

const stamps = readFileSync("vps/voice-bridge/src/transfer-stamps.ts", "utf8");
const index = readFileSync("vps/voice-bridge/src/index.ts", "utf8");

/** A fake supabase whose rpc records the call and whose from() throws. */
function fakeSupabase() {
  const rpc = vi.fn().mockResolvedValue({ error: null });
  const from = vi.fn(() => {
    throw new Error("from() must not be called: the stamp uses only the RPC");
  });
  const client = { rpc, from } as unknown as SupabaseClient;
  return { client, rpc, from };
}

describe("stampTransferInitiated uses only the atomic RPC", () => {
  it("source pin: the stamp calls voice_session_context_merge with transfer_initiated", () => {
    expect(stamps).toContain('supabase.rpc("voice_session_context_merge"');
    expect(stamps).toContain("p_call_control_id: callControlId");
    expect(stamps).toContain("transfer_initiated: true");
  });

  it("source pin: the stamp never touches the session row directly", () => {
    expect(stamps).not.toContain(".from(");
    expect(stamps).not.toContain(".update(");
    expect(stamps).not.toContain(".select(");
  });

  it("source pin: index.ts wires both transfer sites to the imported stamp", () => {
    expect(index).toContain("recordSingleLegTransfer");
    expect(index).toContain("clearSingleLegTransfer");
    expect(index).toContain("stampTransferInitiated");
    expect(index.split("await stampTransferInitiated(supabase, callControlId);").length - 1).toBe(
      2
    );
    expect(index).not.toContain("async function stampTransferInitiated(");
  });

  it("calls the RPC once with the transfer_initiated patch and never touches from()", async () => {
    const { client, rpc, from } = fakeSupabase();
    await stampTransferInitiated(client, "cc-1");
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("voice_session_context_merge", {
      p_call_control_id: "cc-1",
      p_patch: { transfer_initiated: true }
    });
    expect(from).not.toHaveBeenCalled();
  });

  it("logs an RPC error and does not throw", async () => {
    const { client, rpc } = fakeSupabase();
    rpc.mockResolvedValue({ error: { message: "merge failed" } });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(stampTransferInitiated(client, "cc-1")).resolves.toBeUndefined();
      expect(err).toHaveBeenCalledWith("voice-bridge: transfer_initiated stamp failed", {
        message: "merge failed"
      });
    } finally {
      err.mockRestore();
    }
  });

  it("logs a thrown RPC error and does not throw", async () => {
    const { client, rpc } = fakeSupabase();
    rpc.mockRejectedValue(new Error("rpc down"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(stampTransferInitiated(client, "cc-1")).resolves.toBeUndefined();
      expect(err).toHaveBeenCalledWith(
        "voice-bridge: transfer_initiated stamp failed",
        expect.any(Error)
      );
    } finally {
      err.mockRestore();
    }
  });
});

describe("single-leg transfer marker stamps", () => {
  it("source pin: both paths pre-stamp an attempt, confirm, and clear only it", () => {
    expect(
      index.split(
        "await recordSingleLegTransfer(supabase, callControlId, transferAttemptId);"
      ).length - 1
    ).toBe(4);
    expect(
      index.split(
        "await clearSingleLegTransfer(supabase, callControlId, transferAttemptId);"
      ).length - 1
    ).toBe(2);
    expect(index.split("const transferAttemptId = crypto.randomUUID();").length - 1).toBe(2);
    expect(
      index.split(":bridge:${callControlId}:ta:${transferAttemptId}:bn:${fromDid}").length - 1
    ).toBe(2);
    expect(stamps).toContain('supabase.rpc("voice_record_single_leg_transfer"');
    expect(stamps).toContain('supabase.rpc("voice_clear_single_leg_transfer"');
  });

  it("records the marker through the RPC and never touches from()", async () => {
    const { client, rpc, from } = fakeSupabase();
    await recordSingleLegTransfer(client, "cc-1", "attempt-1");
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("voice_record_single_leg_transfer", {
      p_call_control_id: "cc-1",
      p_attempt_id: "attempt-1"
    });
    expect(from).not.toHaveBeenCalled();
  });

  it("clears the marker through the RPC and never touches from()", async () => {
    const { client, rpc, from } = fakeSupabase();
    await clearSingleLegTransfer(client, "cc-1", "attempt-1");
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("voice_clear_single_leg_transfer", {
      p_call_control_id: "cc-1",
      p_attempt_id: "attempt-1"
    });
    expect(from).not.toHaveBeenCalled();
  });

  it("logs RPC errors and does not throw, so a transfer never fails on bookkeeping", async () => {
    const { client, rpc } = fakeSupabase();
    rpc.mockResolvedValue({ error: { message: "marker failed" } });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(recordSingleLegTransfer(client, "cc-1", "attempt-1")).resolves.toBeUndefined();
      await expect(clearSingleLegTransfer(client, "cc-1", "attempt-1")).resolves.toBeUndefined();
      expect(err).toHaveBeenCalledWith(
        "voice-bridge: single_leg_transfer stamp failed",
        { message: "marker failed" }
      );
      expect(err).toHaveBeenCalledWith(
        "voice-bridge: single_leg_transfer clear failed",
        { message: "marker failed" }
      );
    } finally {
      err.mockRestore();
    }
  });

  it("logs thrown RPC errors and does not throw", async () => {
    const { client, rpc } = fakeSupabase();
    rpc.mockRejectedValue(new Error("rpc down"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(recordSingleLegTransfer(client, "cc-1", "attempt-1")).resolves.toBeUndefined();
      await expect(clearSingleLegTransfer(client, "cc-1", "attempt-1")).resolves.toBeUndefined();
      expect(err).toHaveBeenCalledWith(
        "voice-bridge: single_leg_transfer stamp failed",
        expect.any(Error)
      );
      expect(err).toHaveBeenCalledWith(
        "voice-bridge: single_leg_transfer clear failed",
        expect.any(Error)
      );
    } finally {
      err.mockRestore();
    }
  });
});
