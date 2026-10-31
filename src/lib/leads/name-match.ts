/**
 * Folded name match for a roster or a contact list.
 *
 * Exact folded name wins. Otherwise a token may start the query or the
 * query may start the token, so "DAVID" matches "Dave Lane" and "Dave"
 * matches "David Lane". Two hits ask back. Nothing is assigned on a guess.
 */

import { normalizeLeadName } from "../../../supabase/functions/_shared/ai_flows/offer_identity";

export type FoldedNameMatch<T> =
  | { kind: "one"; item: T }
  | { kind: "ambiguous"; names: string[] }
  | { kind: "none" };

function tokens(folded: string): string[] {
  return folded.split(" ").filter((token) => token.length >= 3);
}

/** "david" and "dave" share "dav". "gabby" and "gabrielle" share "gab". */
function tokensMatch(left: string, right: string): boolean {
  if (left.length < 3 || right.length < 3) return false;
  let shared = 0;
  const limit = Math.min(left.length, right.length);
  while (shared < limit && left[shared] === right[shared]) shared += 1;
  return shared >= 3;
}

function partialHit(query: string, folded: string): boolean {
  if (folded.includes(query) || query.includes(folded)) return true;
  const queryTokens = tokens(query);
  const nameTokens = tokens(folded);
  const left = queryTokens.length > 0 ? queryTokens : [query];
  return nameTokens.some((nameToken) => left.some((queryToken) => tokensMatch(queryToken, nameToken)));
}

export function matchByFoldedName<T>(
  items: readonly T[],
  query: string,
  nameOf: (item: T) => string
): FoldedNameMatch<T> {
  const foldedQuery = normalizeLeadName(query);
  if (foldedQuery.length < 2) return { kind: "none" };

  const scored = items
    .map((item) => ({ item, name: nameOf(item).trim(), folded: normalizeLeadName(nameOf(item)) }))
    .filter((row) => row.folded.length > 0);

  const exact = scored.filter((row) => row.folded === foldedQuery);
  if (exact.length === 1) return { kind: "one", item: exact[0].item };
  if (exact.length > 1) return { kind: "ambiguous", names: exact.map((row) => row.name) };

  const partial = scored.filter((row) => partialHit(foldedQuery, row.folded));
  if (partial.length === 1) return { kind: "one", item: partial[0].item };
  if (partial.length > 1) return { kind: "ambiguous", names: partial.map((row) => row.name) };
  return { kind: "none" };
}
