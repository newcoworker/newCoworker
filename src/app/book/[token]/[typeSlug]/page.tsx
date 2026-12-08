/**
 * One meeting's booking page (/book/<page>/<typeSlug>), the link an owner
 * actually shares: "here's my discovery call".
 *
 * It renders that meeting ALONE. No picker, no list, no hint that other
 * meeting types exist, exactly like a Calendly event link. That is the
 * point of the separate route: sharing a discovery-call link must never
 * expose the rest of the catalog, and a hidden ("secret") type is
 * reachable here while staying off the page's menu.
 */
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { parseBookingPageRef, parseBookingPageSlug } from "@/lib/booking-page/keys";
import { getBookingPageContext } from "@/lib/booking-page/service";
import { bookingPageBrandMeta, bookingPageMeta, DEFAULT_OPEN_GRAPH_IMAGES, DEFAULT_TWITTER_IMAGES, SITE_METADATA } from "@/lib/booking-page/branding";
import { BookingSurface, BookingUnavailable } from "@/components/booking/BookingSurface";

export const dynamic = "force-dynamic";

export async function generateMetadata({
  params
}: {
  params: Promise<{ token: string; typeSlug: string }>;
}): Promise<Metadata> {
  const t = await getTranslations("bookingPage");
  const { token, typeSlug } = await params;
  const normalizedSlug = parseBookingPageSlug(typeSlug);
  const resolved =
    parseBookingPageRef(token) && normalizedSlug ? await getBookingPageContext(token) : null;
  if (!resolved?.ok) return { title: t("metaTitle"), robots: { index: false } };
  const meeting = resolved.context.meetingTypes.find(
    (m) => m.slug === normalizedSlug && m.enabled
  );
  // A branded page carries its own brand in the metadata: an absolute
  // title (the root layout template must not append New Coworker), the
  // brand as the site and app name, and the page logo as the social
  // image. The site-wide JSON-LD stays as it is: the root layout emits
  // the Organization block for every page, not per route.
  const brand = bookingPageBrandMeta(resolved.context.page, meeting?.name);
  if (brand) {
    return {
      title: { absolute: brand.title },
      description: brand.description,
      applicationName: brand.brandName,
      appleWebApp: { ...SITE_METADATA.appleWebApp, title: brand.brandName },
      openGraph: {
        type: SITE_METADATA.openGraphType,
        title: brand.title,
        description: brand.description,
        siteName: brand.brandName,
        images: brand.imageUrl
          ? [{ url: brand.imageUrl, alt: brand.brandName }]
          : DEFAULT_OPEN_GRAPH_IMAGES
      },
      twitter: {
        card: SITE_METADATA.twitterCard,
        title: brand.title,
        description: brand.description,
        images: brand.imageUrl ? [brand.imageUrl] : DEFAULT_TWITTER_IMAGES
      },
      robots: { index: false }
    };
  }
  const meta = bookingPageMeta(resolved.context.displayName, meeting?.name);
  return { title: meta.title, description: meta.description, robots: { index: false } };
}

export default async function BookMeetingTypePage({
  params
}: {
  params: Promise<{ token: string; typeSlug: string }>;
}) {
  const { token, typeSlug } = await params;
  // Both segments fail closed on shape before any DB hit. The NORMALIZED
  // slug is what gets matched (and handed to the APIs), so a link that
  // arrives with stray case or padding resolves the same meeting instead
  // of reading as missing.
  const normalizedSlug = parseBookingPageSlug(typeSlug);
  if (!parseBookingPageRef(token) || !normalizedSlug) notFound();

  const resolved = await getBookingPageContext(token);

  const shell = (children: React.ReactNode) => (
    <main className="min-h-screen bg-deep-ink px-4 py-10">
      <div className="mx-auto w-full max-w-4xl">{children}</div>
    </main>
  );

  if (!resolved.ok) {
    return shell(
      <BookingUnavailable
        reason={resolved.detail === "calendar_not_connected" ? "provider" : "disabled"}
      />
    );
  }
  const { context } = resolved;

  // Hidden types resolve here (that is what hidden means); disabled and
  // unknown ones do not, and both get the same answer so a direct link can
  // never be used to probe what a business offers.
  const meetingType = context.meetingTypes.find(
    (t) => t.slug === normalizedSlug && t.enabled
  );
  if (!meetingType) return shell(<BookingUnavailable reason="meeting" />);

  return shell(
    <BookingSurface token={token} context={context} meetingType={meetingType} />
  );
}
