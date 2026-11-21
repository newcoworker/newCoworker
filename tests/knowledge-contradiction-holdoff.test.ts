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
    // A blank spelling in a stored row is skipped, never redacted: without
    // the guard, split("") would splice [unconfirmed] between every character.
    const blankSpelling = row({
      values: [
        { ...row().values[0], displayValues: ["$100/week", ""] },
        row().values[1]
      ]
    } as Partial<KnowledgeConflictRow>);
    expect(redactContestedValues("Our rate is $100/week.", [blankSpelling])).toBe(
      "Our rate is [unconfirmed]."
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
