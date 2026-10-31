/**
 * Platform-admin reach for the MCP connector.
 *
 * The admin is the existing platform owner: the login whose email matches
 * `ADMIN_EMAIL` AND whose connector token came from an aal2 session. That
 * is `hasAdminMfa`, the same check as the admin UI (CASA 3.3.1). Email
 * alone is not enough: a password-only sign-in, or a token issued before
 * this claim existed, stays inside the businesses that login belongs to.
 *
 * Only a connector session counts (`auth.client`, set by the route after it
 * verifies the bearer). The dashboard-chat bridge leaves `client` unset, so
 * this grant cannot leak into a pinned chat turn. View-as stays the bridge's
 * own pin (`adminViewAsBusinessId`) and is not widened here.
 *
 * Cross-business means the caller's membership does not already allow the
 * action. Those calls are written with `logAdminAction` (system_logs source
 * "admin", event `admin.mcp_cross_business`). The actor on the row is the
 * admin. Tool handlers keep using `auth.userId` as the editor, which is the
 * person who clicked, not the tenant's owner.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { hasAdminMfa } from "@/lib/auth/admin-aal";
import type { McpAuthUser } from "@/lib/mcp/auth";

export function isMcpConnectorPlatformAdmin(auth: McpAuthUser): boolean {
  return Boolean(auth.client) && hasAdminMfa(auth.email, auth.aal);
}

export type McpActedOnBusiness = {
  businessId: string | null;
  businessName: string | null;
  fleet: boolean;
};

type McpCallStore = {
  tool: string;
  args: Record<string, unknown>;
  actedOn: McpActedOnBusiness | null;
};

const mcpCallStore = new AsyncLocalStorage<McpCallStore>();

export function runWithMcpToolContext<T>(
  tool: string,
  args: Record<string, unknown>,
  fn: () => Promise<T>
): Promise<T> {
  return mcpCallStore.run({ tool, args, actedOn: null }, fn);
}

export function mcpActedOnBusiness(): McpActedOnBusiness | null {
  return mcpCallStore.getStore()?.actedOn ?? null;
}

/**
 * One line appended to the tool text so the admin can see which tenant the
 * call landed on. Structured output is left alone: each tool's output schema
 * stays the contract the SDK validates.
 */
export function formatMcpActedOnNote(acted: McpActedOnBusiness): string {
  if (acted.fleet) return "Acted across every business (fleet-wide).";
  if (!acted.businessId) return "Acted on a business, but its id was not recorded.";
  const name = (acted.businessName ?? "").replace(/[\r\n"]/g, " ").replace(/\s+/g, " ").trim();
  return `Acted on business "${name || "this business"}" (${acted.businessId}).`;
}

const REDACTED_ARG_KEYS = new Set([
  "data",
  "definition",
  "body",
  "message",
  "text",
  "content",
  "phone",
  "to",
  "from",
  "email",
  "name",
  "display_name",
  "query",
  "notes",
  "summary",
  "subject",
  "paragraphs",
  "pitch_body",
  "pinned_md",
  "password",
  "token",
  "html",
  "markdown",
  "knowledge"
]);

function summarizeMcpArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (REDACTED_ARG_KEYS.has(key)) {
      out[key] = "[redacted]";
      continue;
    }
    if (typeof value === "string") {
      out[key] = value.length > 80 ? `${value.slice(0, 77)}...` : value;
    } else if (typeof value === "number" || typeof value === "boolean" || value == null) {
      out[key] = value;
    } else {
      out[key] = "[omitted]";
    }
  }
  return out;
}

/**
 * Existence check for an admin grant. Throws on a query error so a blip
 * cannot be read as "no such business" and then as permission to proceed.
 * `getBusiness` collapses both into null, which is the wrong signal here.
 */
export async function loadBusinessIdentity(
  businessId: string
): Promise<{ id: string; name: string | null } | null> {
  const { createSupabaseServiceClient } = await import("@/lib/supabase/server");
  const db = await createSupabaseServiceClient();
  const { data, error } = await db
    .from("businesses")
    .select("id, name")
    .eq("id", businessId)
    .maybeSingle();
  if (error) throw new Error(`mcp admin business lookup: ${error.message}`);
  if (!data?.id) return null;
  return { id: data.id, name: typeof data.name === "string" ? data.name : null };
}

export async function auditMcpAdminCrossBusiness(
  auth: McpAuthUser,
  target: {
    businessId: string | null;
    businessName: string | null;
    fleet?: boolean;
    /** Look the name up when the caller does not already have it. */
    resolveName?: boolean;
  }
): Promise<void> {
  if (!isMcpConnectorPlatformAdmin(auth)) return;

  let businessName = target.businessName;
  if (target.resolveName && target.businessId) {
    try {
      const row = await loadBusinessIdentity(target.businessId);
      businessName = row?.name ?? null;
    } catch {
      businessName = null;
    }
  }

  const acted: McpActedOnBusiness = {
    businessId: target.businessId,
    businessName,
    fleet: target.fleet === true
  };
  const store = mcpCallStore.getStore();
  if (store) store.actedOn = acted;

  try {
    const { logAdminAction } = await import("@/lib/admin/audit");
    await logAdminAction({
      adminEmail: auth.email,
      action: "mcp_cross_business",
      businessId: target.businessId,
      detail: {
        actorUserId: auth.userId,
        tool: store?.tool ?? "mcp",
        businessName,
        fleet: acted.fleet,
        argsSummary: summarizeMcpArgs(store?.args ?? {})
      }
    });
  } catch {
    // Auditing must not take down the tool it records.
  }
}
