import { createRequire } from "node:module";
import { describe, it, expect, afterAll } from "vitest";
import {
  waitForForEachListSettled,
  FOREACH_LINK_APPEAR_MS,
  performForEach,
  parseActions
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
  evaluate<T>(fn: (arg: any) => T, arg?: any): Promise<T>;
  waitForTimeout(ms: number): Promise<void>;
  keyboard: { press(key: string): Promise<void> };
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

/**
 * forEachLink in-place loop on the Clever beta /today pulse (Dec 3 shape).
 *
 * The beta pulse is a new app, not the old portal list: heading "Your
 * to-dos", default tab "Today" (0 items), second tab "This week" (named
 * Update tasks), no InfiniteList, no a.clickable-card, and each row opens a
 * drawer on the same page instead of navigating. The Dec 3 runs of Amy's
 * daily Clever Chris flow (db6da831) all finished done with
 * "found no matching list items to update" because the old forEachLink
 * snapshot only collects a[href] rows.
 *
 * The fixture mirrors that shape: tab buttons switch panels, each row is a
 * div (not a link) carrying tel/mailto/sms contact links and a "Log update"
 * button that opens a drawer with "We Spoke" / "No Status Change", a
 * follow-up date field, a notes field, and "Save update". Saving records the
 * update on window.__saved and marks the row data-updated="1".
 */

const BETA_ROW_SEL = ".todo-row";
// The old portal selector from db6da831: InfiniteList "Needs Action" cards.
const OLD_PORTAL_SEL =
  'section[data-sentry-component="InfiniteList"]:first-of-type a.clickable-card';
const WEEK_NAMES = [
  "Regina Alba Lumpkin",
  "Julia McLellan",
  "Daniel P Milton",
  "Barry Hatch"
];

const BETA_UPDATE_ACTIONS = parseActions([
  { kind: "click_text", target: "We Spoke", value: "" },
  { kind: "fill_placeholder", target: "Follow-up date", value: "2026-12-08" },
  { kind: "fill_placeholder", target: "Add notes", value: "Spoke, will follow up" },
  { kind: "click_text", target: "Save update", value: "" }
])!;

function betaPulsePage(todayNames: string[], weekNames: string[]): string {
  const row = (name: string) => `
    <div class="todo-row" data-name="${name}">
      <span class="todo-name">${name}</span>
      <span class="todo-meta">Update task, due in 4 days</span>
      <a href="tel:+13145550103" onclick="window.__telClicked=(window.__telClicked||0)+1;return false;">Call</a>
      <a href="mailto:lead@example.invalid" onclick="window.__mailtoClicked=(window.__mailtoClicked||0)+1;return false;">Email</a>
      <a href="sms:+13145550103" onclick="window.__smsClicked=(window.__smsClicked||0)+1;return false;">Text</a>
      <button type="button" class="log-update">Log update</button>
    </div>`;
  return `<!doctype html><html><body>
    <h1>Your to-dos</h1>
    <div role="tablist">
      <button type="button" id="tab-today">Today</button>
      <button type="button" id="tab-week">This week <span>10</span></button>
    </div>
    <div id="panel-today">${todayNames.map(row).join("")}</div>
    <div id="panel-week" style="display:none">${weekNames.map(row).join("")}</div>
    <div id="drawer" role="dialog" style="display:none">
      <h2>Log update</h2>
      <button type="button" class="status">We Spoke</button>
      <button type="button" class="status">No Status Change</button>
      <input placeholder="Follow-up date">
      <textarea placeholder="Add notes"></textarea>
      <button type="button" id="save-update">Save update</button>
    </div>
    <script>
      window.__saved = [];
      window.__drawerRow = null;
      window.__drawerStatus = null;
      const today = document.getElementById("panel-today");
      const week = document.getElementById("panel-week");
      document.getElementById("tab-today").addEventListener("click", () => {
        today.style.display = ""; week.style.display = "none";
      });
      document.getElementById("tab-week").addEventListener("click", () => {
        week.style.display = ""; today.style.display = "none";
      });
      const drawer = document.getElementById("drawer");
      for (const btn of document.querySelectorAll(".log-update")) {
        btn.addEventListener("click", () => {
          window.__drawerRow = btn.closest(".todo-row").dataset.name;
          window.__drawerStatus = null;
          drawer.style.display = "";
        });
      }
      for (const s of document.querySelectorAll(".status")) {
        s.addEventListener("click", () => { window.__drawerStatus = s.textContent.trim(); });
      }
      document.getElementById("save-update").addEventListener("click", () => {
        const date = drawer.querySelector('input[placeholder="Follow-up date"]').value;
        const notes = drawer.querySelector('textarea[placeholder="Add notes"]').value;
        window.__saved.push({ name: window.__drawerRow, status: window.__drawerStatus, date, notes });
        const row = document.querySelector('.todo-row[data-name="' + window.__drawerRow + '"]');
        if (row) row.dataset.updated = "1";
        drawer.style.display = "none";
      });
    </script>
  </body></html>`;
}

type BetaSaved = { name: string; status: string | null; date: string; notes: string };

async function betaSaved(page: ChromiumPageLike): Promise<BetaSaved[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __saved: BetaSaved[] };
    return w.__saved;
  });
}

async function betaLinkClicks(page: ChromiumPageLike): Promise<{
  tel: number;
  mailto: number;
  sms: number;
}> {
  return page.evaluate(() => {
    const w = window as unknown as {
      __telClicked?: number;
      __mailtoClicked?: number;
      __smsClicked?: number;
    };
    return {
      tel: w.__telClicked ?? 0,
      mailto: w.__mailtoClicked ?? 0,
      sms: w.__smsClicked ?? 0
    };
  });
}

async function betaUpdatedRowNames(page: ChromiumPageLike): Promise<string[]> {
  return page.evaluate(() => {
    const rows = [...document.querySelectorAll(".todo-row[data-updated='1']")];
    return rows.map((el) => (el as HTMLElement).dataset.name ?? "");
  });
}

describeChromium("forEachLink in-place loop on the Clever beta /today pulse", () => {
  it(
    "the old portal selector reports 0 items on the beta pulse (the Dec 3 shape)",
    async () => {
      const page = await browser!.newPage();
      try {
        await page.setContent(betaPulsePage([], WEEK_NAMES));
        const out = await performForEach(page as never, OLD_PORTAL_SEL, BETA_UPDATE_ACTIONS, null, null);
        expect(out.items).toBe(0);
        expect(out.succeeded).toBe(0);
        expect(await betaSaved(page)).toEqual([]);
      } finally {
        await page.close();
      }
    },
    60_000
  );

  it(
    "a pre-loop click on This week reveals the rows and the in-place loop updates the named row",
    async () => {
      const page = await browser!.newPage();
      try {
        await page.setContent(betaPulsePage([], WEEK_NAMES));
        const setup = parseActions([{ kind: "click_text", target: "This week", value: "" }])!;
        const out = await performForEach(page as never, BETA_ROW_SEL, BETA_UPDATE_ACTIONS, ["Regina Alba Lumpkin"], null, {
          setupActions: setup
        });
        expect(out).toMatchObject({ items: 1, succeeded: 1, failed: 0, remaining: 0 });
        expect(out.errors).toEqual([]);
        expect(await betaSaved(page)).toEqual([
          {
            name: "Regina Alba Lumpkin",
            status: "We Spoke",
            date: "2026-12-08",
            notes: "Spoke, will follow up"
          }
        ]);
        // Unmatched rows are left alone.
        expect(await betaUpdatedRowNames(page)).toEqual(["Regina Alba Lumpkin"]);
        // The contact links on the card are never treated as list rows.
        expect(await betaLinkClicks(page)).toEqual({ tel: 0, mailto: 0, sms: 0 });
      } finally {
        await page.close();
      }
    },
    60_000
  );

  it(
    "a row on the Today tab is included too",
    async () => {
      const page = await browser!.newPage();
      try {
        await page.setContent(betaPulsePage(["Today Person"], WEEK_NAMES));
        const setup = parseActions([{ kind: "click_text", target: "This week", value: "" }])!;
        const out = await performForEach(page as never, BETA_ROW_SEL, BETA_UPDATE_ACTIONS, null, null, {
          setupActions: setup
        });
        expect(out).toMatchObject({ items: 5, succeeded: 5, failed: 0, remaining: 0 });
        expect(await betaUpdatedRowNames(page)).toEqual([
          "Today Person",
          ...WEEK_NAMES
        ]);
      } finally {
        await page.close();
      }
    },
    60_000
  );

  it(
    "an empty name filter updates nothing",
    async () => {
      const page = await browser!.newPage();
      try {
        await page.setContent(betaPulsePage([], WEEK_NAMES));
        const setup = parseActions([{ kind: "click_text", target: "This week", value: "" }])!;
        const out = await performForEach(page as never, BETA_ROW_SEL, BETA_UPDATE_ACTIONS, [], null, {
          setupActions: setup
        });
        expect(out).toMatchObject({ items: 0, succeeded: 0, failed: 0 });
        expect(await betaSaved(page)).toEqual([]);
        expect(await betaUpdatedRowNames(page)).toEqual([]);
      } finally {
        await page.close();
      }
    },
    60_000
  );

  it(
    "tel, mailto and sms links on the card are never treated as list rows",
    async () => {
      const page = await browser!.newPage();
      try {
        await page.setContent(betaPulsePage([], WEEK_NAMES));
        const setup = parseActions([{ kind: "click_text", target: "This week", value: "" }])!;
        const out = await performForEach(page as never, BETA_ROW_SEL, BETA_UPDATE_ACTIONS, null, null, {
          setupActions: setup
        });
        expect(out.items).toBe(WEEK_NAMES.length);
        expect(out.succeeded).toBe(WEEK_NAMES.length);
        expect(await betaLinkClicks(page)).toEqual({ tel: 0, mailto: 0, sms: 0 });
        expect(await betaSaved(page)).toHaveLength(WEEK_NAMES.length);
      } finally {
        await page.close();
      }
    },
    60_000
  );

  it(
    "a failing setup action fails the loop instead of reporting an empty list",
    async () => {
      const page = await browser!.newPage();
      try {
        await page.setContent(betaPulsePage([], WEEK_NAMES));
        const setup = parseActions([{ kind: "click_text", target: "No such tab", value: "" }])!;
        const out = await performForEach(page as never, BETA_ROW_SEL, BETA_UPDATE_ACTIONS, null, null, {
          setupActions: setup
        });
        expect(out.items).toBe(0);
        expect(out.succeeded).toBe(0);
        expect(out.errors.length).toBeGreaterThan(0);
        expect(await betaSaved(page)).toEqual([]);
      } finally {
        await page.close();
      }
    },
    60_000
  );
});

/**
 * forEachDrawerOpen must not be fooled by a hidden dialog earlier in the DOM.
 *
 * The beta pulse keeps a closed modal in the page (a stale dialog from an
 * earlier interaction, display:none) before the update drawer. The old
 * forEachDrawerOpen asked document.querySelector for the FIRST
 * [role="dialog"] / [aria-modal="true"] and only fell back to the "Save
 * update" button when that first dialog was not visible, so a page whose
 * open drawer submits with a different label ("Submit Update" here) never
 * counted as open and every in-place row failed with "update drawer did
 * not open". The fix checks ALL matching dialogs for a visible one.
 */

function betaPulsePageWithStaleDialog(weekNames: string[]): string {
  const row = (name: string) => `
    <div class="todo-row" data-name="${name}">
      <span class="todo-name">${name}</span>
      <span class="todo-meta">Update task, due in 4 days</span>
      <button type="button" class="log-update">Log update</button>
    </div>`;
  return `<!doctype html><html><body>
    <h1>Your to-dos</h1>
    <div id="stale-dialog" role="dialog" style="display:none">
      <h2>Closed modal</h2>
      <button type="button">Dismiss</button>
    </div>
    <div id="panel-week">${weekNames.map(row).join("")}</div>
    <div id="drawer" role="dialog" style="display:none">
      <h2>Log update</h2>
      <button type="button" class="status">We Spoke</button>
      <button type="button" class="status">No Status Change</button>
      <input placeholder="Follow-up date">
      <textarea placeholder="Add notes"></textarea>
      <button type="button" id="save-update">Submit Update</button>
    </div>
    <script>
      window.__saved = [];
      window.__drawerRow = null;
      window.__drawerStatus = null;
      const drawer = document.getElementById("drawer");
      for (const btn of document.querySelectorAll(".log-update")) {
        btn.addEventListener("click", () => {
          window.__drawerRow = btn.closest(".todo-row").dataset.name;
          window.__drawerStatus = null;
          drawer.style.display = "";
        });
      }
      for (const s of document.querySelectorAll(".status")) {
        s.addEventListener("click", () => { window.__drawerStatus = s.textContent.trim(); });
      }
      document.getElementById("save-update").addEventListener("click", () => {
        const date = drawer.querySelector('input[placeholder="Follow-up date"]').value;
        const notes = drawer.querySelector('textarea[placeholder="Add notes"]').value;
        window.__saved.push({ name: window.__drawerRow, status: window.__drawerStatus, date, notes });
        const row = document.querySelector('.todo-row[data-name="' + window.__drawerRow + '"]');
        if (row) row.dataset.updated = "1";
        drawer.style.display = "none";
      });
    </script>
  </body></html>`;
}

describeChromium("forEachDrawerOpen with a hidden dialog earlier in the DOM", () => {
  it(
    "a stale hidden dialog does not hide the open drawer",
    async () => {
      const page = await browser!.newPage();
      try {
        await page.setContent(betaPulsePageWithStaleDialog(WEEK_NAMES));
        const actions = parseActions([
          { kind: "click_text", target: "We Spoke", value: "" },
          { kind: "fill_placeholder", target: "Follow-up date", value: "2026-12-08" },
          { kind: "fill_placeholder", target: "Add notes", value: "Spoke, will follow up" },
          { kind: "click_text", target: "Submit Update", value: "" }
        ])!;
        const out = await performForEach(page as never, BETA_ROW_SEL, actions, ["Regina Alba Lumpkin"], null);
        expect(out).toMatchObject({ items: 1, succeeded: 1, failed: 0, remaining: 0 });
        expect(out.errors).toEqual([]);
        expect(await betaSaved(page)).toEqual([
          {
            name: "Regina Alba Lumpkin",
            status: "We Spoke",
            date: "2026-12-08",
            notes: "Spoke, will follow up"
          }
        ]);
      } finally {
        await page.close();
      }
    },
    60_000
  );
});

/**
 * The href path still navigates after the move of performForEach into
 * actions.mjs. This pins the NAV_WAIT_UNTIL move: the first version of the
 * move left that constant in server.mjs, so every href row failed with
 * "NAV_WAIT_UNTIL is not defined" while the in-place tests above stayed
 * green (they never navigate). The item page is a data: URL so the test
 * needs no network and no server.
 */
describeChromium("forEachLink href rows still navigate after the move", () => {
  it(
    "visits each row href and runs the actions there",
    async () => {
      const page = await browser!.newPage();
      try {
        const itemHtml =
          "<!doctype html><html><body>" +
          "<p>Lead detail page for Lead One, reached through the list link.</p>" +
          '<button type="button" onclick="window.__spoke=1">We Spoke</button>' +
          "</body></html>";
        const itemUrl = "data:text/html," + encodeURIComponent(itemHtml);
        await page.setContent(
          `<!doctype html><html><body>` +
            `<div id="list"><a class="lead-card" href="${itemUrl}">Lead One</a></div>` +
            `</body></html>`
        );
        const actions = parseActions([{ kind: "click_text", target: "We Spoke", value: "" }])!;
        const out = await performForEach(page as never, "a.lead-card", actions, null, null);
        expect(out).toMatchObject({ items: 1, succeeded: 1, failed: 0, remaining: 0 });
        expect(out.errors).toEqual([]);
        const spoke = await page.evaluate(() => {
          const w = window as unknown as { __spoke?: number };
          return w.__spoke ?? 0;
        });
        expect(spoke).toBe(1);
      } finally {
        await page.close();
      }
    },
    60_000
  );
});

/**
 * Already-processed skip across passes and reloads (2026-12-17 incident),
 * plus the marker filter that lets a sweep work a mixed-state list.
 *
 * The fixture is the Clever hub shape from the brief: list items whose
 * button label is the deal name, with address and status badge beside it in
 * the item. Saving an update does NOT remove the row; it only changes the
 * badge to a follow-up due date, exactly why chained passes used to re-post
 * the same head of the list. Pass 2 runs against a freshly set page (the
 * reload a chained pass performs: stamps and marks gone, badge text
 * changed) carrying only pass 1's processedIdentities, and must spend its
 * slots on the rows still owed.
 */
const DEAL_ROW_SEL = '#hub-tabpanel li[data-perf="today-row"] button.text-left';
const SAVE_ONLY = () =>
  parseActions([{ kind: "click_text", target: "Save update", value: "" }])!;

type DealFixtureRow = { name: string; addr: string; badge: string };

function dealListPage(rows: DealFixtureRow[]): string {
  const items = rows
    .map(
      (r) => `
    <li data-perf="today-row" data-addr="${r.addr}">
      <button type="button" class="text-left">${r.name}</button>
      <span class="addr">${r.addr}</span>
      <span class="badge">${r.badge}</span>
    </li>`
    )
    .join("");
  return `<!doctype html><html><body>
    <div id="hub-tabpanel"><ol>${items}</ol></div>
    <div id="drawer" role="dialog" style="display:none">
      <h2>Log update</h2>
      <button type="button" id="save-update">Save update</button>
    </div>
    <script>
      window.__saved = [];
      window.__drawerAddr = null;
      for (const btn of document.querySelectorAll("button.text-left")) {
        btn.addEventListener("click", () => {
          window.__drawerAddr = btn.closest("li").dataset.addr;
          document.getElementById("drawer").style.display = "";
        });
      }
      document.getElementById("save-update").addEventListener("click", () => {
        window.__saved.push(window.__drawerAddr);
        const li = document.querySelector('li[data-addr="' + window.__drawerAddr + '"]');
        if (li) li.querySelector(".badge").textContent = "Due in 7 days";
        document.getElementById("drawer").style.display = "none";
      });
    </script>
  </body></html>`;
}

async function dealSaved(page: ChromiumPageLike): Promise<string[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __saved: string[] };
    return w.__saved;
  });
}

describeChromium("forEachLink already-processed skip and marker filter", () => {
  it(
    "a later pass after a reload skips rows that stayed listed and finishes the rest",
    async () => {
      const page = await browser!.newPage();
      try {
        const deals: DealFixtureRow[] = Array.from({ length: 8 }, (_, i) => ({
          name: `Deal ${i + 1}`,
          addr: `${i + 1} Oak St`,
          badge: "Awaiting update, due in 3 days"
        }));
        await page.setContent(dealListPage(deals));
        const pass1 = await performForEach(page as never, DEAL_ROW_SEL, SAVE_ONLY(), null, null);
        expect(pass1).toMatchObject({ items: 8, succeeded: 6, remaining: 2, skipped: 0 });
        expect(pass1.processedIdentities).toHaveLength(6);
        expect(await dealSaved(page)).toEqual([
          "1 Oak St",
          "2 Oak St",
          "3 Oak St",
          "4 Oak St",
          "5 Oak St",
          "6 Oak St"
        ]);

        // The chained pass reloads the list: updated rows are still there,
        // badge now a follow-up due date, page-local marks gone. Only the
        // identity hashes carry over.
        const reloaded = deals.map((d, i) =>
          i < 6 ? { ...d, badge: "Due in 7 days" } : d
        );
        await page.setContent(dealListPage(reloaded));
        const pass2 = await performForEach(page as never, DEAL_ROW_SEL, SAVE_ONLY(), null, null, {
          skipIdentities: pass1.processedIdentities
        });
        expect(pass2).toMatchObject({ items: 2, succeeded: 2, remaining: 0, skipped: 6 });
        expect(await dealSaved(page)).toEqual(["7 Oak St", "8 Oak St"]);

        // A third pass with everything processed finds nothing owed, and
        // says so via skipped instead of looking like an empty/lost list.
        await page.setContent(
          dealListPage(deals.map((d) => ({ ...d, badge: "Due in 7 days" })))
        );
        const pass3 = await performForEach(page as never, DEAL_ROW_SEL, SAVE_ONLY(), null, null, {
          skipIdentities: [
            ...pass1.processedIdentities,
            ...pass2.processedIdentities
          ]
        });
        expect(pass3).toMatchObject({ items: 0, succeeded: 0, skipped: 8 });
        expect(pass3.errors).toEqual([]);
        expect(await dealSaved(page)).toEqual([]);
      } finally {
        await page.close();
      }
    },
    60_000
  );

  it(
    "the marker filter acts only on awaiting rows in a mixed list, any due date",
    async () => {
      const page = await browser!.newPage();
      try {
        await page.setContent(
          dealListPage([
            { name: "Due Soon", addr: "1 Oak St", badge: "Awaiting update, due tomorrow" },
            { name: "Due Far", addr: "2 Oak St", badge: "Awaiting update, due in 12 days" },
            { name: "First Timer", addr: "3 Oak St", badge: "First update" },
            { name: "All Set", addr: "4 Oak St", badge: "Due in 5 days" }
          ])
        );
        const out = await performForEach(page as never, DEAL_ROW_SEL, SAVE_ONLY(), null, null, {
          matchText: ["awaiting update"]
        });
        expect(out).toMatchObject({ items: 2, succeeded: 2, remaining: 0 });
        expect(await dealSaved(page)).toEqual(["1 Oak St", "2 Oak St"]);

        // Present-but-empty marker list matches nothing, never everything.
        await page.setContent(
          dealListPage([
            { name: "Due Soon", addr: "1 Oak St", badge: "Awaiting update" }
          ])
        );
        const none = await performForEach(page as never, DEAL_ROW_SEL, SAVE_ONLY(), null, null, {
          matchText: []
        });
        expect(none).toMatchObject({ items: 0, succeeded: 0 });
        expect(await dealSaved(page)).toEqual([]);
      } finally {
        await page.close();
      }
    },
    60_000
  );

  it(
    "same-label rows are told apart by container and both update exactly once",
    async () => {
      const page = await browser!.newPage();
      try {
        const rows: DealFixtureRow[] = [
          { name: "Jane Doe", addr: "12 Oak St", badge: "Awaiting update" },
          { name: "Jane Doe", addr: "99 Pine Ave", badge: "Awaiting update" },
          // The same deal rendered a second time (both hub panels in the
          // DOM): exact duplicate identity, must not double-post.
          { name: "Jane Doe", addr: "12 Oak St", badge: "Awaiting update" }
        ];
        await page.setContent(dealListPage(rows));
        const out = await performForEach(page as never, DEAL_ROW_SEL, SAVE_ONLY(), null, null);
        expect(out).toMatchObject({ items: 2, succeeded: 2, remaining: 0 });
        expect(await dealSaved(page)).toEqual(["12 Oak St", "99 Pine Ave"]);
      } finally {
        await page.close();
      }
    },
    60_000
  );

  it(
    "with a skip list active, a dropped identity stamp fails the row instead of reopening the processed same-label deal",
    async () => {
      // Bugbot on #2577: the processed row is filtered out of the snapshot,
      // so the owed same-label row's key looks unique there, while the DOM
      // still holds the processed row unmarked after a reload. If a
      // re-render drops the identity stamp, the unique-key text fallback
      // would open the FIRST matching row: the processed deal. With a skip
      // list active the fallback is disabled and the row fails safely; the
      // next pass re-snapshots and re-stamps it.
      const page = await browser!.newPage();
      try {
        const processed: DealFixtureRow = {
          name: "Jane Doe",
          addr: "12 Oak St",
          badge: "Awaiting update"
        };
        const owed: DealFixtureRow = {
          name: "Jane Doe",
          addr: "99 Pine Ave",
          badge: "Awaiting update"
        };
        await page.setContent(dealListPage([processed]));
        const pass1 = await performForEach(page as never, DEAL_ROW_SEL, SAVE_ONLY(), null, null);
        expect(pass1).toMatchObject({ items: 1, succeeded: 1, skipped: 0 });

        await page.setContent(dealListPage([processed, owed]));
        // Simulate the re-render dropping identity stamps as fast as the
        // snapshot pass leaves them.
        await page.evaluate(() => {
          const observer = new MutationObserver(() => {
            for (const el of document.querySelectorAll("[data-nc-for-each-id]")) {
              el.removeAttribute("data-nc-for-each-id");
            }
          });
          observer.observe(document.body, {
            attributes: true,
            attributeFilter: ["data-nc-for-each-id"],
            subtree: true
          });
        });
        const pass2 = await performForEach(page as never, DEAL_ROW_SEL, SAVE_ONLY(), null, null, {
          skipIdentities: pass1.processedIdentities
        });
        expect(pass2).toMatchObject({
          items: 1,
          succeeded: 0,
          failed: 1,
          skipped: 1,
          unstamped: 1
        });
        // Neither deal was saved: above all not the processed 12 Oak St.
        // The unstamped count is what makes the worker retry this row on a
        // fresh pass instead of closing the sweep as drained.
        expect(await dealSaved(page)).toEqual([]);
      } finally {
        await page.close();
      }
    },
    60_000
  );

  it(
    "with a skip list active, a uniquely-labelled owed row still opens when stamps are dropped",
    async () => {
      // Bugbot on #2577: disabling the text fallback for EVERY row while a
      // skip list was active abandoned owed rows whose label was unique in
      // the whole DOM (saving row 1 re-renders the list and drops stamps,
      // the rest fail, remaining is 0, sweep drains). Uniqueness is now
      // judged against every live DOM row, processed ones included, so a
      // unique label is safe to open and an ambiguous one still is not.
      const page = await browser!.newPage();
      try {
        const processed: DealFixtureRow = {
          name: "Jane Doe",
          addr: "12 Oak St",
          badge: "Awaiting update"
        };
        const owed: DealFixtureRow = {
          name: "John Smith",
          addr: "99 Pine Ave",
          badge: "Awaiting update"
        };
        await page.setContent(dealListPage([processed]));
        const pass1 = await performForEach(page as never, DEAL_ROW_SEL, SAVE_ONLY(), null, null);
        expect(pass1).toMatchObject({ items: 1, succeeded: 1, skipped: 0 });

        await page.setContent(dealListPage([processed, owed]));
        await page.evaluate(() => {
          const observer = new MutationObserver(() => {
            for (const el of document.querySelectorAll("[data-nc-for-each-id]")) {
              el.removeAttribute("data-nc-for-each-id");
            }
          });
          observer.observe(document.body, {
            attributes: true,
            attributeFilter: ["data-nc-for-each-id"],
            subtree: true
          });
        });
        const pass2 = await performForEach(page as never, DEAL_ROW_SEL, SAVE_ONLY(), null, null, {
          skipIdentities: pass1.processedIdentities
        });
        expect(pass2).toMatchObject({
          items: 1,
          succeeded: 1,
          failed: 0,
          skipped: 1,
          unstamped: 0
        });
        // Only the owed deal was saved, not the processed Jane Doe.
        expect(await dealSaved(page)).toEqual(["99 Pine Ave"]);
      } finally {
        await page.close();
      }
    },
    60_000
  );
});
