"use client";

/**
 * Admin action: redeploy one VPS service (chat-worker or aiflow-render)
 * from the admin panel.
 *
 * Packs the service from the currently deployed app bundle (latest merged
 * main), streams it to the tenant's VPS over SSH, and rebuilds only that
 * service's container. The box's `.env` secrets are preserved.
 */

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";

const SERVICE_LABELS: Record<string, { title: string; blurb: string }> = {
  "chat-worker": {
    title: "chat worker",
    blurb:
      "The chat-worker is a background worker (owner-rule memory capture, etc.). The rebuild is quick and safe to run anytime."
  },
  "aiflow-render": {
    title: "AiFlow render service",
    blurb:
      "The AiFlow render service is headless Chromium for /render and /pdf. Note: starter-tier boxes do not run this container."
  }
};

export function RedeployVpsServiceButton({
  businessId,
  businessName,
  service
}: {
  businessId: string;
  businessName: string;
  service: "chat-worker" | "aiflow-render";
}) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const label = SERVICE_LABELS[service];

  async function handleRedeploy() {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/vps/${businessId}/redeploy-${service}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error?.message ?? "Redeploy failed");
        setConfirming(false);
      } else {
        setDone(
          `${label.title} redeployed from commit ${String(json.data?.commit ?? "").slice(0, 8)}`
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
          Redeploy the {label.title} on <strong>{businessName}</strong>&apos;s VPS from
          the latest merged code? {label.blurb}
        </p>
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
        Redeploy {label.title}
      </Button>
      {error && <p className="text-xs text-spark-orange">{error}</p>}
    </div>
  );
}
