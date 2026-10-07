/**
 * Leftover `workspace_oauth_connections.transport = 'nango'` rows.
 *
 * The broker is gone, and production no longer has a live nango row. A stray
 * row can still say `is_active = true` (KYP's sam@ mailbox was turned back
 * on after its remote grant was already gone, then deleted). That flag does
 * not make the row usable. There is no grant to call, so resolvers, pickers,
 * and the proxy treat every such row as absent. Remove deletes the database
 * row and does not revoke anything remotely. No migration cleans these rows
 * up: the column stays so an old value still reads.
 *
 * The check is equality with `'nango'`, not "anything other than direct".
 * Callers that omit `transport` (older fixtures, a row shape that has not
 * loaded the column) must not be treated as dead. The column is NOT NULL in
 * the database, so a real row always carries one of the two values.
 */
export function isDeadNangoWorkspaceTransport(
  transport: string | null | undefined
): boolean {
  return transport === "nango";
}
