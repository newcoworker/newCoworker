/**
 * Zoom OAuth callback for the DEVELOPMENT client, registered only on the
 * Marketplace Development tab. Zoom's update review requires the development
 * client to use its own redirect URL, separate from production. Only the
 * accounts in ZOOM_DEV_OAUTH_BUSINESS_IDS (the Zoom Review Sandbox) are ever
 * sent here, and a production state is refused. See ../../callback/handler.ts.
 */
import { ZOOM_DEVELOPMENT_CALLBACK_PATH } from "@/lib/zoom/oauth";
import { handleZoomOAuthCallback } from "../../callback/handler";

export async function GET(request: Request) {
  return handleZoomOAuthCallback(request, {
    callbackPath: ZOOM_DEVELOPMENT_CALLBACK_PATH,
    requiredClientEnv: "development"
  });
}
