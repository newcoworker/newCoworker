/**
 * Owner-facing Ageless AI connection.
 *
 *   GET    ?businessId=…  → dashboard row (webhook token, no API key)
 *   PUT    {businessId, apiKey?, apiBaseUrl?, isActive?}
 *   DELETE {businessId}
 *
 * A row can exist with no API key: the webhook URL is ours. The key is
 * stored encrypted for the day the list endpoint is published. Auth is
 * the same manage_settings gate as the other integration routes.
 */
import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { AGELESS_PORTAL_GAPS, agelessApiIsPublished } from "@/lib/ageless/catalog";
import {
  AgelessConnectionError,
  deleteAgelessConnection,
  getDashboardAgelessConnection,
  upsertAgelessConnection
} from "@/lib/db/ageless-connections";

export const dynamic = "force-dynamic";

const businessIdSchema = z.string().uuid();

const putSchema = z.object({
  businessId: z.string().uuid(),
  apiKey: z.string().max(4096).nullable().optional(),
  apiBaseUrl: z.string().max(300).nullable().optional(),
  isActive: z.boolean().optional()
});

async function authorize(businessId: string) {
  const user = await getAuthUser();
  if (!user?.email) return null;
  if (!user.isAdmin) await requireBusinessRole(businessId, "manage_settings");
  return user;
}

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const parsed = businessIdSchema.safeParse(url.searchParams.get("businessId"));
    if (!parsed.success) return errorResponse("VALIDATION_ERROR", "businessId is required");
    const user = await authorize(parsed.data);
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");
    const connection = await getDashboardAgelessConnection(parsed.data);
    return successResponse({
      connection,
      pollingPublished: agelessApiIsPublished(),
      portalGaps: AGELESS_PORTAL_GAPS
    });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function PUT(request: Request) {
  try {
    const json = (await request.json().catch(() => null)) as unknown;
    const body = putSchema.parse(json);
    const user = await authorize(body.businessId);
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");
    const connection = await upsertAgelessConnection(body.businessId, {
      apiKey: body.apiKey,
      apiBaseUrl: body.apiBaseUrl,
      isActive: body.isActive
    });
    return successResponse({
      connection,
      pollingPublished: agelessApiIsPublished(),
      portalGaps: AGELESS_PORTAL_GAPS
    });
  } catch (err) {
    if (err instanceof AgelessConnectionError) {
      return errorResponse("VALIDATION_ERROR", err.code);
    }
    return handleRouteError(err);
  }
}

export async function DELETE(request: Request) {
  try {
    const json = (await request.json().catch(() => null)) as unknown;
    const body = z.object({ businessId: z.string().uuid() }).parse(json);
    const user = await authorize(body.businessId);
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");
    await deleteAgelessConnection(body.businessId);
    return successResponse({ deleted: true });
  } catch (err) {
    return handleRouteError(err);
  }
}
