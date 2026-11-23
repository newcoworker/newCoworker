import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { OfferRouting } from "../supabase/functions/_shared/ai_flows/routing";
import {
  DEFAULT_REMINDER_INTERVAL_MINUTES,
  DEFAULT_REMINDER_ROUNDS,
  FINAL_REMINDER_BANNER,
  freshOfferEvent,
  mergeFreshOfferRouting,
  nextReminderRound,
  reminderClaimHint,
  reminderText,
  stripEmphasis
} from "../supabase/functions/_shared/ai_flows/offer_reminders";

/**
 * The reminder ladder Amy asked for on 2026-08-10: three nudges to the same
 * offerees, twenty minutes apart, then the owner inherits the lead. The last
 * one trades asterisks for a row of double exclamation marks.
 */

const BASE = {
  leadLabel: "Daniel Villanueva",
  leadPhone: "+14802949456",
  rounds: 3,
  intervalMinutes: 20,
  ownerLabel: "Amy",
  details: "Lead type: seller\nWhat they asked for: comparables by email, then a call Monday",
  claimHint: 'You have *2 unclaimed leads*. Reply "1, Daniel" to claim this one.'
};

describe("defaults", () => {
  it("match the ask: 3 rounds, 20 minutes apart", () => {
    expect(DEFAULT_REMINDER_ROUNDS).toBe(3);
    expect(DEFAULT_REMINDER_INTERVAL_MINUTES).toBe(20);
  });
});

describe("stripEmphasis", () => {
  it("removes matched emphasis pairs", () => {
    expect(stripEmphasis("*bold* and *more*")).toBe("bold and more");
  });

  it("leaves a lone asterisk alone", () => {
    expect(stripEmphasis("2 * 3 = 6")).toBe("2 * 3 = 6");
    expect(stripEmphasis("* bullet")).toBe("* bullet");
  });

  it("does not span lines", () => {
    expect(stripEmphasis("*one\ntwo*")).toBe("*one\ntwo*");
  });
});

describe("reminderText: rounds before the last", () => {
  const text = reminderText({ ...BASE, round: 1 });

  it("counts itself and keeps the asterisks", () => {
    expect(text).toContain("*REMINDER 1 of 3*");
    expect(text).toContain("*still unclaimed*");
  });

  it("names the lead with its phone", () => {
    expect(text).toContain("Daniel Villanueva (+14802949456)");
  });

  it("carries the flow's compact details and the claim hint", () => {
    expect(text).toContain("Lead type: seller");
    expect(text).toContain('Reply "1, Daniel" to claim this one.');
  });

  it("promises the next round rather than the handover", () => {
    expect(text).toContain("Another reminder in 20 minutes.");
    expect(text).not.toContain("Amy");
    expect(text).not.toContain(FINAL_REMINDER_BANNER);
  });
});

describe("reminderText: the final round", () => {
  const text = reminderText({ ...BASE, round: 3 });

  it("leads with the banner row", () => {
    expect(text.startsWith(`${FINAL_REMINDER_BANNER}\n`)).toBe(true);
    expect(text).toContain("FINAL REMINDER: Daniel Villanueva (+14802949456) is still unclaimed.");
  });

  it("carries no asterisk emphasis at all, including from the claim hint", () => {
    expect(text).not.toContain("*");
    expect(text).toContain('You have 2 unclaimed leads. Reply "1, Daniel" to claim this one.');
  });

  it("names who inherits the lead and when", () => {
    expect(text).toContain("No answer in 20 minutes and this goes to Amy.");
  });

  it("falls back to 'the owner' when no owner name is known", () => {
    expect(reminderText({ ...BASE, round: 3, ownerLabel: "" })).toContain("goes to the owner.");
  });
});

describe("reminderText: degraded lead facts", () => {
  it("uses the name alone when there is no phone", () => {
    expect(reminderText({ ...BASE, round: 1, leadPhone: "" })).toContain(
      "Daniel Villanueva is *still unclaimed*"
    );
  });

  it("uses the phone alone when there is no name", () => {
    expect(reminderText({ ...BASE, round: 1, leadLabel: "" })).toContain("+14802949456 is");
  });

  it("degrades to a generic subject when the flow captured neither", () => {
    expect(reminderText({ ...BASE, round: 1, leadLabel: "", leadPhone: "" })).toContain(
      "This lead is *still unclaimed*"
    );
  });

  it("omits the detail block entirely when there is none", () => {
    const text = reminderText({ ...BASE, round: 1, details: undefined });
    expect(text).not.toContain("Lead type");
    expect(text).not.toContain("\n\n\n");
  });
});

describe("reminderClaimHint", () => {
  it("names the lead when the teammate holds more than one", () => {
    expect(reminderClaimHint(2, "Daniel")).toBe(
      'You have *2 unclaimed leads*. Reply "1, Daniel" to claim this one.'
    );
  });

  it("keeps the bare digit when there is only one lead to claim", () => {
    expect(reminderClaimHint(1, "Daniel")).toBe("Reply 1 to claim it.");
    expect(reminderClaimHint(0, "Daniel")).toBe("Reply 1 to claim it.");
  });

  it("does not promise a name reply when no name was captured", () => {
    expect(reminderClaimHint(2, "")).toBe("Reply 1 to claim it.");
  });
});

describe("nextReminderRound", () => {
  it("walks the ladder then hands over", () => {
    const config = { rounds: 3, intervalMinutes: 20 };
    expect(nextReminderRound(0, config)).toBe(1);
    expect(nextReminderRound(1, config)).toBe(2);
    expect(nextReminderRound(2, config)).toBe(3);
    // Round 3 already sent: the next timeout is the owner's.
    expect(nextReminderRound(3, config)).toBeNull();
    expect(nextReminderRound(9, config)).toBeNull();
  });

  it("hands over immediately when the ladder is switched off", () => {
    expect(nextReminderRound(0, { rounds: 0, intervalMinutes: 20 })).toBeNull();
  });
});

describe("no em dashes in any reminder copy", () => {
  it("holds for every round", () => {
    for (const round of [1, 2, 3]) {
      expect(reminderText({ ...BASE, round })).not.toMatch(/—/);
    }
  });
});

describe("freshOfferEvent: a claim landing mid-reminder", () => {
  it("sees a fresh claim event the snapshot lacks", () => {
    expect(
      freshOfferEvent(
        { offered_all: ["+14807202013"], offer_deadline_ms: 1000 },
        {
          offered_all: ["+14807202013"],
          offer_deadline_ms: 1000,
          last_event: "claim",
          reply_from: "+14807202013",
          offered: "+14807202013",
          claimed_by: "+14807202013"
        }
      )
    ).toBe("claim");
  });

  it("sees a fresh unclaim event the snapshot lacks", () => {
    expect(
      freshOfferEvent(
        { offered_all: ["+14807202013"] },
        { offered_all: ["+14807202013"], last_event: "unclaim", reply_from: "+14807202013" }
      )
    ).toBe("unclaim");
  });

  it("sees a claim from a fresh claimed_by even when the event was already consumed", () => {
    expect(
      freshOfferEvent(
        { offered_all: ["+14807202013"] },
        { offered_all: ["+14807202013"], claimed_by: "+14807202013", claimed_at_ms: 1793894524817 }
      )
    ).toBe("claim");
  });

  it("sees nothing when the fresh row matches the snapshot", () => {
    const snapshot = { offered_all: ["+14807202013"], offer_deadline_ms: 1000 };
    expect(freshOfferEvent(snapshot, { ...snapshot })).toBeNull();
  });

  it("sees nothing when the fresh read failed", () => {
    expect(freshOfferEvent({ offered_all: ["+14807202013"] }, null)).toBeNull();
  });

  it("ignores a reject or timeout event: those are the ladder's own business", () => {
    expect(
      freshOfferEvent(
        { offered_all: ["+14807202013"] },
        { offered_all: ["+14807202013"], last_event: "timeout" }
      )
    ).toBeNull();
    expect(
      freshOfferEvent(
        { offered_all: ["+14807202013"] },
        { offered_all: ["+14807202013"], last_event: "reject", reply_from: "+16025245719" }
      )
    ).toBeNull();
  });

  it("ignores a claimed_by the snapshot already had (a finalized claim, not a new one)", () => {
    expect(
      freshOfferEvent(
        { offered_all: ["+14807202013"], claimed_by: "+14807202013" },
        { offered_all: ["+14807202013"], claimed_by: "+14807202013" }
      )
    ).toBeNull();
  });
});

describe("mergeFreshOfferRouting", () => {
  it("takes the fresh event fields and keeps snapshot-only bookkeeping", () => {
    const snapshot: OfferRouting = {
      offered_all: ["+14807202013", "+16025245719"],
      offer_deadline_ms: 1000,
      tried: ["+16025245719"],
      reminder_rounds: 1
    };
    mergeFreshOfferRouting(snapshot, {
      offered_all: ["+14807202013", "+16025245719"],
      offer_deadline_ms: 1000,
      last_event: "claim",
      reply_from: "+14807202013",
      offered: "+14807202013",
      claimed_by: "+14807202013",
      claimed_at_ms: 1793894524817
    });
    expect(snapshot.last_event).toBe("claim");
    expect(snapshot.claimed_by).toBe("+14807202013");
    expect(snapshot.claimed_at_ms).toBe(1793894524817);
    // Snapshot-only fields survive: the next tick finalizes from the merge.
    expect(snapshot.tried).toEqual(["+16025245719"]);
    expect(snapshot.reminder_rounds).toBe(1);
  });

  it("leaves a sweep-stamped timeout in place for a claimed_by-only dashboard claim", () => {
    // The trap the remindOrOwnerFallback call sites must repair: a dashboard
    // claim stamps claimed_by / claimed_name / claimed_at_ms and NO
    // last_event, while the escalation sweep stamped last_event "timeout"
    // onto the fresh row when it re-queued the run. The snapshot's own
    // last_event was already consumed (deleted) on the timeout resume, so
    // the merge copies the fresh "timeout" straight through and the merged
    // routing still reads "timeout" even though a claim landed. The call
    // sites must stamp the detected event onto the merged routing after the
    // merge, or the defer loses the claim and the next tick sends another
    // "still unclaimed" reminder.
    const snapshot: OfferRouting = {
      offered_all: ["+14807202013", "+16025245719"],
      offer_deadline_ms: 1000,
      tried: ["+16025245719"],
      reminder_rounds: 1
    };
    mergeFreshOfferRouting(snapshot, {
      offered_all: ["+14807202013", "+16025245719"],
      offer_deadline_ms: 1000,
      last_event: "timeout",
      claimed_by: "+14807202013",
      claimed_name: "Amy Laidlaw",
      claimed_at_ms: 1793894524817
    });
    expect(snapshot.last_event).toBe("timeout");
    expect(snapshot.claimed_by).toBe("+14807202013");
    expect(snapshot.claimed_name).toBe("Amy Laidlaw");
    // Snapshot-only fields survive, as in the webhook-claim case above.
    expect(snapshot.tried).toEqual(["+16025245719"]);
    expect(snapshot.reminder_rounds).toBe(1);
  });
});

describe("remindOrOwnerFallback: roster load precedes the pre-park re-read", () => {
  it("loads rosterNamesFor before freshRunRouting, with no await between the re-read and the park", () => {
    // The worker entry is Deno code the vitest suite cannot import, so the
    // ordering is pinned structurally: a dashboard claim landing during the
    // roster lookup must still be seen by the fresh read, and once the
    // fresh read has run, no await may sit between it and the park write
    // for a claim to slip through before the write.
    const src = readFileSync(
      join(__dirname, "..", "supabase/functions/ai-flow-worker/index.ts"),
      "utf8"
    );
    const fn = src.slice(src.indexOf("async function remindOrOwnerFallback"));
    const rosterAt = fn.indexOf("await rosterNamesFor(");
    const freshAt = fn.indexOf("freshBeforePark = await freshRunRouting(");
    expect(rosterAt).toBeGreaterThan(-1);
    expect(freshAt).toBeGreaterThan(-1);
    expect(rosterAt).toBeLessThan(freshAt);
    const afterFreshLine = fn.indexOf("\n", freshAt);
    const between = fn.slice(
      afterFreshLine,
      fn.indexOf("stampOfferPark(", afterFreshLine)
    );
    expect(between).not.toMatch(/\bawait\b/);
  });
});

describe("remindOrOwnerFallback: a detected claim survives the merge", () => {
  it("stamps the detected event onto the merged routing at both claim checks", () => {
    // The worker entry is Deno code the vitest suite cannot import, so the
    // stamp is pinned structurally. mergeFreshOfferRouting copies the fresh
    // row as-is, and a dashboard claim stamps claimed_by without last_event
    // while the fresh row still carries the sweep's "timeout": without a
    // stamp after the merge, the defer persists last_event "timeout" and
    // the next tick sends another "still unclaimed" reminder after the
    // claim. Both claim checks (entry and pre-park) must stamp the event
    // they detected before deferring. For an "unclaim" the stamp is a
    // no-op, the fresh row already carries last_event "unclaim".
    const src = readFileSync(
      join(__dirname, "..", "supabase/functions/ai-flow-worker/index.ts"),
      "utf8"
    );
    const fn = src.slice(src.indexOf("async function remindOrOwnerFallback"));
    for (const [fresh, event] of [
      ["freshAtEntry", "eventAtEntry"],
      ["freshBeforePark", "eventBeforePark"]
    ]) {
      const mergeAt = fn.indexOf(`mergeFreshOfferRouting(routing, ${fresh})`);
      expect(mergeAt).toBeGreaterThan(-1);
      const returnAt = fn.indexOf("return claimMidReminderDefer(", mergeAt);
      expect(returnAt).toBeGreaterThan(-1);
      const between = fn.slice(mergeAt, returnAt);
      expect(between).toContain(`routing.last_event = ${event};`);
    }
  });
});
