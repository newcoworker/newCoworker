/**
 * SMS worker → app: the AI agreed to a callback in a delivered text.
 *
 * Auth is the per-tenant gateway token the worker already has
 * (ROWBOAT_GATEWAY_TOKEN). The handler looks the contact up by phone and
 * records the agreed callback as a dated to-do plus an owner alert. The
 * recorder dedupes, so a retried post is safe.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { gatewayBusinessGuard } from "@/lib/voice-tools/common";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { recordAgreedCallback } from "@/lib/ai-flows/agreed-callback";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  businessId: z.string().uuid(),
  contactE164: z.string().min(1),
  aiText: z.string().min(1),
  /** What the lead said just before the AI reply; gates "tomorrow ... works". */
  leadText: z.string().optional(),
  jobId: z.string().min(1)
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
    const { data: contact, error } = await db
      .from("contacts")
      .select("id, display_name")
      .eq("business_id", parsed.businessId)
      .eq("customer_e164", parsed.contactE164)
      .maybeSingle();
    if (error || !contact) {
      return NextResponse.json({ ok: true, created: false, reason: "contact_not_found" });
    }
    const result = await recordAgreedCallback(db, {
      businessId: parsed.businessId,
      contactId: (contact as { id: string }).id,
      contactE164: parsed.contactE164,
      contactName:
        typeof (contact as { display_name?: unknown }).display_name === "string"
          ? (contact as { display_name: string }).display_name
          : null,
      aiTexts: [parsed.aiText],
      leadTexts: parsed.leadText === undefined ? [] : [parsed.leadText],
      source: "sms",
      sourceId: parsed.jobId
    });
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    console.error(
      "agreed-callback route",
      err instanceof Error ? err.message : String(err)
    );
    return NextResponse.json({ ok: false, detail: "failed" }, { status: 500 });
  }
}
