import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  FOLLOW_UP_STOP_CONTACT_PAGE_SIZE,
  FOLLOW_UP_STOP_CONTACT_SCAN_LIMIT,
  fetchFollowUpStopContacts,
  followUpStopTruncatedText,
  handleFollowUpStopReply,
  parseFollowUpStopReply,
  type FollowUpStopCandidate,
  type FollowUpStopEffects
} from "../supabase/functions/_shared/ai_flows/follow_up_stop_reply.ts";

const leadA: FollowUpStopCandidate = {
  contactId: "contact-a",
  name: "Test Lead A",
  phone: "+15555550101",
  tags: ["Needs Follow Up", "Engaged"],
  neverAutoFollowUp: false
};
const leadB: FollowUpStopCandidate = {
  contactId: "contact-b",
  name: "Test Lead B",
  phone: "+15555550102",
  tags: ["needs follow up"],
  neverAutoFollowUp: false
};

function effects(): FollowUpStopEffects & {
  updateContact: ReturnType<typeof vi.fn>;
  cancelFollowUpRuns: ReturnType<typeof vi.fn>;
  cancelScheduledSms: ReturnType<typeof vi.fn>;
  reply: ReturnType<typeof vi.fn>;
} {
  return {
    updateContact: vi.fn(async () => undefined),
    cancelFollowUpRuns: vi.fn(async () => 2),
    cancelScheduledSms: vi.fn(async () => 1),
    reply: vi.fn(async () => undefined)
  };
}

describe("parseFollowUpStopReply", () => {
  it.each([
    ["Stop Test Lead A", "Test Lead A"],
    ["S, Test Lead A", "Test Lead A"],
    ["S Test Lead A", "Test Lead A"],
    ["Stop follow up for Test Lead B", "Test Lead B"],
    ["Stop follow-up for Test Lead B", "Test Lead B"],
    ["Stop following up with Test Lead B", "Test Lead B"],
    ["Stop follow ups for Test Lead B", "Test Lead B"],
    ["Test Lead A, S", "Test Lead A"],
    ["stop test lead a", "test lead a"]
  ])("accepts %s", (text, name) => {
    expect(parseFollowUpStopReply(text)).toBe(name);
  });

  it.each([
    "STOP",
    "stop",
    "STOPALL",
    "UNSUBSCRIBE",
    "S",
    "Can you stop by tomorrow?",
    "Stop by tomorrow",
    "F, Test Lead A",
    "Stop follow up",
    "S, !",
    "Stop stop",
    "S, unsubscribe",
    ""
  ])("rejects %s", (text) => {
    expect(parseFollowUpStopReply(text)).toBeNull();
  });
});

describe("handleFollowUpStopReply", () => {
  it("applies all four effects for exactly one match and confirms", async () => {
    const fx = effects();
    const outcome = await handleFollowUpStopReply({
      isStaff: true,
      name: "Test Lead A",
      candidates: [leadA, leadB],
      effects: fx
    });
    expect(outcome).toMatchObject({ kind: "stopped", canceledRuns: 2, canceledScheduledSms: 1 });
    expect(fx.updateContact).toHaveBeenCalledWith(leadA, ["Engaged"]);
    expect(fx.cancelFollowUpRuns).toHaveBeenCalledWith(leadA);
    expect(fx.cancelScheduledSms).toHaveBeenCalledWith(leadA);
    expect(fx.reply).toHaveBeenCalledWith(
      expect.stringContaining("Stopped AI follow-up for Test Lead A"),
      "fu-stop-ok"
    );
  });

  it("falls back to the command name and singularizes one run", async () => {
    const fx = effects();
    fx.cancelFollowUpRuns.mockResolvedValue(1);
    fx.cancelScheduledSms.mockResolvedValue(3);
    const unnamed = { ...leadA, name: "  " };
    const outcome = await handleFollowUpStopReply({
      isStaff: true,
      name: "",
      candidates: [unnamed],
      effects: fx
    });
    expect(outcome).toMatchObject({ kind: "stopped", canceledRuns: 1, canceledScheduledSms: 3 });
    expect(fx.reply).toHaveBeenCalledWith(
      expect.stringContaining("canceled 1 follow-up run and 3 scheduled texts."),
      "fu-stop-ok"
    );
  });

  it("changes nothing when ambiguous", async () => {
    const fx = effects();
    const outcome = await handleFollowUpStopReply({
      isStaff: true,
      name: "Test Lead",
      candidates: [leadA, leadB],
      effects: fx
    });
    expect(outcome).toEqual({ kind: "ambiguous", names: ["Test Lead A", "Test Lead B"] });
    expect(fx.updateContact).not.toHaveBeenCalled();
    expect(fx.cancelFollowUpRuns).not.toHaveBeenCalled();
    expect(fx.cancelScheduledSms).not.toHaveBeenCalled();
    expect(fx.reply).toHaveBeenCalledWith(
      expect.stringContaining("Which one should I stop follow-up for?"),
      "fu-stop-ambiguous"
    );
  });

  it("changes nothing when no contact matches", async () => {
    const fx = effects();
    const outcome = await handleFollowUpStopReply({
      isStaff: true,
      name: "Missing Lead",
      candidates: [leadA],
      effects: fx
    });
    expect(outcome).toEqual({ kind: "none" });
    expect(fx.updateContact).not.toHaveBeenCalled();
    expect(fx.reply).toHaveBeenCalledWith(
      expect.stringContaining("No contact with that name was found"),
      "fu-stop-none"
    );
  });

  it("never triggers for non-staff", async () => {
    const fx = effects();
    const outcome = await handleFollowUpStopReply({
      isStaff: false,
      name: "Test Lead A",
      candidates: [leadA],
      effects: fx
    });
    expect(outcome).toEqual({ kind: "not_staff" });
    expect(fx.updateContact).not.toHaveBeenCalled();
    expect(fx.reply).not.toHaveBeenCalled();
  });

  it("confirms an already stopped lead idempotently", async () => {
    const fx = effects();
    fx.cancelFollowUpRuns.mockResolvedValue(0);
    fx.cancelScheduledSms.mockResolvedValue(0);
    const stopped = { ...leadA, tags: ["Engaged"], neverAutoFollowUp: true };
    const outcome = await handleFollowUpStopReply({
      isStaff: true,
      name: "Test Lead A",
      candidates: [stopped],
      effects: fx
    });
    expect(outcome).toMatchObject({ kind: "already_stopped" });
    expect(fx.reply).toHaveBeenCalledWith(
      expect.stringContaining("was already stopped"),
      "fu-stop-already"
    );
  });
});

describe("fetchFollowUpStopContacts", () => {
  function pager<T>(all: readonly T[]) {
    const calls: Array<[number, number]> = [];
    const fetchPage = async (from: number, to: number) => {
      calls.push([from, to]);
      return { data: all.slice(from, to + 1), error: null };
    };
    return { calls, fetchPage };
  }

  it("paginates until the business contacts are exhausted", async () => {
    const all = Array.from({ length: 2500 }, (_, i) => ({ id: `c-${i}` }));
    const { calls, fetchPage } = pager(all);
    const result = await fetchFollowUpStopContacts(fetchPage);
    expect(result.error).toBeNull();
    expect(result.truncated).toBe(false);
    expect(result.rows).toHaveLength(2500);
    expect(result.rows[2499]).toEqual({ id: "c-2499" });
    expect(calls).toEqual([
      [0, FOLLOW_UP_STOP_CONTACT_PAGE_SIZE - 1],
      [FOLLOW_UP_STOP_CONTACT_PAGE_SIZE, 2 * FOLLOW_UP_STOP_CONTACT_PAGE_SIZE - 1],
      [2 * FOLLOW_UP_STOP_CONTACT_PAGE_SIZE, 3 * FOLLOW_UP_STOP_CONTACT_PAGE_SIZE - 1]
    ]);
  });

  it("does not refuse a unique stop just because over 101 contacts share a prefix", async () => {
    // The old 2-letter ilike fallback returned 101 rows for a common prefix
    // and refused, even though only one contact actually matched the name.
    const rows = Array.from({ length: 150 }, (_, i) => ({
      contactId: `other-${i}`,
      name: `John Smithson${i}`,
      phone: `+1555555${String(1000 + i)}`,
      tags: ["needs follow up"],
      neverAutoFollowUp: false
    }));
    rows.push({
      contactId: "target",
      name: "John Smith",
      phone: "+15555550199",
      tags: ["needs follow up"],
      neverAutoFollowUp: false
    });
    const { fetchPage } = pager(rows);
    const fetched = await fetchFollowUpStopContacts(fetchPage);
    expect(fetched.truncated).toBe(false);
    const fx = effects();
    const outcome = await handleFollowUpStopReply({
      isStaff: true,
      name: "John Smith",
      candidates: fetched.rows,
      effects: fx
    });
    expect(outcome).toMatchObject({ kind: "stopped" });
    expect(fx.updateContact).toHaveBeenCalledWith(
      expect.objectContaining({ contactId: "target" }),
      []
    );
  });

  it("stops on a short first page and tolerates null data", async () => {
    const { calls, fetchPage } = pager([{ id: "only" }]);
    const result = await fetchFollowUpStopContacts(fetchPage);
    expect(result.rows).toEqual([{ id: "only" }]);
    expect(calls).toHaveLength(1);

    const empty = await fetchFollowUpStopContacts(async () => ({
      data: null,
      error: null
    }));
    expect(empty).toEqual({ rows: [], truncated: false, error: null });
  });

  it("reports a page error instead of deciding on a partial set", async () => {
    const boom = new Error("lookup failed");
    let page = 0;
    const result = await fetchFollowUpStopContacts(async () => {
      page += 1;
      if (page === 1) {
        return {
          data: Array.from({ length: FOLLOW_UP_STOP_CONTACT_PAGE_SIZE }, (_, i) => ({
            id: `c-${i}`
          })),
          error: null
        };
      }
      return { data: null, error: boom };
    });
    expect(result).toEqual({ rows: [], truncated: false, error: boom });
  });

  it("accepts exactly the scan limit and refuses only past it", async () => {
    const atLimit = Array.from(
      { length: FOLLOW_UP_STOP_CONTACT_SCAN_LIMIT },
      (_, i) => ({ id: `c-${i}` })
    );
    const ok = await fetchFollowUpStopContacts(pager(atLimit).fetchPage);
    expect(ok.truncated).toBe(false);
    expect(ok.rows).toHaveLength(FOLLOW_UP_STOP_CONTACT_SCAN_LIMIT);

    const overLimit = [...atLimit, { id: "one-too-many" }];
    const over = await fetchFollowUpStopContacts(pager(overLimit).fetchPage);
    expect(over).toEqual({ rows: [], truncated: true, error: null });
  });

  it("refusal text says nothing was stopped and asks for the full name", () => {
    const text = followUpStopTruncatedText("Test");
    expect(text).toContain("nothing was stopped");
    expect(text).toContain("full name");
  });

  it("the webhook paginates contacts instead of ilike pattern sets", () => {
    const webhook = readFileSync(
      "supabase/functions/telnyx-sms-inbound/index.ts",
      "utf8"
    );
    // The explicit row type keeps the Deno edge-function typecheck
    // green: untyped, the page rows infer as {} and row.id errors.
    expect(webhook).toContain("fetchFollowUpStopContacts<Record<string, unknown>>(");
    expect(webhook).toContain(".range(rangeFrom, rangeTo)");
    expect(webhook).not.toContain("followUpStopLookupPatternSets");
  });
});

describe("handleFollowUpStopReply name variants", () => {
  function candidate(name: string): FollowUpStopCandidate {
    return {
      contactId: "variant",
      name,
      phone: "+15555550101",
      tags: ["needs follow up"],
      neverAutoFollowUp: false
    };
  }

  it.each([
    // Accents typed in the first two letters, and the reverse.
    ["Éric Óscar", "Eric Oscar"],
    ["Eric Oscar", "Éric Óscar"],
    ["Éric", "Eric Oscar"],
    ["Eric", "Éric Óscar"],
    // Punctuation glued inside a name, both directions.
    ["Sean O'Brien", "Sean OBrien"],
    ["Sean OBrien", "Sean O'Brien"],
    ["OBrien", "Sean O'Brien"],
    ["O'Brien", "Sean OBrien"],
    ["O'Brien", "Sean O'Brien"],
    // The apostrophe particle folds into the surname token, and the
    // particle-stripped surname stays findable on its own and aligns
    // with the unapostrophized spelling, in both directions.
    ["Brien", "Sean O'Brien"],
    ["Sean Brien", "Sean O'Brien"],
    ["Sean O'Brien", "Sean Brien"],
    ["O'Brien", "Sean Brien"],
    ["Angelo", "David D'Angelo"],
    // A glued surname matches the stored multi-token surname.
    ["JaneWatson", "Mary Jane Watson"],
    ["J.Smith", "JSmith"],
    ["JSmith", "J. Smith"],
    ["Mary-Jane Watson", "MaryJane Watson"],
    ["MaryJane Watson", "Mary-Jane Watson"],
    // Initials still align with full stored names.
    ["John S.", "John Smith"],
    ["John Smith", "John S."]
  ])("typed %s stops stored %s", async (typed, stored) => {
    const fx = effects();
    const outcome = await handleFollowUpStopReply({
      isStaff: true,
      name: typed,
      candidates: [candidate(stored)],
      effects: fx
    });
    expect(outcome).toMatchObject({ kind: "stopped" });
  });

  it.each([
    // A trailing surname initial glued onto the first name is a
    // different person, not punctuation: "John S." is not "Johns" and
    // "Eric A." is not "Erica", in either direction.
    ["John S.", "Johns"],
    ["Johns", "John S."],
    ["Erica", "Eric A."],
    ["Eric A.", "Erica"],
    // Same guard on the glued-surname path: an initial at the end of
    // either side never glues into a surname.
    ["John S", "Mary Johns"],
    ["Johns", "Mary John S."],
    // An apostrophe particle is not an initial: it never aligns with
    // a middle name, and the bare particle matches nobody.
    ["Sean O'Brien", "Sean Oscar Brien"],
    ["Sean Oscar Brien", "Sean O'Brien"],
    ["O", "Sean O'Brien"],
    ["B", "Sean O'B"],
    // The particle-stripped surname still needs the rest of the name
    // to agree, and a hyphenated surname does not strip-match.
    ["Sean Smith", "Sean O'Brien"],
    ["Sean O'Brien", "Sean Smith"],
    ["Mary O'Brien", "Sean Brien"],
    ["Brien", "Sean O'Brien-Smith"],
    // A multi-word typed name never matches the stored surname tail:
    // an exact "Jane Watson" is not "Mary Jane Watson". Only a single
    // glued token ("JaneWatson", above) matches the tail.
    ["Jane Watson", "Mary Jane Watson"]
  ])("typed %s does not stop stored %s", async (typed, stored) => {
    const fx = effects();
    const outcome = await handleFollowUpStopReply({
      isStaff: true,
      name: typed,
      candidates: [candidate(stored)],
      effects: fx
    });
    expect(outcome).toMatchObject({ kind: "none" });
  });
});
