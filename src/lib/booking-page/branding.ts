/**
 * Per-page branding, pure helpers: logo variants by shape and theme,
 * brand colors, document metadata, and the owner-written confirmation /
 * reminder copy with its placeholders.
 *
 * Everything here takes the page's own values. A page with nothing set
 * reads exactly as today: the base logo, the dark theme, the platform
 * palette, the hardcoded copy.
 */

import type { Metadata } from "next";
import type { CSSProperties } from "react";

import type { BookingPageRow } from "@/lib/booking-page/db";

/** #RRGGBB, either case. */
const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

export function isBrandHexColor(value: string | null | undefined): boolean {
  return value !== null && value !== undefined && HEX_COLOR_RE.test(value.trim());
}

/**
 * Which logo variant a surface needs: "light" when the page background is
 * a light color, else "dark" (today's page is dark, so an unset background
 * reads dark). Luminance, not a name list: any owner color decides for
 * itself.
 */
export function themeForBackground(hex: string | null | undefined): "light" | "dark" {
  if (!hex) return "dark";
  const match = /^#([0-9A-Fa-f]{6})$/.exec(hex.trim());
  if (!match) return "dark";
  const n = parseInt(match[1], 16);
  const r = (n >> 16) & 0xff;
  const g = (n >> 8) & 0xff;
  const b = n & 0xff;
  // Relative luminance, 0-1. Cream #F3EFE6 is ~0.87, ink #0B0B09 ~0.03,
  // gold #C6A34F ~0.62: the 0.5 cut keeps gold on the light side.
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.5 ? "light" : "dark";
}

/**
 * Black or white, whichever reads against the given background: the same
 * 0.5 luminance cut the theme picker uses. Null or unparsable reads as
 * the default dark panel, so white.
 */
export function readableTextColor(backgroundHex: string | null | undefined): "#000000" | "#FFFFFF" {
  return themeForBackground(backgroundHex) === "light" ? "#000000" : "#FFFFFF";
}

/**
 * The copy color for a branded surface: the owner's text color when set,
 * else black or white by contrast against the background, else undefined
 * (the default palette). The parchment utilities assume a dark panel, so
 * a light brand background without this reads invisible. Module-private:
 * the only caller is brandSurfaceStyle in this file, so exporting it
 * would trip the dead-export ratchet (an export whose only caller is a
 * test).
 */
function brandCopyColor(colors: {
  text?: string | null;
  background?: string | null;
}): string | undefined {
  const text = colors.text?.trim();
  if (text) return text;
  const background = colors.background?.trim();
  if (!background) return undefined;
  return readableTextColor(background);
}

/**
 * The inline style for a branded surface (booking panel, manage card,
 * meeting-type menu): the page background, the copy color as the text
 * color, and a --parchment override so the parchment utilities inside
 * read against the brand background. Tailwind v4 @theme inline compiles
 * the parchment utilities to var(--parchment) directly, so overriding
 * --color-parchment does nothing; the variable the utilities read is
 * --parchment itself. Returns undefined when the page sets neither a
 * background nor a text color, so the surface reads as the default
 * palette.
 */
export function brandSurfaceStyle(colors: {
  text?: string | null;
  background?: string | null;
} | null | undefined): CSSProperties | undefined {
  if (!colors?.background && !colors?.text) return undefined;
  const copyColor = brandCopyColor(colors);
  return {
    ...(colors.background ? { backgroundColor: colors.background } : {}),
    ...(copyColor ? { color: copyColor, "--parchment": copyColor } : {})
  } as CSSProperties;
}

/**
 * The inline style that restores the theme parchment on a dark surface
 * inside a branded panel (form inputs, the manage appointment box), so
 * their parchment text stays on the dark surface instead of taking the
 * panel's copy color. It reads --parchment-theme, the theme's own value
 * from the root stylesheet: a self-reference (var(--parchment)) would be
 * cyclic and inherit the panel's override instead of resetting it.
 */
export const themeParchmentStyle: CSSProperties = {
  "--parchment": "var(--parchment-theme)"
} as CSSProperties;

type LogoFields = Pick<
  BookingPageRow,
  "logo_url" | "logo_url_light" | "logo_url_wide" | "logo_url_wide_light"
>;

function cleanLogo(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/**
 * One logo URL for a shape on a theme. `logo_url` is the square logo for
 * a dark background (the original column). Variants cascade toward it so
 * a page that only ever set one logo keeps working everywhere:
 * wide+light falls back to square+light, then wide+dark, then the base.
 */
export function pageLogoUrl(
  page: LogoFields,
  shape: "square" | "wide",
  theme: "light" | "dark"
): string | null {
  const base = cleanLogo(page.logo_url);
  if (shape === "square") {
    return theme === "light" ? (cleanLogo(page.logo_url_light) ?? base) : base;
  }
  if (theme === "light") {
    return (
      cleanLogo(page.logo_url_wide_light) ??
      cleanLogo(page.logo_url_light) ??
      cleanLogo(page.logo_url_wide) ??
      base
    );
  }
  return cleanLogo(page.logo_url_wide) ?? base;
}

/** Document title and description for a public page, branded per page. */
function bookingPageMeta(
  displayName: string,
  meetingName?: string | null
): { title: string; description: string } {
  const what = meetingName?.trim() ? meetingName.trim() : "a call";
  return {
    title: `Book ${what} | ${displayName}`,
    description: `Book ${what} with ${displayName}`
  };
}

/** Branded document metadata for a public booking page. */
type BookingPageBrandMeta = {
  brandName: string;
  title: string;
  description: string;
  imageUrl: string | null;
};

/**
 * The root layout's site-wide metadata values a branded booking page
 * must carry over. Next.js replaces top-level metadata keys instead of
 * deep-merging, so a branded page that sets appleWebApp, openGraph, or
 * twitter drops whatever the root layout set on those keys. The root
 * layout reads the same constant, so the two cannot drift: a branded
 * page keeps the iOS home-screen launch (capable + black-translucent
 * status bar), the website Open Graph type, and the large-image Twitter
 * card.
 */
export const SITE_METADATA = {
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent"
  },
  openGraphType: "website",
  twitterCard: "summary_large_image"
} as const;

/**
 * The root layout's default social images, the ones a branded booking
 * page must carry over when it has no logo of its own. Next.js replaces
 * openGraph and twitter instead of merging them, so a branded page that
 * sets those objects without images drops the layout's /opengraph-image
 * and /twitter-image and shares with no social image at all. The root
 * layout reads the same constants, so the two cannot drift.
 */
export const DEFAULT_OPEN_GRAPH_IMAGES: {
  url: string;
  width: number;
  height: number;
  alt: string;
}[] = [
  { url: "/opengraph-image", width: 1200, height: 630, alt: "New Coworker social preview" }
];

export const DEFAULT_TWITTER_IMAGES: string[] = ["/twitter-image"];

/**
 * Branded document metadata for a public booking page, or null when the
 * page has no brand_name set. The title is absolute (the root layout
 * template must not append New Coworker): "<meeting name> | <brand>" on a
 * meeting page, "Book a call | <brand>" on the menu. Description is the
 * page's own when set, else the usual "Book ... with ..." line. The
 * social image is the wide logo for the page background, the same choice
 * the visible header makes. A light background uses logo_url_wide_light,
 * then logo_url_light, then logo_url_wide, then logo_url. A dark or unset
 * background uses logo_url_wide, then logo_url. Null means the caller
 * falls back to the site default images. A blank brand reads as unset,
 * like bookingPageDisplayName.
 */
function bookingPageBrandMeta(
  page: Pick<
    BookingPageRow,
    | "brand_name"
    | "description"
    | "logo_url"
    | "logo_url_light"
    | "logo_url_wide"
    | "logo_url_wide_light"
    | "brand_background_color"
  >,
  meetingName?: string | null
): BookingPageBrandMeta | null {
  const brandName = page.brand_name?.trim();
  if (!brandName) return null;
  const meeting = meetingName?.trim();
  const title = meeting ? `${meeting} | ${brandName}` : `Book a call | ${brandName}`;
  const what = meeting ?? "a call";
  const description = page.description?.trim() || `Book ${what} with ${brandName}`;
  const imageUrl = pageLogoUrl(page, "wide", themeForBackground(page.brand_background_color));
  return { brandName, title, description, imageUrl };
}

const FAVICON_EXTENSION_RE = /\.(png|svg|ico|webp)$/i;

/**
 * A public booking-page favicon: https, no embedded credentials, at most
 * 500 characters, and a path ending in .png, .svg, .ico, or .webp. A
 * query string or fragment is fine. Blank is not checked here; a blank
 * value clears the column.
 */
export function isBookingFaviconUrl(value: string): boolean {
  if (value.length > 500 || /\s/.test(value)) return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  return FAVICON_EXTENSION_RE.test(parsed.pathname);
}

/**
 * Tab icons for a public booking page. A usable favicon replaces the
 * platform set, because Next.js replaces the icons key instead of
 * merging it. Null, blank, or a URL that fails isBookingFaviconUrl
 * returns undefined so the root layout's /logo-32.png set stays.
 * Module-private: bookingPageDocumentMetadata is the only caller.
 */
function bookingPageIcons(
  faviconUrl: string | null | undefined
): { icon: string; shortcut: string[] } | undefined {
  const url = faviconUrl?.trim();
  if (!url || !isBookingFaviconUrl(url)) return undefined;
  return { icon: url, shortcut: [url] };
}

/**
 * Document metadata for /book/<page> and /book/<page>/<event>. A branded
 * page carries an absolute title, the brand as the site and app name,
 * and the background-matched logo as the social image. A page with no
 * brand keeps the usual "Book ... | <display name>" title and leaves
 * openGraph and twitter to the root layout. Either way, a usable
 * favicon_url replaces the platform icons; an unset one does not, so
 * the root layout's icons stay.
 */
export function bookingPageDocumentMetadata(
  page: Pick<
    BookingPageRow,
    | "brand_name"
    | "description"
    | "logo_url"
    | "logo_url_light"
    | "logo_url_wide"
    | "logo_url_wide_light"
    | "brand_background_color"
    | "favicon_url"
  >,
  displayName: string,
  meetingName?: string | null
): Metadata {
  const icons = bookingPageIcons(page.favicon_url);
  const brand = bookingPageBrandMeta(page, meetingName);
  const iconMeta = icons ? { icons } : {};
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
      ...iconMeta,
      robots: { index: false }
    };
  }
  const meta = bookingPageMeta(displayName, meetingName);
  return {
    title: meta.title,
    description: meta.description,
    ...iconMeta,
    robots: { index: false }
  };
}

/** The placeholders owner-written copy may use. Module-private: the only
callers are the validators in this file, so exporting it would trip the
dead-export ratchet (an export whose only caller is a test). */
const BOOKING_COPY_PLACEHOLDERS = [
  "date",
  "time",
  "timezone",
  "relativeTime",
  "meetingLink",
  "rescheduleLink"
] as const;

export type BookingCopyVars = {
  date: string;
  time: string;
  timezone: string;
  relativeTime: string;
  meetingLink: string;
  rescheduleLink: string;
};

/**
 * The problem with owner-written copy, or null when it is usable. Blank
 * reads as usable (blank means "use the hardcoded copy", not an error).
 * Unknown placeholders and unbalanced braces are refused so a typo can
 * never reach a visitor as literal `{dat}`.
 */
export function bookingCopyError(template: string | null | undefined): string | null {
  if (!template || !template.trim()) return null;
  const used = [...template.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]);
  for (const name of used) {
    if (!(BOOKING_COPY_PLACEHOLDERS as readonly string[]).includes(name)) {
      return (
        `Unknown placeholder {${name}}: use one of ` +
        BOOKING_COPY_PLACEHOLDERS.map((p) => `{${p}}`).join(", ")
      );
    }
  }
  // Whatever braces are left after the valid placeholders came out are
  // a typo: a missing close, a stray close, or a doubled brace.
  const stripped = template.replace(/\{[^{}]*\}/g, "");
  if (stripped.includes("{") || stripped.includes("}")) {
    return "Custom text has an unbalanced brace: every {placeholder} needs its closing }";
  }
  return null;
}

/** Fill the placeholders. Assumes the template passed validation. */
export function renderBookingCopy(template: string, vars: BookingCopyVars): string {
  let out = template;
  for (const name of BOOKING_COPY_PLACEHOLDERS) {
    out = out.split(`{${name}}`).join(vars[name]);
  }
  return out;
}

/** Calendar day of an instant in a zone, as [year, month, day]. */
function dayParts(iso: string, timeZone: string): [number, number, number] | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "numeric",
      day: "numeric"
    }).formatToParts(new Date(iso));
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
    return [get("year"), get("month"), get("day")];
  } catch {
    return null;
  }
}

/**
 * "today", "tomorrow", "in N days", "in N weeks": the relative time a
 * visitor reads at a glance. Days are counted on the business calendar,
 * not UTC, so a 9 AM Phoenix booking never reads as tomorrow at midnight.
 * In the booking's locale ("es" renders "hoy", "mañana", "dentro de 3
 * días", "la próxima semana"); anything but "es" reads as English, and
 * the English strings stay exactly as they were.
 */
export function relativeDayLabel(
  startIso: string,
  timeZone: string,
  nowMs: number,
  locale: "en" | "es" = "en"
): string {
  const start = dayParts(startIso, timeZone);
  const now = dayParts(new Date(nowMs).toISOString(), timeZone);
  if (!start || !now) return "";
  const days =
    Math.round(
      (Date.UTC(start[0], start[1] - 1, start[2]) - Date.UTC(now[0], now[1] - 1, now[2])) /
        (24 * 60 * 60 * 1000)
    );
  if (locale !== "es") {
    if (days <= 0) return "today";
    if (days === 1) return "tomorrow";
    if (days < 7) return `in ${days} days`;
    const weeks = Math.floor(days / 7);
    return weeks === 1 ? "in 1 week" : `in ${weeks} weeks`;
  }
  const relative = new Intl.RelativeTimeFormat("es-US", { numeric: "auto" });
  if (days <= 0) return relative.format(0, "day");
  if (days === 1) return relative.format(1, "day");
  if (days < 7) return relative.format(days, "day");
  return relative.format(Math.floor(days / 7), "week");
}

/** "Monday, July 27, 2026" in the business zone, for the {date} placeholder. */
export function bookingDateLabel(
  startIso: string,
  timeZone: string,
  locale: "en" | "es"
): string {
  try {
    return new Intl.DateTimeFormat(locale === "es" ? "es-US" : "en-US", {
      timeZone,
      weekday: "long",
      month: "long",
      day: "numeric",
      year: "numeric"
    }).format(new Date(startIso));
  } catch {
    return startIso;
  }
}

/** "9:00 AM MST" in the business zone, for the {time} placeholder. */
export function bookingClockLabel(
  startIso: string,
  timeZone: string,
  locale: "en" | "es"
): string {
  try {
    return new Intl.DateTimeFormat(locale === "es" ? "es-US" : "en-US", {
      timeZone,
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short"
    }).format(new Date(startIso));
  } catch {
    return startIso;
  }
}

/** "hello@fillrate.media" shape: one @, a dot in the domain, no spaces. */
export function isReplyToEmail(value: string | null | undefined): boolean {
  if (!value) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}
