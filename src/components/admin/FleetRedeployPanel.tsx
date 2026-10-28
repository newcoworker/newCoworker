"use client";

/**
 * Fleet-wide VPS service redeploy panel.
 *
 * Drives the sweep client-side: fetches the target list, then calls each
 * tenant's per-service redeploy endpoint sequentially, showing per-tenant
 * progress. Sequential (not parallel) so the output is readable and one
 * bad box never blocks the rest — same containment as the debug fleet
 * scripts.
 *
 * Each per-business request fits inside the API's 300s maxDuration; the
 * browser holds the overall sweep open as long as needed.
 */

import { useState } from "react";
import { Button } from "@/components/ui/Button";

type FleetTarget = {
  businessId: string;
  businessName: string;
  vpsId: string;
  tier: string | null;
  status: string | null;
};

type TenantState = {
  status: "pending" | "running" | "ok" | "skipped" | "failed";
  note?: string;
};

const SERVICES = [
  {
    key: "voice-bridge",
    title: "Voice bridge",
    endpoint: "redeploy-voice-bridge",
    blurb: "Skips boxes with a live call unless forced."
  },
  {
    key: "chat-worker",
    title: "Chat worker",
    endpoint: "redeploy-chat-worker",
    blurb: "Background worker; safe to run anytime."
  },
  {
    key: "aiflow-render",
    title: "AiFlow render",
    endpoint: "redeploy-aiflow-render",
    blurb: "Headless Chromium. Starter boxes do not run it."
  },
  {
    key: "outreach-worker",
    title: "Outreach worker",
    endpoint: "redeploy-outreach-worker",
    blurb: "Prospecting sweep. Phase 1 sends nothing; safe to run anytime."
  },
  {
    key: "messenger-worker",
    title: "Messenger worker",
    endpoint: "redeploy-messenger-worker",
    blurb: "Background worker; safe to run anytime. Scaffolding only: claims no jobs yet."
  }
] as const;

export function FleetRedeployPanel() {
  const [targets, setTargets] = useState<FleetTarget[] | null>(null);
  const [states, setStates] = useState<Record<string, TenantState>>({});
  const [sweeping, setSweeping] = useState<string | null>(null);
  const [force, setForce] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function loadTargets() {
    setError(null);
    try {
      const res = await fetch("/api/admin/vps/fleet");
      const json = await res.json();
      if (!res.ok) throw new Error(json.error?.message ?? "Failed to load fleet");
      setTargets(json.data.targets);
      const initial: Record<string, TenantState> = {};
      for (const t of json.data.targets as FleetTarget[]) {
        initial[t.businessId] = { status: "pending" };
      }
      setStates(initial);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load fleet");
    }
  }

  async function sweep(service: (typeof SERVICES)[number]) {
    if (!targets) return;
    setSweeping(service.key);
    setError(null);
    const next: Record<string, TenantState> = {};
    for (const t of targets) next[t.businessId] = { status: "pending" };
    setStates(next);

    for (const t of targets) {
      setStates((s) => ({ ...s, [t.businessId]: { status: "running" } }));
      try {
        const res = await fetch(
          `/api/admin/vps/${t.businessId}/${service.endpoint}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ force })
          }
        );
        const json = await res.json();
        if (res.ok) {
          setStates((s) => ({
            ...s,
            [t.businessId]: {
              status: "ok",
              note: `commit ${String(json.data?.commit ?? "").slice(0, 8)}`
            }
          }));
        } else if (res.status === 409) {
          setStates((s) => ({
            ...s,
            [t.businessId]: { status: "skipped", note: json.error?.message ?? "blocked" }
          }));
        } else {
          setStates((s) => ({
            ...s,
            [t.businessId]: {
              status: "failed",
              note: json.error?.message ?? "failed"
            }
          }));
        }
      } catch {
        setStates((s) => ({
          ...s,
          [t.businessId]: { status: "failed", note: "network error" }
        }));
      }
    }
    setSweeping(null);
  }

  if (!targets) {
    return (
      <div className="space-y-2">
        <Button size="sm" variant="secondary" onClick={loadTargets}>
          Load fleet targets
        </Button>
        {error && <p className="text-xs text-spark-orange">{error}</p>}
      </div>
    );
  }

  const doneCount = Object.values(states).filter((s) =>
    ["ok", "skipped", "failed"].includes(s.status)
  ).length;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-4">
        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={force}
            onChange={(e) => setForce(e.target.checked)}
            disabled={sweeping !== null}
          />
          Force (voice-bridge: hang up live calls)
        </label>
        <span className="text-xs text-gray-400">
          {targets.length} tenant(s)
          {sweeping && ` · sweeping ${sweeping}: ${doneCount}/${targets.length}`}
        </span>
      </div>

      <div className="grid gap-3 md:grid-cols-3">
        {SERVICES.map((s) => (
          <div key={s.key} className="border rounded p-3 space-y-2">
            <div className="font-medium text-sm">{s.title}</div>
            <p className="text-xs text-gray-400">{s.blurb}</p>
            <Button
              size="sm"
              variant="secondary"
              disabled={sweeping !== null}
              loading={sweeping === s.key}
              onClick={() => sweep(s)}
            >
              {sweeping === s.key ? "Sweeping…" : "Redeploy fleet"}
            </Button>
          </div>
        ))}
      </div>

      {error && <p className="text-xs text-spark-orange">{error}</p>}

      <div className="space-y-1">
        {targets.map((t) => {
          const st = states[t.businessId] ?? { status: "pending" as const };
          const color =
            st.status === "ok"
              ? "text-claw-green"
              : st.status === "failed"
                ? "text-spark-orange"
                : st.status === "skipped"
                  ? "text-yellow-500"
                  : st.status === "running"
                    ? "text-blue-400"
                    : "text-gray-500";
          return (
            <div key={t.businessId} className="flex items-center gap-2 text-xs">
              <span className={`w-16 font-mono ${color}`}>{st.status}</span>
              <span className="font-medium">{t.businessName}</span>
              <span className="text-gray-500 font-mono">{t.vpsId}</span>
              {st.note && <span className="text-gray-400 truncate">{st.note}</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
}
