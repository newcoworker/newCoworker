/**
 * src/lib/mcp/oauth-flow.ts. Registration, consent, code exchange, and
 * refresh. An older refresh counter stays valid. It does not revoke the grant.
 */
import { createHash } from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/integrations/secrets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/integrations/secrets")>();
  return {
    encryptIntegrationSecret(value: string | null | undefined) {
      const flags = globalThis as { __mcpEncrypt?: "null" | "passthrough" };
      if (flags.__mcpEncrypt === "null") return null;
      if (flags.__mcpEncrypt === "passthrough") return value ? `plain:${value}` : null;
      return actual.encryptIntegrationSecret(value);
    },
    decryptIntegrationSecret(value: string | null | undefined) {
      if (typeof value === "string" && value.startsWith("plain:")) return value.slice("plain:".length);
      return actual.decryptIntegrationSecret(value);
    }
  };
});

import { decryptIntegrationSecret } from "@/lib/integrations/secrets";
import {
  authorizationServerMetadata,
  beginMcpAuthorization,
  clientCredentialsFromRequest,
  decideMcpAuthorization,
  handleMcpRevocationRequest,
  handleMcpTokenRequest,
  loadMcpConsent,
  readOAuthFormBody,
  registerInputFromJson,
  registerMcpOAuthClient,
  revokeStoredMcpOAuthGrants,
  supabaseMcpOAuthRepo,
  type McpOAuthRepo
} from "@/lib/mcp/oauth-flow";
import type {
  McpOAuthAuthorizationRow,
  McpOAuthClientRow,
  McpOAuthGrantRow
} from "@/lib/mcp/oauth-store";
import { formatRefreshToken, parseRefreshToken, sha256Hex, verifyIssuedMcpAccessToken } from "@/lib/mcp/oauth-tokens";

const NOW = Date.parse("2026-10-13T12:00:00.000Z");
const USER = { userId: "user-1", email: "owner@example.com" };
const REDIRECT = "https://client.example/callback";

type Race = "replay" | "revoked" | "expired" | "stuck" | "blank-key" | "gone" | null;

function memory() {
  const clients = new Map<string, McpOAuthClientRow>();
  const auths = new Map<string, McpOAuthAuthorizationRow>();
  const grants = new Map<string, McpOAuthGrantRow>();
  let race: Race = null;
  let findOverride: { row: McpOAuthAuthorizationRow | null } | null = null;
  let failTransition = false;
  let seq = 0;

  const repo: McpOAuthRepo = {
    async insertClient(input) {
      seq += 1;
      const row: McpOAuthClientRow = {
        id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
        clientName: input.clientName,
        clientUri: input.clientUri,
        redirectUris: input.redirectUris,
        grantTypes: input.grantTypes,
        tokenEndpointAuthMethod: input.tokenEndpointAuthMethod,
        clientSecretHash: input.clientSecretHash
      };
      clients.set(row.id, row);
      return row;
    },
    async getClient(id) {
      return clients.get(id) ?? null;
    },
    async insertAuthorization(row) {
      auths.set(row.id, { ...row });
    },
    async getAuthorization(id) {
      const row = auths.get(id);
      return row ? { ...row } : null;
    },
    async findAuthorizationByCodeHash(hash) {
      if (findOverride) return findOverride.row ? { ...findOverride.row } : null;
      for (const row of auths.values()) {
        if (row.codeHash === hash) return { ...row };
      }
      return null;
    },
    async transitionAuthorization(id, fromStatus, patch) {
      if (failTransition) {
        failTransition = false;
        return null;
      }
      const row = auths.get(id);
      if (!row || row.status !== fromStatus) return null;
      row.status = patch.status;
      if (patch.codeHash !== undefined) row.codeHash = patch.codeHash;
      if (patch.sessionAal !== undefined) row.sessionAal = patch.sessionAal;
      return { ...row };
    },
    async insertGrant(input) {
      seq += 1;
      const row: McpOAuthGrantRow = {
        id: `11111111-1111-4111-8111-${String(seq).padStart(12, "0")}`,
        clientId: input.clientId,
        userId: input.userId,
        email: input.email,
        scope: input.scope,
        resource: input.resource,
        hmacKeyEncrypted: input.hmacKeyEncrypted,
        counter: input.counter,
        rotatedAt: input.rotatedAt,
        expiresAt: input.expiresAt,
        revokedAt: null,
        sessionAal: input.sessionAal ?? null
      };
      grants.set(row.id, row);
      return { ...row };
    },
    async getGrant(id) {
      const row = grants.get(id);
      return row ? { ...row } : null;
    },
    async rotateGrant(id, expectedCounter, next) {
      const row = grants.get(id);
      if (!row || row.revokedAt || row.counter !== expectedCounter) return null;
      const kind = race;
      race = null;
      if (kind === "stuck") return null;
      if (kind === "gone") {
        grants.delete(id);
        return null;
      }
      if (kind === "revoked") {
        row.revokedAt = new Date(NOW).toISOString();
        return null;
      }
      if (kind === "expired") {
        row.expiresAt = new Date(NOW - 1000).toISOString();
        return null;
      }
      if (kind === "blank-key") {
        row.hmacKeyEncrypted = "";
        row.counter += 1;
        return null;
      }
      if (kind === "replay") {
        row.counter += 1;
        row.expiresAt = next.expiresAt;
        return null;
      }
      row.counter = next.counter;
      row.rotatedAt = next.rotatedAt;
      row.expiresAt = next.expiresAt;
      return { ...row };
    },
    async touchGrantExpiry(id, expiresAt) {
      const row = grants.get(id);
      if (row && !row.revokedAt) row.expiresAt = expiresAt;
    },
    async revokeGrant(id, revokedAt) {
      const row = grants.get(id);
      if (!row || row.revokedAt) return false;
      row.revokedAt = revokedAt;
      return true;
    },
    async listLiveGrantClients(userId) {
      const rows = [...grants.values()].filter((g) => g.userId === userId && !g.revokedAt);
      return rows.map((g) => {
        const client = clients.get(g.clientId);
        return { grantId: g.id, clientName: client?.clientName ?? null, clientUri: client?.clientUri ?? null };
      });
    },
    async hasLiveGrant(userId, clientId) {
      return [...grants.values()].some((g) => g.userId === userId && g.clientId === clientId && !g.revokedAt);
    }
  };

  return {
    repo,
    clients,
    auths,
    grants,
    setRace(next: Race) {
      race = next;
    },
    setFind(row: McpOAuthAuthorizationRow | null) {
      findOverride = { row };
    },
    clearFind() {
      findOverride = null;
    },
    failNextTransition() {
      failTransition = true;
    }
  };
}

function pkce() {
  const verifier = "b".repeat(64);
  const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
  return { verifier, challenge };
}

function form(entries: Record<string, string>): URLSearchParams {
  return new URLSearchParams(entries);
}

function field(result: { body: unknown }, key: string): string {
  const value = (result.body as Record<string, unknown>)[key];
  if (typeof value !== "string") throw new Error(`missing ${key}`);
  return value;
}

function basic(id: string, secret: string): string {
  return `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}`;
}

beforeEach(() => {
  process.env.INTEGRATIONS_ENCRYPTION_KEY = "mcp-oauth-flow-test-key";
  delete (globalThis as { __mcpEncrypt?: string }).__mcpEncrypt;
});

afterEach(() => {
  delete process.env.INTEGRATIONS_ENCRYPTION_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete (globalThis as { __mcpEncrypt?: string }).__mcpEncrypt;
});

describe("registration", () => {
  it("parses a JSON registration body and rejects anything else", () => {
    expect(registerInputFromJson("{")).toBeNull();
    expect(registerInputFromJson("[]")).toBeNull();
    expect(registerInputFromJson("null")).toBeNull();
    expect(registerInputFromJson(JSON.stringify({ redirect_uris: "nope", client_name: 1 }))).toEqual({
      redirectUris: [],
      clientName: null,
      clientUri: null,
      logoUri: null,
      grantTypes: null,
      tokenEndpointAuthMethod: null
    });
    expect(
      registerInputFromJson(
        JSON.stringify({
          redirect_uris: ["https://client.example/cb", 4],
          grant_types: ["authorization_code", 1],
          client_name: "Cursor",
          client_uri: "https://cursor.com",
          logo_uri: "https://cursor.com/logo.png",
          token_endpoint_auth_method: "none"
        })
      )
    ).toMatchObject({
      redirectUris: ["https://client.example/cb"],
      grantTypes: ["authorization_code"],
      clientName: "Cursor",
      tokenEndpointAuthMethod: "none"
    });
  });

  it("registers a public client with a refresh grant, and a confidential one with a one-time secret", async () => {
    const store = memory();
    const missing = await registerMcpOAuthClient(
      { redirectUris: undefined as unknown as string[] },
      store.repo,
      NOW
    );
    expect(missing.status).toBe(400);
    const blank = await registerMcpOAuthClient({ redirectUris: ["  "] }, store.repo, NOW);
    expect(blank.body).toMatchObject({ error: "invalid_client_metadata" });
    const badUri = await registerMcpOAuthClient(
      { redirectUris: ["javascript:alert(1)"] },
      store.repo,
      NOW
    );
    expect(badUri.body).toMatchObject({ error: "invalid_redirect_uri" });
    for (const uri of ["http://evil.example/cb", "file:///tmp/x", "not a url"]) {
      const rejected = await registerMcpOAuthClient({ redirectUris: [uri] }, store.repo, NOW);
      expect(rejected.body).toMatchObject({ error: "invalid_redirect_uri" });
    }
    const loopback = await registerMcpOAuthClient(
      { redirectUris: ["http://localhost/cb", "http://127.0.0.1/cb"] },
      store.repo,
      NOW
    );
    expect(loopback.status).toBe(201);
    const badMethod = await registerMcpOAuthClient(
      { redirectUris: [REDIRECT], tokenEndpointAuthMethod: "private_key_jwt" },
      store.repo,
      NOW
    );
    expect(badMethod.status).toBe(400);

    const pub = await registerMcpOAuthClient(
      {
        redirectUris: [REDIRECT],
        clientName: "  ",
        clientUri: " ",
        logoUri: "",
        grantTypes: ["authorization_code"],
        tokenEndpointAuthMethod: "  "
      },
      store.repo,
      NOW
    );
    expect(pub.status).toBe(201);
    expect(pub.body).not.toHaveProperty("client_secret");
    expect(pub.body).toMatchObject({
      grant_types: ["authorization_code", "refresh_token"],
      token_endpoint_auth_method: "none",
      client_name: null
    });
    expect(pub.headers?.["cache-control"]).toBe("no-store");

    const onlyRefresh = await registerMcpOAuthClient(
      { redirectUris: [REDIRECT], grantTypes: ["refresh_token", "client_credentials"] },
      store.repo,
      NOW
    );
    expect(onlyRefresh.body).toMatchObject({
      grant_types: ["authorization_code", "refresh_token"]
    });

    const both = await registerMcpOAuthClient(
      {
        redirectUris: ["cursor://anysphere.cursor-mcp/callback"],
        clientName: " Cursor ",
        grantTypes: ["refresh_token", "authorization_code"],
        tokenEndpointAuthMethod: "none"
      },
      store.repo,
      NOW
    );
    expect(both.body).toMatchObject({
      grant_types: ["refresh_token", "authorization_code"],
      client_name: "Cursor"
    });

    const secretClient = await registerMcpOAuthClient(
      { redirectUris: [REDIRECT], tokenEndpointAuthMethod: "client_secret_basic", clientName: "Claude" },
      store.repo,
      NOW
    );
    const secret = (secretClient.body as { client_secret: string }).client_secret;
    expect(secret.startsWith("ncwcs_")).toBe(true);
    const stored = store.clients.get((secretClient.body as { client_id: string }).client_id);
    expect(stored?.clientSecretHash).toBe(sha256Hex(secret));
    expect(stored?.clientSecretHash).not.toBe(secret);
  });
});

describe("authorization and consent", () => {
  it("shows consent, then redirects with a code, and skips consent the next time", async () => {
    const store = memory();
    const client = await registerMcpOAuthClient(
      { redirectUris: [REDIRECT], clientName: "Claude", clientUri: "https://claude.ai" },
      store.repo,
      NOW
    );
    const clientId = (client.body as { client_id: string }).client_id;
    const { challenge } = pkce();

    expect(
      (await beginMcpAuthorization(
        {
          responseType: "code",
          clientId,
          redirectUri: REDIRECT,
          codeChallenge: challenge,
          codeChallengeMethod: "S256",
          scope: "",
          state: null,
          resource: "  "
        },
        { userId: "user-1", email: "  " },
        store.repo,
        NOW
      )).kind
    ).toBe("error");

    const badType = await beginMcpAuthorization(
      {
        responseType: "token",
        clientId,
        redirectUri: REDIRECT,
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        scope: "openid",
        state: "s",
        resource: null
      },
      USER,
      store.repo,
      NOW
    );
    expect(badType).toMatchObject({ kind: "error", status: 400 });

    expect(
      (
        await beginMcpAuthorization(
          {
            responseType: "code",
            clientId: "missing",
            redirectUri: REDIRECT,
            codeChallenge: challenge,
            codeChallengeMethod: "S256",
            scope: "openid",
            state: "s",
            resource: null
          },
          USER,
          store.repo,
          NOW
        )
      ).kind
    ).toBe("error");

    const badRedirect = await beginMcpAuthorization(
      {
        responseType: "code",
        clientId,
        redirectUri: "https://evil.example/cb",
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        scope: "openid",
        state: "s",
        resource: null
      },
      USER,
      store.repo,
      NOW
    );
    expect(badRedirect).toMatchObject({ kind: "error" });

    const plain = await beginMcpAuthorization(
      {
        responseType: "code",
        clientId,
        redirectUri: REDIRECT,
        codeChallenge: challenge,
        codeChallengeMethod: "plain",
        scope: "openid",
        state: "s",
        resource: null
      },
      USER,
      store.repo,
      NOW
    );
    expect(plain).toMatchObject({ kind: "redirect" });
    if (plain.kind === "redirect") {
      expect(new URL(plain.url).searchParams.get("error")).toBe("invalid_request");
    }

    const emptyChallenge = await beginMcpAuthorization(
      {
        responseType: "code",
        clientId,
        redirectUri: REDIRECT,
        codeChallenge: "  ",
        codeChallengeMethod: "S256",
        scope: "openid",
        state: null,
        resource: null
      },
      USER,
      store.repo,
      NOW
    );
    expect(emptyChallenge.kind).toBe("redirect");

    const started = await beginMcpAuthorization(
      {
        responseType: "code",
        clientId,
        redirectUri: REDIRECT,
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        scope: "openid email",
        state: "state-1",
        resource: "https://app.example/api/mcp"
      },
      USER,
      store.repo,
      NOW
    );
    expect(started).toMatchObject({ kind: "consent" });
    if (started.kind !== "consent") return;
    const view = await loadMcpConsent(started.authorizationId, USER, store.repo, NOW);
    expect(view).toEqual({ kind: "ready", clientName: "Claude", scopes: ["openid", "email"] });

    expect(await loadMcpConsent("other", USER, store.repo, NOW)).toMatchObject({ kind: "invalid" });
    expect(await loadMcpConsent(started.authorizationId, { ...USER, userId: "nope" }, store.repo, NOW)).toMatchObject({
      kind: "invalid"
    });
    const row = store.auths.get(started.authorizationId)!;
    row.expiresAt = new Date(NOW - 1).toISOString();
    expect((await loadMcpConsent(started.authorizationId, USER, store.repo, NOW)).kind).toBe("invalid");
    row.expiresAt = new Date(NOW + 60_000).toISOString();
    row.status = "denied";
    expect((await loadMcpConsent(started.authorizationId, USER, store.repo, NOW)).kind).toBe("invalid");
    row.status = "pending";
    store.clients.delete(clientId);
    expect(await loadMcpConsent(started.authorizationId, USER, store.repo, NOW)).toMatchObject({
      kind: "ready",
      clientName: "An app"
    });
    store.clients.set(clientId, {
      id: clientId,
      clientName: "   ",
      clientUri: null,
      redirectUris: [REDIRECT],
      grantTypes: ["authorization_code", "refresh_token"],
      tokenEndpointAuthMethod: "none",
      clientSecretHash: null
    });
    expect(await loadMcpConsent(started.authorizationId, USER, store.repo, NOW)).toMatchObject({
      clientName: "An app"
    });
    store.clients.get(clientId)!.clientName = "Claude";

    const denied = await decideMcpAuthorization(started.authorizationId, "deny", USER, store.repo, NOW);
    expect(denied.kind).toBe("redirect");
    if (denied.kind === "redirect") {
      expect(new URL(denied.url).searchParams.get("error")).toBe("access_denied");
      expect(new URL(denied.url).searchParams.get("state")).toBe("state-1");
    }
    expect((await decideMcpAuthorization(started.authorizationId, "deny", USER, store.repo, NOW)).kind).toBe("error");
    expect((await decideMcpAuthorization("missing", "approve", USER, store.repo, NOW)).kind).toBe("error");
    expect(
      (await decideMcpAuthorization(started.authorizationId, "approve", { ...USER, userId: "nope" }, store.repo, NOW))
        .kind
    ).toBe("error");

    const again = await beginMcpAuthorization(
      {
        responseType: "code",
        clientId,
        redirectUri: REDIRECT,
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        scope: "   ",
        state: "",
        resource: null
      },
      USER,
      store.repo,
      NOW
    );
    expect(again.kind).toBe("consent");
    if (again.kind !== "consent") return;
    const authRow = store.auths.get(again.authorizationId)!;
    authRow.expiresAt = new Date(NOW - 1).toISOString();
    expect((await decideMcpAuthorization(again.authorizationId, "approve", USER, store.repo, NOW)).kind).toBe("error");
    authRow.expiresAt = new Date(NOW + 60_000).toISOString();

    store.failNextTransition();
    expect((await decideMcpAuthorization(again.authorizationId, "approve", USER, store.repo, NOW)).kind).toBe(
      "error"
    );
    expect(store.auths.get(again.authorizationId)!.status).toBe("pending");

    const approved = await decideMcpAuthorization(again.authorizationId, "approve", USER, store.repo, NOW);
    expect(approved.kind).toBe("redirect");
    if (approved.kind !== "redirect") return;
    expect(new URL(approved.url).searchParams.get("code")).toBeTruthy();
    expect(new URL(approved.url).searchParams.has("state")).toBe(false);

    const third = await beginMcpAuthorization(
      {
        responseType: "code",
        clientId,
        redirectUri: REDIRECT,
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        scope: "openid",
        state: "deny-race",
        resource: null
      },
      USER,
      store.repo,
      NOW
    );
    if (third.kind !== "consent") return;
    store.failNextTransition();
    expect((await decideMcpAuthorization(third.authorizationId, "deny", USER, store.repo, NOW)).kind).toBe("error");
  });
});

describe("token endpoint", () => {
  async function setup(store = memory()) {
    const registered = await registerMcpOAuthClient(
      { redirectUris: [REDIRECT], clientName: "Claude", clientUri: "https://claude.ai" },
      store.repo,
      NOW
    );
    const clientId = (registered.body as { client_id: string }).client_id;
    const { verifier, challenge } = pkce();
    const started = await beginMcpAuthorization(
      {
        responseType: "code",
        clientId,
        redirectUri: REDIRECT,
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        scope: "openid email",
        state: "st",
        resource: "https://app.example/api/mcp"
      },
      USER,
      store.repo,
      NOW
    );
    if (started.kind !== "consent") throw new Error("expected consent");
    const approved = await decideMcpAuthorization(started.authorizationId, "approve", USER, store.repo, NOW);
    if (approved.kind !== "redirect") throw new Error("expected redirect");
    const code = new URL(approved.url).searchParams.get("code");
    if (!code) throw new Error("missing code");
    return { store, clientId, verifier, code, authorizationId: started.authorizationId };
  }

  function creds(clientId: string) {
    return { clientId, clientSecret: null as string | null };
  }

  it("freezes the approve-time session AAL onto the access token", async () => {
    const { store, clientId, verifier, code } = await setup();
    // No grant yet, so this still shows consent. Approve after MFA.
    const { verifier: mfaVerifier, challenge } = pkce();
    const started = await beginMcpAuthorization(
      {
        responseType: "code",
        clientId,
        redirectUri: REDIRECT,
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        scope: "openid",
        state: "mfa",
        resource: "https://app.example/api/mcp"
      },
      { ...USER, sessionAal: "aal1" },
      store.repo,
      NOW
    );
    if (started.kind !== "consent") throw new Error("expected consent");
    const approved = await decideMcpAuthorization(
      started.authorizationId,
      "approve",
      { ...USER, sessionAal: "aal2" },
      store.repo,
      NOW
    );
    if (approved.kind !== "redirect") throw new Error("expected redirect");
    const mfaCode = new URL(approved.url).searchParams.get("code");
    const mfa = await handleMcpTokenRequest(
      form({
        grant_type: "authorization_code",
        code: mfaCode ?? "",
        redirect_uri: REDIRECT,
        code_verifier: mfaVerifier,
        resource: "https://app.example/api/mcp"
      }),
      creds(clientId),
      "https://app.example",
      store.repo,
      NOW
    );
    expect(mfa.status).toBe(200);
    expect(verifyIssuedMcpAccessToken(field(mfa, "access_token"), NOW)?.aal).toBe("aal2");
    const refreshed = await handleMcpTokenRequest(
      form({ grant_type: "refresh_token", refresh_token: field(mfa, "refresh_token") }),
      creds(clientId),
      "https://app.example",
      store.repo,
      NOW
    );
    expect(verifyIssuedMcpAccessToken(field(refreshed, "access_token"), NOW)?.aal).toBe("aal2");

    // The earlier approval had no session level. That token is not MFA.
    const issued = await handleMcpTokenRequest(
      form({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
        resource: "https://app.example/api/mcp"
      }),
      creds(clientId),
      "https://app.example",
      store.repo,
      NOW
    );
    expect(verifyIssuedMcpAccessToken(field(issued, "access_token"), NOW)?.aal).toBeNull();
  });

  it("skips consent for a live grant, and errors if that approval loses the race", async () => {
    const { store, clientId, verifier, code } = await setup();
    const issued = await handleMcpTokenRequest(
      form({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        code_verifier: verifier
      }),
      creds(clientId),
      "https://app.example",
      store.repo,
      NOW
    );
    expect(issued.status).toBe(200);
    const { challenge } = pkce();
    const input = {
      responseType: "code",
      clientId,
      redirectUri: REDIRECT,
      codeChallenge: challenge,
      codeChallengeMethod: "S256",
      scope: "openid",
      state: "skip",
      resource: null
    };
    const skipped = await beginMcpAuthorization(input, USER, store.repo, NOW);
    expect(skipped.kind).toBe("redirect");
    store.failNextTransition();
    const lost = await beginMcpAuthorization(input, USER, store.repo, NOW);
    expect(lost.kind).toBe("error");
  });

  it("exchanges a code, rotates on refresh, and replays an older counter", async () => {
    const { store, clientId, verifier, code } = await setup();
    const issued = await handleMcpTokenRequest(
      form({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
        resource: "https://app.example/api/mcp"
      }),
      creds(clientId),
      "https://app.example",
      store.repo,
      NOW
    );
    expect(issued.status).toBe(200);
    const refresh = field(issued, "refresh_token");
    const first = parseRefreshToken(refresh);
    expect(first?.counter).toBe(1);
    expect(issued.headers?.["cache-control"]).toBe("no-store");

    const rotated = await handleMcpTokenRequest(
      form({ grant_type: "refresh_token", refresh_token: refresh }),
      creds(clientId),
      "https://app.example",
      store.repo,
      NOW + 1000
    );
    expect(parseRefreshToken(field(rotated, "refresh_token"))?.counter).toBe(2);
    const grant = [...store.grants.values()][0]!;
    expect(grant.revokedAt).toBeNull();

    const replay = await handleMcpTokenRequest(
      form({ grant_type: "refresh_token", refresh_token: refresh }),
      creds(clientId),
      "https://app.example",
      store.repo,
      NOW + 2000
    );
    expect(replay.status).toBe(200);
    expect(parseRefreshToken(field(replay, "refresh_token"))?.counter).toBe(2);
    expect([...store.grants.values()][0]!.revokedAt).toBeNull();

    const ahead = formatRefreshToken(grant.id, 99, decryptIntegrationSecret(grant.hmacKeyEncrypted)!);
    const rejected = await handleMcpTokenRequest(
      form({ grant_type: "refresh_token", refresh_token: ahead }),
      creds(clientId),
      "https://app.example",
      store.repo,
      NOW + 3000
    );
    expect(rejected.status).toBe(400);
    expect([...store.grants.values()][0]!.revokedAt).toBeNull();
  });

  it("replays when a concurrent refresh wins the compare-and-swap", async () => {
    const { store, clientId, verifier, code } = await setup();
    const issued = await handleMcpTokenRequest(
      form({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        code_verifier: verifier
      }),
      creds(clientId),
      "https://app.example",
      store.repo,
      NOW
    );
    const refresh = field(issued, "refresh_token");
    store.setRace("replay");
    const raced = await handleMcpTokenRequest(
      form({ grant_type: "refresh_token", refresh_token: refresh }),
      creds(clientId),
      "https://app.example",
      store.repo,
      NOW
    );
    expect(raced.status).toBe(200);
    expect(parseRefreshToken(field(raced, "refresh_token"))?.counter).toBe(2);
    expect([...store.grants.values()][0]!.revokedAt).toBeNull();
  });

  it("does not mint a token when the concurrent writer revoked, expired, stuck, or dropped the key", async () => {
    const { store, clientId, verifier, code } = await setup();
    const issued = await handleMcpTokenRequest(
      form({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        code_verifier: verifier
      }),
      creds(clientId),
      "https://app.example",
      store.repo,
      NOW
    );
    const refresh = field(issued, "refresh_token");
    for (const kind of ["revoked", "expired", "stuck", "gone", "blank-key"] as const) {
      const fresh = await setup();
      const first = await handleMcpTokenRequest(
        form({
          grant_type: "authorization_code",
          code: fresh.code,
          redirect_uri: REDIRECT,
          code_verifier: fresh.verifier
        }),
        creds(fresh.clientId),
        "https://app.example",
        fresh.store.repo,
        NOW
      );
      fresh.store.setRace(kind);
      const result = await handleMcpTokenRequest(
        form({ grant_type: "refresh_token", refresh_token: field(first, "refresh_token") }),
        creds(fresh.clientId),
        "https://app.example",
        fresh.store.repo,
        NOW
      );
      expect(result.status, kind).toBe(400);
    }
    expect(refresh).toBeTruthy();
  });

  it("rejects a code that is wrong, reused, expired, or bound to something else", async () => {
    const { store, clientId, verifier, code, authorizationId } = await setup();
    const base = {
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      code_verifier: verifier
    };
    expect(
      (await handleMcpTokenRequest(form({ ...base, code: "" }), creds(clientId), "https://app.example", store.repo, NOW))
        .status
    ).toBe(400);
    expect(
      (
        await handleMcpTokenRequest(
          form({ ...base, redirect_uri: "" }),
          creds(clientId),
          "https://app.example",
          store.repo,
          NOW
        )
      ).status
    ).toBe(400);
    expect(
      (
        await handleMcpTokenRequest(
          form({ ...base, code_verifier: "" }),
          creds(clientId),
          "https://app.example",
          store.repo,
          NOW
        )
      ).status
    ).toBe(400);
    expect(
      (
        await handleMcpTokenRequest(
          form({ ...base, code: "not-the-code" }),
          creds(clientId),
          "https://app.example",
          store.repo,
          NOW
        )
      ).body
    ).toMatchObject({ error: "invalid_grant" });

    const otherClient = await registerMcpOAuthClient({ redirectUris: [REDIRECT] }, store.repo, NOW);
    expect(
      (
        await handleMcpTokenRequest(
          form(base),
          creds((otherClient.body as { client_id: string }).client_id),
          "https://app.example",
          store.repo,
          NOW
        )
      ).status
    ).toBe(400);

    expect(
      (
        await handleMcpTokenRequest(
          form({ ...base, redirect_uri: "https://client.example/other" }),
          creds(clientId),
          "https://app.example",
          store.repo,
          NOW
        )
      ).body
    ).toMatchObject({ error_description: "redirect_uri does not match" });

    store.auths.get(authorizationId)!.status = "pending";
    expect((await handleMcpTokenRequest(form(base), creds(clientId), "https://app.example", store.repo, NOW)).status).toBe(
      400
    );
    store.auths.get(authorizationId)!.status = "approved";
    store.auths.get(authorizationId)!.expiresAt = new Date(NOW - 1).toISOString();
    expect((await handleMcpTokenRequest(form(base), creds(clientId), "https://app.example", store.repo, NOW)).body).toMatchObject(
      { error_description: "Authorization code has expired" }
    );
    store.auths.get(authorizationId)!.expiresAt = new Date(NOW + 60_000).toISOString();

    store.setFind({ ...store.auths.get(authorizationId)!, codeHash: null });
    expect((await handleMcpTokenRequest(form(base), creds(clientId), "https://app.example", store.repo, NOW)).status).toBe(
      400
    );
    store.setFind({ ...store.auths.get(authorizationId)!, codeHash: "different" });
    expect((await handleMcpTokenRequest(form(base), creds(clientId), "https://app.example", store.repo, NOW)).status).toBe(
      400
    );
    store.clearFind();

    expect(
      (
        await handleMcpTokenRequest(
          form({ ...base, code_verifier: "c".repeat(50) }),
          creds(clientId),
          "https://app.example",
          store.repo,
          NOW
        )
      ).body
    ).toMatchObject({ error_description: "PKCE verification failed" });

    expect(
      (
        await handleMcpTokenRequest(
          form({ ...base, resource: "https://app.example/api/mcp/chatgpt" }),
          creds(clientId),
          "https://app.example",
          store.repo,
          NOW
        )
      ).body
    ).toMatchObject({ error_description: "resource does not match the authorization" });

    store.failNextTransition();
    expect((await handleMcpTokenRequest(form(base), creds(clientId), "https://app.example", store.repo, NOW)).body).toMatchObject({
      error_description: "Authorization code has already been used"
    });

    store.auths.get(authorizationId)!.resource = null;
    const noResource = await handleMcpTokenRequest(
      form({ ...base, resource: "https://app.example/api/mcp" }),
      creds(clientId),
      "https://app.example",
      store.repo,
      NOW
    );
    expect(noResource.status).toBe(200);

    expect(
      (await handleMcpTokenRequest(form(base), creds(clientId), "https://app.example", store.repo, NOW)).body
    ).toMatchObject({ error_description: "Authorization code is invalid" });
  });

  it("uses the authorization resource when the token request omits one, and the default when both are empty", async () => {
    const store = memory();
    const registered = await registerMcpOAuthClient({ redirectUris: [REDIRECT] }, store.repo, NOW);
    const clientId = (registered.body as { client_id: string }).client_id;
    const { verifier, challenge } = pkce();
    const started = await beginMcpAuthorization(
      {
        responseType: "code",
        clientId,
        redirectUri: REDIRECT,
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        scope: "openid",
        state: null,
        resource: null
      },
      USER,
      store.repo,
      NOW
    );
    if (started.kind !== "consent") throw new Error("consent");
    const approved = await decideMcpAuthorization(started.authorizationId, "approve", USER, store.repo, NOW);
    if (approved.kind !== "redirect") throw new Error("redirect");
    const code = new URL(approved.url).searchParams.get("code")!;
    const issued = await handleMcpTokenRequest(
      form({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: verifier }),
      { clientId, clientSecret: null },
      "https://app.example",
      store.repo,
      NOW
    );
    expect(issued.status).toBe(200);
    const grant = [...store.grants.values()][0]!;
    expect(grant.resource).toBe("https://app.example/api/mcp");
    grant.resource = null;
    grant.counter = 2;
    const hmac = decryptIntegrationSecret(grant.hmacKeyEncrypted)!;
    const old = formatRefreshToken(grant.id, 1, hmac);
    const replay = await handleMcpTokenRequest(
      form({ grant_type: "refresh_token", refresh_token: old }),
      { clientId, clientSecret: null },
      "https://app.example",
      store.repo,
      NOW
    );
    expect(replay.status).toBe(200);
    const access = field(replay, "access_token");
    const payload = JSON.parse(Buffer.from(access.split(".")[1]!, "base64url").toString("utf8")) as { aud: string };
    expect(payload.aud).toBe("https://app.example/api/mcp");
  });

  it("authenticates the client and refuses a grant the client was not given", async () => {
    const store = memory();
    expect(
      (await handleMcpTokenRequest(form({ grant_type: "authorization_code" }), null, "https://app.example", store.repo, NOW))
        .status
    ).toBe(401);
    expect(
      (
        await handleMcpTokenRequest(
          form({ grant_type: "authorization_code" }),
          { clientId: "missing", clientSecret: null },
          "https://app.example",
          store.repo,
          NOW
        )
      ).status
    ).toBe(401);

    const pub = await registerMcpOAuthClient({ redirectUris: [REDIRECT] }, store.repo, NOW);
    const clientId = (pub.body as { client_id: string }).client_id;
    expect(
      (
        await handleMcpTokenRequest(
          form({ grant_type: "authorization_code" }),
          { clientId, clientSecret: "nope" },
          "https://app.example",
          store.repo,
          NOW
        )
      ).status
    ).toBe(401);

    const secretReg = await registerMcpOAuthClient(
      { redirectUris: [REDIRECT], tokenEndpointAuthMethod: "client_secret_post" },
      store.repo,
      NOW
    );
    const secretId = (secretReg.body as { client_id: string }).client_id;
    const secret = (secretReg.body as { client_secret: string }).client_secret;
    expect(
      (
        await handleMcpTokenRequest(
          form({ grant_type: "authorization_code", client_id: secretId }),
          { clientId: secretId, clientSecret: null },
          "https://app.example",
          store.repo,
          NOW
        )
      ).status
    ).toBe(401);
    store.clients.get(secretId)!.clientSecretHash = null;
    expect(
      (
        await handleMcpTokenRequest(
          form({ grant_type: "authorization_code" }),
          { clientId: secretId, clientSecret: secret },
          "https://app.example",
          store.repo,
          NOW
        )
      ).status
    ).toBe(401);
    store.clients.get(secretId)!.clientSecretHash = sha256Hex(secret);
    expect(
      (
        await handleMcpTokenRequest(
          form({ grant_type: "authorization_code" }),
          { clientId: secretId, clientSecret: "wrong" },
          "https://app.example",
          store.repo,
          NOW
        )
      ).status
    ).toBe(401);
    expect(
      (
        await handleMcpTokenRequest(
          form({}),
          { clientId: secretId, clientSecret: secret },
          "https://app.example",
          store.repo,
          NOW
        )
      ).body
    ).toMatchObject({ error: "unsupported_grant_type" });

    store.clients.get(clientId)!.grantTypes = ["authorization_code"];
    expect(
      (
        await handleMcpTokenRequest(
          form({ grant_type: "refresh_token", refresh_token: "x" }),
          { clientId, clientSecret: null },
          "https://app.example",
          store.repo,
          NOW
        )
      ).body
    ).toMatchObject({ error: "unauthorized_client" });

    const headerCreds = clientCredentialsFromRequest(basic(secretId, secret), form({}));
    expect(headerCreds).toEqual({ clientId: secretId, clientSecret: secret });
    expect(
      (
        await handleMcpTokenRequest(
          form({ grant_type: "authorization_code" }),
          headerCreds,
          "https://app.example",
          store.repo,
          NOW
        )
      ).status
    ).toBe(400);
  });

  it("refuses a refresh token that is dead, foreign, or unsigned", async () => {
    const { store, clientId, verifier, code } = await setup();
    const issued = await handleMcpTokenRequest(
      form({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        code_verifier: verifier
      }),
      { clientId, clientSecret: null },
      "https://app.example",
      store.repo,
      NOW
    );
    const refresh = field(issued, "refresh_token");
    expect(
      (
        await handleMcpTokenRequest(
          form({ grant_type: "refresh_token" }),
          { clientId, clientSecret: null },
          "https://app.example",
          store.repo,
          NOW
        )
      ).status
    ).toBe(400);

    const grant = [...store.grants.values()][0]!;
    grant.revokedAt = new Date(NOW).toISOString();
    expect(
      (
        await handleMcpTokenRequest(
          form({ grant_type: "refresh_token", refresh_token: refresh }),
          { clientId, clientSecret: null },
          "https://app.example",
          store.repo,
          NOW
        )
      ).status
    ).toBe(400);
    grant.revokedAt = null;
    grant.clientId = "someone-else";
    expect(
      (
        await handleMcpTokenRequest(
          form({ grant_type: "refresh_token", refresh_token: refresh }),
          { clientId, clientSecret: null },
          "https://app.example",
          store.repo,
          NOW
        )
      ).status
    ).toBe(400);
    grant.clientId = clientId;
    grant.expiresAt = new Date(NOW - 1).toISOString();
    expect(
      (
        await handleMcpTokenRequest(
          form({ grant_type: "refresh_token", refresh_token: refresh }),
          { clientId, clientSecret: null },
          "https://app.example",
          store.repo,
          NOW
        )
      ).body
    ).toMatchObject({ error_description: "refresh_token has expired" });
    expect(grant.revokedAt).toBeNull();
    grant.expiresAt = new Date(NOW + 86_400_000).toISOString();
    grant.hmacKeyEncrypted = "";
    expect(
      (
        await handleMcpTokenRequest(
          form({ grant_type: "refresh_token", refresh_token: refresh }),
          { clientId, clientSecret: null },
          "https://app.example",
          store.repo,
          NOW
        )
      ).status
    ).toBe(400);
    const hmac = "not-the-key";
    grant.hmacKeyEncrypted = hmac;
    const forged = formatRefreshToken(grant.id, grant.counter, "other-key");
    expect(
      (
        await handleMcpTokenRequest(
          form({ grant_type: "refresh_token", refresh_token: forged }),
          { clientId, clientSecret: null },
          "https://app.example",
          store.repo,
          NOW
        )
      ).status
    ).toBe(400);
    expect(
      (
        await handleMcpTokenRequest(
          form({ grant_type: "refresh_token", refresh_token: formatRefreshToken(crypto.randomUUID(), 1, hmac) }),
          { clientId, clientSecret: null },
          "https://app.example",
          store.repo,
          NOW
        )
      ).status
    ).toBe(400);
  });

  it("fails closed when the refresh key cannot be protected or the access token cannot be signed", async () => {
    const ctx = await setup();
    (globalThis as { __mcpEncrypt?: string }).__mcpEncrypt = "null";
    const unprotected = await handleMcpTokenRequest(
      form({
        grant_type: "authorization_code",
        code: ctx.code,
        redirect_uri: REDIRECT,
        code_verifier: ctx.verifier
      }),
      { clientId: ctx.clientId, clientSecret: null },
      "https://app.example",
      ctx.store.repo,
      NOW
    );
    expect(unprotected.body).toMatchObject({ error_description: "Could not protect the refresh token" });

    delete (globalThis as { __mcpEncrypt?: string }).__mcpEncrypt;
    const again = await setup();
    (globalThis as { __mcpEncrypt?: string }).__mcpEncrypt = "passthrough";
    delete process.env.INTEGRATIONS_ENCRYPTION_KEY;
    const unsigned = await handleMcpTokenRequest(
      form({
        grant_type: "authorization_code",
        code: again.code,
        redirect_uri: REDIRECT,
        code_verifier: again.verifier
      }),
      { clientId: again.clientId, clientSecret: null },
      "https://app.example",
      again.store.repo,
      NOW
    );
    expect(unsigned.body).toMatchObject({ error_description: "Could not sign an access token" });
  });
});

describe("revocation", () => {
  it("always answers 200, and only a matching MAC revokes the grant", async () => {
    const store = memory();
    expect((await handleMcpRevocationRequest(form({}), null, store.repo, NOW)).status).toBe(200);
    expect(
      (
        await handleMcpRevocationRequest(
          form({ token: "x" }),
          { clientId: "missing", clientSecret: null },
          store.repo,
          NOW
        )
      ).body
    ).toEqual({});

    const registered = await registerMcpOAuthClient(
      { redirectUris: [REDIRECT], clientName: "Claude", clientUri: "https://claude.ai" },
      store.repo,
      NOW
    );
    const clientId = (registered.body as { client_id: string }).client_id;
    const { verifier, challenge } = pkce();
    const started = await beginMcpAuthorization(
      {
        responseType: "code",
        clientId,
        redirectUri: REDIRECT,
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        scope: "openid",
        state: null,
        resource: "https://app.example/api/mcp"
      },
      USER,
      store.repo,
      NOW
    );
    if (started.kind !== "consent") throw new Error("consent");
    const approved = await decideMcpAuthorization(started.authorizationId, "approve", USER, store.repo, NOW);
    if (approved.kind !== "redirect") throw new Error("redirect");
    const code = new URL(approved.url).searchParams.get("code")!;
    const issued = await handleMcpTokenRequest(
      form({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        code_verifier: verifier
      }),
      { clientId, clientSecret: null },
      "https://app.example",
      store.repo,
      NOW
    );
    const refresh = field(issued, "refresh_token");
    const grant = [...store.grants.values()][0]!;

    expect((await handleMcpRevocationRequest(form({}), { clientId, clientSecret: null }, store.repo, NOW)).body).toEqual(
      {}
    );
    expect(
      (
        await handleMcpRevocationRequest(
          form({ token: formatRefreshToken(crypto.randomUUID(), 1, "k") }),
          { clientId, clientSecret: null },
          store.repo,
          NOW
        )
      ).body
    ).toEqual({});

    grant.clientId = "other";
    expect(
      (await handleMcpRevocationRequest(form({ token: refresh }), { clientId, clientSecret: null }, store.repo, NOW)).body
    ).toEqual({});
    grant.clientId = clientId;
    grant.revokedAt = new Date(NOW).toISOString();
    expect(
      (await handleMcpRevocationRequest(form({ token: refresh }), { clientId, clientSecret: null }, store.repo, NOW)).body
    ).toEqual({});
    grant.revokedAt = null;
    grant.hmacKeyEncrypted = "";
    expect(
      (await handleMcpRevocationRequest(form({ token: refresh }), { clientId, clientSecret: null }, store.repo, NOW)).body
    ).toEqual({});

    const hmac = "hmac-key";
    grant.hmacKeyEncrypted = hmac;
    grant.counter = 1;
    const real = formatRefreshToken(grant.id, 1, hmac);
    const ahead = formatRefreshToken(grant.id, 9, hmac);
    expect(
      (await handleMcpRevocationRequest(form({ token: ahead }), { clientId, clientSecret: null }, store.repo, NOW)).body
    ).toEqual({});
    expect(grant.revokedAt).toBeNull();
    expect(
      (await handleMcpRevocationRequest(form({ token: real }), { clientId, clientSecret: null }, store.repo, NOW)).status
    ).toBe(200);
    expect(grant.revokedAt).toBeTruthy();
    expect(
      (
        await handleMcpTokenRequest(
          form({ grant_type: "refresh_token", refresh_token: real }),
          { clientId, clientSecret: null },
          "https://app.example",
          store.repo,
          NOW
        )
      ).status
    ).toBe(400);
  });

  it("disconnect revokes only the assistant the card names", async () => {
    const store = memory();
    const claude = await registerMcpOAuthClient(
      { redirectUris: [REDIRECT], clientName: "Claude", clientUri: "https://claude.ai" },
      store.repo,
      NOW
    );
    const other = await registerMcpOAuthClient(
      { redirectUris: [REDIRECT], clientName: "Cursor" },
      store.repo,
      NOW
    );
    const claudeId = (claude.body as { client_id: string }).client_id;
    const otherId = (other.body as { client_id: string }).client_id;
    await store.repo.insertGrant({
      clientId: claudeId,
      userId: USER.userId,
      email: USER.email,
      scope: "openid",
      resource: null,
      hmacKeyEncrypted: "k",
      counter: 1,
      rotatedAt: new Date(NOW).toISOString(),
      expiresAt: new Date(NOW + 1000).toISOString()
    });
    await store.repo.insertGrant({
      clientId: otherId,
      userId: USER.userId,
      email: USER.email,
      scope: "openid",
      resource: null,
      hmacKeyEncrypted: "k",
      counter: 1,
      rotatedAt: new Date(NOW).toISOString(),
      expiresAt: new Date(NOW + 1000).toISOString()
    });
    const cursorGrant = [...store.grants.values()].find((g) => g.clientId === otherId)!;
    cursorGrant.revokedAt = new Date(NOW).toISOString();
    expect(await revokeStoredMcpOAuthGrants(USER.userId, "chatgpt", store.repo, NOW)).toBe(0);
    cursorGrant.revokedAt = null;
    expect(await revokeStoredMcpOAuthGrants(USER.userId, "claude", store.repo, NOW)).toBe(1);
    expect([...store.grants.values()].find((g) => g.clientId === otherId)!.revokedAt).toBeNull();
    const claudeGrant = [...store.grants.values()].find((g) => g.clientId === claudeId)!;
    claudeGrant.revokedAt = null;
    store.repo.revokeGrant = async () => false;
    expect(await revokeStoredMcpOAuthGrants(USER.userId, "claude", store.repo, NOW)).toBe(0);
    expect(await revokeStoredMcpOAuthGrants(USER.userId, "claude", store.repo, NOW)).toBe(0);
  });
});

describe("request parsing and metadata", () => {
  it("reads form and JSON bodies", () => {
    expect(readOAuthFormBody("application/json", JSON.stringify({ grant_type: "refresh_token", n: 1, ok: true, extra: { a: 1 } })).get("grant_type")).toBe(
      "refresh_token"
    );
    expect(readOAuthFormBody("application/json; charset=utf-8", JSON.stringify({ n: 2, ok: false })).get("n")).toBe("2");
    expect(readOAuthFormBody("application/json", "{").get("grant_type")).toBeNull();
    expect(readOAuthFormBody("application/json", "[]").get("a")).toBeNull();
    expect(readOAuthFormBody("application/json", "null").get("a")).toBeNull();
    expect(readOAuthFormBody("application/x-www-form-urlencoded", "grant_type=authorization_code").get("grant_type")).toBe(
      "authorization_code"
    );
    expect(readOAuthFormBody(null, "a=b").get("a")).toBe("b");
  });

  it("reads client credentials from Basic or the form", () => {
    expect(clientCredentialsFromRequest(null, form({}))).toBeNull();
    expect(clientCredentialsFromRequest("Basic !!!", form({ client_id: "from-form" }))).toBeNull();
    expect(clientCredentialsFromRequest(`Basic ${Buffer.from("nosep").toString("base64")}`, form({}))).toBeNull();
    expect(clientCredentialsFromRequest(`Basic ${Buffer.from(":secret").toString("base64")}`, form({}))).toBeNull();
    expect(clientCredentialsFromRequest(`Basic ${Buffer.from("%20:secret").toString("base64")}`, form({}))).toBeNull();
    expect(clientCredentialsFromRequest(`Basic ${Buffer.from("%:secret").toString("base64")}`, form({}))).toBeNull();
    expect(clientCredentialsFromRequest(`Basic ${Buffer.from("id:").toString("base64")}`, form({}))).toEqual({
      clientId: "id",
      clientSecret: null
    });
    expect(clientCredentialsFromRequest(null, form({ client_id: "id", client_secret: "sec" }))).toEqual({
      clientId: "id",
      clientSecret: "sec"
    });
    expect(clientCredentialsFromRequest("Bearer nope", form({ client_id: "id" }))).toEqual({
      clientId: "id",
      clientSecret: null
    });
  });

  it("advertises refresh_token on the authorization server metadata", () => {
    expect(authorizationServerMetadata("https://app.example/")).toMatchObject({
      issuer: "https://app.example",
      authorization_endpoint: "https://app.example/oauth/authorize",
      token_endpoint: "https://app.example/api/oauth/token",
      registration_endpoint: "https://app.example/api/oauth/register",
      revocation_endpoint: "https://app.example/api/oauth/revoke",
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"]
    });
    expect(authorizationServerMetadata("https://app.example").token_endpoint).toContain("/api/oauth/token");
  });

  it("exposes the Supabase-backed repo", () => {
    const repo = supabaseMcpOAuthRepo();
    expect(typeof repo.insertClient).toBe("function");
    expect(typeof repo.rotateGrant).toBe("function");
    expect(typeof repo.findAuthorizationByCodeHash).toBe("function");
  });
});
