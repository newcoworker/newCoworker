/**
 * Voice bridge → app: an inbound call's transcript was just saved.
 *
 * Auth is the per-tenant gateway token the bridge already has
 * (ROWBOAT_GATEWAY_TOKEN). The handler re-reads the transcript, so a
 * retried post is safe.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { gatewayBusinessGuard } from "@/lib/voice-tools/common";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { handleInboundCallCompleted } from "@/lib/ai-flows/inbound-call-completed";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  businessId: z.string().uuid(),
  transcriptId: z.string().uuid()
});

export async function POST(request: Request) {
  let parsed: z.infer<typeof bodySchema>;
  try {
    parsed = bodySchema.parse(await request.json());
  } catch {
    return NextResponse.json({ ok: false, detail: "invalid_body" }, { status: 400 });
  }
  const denied = await gatewayBusinessGuard(request, parsed.businessId);
  if (denied) return denied;
  try {
    const db = await createSupabaseServiceClient();
    const result = await handleInboundCallCompleted(db, parsed);
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    console.error(
      "inbound-call-completed route",
      err instanceof Error ? err.message : String(err)
    );
    return NextResponse.json({ ok: false, detail: "failed" }, { status: 500 });
  }
}
