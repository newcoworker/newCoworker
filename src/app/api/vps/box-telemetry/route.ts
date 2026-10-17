import { after } from "next/server";
import { z } from "zod";
import { successResponse, errorResponse, handleRouteError } from "@/lib/api-response";
import { verifyGatewayTokenForBusiness } from "@/lib/rowboat/gateway-token";
import { insertBoxEvents } from "@/lib/vps/box-events";
import { runHostingerHistorySweep } from "@/lib/vps/hostinger-box-snapshot";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { HostingerClient, DEFAULT_HOSTINGER_BASE_URL } from "@/lib/hostinger/client";
import { logger } from "@/lib/logger";

export const dynamic = "force-dynamic";
// after() shares this budget. The collector's curl stops at 15s, so the
// Hostinger snapshot must not sit on the response that stamps the boot id.
export const maxDuration = 60;

const bodySchema = z.object({
  businessId: z.string().uuid(),
  events: z
    .array(
      z.object({
        kind: z.string().min(1).max(40),
        observedAt: z.string().min(1).max(40),
        body: z.string().max(24_000)
      })
    )
    .max(20)
});

/**
 * Box to platform telemetry. Auth matches /api/vps/posture: a gateway
 * token bound to this business. The collector has no Origin header.
 * The Hostinger snapshot runs after the response. A slow listActions
 * call must not make the collector's 15s curl fail, or the boot stamp
 * and the last-shutdown removal are skipped.
 */
export async function POST(request: Request) {
  try {
    const parsed = bodySchema.parse(await request.json());
    const authorized = await verifyGatewayTokenForBusiness(request, parsed.businessId);
    if (!authorized) return errorResponse("UNAUTHORIZED", "Invalid gateway token", 401);

    const db = await createSupabaseServiceClient();
    const nowMs = Date.now();
    const saved = await insertBoxEvents(db, parsed.businessId, parsed.events, nowMs);

    const token = (process.env.HOSTINGER_API_TOKEN ?? "").trim();
    if (token) {
      const businessId = parsed.businessId;
      const baseUrl = process.env.HOSTINGER_API_BASE_URL ?? DEFAULT_HOSTINGER_BASE_URL;
      after(async () => {
        try {
          const jobDb = await createSupabaseServiceClient();
          const client = new HostingerClient({ baseUrl, token });
          await runHostingerHistorySweep({
            nowMs,
            listCandidates: async () => {
              const { data, error } = await jobDb
                .from("businesses")
                .select("id, hostinger_vps_id, status")
                .eq("id", businessId)
                .limit(1);
              if (error) throw new Error(error.message);
              return (data ?? []) as {
                id: string;
                hostinger_vps_id: string | null;
                status: string | null;
              }[];
            },
            listRecentActions: async () => {
              const { data, error } = await jobDb
                .from("vps_box_events")
                .select("business_id, observed_at")
                .eq("business_id", businessId)
                .eq("kind", "hostinger_actions")
                .order("observed_at", { ascending: false })
                .limit(1);
              if (error) throw new Error(error.message);
              return (data ?? []) as { business_id: string; observed_at: string }[];
            },
            listActions: (vmId) => client.listActions(vmId),
            getVirtualMachine: (vmId) => client.getVirtualMachine(vmId),
            insert: async (id, events) => {
              await insertBoxEvents(jobDb, id, events, nowMs);
            }
          });
        } catch (err) {
          logger.warn("box telemetry hostinger snapshot failed", {
            businessId,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      });
    }

    return successResponse(saved);
  } catch (err) {
    return handleRouteError(err);
  }
}
