/**
 * MCP connector names on outbound texts. The Oct 23 2026 HQ thread labeled
 * a Grok Bot send "Claude connector".
 */
import { describe, expect, it, vi } from "vitest";
import { connectorClientDisplayName } from "@/lib/mcp/connector-client-name";
import { connectorNamesByOutboundId } from "@/lib/mcp/connector-names";
import { smsSourceLabel } from "@/components/dashboard/sms-source-label";
import { logger } from "@/lib/logger";

vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

describe("connectorClientDisplayName", () => {
  it("keeps a real client name and rejects owner words, blanks, and ids", () => {
    expect(connectorClientDisplayName("Grok Bot")).toBe("Grok Bot");
    expect(connectorClientDisplayName("  Claude \n Desktop  ")).toBe("Claude Desktop");
    expect(connectorClientDisplayName("You")).toBeNull();
    expect(connectorClientDisplayName(" OWNER ")).toBeNull();
    expect(connectorClientDisplayName("me")).toBeNull();
    expect(connectorClientDisplayName("")).toBeNull();
    expect(connectorClientDisplayName("   \n")).toBeNull();
    expect(connectorClientDisplayName(null)).toBeNull();
    expect(connectorClientDisplayName(undefined)).toBeNull();
    expect(connectorClientDisplayName("11111111-1111-4111-8111-111111111111")).toBeNull();
    expect(connectorClientDisplayName("x".repeat(90))).toHaveLength(80);
  });
});

describe("smsSourceLabel", () => {
  it("shows the stored client, ChatGPT for that route, and AI connector otherwise", () => {
    expect(smsSourceLabel("mcp", "Grok Bot")).toBe("Grok Bot");
    expect(smsSourceLabel("mcp_chatgpt", "ChatGPT")).toBe("ChatGPT");
    expect(smsSourceLabel("mcp")).toBe("AI connector");
    expect(smsSourceLabel("mcp", "You")).toBe("AI connector");
    expect(smsSourceLabel("mcp_chatgpt")).toBe("ChatGPT");
    expect(smsSourceLabel("mcp_chatgpt", "You")).toBe("ChatGPT");
    expect(smsSourceLabel("owner_manual")).toBe("You");
    expect(smsSourceLabel(undefined)).toBe("Assistant");
    expect(smsSourceLabel("not-a-source")).toBe("Assistant");
  });
});

describe("connectorNamesByOutboundId", () => {
  function client(result: { data: unknown; error: { message: string } | null }) {
    const from = vi.fn((table: string) => {
      expect(table).toBe("sms_outbound_connector_clients");
      return {
        select: () => ({
          eq: (_col: string, businessId: string) => {
            expect(businessId).toBe("biz-1");
            return {
              in: () => Promise.resolve(result)
            };
          }
        })
      };
    });
    return { db: { from }, from };
  }

  it("does not query when there are no connector rows", async () => {
    const { db, from } = client({ data: [], error: null });
    await expect(connectorNamesByOutboundId(db, "biz-1", [])).resolves.toEqual(new Map());
    expect(from).not.toHaveBeenCalled();
  });

  it("maps sanitized names and drops rows that are not displayable", async () => {
    const { db } = client({
      data: [
        { outbound_log_id: "a", client_name: "Grok Bot" },
        { outbound_log_id: "b", client_name: "You" },
        { outbound_log_id: 4, client_name: "ChatGPT" },
        { client_name: "Claude" }
      ],
      error: null
    });
    const names = await connectorNamesByOutboundId(db, "biz-1", ["a", "b"]);
    expect(names.get("a")).toBe("Grok Bot");
    expect(names.has("b")).toBe(false);
    expect(names.size).toBe(1);
  });

  it("returns an empty map when the lookup fails", async () => {
    const { db } = client({ data: null, error: { message: "permission denied" } });
    await expect(connectorNamesByOutboundId(db, "biz-1", ["a"])).resolves.toEqual(new Map());
    expect(logger.warn).toHaveBeenCalledWith(
      "sms connector client name lookup failed",
      expect.objectContaining({ error: "permission denied" })
    );
  });

  it("treats a null data payload as no names", async () => {
    const { db } = client({ data: null, error: null });
    await expect(connectorNamesByOutboundId(db, "biz-1", ["a"])).resolves.toEqual(new Map());
  });
});
