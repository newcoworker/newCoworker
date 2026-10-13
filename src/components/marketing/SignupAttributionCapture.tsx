"use client";

import { useEffect } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import {
  SIGNUP_ATTRIBUTION_COOKIE,
  captureSignupAttribution,
  formatAttributionSetCookie,
  parseAttributionCookie,
  readCookieValue
} from "@/lib/marketing/signup-attribution";

/**
 * Records first-touch and last-touch attribution in a first-party cookie.
 * Mounted from the root layout so a visit to the marketing site, a pricing
 * page, or /signup itself is captured before checkout. A failure here must
 * not break the page.
 */
export function SignupAttributionCapture() {
  const pathname = usePathname() ?? "/";
  const searchParams = useSearchParams();
  const search = searchParams.toString();

  useEffect(() => {
    const write = () => {
      const header = document.cookie;
      const previous = parseAttributionCookie(
        readCookieValue(header, SIGNUP_ATTRIBUTION_COOKIE)
      );
      const next = captureSignupAttribution({
        previous,
        pathname,
        search,
        referrer: document.referrer,
        fbc: readCookieValue(header, "_fbc"),
        fbp: readCookieValue(header, "_fbp"),
        nowMs: Date.now()
      });
      document.cookie = formatAttributionSetCookie(
        next,
        window.location.protocol === "https:"
      );
    };
    try {
      write();
    } catch {
      return;
    }
    const timer = window.setTimeout(() => {
      try {
        write();
      } catch {
        // The pixel may set _fbp a moment after paint. Missing it is fine.
      }
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [pathname, search]);

  return null;
}
