"use client";

import { useEffect, useRef, useState } from "react";
import Script from "next/script";
import { usePathname, useSearchParams } from "next/navigation";
import {
  clearMetaPixelInitialPageView,
  decideMetaLead,
  decideMetaPageView,
  markMetaLeadFired,
  META_LEAD_WINDOW_FLAG,
  metaLeadAlreadyFired,
  metaPixelEventId,
  metaPixelBootstrapScript,
  metaPixelInitialPageViewPending,
  metaPixelLocationKey,
  metaStandardEventArgs,
  readMetaLeadEventId
} from "@/lib/marketing/meta-pixel";

/**
 * Meta Pixel on public marketing pages.
 *
 * `next/script` with `afterInteractive` injects the official snippet after
 * hydration. `beforeInteractive` would put it in the document head, but Next
 * only honors that strategy from the root layout, and the root layout also
 * wraps the dashboard, admin, auth, and the embeddable widget. Those must
 * not load it. The marketing layout mounts it for public pages, and the
 * Get Started page mounts the same component.
 *
 * The snippet sends the first PageView. This effect sends one on each later
 * client-side address change, and skips the address the snippet just sent
 * so the hard load is not counted twice. React Strict Mode double-mounts in
 * development, which can show two PageViews locally. Production mounts once.
 *
 * On /onboard (and /es/onboard) the same effect sends Lead once per tab
 * visit, after fbq exists. The window flag and sessionStorage survive a
 * re-render and a Strict Mode remount, so the event is not repeated.
 *
 * The pixel id stays in src/lib/marketing/meta-pixel.ts.
 */

function sessionMemory(): {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
} | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function MetaPixel() {
  const pathname = usePathname() ?? "/";
  const searchParams = useSearchParams();
  const locationKey = metaPixelLocationKey(pathname, searchParams.toString());
  const [fbqReady, setFbqReady] = useState(false);
  const trackedKey = useRef<string | null>(null);

  useEffect(() => {
    const store = window as unknown as Record<string, unknown>;
    const fbqReadyNow = typeof window.fbq === "function";
    const decision = decideMetaPageView({
      trackedKey: trackedKey.current,
      locationKey,
      fbqReady: fbqReadyNow,
      initialAlreadySent: metaPixelInitialPageViewPending(store)
    });
    trackedKey.current = decision.nextTrackedKey;
    if (decision.consumeInitial) clearMetaPixelInitialPageView(store);
    if (decision.track) window.fbq?.("track", "PageView");

    const memory = sessionMemory();
    const lead = decideMetaLead({
      pathname,
      fbqReady: fbqReadyNow,
      alreadyFired: metaLeadAlreadyFired({
        windowFlag: store[META_LEAD_WINDOW_FLAG] === true,
        storedEventId: readMetaLeadEventId(memory)
      })
    });
    if (!lead.fire) return;
    const eventId = metaPixelEventId(readMetaLeadEventId(memory), () => crypto.randomUUID());
    markMetaLeadFired(store, memory, eventId);
    const tracked = metaStandardEventArgs("Lead", eventId);
    window.fbq?.(tracked.command, tracked.eventName, tracked.params, tracked.options);
  }, [locationKey, pathname, fbqReady]);

  if (locationKey === null) return null;

  return (
    <Script
      id="ncw-meta-pixel"
      strategy="afterInteractive"
      onReady={() => setFbqReady(true)}
    >
      {metaPixelBootstrapScript()}
    </Script>
  );
}
