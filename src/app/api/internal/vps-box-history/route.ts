import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse, handleRouteError } from "@/lib/api-response";
import { withSweepRun } from "@/lib/cron/sweep-run";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { HostingerClient, DEFAULT_HOSTINGER_BASE_URL } from "@/lib/hostinger/client";
import { insertBoxEvents } from "@/lib/vps/box-events";
import { runHostingerHistorySweep } from "@/lib/vps/hostinger-box-snapshot";
import { logger } from "@/lib/logger";

export const maxDuration = 60;
export const runtime = "nodejs";

type BizRow = { id: string; hostinger_vps_id: string | null; status: string | null };

type QueryError = {
  message?: string;
  code?: string;
  details?: string | null;
  hint?: string | null;
};

/** Thrown only for a failed database read, so the response can name the failure without echoing the driver text. */
class VpsBoxHistoryQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VpsBoxHistoryQueryError";
  }
}

function isStatementTimeout(error: QueryError, message: string): boolean {
  return error.code === "57014" || /statement timeout/i.test(message);
}

function throwQueryError(scope: string, error: QueryError): never {
  const message =
    typeof error.message === "string" && error.message.trim()
      ? error.message
      : "unknown database error";
  logger.error("vps-box-history database query failed", {
    scope,
    code: typeof error.code === "string" ? error.code : null,
    errorMessage: message,
    details: error.details ?? null,
    hint: error.hint ?? null
  });
  throw new VpsBoxHistoryQueryError(
    isStatementTimeout(error, message) ? "Database statement timeout" : "Database query failed"
  );
}

async function runSweep(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }
  try {
    const token = (process.env.HOSTINGER_API_TOKEN ?? "").trim();
    if (!token) {
      return successResponse({ considered: 0, snapshotted: 0, errors: [], skipped: "no_token" });
    }
    const db = await createSupabaseServiceClient();
    const nowMs = Date.now();
    const client = new HostingerClient({
      baseUrl: process.env.HOSTINGER_API_BASE_URL ?? DEFAULT_HOSTINGER_BASE_URL,
      token
    });
    const result = await runHostingerHistorySweep({
      nowMs,
      listCandidates: async () => {
        const { data, error } = await db
          .from("businesses")
          .select("id, hostinger_vps_id, status")
          .not("hostinger_vps_id", "is", null)
          .limit(200);
        if (error) throwQueryError("businesses", error);
        return (data ?? []) as BizRow[];
      },
      listRecentActions: async () => {
        const { data, error } = await db
          .from("vps_box_events")
          .select("business_id, observed_at")
          .eq("kind", "hostinger_actions")
          .order("observed_at", { ascending: false })
          .limit(500);
        if (error) throwQueryError("vps_box_events", error);
        return (data ?? []) as { business_id: string; observed_at: string }[];
      },
      listActions: (vmId) => client.listActions(vmId),
      getVirtualMachine: (vmId) => client.getVirtualMachine(vmId),
      insert: async (businessId, events) => {
        await insertBoxEvents(db, businessId, events, nowMs);
      }
    });
    return successResponse(result);
  } catch (err) {
    if (err instanceof VpsBoxHistoryQueryError) {
      return errorResponse("DB_ERROR", err.message, 500);
    }
    return handleRouteError(err);
  }
}

export const POST = withSweepRun("vps-box-history", runSweep);
