/**
 * Branded metadata on the public booking pages: the [token] menu and the
 * [token]/[typeSlug] meeting page carry the page's own brand in the
 * document title (absolute, so the root layout template never appends New
 * Coworker), openGraph/twitter, applicationName and appleWebApp.title,
 * with the wide logo for the page background as the social image (the
 * light lockup on a light background). A set favicon_url replaces the
 * platform icons. Pages without a brand keep exactly today's metadata,
 * except a favicon when one is set.
 *
 * The routes' generateMetadata is called directly with a mocked context,
 * matching tests/onboard-metadata.test.ts. The default exports are never
 * rendered here; BookingSurface and Link are stubbed so importing the
 * route modules stays hermetic.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

vi.mock("next-intl/server", () => ({
  getTranslations: vi.fn(async () => (key: string) => `t:${key}`),
  getLocale: vi.fn(async () => "en"),
  getMessages: vi.fn(async () => ({}))
}));

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("notFound");
  }
}));

vi.mock("next/link", async () => {
  const React = await import("react");
  return {
    default: (props: { href: string; children?: ReactNode; className?: string }) =>
      React.createElement("a", { href: props.href, className: props.className }, props.children)
  };
});

vi.mock("@/components/booking/BookingSurface", () => ({
  BookingSurface: () => null,
  BookingUnavailable: () => null
}));

vi.mock("@/lib/booking-page/service", () => ({
  getBookingPageContext: vi.fn()
}));

vi.mock("@/lib/booking-page/keys", () => ({
  parseBookingPageRef: vi.fn(() => true),
  parseBookingPageSlug: vi.fn((slug: string) => slug)
}));

vi.mock("@/lib/booking-page/meeting-types", () => ({
  visibleMeetingTypes: (types: unknown[]) => types
}));

import { getBookingPageContext } from "@/lib/booking-page/service";
import { generateMetadata as menuMetadata } from "@/app/book/[token]/page";
import { generateMetadata as typeMetadata } from "@/app/book/[token]/[typeSlug]/page";

const mockGetContext = vi.mocked(getBookingPageContext);

const MEETING = { slug: "fit-call", name: "Fillrate Fit Call", enabled: true };

const BRANDED_PAGE = {
  brand_name: "Fillrate",
  logo_url: "https://cdn.example.com/fillrate-square-dark.png",
  logo_url_wide: "https://cdn.example.com/fillrate-wide-dark.png",
  description: "Book a fit call with Fillrate's AI team."
};

const UNBRANDED_PAGE = {
  brand_name: null,
  logo_url: null,
  logo_url_wide: null,
  description: null
};

function contextFor(page: Record<string, unknown>, meetingTypes: unknown[] = [MEETING]) {
  return {
    ok: true,
    context: {
      displayName: (page.brand_name as string | undefined)?.trim() || "Acme Plumbing",
      page,
      meetingTypes
    }
  } as never;
}

describe("booking page brand metadata", () => {
  beforeEach(() => {
    mockGetContext.mockReset();
  });

  describe("meeting page (/book/<page>/<typeSlug>)", () => {
    it("brands a meeting page: absolute title, page description, wide logo", async () => {
      mockGetContext.mockResolvedValue(contextFor(BRANDED_PAGE));
      const meta = await typeMetadata({
        params: Promise.resolve({ token: "fillrate", typeSlug: "fit-call" })
      });
      expect(meta).toEqual({
        title: { absolute: "Fillrate Fit Call | Fillrate" },
        description: "Book a fit call with Fillrate's AI team.",
        applicationName: "Fillrate",
        appleWebApp: {
          capable: true,
          title: "Fillrate",
          statusBarStyle: "black-translucent"
        },
        openGraph: {
          type: "website",
          title: "Fillrate Fit Call | Fillrate",
          description: "Book a fit call with Fillrate's AI team.",
          siteName: "Fillrate",
          images: [{ url: "https://cdn.example.com/fillrate-wide-dark.png", alt: "Fillrate" }]
        },
        twitter: {
          card: "summary_large_image",
          title: "Fillrate Fit Call | Fillrate",
          description: "Book a fit call with Fillrate's AI team.",
          images: ["https://cdn.example.com/fillrate-wide-dark.png"]
        },
        robots: { index: false }
      });
    });

    it("pins the full appleWebApp object on both routes", async () => {
      // Next.js replaces top-level metadata keys instead of deep-merging,
      // so a branded page that sets only appleWebApp.title drops the root
      // layout's capable + statusBarStyle and the iOS home-screen launch
      // loses standalone mode. The full object is pinned here, and the
      // same root-layout fields are carried over on openGraph/twitter.
      mockGetContext.mockResolvedValue(contextFor(BRANDED_PAGE));
      const meeting = await typeMetadata({
        params: Promise.resolve({ token: "fillrate", typeSlug: "fit-call" })
      });
      expect(meeting.appleWebApp).toEqual({
        capable: true,
        title: "Fillrate",
        statusBarStyle: "black-translucent"
      });
      expect(meeting.openGraph).toMatchObject({ type: "website" });
      expect(meeting.twitter).toMatchObject({ card: "summary_large_image" });

      const menu = await menuMetadata({
        params: Promise.resolve({ token: "fillrate" })
      });
      expect(menu.appleWebApp).toEqual({
        capable: true,
        title: "Fillrate",
        statusBarStyle: "black-translucent"
      });
      expect(menu.openGraph).toMatchObject({ type: "website" });
      expect(menu.twitter).toMatchObject({ card: "summary_large_image" });
    });

    it("falls back to the square logo, then to the site default image", async () => {
      mockGetContext.mockResolvedValue(
        contextFor({ ...BRANDED_PAGE, logo_url_wide: null })
      );
      const square = await typeMetadata({
        params: Promise.resolve({ token: "fillrate", typeSlug: "fit-call" })
      });
      expect(square.openGraph).toMatchObject({
        images: [{ url: "https://cdn.example.com/fillrate-square-dark.png", alt: "Fillrate" }]
      });
      expect(square.twitter).toMatchObject({
        images: ["https://cdn.example.com/fillrate-square-dark.png"]
      });

      mockGetContext.mockResolvedValue(
        contextFor({ ...BRANDED_PAGE, logo_url_wide: null, logo_url: null })
      );
      const none = await typeMetadata({
        params: Promise.resolve({ token: "fillrate", typeSlug: "fit-call" })
      });
      // No logo means the site default image, not no image at all:
      // Next.js replaces openGraph/twitter instead of merging them, so
      // omitting images here would drop the root layout's defaults and
      // shares of the page would have no social image.
      expect(none.openGraph).toMatchObject({
        images: [
          {
            url: "/opengraph-image",
            width: 1200,
            height: 630,
            alt: "New Coworker social preview"
          }
        ]
      });
      expect(none.twitter).toMatchObject({ images: ["/twitter-image"] });
      expect(none.openGraph?.siteName).toBe("Fillrate");
    });

    it("brands an unknown meeting as the menu page, not the platform", async () => {
      mockGetContext.mockResolvedValue(contextFor(BRANDED_PAGE));
      const meta = await typeMetadata({
        params: Promise.resolve({ token: "fillrate", typeSlug: "nope" })
      });
      expect(meta.title).toEqual({ absolute: "Book a call | Fillrate" });
      expect(meta.openGraph?.siteName).toBe("Fillrate");
      expect(meta.applicationName).toBe("Fillrate");
    });

    it("keeps an unbranded meeting page exactly as today", async () => {
      mockGetContext.mockResolvedValue(contextFor(UNBRANDED_PAGE));
      const meta = await typeMetadata({
        params: Promise.resolve({ token: "acme", typeSlug: "fit-call" })
      });
      expect(meta).toEqual({
        title: "Book Fillrate Fit Call | Acme Plumbing",
        description: "Book Fillrate Fit Call with Acme Plumbing",
        robots: { index: false }
      });
      expect(meta.applicationName).toBeUndefined();
      expect(meta.appleWebApp).toBeUndefined();
      expect(meta.openGraph).toBeUndefined();
      expect(meta.twitter).toBeUndefined();
    });

    it("returns the fallback title when the page does not resolve", async () => {
      mockGetContext.mockResolvedValue({ ok: false, detail: "not_found" } as never);
      const meta = await typeMetadata({
        params: Promise.resolve({ token: "fillrate", typeSlug: "fit-call" })
      });
      expect(meta).toEqual({ title: "t:metaTitle", robots: { index: false } });
    });
  });

  describe("menu page (/book/<page>)", () => {
    it("brands the menu: absolute 'Book a call' title, wide logo", async () => {
      mockGetContext.mockResolvedValue(contextFor(BRANDED_PAGE));
      const meta = await menuMetadata({
        params: Promise.resolve({ token: "fillrate" })
      });
      expect(meta).toEqual({
        title: { absolute: "Book a call | Fillrate" },
        description: "Book a fit call with Fillrate's AI team.",
        applicationName: "Fillrate",
        appleWebApp: {
          capable: true,
          title: "Fillrate",
          statusBarStyle: "black-translucent"
        },
        openGraph: {
          type: "website",
          title: "Book a call | Fillrate",
          description: "Book a fit call with Fillrate's AI team.",
          siteName: "Fillrate",
          images: [{ url: "https://cdn.example.com/fillrate-wide-dark.png", alt: "Fillrate" }]
        },
        twitter: {
          card: "summary_large_image",
          title: "Book a call | Fillrate",
          description: "Book a fit call with Fillrate's AI team.",
          images: ["https://cdn.example.com/fillrate-wide-dark.png"]
        },
        robots: { index: false }
      });
    });

    it("keeps the site default image on a branded menu with no logo", async () => {
      mockGetContext.mockResolvedValue(
        contextFor({ ...BRANDED_PAGE, logo_url_wide: null, logo_url: null })
      );
      const meta = await menuMetadata({ params: Promise.resolve({ token: "fillrate" }) });
      expect(meta.openGraph).toMatchObject({
        images: [
          {
            url: "/opengraph-image",
            width: 1200,
            height: 630,
            alt: "New Coworker social preview"
          }
        ]
      });
      expect(meta.twitter).toMatchObject({ images: ["/twitter-image"] });
    });

    it("keeps an unbranded menu exactly as today", async () => {
      mockGetContext.mockResolvedValue(contextFor(UNBRANDED_PAGE));
      const meta = await menuMetadata({ params: Promise.resolve({ token: "acme" }) });
      expect(meta).toEqual({
        title: "Book a call | Acme Plumbing",
        description: "Book a call with Acme Plumbing",
        robots: { index: false }
      });
      expect(meta.applicationName).toBeUndefined();
      expect(meta.appleWebApp).toBeUndefined();
      expect(meta.openGraph).toBeUndefined();
      expect(meta.twitter).toBeUndefined();
    });

    it("returns the fallback title when the page does not resolve", async () => {
      mockGetContext.mockResolvedValue({ ok: false, detail: "not_found" } as never);
      const meta = await menuMetadata({ params: Promise.resolve({ token: "fillrate" }) });
      expect(meta).toEqual({ title: "t:metaTitle", robots: { index: false } });
    });
  });

  describe("light-background social image and favicon", () => {
    const onLight = "https://fillrate.media/assets/brand/fillrate-lockup-gold-onlight-1600.png";
    const onDark = "https://fillrate.media/assets/brand/fillrate-lockup-gold-ondark-1600.png";

    function lightPage(extra: Record<string, unknown> = {}) {
      return contextFor({
        ...BRANDED_PAGE,
        brand_background_color: "#F3EFE6",
        logo_url_light: "https://cdn.example.com/fillrate-square-light.png",
        logo_url_wide: onDark,
        logo_url_wide_light: onLight,
        ...extra
      });
    }

    it("uses the on-light lockup for og:image and twitter:image on a cream page", async () => {
      mockGetContext.mockResolvedValue(lightPage());
      const meeting = await typeMetadata({
        params: Promise.resolve({ token: "fillrate", typeSlug: "fit-call" })
      });
      expect(meeting.openGraph).toMatchObject({
        images: [{ url: onLight, alt: "Fillrate" }]
      });
      expect(meeting.twitter).toMatchObject({ images: [onLight] });
      const menu = await menuMetadata({ params: Promise.resolve({ token: "fillrate" }) });
      expect(menu.openGraph).toMatchObject({
        images: [{ url: onLight, alt: "Fillrate" }]
      });
      expect(menu.twitter).toMatchObject({ images: [onLight] });
    });

    it("keeps the on-dark lockup when the background is dark", async () => {
      mockGetContext.mockResolvedValue(
        lightPage({ brand_background_color: "#0B0B09" })
      );
      const meeting = await typeMetadata({
        params: Promise.resolve({ token: "fillrate", typeSlug: "fit-call" })
      });
      expect(meeting.openGraph).toMatchObject({
        images: [{ url: onDark, alt: "Fillrate" }]
      });
      expect(meeting.twitter).toMatchObject({ images: [onDark] });
      const menu = await menuMetadata({ params: Promise.resolve({ token: "fillrate" }) });
      expect(menu.twitter).toMatchObject({ images: [onDark] });
    });

    it("falls back to the dark lockup on a light page when light logos are unset", async () => {
      mockGetContext.mockResolvedValue(
        lightPage({ logo_url_wide_light: null, logo_url_light: null })
      );
      const meeting = await typeMetadata({
        params: Promise.resolve({ token: "fillrate", typeSlug: "fit-call" })
      });
      expect(meeting.openGraph).toMatchObject({
        images: [{ url: onDark, alt: "Fillrate" }]
      });
      expect(meeting.twitter).toMatchObject({ images: [onDark] });
    });

    it("emits a custom favicon on both routes when favicon_url is set", async () => {
      const svg = "https://cdn.example.com/fillrate.svg";
      const png = "  https://cdn.example.com/mark.png  ";
      mockGetContext.mockResolvedValue(lightPage({ favicon_url: `  ${svg}  ` }));
      const meeting = await typeMetadata({
        params: Promise.resolve({ token: "fillrate", typeSlug: "fit-call" })
      });
      expect(meeting.icons).toEqual({ icon: svg, shortcut: [svg] });
      const menu = await menuMetadata({ params: Promise.resolve({ token: "fillrate" }) });
      expect(menu.icons).toEqual({ icon: svg, shortcut: [svg] });

      mockGetContext.mockResolvedValue(contextFor({ ...UNBRANDED_PAGE, favicon_url: png }));
      const plainMeeting = await typeMetadata({
        params: Promise.resolve({ token: "acme", typeSlug: "fit-call" })
      });
      expect(plainMeeting.icons).toEqual({
        icon: "https://cdn.example.com/mark.png",
        shortcut: ["https://cdn.example.com/mark.png"]
      });
      expect(plainMeeting.title).toBe("Book Fillrate Fit Call | Acme Plumbing");
      const plainMenu = await menuMetadata({ params: Promise.resolve({ token: "acme" }) });
      expect(plainMenu.icons).toEqual({
        icon: "https://cdn.example.com/mark.png",
        shortcut: ["https://cdn.example.com/mark.png"]
      });
      expect(plainMenu.openGraph).toBeUndefined();
    });

    it("keeps the platform icons when favicon_url is unset, blank, or unsafe", async () => {
      for (const favicon_url of [
        null,
        "",
        "   ",
        "http://cdn.example.com/favicon.png",
        "javascript:alert(1)"
      ]) {
        mockGetContext.mockResolvedValue(contextFor({ ...BRANDED_PAGE, favicon_url }));
        const meeting = await typeMetadata({
          params: Promise.resolve({ token: "fillrate", typeSlug: "fit-call" })
        });
        expect(meeting.icons).toBeUndefined();
        const menu = await menuMetadata({ params: Promise.resolve({ token: "fillrate" }) });
        expect(menu.icons).toBeUndefined();
      }
      mockGetContext.mockResolvedValue(contextFor(UNBRANDED_PAGE));
      expect(
        (await typeMetadata({ params: Promise.resolve({ token: "acme", typeSlug: "fit-call" }) }))
          .icons
      ).toBeUndefined();
      expect((await menuMetadata({ params: Promise.resolve({ token: "acme" }) })).icons).toBeUndefined();
    });
  });
});
