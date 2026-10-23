import { Suspense } from "react";
import { SectionMessages } from "@/components/i18n/SectionMessages";
import { MetaPixel } from "@/components/marketing/MetaPixel";
import {
  META_PIXEL_CONNECT_ORIGIN,
  META_PIXEL_SCRIPT_ORIGIN,
  metaPixelNoscriptSrc
} from "@/lib/marketing/meta-pixel";

/**
 * The `(marketing)` route group does two things. These pages share the public
 * nav, footer, contact, and pricing client components, and this layout ships
 * their translation namespaces without dragging the dashboard, admin, or
 * email catalogs along (see src/i18n/client-messages.ts). It is also where
 * the Meta Pixel mounts for ordinary marketing pages. The Get Started page
 * (`/onboard`) mounts the same pixel itself so a visit there can send Lead.
 * The signed-in product, admin, the rest of onboarding, auth, and tokenized
 * customer links never load it. The group changes no URLs.
 *
 * A page belongs here if it renders MarketingNav/MarketingFooter or another
 * client component using `marketing.*` translations. That now includes the
 * legal pages (privacy, terms, security): LegalPage renders the shared
 * chrome, whose client components need this provider. Server-side
 * translation calls are unaffected either way, they read the request config.
 *
 * The noscript image is rendered here, not inside MetaPixel, because that
 * component suspends on useSearchParams. A fallback of null would leave
 * no-JS visitors with no pixel. The image URL does not include the page
 * address. Referrer-Policy strips the path on the cross-origin request.
 */
export default function MarketingLayout({
  children
}: {
  children: React.ReactNode;
}) {
  return (
    <SectionMessages section="marketing">
      {/* React hoists these into the document head. The script host is on
          the load path; the beacon host is the PageView request. */}
      <link rel="preconnect" href={META_PIXEL_SCRIPT_ORIGIN} />
      <link rel="dns-prefetch" href={META_PIXEL_CONNECT_ORIGIN} />
      <Suspense fallback={null}>
        <MetaPixel />
      </Suspense>
      <noscript>
        {/* next/image would proxy this through the optimizer, so Meta would
            never see the PageView request. It has to be the raw pixel URL. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          alt=""
          height={1}
          width={1}
          style={{ display: "none" }}
          src={metaPixelNoscriptSrc()}
        />
      </noscript>
      {children}
    </SectionMessages>
  );
}
