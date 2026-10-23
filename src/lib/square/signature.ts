/**
 * Square webhook signatures.
 *
 * The header `x-square-hmacsha256-signature` is base64(HMAC-SHA256(key,
 * notificationUrl + rawBody)). The URL is the exact notification URL
 * configured on the Square application, not the URL the request happened
 * to arrive on.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  squareWebhookNotificationUrl,
  squareWebhookSignatureKey
} from "@/lib/square/config";

function signSquareWebhookBody(
  signatureKey: string,
  notificationUrl: string,
  rawBody: string
): string {
  return createHmac("sha256", signatureKey)
    .update(notificationUrl + rawBody)
    .digest("base64");
}

function verifySquareWebhookSignature(args: {
  rawBody: string;
  signatureHeader: string | null;
  notificationUrl: string;
  signatureKey: string;
}): boolean {
  if (!args.signatureHeader) return false;
  const expected = signSquareWebhookBody(args.signatureKey, args.notificationUrl, args.rawBody);
  const a = Buffer.from(expected);
  const b = Buffer.from(args.signatureHeader);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * 500 when this server cannot check a signature (Square should retry).
 * 401 when the signature is present and wrong.
 */
export function authorizeSquareWebhook(
  rawBody: string,
  signatureHeader: string | null
): { ok: true } | { ok: false; status: 401 | 500 } {
  const notificationUrl = squareWebhookNotificationUrl();
  const key = squareWebhookSignatureKey();
  if (!notificationUrl || !key) return { ok: false, status: 500 };
  if (
    !verifySquareWebhookSignature({
      rawBody,
      signatureHeader,
      notificationUrl,
      signatureKey: key
    })
  ) {
    return { ok: false, status: 401 };
  }
  return { ok: true };
}
