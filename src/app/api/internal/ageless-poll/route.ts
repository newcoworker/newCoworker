/**
 * One Ageless lead poll across every active connection.
 *
 * Auth: `Authorization: Bearer <INTERNAL_CRON_SECRET>`.
 *
 * Not scheduled. The list endpoint is unpublished, so a timer would only
 * stamp `api_unpublished`. Call this once the catalog in
 * `src/lib/ageless/catalog.ts` is filled in.
 */
import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { runAgelessPoll } from "@/lib/ageless/poll";

export const maxDuration = 60;
export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }
  try {
    return successResponse(await runAgelessPoll());
  } catch (err) {
    return handleRouteError(err);
  }
}
