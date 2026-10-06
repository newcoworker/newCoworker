"use client";

import { useEffect, useRef, useState } from "react";
import Script from "next/script";
import { usePathname, useSearchParams } from "next/navigation";
import {
  clearMetaPixelInitialPageView,
  decideMetaPageView,
  metaPixelBootstrapScript,
  metaPixelInitialPageViewPending,
  metaPixelLocationKey
} from "@/lib/marketing/meta-pixel";

declare global {
  interface Window {
    fbq?: (command: "track", event: "PageView") => void;
  }
}

/**
 * Meta Pixel on public marketing pages.
 *
 * `next/script` with `afterInteractive` injects the official snippet after
 * hydration. `beforeInteractive` would put it in the document head, but Next
 * only honors that strategy from the root layout, and the root layout also
 * wraps the dashboard, admin, onboarding, and the embeddable widget. Those
 * must not load it. The marketing layout is the split.
 *
 * The snippet sends the first PageView. This effect sends one on each later
 * client-side address change, and skips the address the snippet just sent
 * so the hard load is not counted twice. React Strict Mode double-mounts in
 * development, which can show two PageViews locally. Production mounts once.
 *
 * The pixel id stays in src/lib/marketing/meta-pixel.ts.
 */
export function MetaPixel() {
  const pathname = usePathname() ?? "/";
  const searchParams = useSearchParams();
  const locationKey = metaPixelLocationKey(pathname, searchParams.toString());
  const [fbqReady, setFbqReady] = useState(false);
  const trackedKey = useRef<string | null>(null);

  useEffect(() => {
    const store = window as unknown as Record<string, unknown>;
    const decision = decideMetaPageView({
      trackedKey: trackedKey.current,
      locationKey,
      fbqReady: typeof window.fbq === "function",
      initialAlreadySent: metaPixelInitialPageViewPending(store)
    });
    trackedKey.current = decision.nextTrackedKey;
    if (decision.consumeInitial) clearMetaPixelInitialPageView(store);
    if (decision.track) window.fbq?.("track", "PageView");
  }, [locationKey, fbqReady]);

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
