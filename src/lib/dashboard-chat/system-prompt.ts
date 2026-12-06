/**
 * Dashboard chat system prompt, ordered for Gemini implicit caching.
 *
 * Implicit caching reuses a prefix only when it is byte-identical across
 * requests. A clock, a recent-events digest, or a growing transcript near
 * the front makes every later byte a miss, including the tool text and
 * the business knowledge that do not change between turns.
 *
 * Static blocks come first: the owner persona, the tool instructions
 * (email protocol and the bridge ladder), then static business knowledge
 * (connections, booking link, identity and memory). Per-turn blocks come
 * last: the clock, recent events, the rolling summary, and the transcript.
 *
 * The persona stays first. That pin is what stops the model from treating
 * the owner as a customer. Empty optional blocks are dropped so a missing
 * section does not leave a blank paragraph.
 */

import { OWNER_PREAMBLE } from "@/lib/owner-surfaces/preambles";
import { AVAILABILITY_CONFIRMATION_PROMPT_LINE } from "../../../supabase/functions/_shared/sms_prompt_lines";

export type DashboardChatSystemParts = {
  /** Email tool protocol for this turn (enabled or disabled). */
  emailBlock: string;
  /**
   * Owner persona override. Defaults to OWNER_PREAMBLE (inline path). The
   * worker job passes OWNER_WORKER_PREAMBLE, which names the dashboard_
   * edit tools the Rowboat fallback actually declares instead of the bare
   * names that do not exist on its path.
   */
  ownerPreamble?: string | null;
  /** Bridge tool ladder. Null when no bridge tools are declared. */
  bridgePreamble?: string | null;
  integrationsLine?: string | null;
  bookingLinkLine?: string | null;
  /** Identity, memory, and the owner's table digest. */
  businessContextBlock?: string | null;
  /** Business-local clock line. Changes every turn. */
  dateTimeLine: string;
  /** Recent customers and recent automation activity. */
  recentEvents?: string | null;
  summaryMd?: string | null;
  /** Rendered tail transcript, without the history label. */
  historyTranscript?: string | null;
  /**
   * One browser-page snapshot for this turn. Omitted on dashboard turns
   * that did not attach a page. It sits after history so it does not
   * break the cacheable prefix.
   */
  pageContextBlock?: string | null;
};

const HISTORY_INTRO =
  "Recent conversation context (the most recent prior turns of THIS conversation, included for your reference so you reliably remember what was already said, including anything YOU told the owner. Treat these as ground truth for \"what we discussed\" and respond as the assistant continuing this same thread):\n\n";

function kept(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function presentBlocks(blocks: Array<string | null>): string[] {
  return blocks.filter((block): block is string => block !== null);
}

/** Instructions, tool text, and static business knowledge. Stable across turns. */
export function dashboardChatStaticBlocks(parts: DashboardChatSystemParts): string[] {
  return presentBlocks([
    parts.ownerPreamble ?? OWNER_PREAMBLE,
    AVAILABILITY_CONFIRMATION_PROMPT_LINE,
    parts.emailBlock,
    kept(parts.bridgePreamble),
    kept(parts.integrationsLine),
    kept(parts.bookingLinkLine),
    kept(parts.businessContextBlock)
  ]);
}

/** Clock, recent events, and history. These change between turns. */
export function dashboardChatDynamicBlocks(parts: DashboardChatSystemParts): string[] {
  const summary = kept(parts.summaryMd);
  const history = kept(parts.historyTranscript);
  return presentBlocks([
    parts.dateTimeLine,
    kept(parts.recentEvents),
    summary === null ? null : `Conversation summary so far:\n\n${summary}`,
    history === null ? null : `${HISTORY_INTRO}${history}`,
    kept(parts.pageContextBlock)
  ]);
}

export function assembleDashboardChatSystemInstruction(parts: DashboardChatSystemParts): string {
  return [...dashboardChatStaticBlocks(parts), ...dashboardChatDynamicBlocks(parts)].join("\n\n");
}
