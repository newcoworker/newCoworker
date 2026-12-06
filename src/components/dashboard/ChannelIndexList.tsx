"use client";

import { useState } from "react";
import { Card } from "@/components/ui/Card";
import { LocalDateTime } from "@/components/dashboard/LocalDateTime";
import { ListScrollSentinel } from "@/components/dashboard/ListScrollSentinel";
import { fetchDashboardData, infinitePageKey, useInfinitePage } from "@/components/dashboard/useInfinitePage";
import type { ChannelIndexRow } from "@/components/dashboard/channel-index-rows";

/**
 * Website chat and Messenger indexes. The first page is rendered on the
 * server. Scrolling asks the matching dashboard route for the next page.
 */
export function ChannelIndexList({
  businessId,
  rows,
  initialCursor,
  hrefBase,
  endpoint,
  emptyTitle,
  emptyDetail,
  platform,
  pages,
  labels
}: {
  businessId: string;
  rows: ChannelIndexRow[];
  initialCursor: string | null;
  /** Plain string so it can cross the server to client boundary; rows link to `${hrefBase}/${id}`. */
  hrefBase: string;
  endpoint: "webchat" | "messenger";
  emptyTitle: string;
  emptyDetail: string;
  platform?: string;
  /** Pages for the inbox filter (PR 6). Absent = no filter; one Page = no filter either. */
  pages?: Array<{ id: string; label: string }>;
  labels: { loading: string; failed: string; end: string };
}) {
  const [pageId, setPageId] = useState("all");
  const page = useInfinitePage({
    initialRows: rows,
    initialCursor,
    serverKey: infinitePageKey({ sortField: "last", sortDir: "desc", query: "", resetKey: pageId }),
    sortField: "last",
    sortDir: "desc",
    query: "",
    resetKey: pageId,
    idOf: (row) => row.id,
    load: async (input) => {
      const params = new URLSearchParams({ businessId });
      if (input.cursor) params.set("cursor", input.cursor);
      if (platform) params.set("platform", platform);
      if (pageId !== "all") params.set("pageId", pageId);
      return fetchDashboardData<{ rows: ChannelIndexRow[]; nextCursor: string | null }>(
        `/api/dashboard/${endpoint}?${params.toString()}`
      );
    }
  });

  const filter =
    pages && pages.length > 1 ? (
      <div className="mb-3 flex items-center gap-2">
        <label
          htmlFor="channel-page-filter"
          className="text-xs font-medium text-parchment/60"
        >
          Page
        </label>
        <select
          id="channel-page-filter"
          className="rounded-md border border-parchment/15 bg-deep-ink/40 px-2 py-1.5 text-sm text-parchment focus:border-signal-teal focus:outline-none"
          value={pageId}
          onChange={(event) => setPageId(event.target.value)}
        >
          <option value="all">All Pages</option>
          {pages.map((pageOption) => (
            <option key={pageOption.id} value={pageOption.id}>
              {pageOption.label}
            </option>
          ))}
        </select>
      </div>
    ) : null;

  if (page.rows.length === 0 && !page.loading) {
    return (
      <>
        {filter}
        <Card>
          <div className="text-center py-8">
            <p className="text-parchment/60">{emptyTitle}</p>
            <p className="text-xs text-parchment/40 mt-2">{emptyDetail}</p>
          </div>
        </Card>
      </>
    );
  }

  return (
    <>
      {filter}
      <Card>
        <ul className="divide-y divide-parchment/10">
          {page.rows.map((row) => (
            <li key={row.id}>
              <a
                href={`${hrefBase}/${row.id}`}
                className="flex items-center justify-between gap-4 py-3 px-1 hover:bg-parchment/5 rounded-lg transition-colors"
              >
                <div className="min-w-0">
                  <p className="text-sm text-parchment truncate">
                    {row.title}
                    {row.badge ? (
                      <span className="ml-2 rounded border border-parchment/20 px-1.5 py-0.5 text-[11px] text-parchment/70">
                        {row.badge}
                      </span>
                    ) : null}
                  </p>
                  <p className="text-xs text-parchment/40 truncate">{row.detail}</p>
                </div>
                <div className="text-right shrink-0">
                  <p className="text-xs text-parchment/60">
                    {row.count} message{row.count === 1 ? "" : "s"}
                  </p>
                  <p className="text-xs text-parchment/40">
                    <LocalDateTime iso={row.at} style="list" />
                  </p>
                </div>
              </a>
            </li>
          ))}
        </ul>
        <ListScrollSentinel
          hasMore={page.hasMore}
          loading={page.loading}
          error={page.error}
          onLoadMore={page.loadMore}
          loadingLabel={labels.loading}
          failedLabel={labels.failed}
          endLabel={labels.end}
        />
      </Card>
    </>
  );
}
