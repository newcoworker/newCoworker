/**
 * Types for the ACTION-mode engine, which is plain `.mjs` because it ships to
 * the per-tenant render box and runs under bare Node with no build step.
 *
 * This exists so `tests/aiflow-render-actions.test.ts` can import it with real
 * types instead of a `@ts-expect-error` that turns the whole module into `any`.
 * A suppression there also silently covered typos in the test's own calls; this
 * checks them.
 *
 * Hand-written, so keep it in step with the exports in `actions.mjs`. A
 * declaration that drifts ahead of the implementation still fails at runtime in
 * that test suite, which is the backstop.
 *
 * `page` and `locator` are typed as `unknown`-ish structural values on purpose:
 * the real arguments are Playwright objects, playwright is not a dependency of
 * the app package, and the tests drive these with stubs.
 */

/** A Playwright `Page`, or a test stub shaped like the parts we use. */
type RenderPage = unknown;

/** One normalized action from the worker's browse_action step. */
export interface RenderAction {
  /** Skip (instead of fail) when the target is absent; select_option only. */
  optional?: boolean;
  kind: string;
  target: string;
  value: string;
  /**
   * Extra click_text targets tried after the primary label. A value that
   * starts with `[`, `.`, `#`, or `tag[` is a CSS selector.
   */
  alternateTargets?: string[];
  /** Wait this long for a while-present target before treating it as absent. */
  appearWithinMs?: number;
  /** Skip the while-present clicks when the page already shows this text. */
  untilText?: string;
}

export const NAV_TIMEOUT_MS: number;
export const NAV_WAIT_UNTIL: string;
export const ACTION_TIMEOUT_MS: number;
export const MAX_ACTIONS: number;
export const MAX_WHILE_PRESENT_CLICKS: number;
export const WHILE_PRESENT_PROBE_MS: number;
export const MAX_FOREACH_ITEMS: number;
export const DEBUG_MAX_RESPONSE_FRAMES: number;
export const DEBUG_MAX_RESPONSE_BYTES: number;
export const DEBUG_CAPTURE_TIMEOUT_MS: number;
export const API_FAILURE_BODY_MAX: number;
export const API_FAILURE_BODY_CAP: number;
export const API_FAILURE_BODY_WAIT_MS: number;
export function samePortalApiHost(pageUrl: unknown, requestUrl: unknown): boolean;
export function clipFailedApiBody(raw: unknown): string;
export function withFailedApiBody(statusLine: unknown, body: unknown, max?: number): string;
export function flushDiagnosticBodies(
  diag: { pendingBodies?: Promise<unknown>[] } | null | undefined,
  waitMs?: number
): Promise<void>;
export function debugPageHtml(root: unknown, maxChars: number): string;
export function capturePageJpeg(
  page: RenderPage,
  opts: {
    quality: number;
    maxHeight: number;
    mask?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
  }
): Promise<string>;
export function boundDebugCapture(
  captureFrame: (
    page: RenderPage,
    signal?: AbortSignal
  ) => Promise<{ screenshotBase64?: string; pageSource?: string } | null>,
  budgetBytes: number
): (page: RenderPage, signal?: AbortSignal) => Promise<{ screenshotBase64?: string; pageSource?: string } | null>;
export function captureWithin(
  capture: (page: RenderPage, signal?: AbortSignal) => Promise<unknown>,
  page: RenderPage
): Promise<unknown>;
export const OPTIONAL_TARGET_PROBE_MS: number;
export function optionalTargetPresent(
  page: RenderPage,
  target: string,
  timeoutMs?: number
): Promise<boolean>;
export function capForEachList(hrefs: string[]): {
  kept: string[];
  remaining: number;
  capNote: string | null;
};
/** Raw row parts collected by the forEachLink snapshot. */
export interface ForEachIdentityRow {
  text: string;
  href: string | null;
  linkHref: string | null;
  idAttr: string | null;
  containerText: string;
}
/** Lowercase row text and strip volatile due/badge fragments. */
export function normalizeForEachRowText(text: unknown): string;
/** Normalize a row href for identity, dropping fragments and token-like params. */
export function normalizeForEachHref(href: unknown): string;
/** Hash a row identity into the bounded form carried between passes. */
export function hashForEachIdentity(identity: unknown): string;
/**
 * Assign each snapshot row its stable identity string, in input order.
 * Strong-id / nested-link uniqueness is judged against `unfilteredRows`
 * (the full DOM snapshot before filtering; defaults to `rows`): a value
 * unique there stands alone, a shared value carries a text suffix.
 */
export function assignForEachIdentities(
  rows: readonly ForEachIdentityRow[],
  unfilteredRows?: readonly ForEachIdentityRow[]
): string[];
export const CLICK_TEXT_APPEAR_MS: number;
export const FOREACH_LINK_APPEAR_MS: number;
export const FOREACH_LINK_STEADY_MS: number;
export const FOREACH_LINK_STEADY_POLL_MS: number;
/** Early-return slack for the first-row wait deadline classification. */
export const FOREACH_LIST_WAIT_SLACK_MS: number;
/** Redeploy marker: merging vps/aiflow-render does not ship the sidecar. */
export const FOREACH_LIST_WAIT_REDEPLOY_NOTE: string;
export const CHECK_TOTAL_APPEAR_MS: number;
export const CLICK_TEXT_APPEAR_POLL_MS: number;
export const EXPECT_TEXT_TIMEOUT_MS: number;
export const MAX_OVERLAY_DISMISS_ROUNDS: number;
export const ACTION_KINDS: Set<string>;
export const ERROR_DETAIL_MAX: number;

/** Overlay-dismissal safelists. See actions.mjs for why they are module-level. */
export const CLOSE_NAME_RE: RegExp;
export const AGREE_NAME_RE: RegExp;
export const CLOSE_ATTR_RE: RegExp;
export const CLOSE_ICON_RE: RegExp;

export function condenseError(msg: unknown): string;
/** True when a click target is a CSS selector rather than visible text. */
export function isCssSelectorTarget(target: unknown): boolean;
/** Primary click target, then up to four alternates, blanks and duplicates dropped. */
export function clickAttemptTargets(
  action: { target?: unknown; alternateTargets?: unknown } | null | undefined
): string[];
export function parseActions(raw: unknown): RenderAction[] | null;
export function resolveClickTarget(
  page: RenderPage,
  target: string,
  opts?: { allowExactTextAnywhere?: boolean; appearTimeoutMs?: number }
): Promise<unknown>;
export function dismissBlockingOverlays(page: RenderPage, protectTarget?: string): Promise<number>;

/** ReferralExchange announcement dismissal. See actions.mjs. */
export const ANNOUNCEMENT_DISMISS_WAIT_MS: number;
export const MIN_ANNOUNCEMENT_AREA: number;
export const ANNOUNCEMENT_TEXT_RE: RegExp;
export const OVERLAY_HINT_RE: RegExp;
export const ANNOUNCEMENT_CLOSE_SELECTORS: readonly string[];
export const ANNOUNCEMENT_DEFER_SELECTORS: readonly string[];

export interface AnnouncementControl {
  path: number[];
  tag?: string;
  role?: string;
  text?: string;
  ariaLabel?: string;
  title?: string;
  className?: string;
  id?: string;
  testId?: string;
  dataTest?: string;
  dataDismiss?: string;
  iconOnly?: boolean;
  disabled?: boolean;
}

export interface AnnouncementOverlay {
  text?: string;
  area?: number;
  semantic?: boolean;
  position?: string;
  fullViewport?: boolean;
  controls?: AnnouncementControl[];
}

export interface AnnouncementSnapshot {
  overlays?: AnnouncementOverlay[];
}

export interface AnnouncementDismissChoice {
  path: number[];
  via: string;
  selector: string;
}

export interface AnnouncementDismissResult {
  dismissed: boolean;
  verified: boolean;
  via: string;
  reason: string;
}

export function isReferralExchangeUrl(url: unknown): boolean;
export function hasKnownAnnouncement(snapshot: AnnouncementSnapshot): boolean;
export function chooseAnnouncementDismiss(
  snapshot: AnnouncementSnapshot,
  strategy: string
): AnnouncementDismissChoice | null;
export function snapshotAnnouncementOverlays(cfg?: {
  doc?: unknown;
  hintRe?: string;
  minArea?: number;
}): AnnouncementSnapshot;
export function clickControlAtPath(cfg?: { doc?: unknown; path?: number[] }): boolean;
export function dispatchEscape(cfg?: { doc?: unknown }): boolean;
export function dismissReferralExchangeAnnouncements(
  page: RenderPage
): Promise<AnnouncementDismissResult>;
/** HomeLight referrals list row. Lockstep with homelight_contact_retry.ts. */
export function isReferralsRowTarget(target: unknown): boolean;
/** Direct referral URL, or "" when the id is not 4 to 12 digits. */
export function referralDetailUrl(referralId: unknown): string;
/** A request field, string or number. Anything else is "". */
export function referralIdFromRequest(raw: unknown): string;
export function isClickTimeout(error: unknown): boolean;
export function staleNextBuildManifest(diag: unknown): boolean;
/** Contact Details browse: referrals row plus click_text "Contact Details". */
export function isHomeLightContactBrowse(
  actions: readonly { kind?: string; target?: string; value?: string }[] | null | undefined
): boolean;
/** "was already claimed by <name> on your team". Not the claim-confirmation sentence. */
export function teamAlreadyClaimedOnPage(text: unknown): boolean;
/** Phone, email, and a street in page text. A city and ZIP alone is false. */
export function pageShowsSellerContact(text: unknown): boolean;
/**
 * Labeled Phone, Email, and street from the desktop referral modal.
 * Null unless all three are present. Alt phone and a city/ZIP do not count.
 */
export function contactFactsFromPage(
  text: unknown
): { phone: string; email: string; address: string } | null;
export function isVCardResource(href: unknown, type: unknown, download: unknown): boolean;
/** Decode a data:text/vcard href. Anything else is "". */
export function vcardFromDataHref(href: unknown): string;
export function parseVCard(
  raw: unknown
): { name: string; phone: string; email: string; address: string } | null;
export function contactCardBlock(
  card: { phone?: string; email?: string; address?: string } | null | undefined
): string;
/** How long the contact-card download listener stays open. Appear wait plus click. */
export const CONTACT_CARD_DOWNLOAD_MS: number;

/** A heal report the sidecar attaches when a control or expected line was missing. */
export interface BrowseHealReport {
  decision: string;
  failure?: string;
  reason: string;
  configuredTarget?: string;
  healedTarget: string;
  confidence?: string;
  destructive?: boolean;
  applied: boolean;
  suggestionFrom?: string;
  suggestionTo?: string;
  controls?: Array<{ role: string; name: string }>;
}

/** How far a click sequence got, plus when the last click landed. */
export interface ActionRunResult {
  completed: number;
  /** Present when a missing control or expected line was recovered or handed off. */
  heals?: BrowseHealReport[];
  /** ISO time of the last click that landed. Absent when no click landed. */
  actionStartedAt?: string;
  /** Set when a referrals row click was recovered inside this request. */
  recovery?: { via: string };
  /**
   * Set when a HomeLight contact card, vCard, or the open referral modal
   * was written into the page text. `via` is vcard_href, vcard_text,
   * vcard_download, or page_text.
   */
  contactCard?: { via: string };
  error?: string;
  /**
   * Present only when opts.capture was passed (debug max). Each entry is a
   * before and after frame. The typed fill value is not included.
   */
  captures?: Array<{
    action: string;
    target?: string;
    result: "ok" | "error";
    error?: string;
    startedAt: string;
    finishedAt: string;
    before?: { screenshotBase64?: string; pageSource?: string };
    after?: { screenshotBase64?: string; pageSource?: string };
  }>;
}
export function readInteractiveControls(
  page: RenderPage
): Promise<Array<{ role: string; name: string }>>;
export function readHealPageText(page: RenderPage): Promise<string>;
export function clickHealControl(
  page: RenderPage,
  name: string,
  onDispatch?: () => void
): Promise<void>;
export function tryHealFailedAction(
  page: RenderPage,
  action: unknown,
  error: unknown,
  opts?: { expectText?: string; healClicks?: number; onDispatch?: () => void; vision?: unknown }
): Promise<{ recovered: boolean; clicked: boolean; report: BrowseHealReport | null }>;
export function recoverExpectText(
  page: RenderPage,
  opts?: { expectText?: string; actions?: unknown; healClicks?: number; onDispatch?: () => void; vision?: unknown }
): Promise<{ ok: boolean; report: BrowseHealReport }>;
export function failedActionResult(acted: ActionRunResult, error: string): ActionRunResult;
export function performActions(
  page: RenderPage,
  actions: readonly RenderAction[],
  opts?: {
    referralId?: string;
    /** Postcondition text. A miss can be treated as already done. */
    expectText?: string;
    capture?: (
      page: RenderPage,
      signal?: AbortSignal
    ) => Promise<{ screenshotBase64?: string; pageSource?: string } | null>;
  }
): Promise<ActionRunResult>;
export function runAction(
  page: RenderPage,
  action: RenderAction,
  opts?: { appearTimeoutMs?: number; clickTimeoutMs?: number; onDispatch?: () => void }
): Promise<void>;
export function waitForWhilePresentCue(
  page: RenderPage,
  action: {
    appearWithinMs?: number;
    untilText?: string;
    target?: unknown;
    alternateTargets?: unknown;
  }
): Promise<"satisfied" | "click">;
export function waitForExpectedText(
  page: RenderPage,
  text: unknown,
  timeoutMs?: number
): Promise<boolean>;
export function waitForForEachLinks(
  page: RenderPage,
  selector: string,
  timeoutMs?: number
): Promise<boolean>;
export interface ForEachListWaitOutcome {
  appeared: boolean;
  rows: number;
  stable: boolean;
  timedOut: boolean;
  waitedMs: number;
  /** True when the full budget passed with 0 rows: a confirmed-empty list. */
  empty?: boolean;
}
export function waitForForEachListSettled(
  page: RenderPage,
  selector: string,
  timeoutMs?: number,
  opts?: { steadyMs?: number; pollMs?: number }
): Promise<ForEachListWaitOutcome>;
export function formatForEachWaitNote(
  listWait: ForEachListWaitOutcome | null | undefined,
  selector: string
): string;
/** Best-effort SPA settle: network quiet, load, visible text, short delay. */
export function settlePage(page: RenderPage): Promise<void>;

/** Loop-over-list outcome: the shape the worker reads as `forEach`. */
export interface ForEachLoopResult {
  items: number;
  succeeded: number;
  failed: number;
  remaining: number;
  actionsCompleted: number;
  listWait: ForEachListWaitOutcome;
  notes: string[];
  /** Rows skipped because an earlier pass in this run processed them. */
  skipped: number;
  /** Identity hashes of rows this pass succeeded on, for the next pass. */
  processedIdentities: string[];
  /**
   * Rows that could not be opened because a re-render dropped their
   * identity stamp and their label was ambiguous in the live DOM.
   * Counted inside `failed`; retryable on a fresh pass.
   */
  unstamped: number;
  errors: string[];
  /** Debug-max frames from setup and per-row actions. Omitted when empty. */
  captures?: Array<{
    action: string;
    target?: string;
    result: "ok" | "error";
    error?: string;
    startedAt: string;
    finishedAt: string;
    before?: { screenshotBase64?: string; pageSource?: string };
    after?: { screenshotBase64?: string; pageSource?: string };
  }>;
}
/**
 * Loop `actions` over every row matching `forEachLink`. Rows with a usable
 * href are visited; rows without one are acted on in place (drawer). When
 * `opts.setupActions` is set, those actions run once on the landing page
 * before the list wait and snapshot.
 */
export function performForEach(
  page: RenderPage,
  forEachLink: string,
  actions: readonly RenderAction[],
  matchNames: readonly string[] | null,
  listWait?: ForEachListWaitOutcome | null,
  opts?: {
    setupActions?: readonly RenderAction[] | null;
    referralId?: string;
    /**
     * Marker phrases matched against row/container text. When present, an
     * empty array matches no rows. Combined with `matchNames`, both filters
     * must pass.
     */
    matchText?: readonly string[] | null;
    /** Identity hashes processed by earlier passes in this run. */
    skipIdentities?: readonly string[] | null;
    capture?: (
      page: RenderPage,
      signal?: AbortSignal
    ) => Promise<{ screenshotBase64?: string; pageSource?: string } | null>;
  }
): Promise<ForEachLoopResult>;

/**
 * One action's dry-run verdict. `options` is present only on
 * `missing_option`, listing what the matched <select> does offer.
 */
export interface ActionCheck {
  kind: string;
  target: string;
  state: "ready" | "blocked" | "absent" | "missing_option";
  detail?: string;
  options?: string[];
}

export function checkAction(
  page: RenderPage,
  action: RenderAction,
  opts?: { appearTimeoutMs?: number }
): Promise<ActionCheck>;
export function locateActionTarget(
  page: RenderPage,
  action: { kind: string; target: string; value?: string },
  opts?: { appearTimeoutMs?: number }
): Promise<unknown>;
export function checkActions(
  page: RenderPage,
  actions: readonly RenderAction[],
  opts?: { totalAppearMs?: number }
): Promise<ActionCheck[]>;
