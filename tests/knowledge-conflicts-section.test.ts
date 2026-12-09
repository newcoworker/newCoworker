// @vitest-environment happy-dom
/**
 * KnowledgeConflictsSection: the owner-only confirm section must not
 * render for a manager or staff viewer, who sees a Confirm button
 * that can only fail with FORBIDDEN.
 *
 * Plain .ts (no JSX) so the default vitest include picks it up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => key
}));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

vi.mock("@/lib/knowledge-contradictions/store", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/lib/knowledge-contradictions/store")
  >();
  return { ...actual, listOpenConflicts: vi.fn() };
});

import { KnowledgeConflictsSection } from "@/components/dashboard/KnowledgeConflictsSection";
import { listOpenConflicts } from "@/lib/knowledge-contradictions/store";
import type { KnowledgeConflictRow } from "@/lib/knowledge-contradictions/store";

// Tell React this happy-dom environment supports act().
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ROW: KnowledgeConflictRow = {
  id: "conflict-1",
  business_id: "biz-1",
  fact_key: "price",
  fact_label: "weekly price",
  kind: "price",
  values: [
    {
      displayValue: "$100/week",
      displayValues: ["$100/week"],
      normalized: (100 * 52) / 12,
      locations: [
        {
          source: "identity",
          location: "identity.md",
          excerpt: "$100/week",
          ref: { kind: "identity" }
        }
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
          ref: {
            kind: "flow",
            flowId: "flow-1",
            flowName: "KYP Leads",
            stepId: "s1",
            field: "body"
          }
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
  updated_at: "2026-11-20T15:00:00Z"
};

describe("KnowledgeConflictsSection", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    vi.clearAllMocks();
    vi.mocked(listOpenConflicts).mockResolvedValue([ROW]);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root.unmount();
      });
    }
    container.remove();
  });

  it("renders nothing for a non-owner, and does not even read the rows", async () => {
    // Bugbot (new thread): the section rendered for anyone who could
    // open the dashboard home, managers and staff included, showing
    // a Confirm button that always fails with FORBIDDEN.
    const element = await KnowledgeConflictsSection({ businessId: "biz-1", isOwner: false });
    expect(element).toBeNull();
    expect(listOpenConflicts).not.toHaveBeenCalled();
  });

  it("renders the open conflicts for the owner", async () => {
    const element = await KnowledgeConflictsSection({ businessId: "biz-1", isOwner: true });
    expect(element).not.toBeNull();
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(() => element));
    });
    expect(container.textContent).toContain(
      "Your AI has weekly price as $100/week in one place and $200/week in another. Which is right?"
    );
    expect(listOpenConflicts).toHaveBeenCalledWith("biz-1");
  });

  it("shows the full phone numbers in the owner heading", async () => {
    vi.mocked(listOpenConflicts).mockResolvedValue([
      {
        ...ROW,
        fact_key: "phone",
        fact_label: "phone number",
        kind: "phone",
        values: [
          {
            displayValue: "+852 9123 0607",
            displayValues: ["+852 9123 0607"],
            normalized: "85291230607",
            locations: [
              {
                source: "memory",
                location: "memory.md",
                excerpt: "+852 9123 0607",
                ref: { kind: "memory" }
              }
            ]
          },
          {
            displayValue: "(480) 555-8192",
            displayValues: ["(480) 555-8192"],
            normalized: "4805558192",
            locations: [
              {
                source: "identity",
                location: "identity.md",
                excerpt: "(480) 555-8192",
                ref: { kind: "identity" }
              }
            ]
          }
        ]
      }
    ]);
    const element = await KnowledgeConflictsSection({ businessId: "biz-1", isOwner: true }); // pragma: allowlist secret
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(() => element));
    });
    expect(container.textContent).toContain("+852 9123 0607");
    expect(container.textContent).toContain("(480) 555-8192");
    expect(container.textContent).not.toContain("***");
  });
});
