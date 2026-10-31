/**
 * Service-role persistence for the MCP OAuth authorization server.
 *
 * Rows never contain a refresh token or an authorization code. Those are
 * hashed (codes, client secrets) or not stored at all (refresh tokens are
 * HMAC'd from hmac_key_encrypted). See oauth-tokens.ts.
 */

import { parseSessionAal, type AuthenticatorAssuranceLevel } from "@/lib/auth/admin-aal";
import { createSupabaseServiceClient } from "@/lib/supabase/server";

export type McpOAuthClientRow = {
  id: string;
  clientName: string | null;
  clientUri: string | null;
  redirectUris: string[];
  grantTypes: string[];
  tokenEndpointAuthMethod: string;
  clientSecretHash: string | null;
};

export type McpOAuthAuthorizationRow = {
  id: string;
  clientId: string;
  userId: string;
  email: string;
  redirectUri: string;
  scope: string;
  resource: string | null;
  state: string | null;
  codeChallenge: string;
  codeChallengeMethod: string;
  codeHash: string | null;
  status: "pending" | "approved" | "denied" | "consumed";
  expiresAt: string;
  /**
   * Browser session AAL at approval. Null on rows written before the column,
   * and when the session had no level. Null is not MFA.
   */
  sessionAal: AuthenticatorAssuranceLevel | null;
};

export type McpOAuthGrantRow = {
  id: string;
  clientId: string;
  userId: string;
  email: string;
  scope: string;
  resource: string | null;
  hmacKeyEncrypted: string;
  counter: number;
  rotatedAt: string;
  expiresAt: string;
  revokedAt: string | null;
  /** Copied from the authorization at issue. Null is not MFA. */
  sessionAal: AuthenticatorAssuranceLevel | null;
};

type ClientDb = {
  id: string;
  client_name: string | null;
  client_uri: string | null;
  redirect_uris: string[];
  grant_types: string[];
  token_endpoint_auth_method: string;
  client_secret_hash: string | null;
};

type AuthorizationDb = {
  id: string;
  client_id: string;
  user_id: string;
  email: string;
  redirect_uri: string;
  scope: string;
  resource: string | null;
  state: string | null;
  code_challenge: string;
  code_challenge_method: string;
  code_hash: string | null;
  status: McpOAuthAuthorizationRow["status"];
  expires_at: string;
  session_aal?: string | null;
};

type GrantDb = {
  id: string;
  client_id: string;
  user_id: string;
  email: string;
  scope: string;
  resource: string | null;
  hmac_key_encrypted: string;
  counter: number | string;
  rotated_at: string;
  expires_at: string;
  revoked_at: string | null;
  session_aal?: string | null;
};

const CLIENT_COLUMNS =
  "id, client_name, client_uri, redirect_uris, grant_types, token_endpoint_auth_method, client_secret_hash";

const AUTHORIZATION_COLUMNS =
  "id, client_id, user_id, email, redirect_uri, scope, resource, state, code_challenge, code_challenge_method, code_hash, status, expires_at, session_aal";

const GRANT_COLUMNS =
  "id, client_id, user_id, email, scope, resource, hmac_key_encrypted, counter, rotated_at, expires_at, revoked_at, session_aal";

function mapClient(row: ClientDb): McpOAuthClientRow {
  return {
    id: row.id,
    clientName: row.client_name,
    clientUri: row.client_uri,
    redirectUris: row.redirect_uris,
    grantTypes: row.grant_types,
    tokenEndpointAuthMethod: row.token_endpoint_auth_method,
    clientSecretHash: row.client_secret_hash
  };
}

function mapAuthorization(row: AuthorizationDb): McpOAuthAuthorizationRow {
  return {
    id: row.id,
    clientId: row.client_id,
    userId: row.user_id,
    email: row.email,
    redirectUri: row.redirect_uri,
    scope: row.scope,
    resource: row.resource,
    state: row.state,
    codeChallenge: row.code_challenge,
    codeChallengeMethod: row.code_challenge_method,
    codeHash: row.code_hash,
    status: row.status,
    expiresAt: row.expires_at,
    sessionAal: parseSessionAal(row.session_aal)
  };
}

function mapGrant(row: GrantDb): McpOAuthGrantRow {
  return {
    id: row.id,
    clientId: row.client_id,
    userId: row.user_id,
    email: row.email,
    scope: row.scope,
    resource: row.resource,
    hmacKeyEncrypted: row.hmac_key_encrypted,
    counter: Number(row.counter),
    rotatedAt: row.rotated_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    sessionAal: parseSessionAal(row.session_aal)
  };
}

async function db() {
  return createSupabaseServiceClient();
}

export async function insertMcpOAuthClient(input: {
  clientName: string | null;
  clientUri: string | null;
  logoUri: string | null;
  redirectUris: string[];
  grantTypes: string[];
  tokenEndpointAuthMethod: string;
  clientSecretHash: string | null;
}): Promise<McpOAuthClientRow> {
  const supabase = await db();
  const { data, error } = await supabase
    .from("mcp_oauth_clients")
    .insert({
      client_name: input.clientName,
      client_uri: input.clientUri,
      logo_uri: input.logoUri,
      redirect_uris: input.redirectUris,
      grant_types: input.grantTypes,
      token_endpoint_auth_method: input.tokenEndpointAuthMethod,
      client_secret_hash: input.clientSecretHash
    })
    .select(CLIENT_COLUMNS)
    .single();
  if (error || !data) throw new Error(`insertMcpOAuthClient: ${error?.message ?? "no row"}`);
  return mapClient(data as ClientDb);
}

export async function getMcpOAuthClient(id: string): Promise<McpOAuthClientRow | null> {
  const supabase = await db();
  const { data, error } = await supabase
    .from("mcp_oauth_clients")
    .select(CLIENT_COLUMNS)
    .eq("id", id)
    .is("deleted_at", null)
    .maybeSingle();
  if (error) throw new Error(`getMcpOAuthClient: ${error.message}`);
  return data ? mapClient(data as ClientDb) : null;
}

export async function insertMcpOAuthAuthorization(
  row: McpOAuthAuthorizationRow
): Promise<void> {
  const supabase = await db();
  const { error } = await supabase.from("mcp_oauth_authorizations").insert({
    id: row.id,
    client_id: row.clientId,
    user_id: row.userId,
    email: row.email,
    redirect_uri: row.redirectUri,
    scope: row.scope,
    resource: row.resource,
    state: row.state,
    code_challenge: row.codeChallenge,
    code_challenge_method: row.codeChallengeMethod,
    code_hash: row.codeHash,
    status: row.status,
    expires_at: row.expiresAt,
    session_aal: parseSessionAal(row.sessionAal)
  });
  if (error) throw new Error(`insertMcpOAuthAuthorization: ${error.message}`);
}

export async function getMcpOAuthAuthorization(
  id: string
): Promise<McpOAuthAuthorizationRow | null> {
  const supabase = await db();
  const { data, error } = await supabase
    .from("mcp_oauth_authorizations")
    .select(AUTHORIZATION_COLUMNS)
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(`getMcpOAuthAuthorization: ${error.message}`);
  return data ? mapAuthorization(data as AuthorizationDb) : null;
}

/** Authorization codes are stored as a hash. The token request looks them up that way. */
export async function findMcpOAuthAuthorizationByCodeHash(
  codeHash: string
): Promise<McpOAuthAuthorizationRow | null> {
  const supabase = await db();
  const { data, error } = await supabase
    .from("mcp_oauth_authorizations")
    .select(AUTHORIZATION_COLUMNS)
    .eq("code_hash", codeHash)
    .maybeSingle();
  if (error) throw new Error(`findMcpOAuthAuthorizationByCodeHash: ${error.message}`);
  return data ? mapAuthorization(data as AuthorizationDb) : null;
}

/**
 * Conditional status change. Returns null when the row was not in
 * `fromStatus` (already decided, or consumed by a concurrent request).
 */
export async function transitionMcpOAuthAuthorization(
  id: string,
  fromStatus: McpOAuthAuthorizationRow["status"],
  patch: {
    status: McpOAuthAuthorizationRow["status"];
    codeHash?: string | null;
    sessionAal?: AuthenticatorAssuranceLevel | null;
  }
): Promise<McpOAuthAuthorizationRow | null> {
  const supabase = await db();
  const { data, error } = await supabase
    .from("mcp_oauth_authorizations")
    .update({
      status: patch.status,
      ...(patch.codeHash !== undefined ? { code_hash: patch.codeHash } : {}),
      ...(patch.sessionAal !== undefined ? { session_aal: parseSessionAal(patch.sessionAal) } : {})
    })
    .eq("id", id)
    .eq("status", fromStatus)
    .select(AUTHORIZATION_COLUMNS)
    .maybeSingle();
  if (error) throw new Error(`transitionMcpOAuthAuthorization: ${error.message}`);
  return data ? mapAuthorization(data as AuthorizationDb) : null;
}

export async function insertMcpOAuthGrant(input: {
  clientId: string;
  userId: string;
  email: string;
  scope: string;
  resource: string | null;
  hmacKeyEncrypted: string;
  counter: number;
  rotatedAt: string;
  expiresAt: string;
  sessionAal?: AuthenticatorAssuranceLevel | null;
}): Promise<McpOAuthGrantRow> {
  const supabase = await db();
  const { data, error } = await supabase
    .from("mcp_oauth_grants")
    .insert({
      client_id: input.clientId,
      user_id: input.userId,
      email: input.email,
      scope: input.scope,
      resource: input.resource,
      hmac_key_encrypted: input.hmacKeyEncrypted,
      counter: input.counter,
      rotated_at: input.rotatedAt,
      expires_at: input.expiresAt,
      session_aal: parseSessionAal(input.sessionAal)
    })
    .select(GRANT_COLUMNS)
    .single();
  if (error || !data) throw new Error(`insertMcpOAuthGrant: ${error?.message ?? "no row"}`);
  return mapGrant(data as GrantDb);
}

export async function getMcpOAuthGrant(id: string): Promise<McpOAuthGrantRow | null> {
  const supabase = await db();
  const { data, error } = await supabase
    .from("mcp_oauth_grants")
    .select(GRANT_COLUMNS)
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(`getMcpOAuthGrant: ${error.message}`);
  return data ? mapGrant(data as GrantDb) : null;
}

/**
 * Compare-and-swap the counter. Null means another request already rotated
 * this grant (or it was revoked between the read and the write).
 */
export async function rotateMcpOAuthGrant(
  id: string,
  expectedCounter: number,
  next: { counter: number; rotatedAt: string; expiresAt: string }
): Promise<McpOAuthGrantRow | null> {
  const supabase = await db();
  const { data, error } = await supabase
    .from("mcp_oauth_grants")
    .update({
      counter: next.counter,
      rotated_at: next.rotatedAt,
      expires_at: next.expiresAt
    })
    .eq("id", id)
    .eq("counter", expectedCounter)
    .is("revoked_at", null)
    .select(GRANT_COLUMNS)
    .maybeSingle();
  if (error) throw new Error(`rotateMcpOAuthGrant: ${error.message}`);
  return data ? mapGrant(data as GrantDb) : null;
}

export async function touchMcpOAuthGrantExpiry(id: string, expiresAt: string): Promise<void> {
  const supabase = await db();
  const { error } = await supabase
    .from("mcp_oauth_grants")
    .update({ expires_at: expiresAt })
    .eq("id", id)
    .is("revoked_at", null);
  if (error) throw new Error(`touchMcpOAuthGrantExpiry: ${error.message}`);
}

export async function revokeMcpOAuthGrant(id: string, revokedAt: string): Promise<boolean> {
  const supabase = await db();
  const { data, error } = await supabase
    .from("mcp_oauth_grants")
    .update({ revoked_at: revokedAt })
    .eq("id", id)
    .is("revoked_at", null)
    .select("id");
  if (error) throw new Error(`revokeMcpOAuthGrant: ${error.message}`);
  return Array.isArray(data) && data.length > 0;
}

export async function listLiveMcpOAuthGrantClients(
  userId: string
): Promise<Array<{ grantId: string; clientName: string | null; clientUri: string | null }>> {
  const supabase = await db();
  const { data, error } = await supabase
    .from("mcp_oauth_grants")
    .select("id, client_id")
    .eq("user_id", userId)
    .is("revoked_at", null);
  if (error) throw new Error(`listLiveMcpOAuthGrantClients: ${error.message}`);
  const grants = (data ?? []) as Array<{ id: string; client_id: string }>;
  if (grants.length === 0) return [];
  const clientIds = [...new Set(grants.map((g) => g.client_id))];
  const { data: clients, error: clientError } = await supabase
    .from("mcp_oauth_clients")
    .select("id, client_name, client_uri")
    .in("id", clientIds);
  if (clientError) throw new Error(`listLiveMcpOAuthGrantClients: ${clientError.message}`);
  const byId = new Map(
    ((clients ?? []) as Array<{ id: string; client_name: string | null; client_uri: string | null }>).map(
      (c) => [c.id, c]
    )
  );
  return grants.map((g) => {
    const client = byId.get(g.client_id);
    return {
      grantId: g.id,
      clientName: client?.client_name ?? null,
      clientUri: client?.client_uri ?? null
    };
  });
}

export async function hasLiveMcpOAuthGrant(userId: string, clientId: string): Promise<boolean> {
  const supabase = await db();
  const { data, error } = await supabase
    .from("mcp_oauth_grants")
    .select("id")
    .eq("user_id", userId)
    .eq("client_id", clientId)
    .is("revoked_at", null)
    .limit(1);
  if (error) throw new Error(`hasLiveMcpOAuthGrant: ${error.message}`);
  return Array.isArray(data) && data.length > 0;
}
