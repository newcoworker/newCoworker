/**
 * Folded name match for a roster or a contact list.
 *
 * A single word that exactly matches one row and also partially matches
 * another asks back ("David" must not claim past "David Herring"). A
 * multi-word query still prefers the exact folded name. Partial matches
 * share a token prefix of at least 3 letters, so "DAVID" matches "Dave
 * Lane". A query shorter than 3 letters never matches inside another name,
 * and "Ann" does not match "Joanne". Two hits ask back. Nothing is
 * assigned on a guess.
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
  let shared = 0;
  const limit = Math.min(left.length, right.length);
  while (shared < limit && left[shared] === right[shared]) shared += 1;
  return shared >= 3;
}

function partialHit(query: string, folded: string): boolean {
  // Shorter than 3 letters: no substring and no prefix. Exact equality is
  // decided by the caller before this runs.
  if (query.length < 3) return false;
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
  const partial = scored.filter(
    (row) => row.folded !== foldedQuery && partialHit(foldedQuery, row.folded)
  );
  const singleWord = !foldedQuery.includes(" ");
  // "David" exactly matches a contact named David and also fits "David
  // Herring". Ask, instead of claiming the exact row.
  if (singleWord && exact.length > 0 && partial.length > 0) {
    return {
      kind: "ambiguous",
      names: [...exact.map((row) => row.name), ...partial.map((row) => row.name)]
    };
  }
  if (exact.length === 1) return { kind: "one", item: exact[0].item };
  if (exact.length > 1) return { kind: "ambiguous", names: exact.map((row) => row.name) };

  if (partial.length === 1) return { kind: "one", item: partial[0].item };
  if (partial.length > 1) return { kind: "ambiguous", names: partial.map((row) => row.name) };
  return { kind: "none" };
}
