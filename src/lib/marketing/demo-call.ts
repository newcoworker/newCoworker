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
 * Navigating in the same turn cancels the call. If the phone app hides
 * this tab, Get Started opens when the tab is visible again, so the dialer
 * is not replaced mid-handoff. If the tab never hides (a desktop click,
 * where the original behavior was the same tel: link), Get Started opens
 * after a short delay. Either way this tab navigates once.
 */

import type { AppLocale } from "@/i18n/routing";
import { localizedMarketingHref } from "@/lib/i18n/es-routes";

/** HQ demo line. The homepage call buttons dial this number. */
export const MARKETING_DEMO_CALL_TEL = "tel:+16023131823";

/** Get Started. The pixel sends Lead on this path and its Spanish mirror. */
const MARKETING_DEMO_CALL_ONBOARD = "/onboard";

/**
 * How long a tab that stays visible waits before opening Get Started.
 * A phone that hides the tab (the dialer took the call) does not use this:
 * it navigates when the tab is visible again.
 */
const DEMO_CALL_ONBOARD_DELAY_MS = 1000;

type DemoCallBrowser = {
  setTimeout(callback: () => void, delayMs: number): unknown;
  location: { assign(url: string): void };
  document: {
    visibilityState: string;
    addEventListener(type: "visibilitychange", listener: () => void): void;
    removeEventListener(type: "visibilitychange", listener: () => void): void;
  };
};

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
  browser.setTimeout(() => {
    if (browser.document.visibilityState === "hidden") return;
    open();
  }, DEMO_CALL_ONBOARD_DELAY_MS);
}
