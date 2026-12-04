import { createRequire } from "node:module";
import { describe, it, expect, afterAll } from "vitest";
import {
  waitForForEachListSettled,
  FOREACH_LINK_APPEAR_MS
} from "../vps/aiflow-render/actions.mjs";

/**
 * forEachLink list wait against REAL Chromium (not the stub page).
 *
 * The stub-page tests in tests/aiflow-render-actions.test.ts pin the wait's
 * logic (steady counting, timeouts, never-throws). This file pins the part
 * stubs cannot: that the same helper, driven by a real Playwright page,
 * waits out a late-hydrating list and counts the FULL hydrated set, and
 * that a list that stays empty still reports 0 within budget instead of
 * hanging. The fixture pages hydrate like Clever's portal list: rows arrive
 * in batches after the shell paints, so a snapshot taken at first paint
 * would count 0 (Amy's 2026-11-18 sweep posted 0 of 25 exactly this way).
 *
 * Why this file skips instead of failing when Chromium is missing: the repo
 * root has no `playwright` dependency by design (the browser lives in the
 * render sidecar, vps/aiflow-render, pinned at playwright 1.65.1 in its own
 * package.json). CI runs `npm ci` at the root and installs no browsers, so
 * a hard import would go red on every PR. The test loads Playwright through
 * `require` (untyped on purpose: the root cannot resolve the module) from
 * the sidecar's own install when present and skips otherwise. To run it
 * locally:
 *
 *   cd vps/aiflow-render && npm install --no-save && npx playwright install chromium
 *
 * then `vitest run tests/aiflow-render-foreach-chromium.test.ts`.
 */

const SEL = "a.lead-card";

// Minimal structural surface of the Playwright API this file uses. Deliberate:
// importing the real `playwright` types would need a root dependency the repo
// intentionally does not have (see the header).
interface ChromiumPageLike {
  setContent(html: string): Promise<void>;
  locator(selector: string): { count(): Promise<number> };
  evaluate<T>(fn: (arg: { sel: string }) => T, arg: { sel: string }): Promise<T>;
  close(): Promise<void>;
}
interface ChromiumBrowserLike {
  newPage(): Promise<ChromiumPageLike>;
  close(): Promise<void>;
}
interface PlaywrightLike {
  chromium: { launch(options?: { args?: string[] }): Promise<ChromiumBrowserLike> };
}

function loadPlaywright(): PlaywrightLike | null {
  const require = createRequire(import.meta.url);
  const candidates: string[] = ["playwright"];
  try {
    candidates.push(
      require.resolve("playwright", {
        paths: [new URL("../vps/aiflow-render/", import.meta.url).pathname]
      })
    );
  } catch {
    // No sidecar install; the bare specifier may still resolve from the root.
  }
  for (const spec of candidates) {
    try {
      const loaded = require(spec) as PlaywrightLike | null | undefined;
      if (loaded?.chromium?.launch) return loaded;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

const pw = loadPlaywright();

// Launch once at module load so the suite can skip cleanly when no browser
// is installed: Playwright merely being resolvable does not mean a browser
// binary exists (the sidecar install can be present without a download), and
// a beforeAll that throws would fail the file instead of skipping it.
let browser: ChromiumBrowserLike | null = null;
if (pw) {
  try {
    browser = await pw.chromium.launch({ args: ["--no-sandbox"] });
  } catch {
    browser = null;
  }
}
const describeChromium = browser ? describe : describe.skip;

afterAll(async () => {
  await browser?.close();
  browser = null;
});

function hydratedListPage(rowBatches: { atMs: number; count: number }[]): string {
  // Rows arrive in batches after the shell paints; each row is an anchor
  // like the portal's clickable cards, so the sweep snapshot reads hrefs.
  const schedule = JSON.stringify(rowBatches);
  return `<!doctype html><html><body>
    <div id="list"></div>
    <script>
      const batches = ${schedule};
      let made = 0;
      for (const batch of batches) {
        setTimeout(() => {
          const list = document.getElementById("list");
          for (let i = 0; i < batch.count; i++) {
            made++;
            const a = document.createElement("a");
            a.className = "lead-card";
            a.href = "https://example.invalid/lead/" + made;
            a.textContent = "Lead " + made;
            list.appendChild(a);
          }
        }, batch.atMs);
      }
    </script>
  </body></html>`;
}

async function snapshotHrefs(page: ChromiumPageLike): Promise<string[]> {
  // Same shape as performForEach's snapshot in vps/aiflow-render/actions.mjs:
  // one synchronous querySelectorAll, collected after the wait.
  return page.evaluate(({ sel }: { sel: string }) => {
    const out: string[] = [];
    for (const el of document.querySelectorAll(sel)) {
      const a = (el as Element).matches("a[href]")
        ? (el as HTMLAnchorElement)
        : ((el as Element).closest("a[href]") as HTMLAnchorElement | null);
      if (a?.href) out.push(a.href);
    }
    return out;
  }, { sel: SEL });
}

describeChromium("forEachLink list wait in real Chromium", () => {
  it(
    "waits out late hydration and counts the full hydrated set",
    async () => {
      const page = await browser!.newPage();
      try {
        await page.setContent(
          hydratedListPage([
            { atMs: 300, count: 5 },
            { atMs: 900, count: 10 },
            { atMs: 1500, count: 10 }
          ])
        );
        // A snapshot right now would see 0 rows: the shell just painted.
        expect(await page.locator(SEL).count()).toBe(0);
        const out = await waitForForEachListSettled(page as never, SEL);
        expect(out).toMatchObject({ appeared: true, rows: 25, stable: true, timedOut: false });
        expect(await snapshotHrefs(page)).toHaveLength(25);
      } finally {
        await page.close();
      }
    },
    60_000
  );

  it(
    "a list that stays empty reports confirmed-empty within budget instead of hanging",
    async () => {
      const page = await browser!.newPage();
      try {
        await page.setContent(hydratedListPage([]));
        const startedAt = Date.now();
        const out = await waitForForEachListSettled(page as never, SEL, 1500);
        const elapsed = Date.now() - startedAt;
        expect(out).toMatchObject({ appeared: false, rows: 0, stable: true, timedOut: false, empty: true });
        expect(elapsed).toBeGreaterThanOrEqual(1400);
        expect(elapsed).toBeLessThan(1500 + 5000);
        expect(await snapshotHrefs(page)).toHaveLength(0);
      } finally {
        await page.close();
      }
    },
    60_000
  );

  it(
    "returns as soon as the count stabilizes instead of burning the budget",
    async () => {
      const page = await browser!.newPage();
      try {
        await page.setContent(hydratedListPage([{ atMs: 200, count: 5 }]));
        const startedAt = Date.now();
        const out = await waitForForEachListSettled(page as never, SEL);
        const elapsed = Date.now() - startedAt;
        expect(out).toMatchObject({ appeared: true, rows: 5, stable: true, timedOut: false });
        // 5 rows arrive at ~200ms, then the ~1s steady window: done in ~2s,
        // far short of the 15s overall budget.
        expect(elapsed).toBeLessThan(FOREACH_LINK_APPEAR_MS / 2);
        expect(await snapshotHrefs(page)).toHaveLength(5);
      } finally {
        await page.close();
      }
    },
    60_000
  );
});
