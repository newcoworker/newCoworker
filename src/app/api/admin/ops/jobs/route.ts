/**
 * POST /api/admin/ops/jobs
 * GET  /api/admin/ops/jobs
 *
 * Admin + MFA. Creates a durable ops job, or lists recent ones.
 * The response is the public job (redacted log). SSH keys and platform
 * secrets are never included.
 */

import { requireAdmin } from "@/lib/auth";
import { getBusiness } from "@/lib/db/businesses";
import { listActiveVpsSshKeys, newestKeyPerBusiness } from "@/lib/db/vps-ssh-keys";
import { recordSystemLog } from "@/lib/db/system-logs";
import { assessOpsRequest, opsAuditEvent, opsStepTotal } from "@/lib/admin/ops-catalog";
import { kickAdminOpsWorker } from "@/lib/admin/ops-kick";
import {
  insertAdminOpsJob,
  listAdminOpsJobs,
  listOpenSwapJobs,
  toPublicOpsJob,
  type OpsTarget
} from "@/lib/admin/ops-jobs";
import { swapJobTouches } from "@/lib/vps/swap-tenants";
import { secretValuesFromEnv } from "@/lib/admin/ops-redact";
import { successResponse, errorResponse, handleRouteError } from "@/lib/api-response";

export const dynamic = "force-dynamic";

async function loadTargets(
  scope: "tenant" | "fleet",
  businessId: string | null
): Promise<OpsTarget[]> {
  const keys = newestKeyPerBusiness(await listActiveVpsSshKeys());
  const targets: OpsTarget[] = [];
  for (const key of keys) {
    if (scope === "tenant" && key.business_id !== businessId) continue;
    const business = await getBusiness(key.business_id);
    targets.push({
      businessId: key.business_id,
      businessName: business?.name ?? key.business_id,
      vpsId: key.hostinger_vps_id
    });
  }
  return targets;
}

export async function GET(request: Request) {
  try {
    await requireAdmin();
    const url = new URL(request.url);
    const raw = Number(url.searchParams.get("limit") ?? "30");
    const limit = Number.isInteger(raw) && raw >= 1 && raw <= 50 ? raw : 30;
    const jobs = await listAdminOpsJobs(limit);
    const secrets = secretValuesFromEnv(process.env);
    return successResponse({ jobs: jobs.map((job) => toPublicOpsJob(job, secrets)) });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function POST(request: Request) {
  try {
    const admin = await requireAdmin();
    const body = await request.json().catch(() => null);
    const assessment = assessOpsRequest(body);
    if (!assessment.ok) return errorResponse("VALIDATION_ERROR", assessment.message);

    if (assessment.kind === "swap_vps" && !assessment.dryRun && assessment.businessId) {
      const other = String(assessment.params.otherBusinessId ?? "");
      const open = await listOpenSwapJobs();
      const hit = open.find((job) => swapJobTouches(job, [assessment.businessId as string, other]));
      if (hit) return errorResponse("CONFLICT", `A swap is already open (${hit.id})`, 409);
    }

    const targets =
      assessment.kind === "deploy_email_worker"
        ? [{ businessId: "platform", businessName: "nc-email-inbound", vpsId: "" }]
        : await loadTargets(assessment.scope, assessment.businessId);
    if (
      assessment.kind !== "vps_posture_check" &&
      assessment.kind !== "deploy_email_worker" &&
      targets.length === 0
    ) {
      return errorResponse("NOT_FOUND", "No active VPS for that scope");
    }

    const job = await insertAdminOpsJob({
      kind: assessment.kind,
      scope: assessment.scope,
      businessId: assessment.businessId,
      dryRun: assessment.dryRun,
      params: assessment.params,
      actorEmail: admin.email ?? admin.userId,
      stepTotal: opsStepTotal(assessment.kind, assessment.dryRun, targets.length),
      targets
    });

    const audit = opsAuditEvent({
      id: job.id,
      kind: job.kind,
      scope: job.scope,
      businessId: job.business_id,
      actorEmail: job.actor_email,
      dryRun: job.dry_run,
      destructive: assessment.destructive,
      params: job.params,
      targetIds: job.targets.map((target) => target.businessId)
    });
    if (audit) await recordSystemLog(audit);

    const kicked = await kickAdminOpsWorker(job.id);
    const secrets = secretValuesFromEnv(process.env);
    return successResponse(
      {
        job: toPublicOpsJob(job, secrets),
        workerStarted: kicked.ok,
        workerNote: kicked.ok ? null : kicked.skipped
      },
      202
    );
  } catch (err) {
    return handleRouteError(err);
  }
}
