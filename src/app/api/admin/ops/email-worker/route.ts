/**
 * GET /api/admin/ops/email-worker
 *
 * Admin + MFA. The version Cloudflare is serving for nc-email-inbound,
 * or which of CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID is missing.
 * The token stays on the server.
 */

import { requireAdmin } from "@/lib/auth";
import { emailWorkerDir, readEmailWorkerDeploymentFromDisk } from "@/lib/admin/email-worker-deploy";
import { successResponse, handleRouteError } from "@/lib/api-response";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await requireAdmin();
    const status = await readEmailWorkerDeploymentFromDisk({
      workerDir: emailWorkerDir(),
      env: process.env,
      fetchImpl: fetch
    });
    return successResponse(status);
  } catch (err) {
    return handleRouteError(err);
  }
}
