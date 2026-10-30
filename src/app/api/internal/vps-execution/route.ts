/**
 * Scoped per-business execution API (PR 5 rework, replacing draft PR #2163).
 *
 * POST /api/internal/vps-execution
 *   { businessId, runId?, operation, runKind?, workerId, failureReason? }
 *   operation: lease | heartbeat | complete | fail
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
 * business A can never heartbeat, complete, or fail a run of business B.
 * Nothing in any response is a platform secret: responses carry only the
 * lease row for the caller's own business and run.
 *
 * There is deliberately no lease-by-runId and no separate claim
 * operation. Lease claims the next queued run for the business through
 * the central claim path (priority lane and per-business bulk cap
 * included), so a caller cannot point the API at an arbitrary UUID, and
 * lease plus claim cannot diverge. Heartbeat, complete, and fail take a
 * runId, and the RPCs validate it against the caller's live lease: a
 * runId that does not exist, belongs to another business, or has no live
 * lease for this worker matches nothing and returns a 409, with no
 * existence oracle distinguishing those cases.
 *
 * Lease duration: VPS_EXECUTION_LEASE_MS, default 5 minutes (see
 * leaseDurationMs in the core module). Heartbeat refreshes the expiry
 * to now plus that duration; an expired lease frees the run for a
 * re-lease by the scheduler or another worker. Complete is idempotent:
 * repeating it for the same run returns success with alreadyDone true
 * and applies no side effect twice.
 *
 * Rollout: a business with no vps_execution_rollout row, or with the
 * flag off, gets a 403 on lease. Heartbeat, complete, and fail do not
 * check the flag, so turning a business off never strands in-flight
 * work.
 *
 * This route is the API only. It does not execute runs and it does not
 * touch any file under vps/; the VPS executor that calls it is PR 6.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import {
  errorResponse,
  handleRouteError,
  successResponse
} from "@/lib/api-response";
import {
  authenticateScopedExecution,
  createSupabaseScopedExecutionDb,
  executeScopedOperation,
  ScopedExecutionError
} from "@/lib/vps/scoped-execution";

export const maxDuration = 30;
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const vpsExecutionBodySchema = z.object({
  businessId: z.string().uuid(),
  runId: z.string().uuid().optional(),
  operation: z.enum(["lease", "heartbeat", "complete", "fail"]),
  runKind: z.enum(["aiflow"]).default("aiflow"),
  workerId: z.string().min(1).max(120),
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
  if (body.operation === "lease" && body.runId) {
    return errorResponse(
      "VALIDATION_ERROR",
      "lease takes no runId; it claims the next queued run for the business"
    );
  }
  if (body.operation !== "lease" && !body.runId) {
    return errorResponse("VALIDATION_ERROR", `${body.operation} requires runId`);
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
      createSupabaseScopedExecutionDb(),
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
      runId: result.run?.id ?? body.runId ?? null,
      runKind: body.runKind,
      ...(result.leased !== undefined ? { leased: result.leased } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
      lease: result.lease,
      ...(result.run ? { run: result.run } : {}),
      ...(result.alreadyDone ? { alreadyDone: true } : {})
    });
  } catch (err) {
    if (err instanceof ScopedExecutionError) {
      if (err.status === 400) return errorResponse("VALIDATION_ERROR", err.message, 400);
      if (err.status === 403) return errorResponse("FORBIDDEN", err.message, 403);
      if (err.status === 409 && err.data?.existingLease) {
        return NextResponse.json(
          {
            ok: false,
            error: { code: "CONFLICT", message: err.message },
            data: { existingLease: err.data.existingLease }
          },
          { status: 409 }
        );
      }
      return errorResponse("CONFLICT", err.message, err.status);
    }
    return handleRouteError(err);
  }
}
