/**
 * One long failover step. The sweep marks the row job:running and returns.
 * This function runs after the HTTP response, so a Hostinger purchase or
 * a client redeploy can take minutes without holding the health cron open.
 */

import type { FailoverJobKind } from "@/lib/vps/maintenance-failover";

type FailoverJobInput = {
  kind: FailoverJobKind;
  businessId: string;
  homeVmId: string;
  tempVmId: string | null;
  plan: string;
};

type FailoverJobResult = {
  tempVmId: string | null;
  spendCents: number | null;
  origin: string | null;
  detail: string;
};

type FailoverJobDeps = {
  purchase: (plan: string) => Promise<{ vmId: string; spendCents: number }>;
  adopt: (vmId: string) => Promise<void>;
  redeploy: (vmId: string) => Promise<{ ok: boolean; detail: string; origin: string | null }>;
  quiesce: (vmId: string) => Promise<{ ok: boolean; detail: string }>;
};

/** VM id carried by a purchase that charged and then threw. */
export function chargedVmIdFromPurchaseError(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const named = err as { name?: unknown; virtualMachineId?: unknown };
  if (named.name !== "PostPurchaseProvisionError") return null;
  if (typeof named.virtualMachineId !== "number" || !Number.isFinite(named.virtualMachineId)) {
    return null;
  }
  return String(named.virtualMachineId);
}

export async function runFailoverJob(
  input: FailoverJobInput,
  deps: FailoverJobDeps
): Promise<FailoverJobResult> {
  if (input.kind === "purchase") {
    if (input.tempVmId) {
      return {
        tempVmId: input.tempVmId,
        spendCents: null,
        origin: null,
        detail: "already_purchased"
      };
    }
    try {
      const bought = await deps.purchase(input.plan);
      return {
        tempVmId: bought.vmId,
        spendCents: bought.spendCents,
        origin: null,
        detail: "purchased"
      };
    } catch (err) {
      const charged = chargedVmIdFromPurchaseError(err);
      if (!charged) throw err;
      return { tempVmId: charged, spendCents: null, origin: null, detail: "charged_unready" };
    }
  }

  const temp = (input.tempVmId ?? "").trim();
  if (input.kind === "deploy_home") {
    const home = input.homeVmId.trim();
    if (!home) throw new Error("missing_home_vm");
    const deployed = await deps.redeploy(home);
    if (!deployed.ok) throw new Error(deployed.detail || "home_redeploy_failed");
    return { tempVmId: temp || null, spendCents: null, origin: deployed.origin, detail: deployed.detail };
  }

  if (!temp || temp === input.homeVmId.trim()) throw new Error("missing_temp_vm");

  if (input.kind === "adopt") {
    await deps.adopt(temp);
    return { tempVmId: temp, spendCents: null, origin: null, detail: "adopted" };
  }
  if (input.kind === "quiesce_temp") {
    const stopped = await deps.quiesce(temp);
    if (!stopped.ok) throw new Error(stopped.detail || "quiesce_failed");
    return { tempVmId: temp, spendCents: null, origin: null, detail: stopped.detail };
  }
  const deployed = await deps.redeploy(temp);
  if (!deployed.ok) throw new Error(deployed.detail || "temp_redeploy_failed");
  return { tempVmId: temp, spendCents: null, origin: deployed.origin, detail: deployed.detail };
}
