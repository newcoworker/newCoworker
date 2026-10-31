/**
 * src/lib/mcp/oauth-store.ts. Service-role reads and the compare-and-swap
 * writes. No refresh token or authorization code is stored.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  findMcpOAuthAuthorizationByCodeHash,
  getMcpOAuthAuthorization,
  getMcpOAuthClient,
  getMcpOAuthGrant,
  hasLiveMcpOAuthGrant,
  insertMcpOAuthAuthorization,
  insertMcpOAuthClient,
  insertMcpOAuthGrant,
  listLiveMcpOAuthGrantClients,
  revokeMcpOAuthGrant,
  rotateMcpOAuthGrant,
  touchMcpOAuthGrantExpiry,
  transitionMcpOAuthAuthorization
} from "@/lib/mcp/oauth-store";

type Result = { data: unknown; error: { message: string } | null };

const ops: Array<{ method: string; args: unknown[] }> = [];
let results: Result[] = [];

function builder(result: Result) {
  const b: Record<string, unknown> = {};
  const fluent = ["select", "eq", "is", "in", "limit"] as const;
  for (const name of fluent) {
    b[name] = (...args: unknown[]) => {
      ops.push({ method: name, args });
      return b;
    };
  }
  b.insert = (payload: unknown) => {
    ops.push({ method: "insert", args: [payload] });
    return b;
  };
  b.update = (payload: unknown) => {
    ops.push({ method: "update", args: [payload] });
    return b;
  };
  b.single = () => Promise.resolve(result);
  b.maybeSingle = () => Promise.resolve(result);
  b.then = (resolve: (value: Result) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return b;
}

beforeEach(() => {
  ops.length = 0;
  results = [];
  vi.mocked(createSupabaseServiceClient).mockImplementation(async () => {
    return {
      from: () => builder(results.shift() ?? { data: null, error: null })
    } as never;
  });
});

const CLIENT = {
  id: "c1",
  client_name: "Claude",
  client_uri: "https://claude.ai",
  redirect_uris: ["https://claude.ai/cb"],
  grant_types: ["authorization_code", "refresh_token"],
  token_endpoint_auth_method: "none",
  client_secret_hash: null
};

const AUTH = {
  id: "ncwoa_1",
  client_id: "c1",
  user_id: "u1",
  email: "owner@example.com",
  redirect_uri: "https://claude.ai/cb",
  scope: "openid email",
  resource: null,
  state: "s",
  code_challenge: "chal",
  code_challenge_method: "S256",
  code_hash: null,
  status: "pending",
  expires_at: "2026-10-14T00:00:00.000Z"
};

const GRANT = {
  id: "11111111-1111-4111-8111-111111111111",
  client_id: "c1",
  user_id: "u1",
  email: "owner@example.com",
  scope: "openid email",
  resource: "https://app.example/api/mcp",
  hmac_key_encrypted: "enc",
  counter: "4",
  rotated_at: "2026-10-14T00:00:00.000Z",
  expires_at: "2027-01-12T00:00:00.000Z",
  revoked_at: null
};

describe("clients", () => {
  it("inserts a client and maps the row", async () => {
    results = [{ data: CLIENT, error: null }];
    const row = await insertMcpOAuthClient({
      clientName: "Claude",
      clientUri: "https://claude.ai",
      logoUri: "https://claude.ai/logo.png",
      redirectUris: ["https://claude.ai/cb"],
      grantTypes: ["authorization_code", "refresh_token"],
      tokenEndpointAuthMethod: "none",
      clientSecretHash: null
    });
    expect(row).toMatchObject({ id: "c1", clientName: "Claude", clientSecretHash: null });
    expect(ops.find((op) => op.method === "insert")?.args[0]).toMatchObject({
      logo_uri: "https://claude.ai/logo.png"
    });
  });

  it("throws when the insert returns no row", async () => {
    results = [{ data: null, error: null }];
    await expect(
      insertMcpOAuthClient({
        clientName: null,
        clientUri: null,
        logoUri: null,
        redirectUris: [],
        grantTypes: [],
        tokenEndpointAuthMethod: "none",
        clientSecretHash: null
      })
    ).rejects.toThrow(/insertMcpOAuthClient: no row/);
    results = [{ data: null, error: { message: "dup" } }];
    await expect(
      insertMcpOAuthClient({
        clientName: null,
        clientUri: null,
        logoUri: null,
        redirectUris: [],
        grantTypes: [],
        tokenEndpointAuthMethod: "none",
        clientSecretHash: null
      })
    ).rejects.toThrow(/dup/);
  });

  it("reads a live client and ignores a deleted one", async () => {
    results = [{ data: CLIENT, error: null }];
    const row = await getMcpOAuthClient("c1");
    expect(row?.clientUri).toBe("https://claude.ai");
    expect(ops).toContainEqual({ method: "is", args: ["deleted_at", null] });
    results = [{ data: null, error: null }];
    expect(await getMcpOAuthClient("missing")).toBeNull();
    results = [{ data: null, error: { message: "down" } }];
    await expect(getMcpOAuthClient("c1")).rejects.toThrow(/getMcpOAuthClient: down/);
  });
});

describe("authorizations", () => {
  const pending = {
    id: "ncwoa_1",
    clientId: "c1",
    userId: "u1",
    email: "owner@example.com",
    redirectUri: "https://claude.ai/cb",
    scope: "openid email",
    resource: null,
    state: "s",
    codeChallenge: "chal",
    codeChallengeMethod: "S256",
    codeHash: null,
    status: "pending" as const,
    expiresAt: "2026-10-14T00:00:00.000Z",
    sessionAal: null
  };

  it("inserts, reads, and finds by code hash", async () => {
    results = [{ data: null, error: null }];
    await insertMcpOAuthAuthorization(pending);
    expect(ops.find((op) => op.method === "insert")?.args[0]).toMatchObject({
      client_id: "c1",
      code_hash: null
    });
    results = [{ data: null, error: { message: "insert failed" } }];
    await expect(insertMcpOAuthAuthorization(pending)).rejects.toThrow(/insert failed/);

    results = [{ data: AUTH, error: null }];
    expect((await getMcpOAuthAuthorization("ncwoa_1"))?.status).toBe("pending");
    results = [{ data: null, error: null }];
    expect(await getMcpOAuthAuthorization("missing")).toBeNull();
    results = [{ data: null, error: { message: "read failed" } }];
    await expect(getMcpOAuthAuthorization("ncwoa_1")).rejects.toThrow(/read failed/);

    results = [{ data: { ...AUTH, code_hash: "abc", status: "approved" }, error: null }];
    expect((await findMcpOAuthAuthorizationByCodeHash("abc"))?.codeHash).toBe("abc");
    results = [{ data: null, error: null }];
    expect(await findMcpOAuthAuthorizationByCodeHash("missing")).toBeNull();
    results = [{ data: null, error: { message: "find failed" } }];
    await expect(findMcpOAuthAuthorizationByCodeHash("abc")).rejects.toThrow(/find failed/);
  });

  it("transitions only from the expected status", async () => {
    results = [{ data: { ...AUTH, status: "approved", code_hash: "abc" }, error: null }];
    const approved = await transitionMcpOAuthAuthorization("ncwoa_1", "pending", {
      status: "approved",
      codeHash: "abc"
    });
    expect(approved?.status).toBe("approved");
    expect(ops.find((op) => op.method === "update")?.args[0]).toEqual({
      status: "approved",
      code_hash: "abc"
    });

    ops.length = 0;
    results = [{ data: { ...AUTH, status: "denied" }, error: null }];
    await transitionMcpOAuthAuthorization("ncwoa_1", "pending", { status: "denied" });
    expect(ops.find((op) => op.method === "update")?.args[0]).toEqual({ status: "denied" });

    ops.length = 0;
    results = [{ data: { ...AUTH, status: "approved", session_aal: "aal2" }, error: null }];
    const mfa = await transitionMcpOAuthAuthorization("ncwoa_1", "pending", {
      status: "approved",
      sessionAal: "aal2"
    });
    expect(mfa?.sessionAal).toBe("aal2");
    expect(ops.find((op) => op.method === "update")?.args[0]).toEqual({
      status: "approved",
      session_aal: "aal2"
    });

    ops.length = 0;
    results = [{ data: { ...AUTH, status: "approved", session_aal: null }, error: null }];
    const unknown = await transitionMcpOAuthAuthorization("ncwoa_1", "pending", {
      status: "approved",
      sessionAal: null
    });
    expect(unknown?.sessionAal).toBeNull();
    expect(ops.find((op) => op.method === "update")?.args[0]).toEqual({
      status: "approved",
      session_aal: null
    });

    results = [{ data: null, error: null }];
    expect(await transitionMcpOAuthAuthorization("ncwoa_1", "pending", { status: "consumed" })).toBeNull();
    results = [{ data: null, error: { message: "transition failed" } }];
    await expect(
      transitionMcpOAuthAuthorization("ncwoa_1", "approved", { status: "consumed" })
    ).rejects.toThrow(/transition failed/);
  });
});

describe("grants", () => {
  it("inserts and reads, coercing a bigint counter", async () => {
    results = [{ data: GRANT, error: null }];
    const row = await insertMcpOAuthGrant({
      clientId: "c1",
      userId: "u1",
      email: "owner@example.com",
      scope: "openid email",
      resource: "https://app.example/api/mcp",
      hmacKeyEncrypted: "enc",
      counter: 1,
      rotatedAt: GRANT.rotated_at,
      expiresAt: GRANT.expires_at
    });
    expect(row.counter).toBe(4);
    results = [{ data: null, error: null }];
    await expect(
      insertMcpOAuthGrant({
        clientId: "c1",
        userId: "u1",
        email: "owner@example.com",
        scope: "openid email",
        resource: null,
        hmacKeyEncrypted: "enc",
        counter: 1,
        rotatedAt: GRANT.rotated_at,
        expiresAt: GRANT.expires_at
      })
    ).rejects.toThrow(/no row/);
    results = [{ data: null, error: { message: "insert grant failed" } }];
    await expect(
      insertMcpOAuthGrant({
        clientId: "c1",
        userId: "u1",
        email: "owner@example.com",
        scope: "openid email",
        resource: null,
        hmacKeyEncrypted: "enc",
        counter: 1,
        rotatedAt: GRANT.rotated_at,
        expiresAt: GRANT.expires_at
      })
    ).rejects.toThrow(/insert grant failed/);

    results = [{ data: GRANT, error: null }];
    expect((await getMcpOAuthGrant(GRANT.id))?.counter).toBe(4);
    results = [{ data: null, error: null }];
    expect(await getMcpOAuthGrant("missing")).toBeNull();
    results = [{ data: null, error: { message: "grant read failed" } }];
    await expect(getMcpOAuthGrant(GRANT.id)).rejects.toThrow(/grant read failed/);
  });

  it("rotates with compare-and-swap and slides expiry", async () => {
    results = [{ data: { ...GRANT, counter: 5 }, error: null }];
    const rotated = await rotateMcpOAuthGrant(GRANT.id, 4, {
      counter: 5,
      rotatedAt: GRANT.rotated_at,
      expiresAt: GRANT.expires_at
    });
    expect(rotated?.counter).toBe(5);
    expect(ops).toContainEqual({ method: "is", args: ["revoked_at", null] });
    results = [{ data: null, error: null }];
    expect(
      await rotateMcpOAuthGrant(GRANT.id, 4, {
        counter: 5,
        rotatedAt: GRANT.rotated_at,
        expiresAt: GRANT.expires_at
      })
    ).toBeNull();
    results = [{ data: null, error: { message: "rotate failed" } }];
    await expect(
      rotateMcpOAuthGrant(GRANT.id, 4, {
        counter: 5,
        rotatedAt: GRANT.rotated_at,
        expiresAt: GRANT.expires_at
      })
    ).rejects.toThrow(/rotate failed/);

    results = [{ data: null, error: null }];
    await touchMcpOAuthGrantExpiry(GRANT.id, GRANT.expires_at);
    results = [{ data: null, error: { message: "touch failed" } }];
    await expect(touchMcpOAuthGrantExpiry(GRANT.id, GRANT.expires_at)).rejects.toThrow(/touch failed/);
  });

  it("revokes only a live grant", async () => {
    results = [{ data: [{ id: GRANT.id }], error: null }];
    expect(await revokeMcpOAuthGrant(GRANT.id, GRANT.rotated_at)).toBe(true);
    results = [{ data: [], error: null }];
    expect(await revokeMcpOAuthGrant(GRANT.id, GRANT.rotated_at)).toBe(false);
    results = [{ data: null, error: null }];
    expect(await revokeMcpOAuthGrant(GRANT.id, GRANT.rotated_at)).toBe(false);
    results = [{ data: null, error: { message: "revoke failed" } }];
    await expect(revokeMcpOAuthGrant(GRANT.id, GRANT.rotated_at)).rejects.toThrow(/revoke failed/);
  });

  it("lists live grants with the client name, and reports a missing client", async () => {
    results = [{ data: [], error: null }];
    expect(await listLiveMcpOAuthGrantClients("u1")).toEqual([]);
    results = [{ data: null, error: null }];
    expect(await listLiveMcpOAuthGrantClients("u1")).toEqual([]);

    results = [
      {
        data: [
          { id: "g1", client_id: "c1" },
          { id: "g2", client_id: "c-missing" }
        ],
        error: null
      },
      { data: [{ id: "c1", client_name: "Claude", client_uri: "https://claude.ai" }], error: null }
    ];
    expect(await listLiveMcpOAuthGrantClients("u1")).toEqual([
      { grantId: "g1", clientName: "Claude", clientUri: "https://claude.ai" },
      { grantId: "g2", clientName: null, clientUri: null }
    ]);

    results = [
      { data: [{ id: "g1", client_id: "c1" }], error: null },
      { data: null, error: null }
    ];
    expect(await listLiveMcpOAuthGrantClients("u1")).toEqual([
      { grantId: "g1", clientName: null, clientUri: null }
    ]);

    results = [{ data: null, error: { message: "list failed" } }];
    await expect(listLiveMcpOAuthGrantClients("u1")).rejects.toThrow(/list failed/);
    results = [
      { data: [{ id: "g1", client_id: "c1" }], error: null },
      { data: null, error: { message: "clients failed" } }
    ];
    await expect(listLiveMcpOAuthGrantClients("u1")).rejects.toThrow(/clients failed/);
  });

  it("reports whether a live grant exists", async () => {
    results = [{ data: [{ id: "g1" }], error: null }];
    expect(await hasLiveMcpOAuthGrant("u1", "c1")).toBe(true);
    results = [{ data: [], error: null }];
    expect(await hasLiveMcpOAuthGrant("u1", "c1")).toBe(false);
    results = [{ data: null, error: null }];
    expect(await hasLiveMcpOAuthGrant("u1", "c1")).toBe(false);
    results = [{ data: null, error: { message: "has failed" } }];
    await expect(hasLiveMcpOAuthGrant("u1", "c1")).rejects.toThrow(/has failed/);
  });
});
