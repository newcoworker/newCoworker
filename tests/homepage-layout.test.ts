/**
 * Homepage section order from the landing-page draft: call card directly
 * under the hero, pricing after proof and education, FAQ second to last.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const PAGE = readFileSync(join(import.meta.dirname, "../src/app/(marketing)/page.tsx"), "utf8");

describe("homepage section order", () => {
  it("keeps hero, try-it, proof, education, pricing, FAQ, then the closing banner", () => {
    const markers = [
      "<HomeHero",
      'id="try-it"',
      'id="proof"',
      'id="watch"',
      'id="education"',
      'id="pricing"',
      "<PlanCards",
      'id="faq"',
      "<CtaBanner",
      "<MarketingFooter"
    ];
    let last = -1;
    for (const marker of markers) {
      const at = PAGE.indexOf(marker);
      expect(at, marker).toBeGreaterThan(last);
      last = at;
    }
  });

  it("does not put the starter price or see-pricing link in the hero", () => {
    const heroEnd = PAGE.indexOf('id="try-it"');
    const hero = PAGE.slice(0, heroEnd);
    expect(hero).not.toContain("home.startFor");
    expect(hero).not.toContain("home.seePricing");
    expect(hero).toContain("home.heroTitle");
    expect(hero).toContain("home.callAiNow");
  });

  it("sends the call and test buttons to Get Started instead of dialing", () => {
    const hero = readFileSync(join(import.meta.dirname, "../src/components/marketing/HomeHero.tsx"), "utf8");
    const banner = readFileSync(join(import.meta.dirname, "../src/components/marketing/sections.tsx"), "utf8");
    expect(PAGE).not.toContain("tel:+16023131823");
    expect(PAGE).toContain('href="/onboard"');
    expect(PAGE).toContain('metaEvent="Contact"');
    expect(PAGE).toContain('secondaryHref="/onboard"');
    expect(PAGE).toContain('secondaryMetaEvent="Contact"');
    expect(hero).toContain('href="/onboard"');
    expect(hero).toContain('metaEvent="Contact"');
    expect(hero).not.toContain("tel:");
    expect(banner).toContain('secondaryHref.startsWith("/")');
    expect(banner).toContain("metaEvent={secondaryMetaEvent}");
  });

  it("plays the homepage demo from the single swappable clip path", () => {
    const clip = readFileSync(join(import.meta.dirname, "../src/components/marketing/demo-video.ts"), "utf8");
    const hero = readFileSync(join(import.meta.dirname, "../src/components/marketing/HomeHero.tsx"), "utf8");
    expect(clip).toContain('export const DEMO_VIDEO_SRC = "/marketing/demo.mp4"');
    expect(clip).toContain("export const DEMO_VIDEO_POSTER_AT = 2");
    expect(PAGE).toContain("DEMO_VIDEO_SRC");
    expect(PAGE).toContain("<DemoPlayer");
    expect(hero).toContain('href="#watch"');
  });
});
