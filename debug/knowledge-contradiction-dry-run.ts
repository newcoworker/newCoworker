/**
 * Review the knowledge-contradiction sweep without alerting anyone.
 *
 * Runs detection for every live tenant and prints the conflicts each
 * owner would be asked about, with phone numbers and email addresses
 * masked. It also writes one system_logs row per tenant that has
 * anything to review (event knowledge_contradiction_dry_run).
 *
 * It does not insert knowledge_conflicts rows, does not hold facts off,
 * and does not send SMS, email, or a dashboard notification.
 *
 *   tsx debug/knowledge-contradiction-dry-run.ts
 *   tsx debug/knowledge-contradiction-dry-run.ts <businessId>
 *   tsx debug/knowledge-contradiction-dry-run.ts --verbose
 *   tsx debug/knowledge-contradiction-dry-run.ts <businessId> --verbose
 *
 * --verbose also lists groups the detector dropped, and why,
 * including phones dropped because they belong to a contact.
 *
 * The alerts kill switch can stay off. This script forces dry-run mode
 * and turns the hold-off off for the process.
 */
import { loadEnv } from "./_shared.ts";

loadEnv();
process.env.KNOWLEDGE_CONTRADICTION_DRY_RUN = "true"; // pragma: allowlist secret
process.env.KNOWLEDGE_CONTRADICTION_ALERTS_ENABLED = "false";
process.env.KNOWLEDGE_CONTRADICTION_HOLDOFF_ENABLED = "false";

const args = process.argv.slice(2).map((arg) => arg.trim()).filter((arg) => arg !== "");
const verbose = args.includes("--verbose");
const onlyBusinessId = args.find((arg) => arg !== "--verbose") ?? null;

const { scanAllBusinesses } = await import("../src/lib/knowledge-contradictions/scan.ts");
const { listBusinesses } = await import("../src/lib/db/businesses.ts");

const result = await scanAllBusinesses({
  dryRun: true, // pragma: allowlist secret
  verbose,
  ...(onlyBusinessId
    ? {
        listBusinesses: async () => {
          const all = await listBusinesses();
          return all.filter((business) => business.id === onlyBusinessId);
        }
      }
    : {})
});

const lines = (result.findings ?? []).map((finding) => ({
  businessId: finding.businessId,
  alertText: finding.alertText,
  conflicts: finding.conflicts,
  ...(verbose && finding.dropped ? { dropped: finding.dropped } : {})
}));

console.log(
  JSON.stringify(
    {
      dryRun: true, // pragma: allowlist secret
      scanned: result.scanned,
      conflictsFound: (result.findings ?? []).reduce((sum, finding) => sum + finding.conflicts.length, 0),
      alertsSent: result.alertsSent,
      newConflicts: result.newConflicts,
      errors: result.errors,
      findings: lines
    },
    null,
    2
  )
);

if (result.errors.length > 0) process.exitCode = 1;
