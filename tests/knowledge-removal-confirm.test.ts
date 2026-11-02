/**
 * Removal confirmation core (src/lib/knowledge-tools/removal-confirm.ts):
 * the line diff every gated writer shares. A replace that drops a line
 * must surface that exact line and stall until an explicit yes; a pure
 * add must never stall.
 */
import { describe, expect, it } from "vitest";

import {
  checkRemovalConfirmation,
  diffRemovedLines,
  formatRemovedLinesDiff,
  isPureAdd,
  removalConfirmationMessage
} from "@/lib/knowledge-tools/removal-confirm";

describe("diffRemovedLines", () => {
  it("returns [] for identical text and for a pure add", () => {
    expect(diffRemovedLines("a\nb", "a\nb")).toEqual([]);
    expect(diffRemovedLines("a\nb", "a\nb\nc")).toEqual([]);
  });

  it("reports a replaced line, not the replacement", () => {
    expect(diffRemovedLines("Consults are free.\n", "Consults are $150.\n")).toEqual([
      "Consults are free."
    ]);
  });

  it("reports a deleted line in document order", () => {
    expect(diffRemovedLines("one\ntwo\nthree", "one\nthree")).toEqual(["two"]);
    expect(diffRemovedLines("one\ntwo\nthree\nfour", "one\nfour")).toEqual(["two", "three"]);
  });

  it("counts one copy of a duplicated line, not both", () => {
    expect(diffRemovedLines("x\nx\ny", "x\ny")).toEqual(["x"]);
    expect(diffRemovedLines("x\ny", "x\nx\ny")).toEqual([]);
  });

  it("is order aware: a reorder reports the moved lines, not the whole block", () => {
    expect(diffRemovedLines("a\nb\nc", "c\nb\na")).toEqual(["a", "b"]);
  });

  it("ignores blank lines: a rewrap that only shifts blanks is not a removal", () => {
    expect(diffRemovedLines("a\n\nb", "a\nb")).toEqual([]);
    expect(diffRemovedLines("a\nb", "a\n\n\nb")).toEqual([]);
  });

  it("compares exactly: a changed price or name is a removal, not a match", () => {
    expect(diffRemovedLines("- Price: $100", "- Price: $150")).toEqual(["- Price: $100"]);
    expect(diffRemovedLines("Amy", "amy")).toEqual(["Amy"]);
  });

  it("returns [] for empty before text", () => {
    expect(diffRemovedLines("", "new line")).toEqual([]);
  });
});

describe("isPureAdd / formatRemovedLinesDiff / removalConfirmationMessage", () => {
  it("isPureAdd is true only when nothing was removed", () => {
    expect(isPureAdd("a", "a\nb")).toBe(true);
    expect(isPureAdd("a", "a")).toBe(true);
    expect(isPureAdd("a\nb", "a")).toBe(false);
  });

  it("formats removed lines as a dash diff, empty for none", () => {
    expect(formatRemovedLinesDiff([])).toBe("");
    expect(formatRemovedLinesDiff(["one", "two"])).toBe("- one\n- two");
  });

  it("the confirmation message says nothing changed and shows every removed line", () => {
    const message = removalConfirmationMessage(["Consults are free.", "- Old price"]);
    expect(message).toContain("NOTHING HAS CHANGED YET");
    expect(message).toContain("- Consults are free.");
    expect(message).toContain("- - Old price");
    expect(message).toContain("clearly say yes");
  });
});

describe("checkRemovalConfirmation", () => {
  it("a pure add never needs confirmation, even without a yes", () => {
    const gate = checkRemovalConfirmation("a\nb", "a\nb\nc", false);
    expect(gate).toEqual({ needsConfirmation: false, removedLines: [] });
  });

  it("a removal without a yes needs confirmation and carries the lines", () => {
    const gate = checkRemovalConfirmation("a\nb", "a\nc", false);
    expect(gate.needsConfirmation).toBe(true);
    if (!gate.needsConfirmation) return;
    expect(gate.removedLines).toEqual(["b"]);
    expect(gate.message).toContain("- b");
  });

  it("a removal with an explicit yes does not stall", () => {
    const gate = checkRemovalConfirmation("a\nb", "a\nc", true);
    expect(gate).toEqual({ needsConfirmation: false, removedLines: ["b"] });
  });
});
