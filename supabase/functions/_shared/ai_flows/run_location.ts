/**
 * The run's own location clock, from the trigger the enqueue path stamped.
 *
 * A clinic sheet lead carries `clinic_location_id` on the trigger: the clinic
 * poller and the push webhook stamp it from clinic_sheet_targets, which points
 * at the clinic's business_locations row. That row's zone is the location step
 * of the run's clock (contact first, then this, then the business). A step
 * that names its own locationId still wins over the run location; a step
 * without one resolves against this, then the business.
 *
 * The row is the trust anchor, never the trigger's `clinic_timezone` string:
 * the trigger is webhook input and any caller could send a valid-looking zone.
 * A missing row, a blank zone, or a read failure all answer undefined, so
 * resolution falls through to the business zone instead of failing the claim.
 * Never throws.
 */

type LocationRowQuery = {
  eq(column: string, value: unknown): LocationRowQuery;
  maybeSingle(): PromiseLike<{ data: unknown; error: { message: string } | null }>;
};

export type RunLocationSupabase = {
  from(table: string): { select(columns: string): LocationRowQuery };
};

export async function resolveRunLocationTimezone(
  db: RunLocationSupabase,
  businessId: string,
  trigger: Record<string, unknown>
): Promise<string | undefined> {
  const locationId =
    typeof trigger.clinic_location_id === "string" ? trigger.clinic_location_id.trim() : "";
  if (!locationId) return undefined;
  try {
    const { data, error } = await db
      .from("business_locations")
      .select("timezone")
      .eq("business_id", businessId)
      .eq("id", locationId)
      .maybeSingle();
    if (error) {
      console.error("resolveRunLocationTimezone", error);
      return undefined;
    }
    const zone = (data as { timezone?: string | null } | null)?.timezone?.trim();
    return zone || undefined;
  } catch (e) {
    console.error("resolveRunLocationTimezone", e);
    return undefined;
  }
}
