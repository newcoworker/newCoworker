import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BRIDGE_OUTAGE_STALE_SECONDS, bridgeOutages } from "@/lib/admin/bridge-outages";
import { computeStaleBridges } from "../supabase/functions/_shared/voice_bridge_health";

const NOW = Date.parse("2026-10-17T21:00:00.000Z");

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

describe("bridgeOutages", () => {
  it("uses the same 5 minute cutoff as the health cron", () => {
    expect(BRIDGE_OUTAGE_STALE_SECONDS).toBe(300);
  });

  it("lists only real outages, with name and vm, never-reported first", () => {
    const fresh = iso(NOW - 4 * 60 * 1000);
    const exact = iso(NOW - BRIDGE_OUTAGE_STALE_SECONDS * 1000);
    const old = iso(NOW - 20 * 60 * 1000);
    const older = iso(NOW - 2 * 60 * 60 * 1000);
    const rows = [
      {
        business_id: "shell",
        bridge_last_heartbeat_at: null,
        telnyx_connection_id: "",
        bridge_stale_alert_muted: false
      },
      {
        business_id: "muted",
        bridge_last_heartbeat_at: null,
        telnyx_connection_id: "conn-muted",
        bridge_stale_alert_muted: true
      },
      {
        business_id: "fresh",
        bridge_last_heartbeat_at: fresh,
        telnyx_connection_id: "conn-fresh",
        bridge_stale_alert_muted: false
      },
      {
        business_id: "exact",
        bridge_last_heartbeat_at: exact,
        telnyx_connection_id: "conn-exact",
        bridge_stale_alert_muted: null
      },
      {
        business_id: "garbage",
        bridge_last_heartbeat_at: "not-a-time",
        telnyx_connection_id: "conn-garbage"
      },
      {
        business_id: "older",
        bridge_last_heartbeat_at: older,
        telnyx_connection_id: "conn-older",
        bridge_stale_alert_muted: false
      },
      {
        business_id: "never",
        bridge_last_heartbeat_at: null,
        telnyx_connection_id: "conn-never",
        bridge_stale_alert_muted: false
      },
      {
        business_id: "old",
        bridge_last_heartbeat_at: old,
        telnyx_connection_id: "conn-old",
        bridge_stale_alert_muted: false
      }
    ];
    const businesses = [
      { id: "never", name: "  ", hostinger_vps_id: "  " },
      { id: "old", name: " Amy ", hostinger_vps_id: " 1863856 " },
      { id: "older", name: null, hostinger_vps_id: null }
    ];
    const out = bridgeOutages(rows, businesses, NOW);
    expect(out.map((row) => row.businessId)).toEqual(["never", "older", "old"]);
    expect(out[0]).toMatchObject({
      name: "never",
      vmId: null,
      heartbeatAt: null,
      ageSeconds: -1
    });
    expect(out[1]).toMatchObject({
      name: "older",
      vmId: null,
      ageSeconds: 2 * 60 * 60
    });
    expect(out[2]).toMatchObject({
      name: "Amy",
      vmId: "1863856",
      heartbeatAt: old,
      ageSeconds: 20 * 60
    });
  });

  it("honors a shorter cutoff when one is passed", () => {
    const row = {
      business_id: "biz",
      bridge_last_heartbeat_at: iso(NOW - 90 * 1000),
      telnyx_connection_id: "conn",
      bridge_stale_alert_muted: false
    };
    expect(bridgeOutages([row], [], NOW)).toEqual([]);
    expect(bridgeOutages([row], [], NOW, 60)).toEqual([
      {
        businessId: "biz",
        name: "biz",
        vmId: null,
        heartbeatAt: row.bridge_last_heartbeat_at,
        ageSeconds: 90
      }
    ]);
  });

  it("matches computeStaleBridges on the same rows", () => {
    const rows = [
      {
        business_id: "a",
        bridge_last_heartbeat_at: iso(NOW - 10 * 60 * 1000),
        telnyx_connection_id: "c-a",
        bridge_stale_alert_muted: false
      },
      {
        business_id: "b",
        bridge_last_heartbeat_at: null,
        telnyx_connection_id: "c-b",
        bridge_stale_alert_muted: false
      },
      {
        business_id: "c",
        bridge_last_heartbeat_at: iso(NOW - 30 * 1000),
        telnyx_connection_id: null,
        bridge_stale_alert_muted: false
      },
      {
        business_id: "d",
        bridge_last_heartbeat_at: iso(NOW - 60 * 60 * 1000),
        telnyx_connection_id: "c-d",
        bridge_stale_alert_muted: true
      }
    ];
    const stale = computeStaleBridges(rows, NOW, BRIDGE_OUTAGE_STALE_SECONDS)
      .map((row) => ({ id: row.business_id, age: row.age_seconds }))
      .sort((a, b) => a.id.localeCompare(b.id));
    const out = bridgeOutages(rows, [], NOW)
      .map((row) => ({ id: row.businessId, age: row.ageSeconds }))
      .sort((a, b) => a.id.localeCompare(b.id));
    expect(out).toEqual(stale);
  });
});

describe("admin outages page", () => {
  it("is a protected admin route that stays off the per-minute timeline", () => {
    const page = readFileSync(
      join(__dirname, "../src/app/admin/(protected)/outages/page.tsx"),
      "utf8"
    );
    const sidebar = readFileSync(
      join(__dirname, "../src/components/admin/AdminSidebar.tsx"),
      "utf8"
    );
    expect(page).toContain("bridgeOutages");
    expect(page).toContain("BRIDGE_OUTAGE_STALE_SECONDS");
    expect(page).toContain("const ROW_CAP = 1000");
    expect(page).toContain(".limit(ROW_CAP)");
    expect(page).toContain("Could not read bridge heartbeats.");
    expect(page).toContain("tenant timeline");
    expect(sidebar).toContain('href: "/admin/outages"');
  });
});
