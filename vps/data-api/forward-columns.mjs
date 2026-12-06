/**
 * Decide which write columns this box can store.
 *
 * The journal sends to_jsonb(NEW), so a column added on central shows up
 * in the payload (null included) before any box has been redeployed.
 * Naming that column in INSERT makes Postgres reject the statement
 * (42703), and the replayer stops that tenant's drain on the row. Drop
 * the unknown columns instead. A conflict key the box does not have is
 * not dropped: an upsert without its key would write the wrong row.
 *
 * Reads stay strict. Omitting a column the caller asked to read would
 * look like an empty value.
 */

export function planWriteColumns(requested, knownNames, conflictKeys = []) {
  const known = knownNames instanceof Set ? knownNames : new Set(knownNames);
  const conflict = new Set(conflictKeys);
  const kept = [];
  const dropped = [];
  const blocked = [];
  for (const name of requested) {
    if (known.has(name)) kept.push(name);
    else if (conflict.has(name)) blocked.push(name);
    else dropped.push(name);
  }
  return { kept, dropped, blocked };
}

/**
 * loadKnown(refresh) returns the column names the box has now.
 * The first call may use a cache. A miss reloads once, so a column added
 * after boot is stored instead of dropped.
 */
export async function resolveWriteColumns(requested, conflictKeys, loadKnown) {
  let known = await loadKnown(false);
  let plan = planWriteColumns(requested, known, conflictKeys);
  if (plan.dropped.length > 0 || plan.blocked.length > 0) {
    known = await loadKnown(true);
    plan = planWriteColumns(requested, known, conflictKeys);
  }
  return plan;
}
