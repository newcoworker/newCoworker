/**
 * Errors from the Square OAuth and Payments APIs.
 *
 * `not_configured` means this server has no Square application credentials.
 * That is not a per-business switch: a business is enabled once it has its
 * own token row. `invalid_client` means Square rejected the platform
 * application credentials (client id or secret). `invalid_grant` means
 * Square rejected the code or refresh token. `no_location` means the
 * merchant has nowhere to take a payment.
 */

/** One entry of Square's `errors[]` body, with only the safe fields kept. */
export type SquareErrorEntry = {
  code: string;
  category?: string;
  detail?: string;
  field?: string;
};

export class SquareOAuthError extends Error {
  constructor(
    public readonly code:
      | "not_configured"
      | "invalid_client"
      | "invalid_grant"
      | "request_failed"
      | "upstream_timeout"
      | "no_location",
    message: string,
    public readonly status?: number,
    public readonly squareErrors?: SquareErrorEntry[]
  ) {
    super(message);
    this.name = "SquareOAuthError";
  }
}

/** Square's `errors[0].code`, or null when the body is not that shape. */
function squareErrorCode(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const errors = (body as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return null;
  const first = errors[0];
  if (typeof first !== "object" || first === null) return null;
  const code = (first as { code?: unknown }).code;
  return typeof code === "string" && code.length > 0 ? code : null;
}

export function squareErrorDetail(body: unknown, fallback: string): string {
  const code = squareErrorCode(body);
  if (code) return code;
  if (typeof body !== "object" || body === null) return fallback;
  const message = (body as { message?: unknown }).message;
  return typeof message === "string" && message.length > 0 ? message : fallback;
}

function squareEntryFrom(raw: unknown): SquareErrorEntry | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  const code = obj.code;
  if (typeof code !== "string" || code.length === 0) return null;
  const entry: SquareErrorEntry = { code };
  for (const key of ["category", "detail", "field"] as const) {
    const value = obj[key];
    if (typeof value === "string" && value.length > 0) entry[key] = value;
  }
  return entry;
}

/**
 * Square's full error body, reduced to the safe fields. `errors[]` entries
 * keep code, category, detail and field only; the OAuth2-style `error` /
 * `error_description` pair maps to one entry; the live service body
 * `{message, type}` maps to one entry with the type as the code and the
 * message as the detail. Secret-bearing keys (tokens, codes, secrets)
 * never make it into an entry by construction, because only the four safe
 * fields are ever picked. Capped at five entries.
 */
export function parseSquareErrorEntries(body: unknown): SquareErrorEntry[] {
  if (typeof body !== "object" || body === null) return [];
  const obj = body as Record<string, unknown>;
  const errors = obj.errors;
  if (Array.isArray(errors)) {
    const entries: SquareErrorEntry[] = [];
    for (const raw of errors) {
      if (entries.length >= 5) break;
      const entry = squareEntryFrom(raw);
      if (entry) entries.push(entry);
    }
    return entries;
  }
  const error = obj.error;
  if (typeof error !== "string" || error.length === 0) {
    const type = obj.type;
    if (typeof type !== "string" || type.length === 0) return [];
    const entry: SquareErrorEntry = { code: type };
    const message = obj.message;
    if (typeof message === "string" && message.length > 0) {
      entry.detail = message;
    }
    return [entry];
  }
  const entry: SquareErrorEntry = { code: error };
  const description = obj.error_description;
  if (typeof description === "string" && description.length > 0) {
    entry.detail = description;
  }
  return [entry];
}
