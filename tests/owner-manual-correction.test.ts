import { describe, expect, it, vi } from "vitest";
import { applyOwnerCorrectionEffects } from "@/lib/sms/owner-manual-correction";

const BIZ = "11111111-1111-4111-8111-111111111111";

describe("applyOwnerCorrectionEffects", () => {
  it("ignores a text that is not a correction", async () => {
    const getMemory = vi.fn();
    const result = await applyOwnerCorrectionEffects(
      { businessId: BIZ, toE164: "+15550001111", text: "See you Thursday." },
      { getMemory: getMemory as never }
    );
    expect(result).toEqual({ noted: false, proposed: false });
    expect(getMemory).not.toHaveBeenCalled();
  });

  it("does not append or alert when the contact already has the text", async () => {
    const appendNote = vi.fn();
    const dispatch = vi.fn();
    const result = await applyOwnerCorrectionEffects(
      { businessId: BIZ, toE164: "+15550001111", text: "Actually it is $100 a week." },
      {
        getMemory: vi.fn(async () => ({ pinned_md: "Actually it is $100 a week." })) as never,
        appendNote: appendNote as never,
        dispatch: dispatch as never
      }
    );
    expect(result).toEqual({ noted: false, proposed: false });
    expect(appendNote).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("pins the correction and proposes a memory update without a contact target", async () => {
    const appendNote = vi.fn(async () => ({ ok: true }));
    const dispatch = vi.fn(async (input: { contactE164?: string }) => {
      void input;
    });
    const result = await applyOwnerCorrectionEffects(
      { businessId: BIZ, toE164: "+15550001111", text: "That price was wrong." },
      {
        getMemory: vi.fn(async () => ({ pinned_md: "" })) as never,
        appendNote: appendNote as never,
        dispatch: dispatch as never
      }
    );
    expect(result).toEqual({ noted: true, proposed: true });
    expect(appendNote).toHaveBeenCalledWith(
      BIZ,
      "+15550001111",
      "Owner correction (sent by text): That price was wrong.",
      "sms",
      "owner text"
    );
    const sent = dispatch.mock.calls[0]?.[0];
    expect(sent).toMatchObject({
      businessId: BIZ,
      kind: "urgent_alert",
      ctaPath: "/dashboard/memory"
    });
    expect(sent?.contactE164).toBeUndefined();
  });

  it("returns both false when the note is refused or the lookup throws", async () => {
    const refused = await applyOwnerCorrectionEffects(
      { businessId: BIZ, toE164: "+15550001111", text: "wrong" },
      {
        getMemory: vi.fn(async () => null) as never,
        appendNote: vi.fn(async () => ({ ok: false, detail: "note_too_long" })) as never,
        dispatch: vi.fn() as never
      }
    );
    expect(refused).toEqual({ noted: false, proposed: false });

    const thrown = await applyOwnerCorrectionEffects(
      { businessId: BIZ, toE164: "+15550001111", text: "wrong" },
      { getMemory: vi.fn(async () => { throw new Error("down"); }) as never }
    );
    expect(thrown).toEqual({ noted: false, proposed: false });
  });

  it("keeps the note when the owner alert fails", async () => {
    const result = await applyOwnerCorrectionEffects(
      { businessId: BIZ, toE164: "+15550001111", text: "Actually no." },
      {
        getMemory: vi.fn(async () => ({ pinned_md: null })) as never,
        appendNote: vi.fn(async () => ({ ok: true })) as never,
        dispatch: vi.fn(async () => { throw new Error("mail down"); }) as never
      }
    );
    expect(result).toEqual({ noted: true, proposed: false });
  });
});
