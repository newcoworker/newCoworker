import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect, vi, type Mock } from "vitest";
import {
  DEFAULT_BRIDGE_STALE_SECONDS,
  DEFAULT_SETTLEMENT_STUCK_SECONDS,
  ACTIVITY_BOX_TIMEOUT_MS,
  applyVmState,
  attachLikelyCauses,
  computeStaleBridges,
  computeStuckSettlements,
  dropLiveTransferredSettlements,
  dropNeverHeartbeatWhileProvisioning,
  attachVmPowerToStaleBridges,
  countBoxRows,
  countCentralRows,
  formatAlertSummary,
  formatHealthAlertSubject,
  formatRecoveryEmail,
  formatRecoverySubject,
  formatStaleBridgeLogMessage,
  loadBridgeActivityCounts,
  loadVoiceHealthOutageHistory,
  outageAlertTelemetry,
  parsePositiveInt,
  planVoiceHealthEmails,
  postWebhook,
  recoveredTelemetry,
  withShownBridgeActivity,
  withStaleAlertContext,
  withStuckAlertContext,
  type AlertPayload,
  type StaleBridge,
  formatAlertEmailBody
} from "../supabase/functions/_shared/voice_bridge_health";

type WebhookInit = { method: string; headers: Record<string, string>; body: string };
type WebhookResult = { ok: boolean; status: number; text: () => Promise<string> };
// vi.fn's generic is invariant enough that we read `.mock.calls` through this
// narrow helper; the alternative is littering every call site with `as` casts.
function firstCall(mock: Mock<(url: string, init: WebhookInit) => Promise<WebhookResult>>): [string, WebhookInit] {
  const call = mock.mock.calls[0];
  if (!call) throw new Error("fetchImpl was not called");
  return call;
}

const NOW_MS = Date.UTC(2026, 3, 20, 12, 0, 0);

describe("parsePositiveInt", () => {
  it("returns fallback for empty/undefined/null", () => {
    expect(parsePositiveInt(undefined, 42)).toBe(42);
    expect(parsePositiveInt("", 42)).toBe(42);
  });

  it("returns fallback for non-positive / non-finite", () => {
    expect(parsePositiveInt("0", 42)).toBe(42);
    expect(parsePositiveInt("-5", 42)).toBe(42);
    expect(parsePositiveInt("abc", 42)).toBe(42);
  });

  it("floors positive numeric strings", () => {
    expect(parsePositiveInt("10", 42)).toBe(10);
    expect(parsePositiveInt("10.9", 42)).toBe(10);
  });
});

describe("computeStaleBridges", () => {
  it("skips rows without a telnyx_connection_id (shell rows)", () => {
    const rows = [
      {
        business_id: "biz-a",
        bridge_last_heartbeat_at: new Date(NOW_MS - 600_000).toISOString(),
        telnyx_connection_id: null
      }
    ];
    expect(computeStaleBridges(rows, NOW_MS, 300)).toEqual([]);
  });

  it("flags rows with a null heartbeat and sentinel age -1", () => {
    const rows = [
      {
        business_id: "biz-a",
        bridge_last_heartbeat_at: null,
        telnyx_connection_id: "conn-1"
      }
    ];
    const out = computeStaleBridges(rows, NOW_MS, 300);
    expect(out).toEqual([
      { business_id: "biz-a", bridge_last_heartbeat_at: null, age_seconds: -1 }
    ]);
  });

  it("ignores fresh heartbeats", () => {
    const rows = [
      {
        business_id: "biz-fresh",
        bridge_last_heartbeat_at: new Date(NOW_MS - 10_000).toISOString(),
        telnyx_connection_id: "conn-1"
      }
    ];
    expect(computeStaleBridges(rows, NOW_MS, 300)).toEqual([]);
  });

  it("flags heartbeats older than the cutoff with age_seconds", () => {
    const heartbeat = new Date(NOW_MS - 600_000).toISOString();
    const rows = [
      {
        business_id: "biz-stale",
        bridge_last_heartbeat_at: heartbeat,
        telnyx_connection_id: "conn-2"
      }
    ];
    const out = computeStaleBridges(rows, NOW_MS, 300);
    expect(out).toEqual([
      {
        business_id: "biz-stale",
        bridge_last_heartbeat_at: heartbeat,
        age_seconds: 600
      }
    ]);
  });

  it("ignores unparseable heartbeat timestamps", () => {
    const rows = [
      {
        business_id: "biz-junk",
        bridge_last_heartbeat_at: "not-a-date",
        telnyx_connection_id: "conn-3"
      }
    ];
    expect(computeStaleBridges(rows, NOW_MS, 300)).toEqual([]);
  });

  it("skips muted rows even when stale (bridge_stale_alert_muted)", () => {
    const rows = [
      {
        business_id: "biz-muted-stale",
        bridge_last_heartbeat_at: new Date(NOW_MS - 600_000).toISOString(),
        telnyx_connection_id: "conn-4",
        bridge_stale_alert_muted: true
      },
      {
        business_id: "biz-muted-never",
        bridge_last_heartbeat_at: null,
        telnyx_connection_id: "conn-5",
        bridge_stale_alert_muted: true
      }
    ];
    expect(computeStaleBridges(rows, NOW_MS, 300)).toEqual([]);
  });

  it("still flags stale rows when the mute flag is false or null", () => {
    const heartbeat = new Date(NOW_MS - 600_000).toISOString();
    const rows = [
      {
        business_id: "biz-unmuted",
        bridge_last_heartbeat_at: heartbeat,
        telnyx_connection_id: "conn-6",
        bridge_stale_alert_muted: false
      },
      {
        business_id: "biz-null-mute",
        bridge_last_heartbeat_at: null,
        telnyx_connection_id: "conn-7",
        bridge_stale_alert_muted: null
      }
    ];
    const out = computeStaleBridges(rows, NOW_MS, 300);
    expect(out.map((b) => b.business_id)).toEqual(["biz-unmuted", "biz-null-mute"]);
  });
});

describe("dropNeverHeartbeatWhileProvisioning", () => {
  const jbb = "9b72a870-f1a3-4b38-a448-93378da3d952";

  function neverRow(businessId: string) {
    return {
      business_id: businessId,
      bridge_last_heartbeat_at: null as string | null,
      telnyx_connection_id: `conn-${businessId}`
    };
  }

  it("does not page or email a never-heartbeat while the provisioning job is still open, and does not recover it later", async () => {
    const never = computeStaleBridges([neverRow(jbb)], NOW_MS, 300);
    expect(never).toEqual([
      { business_id: jbb, bridge_last_heartbeat_at: null, age_seconds: -1 }
    ]);
    const load = vi.fn(async () => new Map([[jbb, "running"]]));
    const pageable = await dropNeverHeartbeatWhileProvisioning(never, load);
    expect(pageable).toEqual([]);
    expect(load).toHaveBeenCalledWith([jbb]);

    const during = planVoiceHealthEmails({
      nowMs: NOW_MS,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: pageable,
      stuck: [],
      history: [],
      bridgeRows: [{ business_id: jbb, bridge_last_heartbeat_at: null, business_name: "JBB Healthcare, LLC" }]
    });
    expect(during).toEqual([]);

    const heartbeat = new Date(NOW_MS + 3 * 60 * 1000).toISOString();
    const after = planVoiceHealthEmails({
      nowMs: NOW_MS + 4 * 60 * 1000,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [],
      stuck: [],
      history: [],
      bridgeRows: [
        {
          business_id: jbb,
          bridge_last_heartbeat_at: heartbeat,
          business_name: "JBB Healthcare, LLC"
        }
      ]
    });
    expect(after).toEqual([]);
  });

  it("treats a queued job the same as a running one, and still pages every other status", async () => {
    const heartbeat = new Date(NOW_MS - 600_000).toISOString();
    const rows = [
      neverRow("queued"),
      neverRow("running"),
      neverRow("succeeded"),
      neverRow("failed"),
      neverRow("absent"),
      neverRow("blank"),
      neverRow("bogus"),
      {
        business_id: "stale-while-open",
        bridge_last_heartbeat_at: heartbeat,
        telnyx_connection_id: "conn-stale"
      }
    ];
    const stale = computeStaleBridges(rows, NOW_MS, 300);
    const load = vi.fn(
      async () =>
        new Map<string, string | null>([
          ["queued", "queued"],
          ["running", "running"],
          ["succeeded", "succeeded"],
          ["failed", "failed"],
          ["blank", null],
          ["bogus", "paused"],
          ["stale-while-open", "running"]
        ])
    );
    const pageable = await dropNeverHeartbeatWhileProvisioning(stale, load);
    expect(pageable.map((bridge) => bridge.business_id)).toEqual([
      "succeeded",
      "failed",
      "absent",
      "blank",
      "bogus",
      "stale-while-open"
    ]);
    expect(load).toHaveBeenCalledWith([
      "queued",
      "running",
      "succeeded",
      "failed",
      "absent",
      "blank",
      "bogus"
    ]);
    expect(formatStaleBridgeLogMessage(pageable[0])).toContain("last: never");

    const opened = planVoiceHealthEmails({
      nowMs: NOW_MS,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: pageable.filter((bridge) => bridge.business_id === "succeeded"),
      stuck: [],
      history: [],
      bridgeRows: [
        {
          business_id: "succeeded",
          bridge_last_heartbeat_at: null,
          business_name: "JBB Healthcare, LLC"
        }
      ]
    });
    expect(opened).toHaveLength(1);
    expect(opened[0].kind).toBe("outage");
    const record = opened[0].kind === "outage" ? outageAlertTelemetry(opened[0].records[0]) : null;
    expect(record?.payload.heartbeat_at).toBeNull();

    const recoveredAt = new Date(NOW_MS + 6 * 60 * 1000).toISOString();
    const recovered = planVoiceHealthEmails({
      nowMs: NOW_MS + 6 * 60 * 1000,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [],
      stuck: [],
      history: [
        {
          event_type: record?.event ?? "",
          created_at: new Date(NOW_MS).toISOString(),
          payload: record?.payload
        }
      ],
      bridgeRows: [
        {
          business_id: "succeeded",
          bridge_last_heartbeat_at: recoveredAt,
          business_name: "JBB Healthcare, LLC"
        }
      ]
    });
    expect(recovered.map((mail) => mail.kind)).toEqual(["recovered"]);

    const staleAfter = computeStaleBridges(
      [
        {
          business_id: "succeeded",
          bridge_last_heartbeat_at: heartbeat,
          telnyx_connection_id: "conn-succeeded"
        }
      ],
      NOW_MS,
      300
    );
    const stillStale = await dropNeverHeartbeatWhileProvisioning(
      staleAfter,
      async () => new Map([["succeeded", "succeeded"]])
    );
    const staleMail = planVoiceHealthEmails({
      nowMs: NOW_MS,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: stillStale,
      stuck: [],
      history: [],
      bridgeRows: [
        {
          business_id: "succeeded",
          bridge_last_heartbeat_at: heartbeat,
          business_name: "JBB Healthcare, LLC"
        }
      ]
    });
    expect(stillStale).toHaveLength(1);
    expect(staleMail.map((mail) => mail.kind)).toEqual(["outage"]);
  });

  it("pages a never-heartbeat when the provisioning ledger cannot be read", async () => {
    const never = computeStaleBridges([neverRow(jbb)], NOW_MS, 300);
    const pageable = await dropNeverHeartbeatWhileProvisioning(never, async () => null);
    expect(pageable).toEqual(never);
    const mailed = planVoiceHealthEmails({
      nowMs: NOW_MS,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: pageable,
      stuck: [],
      history: [],
      bridgeRows: [{ business_id: jbb, bridge_last_heartbeat_at: null }]
    });
    expect(mailed.map((mail) => mail.kind)).toEqual(["outage"]);
  });

  it("does not read the ledger when every stale bridge has heartbeated before", async () => {
    const heartbeat = new Date(NOW_MS - 600_000).toISOString();
    const stale = computeStaleBridges(
      [
        {
          business_id: jbb,
          bridge_last_heartbeat_at: heartbeat,
          telnyx_connection_id: "conn"
        }
      ],
      NOW_MS,
      300
    );
    const load = vi.fn(async () => new Map([[jbb, "running"]]));
    const pageable = await dropNeverHeartbeatWhileProvisioning(stale, load);
    expect(pageable).toEqual(stale);
    expect(load).not.toHaveBeenCalled();
  });
});

describe("computeStuckSettlements", () => {
  it("skips rows with finalized_at", () => {
    const rows = [
      {
        call_control_id: "cc-1",
        business_id: "biz-a",
        first_signal_at: new Date(NOW_MS - 3_600_000).toISOString(),
        finalized_at: new Date(NOW_MS - 60_000).toISOString()
      }
    ];
    expect(computeStuckSettlements(rows, NOW_MS, 1800)).toEqual([]);
  });

  it("skips rows with no first_signal_at", () => {
    const rows = [
      {
        call_control_id: "cc-none",
        business_id: "biz-a",
        first_signal_at: null,
        finalized_at: null
      }
    ];
    expect(computeStuckSettlements(rows, NOW_MS, 1800)).toEqual([]);
  });

  it("skips rows whose first_signal_at is within the window", () => {
    const rows = [
      {
        call_control_id: "cc-fresh",
        business_id: "biz-a",
        first_signal_at: new Date(NOW_MS - 60_000).toISOString(),
        finalized_at: null
      }
    ];
    expect(computeStuckSettlements(rows, NOW_MS, 1800)).toEqual([]);
  });

  it("flags unfinalized rows older than the cutoff", () => {
    const first = new Date(NOW_MS - 3600_000).toISOString();
    const rows = [
      {
        call_control_id: "cc-stuck",
        business_id: "biz-b",
        first_signal_at: first,
        finalized_at: null
      }
    ];
    const out = computeStuckSettlements(rows, NOW_MS, 1800);
    expect(out).toEqual([
      {
        call_control_id: "cc-stuck",
        business_id: "biz-b",
        first_signal_at: first,
        age_seconds: 3600
      }
    ]);
  });

  it("ignores unparseable first_signal_at timestamps", () => {
    const rows = [
      {
        call_control_id: "cc-junk",
        business_id: "biz-a",
        first_signal_at: "nope",
        finalized_at: null
      }
    ];
    expect(computeStuckSettlements(rows, NOW_MS, 1800)).toEqual([]);
  });
});

describe("dropLiveTransferredSettlements", () => {
  const stuck = (id: string, ageMs: number) => ({
    call_control_id: id,
    business_id: "biz-a",
    first_signal_at: new Date(NOW_MS - ageMs).toISOString(),
    age_seconds: Math.floor(ageMs / 1000)
  });
  const load =
    (byId: Record<string, string[]>) =>
    async (ids: string[]) =>
      new Map(
        ids
          .filter((id) => id in byId)
          .map((id) => [
            id,
            {
              handoffStatuses: byId[id],
              singleLegTransferAt: null,
              singleLegTransferEndedAt: null
            }
          ])
      );
  const loadMarker =
    (
      byId: Record<
        string,
        { at: string | null; endedAt?: string | null; statuses?: string[] }
      >
    ) =>
    async (ids: string[]) =>
      new Map(
        ids
          .filter((id) => id in byId)
          .map((id) => [
            id,
            {
              handoffStatuses: byId[id].statuses ?? [],
              singleLegTransferAt: byId[id].at,
              singleLegTransferEndedAt: byId[id].endedAt ?? null
            }
          ])
      );

  it("does not load handoffs when nothing is stuck", async () => {
    const loader = vi.fn(async () => null);
    expect(await dropLiveTransferredSettlements([], NOW_MS, loader)).toEqual([]);
    expect(loader).not.toHaveBeenCalled();
  });

  it("keeps every row when the handoff read fails", async () => {
    const rows = [stuck("cc-live", 49 * 60_000)];
    expect(await dropLiveTransferredSettlements(rows, NOW_MS, async () => null)).toEqual(rows);
  });

  it("drops a live transferred call older than the stuck threshold", async () => {
    const rows = [stuck("cc-bridged", 49 * 60_000), stuck("cc-intake", 45 * 60_000)];
    const loader = vi.fn(load({ "cc-bridged": ["bridged"], "cc-intake": ["ai_intake"] }));
    expect(await dropLiveTransferredSettlements(rows, NOW_MS, loader)).toEqual([]);
    expect(loader).toHaveBeenCalledWith(["cc-bridged", "cc-intake"]);
  });

  it("keeps a row whose handoff is done", async () => {
    const rows = [stuck("cc-done", 49 * 60_000)];
    expect(
      await dropLiveTransferredSettlements(rows, NOW_MS, load({ "cc-done": ["done"] }))
    ).toEqual(rows);
  });

  it("keeps a row with both a live and a done handoff", async () => {
    const rows = [stuck("cc-mixed", 49 * 60_000)];
    expect(
      await dropLiveTransferredSettlements(rows, NOW_MS, load({ "cc-mixed": ["bridged", "done"] }))
    ).toEqual(rows);
  });

  it("keeps a row with no handoff session", async () => {
    const rows = [stuck("cc-plain", 49 * 60_000)];
    expect(await dropLiveTransferredSettlements(rows, NOW_MS, load({}))).toEqual(rows);
  });

  it("alerts again once the live transfer passes the 4-hour backstop", async () => {
    const rows = [stuck("cc-abandoned", 4 * 3_600_000 + 60_000)];
    expect(
      await dropLiveTransferredSettlements(rows, NOW_MS, load({ "cc-abandoned": ["bridged"] }))
    ).toEqual(rows);
  });

  it("still excludes a live transfer exactly at the backstop", async () => {
    const rows = [stuck("cc-edge", 4 * 3_600_000)];
    expect(
      await dropLiveTransferredSettlements(rows, NOW_MS, load({ "cc-edge": ["ringing"] }))
    ).toEqual([]);
  });

  it("drops a live single-leg transfer with no handoff session", async () => {
    // transfer_to_owner / place_ai_call live transfer: no handoff row,
    // only the marker on the reservation. 49 minutes into the human
    // conversation the settlement is unfinalized on purpose.
    const rows = [stuck("cc-single-leg", 49 * 60_000)];
    const at = new Date(NOW_MS - 49 * 60_000).toISOString();
    expect(
      await dropLiveTransferredSettlements(
        rows,
        NOW_MS,
        loadMarker({ "cc-single-leg": { at } })
      )
    ).toEqual([]);
  });

  it("keeps a single-leg transfer whose marker has ended", async () => {
    const rows = [stuck("cc-single-leg-done", 49 * 60_000)];
    const at = new Date(NOW_MS - 49 * 60_000).toISOString();
    const endedAt = new Date(NOW_MS - 40 * 60_000).toISOString();
    expect(
      await dropLiveTransferredSettlements(
        rows,
        NOW_MS,
        loadMarker({ "cc-single-leg-done": { at, endedAt } })
      )
    ).toEqual(rows);
  });

  it("keeps a row with no marker and no handoff session", async () => {
    const rows = [stuck("cc-no-marker", 49 * 60_000)];
    expect(
      await dropLiveTransferredSettlements(
        rows,
        NOW_MS,
        loadMarker({ "cc-no-marker": { at: null } })
      )
    ).toEqual(rows);
  });

  it("alerts again once the single-leg marker passes the 4-hour backstop", async () => {
    const rows = [stuck("cc-single-leg-abandoned", 4 * 3_600_000 + 60_000)];
    const at = new Date(NOW_MS - (4 * 3_600_000 + 60_000)).toISOString();
    expect(
      await dropLiveTransferredSettlements(
        rows,
        NOW_MS,
        loadMarker({ "cc-single-leg-abandoned": { at } })
      )
    ).toEqual(rows);
  });

  it("measures the marker backstop from the later of marker and first signal", async () => {
    // First signal (AI media end) is past the backstop, but the marker
    // is younger: the transfer is still inside its window.
    const rows = [stuck("cc-single-leg-late-marker", 4 * 3_600_000 + 60_000)];
    const at = new Date(NOW_MS - 60 * 60_000).toISOString();
    expect(
      await dropLiveTransferredSettlements(
        rows,
        NOW_MS,
        loadMarker({ "cc-single-leg-late-marker": { at } })
      )
    ).toEqual([]);
  });

  it("keeps a row whose marker timestamp is unparseable", async () => {
    const rows = [stuck("cc-single-leg-junk", 49 * 60_000)];
    expect(
      await dropLiveTransferredSettlements(
        rows,
        NOW_MS,
        loadMarker({ "cc-single-leg-junk": { at: "nope" } })
      )
    ).toEqual(rows);
  });

  it("keeps every row when the transfer-state read fails", async () => {
    const rows = [stuck("cc-single-leg-live", 49 * 60_000)];
    expect(await dropLiveTransferredSettlements(rows, NOW_MS, async () => null)).toEqual(
      rows
    );
  });
});

describe("formatAlertSummary", () => {
  const base: AlertPayload = {
    generated_at: new Date(NOW_MS).toISOString(),
    stale_bridges: [],
    stuck_settlements: [],
    thresholds: {
      bridge_stale_seconds: 300,
      settlement_stuck_seconds: 1800
    }
  };

  it("returns OK when nothing is wrong", () => {
    expect(formatAlertSummary(base)).toBe("voice health OK");
  });

  it("pluralizes correctly for one item", () => {
    const p: AlertPayload = {
      ...base,
      stale_bridges: [{ business_id: "b", bridge_last_heartbeat_at: null, age_seconds: -1 }]
    };
    expect(formatAlertSummary(p)).toBe("voice health issue: 1 stale bridge (> 300s)");
  });

  it("pluralizes correctly for many items and lists both kinds", () => {
    const p: AlertPayload = {
      ...base,
      stale_bridges: [
        { business_id: "b1", bridge_last_heartbeat_at: null, age_seconds: -1 },
        { business_id: "b2", bridge_last_heartbeat_at: null, age_seconds: -1 }
      ],
      stuck_settlements: [
        {
          call_control_id: "cc",
          business_id: "b3",
          first_signal_at: new Date(NOW_MS - 2000_000).toISOString(),
          age_seconds: 2000
        }
      ]
    };
    expect(formatAlertSummary(p)).toBe(
      "voice health issue: 2 stale bridges (> 300s), 1 stuck settlement (> 1800s)"
    );
  });

  it("pluralizes stuck settlements when > 1", () => {
    const p: AlertPayload = {
      ...base,
      stuck_settlements: [
        {
          call_control_id: "cc1",
          business_id: "b1",
          first_signal_at: new Date(NOW_MS - 2000_000).toISOString(),
          age_seconds: 2000
        },
        {
          call_control_id: "cc2",
          business_id: "b2",
          first_signal_at: new Date(NOW_MS - 3000_000).toISOString(),
          age_seconds: 3000
        }
      ]
    };
    expect(formatAlertSummary(p)).toBe(
      "voice health issue: 2 stuck settlements (> 1800s)"
    );
  });
});

describe("postWebhook", () => {
  const payload: AlertPayload = {
    generated_at: new Date(NOW_MS).toISOString(),
    stale_bridges: [
      { business_id: "biz-1", bridge_last_heartbeat_at: null, age_seconds: -1 },
      { business_id: "biz-2", bridge_last_heartbeat_at: "2026-04-20T11:50:00Z", age_seconds: 600 }
    ],
    stuck_settlements: [
      {
        call_control_id: "cc-1",
        business_id: "biz-3",
        first_signal_at: "2026-04-20T11:00:00Z",
        age_seconds: 3600
      }
    ],
    thresholds: { bridge_stale_seconds: 300, settlement_stuck_seconds: 1800 }
  };

  it("returns ok on 2xx", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => ""
    }));
    const result = await postWebhook(fetchImpl, "https://hook.example", payload);
    expect(result).toEqual({ ok: true, status: 200 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = firstCall(fetchImpl);
    expect(url).toBe("https://hook.example");
    expect(init.method).toBe("POST");
    expect(init.headers["Content-Type"]).toBe("application/json");
    const body = JSON.parse(init.body);
    expect(body.text).toMatch(/voice health issue/);
    expect(Array.isArray(body.attachments)).toBe(true);
    expect(body.attachments[0].fields[0].value).toContain("biz-1");
    expect(body.attachments[0].fields[0].value).toContain("biz-2");
    expect(body.attachments[0].fields[1].value).toContain("cc-1");
  });

  it("returns error on non-2xx", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 500,
      text: async () => "boom".repeat(200) // exceeds the 500-char slice
    }));
    const result = await postWebhook(fetchImpl, "https://hook.example", payload);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(500);
    expect(result.error?.length).toBeLessThanOrEqual(500);
  });

  it("catches fetch throws and returns status 0", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("dns boom");
    });
    const result = await postWebhook(fetchImpl, "https://hook.example", payload);
    expect(result).toEqual({ ok: false, status: 0, error: "dns boom" });
  });

  it("coerces non-Error throws to string", async () => {
    const fetchImpl = vi.fn(async () => {
      throw "string-thrown";
    });
    const result = await postWebhook(fetchImpl, "https://hook.example", payload);
    expect(result).toEqual({ ok: false, status: 0, error: "string-thrown" });
  });

  it("renders 'none' when payload is empty on the plumbing side", async () => {
    const empty: AlertPayload = {
      ...payload,
      stale_bridges: [],
      stuck_settlements: []
    };
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, text: async () => "" }));
    await postWebhook(fetchImpl, "https://hook.example", empty);
    const body = JSON.parse(firstCall(fetchImpl)[1].body);
    expect(body.text).toBe("voice health OK");
    expect(body.attachments[0].fields[0].value).toBe("none");
    expect(body.attachments[0].fields[1].value).toBe("none");
  });
});

describe("defaults", () => {
  it("match the documented 5min / 30min cadence expectations", () => {
    expect(DEFAULT_BRIDGE_STALE_SECONDS).toBe(300);
    expect(DEFAULT_SETTLEMENT_STUCK_SECONDS).toBe(1800);
  });
});

/**
 * The email body.
 *
 * `formatAlertSummary` is a one-line chat blurb: counts and thresholds, no
 * identities. That is right for a Slack `text` field, which sits beside
 * attachments carrying the detail, and wrong for an email, which is now the
 * path that actually reaches a person (ALERT_WEBHOOK_URL has never been set,
 * so the attachments went nowhere).
 *
 * "3 stale bridges" with no tenant named is not actionable at 2am, and a
 * stale bridge means that specific client's inbound calls are failing right
 * now. Caught by Bugbot on PR #1478.
 */
describe("formatAlertEmailBody", () => {
  const payload = {
    generated_at: "2026-08-19T12:00:00Z",
    stale_bridges: [
      {
        business_id: "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3",
        bridge_last_heartbeat_at: "2026-08-19T11:40:00Z",
        age_seconds: 1200
      }
    ],
    stuck_settlements: [
      {
        call_control_id: "v3:abc",
        business_id: "8f3a5c21-7e94-4b6a-9d02-c4e8b1f6a37d",
        first_signal_at: "2026-08-19T10:00:00Z",
        age_seconds: 7200
      }
    ],
    thresholds: { bridge_stale_seconds: 300, settlement_stuck_seconds: 1800 }
  };

  it("names every affected tenant, not just a count", () => {
    const body = formatAlertEmailBody(payload);
    expect(body).toContain("621a5b0d-c2ad-449f-9d74-9d50e7b27fa3");
    expect(body).toContain("8f3a5c21-7e94-4b6a-9d02-c4e8b1f6a37d");
    expect(body).toContain("v3:abc");
  });

  it("leads with the same summary the chat channel gets", () => {
    expect(formatAlertEmailBody(payload)).toContain(formatAlertSummary(payload));
  });

  it("says what a stale bridge actually means, since that is the action", () => {
    expect(formatAlertEmailBody(payload).toLowerCase()).toContain("inbound calls");
  });

  it("includes a likely cause when the cron loaded box evidence", () => {
    const body = formatAlertEmailBody({
      ...payload,
      stale_bridges: [{ ...payload.stale_bridges[0], likely_cause: "The box rebooted." }]
    });
    expect(body).toContain("Likely cause: The box rebooted.");
    const blank = formatAlertEmailBody({
      ...payload,
      stale_bridges: [{ ...payload.stale_bridges[0], likely_cause: "   " }]
    });
    expect(blank).not.toContain("Likely cause:");
  });

  it("spells out a bridge that has never heartbeated", () => {
    const body = formatAlertEmailBody({
      ...payload,
      stale_bridges: [
        { business_id: "biz-1", bridge_last_heartbeat_at: null, age_seconds: -1 }
      ],
      stuck_settlements: []
    });
    expect(body).toContain("never");
    expect(body).not.toContain("-1s");
  });

  it("caps each list so a fleet-wide outage cannot produce an unreadable mail", () => {
    const many = Array.from({ length: 40 }, (_, i) => ({
      business_id: `biz-${i}`,
      bridge_last_heartbeat_at: "2026-08-19T11:40:00Z",
      age_seconds: 1200
    }));
    const body = formatAlertEmailBody({ ...payload, stale_bridges: many, stuck_settlements: [] });
    expect(body).toContain("and 30 more");
    expect(body.length).toBeLessThan(15000);
  });

  it("omits a section that has nothing in it", () => {
    const body = formatAlertEmailBody({ ...payload, stuck_settlements: [] });
    expect(body).not.toContain("Stuck settlements");
    expect(body).toContain("Stale bridges");
  });

  it("omits the bridge section when only settlements are stuck", () => {
    // The other half of that rule: a settlements-only alert must not carry an
    // empty "inbound calls are failing" heading, which would send someone
    // hunting a bridge outage that is not happening.
    const body = formatAlertEmailBody({ ...payload, stale_bridges: [] });
    expect(body).not.toContain("Stale bridges");
    expect(body).toContain("Stuck settlements");
    expect(body).toContain("v3:abc");
  });

  it("caps the settlements list too", () => {
    const many = Array.from({ length: 25 }, (_, i) => ({
      call_control_id: `v3:call-${i}`,
      business_id: "biz-1",
      first_signal_at: "2026-08-19T10:00:00Z",
      age_seconds: 7200
    }));
    const body = formatAlertEmailBody({ ...payload, stale_bridges: [], stuck_settlements: many });
    expect(body).toContain("and 15 more");
  });

  it("says server powered off when Hostinger reports the VM stopped, and bridge stale otherwise", () => {
    const off = formatAlertEmailBody({
      ...payload,
      stale_bridges: [{ ...payload.stale_bridges[0], vm_power: "stopped" }],
      stuck_settlements: []
    });
    expect(off).toContain("server powered off");
    const stale = formatAlertEmailBody({ ...payload, stuck_settlements: [] });
    expect(stale).toContain("bridge stale");
  });
});

describe("formatStaleBridgeLogMessage", () => {
  it("names the condition and says calls are forwarded or sent to voicemail", () => {
    expect(
      formatStaleBridgeLogMessage({
        business_id: "biz-1",
        bridge_last_heartbeat_at: null,
        age_seconds: -1,
        vm_power: "stopped"
      })
    ).toContain("server powered off");
    expect(
      formatStaleBridgeLogMessage({
        business_id: "biz-1",
        bridge_last_heartbeat_at: "2026-08-19T11:40:00Z",
        age_seconds: 1200
      })
    ).toContain("bridge stale (last: 2026-08-19T11:40:00Z)");
  });
});

describe("attachVmPowerToStaleBridges", () => {
  it("looks up each distinct vm once, caches a thrown lookup as unknown, and skips a missing id", async () => {
    const lookup = vi
      .fn()
      .mockResolvedValueOnce("stopped")
      .mockRejectedValueOnce(new Error("down"));
    const vmIds = new Map<string, string | null>([
      ["biz-a", "42"],
      ["biz-b", "42"],
      ["biz-c", "99"],
      ["biz-d", "  "],
      ["biz-e", null]
    ]);
    const bridges = ["biz-a", "biz-b", "biz-c", "biz-d", "biz-e"].map((business_id) => ({
      business_id,
      bridge_last_heartbeat_at: "2026-08-19T11:40:00Z",
      age_seconds: 1200
    }));
    const out = await attachVmPowerToStaleBridges({
      bridges,
      hostingerVmIdByBusiness: vmIds,
      lookup
    });
    expect(out.map((b) => b.vm_power)).toEqual([
      "stopped",
      "stopped",
      "unknown",
      "unknown",
      "unknown"
    ]);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(lookup).toHaveBeenNthCalledWith(1, "42");
    expect(lookup).toHaveBeenNthCalledWith(2, "99");
  });
});

const BA = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";
const H1 = "2026-10-16T12:04:00.000Z";
const NOW = Date.parse("2026-10-16T12:13:00.000Z");

function baBridge(over: Partial<StaleBridge> = {}): StaleBridge {
  return {
    business_id: BA,
    business_name: "BA Fitness",
    plan: "standard",
    bridge_last_heartbeat_at: H1,
    age_seconds: 540,
    vm_power: "running",
    forward_to_e164: "+16025551234",
    activity: { calls: 2, reservations: 1, missed_call_texts: 0 },
    ...over
  };
}

describe("readable voice health email", () => {
  const payload = {
    generated_at: "2026-10-16T12:13:00.000Z",
    stale_bridges: [baBridge()],
    stuck_settlements: [] as AlertPayload["stuck_settlements"],
    thresholds: { bridge_stale_seconds: 300, settlement_stuck_seconds: 1800 }
  };

  it("names the business, the MST clock, the masked route, and the next step", () => {
    const body = formatAlertEmailBody(payload);
    expect(formatHealthAlertSubject({ stale: payload.stale_bridges, stuck: [], reminder: false })).toBe(
      "BA Fitness voice bridge silent 9 min"
    );
    expect(body).toContain("BA Fitness (621a5b0d, Standard)");
    expect(body).toContain("silent for 9 min");
    expect(body).toContain("5:04 AM MST");
    expect(body).toContain("2026-10-16T12:04:00Z UTC");
    expect(body).toContain("VM power: running. Condition: bridge stale.");
    expect(body).toContain("Inbound calls right now: forwarded to ***-***-1234.");
    expect(body).not.toContain("602555");
    expect(body).not.toContain("+16025551234");
    expect(body).toContain("Since that heartbeat: 2 calls, 1 voice reservation, 0 missed-call texts.");
    expect(body).toContain(`Admin: https://www.newcoworker.com/admin/${BA}`); // pragma: allowlist secret
    expect(body).toContain("Next step: Verify box, then Redeploy voice bridge.");
  });

  it("uses a count subject when several bridges are silent, and names a stuck settlement", () => {
    const stuck = {
      call_control_id: "v3:abc",
      business_id: BA,
      business_name: "BA Fitness",
      plan: "enterprise",
      first_signal_at: "2026-10-16T10:00:00.000Z",
      age_seconds: 7200
    };
    expect(
      formatHealthAlertSubject({
        stale: [baBridge(), baBridge({ business_id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", business_name: "Other" })],
        stuck: [],
        reminder: false
      })
    ).toBe("2 voice bridges silent");
    expect(
      formatHealthAlertSubject({
        stale: [baBridge(), baBridge({ business_id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" })],
        stuck: [stuck, { ...stuck, call_control_id: "v3:def" }],
        reminder: true
      })
    ).toBe("Reminder: 2 voice bridges silent, 2 settlements stuck");
    expect(formatHealthAlertSubject({ stale: [baBridge()], stuck: [stuck], reminder: false })).toBe(
      "BA Fitness voice bridge silent 9 min, 1 settlement stuck"
    );
    expect(formatHealthAlertSubject({ stale: [], stuck: [stuck], reminder: false })).toBe(
      "BA Fitness voice settlement stuck 2 hr"
    );
    expect(
      formatHealthAlertSubject({
        stale: [],
        stuck: [stuck, { ...stuck, call_control_id: "v3:def", age_seconds: 7500 }],
        reminder: false
      })
    ).toBe("2 voice settlements stuck");
    expect(formatHealthAlertSubject({ stale: [], stuck: [], reminder: false })).toBe("Voice bridge health");
    expect(
      formatHealthAlertSubject({
        stale: [],
        stuck: [{ ...stuck, age_seconds: -1 }],
        reminder: false
      })
    ).toBe("BA Fitness voice settlement stuck never reported");
    const body = formatAlertEmailBody({ ...payload, stale_bridges: [], stuck_settlements: [stuck], reminder: true });
    expect(body).toContain("Reminder: this outage is still open.");
    expect(body).toContain("v3:abc for BA Fitness (621a5b0d, Enterprise).");
    expect(body).toContain("Unfinalized for 2 hr.");
    expect(body).toContain("3:00 AM MST");
  });

  it("says voicemail, unknown, or a hidden short number, and spells other plans", () => {
    const voicemail = formatAlertEmailBody({
      ...payload,
      stale_bridges: [baBridge({ forward_to_e164: null, plan: "starter", vm_power: "stopped", vm_state: "suspended" })]
    });
    expect(voicemail).toContain("Inbound calls right now: voicemail.");
    expect(voicemail).toContain("(621a5b0d, Starter)");
    expect(voicemail).toContain("VM power: suspended. Condition: server powered off.");
    const unknown = formatAlertEmailBody({
      ...payload,
      stale_bridges: [baBridge({ forward_to_e164: "   ", business_name: "  \n", plan: "  ", vm_state: "  " })]
    });
    expect(unknown).toContain("Inbound calls right now: voicemail.");
    expect(unknown).toContain("621a5b0d (621a5b0d, plan unknown)");
    const unloadedRoute = formatAlertEmailBody({
      ...payload,
      stale_bridges: [baBridge({ forward_to_e164: undefined })]
    });
    expect(unloadedRoute).toContain("Inbound calls right now: unknown.");
    expect(unknown).toContain("VM power: running. Condition: bridge stale.");
    const hidden = formatAlertEmailBody({
      ...payload,
      stale_bridges: [baBridge({ forward_to_e164: "+123", plan: "White Glove" })]
    });
    expect(hidden).toContain("forwarded to a configured number.");
    expect(hidden).toContain("White Glove");
    expect(hidden).not.toContain("+123");
    const intl = formatAlertEmailBody({
      ...payload,
      stale_bridges: [baBridge({ forward_to_e164: "+442079460958", bridge_last_heartbeat_at: "not-a-date" })]
    });
    expect(intl).toContain("forwarded to ***0958.");
    expect(intl).not.toContain("44207946");
    expect(intl).toContain("Last heartbeat: not-a-date.");
  });

  it("counts a bridge that never reported as never, and spells capped or unknown activity", () => {
    const never = formatAlertEmailBody({
      ...payload,
      stale_bridges: [baBridge({ bridge_last_heartbeat_at: null, age_seconds: -1, activity: null })]
    });
    expect(formatHealthAlertSubject({
      stale: [baBridge({ bridge_last_heartbeat_at: null, age_seconds: -1, business_name: "Line\nBreak Gym" })],
      stuck: [],
      reminder: false
    })).toBe("Line Break Gym voice bridge silent, never reported");
    expect(never).toContain("silent for never reported");
    expect(never).toContain("Last heartbeat: never.");
    expect(never).toContain("not counted (no heartbeat to measure from)");
    const unloaded = formatAlertEmailBody({
      ...payload,
      stale_bridges: [baBridge({ activity: undefined, age_seconds: 20 })]
    });
    expect(unloaded).toContain("Since that heartbeat: not loaded.");
    expect(formatHealthAlertSubject({ stale: [baBridge({ age_seconds: 20 })], stuck: [], reminder: false })).toBe(
      "BA Fitness voice bridge silent 1 min"
    );
    expect(formatHealthAlertSubject({ stale: [baBridge({ age_seconds: 7500 })], stuck: [], reminder: false })).toBe(
      "BA Fitness voice bridge silent 2 hr 5 min"
    );
    const capped = formatAlertEmailBody({
      ...payload,
      stale_bridges: [
        baBridge({
          activity: {
            calls: null,
            reservations: 0,
            missed_call_texts: 1000,
            calls_capped: false,
            missed_call_texts_capped: true
          }
        })
      ]
    });
    expect(capped).toContain("calls unknown, 0 voice reservations, 1000 or more missed-call texts.");
    const one = formatAlertEmailBody({
      ...payload,
      stale_bridges: [baBridge({ activity: { calls: 1, reservations: 1, missed_call_texts: 1 } })]
    });
    expect(one).toContain("1 call, 1 voice reservation, 1 missed-call text.");
    const rawSignal = formatAlertEmailBody({
      ...payload,
      stale_bridges: [],
      stuck_settlements: [
        {
          call_control_id: "v3:raw",
          business_id: "short",
          first_signal_at: "nope",
          age_seconds: 3600
        }
      ]
    });
    expect(rawSignal).toContain("First signal: nope.");
    expect(rawSignal).toContain("short (short, plan unknown)");
  });

  it("describes a recovery, including a bridge that had never reported", () => {
    const one = {
      outage_key: `stale:${BA}:${H1}`,
      business_id: BA,
      business_name: "BA Fitness",
      plan: "standard",
      silent_heartbeat_at: H1,
      recovered_heartbeat_at: "2026-10-16T12:18:00.000Z",
      downtime_seconds: 840,
      downtime_from: "heartbeat" as const,
      opened_at: "2026-10-16T12:09:00.000Z",
      also_close: []
    };
    expect(formatRecoverySubject([one])).toBe("BA Fitness voice bridge recovered after 14 min");
    const body = formatRecoveryEmail([one], "2026-10-16T12:18:00.000Z");
    expect(body).toContain("A voice bridge is heartbeating again.");
    expect(body).toContain("Downtime: 14 min.");
    expect(body).toContain("Last silent heartbeat: Oct 16, 2026, 5:04 AM MST");
    expect(body).toContain("Recovered heartbeat:");
    expect(
      formatRecoveryEmail([{ ...one, likely_cause: "The box rebooted." }], "2026-10-16T12:18:00.000Z")
    ).toContain("Likely cause: The box rebooted.");
    expect(body).toContain(`https://www.newcoworker.com/admin/${BA}`); // pragma: allowlist secret
    const fromAlert = {
      ...one,
      silent_heartbeat_at: null,
      downtime_from: "alert" as const,
      business_name: null,
      plan: null
    };
    expect(
      formatRecoveryEmail([{ ...fromAlert, likely_cause: "The box rebooted." }], "2026-10-16T12:18:00.000Z")
    ).toContain("Likely cause: The box rebooted.");
    const several = formatRecoveryEmail(
      [
        fromAlert,
        {
          ...one,
          business_id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
          silent_heartbeat_at: "not-a-date",
          recovered_heartbeat_at: "not-a-date"
        },
        { ...one, silent_heartbeat_at: null, downtime_from: "heartbeat" as const }
      ],
      "2026-10-16T12:18:00.000Z"
    );
    expect(formatRecoverySubject([one, fromAlert])).toBe("2 voice bridges recovered");
    expect(several).toContain("Voice bridges are heartbeating again.");
    expect(several).toContain("from the first alert");
    expect(several).toContain("621a5b0d (621a5b0d, plan unknown)");
    expect(several).toContain("Last silent heartbeat: not-a-date.");
    expect(several).toContain("Recovered heartbeat: not-a-date.");
    expect(several).toContain("Last silent heartbeat: unknown.");
  });
});

describe("planVoiceHealthEmails", () => {
  const stale = baBridge();
  const freshAt = "2026-10-16T12:12:00.000Z";
  const row = {
    business_id: BA,
    bridge_last_heartbeat_at: H1,
    bridge_stale_alert_muted: false,
    business_name: "BA Fitness",
    plan: "standard"
  };

  function prior(over: Record<string, unknown> = {}, createdAt = "2026-10-16T12:10:00.000Z") {
    return {
      event_type: "voice_bridge_health_outage_alert",
      created_at: createdAt,
      payload: {
        outage_key: `stale:${BA}:${H1}`,
        business_id: BA,
        kind: "stale",
        heartbeat_at: H1,
        opened_at: "2026-10-16T12:09:00.000Z",
        business_name: "BA Fitness",
        plan: "standard",
        ...over
      }
    };
  }

  it("sends the first alert, then suppresses the same heartbeat inside the reminder window", () => {
    const first = planVoiceHealthEmails({
      nowMs: NOW,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [stale],
      stuck: [],
      history: [],
      bridgeRows: [row]
    });
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ kind: "outage", reminder: false });
    const record = first[0].kind === "outage" ? first[0].records[0] : null;
    expect(record?.opened_at).toBe(new Date(NOW).toISOString());
    const stamped = outageAlertTelemetry(record!);
    expect(stamped.event).toBe("voice_bridge_health_outage_alert");
    const second = planVoiceHealthEmails({
      nowMs: NOW,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [stale],
      stuck: [],
      history: [{ event_type: stamped.event, created_at: new Date(NOW).toISOString(), payload: stamped.payload }],
      bridgeRows: [row]
    });
    expect(second).toEqual([]);
  });

  it("reminds after the window, and a different heartbeat or tenant is a new outage", () => {
    const reminded = planVoiceHealthEmails({
      nowMs: NOW,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [stale],
      stuck: [],
      history: [prior({}, "2026-10-16T11:00:00.000Z")],
      bridgeRows: [row]
    });
    expect(reminded[0]).toMatchObject({ kind: "outage", reminder: true });
    expect(reminded[0].kind === "outage" && reminded[0].records[0].opened_at).toBe("2026-10-16T12:09:00.000Z");
    const missingOpened = planVoiceHealthEmails({
      nowMs: NOW,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [stale],
      stuck: [],
      history: [prior({ opened_at: "" }, "2026-10-16T11:00:00.000Z")],
      bridgeRows: [row]
    });
    expect(missingOpened[0].kind === "outage" && missingOpened[0].records[0].opened_at).toBe(
      new Date(NOW).toISOString()
    );
    const otherHeartbeat = planVoiceHealthEmails({
      nowMs: NOW,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [baBridge({ bridge_last_heartbeat_at: "2026-10-16T12:00:00.000Z" })],
      stuck: [],
      history: [prior()],
      bridgeRows: [row]
    });
    expect(otherHeartbeat[0]).toMatchObject({ kind: "outage", reminder: false });
    const otherTenant = baBridge({
      business_id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
      business_name: "Other Gym"
    });
    const mixed = planVoiceHealthEmails({
      nowMs: NOW,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [stale, otherTenant],
      stuck: [],
      history: [prior()],
      bridgeRows: [row]
    });
    expect(mixed[0].kind === "outage" && mixed[0].stale.map((b) => b.business_id)).toEqual([
      otherTenant.business_id
    ]);
    expect(mixed[0]).toMatchObject({ reminder: false });
  });

  it("sends a stuck settlement on its own key, and does not recover it", () => {
    const stuck = {
      call_control_id: "v3:abc",
      business_id: BA,
      business_name: "BA Fitness",
      plan: "standard",
      first_signal_at: "2026-10-16T10:00:00.000Z",
      age_seconds: 7200
    };
    const first = planVoiceHealthEmails({
      nowMs: NOW,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [],
      stuck: [stuck],
      history: [prior()],
      bridgeRows: [row]
    });
    expect(first[0].kind === "outage" && first[0].stuck).toHaveLength(1);
    expect(first.find((mail) => mail.kind === "recovered")).toBeUndefined();
    const again = planVoiceHealthEmails({
      nowMs: NOW,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [],
      stuck: [stuck],
      history: [
        {
          event_type: "voice_bridge_health_outage_alert",
          created_at: new Date(NOW).toISOString(),
          payload: { outage_key: "stuck:v3:abc", business_id: BA, kind: "stuck" }
        }
      ],
      bridgeRows: [row]
    });
    expect(again).toEqual([]);
  });

  it("sends one recovered mail when the heartbeat returns, and not when it has not", () => {
    const recovered = planVoiceHealthEmails({
      nowMs: NOW,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [],
      stuck: [],
      history: [prior()],
      bridgeRows: [{ ...row, bridge_last_heartbeat_at: freshAt }]
    });
    expect(recovered).toHaveLength(1);
    expect(recovered[0].kind === "recovered" && recovered[0].recoveries[0]).toMatchObject({
      business_name: "BA Fitness",
      downtime_from: "heartbeat",
      downtime_seconds: 480,
      silent_heartbeat_at: H1,
      recovered_heartbeat_at: freshAt
    });
    const stamped = recoveredTelemetry(
      recovered[0].kind === "recovered" ? recovered[0].recoveries[0] : (null as never)
    );
    expect(stamped.event).toBe("voice_bridge_health_recovered");
    const closed = planVoiceHealthEmails({
      nowMs: NOW,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [],
      stuck: [],
      history: [
        prior(),
        { event_type: stamped.event, created_at: new Date(NOW).toISOString(), payload: stamped.payload }
      ],
      bridgeRows: [{ ...row, bridge_last_heartbeat_at: freshAt }]
    });
    expect(closed).toEqual([]);
    const stillDown = planVoiceHealthEmails({
      nowMs: NOW,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [stale],
      stuck: [],
      history: [prior({}, "2026-10-16T11:00:00.000Z")],
      bridgeRows: [row]
    });
    expect(stillDown.find((mail) => mail.kind === "recovered")).toBeUndefined();
  });

  it("skips a recovery that is muted, unread, still old, or has no positive downtime", () => {
    const base = {
      nowMs: NOW,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [] as StaleBridge[],
      stuck: [],
      history: [prior()]
    };
    expect(
      planVoiceHealthEmails({
        ...base,
        bridgeRows: [{ ...row, bridge_stale_alert_muted: true, bridge_last_heartbeat_at: freshAt }]
      })
    ).toEqual([]);
    expect(planVoiceHealthEmails({ ...base, bridgeRows: [] })).toEqual([]);
    expect(
      planVoiceHealthEmails({
        ...base,
        bridgeRows: [{ ...row, bridge_last_heartbeat_at: H1 }]
      })
    ).toEqual([]);
    expect(
      planVoiceHealthEmails({
        ...base,
        bridgeRows: [{ ...row, bridge_last_heartbeat_at: null }]
      })
    ).toEqual([]);
    expect(
      planVoiceHealthEmails({
        ...base,
        bridgeRows: [{ ...row, bridge_last_heartbeat_at: "nope" }]
      })
    ).toEqual([]);
    expect(
      planVoiceHealthEmails({
        ...base,
        history: [prior({ business_id: "" })],
        bridgeRows: [{ ...row, bridge_last_heartbeat_at: freshAt }]
      })
    ).toEqual([]);
    expect(
      planVoiceHealthEmails({
        ...base,
        history: [prior({ heartbeat_at: freshAt })],
        bridgeRows: [{ ...row, bridge_last_heartbeat_at: freshAt }]
      })
    ).toEqual([]);
    expect(planVoiceHealthEmails({ ...base, history: null, bridgeRows: [{ ...row, bridge_last_heartbeat_at: freshAt }], stale: [stale] })[0]).toMatchObject({
      kind: "outage",
      reminder: false
    });
  });

  it("counts downtime from the first alert when the bridge had never reported", () => {
    const opened = "2026-10-16T12:00:00.000Z";
    const planned = planVoiceHealthEmails({
      nowMs: NOW,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [],
      stuck: [],
      history: [
        prior({ heartbeat_at: null, opened_at: opened, business_name: "From payload", plan: "starter" }),
        { event_type: "noise", created_at: "nope", payload: { outage_key: "" } },
        {
          event_type: "voice_bridge_health_outage_alert",
          created_at: "also-nope",
          payload: { outage_key: `stale:${BA}:never` }
        }
      ],
      bridgeRows: [{ ...row, business_name: null, plan: null, bridge_last_heartbeat_at: freshAt }]
    });
    const recovery = planned.find((mail) => mail.kind === "recovered");
    expect(recovery && recovery.kind === "recovered" && recovery.recoveries[0]).toMatchObject({
      downtime_from: "alert",
      business_name: "From payload",
      plan: "starter"
    });
    const noOpened = planVoiceHealthEmails({
      nowMs: NOW,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [],
      stuck: [],
      history: [prior({ heartbeat_at: null, opened_at: "nope" })],
      bridgeRows: [{ ...row, bridge_last_heartbeat_at: freshAt }]
    });
    expect(noOpened).toEqual([]);
    const reopened = planVoiceHealthEmails({
      nowMs: NOW,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [stale],
      stuck: [],
      history: [
        {
          event_type: "voice_bridge_health_recovered",
          created_at: new Date(NOW - 60_000).toISOString(),
          payload: { outage_key: `stale:${BA}:${H1}`, business_id: BA }
        }
      ],
      bridgeRows: [row]
    });
    expect(reopened[0]).toMatchObject({ kind: "outage", reminder: false });
    const unknownPrior = planVoiceHealthEmails({
      nowMs: NOW,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [stale],
      stuck: [],
      history: [
        {
          event_type: "something_else",
          created_at: new Date(NOW).toISOString(),
          payload: { outage_key: `stale:${BA}:${H1}`, business_id: BA }
        }
      ],
      bridgeRows: [row]
    });
    expect(unknownPrior[0]).toMatchObject({ reminder: false });
    const bare = planVoiceHealthEmails({
      nowMs: NOW,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [baBridge({ bridge_last_heartbeat_at: null, age_seconds: -1, business_name: undefined, plan: undefined })],
      stuck: [{ call_control_id: "v3:bare", business_id: BA, first_signal_at: H1, age_seconds: 100 }],
      history: [],
      bridgeRows: []
    });
    expect(bare[0].kind === "outage" && bare[0].records.map((record) => record.outage_key)).toEqual([
      `stale:${BA}:never`,
      "stuck:v3:bare"
    ]);
    expect(bare[0].kind === "outage" && bare[0].records.map((record) => record.business_name)).toEqual([null, null]);
    expect(bare[0].kind === "outage" && bare[0].records.map((record) => record.plan)).toEqual([null, null]);
    const openedFromStamp = planVoiceHealthEmails({
      nowMs: NOW,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [],
      stuck: [],
      history: [prior({ opened_at: "" })],
      bridgeRows: [{ ...row, bridge_last_heartbeat_at: freshAt }]
    });
    expect(openedFromStamp[0].kind === "recovered" && openedFromStamp[0].recoveries[0].opened_at).toBe(
      "2026-10-16T12:10:00.000Z"
    );
    expect(
      planVoiceHealthEmails({
        nowMs: NOW,
        reminderMinutes: 60,
        staleSeconds: 300,
        stale: [],
        stuck: [],
        history: [prior({ heartbeat_at: null, opened_at: null })],
        bridgeRows: [{ ...row, bridge_last_heartbeat_at: freshAt }]
      })
    ).toEqual([]);
    const newerFirst = planVoiceHealthEmails({
      nowMs: NOW,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [stale],
      stuck: [],
      history: [prior({}, "2026-10-16T12:12:00.000Z"), prior({}, "2026-10-16T11:00:00.000Z")],
      bridgeRows: [row]
    });
    expect(newerFirst).toEqual([]);
  });

  it("recovers a business once when several stale heartbeats were still open", () => {
    const older = "2026-10-16T11:00:00.000Z";
    const middle = "2026-10-16T12:00:00.000Z";
    const other = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const open = (businessId: string, heartbeat: string) =>
      prior(
        {
          outage_key: `stale:${businessId}:${heartbeat}`,
          business_id: businessId,
          heartbeat_at: heartbeat
        },
        heartbeat
      );
    const planned = planVoiceHealthEmails({
      nowMs: NOW,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [],
      stuck: [],
      history: [open(BA, H1), open(BA, older), open(BA, middle), open(other, H1)],
      bridgeRows: [
        { ...row, bridge_last_heartbeat_at: freshAt },
        {
          business_id: other,
          bridge_last_heartbeat_at: freshAt,
          bridge_stale_alert_muted: false,
          business_name: "Other Gym",
          plan: "starter"
        }
      ]
    });
    const recovered = planned.find((mail) => mail.kind === "recovered");
    expect(recovered && recovered.kind === "recovered" && recovered.recoveries).toHaveLength(2);
    const ba = recovered && recovered.kind === "recovered"
      ? recovered.recoveries.find((item) => item.business_id === BA)
      : undefined;
    expect(ba).toMatchObject({
      outage_key: `stale:${BA}:${older}`,
      silent_heartbeat_at: older,
      downtime_seconds: 4320,
      also_close: [`stale:${BA}:${H1}`, `stale:${BA}:${middle}`]
    });
    expect(formatRecoverySubject(recovered && recovered.kind === "recovered" ? recovered.recoveries : [])).toBe(
      "2 voice bridges recovered"
    );
    const stillStale = planVoiceHealthEmails({
      nowMs: NOW,
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [baBridge({ bridge_last_heartbeat_at: middle, age_seconds: 780 })],
      stuck: [],
      history: [open(BA, older), open(BA, H1)],
      bridgeRows: [{ ...row, bridge_last_heartbeat_at: middle }]
    });
    expect(stillStale.find((mail) => mail.kind === "recovered")).toBeUndefined();
  });
});

describe("voice health activity counts", () => {
  const since = H1;
  const texts = ["missed_call_autotext", "voice_missed_live"];

  it("reads calls and missed-call texts from the box only for a vps tenant", async () => {
    const central: ActivityQuery[] = [];
    const box: ActivityQuery[] = [];
    type ActivityQuery = { table: string; sources?: readonly string[] };
    const counts = await loadBridgeActivityCounts({
      businessId: BA,
      sinceIso: since,
      residencyMode: "vps",
      countCentral: async (query) => {
        central.push(query);
        return { count: 4, capped: false };
      },
      countBox: async (query) => {
        box.push(query);
        return query.table === "voice_call_transcripts"
          ? { count: 2, capped: false }
          : { count: 1000, capped: true };
      }
    });
    expect(central.map((q) => q.table)).toEqual(["voice_reservations"]);
    expect(box.map((q) => q.table)).toEqual(["voice_call_transcripts", "sms_outbound_log"]);
    expect(box[1].sources).toEqual(texts);
    expect(counts).toMatchObject({
      calls: 2,
      reservations: 4,
      missed_call_texts: 1000,
      missed_call_texts_capped: true,
      calls_capped: false
    });
  });

  it("reads every count centrally for supabase, dual, and a blank mode", async () => {
    for (const residencyMode of ["supabase", "dual", "", null, undefined]) {
      const tables: string[] = [];
      const counts = await loadBridgeActivityCounts({
        businessId: BA,
        sinceIso: since,
        residencyMode,
        countCentral: async (query) => {
          tables.push(query.table);
          return query.table === "voice_reservations" ? null : { count: 0, capped: false };
        },
        countBox: async () => {
          throw new Error("box read is wrong for this mode");
        }
      });
      expect(tables).toEqual(["voice_reservations", "voice_call_transcripts", "sms_outbound_log"]);
      expect(counts.reservations).toBeNull();
      expect(counts.calls).toBe(0);
    }
  });

  it("hides moved counts when the mode is unrecognized", async () => {
    const counts = await loadBridgeActivityCounts({
      businessId: BA,
      sinceIso: since,
      residencyMode: "missing",
      countCentral: async () => ({ count: 3, capped: false }),
      countBox: async () => {
        throw new Error("no box");
      }
    });
    expect(counts).toMatchObject({ calls: null, reservations: 3, missed_call_texts: null });
  });

  it("counts central rows, including a source filter, and returns null on failure", async () => {
    const seen: string[] = [];
    let usedIn = false;
    const chain = {
      gte() {
        return chain;
      },
      in() {
        usedIn = true;
        return chain;
      },
      then(resolve: (value: { count: number | null; error: { message: string } | null }) => void) {
        resolve({ count: usedIn ? 2 : 5, error: null });
      }
    };
    const db = {
      from(table: string) {
        usedIn = false;
        seen.push(table);
        return { select: () => ({ eq: () => chain }) };
      }
    };
    const calls = await countCentralRows(db as never, {
      table: "voice_call_transcripts",
      businessId: BA,
      sinceIso: since,
      sinceColumn: "started_at"
    });
    expect(calls).toEqual({ count: 5, capped: false });
    const textCount = await countCentralRows(db as never, {
      table: "sms_outbound_log",
      businessId: BA,
      sinceIso: since,
      sinceColumn: "created_at",
      sources: texts
    });
    expect(textCount).toEqual({ count: 2, capped: false });
    const emptySources = await countCentralRows(db as never, {
      table: "voice_reservations",
      businessId: BA,
      sinceIso: since,
      sinceColumn: "created_at",
      sources: []
    });
    expect(emptySources).toEqual({ count: 5, capped: false });
    const failed = await countCentralRows(
      {
        from: () => ({
          select: () => ({
            eq: () => ({
              gte: () => Promise.resolve({ count: null, error: { message: "nope" } }),
              in: () => Promise.resolve({ count: null, error: { message: "nope" } })
            })
          })
        })
      } as never,
      {
        table: "voice_reservations",
        businessId: BA,
        sinceIso: since,
        sinceColumn: "created_at"
      }
    );
    expect(failed).toBeNull();
    const notANumber = await countCentralRows(
      {
        from: () => ({
          select: () => ({
            eq: () => ({
              gte: () => Promise.resolve({ count: null, error: null }),
              in: () => Promise.resolve({ count: null, error: null })
            })
          })
        })
      } as never,
      {
        table: "voice_reservations",
        businessId: BA,
        sinceIso: since,
        sinceColumn: "created_at"
      }
    );
    expect(notANumber).toBeNull();
    const thrown = await countCentralRows(
      {
        from() {
          throw new Error("down");
        }
      },
      {
        table: "voice_reservations",
        businessId: BA,
        sinceIso: since,
        sinceColumn: "created_at"
      }
    );
    expect(thrown).toBeNull();
    expect(seen).toContain("voice_call_transcripts");
    expect(seen).toContain("sms_outbound_log");
  });

  it("counts box rows with the residency filters and treats a full page as capped", async () => {
    const tokenDb = {
      from: () => ({
        select: () => ({
          eq: () => ({
            is: () => ({
              not: () => ({
                order: () => ({
                  limit: () => ({
                    maybeSingle: async () => ({ data: { token: "t1" }, error: null })
                  })
                })
              })
            }),
            maybeSingle: async () => ({ data: null, error: null })
          })
        })
      })
    };
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const n = body.table === "voice_call_transcripts" ? 1000 : 1;
      return new Response(JSON.stringify({ ok: true, rows: Array.from({ length: n }, (_, i) => ({ id: String(i) })) }), {
        status: 200
      });
    });
    const calls = await countBoxRows(
      tokenDb as never,
      {
        table: "voice_call_transcripts",
        businessId: BA,
        sinceIso: since,
        sinceColumn: "started_at"
      },
      { fetchImpl: fetchImpl as never, baseUrl: "https://box.test" }
    );
    expect(calls).toEqual({ count: 1000, capped: true });
    const posted = JSON.parse(String(fetchImpl.mock.calls[0][1].body));
    expect(posted.filters).toEqual([
      { column: "business_id", op: "eq", value: BA },
      { column: "started_at", op: "gte", value: since }
    ]);
    expect(posted.limit).toBe(1000);
    const sms = await countBoxRows(
      tokenDb as never,
      {
        table: "sms_outbound_log",
        businessId: BA,
        sinceIso: since,
        sinceColumn: "created_at",
        sources: []
      },
      { fetchImpl: fetchImpl as never, baseUrl: "https://box.test" }
    );
    expect(sms).toEqual({ count: 1, capped: false });
    const withSources = await countBoxRows(
      tokenDb as never,
      {
        table: "sms_outbound_log",
        businessId: BA,
        sinceIso: since,
        sinceColumn: "created_at",
        sources: texts
      },
      { fetchImpl: fetchImpl as never, baseUrl: "https://box.test" }
    );
    expect(withSources?.count).toBe(1);
    const sourcePost = JSON.parse(String(fetchImpl.mock.calls[2][1].body));
    expect(sourcePost.filters[2]).toEqual({ column: "source", op: "in", value: texts });
    const missing = await countBoxRows(
      tokenDb as never,
      {
        table: "voice_call_transcripts",
        businessId: BA,
        sinceIso: since,
        sinceColumn: "started_at"
      },
      {
        fetchImpl: (async () => new Response("nope", { status: 500 })) as never,
        baseUrl: "https://box.test"
      }
    );
    expect(missing).toBeNull();
  });

  it("returns null when outage history cannot be read, and the rows when it can", async () => {
    const ok = await loadVoiceHealthOutageHistory(
      {
        from(table: string) {
          expect(table).toBe("telemetry_events");
          return {
            select(columns: string) {
              expect(columns).toBe("event_type, created_at, payload");
              return {
                in(column: string, values: readonly string[]) {
                  expect(column).toBe("event_type");
                  expect(values).toEqual([
                    "voice_bridge_health_outage_alert",
                    "voice_bridge_health_recovered"
                  ]);
                  return {
                    gte() {
                      return {
                        order(_column: string, options: { ascending: boolean }) {
                          expect(options).toEqual({ ascending: false });
                          return { limit: async () => ({ data: [{ event_type: "voice_bridge_health_outage_alert", created_at: H1, payload: {} }], error: null }) };
                        }
                      };
                    }
                  };
                }
              };
            }
          };
        }
      },
      NOW
    );
    expect(ok).toHaveLength(1);
    const empty = await loadVoiceHealthOutageHistory(
      {
        from: () => ({
          select: () => ({
            in: () => ({
              gte: () => ({
                order: () => ({ limit: async () => ({ data: null, error: null }) })
              })
            })
          })
        })
      },
      NOW
    );
    expect(empty).toEqual([]);
    const failed = await loadVoiceHealthOutageHistory(
      {
        from: () => ({
          select: () => ({
            in: () => ({
              gte: () => ({
                order: () => ({ limit: async () => ({ data: null, error: { message: "down" } }) })
              })
            })
          })
        })
      },
      NOW
    );
    expect(failed).toBeNull();
    const thrown = await loadVoiceHealthOutageHistory(
      {
        from() {
          throw new Error("down");
        }
      },
      NOW
    );
    expect(thrown).toBeNull();
  });
});

describe("alert context stamps", () => {
  it("attaches the forward number, plan, and raw VM state that the cron loaded", () => {
    const bridges = [baBridge({ forward_to_e164: undefined, business_name: undefined, plan: undefined, vm_state: undefined })];
    const vmState = applyVmState(
      [baBridge(), baBridge({ business_id: "blank" }), baBridge({ business_id: "missing" })],
      new Map([
        [BA, "42"],
        ["blank", "  "],
        ["missing", null]
      ]),
      new Map([["42", "suspended"]])
    );
    expect(vmState.get(BA)).toBe("suspended");
    expect(vmState.get("blank")).toBeNull();
    expect(vmState.get("missing")).toBeNull();
    const unknownVm = applyVmState([baBridge()], new Map([[BA, "99"]]), new Map());
    expect(unknownVm.get(BA)).toBeNull();
    const stamped = withStaleAlertContext(bridges, {
      forwardByBusiness: new Map([[BA, "+16025551234"]]),
      labelByBusiness: new Map([[BA, { name: "BA Fitness", plan: "standard", residency_mode: "vps" }]]),
      vmStateByBusiness: vmState
    });
    expect(stamped[0]).toMatchObject({
      business_name: "BA Fitness",
      plan: "standard",
      forward_to_e164: "+16025551234",
      vm_state: "suspended"
    });
    const kept = withStaleAlertContext([baBridge({ vm_state: "running" })], {
      forwardByBusiness: new Map(),
      labelByBusiness: new Map(),
      vmStateByBusiness: new Map()
    });
    expect(kept[0].forward_to_e164).toBe("+16025551234");
    expect(kept[0].vm_state).toBe("running");
    const stuck = withStuckAlertContext(
      [{ call_control_id: "v3:abc", business_id: BA, first_signal_at: H1, age_seconds: 100 }],
      new Map([[BA, { name: "BA Fitness", plan: "starter", residency_mode: "supabase" }]])
    );
    expect(stuck[0]).toMatchObject({ business_name: "BA Fitness", plan: "starter" });
    const blank = withStaleAlertContext(
      [baBridge({ business_name: null, plan: null, vm_state: undefined })],
      {
        forwardByBusiness: new Map([[BA, null]]),
        labelByBusiness: new Map([[BA, { name: null, plan: null, residency_mode: null }]]),
        vmStateByBusiness: new Map([[BA, null]])
      }
    );
    expect(blank[0]).toMatchObject({
      business_name: null,
      plan: null,
      forward_to_e164: null,
      vm_state: null
    });
    const missingVm = withStaleAlertContext([baBridge({ vm_state: undefined })], {
      forwardByBusiness: new Map(),
      labelByBusiness: new Map(),
      vmStateByBusiness: new Map()
    });
    expect(missingVm[0].vm_state).toBeNull();
    const keptName = withStuckAlertContext(
      [{ call_control_id: "v3:kept", business_id: "nobody", first_signal_at: H1, age_seconds: 100, business_name: "Kept", plan: "standard" }],
      new Map()
    );
    expect(keptName[0]).toMatchObject({ business_name: "Kept", plan: "standard" });
    const noName = withStuckAlertContext(
      [{ call_control_id: "v3:empty", business_id: "nobody", first_signal_at: H1, age_seconds: 100 }],
      new Map()
    );
    expect(noName[0]).toMatchObject({ business_name: null, plan: null });
  });
});

describe("withShownBridgeActivity", () => {
  it("counts only the bridges the mail will print, and loads them together", async () => {
    expect(ACTIVITY_BOX_TIMEOUT_MS).toBeLessThan(10_000);
    const bridges: StaleBridge[] = Array.from({ length: 11 }, (_, i) => ({
      business_id: `biz-${i}`,
      bridge_last_heartbeat_at: i === 1 ? null : H1,
      age_seconds: i === 1 ? -1 : 600
    }));
    let inFlight = 0;
    let maxInFlight = 0;
    const seen: string[] = [];
    const out = await withShownBridgeActivity(bridges, async (bridge) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      seen.push(bridge.business_id);
      await Promise.resolve();
      inFlight -= 1;
      return { calls: 1, reservations: 0, missed_call_texts: 0 };
    });
    expect(seen.sort()).toEqual(["biz-0", "biz-2", "biz-3", "biz-4", "biz-5", "biz-6", "biz-7", "biz-8", "biz-9"]);
    expect(maxInFlight).toBe(9);
    expect(out[1].activity).toBeNull();
    expect(out[0].activity).toEqual({ calls: 1, reservations: 0, missed_call_texts: 0 });
    expect(out[10].activity).toBeUndefined();
    expect(out).toHaveLength(11);
    const none = await withShownBridgeActivity([], async () => {
      throw new Error("no bridge to count");
    });
    expect(none).toEqual([]);
  });
});

describe("voice health cron stays on the auto-recovery path", () => {
  const handler = readFileSync(
    join(__dirname, "../supabase/functions/voice-bridge-health-alerts/index.ts"),
    "utf8"
  );

  it("plans recovery before it writes this sweep's stale row, and mails per outage", () => {
    const recover = handler.indexOf("runStaleBridgeRecoveries");
    const staleLog = handler.indexOf('event: "voice_bridge_stale"');
    const drop = handler.indexOf("await dropNeverHeartbeatWhileProvisioning(");
    expect(recover).toBeGreaterThan(-1);
    expect(staleLog).toBeGreaterThan(recover);
    expect(drop).toBeGreaterThan(-1);
    expect(drop).toBeLessThan(staleLog);
    expect(handler).toContain('from("provisioning_jobs")');
    expect(handler).toContain("provisioning_jobs select failed");
    const dropLive = handler.indexOf("await dropLiveTransferredSettlements(");
    const stuckLog = handler.indexOf('event: "voice_settlement_stuck"');
    expect(dropLive).toBeGreaterThan(-1);
    expect(stuckLog).toBeGreaterThan(dropLive);
    expect(handler).toContain('from("voice_handoff_sessions")');
    expect(handler).toContain("voice_handoff_sessions select failed");
    expect(handler).toContain('from("voice_reservations")');
    expect(handler).toContain("single_leg_transfer_at");
    expect(handler).toContain("voice_reservations select failed");
    expect(handler).toContain("planVoiceHealthEmails");
    expect(handler).toContain("loadBridgeActivityCounts");
    expect(handler).toContain("also_close");
    expect(handler).toContain("withShownBridgeActivity");
    expect(handler).toContain("attachLikelyCauses");
    expect(handler).toContain("vps_box_events");
    expect(handler).toContain("BOX_CAUSE_ANCHOR_KINDS");
    expect(handler).toContain("BOX_CAUSE_HOSTINGER_KINDS");
    expect(handler).toContain("BOX_CAUSE_WINDOW_MS");
    expect(handler).not.toContain("6 * 60 * 60 * 1000");
    expect(handler).toContain("BOX_CAUSE_REPEAT_KINDS");
    expect(handler).toContain("BOX_CAUSE_KERNEL_NEEDLES");
    expect(handler).toContain("BOX_CAUSE_CONTAINER_NEEDLES");
    expect(handler).toContain('load(["container_stats"], 20, containerFilter)');
    expect(handler).toContain("BOX_CAUSE_SNAPSHOT_KINDS");
    expect(handler).not.toContain("load(BOX_CAUSE_SIGNAL_KINDS");
    expect(handler).toContain("timeoutMs: ACTIVITY_BOX_TIMEOUT_MS");
    expect(handler).not.toContain("for (const bridge of mail.stale)");
    expect(handler).toContain("forward_to_e164");
    expect(handler).not.toContain("Voice bridge health:");
    expect(handler).not.toContain("voice_bridge_health_email_sent");
  });
});

describe("attachLikelyCauses", () => {
  it("reads each business once and stamps the line", async () => {
    const readEvidence = vi.fn(async (businessId: string) =>
      businessId === "a" ? [{ kind: "boot", body: "reboot" }] : []
    );
    const rows = await attachLikelyCauses(
      [
        { business_id: "a", name: "one" },
        { business_id: "a", name: "two" },
        { business_id: "b", name: "three" }
      ],
      readEvidence
    );
    expect(readEvidence).toHaveBeenCalledTimes(2);
    expect(rows[0].likely_cause).toBe("The box rebooted.");
    expect(rows[1].likely_cause).toBe(rows[0].likely_cause);
    expect(rows[2].likely_cause).toBe("No box evidence has been shipped yet.");
    expect(await attachLikelyCauses([], readEvidence)).toEqual([]);
  });
});
