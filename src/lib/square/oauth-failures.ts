/**
 * Square OAuth failure reporting: one owner-facing message per error class,
 * and one system_logs row (redacted, with the step and the HTTP status).
 *
 * The dashboard error is what the owner sees after the callback redirects
 * back; the log row is what an operator reads to find out what Square
 * actually said. Both derive from the same Square error body, so they can
 * never disagree about which class failed.
 */
import { recordSystemLog, type SystemLogLevel } from "@/lib/db/system-logs";
import { SquareOAuthError, type SquareErrorEntry } from "@/lib/square/errors";

export type SquareOAuthFailureStep = "authorize" | "token_exchange" | "load_account";

export type SquareOAuthFailureInput = {
  businessId: string | null;
  step: SquareOAuthFailureStep;
  error?: unknown;
  authorizeError?: string;
};

const GENERIC_MESSAGE = "Square connection failed. Please try again.";
const TROUBLE_MESSAGE = "Square is having trouble. Try again in a few minutes.";

function squareEntriesOf(error: unknown): SquareErrorEntry[] {
  return error instanceof SquareOAuthError ? (error.squareErrors ?? []) : [];
}

function hasEntryCode(error: unknown, code: string): boolean {
  return squareEntriesOf(error).some((entry) => entry.code === code);
}

function hasEntryCategory(error: unknown, category: string): boolean {
  return squareEntriesOf(error).some((entry) => entry.category === category);
}

/** The owner-facing message for a failed Square connect attempt. */
export function squareOAuthFailureMessage(input: {
  authorizeError?: string;
  error?: unknown;
}): string {
  const authorizeError = input.authorizeError;
  if (authorizeError) {
    if (authorizeError === "access_denied") {
      return "You declined access. Connect Square again when you are ready";
    }
    if (authorizeError === "server_error" || authorizeError === "temporarily_unavailable") {
      return TROUBLE_MESSAGE;
    }
    return GENERIC_MESSAGE;
  }
  const error = input.error;
  if (error instanceof SquareOAuthError) {
    if (error.code === "invalid_client" || hasEntryCode(error, "invalid_client")) {
      return "There is a problem on our side with Square. Please try again later, or email support@newcoworker.com";
    }
    if (error.code === "no_location") {
      return "Square has no active location to take payments";
    }
    if (error.code === "invalid_grant" || hasEntryCode(error, "invalid_grant")) {
      return "Square rejected the authorization. Please try connecting again";
    }
    if (error.code === "upstream_timeout") {
      return TROUBLE_MESSAGE;
    }
    if (error.code === "not_configured") {
      return "Square is not configured on this server";
    }
    // Any SquareOAuthError reaching here has code "request_failed": the
    // other five codes returned above, so no guard is needed here.
    const status = error.status ?? 0;
    if (
      status >= 500 ||
      status === 429 ||
      hasEntryCode(error, "temporarily_unavailable") ||
      hasEntryCode(error, "RATE_LIMITED") ||
      hasEntryCategory(error, "RATE_LIMIT_ERROR")
    ) {
      return TROUBLE_MESSAGE;
    }
  }
  return GENERIC_MESSAGE;
}

type SquareOAuthFailureLog = {
  level: SystemLogLevel;
  event: string;
  message: string;
  payload: {
    step: SquareOAuthFailureStep;
    status: number | undefined;
    errorCode: string;
    squareErrors: SquareErrorEntry[];
    authorizeError: string | undefined;
  };
};

function failureErrorCode(input: SquareOAuthFailureInput): string {
  if (input.error instanceof SquareOAuthError) return input.error.code;
  if (input.authorizeError) return input.authorizeError;
  return "unknown";
}

/** The system_logs row for a failed Square connect attempt. Never throws. */
function buildSquareOAuthFailureLog(
  input: SquareOAuthFailureInput
): SquareOAuthFailureLog {
  const errorCode = failureErrorCode(input);
  const squareErrors = squareEntriesOf(input.error);
  const status = input.error instanceof SquareOAuthError ? input.error.status : undefined;
  const level: SystemLogLevel =
    errorCode === "invalid_client" ||
    errorCode === "request_failed" ||
    errorCode === "upstream_timeout"
      ? "error"
      : "warn";
  const suffix = squareErrors[0]?.code ?? input.authorizeError ?? errorCode;
  return {
    level,
    event: "square_oauth_failed",
    message: `Square OAuth failed at ${input.step}: ${suffix}`,
    payload: {
      step: input.step,
      status,
      errorCode,
      squareErrors,
      authorizeError: input.authorizeError
    }
  };
}

/** Records the built row. `recordSystemLog` never throws, so neither does this. */
export async function logSquareOAuthFailure(input: SquareOAuthFailureInput): Promise<void> {
  const log = buildSquareOAuthFailureLog(input);
  await recordSystemLog({
    businessId: input.businessId,
    source: "square",
    level: log.level,
    event: log.event,
    message: log.message,
    payload: log.payload
  });
}
