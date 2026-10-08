"use client";

/**
 * Admin action: redeploy this tenant's voice-bridge from the admin panel.
 *
 * Packs `vps/voice-bridge` from the currently deployed app bundle (latest
 * merged main), streams it to the tenant's VPS over SSH, and rebuilds only
 * the voice-bridge container. The box's `.env` secrets are preserved.
 *
 * Safety: the API refuses when a call is in progress unless forced. A
 * redeploy force-recreates the container and hangs up anyone mid-call, so
 * the confirm step calls that out explicitly.
 */

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";

export function RedeployVoiceBridgeButton({
  businessId,
  businessName
}: {
  businessId: string;
  businessName: string;
}) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [force, setForce] = useState(false);
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handleRedeploy() {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/vps/${businessId}/redeploy-voice-bridge`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ force })
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error?.message ?? "Redeploy failed");
        setConfirming(false);
      } else {
        setDone(
          `Voice bridge redeployed from commit ${String(json.data?.commit ?? "").slice(0, 8)}`
        );
        router.refresh();
      }
    } catch {
      setError("Network error");
      setConfirming(false);
    } finally {
      setLoading(false);
    }
  }

  if (done) {
    return <span className="text-xs text-claw-green">✓ {done}</span>;
  }

  if (confirming) {
    return (
      <div className="space-y-2">
        <p className="text-xs text-spark-orange">
          Redeploy the voice bridge on <strong>{businessName}</strong>&apos;s VPS from
          the latest merged code? The container is rebuilt, which{" "}
          <strong>hangs up any call in progress</strong>. The API blocks the
          redeploy while a call is live unless you check force below.
        </p>
        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={force}
            onChange={(e) => setForce(e.target.checked)}
          />
          Force: redeploy even with a live call (hangs it up)
        </label>
        <div className="flex gap-2">
          <Button size="sm" variant="primary" onClick={handleRedeploy} loading={loading}>
            Confirm redeploy
          </Button>
          <Button size="sm" variant="secondary" onClick={() => setConfirming(false)}>
            Back
          </Button>
        </div>
        {error && <p className="text-xs text-spark-orange">{error}</p>}
      </div>
    );
  }

  return (
    <div className="space-y-1">
      <Button size="sm" variant="secondary" onClick={() => setConfirming(true)}>
        Redeploy voice bridge
      </Button>
      {error && <p className="text-xs text-spark-orange">{error}</p>}
    </div>
  );
}
