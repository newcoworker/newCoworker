"use client";

import { useState } from "react";
import Link from "next/link";
import { Card } from "@/components/ui/Card";
import { LocalDateTime } from "@/components/dashboard/LocalDateTime";
import { SortControl, type SortOption } from "@/components/dashboard/SortControl";
import { SearchControl } from "@/components/dashboard/SearchControl";
import { ConversationScroll } from "@/components/dashboard/ConversationScroll";
import { usePersistentSort } from "@/components/dashboard/usePersistentSort";
import { InfiniteScrollFooter } from "@/components/dashboard/InfiniteScrollFooter";
import { fetchDashboardData, infinitePageKey, useInfinitePage } from "@/components/dashboard/useInfinitePage";

/**
 * One conversation row, pre-resolved on the server: `name` already accounts for
 * owner/employee/contact-name overrides so the client can sort/search by the
 * display name without re-resolving anything.
 */
export type MessageListRow = {
  customerE164: string;
  name: string;
  badgeKind: "owner" | "employee" | null;
  lastMessage: string;
  lastMessageAt: string;
  messageCount: number;
};

const MESSAGE_SORT_OPTIONS: SortOption[] = [
  { key: "lastMessageAt", label: "Date" },
  { key: "name", label: "Name" },
  { key: "messageCount", label: "Messages" }
];

export function MessagesList({
  rows,
  businessId,
  initialCursor = null
}: {
  rows: MessageListRow[];
  businessId: string;
  initialCursor?: string | null;
}) {
  const [sort, setSort] = usePersistentSort(
    "dashboard.messages.sort",
    { field: "lastMessageAt", dir: "desc" },
    MESSAGE_SORT_OPTIONS.map((o) => o.key)
  );
  const [query, setQuery] = useState("");
  const page = useInfinitePage<MessageListRow>({
    initialRows: rows,
    initialCursor,
    serverKey: infinitePageKey({ sortField: "lastMessageAt", sortDir: "desc", query: "" }),
    sortField: sort.field,
    sortDir: sort.dir,
    query,
    idOf: (row) => row.customerE164,
    load: async ({ cursor, sortField, sortDir, query: q }) => {
      const params = new URLSearchParams({
        businessId,
        sort: sortField,
        dir: sortDir
      });
      if (cursor) params.set("cursor", cursor);
      if (q.trim()) params.set("q", q.trim());
      const data = await fetchDashboardData<{
        rows: MessageListRow[];
        nextCursor: string | null;
      }>(`/api/dashboard/messages?${params.toString()}`);
      return { rows: data.rows, nextCursor: data.nextCursor };
    }
  });
  const sorted = page.rows;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SearchControl
          value={query}
          onChange={setQuery}
          placeholder="Search by name or number…"
          idPrefix="messages-search"
        />
        <SortControl
          options={MESSAGE_SORT_OPTIONS}
          field={sort.field}
          dir={sort.dir}
          onChange={setSort}
          idPrefix="messages-sort"
        />
      </div>
      <Card padding="sm">
        {sorted.length === 0 ? (
          <div className="py-6 text-center text-sm text-parchment/50">
            No conversations match “{query}”.
          </div>
        ) : (
          // Same bounded scroll window as the Emails page inbox list: the
          // page stops growing with the thread count and everything below
          // the list stays reachable. Newest-first, so no bottom anchoring.
          <ConversationScroll maxHeightClass="max-h-[70vh]" className="pr-1">
          <ul className="divide-y divide-parchment/10">
            {sorted.map((c) => (
              <li key={c.customerE164}>
                <Link
                  href={`/dashboard/messages/${encodeURIComponent(c.customerE164)}`}
                  className="flex items-center justify-between gap-4 px-3 py-3 rounded-lg hover:bg-parchment/5 transition-colors"
                >
                  <div className="min-w-0 flex-1">
                    {/* flex-wrap (as in CustomersList): the name is the only
                        shrinkable item, so without wrapping it absorbed all the
                        squeeze on phones, "Brian" rendered as "Bri…" while the
                        E.164 and badges kept full width. */}
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className="text-sm font-semibold text-parchment truncate" title={c.name}>
                        {c.name}
                      </span>
                      {c.badgeKind && (
                        <span className="shrink-0 text-[10px] uppercase tracking-wide text-parchment/40">
                          {c.badgeKind}
                        </span>
                      )}
                      {c.name !== c.customerE164 && (
                        <span className="shrink-0 text-[10px] text-parchment/40 font-mono">
                          {c.customerE164}
                        </span>
                      )}
                      <span className="shrink-0 text-[10px] uppercase tracking-wide text-parchment/40 font-mono">
                        {c.messageCount} msg{c.messageCount === 1 ? "" : "s"}
                      </span>
                    </div>
                    <p className="text-xs text-parchment/60 mt-0.5 truncate">
                      {c.lastMessage}
                    </p>
                    <p className="text-[10px] text-parchment/40 mt-0.5">
                      <LocalDateTime iso={c.lastMessageAt} />
                    </p>
                  </div>
                  <span className="text-parchment/40 text-sm shrink-0">View →</span>
                </Link>
              </li>
            ))}
          </ul>
          <InfiniteScrollFooter
            hasMore={page.hasMore}
            loading={page.loading}
            error={page.error}
            onLoadMore={page.loadMore}
          />
          </ConversationScroll>
        )}
      </Card>
    </div>
  );
}
