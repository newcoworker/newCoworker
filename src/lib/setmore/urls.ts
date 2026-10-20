/**
 * Setmore URL and webhook checks.
 *
 * The booking-page URL is only ever texted, so a public https host is enough.
 * The iCal feed is fetched by our servers, so that path also refuses private
 * and link-local addresses after DNS (see feed.ts).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { verificationTokenMatches } from "@/lib/integrations/webhook-token";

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

/** IPv4-mapped IPv6 (`::ffff:127.0.0.1` and `::ffff:7f00:1`) back to a dotted quad. */
function mappedIpv4(ip: string): { kind: "no" } | { kind: "bad" } | { kind: "v4"; address: string } {
  const prefix = /^(?:::ffff:|0:0:0:0:0:ffff:)(.+)$/.exec(ip);
  if (!prefix) return { kind: "no" };
  const rest = prefix[1];
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(rest)) return { kind: "v4", address: rest };
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
  if (!hex) return { kind: "bad" };
  const hi = Number.parseInt(hex[1], 16);
  const lo = Number.parseInt(hex[2], 16);
  return {
    kind: "v4",
    address: `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`
  };
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return true;
  const nums = parts.map((part) => Number(part));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = nums;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isBlockedIpv6(ip: string): boolean {
  if (ip === "::1" || ip === "::") return true;
  // fe80::/10 link-local (fe80-febf) and fec0::/10 site-local (fec0-feff).
  if (/^fe[8-9a-f]/.test(ip)) return true;
  if (ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("ff")) return true;
  return false;
}

export function isBlockedIp(address: string): boolean {
  const ip = address.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (ip.length === 0) return true;
  const mapped = mappedIpv4(ip);
  if (mapped.kind === "bad") return true;
  if (mapped.kind === "v4") return isBlockedIpv4(mapped.address);
  if (ip.includes(":")) return isBlockedIpv6(ip);
  return isBlockedIpv4(ip);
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
