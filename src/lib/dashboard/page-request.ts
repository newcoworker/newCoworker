/**
 * The key on screen already matches the page that landed. A fetch still
 * running was started for some other key (the user typed a search, then
 * cleared it). Bump the request id so that response cannot replace the rows.
 * Returns true when the caller should not start another fetch.
 */
export function dropInFlightPageFetch(
  request: { current: number },
  key: string,
  appliedKey: string
): boolean {
  if (key !== appliedKey) return false;
  request.current += 1;
  return true;
}
