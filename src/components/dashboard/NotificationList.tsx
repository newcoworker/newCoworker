"use client";

import { useEffect, useRef, useState } from "react";
import { InfiniteScrollFooter } from "@/components/dashboard/InfiniteScrollFooter";
import { fetchDashboardData } from "@/components/dashboard/useInfinitePage";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { ConversationScroll } from "@/components/dashboard/ConversationScroll";
import type { NotificationRow } from "@/lib/db/notifications";
import {
  notificationDetailFields,
  notificationEventLinks,
  notificationLink
} from "@/lib/notifications/display";

type Props = {
  businessId: string;
  initial: NotificationRow[];
  initialCursor?: string | null;
  /**
   * Deep-link target from the activity feeds: the coworker_logs id the
   * alert was dispatched from (every dispatched notification carries it as
   * `payload.logId`). The first matching row auto-expands and scrolls into
   * view; no match renders normally.
   */
  highlightLogId?: string;
};

function statusVariant(status: NotificationRow["status"]): React.ComponentProps<typeof Badge>["variant"] {
  if (status === "sent") return "success";
  if (status === "failed") return "error";
  if (status === "skipped") return "neutral";
  return "pending";
}

function describeKind(row: NotificationRow): string {
  switch (row.kind) {
    case "urgent_alert":
      return "Urgent alert";
    case "voice_capture":
      return "Voice capture";
    case "link_click":
      return "Link click";
    case "digest":
      return row.payload?.window === "weekly" ? "Weekly digest" : "Daily digest";
    default:
      return row.kind ?? "Notification";
  }
}

function describeReason(payload: Record<string, unknown>): string | null {
  const raw = payload?.reason;
  if (typeof raw !== "string" || raw.length === 0) return null;
  const categoryMatch = /^category_(.+)_disabled$/.exec(raw);
  if (categoryMatch) return `Skipped: the ${categoryMatch[1]} alerts category is off`;
  /**
   * Several producers append a diagnostic detail as `<reason>:<detail>`
   * (`push_all_expired:2 expired`, `push_send_failed:http_500`). Switching on
   * the raw string meant those never matched their own case and always fell
   * through to the default arm, so the owner-actionable copy was written but
   * could never be shown. Match on the token, keep the detail for the
   * fallback.
   */
  const reason = raw.split(":")[0];
  switch (reason) {
    case "unsubscribed":
      return "Skipped: you've unsubscribed from all alerts";
    case "no_email":
      return "Skipped: no email on file";
    case "no_phone":
      return "Skipped: no phone on file";
    case "email_urgent_disabled":
      return "Skipped: urgent email disabled";
    case "sms_urgent_disabled":
      return "Skipped: urgent SMS disabled";
    case "whatsapp_urgent_disabled":
      return "Skipped: urgent WhatsApp disabled";
    case "whatsapp_preferred":
      return "Skipped: sent on WhatsApp instead (your WhatsApp-instead-of-SMS preference)";
    case "whatsapp_bridge_unconfigured":
      return "Skipped: WhatsApp service not configured";
    case "push_urgent_disabled":
      return "Skipped: push alerts disabled";
    case "push_all_expired":
      return "Skipped: no device is subscribed anymore (turn push back on from this page)";
    case "push_tier_blocked":
      return "Skipped: push alerts need a Standard or Enterprise plan";
    case "push_vapid_unconfigured":
    case "push_bridge_unconfigured":
      return "Skipped: push service not configured";
    case "recent_team_notify":
      return "Skipped: the team was notified about this contact moments earlier";
    case "email_digest_disabled":
      return "Skipped: daily digest disabled";
    case "email_digest_weekly_disabled":
      return "Skipped: weekly digest disabled";
    case "dashboard_alerts_disabled":
      return "Skipped: dashboard alerts disabled";
    case "no_activity":
      return "Skipped: no activity in this digest window";
    case "resend_unconfigured":
      return "Skipped: email service not configured";
    case "telnyx_unconfigured":
      return "Skipped: SMS service not configured";
    case "connection_inactive":
      return "Skipped: the WhatsApp connection is inactive; reconnect it under Integrations";
    default:
      // `raw`, not the token: an unrecognised reason is exactly the case where
      // its detail is the useful half.
      return `Skipped: ${raw}`;
  }
}

export function NotificationList({
  businessId,
  initial,
  highlightLogId,
  initialCursor = null
}: Props) {
  const tDnc = useTranslations("dashboard.doNotContact");
  const [items, setItems] = useState<NotificationRow[]>(initial);
  const [cursor, setCursor] = useState<string | null>(initialCursor);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A ?logId= deep link opens directly on the matching alert. One dispatch
  // writes a row PER CHANNEL (dashboard/email/sms/whatsapp) sharing the same
  // logId, prefer the dashboard row (the alert itself) over transport
  // delivery records.
  const matches = highlightLogId
    ? initial.filter(
        (n) => String((n.payload as Record<string, unknown>)?.logId ?? "") === highlightLogId
      )
    : [];
  const highlightedId =
    matches.find((n) => n.delivery_channel === "dashboard")?.id ?? matches[0]?.id ?? null;
  const [expandedId, setExpandedId] = useState<string | null>(highlightedId);
  const [undoingId, setUndoingId] = useState<string | null>(null);
  const highlightRef = useRef<HTMLLIElement | null>(null);

  useEffect(() => {
    if (!highlightedId) return;
    highlightRef.current?.scrollIntoView({ block: "center" });
    // Deep-linked viewing counts as reading, same as a manual expand.
    const target = initial.find((n) => n.id === highlightedId);
    if (target && !target.read_at) void markOne(highlightedId);
    // Mount-only: the deep link targets the initially loaded list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const unreadCount = items.filter((it) => !it.read_at).length;

  async function loadMore() {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const params = new URLSearchParams({
        businessId,
        resource: "notifications",
        cursor
      });
      const data = await fetchDashboardData<{
        rows: NotificationRow[];
        nextCursor: string | null;
      }>(`/api/dashboard/lists?${params.toString()}`);
      setItems((prev) => {
        const seen = new Set(prev.map((row) => row.id));
        const fresh = data.rows.filter((row) => !seen.has(row.id));
        if (fresh.length === 0) {
          setCursor(null);
          return prev;
        }
        return [...prev, ...fresh];
      });
      setCursor(data.rows.length === 0 ? null : data.nextCursor);
    } catch {
      setMoreError("load");
    } finally {
      setLoadingMore(false);
    }
  }

  async function markAll() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "mark_all_read", businessId })
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        setError(json.error?.message ?? "Failed to mark all read");
        return;
      }
      const now = new Date().toISOString();
      setItems((prev) => prev.map((it) => (it.read_at ? it : { ...it, read_at: now })));
    } catch {
      setError("Network error");
    } finally {
      setBusy(false);
    }
  }

  async function markOne(id: string) {
    setError(null);
    try {
      const res = await fetch("/api/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "mark_read", businessId, id })
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        setError(json.error?.message ?? "Failed to mark read");
        return;
      }
      const now = new Date().toISOString();
      setItems((prev) => prev.map((it) => (it.id === id ? { ...it, read_at: now } : it)));
    } catch {
      setError("Network error");
    }
  }

  async function deleteOne(id: string) {
    if (!window.confirm("Delete this notification?")) return;
    setError(null);
    try {
      const res = await fetch(
        `/api/notifications?businessId=${encodeURIComponent(businessId)}&id=${encodeURIComponent(id)}`,
        { method: "DELETE" }
      );
      const json = await res.json();
      if (!res.ok || !json.ok) {
        setError(json.error?.message ?? "Failed to delete");
        return;
      }
      setExpandedId((prev) => (prev === id ? null : prev));
      setItems((prev) => prev.filter((it) => it.id !== id));
    } catch {
      setError("Network error");
    }
  }

  async function undoDoNotContact(id: string, phone: string) {
    setUndoingId(id);
    setError(null);
    try {
      const res = await fetch(
        `/api/dashboard/customers/${encodeURIComponent(phone)}/do-not-contact?businessId=${encodeURIComponent(businessId)}`,
        { method: "POST" }
      );
      if (!res.ok) setError(tDnc("undoFailed"));
    } catch {
      setError(tDnc("undoFailed"));
    } finally {
      setUndoingId(null);
    }
  }

  if (items.length === 0) {
    return <p className="text-sm text-parchment/40">No notifications yet.</p>;
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-xs text-parchment/45">
          {unreadCount > 0 ? `${unreadCount} unread` : "All caught up"}
        </p>
        {unreadCount > 0 && (
          <Button type="button" variant="secondary" onClick={markAll} loading={busy}>
            Mark all read
          </Button>
        )}
      </div>
      {/* Same bounded scroll window as the Emails page inbox list: the card
          stops growing with the notification count and the list scrolls in
          place. Newest-first, so no bottom anchoring. The unread header and
          the error line stay outside so they're always visible. */}
      <ConversationScroll maxHeightClass="max-h-[70vh]" className="pr-1">
      <ul className="divide-y divide-parchment/10">
        {items.map((n) => {
          const reason = describeReason((n.payload as Record<string, unknown>) ?? {});
          const isUnread = !n.read_at;
          const isExpanded = expandedId === n.id;
          const link = notificationLink(n);
          const detailFields = notificationDetailFields(n);
          const eventLinks = notificationEventLinks(n);
          const dncPhone =
            n.kind === "do_not_contact" && typeof n.payload?.contact_e164 === "string"
              ? n.payload.contact_e164
              : null;
          return (
            <li
              key={n.id}
              ref={n.id === highlightedId ? highlightRef : undefined}
              className={[
                "py-3 transition-colors",
                isUnread ? "" : "opacity-60",
                // The ?logId= deep link scrolls this row to the center of the
                // bounded list, which can leave the neighbors half-clipped;
                // tint the target so a stray wrapped line from the row above
                // is never read as the linked alert.
                n.id === highlightedId
                  ? "rounded-lg bg-signal-teal/5 ring-1 ring-inset ring-signal-teal/25"
                  : ""
              ].join(" ")}
            >
              {/* The row is a stretched background button with the headline
                  link riding on top: an <a> cannot legally nest inside a
                  <button>. Clicking the headline navigates to the source,
                  clicking anywhere else still toggles the detail. */}
              <div className="relative">
                <button
                  type="button"
                  data-testid="notification-row"
                  aria-expanded={isExpanded}
                  aria-label={isExpanded ? "Hide notification detail" : "Show notification detail"}
                  onClick={() => {
                    setExpandedId(isExpanded ? null : n.id);
                    // Viewing the detail counts as reading it.
                    if (!isExpanded && isUnread) void markOne(n.id);
                  }}
                  className="absolute inset-0 h-full w-full cursor-pointer"
                />
                <div className="pointer-events-none relative flex flex-wrap items-center justify-between gap-3 text-left">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <Link
                        href={link.href}
                        data-testid="notification-source-link"
                        title={`${link.label} →`}
                        onClick={() => {
                          // Navigating away counts as reading it, same as
                          // expanding does.
                          if (isUnread) void markOne(n.id);
                        }}
                        className="pointer-events-auto text-sm font-medium text-parchment underline decoration-transparent underline-offset-2 transition-colors hover:text-signal-teal hover:decoration-signal-teal"
                      >
                        {n.summary ?? describeKind(n)}
                      </Link>
                      {isUnread && (
                        <span
                          className="inline-block h-2 w-2 rounded-full bg-signal-teal"
                          aria-label="unread"
                        />
                      )}
                    </div>
                    <p className="text-xs text-parchment/45 mt-1">
                      {describeKind(n)} • {n.delivery_channel} •{" "}
                      {new Date(n.created_at).toLocaleString()}
                    </p>
                    {reason && <p className="text-xs text-parchment/35 mt-1 italic">{reason}</p>}
                  </div>
                  <div className="flex items-center gap-2">
                    {dncPhone ? (
                      <button
                        type="button"
                        data-testid="do-not-contact-undo"
                        onClick={(event) => {
                          event.stopPropagation();
                          void undoDoNotContact(n.id, dncPhone);
                        }}
                        disabled={undoingId === n.id}
                        className="pointer-events-auto text-xs font-medium text-signal-teal underline decoration-transparent underline-offset-2 hover:decoration-signal-teal disabled:opacity-50"
                      >
                        {undoingId === n.id ? tDnc("undoing") : tDnc("undo")}
                      </button>
                    ) : null}
                    <Badge variant={statusVariant(n.status)}>{n.status}</Badge>
                    <span className="text-xs text-parchment/40">{isExpanded ? "▾" : "▸"}</span>
                  </div>
                </div>
              </div>
              {isExpanded && (
                <div
                  data-testid="notification-detail"
                  className="mt-3 rounded-lg border border-parchment/10 bg-deep-ink/40 px-4 py-3 space-y-2"
                >
                  {detailFields.length === 0 && eventLinks.length === 0 && (
                    <p className="text-xs text-parchment/40">No additional detail recorded.</p>
                  )}
                  {detailFields.map((f) => (
                    <p key={f.label} className="text-xs text-parchment/70">
                      <span className="font-medium text-parchment/50">{f.label}: </span>
                      {f.value}
                    </p>
                  ))}
                  {eventLinks.length > 0 && (
                    <div data-testid="notification-events" className="pt-1">
                      <p className="text-xs font-medium text-parchment/50">Events</p>
                      <ul className="mt-1 space-y-1">
                        {eventLinks.map((ev, i) => (
                          <li key={`${ev.href}-${i}`} className="text-xs">
                            <Link
                              href={ev.href}
                              className="text-signal-teal hover:underline"
                            >
                              {ev.label}
                            </Link>
                            {ev.at && (
                              <span className="ml-2 text-parchment/35">
                                {new Date(ev.at).toLocaleString()}
                              </span>
                            )}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  <Link
                    href={link.href}
                    onClick={() => {
                      if (isUnread) void markOne(n.id);
                    }}
                    className="inline-block text-xs font-medium text-signal-teal hover:underline"
                  >
                    {link.label} →
                  </Link>
                  <div className="pt-1">
                    <button
                      type="button"
                      data-testid="notification-delete"
                      onClick={() => void deleteOne(n.id)}
                      className="text-xs font-medium text-spark-orange/80 hover:text-spark-orange cursor-pointer"
                    >
                      Delete
                    </button>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <InfiniteScrollFooter
        hasMore={cursor !== null}
        loading={loadingMore}
        error={moreError}
        onLoadMore={() => void loadMore()}
      />
      </ConversationScroll>
      {error && <p className="text-xs text-spark-orange">{error}</p>}
    </div>
  );
}
