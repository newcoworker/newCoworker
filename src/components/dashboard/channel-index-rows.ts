export type ChannelIndexRow = {
  id: string;
  title: string;
  detail: string;
  count: number;
  at: string;
  /** The Facebook Page this thread belongs to (PR 6 inbox badge). */
  badge?: string;
};

/**
 * Page display names for inbox badges, keyed by Meta page_id. The owner's
 * label wins (it is the name they chose), then the Page name from Meta,
 * then the raw page id. A Page with no connection row (a deleted
 * connection) gets no entry, so its threads carry no badge.
 */
export function metaPageDisplayNames(
  connections: Array<{
    page_id: string | null;
    page_name: string | null;
    label?: string | null;
  }>
): Map<string, string> {
  const names = new Map<string, string>();
  for (const connection of connections) {
    if (!connection.page_id) continue;
    names.set(
      connection.page_id,
      connection.label ?? connection.page_name ?? connection.page_id
    );
  }
  return names;
}

export function webchatIndexRow(session: {
  id: string;
  visitor_name: string | null;
  visitor_email: string | null;
  visitor_phone: string | null;
  message_count: number;
  last_seen_at: string;
}): ChannelIndexRow {
  const title =
    session.visitor_name || session.visitor_email || session.visitor_phone || "Anonymous visitor";
  const detail =
    [session.visitor_email, session.visitor_phone].filter((value) => value && value !== title).join(" · ") ||
    "No contact details captured";
  return {
    id: session.id,
    title,
    detail,
    count: session.message_count,
    at: session.last_seen_at
  };
}

export function messengerIndexRow(
  conversation: {
    id: string;
    display_name: string | null;
    contact_phone: string | null;
    psid: string;
    platform: string;
    message_count: number;
    last_user_message_at: string;
    page_id?: string | null;
  },
  /** Resolved Page display name for the badge; absent = no badge. */
  pageName?: string | null
): ChannelIndexRow {
  const title =
    conversation.display_name ||
    conversation.contact_phone ||
    (conversation.platform === "whatsapp" ? `+${conversation.psid}` : `Lead ${conversation.psid.slice(-6)}`);
  const channel =
    conversation.platform === "instagram"
      ? "Instagram"
      : conversation.platform === "whatsapp"
        ? "WhatsApp"
        : "Messenger";
  const phone =
    conversation.contact_phone && conversation.contact_phone !== title
      ? ` · ${conversation.contact_phone}`
      : "";
  return {
    id: conversation.id,
    title,
    detail: `${channel}${phone}`,
    ...(pageName ? { badge: pageName } : {}),
    count: conversation.message_count,
    at: conversation.last_user_message_at
  };
}
