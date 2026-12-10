/**
 * Per-page branding helpers: logo variants by shape and theme, brand
 * colors, document metadata, and the owner-written confirmation/reminder
 * copy with its placeholders.
 *
 * The concrete example is the real second page in HQ (Fillrate, slug
 * fillrate, gold #C6A34F on ink #0B0B09 with cream #F3EFE6). Nothing here
 * hardcodes it: every helper takes the page's own values, and a page with
 * nothing set reads exactly as today.
 */
import { describe, expect, it } from "vitest";

import {
  bookingClockLabel,
  bookingCopyError,
  bookingDateLabel,
  bookingPageDocumentMetadata,
  isBookingFaviconUrl,
  isBrandHexColor,
  isReplyToEmail,
  brandSurfaceStyle,
  pageLogoUrl,
  readableTextColor,
  renderBookingCopy,
  relativeDayLabel,
  themeForBackground,
  themeParchmentStyle,
  type BookingCopyVars
} from "@/lib/booking-page/branding";

const FILLRATE = {
  brand_name: "Fillrate",
  slug: "fillrate",
  logo_url: "https://cdn.example.com/fillrate-square-dark.png",
  logo_url_light: "https://cdn.example.com/fillrate-square-light.png",
  logo_url_wide: "https://cdn.example.com/fillrate-wide-dark.png",
  logo_url_wide_light: "https://cdn.example.com/fillrate-wide-light.png",
  brand_primary_color: "#C6A34F",
  brand_text_color: "#0B0B09",
  brand_background_color: "#F3EFE6"
};

/** Brand fields the public metadata exposes, or null when the page has no brand. */
function brandFields(page: Record<string, unknown>, meetingName?: string) {
  const meta = bookingPageDocumentMetadata(page as never, "Fillrate", meetingName);
  if (!meta.applicationName) return null;
  const images = meta.openGraph?.images;
  const first = Array.isArray(images) ? images[0] : undefined;
  const url = first && typeof first === "object" && "url" in first ? String(first.url) : null;
  const title =
    meta.title && typeof meta.title === "object" && "absolute" in meta.title ? meta.title.absolute : "";
  return {
    brandName: meta.applicationName,
    title,
    description: meta.description,
    imageUrl: url === "/opengraph-image" ? null : url
  };
}

function plainPageMeta(displayName: string, meetingName?: string) {
  const meta = bookingPageDocumentMetadata(
    { brand_name: null, description: null } as never,
    displayName,
    meetingName
  );
  return { title: meta.title, description: meta.description };
}

const VARS: BookingCopyVars = {
  date: "Monday, July 27, 2026",
  time: "9:00 AM MST",
  timezone: "America/Phoenix",
  relativeTime: "tomorrow",
  meetingLink: "https://zoom.example.com/j/1",
  rescheduleLink: "https://www.newcoworker.com/book/manage/ncbm_abc"
};

describe("pageLogoUrl", () => {
  it("picks the matching variant for each shape and theme", () => {
    expect(pageLogoUrl(FILLRATE as never, "square", "dark")).toBe(
      "https://cdn.example.com/fillrate-square-dark.png"
    );
    expect(pageLogoUrl(FILLRATE as never, "square", "light")).toBe(
      "https://cdn.example.com/fillrate-square-light.png"
    );
    expect(pageLogoUrl(FILLRATE as never, "wide", "dark")).toBe(
      "https://cdn.example.com/fillrate-wide-dark.png"
    );
    expect(pageLogoUrl(FILLRATE as never, "wide", "light")).toBe(
      "https://cdn.example.com/fillrate-wide-light.png"
    );
  });

  it("cascades to the base logo when a variant is missing, and to null when there is no logo", () => {
    // Only the base logo set: every variant reads as it.
    const baseOnly = { ...FILLRATE, logo_url_light: null, logo_url_wide: null, logo_url_wide_light: null };
    expect(pageLogoUrl(baseOnly as never, "wide", "light")).toBe(
      "https://cdn.example.com/fillrate-square-dark.png"
    );
    // A wide light logo falls back to the square light, then the wide dark,
    // then the base, in that order.
    const noWideLight = { ...FILLRATE, logo_url_wide_light: null };
    expect(pageLogoUrl(noWideLight as never, "wide", "light")).toBe(
      "https://cdn.example.com/fillrate-square-light.png"
    );
    const noLightAtAll = { ...FILLRATE, logo_url_light: null, logo_url_wide_light: null };
    expect(pageLogoUrl(noLightAtAll as never, "wide", "light")).toBe(
      "https://cdn.example.com/fillrate-wide-dark.png"
    );
    // Square on a light page with no light logo, and wide on a dark page
    // with no wide logo, both read as the base square.
    expect(pageLogoUrl(baseOnly as never, "square", "light")).toBe(
      "https://cdn.example.com/fillrate-square-dark.png"
    );
    expect(pageLogoUrl(baseOnly as never, "wide", "dark")).toBe(
      "https://cdn.example.com/fillrate-square-dark.png"
    );
    // A page with no logo at all has no variant either.
    expect(
      pageLogoUrl(
        { logo_url: null, logo_url_light: null, logo_url_wide: null, logo_url_wide_light: null } as never,
        "wide",
        "light"
      )
    ).toBeNull();
    // A blank logo reads as unset.
    expect(pageLogoUrl({ ...FILLRATE, logo_url: "   " } as never, "square", "dark")).toBeNull();
  });
});

describe("themeForBackground", () => {
  it("reads light for cream, dark for ink, and dark when unset", () => {
    expect(themeForBackground("#F3EFE6")).toBe("light");
    expect(themeForBackground("#0B0B09")).toBe("dark");
    expect(themeForBackground("#C6A34F")).toBe("light");
    expect(themeForBackground(null)).toBe("dark");
    expect(themeForBackground("")).toBe("dark");
    expect(themeForBackground("not-a-color")).toBe("dark");
  });
});

describe("readableTextColor", () => {
  it("reads black on a light background and white on a dark one", () => {
    expect(readableTextColor("#F3EFE6")).toBe("#000000");
    expect(readableTextColor("#FFFFFF")).toBe("#000000");
    expect(readableTextColor("#C6A34F")).toBe("#000000");
    expect(readableTextColor("#0B0B09")).toBe("#FFFFFF");
    expect(readableTextColor("#000000")).toBe("#FFFFFF");
  });

  it("reads white when the background is unset or unparsable", () => {
    expect(readableTextColor(null)).toBe("#FFFFFF");
    expect(readableTextColor(undefined)).toBe("#FFFFFF");
    expect(readableTextColor("not-a-color")).toBe("#FFFFFF");
  });

  it("splits at the same 0.5 luminance cut as the theme picker", () => {
    expect(readableTextColor("#808080")).toBe("#000000");
    expect(readableTextColor("#7F7F7F")).toBe("#FFFFFF");
  });
});

describe("brandSurfaceStyle", () => {
  // The copy-color cases live here now: brandCopyColor is module-private
  // (its only caller is brandSurfaceStyle), so its behavior is pinned
  // through the style object's color field, not directly.
  it("sets the parchment variable to the readable color on a light background", () => {
    expect(brandSurfaceStyle({ text: null, background: "#F3EFE6" })).toEqual({
      backgroundColor: "#F3EFE6",
      color: "#000000",
      "--parchment": "#000000"
    });
  });

  it("sets the parchment variable to the readable color on a dark background", () => {
    expect(brandSurfaceStyle({ text: null, background: "#0B0B09" })).toEqual({
      backgroundColor: "#0B0B09",
      color: "#FFFFFF",
      "--parchment": "#FFFFFF"
    });
  });

  it("carries the owner's text color into the parchment variable when set", () => {
    expect(brandSurfaceStyle({ text: "#123456", background: "#F3EFE6" })).toEqual({
      backgroundColor: "#F3EFE6",
      color: "#123456",
      "--parchment": "#123456"
    });
  });

  it("picks the copy color by contrast when the text color is omitted", () => {
    expect(brandSurfaceStyle({ background: "#F3EFE6" })).toEqual({
      backgroundColor: "#F3EFE6",
      color: "#000000",
      "--parchment": "#000000"
    });
  });

  it("sets only the copy color when no background is set", () => {
    expect(brandSurfaceStyle({ text: "#123456", background: null })).toEqual({
      color: "#123456",
      "--parchment": "#123456"
    });
  });

  it("reads as the default palette when nothing is set", () => {
    expect(brandSurfaceStyle(null)).toBeUndefined();
    expect(brandSurfaceStyle(undefined)).toBeUndefined();
    expect(brandSurfaceStyle({})).toBeUndefined();
    expect(brandSurfaceStyle({ text: "", background: "" })).toBeUndefined();
  });

  it("sets only the background when the copy color is blank", () => {
    expect(brandSurfaceStyle({ text: null, background: "   " })).toEqual({
      backgroundColor: "   "
    });
  });

  it("sets no copy color for a whitespace-only text color", () => {
    expect(brandSurfaceStyle({ text: "   ", background: "" })).toEqual({});
  });
});

describe("themeParchmentStyle", () => {
  it("restores the theme parchment, not the panel override", () => {
    expect(themeParchmentStyle).toEqual({ "--parchment": "var(--parchment-theme)" });
  });
});

describe("bookingPageMeta", () => {
  it("names the brand in the title and description", () => {
    expect(plainPageMeta("Fillrate")).toEqual({
      title: "Book a call | Fillrate",
      description: "Book a call with Fillrate"
    });
    expect(plainPageMeta("Fillrate", "Fillrate Fit Call")).toEqual({
      title: "Book Fillrate Fit Call | Fillrate",
      description: "Book Fillrate Fit Call with Fillrate"
    });
  });
});

describe("bookingPageBrandMeta", () => {
  it("brands a meeting page: absolute title, page description, wide logo", () => {
    expect(
      brandFields(
        {
          ...FILLRATE,
          description: "Book a fit call with Fillrate's AI team."
        } as never,
        "Fillrate Fit Call"
      )
    ).toEqual({
      brandName: "Fillrate",
      title: "Fillrate Fit Call | Fillrate",
      description: "Book a fit call with Fillrate's AI team.",
      imageUrl: "https://cdn.example.com/fillrate-wide-light.png"
    });
  });

  it("uses the on-light wide lockup on cream and the on-dark lockup on ink", () => {
    const onLight = "https://fillrate.media/assets/brand/fillrate-lockup-gold-onlight-1600.png";
    const onDark = "https://fillrate.media/assets/brand/fillrate-lockup-gold-ondark-1600.png";
    const page = {
      ...FILLRATE,
      logo_url_wide: onDark,
      logo_url_wide_light: onLight,
      brand_background_color: "#F3EFE6"
    };
    expect(brandFields(page as never)?.imageUrl).toBe(onLight);
    expect(
      brandFields({ ...page, brand_background_color: "#0B0B09" } as never)?.imageUrl
    ).toBe(onDark);
    // An unset background reads dark, same as the visible header.
    expect(
      brandFields({ ...page, brand_background_color: null } as never)?.imageUrl
    ).toBe(onDark);
    expect(
      brandFields({ ...page, brand_background_color: "   " } as never)?.imageUrl
    ).toBe(onDark);
  });

  it("falls back through the light logos, then the dark logos, then to no image", () => {
    expect(
      brandFields({ ...FILLRATE, logo_url_wide_light: null } as never)?.imageUrl
    ).toBe("https://cdn.example.com/fillrate-square-light.png");
    expect(
      brandFields(
        { ...FILLRATE, logo_url_wide_light: null, logo_url_light: null } as never
      )?.imageUrl
    ).toBe("https://cdn.example.com/fillrate-wide-dark.png");
    expect(
      brandFields(
        {
          ...FILLRATE,
          logo_url_wide_light: null,
          logo_url_light: null,
          logo_url_wide: null
        } as never
      )?.imageUrl
    ).toBe("https://cdn.example.com/fillrate-square-dark.png");
    expect(
      brandFields(
        {
          ...FILLRATE,
          logo_url_wide_light: null,
          logo_url_light: null,
          logo_url_wide: null,
          logo_url: null
        } as never
      )?.imageUrl
    ).toBeNull();
    expect(
      brandFields(
        {
          ...FILLRATE,
          logo_url_wide_light: "   ",
          logo_url_light: "   ",
          logo_url_wide: "   ",
          logo_url: "   "
        } as never
      )?.imageUrl
    ).toBeNull();
  });

  it("keeps the dark wide logo on a dark background even when light logos are set", () => {
    expect(
      brandFields({ ...FILLRATE, brand_background_color: "#0B0B09" } as never)?.imageUrl
    ).toBe("https://cdn.example.com/fillrate-wide-dark.png");
    expect(
      brandFields(
        { ...FILLRATE, brand_background_color: "#0B0B09", logo_url_wide: null } as never
      )?.imageUrl
    ).toBe("https://cdn.example.com/fillrate-square-dark.png");
  });

  it("names the menu page 'Book a call' and falls back to the standard description", () => {
    expect(brandFields(FILLRATE as never)).toEqual({
      brandName: "Fillrate",
      title: "Book a call | Fillrate",
      description: "Book a call with Fillrate",
      imageUrl: "https://cdn.example.com/fillrate-wide-light.png"
    });
    expect(
      brandFields({ ...FILLRATE, description: "   " } as never, "Fillrate Fit Call")
    ).toMatchObject({ description: "Book Fillrate Fit Call with Fillrate" });
  });

  it("returns null when the page has no brand", () => {
    expect(brandFields({ ...FILLRATE, brand_name: null } as never)).toBeNull();
    expect(brandFields({ ...FILLRATE, brand_name: "   " } as never)).toBeNull();
    expect(brandFields({} as never)).toBeNull();
  });

  it("trims a padded brand name, meeting name, and logo URLs", () => {
    expect(
      brandFields(
        {
          ...FILLRATE,
          brand_name: "  Fillrate  ",
          logo_url_wide_light: "  https://cdn.example.com/wide-light.png  "
        } as never,
        "  Fillrate Fit Call  "
      )
    ).toEqual({
      brandName: "Fillrate",
      title: "Fillrate Fit Call | Fillrate",
      description: "Book Fillrate Fit Call with Fillrate",
      imageUrl: "https://cdn.example.com/wide-light.png"
    });
  });
});

describe("booking page favicon", () => {
  const png = "https://cdn.example.com/favicon.png";
  const svg = "https://cdn.example.com/brand/mark.svg";

  it("accepts https png, svg, ico, and webp, including a query and mixed case", () => {
    expect(isBookingFaviconUrl(png)).toBe(true); // pragma: allowlist secret
    expect(isBookingFaviconUrl(svg)).toBe(true); // pragma: allowlist secret
    expect(isBookingFaviconUrl("https://cdn.example.com/favicon.ico")).toBe(true); // pragma: allowlist secret
    expect(isBookingFaviconUrl("https://cdn.example.com/favicon.webp")).toBe(true); // pragma: allowlist secret
    expect(isBookingFaviconUrl("https://cdn.example.com/favicon.PNG?v=2")).toBe(true); // pragma: allowlist secret
    expect(isBookingFaviconUrl("https://cdn.example.com/favicon.SVG#icon")).toBe(true); // pragma: allowlist secret
  });

  it("rejects non-https schemes, credentials, other extensions, whitespace, and overlong URLs", () => {
    expect(isBookingFaviconUrl("http://cdn.example.com/favicon.png")).toBe(false);
    expect(isBookingFaviconUrl("javascript:alert(1)")).toBe(false);
    expect(isBookingFaviconUrl("JavaScript:alert(1)")).toBe(false);
    expect(isBookingFaviconUrl("data:image/png;base64,aaaa")).toBe(false);
    expect(isBookingFaviconUrl("ftp://cdn.example.com/favicon.png")).toBe(false);
    expect(isBookingFaviconUrl("https://user:pass@cdn.example.com/favicon.png")).toBe(false);
    expect(isBookingFaviconUrl("https://:pass@cdn.example.com/favicon.png")).toBe(false);
    expect(isBookingFaviconUrl("https://cdn.example.com/favicon.gif")).toBe(false);
    expect(isBookingFaviconUrl("https://cdn.example.com/favicon.html")).toBe(false);
    expect(isBookingFaviconUrl("https://cdn.example.com/favicon")).toBe(false);
    expect(isBookingFaviconUrl("not a url")).toBe(false);
    expect(isBookingFaviconUrl("https://[")).toBe(false);
    expect(isBookingFaviconUrl("https://cdn.example.com/fav icon.png")).toBe(false);
    expect(isBookingFaviconUrl(`https://cdn.example.com/${"a".repeat(480)}.png`)).toBe(false);
  });

  it("emits icon and shortcut for a usable favicon, and omits icons otherwise", () => {
    const page = { ...FILLRATE, description: "Book a fit call.", favicon_url: `  ${png}  ` };
    expect(bookingPageDocumentMetadata(page as never, "Fillrate").icons).toEqual({
      icon: png,
      shortcut: [png]
    });
    expect(
      bookingPageDocumentMetadata({ ...page, favicon_url: `  ${svg}  ` } as never, "Fillrate").icons
    ).toEqual({ icon: svg, shortcut: [svg] });
    for (const favicon_url of [null, undefined, "", "   ", "javascript:alert(1)", "http://cdn.example.com/favicon.png"]) {
      expect(
        bookingPageDocumentMetadata({ ...page, favicon_url } as never, "Fillrate").icons
      ).toBeUndefined();
    }
    // An unbranded page still gets the favicon, and still has no social card.
    const plain = bookingPageDocumentMetadata(
      { ...page, brand_name: null, favicon_url: png } as never,
      "Acme Plumbing"
    );
    expect(plain.icons).toEqual({ icon: png, shortcut: [png] });
    expect("openGraph" in plain).toBe(false);
    expect("twitter" in plain).toBe(false);
    expect(plain.title).toBe("Book a call | Acme Plumbing");
  });
});

describe("booking copy placeholders", () => {
  it("renders every placeholder, and leaves no braces behind", () => {
    const out = renderBookingCopy(
      "Hi, your {date} at {time} ({timezone}) is {relativeTime}. Join: {meetingLink} or move it: {rescheduleLink}",
      VARS
    );
    expect(out).toBe(
      "Hi, your Monday, July 27, 2026 at 9:00 AM MST (America/Phoenix) is tomorrow. Join: https://zoom.example.com/j/1 or move it: https://www.newcoworker.com/book/manage/ncbm_abc"
    );
    expect(out).not.toContain("{");
  });

  it("validates placeholders: unknown names and unbalanced braces are refused", () => {
    expect(bookingCopyError(null)).toBeNull();
    expect(bookingCopyError("")).toBeNull();
    expect(bookingCopyError("   ")).toBeNull();
    expect(bookingCopyError("See you {date} at {time}.")).toBeNull();
    expect(bookingCopyError("See you {dat} at {time}.")).toMatch(/dat/);
    expect(bookingCopyError("See you {date at {time}.")).toMatch(/brace/i);
    expect(bookingCopyError("See you date} at {time}.")).toMatch(/brace/i);
    expect(bookingCopyError("See you {{date}} at {time}.")).toMatch(/brace/i);
  });

  it("names the relative day from the start instant", () => {
    // Monday July 27 2026 16:00Z is 9:00 AM in America/Phoenix.
    expect(relativeDayLabel("2026-07-27T16:00:00Z", "America/Phoenix", Date.parse("2026-07-27T12:00:00Z"))).toBe("today");
    expect(relativeDayLabel("2026-07-28T16:00:00Z", "America/Phoenix", Date.parse("2026-07-27T12:00:00Z"))).toBe("tomorrow");
    expect(relativeDayLabel("2026-07-30T16:00:00Z", "America/Phoenix", Date.parse("2026-07-27T12:00:00Z"))).toBe("in 3 days");
    expect(relativeDayLabel("2026-08-03T16:00:00Z", "America/Phoenix", Date.parse("2026-07-27T12:00:00Z"))).toBe("in 1 week");
    expect(relativeDayLabel("2026-08-10T16:00:00Z", "America/Phoenix", Date.parse("2026-07-27T12:00:00Z"))).toBe("in 2 weeks");
  });

  it("formats the relative day in the booking locale, falling back to English", () => {
    const now = Date.parse("2026-07-27T12:00:00Z");
    expect(relativeDayLabel("2026-07-27T16:00:00Z", "America/Phoenix", now, "es")).toBe("hoy");
    expect(relativeDayLabel("2026-07-28T16:00:00Z", "America/Phoenix", now, "es")).toBe("mañana");
    expect(relativeDayLabel("2026-07-30T16:00:00Z", "America/Phoenix", now, "es")).toBe(
      "dentro de 3 días"
    );
    expect(relativeDayLabel("2026-08-03T16:00:00Z", "America/Phoenix", now, "es")).toBe(
      "la próxima semana"
    );
    expect(relativeDayLabel("2026-08-10T16:00:00Z", "America/Phoenix", now, "es")).toBe(
      "dentro de 2 semanas"
    );
    // English is unchanged, and anything but "es" reads as English.
    expect(relativeDayLabel("2026-07-28T16:00:00Z", "America/Phoenix", now, "en")).toBe("tomorrow");
    expect(relativeDayLabel("2026-07-28T16:00:00Z", "America/Phoenix", now)).toBe("tomorrow");
    expect(relativeDayLabel("2026-07-28T16:00:00Z", "America/Phoenix", now, "fr" as never)).toBe(
      "tomorrow"
    );
    expect(relativeDayLabel("2026-07-27T16:00:00Z", "Not/AZone", now, "es")).toBe("");
  });

  it("falls back to the plain time label when the timezone is not a real zone", () => {
    // No calendar day can be computed in a zone that does not exist, so
    // the relative label is empty rather than a wrong day.
    expect(relativeDayLabel("2026-07-27T16:00:00Z", "Not/AZone", Date.parse("2026-07-27T12:00:00Z"))).toBe(
      ""
    );
    expect(bookingClockLabel("2026-07-27T16:00:00Z", "Not/AZone", "en")).toBe(
      "2026-07-27T16:00:00Z"
    );
  });
});

describe("booking date and clock labels", () => {
  it("splits the combined time label into a date and a clock for placeholders", () => {
    // Monday July 27 2026 16:00Z is 9:00 AM in America/Phoenix.
    expect(bookingDateLabel("2026-07-27T16:00:00Z", "America/Phoenix", "en")).toBe(
      "Monday, July 27, 2026"
    );
    expect(bookingClockLabel("2026-07-27T16:00:00Z", "America/Phoenix", "en")).toContain("9:00 AM");
    expect(bookingClockLabel("2026-07-27T16:00:00Z", "America/Phoenix", "en")).toMatch(/MST/);
    expect(bookingDateLabel("2026-07-27T16:00:00Z", "Not/AZone", "en")).toBe(
      "2026-07-27T16:00:00Z"
    );
  });
});

describe("brand color and reply-to validation", () => {
  it("accepts #RRGGBB in either case, and nothing else", () => {
    expect(isBrandHexColor("#C6A34F")).toBe(true);
    expect(isBrandHexColor("#c6a34f")).toBe(true);
    expect(isBrandHexColor("#0B0B09")).toBe(true);
    expect(isBrandHexColor(null)).toBe(false);
    expect(isBrandHexColor("")).toBe(false);
    expect(isBrandHexColor("C6A34F")).toBe(false);
    expect(isBrandHexColor("#C6A34")).toBe(false);
    expect(isBrandHexColor("#C6A34FG")).toBe(false);
    expect(isBrandHexColor("gold")).toBe(false);
  });

  it("accepts a plain email address as a reply-to, and nothing else", () => {
    expect(isReplyToEmail("hello@fillrate.media")).toBe(true);
    expect(isReplyToEmail(null)).toBe(false);
    expect(isReplyToEmail("")).toBe(false);
    expect(isReplyToEmail("not-an-email")).toBe(false);
    expect(isReplyToEmail("hello@")).toBe(false);
    expect(isReplyToEmail("hello@fillrate")).toBe(false);
    expect(isReplyToEmail("hello fillrate@media.com")).toBe(false);
  });
});
