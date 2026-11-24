import { describe, expect, it } from "vitest";
import {
  formatHoldOffNote,
  holdOffLineForConflict,
  isFactHeldOff,
  openConflictFactKeys,
  redactContestedValues
} from "@/lib/knowledge-contradictions/holdoff";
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
    const line = holdOffLineForConflict(row());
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

  it("formats the block for every open conflict, or null when none", () => {
    const note = formatHoldOffNote([row(), row({ id: "conflict-2", fact_key: "hours", fact_label: "business hours", kind: "hours" })]);
    expect(note).toContain("UNCONFIRMED FACTS");
    expect(note?.split("\n")).toHaveLength(3);
    expect(formatHoldOffNote([])).toBeNull();
  });

  it("lists open fact keys and answers held-off checks", () => {
    const open = row();
    const resolved = row({ id: "conflict-2", fact_key: "hours", status: "resolved" });
    expect(openConflictFactKeys([open, resolved])).toEqual(["price"]);
    expect(isFactHeldOff("price", [open, resolved])).toBe(true);
    expect(isFactHeldOff("hours", [open, resolved])).toBe(false);
    expect(isFactHeldOff("price", [])).toBe(false);
  });
});
