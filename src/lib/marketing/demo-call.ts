/**
 * Homepage "Call our AI now" click.
 *
 * Before PR #2101 (commit 21629f2a, 2026-10-23) the hero, the "Try it
 * right now" card, and the closing banner were plain `tel:+16023131823`
 * links. That is the call on a phone and on a desktop: the browser hands
 * the URI to the registered phone app. There was no separate in-browser
 * call.
 *
 * The same click still has to open Get Started. `/onboard` (and
 * `/es/onboard`) is where the marketing pixel sends Lead, once per
 * browser tab. This module only schedules that navigation. It does not
 * talk to the pixel, so the click cannot send a second Lead. Contact,
 * when the pixel is already loaded, stays on the button.
 *
 * Navigating in the same turn cancels the call. A phone keeps this tab
 * visible while the native call confirmation is on screen, so a quick
 * same-tab load dismisses that sheet and the call never starts. On a
 * phone, Get Started opens when the tab has been hidden and is visible
 * again (the dialer took the call and the visitor came back). If the tab
 * never hides, the confirmation was dismissed, and Get Started opens
 * after a long fallback. A desktop click has no confirmation sheet. The
 * original behavior there was the same tel: link, and Get Started opens
 * after a short delay. Either way this tab navigates once.
 */

import type { AppLocale } from "@/i18n/routing";
import { localizedMarketingHref } from "@/lib/i18n/es-routes";

/** HQ demo line. The homepage call buttons dial this number. */
export const MARKETING_DEMO_CALL_TEL = "tel:+16023131823";

/** Get Started. The pixel sends Lead on this path and its Spanish mirror. */
const MARKETING_DEMO_CALL_ONBOARD = "/onboard";

/** Desktop tabs have no call-confirmation sheet, so this wait is short. */
const DEMO_CALL_DESKTOP_DELAY_MS = 1000;

/**
 * A phone that stays visible never started the call (the confirmation was
 * dismissed, or it was left up). This wait is long enough that the native
 * sheet is not replaced while the visitor is still deciding.
 */
const DEMO_CALL_PHONE_FALLBACK_MS = 20000;

type DemoCallBrowser = {
  setTimeout(callback: () => void, delayMs: number): unknown;
  location: { assign(url: string): void };
  navigator: { userAgent: string; maxTouchPoints: number };
  matchMedia(query: string): { matches: boolean };
  document: {
    visibilityState: string;
    addEventListener(type: "visibilitychange", listener: () => void): void;
    removeEventListener(type: "visibilitychange", listener: () => void): void;
  };
};

/**
 * True when this browser shows a native tel: confirmation that a same-tab
 * navigation can dismiss. Coarse pointers, phone user agents, and iPadOS
 * (Macintosh plus a touch screen) all do.
 */
function phoneKeepsTelConfirmation(browser: DemoCallBrowser): boolean {
  if (browser.matchMedia("(pointer: coarse)").matches) return true;
  const ua = browser.navigator.userAgent;
  if (/iPhone|iPad|iPod|Android|Mobile/i.test(ua)) return true;
  if (/Macintosh/i.test(ua) && browser.navigator.maxTouchPoints > 1) return true;
  return false;
}

/** Get Started URL for the active locale. Spanish visitors stay on /es. */
export function demoCallOnboardPath(locale: AppLocale): string {
  return localizedMarketingHref(MARKETING_DEMO_CALL_ONBOARD, locale);
}

/**
 * Open Get Started once, after the tel: handoff.
 *
 * Call this from the click handler and leave the anchor's default action
 * alone. The href is the tel: link, so the phone dials once. Cancelling
 * that default action would drop the call. This does not send a pixel
 * event: Lead is the Get Started page, once per tab.
 */
export function followDemoCallInBrowser(onboardPath: string, browser: DemoCallBrowser): void {
  let opened = false;
  let sawHidden = false;
  const open = () => {
    if (opened) return;
    opened = true;
    browser.document.removeEventListener("visibilitychange", onVisibility);
    browser.location.assign(onboardPath);
  };
  const onVisibility = () => {
    if (browser.document.visibilityState === "hidden") {
      sawHidden = true;
      return;
    }
    if (sawHidden && browser.document.visibilityState === "visible") open();
  };
  browser.document.addEventListener("visibilitychange", onVisibility);
  const delay = phoneKeepsTelConfirmation(browser)
    ? DEMO_CALL_PHONE_FALLBACK_MS
    : DEMO_CALL_DESKTOP_DELAY_MS;
  browser.setTimeout(() => {
    if (browser.document.visibilityState === "hidden") return;
    // The dialer already took the tab. Wait until it is visible again.
    if (sawHidden) return;
    open();
  }, delay);
}
