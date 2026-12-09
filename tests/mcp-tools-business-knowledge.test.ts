process.env.KNOWLEDGE_CONTRADICTION_HOLDOFF_ENABLED = "true"; // pragma: allowlist secret
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/mcp/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/auth")>();
  return {
    ...actual,
    resolveMcpBusinessId: vi.fn(async (_auth, explicit?: string) => explicit ?? "biz-1"),
    requireMcpBusinessRole: vi.fn(async () => "owner")
  };
});
vi.mock("@/lib/knowledge-tools/identity-sections", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/lib/knowledge-tools/identity-sections")
  >();
  return {
    ...actual,
    readBusinessKnowledge: vi.fn(),
    updateBusinessKnowledgeCore: vi.fn()
  };
});
vi.mock("@/lib/knowledge-contradictions/store", () => ({
  listOpenConflicts: vi.fn()
}));

import { McpToolError, requireMcpBusinessRole } from "@/lib/mcp/auth";
import {
  getBusinessKnowledgeTool,
  updateBusinessKnowledgeTool
} from "@/lib/mcp/tools/business-knowledge";
import { listOpenConflicts } from "@/lib/knowledge-contradictions/store";
import type { KnowledgeConflictRow } from "@/lib/knowledge-contradictions/store";
import {
  readBusinessKnowledge,
  updateBusinessKnowledgeCore
} from "@/lib/knowledge-tools/identity-sections";
import { runTool } from "./helpers/run-mcp-tool";

/**
 * get/update_business_knowledge: OWNER-ONLY twice over, the handler
 * requires the literal owner role on top of manage_settings, because the
 * identity document is the coworker's voice, and a manager editing it is a
 * different decision than the owner making their own coworker say things.
 */

const AUTH = { userId: "user-1", email: "owner@biz.com" };

const SECTIONS = [
  { index: 0, heading: null, content: "Intro." },
  { index: 1, heading: "Pricing", content: "## Pricing\nConsults are free." }
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireMcpBusinessRole).mockResolvedValue("owner" as never);
  vi.mocked(listOpenConflicts).mockResolvedValue([]);
  vi.mocked(readBusinessKnowledge).mockResolvedValue({
    sections: SECTIONS,
    total_chars: 42
  });
  vi.mocked(updateBusinessKnowledgeCore).mockResolvedValue({
    ok: true,
    sections: SECTIONS,
    total_chars: 42
  });
});

describe("get_business_knowledge (MCP)", () => {
  it("answers the sections for the owner", async () => {
    const result = (await runTool(getBusinessKnowledgeTool, {}, AUTH)) as {
      sections: unknown[];
      total_chars: number;
    };
    expect(requireMcpBusinessRole).toHaveBeenCalledWith(AUTH, "biz-1", "manage_settings");
    expect(result.sections).toHaveLength(2);
    expect(result.total_chars).toBe(42);
  });

  it("refuses a manager even though manage_settings passed", async () => {
    vi.mocked(requireMcpBusinessRole).mockResolvedValue("manager" as never);
    await expect(runTool(getBusinessKnowledgeTool, {}, AUTH)).rejects.toThrow(
      /Only the business owner/
    );
    expect(readBusinessKnowledge).not.toHaveBeenCalled();
  });
});

describe("update_business_knowledge (MCP)", () => {
  it("applies a heading-addressed replace through the core", async () => {
    const result = (await runTool(
      updateBusinessKnowledgeTool,
      { mode: "replace", section_heading: "Pricing", content: "Consults are $150." },
      AUTH
    )) as { updated: boolean };
    expect(updateBusinessKnowledgeCore).toHaveBeenCalledWith("biz-1", {
      mode: "replace",
      sectionHeading: "Pricing",
      content: "Consults are $150."
    });
    expect(result.updated).toBe(true);
  });

  it("applies an index-addressed replace and an append", async () => {
    await runTool(
      updateBusinessKnowledgeTool,
      { mode: "replace", section_index: 0, content: "New intro." },
      AUTH
    );
    expect(updateBusinessKnowledgeCore).toHaveBeenCalledWith("biz-1", {
      mode: "replace",
      sectionIndex: 0,
      content: "New intro."
    });
    await runTool(
      updateBusinessKnowledgeTool,
      { mode: "append_section", content: "## Hours\nMon-Fri" },
      AUTH
    );
    expect(updateBusinessKnowledgeCore).toHaveBeenLastCalledWith("biz-1", {
      mode: "append_section",
      content: "## Hours\nMon-Fri"
    });
  });

  it("surfaces splice refusals as tool errors", async () => {
    vi.mocked(updateBusinessKnowledgeCore).mockResolvedValue({
      ok: false,
      message: 'No section named "Refunds". Sections: 0: (intro before the first heading).'
    });
    await expect(
      runTool(
        updateBusinessKnowledgeTool,
        { mode: "replace", section_heading: "Refunds", content: "x" },
        AUTH
      )
    ).rejects.toThrow(/No section named/);
  });

  it("refuses a manager before the core runs (owner-only write)", async () => {
    vi.mocked(requireMcpBusinessRole).mockResolvedValue("manager" as never);
    await expect(
      runTool(
        updateBusinessKnowledgeTool,
        { mode: "append_section", content: "## X\ny" },
        AUTH
      )
    ).rejects.toThrow(/Only the business owner/);
    expect(updateBusinessKnowledgeCore).not.toHaveBeenCalled();
  });

  it("a refused role check propagates unchanged", async () => {
    vi.mocked(requireMcpBusinessRole).mockRejectedValue(
      new McpToolError("You don't have permission to do that on this business.")
    );
    await expect(runTool(getBusinessKnowledgeTool, {}, AUTH)).rejects.toThrow(/permission/);
  });

  it("declares no whole-document argument (splice-only by construction)", () => {
    const keys = Object.keys(updateBusinessKnowledgeTool.schema).sort();
    expect(keys).toEqual([
      "business_id",
      "confirm_removal",
      "content",
      "mode",
      "section_heading",
      "section_index"
    ]);
  });

  it("returns a staged removal instead of throwing, and writes nothing", async () => {
    vi.mocked(updateBusinessKnowledgeCore).mockResolvedValue({
      ok: false,
      message: "NOTHING HAS CHANGED YET. This edit would remove the following lines:\n- Old line",
      needsConfirmation: true,
      removedLines: ["Old line"]
    });
    const result = (await runTool(
      updateBusinessKnowledgeTool,
      { mode: "replace", section_heading: "Pricing", content: "New line" },
      AUTH
    )) as { updated: boolean; needs_confirmation: boolean; removed_lines: string[] };
    expect(result.updated).toBe(false);
    expect(result.needs_confirmation).toBe(true);
    expect(result.removed_lines).toEqual(["Old line"]);
  });

  it("passes confirm_removal through on the second call", async () => {
    await runTool(
      updateBusinessKnowledgeTool,
      {
        mode: "replace",
        section_heading: "Pricing",
        content: "New line",
        confirm_removal: true
      },
      AUTH
    );
    expect(updateBusinessKnowledgeCore).toHaveBeenLastCalledWith("biz-1", {
      mode: "replace",
      sectionHeading: "Pricing",
      content: "New line",
      confirmRemoval: true
    });
  });
});

describe("get_business_knowledge hold-off (MCP)", () => {
  const CONFLICT_SECTIONS = [
    { index: 0, heading: "Pricing", content: "Our weekly rate is $100/week." },
    { index: 1, heading: "Premium", content: "The premium plan is $200/week." }
  ];

  function priceConflict(): KnowledgeConflictRow {
    return {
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
              source: "identity",
              location: "identity.md",
              excerpt: "$200/week",
              ref: { kind: "identity" }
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
  }

  it("redacts every disputed value and carries the hold-off note while a conflict is open", async () => {
    vi.mocked(listOpenConflicts).mockResolvedValue([priceConflict()] as never);
    vi.mocked(readBusinessKnowledge).mockResolvedValue({
      sections: CONFLICT_SECTIONS,
      total_chars: 100
    });
    const result = (await runTool(getBusinessKnowledgeTool, {}, AUTH)) as {
      sections: { index: number; heading: string | null; content: string }[];
      total_chars: number;
      hold_off_note?: string;
    };
    expect(result.sections[0]?.content).toBe("Our weekly rate is [unconfirmed].");
    expect(result.sections[1]?.content).toBe("The premium plan is [unconfirmed].");
    // "[unconfirmed]" is 4 chars longer than "$100/week" and "$200/week".
    expect(result.total_chars).toBe(108);
    expect(result.hold_off_note).toContain("Do not quote the business's weekly price");
    expect(result.hold_off_note).toContain("say you will confirm it with the owner");
  });

  it("never prints a contested value, in the note or the sections", async () => {
    vi.mocked(listOpenConflicts).mockResolvedValue([priceConflict()] as never);
    vi.mocked(readBusinessKnowledge).mockResolvedValue({
      sections: CONFLICT_SECTIONS,
      total_chars: 100
    });
    const result = (await runTool(getBusinessKnowledgeTool, {}, AUTH)) as {
      sections: { content: string }[];
      hold_off_note?: string;
    };
    const whole = `${result.hold_off_note ?? ""}\n${result.sections.map((s) => s.content).join("\n")}`;
    expect(whole).not.toContain("$100/week");
    expect(whole).not.toContain("$200/week");
  });

  it("redacts a non-money disputed value too", async () => {
    const hoursConflict: KnowledgeConflictRow = {
      ...priceConflict(),
      id: "conflict-2",
      fact_key: "hours",
      fact_label: "hours",
      kind: "hours",
      values: [
        {
          displayValue: "9-5",
          displayValues: ["9-5"],
          normalized: "9-5",
          locations: [
            {
              source: "identity",
              location: "identity.md",
              excerpt: "9-5",
              ref: { kind: "identity" }
            }
          ]
        }
      ]
    };
    vi.mocked(listOpenConflicts).mockResolvedValue([hoursConflict] as never);
    vi.mocked(readBusinessKnowledge).mockResolvedValue({
      sections: [{ index: 0, heading: "Hours", content: "We are open 9-5." }],
      total_chars: 50
    });
    const result = (await runTool(getBusinessKnowledgeTool, {}, AUTH)) as {
      sections: { content: string }[];
      hold_off_note?: string;
    };
    expect(result.sections[0]?.content).toBe("We are open [unconfirmed].");
    expect(result.hold_off_note).toContain("Do not quote the business's hours");
    expect(result.hold_off_note).not.toContain("9-5");
  });

  it("returns the output unchanged with no open conflict", async () => {
    vi.mocked(listOpenConflicts).mockResolvedValue([]);
    const result = (await runTool(getBusinessKnowledgeTool, {}, AUTH)) as {
      sections: unknown[];
      total_chars: number;
      hold_off_note?: string;
    };
    expect(result).toEqual({ sections: SECTIONS, total_chars: 42 });
    expect(result).not.toHaveProperty("hold_off_note");
  });

  it("degrades to the unredacted read when the conflicts read fails", async () => {
    vi.mocked(listOpenConflicts).mockRejectedValue(new Error("db down"));
    vi.mocked(readBusinessKnowledge).mockResolvedValue({
      sections: CONFLICT_SECTIONS,
      total_chars: 100
    });
    const result = (await runTool(getBusinessKnowledgeTool, {}, AUTH)) as {
      sections: { content: string }[];
      total_chars: number;
      hold_off_note?: string;
    };
    expect(result.sections[0]?.content).toBe("Our weekly rate is $100/week.");
    expect(result.total_chars).toBe(100);
    expect(result).not.toHaveProperty("hold_off_note");
  });

  it("degrades to the unredacted read when the conflicts read throws a non-Error", async () => {
    vi.mocked(listOpenConflicts).mockRejectedValue("db down");
    vi.mocked(readBusinessKnowledge).mockResolvedValue({
      sections: CONFLICT_SECTIONS,
      total_chars: 100
    });
    const result = (await runTool(getBusinessKnowledgeTool, {}, AUTH)) as {
      sections: { content: string }[];
      total_chars: number;
      hold_off_note?: string;
    };
    expect(result.sections[0]?.content).toBe("Our weekly rate is $100/week.");
    expect(result.total_chars).toBe(100);
    expect(result).not.toHaveProperty("hold_off_note");
  });
});
