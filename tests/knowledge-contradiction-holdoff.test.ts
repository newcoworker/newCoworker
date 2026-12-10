import { describe, expect, it } from "vitest";
import {
  formatHoldOffNote,
  redactContestedValues
} from "@/lib/knowledge-contradictions/holdoff";

process.env.KNOWLEDGE_CONTRADICTION_HOLDOFF_ENABLED = "true"; // pragma: allowlist secret
import type { KnowledgeConflictRow } from "@/lib/knowledge-contradictions/store";

function row(overrides: Partial<KnowledgeConflictRow> = {}): KnowledgeConflictRow {
  return {
    id: "conflict-1",
    business_id: "biz-1",
    fact_key: "price",
    fact_label: "price",
    kind: "price",
    values: [
      {
        displayValue: "$100/week",
        displayValues: ["$100/week"],
        normalized: (100 * 52) / 12,
        locations: [{ source: "identity", location: "identity.md", excerpt: "$100/week", ref: { kind: "identity" } }]
      },
      {
        displayValue: "$200/week",
        displayValues: ["$200/week", "$800/month"],
        normalized: (200 * 52) / 12,
        locations: [
          {
            source: "flow",
            location: "flow KYP Leads, step send_sms (send_sms)",
            excerpt: "$200/week",
            ref: {
              kind: "flow",
              flowId: "flow-1",
              flowName: "KYP Leads",
              stepId: "send_sms",
              field: "body"
            }
          },
          {
            source: "email_outbound",
            location: "sent email 2026-11-18",
            excerpt: "$800/month",
            ref: { kind: "outbound", table: "email_log", rowId: "email-1" }
          }
        ]
      }
    ],
    status: "open",
    detected_at: "2026-11-20T15:00:00Z",
    resolved_at: null,
    resolved_by: null,
    resolution: null,
    alerted_at: null,
    created_at: "2026-11-20T15:00:00Z",
    updated_at: "2026-11-20T15:00:00Z",
    ...overrides
  };
}

describe("knowledge-contradiction holdoff", () => {
  it("names the fact and where it lives, never the contested values", () => {
    const line = formatHoldOffNote([row()]) ?? "";
    expect(line).toContain("Do not quote the business's price");
    expect(line).toContain("identity.md");
    expect(line).toContain("flow KYP Leads, step send_sms (send_sms)");
    expect(line).toContain("sent email 2026-11-18");
    expect(line).toContain("The values are unconfirmed, do not repeat them");
    expect(line).toContain("say you will confirm it with the owner");
    expect(line).not.toContain("$100/week");
    expect(line).not.toContain("$200/week");
    expect(line).not.toContain("$800/month");
    expect(line).not.toContain("—");
  });

  it("marks every disputed spelling unconfirmed and leaves settled values alone", () => {
    const open = row();
    const resolved = row({ id: "conflict-2", status: "resolved" });
    expect(redactContestedValues("Our rate is $100/week. Ad spend is $30/day.", [open])).toBe(
      "Our rate is [unconfirmed]. Ad spend is $30/day."
    );
    expect(redactContestedValues("Membership is $800/month.", [open])).toBe(
      "Membership is [unconfirmed]."
    );
    expect(redactContestedValues("Our rate is $100/week.", [resolved])).toBe(
      "Our rate is $100/week."
    );
    expect(redactContestedValues("Nothing disputed here.", [open])).toBe("Nothing disputed here.");
    // A blank excerpt in a stored row is skipped, never redacted: without
    // the guard, split("") would splice [unconfirmed] between every character.
    const blankExcerpt = row({
      values: [
        {
          ...row().values[0],
          locations: [
            ...row().values[0].locations,
            { source: "identity", location: "identity.md", excerpt: "", ref: { kind: "identity" } }
          ]
        },
        row().values[1]
      ]
    } as Partial<KnowledgeConflictRow>);
    expect(redactContestedValues("Our rate is $100/week.", [blankExcerpt])).toBe(
      "Our rate is [unconfirmed]."
    );
  });

  it("redacts only complete money mentions, never a range or a longer amount", () => {
    const open = row();
    // The contested $100/week sits next to a range that contains it:
    // the range stays readable, only the standalone mention is marked.
    expect(
      redactContestedValues("Range plan is $50-$100/week, rate is $100/week.", [open])
    ).toBe("Range plan is $50-$100/week, rate is [unconfirmed].");
    // A contested range redacts only the whole range, never a point inside it.
    const rangeRow = row({
      values: [
        {
          displayValue: "$50-$100/week",
          displayValues: ["$50-$100/week"],
          normalized: (50 * 52) / 12,
          rangeHigh: (100 * 52) / 12,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "$50-$100/week", ref: { kind: "identity" } }
          ]
        },
        row().values[1] as KnowledgeConflictRow["values"][number]
      ]
    });
    expect(redactContestedValues("Range plan is $50-$100/week, rate is $100/week.", [rangeRow])).toBe(
      "Range plan is [unconfirmed], rate is $100/week."
    );
    // A contested bare amount redacts only the whole mention, never the
    // digits inside a decimal or a thousands-separated amount.
    const amountRow = row({
      values: [
        {
          displayValue: "$100",
          displayValues: ["$100"],
          normalized: 100,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "$100", ref: { kind: "identity" } }
          ]
        }
      ]
    });
    expect(
      redactContestedValues("Setup is $100.50, budget is $100,000, fee is $100.", [amountRow])
    ).toBe("Setup is $100.50, budget is $100,000, fee is [unconfirmed].");
  });

  it("redacts each policy source's stored sentence, never the canonical claim", () => {
    // NCPO (LEUH): the redaction used the model's canonical claim
    // instead of the source text. "Refunds are not offered." states
    // "no refunds" without containing those words, so it was never
    // hidden, and "We offer a full refund within 30 days of
    // purchase." was mangled to "We offer a [unconfirmed] of
    // purchase." Redacting each stored sentence hides the whole thing.
    const policy = row({
      fact_key: "policy:refund",
      fact_label: "refund policy",
      kind: "policy",
      values: [
        {
          displayValue: "full refund within 30 days",
          displayValues: ["full refund within 30 days"],
          normalized: "full refund within 30 days",
          locations: [
            {
              source: "identity",
              location: "identity.md",
              excerpt: "We offer a full refund within 30 days of purchase.",
              ref: { kind: "identity" }
            }
          ]
        },
        {
          displayValue: "no refunds",
          displayValues: ["no refunds"],
          normalized: "no refunds",
          locations: [
            {
              source: "soul",
              location: "soul.md",
              excerpt: "Refunds are not offered.",
              ref: { kind: "soul" }
            }
          ]
        }
      ]
    });
    expect(
      redactContestedValues(
        "We offer a full refund within 30 days of purchase. Refunds are not offered.",
        [policy]
      )
    ).toBe("[unconfirmed] [unconfirmed]");
  });

  it("redacts a non-money contested spelling with the plain fallback", () => {
    // An hours spelling parses to no price fact, so the redact keeps
    // the literal split and join instead of the money-mention helper.
    const hours = row({
      fact_key: "hours",
      fact_label: "business hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "9am-5pm",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        }
      ]
    });
    expect(redactContestedValues("Open 9am-5pm. Rate is $100/week.", [hours])).toBe(
      "Open [unconfirmed]. Rate is $100/week."
    );
  });

  it("redacts a day-qualified hours spelling when the raw source has extra spaces", async () => {
    // Round 36 (Job A, Bugbot Low thread PRRT_kwDOOKLE_c690Hm2): extractFacts
    // stores the collapsed excerpt "9 AM to 5 PM", but the raw source has
    // a double space ("9  AM"), so the exact indexOf lookup misses and the
    // disputed hours reach the model unredacted. The phone in the same
    // sentence is a different conflict and stays quotable here.
    const weekday = row({
      fact_key: "hours:weekday",
      fact_label: "weekday hours",
      kind: "hours",
      values: [
        {
          displayValue: "9 AM to 5 PM",
          displayValues: ["9 AM to 5 PM"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9 AM to 5 PM", ref: { kind: "identity" } }
          ]
        }
      ]
    });
    expect(
      redactContestedValues("Hours: Mon-Fri 9  AM to 5 PM. Call us at 480\n555-0199.", [weekday])
    ).toBe("Hours: Mon-Fri [unconfirmed]. Call us at 480\n555-0199.");
  });

  it("redacts a phone excerpt split by a line break in the raw source", async () => {
    // Round 36 (Job A): the stored phone excerpt is collapsed
    // ("480 555-0199") but the raw source breaks the number across a
    // line, so the split/join lookup misses and the disputed number
    // reaches the model unredacted.
    const phone = row({
      fact_key: "phone",
      fact_label: "phone number",
      kind: "phone",
      values: [
        {
          displayValue: "480 555-0199",
          displayValues: ["480 555-0199"],
          normalized: "4805550199",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "480 555-0199", ref: { kind: "identity" } }
          ]
        }
      ]
    });
    expect(
      redactContestedValues("Hours: Mon-Fri 9  AM to 5 PM. Call us at 480\n555-0199.", [phone])
    ).toBe("Hours: Mon-Fri 9  AM to 5 PM. Call us at [unconfirmed].");
  });

  it("redacts an address excerpt split by a line break in the raw source", async () => {
    // Round 36 (Job A): same collapsed-excerpt miss for an address.
    const address = row({
      fact_key: "address",
      fact_label: "street address",
      kind: "address",
      values: [
        {
          displayValue: "123 Main St",
          displayValues: ["123 Main St"],
          normalized: "123 main st",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "123 Main St", ref: { kind: "identity" } }
          ]
        }
      ]
    });
    expect(redactContestedValues("Our office is at 123\nMain St, Tempe.", [address])).toBe(
      "Our office is at [unconfirmed], Tempe."
    );
  });

  it("redacts both values from the brief's hand-written case", async () => {
    // Round 36 (Job A): the exact case from the brief, both conflicts
    // together — double space in the hours, line break in the phone.
    const weekday = row({
      fact_key: "hours:weekday",
      fact_label: "weekday hours",
      kind: "hours",
      values: [
        {
          displayValue: "9 AM to 5 PM",
          displayValues: ["9 AM to 5 PM"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9 AM to 5 PM", ref: { kind: "identity" } }
          ]
        }
      ]
    });
    const phone = row({
      id: "conflict-2",
      fact_key: "phone",
      fact_label: "phone number",
      kind: "phone",
      values: [
        {
          displayValue: "480 555-0199",
          displayValues: ["480 555-0199"],
          normalized: "4805550199",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "480 555-0199", ref: { kind: "identity" } }
          ]
        }
      ]
    });
    expect(
      redactContestedValues("Hours: Mon-Fri 9  AM to 5 PM. Call us at 480\n555-0199.", [
        weekday,
        phone
      ])
    ).toBe("Hours: Mon-Fri [unconfirmed]. Call us at [unconfirmed].");
  });

  it("leaves text alone when a non-money contested spelling is nowhere in it", async () => {
    // Round 36 (Job A): the plain redaction path finds no raw spelling
    // of the excerpt, so the text passes through untouched.
    const hours = row({
      fact_key: "hours",
      fact_label: "business hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "9am-5pm",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        }
      ]
    });
    expect(redactContestedValues("Open 10am-6pm.", [hours])).toBe("Open 10am-6pm.");
  });

  it("redacts only the day-qualified occurrence of a contested hours spelling", async () => {
    // Round 11 (o0P7): the contested Saturday hours "9am-5pm" also
    // appear as the undisputed weekday hours, and the plain
    // split-and-join redacted both. Only the occurrence stating the
    // hours for Saturday is marked, so the weekday copy stays
    // quotable. On the parent head both copies are redacted.
    const saturday = row({
      fact_key: "hours:saturday",
      fact_label: "Saturday hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        }
      ]
    });
    expect(redactContestedValues("Mon-Fri 9am-5pm, Sat 9am-5pm.", [saturday])).toBe(
      "Mon-Fri 9am-5pm, Sat [unconfirmed]."
    );
  });

  it("still redacts a day-qualified hours spelling when its sentence names no day", async () => {
    // Round 11 (o0P7): a sentence naming no day cannot prove the
    // hours are another day's, so the spelling is redacted rather
    // than left quotable. This pins the fail-safe side of the
    // day-qualified redaction. It passes on the parent head too,
    // where the plain split-and-join redacts it.
    const saturday = row({
      fact_key: "hours:saturday",
      fact_label: "Saturday hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        }
      ]
    });
    expect(redactContestedValues("Open 9am-5pm.", [saturday])).toBe("Open [unconfirmed].");
  });

  it("redacts a day-qualified hours spelling in a segment naming two days", async () => {
    // Round 11 (o0P7): the occurrence sits in a segment naming both
    // the weekday and Saturday, so it cannot be pinned to one day
    // and is redacted. It passes on the parent head too, where the
    // plain split-and-join redacts it.
    const saturday = row({
      fact_key: "hours:saturday",
      fact_label: "Saturday hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        }
      ]
    });
    expect(redactContestedValues("Mon-Fri and Sat 9am-5pm.", [saturday])).toBe(
      "Mon-Fri and Sat [unconfirmed]."
    );
  });

  it("redacts a day-qualified hours spelling once when the same conflict is listed twice", async () => {
    // Round 11 (o0P7): the same (day, excerpt) pair from a repeated
    // conflict is deduped, so the redaction runs once and the text
    // is unchanged by the second pass.
    const saturday = row({
      fact_key: "hours:saturday",
      fact_label: "Saturday hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        }
      ]
    });
    expect(redactContestedValues("Mon-Fri 9am-5pm, Sat 9am-5pm.", [saturday, saturday])).toBe(
      "Mon-Fri 9am-5pm, Sat [unconfirmed]."
    );
  });

  it("leaves text alone when a day-qualified hours spelling is nowhere in it", async () => {
    // Round 11 (o0P7): no occurrence states the hours for the day,
    // so there is nothing to redact and the text passes through.
    const saturday = row({
      fact_key: "hours:saturday",
      fact_label: "Saturday hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        }
      ]
    });
    expect(redactContestedValues("Nothing disputed here.", [saturday])).toBe(
      "Nothing disputed here."
    );
  });

  it("redacts both copies when the same spelling is contested for two days", async () => {
    // Round 11 (o0P7): the same "9am-5pm" is contested for Saturday
    // in one conflict and for the weekday in another. Each conflict
    // redacts only its own day's occurrence, so together both are
    // marked. It passes on the parent head too, where each conflict
    // redacts every copy.
    const hoursRow = (factKey: string, label: string) =>
      row({
        fact_key: factKey,
        fact_label: label,
        kind: "hours",
        values: [
          {
            displayValue: "9am-5pm",
            displayValues: ["9am-5pm"],
            normalized: "540-1020",
            locations: [
              { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
            ]
          }
        ]
      });
    expect(
      redactContestedValues("Mon-Fri 9am-5pm, Sat 9am-5pm.", [
        hoursRow("hours:saturday", "Saturday hours"),
        hoursRow("hours:weekday", "weekday hours")
      ])
    ).toBe("Mon-Fri [unconfirmed], Sat [unconfirmed].");
  });

  it("redacts a disputed value in a multi-day sentence that states the day's hours", async () => {
    // Round 18 (item 3, Bugbot wgMe): a disputed weekday value in
    // a "Monday through Saturday" sentence is not redacted today,
    // so the chat tool can quote weekday hours that are under
    // dispute. Redaction hides on overlap: the bound days touch
    // the target set, so the occurrence states that day's hours
    // and is disputed for it. A sentence bound to days that never
    // touch the target stays quotable.
    const weekday = row({
      fact_key: "hours:weekday",
      fact_label: "weekday hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        }
      ]
    });
    expect(redactContestedValues("Monday through Saturday 9am-5pm.", [weekday])).toBe(
      "Monday through Saturday [unconfirmed]."
    );
    const saturday = row({
      fact_key: "hours:saturday",
      fact_label: "Saturday hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        }
      ]
    });
    expect(redactContestedValues("Weekends 9am-5pm.", [saturday])).toBe("Weekends [unconfirmed].");
    expect(redactContestedValues("Saturday 9am-5pm.", [weekday])).toBe("Saturday 9am-5pm.");
  });

  it("formats the block for every open conflict, or null when none", () => {
    const note = formatHoldOffNote([row(), row({ id: "conflict-2", fact_key: "hours", fact_label: "business hours", kind: "hours" })]);
    expect(note).toContain("UNCONFIRMED FACTS");
    expect(note?.split("\n")).toHaveLength(3);
    expect(formatHoldOffNote([])).toBeNull();
  });

  it("ignores an empty value list, a too-wide group, and a resolved row", () => {
    expect(formatHoldOffNote([row({ values: [] })])).toBeNull();
    const wide = row({
      values: [1, 2, 3, 4].map((n) => ({
        displayValue: `$${n}00/week`,
        displayValues: [`$${n}00/week`],
        normalized: n,
        locations: [
          { source: "identity" as const, location: "identity.md", excerpt: `$${n}00`, ref: { kind: "identity" as const } }
        ]
      }))
    });
    expect(formatHoldOffNote([wide])).toBeNull();
    expect(redactContestedValues("Our rate is $100/week.", [row({ status: "resolved" })])).toBe(
      "Our rate is $100/week."
    );
    expect(formatHoldOffNote([row({ status: "dismissed" })])).toBeNull();
    expect(redactContestedValues("Our rate is $100/week.", [row({ status: "dismissed" })])).toBe(
      "Our rate is $100/week."
    );
  });

  it("returns null and leaves text alone when the hold-off flag is off", () => {
    delete process.env.KNOWLEDGE_CONTRADICTION_HOLDOFF_ENABLED;
    expect(formatHoldOffNote([row()])).toBeNull();
    expect(redactContestedValues("Our rate is $100/week.", [row()])).toBe("Our rate is $100/week.");
    process.env.KNOWLEDGE_CONTRADICTION_HOLDOFF_ENABLED = "true"; // pragma: allowlist secret
  });

  it("does not redact the business phone, and skips a one-sided low-confidence conflict", () => {
    const phone = row({
      fact_key: "phone",
      fact_label: "phone number",
      kind: "phone",
      values: [
        {
          displayValue: "(480) 555-0100",
          displayValues: ["(480) 555-0100"],
          normalized: "4805550100",
          locations: [
            {
              source: "identity",
              location: "identity.md",
              excerpt: "(480) 555-0100",
              ref: { kind: "identity" }
            }
          ]
        },
        {
          displayValue: "(480) 555-0199",
          displayValues: ["(480) 555-0199"],
          normalized: "4805550199",
          locations: [
            {
              source: "memory_fact",
              location: "memory fact phone",
              excerpt: "(480) 555-0199",
              ref: {
                kind: "memory_fact",
                factId: "f",
                predicate: "phone",
                subjectEntityId: "e"
              }
            }
          ]
        }
      ]
    });
    expect(formatHoldOffNote([phone], { businessPhone: "+14805550100" })).toBeNull();
    expect(
      redactContestedValues("Call (480) 555-0100 today.", [phone], { businessPhone: "+14805550100" })
    ).toBe("Call (480) 555-0100 today.");
  });

  it("protects the business phone and address, and still holds off a different one", () => {
    const phone = row({
      fact_key: "phone",
      fact_label: "phone number",
      kind: "phone",
      values: [
        {
          displayValue: "1480555010012",
          displayValues: ["1480555010012", "(480) 555-0100"],
          normalized: "4805550100",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "(480) 555-0100", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "555",
          displayValues: ["555", "(480) 555-0199"],
          normalized: "4805550199",
          locations: [
            { source: "soul", location: "soul.md", excerpt: "(480) 555-0199", ref: { kind: "soul" } }
          ]
        }
      ]
    });
    expect(formatHoldOffNote([phone], { businessPhone: "+1 480 555 0100" })).toBeNull();
    const otherPhone = row({
      ...phone,
      id: "conflict-other-phone",
      values: [
        {
          displayValue: "555",
          displayValues: ["555"],
          normalized: "555",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "555", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "(480) 555-0199",
          displayValues: ["(480) 555-0199"],
          normalized: "4805550199",
          locations: [
            { source: "soul", location: "soul.md", excerpt: "(480) 555-0199", ref: { kind: "soul" } }
          ]
        }
      ]
    });
    expect(formatHoldOffNote([otherPhone], { businessPhone: "+14805550100" })).not.toBeNull();

    const address = row({
      fact_key: "address",
      fact_label: "address",
      kind: "address",
      values: [
        {
          displayValue: "100 Main Street",
          displayValues: ["100 Main Street", ""],
          normalized: "100 main street",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "100 Main Street", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "200 Oak Avenue",
          displayValues: ["200 Oak Avenue"],
          normalized: "200 oak avenue",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "200 Oak Avenue", ref: { kind: "memory" } }
          ]
        }
      ]
    });
    expect(formatHoldOffNote([address], { businessAddress: "100 main street." })).toBeNull();
    expect(formatHoldOffNote([address], { businessAddress: "9 Side Road" })).not.toBeNull();
    expect(
      redactContestedValues("Call (480) 555-0100 today.", [phone], { businessPhone: "+14805550100" })
    ).toBe("Call (480) 555-0100 today.");
  });

  it("does not hold off hours when only one side is owner-authored", () => {
    const hours = row({
      fact_key: "hours",
      fact_label: "business hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "9am-5pm", ref: { kind: "memory" } }
          ]
        },
        {
          displayValue: "7am-7pm",
          displayValues: ["7am-7pm"],
          normalized: "420-1140",
          locations: [
            {
              source: "memory_fact",
              location: "partner doc",
              excerpt: "7am-7pm",
              ref: {
                kind: "memory_fact",
                factId: "h",
                predicate: "hours",
                subjectEntityId: "partner"
              }
            }
          ]
        }
      ]
    });
    expect(formatHoldOffNote([hours])).toBeNull();
    expect(redactContestedValues("Open 9am-5pm.", [hours])).toBe("Open 9am-5pm.");
  });

});

