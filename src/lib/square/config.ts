/**
 * Platform Square application credentials.
 *
 * These identify the platform application. They are not a feature flag.
 * A business collects payments only after it completes OAuth and has a
 * live row in square_connections.
 *
 * Sandbox application ids start with `sandbox-`. Everything else is the
 * production host. The choice is stored on the connection at connect time.
 */
import { SquareOAuthError } from "@/lib/square/errors";

export type SquareEnvironment = "production" | "sandbox";

export const SQUARE_SCOPES = [
  "MERCHANT_PROFILE_READ",
  "PAYMENTS_READ",
  "PAYMENTS_WRITE",
  "ORDERS_READ",
  "ORDERS_WRITE",
  "CUSTOMERS_READ",
  "CUSTOMERS_WRITE",
  "ITEMS_READ"
].join(" ");

/** How long a checkout link holds the slot before it can be offered again. */
export const SQUARE_CHECKOUT_HOLD_MS = 30 * 60 * 1000;

export const SQUARE_REQUEST_TIMEOUT_MS = 15_000;

/** Refresh this long before Square's expiry so a checkout does not die mid-call. */
export const SQUARE_REFRESH_SKEW_MS = 60 * 1000;

function squareEnvironmentFromApplicationId(applicationId: string): SquareEnvironment {
  return applicationId.startsWith("sandbox-") ? "sandbox" : "production";
}

export function squareHost(environment: string): string {
  return environment === "sandbox"
    ? "https://connect.squareupsandbox.com"
    : "https://connect.squareup.com";
}

export type SquareAppConfig = {
  applicationId: string;
  applicationSecret: string;
  environment: SquareEnvironment;
  redirectUri: string;
  webhookUrl: string;
};

function requiredEnv(name: string): string {
  return (process.env[name] ?? "").trim();
}

export function getSquareAppConfig(): SquareAppConfig {
  const applicationId = requiredEnv("SQUARE_APPLICATION_ID");
  const applicationSecret = requiredEnv("SQUARE_APPLICATION_SECRET");
  const appUrl = requiredEnv("NEXT_PUBLIC_APP_URL");
  if (!applicationId || !applicationSecret || !appUrl) {
    throw new SquareOAuthError(
      "not_configured",
      "Square OAuth is not configured (SQUARE_APPLICATION_ID, SQUARE_APPLICATION_SECRET, NEXT_PUBLIC_APP_URL)"
    );
  }
  const base = appUrl.replace(/\/+$/, "");
  return {
    applicationId,
    applicationSecret,
    environment: squareEnvironmentFromApplicationId(applicationId),
    redirectUri: `${base}/api/integrations/square/callback`,
    webhookUrl: `${base}/api/webhooks/square`
  };
}

/** Webhook HMAC key. Null when the subscription has not been configured. */
export function squareWebhookSignatureKey(): string | null {
  const key = requiredEnv("SQUARE_WEBHOOK_SIGNATURE_KEY");
  return key.length > 0 ? key : null;
}

/**
 * The notification URL Square signed. It has to match the dashboard
 * subscription exactly, including the host from NEXT_PUBLIC_APP_URL.
 */
export function squareWebhookNotificationUrl(): string | null {
  const appUrl = requiredEnv("NEXT_PUBLIC_APP_URL");
  if (!appUrl) return null;
  return `${appUrl.replace(/\/+$/, "")}/api/webhooks/square`;
}
