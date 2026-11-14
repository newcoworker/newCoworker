import { requireAdmin } from "@/lib/auth";
import { orchestrateProvisioning } from "@/lib/provisioning/orchestrate";
import { enqueueProvisioningJob, runProvisioningJob } from "@/lib/provisioning/jobs";
import { getBusiness } from "@/lib/db/businesses";
import { getSubscription } from "@/lib/db/subscriptions";
import {
  hostingerIdIsLiveBox,
  resolvePurchaseSizeForBusiness
} from "@/lib/vps/hardware-purchase";
import { successResponse, errorResponse, handleRouteError } from "@/lib/api-response";
import { z } from "zod";

const schema = z.object({
  businessId: z.string().uuid(),
  ownerEmail: z.string().email().optional(),
  ownerPhone: z.string().optional()
});

export async function POST(request: Request) {
  try {
    await requireAdmin();

    const body = schema.parse(await request.json());
    const business = await getBusiness(body.businessId);
    if (!business) return errorResponse("NOT_FOUND", "Business not found");

    // Term-aware purchase: if a purchase is needed, buy the box at the
    // tenant's committed contract term rather than always monthly.
    const subscription = await getSubscription(body.businessId);

    const vpsSize = await resolvePurchaseSizeForBusiness({
      businessId: business.id,
      tier: business.tier,
      deployedPin: business.vps_size ?? null,
      override: business.vps_size_override ?? null,
      hasLiveBox: hostingerIdIsLiveBox(business.hostinger_vps_id)
    });
    const billingPeriod = subscription?.billing_period ?? null;

    // Same ledger signup, the watchdog, and the migration sweeps use.
    // provisioning_jobs is the only "still provisioning" signal: the
    // voice-bridge health cron does not page a never-heartbeat while this
    // row is queued or running. Enqueue before the run so a killed request
    // still leaves a row. A ledger failure stops the request. Provisioning
    // with no row is what let a manual deploy page mid-deploy.
    //
    // purpose stays signup. This route is a full provision, and the runner
    // marks a signup job succeeded when orchestrateProvisioning returns.
    // A migration purpose would leave the row running after deploy and
    // hide a real never-heartbeat page.
    await enqueueProvisioningJob({
      businessId: body.businessId,
      tier: business.tier,
      vpsSize,
      billingPeriod,
      purpose: "signup",
      // A killed request is retried by the signup watchdog. That retry
      // forwards this flag, which keeps it from sending the ops
      // "new signup" alert or a second owner live notice. The inline
      // call below does not forward the flag, so this request still
      // emails the owner.
      suppressOwnerNotify: true
    });

    // Owner email and phone are request fields, not job columns. The
    // runner rebuilds the orchestrator input field by field, so they are
    // closed over here. Do not forward suppressOwnerNotify: this request
    // still sends the owner live notice. The flag on the row is only for
    // a later watchdog retry.
    const result = await runProvisioningJob(
      {
        business_id: body.businessId,
        tier: business.tier,
        vps_size: vpsSize,
        billing_period: billingPeriod,
        purpose: "signup",
        suppress_owner_notify: true
      },
      {
        orchestrate: (input) =>
          orchestrateProvisioning({
            businessId: input.businessId,
            tier: input.tier,
            vpsSize: input.vpsSize,
            billingPeriod: input.billingPeriod,
            ownerEmail: body.ownerEmail ?? business.owner_email,
            ownerPhone: body.ownerPhone
          })
      }
    );

    return successResponse(result);
  } catch (err) {
    if (err instanceof z.ZodError) {
      return errorResponse("VALIDATION_ERROR", err.issues[0].message);
    }
    return handleRouteError(err);
  }
}
