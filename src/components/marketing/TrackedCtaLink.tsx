"use client";

import { track } from "@vercel/analytics";
import { useLocale } from "next-intl";
import type { ReactNode } from "react";
import type { AppLocale } from "@/i18n/routing";
import {
  demoCallOnboardPath,
  followDemoCallInBrowser,
  MARKETING_DEMO_CALL_TEL
} from "@/lib/marketing/demo-call";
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
   * Contact is the homepage call button. Lead is not sent here. The button
   * opens /onboard after the dial starts, and that page sends Lead once per
   * browser tab. If fbq is not ready yet, the click still dials and still
   * opens Get Started, and Lead on that page is the conversion.
   */
  metaEvent?: "Contact";
  /**
   * After the click, open Get Started in this same tab. Only the demo call
   * button sets this. Its href stays the tel: link, and this handler does
   * not cancel the anchor, so the phone still dials.
   */
  continueToOnboard?: boolean;
};

export function TrackedCtaLink({
  event,
  eventProps,
  metaEvent,
  continueToOnboard,
  onClick,
  ...rest
}: TrackedCtaLinkProps) {
  const locale = useLocale() as AppLocale;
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
        if (continueToOnboard) {
          followDemoCallInBrowser(demoCallOnboardPath(locale), window);
        }
      }}
    />
  );
}

/**
 * "Call our AI now". A real tel: link so the phone dials, then this tab
 * opens Get Started so the pixel can count one Lead. Used by the homepage
 * hero, the try-it card, and the closing banner.
 */
export function DemoCallLink({
  source,
  variant = "primary",
  className,
  children
}: {
  source: string;
  variant?: CtaLinkProps["variant"];
  className?: string;
  children: ReactNode;
}) {
  return (
    <TrackedCtaLink
      href={MARKETING_DEMO_CALL_TEL}
      asAnchor
      continueToOnboard
      variant={variant}
      event="demo_call_click"
      eventProps={{ source }}
      metaEvent="Contact"
      className={className}
    >
      {children}
    </TrackedCtaLink>
  );
}
