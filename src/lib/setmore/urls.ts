/**
 * Setmore URL and webhook checks.
 *
 * The booking-page URL is only ever texted, so a public https host is enough.
 * The iCal feed is fetched by our servers, so that path also refuses private
 * and link-local addresses after DNS (see feed.ts).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { verificationTokenMatches } from "@/lib/integrations/webhook-token";
import { isBlockedAddress } from "../../../supabase/functions/_shared/net/outbound_url";

const SETMORE_URL_MAX = 500;

const BLOCKED_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata",
  "metadata.google.internal"
]);

export class SetmoreSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetmoreSettingsError";
  }
}

/**
 * True when `address` is a private, loopback, link-local, multicast,
 * reserved, or documentation IP (or unparseable). Delegates to the
 * shared classifier so the ranges match every other check in the
 * repo. Brackets, surrounding whitespace, and uppercase hex are
 * tolerated.
 */
export function isBlockedIp(address: string): boolean {
  return isBlockedAddress(address);
}

function isBlockedHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (host.length === 0) return true;
  if (BLOCKED_HOSTS.has(host)) return true;
  if (host.endsWith(".local") || host.endsWith(".localhost") || host.endsWith(".internal")) {
    return true;
  }
  return false;
}

function hostnameLooksLikeIp(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, "");
  return bare.includes(":") || /^\d{1,3}(\.\d{1,3}){3}$/.test(bare);
}

/**
 * https URL safe to store. webcal:// is rewritten to https:// for feeds.
 * Returns the normalized href without a hash.
 */
export function normalizeSetmoreUrl(
  raw: unknown,
  opts: { allowWebcal?: boolean; label: string }
): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") {
    throw new SetmoreSettingsError(`${opts.label} must be a URL.`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const rewritten = opts.allowWebcal ? trimmed.replace(/^webcal:\/\//i, "https://") : trimmed;
  let url: URL;
  try {
    url = new URL(rewritten);
  } catch {
    throw new SetmoreSettingsError(`${opts.label} is not a valid URL.`);
  }
  if (url.protocol !== "https:") {
    throw new SetmoreSettingsError(`${opts.label} must start with https.`);
  }
  if (url.username || url.password) {
    throw new SetmoreSettingsError(`${opts.label} must not include a username or password.`);
  }
  if (isBlockedHostname(url.hostname) || (hostnameLooksLikeIp(url.hostname) && isBlockedIp(url.hostname))) {
    throw new SetmoreSettingsError(`${opts.label} must be a public Setmore address.`);
  }
  url.hash = "";
  const href = url.toString();
  if (href.length > SETMORE_URL_MAX) {
    throw new SetmoreSettingsError(`${opts.label} is too long.`);
  }
  return href;
}

function setmoreSignatureMatches(secret: string, rawBody: string, presented: string): boolean {
  const trimmed = presented.trim().toLowerCase().replace(/^sha256=/, "");
  if (!/^[0-9a-f]{64}$/.test(trimmed)) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  return timingSafeEqual(Buffer.from(trimmed, "utf8"), Buffer.from(expected, "utf8"));
}

/**
 * The URL secret is enough. A signature header, when present, must also match.
 * Sending both means both have to pass.
 */
export function setmoreWebhookAuthorized(args: {
  secret: string;
  token: string | null;
  signature: string | null;
  rawBody: string;
}): boolean {
  const secret = args.secret.trim();
  if (secret.length === 0) return false;
  const token = args.token?.trim() ?? "";
  const signature = args.signature?.trim() ?? "";
  const tokenOk = token.length > 0 && verificationTokenMatches(token, secret);
  const signatureOk =
    signature.length > 0 && setmoreSignatureMatches(secret, args.rawBody, signature);
  if (token.length > 0 && signature.length > 0) return tokenOk && signatureOk;
  return tokenOk || signatureOk;
}
