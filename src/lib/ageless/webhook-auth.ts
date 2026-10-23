/**
 * Inbound Ageless webhook token. We mint it. The owner pastes the URL
 * into Ageless if the portal has a destination field. The query token,
 * a bearer token, and `x-ageless-webhook-token` are the same secret:
 * sending two that disagree is a reject, not a choice.
 */
import { timingSafeEqualUtf8 } from "@/lib/timing-safe-utf8";

export function agelessPresentedToken(
  url: URL,
  headers: { get(name: string): string | null }
): string | null | "conflict" {
  const query = (url.searchParams.get("token") ?? "").trim();
  const authorization = headers.get("authorization") ?? "";
  const bearer = /^Bearer\s+/i.test(authorization)
    ? authorization.replace(/^Bearer\s+/i, "").trim()
    : "";
  const header = (headers.get("x-ageless-webhook-token") ?? "").trim();
  const parts = [query, bearer, header].filter((part) => part.length > 0);
  if (parts.length === 0) return null;
  if (parts.some((part) => part !== parts[0])) return "conflict";
  return parts[0];
}

export function agelessWebhookAuthorized(expected: string, presented: string | null): boolean {
  if (!presented) return false;
  return timingSafeEqualUtf8(expected, presented);
}
