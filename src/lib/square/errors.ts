/**
 * Errors from the Square OAuth and Payments APIs.
 *
 * `not_configured` means this server has no Square application credentials.
 * That is not a per-business switch: a business is enabled once it has its
 * own token row. `invalid_grant` means Square rejected the code or refresh
 * token. `no_location` means the merchant has nowhere to take a payment.
 */
export class SquareOAuthError extends Error {
  constructor(
    public readonly code:
      | "not_configured"
      | "invalid_grant"
      | "request_failed"
      | "upstream_timeout"
      | "no_location",
    message: string,
    public readonly status?: number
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
