export type ChannelIndexRow = {
  id: string;
  title: string;
  detail: string;
  count: number;
  at: string;
};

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

export function messengerIndexRow(conversation: {
  id: string;
  display_name: string | null;
  contact_phone: string | null;
  psid: string;
  platform: string;
  message_count: number;
  last_user_message_at: string;
}): ChannelIndexRow {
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
    count: conversation.message_count,
    at: conversation.last_user_message_at
  };
}
