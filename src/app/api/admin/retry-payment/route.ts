/**
 * GET/POST /api/admin/retry-payment
 *
 * Operator lever: show the business's open subscription invoice, then charge
 * the card on file once and reinstate service if the charge lands.
 *
 * Admin session plus MFA, same gate as the other billing levers. One POST
 * is one Stripe attempt. The idempotency key is the attempt id from the
 * confirm click, so a double submit does not charge twice and a later click
 * is a new attempt.
 */

import { z } from "zod";
import { requireAdmin } from "@/lib/auth";
import { successResponse, errorResponse, handleRouteError } from "@/lib/api-response";
import {
  confirmRetryPayment,
  loadRetryPaymentPreview
} from "@/lib/billing/retry-payment-reinstate";

const previewSchema = z.object({
  businessId: z.string().uuid(),
  invoiceId: z.string().min(1).optional()
});

const confirmSchema = z.object({
  businessId: z.string().uuid(),
  invoiceId: z.string().min(1),
  attemptId: z.string().uuid()
});

function adminError(status: number, message: string) {
  const code =
    status === 404
      ? "NOT_FOUND"
      : status === 400
        ? "VALIDATION_ERROR"
        : status >= 500
          ? "INTERNAL_SERVER_ERROR"
          : "CONFLICT";
  return errorResponse(code, message, status);
}

export async function GET(request: Request) {
  try {
    await requireAdmin();
    const url = new URL(request.url);
    const parsed = previewSchema.parse({
      businessId: url.searchParams.get("businessId") ?? undefined,
      invoiceId: url.searchParams.get("invoiceId") ?? undefined
    });
    const result = await loadRetryPaymentPreview(parsed);
    if (!result.ok) return adminError(result.status, result.message);
    return successResponse({ preview: result.preview, emptyMessage: result.emptyMessage });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function POST(request: Request) {
  try {
    const admin = await requireAdmin();
    const body = confirmSchema.parse(await request.json());
    const result = await confirmRetryPayment({
      businessId: body.businessId,
      invoiceId: body.invoiceId,
      attemptId: body.attemptId,
      adminEmail: admin.email ?? admin.userId
    });
    if (!result.ok) return adminError(result.status, result.message);
    return successResponse(result);
  } catch (err) {
    return handleRouteError(err);
  }
}
