/**
 * Apply path for an admin ops hardware migration.
 *
 * Same engine as POST /api/admin/vps/:id/migrate-size, including the
 * in-flight lease so a second click cannot buy a second box.
 */

import type { VpsSize } from "@/lib/vps/size";
import type {
  MigrateVpsSizeDeps,
  MigrateVpsSizeOutcome,
  OpsMigrationEmailInput
} from "@/lib/vps/migrate-size";

export type ApplyMigrateInput = {
  businessId: string;
  businessName: string;
  fromSize: string;
  targetSize: VpsSize;
  requestedBy: string;
};

export type ApplyMigrateDeps = {
  tryClaim: (businessId: string, requestedBy: string, size: string) => Promise<boolean>;
  release: (businessId: string) => Promise<void>;
  migrate: (
    input: { businessId: string; targetSize: VpsSize; requestedBy: string },
    deps: MigrateVpsSizeDeps
  ) => Promise<MigrateVpsSizeOutcome>;
  migrateDeps: MigrateVpsSizeDeps;
  sendOpsEmail: (input: OpsMigrationEmailInput) => Promise<void>;
  logError: (message: string, context: Record<string, unknown>) => void;
  logWarn: (message: string, context: Record<string, unknown>) => void;
};

export async function applyVpsSizeForOps(
  input: ApplyMigrateInput,
  deps: ApplyMigrateDeps
): Promise<{ ok: boolean; detail: string }> {
  const claimed = await deps.tryClaim(input.businessId, input.requestedBy, input.targetSize);
  if (!claimed) {
    return {
      ok: false,
      detail: "A hardware migration for this business is already in flight"
    };
  }
  try {
    const outcome = await deps.migrate(
      {
        businessId: input.businessId,
        targetSize: input.targetSize,
        requestedBy: input.requestedBy
      },
      deps.migrateDeps
    );
    if (!outcome.ok) {
      deps.logError("admin ops hardware migration failed", {
        businessId: input.businessId,
        stage: outcome.stage,
        error: outcome.error
      });
      return { ok: false, detail: `${outcome.stage}: ${outcome.error}` };
    }
    return { ok: true, detail: `new vm ${outcome.newVmId}` };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.logError("admin ops hardware migration crashed", {
      businessId: input.businessId,
      error: message
    });
    try {
      await deps.sendOpsEmail({
        phase: "failed",
        businessId: input.businessId,
        businessName: input.businessName,
        requestedBy: input.requestedBy,
        fromSize: input.fromSize,
        toSize: input.targetSize,
        detail: `Unexpected crash before the migration engine could report: ${message}`
      });
    } catch (emailErr) {
      deps.logWarn("admin ops migration crash email failed", {
        businessId: input.businessId,
        error: emailErr instanceof Error ? emailErr.message : String(emailErr)
      });
    }
    return { ok: false, detail: message };
  } finally {
    try {
      await deps.release(input.businessId);
    } catch (releaseErr) {
      deps.logWarn("admin ops migration lock release failed", {
        businessId: input.businessId,
        error: releaseErr instanceof Error ? releaseErr.message : String(releaseErr)
      });
    }
  }
}
