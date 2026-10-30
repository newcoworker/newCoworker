/**
 * Scoped per-business execution API (PR 5 of the tenant VPS execution series).
 *
 * POST /api/internal/vps-execution
 *   { businessId, runId, operation, runKind?, workerId?, failureReason? }
 *   operation: lease | claim | heartbeat | complete | fail
 *
 * Follows the repo's /api/internal/* route pattern (zod body, api-response
 * helpers, nodejs runtime, force-dynamic), but with stricter auth than the
 * older gateway adapters: ONLY the business's own vps_gateway_tokens
 * credential authorizes a call, for that business only. The shared
 * ROWBOAT_GATEWAY_TOKEN, the service-role key, the internal cron secret,
 * and any other unscoped credential are rejected, and a revoked token
 * stops working because token resolution filters revoked rows. See
 * src/lib/vps/scoped-execution.ts for the full auth and lease rules.
 *
 * Auth runs before any state is read or written, and the business id in
 * the body must match the business the token belongs to, so a token for
 * business A can never lease, claim, heartbeat, complete, or fail a run
 * of business B. Nothing in any response is a platform secret: responses
 * carry only the lease row for the caller's own business and run.
 *
 * Lease duration: VPS_EXECUTION_LEASE_MS, default 5 minutes (see
 * leaseDurationMs in the core module). Heartbeat refreshes the expiry
 * to now plus that duration; an expired lease frees the run for a
 * re-lease or re-claim by the scheduler or another worker. Complete is
 * idempotent: repeating it for the same run returns success with
 * alreadyDone true and applies no side effect twice.
 *
 * This route is the API only. It does not execute runs and it does not
 * touch any file under vps/; the VPS executor that calls it is PR 6.
 * It also does not validate queue membership: the lease ledger is the
 * authority for who holds a run, and queue tables stay central-side.
 */

import { z } from "zod";
import {
  errorResponse,
  handleRouteError,
  successResponse
} from "@/lib/api-response";
import {
  authenticateScopedExecution,
  createSupabaseExecutionLeaseStore,
  executeScopedOperation,
  ScopedExecutionError
} from "@/lib/vps/scoped-execution";

export const maxDuration = 30;
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const vpsExecutionBodySchema = z.object({
  businessId: z.string().uuid(),
  runId: z.string().uuid(),
  operation: z.enum(["lease", "claim", "heartbeat", "complete", "fail"]),
  runKind: z.string().min(1).max(60).default("aiflow"),
  workerId: z.string().min(1).max(120).optional(),
  failureReason: z.string().min(1).max(500).optional()
});

export async function POST(request: Request): Promise<Response> {
  let body: z.infer<typeof vpsExecutionBodySchema>;
  try {
    body = vpsExecutionBodySchema.parse(await request.json());
  } catch (err) {
    return handleRouteError(err);
  }

  if (body.operation === "fail" && !body.failureReason) {
    return errorResponse("VALIDATION_ERROR", "fail requires failureReason");
  }

  const auth = await authenticateScopedExecution(request, body.businessId);
  if (!auth.ok) {
    return errorResponse(
      auth.status === 403 ? "FORBIDDEN" : "UNAUTHORIZED",
      auth.message,
      auth.status
    );
  }

  try {
    const result = await executeScopedOperation(
      createSupabaseExecutionLeaseStore(),
      body.operation,
      {
        businessId: body.businessId,
        runId: body.runId,
        runKind: body.runKind,
        workerId: body.workerId,
        failureReason: body.failureReason
      }
    );
    return successResponse({
      operation: body.operation,
      businessId: body.businessId,
      runId: body.runId,
      runKind: body.runKind,
      lease: result.lease,
      ...(result.alreadyDone ? { alreadyDone: true } : {})
    });
  } catch (err) {
    if (err instanceof ScopedExecutionError) {
      return errorResponse("CONFLICT", err.message, err.status);
    }
    return handleRouteError(err);
  }
}
