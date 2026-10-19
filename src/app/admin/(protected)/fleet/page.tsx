/**
 * Admin fleet redeploy page.
 *
 * Sweep any of the three VPS services across every tenant from the browser.
 * The sweep runs client-side, one tenant at a time, calling each tenant's
 * per-service redeploy endpoint (which enforces the live-call guard for
 * voice-bridge). Tenants with a live call are skipped, not forced, unless
 * the force checkbox is set.
 */
import { AdminOpsConsole } from "@/components/admin/AdminOpsConsole";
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
      <div className="border-t border-parchment/10 pt-6 space-y-3">
        <h2 className="text-sm font-semibold">Fleet operations</h2>
        <p className="text-sm text-gray-400">
          Chat-worker update, full client redeploy, box verify, billing posture,
          hardware move, a root command, and the Cloudflare email worker. Long runs
          continue one box at a time after this page returns. A fleet change asks
          you to type FLEET. The email worker is one platform script, not a box.
        </p>
        <AdminOpsConsole scope="fleet" />
      </div>
    </div>
  );
}
