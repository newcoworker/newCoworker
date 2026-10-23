/**
 * Sellable Square catalog variations for the meeting-type picker.
 * Empty when Square is not connected. The charged price is still the
 * amount the owner typed. The catalog item is only the line Square shows.
 */
import { z } from "zod";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { getActiveSquareConnection } from "@/lib/db/square-connections";
import { listSquareCatalog } from "@/lib/square/api";

const businessIdSchema = z.string().uuid();

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const parsed = businessIdSchema.safeParse(url.searchParams.get("businessId"));
    if (!parsed.success) {
      return errorResponse("VALIDATION_ERROR", "businessId is required");
    }
    const user = await getAuthUser();
    if (!user?.email) return errorResponse("UNAUTHORIZED", "Authentication required");
    if (!user.isAdmin) {
      await requireBusinessRole(parsed.data, "manage_settings");
    }
    const conn = await getActiveSquareConnection(parsed.data);
    if (!conn) return successResponse({ connected: false, variations: [] });
    const variations = await listSquareCatalog(conn);
    return successResponse({
      connected: true,
      variations: variations.map((item) => ({
        id: item.id,
        name: item.name,
        priceCents: item.priceCents,
        currency: item.currency
      }))
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
