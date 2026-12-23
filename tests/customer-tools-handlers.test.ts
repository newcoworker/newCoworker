/**
 * Direct tests for the branches of the shared customer-tool cores that the
 * route-level suites can't reach: the voice adapters validate phone shape
 * before calling, and the note/stamp caps make `note_too_long` unreachable
 * through the 1500-char route schema. Also the dashboard-surface rename
 * semantics of setCustomerDisplayName (owner authority: overwrite +
 * name_source='manual' + forced summary regeneration), which the voice
 * route suite deliberately never exercises.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/customer-memory/db", () => ({
  getCustomerMemory: vi.fn(),
  recordInteractionAndIncrement: vi.fn(),
  setCustomerBirthdayIfEmpty: vi.fn().mockResolvedValue(true),
  updateCustomerOwnerFields: vi.fn()
}));

vi.mock("@/lib/customer-memory/summarizer", () => ({
  summarizeCustomerMemoryAndLog: vi.fn().mockResolvedValue(undefined)
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn().mockResolvedValue({ mocked: "client" })
}));

vi.mock("../supabase/functions/_shared/contact_context", () => ({
  loadContactTimeline: vi.fn()
}));

import {
  appendCustomerPinnedNote,
  lookupCustomerByPhone,
  setCustomerBirthday,
  setCustomerDisplayName,
  NAME_ALREADY_MATCHES_MESSAGE,
  NAME_UNCHANGED_MESSAGE,
  PINNED_MAX_CHARS
} from "@/lib/customer-tools/handlers";
import {
  getCustomerMemory,
  recordInteractionAndIncrement,
  setCustomerBirthdayIfEmpty,
  updateCustomerOwnerFields
} from "@/lib/customer-memory/db";
import { summarizeCustomerMemoryAndLog } from "@/lib/customer-memory/summarizer";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { loadContactTimeline } from "../supabase/functions/_shared/contact_context";
import type { CustomerMemoryRow } from "@/lib/customer-memory/types";

const BIZ = "11111111-1111-4111-8111-111111111111";
const PHONE = "+15551234567";

function memory(overrides: Partial<CustomerMemoryRow> = {}): CustomerMemoryRow {
  return {
    id: "00000000-0000-0000-0000-0000000000aa",
    business_id: BIZ,
    customer_e164: PHONE,
    type: "customer",
    name_source: "auto",
    sms_reply_mode: "auto",
    display_name: null,
    email: null,
    summary_md: null,
    pinned_md: null,
    interaction_count: 0,
    total_interaction_count: 0,
    last_interaction_at: null,
    last_summarized_at: null,
    last_channel: null,
    alias_e164s: [],
    imported_phone_mismatches: [],
    tags: [],
    owner_employee_id: null,
    birthday: null,
    created_at: "2026-05-01T00:00:00Z",
    updated_at: "2026-05-01T00:00:00Z",
    ...overrides
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("lookupCustomerByPhone", () => {
  it("treats a malformed phone (spotty-CNAM 'anonymous') as nobody on file", async () => {
    const result = await lookupCustomerByPhone(BIZ, "anonymous");
    expect(result).toEqual({ ok: true, data: { found: false } });
    expect(vi.mocked(getCustomerMemory)).not.toHaveBeenCalled();
  });

  it("attaches the cross-channel recentInteractions timeline when one exists", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValueOnce(memory({ display_name: "Alex" }));
    vi.mocked(loadContactTimeline).mockResolvedValueOnce(
      "Recent interactions…\n- [Contact (SMS)] July 23, 2026"
    );
    const result = await lookupCustomerByPhone(BIZ, PHONE);
    const customer = (result.data as { customer: Record<string, unknown> }).customer;
    expect(customer.recentInteractions).toContain("July 23, 2026");
    // One call with the queried number, the loader itself is alias-aware
    // (it resolves the profile's primary + merged numbers).
    expect(vi.mocked(loadContactTimeline)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(loadContactTimeline)).toHaveBeenCalledWith(
      { mocked: "client" },
      BIZ,
      PHONE
    );
  });

  it("omits recentInteractions when there is no timeline (nothing recent)", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValueOnce(memory());
    vi.mocked(loadContactTimeline).mockResolvedValueOnce(null);
    const result = await lookupCustomerByPhone(BIZ, PHONE);
    const customer = (result.data as { customer: Record<string, unknown> }).customer;
    expect("recentInteractions" in customer).toBe(false);
    expect(vi.mocked(loadContactTimeline)).toHaveBeenCalledTimes(1);
  });

  it("degrades to the summary-only shape when the timeline load blows up", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(getCustomerMemory).mockResolvedValueOnce(
      memory({ summary_md: "rolling summary" })
    );
    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce(new Error("no client"));
    const result = await lookupCustomerByPhone(BIZ, PHONE);
    const customer = (result.data as { customer: Record<string, unknown> }).customer;
    expect(customer.summary).toBe("rolling summary");
    expect("recentInteractions" in customer).toBe(false);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});

describe("setCustomerDisplayName (dashboard rename semantics)", () => {
  it("dashboard channel OVERWRITES an existing different name, stamps name_source='manual', and force-regenerates the summary", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValueOnce(
      memory({ display_name: "Muhammad Fahad Juhu", name_source: "manual" })
    );
    vi.mocked(updateCustomerOwnerFields).mockResolvedValueOnce(undefined);

    const result = await setCustomerDisplayName(BIZ, PHONE, "Juhu", "dashboard");

    expect(result).toEqual({
      ok: true,
      data: { updated: true, previous: "Muhammad Fahad Juhu" }
    });
    expect(vi.mocked(updateCustomerOwnerFields)).toHaveBeenCalledWith(BIZ, PHONE, {
      displayName: "Juhu",
      nameSource: "manual"
    });
    // The stale name lives in summary_md too, the rename must trigger a
    // FORCED regeneration (a rename adds no interaction, so the normal
    // threshold/debounce gates would skip it).
    expect(vi.mocked(summarizeCustomerMemoryAndLog)).toHaveBeenCalledWith(
      BIZ,
      PHONE,
      {},
      { force: true }
    );
  });

  it("dashboard channel is a no-op when the requested name already matches (no write, no re-summarize)", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValueOnce(memory({ display_name: "Juhu" }));

    const result = await setCustomerDisplayName(BIZ, PHONE, "Juhu", "dashboard");

    expect(result).toEqual({
      ok: true,
      data: {
        updated: false,
        reason: "name_already_set_matches",
        savedName: "Juhu",
        message: NAME_ALREADY_MATCHES_MESSAGE
      }
    });
    expect(vi.mocked(updateCustomerOwnerFields)).not.toHaveBeenCalled();
    expect(vi.mocked(summarizeCustomerMemoryAndLog)).not.toHaveBeenCalled();
  });

  it("customer surfaces (sms/voice) still NEVER overwrite an existing name", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValueOnce(
      memory({ display_name: "Juhu", name_source: "manual" })
    );

    const result = await setCustomerDisplayName(BIZ, PHONE, "Muhammad Fahad Juhu", "sms");

    expect(result).toEqual({
      ok: true,
      data: {
        updated: false,
        reason: "name_already_set",
        savedName: "Juhu",
        message: NAME_UNCHANGED_MESSAGE
      }
    });
    expect(vi.mocked(updateCustomerOwnerFields)).not.toHaveBeenCalled();
    expect(vi.mocked(summarizeCustomerMemoryAndLog)).not.toHaveBeenCalled();
  });

  // Regression, Chris Bartelot's call (Aug 3 2026). The AI re-asked for a name
  // it already had, mis-heard the repeat, called this tool, and announced "I've
  // updated your name here" on the strength of `ok: true`. The refusal has to
  // be unmissable in the payload itself, not just inferable from `updated`.
  describe("a refused write does not read as a success", () => {
    it.each(["voice", "sms"] as const)(
      "%s: says NOT UPDATED in words and forbids telling the caller otherwise",
      async (channel) => {
        vi.mocked(getCustomerMemory).mockResolvedValueOnce(
          memory({ display_name: "Chris Bartelot", name_source: "auto" })
        );

        const result = await setCustomerDisplayName(BIZ, PHONE, "Chris Partlow", channel);
        const data = result.data as { message: string; updated: boolean; savedName: string };

        expect(data.updated).toBe(false);
        expect(data.message).toContain("NOT UPDATED");
        expect(data.message).toMatch(/do not tell the caller/i);
        // The name that IS saved comes back, so the model has something true
        // to say rather than having to guess.
        expect(data.savedName).toBe("Chris Bartelot");
        expect(vi.mocked(updateCustomerOwnerFields)).not.toHaveBeenCalled();
      }
    );

    it("refuses even when the existing name came from an agent, not the owner", async () => {
      // The tool declaration used to claim it only protected owner-set names.
      // Chris's name was auto-captured, and the write was still refused.
      vi.mocked(getCustomerMemory).mockResolvedValueOnce(
        memory({ display_name: "Chris Bartelot", name_source: "auto" })
      );

      const result = await setCustomerDisplayName(BIZ, PHONE, "Chris Partlow", "voice");

      expect((result.data as { reason: string }).reason).toBe("name_already_set");
      expect(vi.mocked(updateCustomerOwnerFields)).not.toHaveBeenCalled();
    });

    // The two `updated: false` branches are NOT the same situation, and an
    // early version of this change gave both the refusal text. When no row
    // exists, recordInteractionAndIncrement force-creates it WITH this name,
    // the re-read matches, and we land in name_already_set_matches, so a
    // first-time caller who just gave their name would have been told the tool
    // saved nothing.
    it("does not deny the save for a first-time caller the RPC just created", async () => {
      // No row, then the force-create returns one carrying the new name.
      vi.mocked(getCustomerMemory)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(memory({ display_name: "Chris Bartelot" }));
      vi.mocked(recordInteractionAndIncrement).mockResolvedValueOnce(
        memory({ display_name: "Chris Bartelot" })
      );

      const result = await setCustomerDisplayName(BIZ, PHONE, "Chris Bartelot", "voice");
      const data = result.data as { message: string; reason: string };

      expect(data.reason).toBe("name_already_set_matches");
      expect(data.message).toBe(NAME_ALREADY_MATCHES_MESSAGE);
      // The name IS stored. Denying it is the regression.
      expect(data.message).not.toContain("NOT UPDATED");
      expect(data.message).toContain("IS on file");
      expect(vi.mocked(recordInteractionAndIncrement)).toHaveBeenCalled();
    });

    it("only the different-name branch carries the refusal text", async () => {
      expect(NAME_UNCHANGED_MESSAGE).toContain("DIFFERENT saved name");
      expect(NAME_ALREADY_MATCHES_MESSAGE).not.toContain("NOT UPDATED");
    });

    it("a successful fill carries no unchanged-message to misread", async () => {
      vi.mocked(getCustomerMemory).mockResolvedValueOnce(memory({ display_name: null }));
      vi.mocked(updateCustomerOwnerFields).mockResolvedValueOnce(undefined);

      const result = await setCustomerDisplayName(BIZ, PHONE, "Chris Bartelot", "voice");

      expect(result.data).toEqual({ updated: true });
      expect(JSON.stringify(result.data)).not.toContain("NOT UPDATED");
    });
  });

  it("fill path (empty display_name) stays agent-provenance: no name_source stamp, no re-summarize", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValueOnce(memory({ display_name: null }));
    vi.mocked(updateCustomerOwnerFields).mockResolvedValueOnce(undefined);

    const result = await setCustomerDisplayName(BIZ, PHONE, "Joe", "dashboard");

    expect(result).toEqual({ ok: true, data: { updated: true } });
    expect(vi.mocked(updateCustomerOwnerFields)).toHaveBeenCalledWith(BIZ, PHONE, {
      displayName: "Joe"
    });
    expect(vi.mocked(summarizeCustomerMemoryAndLog)).not.toHaveBeenCalled();
  });
});

describe("appendCustomerPinnedNote", () => {
  it("refuses a single note that alone exceeds the pinned_md cap", async () => {
    const result = await appendCustomerPinnedNote(
      BIZ,
      "+15551230000",
      "x".repeat(PINNED_MAX_CHARS),
      "sms",
      "chat"
    );
    expect(result).toEqual({ ok: false, detail: "note_too_long" });
    expect(vi.mocked(updateCustomerOwnerFields)).not.toHaveBeenCalled();
  });
});

describe("setCustomerBirthday", () => {
  it("saves a month/day-only birthday with a placeholder year", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValueOnce(memory());
    const result = await setCustomerBirthday(BIZ, PHONE, "March 5", "sms");
    expect(result).toMatchObject({
      ok: true,
      data: { updated: true, birthday: "1600-03-05" }
    });
    expect(setCustomerBirthdayIfEmpty).toHaveBeenCalledWith(BIZ, PHONE, "1600-03-05");
  });

  it("force-creates a missing contact like the sibling tools, then saves", async () => {
    vi.mocked(getCustomerMemory)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(memory());
    const result = await setCustomerBirthday(BIZ, PHONE, "1990-03-05", "voice");
    expect(recordInteractionAndIncrement).toHaveBeenCalledWith(BIZ, PHONE, "voice", {});
    expect(result).toMatchObject({ ok: true, data: { updated: true } });
  });

  it("falls back to the texter number when the force-created row does not materialize", async () => {
    vi.mocked(getCustomerMemory)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    vi.mocked(setCustomerBirthdayIfEmpty).mockResolvedValueOnce(false);
    const result = await setCustomerBirthday(BIZ, PHONE, "1990-03-05", "sms");
    expect(result).toMatchObject({
      ok: false,
      detail: "birthday_not_saved",
      data: { updated: false }
    });
    expect(
      (result.data as { message: string }).message
    ).toContain("NOT SAVED");
    expect(setCustomerBirthdayIfEmpty).toHaveBeenCalledWith(BIZ, PHONE, "1990-03-05");
  });

  it("never overwrites a different birthday already on file", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValueOnce(memory({ birthday: "1985-06-01" }));
    const result = await setCustomerBirthday(BIZ, PHONE, "March 5", "sms");
    expect(result).toEqual({
      ok: true,
      data: {
        updated: false,
        reason: "birthday_already_set",
        savedBirthday: "1985-06-01",
        message: "NOT UPDATED. This contact already has a DIFFERENT birthday on file, and customer " +
          "channels never overwrite one. Do not tell them their birthday was changed, added, " +
          "corrected, or noted. If the saved birthday is wrong, say a teammate will fix it."
      }
    });
    expect(setCustomerBirthdayIfEmpty).not.toHaveBeenCalled();
  });

  it("reports already-on-file when the same birthday is repeated", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValueOnce(memory({ birthday: "1600-03-05" }));
    const result = await setCustomerBirthday(BIZ, PHONE, "03/05", "sms");
    expect(result).toMatchObject({
      ok: true,
      data: {
        updated: false,
        reason: "birthday_already_set_matches",
        message: "No change needed: this contact's saved birthday is already exactly this, so " +
          "nothing was overwritten. The birthday IS on file. Acknowledging that you have " +
          "it is fine; just do not claim you changed or corrected it."
      }
    });
    expect(setCustomerBirthdayIfEmpty).not.toHaveBeenCalled();
  });

  it("refuses an unparsable or future birthday without writing", async () => {
    const bad = await setCustomerBirthday(BIZ, PHONE, "sometime in spring", "sms");
    expect(bad).toMatchObject({ ok: false, detail: "invalid_birthday" });
    const future = await setCustomerBirthday(BIZ, PHONE, "2999-01-01", "sms");
    expect(future).toMatchObject({ ok: false, detail: "future_birthday" });
    expect(getCustomerMemory).not.toHaveBeenCalled();
    expect(setCustomerBirthdayIfEmpty).not.toHaveBeenCalled();
  });

  it("refuses email-keyed and malformed phones", async () => {
    for (const phone of ["email:jane@example.com", "anonymous", "5551234567"]) {
      const result = await setCustomerBirthday(BIZ, phone, "March 5", "sms");
      expect(result).toMatchObject({ ok: false, detail: "invalid_phone" });
    }
    expect(setCustomerBirthdayIfEmpty).not.toHaveBeenCalled();
  });

  it("writes against the surviving primary number for an alias-resolved contact", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValueOnce(
      memory({ customer_e164: "+15559998888" })
    );
    await setCustomerBirthday(BIZ, PHONE, "1990-03-05", "sms");
    expect(setCustomerBirthdayIfEmpty).toHaveBeenCalledWith(
      BIZ,
      "+15559998888",
      "1990-03-05"
    );
  });

  it("treats a yearless repeat of a full-year birthday as a match", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValueOnce(
      memory({ birthday: "1990-03-05" })
    );
    const result = await setCustomerBirthday(BIZ, PHONE, "March 5", "sms");
    expect(result).toMatchObject({
      ok: true,
      data: {
        updated: false,
        reason: "birthday_already_set_matches",
        savedBirthday: "1990-03-05"
      }
    });
    expect(setCustomerBirthdayIfEmpty).not.toHaveBeenCalled();
  });

  it("treats a full date against a stored yearless birthday as a match, no fill", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValueOnce(
      memory({ birthday: "1600-03-05" })
    );
    const result = await setCustomerBirthday(BIZ, PHONE, "1990-03-05", "sms");
    expect(result).toMatchObject({
      ok: true,
      data: { updated: false, reason: "birthday_already_set_matches" }
    });
    expect(setCustomerBirthdayIfEmpty).not.toHaveBeenCalled();
  });

  it("yearless input with a different month/day still conflicts", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValueOnce(
      memory({ birthday: "1990-06-01" })
    );
    const result = await setCustomerBirthday(BIZ, PHONE, "March 5", "sms");
    expect(result).toMatchObject({
      ok: true,
      data: { updated: false, reason: "birthday_already_set" }
    });
  });

  it("reports a concurrent save instead of overwriting it", async () => {
    vi.mocked(getCustomerMemory)
      .mockResolvedValueOnce(memory())
      .mockResolvedValueOnce(memory({ birthday: "1985-06-01" }));
    vi.mocked(setCustomerBirthdayIfEmpty).mockResolvedValueOnce(false);
    const result = await setCustomerBirthday(BIZ, PHONE, "March 5", "sms");
    expect(result).toMatchObject({
      ok: true,
      data: {
        updated: false,
        reason: "birthday_already_set",
        savedBirthday: "1985-06-01"
      }
    });
  });

  it("reports a concurrent same-month/day save as a match", async () => {
    vi.mocked(getCustomerMemory)
      .mockResolvedValueOnce(memory())
      .mockResolvedValueOnce(memory({ birthday: "1990-03-05" }));
    vi.mocked(setCustomerBirthdayIfEmpty).mockResolvedValueOnce(false);
    const result = await setCustomerBirthday(BIZ, PHONE, "March 5", "sms");
    expect(result).toMatchObject({
      ok: true,
      data: { updated: false, reason: "birthday_already_set_matches" }
    });
  });
});

describe("lookupCustomerByPhone birthday", () => {
  it("returns the stored birthday, or null when unset", async () => {
    vi.mocked(loadContactTimeline).mockResolvedValue(null);
    vi.mocked(getCustomerMemory).mockResolvedValueOnce(memory({ birthday: "1990-03-05" }));
    const withBirthday = await lookupCustomerByPhone(BIZ, PHONE);
    expect(
      (withBirthday.data as { customer: Record<string, unknown> }).customer.birthday
    ).toBe("1990-03-05");
    vi.mocked(getCustomerMemory).mockResolvedValueOnce(memory());
    const without = await lookupCustomerByPhone(BIZ, PHONE);
    expect((without.data as { customer: Record<string, unknown> }).customer.birthday).toBeNull();
  });
});
