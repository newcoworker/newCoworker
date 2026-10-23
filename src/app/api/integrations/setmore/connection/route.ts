/**
 * Setmore Pro connection.
 *
 *   GET    ?businessId=  → { enabled, connection } (no ciphertext)
 *   PUT    { businessId, refreshToken?, defaultServiceKey?, defaultStaffKey? }
 *   DELETE { businessId }
 *
 * Pro is on for this business when an active row holds a refresh token.
 * A pasted token is exchanged for an access token before it is stored.
 * The refresh token is encrypted and is never returned.
 */
import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import {
  deleteSetmoreConnection,
  getPublicSetmoreConnection,
  SetmoreConnectionError,
  upsertSetmoreConnection,
  type PublicSetmoreConnection
} from "@/lib/db/setmore-connections";

export const dynamic = "force-dynamic";

const businessIdSchema = z.string().uuid();
const RATE = { interval: 60 * 1000, maxRequests: 20 };

const putSchema = z.object({
  businessId: z.string().uuid(),
  refreshToken: z.string().optional(),
  defaultServiceKey: z.string().nullable().optional(),
  defaultStaffKey: z.string().nullable().optional()
});

const deleteSchema = z.object({ businessId: z.string().uuid() });

async function authorize(businessId: string) {
  const user = await getAuthUser();
  if (!user?.email) return null;
  if (!user.isAdmin) await requireBusinessRole(businessId, "manage_settings");
  return user;
}

function setmoreProActive(connection: PublicSetmoreConnection | null): boolean {
  return connection?.is_active === true && connection.has_refresh_token;
}

function connectionError(err: SetmoreConnectionError) {
  if (err.code === "refresh_token_required") {
    return errorResponse("VALIDATION_ERROR", "A refresh token is required to connect Setmore.");
  }
  if (err.code === "refresh_token_invalid") {
    return errorResponse("VALIDATION_ERROR", "That refresh token is not valid.");
  }
  if (err.code === "refresh_token_rejected") {
    return errorResponse(
      "VALIDATION_ERROR",
      "Setmore did not accept that refresh token. Check the token Setmore emailed you and try again."
    );
  }
  if (err.code === "refresh_token_unverified") {
    return errorResponse(
      "VALIDATION_ERROR",
      "Setmore could not be reached to check that refresh token. Nothing was saved. Try again."
    );
  }
  return errorResponse("VALIDATION_ERROR", "Check the service and staff keys and try again.");
}

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const parsed = businessIdSchema.safeParse(url.searchParams.get("businessId"));
    if (!parsed.success) return errorResponse("VALIDATION_ERROR", "businessId is required");
    const user = await authorize(parsed.data);
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");
    const limiter = rateLimit(`setmore-pro:${parsed.data}`, RATE);
    if (!limiter.success) return errorResponse("CONFLICT", "Rate limit exceeded, retry shortly.", 429);
    const connection = await getPublicSetmoreConnection(parsed.data);
    return successResponse({ enabled: setmoreProActive(connection), connection });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function PUT(request: Request) {
  try {
    const body = putSchema.parse(await request.json());
    const user = await authorize(body.businessId);
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");
    const limiter = rateLimit(`setmore-pro:${body.businessId}`, RATE);
    if (!limiter.success) return errorResponse("CONFLICT", "Rate limit exceeded, retry shortly.", 429);
    const connection = await upsertSetmoreConnection(body.businessId, {
      refreshToken: body.refreshToken,
      defaultServiceKey: body.defaultServiceKey,
      defaultStaffKey: body.defaultStaffKey
    });
    return successResponse({ enabled: setmoreProActive(connection), connection });
  } catch (err) {
    if (err instanceof SetmoreConnectionError) return connectionError(err);
    return handleRouteError(err);
  }
}

export async function DELETE(request: Request) {
  try {
    const body = deleteSchema.parse(await request.json());
    const user = await authorize(body.businessId);
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");
    const limiter = rateLimit(`setmore-pro:${body.businessId}`, RATE);
    if (!limiter.success) return errorResponse("CONFLICT", "Rate limit exceeded, retry shortly.", 429);
    await deleteSetmoreConnection(body.businessId);
    return successResponse({ enabled: false, connection: null });
  } catch (err) {
    if (err instanceof SetmoreConnectionError) return connectionError(err);
    return handleRouteError(err);
  }
}
