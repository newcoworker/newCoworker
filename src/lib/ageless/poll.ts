/**
 * Poll Ageless for leads newer than the connection's cursor.
 *
 * While the path catalog is unpublished, each active connection is stamped
 * `api_unpublished` and nothing is fetched. The internal route calls this.
 * It is not on a timer until the portal documents the list endpoint: a
 * timer that only writes "unpublished" would touch every row for no leads.
 */
import {
  AGELESS_FIRST_POLL_LOOKBACK_MS,
  type AgelessApiCatalog
} from "@/lib/ageless/catalog";
import { listAgelessContacts, type AgelessListResult } from "@/lib/ageless/client";
import { ingestAgelessLead, type AgelessIngestResult } from "@/lib/ageless/ingest";
import {
  listAgelessConnectionsForPoll,
  stampAgelessPoll,
  type AgelessConnectionRow,
  type AgelessPollStatus
} from "@/lib/db/ageless-connections";

export type AgelessPollOutcome = {
  businessId: string;
  status: AgelessPollStatus;
  filed: number;
  skipped: number;
  errors: number;
  message: string | null;
};

function sinceIso(conn: AgelessConnectionRow, now: Date): string {
  if (conn.last_poll_at) return conn.last_poll_at;
  return new Date(now.getTime() - AGELESS_FIRST_POLL_LOOKBACK_MS).toISOString();
}

export async function pollOneAgelessConnection(
  conn: AgelessConnectionRow,
  deps: {
    list?: typeof listAgelessContacts;
    ingest?: typeof ingestAgelessLead;
    now?: () => Date;
    catalog?: AgelessApiCatalog;
  } = {}
): Promise<AgelessPollOutcome> {
  const list = deps.list ?? listAgelessContacts;
  const ingest = deps.ingest ?? ingestAgelessLead;
  const now = deps.now ?? (() => new Date());
  if (!conn.is_active) {
    return {
      businessId: conn.business_id,
      status: "skipped",
      filed: 0,
      skipped: 0,
      errors: 0,
      message: "Connection is paused"
    };
  }
  const listed: AgelessListResult = await list({
    apiKey: conn.apiKey,
    apiBaseUrl: conn.api_base_url,
    since: sinceIso(conn, now()),
    ...(deps.catalog ? { catalog: deps.catalog } : {})
  });
  if (!listed.ok) {
    return {
      businessId: conn.business_id,
      status: listed.reason,
      filed: 0,
      skipped: 0,
      errors: 0,
      message: listed.message
    };
  }
  let filed = 0;
  let skipped = listed.skipped;
  let errors = 0;
  for (const lead of listed.leads) {
    try {
      const result: AgelessIngestResult = await ingest(conn.business_id, lead);
      if (result.ok) filed += 1;
      else skipped += 1;
    } catch {
      errors += 1;
    }
  }
  return {
    businessId: conn.business_id,
    status: "ok",
    filed,
    skipped,
    errors,
    message: null
  };
}

export async function runAgelessPoll(): Promise<{
  outcomes: AgelessPollOutcome[];
  undecryptable: number;
}> {
  const { connections, undecryptable } = await listAgelessConnectionsForPoll();
  const outcomes: AgelessPollOutcome[] = [];
  for (const conn of connections) {
    const at = new Date().toISOString();
    try {
      const outcome = await pollOneAgelessConnection(conn);
      await stampAgelessPoll(conn.business_id, outcome.status, at);
      outcomes.push(outcome);
    } catch (err) {
      outcomes.push({
        businessId: conn.business_id,
        status: "http_error",
        filed: 0,
        skipped: 0,
        errors: 1,
        message: err instanceof Error ? err.message : String(err)
      });
    }
  }
  return { outcomes, undecryptable };
}
