import { describe, expect, it, vi } from "vitest";
import { applyDetachedOwnerSmsTurn, type OwnerSmsTurnResult } from "@/lib/owner-sms/settle";

function turn(overrides: Partial<OwnerSmsTurnResult> = {}): OwnerSmsTurnResult {
  return {
    outcome: { kind: "reply", reply: "Done.", unclipped: "Done, in full." },
    askText: "Change the new-lead text",
    deferredAskIds: ["ask-1"],
    ...overrides
  };
}

function deps() {
  return {
    requeueReply: vi.fn(async () => true),
    requeueFallback: vi.fn(async () => true),
    requeueOverCap: vi.fn(async () => true),
    completeSilent: vi.fn(async () => true)
  };
}

describe("applyDetachedOwnerSmsTurn", () => {
  it("caches a reply and reports lost when the job is no longer processing", async () => {
    const ok = deps();
    await expect(applyDetachedOwnerSmsTurn(turn(), ok)).resolves.toBe("reply");
    expect(ok.requeueReply).toHaveBeenCalledWith("Done.", ["ask-1"]);
    expect(ok.requeueFallback).not.toHaveBeenCalled();

    const lost = deps();
    lost.requeueReply.mockResolvedValue(false);
    await expect(applyDetachedOwnerSmsTurn(turn(), lost)).resolves.toBe("lost");
    expect(lost.requeueFallback).not.toHaveBeenCalled();
  });

  it("hands a spend-cap refusal to the local model without queueing", async () => {
    const ok = deps();
    await expect(
      applyDetachedOwnerSmsTurn(turn({ outcome: { kind: "over_cap" } }), ok)
    ).resolves.toBe("over_cap");
    expect(ok.requeueOverCap).toHaveBeenCalledTimes(1);
    expect(ok.requeueReply).not.toHaveBeenCalled();
    expect(ok.requeueFallback).not.toHaveBeenCalled();

    const lost = deps();
    lost.requeueOverCap.mockResolvedValue(false);
    await expect(
      applyDetachedOwnerSmsTurn(turn({ outcome: { kind: "over_cap" } }), lost)
    ).resolves.toBe("lost");
  });

  it("closes a silent turn without a fallback", async () => {
    const ok = deps();
    await expect(
      applyDetachedOwnerSmsTurn(turn({ outcome: { kind: "silent", reason: "staff_mode_off" } }), ok)
    ).resolves.toBe("silent");
    expect(ok.completeSilent).toHaveBeenCalledTimes(1);
    expect(ok.requeueFallback).not.toHaveBeenCalled();

    const lost = deps();
    lost.completeSilent.mockResolvedValue(false);
    await expect(
      applyDetachedOwnerSmsTurn(
        turn({ outcome: { kind: "silent", reason: "staff_mode_off" } }),
        lost
      )
    ).resolves.toBe("lost");
  });

  it("queues a failed turn and reports lost when the job was already finished", async () => {
    const ok = deps();
    await expect(
      applyDetachedOwnerSmsTurn(
        turn({
          outcome: { kind: "failed", detail: "empty", code: "empty" }
        }),
        ok
      )
    ).resolves.toBe("fallback");
    expect(ok.requeueFallback).toHaveBeenCalledWith("Change the new-lead text");
    expect(ok.requeueReply).not.toHaveBeenCalled();
    expect(ok.requeueOverCap).not.toHaveBeenCalled();
    expect(ok.completeSilent).not.toHaveBeenCalled();

    const lost = deps();
    lost.requeueFallback.mockResolvedValue(false);
    await expect(
      applyDetachedOwnerSmsTurn(
        turn({ outcome: { kind: "failed", detail: "empty", code: "empty", terminal: true } }),
        lost
      )
    ).resolves.toBe("lost");
  });
});
