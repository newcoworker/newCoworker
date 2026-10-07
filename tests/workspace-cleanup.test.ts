import { beforeEach, describe, expect, it, vi } from "vitest";

const { createClientMock, loggerWarnMock } = vi.hoisted(() => ({
  createClientMock: vi.fn(),
  loggerWarnMock: vi.fn()
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: createClientMock
}));
vi.mock("@/lib/logger", () => ({
  logger: { warn: loggerWarnMock, info: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

import { deleteWorkspaceConnectionsForBusiness } from "@/lib/workspace/cleanup";

function client(result: { error: { message: string } | null } | "throw") {
  const eq = vi.fn(async () => {
    if (result === "throw") throw new Error("db down");
    return result;
  });
  return {
    from: vi.fn(() => ({
      delete: vi.fn(() => ({ eq }))
    })),
    eq
  };
}

describe("deleteWorkspaceConnectionsForBusiness", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("deletes every workspace row for the business and does not throw", async () => {
    const db = client({ error: null });
    await expect(deleteWorkspaceConnectionsForBusiness("biz-1", db as never)).resolves.toBeUndefined();
    expect(db.from).toHaveBeenCalledWith("workspace_oauth_connections");
    expect(db.eq).toHaveBeenCalledWith("business_id", "biz-1");
    expect(loggerWarnMock).not.toHaveBeenCalled();
  });

  it("warns and continues when the delete returns an error", async () => {
    const db = client({ error: { message: "rls" } });
    await expect(deleteWorkspaceConnectionsForBusiness("biz-1", db as never)).resolves.toBeUndefined();
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "workspace cleanup: row delete failed",
      expect.objectContaining({ businessId: "biz-1", error: "rls" })
    );
  });

  it("warns and continues when the client throws", async () => {
    const db = client("throw");
    await expect(deleteWorkspaceConnectionsForBusiness("biz-1", db as never)).resolves.toBeUndefined();
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "workspace cleanup failed",
      expect.objectContaining({ businessId: "biz-1", error: "db down" })
    );
  });

  it("uses the service client when none is injected", async () => {
    const db = client({ error: null });
    createClientMock.mockResolvedValue(db);
    await deleteWorkspaceConnectionsForBusiness("biz-2");
    expect(createClientMock).toHaveBeenCalled();
    expect(db.eq).toHaveBeenCalledWith("business_id", "biz-2");
  });

  it("warns when the default client throws a non-Error", async () => {
    createClientMock.mockRejectedValue("nope");
    await expect(deleteWorkspaceConnectionsForBusiness("biz-3")).resolves.toBeUndefined();
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "workspace cleanup failed",
      expect.objectContaining({ businessId: "biz-3", error: "nope" })
    );
  });
});
