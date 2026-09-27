import { requireAdmin } from "@/lib/auth";
import { orchestrateProvisioning } from "@/lib/provisioning/orchestrate";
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

    const result = await orchestrateProvisioning({
      businessId: body.businessId,
      tier: business.tier,
      vpsSize,
      billingPeriod: subscription?.billing_period ?? null,
      ownerEmail: body.ownerEmail ?? business.owner_email,
      ownerPhone: body.ownerPhone
    });

    return successResponse(result);
  } catch (err) {
    if (err instanceof z.ZodError) {
      return errorResponse("VALIDATION_ERROR", err.issues[0].message);
    }
    return handleRouteError(err);
  }
}
