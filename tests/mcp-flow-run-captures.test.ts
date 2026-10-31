import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/mcp/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/auth")>();
  return {
    ...actual,
    resolveMcpBusinessId: vi.fn(async (_auth, explicit?: string) => explicit ?? "biz-1"),
    requireMcpBusinessRole: vi.fn(async () => "owner")
  };
});

vi.mock("@/lib/ai-flows/db", () => ({
  getAiFlowRun: vi.fn(),
  listAiFlowRunCaptures: vi.fn()
}));

vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }
}));

import { McpToolError, requireMcpBusinessRole } from "@/lib/mcp/auth";
import { getAiFlowRun, listAiFlowRunCaptures } from "@/lib/ai-flows/db";
import { flowTools } from "@/lib/mcp/tools/flows";
import { runMcpTool } from "@/lib/mcp/tooling";
import { logger } from "@/lib/logger";
import { runTool } from "./helpers/run-mcp-tool";

const AUTH = { userId: "user-1", email: "owner@biz.com" };
const BIZ = "11111111-1111-4111-8111-111111111111";
const RUN = "44444444-4444-4444-8444-444444444444";

const tool = flowTools.find((item) => item.name === "get_flow_run_captures");
if (!tool) throw new Error("missing get_flow_run_captures");

function listing(extra: Record<string, unknown> = {}) {
  return {
    run_id: RUN,
    business_id: BIZ,
    expires_in_seconds: 600,
    captures: [],
    image_note: null,
    html_note: null,
    skipped_unrecognized: 0,
    skipped_note: null,
    truncated_note: null,
    images: [] as Array<{ data: string; mimeType: "image/jpeg" }>,
    ...extra
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireMcpBusinessRole).mockResolvedValue("owner");
  vi.mocked(getAiFlowRun).mockResolvedValue({ id: RUN, business_id: BIZ } as never);
  vi.mocked(listAiFlowRunCaptures).mockResolvedValue(listing() as never);
});

describe("get_flow_run_captures", () => {
  it("reads the caller's run and returns an empty capture list", async () => {
    const result = await runTool(tool, { business_id: BIZ, run_id: RUN }, AUTH);
    expect(requireMcpBusinessRole).toHaveBeenCalledWith(AUTH, BIZ, "manage_aiflows");
    expect(getAiFlowRun).toHaveBeenCalledWith(BIZ, RUN);
    expect(listAiFlowRunCaptures).toHaveBeenCalledWith(BIZ, RUN, {
      includeHtml: false,
      includeImage: false,
      includeDebugMax: false
    });
    expect(result).toEqual({
      run_id: RUN,
      business_id: BIZ,
      expires_in_seconds: 600,
      captures: [],
      image_note: null,
      html_note: null,
      skipped_unrecognized: 0,
      skipped_note: null,
      truncated_note: null
    });
  });

  it("passes step, page source, and the screenshot through to the reader", async () => {
    vi.mocked(listAiFlowRunCaptures).mockResolvedValue(
      listing({
        images: [{ data: "QUJD", mimeType: "image/jpeg" }],
        captures: [
          {
            step: 3,
            attempt: null,
            action: null,
            phase: null,
            variant: null,
            screenshot_path: `${BIZ}/${RUN}/step-3.jpg`,
            screenshot_size: 4,
            screenshot_updated_at: "2026-10-01T00:00:00.000Z",
            screenshot_url: "https://signed.example/shot",
            html_path: `${BIZ}/${RUN}/step-3.html`,
            html_size: 5,
            html_updated_at: "2026-10-01T00:00:01.000Z",
            html_url: "https://signed.example/html",
            html: "<p>hi</p>",
            html_truncated: false,
            html_label: "Untrusted third-party page content.",
            manifest_path: null,
            manifest_size: null,
            manifest_updated_at: null,
            manifest_url: null
          }
        ]
      }) as never
    );
    await runTool(
      tool,
      { business_id: BIZ, run_id: RUN, step: 3, include_html: true, include_image: true },
      AUTH
    );
    const result = await runMcpTool(
      tool,
      { business_id: BIZ, run_id: RUN, step: 3, include_html: true, include_image: true },
      AUTH
    );
    expect(listAiFlowRunCaptures).toHaveBeenCalledWith(BIZ, RUN, {
      step: 3,
      includeHtml: true,
      includeImage: true,
      includeDebugMax: false
    });
    expect(result.content[1]).toEqual({ type: "image", data: "QUJD", mimeType: "image/jpeg" });
    expect(result.content[0].text).not.toContain("QUJD");
    expect(result.structuredContent).toMatchObject({
      captures: [expect.objectContaining({ html: "<p>hi</p>", step: 3 })]
    });
    expect(result.structuredContent).not.toHaveProperty("images");
  });

  it("refuses a run that belongs to another business before listing storage", async () => {
    vi.mocked(getAiFlowRun).mockResolvedValue(null);
    await expect(runTool(tool, { business_id: BIZ, run_id: RUN }, AUTH)).rejects.toThrow(
      "Run not found."
    );
    vi.mocked(getAiFlowRun).mockResolvedValue({
      id: RUN,
      business_id: "22222222-2222-4222-8222-222222222222"
    } as never);
    await expect(runTool(tool, { business_id: BIZ, run_id: RUN }, AUTH)).rejects.toThrow(
      "Run not found."
    );
    expect(listAiFlowRunCaptures).not.toHaveBeenCalled();
  });

  it("hides a storage failure and does not log the underlying message", async () => {
    vi.mocked(getAiFlowRun).mockRejectedValue(new Error("service_role key in the message"));
    const result = await runMcpTool(tool, { business_id: BIZ, run_id: RUN }, AUTH);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      "Couldn't read this run's saved screenshots. Try again shortly."
    );
    expect(result.content[0].text).not.toContain("service_role");
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("lets a tool error through unchanged", async () => {
    vi.mocked(requireMcpBusinessRole).mockRejectedValue(new McpToolError("nope"));
    await expect(runTool(tool, { business_id: BIZ, run_id: RUN }, AUTH)).rejects.toThrow("nope");
    expect(getAiFlowRun).not.toHaveBeenCalled();
  });
});
