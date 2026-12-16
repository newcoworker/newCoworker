import { describe, expect, it } from "vitest";
import {
  conflictDigest,
  ownerConflictQuestion,
  contactPhonesFromEntities,
  detectConflicts,
  factValuesAgree,
  groundingSentence,
  type ConflictSource,
  type DetectedConflict,
  type DetectionDrop
} from "@/lib/knowledge-contradictions/detect";
import { extractFacts } from "@/lib/knowledge-contradictions/extract";

/**
 * The KYP fixture, built from the brief's values (tenant data lives in
 * the database, not in code): identity/memory say $100/week, the flow
 * says $200/week, and a sent email says $800/month.
 */
export const KYP_SOURCES: ConflictSource[] = [
  {
    source: "identity",
    location: "identity.md",
    text: "## Pricing\nOur management fee is $100/week. No setup fee.",
    ref: { kind: "identity" }
  },
  {
    source: "memory",
    location: "memory.md",
    text: "The owner confirmed the price is $100/week.",
    ref: { kind: "memory" }
  },
  {
    source: "flow",
    location: "flow KYP Leads, step send_sms (send_sms)",
    text: "Your management fee is $200/week, and we can start tomorrow.",
    ref: {
      kind: "flow",
      flowId: "b8cf86d6-0000-4000-8000-000000000000",
      flowName: "KYP Leads",
      stepId: "send_sms",
      field: "body"
    }
  },
  {
    source: "email_outbound",
    location: "sent email 2026-11-18",
    text: "Welcome! Your membership is $800/month, billed monthly.",
    ref: { kind: "outbound", table: "email_log", rowId: "email-row-1" }
  }
];

function source(text: string, location = "identity.md"): ConflictSource {
  return { source: "identity", location, text, ref: { kind: "identity" } };
}

describe("knowledge-contradiction detect", () => {
  it("grounds a paraphrased policy claim in the verbatim sentence that states it", () => {
    expect(
      groundingSentence(
        "full refund within 30 days",
        "We offer a full refund within 30 days of purchase. Shipping is free."
      )
    ).toBe("We offer a full refund within 30 days of purchase.");
    // The claim's words are scattered through the sentence, not a
    // verbatim phrase, and the other sentence shares nothing.
    expect(
      groundingSentence(
        "full refund within 30 days",
        "We give you your money back in full within 30 days. Shipping is free."
      )
    ).toBe("We give you your money back in full within 30 days.");
  });

  it("grounds nothing when no sentence states the claim", () => {
    expect(
      groundingSentence(
        "free returns for a year",
        "We offer a full refund within 30 days of purchase."
      )
    ).toBeUndefined();
    expect(groundingSentence("", "We offer a full refund within 30 days.")).toBeUndefined();
    expect(groundingSentence("full refund within 30 days", "")).toBeUndefined();
  });

  it("does not ground a claim in an unrelated sentence that only shares a stopword", () => {
    // Bugbot (new thread on the item 2 fix): "no refunds" shares only
    // "no" with "There is no parking.", and "free shipping" shares
    // only "free" with a cancellation sentence. A shared stopword is
    // not a shared claim, so neither sentence grounds the claim.
    expect(groundingSentence("no refunds", "There is no parking.")).toBeUndefined();
    expect(
      groundingSentence("free shipping", "Free cancellation up to 24 hours before.")
    ).toBeUndefined();
    // And the real sentences still ground: the claim's content words
    // are what match, stopwords excluded.
    expect(groundingSentence("no refunds", "No refunds, ever.")).toBe("No refunds, ever.");
    expect(groundingSentence("free shipping", "Shipping is free.")).toBe("Shipping is free.");
    // Two shared content words are not enough when the claim has five:
    // the sentence states a refund, but not the 30-day refund claimed.
    expect(
      groundingSentence("full refund within 30 days of purchase", "We offer a full refund.")
    ).toBeUndefined();
    // A later sentence that shares less than the best does not replace it.
    expect(
      groundingSentence(
        "full refund within 30 days of purchase",
        "We offer a full refund within 30 days of purchase. We offer a full refund."
      )
    ).toBe("We offer a full refund within 30 days of purchase.");
  });

  it("grounds a negated claim in the sentence with the same polarity, not the opposite one", () => {
    // lupe and Bugbot (new threads on the stopword fix): negation
    // words carry claim content, so "no refunds" must not ground in a
    // sentence that offers refunds. The opposite-polarity sentence
    // shares only "refunds", below the two-word minimum, while the
    // matching sentence shares both "no" and "refunds".
    expect(
      groundingSentence("no refunds", "Refunds are processed in 5 days. No refunds on sale items.")
    ).toBe("No refunds on sale items.");
    expect(
      groundingSentence("no refunds", "We offer refunds. No refunds on sale items.")
    ).toBe("No refunds on sale items.");
  });

  it("grounds a negated claim in a sentence phrased with a different negation word", () => {
    // Bugbot (new thread on the polarity fix): negation words now count
    // as content, so "no refunds" no longer grounds in "We do not
    // offer refunds." Different negation words are one shared negation,
    // but polarity still has to match: the claim must not ground in a
    // sentence that offers refunds, or a positive claim in a negated one.
    expect(groundingSentence("no refunds", "We do not offer refunds.")).toBe(
      "We do not offer refunds."
    );
    expect(groundingSentence("no refunds", "We don't offer refunds.")).toBe(
      "We don't offer refunds."
    );
    // A curly apostrophe from iOS or macOS typing is the same contraction
    // (lupe, new thread on the negation fix): the claim still grounds.
    expect(groundingSentence("no refunds", "We don’t offer refunds.")).toBe(
      "We don’t offer refunds."
    );
    // A "non-" claim grounds in the same spelling, negation included.
    expect(groundingSentence("nonrefundable", "All sales are nonrefundable.")).toBe(
      "All sales are nonrefundable."
    );
    expect(groundingSentence("no refunds", "We offer refunds.")).toBeUndefined();
    expect(groundingSentence("free returns", "No free returns.")).toBeUndefined();
    // The earlier stopword case still holds: a shared negation alone is
    // not a shared claim.
    expect(groundingSentence("no refunds", "There is no parking.")).toBeUndefined();
  });

  it("does not let a negation about something else block a positive claim", () => {
    // Bugbot (new thread on the polarity fix): the polarity check
    // rejected any sentence carrying a negation anywhere, so a
    // positive claim no longer grounded in "Full refund within 30
    // days, no questions asked." The negation has to negate the claim
    // itself: same clause, about a word of the claim. The mirror case
    // holds too: a negated claim does not ground in a sentence whose
    // "no" belongs to another clause.
    expect(
      groundingSentence(
        "full refund within 30 days",
        "Full refund within 30 days, no questions asked."
      )
    ).toBe("Full refund within 30 days, no questions asked.");
    expect(groundingSentence("free returns", "Free returns and no refunds.")).toBe(
      "Free returns and no refunds."
    );
    expect(
      groundingSentence("no refunds", "We offer refunds, no questions asked.")
    ).toBeUndefined();
    expect(groundingSentence("no refunds", "Refunds are not available.")).toBe(
      "Refunds are not available."
    );
    // And the guard still fires when the negation does negate the claim.
    expect(groundingSentence("free returns", "No free returns.")).toBeUndefined();
    expect(groundingSentence("no refunds", "We offer refunds.")).toBeUndefined();
  });

  it("does not split a negation off from the words it governs", () => {
    // Bugbot (new thread on the clause-scoped polarity fix): splitting
    // on "or" cut "No refunds or exchanges." in two, so the
    // "exchanges" clause looked positive, and "For refunds, we have
    // none." put the negation and the claim word in different clauses.
    // A negation scopes forward across "or", and an anaphoric "none"
    // refers back to a claim word in an earlier clause.
    expect(groundingSentence("exchanges", "No refunds or exchanges.")).toBeUndefined();
    expect(groundingSentence("no refunds", "No refunds or exchanges.")).toBe(
      "No refunds or exchanges."
    );
    expect(groundingSentence("no refunds", "For refunds, we have none.")).toBe(
      "For refunds, we have none."
    );
    expect(groundingSentence("refunds", "For refunds, we have none.")).toBeUndefined();
    // The earlier clause cases still hold.
    expect(
      groundingSentence(
        "full refund within 30 days",
        "Full refund within 30 days, no questions asked."
      )
    ).toBe("Full refund within 30 days, no questions asked.");
    expect(groundingSentence("free returns", "Free returns and no refunds.")).toBe(
      "Free returns and no refunds."
    );
  });

  it("finds the KYP pricing conflict as one row with two value clusters", () => {
    const conflicts = detectConflicts(KYP_SOURCES);
    expect(conflicts).toHaveLength(1);
    const conflict = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
    expect(conflict.factKey).toBe("price");
    expect(conflict.kind).toBe("price");
    expect(conflict.values).toHaveLength(2);

    const low = conflict.values[0] as NonNullable<(typeof conflict.values)[number]>;
    expect(low.displayValue).toBe("$100/week");
    expect(low.locations.map((loc) => loc.source)).toEqual(["identity", "memory"]);

    const high = conflict.values[1] as NonNullable<(typeof conflict.values)[number]>;
    expect(high.displayValue).toBe("$200/week");
    expect(high.displayValues).toEqual(["$200/week", "$800/month"]);
    expect(high.locations.map((loc) => loc.source)).toEqual(["flow", "email_outbound"]);
  });

  it("asks the owner the question in the brief's words", () => {
    const conflicts = detectConflicts(KYP_SOURCES);
    expect(conflictDigest([conflicts[0] as NonNullable<(typeof conflicts)[number]>])).toContain(
      "Your AI has price as $100/week in one place and $200/week in another. Which is right?"
    );
  });

  it("reads $1,000 and $2,000 as full amounts, not a fake $1 vs $2 conflict", () => {
    const conflicts = detectConflicts([
      source("Membership is $1,000/month."),
      source("Membership is $2,000/month.", "flow")
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.values.map((v) => v.displayValue)).toEqual(["$1,000/month", "$2,000/month"]);
  });

  it("does not flag unrelated bare amounts as a conflict (v1)", () => {
    const conflicts = detectConflicts([
      source("Setup fee is $500."),
      source("Deposit is $200.", "flow")
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it("does not flag weekday hours against Saturday hours", () => {
    const conflicts = detectConflicts([
      source("Open 9am-5pm weekdays."),
      source("Open 10am-2pm Saturday.", "soul.md")
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it("does not raise a false weekday conflict when one sentence states weekday and Saturday hours", () => {
    // Round 14 (spYl): the Saturday range in the first sentence was
    // keyed hours:weekday, so it conflicted with the weekday hours
    // in the second source. Each range keys to its own day, so the
    // weekday hours agree and the Saturday hours are stated once.
    const conflicts = detectConflicts([
      source("We are open 9am-5pm weekdays and 10am-2pm Saturdays."),
      source("Weekday hours are 9am-5pm.", "soul.md")
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it("does not raise a false Saturday conflict for a day-less range before a Saturday range", () => {
    // Round 15 (item 2): "Open 9am-5pm, Saturdays 10am-2pm." keyed
    // both ranges hours:saturday, so one sentence raised a Saturday
    // conflict against itself. The day-less range stays on the bare
    // hours key, so the sentence states two different facts and no
    // conflict.
    const conflicts = detectConflicts([source("Open 9am-5pm, Saturdays 10am-2pm.")]);
    expect(conflicts).toHaveLength(0);
  });

  it("still flags hours that share a day qualifier", () => {
    const weekday = detectConflicts([
      source("Open 9am-5pm weekdays."),
      source("Open 8am-6pm weekdays.", "soul.md")
    ]);
    expect(weekday).toHaveLength(1);
    expect(weekday[0]?.factKey).toBe("hours:weekday");
    const saturday = detectConflicts([
      source("Saturday hours are 10am-2pm."),
      source("Saturday hours are 9am-3pm.", "soul.md")
    ]);
    expect(saturday).toHaveLength(1);
    expect(saturday[0]?.factKey).toBe("hours:saturday");
  });

  it("does not raise a false conflict for general hours against a multi-day key", () => {
    // Round 16 (item 4): a multi-day range used to fall to bare
    // "hours", so it false-conflicted with general hours. Each
    // multi-day key is its own fact, so general hours never conflict
    // with it, while the same multi-day key with different values
    // still conflicts.
    for (const multiDay of [
      "Sat and Sun 10am-2pm.",
      "Monday and Tuesday 10am-2pm.",
      "Monday through Saturday 10am-2pm.",
      "Tuesday-Thursday 10am-2pm."
    ]) {
      expect(detectConflicts([source("Open 9am-5pm."), source(multiDay, "soul.md")])).toHaveLength(
        0
      );
    }
    const weekend = detectConflicts([
      source("Sat and Sun 10am-2pm."),
      source("Sat and Sun 11am-3pm.", "soul.md")
    ]);
    expect(weekend).toHaveLength(1);
    expect(weekend[0]?.factKey).toBe("hours:weekend");
    const pair = detectConflicts([
      source("Monday and Tuesday 10am-2pm."),
      source("Monday and Tuesday 11am-3pm.", "soul.md")
    ]);
    expect(pair).toHaveLength(1);
    expect(pair[0]?.factKey).toBe("hours:monday+tuesday");
    const span = detectConflicts([
      source("Monday through Saturday 9am-5pm."),
      source("Monday through Saturday 10am-2pm.", "soul.md")
    ]);
    expect(span).toHaveLength(1);
    expect(span[0]?.factKey).toBe("hours:monday+tuesday+wednesday+thursday+friday+saturday");
  });

  it("does not false-conflict a two-day set with an expanded day range", () => {
    // Round 17 (item 1): "Monday through Saturday" used to key
    // monday+saturday, so it false-conflicted with a Monday-and-
    // Saturday sentence. The range now expands to every day in it,
    // so the two keys differ and there is no conflict.
    expect(
      detectConflicts([
        source("Monday and Saturday 9am-5pm."),
        source("Monday through Saturday 10am-2pm.", "soul.md")
      ])
    ).toHaveLength(0);
    // Detection groups by exact key, so a single day inside a range
    // is not flagged either: Wednesday vs Tue-Thu is a missed
    // conflict under the existing overlap semantics, but at minimum
    // the range must not collide with an unrelated two-day set.
    expect(
      detectConflicts([
        source("Wednesday 9am-5pm."),
        source("Tuesday through Thursday 10am-2pm.", "soul.md")
      ])
    ).toHaveLength(0);
  });

  it("emits no conflict for an ambiguous range", () => {
    // Round 17 (item 3): an ambiguous range gets a key no confirm
    // can resolve, so detection skips it and no conflict is raised,
    // even when both sides state the same ambiguous shape with
    // different hours.
    expect(
      detectConflicts([
        source("Weekdays, 9am-5pm, Saturday."),
        source("Weekdays, 10am-2pm, Saturday.", "soul.md")
      ])
    ).toHaveLength(0);
    expect(
      detectConflicts([
        source("Open Monday, 9am-5pm, Sat."),
        source("Open Monday, 10am-2pm, Sat.", "soul.md")
      ])
    ).toHaveLength(0);
  });

  it("does not flag a range against an amount inside it (KYP $25-$30/day vs $30/day)", () => {
    const conflicts = detectConflicts([
      source("Ad spend runs $25-$30/day."),
      source("Ad spend is $30/day.", "memory.md")
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it("still flags a range against an amount outside it", () => {
    const conflicts = detectConflicts([
      source("Ad spend runs $25-$30/day."),
      source("Ad spend is $40/day.", "memory.md")
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.factKey).toBe("price:daily");
  });
  it("treats $200/week and $800/month as agreement, not a conflict", () => {
    const conflicts = detectConflicts([
      source("The rate is $200/week."),
      source("Billed at $800/month.", "flow")
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it("still flags $100/week against $800/month", () => {
    const conflicts = detectConflicts([
      source("Our rate is $100/week."),
      source("Our rate is $800/month.", "flow")
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.factKey).toBe("price");
  });

  it("does not flag a weekly fee next to daily ad spend (KYP regression)", () => {
    // KYP's live identity: a $100/week management fee and $25-$30/day ad
    // spend. The daily figure is a different fact, not a second price.
    const conflicts = detectConflicts([
      source("Management fee is $100/week. Ad spend runs $30/day."),
      source("Ad spend is $30/day.", "memory.md")
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it("keeps the weekly conflict when daily ad spend sits alongside it", () => {
    const conflicts = detectConflicts([
      source("Management fee is $100/week. Ad spend runs $30/day."),
      source("Management fee is $200/week.", "flow")
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.factKey).toBe("price");
    expect(conflicts[0]?.values.map((v) => v.displayValue)).toEqual(["$100/week", "$200/week"]);
  });

  it("flags two disagreeing daily rates against each other", () => {
    const conflicts = detectConflicts([
      source("Ad spend runs $30/day."),
      source("Ad spend is capped at $50/day.", "memory.md")
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.factKey).toBe("price:daily");
    expect(conflicts[0]?.factLabel).toBe("daily price");
  });

  it("finds no conflict when every source agrees", () => {
    const conflicts = detectConflicts([
      source("Our rate is $100/week."),
      source("The price is $100/week.", "memory.md")
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it("finds no conflict for a fact stated once", () => {
    expect(detectConflicts([source("Our rate is $100/week.")])).toHaveLength(0);
  });

  it("detects conflicting hours, phones, and addresses", () => {
    const conflicts = detectConflicts([
      source("Open 9am-5pm."),
      source("Open 8am-6pm.", "soul.md"),
      source("Call (480) 555-1234."),
      source("Call us at (480) 555-9999.", "soul.md"),
      source("Visit 123 Main Street."),
      source("Visit 456 Oak Avenue.", "soul.md")
    ]);
    expect(conflicts.map((c) => c.factKey).sort()).toEqual(["address", "hours", "phone"]);
  });

  it("does not flag the same address with different casing", () => {
    const conflicts = detectConflicts([
      source("Visit 123 Main Street."),
      source("Visit 123 MAIN STREET.", "soul.md")
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it("sorts conflicts by fact key", () => {
    const conflicts = detectConflicts([
      source("Open 9am-5pm. Call (480) 555-1234. Our rate is $100/week."),
      source("Open 8am-6pm. Call us at (480) 555-9999. Our rate is $200/week.", "soul.md")
    ]);
    expect(conflicts.map((c) => c.factKey)).toEqual(["hours", "phone", "price"]);
  });

  it("never merges facts of different kinds into one conflict", () => {
    // clusterFacts is internal now: the kind separation it enforced
    // is pinned through detectConflicts, which keys facts by kind, so
    // a price and hours never land in one conflict.
    const conflicts = detectConflicts([
      source("Rate $100/week. Open 9am-5pm."),
      source("Rate $200/week. Open 8am-6pm.", "soul.md")
    ]);
    expect(conflicts.map((c) => c.factKey)).toEqual(["hours", "price"]);
    expect(conflicts.find((c) => c.factKey === "price")?.values).toHaveLength(2);
    expect(conflicts.find((c) => c.factKey === "hours")?.values).toHaveLength(2);
  });

  it("flags $100/week against $109/week as a conflict", () => {
    const conflicts = detectConflicts([
      source("Our rate is $100/week."),
      source("Our rate is $109/week.", "soul.md")
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.values.map((v) => v.displayValue)).toEqual(["$100/week", "$109/week"]);
  });

  it("flags $99/week against $109/week and $1,000/month against $1,090/month", () => {
    const weekly = detectConflicts([
      source("Our rate is $99/week."),
      source("Our rate is $109/week.", "soul.md")
    ]);
    expect(weekly).toHaveLength(1);
    const monthly = detectConflicts([
      source("Membership is $1,000/month."),
      source("Membership is $1,090/month.", "soul.md")
    ]);
    expect(monthly).toHaveLength(1);
    expect(monthly[0]?.values.map((v) => v.displayValue)).toEqual([
      "$1,000/month",
      "$1,090/month"
    ]);
  });

  it("clusters nearby prices as separate values under exact agreement", () => {
    // clusterFacts is internal now: the same clustering is pinned
    // through detectConflicts, which groups one conflict's values.
    const conflicts = detectConflicts([
      source("Rate $100/week."),
      source("Rate $109/week.", "soul.md"),
      source("Rate $118/week.", "memory.md")
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.values.map((v) => v.displayValues)).toEqual([
      ["$100/week"],
      ["$109/week"],
      ["$118/week"]
    ]);
  });

  it("does not flag an excepted or closed day as a conflict with that day's own hours", () => {
    // Round 18 (item 1): "Open 9am-5pm except Sundays" is plain
    // hours, not Sunday hours, so it never conflicts with a second
    // source stating Sunday hours. The same holds for the closed
    // and "except on" forms, with or without a comma.
    for (const [first, second] of [
      ["Open 9am-5pm except Sundays.", "Sundays 10am-2pm."],
      ["Open 9am-5pm (closed Sundays).", "Sundays 10am-2pm."],
      ["Open 9am-5pm but closed Sundays.", "Sundays 10am-2pm."],
      ["We are open 9am-5pm except on Saturdays.", "Saturday 10am-2pm."],
      ["Open 9am-5pm, closed Sundays.", "Sundays 10am-2pm."],
      ["Open 9am-5pm, except Sundays.", "Sundays 10am-2pm."]
    ] as Array<[string, string]>) {
      expect(detectConflicts([source(first), source(second, "memory.md")])).toHaveLength(0);
    }
    // The exception's own hours still conflict when they disagree:
    // "except Sundays 10am-2pm" states Sunday hours.
    const own = detectConflicts([
      source("Open 7am-7pm, except Sundays 10am-2pm."),
      source("Sundays 11am-3pm.", "memory.md")
    ]);
    expect(own.map((c) => c.factKey)).toEqual(["hours:sunday"]);
  });

  it("drops a price list and lead phones that are not the business line", () => {
    const hqPrices = detectConflicts([
      source(
        "Jane's plan is $279/month. Bob's plan is $109/month. Sam's plan is $99/month. Also $100/month, $999/month, $20/month and $500/week."
      )
    ]);
    expect(hqPrices).toHaveLength(0);

    const hqPhones = detectConflicts([
      source("The office line is (480) 555-0100."),
      source("Owner cell (480) 555-0199.", "soul.md"),
      source("Lead (480) 555-0102. Lead (480) 555-0103.", "memory.md")
    ]);
    expect(hqPhones).toHaveLength(0);

    const session: ConflictSource[] = [
      {
        source: "flow",
        location: "flow packs, step send_sms",
        text: "$39.90 each / $59.85 each / $79.90 each / $119.85 each",
        subject: "self",
        ref: {
          kind: "flow",
          flowId: "flow-1",
          flowName: "Packs",
          stepId: "send_sms",
          field: "body"
        }
      },
      {
        source: "memory_fact",
        location: "partner doc",
        text: "Partner rate is $100 per session.",
        subject: "partner-org",
        ref: {
          kind: "memory_fact",
          factId: "fact-1",
          predicate: "session_price",
          subjectEntityId: "partner-org"
        }
      }
    ];
    expect(detectConflicts(session)).toHaveLength(0);

    const contactPhones = Array.from({ length: 30 }, (_, index) => `480555${String(1000 + index)}`);
    const baPhones = detectConflicts(
      [
        source("Call (480) 555-0000."),
        source(contactPhones.map((phone) => `Phone: ${phone}`).join("\n"), "memory.md")
      ],
      { phones: contactPhones }
    );
    expect(baPhones).toHaveLength(0);

    const hours: ConflictSource[] = [
      {
        source: "memory",
        location: "memory.md",
        text: "Open 9am-6pm.",
        subject: "self",
        ref: { kind: "memory" }
      },
      {
        source: "memory_fact",
        location: "partner org doc",
        text: "Open 7am-7pm.",
        subject: "partner-org",
        ref: {
          kind: "memory_fact",
          factId: "fact-hours",
          predicate: "hours",
          subjectEntityId: "partner-org"
        }
      }
    ];
    expect(detectConflicts(hours)).toHaveLength(0);
  });

  it("flags the same management fee in two owner sources and ignores ad-spend tiers", () => {
    const conflicts = detectConflicts([
      source("Management fee is $100/week. Ad-spend tiers $1,500, $2,500 and $5,000/month."),
      source("Management fee is $200/week.", "flow")
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.values).toHaveLength(2);
    const shown = conflicts[0]?.values.map((value) => value.displayValue) ?? [];
    expect(shown).toEqual(["$100/week", "$200/week"]);
    expect(shown.join(" ")).not.toContain("1,500");
    expect(shown.join(" ")).not.toContain("5,000");
  });

  it("keeps the product name when a clause follows the amount", () => {
    const conflicts = detectConflicts([
      source("Management fee is $100/week and we can start tomorrow."),
      source("Management fee is $200/week.", "flow")
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.values.map((value) => value.displayValue)).toEqual(["$100/week", "$200/week"]);
  });

  it("does not take the next line as the price label", () => {
    const facts = extractFacts({
      source: "identity",
      location: "identity.md",
      ref: { kind: "identity" },
      text: "Management fee: $100/week\nCall us at (480) 555-0100."
    });
    expect(facts.find((fact) => fact.kind === "price")?.label).toBe("management fee");
    const conflicts = detectConflicts([
      source("Management fee: $100/week\nCall us at (480) 555-0100."),
      source("Management fee: $200/week\nVisit the office.", "soul.md")
    ]);
    expect(conflicts).toHaveLength(1);
  });

  it("labels a price from the words right after the amount", () => {
    const conflicts = detectConflicts([
      source("$100/week management fee."),
      source("$200/week management fee.", "flow")
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.values.map((value) => value.displayValue)).toEqual(["$100/week", "$200/week"]);
  });

  it("conflicts a businesses.phone line with a call-us number, and masks three prices", () => {
    const phone = detectConflicts(
      [
        source("Call us at (480) 555-0199.", "soul.md")
      ],
      { businessPhone: "+1 (480) 555-0100" }
    );
    expect(phone).toHaveLength(1);
    const column = phone[0]?.values.find((value) =>
      value.locations.some((location) => location.location === "businesses.phone")
    );
    expect(column?.locations[0]?.ref).toEqual({ kind: "business_phone" });
    expect(column?.locations[0]?.excerpt).toBe("+1 (480) 555-0100");
    expect(conflictDigest([phone[0] as NonNullable<(typeof phone)[number]>])).toContain("***-***-");

    const prices = detectConflicts([
      source("Plan is $100/week."),
      source("Plan is $200/week.", "soul.md"),
      source("Plan is $300/week.", "memory.md")
    ]);
    expect(prices).toHaveLength(1);
    expect(conflictDigest([prices[0] as NonNullable<(typeof prices)[number]>])).toContain(
      "Your AI has price as $100/week, $200/week or $300/week. Which is right?"
    );
  });

  it("keeps the high end of a per-session range in its own unit", () => {
    const facts = extractFacts({
      source: "identity",
      location: "identity.md",
      ref: { kind: "identity" },
      text: "A visit is $10-$20 each."
    });
    const price = facts.find((fact) => fact.kind === "price");
    expect(price?.unit).toBe("each");
    expect(price?.rangeHigh).toBe(20);
  });

  it("uses a nearby heading when the amount has no product words beside it", () => {
    const facts = extractFacts({
      source: "identity",
      location: "identity.md",
      ref: { kind: "identity" },
      text: `## Weekly rate\n${"the ".repeat(30)}$100/week`
    });
    expect(facts.find((fact) => fact.kind === "price")?.label).toBe("weekly rate");
  });

  it("ignores a heading more than 200 characters before the amount", () => {
    const facts = extractFacts({
      source: "identity",
      location: "identity.md",
      ref: { kind: "identity" },
      text: `## Weekly rate\n${"the ".repeat(80)}$100/week`
    });
    expect(facts.find((fact) => fact.kind === "price")?.label ?? null).toBeNull();
  });

  it("shares the first amount's label across a short comma list", () => {
    const facts = extractFacts({
      source: "identity",
      location: "identity.md",
      ref: { kind: "identity" },
      text: "Management fee $100/week, $200/week"
    }).filter((fact) => fact.kind === "price");
    expect(facts.map((fact) => fact.label)).toEqual(["management fee", "management fee"]);
  });

  it("keeps a comma list on the product name when a heading is above it", () => {
    const facts = extractFacts({
      source: "identity",
      location: "identity.md",
      ref: { kind: "identity" },
      text: "## Pricing\nManagement fee $100/week, $200/week"
    }).filter((fact) => fact.kind === "price");
    expect(facts.map((fact) => fact.label)).toEqual(["management fee", "management fee"]);
    const conflicts = detectConflicts([
      source("## Pricing\nManagement fee $100/week, $200/week."),
      source(`## Pricing\n${"the ".repeat(5)}$300/week`, "soul.md")
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it("does not carry a product name across a sentence or a long gap", () => {
    const sentence = extractFacts({
      source: "identity",
      location: "identity.md",
      ref: { kind: "identity" },
      text: "Management fee $100/week. $200/week"
    }).filter((fact) => fact.kind === "price");
    expect(sentence[0]?.label).toBe("management fee");
    expect(sentence[1]?.label ?? null).toBeNull();
    const far = extractFacts({
      source: "identity",
      location: "identity.md",
      ref: { kind: "identity" },
      text: `Management fee $100/week,${" ".repeat(50)}$200/week`
    }).filter((fact) => fact.kind === "price");
    expect(far[1]?.label ?? null).toBeNull();
  });

  it("matches the identity phone to the business line", () => {
    const conflicts = detectConflicts(
      [
        source("The line is (480) 555-0100."),
        source("Call us at (480) 555-0199.", "soul.md")
      ],
      { businessPhone: "+14805550100" }
    );
    expect(conflicts).toHaveLength(1);
  });

  it("does not compare phones when the business line is unknown and identity states two", () => {
    const conflicts = detectConflicts([
      source("Reach (480) 555-0100 or (480) 555-0199."),
      source("Call us at (520) 555-0133.", "soul.md")
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it("drops a group with more than three rival values", () => {
    const conflicts = detectConflicts([
      source("Plan is $100/week."),
      source("Plan is $200/week.", "soul.md"),
      source("Plan is $300/week.", "memory.md"),
      source("Plan is $400/week.", "flow")
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it("keeps a single identity phone that is not the stored business line", () => {
    const conflicts = detectConflicts(
      [
        source("The line is (480) 555-0100. The fax is (520) 555-0133."),
        source("Call us at (480) 555-0199.", "soul.md")
      ],
      { businessPhone: "+15205550199" }
    );
    expect(conflicts).toHaveLength(1);
  });

  it("drops a phone group once it has more than three numbers", () => {
    const conflicts = detectConflicts(
      [
        source("The line is (480) 555-0100."),
        source("Call us at (480) 555-0199.", "soul.md"),
        source("Call us at (520) 555-0133.", "memory.md"),
        source("Call us at (602) 555-0144.", "flow")
      ],
      { businessPhone: "44480555010099" }
    );
    expect(conflicts).toHaveLength(0);
  });

  it("does not conflict two hour ranges written in one place", () => {
    expect(detectConflicts([source("Open 9am-5pm. Open 8am-6pm.")])).toHaveLength(0);
  });

  it("drops a street that belongs to a known contact", () => {
    expect(
      detectConflicts(
        [
          source("Visit 100 Main Street today."),
          source("Visit 200 Oak Avenue today.", "soul.md")
        ],
        { addresses: ["100 Main Street", ""] }
      )
    ).toHaveLength(0);
  });

  it("ignores a number or a street written next to a lead label", () => {
    expect(
      detectConflicts([
        source("Call us at (480) 555-0100."),
        source("Phone: (480) 555-0199", "flow")
      ])
    ).toHaveLength(0);
    expect(
      detectConflicts([
        source("Visit 100 Main Street today."),
        source("Lead: 200 Oak Avenue today.", "flow")
      ])
    ).toHaveLength(0);
  });

  it("masks a short phone and an empty value list without inventing digits", () => {
    const base = {
      factKey: "phone",
      factLabel: "phone number",
      kind: "phone" as const,
      values: [] as DetectedConflict["values"]
    };
    expect(conflictDigest([{ ...base, values: [] }])).toContain("phone number");
    expect(
      conflictDigest([
        {
          ...base,
          values: [
            {
              displayValue: "12",
              displayValues: ["12"],
              normalized: "12",
              locations: []
            }
          ]
        }
      ])
    ).toContain("12");
    expect(conflictDigest([])).toContain("0 facts");
  });
});

describe("factValuesAgree stopword and number edges", () => {
  const policy = (normalized: string) => ({ kind: "policy" as const, normalized });

  it("treats a stopword phrase as the same claim when it sits inside a longer one", () => {
    expect(factValuesAgree(policy("the"), policy("see the cat"))).toBe(true); // pragma: allowlist secret
  });

  it("disagrees when the numbers differ and the other words do not match", () => {
    expect(factValuesAgree(policy("save 10 dollars"), policy("save 20 pesos"))).toBe(false);
  });

  it("disagrees when the number is the same but the term is not", () => {
    expect(factValuesAgree(policy("within 10 days"), policy("within 10 weeks"))).toBe(false);
  });
});

describe("factValuesAgree: policy claims agree only on a word boundary", () => {
  const policy = (normalized: string) => ({ kind: "policy" as const, normalized });

  it("disagrees on numeric prefixes: save $10 is not save $100", () => {
    // Bugbot thread PRRT_kwDOOKLE_c69w6X2: raw substring agreement let
    // "save $10" agree with "save $100", because the shorter claim
    // sits inside the longer one. A numeric prefix is a different
    // amount, not a vaguer spelling of it.
    expect(factValuesAgree(policy("save $10"), policy("save $100"))).toBe(false);
    expect(factValuesAgree(policy("save $100"), policy("save $10"))).toBe(false);
  });

  it("disagrees on numeric prefixes: within 1 is not within 14 days", () => {
    expect(factValuesAgree(policy("within 1"), policy("within 14 days"))).toBe(false);
    expect(factValuesAgree(policy("within 14 days"), policy("within 1"))).toBe(false);
  });

  it("still agrees when a vague claim is a word-boundary substring of a specific one", () => {
    expect(factValuesAgree(policy("full refund"), policy("full refund within 30 days"))).toBe(
      true
    );
    expect(factValuesAgree(policy("full refund within 30 days"), policy("full refund"))).toBe(
      true
    );
  });

  it("still disagrees on polarity: refunds beside no refunds", () => {
    expect(factValuesAgree(policy("refunds"), policy("no refunds"))).toBe(false);
    expect(factValuesAgree(policy("no refunds"), policy("refunds"))).toBe(false);
  });
});

function phoneLast4s(conflicts: DetectedConflict[]): string[] {
  const phone = conflicts.filter((conflict) => conflict.kind === "phone");
  expect(phone).toHaveLength(1);
  return (phone[0]?.values ?? [])
    .map((value) => value.displayValue.replace(/\D/g, "").slice(-4))
    .sort();
}

describe("missed business-phone conflicts", () => {
  it("flags BA: identity lists the personal line, the business line matches the column", () => {
    const conflicts = detectConflicts(
      [
        source("Business phone: (480) 555-2372."),
        source(
          "Brett's personal line: (480) 555-2372.\nThe business line is (480) 555-9005.",
          "memory.md"
        )
      ],
      { businessPhone: "+14805559005", phones: ["+14805552372", "+14805559005"] }
    );
    expect(phoneLast4s(conflicts)).toEqual(["2372", "9005"]);
  });

  it("uses one labeled identity phone when the column is empty, and none when identity labels two", () => {
    const one = detectConflicts([
      source("Business phone: (480) 555-6365."),
      source("Call us at (480) 555-3760.", "soul.md")
    ]);
    expect(phoneLast4s(one)).toEqual(["3760", "6365"]);
    expect(
      detectConflicts([
        source("Business phone: (480) 555-6365. Business phone: (480) 555-3760."),
        source("Call us at (480) 555-1111.", "soul.md")
      ])
    ).toHaveLength(0);
  });

  it("flags KIN: identity disagrees with businesses.phone and a website phone fact", () => {
    const conflicts = detectConflicts(
      [
        source("Business phone: (480) 555-6365."),
        {
          source: "memory_fact",
          location: "memory fact business_phone",
          text: "(480) 555-3760",
          subject: "self",
          ref: {
            kind: "memory_fact",
            factId: "kin-phone",
            predicate: "business_phone",
            subjectEntityId: "kin"
          }
        }
      ],
      { businessPhone: "+14805553760" }
    );
    expect(phoneLast4s(conflicts)).toEqual(["3760", "6365"]);
  });

  it("flags KYP: the stored line will not work and a note replaces it", () => {
    const conflicts = detectConflicts(
      [
        source("Business phone: (480) 555-8192."),
        source(
          "(480) 555-8192 will NOT work in Hong Kong.\nUse (480) 555-0607 (replacing (480) 555-8192).",
          "memory.md"
        )
      ],
      { businessPhone: "+14805558192" }
    );
    expect(phoneLast4s(conflicts)).toEqual(["0607", "8192"]);
  });

  it("does not flag a person's contact number that replaces their own line", () => {
    const conflicts = detectConflicts(
      [
        source("Business phone: (480) 555-8192."),
        {
          source: "memory",
          location: "memory.md",
          text: "James's contact number is +852 9123 0607 (replacing +1 (480) 555-8192).",
          ref: { kind: "memory" }
        }
      ],
      { businessPhone: "+14805558192" }
    );
    expect(conflicts.filter((conflict) => conflict.kind === "phone")).toHaveLength(0);
  });

  it("flags an unnamed number that replaces the business line", () => {
    const conflicts = detectConflicts(
      [
        source("Business phone: (480) 555-8192."),
        {
          source: "memory",
          location: "memory.md",
          text: "The contact number is +852 9123 0607 (replacing +1 (480) 555-8192).",
          ref: { kind: "memory" }
        }
      ],
      { businessPhone: "+14805558192" }
    );
    const phones = conflicts.filter((conflict) => conflict.kind === "phone");
    expect(phones).toHaveLength(1);
    expect(phoneLast4s(conflicts)).toEqual(["0607", "8192"]);
    const digest = conflictDigest([phones[0] as DetectedConflict]);
    expect(digest).toContain("***-***-0607");
    expect(digest).toContain("***-***-8192");
    expect(digest).not.toContain("852");
    expect(digest).not.toContain("9123");
    const heading = ownerConflictQuestion(phones[0] as DetectedConflict);
    expect(heading).toContain("+852 9123 0607");
    expect(heading).toContain("(480) 555-8192");
    expect(heading).not.toContain("***");
  });

  it("flags AURA: a website business-phone fact disagrees with identity and the column", () => {
    const conflicts = detectConflicts(
      [
        source("Business phone: (480) 555-9038."),
        {
          source: "memory_fact",
          location: "memory fact business_phone",
          text: "(480) 555-5926",
          subject: "self",
          ref: {
            kind: "memory_fact",
            factId: "aura-phone",
            predicate: "business_phone",
            subjectEntityId: "aura"
          }
        }
      ],
      { businessPhone: "+14805559038" }
    );
    expect(phoneLast4s(conflicts)).toEqual(["5926", "9038"]);
  });

  it("flags AURA: memory fact phone on the business organization, not a vendor phone", () => {
    const entities = [
      {
        kind: "organization",
        source: "business_profile",
        canonical_name: "Other Legal Name",
        phones: ["+14805555926"],
        customer_e164: null
      },
      {
        kind: "organization",
        source: "website",
        canonical_name: "AURA Studio",
        phones: ["+14805555927"],
        customer_e164: null
      },
      {
        kind: "organization",
        source: "website",
        canonical_name: "Vendor Supply",
        phones: ["+14805551111"],
        customer_e164: "+14805552222"
      },
      {
        kind: "organization",
        source: "customer",
        canonical_name: "A Customer Org",
        phones: ["+14805553333"],
        customer_e164: null
      },
      {
        kind: "person",
        source: "customer",
        canonical_name: "Pat",
        phones: ["+14805554444"],
        customer_e164: "+14805555555"
      },
      {
        kind: "organization",
        canonical_name: null,
        phones: undefined,
        customer_e164: "+14805556666"
      },
      {
        kind: "organization",
        canonical_name: "Pop Up",
        phones: ["+14805559999"]
      },
      {
        kind: "organization",
        source: "note",
        canonical_name: null,
        phones: ["+14805559991"]
      },
      {
        kind: "organization",
        source: "website",
        canonical_name: "AURA Studio",
        phones: ["+14805557777"],
        customer_e164: "+14805557770"
      },
      {
        kind: "organization",
        source: "business_profile",
        canonical_name: "AURA Studio",
        phones: ["+14805558888"],
        customer_e164: "+14805558880"
      }
    ];
    const phones = contactPhonesFromEntities(entities, "AURA Studio");
    // A differently named profile organization is another brand, not the business.
    expect(phones).toContain("+14805555926");
    expect(phones).not.toContain("+14805555927");
    expect(phones).toEqual(
      expect.arrayContaining([
        "+14805551111",
        "+14805552222",
        "+14805553333",
        "+14805554444",
        "+14805555555",
        "+14805556666",
        "+14805557777",
        "+14805557770",
        "+14805558888",
        "+14805558880",
        "+14805559999",
        "+14805559991"
      ])
    );
    // An empty business name does not treat a same-named organization as the business.
    // The profile row is still the business.
    const unnamed = contactPhonesFromEntities(entities, "  ");
    expect(unnamed).toContain("+14805555927");
    expect(unnamed).not.toContain("+14805555926");
    expect(unnamed).toContain("+14805558888");

    const conflicts = detectConflicts(
      [
        source("Business phone: (480) 555-9038."),
        {
          source: "memory_fact",
          location: "memory fact phone",
          text: "(480) 555-5926",
          subject: "self",
          ref: {
            kind: "memory_fact",
            factId: "aura-phone",
            predicate: "phone",
            subjectEntityId: "aura"
          }
        },
        source("Call us at (480) 555-1111.", "soul.md"),
        source("Call us at (480) 555-2222.", "memory.md"),
        source("Call us at (480) 555-3333.", "soul.md"),
        source("Call us at (480) 555-7777.", "memory.md")
      ],
      { businessPhone: "+14805559038", phones }
    );
    const phoneConflicts = conflicts.filter((conflict) => conflict.kind === "phone");
    expect(phoneConflicts).toHaveLength(1);
    expect(phoneLast4s(conflicts)).toEqual(["5926", "9038"]);

    // The same fact stays a business line even when a contact row stores the number.
    const still = detectConflicts(
      [
        source("Business phone: (480) 555-9038."),
        {
          source: "memory_fact",
          location: "memory fact phone",
          text: "(480) 555-5926",
          subject: "self",
          ref: {
            kind: "memory_fact",
            factId: "aura-phone",
            predicate: "phone",
            subjectEntityId: "aura"
          }
        }
      ],
      { businessPhone: "+14805559038", phones: ["+14805555926", ...phones] }
    );
    expect(phoneLast4s(still)).toEqual(["5926", "9038"]);

    const labeled = detectConflicts(
      [
        source("Business phone: (480) 555-9038."),
        {
          source: "memory_fact",
          location: "memory fact business_phone",
          text: "(480) 555-5926",
          subject: "self",
          ref: {
            kind: "memory_fact",
            factId: "aura-phone-2",
            predicate: "business_phone",
            subjectEntityId: "aura"
          }
        }
      ],
      { businessPhone: "+14805559038", phones: ["+14805555926"] }
    );
    expect(phoneLast4s(labeled)).toEqual(["5926", "9038"]);
  });

  it("still treats a support_phone memory fact as the business line when it is not a contact", () => {
    const conflicts = detectConflicts(
      [
        source("Business phone: (480) 555-9038."),
        {
          source: "memory_fact",
          location: "memory fact support_phone",
          text: "Call us at (480) 555-1111.",
          subject: "self",
          ref: {
            kind: "memory_fact",
            factId: "support",
            predicate: "support_phone",
            subjectEntityId: "aura"
          }
        }
      ],
      { businessPhone: "+14805559038", phones: ["+14805552222"] }
    );
    expect(phoneLast4s(conflicts)).toEqual(["1111", "9038"]);

    const suppressed = detectConflicts(
      [
        source("Business phone: (480) 555-9038."),
        {
          source: "memory_fact",
          location: "memory fact support_phone",
          text: "Call us at (480) 555-1111.",
          subject: "self",
          ref: {
            kind: "memory_fact",
            factId: "support",
            predicate: "support_phone",
            subjectEntityId: "aura"
          }
        }
      ],
      { businessPhone: "+14805559038", phones: ["+14805551111"] }
    );
    expect(suppressed.filter((conflict) => conflict.kind === "phone")).toHaveLength(0);
  });

  it("records a phone dropped as a suppressed contact when asked", () => {
    const drops: DetectionDrop[] = [];
    const conflicts = detectConflicts(
      [
        source("Business phone: (480) 555-0100."),
        source("Call us at (480) 555-0199.", "soul.md"),
        source("Phone: (480) 555-0188.", "memory.md"),
        source("Visit 100 Main Street today.", "memory.md")
      ],
      {
        businessPhone: "+14805550100",
        phones: ["0000004805550199"],
        addresses: ["100 Main Street"]
      },
      drops
    );
    expect(conflicts.filter((conflict) => conflict.kind === "phone")).toHaveLength(0);
    expect(drops).toEqual([
      { factKey: "phone", reason: "suppressed contact", value: "***-***-0199" }
    ]);
  });

  it("keeps a business line that is also a contact, and ignores the owner's own numbers", () => {
    const kept = detectConflicts(
      [source("The business line is (480) 555-9005.", "memory.md")],
      { businessPhone: "+14805552372", phones: ["+14805559005"] }
    );
    expect(phoneLast4s(kept)).toEqual(["2372", "9005"]);

    const named = detectConflicts(
      [
        source("Business phone: (480) 555-9005."),
        source("Brett's number is (480) 555-2372.", "memory.md")
      ],
      { businessPhone: "+14805559005", phones: ["+14805552372"] }
    );
    expect(named.filter((conflict) => conflict.kind === "phone")).toHaveLength(0);

    const stale = detectConflicts(
      [
        source("Business phone: (480) 555-9005."),
        source("(480) 555-1111 will not work.", "memory.md")
      ],
      { businessPhone: "+14805559005" }
    );
    expect(phoneLast4s(stale)).toEqual(["1111", "9005"]);
  });
});

describe("false phone and price patterns stay quiet", () => {
  it("does not flag lists of distinct phones, other products, sessions, trials, or staff hours", () => {
    const phoneList = detectConflicts(
      [
        source("Business phone: (480) 555-0100."),
        source(
          "Call us at (480) 555-0101. Call us at (520) 555-0102. Call us at (602) 555-0103. Call us at (623) 555-0104.",
          "soul.md"
        ),
        source("Desk (480) 555-0105. Desk (480) 555-0106. Desk (480) 555-0107.", "memory.md")
      ],
      { businessPhone: "+14805550100" }
    );
    expect(phoneList.filter((conflict) => conflict.kind === "phone")).toHaveLength(0);

    const products = detectConflicts([
      source("Ignite program is $799. Ascend program is $399."),
      source("Ascend program is $400. Coaching is $40 each.", "soul.md")
    ]);
    expect(products).toHaveLength(0);

    const trial = detectConflicts([
      source("Trial offer is $1 for the first class."),
      source("Membership is $100/week.", "soul.md")
    ]);
    expect(trial).toHaveLength(0);

    const sessionVsPackage = detectConflicts([
      source("Coaching is $40 each."),
      source("Coaching is $200/week.", "soul.md")
    ]);
    expect(sessionVsPackage).toHaveLength(0);

    const staffHours: ConflictSource[] = [
      source("Open 8am-4pm."),
      {
        source: "memory_fact",
        location: "staff hours",
        text: "Open 9am-5pm.",
        subject: "staff-1",
        ref: {
          kind: "memory_fact",
          factId: "staff-hours",
          predicate: "hours",
          subjectEntityId: "staff-1"
        }
      }
    ];
    expect(detectConflicts(staffHours)).toHaveLength(0);

    expect(detectConflicts([source("Also $500."), source("Also $200.", "soul.md")])).toHaveLength(0);
  });

  it("drops a dollar of rounding on the same label and still flags a real gap", () => {
    expect(
      detectConflicts([
        source("Ignite program is $799."),
        source("Ignite program is $800 paid in full.", "soul.md")
      ])
    ).toHaveLength(0);
    expect(
      detectConflicts([
        source("Starter is $399."),
        source("Starter is $400.", "memory.md")
      ])
    ).toHaveLength(0);
    expect(
      detectConflicts([
        source("Labor is $25/hr."),
        source("Labor is $26/hr.", "soul.md")
      ])
    ).toHaveLength(0);
    expect(
      detectConflicts([
        source("Ad spend is $30/day."),
        source("Ad spend is $31/day.", "soul.md")
      ])
    ).toHaveLength(0);
    expect(
      detectConflicts([
        source("Annual plan is $1200/yr."),
        source("Annual plan is $1201/yr.", "soul.md")
      ])
    ).toHaveLength(0);
    expect(
      detectConflicts([
        source("Plan is $50/week."),
        source("Plan is $50/month.", "soul.md")
      ])
    ).toHaveLength(1);
    expect(
      detectConflicts([
        source("Drop-in is $40/visit."),
        source("Drop-in is $41 each.", "soul.md")
      ])
    ).toHaveLength(0);
    const real = detectConflicts([
      source("Ignite program is $799."),
      source("Ignite program is $999.", "soul.md")
    ]);
    expect(real).toHaveLength(1);
    expect(real[0]?.values.map((value) => value.displayValue)).toEqual(["$799", "$999"]);
  });

  it("lists why a group was dropped when the caller asks", () => {
    const drops: Array<{ factKey: string; reason: string }> = [];
    const conflicts = detectConflicts(
      [
        source("Plan is $100/week and plan is $200/week."),
        source("Addon is $10.", "soul.md"),
        source("Addon is $11.", "memory.md"),
        source("Rate is $100/week.", "a.md"),
        source("Rate is $200/week.", "b.md"),
        source("Rate is $300/week.", "c.md"),
        source("Rate is $400/week.", "d.md")
      ],
      undefined,
      drops
    );
    expect(conflicts).toHaveLength(0);
    expect(drops.map((drop) => drop.reason)).toEqual(
      expect.arrayContaining(["price list", "within one dollar", "more than 3 values"])
    );
  });
});

describe("phone and fact scoping", () => {
  it("treats formatting variants of one NANP number as the same line", () => {
    expect(
      factValuesAgree(
        { kind: "phone", normalized: "+1 (612) 888-9005" },
        { kind: "phone", normalized: "612-888-9005" }
      )
    ).toBe(true); // pragma: allowlist secret
    expect(
      factValuesAgree(
        { kind: "phone", normalized: "16128889005" },
        { kind: "phone", normalized: "6128889005" }
      )
    ).toBe(true); // pragma: allowlist secret
    expect(
      factValuesAgree(
        { kind: "phone", normalized: "+85260100607" },
        { kind: "phone", normalized: "852 6010 0607" }
      )
    ).toBe(true); // pragma: allowlist secret
    expect(
      factValuesAgree(
        { kind: "phone", normalized: "2187702372" },
        { kind: "phone", normalized: "612-888-9005" }
      )
    ).toBe(false);
    expect(factValuesAgree({ kind: "phone", normalized: "12" }, { kind: "phone", normalized: "12" })).toBe(
      true // pragma: allowlist secret
    );
    expect(factValuesAgree({ kind: "phone", normalized: "12" }, { kind: "phone", normalized: "13" })).toBe(
      false
    );

    const conflicts = detectConflicts([
      source("Business phone: (612) 888-9005."),
      source("Call us at 612-888-9005.", "soul.md"),
      source("The line is +1 612 888 9005.", "memory.md")
    ]);
    expect(conflicts.filter((conflict) => conflict.kind === "phone")).toHaveLength(0);
  });

  it("does not pit an owner cell, a staff line, a lead, or another location against the main line", () => {
    const quiet = detectConflicts(
      [
        source("Business phone: (612) 888-9005."),
        source(
          "Personal line: 218-770-2372.\nCoach Brett business line: 612-888-9005.\nSarah's cell is (480) 555-0144.\nSecond location line is (520) 555-0166.",
          "memory.md"
        ),
        source("Lead line is (602) 555-0177.", "flow")
      ],
      { businessPhone: "+16128889005" }
    );
    expect(quiet.filter((conflict) => conflict.kind === "phone")).toHaveLength(0);

    // Identity stored the owner's cell in Business Phone, and memory
    // names that number as the personal line. The other number is a
    // coach's line, which is also what the column holds.
    const ba = detectConflicts(
      [
        source("Business Phone: +12187702372."),
        source(
          "Personal line: 218-770-2372.\nCoach Brett business line: 612-888-9005.",
          "memory.md"
        )
      ],
      { businessPhone: "+16128889005" }
    );
    expect(ba.filter((conflict) => conflict.kind === "phone")).toHaveLength(0);

    // A team handoff number that also sits on a bare phone fact is not
    // a second main line, even when the column copied it.
    const kin = detectConflicts(
      [
        source("Business Phone: +17807076365."),
        source("### Team & handoffs\nKingsley Moyo 7808003760", "memory.md"),
        {
          source: "memory_fact",
          location: "memory fact phone",
          text: "(780) 800-3760",
          subject: "self",
          ref: {
            kind: "memory_fact",
            factId: "kin-direct",
            predicate: "phone",
            subjectEntityId: "kin"
          }
        },
        {
          source: "memory_fact",
          location: "memory fact business_phone",
          text: "+17807076365",
          subject: "self",
          ref: {
            kind: "memory_fact",
            factId: "kin-main",
            predicate: "business_phone",
            subjectEntityId: "kin"
          }
        }
      ],
      { businessPhone: "+17808003760" }
    );
    expect(kin.filter((conflict) => conflict.kind === "phone")).toHaveLength(0);

    // A staff line that is also a contact still explains the column.
    const staffContact = detectConflicts(
      [
        source("Business phone: (480) 555-0100."),
        source("Coach Brett business line: (480) 555-0199.", "memory.md")
      ],
      { businessPhone: "+14805550199", phones: ["+14805550199"] }
    );
    expect(staffContact.filter((conflict) => conflict.kind === "phone")).toHaveLength(0);

    // A business name beside the stored line is not a person, so the
    // column still disagrees with a different business phone.
    const businessName = detectConflicts(
      [source("BA Fitness (612) 888-9005."), source("Business phone: (218) 770-2372.", "soul.md")],
      { businessPhone: "+16128889005" }
    );
    expect(phoneLast4s(businessName)).toEqual(["2372", "9005"]);

    const sharedLine = detectConflicts([
      source("Coach Brett business line: (612) 888-9005. Business phone: (218) 770-2372."),
      source("Business phone: (480) 555-0100.", "soul.md")
    ]);
    expect(phoneLast4s(sharedLine)).toEqual(["0100", "2372"]);
  });

  it("still flags two claims about the main business line", () => {
    const column = detectConflicts(
      [source("Business phone: (480) 555-6365.")],
      { businessPhone: "+14805553760" }
    );
    expect(phoneLast4s(column)).toEqual(["3760", "6365"]);

    const callUs = detectConflicts([
      source("Call us at (480) 555-0100."),
      source("Call us at (480) 555-0199.", "soul.md")
    ]);
    expect(phoneLast4s(callUs)).toEqual(["0100", "0199"]);

    const replaced = detectConflicts([
      source("Business phone: (480) 555-8192."),
      source("Use (480) 555-0607 (replacing (480) 555-8192).", "memory.md")
    ]);
    expect(phoneLast4s(replaced)).toEqual(["0607", "8192"]);
  });

  it("does not group prices for different services, and still flags one service", () => {
    expect(
      detectConflicts([
        source("Massage is $80."),
        source("Facial is $120.", "soul.md")
      ])
    ).toHaveLength(0);
    expect(
      detectConflicts([
        source("The fee is $100."),
        source("Management fee is $200.", "soul.md")
      ])
    ).toHaveLength(0);
    expect(
      detectConflicts([
        source("10-session package is $400."),
        source("20-session package is $700.", "soul.md")
      ])
    ).toHaveLength(0);
    const same = detectConflicts([
      source("Massage is $80."),
      source("Massage is $120.", "soul.md")
    ]);
    expect(same).toHaveLength(1);
    expect(same[0]?.values.map((value) => value.displayValue)).toEqual(["$80", "$120"]);
    const specific = detectConflicts([
      source("Management fee is $100."),
      source("Monthly management fee is $200.", "soul.md")
    ]);
    expect(specific).toHaveLength(1);
  });

  it("does not group hours for different locations, and still flags one location", () => {
    expect(
      detectConflicts([
        source("Downtown location open 9am-5pm."),
        source("Uptown location open 10am-6pm.", "soul.md")
      ])
    ).toHaveLength(0);
    expect(
      detectConflicts([
        source("Saturday hours at the north studio are 9am-1pm."),
        source("Saturday hours at the south studio are 10am-2pm.", "soul.md")
      ])
    ).toHaveLength(0);
    const samePlace = detectConflicts([
      source("Downtown location open 9am-5pm."),
      source("Downtown location open 10am-6pm.", "soul.md")
    ]);
    expect(samePlace).toHaveLength(1);
    expect(samePlace[0]?.factKey).toBe("hours@downtown");
    const twoPlaces = detectConflicts([
      source("Downtown location open 9am-5pm, uptown location open 10am-6pm."),
      source("Uptown location open 8am-4pm.", "soul.md")
    ]);
    expect(twoPlaces.map((conflict) => conflict.factKey)).toEqual(["hours@uptown"]);
    // "business office" is not a separate place, so it still conflicts with plain hours.
    const office = detectConflicts([
      source("At the business office open 9am-5pm."),
      source("Open 10am-6pm.", "soul.md")
    ]);
    expect(office.map((conflict) => conflict.factKey)).toEqual(["hours"]);
  });
});
