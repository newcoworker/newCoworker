/**
 * JSON/jsonb containment for the Supabase API `cs` operator (`column @> value`).
 *
 * supabase-js `.contains()` encodes a JavaScript array as a SQL array
 * literal with `Array.join`. An object element is converted with the default
 * ToString, so `[{ bucket: "aiflow-screenshots" }]` is sent as
 * `cs.{[object Object]}` and a jsonb column never matches. `.filter(column,
 * "cs", value)` has the same hole when `value` is a raw object or array: the
 * client interpolates it with a template string.
 *
 * A plain object passed to `.contains()` is JSON.stringified and is fine.
 * A SQL array column (`text[]`, such as `tags` or `alias_e164s`) must
 * stay on `.contains(column, [primitive])`. This helper is only for json /
 * jsonb. It always sends JSON text, which is what `@>` expects.
 */

export type JsonContainment = Record<string, unknown> | readonly unknown[];

type JsonContainsBuilder<Q> = {
  filter: (column: string, operator: "cs", value: string) => Q;
};

export function containsJson<Q>(query: Q, column: string, value: JsonContainment): Q {
  const builder = query as Q & JsonContainsBuilder<Q>;
  return builder.filter(column, "cs", JSON.stringify(value));
}
