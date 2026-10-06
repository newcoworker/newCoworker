/**
 * Marketing-site Meta Pixel. The id, the bootstrap snippet, and the
 * route-change decision live in one module so a page cannot track with a
 * second copy of the id, and so the initial PageView is not also emitted
 * by the route listener.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  META_PIXEL_CONNECT_ORIGIN,
  META_PIXEL_SCRIPT_ORIGIN,
  clearMetaPixelInitialPageView,
  decideMetaPageView,
  metaPixelBootstrapScript,
  metaPixelInitialPageViewPending,
  metaPixelLocationKey,
  metaPixelNoscriptSrc
} from "@/lib/marketing/meta-pixel";

const ROOT = join(import.meta.dirname, "..");
const PIXEL_ID = "956632320296778";

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), "utf8");
}

describe("meta pixel id", () => {
  it("bakes the committed pixel id into the bootstrap and the noscript image", () => {
    const script = metaPixelBootstrapScript();
    expect(script).toContain(`${META_PIXEL_SCRIPT_ORIGIN}/en_US/fbevents.js`);
    expect(script).toContain(`fbq('init','${PIXEL_ID}')`);
    expect(metaPixelNoscriptSrc()).toBe(
      `${META_PIXEL_CONNECT_ORIGIN}/tr?id=${PIXEL_ID}&ev=PageView&noscript=1`
    );
  });

  it("turns off the history listener, allows repeat PageViews, and sets autoconfig before init", () => {
    // The pixel's own history listener would keep firing after a visitor
    // leaves the marketing pages for the dashboard, because the script stays
    // loaded. With that listener off, fbevents treats every later PageView
    // as a duplicate of the first one in this document and drops it, so the
    // route listener's calls never leave the browser unless duplicates are
    // allowed. autoConfig would pull Events Manager settings that can collect
    // more than the PageView this install is for.
    const script = metaPixelBootstrapScript();
    const disableAt = script.indexOf("fbq.disablePushState=true");
    const allowAt = script.indexOf("fbq.allowDuplicatePageViews=true");
    const autoAt = script.indexOf(`fbq('set','autoConfig','false','${PIXEL_ID}')`);
    const initAt = script.indexOf(`fbq('init','${PIXEL_ID}')`);
    const trackAt = script.indexOf("fbq('track','PageView')");
    expect(disableAt).toBeGreaterThan(0);
    expect(allowAt).toBeGreaterThan(disableAt);
    expect(autoAt).toBeGreaterThan(allowAt);
    expect(initAt).toBeGreaterThan(autoAt);
    expect(trackAt).toBeGreaterThan(initAt);
    expect(script.indexOf("fbq('track','PageView')", trackAt + 1)).toBe(-1);
  });

  it("marks the snippet's PageView so the route listener can skip that first one", () => {
    const script = metaPixelBootstrapScript();
    const trackAt = script.indexOf("fbq('track','PageView')");
    const flagAt = script.indexOf("window.__ncwMetaPixelInitialTracked=true");
    expect(flagAt).toBeGreaterThan(trackAt);
  });

  it("accepts a digit NEXT_PUBLIC_META_PIXEL_ID and ignores anything else", async () => {
    vi.resetModules();
    process.env.NEXT_PUBLIC_META_PIXEL_ID = "1234567890123";
    const overridden = await import("@/lib/marketing/meta-pixel");
    expect(overridden.metaPixelBootstrapScript()).toContain("fbq('init','1234567890123')");
    expect(overridden.metaPixelNoscriptSrc()).toContain("id=1234567890123");

    vi.resetModules();
    process.env.NEXT_PUBLIC_META_PIXEL_ID = "not-an-id";
    const rejected = await import("@/lib/marketing/meta-pixel");
    expect(rejected.metaPixelBootstrapScript()).toContain(PIXEL_ID);
    expect(rejected.metaPixelBootstrapScript()).not.toContain("not-an-id");

    vi.resetModules();
    process.env.NEXT_PUBLIC_META_PIXEL_ID = "   ";
    const blank = await import("@/lib/marketing/meta-pixel");
    expect(blank.metaPixelBootstrapScript()).toContain(PIXEL_ID);
  });

  afterEach(() => {
    delete process.env.NEXT_PUBLIC_META_PIXEL_ID;
    vi.resetModules();
  });
});

describe("meta pixel routes", () => {
  it("counts public marketing URLs, including the Spanish mirror and query strings", () => {
    expect(metaPixelLocationKey("/", "")).toBe("/");
    expect(metaPixelLocationKey("", "")).toBe("/");
    expect(metaPixelLocationKey("pricing", "")).toBe("/pricing");
    expect(metaPixelLocationKey("/pricing/", "")).toBe("/pricing");
    expect(metaPixelLocationKey("/es", "")).toBe("/es");
    expect(metaPixelLocationKey("/es/", "")).toBe("/es");
    expect(metaPixelLocationKey("/es/pricing/", "?utm_source=facebook")).toBe(
      "/es/pricing?utm_source=facebook"
    );
    expect(metaPixelLocationKey("/blog", "page=2#section")).toBe("/blog?page=2");
    expect(metaPixelLocationKey("/privacy/data-deletion", "")).toBe("/privacy/data-deletion");
  });

  it("drops the data-deletion status page, whose query string is a confirmation code", () => {
    expect(metaPixelLocationKey("/privacy/data-deletion/status", "code=abc")).toBeNull();
    expect(metaPixelLocationKey("/privacy/data-deletion/status/", "")).toBeNull();
    expect(metaPixelLocationKey("/es/privacy/data-deletion/status", "code=abc")).toBeNull();
    expect(metaPixelLocationKey("/privacy/data-deletion/status/extra", "")).toBeNull();
    expect(metaPixelLocationKey("/privacy/data-deletion/status?code=abc", "")).toBeNull();
  });
});

describe("meta pixel pageview decision", () => {
  it("lets the snippet own the first PageView, then tracks later addresses once", () => {
    const first = decideMetaPageView({
      trackedKey: null,
      locationKey: "/pricing",
      fbqReady: true,
      initialAlreadySent: true
    });
    expect(first).toEqual({
      track: false,
      nextTrackedKey: "/pricing",
      consumeInitial: true
    });

    const repeat = decideMetaPageView({
      trackedKey: first.nextTrackedKey,
      locationKey: "/pricing",
      fbqReady: true,
      initialAlreadySent: false
    });
    expect(repeat.track).toBe(false);
    expect(repeat.nextTrackedKey).toBe("/pricing");

    const next = decideMetaPageView({
      trackedKey: "/pricing",
      locationKey: "/pricing?utm_source=facebook",
      fbqReady: true,
      initialAlreadySent: false
    });
    expect(next).toEqual({
      track: true,
      nextTrackedKey: "/pricing?utm_source=facebook",
      consumeInitial: false
    });
  });

  it("tracks a return to marketing when the snippet will not run again", () => {
    const decision = decideMetaPageView({
      trackedKey: null,
      locationKey: "/features",
      fbqReady: true,
      initialAlreadySent: false
    });
    expect(decision.track).toBe(true);
    expect(decision.nextTrackedKey).toBe("/features");
  });

  it("waits until fbq exists, and does not consume the snippet flag early", () => {
    const waiting = decideMetaPageView({
      trackedKey: null,
      locationKey: "/",
      fbqReady: false,
      initialAlreadySent: true
    });
    expect(waiting).toEqual({
      track: false,
      nextTrackedKey: null,
      consumeInitial: false
    });
  });

  it("forgets the last address on an excluded page so the next allowed page counts", () => {
    const excluded = decideMetaPageView({
      trackedKey: "/pricing",
      locationKey: null,
      fbqReady: true,
      initialAlreadySent: true
    });
    expect(excluded).toEqual({
      track: false,
      nextTrackedKey: null,
      consumeInitial: false
    });

    const again = decideMetaPageView({
      trackedKey: excluded.nextTrackedKey,
      locationKey: "/pricing",
      fbqReady: true,
      initialAlreadySent: false
    });
    expect(again.track).toBe(true);
  });

  it("reads and clears the snippet flag", () => {
    const store: Record<string, unknown> = {};
    expect(metaPixelInitialPageViewPending(store)).toBe(false);
    store.__ncwMetaPixelInitialTracked = true;
    expect(metaPixelInitialPageViewPending(store)).toBe(true);
    clearMetaPixelInitialPageView(store);
    expect(metaPixelInitialPageViewPending(store)).toBe(false);
    expect(store.__ncwMetaPixelInitialTracked).toBe(false);
  });
});

describe("meta pixel placement", () => {
  it("mounts the pixel from the marketing layout only, with next/script after hydration", () => {
    const layout = read("src/app/(marketing)/layout.tsx");
    const pixel = read("src/components/marketing/MetaPixel.tsx");
    const root = read("src/app/layout.tsx");
    const dashboard = read("src/app/dashboard/layout.tsx");
    const widget = read("src/app/widget/frame/route.ts");

    expect(layout).toContain("<MetaPixel />");
    expect(layout).toContain("<Suspense");
    expect(layout).toContain("metaPixelNoscriptSrc");
    expect(layout).toContain("META_PIXEL_SCRIPT_ORIGIN");
    expect(layout).toContain("META_PIXEL_CONNECT_ORIGIN");
    expect(layout).toContain('rel="preconnect"');
    expect(pixel).toContain('from "next/script"');
    expect(pixel).toContain('strategy="afterInteractive"');
    expect(pixel).toContain("decideMetaPageView");
    expect(pixel).toContain("metaPixelBootstrapScript");
    expect(pixel).not.toContain(PIXEL_ID);

    expect(root).not.toContain("MetaPixel");
    expect(root).not.toContain("connect.facebook.net");
    expect(dashboard).not.toContain("MetaPixel");
    expect(widget).not.toContain("MetaPixel");
  });

  it("names the pixel in the privacy policy without treating it as a product-data processor only", () => {
    const privacy = read("src/app/(marketing)/privacy/page.tsx");
    expect(privacy).toContain("Meta Pixel");
    expect(privacy).toContain("public marketing pages");
  });

  it("records the CASA drift so reassessment does not reuse the no-third-party-script answer", () => {
    const saq = read("google-oauth-assets/casa/saq-answers.md");
    const readme = read("google-oauth-assets/casa/README.md");
    expect(saq).toContain("connect.facebook.net");
    expect(saq).toContain("2026-10-06");
    expect(readme).toContain("connect.facebook.net");
  });
});
