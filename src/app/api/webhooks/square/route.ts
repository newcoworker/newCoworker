/**
 * Square webhook. The signature is checked against the configured
 * notification URL. A fulfill that still needs another try answers 500
 * so Square redelivers. A bad signature is 401. A missing key is 500.
 */
import { NextResponse } from "next/server";
import { authorizeSquareWebhook } from "@/lib/square/signature";
import { processSquareWebhook } from "@/lib/square/webhook";

export async function POST(request: Request) {
  const raw = await request.text();
  const auth = authorizeSquareWebhook(raw, request.headers.get("x-square-hmacsha256-signature"));
  if (!auth.ok) return new NextResponse(null, { status: auth.status });

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return new NextResponse(null, { status: 400 });
  }

  const outcome = await processSquareWebhook(body);
  if (outcome === "retry") return new NextResponse(null, { status: 500 });
  return new NextResponse(null, { status: 200 });
}
