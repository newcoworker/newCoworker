/**
 * Setmore Pro stays dormant until the platform has API credentials.
 * Setmore approves access per account and does not offer a sandbox.
 */
const SETMORE_DEFAULT_API_BASE = "https://developer.setmore.com/api/v1";

export function isSetmoreProEnabled(): boolean {
  return process.env.SETMORE_PRO_ENABLED === "true";
}

/** Host for the Setmore REST client. Tests inject fetch and rarely need this. */
export function setmoreApiBase(): string {
  const raw = process.env.SETMORE_API_BASE_URL?.trim() ?? "";
  if (raw.length === 0) return SETMORE_DEFAULT_API_BASE;
  return raw.replace(/\/+$/, "");
}
