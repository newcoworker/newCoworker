import { requireAdmin } from "@/lib/auth";
import { getBusiness } from "@/lib/db/businesses";
import { getSubscription, createSubscription, updateSubscription, cancelUnpaidPendingSiblings } from "@/lib/db/subscriptions";
import { orchestrateProvisioning } from "@/lib/provisioning/orchestrate";
import {
  hostingerIdIsLiveBox,
  resolvePurchaseSizeForBusiness
} from "@/lib/vps/hardware-purchase";
import { logAdminAction } from "@/lib/admin/audit";
import { successResponse, errorResponse, handleRouteError } from "@/lib/api-response";
import { z } from "zod";

const schema = z.object({
  businessId: z.string().uuid()
});

export async function POST(request: Request) {
  try {
    const admin = await requireAdmin();

    const body = schema.parse(await request.json());
    const business = await getBusiness(body.businessId);
    if (!business) return errorResponse("NOT_FOUND", "Business not found");

    const existing = await getSubscription(body.businessId);

    if (existing) {
      await updateSubscription(existing.id, { status: "active" });
    } else {
      await createSubscription({
        id: crypto.randomUUID(),
        business_id: body.businessId,
        tier: business.tier,
        status: "active",
        stripe_customer_id: null,
        stripe_subscription_id: null
      });
    }

    try {
      await cancelUnpaidPendingSiblings(body.businessId);
    } catch (err) {
      // Activation already landed. Leftover pending carts are cleaned by
      // the reconcile one-shot if this path is hit.
      void err;
    }

    const vpsSize = await resolvePurchaseSizeForBusiness({
      businessId: business.id,
      tier: business.tier,
      deployedPin: business.vps_size ?? null,
      override: business.vps_size_override ?? null,
      hasLiveBox: hostingerIdIsLiveBox(business.hostinger_vps_id)
    });

    const result = await orchestrateProvisioning({
      businessId: body.businessId,
      tier: business.tier,
      vpsSize,
      // Buy the Hostinger box at the tenant's committed term: an
      // annual/biennial subscription that lost its box (failed provision)
      // must not be re-provisioned onto expensive monthly hardware. Null
      // (admin-created Stripe-less rows) keeps the monthly purchase.
      billingPeriod: existing?.billing_period ?? null,
      ownerEmail: business.owner_email
    });

    await logAdminAction({
      adminEmail: admin.email,
      action: "skip_payment",
      businessId: body.businessId,
      detail: { hadSubscription: Boolean(existing), tier: business.tier }
    });

    return successResponse(result);
  } catch (err) {
    if (err instanceof z.ZodError) {
      return errorResponse("VALIDATION_ERROR", err.issues[0].message);
    }
    return handleRouteError(err);
  }
}
