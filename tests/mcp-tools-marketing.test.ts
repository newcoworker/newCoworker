/**
 * Marketing MCP tools: Smart Lists (saved segments) and email campaign
 * drafts. DB cores and the plan gate are mocked; handler output is checked
 * against each outputSchema by runTool, the same check the SDK runs.
 *
 * The load-bearing assertions: a created campaign is an unsent draft with
 * no status/send_at written, the plan gate creates nothing, and role bars
 * mirror the dashboard routes (staff may list segments, writes and
 * campaigns need manage_settings).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("@/lib/mcp/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/auth")>();
  return {
    ...actual,
    resolveMcpBusinessId: vi.fn(
      async (_auth: unknown, explicit?: string) =>
        explicit ?? "11111111-1111-4111-8111-111111111111"
    ),
    requireMcpBusinessRole: vi.fn(async () => "owner")
  };
});

vi.mock("@/lib/segments/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/segments/db")>();
  return {
    ...actual,
    listContactSegments: vi.fn(),
    createContactSegment: vi.fn(),
    updateContactSegment: vi.fn()
  };
});

vi.mock("@/lib/campaigns/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/campaigns/db")>();
  return {
    ...actual,
    listEmailCampaigns: vi.fn(),
    insertEmailCampaign: vi.fn()
  };
});

vi.mock("@/lib/plans/marketing-automation", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/plans/marketing-automation")>();
  return {
    ...actual,
    marketingAutomationAllowedForBusiness: vi.fn(async () => true)
  };
});

import { insertEmailCampaign, listEmailCampaigns, type EmailCampaignRow } from "@/lib/campaigns/db";
import { McpToolError, requireMcpBusinessRole } from "@/lib/mcp/auth";
import { marketingTools } from "@/lib/mcp/tools/marketing";
import {
  MARKETING_AUTOMATION_UPGRADE_MESSAGE,
  marketingAutomationAllowedForBusiness
} from "@/lib/plans/marketing-automation";
import type { ContactSegment } from "@/lib/segments/core";
import {
  SegmentError,
  createContactSegment,
  listContactSegments,
  updateContactSegment
} from "@/lib/segments/db";
import { runTool } from "./helpers/run-mcp-tool";

const BIZ = "11111111-1111-4111-8111-111111111111";
const SEGMENT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const AUTH = { userId: "user-1", email: "owner@biz.com" };
const DENIED =
  "You don't have permission to do that on this business. Ask the business owner to adjust your team role.";

function tool(name: string) {
  const found = marketingTools.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
}

function segment(over: Partial<ContactSegment> = {}): ContactSegment {
  return {
    id: SEGMENT,
    businessId: BIZ,
    name: "VIP customers",
    filters: { tagsAny: ["vip"] },
    position: 0,
    actionTag: null,
    actionEnabled: false,
    lastAppliedAt: null,
    ...over
  };
}

function campaign(over: Partial<EmailCampaignRow> = {}): EmailCampaignRow {
  return {
    id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    business_id: BIZ,
    subject: "Spring sale",
    body_md: "Hello **friend**",
    audience_tag: "vip",
    exclude_tag: "",
    include_closed: false,
    status: "draft",
    send_at: null,
    started_at: null,
    snapshotted_at: null,
    completed_at: null,
    recipients_total: 0,
    recipients_sent: 0,
    recipients_failed: 0,
    recipients_skipped: 0,
    created_at: "2026-12-22T00:00:00.000Z",
    updated_at: "2026-12-22T00:00:00.000Z",
    ...over
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireMcpBusinessRole).mockResolvedValue("owner");
  vi.mocked(marketingAutomationAllowedForBusiness).mockResolvedValue(true);
});

describe("list_segments", () => {
  it("lists segments with a filter summary at the view_dashboard bar", async () => {
    vi.mocked(listContactSegments).mockResolvedValue([
      segment(),
      segment({ id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", name: "Everyone", filters: {} })
    ]);
    const result = (await runTool(tool("list_segments"), {}, AUTH)) as {
      segments: Array<Record<string, unknown>>;
    };
    expect(requireMcpBusinessRole).toHaveBeenCalledWith(AUTH, BIZ, "view_dashboard");
    expect(result.segments).toHaveLength(2);
    expect(result.segments[0]).toMatchObject({
      id: SEGMENT,
      name: "VIP customers",
      filters: { tagsAny: ["vip"] },
      summary: "tags: vip"
    });
    expect(result.segments[1].summary).toBe("all contacts");
  });

  it("propagates a role denial", async () => {
    vi.mocked(requireMcpBusinessRole).mockRejectedValue(new McpToolError(DENIED));
    await expect(runTool(tool("list_segments"), {}, AUTH)).rejects.toThrow(DENIED);
    expect(listContactSegments).not.toHaveBeenCalled();
  });
});

describe("create_segment", () => {
  it("creates with filters at the manage_settings bar", async () => {
    vi.mocked(createContactSegment).mockResolvedValue(segment());
    const result = (await runTool(
      tool("create_segment"),
      { name: "VIP customers", filters: { tagsAny: ["vip"] } },
      AUTH
    )) as { segment: Record<string, unknown> };
    expect(requireMcpBusinessRole).toHaveBeenCalledWith(AUTH, BIZ, "manage_settings");
    expect(createContactSegment).toHaveBeenCalledWith(BIZ, "VIP customers", {
      tagsAny: ["vip"]
    });
    expect(result.segment.name).toBe("VIP customers");
  });

  it("defaults omitted filters to all contacts", async () => {
    vi.mocked(createContactSegment).mockResolvedValue(segment({ filters: {} }));
    await runTool(tool("create_segment"), { name: "Everyone" }, AUTH);
    expect(createContactSegment).toHaveBeenCalledWith(BIZ, "Everyone", {});
  });

  it("rejects invalid filters at the schema, before any write", () => {
    const schema = z.object(tool("create_segment").schema);
    expect(schema.safeParse({ name: "X", filters: { bogus: 1 } }).success).toBe(false);
    expect(
      schema.safeParse({ name: "X", filters: { lastInteractionWithinDays: 0 } }).success
    ).toBe(false);
    expect(schema.safeParse({ name: "X", filters: { type: "lead" } }).success).toBe(false);
    expect(schema.safeParse({ name: "", filters: {} }).success).toBe(false);
  });

  it("maps duplicate and limit SegmentErrors to tool errors", async () => {
    vi.mocked(createContactSegment).mockRejectedValue(
      new SegmentError("duplicate", 'A list named "VIP customers" already exists.')
    );
    await expect(
      runTool(tool("create_segment"), { name: "VIP customers" }, AUTH)
    ).rejects.toThrow('A list named "VIP customers" already exists.');

    vi.mocked(createContactSegment).mockRejectedValue(
      new SegmentError("limit", "A business can have at most 20 smart lists.")
    );
    await expect(
      runTool(tool("create_segment"), { name: "One more" }, AUTH)
    ).rejects.toThrow("at most 20 smart lists");
  });

  it("rethrows non-segment failures untouched", async () => {
    vi.mocked(createContactSegment).mockRejectedValue(new Error("db down"));
    await expect(
      runTool(tool("create_segment"), { name: "VIP customers" }, AUTH)
    ).rejects.toThrow("db down");
  });

  it("propagates a role denial for writes", async () => {
    vi.mocked(requireMcpBusinessRole).mockRejectedValue(new McpToolError(DENIED));
    await expect(
      runTool(tool("create_segment"), { name: "VIP customers" }, AUTH)
    ).rejects.toThrow(DENIED);
    expect(createContactSegment).not.toHaveBeenCalled();
  });
});

describe("update_segment", () => {
  it("renames and replaces filters", async () => {
    vi.mocked(updateContactSegment).mockResolvedValue(
      segment({ name: "VIPs", filters: { neverContacted: true } })
    );
    const result = (await runTool(
      tool("update_segment"),
      { id: SEGMENT, name: "VIPs", filters: { neverContacted: true } },
      AUTH
    )) as { segment: Record<string, unknown> };
    expect(requireMcpBusinessRole).toHaveBeenCalledWith(AUTH, BIZ, "manage_settings");
    expect(updateContactSegment).toHaveBeenCalledWith(BIZ, SEGMENT, {
      name: "VIPs",
      filters: { neverContacted: true }
    });
    expect(result.segment.name).toBe("VIPs");
  });

  it("passes only the supplied field", async () => {
    vi.mocked(updateContactSegment).mockResolvedValue(segment({ name: "VIPs" }));
    await runTool(tool("update_segment"), { id: SEGMENT, name: "VIPs" }, AUTH);
    expect(updateContactSegment).toHaveBeenCalledWith(BIZ, SEGMENT, { name: "VIPs" });
  });

  it("replaces filters alone without touching the name", async () => {
    vi.mocked(updateContactSegment).mockResolvedValue(
      segment({ filters: { createdWithinDays: 7 } })
    );
    await runTool(
      tool("update_segment"),
      { id: SEGMENT, filters: { createdWithinDays: 7 } },
      AUTH
    );
    expect(updateContactSegment).toHaveBeenCalledWith(BIZ, SEGMENT, {
      filters: { createdWithinDays: 7 }
    });
  });

  it("refuses an update with nothing to change", async () => {
    await expect(runTool(tool("update_segment"), { id: SEGMENT }, AUTH)).rejects.toThrow(
      "Nothing to update; set name and/or filters."
    );
    expect(updateContactSegment).not.toHaveBeenCalled();
  });

  it("reports a nonexistent segment honestly", async () => {
    vi.mocked(updateContactSegment).mockRejectedValue(
      new SegmentError("not_found", "Smart list not found.")
    );
    await expect(
      runTool(tool("update_segment"), { id: SEGMENT, name: "VIPs" }, AUTH)
    ).rejects.toThrow("Smart list not found.");
  });

  it("propagates a role denial for writes", async () => {
    vi.mocked(requireMcpBusinessRole).mockRejectedValue(new McpToolError(DENIED));
    await expect(
      runTool(tool("update_segment"), { id: SEGMENT, name: "VIPs" }, AUTH)
    ).rejects.toThrow(DENIED);
    expect(updateContactSegment).not.toHaveBeenCalled();
  });
});

describe("list_email_campaigns", () => {
  it("lists campaigns without bodies, capped with a total", async () => {
    const rows = Array.from({ length: 55 }, (_, i) =>
      campaign({ id: `id-${i}`, subject: `Campaign ${i}` })
    );
    vi.mocked(listEmailCampaigns).mockResolvedValue(rows);
    const result = (await runTool(tool("list_email_campaigns"), {}, AUTH)) as {
      campaigns: Array<Record<string, unknown>>;
      total: number;
    };
    expect(requireMcpBusinessRole).toHaveBeenCalledWith(AUTH, BIZ, "manage_settings");
    expect(result.total).toBe(55);
    expect(result.campaigns).toHaveLength(50);
    expect(result.campaigns[0]).toMatchObject({
      subject: "Campaign 0",
      audienceTag: "vip",
      status: "draft",
      sendAt: null
    });
    expect(result.campaigns[0]).not.toHaveProperty("bodyMd");
    expect(result.campaigns[0]).not.toHaveProperty("body_md");
  });

  it("propagates a role denial", async () => {
    vi.mocked(requireMcpBusinessRole).mockRejectedValue(new McpToolError(DENIED));
    await expect(runTool(tool("list_email_campaigns"), {}, AUTH)).rejects.toThrow(DENIED);
    expect(listEmailCampaigns).not.toHaveBeenCalled();
  });
});

describe("create_email_campaign_draft", () => {
  it("creates an unsent draft with no status or send_at written", async () => {
    vi.mocked(insertEmailCampaign).mockResolvedValue(campaign());
    const result = (await runTool(
      tool("create_email_campaign_draft"),
      { subject: "Spring sale", bodyMd: "Hello **friend**", audienceTag: "vip" },
      AUTH
    )) as { campaign: Record<string, unknown>; note: string };
    expect(requireMcpBusinessRole).toHaveBeenCalledWith(AUTH, BIZ, "manage_settings");
    expect(insertEmailCampaign).toHaveBeenCalledWith({
      business_id: BIZ,
      subject: "Spring sale",
      body_md: "Hello **friend**",
      audience_tag: "vip",
      exclude_tag: "",
      include_closed: false
    });
    const written = vi.mocked(insertEmailCampaign).mock.calls[0][0];
    expect(written).not.toHaveProperty("status");
    expect(written).not.toHaveProperty("send_at");
    expect(result.campaign).toMatchObject({ status: "draft", sendAt: null });
    expect(result.note).toContain("Nothing was sent or scheduled");
  });

  it("passes the audience subtractions through when supplied", async () => {
    vi.mocked(insertEmailCampaign).mockResolvedValue(
      campaign({ exclude_tag: "staff", include_closed: true })
    );
    await runTool(
      tool("create_email_campaign_draft"),
      {
        subject: "Spring sale",
        bodyMd: "Hello",
        excludeTag: "staff",
        includeClosed: true
      },
      AUTH
    );
    expect(insertEmailCampaign).toHaveBeenCalledWith(
      expect.objectContaining({
        audience_tag: "",
        exclude_tag: "staff",
        include_closed: true
      })
    );
  });

  it("has no send or schedule input in its schema", () => {
    const keys = Object.keys(tool("create_email_campaign_draft").schema);
    for (const banned of ["sendAt", "send_at", "schedule", "send", "status"]) {
      expect(keys).not.toContain(banned);
    }
    // A model-supplied sendAt is stripped by the object parse, never read.
    const parsed = z
      .object(tool("create_email_campaign_draft").schema)
      .parse({ subject: "S", bodyMd: "B", sendAt: "2027-01-01T00:00:00Z" });
    expect(parsed).not.toHaveProperty("sendAt");
  });

  it("plan gate denial creates nothing and returns the upgrade message", async () => {
    vi.mocked(marketingAutomationAllowedForBusiness).mockResolvedValue(false);
    await expect(
      runTool(
        tool("create_email_campaign_draft"),
        { subject: "Spring sale", bodyMd: "Hello" },
        AUTH
      )
    ).rejects.toThrow(MARKETING_AUTOMATION_UPGRADE_MESSAGE);
    expect(insertEmailCampaign).not.toHaveBeenCalled();
  });

  it("rejects empty subject or body at the schema", () => {
    const schema = z.object(tool("create_email_campaign_draft").schema);
    expect(schema.safeParse({ subject: "", bodyMd: "B" }).success).toBe(false);
    expect(schema.safeParse({ subject: "S", bodyMd: "  " }).success).toBe(false);
  });

  it("propagates a role denial and creates nothing", async () => {
    vi.mocked(requireMcpBusinessRole).mockRejectedValue(new McpToolError(DENIED));
    await expect(
      runTool(
        tool("create_email_campaign_draft"),
        { subject: "Spring sale", bodyMd: "Hello" },
        AUTH
      )
    ).rejects.toThrow(DENIED);
    expect(insertEmailCampaign).not.toHaveBeenCalled();
  });
});

describe("write rate limit", () => {
  it("refuses a burst of marketing writes for one business", async () => {
    vi.mocked(createContactSegment).mockResolvedValue(segment());
    const burstBiz = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    for (let i = 0; i < 20; i += 1) {
      await runTool(
        tool("create_segment"),
        { business_id: burstBiz, name: `List ${i}` },
        AUTH
      );
    }
    await expect(
      runTool(tool("create_segment"), { business_id: burstBiz, name: "One too many" }, AUTH)
    ).rejects.toThrow("Too many marketing edits");
  });
});
