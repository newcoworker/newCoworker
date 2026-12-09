/**
 * Zoom OAuth callback for the PRODUCTION client, registered on the
 * Marketplace Production tab. Every tenant's connect lands here. See
 * ./handler.ts for the flow.
 *
 * It does not refuse a development-marked state (unchanged behavior). Since
 * the development client now redirects to /dev/callback, none should arrive
 * here; if one did, the code exchange presents the development redirect URI
 * and Zoom rejects it, which surfaces as a normal "try again" banner.
 */
import { ZOOM_PRODUCTION_CALLBACK_PATH } from "@/lib/zoom/oauth";
import { handleZoomOAuthCallback } from "./handler";

export async function GET(request: Request) {
  return handleZoomOAuthCallback(request, {
    callbackPath: ZOOM_PRODUCTION_CALLBACK_PATH,
    requiredClientEnv: null
  });
}
