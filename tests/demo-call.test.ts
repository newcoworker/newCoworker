/**
 * Homepage call buttons dial the HQ demo line, then open Get Started so
 * the existing /onboard pixel can send Lead once. The click itself must
 * not send Lead.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MARKETING_DEMO_CALL_TEL,
  demoCallOnboardPath,
  followDemoCallInBrowser
} from "@/lib/marketing/demo-call";
import { localizedMarketingHref } from "@/lib/i18n/es-routes";

const ROOT = join(import.meta.dirname, "..");

function read(path: string): string {
  return readFileSync(join(ROOT, path), "utf8");
}

describe("demo call plan", () => {
  it("dials the HQ line that the homepage used before the buttons became Get Started links", () => {
    expect(MARKETING_DEMO_CALL_TEL).toBe("tel:+16023131823");
    expect(localizedMarketingHref(MARKETING_DEMO_CALL_TEL, "es")).toBe(MARKETING_DEMO_CALL_TEL);
    expect(localizedMarketingHref(MARKETING_DEMO_CALL_TEL, "en")).toBe(MARKETING_DEMO_CALL_TEL);
  });

  it("opens English and Spanish Get Started, the only paths that send Lead", () => {
    expect(demoCallOnboardPath("en")).toBe("/onboard");
    expect(demoCallOnboardPath("es")).toBe("/es/onboard");
  });

  function browser(initial: string) {
    const assigned: string[] = [];
    let listener: (() => void) | null = null;
    let timer: { delayMs: number; fire: () => void } | null = null;
    let removes = 0;
    const document = {
      visibilityState: initial,
      addEventListener(_type: "visibilitychange", next: () => void) {
        listener = next;
      },
      removeEventListener() {
        removes += 1;
      }
    };
    const page = {
      assigned,
      document,
      setTimeout(callback: () => void, delayMs: number) {
        timer = { delayMs, fire: callback };
      },
      location: {
        assign(url: string) {
          assigned.push(url);
        }
      },
      show(state: string) {
        document.visibilityState = state;
        listener?.();
      },
      fireTimer() {
        if (!timer) throw new Error("no timer");
        const current = timer;
        current.fire();
        return current.delayMs;
      },
      removes: () => removes
    };
    return page;
  }

  it("opens Get Started once when the tab stays visible, which is the desktop tel: case", () => {
    const page = browser("visible");
    followDemoCallInBrowser("/onboard", page);

    expect(page.assigned).toEqual([]);
    page.show("prerender");
    page.show("visible");
    expect(page.assigned).toEqual([]);

    expect(page.fireTimer()).toBe(1000);
    expect(page.assigned).toEqual(["/onboard"]);
    expect(page.removes()).toBe(1);

    page.fireTimer();
    page.show("visible");
    expect(page.assigned).toEqual(["/onboard"]);
  });

  it("waits until a hidden phone tab is visible again, then opens Get Started once", () => {
    const page = browser("visible");
    followDemoCallInBrowser(demoCallOnboardPath("es"), page);

    page.show("hidden");
    expect(page.fireTimer()).toBe(1000);
    page.show("prerender");
    expect(page.assigned).toEqual([]);

    page.show("visible");
    expect(page.assigned).toEqual(["/es/onboard"]);
    expect(page.removes()).toBe(1);

    page.show("visible");
    page.fireTimer();
    expect(page.assigned).toEqual(["/es/onboard"]);
  });
});

describe("demo call click path", () => {
  const click = read("src/components/marketing/TrackedCtaLink.tsx");
  const hero = read("src/components/marketing/HomeHero.tsx");
  const page = read("src/app/(marketing)/page.tsx");
  const banner = read("src/components/marketing/sections.tsx");
  const pixel = read("src/components/marketing/MetaPixel.tsx");
  const lib = read("src/lib/marketing/demo-call.ts");

  it("keeps the tel: anchor and does not cancel it", () => {
    expect(click).toContain("MARKETING_DEMO_CALL_TEL");
    expect(click).toContain("asAnchor");
    expect(click).toContain("continueToOnboard");
    expect(click).toContain("followDemoCallInBrowser");
    expect(click).toContain("demoCallOnboardPath");
    expect(click).not.toContain("preventDefault");
  });

  it("sends Contact from the click and leaves Lead to the Get Started page", () => {
    expect(lib).not.toContain("fbq");
    expect(lib).not.toContain("metaStandardEventArgs");
    expect(click).toContain('metaStandardEventArgs("Contact"');
    expect(click).not.toContain('metaStandardEventArgs("Lead"');
    expect(pixel).toContain('metaStandardEventArgs("Lead"');
    expect(pixel).toContain("decideMetaLead");
  });

  it("uses the shared call button on the hero, the try-it card, and the closing banner", () => {
    expect(click).toContain("export function DemoCallLink");
    expect(click).toContain('event="demo_call_click"');
    expect(click).toContain('metaEvent="Contact"');
    expect(hero).toContain("<DemoCallLink");
    expect(hero).toContain('source="hero"');
    expect(hero).not.toContain('href="/onboard"');
    expect(page).toContain("<DemoCallLink");
    expect(page).toContain('source="try_it"');
    expect(page).toContain("secondaryDial");
    expect(page).not.toContain('secondaryHref=');
    expect(banner).toContain("<DemoCallLink");
    expect(banner).toContain('source="banner"');
    expect(banner).toContain("secondaryDial");
  });
});
