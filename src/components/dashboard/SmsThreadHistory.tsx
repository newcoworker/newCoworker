"use client";

import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode
} from "react";
import { useTranslations } from "next-intl";
import { Card } from "@/components/ui/Card";
import { ChatMarkdown, CHAT_TEXT_WRAP_CLASS } from "@/components/ui/ChatMarkdown";
import { ConversationScroll } from "@/components/dashboard/ConversationScroll";
import { LocalDateTime } from "@/components/dashboard/LocalDateTime";
import { TrackedLinksPanel } from "@/components/dashboard/TrackedLinksPanel";
import { smsSourceLabel } from "@/components/dashboard/sms-source-label";
import { mergeSmsThreadServerPage } from "@/components/dashboard/sms-thread-history-merge";
import { InfiniteScrollFooter } from "@/components/dashboard/InfiniteScrollFooter";
import { encodeKeysetCursor } from "@/lib/dashboard/keyset";
import type { SmsLinkView } from "@/lib/db/sms-links";

export type SmsThreadBubble = {
  id: string;
  direction: "inbound" | "outbound";
  content: string;
  timestamp: string;
  status: string;
  lastError: string | null;
  source?: string | null;
  connectorClientName?: string | null;
  channel?: "sms" | "rcs" | null;
  outboundLogId?: string | null;
};

type HistoryState = {
  messages: SmsThreadBubble[];
  hasMore: boolean;
  loading: boolean;
  error: string | null;
  loadEarlier: () => void;
};

const HistoryContext = createContext<HistoryState | null>(null);

function useHistory(): HistoryState {
  const value = useContext(HistoryContext);
  if (!value) throw new Error("SmsThreadHistory is missing its provider");
  return value;
}

/**
 * Holds the thread the server rendered plus any older pages the owner
 * loads. The count and the bubble list share this state so "N messages"
 * grows as earlier pages arrive instead of staying stuck on the first page.
 *
 * A send calls router.refresh(), which passes a new initialMessages. useState
 * would ignore that, so the new reply would never show. When the server page
 * changes we merge it in during render (same pattern as Sidebar's pathname
 * reset) and keep any earlier pages already loaded.
 */
export function SmsThreadHistory({
  businessId,
  customerE164,
  initialMessages,
  initialHasMore,
  children
}: {
  businessId: string;
  customerE164: string;
  initialMessages: SmsThreadBubble[];
  initialHasMore: boolean;
  children: ReactNode;
}) {
  const [messages, setMessages] = useState(initialMessages);
  const [hasMore, setHasMore] = useState(initialHasMore);
  const [seenPage, setSeenPage] = useState(initialMessages);
  const [seenHasMore, setSeenHasMore] = useState(initialHasMore);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  let viewMessages = messages;
  let viewHasMore = hasMore;
  if (seenPage !== initialMessages || seenHasMore !== initialHasMore) {
    const merged = mergeSmsThreadServerPage(messages, hasMore, initialMessages, initialHasMore);
    viewMessages = merged.messages;
    viewHasMore = merged.hasMore;
    setSeenPage(initialMessages);
    setSeenHasMore(initialHasMore);
    setMessages(merged.messages);
    setHasMore(merged.hasMore);
  }

  async function loadEarlier() {
    const oldest = viewMessages[0];
    if (!oldest || loading || !viewHasMore) return;
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        businessId,
        cursor: encodeKeysetCursor(oldest.timestamp, oldest.id)
      });
      const res = await fetch(
        `/api/dashboard/messages/${encodeURIComponent(customerE164)}?${params.toString()}`
      );
      const json = (await res.json()) as {
        ok?: boolean;
        data?: { messages?: SmsThreadBubble[]; hasMore?: boolean };
      };
      if (!res.ok || !json.ok || !json.data?.messages) {
        setError("load");
        return;
      }
      const older = json.data.messages;
      setMessages((prev) => {
        const seen = new Set(prev.map((m) => m.id));
        const fresh = older.filter((m) => !seen.has(m.id));
        return [...fresh, ...prev];
      });
      setHasMore(json.data.hasMore === true);
    } catch {
      setError("load");
    } finally {
      setLoading(false);
    }
  }

  return (
    <HistoryContext.Provider
      value={{
        messages: viewMessages,
        hasMore: viewHasMore,
        loading,
        error,
        loadEarlier: () => void loadEarlier()
      }}
    >
      {children}
    </HistoryContext.Provider>
  );
}

export function SmsThreadMessageCount() {
  const t = useTranslations("dashboard.pages");
  const { messages } = useHistory();
  return <span>{t("smsThreadMessageCount", { count: messages.length })}</span>;
}

export function SmsThreadBubbles({
  businessId,
  inboundLabel,
  linksByLogId
}: {
  businessId: string;
  inboundLabel: string;
  linksByLogId: Record<string, SmsLinkView[]>;
}) {
  const { messages, hasMore, loading, error, loadEarlier } = useHistory();
  const viewportRef = useRef<HTMLDivElement>(null);
  const prev = useRef({ height: 0, count: messages.length, scrollTop: 0 });
  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const grew = messages.length > prev.current.count;
    if (grew && prev.current.height > 0 && prev.current.scrollTop < 80) {
      el.scrollTop += el.scrollHeight - prev.current.height;
    }
    prev.current = { height: el.scrollHeight, count: messages.length, scrollTop: el.scrollTop };
  }, [messages]);
  return (
    <Card padding="md">
      <ConversationScroll
        maxHeightClass="max-h-[60vh]"
        anchorBottom
        className="pr-1"
        viewportRef={viewportRef}
      >
        <InfiniteScrollFooter
          placement="start"
          hasMore={hasMore}
          loading={loading}
          error={error ? "load" : null}
          onLoadMore={loadEarlier}
          rootRef={viewportRef}
        />
        <ul className="space-y-4">
          {messages.map((m) => {
            const isInbound = m.direction === "inbound";
            const links = m.outboundLogId ? linksByLogId[m.outboundLogId] : undefined;
            return (
              <li
                key={m.id}
                className={["flex", isInbound ? "justify-start" : "justify-end"].join(" ")}
              >
                <div
                  className={[
                    "max-w-[85%] min-w-0 break-words rounded-2xl px-4 py-2.5 text-sm leading-relaxed",
                    CHAT_TEXT_WRAP_CLASS,
                    isInbound
                      ? "bg-parchment/10 text-parchment"
                      : "bg-claw-green/20 text-parchment"
                  ].join(" ")}
                >
                  <div className="text-[10px] uppercase tracking-wide text-parchment/50 mb-1 flex items-center gap-2">
                    <span>
                      {isInbound ? inboundLabel : smsSourceLabel(m.source, m.connectorClientName)}
                    </span>
                    <span className="text-parchment/30 normal-case font-normal">
                      <LocalDateTime iso={m.timestamp} />
                    </span>
                    {m.channel === "rcs" && (
                      <span
                        className="text-[10px] uppercase tracking-wide text-sky-300/90 bg-sky-300/10 rounded px-1.5 py-0.5"
                        title="Delivered over RCS (rich messaging with SMS fallback)"
                      >
                        RCS
                      </span>
                    )}
                    {m.lastError ? (
                      <span className="text-[10px] uppercase tracking-wide text-amber-300/80">
                        delivery: {m.status}
                      </span>
                    ) : null}
                  </div>
                  <ChatMarkdown text={m.content} />
                  {!isInbound && links && links.length > 0 && (
                    <TrackedLinksPanel businessId={businessId} mode="compact" links={links} />
                  )}
                  {m.lastError ? (
                    <p className="mt-1 text-[10px] text-amber-200/80">Last error: {m.lastError}</p>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      </ConversationScroll>
    </Card>
  );
}
