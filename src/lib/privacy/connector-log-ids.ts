/**
 * Ids from a `.select("id")` delete on `sms_outbound_log`.
 *
 * `sms_outbound_connector_clients` is keyed by those ids and has no phone
 * column. End-user erasure and retention delete the labels from this list.
 * A residency purge of the central log must NOT use this: the box copy of
 * the text is still on the thread, and the label has to survive that purge.
 */
export function connectorLogIds(data: unknown): string[] {
  if (!Array.isArray(data)) return [];
  const ids: string[] = [];
  for (const row of data) {
    if (!row || typeof row !== "object") continue;
    const id = (row as { id?: unknown }).id;
    if (typeof id !== "string" || id.length === 0) continue;
    ids.push(id);
  }
  return ids;
}
