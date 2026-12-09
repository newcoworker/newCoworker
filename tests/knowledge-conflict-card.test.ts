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
    if (key === "alsoSeenAs") return `Also seen as ${String(vars?.values ?? "")}`;
    if (key === "foundIn") return `Found in ${String(vars?.places ?? "")}`;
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
      buttonByText(container, "confirm")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true })
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Confirmed $200/week.");
    expect(buttonByText(container, "undo")).toBeDefined();
    expect(container.textContent).not.toContain("Which is current?");

    await act(async () => {
      buttonByText(container, "undo")?.dispatchEvent(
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
    expect(buttonByText(container, "undo")).toBeUndefined();
    expect(buttonByText(container, "confirm")).toBeDefined();
  });

  it("dismisses with Both are right and shows the question again after undo", async () => {
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce({
        ok: true, // pragma: allowlist secret
        json: async () => ({
          ok: true, // pragma: allowlist secret
          data: {
            message: "Dismissed. Both values stay as written, and nothing was changed.",
            edits: []
          }
        })
      })
      .mockResolvedValueOnce({
        ok: true, // pragma: allowlist secret
        json: async () => ({
          ok: true, // pragma: allowlist secret
          data: { message: "Undone. Nothing was rewritten. The conflict is open again.", edits: [] }
        })
      });
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(KnowledgeConflictCard, { conflict: CONFLICT }));
    });
    expect(buttonByText(container, "bothRight")).toBeDefined();
    await act(async () => {
      buttonByText(container, "bothRight")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true }) // pragma: allowlist secret
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const dismissBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? "{}")) as Record<
      string,
      unknown
    >;
    expect(dismissBody.dismiss).toBe(true); // pragma: allowlist secret
    expect(dismissBody.confirmedValue).toBeUndefined();
    expect(container.textContent).toContain("Dismissed.");
    await act(async () => {
      buttonByText(container, "undo")?.dispatchEvent(new MouseEvent("click", { bubbles: true })); // pragma: allowlist secret
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain("Which is current?");
    expect(buttonByText(container, "bothRight")).toBeDefined();
  });

  it("re-enables the Confirm button and shows an error when fetch rejects on confirm", async () => {
    // Round 32 (lupe 4738057818): confirm calls setBusy(true) and then
    // awaits post(), and post has no catch. When fetch rejects, the
    // rejection escapes, setBusy(false) never runs, no error is shown,
    // and the Confirm button stays disabled until the page is reloaded.
    // On the parent head the button stays "confirming" and disabled,
    // and no error appears.
    fetchMock.mockReset();
    fetchMock.mockRejectedValueOnce(new Error("Network error"));
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(KnowledgeConflictCard, { conflict: CONFLICT }));
    });
    await act(async () => {
      buttonByText(container, "$200/week")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true })
      );
    });
    await act(async () => {
      buttonByText(container, "confirm")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true })
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const confirmButton = buttonByText(container, "confirm");
    expect(confirmButton).toBeDefined();
    expect(confirmButton?.disabled).toBe(false);
    expect(container.textContent).toContain("Network error");
  });

  it("re-enables the Undo button and shows an error when res.json() throws on undo", async () => {
    // Round 32 (lupe 4738057818): the same stuck-busy failure on the
    // undo path. When res.json() throws (an HTML 504 or an empty
    // body), setBusy(false) never runs and the Undo button stays
    // disabled. On the parent head the button stays "undoing" and
    // disabled, and no error appears.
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
        json: async () => {
          throw new Error("Unexpected token '<'");
        }
      });
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(KnowledgeConflictCard, { conflict: CONFLICT }));
    });
    await act(async () => {
      buttonByText(container, "$200/week")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true })
      );
    });
    await act(async () => {
      buttonByText(container, "confirm")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true })
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(buttonByText(container, "undo")).toBeDefined();
    await act(async () => {
      buttonByText(container, "undo")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true })
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const undoButton = buttonByText(container, "undo");
    expect(undoButton).toBeDefined();
    expect(undoButton?.disabled).toBe(false);
    expect(container.textContent).toContain("Unexpected token '<'");
  });
});
