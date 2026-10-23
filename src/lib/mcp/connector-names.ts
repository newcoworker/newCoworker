/**
 * Central lookup of which MCP client sent a logged text.
 *
 * The name lives beside sms_outbound_log, not on it. That log is copied to
 * residency boxes, and a new column there wedges replay until every box is
 * redeployed. This table stays central. The log id is the same on the box,
 * so a thread read from either place can still label the bubble.
 */

import { logger } from "@/lib/logger";
import { connectorClientDisplayName } from "@/lib/mcp/connector-client-name";

type NameRow = { outbound_log_id?: string; client_name?: string | null };

type NameQuery = PromiseLike<{
  data: NameRow[] | null;
  error: { message: string } | null;
}>;

// The generated Supabase client is generic enough that a structural
// parameter here trips TS2589 ("excessively deep"). Callers pass the
// service client or a test double; the cast stays inside this function.
type ConnectorNameQuery = {
  from: (table: string) => {
    select: (columns: string) => {
      eq: (column: string, value: string) => {
        in: (column: string, values: string[]) => NameQuery;
      };
    };
  };
};

export async function connectorNamesByOutboundId(
  db: unknown,
  businessId: string,
  outboundLogIds: string[]
): Promise<Map<string, string>> {
  const client = db as ConnectorNameQuery;
  const names = new Map<string, string>();
  if (outboundLogIds.length === 0) return names;
  const { data, error } = await client
    .from("sms_outbound_connector_clients")
    .select("outbound_log_id, client_name")
    .eq("business_id", businessId)
    .in("outbound_log_id", outboundLogIds);
  if (error) {
    logger.warn("sms connector client name lookup failed", { error: error.message });
    return names;
  }
  for (const row of data ?? []) {
    if (typeof row.outbound_log_id !== "string") continue;
    const name = connectorClientDisplayName(row.client_name);
    if (name) names.set(row.outbound_log_id, name);
  }
  return names;
}
