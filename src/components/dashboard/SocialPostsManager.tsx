"use client";

/**
 * Instagram posts manager (Dashboard → Marketing).
 *
 * Compose a post (caption + an image, uploaded from the device, or a
 * public image URL for the link-minded), publish it now, schedule it, or
 * leave it as a draft; the per-minute sweep publishes through the
 * Instagram Graph API. The schedule field and a scheduled row's reschedule
 * picker both read their digits in the business timezone. Reschedule uses
 * the same PATCH cancel uses, with publishAt instead of action cancel.
 * Renders a connect prompt when the business
 * has no linked Instagram professional account; publishing rides the same
 * Meta connection as Lead Ads and DMs.
 *
 * businessId is the business the Marketing page resolved, including an
 * admin session in view-as. The PATCH route already accepts that admin,
 * and this control sends the same cookie session that cancel and delete use.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import {
  formatZonedDateTime,
  instantToZonedDatetimeLocal,
  zonedDatetimeLocalToIso
} from "@/lib/social/zoned-input";

/** Sentences the existing PATCH route already returns. Mapped here so the inline error can be translated. */
const PAST_TIME_MESSAGE = "The publish time is in the past";
const ALREADY_PUBLISHING_MESSAGE = "This post just started publishing and can't be edited.";

export type SocialPostItem = {
  id: string;
  caption: string;
  media_url: string;
  status: "draft" | "scheduled" | "publishing" | "published" | "failed" | "cancelled";
  publish_at: string | null;
  published_at: string | null;
  ig_media_id: string | null;
  ig_permalink: string | null;
  /** Set once the sweep saw Meta report this media as gone (owner deleted it). */
  removed_at: string | null;
  error_detail: string | null;
  created_at: string;
  /** Absent on older payloads. Instagram is the default network. */
  platform?: "instagram" | "facebook";
  /** The picked Page connection (PR 6). Absent = no pick, first live connection. */
  meta_connection_id?: string | null;
};

/** One publishable Page for the Post to picker: an active connection with a linked IG account. */
export type SocialPostConnectionOption = {
  id: string;
  pageId: string;
  pageName: string | null;
  /** Owner-facing label, shown instead of the Page name when set. */
  label: string | null;
  instagramUsername: string | null;
};

const inputClass =
  "w-full rounded-md border border-parchment/15 bg-deep-ink/40 px-3 py-2 text-sm text-parchment placeholder:text-parchment/30 focus:border-signal-teal focus:outline-none";
const labelClass = "block text-xs font-medium text-parchment/60 mb-1";

const STATUS_BADGES: Record<SocialPostItem["status"], { text: string; tone: string }> = {
  draft: { text: "Draft", tone: "text-parchment/60 border-parchment/20" },
  scheduled: { text: "Scheduled", tone: "text-signal-teal border-signal-teal/40" },
  publishing: { text: "Publishing…", tone: "text-amber-300 border-amber-300/40" },
  published: { text: "Published", tone: "text-claw-green border-claw-green/40" },
  failed: { text: "Failed", tone: "text-spark-orange border-spark-orange/40" },
  cancelled: { text: "Cancelled", tone: "text-parchment/40 border-parchment/15" }
};

/**
 * A post deleted on Instagram outranks its own status badge: it published,
 * but it is not there any more, and "Published" beside a dead link is the
 * thing owners kept reporting as a bug.
 */
const REMOVED_BADGE = {
  text: "Deleted on Instagram",
  tone: "text-parchment/50 border-parchment/20"
};

type Props = {
  businessId: string;
  /** Linked IG professional account (null = publishing unavailable). */
  instagramUsername: string | null;
  igConnected: boolean;
  /** False on Starter: hide the composer; keep the list so Cancel still works. */
  marketingAllowed?: boolean;
  /** IANA zone for scheduled times. UTC when the business has none saved. */
  timeZone: string;
  /** Publishable Pages for the Post to picker. Empty = no picker. */
  connections?: SocialPostConnectionOption[];
};

export function SocialPostsManager({
  businessId,
  instagramUsername,
  igConnected,
  marketingAllowed = true,
  timeZone,
  connections = []
}: Props) {
  const router = useRouter();
  const t = useTranslations("dashboard.socialPosts");
  const locale = useLocale();
  const [posts, setPosts] = useState<SocialPostItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [rescheduleFor, setRescheduleFor] = useState<string | null>(null);
  const [rescheduleValue, setRescheduleValue] = useState("");
  const [rescheduleError, setRescheduleError] = useState<string | null>(null);
  const [rescheduleSaving, setRescheduleSaving] = useState(false);
  const rescheduleInputRef = useRef<HTMLInputElement | null>(null);

  // Composer. The image is an uploaded ref (preferred) or a pasted URL;
  // whichever the owner set last wins, and each clears the other.
  const [caption, setCaption] = useState("");
  const [mediaUrl, setMediaUrl] = useState("");
  const [uploadedName, setUploadedName] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [showUrlInput, setShowUrlInput] = useState(false);
  const [publishAt, setPublishAt] = useState("");
  const [saving, setSaving] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Post to picker (PR 6): only Pages with a linked IG account can publish
  // these posts. No explicit pick yet means the first live connection.
  const postableConnections = connections.filter(
    (connection) => connection.instagramUsername
  );
  const [postTo, setPostTo] = useState<string | null>(null);
  const effectivePostTo = postTo ?? postableConnections[0]?.id ?? null;
  const connectionNameById = new Map(
    connections.map((connection) => [
      connection.id,
      connection.label ?? connection.pageName ?? connection.pageId
    ])
  );

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/dashboard/social-posts?businessId=${encodeURIComponent(businessId)}`,
        { cache: "no-store" }
      );
      const json = (await res.json()) as { ok: boolean; data?: { posts?: SocialPostItem[] } };
      if (json.ok && json.data?.posts) setPosts(json.data.posts);
    } catch {
      /* keep the last list */
    } finally {
      setLoading(false);
    }
  }, [businessId]);

  /**
   * Post-mutation refresh: this card's list AND the server components,
   * the unified content calendar's Instagram rows are server-rendered
   * (`calendarExtras`), so without router.refresh() a newly scheduled or
   * cancelled post would leave the calendar stale until a full reload.
   */
  const refreshEverywhere = useCallback(async () => {
    await refresh();
    router.refresh();
  }, [refresh, router]);

  // Always load: drafts/scheduled posts outlive a disconnected IG account,
  // and the owner must still be able to cancel or delete them here.
  useEffect(() => {
    void (async () => {
      await refresh();
    })();
  }, [refresh]);

  useEffect(() => {
    if (!rescheduleFor) return;
    rescheduleInputRef.current?.focus();
  }, [rescheduleFor]);

  async function uploadImage(file: File) {
    setError(null);
    setUploading(true);
    try {
      const form = new FormData();
      form.set("businessId", businessId);
      form.set("file", file);
      const res = await fetch("/api/dashboard/images", { method: "POST", body: form });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { imageUrl?: string };
        error?: { message?: string };
      };
      if (!json.ok || !json.data?.imageUrl) {
        setError(json.error?.message ?? "Could not upload the image. Try again.");
        return;
      }
      setMediaUrl(json.data.imageUrl);
      setUploadedName(file.name);
      setShowUrlInput(false);
    } catch {
      setError("Could not upload the image. Try again.");
    } finally {
      setUploading(false);
      // Same-file re-selection must re-fire onChange.
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  async function create(mode: "schedule" | "now" | "draft") {
    if (!mediaUrl.trim()) {
      setError("Add an image: Instagram posts need one.");
      return;
    }
    let scheduledFor: string | null = null;
    if (mode === "schedule") {
      if (!publishAt) {
        setError('Pick a publish time, or use "Publish now" or save a draft.');
        return;
      }
      scheduledFor = zonedDatetimeLocalToIso(publishAt, timeZone);
      if (!scheduledFor) {
        setError(t("pickTime"));
        return;
      }
      if (Date.parse(scheduledFor) < Date.now() - 60_000) {
        setError('That time is in the past. Pick a future time, or use "Publish now".');
        return;
      }
    }
    setError(null);
    setSaving(true);
    try {
      const res = await fetch("/api/dashboard/social-posts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          businessId,
          mediaUrl: mediaUrl.trim(),
          ...(caption.trim() ? { caption: caption.trim() } : {}),
          ...(scheduledFor ? { publishAt: scheduledFor } : {}),
          ...(mode === "now" ? { publishNow: true } : {}),
          ...(effectivePostTo ? { connectionId: effectivePostTo } : {})
        })
      });
      const json = (await res.json()) as { ok: boolean; error?: { message?: string } };
      if (!json.ok) {
        setError(json.error?.message ?? "Could not save the post");
        return;
      }
      setCaption("");
      setMediaUrl("");
      setUploadedName(null);
      setPublishAt("");
      await refreshEverywhere();
    } catch {
      setError("Could not save the post. Try again.");
    } finally {
      setSaving(false);
    }
  }

  async function cancel(postId: string) {
    try {
      const res = await fetch(`/api/dashboard/social-posts/${postId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId, action: "cancel" })
      });
      const json = (await res.json()) as { ok: boolean; error?: { message?: string } };
      if (!json.ok) {
        setError(json.error?.message ?? "Could not cancel");
      } else {
        setError(null);
      }
      await refreshEverywhere();
    } catch {
      setError("Could not cancel. Try again.");
    }
  }

  function openReschedule(post: SocialPostItem) {
    if (rescheduleFor === post.id) {
      setRescheduleFor(null);
      setRescheduleError(null);
      return;
    }
    setRescheduleError(null);
    setRescheduleFor(post.id);
    const seed = post.publish_at
      ? instantToZonedDatetimeLocal(post.publish_at, timeZone)
      : instantToZonedDatetimeLocal(new Date().toISOString(), timeZone);
    setRescheduleValue(seed);
  }

  function rescheduleMessage(message: string | undefined): string {
    if (message === PAST_TIME_MESSAGE) return t("pastTime");
    if (message === ALREADY_PUBLISHING_MESSAGE) return t("alreadyPublishing");
    if (message) return message;
    return t("saveFailed");
  }

  async function reschedule(postId: string) {
    const publishAt = zonedDatetimeLocalToIso(rescheduleValue, timeZone);
    if (!publishAt) {
      setRescheduleError(t("pickTime"));
      return;
    }
    setRescheduleError(null);
    setRescheduleSaving(true);
    try {
      const res = await fetch(`/api/dashboard/social-posts/${postId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId, publishAt })
      });
      const json = (await res.json()) as { ok: boolean; error?: { message?: string } };
      if (!json.ok) {
        setRescheduleError(rescheduleMessage(json.error?.message));
        return;
      }
      setRescheduleFor(null);
      setRescheduleError(null);
      await refreshEverywhere();
    } catch {
      setRescheduleError(t("saveFailed"));
    } finally {
      setRescheduleSaving(false);
    }
  }

  async function remove(postId: string) {
    if (!window.confirm("Delete this post?")) return;
    try {
      const res = await fetch(
        `/api/dashboard/social-posts/${postId}?businessId=${encodeURIComponent(businessId)}`,
        { method: "DELETE" }
      );
      const json = (await res.json()) as { ok: boolean; error?: { message?: string } };
      if (!json.ok) {
        setError(json.error?.message ?? "Could not delete");
      } else {
        setError(null);
      }
      await refreshEverywhere();
    } catch {
      setError("Could not delete. Try again.");
    }
  }

  const postsList = (
    <div className={marketingAllowed ? "mt-5" : undefined}>
      {loading ? (
        <p className="text-sm text-parchment/40">Loading…</p>
      ) : posts.length === 0 ? (
        marketingAllowed ? (
          igConnected ? (
            <p className="text-sm text-parchment/40">No posts yet. Compose one above.</p>
          ) : null
        ) : (
          <p className="text-sm text-parchment/40">No posts yet.</p>
        )
      ) : (
        <ul className="divide-y divide-parchment/10">
          {posts.map((p) => {
            const badge = p.removed_at ? REMOVED_BADGE : STATUS_BADGES[p.status];
            return (
              <li key={p.id} className="py-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  {p.ig_permalink ? (
                    <a
                      href={p.ig_permalink}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="max-w-[18rem] truncate text-sm text-signal-teal hover:underline"
                      title="View the post on Instagram"
                    >
                      {p.caption.trim() || p.media_url}
                    </a>
                  ) : (
                    <span className="max-w-[18rem] truncate text-sm text-parchment/90">
                      {p.caption.trim() || p.media_url}
                    </span>
                  )}
                  <span className="rounded border border-parchment/20 px-1.5 py-0.5 text-[11px] text-parchment/70">
                    {p.platform === "facebook" ? "Facebook" : "Instagram"}
                  </span>
                  {p.meta_connection_id &&
                  connectionNameById.get(p.meta_connection_id) ? (
                    <span className="rounded border border-parchment/20 px-1.5 py-0.5 text-[11px] text-parchment/70">
                      {connectionNameById.get(p.meta_connection_id)}
                    </span>
                  ) : null}
                  <span className={`rounded border px-1.5 py-0.5 text-[11px] ${badge.tone}`}>
                    {badge.text}
                  </span>
                  {p.publish_at && (
                    <span className="text-[11px] text-parchment/40">
                      {formatZonedDateTime(p.publish_at, timeZone, locale)}
                    </span>
                  )}
                  <span className="ml-auto flex gap-2">
                    {p.status === "scheduled" && (
                      <button
                        type="button"
                        aria-expanded={rescheduleFor === p.id}
                        aria-controls={rescheduleFor === p.id ? `reschedule-${p.id}` : undefined}
                        aria-label={t("rescheduleAria", {
                          label: p.caption.trim() || t("untitled")
                        })}
                        onClick={() => openReschedule(p)}
                        className="text-[11px] text-parchment/50 hover:text-parchment"
                      >
                        {t("reschedule")}
                      </button>
                    )}
                    {(p.status === "draft" || p.status === "scheduled") && (
                      <button
                        type="button"
                        onClick={() => void cancel(p.id)}
                        className="text-[11px] text-parchment/50 hover:text-parchment"
                      >
                        Cancel
                      </button>
                    )}
                    {p.status !== "publishing" && (
                      <button
                        type="button"
                        onClick={() => void remove(p.id)}
                        className="text-[11px] text-spark-orange/80 hover:text-spark-orange"
                      >
                        Delete
                      </button>
                    )}
                  </span>
                </div>
                {p.status === "scheduled" && rescheduleFor === p.id ? (
                  <form
                    id={`reschedule-${p.id}`}
                    className="mt-2 flex flex-wrap items-end gap-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void reschedule(p.id);
                    }}
                  >
                    <div className="min-w-[16rem] flex-1">
                      <label className={labelClass} htmlFor={`reschedule-time-${p.id}`}>
                        {t("publishAt", { timezone: timeZone })}
                      </label>
                      <input
                        id={`reschedule-time-${p.id}`}
                        ref={rescheduleInputRef}
                        type="datetime-local"
                        className={inputClass}
                        value={rescheduleValue}
                        disabled={rescheduleSaving}
                        aria-invalid={rescheduleError ? true : undefined}
                        aria-describedby={
                          rescheduleError ? `reschedule-error-${p.id}` : undefined
                        }
                        onChange={(event) => setRescheduleValue(event.target.value)}
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={rescheduleSaving}
                      className="text-[11px] text-signal-teal hover:underline disabled:opacity-50"
                    >
                      {t("save")}
                    </button>
                    <button
                      type="button"
                      className="text-[11px] text-parchment/50 hover:text-parchment"
                      onClick={() => {
                        setRescheduleFor(null);
                        setRescheduleError(null);
                      }}
                    >
                      {t("close")}
                    </button>
                    {rescheduleError ? (
                      <p
                        id={`reschedule-error-${p.id}`}
                        className="w-full text-[11px] text-spark-orange"
                        role="alert"
                      >
                        {rescheduleError}
                      </p>
                    ) : null}
                  </form>
                ) : null}
                {p.status === "failed" && p.error_detail ? (
                  <p className="mt-1 text-[11px] text-spark-orange/90">{p.error_detail}</p>
                ) : null}
                {p.removed_at ? (
                  <p className="mt-1 text-[11px] text-parchment/40">
                    No longer on Instagram. Someone deleted it there on{" "}
                    {new Date(p.removed_at).toLocaleDateString()}.
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );

  if (!marketingAllowed) {
    return (
      <div className="space-y-4">
        <Card className="p-5 space-y-3">
          <h2 className="text-base font-semibold text-parchment">Instagram posts</h2>
          <p className="text-sm text-parchment/60">
            Instagram publishing is available on Standard and Enterprise. Upgrade to
            schedule posts from your Marketing calendar. Existing drafts and scheduled
            posts stay below so you can cancel them.
          </p>
          <a
            href="/pricing"
            className="inline-block rounded-lg bg-claw-green text-deep-ink px-5 py-2.5 font-semibold text-sm hover:bg-claw-green/90 transition-colors"
          >
            See plans
          </a>
        </Card>
        <Card>
          <h2 className="text-sm font-semibold text-parchment mb-3">Posts</h2>
          {postsList}
          {error ? (
            <p className="mt-2 text-xs text-spark-orange" role="alert">
              {error}
            </p>
          ) : null}
        </Card>
      </div>
    );
  }

  return (
    <Card>
      <h2 className="text-sm font-semibold text-parchment">
        Instagram posts{igConnected && instagramUsername ? `: @${instagramUsername}` : ""}
      </h2>
      {igConnected ? (
        <div className="mt-3 space-y-3">
          {postableConnections.length > 0 ? (
            <div>
              <label className={labelClass} htmlFor="social-post-to">
                Post to
              </label>
              <select
                id="social-post-to"
                className={inputClass}
                value={effectivePostTo ?? ""}
                onChange={(event) => setPostTo(event.target.value || null)}
              >
                {postableConnections.map((connection) => (
                  <option key={connection.id} value={connection.id}>
                    {connection.label ?? connection.pageName ?? connection.pageId}
                    {connection.instagramUsername
                      ? ` (@${connection.instagramUsername})`
                      : ""}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          <div>
            <label className={labelClass}>Post image (JPEG, PNG, or WebP)</label>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void uploadImage(file);
              }}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                loading={uploading}
                onClick={() => fileInputRef.current?.click()}
              >
                {uploadedName ? "Change image" : "Upload an image"}
              </Button>
              {uploadedName ? (
                <span className="max-w-[14rem] truncate text-xs text-claw-green">
                  ✓ {uploadedName}
                </span>
              ) : (
                <button
                  type="button"
                  className="text-xs text-parchment/50 underline hover:text-parchment"
                  onClick={() => setShowUrlInput((v) => !v)}
                >
                  or paste an image link
                </button>
              )}
            </div>
            {showUrlInput && !uploadedName && (
              <input
                className={`${inputClass} mt-2`}
                value={mediaUrl}
                onChange={(e) => setMediaUrl(e.target.value)}
                placeholder="https://…/photo.jpg (must be publicly reachable)"
                maxLength={2000}
              />
            )}
          </div>
          <div>
            <label className={labelClass}>Caption</label>
            <textarea
              className={`${inputClass} min-h-24`}
              value={caption}
              onChange={(e) => setCaption(e.target.value)}
              placeholder="Spring special: book this week and save 20%! #smallbusiness"
              maxLength={2200}
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className={labelClass} htmlFor="social-publish-at">
                Publish at ({timeZone}; leave empty to publish now)
              </label>
              <input
                id="social-publish-at"
                type="datetime-local"
                className={inputClass}
                value={publishAt}
                onChange={(e) => setPublishAt(e.target.value)}
              />
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {publishAt ? (
              <Button
                type="button"
                variant="primary"
                size="sm"
                loading={saving}
                onClick={() => void create("schedule")}
              >
                Schedule post
              </Button>
            ) : (
              <Button
                type="button"
                variant="primary"
                size="sm"
                loading={saving}
                onClick={() => void create("now")}
              >
                Publish now
              </Button>
            )}
            <Button
              type="button"
              variant="secondary"
              size="sm"
              loading={saving}
              onClick={() => void create("draft")}
            >
              Save as draft
            </Button>
          </div>
          <p className="text-[11px] text-parchment/40">
            &ldquo;Publish now&rdquo; posts within about a minute. Scheduled posts publish at
            their set time.
          </p>
        </div>
      ) : (
        // No composer without a linked IG account, but existing drafts and
        // scheduled posts stay listed below so they can be cancelled/deleted
        // (nothing will publish while disconnected; the sweep fails them
        // with reconnect guidance).
        <div className="mt-2">
          <p className="text-sm text-parchment/60">
            Schedule Instagram posts right from your marketing calendar. Connect your
            Facebook Page (with its linked Instagram professional account) to enable
            publishing.
          </p>
          <Link
            href="/dashboard/integrations/meta"
            className="mt-2 inline-block text-sm text-signal-teal hover:underline"
          >
            Connect on the Integrations page →
          </Link>
        </div>
      )}
      {error && (
        <p className="mt-2 text-xs text-spark-orange" role="alert">
          {error}
        </p>
      )}

      {postsList}
    </Card>
  );
}
