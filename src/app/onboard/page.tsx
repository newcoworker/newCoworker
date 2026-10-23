import { Suspense } from "react";
import { redirect } from "next/navigation";
import { MetaPixel } from "@/components/marketing/MetaPixel";
import {
  META_PIXEL_CONNECT_ORIGIN,
  META_PIXEL_SCRIPT_ORIGIN,
  metaPixelNoscriptSrc
} from "@/lib/marketing/meta-pixel";
import { hasActiveSubscriptionForCurrentUser } from "@/lib/onboarding/active-subscriber-guard";
import OnboardPlanClient from "./OnboardPlanClient";

// The guard reads auth cookies + the DB on every hit; never cache this page.
export const dynamic = "force-dynamic";

export default async function OnboardPage() {
  // Signed-in owners with live service manage their plan from Billing,
  // re-onboarding from scratch is how a live business once got clobbered.
  if (await hasActiveSubscriptionForCurrentUser()) {
    redirect("/dashboard/billing");
  }
  // Same base pixel as the marketing pages. Lead is sent once per tab visit
  // from MetaPixel when the path is exactly /onboard. A signed-in owner is
  // redirected above, so the pixel does not load on the way to billing.
  // Questionnaire and success do not render this page, so they stay off.
  return (
    <>
      <link rel="preconnect" href={META_PIXEL_SCRIPT_ORIGIN} />
      <link rel="dns-prefetch" href={META_PIXEL_CONNECT_ORIGIN} />
      <Suspense fallback={null}>
        <MetaPixel />
      </Suspense>
      <noscript>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          alt=""
          height={1}
          width={1}
          style={{ display: "none" }}
          src={metaPixelNoscriptSrc()}
        />
      </noscript>
      <OnboardPlanClient />
    </>
  );
}
