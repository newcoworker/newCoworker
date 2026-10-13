"use client";

import { useState } from "react";
import Link from "next/link";
import { Card } from "@/components/ui/Card";
import { LocalDateTime } from "@/components/dashboard/LocalDateTime";
import {
  AnsweringMachineBadge,
  CallDirectionBadge,
  ForwardedBadge,
  SentimentBadge,
  StatusBadge,
  formatDuration
} from "@/components/dashboard/voice-transcript-helpers";
import type {
  VoiceAnsweringMachineResult,
  VoiceCallKind,
  VoiceCallSentiment,
  VoiceTranscriptDirection,
  VoiceTranscriptStatus
} from "@/lib/db/voice-transcripts";
import { SortControl, type SortOption } from "@/components/dashboard/SortControl";
import { SearchControl } from "@/components/dashboard/SearchControl";
import { ConversationScroll } from "@/components/dashboard/ConversationScroll";
import { DeleteItemButton } from "@/components/dashboard/DeleteItemButton";
import { usePersistentSort } from "@/components/dashboard/usePersistentSort";
import { InfiniteScrollFooter } from "@/components/dashboard/InfiniteScrollFooter";
import { fetchDashboardData, infinitePageKey, useInfinitePage } from "@/components/dashboard/useInfinitePage";

/**
 * One call row, pre-resolved on the server: `label` already accounts for
 * owner/employee/contact-name overrides so the client can sort/search by the
 * display name without re-resolving anything.
 */
export type CallListRow = {
  id: string;
  label: string;
  e164: string | null;
  /** owner/employee badge, or null for a plain caller. */
  badgeKind: "owner" | "employee" | null;
  status: VoiceTranscriptStatus;
  direction: VoiceTranscriptDirection;
  /** ai = bridge transcript; forwarded = call transferred to a human. */
  callKind: VoiceCallKind;
  /** For forwarded calls: the human number it was sent to (display only). */
  forwardedTo: string | null;
  startedAt: string;
  endedAt: string | null;
  /** AI digest + caller mood (Standard+ perk); null while unsummarized. */
  summary: string | null;
  sentiment: VoiceCallSentiment | null;
  /**
   * AMD verdict, or null when detection was not requested. Carried into the
   * list (not just the detail page) so a row a voicemail picked up does not
   * read as a call a person answered: whether the assistant reached a human
   * is the first thing an owner scanning this list wants to know, and until
   * this was here they had to open each row to find out.
   */
  answeringMachineResult: VoiceAnsweringMachineResult | null;
  /** True when the assistant actually spoke its message into the voicemail. */
  voicemailLeft: boolean;
};

const CALL_SORT_OPTIONS: SortOption[] = [
  { key: "startedAt", label: "Date" },
  { key: "label", label: "Name" },
  { key: "direction", label: "Direction" },
  { key: "status", label: "Status" }
];

export function CallsList({
  rows,
  businessId,
  initialCursor = null
}: {
  rows: CallListRow[];
  businessId: string;
  initialCursor?: string | null;
}) {
  const [sort, setSort] = usePersistentSort(
    "dashboard.calls.sort",
    { field: "startedAt", dir: "desc" },
    CALL_SORT_OPTIONS.map((o) => o.key)
  );
  const [query, setQuery] = useState("");
  const page = useInfinitePage<CallListRow>({
    initialRows: rows,
    initialCursor,
    serverKey: infinitePageKey({ sortField: "startedAt", sortDir: "desc", query: "" }),
    sortField: sort.field,
    sortDir: sort.dir,
    query,
    idOf: (row) => row.id,
    load: async ({ cursor, sortField, sortDir, query: q }) => {
      const params = new URLSearchParams({
        businessId,
        sort: sortField,
        dir: sortDir
      });
      if (cursor) params.set("cursor", cursor);
      if (q.trim()) params.set("q", q.trim());
      const data = await fetchDashboardData<{ rows: CallListRow[]; nextCursor: string | null }>(
        `/api/dashboard/calls?${params.toString()}`
      );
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
          idPrefix="calls-search"
        />
        <SortControl
          options={CALL_SORT_OPTIONS}
          field={sort.field}
          dir={sort.dir}
          onChange={setSort}
          idPrefix="calls-sort"
        />
      </div>
      <Card padding="sm">
        {sorted.length === 0 ? (
          <div className="py-6 text-center text-sm text-parchment/50">
            No calls match “{query}”.
          </div>
        ) : (
          // Same bounded scroll window as the Emails page inbox list: the
          // page stops growing with the call count and the list scrolls in
          // place. Newest-first, so no bottom anchoring.
          <ConversationScroll maxHeightClass="max-h-[70vh]" className="pr-1">
          <ul className="divide-y divide-parchment/10">
            {sorted.map((row) => (
              <li key={row.id}>
                <Link
                  // Link by transcript row UUID rather than the Telnyx
                  // call_control_id (which starts with `v3:`, the `:` is a URL
                  // sub-delim some edges pre-decode, 404ing on rows that exist).
                  href={`/dashboard/calls/${row.id}`}
                  className="flex items-center justify-between gap-4 px-3 py-3 rounded-lg hover:bg-parchment/5 transition-colors"
                >
                  <div className="min-w-0">
                    {/* flex-wrap (as in CustomersList): the name is the only
                        shrinkable item, so without wrapping it absorbed all the
                        squeeze on phones, "Brian" rendered as "Bri…" while the
                        E.164 and badges kept full width. */}
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <CallDirectionBadge direction={row.direction} />
                      <span
                        className="text-sm font-semibold text-parchment truncate"
                        title={row.label}
                      >
                        {row.label}
                      </span>
                      {row.badgeKind && (
                        <span className="shrink-0 text-[10px] uppercase tracking-wide text-parchment/40">
                          {row.badgeKind}
                        </span>
                      )}
                      {row.e164 && row.label !== row.e164 && (
                        <span className="shrink-0 text-[10px] text-parchment/40 font-mono">
                          {row.e164}
                        </span>
                      )}
                      {row.callKind === "forwarded" && <ForwardedBadge />}
                      <StatusBadge status={row.status} />
                      {/* Renders only for a machine answer, so an ordinary
                          row keeps the badges it has today. */}
                      <AnsweringMachineBadge
                        result={row.answeringMachineResult}
                        voicemailLeft={row.voicemailLeft}
                      />
                    </div>
                    <p className="text-xs text-parchment/50 mt-0.5">
                      <LocalDateTime iso={row.startedAt} /> ·{" "}
                      {/* A missed forwarded call never ended normally, its
                          ended_at is NULL, which formatDuration would read as
                          a live call. */}
                      {row.status === "missed"
                        ? "no answer"
                        : formatDuration(row.startedAt, row.endedAt)}
                      {row.callKind === "forwarded" && row.forwardedTo && (
                        <span className="font-mono"> · to {row.forwardedTo}</span>
                      )}
                      {row.sentiment && (
                        <>
                          {" "}
                          <SentimentBadge sentiment={row.sentiment} />
                        </>
                      )}
                    </p>
                    {row.summary && (
                      <p className="text-xs text-parchment/60 mt-1 line-clamp-2">
                        {row.summary}
                      </p>
                    )}
                  </div>
                  <span className="text-parchment/40 text-sm shrink-0">View →</span>
                </Link>
                <div className="px-3 pb-2 -mt-1 text-right">
                  <DeleteItemButton
                    url={`/api/dashboard/calls/${row.id}?businessId=${encodeURIComponent(businessId)}`}
                    confirmMessage="Delete this call and its transcript from your history?"
                    compact
                  />
                </div>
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
