/**
 * Admin fleet redeploy page.
 *
 * Sweep any of the three VPS services across every tenant from the browser.
 * The sweep runs client-side, one tenant at a time, calling each tenant's
 * per-service redeploy endpoint (which enforces the live-call guard for
 * voice-bridge). Tenants with a live call are skipped, not forced, unless
 * the force checkbox is set.
 */
import { FleetRedeployPanel } from "@/components/admin/FleetRedeployPanel";

export default function FleetPage() {
  return (
    <div className="p-6 max-w-4xl mx-auto space-y-6">
      <div>
        <h1 className="text-xl font-semibold">Fleet redeploy</h1>
        <p className="text-sm text-gray-400 mt-1">
          Roll a service out to every tenant&apos;s VPS. Each box is redeployed
          from the latest merged code, one at a time. The box&apos;s{" "}
          <code>.env</code> secrets are never touched.
        </p>
      </div>
      <FleetRedeployPanel />
    </div>
  );
}
