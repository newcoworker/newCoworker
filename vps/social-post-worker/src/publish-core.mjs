// Pure publish state machine for the per-tenant VPS social-post worker.
//
// Port of the decision logic in src/lib/social/publish.ts and
// src/lib/social/db.ts, with all I/O stripped out. Every function here is a
// pure function of its inputs, which is what makes the no-duplicate
// guarantee testable: the same fixtures through this module and through
// the central engine must produce the same decisions.
//
// The three invariants this module guards:
//   1. A container publishes at most once (Meta-side truth).
//   2. The container id is persisted BEFORE any publish call.
//   3. Every outcome stamp is guarded on the row still being `publishing`.
// Break any one of the three and duplicates become possible; the tests in
// publish-core.test.mjs pin all three decision points.

import {
  isAmbiguousGraphError,
  isMetaPermissionDenied,
  isMetaTokenDead,
} from "./meta-graph.mjs";

/** A publish stuck this long is a crashed pass, not a slow Graph call. */
export const SOCIAL_PUBLISH_STALE_MINUTES = 15;

/**
 * In-flight rows younger than this are left alone: the pass that claimed
 * them is still (or was just) working, and its per-post attempt is bounded
 * well under one poll beat.
 */
export const SOCIAL_PUBLISH_RESUME_GRACE_MINUTES = 2;

/** Container readiness polling: Meta downloads `image_url` asynchronously. */
export const CONTAINER_READY_ATTEMPTS = 4;
export const CONTAINER_READY_DELAY_MS = 4000;

/** Signed-URL lifetime for uploaded post images. */
export const UPLOADED_MEDIA_SIGNED_URL_TTL_S = 60 * 60;

/** Due-scan and in-flight batch sizes: one pass stays small. */
export const DUE_BATCH_LIMIT = 20;
export const IN_FLIGHT_BATCH_LIMIT = 20;

/** Deleted-post re-check bounds (see plan doc §1c). */
export const SOCIAL_RECHECK_WINDOW_DAYS = 45;
export const SOCIAL_RECHECK_INTERVAL_HOURS = 6;
export const SOCIAL_RECHECK_BATCH = 15;

/**
 * Mirror of listDueScheduledPosts: scheduled posts whose publish time has
 * passed, for the requested platforms, excluding switched-off businesses,
 * oldest publish_at first, capped at the batch limit.
 *
 * The VPS worker always passes its own business id as the sole entry of
 * `businessIds` (claim scoping by query filter; no RPC migration needed).
 * The central scan passes no business filter.
 *
 * @param {Array} rows social_posts rows (any status)
 * @param {string} nowIso current time, ISO string
 * @param {object} [opts]
 * @param {string[]} [opts.platforms] e.g. ["instagram", "facebook"]
 * @param {Set<string>} [opts.disabledBusinessIds] businesses with the
 *   platform switch off
 * @param {string[]} [opts.businessIds] when set, only these businesses
 * @param {number} [opts.limit]
 */
export function selectDuePosts(rows, nowIso, opts = {}) {
  const platforms = opts.platforms ? new Set(opts.platforms) : null;
  const disabled = opts.disabledBusinessIds ?? new Set();
  const businesses = opts.businessIds ? new Set(opts.businessIds) : null;
  const limit = opts.limit ?? DUE_BATCH_LIMIT;
  const nowMs = Date.parse(nowIso);
  return rows
    .filter((row) => row.status === "scheduled")
    .filter((row) => row.publish_at && Date.parse(row.publish_at) <= nowMs)
    .filter((row) => !platforms || platforms.has(row.platform))
    .filter((row) => !disabled.has(row.business_id))
    .filter((row) => !businesses || businesses.has(row.business_id))
    .sort((a, b) => Date.parse(a.publish_at) - Date.parse(b.publish_at))
    .slice(0, limit);
}

/**
 * Mirror of listPublishingPosts: rows mid-publish, oldest started_at
 * first, capped at the batch limit.
 */
export function selectInFlightPosts(rows, opts = {}) {
  const limit = opts.limit ?? IN_FLIGHT_BATCH_LIMIT;
  const businesses = opts.businessIds ? new Set(opts.businessIds) : null;
  return rows
    .filter((row) => row.status === "publishing")
    .filter((row) => !businesses || businesses.has(row.business_id))
    .sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at))
    .slice(0, limit);
}

/**
 * Mirror of resolveInFlightPost's decision table. The caller (Phase B
 * engine) turns the returned action into the guarded status stamp and,
 * for "publish-now", the media_publish call itself.
 *
 * @param {object} input
 * @param {string} input.startedAt ISO time the row entered `publishing`
 * @param {string} input.now ISO now
 * @param {string} input.containerStatus Meta status_code ("" when unknown)
 * @param {boolean} input.hasContainerId an ig_creation_id is on file
 * @param {boolean} input.hasConnection the Meta connection is reachable
 * @returns {{action: string, detail?: string}} one of:
 *   "wait" (inside grace, or still preparing inside the stale window),
 *   "stamp-published", "publish-now", "stamp-failed", "dead-letter".
 */
export function resolveInFlightDecision(input) {
  const ageMinutes =
    (Date.parse(input.now) - Date.parse(input.startedAt)) / 60_000;
  const stale = ageMinutes >= SOCIAL_PUBLISH_STALE_MINUTES;
  const pastGrace = ageMinutes >= SOCIAL_PUBLISH_RESUME_GRACE_MINUTES;

  if (!pastGrace) return { action: "wait" };

  if (input.hasContainerId && input.hasConnection) {
    switch (input.containerStatus) {
      case "PUBLISHED":
        return { action: "stamp-published" };
      case "FINISHED":
        return { action: "publish-now" };
      case "ERROR":
      case "EXPIRED":
        return {
          action: "stamp-failed",
          detail: `Instagram could not prepare the media (container ${input.containerStatus}), check that the image URL is a public JPEG/PNG, then re-schedule.`,
        };
      default:
        // Still preparing (IN_PROGRESS or ""): wait inside the stale
        // window, dead-letter once it has passed.
        return stale
          ? {
              action: "dead-letter",
              detail:
                "Instagram media container never finished preparing, re-upload the image and re-schedule.",
            }
          : { action: "wait" };
    }
  }

  // No container id, or no reachable connection: nothing verifiable.
  // Inside the stale window another pass may still resolve it; past the
  // window it dead-letters with a duplicate-check warning, because the
  // post may in fact be live and re-scheduling could duplicate it.
  return stale
    ? {
        action: "dead-letter",
        detail:
          "Publish could not be verified with Meta, check the post on Instagram/Facebook before re-scheduling to avoid a duplicate.",
      }
    : { action: "wait" };
}

/**
 * Mirror of the central error taxonomy (plan doc §1d).
 * @returns {"ambiguous"|"token-dead"|"permission-denied"|"terminal"}
 */
export function classifyPublishError(err) {
  if (isAmbiguousGraphError(err)) return "ambiguous";
  if (isMetaTokenDead(err)) return "token-dead";
  if (isMetaPermissionDenied(err)) return "permission-denied";
  return "terminal";
}

/**
 * Map a post row to the Instagram container-create call. v1 is single
 * image only, matching the central media_type check
 * (media_type in ('image')); reels/carousels extend this later.
 */
export function buildContainerParams(post, imageUrl) {
  return { image_url: imageUrl, caption: post.caption ?? "" };
}
