/**
 * GET /o/<code>, the campaign open pixel.
 *
 * Public by design: the code is the capability, the same idea as /c/<code>.
 * The response is always the 1x1 GIF, including when the open write fails
 * or the code is unknown.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { CAMPAIGN_OPEN_GIF, recordCampaignOpenBeacon } from "@/lib/campaigns/opens";
import { logger } from "@/lib/logger";

export const dynamic = "force-dynamic";

const GIF_HEADERS = {
  "Content-Type": "image/gif",
  "Cache-Control": "no-store, private",
  "Content-Length": String(CAMPAIGN_OPEN_GIF.length)
};

async function record(request: Request, code: string, method: "GET" | "HEAD"): Promise<void> {
  try {
    const db = await createSupabaseServiceClient();
    await recordCampaignOpenBeacon(db, {
      code,
      method,
      userAgent: request.headers.get("user-agent")
    });
  } catch (err) {
    logger.warn("campaign open pixel could not record", {
      code,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

export async function HEAD(
  request: Request,
  context: { params: Promise<{ code: string }> }
): Promise<Response> {
  const { code } = await context.params;
  await record(request, code, "HEAD");
  return new Response(null, { status: 200, headers: GIF_HEADERS });
}

export async function GET(
  request: Request,
  context: { params: Promise<{ code: string }> }
): Promise<Response> {
  const { code } = await context.params;
  await record(request, code, "GET");
  return new Response(CAMPAIGN_OPEN_GIF, { status: 200, headers: GIF_HEADERS });
}
