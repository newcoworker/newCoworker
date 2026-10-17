/**
 * Bridges whose heartbeat is a real outage.
 *
 * Per-minute box samples and repeated unit failures stay on the tenant
 * timeline. This page only lists a bridge that has been silent for more
 * than 5 minutes, the same cutoff the health cron already uses.
 */
import Link from "next/link";
import { BRIDGE_OUTAGE_STALE_SECONDS, bridgeOutages } from "@/lib/admin/bridge-outages";
import { createSupabaseServiceClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const ROW_CAP = 1000;

type HeartbeatRow = {
  business_id: string;
  bridge_last_heartbeat_at: string | null;
  telnyx_connection_id: string | null;
  bridge_stale_alert_muted: boolean | null;
};

type BusinessLabel = {
  id: string;
  name: string | null;
  hostinger_vps_id: string | null;
};

function formatAge(seconds: number): string {
  if (seconds < 0) return "Never reported";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 1) return `${seconds} seconds`;
  if (minutes < 60) return `${minutes} minutes`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  if (rem === 0) return `${hours} hours`;
  return `${hours} hours ${rem} minutes`;
}

/**
 * Module-level on purpose. Date.now is impure, and the page component is
 * not allowed to call it. This is plain data prep for a server render.
 */
async function loadOutages() {
  const db = await createSupabaseServiceClient();
  const [settingsRes, businessesRes] = await Promise.all([
    db
      .from("business_telnyx_settings")
      .select(
        "business_id, bridge_last_heartbeat_at, telnyx_connection_id, bridge_stale_alert_muted"
      )
      .limit(ROW_CAP),
    db.from("businesses").select("id, name, hostinger_vps_id").limit(ROW_CAP)
  ]);

  const unread = Boolean(settingsRes.error || businessesRes.error);
  const settings = (settingsRes.data ?? []) as HeartbeatRow[];
  const businesses = (businessesRes.data ?? []) as BusinessLabel[];
  const capped = settings.length >= ROW_CAP || businesses.length >= ROW_CAP;
  const nowMs = Date.now();
  const rows = unread
    ? []
    : bridgeOutages(settings, businesses, nowMs, BRIDGE_OUTAGE_STALE_SECONDS);
  return { unread, capped, rows };
}

export default async function OutagesPage() {
  const { unread, capped, rows } = await loadOutages();
  const minutes = BRIDGE_OUTAGE_STALE_SECONDS / 60;

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-6">
      <div>
        <h1 className="text-xl font-semibold">Bridge outages</h1>
        <p className="text-sm text-gray-400 mt-1">
          A bridge is a real outage when the heartbeat is more than {minutes} minutes
          old. Per-minute samples and repeated unit failures stay on the tenant timeline.
        </p>
      </div>
      {unread ? (
        <p className="text-sm text-red-300">Could not read bridge heartbeats.</p>
      ) : null}
      {capped ? (
        <p className="text-sm text-gray-400">
          This list hit the 1,000 row cap and may be incomplete.
        </p>
      ) : null}
      {!unread && rows.length === 0 ? (
        <p className="text-sm text-gray-400">
          No bridge has been silent for more than {minutes} minutes.
        </p>
      ) : null}
      {rows.length > 0 ? (
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-gray-400">
              <th className="py-2 pr-4 font-medium">Business</th>
              <th className="py-2 pr-4 font-medium">VM</th>
              <th className="py-2 font-medium">Silent</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.businessId} className="border-t border-parchment/10">
                <td className="py-2 pr-4">
                  <Link href={`/admin/${row.businessId}`} className="underline">
                    {row.name}
                  </Link>
                </td>
                <td className="py-2 pr-4 text-gray-300">{row.vmId ?? "none"}</td>
                <td className="py-2">{formatAge(row.ageSeconds)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}
