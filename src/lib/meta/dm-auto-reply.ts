import type { MessengerPlatform } from "@/lib/messenger/db";

/**
 * Whether an inbound DM should get an AI reply.
 *
 * Messenger and Instagram honor `meta_connections.dm_auto_reply_enabled`.
 * Only an explicit false stops the reply. A missing value stays ON, so a
 * row read that did not select the column, or a connection made before the
 * column existed, does not go silent.
 *
 * WhatsApp is a different connection (`whatsapp_connections`) and is never
 * gated by this switch.
 */
export function metaDmAutoReplyEnabled(
  platform: MessengerPlatform,
  flag: boolean | null | undefined
): boolean {
  if (platform === "whatsapp") return true;
  return flag !== false;
}
