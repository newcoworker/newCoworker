/**
 * Meta Pixel for the public marketing site.
 *
 * Dataset id 956632320296778, created 2026-10-05.
 *
 * The id is public: it ships in the page HTML either way. The committed
 * default is the live dataset. NEXT_PUBLIC_META_PIXEL_ID overrides it when
 * the value is 10 to 20 digits, so a preview can point at a test pixel
 * without a code change. Anything else is ignored, because the id is
 * interpolated into a script tag.
 *
 * PageView ownership: the bootstrap snippet sends the first one and raises
 * a flag. The route listener in MetaPixel.tsx consumes that flag and sends
 * the later ones. Both firing for the same load would double-count.
 *
 * Two flags are set before init, and both are required.
 *
 * fbq.disablePushState stops the pixel from listening to history.pushState
 * for the life of the document. A client navigation from a marketing page
 * into the dashboard would otherwise keep reporting those URLs after our
 * component has unmounted. Meta documents the flag for that opt-out.
 *
 * With that listener off, fbevents never treats a client-side route change
 * as a new page. It then dedupes a repeat PageView inside the same document,
 * so the route listener's fbq('track','PageView') calls send nothing after
 * the hard load. fbq.allowDuplicatePageViews lets those later calls through.
 * decideMetaPageView already skips the hard-load PageView and a repeat of
 * the same address, so allowing duplicates in fbevents does not double-count.
 *
 * autoConfig is set false before init so the library does not fetch the
 * Events Manager config (button clicks, form fields, extra metadata). This
 * install sends PageView itself, one Lead when /onboard is visited, and
 * Contact when a homepage call button is clicked. It does not turn on
 * Meta's automatic button or form listeners.
 *
 * Lead and Contact are browser pixel events on this same dataset. They are
 * not mirrored through Conversions API. Tenant CRM uploads
 * (src/lib/meta/capi.ts) go to each business's own dataset and already carry
 * their own event_id. The browser eventID here is a per-visit id so a
 * repeated pixel call for the same Lead collapses. It is never written to
 * meta_capi_events, so it cannot collapse or duplicate a tenant CRM upload.
 */

export const META_PIXEL_SCRIPT_ORIGIN = "https://connect.facebook.net";
export const META_PIXEL_CONNECT_ORIGIN = "https://www.facebook.com";

const META_PIXEL_ID_DEFAULT = "956632320296778";
const META_PIXEL_INITIAL_TRACKED_FLAG = "__ncwMetaPixelInitialTracked";

/** Set on window once Lead has been sent for this document. */
export const META_LEAD_WINDOW_FLAG = "__ncwMetaLeadTracked";

/**
 * sessionStorage key for the Lead visit. Survives a reload and a React
 * remount in the same tab, and resets when the tab closes.
 */
const META_LEAD_SESSION_KEY = "ncwMetaLead";

const META_EVENT_ID_PATTERN = /^[A-Za-z0-9_-]{8,80}$/;

declare global {
  interface Window {
    fbq?: (
      command: "track",
      event: "PageView" | "Lead" | "Contact",
      params?: Record<string, unknown>,
      options?: { eventID?: string }
    ) => void;
  }
}

/**
 * Marketing paths whose URL can carry a person's confirmation code. The
 * JavaScript pixel sends the full address, so these stay off even though
 * they render inside the public marketing chrome. The noscript image does
 * not include the address, and Referrer-Policy already strips the path on
 * the cross-origin request, so it can stay on the shared layout.
 */
const META_PIXEL_EXCLUDED_PATHS = ["/privacy/data-deletion/status"] as const;

function resolveMetaPixelId(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (/^\d{10,20}$/.test(trimmed)) return trimmed;
  return META_PIXEL_ID_DEFAULT;
}

const META_PIXEL_ID = resolveMetaPixelId(process.env.NEXT_PUBLIC_META_PIXEL_ID);

function browserPath(pathname: string): string {
  const noHash = pathname.split("#")[0];
  const noQuery = noHash.split("?")[0];
  const withSlash = noQuery.startsWith("/") ? noQuery : `/${noQuery}`;
  if (withSlash.length > 1) return withSlash.replace(/\/+$/, "");
  return withSlash;
}

function withoutSpanishPrefix(path: string): string {
  if (path === "/es") return "/";
  if (path.startsWith("/es/")) return path.slice(3);
  return path;
}

function metaPixelEnabledForPath(pathname: string): boolean {
  const path = withoutSpanishPrefix(browserPath(pathname));
  return !META_PIXEL_EXCLUDED_PATHS.some(
    (excluded) => path === excluded || path.startsWith(`${excluded}/`)
  );
}

/** Address to count, or null when this URL must not be sent to Meta. */
export function metaPixelLocationKey(pathname: string, search: string): string | null {
  if (!metaPixelEnabledForPath(pathname)) return null;
  const path = browserPath(pathname);
  const noHash = search.split("#")[0];
  const query = noHash.startsWith("?") ? noHash.slice(1) : noHash;
  return query ? `${path}?${query}` : path;
}

export function metaPixelBootstrapScript(): string {
  const src = `${META_PIXEL_SCRIPT_ORIGIN}/en_US/fbevents.js`;
  return (
    `!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?` +
    `n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;` +
    `n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;` +
    `t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,` +
    `document,'script','${src}');` +
    `fbq.disablePushState=true;` +
    `fbq.allowDuplicatePageViews=true;` +
    `fbq('set','autoConfig','false','${META_PIXEL_ID}');` +
    `fbq('init','${META_PIXEL_ID}');` +
    `fbq('track','PageView');` +
    `window.${META_PIXEL_INITIAL_TRACKED_FLAG}=true;`
  );
}

export function metaPixelNoscriptSrc(): string {
  return `${META_PIXEL_CONNECT_ORIGIN}/tr?id=${META_PIXEL_ID}&ev=PageView&noscript=1`;
}

export function metaPixelInitialPageViewPending(store: Record<string, unknown>): boolean {
  return store[META_PIXEL_INITIAL_TRACKED_FLAG] === true;
}

export function clearMetaPixelInitialPageView(store: Record<string, unknown>): void {
  store[META_PIXEL_INITIAL_TRACKED_FLAG] = false;
}

/**
 * Whether the route listener should call fbq('track', 'PageView').
 *
 * The bootstrap snippet already sends the hard-load PageView and raises the
 * flag (`initialAlreadySent`). Consuming it records the address without a
 * second event. A later address, including a return to a marketing page
 * after the snippet's `if (fbq) return` no-op, sends one event. An excluded
 * address clears the memory so the next allowed page is counted again.
 * Until fbq exists, nothing is consumed: the effect runs once more when the
 * script is ready.
 */
export function decideMetaPageView(input: {
  trackedKey: string | null;
  locationKey: string | null;
  fbqReady: boolean;
  initialAlreadySent: boolean;
}): { track: boolean; nextTrackedKey: string | null; consumeInitial: boolean } {
  if (input.locationKey === null) {
    return { track: false, nextTrackedKey: null, consumeInitial: false };
  }
  if (!input.fbqReady) {
    return { track: false, nextTrackedKey: input.trackedKey, consumeInitial: false };
  }
  if (input.initialAlreadySent) {
    return { track: false, nextTrackedKey: input.locationKey, consumeInitial: true };
  }
  if (input.trackedKey === input.locationKey) {
    return { track: false, nextTrackedKey: input.trackedKey, consumeInitial: false };
  }
  return { track: true, nextTrackedKey: input.locationKey, consumeInitial: false };
}

function isMetaPixelEventId(value: string): boolean {
  return META_EVENT_ID_PATTERN.test(value);
}

/**
 * Whether to send fbq('track', 'Lead') for this address.
 *
 * Only the Get Started page (/onboard and /es/onboard). Later onboarding
 * steps stay off. A re-render, a Strict Mode remount, and a reload in the
 * same tab do not send another Lead: the caller passes alreadyFired from
 * the window flag or the session record.
 */
export function decideMetaLead(input: {
  pathname: string;
  fbqReady: boolean;
  alreadyFired: boolean;
}): { fire: boolean } {
  if (!input.fbqReady || input.alreadyFired) return { fire: false };
  if (metaPixelLocationKey(input.pathname, "") === null) return { fire: false };
  const path = withoutSpanishPrefix(browserPath(input.pathname));
  if (path !== "/onboard") return { fire: false };
  return { fire: true };
}

export function metaLeadAlreadyFired(input: {
  windowFlag: boolean;
  storedEventId: string | null;
}): boolean {
  return input.windowFlag || input.storedEventId !== null;
}

/** eventID saved for this tab, or null when this visit has not fired Lead. */
export function readMetaLeadEventId(
  memory: { getItem(key: string): string | null } | null
): string | null {
  if (!memory) return null;
  let raw: string | null;
  try {
    raw = memory.getItem(META_LEAD_SESSION_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const eventId = (parsed as { eventId?: unknown }).eventId;
  if (typeof eventId !== "string") return null;
  const trimmed = eventId.trim();
  return isMetaPixelEventId(trimmed) ? trimmed : null;
}

/**
 * Id to pass as the pixel eventID. Reuses the visit's id so a second call
 * dedupes. createId is only called when there is no stored id.
 */
export function metaPixelEventId(existing: string | null, createId: () => string): string {
  if (existing && isMetaPixelEventId(existing)) return existing;
  const created = createId();
  if (isMetaPixelEventId(created)) return created;
  const cleaned = created.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
  if (isMetaPixelEventId(cleaned)) return cleaned;
  return "leadvisit";
}

function rememberMetaLeadVisit(
  memory: { setItem(key: string, value: string): void } | null,
  eventId: string
): void {
  if (!memory) return;
  try {
    memory.setItem(META_LEAD_SESSION_KEY, JSON.stringify({ eventId }));
  } catch {
    // sessionStorage can throw in private mode. The window flag still
    // stops a second fire in this document.
  }
}

export function markMetaLeadFired(
  store: Record<string, unknown>,
  memory: { setItem(key: string, value: string): void } | null,
  eventId: string
): void {
  store[META_LEAD_WINDOW_FLAG] = true;
  rememberMetaLeadVisit(memory, eventId);
}

/**
 * Arguments for fbq('track', name, {}, {eventID}). eventID is the browser
 * spelling. Conversions API uses event_id for the same idea, on a different
 * dataset, and this helper never talks to that pipeline.
 */
export function metaStandardEventArgs(
  eventName: "Lead" | "Contact",
  eventId: string
): {
  command: "track";
  eventName: "Lead" | "Contact";
  params: Record<string, never>;
  options: { eventID: string };
} {
  const params: Record<string, never> = {};
  return { command: "track", eventName, params, options: { eventID: eventId } };
}
