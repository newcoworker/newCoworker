"use client";

import { track } from "@vercel/analytics";
import { metaPixelEventId, metaStandardEventArgs } from "@/lib/marketing/meta-pixel";
import { CtaLink, type CtaLinkProps } from "./CtaLink";

/**
 * CtaLink that reports the click to Vercel Web Analytics before navigating.
 *
 * A separate client leaf on purpose: the pages that render it stay static
 * server components, and only this button ships client JS. Events appear in
 * the Vercel project dashboard under Analytics, Events (custom events need
 * the paid Analytics tier; on the free tier `track` is a silent no-op, so
 * nothing breaks either way). The current page path is attached by Vercel
 * automatically, so props only carry what the path cannot tell us.
 */
export type TrackedCtaLinkProps = CtaLinkProps & {
  event: string;
  eventProps?: Record<string, string>;
  /**
   * Standard Meta event sent on click when the base pixel is already loaded.
   * Contact is the homepage call button, which now opens /onboard. If fbq
   * is not ready yet, the click still navigates and Lead on that page is
   * the conversion.
   */
  metaEvent?: "Contact";
};

export function TrackedCtaLink({ event, eventProps, metaEvent, onClick, ...rest }: TrackedCtaLinkProps) {
  return (
    <CtaLink
      {...rest}
      onClick={() => {
        track(event, eventProps);
        if (metaEvent === "Contact" && typeof window.fbq === "function") {
          const eventId = metaPixelEventId(null, () => crypto.randomUUID());
          const tracked = metaStandardEventArgs("Contact", eventId);
          window.fbq(tracked.command, tracked.eventName, tracked.params, tracked.options);
        }
        onClick?.();
      }}
    />
  );
}
