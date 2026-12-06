/**
 * Source pins for the transfer_failed stamp
 * (vps/voice-bridge/src/index.ts).
 *
 * The bug these pin: `stampTransferFailed` did a select, spread the old
 * `context`, then updated the whole `context` column. Other live writers
 * on that row (machine_detected, voicemail_spoken, silence_hangup stamps)
 * use the atomic `voice_session_context_merge` RPC, and a stamp landing
 * between the select and the update was overwritten by the stale snapshot.
 * Call-end then picked the wrong outcome and reason. The doc comment
 * saying the bridge is the only writer was wrong for this shared row.
 *
 * The bridge runtime is not importable by the unit suite, so these pins
 * are the CI guard for the wiring, matching the style of
 * tests/voice-bridge-voicemail-cut-short.test.ts.
 *
 * Synthetic data only. No prod data.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const index = readFileSync("vps/voice-bridge/src/index.ts", "utf8");

function stampTransferFailedBody(): string {
  const start = index.indexOf("async function stampTransferFailed(");
  expect(start).toBeGreaterThan(-1);
  const end = index.indexOf("\n}\n", start);
  expect(end).toBeGreaterThan(start);
  return index.slice(start, end);
}

describe("stampTransferFailed uses the atomic context-merge RPC", () => {
  it("calls voice_session_context_merge with transfer_failed true", () => {
    const body = stampTransferFailedBody();
    expect(body).toContain('supabase.rpc("voice_session_context_merge"');
    expect(body).toContain("p_call_control_id: callControlId");
    expect(body).toContain("transfer_failed: true");
  });

  it("does no direct read-modify-write on the shared context row", () => {
    const body = stampTransferFailedBody();
    expect(body).not.toContain('.from("voice_handoff_sessions")');
    expect(body).not.toContain(".select(");
    expect(body).not.toContain(".update(");
  });

  it("keeps the try/catch and the failure log line", () => {
    const body = stampTransferFailedBody();
    expect(body).toContain("try {");
    expect(body).toContain("catch (err)");
    expect(body).toContain('console.error("voice-bridge: transfer_failed stamp failed"');
  });

  it("no longer claims the bridge is the only writer of the flag", () => {
    const start = index.indexOf("async function stampTransferFailed(");
    expect(start).toBeGreaterThan(-1);
    const docStart = index.lastIndexOf("/**", start);
    expect(docStart).toBeGreaterThan(-1);
    const doc = index.slice(docStart, start);
    expect(doc).not.toContain("only writer");
  });
});
