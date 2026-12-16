"use client";

import { useState } from "react";
import { Card } from "@/components/ui/Card";

export type AlwaysAllowRuleView = {
  id: string;
  actionKind: string;
  label: string;
};

/**
 * Live always-allow rules. The owner grants one by replying "always allow"
 * to a held routine action. This card is where they see and turn them off.
 */
export function AlwaysAllowRulesCard({
  businessId,
  initialRules
}: {
  businessId: string;
  initialRules: AlwaysAllowRuleView[];
}) {
  const [rules, setRules] = useState(initialRules);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const revoke = async (ruleId: string) => {
    setBusyId(ruleId);
    setStatus(null);
    try {
      const res = await fetch("/api/business/always-allow", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId, ruleId })
      });
      const json = (await res.json()) as { ok: boolean; error?: { message: string } };
      if (!json.ok) throw new Error(json.error?.message ?? "Could not turn that rule off");
      setRules((current) => current.filter((rule) => rule.id !== ruleId));
      setStatus("Turned off. That action will ask you again.");
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Could not turn that rule off");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Card>
      <h2 className="text-sm font-semibold text-parchment mb-2">Always allow</h2>
      <p className="text-sm text-parchment/70 mb-3">
        When something routine is waiting on you, reply always allow and it will not ask again
        for that same action. Deletes, billing, and other sensitive actions stay gated. Reply
        yes, no, skip, or cancel to decide just once.
      </p>
      {rules.length === 0 ? (
        <p className="text-xs text-parchment/40">No always-allow rules yet.</p>
      ) : (
        <ul className="space-y-2">
          {rules.map((rule) => (
            <li key={rule.id} className="flex items-center justify-between gap-3 text-sm">
              <span className="text-parchment/80">{rule.label}</span>
              <button
                type="button"
                className="text-xs text-parchment/60 underline disabled:opacity-50"
                disabled={busyId === rule.id}
                onClick={() => revoke(rule.id)}
              >
                Turn off
              </button>
            </li>
          ))}
        </ul>
      )}
      {status && <p className="mt-2 text-xs text-parchment/50">{status}</p>}
    </Card>
  );
}
