/**
 * POST /api/webhooks/zoom/dev, the event notification URL for the Marketplace
 * app's DEVELOPMENT client. Zoom's update review asks for development
 * endpoints separate from production, so the Development tab's event
 * subscription posts here while the Production tab keeps /api/webhooks/zoom.
 *
 * Same handler as production: every delivery is verified with the app's
 * Secret Token (x-zm-signature, 5-minute window), the url_validation
 * challenge is answered in Zoom's exact shape, and the verified client env
 * still scopes which tenants a delivery may touch.
 */
export { POST } from "../route";

export const dynamic = "force-dynamic";
export const maxDuration = 120;
