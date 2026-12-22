/**
 * Public self-serve booking page, the durable, shareable link
 * (/book/<ncb_token>) a business hands to anyone who should book time on
 * its calendar. Fully public by design (no login, no account): the
 * unguessable capability token is the only credential, exactly like the
 * white-glove intake link. Layout mirrors the familiar two-panel booking
 * pages (business panel left, calendar and times right).
 *
 * With meeting types defined, this link is the MENU: it lists the visible
 * ones and each goes to its own /book/<page>/<typeSlug> page. One visible
 * type skips the menu (a picker of one is a dead click), and zero types is
 * the original single-calendar flow.
 */
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { parseBookingPageRef } from "@/lib/booking-page/keys";
import { getBookingPageContext } from "@/lib/booking-page/service";
import { bookingPageDocumentMetadata, brandSurfaceStyle } from "@/lib/booking-page/branding";
import { visibleMeetingTypes } from "@/lib/booking-page/meeting-types";
import { BookingSurface, BookingUnavailable } from "@/components/booking/BookingSurface";
import {
  bookingRefFromParams,
  sanitizeBookingLinkCode
} from "@/lib/booking-page/attribution";

export const dynamic = "force-dynamic";

export async function generateMetadata({
  params
}: {
  params: Promise<{ token: string }>;
}): Promise<Metadata> {
  const t = await getTranslations("bookingPage");
  const { token } = await params;
  const resolved = parseBookingPageRef(token)
    ? await getBookingPageContext(token)
    : null;
  if (!resolved?.ok) return { title: t("metaTitle"), robots: { index: false } };
  // Brand, social image (light logo on a light background), and favicon
  // live in one helper so this menu and the meeting page cannot drift.
  // The site-wide JSON-LD stays as it is: the root layout emits the
  // Organization block for every page, not per route.
  return bookingPageDocumentMetadata(resolved.context.page, resolved.context.displayName);
}

export default async function BookPage({
  params,
  searchParams
}: {
  params: Promise<{ token: string }>;
  // Repeated query params arrive as string[]; the sanitizers unwrap them.
  searchParams?: Promise<{
    ref?: string | string[];
    utm_campaign?: string | string[];
    l?: string | string[];
  }>;
}) {
  const { token } = await params;
  const query = (await searchParams) ?? {};
  const attribution = {
    bookingRef: bookingRefFromParams({ ref: query.ref, utmCampaign: query.utm_campaign }),
    bookingLinkCode: sanitizeBookingLinkCode(query.l)
  };
  const attributionQuery = new URLSearchParams({
    ...(attribution.bookingRef ? { ref: attribution.bookingRef } : {}),
    ...(attribution.bookingLinkCode ? { l: attribution.bookingLinkCode } : {})
  }).toString();
  // Fail closed without a DB hit unless the segment is a well-formed
  // capability token OR vanity slug (the two shapes are disjoint).
  if (!parseBookingPageRef(token)) notFound();

  const resolved = await getBookingPageContext(token);
  const t = await getTranslations("bookingPage");

  const shell = (children: React.ReactNode) => (
    <main className="min-h-screen bg-deep-ink px-4 py-10">
      <div className="mx-auto w-full max-w-4xl">{children}</div>
    </main>
  );

  if (!resolved.ok) {
    // A Vagaro/Calendly-resolved tenant (calendar_not_connected) books on
    // their provider's own page, which is not the same as Live being off.
    return shell(
      <BookingUnavailable
        reason={resolved.detail === "calendar_not_connected" ? "provider" : "disabled"}
      />
    );
  }
  const { context } = resolved;
  const visible = visibleMeetingTypes(context.meetingTypes);

  // Zero types is the original flow; exactly one goes straight to it.
  if (visible.length <= 1) {
    return shell(
      <BookingSurface
        token={token}
        context={context}
        meetingType={visible[0] ?? null}
        attribution={attribution}
      />
    );
  }

  // The menu panel carries the copy color and the --parchment override,
  // so the parchment copy inside reads against the brand background.
  const menuStyle = brandSurfaceStyle(context.brandColors);

  return shell(
    <div
      className="rounded-lg border border-parchment/15 bg-ink-800/60 p-6"
      style={menuStyle}
    >
      {context.headerLogoUrl ? (
        /* eslint-disable-next-line @next/next/no-img-element -- tenant logos are arbitrary remote URLs, so next/image has no host list to optimize */
        <img
          src={context.headerLogoUrl}
          alt={context.displayName}
          className="mb-3 block max-h-16 w-auto max-w-56 object-contain"
        />
      ) : null}
      <p
        className="text-xs uppercase tracking-wider text-parchment/40"
        style={context.brandColors.text ? { color: context.brandColors.text } : undefined}
      >
        {context.displayName}
      </p>
      <h1
        className="mt-2 text-xl font-bold text-parchment"
        style={context.brandColors.text ? { color: context.brandColors.text } : undefined}
      >
        {t("pickMeetingHeading")}
      </h1>
      <p className="mt-1 text-sm text-parchment/60">{t("pickMeetingSubtitle")}</p>
      <ul className="mt-5 space-y-3">
        {visible.map((type) => (
          <li key={type.id}>
            <Link
              href={`/book/${token}/${type.slug}${attributionQuery ? `?${attributionQuery}` : ""}`}
              className="block rounded-md border border-parchment/20 p-4 transition-colors hover:border-claw-green/60"
            >
              <span className="block text-base font-semibold text-parchment">{type.name}</span>
              <span className="mt-1 block text-sm text-parchment/50">
                {type.duration_minutes} {t("durationMinutes")}
              </span>
              {type.description ? (
                <span className="mt-2 block text-sm leading-relaxed text-parchment/70">
                  {type.description}
                </span>
              ) : null}
            </Link>
          </li>
        ))}
      </ul>
      {context.hidePoweredBy ? null : (
        <p className="mt-8 text-xs text-parchment/30">{t("poweredBy")}</p>
      )}
    </div>
  );
}
