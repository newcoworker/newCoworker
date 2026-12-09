/**
 * Owner confirmation for knowledge contradictions.
 *
 * GET  /api/dashboard/knowledge-conflicts
 *      → { conflicts: [{ id, factKey, factLabel, kind, question, values, detectedAt }] }
 *      Open conflicts for the active business, newest first.
 *
 * POST /api/dashboard/knowledge-conflicts
 *      { conflictId, confirmedValue } → resolves the conflict: every
 *      conflicting location is rewritten to the confirmed value through the
 *      normal versioned save paths, and the owner gets the edit summary.
 *      { conflictId, dismiss: true } → dismisses the conflict. Nothing is // pragma: allowlist secret
 *      rewritten. The same value set is not asked again.
 *      { conflictId, revert: true } → undoes a resolution or a dismissal // pragma: allowlist secret
 *      and re-opens it.
 *
 * Owner only: confirming a value rewrites the business's knowledge, the
 * same bar as the knowledge tools. An impersonating admin resolves through
 * view-as as the tenant's owner, like every other owner write.
 */

import { z } from "zod";
import type { NextResponse } from "next/server";
import { getAuthUser, type AuthUser } from "@/lib/auth";
import { resolveActiveBusinessContext } from "@/lib/dashboard/active-business";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import { listOpenConflicts } from "@/lib/knowledge-contradictions/store";
import { ownerConflictQuestion } from "@/lib/knowledge-contradictions/detect";
import {
  KNOWLEDGE_CONFLICT_WRITE_RATE,
  knowledgeConflictActorKey,
  knowledgeConflictWriteRateKey
} from "@/lib/knowledge-contradictions/chat-resolve";
import {
  dismissConflict,
  resolveConflict,
  revertConflictResolution
} from "@/lib/knowledge-contradictions/resolve";

export const dynamic = "force-dynamic";

const postBodySchema = z.object({
  conflictId: z.string().uuid(),
  confirmedValue: z.string().max(200).optional(),
  revert: z.boolean().optional(),
  dismiss: z.boolean().optional()
});

/** Explicitly annotated so `"error" in auth` narrows cleanly (an inferred
 * union would synthesize `error?: undefined` onto the success branch, and
 * the `auth.error` return would widen the handlers to NextResponse |
 * undefined). Same shape as the deals route's authorize. */
async function authorize(
  request: Request
): Promise<{ error: NextResponse } | { user: AuthUser; businessId: string }> {
  const user = await getAuthUser();
  if (!user) return { error: errorResponse("UNAUTHORIZED", "Authentication required") };
  const ctx = await resolveActiveBusinessContext(user);
  if (!ctx.businessId) {
    return { error: errorResponse("NOT_FOUND", "No business found for this account") };
  }
  if (ctx.role !== "owner") {
    return { error: errorResponse("FORBIDDEN", "Only the business owner can confirm knowledge values") };
  }
  return { user, businessId: ctx.businessId };
}

export async function GET(request: Request) {
  try {
    const auth = await authorize(request);
    if ("error" in auth) return auth.error;
    const rows = await listOpenConflicts(auth.businessId);
    return successResponse({
      conflicts: rows.map((row) => ({
        id: row.id,
        factKey: row.fact_key,
        factLabel: row.fact_label,
        kind: row.kind,
        question: ownerConflictQuestion({
          factKey: row.fact_key,
          factLabel: row.fact_label,
          kind: row.kind,
          values: row.values
        }),
        values: row.values,
        detectedAt: row.detected_at
      }))
    });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function POST(request: Request) {
  try {
    const auth = await authorize(request);
    if ("error" in auth) return auth.error;
    // The write rate lives in chat-resolve.ts so the dashboard card and
    // the dashboard-chat tool share one budget and one key; changing one
    // without the other is a compile error, not a silent drift. The
    // actor is the canonical key (normalized email, else user id), so
    // the card and chat record the same actor for the same owner.
    const actor = knowledgeConflictActorKey(auth.user.email, auth.user.userId);
    const limiter = rateLimit(
      knowledgeConflictWriteRateKey(auth.businessId, actor),
      KNOWLEDGE_CONFLICT_WRITE_RATE
    );
    if (!limiter.success) {
      // No RATE_LIMITED code exists in the shared ErrorCode union; the
      // book routes use CONFLICT with an explicit 429 for the same shape.
      return errorResponse("CONFLICT", "Too many confirmation attempts, try again shortly", 429);
    }
    const body = postBodySchema.parse(await request.json());
    if (body.revert === true && body.dismiss === true) { // pragma: allowlist secret
      return errorResponse(
        "VALIDATION_ERROR",
        "Say whether to undo the last answer or to dismiss the conflict, not both."
      );
    }
    if (body.dismiss === true && body.confirmedValue !== undefined) { // pragma: allowlist secret
      return errorResponse(
        "VALIDATION_ERROR",
        "Dismiss leaves both values as they are, so do not also send a confirmed value."
      );
    }
    if (body.revert === true) {
      const result = await revertConflictResolution(
        auth.businessId,
        body.conflictId,
        actor
      );
      if (!result.ok) return errorResponse("VALIDATION_ERROR", result.message);
      return successResponse({ undone: true, edits: result.edits, message: result.message });
    }
    if (body.dismiss === true) { // pragma: allowlist secret
      const result = await dismissConflict(auth.businessId, body.conflictId, actor);
      if (!result.ok) return errorResponse("VALIDATION_ERROR", result.message);
      return successResponse({ dismissed: true, edits: result.edits, message: result.message }); // pragma: allowlist secret
    }
    if (body.confirmedValue === undefined) {
      return errorResponse("VALIDATION_ERROR", "Pick one of the values found, or type the current value.");
    }
    const result = await resolveConflict(
      auth.businessId,
      body.conflictId,
      body.confirmedValue,
      actor
    );
    if (!result.ok) return errorResponse("VALIDATION_ERROR", result.message);
    return successResponse({
      resolved: true,
      confirmedValue: result.confirmedValue,
      edits: result.edits,
      message: result.message
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
