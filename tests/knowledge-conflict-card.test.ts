// @vitest-environment happy-dom
/**
 * KnowledgeConflictCard: after a successful undo the card must show
 * the question again, so the owner can re-answer the reopened
 * conflict, instead of leaving the Undo button showing.
 *
 * Plain .ts (no JSX) so the default vitest include picks it up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) => {
    if (key === "knowledgeConflictAlsoSeenAs") return `Also seen as ${String(vars?.values ?? "")}`;
    if (key === "knowledgeConflictFoundIn") return `Found in ${String(vars?.places ?? "")}`;
    return key;
  }
}));

import {
  KnowledgeConflictCard,
  type KnowledgeConflictView
} from "@/components/dashboard/KnowledgeConflictCard";

// Tell React this happy-dom environment supports act().
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CONFLICT: KnowledgeConflictView = {
  id: "conflict-1",
  factKey: "price",
  factLabel: "price",
  kind: "price",
  question: "Your AI says $100/week and $200/week in different places. Which is current?",
  values: [
    {
      displayValue: "$100/week",
      displayValues: ["$100/week"],
      normalized: (100 * 52) / 12,
      locations: [
        { source: "identity", location: "identity.md", excerpt: "$100/week", ref: { kind: "identity" } }
      ]
    },
    {
      displayValue: "$200/week",
      displayValues: ["$200/week"],
      normalized: (200 * 52) / 12,
      locations: [
        {
          source: "flow",
          location: "flow KYP Leads",
          excerpt: "$200/week",
          ref: { kind: "flow", flowId: "flow-1", flowName: "KYP Leads", stepId: "s1", field: "body" }
        }
      ]
    }
  ],
  detectedAt: "2026-11-20T15:00:00Z"
};

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find((b) => b.textContent === text);
}

describe("KnowledgeConflictCard", () => {
  let container: HTMLDivElement;
  let root: Root;
  const fetchMock = vi.fn();

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          data: { message: "Confirmed $200/week. 1 location updated.", edits: [] }
        })
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          data: { message: "Undone. 1 location updated. The conflict is open again.", edits: [] }
        })
      });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  it("shows the question again after a successful undo", async () => {
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(KnowledgeConflictCard, { conflict: CONFLICT }));
    });
    expect(container.textContent).toContain(
      "Your AI says $100/week and $200/week in different places. Which is current?"
    );

    await act(async () => {
      buttonByText(container, "$200/week")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true })
      );
    });
    await act(async () => {
      buttonByText(container, "knowledgeConflictConfirm")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true })
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Confirmed $200/week.");
    expect(buttonByText(container, "knowledgeConflictUndo")).toBeDefined();
    expect(container.textContent).not.toContain("Which is current?");

    await act(async () => {
      buttonByText(container, "knowledgeConflictUndo")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true })
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const undoBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body ?? "{}")) as Record<
      string,
      unknown
    >;
    expect(undoBody.revert).toBe(true);
    // The question is back and the Undo button is gone: the owner can
    // answer the reopened conflict again without reloading.
    expect(container.textContent).toContain(
      "Your AI says $100/week and $200/week in different places. Which is current?"
    );
    expect(buttonByText(container, "knowledgeConflictUndo")).toBeUndefined();
    expect(buttonByText(container, "knowledgeConflictConfirm")).toBeDefined();
  });
});
