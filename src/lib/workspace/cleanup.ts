/**
 * Local teardown of a business's workspace connection rows on the wipe path.
 *
 * A hard delete cascades the rows away with the business. A wipe keeps the
 * business row, so nothing cascades them. This deletes the rows and does
 * not call out: leftover `transport = 'nango'` rows have no remote grant to
 * revoke, and a direct row's teardown is the ciphertext going away with the
 * row. Google's token revoke still happens on the owner-facing disconnect
 * route, which reads the secret before the row is deleted.
 *
 * Never throws. A failed wipe stamp must leave the tenant intact, and a
 * blip here must not fail a wipe that already committed.
 */

import { logger } from "@/lib/logger";
import { createSupabaseServiceClient } from "@/lib/supabase/server";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export async function deleteWorkspaceConnectionsForBusiness(
  businessId: string,
  client?: SupabaseClient
): Promise<void> {
  try {
    const db = client ?? (await createSupabaseServiceClient());
    const { error } = await db
      .from("workspace_oauth_connections")
      .delete()
      .eq("business_id", businessId);
    if (error) {
      logger.warn("workspace cleanup: row delete failed", {
        businessId,
        error: error.message
      });
    }
  } catch (err) {
    logger.warn("workspace cleanup failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}
