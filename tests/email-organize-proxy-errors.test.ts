/**
 * organize.ts error paths, exercised through the real workspace proxy and the
 * real direct transport against a mocked fetch.
 *
 * The proxy throws on any non-2xx and the status wrapper turns that throw
 * back into `{ status, data }`. Mocking the proxy to return `{ status: 403 }`
 * would hide a producer that cannot emit that shape. Fetch is the only mock
 * below the function under test.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockGetConn = vi.hoisted(() => vi.fn());
const mockGetByNangoIds = vi.hoisted(() => vi.fn());
const fetchMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/db/workspace-oauth-connections", () => ({
  getWorkspaceOAuthConnection: mockGetConn,
  getWorkspaceOAuthConnectionByNangoIds: mockGetByNangoIds
}));
vi.mock("@/lib/db/email-log", () => ({
  organizeTenantEmailLog: vi.fn(),
  softDeleteEmailLogEntry: vi.fn()
}));
vi.mock("@/lib/google/client", () => ({
  getGoogleAccessToken: vi.fn(async () => "google-token")
}));
vi.mock("@/lib/microsoft/client", () => ({
  getMicrosoftAccessToken: vi.fn(async () => "ms-token")
}));

import { organizeMessage } from "@/lib/email/organize";

const BIZ = "00000000-0000-4000-8000-000000000001";
const CONN = "00000000-0000-4000-8000-000000000003";

function httpResponse(status: number, data: unknown = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(data)
  };
}

function conn(providerConfigKey: string, connectionId: string) {
  return {
    id: CONN,
    connection_id: connectionId,
    provider_config_key: providerConfigKey,
    transport: "direct",
    is_active: true
  };
}

describe("organizeMessage surfaces provider failures as structured details", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    mockGetConn.mockReset();
    mockGetByNangoIds.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    mockGetByNangoIds.mockResolvedValue(conn("google-mail", "direct:g"));
  });

  it("reports a scope-denied Gmail modify as gmail_modify_failed:403", async () => {
    mockGetConn.mockResolvedValue(conn("google-mail", "direct:g"));
    fetchMock.mockResolvedValueOnce(
      httpResponse(403, { error: { code: 403, message: "Insufficient Permission" } })
    );

    await expect(
      organizeMessage({
        businessId: BIZ,
        connectionId: CONN,
        messageId: "msg-1",
        actions: { markRead: true }
      })
    ).resolves.toEqual({ ok: false, detail: "gmail_modify_failed:403" });
  });

  it("reports a failed Gmail trash as gmail_trash_failed:500", async () => {
    mockGetConn.mockResolvedValue(conn("google-mail", "direct:g"));
    fetchMock.mockResolvedValueOnce(httpResponse(500));

    await expect(
      organizeMessage({
        businessId: BIZ,
        connectionId: CONN,
        messageId: "msg-1",
        actions: { trash: true }
      })
    ).resolves.toEqual({ ok: false, detail: "gmail_trash_failed:500" });
  });

  it("reports a failed Gmail label list as gmail_labels_list_failed:429", async () => {
    mockGetConn.mockResolvedValue(conn("google-mail", "direct:g"));
    fetchMock.mockResolvedValueOnce(httpResponse(429));

    await expect(
      organizeMessage({
        businessId: BIZ,
        connectionId: CONN,
        messageId: "msg-1",
        actions: { addLabels: ["Sales"] }
      })
    ).resolves.toEqual({ ok: false, detail: "gmail_labels_list_failed:429" });
  });

  it("reports a failed Gmail label create with the label name and status", async () => {
    mockGetConn.mockResolvedValue(conn("google-mail", "direct:g"));
    fetchMock
      .mockResolvedValueOnce(httpResponse(200, { labels: [] }))
      .mockResolvedValueOnce(httpResponse(400));

    await expect(
      organizeMessage({
        businessId: BIZ,
        connectionId: CONN,
        messageId: "msg-1",
        actions: { addLabels: ["Sales"] }
      })
    ).resolves.toEqual({ ok: false, detail: "gmail_label_create_failed:Sales:400" });
  });

  it("turns an Outlook 403 into the reconnect hint rather than a raw failure", async () => {
    mockGetByNangoIds.mockResolvedValue(conn("outlook", "direct:ol"));
    mockGetConn.mockResolvedValue(conn("outlook", "direct:ol"));
    fetchMock.mockResolvedValueOnce(httpResponse(403));

    await expect(
      organizeMessage({
        businessId: BIZ,
        connectionId: CONN,
        messageId: "AAMk",
        actions: { markRead: true }
      })
    ).resolves.toEqual({ ok: false, detail: "outlook_reconnect_required" });
  });

  it("reports a rate-limited Outlook patch as outlook_patch_failed:429", async () => {
    mockGetByNangoIds.mockResolvedValue(conn("outlook", "direct:ol"));
    mockGetConn.mockResolvedValue(conn("outlook", "direct:ol"));
    fetchMock.mockResolvedValueOnce(httpResponse(429));

    await expect(
      organizeMessage({
        businessId: BIZ,
        connectionId: CONN,
        messageId: "AAMk",
        actions: { markRead: true }
      })
    ).resolves.toEqual({ ok: false, detail: "outlook_patch_failed:429" });
  });

  it("reports a failed Outlook categories read without patching a blank merge base", async () => {
    mockGetByNangoIds.mockResolvedValue(conn("outlook", "direct:ol"));
    mockGetConn.mockResolvedValue(conn("outlook", "direct:ol"));
    fetchMock.mockResolvedValueOnce(httpResponse(500));

    await expect(
      organizeMessage({
        businessId: BIZ,
        connectionId: CONN,
        messageId: "AAMk",
        actions: { addLabels: ["Z"] }
      })
    ).resolves.toEqual({ ok: false, detail: "outlook_categories_get_failed:500" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("falls through to the folder scan when the well-known folder 404s", async () => {
    mockGetByNangoIds.mockResolvedValue(conn("outlook", "direct:ol"));
    mockGetConn.mockResolvedValue(conn("outlook", "direct:ol"));
    fetchMock
      .mockResolvedValueOnce(httpResponse(404))
      .mockResolvedValueOnce(
        httpResponse(200, { value: [{ id: "folder-archive", displayName: "Archive" }] })
      )
      .mockResolvedValueOnce(httpResponse(200, {}));

    await expect(
      organizeMessage({
        businessId: BIZ,
        connectionId: CONN,
        messageId: "AAMk",
        actions: { archive: true }
      })
    ).resolves.toEqual({ ok: true, provider: "microsoft" });
    const last = fetchMock.mock.calls.at(-1) as [string, RequestInit];
    expect(last[0]).toContain("/v1.0/me/messages/AAMk/move");
    expect(last[1].body).toBe(JSON.stringify({ destinationId: "folder-archive" }));
  });

  it("lets a transport failure with no response keep throwing", async () => {
    mockGetConn.mockResolvedValue(conn("google-mail", "direct:g"));
    fetchMock.mockRejectedValueOnce(new Error("socket hang up"));

    await expect(
      organizeMessage({
        businessId: BIZ,
        connectionId: CONN,
        messageId: "msg-1",
        actions: { markRead: true }
      })
    ).rejects.toThrow("Provider unreachable");
  });
});
