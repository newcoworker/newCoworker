/**
 * Display name for an MCP connector that sent a text.
 *
 * The OAuth client's registration name (Grok Bot, ChatGPT, Claude) is what
 * the dashboard shows. A missing name, a blank name, a raw client id, or a
 * name that would read as the owner falls back to the neutral label at the
 * call site. Never "You". Never a guessed vendor.
 */

const OWNER_NAMES = new Set(["you", "owner", "me"]);
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const CONNECTOR_CLIENT_NAME_MAX = 80;

export function connectorClientDisplayName(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const collapsed = raw
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!collapsed) return null;
  const clipped = collapsed.slice(0, CONNECTOR_CLIENT_NAME_MAX);
  if (OWNER_NAMES.has(clipped.toLowerCase())) return null;
  if (UUID_RE.test(clipped)) return null;
  return clipped;
}
