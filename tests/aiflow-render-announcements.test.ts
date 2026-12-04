import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import {
  ANNOUNCEMENT_CLOSE_SELECTORS,
  ANNOUNCEMENT_DEFER_SELECTORS,
  ANNOUNCEMENT_DISMISS_WAIT_MS,
  ANNOUNCEMENT_TEXT_RE,
  MIN_ANNOUNCEMENT_AREA,
  OVERLAY_HINT_RE,
  chooseAnnouncementDismiss,
  dismissReferralExchangeAnnouncements,
  hasKnownAnnouncement,
  isReferralExchangeUrl,
  snapshotAnnouncementOverlays
} from "../vps/aiflow-render/actions.mjs";

/**
 * ReferralExchange's "NEW FEATURE: Contact Referrals Faster with QuickConnect
 * Email Templates" dialog was sitting on top of the lead page in the screenshot
 * the browse step attaches to the team email and text (Dan Jackson, Gilbert AZ,
 * Oct 2026). Extract mode never clicked anything, so the modal shipped as the
 * picture of the lead.
 *
 * The dismisser closes that dialog (X, then "I'll Do This Later", then Escape)
 * only on ReferralExchange hosts, verifies it is gone, and must not fail the
 * browse when there is no modal or the click does not land.
 */

type Control = {
  path: number[];
  tag?: string;
  role?: string;
  text?: string;
  ariaLabel?: string;
  title?: string;
  className?: string;
  id?: string;
  testId?: string;
  dataTest?: string;
  dataDismiss?: string;
  iconOnly?: boolean;
  disabled?: boolean;
};

function ctrl(partial: Partial<Control> & { path?: number[] }): Control {
  return {
    path: partial.path ?? [0],
    tag: "button",
    role: "",
    text: "",
    ariaLabel: "",
    title: "",
    className: "",
    id: "",
    testId: "",
    dataTest: "",
    dataDismiss: "",
    iconOnly: false,
    disabled: false,
    ...partial
  };
}

const QUICKCONNECT_TEXT =
  "NEW FEATURE Contact Referrals Faster with QuickConnect Email Templates " +
  "Draft reusable buyer and seller intro templates right in your account. " +
  "Create a QuickConnect Template I'll Do This Later";

function announcement(
  controls: Control[],
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    text: QUICKCONNECT_TEXT,
    area: 480 * 360,
    semantic: true,
    position: "fixed",
    fullViewport: false,
    controls,
    ...extra
  };
}

function chooseClose(controls: Control[], extra?: Record<string, unknown>) {
  return chooseAnnouncementDismiss({ overlays: [announcement(controls, extra)] }, "close");
}

function chooseDefer(controls: Control[], extra?: Record<string, unknown>) {
  return chooseAnnouncementDismiss({ overlays: [announcement(controls, extra)] }, "defer");
}

describe("ReferralExchange host check", () => {
  it.each([
    "https://app.referralexchange.com/referrals/1",
    "https://www.referralexchange.com/lead",
    "https://referralexchange.com/lead",
    "https://REFERRALEXCHANGE.COM/lead",
    "http://portal.realestateagents.com/lead/9",
    "https://www.realestateagents.com/",
    "https://realestateagents.com/x",
    "https://user:pass@app.referralexchange.com/lead"
  ])("treats %s as a ReferralExchange page", (url) => {
    expect(isReferralExchangeUrl(url)).toBe(true);
  });

  it.each([
    "https://agents.listwithclever.com/needs-action",
    "https://agent.homelight.com/referrals",
    "https://www.realtor.com/lead",
    "https://referralexchange.com.evil.test/x",
    "https://app.referralexchange.com.evil.test/x",
    "https://notrealestateagents.com/x",
    "https://evilreferralexchange.com/x",
    "https://realestateagents.com.attacker.com/x",
    "",
    "not a url"
  ])("does not treat %s as a ReferralExchange page", (url) => {
    expect(isReferralExchangeUrl(url)).toBe(false);
  });
});

describe("announcement dismissal policy", () => {
  it("keeps the post-click wait short", () => {
    // Long enough for the dialog to unmount, short enough that a lead
    // screenshot is not held up when the modal is stubborn.
    expect(ANNOUNCEMENT_DISMISS_WAIT_MS).toBeGreaterThanOrEqual(200);
    expect(ANNOUNCEMENT_DISMISS_WAIT_MS).toBeLessThanOrEqual(1000);
    expect(MIN_ANNOUNCEMENT_AREA).toBe(240 * 140);
  });

  it("recognizes the QuickConnect copy and the NEW FEATURE badge", () => {
    expect(ANNOUNCEMENT_TEXT_RE.test(QUICKCONNECT_TEXT)).toBe(true);
    expect(ANNOUNCEMENT_TEXT_RE.test("NEW FEATURE")).toBe(true);
    expect(ANNOUNCEMENT_TEXT_RE.test("I'll Do This Later")).toBe(true);
    expect(ANNOUNCEMENT_TEXT_RE.test("I’ll Do This Later")).toBe(true);
    expect(ANNOUNCEMENT_TEXT_RE.test("Provide Update")).toBe(false);
  });

  it("lists several close selectors and the I'll Do This Later deferrals", () => {
    expect(ANNOUNCEMENT_CLOSE_SELECTORS.length).toBeGreaterThanOrEqual(8);
    expect(ANNOUNCEMENT_DEFER_SELECTORS.length).toBeGreaterThanOrEqual(4);
    expect(ANNOUNCEMENT_CLOSE_SELECTORS).toContain('[aria-label="Close" i]');
    expect(ANNOUNCEMENT_DEFER_SELECTORS.some((s) => s.includes("I'll Do This Later"))).toBe(true);
    expect(OVERLAY_HINT_RE.test("modal-backdrop")).toBe(true);
    expect(OVERLAY_HINT_RE.test("app-shell")).toBe(false);
  });

  const closeSamples: { selector: string; control: Control }[] = [
    { selector: '[aria-label="Close" i]', control: ctrl({ ariaLabel: "Close" }) },
    { selector: '[aria-label="Dismiss" i]', control: ctrl({ ariaLabel: "Dismiss" }) },
    { selector: '[aria-label="Close dialog" i]', control: ctrl({ ariaLabel: "Close dialog" }) },
    { selector: '[aria-label="Close modal" i]', control: ctrl({ ariaLabel: "Close modal" }) },
    { selector: '[title="Close" i]', control: ctrl({ title: "Close" }) },
    { selector: '[title="Dismiss" i]', control: ctrl({ title: "Dismiss" }) },
    { selector: '[data-dismiss="modal"]', control: ctrl({ dataDismiss: "modal" }) },
    {
      selector: '[data-testid*="close" i]',
      control: ctrl({ testId: "modal__close-button" })
    },
    {
      selector: '[data-test*="close" i]',
      control: ctrl({ dataTest: "modal__close-button" })
    },
    { selector: "button.close", control: ctrl({ className: "close" }) },
    { selector: '[class*="close" i]', control: ctrl({ className: "modal-close" }) },
    { selector: '[id*="close" i]', control: ctrl({ id: "close-button" }) },
    { selector: "text/×", control: ctrl({ text: "×" }) },
    { selector: "button:has(svg)", control: ctrl({ iconOnly: true }) }
  ];

  it("tries each close selector, in order, and no earlier selector steals the match", () => {
    expect(closeSamples.map((s) => s.selector)).toEqual([...ANNOUNCEMENT_CLOSE_SELECTORS]);
    for (const sample of closeSamples) {
      const chosen = chooseClose([sample.control]);
      expect(chosen?.selector, sample.selector).toBe(sample.selector);
      expect(chosen?.via).toBe("close");
      expect(chosen?.path).toEqual(sample.control.path);
    }
  });

  it("accepts the X glyphs and a lowercase close label", () => {
    for (const glyph of ["×", "✕", "✖", "✗", "x", "X"]) {
      expect(chooseClose([ctrl({ text: glyph })])?.selector).toBe("text/×");
    }
    expect(chooseClose([ctrl({ ariaLabel: "CLOSE" })])?.selector).toBe('[aria-label="Close" i]');
  });

  const deferSamples: { selector: string; control: Control }[] = [
    {
      selector: 'button:has-text("I\'ll Do This Later")',
      control: ctrl({ text: "I'll Do This Later" })
    },
    {
      selector: '[role="button"]:has-text("I\'ll Do This Later")',
      control: ctrl({ tag: "div", role: "button", text: "I'll Do This Later" })
    },
    {
      selector: 'a:has-text("I\'ll Do This Later")',
      control: ctrl({ tag: "a", text: "I'll Do This Later" })
    },
    { selector: "text=/^maybe later$/i", control: ctrl({ text: "Maybe later" }) },
    { selector: "text=/^not now$/i", control: ctrl({ text: "Not now" }) },
    { selector: "text=/^no thanks$/i", control: ctrl({ text: "No thanks" }) },
    { selector: "text=/^got it$/i", control: ctrl({ text: "Got it" }) },
    { selector: "text=/^skip$/i", control: ctrl({ text: "Skip" }) },
    { selector: "text=/^do this later$/i", control: ctrl({ text: "Do this later" }) }
  ];

  it("tries each defer selector, in order", () => {
    expect(deferSamples.map((s) => s.selector)).toEqual([...ANNOUNCEMENT_DEFER_SELECTORS]);
    for (const sample of deferSamples) {
      const chosen = chooseDefer([sample.control]);
      expect(chosen?.selector, sample.selector).toBe(sample.selector);
      expect(chosen?.via).toBe("defer");
    }
  });

  it("matches I'll Do This Later with a curly apostrophe or extra spaces", () => {
    expect(chooseDefer([ctrl({ text: "I’ll Do This Later" })])?.via).toBe("defer");
    expect(chooseDefer([ctrl({ text: "I'll   Do   This Later" })])?.via).toBe("defer");
  });

  it("prefers the X over I'll Do This Later and never clicks the template or Email buttons", () => {
    const x = ctrl({ ariaLabel: "Close", path: [1] });
    const create = ctrl({ text: "Create a QuickConnect Template", path: [2] });
    const later = ctrl({ text: "I'll Do This Later", path: [3] });
    const email = ctrl({ text: "Email Dan", path: [4] });
    expect(chooseClose([x, create, later, email])?.path).toEqual([1]);
    expect(chooseDefer([x, create, later, email])?.path).toEqual([3]);
    // A close-looking control whose label is a real action is not a dismiss.
    expect(chooseClose([ctrl({ ariaLabel: "Close", text: "Email Dan" })])).toBeNull();
    expect(chooseClose([create])).toBeNull();
    expect(chooseDefer([create, email])).toBeNull();
    for (const label of ["Continue", "Submit Update", "Accept", "Claim", "Send message"]) {
      expect(chooseClose([ctrl({ ariaLabel: "Close", text: label })])).toBeNull();
      expect(chooseDefer([ctrl({ text: label })])).toBeNull();
    }
  });

  it("ignores a disabled close and a dialog that is not an announcement", () => {
    const later = ctrl({ text: "I'll Do This Later", path: [5] });
    expect(chooseClose([ctrl({ ariaLabel: "Close", disabled: true }), later])).toBeNull();
    expect(chooseDefer([ctrl({ ariaLabel: "Close", disabled: true }), later])?.path).toEqual([5]);
    expect(
      chooseClose([ctrl({ ariaLabel: "Close" })], { text: "Provide Update for this lead" })
    ).toBeNull();
    expect(hasKnownAnnouncement({ overlays: [announcement([], { text: "Provide Update" })] })).toBe(
      false
    );
  });

  it("ignores a tiny badge and a full-page shell, and prefers the smaller dialog", () => {
    expect(chooseClose([ctrl({ ariaLabel: "Close" })], { area: 200 * 100 })).toBeNull();
    expect(
      hasKnownAnnouncement({
        overlays: [
          announcement([ctrl({ ariaLabel: "Close" })], {
            text: "new feature in the nav",
            semantic: false,
            position: "fixed",
            fullViewport: true,
            area: 1280 * 800
          })
        ]
      })
    ).toBe(false);
    const backdrop = announcement([ctrl({ ariaLabel: "Close", path: [1] })], { area: 1280 * 800 });
    const card = announcement([ctrl({ ariaLabel: "Close", path: [2] })], { area: 480 * 360 });
    expect(chooseAnnouncementDismiss({ overlays: [backdrop, card] }, "close")?.path).toEqual([2]);
  });
});

type FakeEl = {
  tagName: string;
  id: string;
  className: string;
  attrs: Record<string, string>;
  innerText: string;
  textContent: string;
  style: { position: string; display: string; visibility: string; opacity: string };
  box: { width: number; height: number; top: number; left: number };
  disabled: boolean;
  children: FakeEl[];
  parentElement: FakeEl | null;
  clicked: number;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): { width: number; height: number; top: number; left: number };
  click(): void;
};

function h(
  tag: string,
  props: {
    id?: string;
    className?: string;
    attrs?: Record<string, string>;
    text?: string;
    style?: Partial<FakeEl["style"]>;
    box?: FakeEl["box"];
    disabled?: boolean;
    onClick?: (el: FakeEl) => void;
  } = {},
  children: FakeEl[] = []
): FakeEl {
  const node: FakeEl = {
    tagName: tag.toUpperCase(),
    id: props.id ?? "",
    className: props.className ?? "",
    attrs: { ...(props.attrs ?? {}) },
    innerText: props.text ?? "",
    textContent: props.text ?? "",
    style: {
      position: "static",
      display: "block",
      visibility: "visible",
      opacity: "1",
      ...(props.style ?? {})
    },
    box: props.box ?? { width: 120, height: 40, top: 0, left: 0 },
    disabled: !!props.disabled,
    children: [],
    parentElement: null,
    clicked: 0,
    getAttribute(name: string) {
      return this.attrs[name] ?? null;
    },
    getBoundingClientRect() {
      return this.box;
    },
    click() {
      this.clicked += 1;
      props.onClick?.(this);
    }
  };
  for (const child of children) {
    child.parentElement = node;
    node.children.push(child);
  }
  return node;
}

function hide(el: FakeEl) {
  el.style = { ...el.style, display: "none" };
  el.box = { width: 0, height: 0, top: 0, left: 0 };
}

const QUICKCONNECT_VISIBLE =
  "NEW FEATURE Contact Referrals Faster with QuickConnect Email Templates " +
  "Draft reusable buyer and seller intro templates right in your account. " +
  "Create a QuickConnect Template I'll Do This Later Email Dan";

function quickConnectDoc(opts?: { hideOnClose?: boolean; withAria?: boolean }) {
  const hideOnClose = opts?.hideOnClose !== false;
  const withAria = opts?.withAria !== false;
  const close = h(
    "button",
    {
      attrs: withAria ? { "aria-label": "Close" } : {},
      text: "",
      box: { width: 28, height: 28, top: 0, left: 0 },
      onClick: () => {
        if (hideOnClose) hide(modal);
      }
    },
    [h("svg", { box: { width: 16, height: 16, top: 0, left: 0 } })]
  );
  const create = h("button", {
    text: "Create a QuickConnect Template",
    box: { width: 280, height: 44, top: 0, left: 0 }
  });
  const later = h("button", {
    text: "I'll Do This Later",
    box: { width: 220, height: 40, top: 0, left: 0 },
    onClick: () => hide(modal)
  });
  const email = h("button", {
    text: "Email Dan",
    box: { width: 140, height: 40, top: 0, left: 0 }
  });
  const modal = h(
    "div",
    {
      attrs: { role: "dialog", "aria-modal": "true" },
      className: "modal announcement",
      text: QUICKCONNECT_VISIBLE,
      style: { position: "fixed" },
      box: { width: 480, height: 360, top: 80, left: 400 }
    },
    [close, create, later, email]
  );
  const pageCopy = h("p", {
    text: "170 East Pony Lane Gilbert AZ. The seller mentioned a new feature they want.",
    box: { width: 640, height: 80, top: 0, left: 0 }
  });
  const shell = h(
    "div",
    {
      className: "app-shell",
      text:
        "Inbound Referrals " +
        QUICKCONNECT_VISIBLE +
        " 170 East Pony Lane, Gilbert, AZ 85295 new feature",
      style: { position: "fixed" },
      box: { width: 1280, height: 800, top: 0, left: 0 }
    },
    [pageCopy, modal]
  );
  const body = h("body", { box: { width: 1280, height: 800, top: 0, left: 0 } }, [shell]);
  const doc = {
    body,
    defaultView: { innerWidth: 1280, innerHeight: 800 }
  };
  return { doc, close, create, later, email, modal, shell };
}

type PageOpts = {
  url?: string;
  urlThrows?: boolean;
  evaluateThrows?: boolean;
  waitThrows?: boolean;
  onEscape?: () => void;
  escapeThrows?: boolean;
};

function makePage(doc: { body: FakeEl }, opts: PageOpts = {}) {
  const events = {
    waits: [] as number[],
    keys: [] as string[],
    fns: [] as string[],
    hintRes: [] as string[],
    minAreas: [] as number[]
  };
  const page = {
    events,
    url: () => {
      if (opts.urlThrows) throw new Error("url boom");
      return opts.url ?? "https://app.referralexchange.com/referrals/dan-jackson";
    },
    keyboard: {
      press: async (key: string) => {
        if (opts.escapeThrows) throw new Error("escape boom");
        events.keys.push(key);
        opts.onEscape?.();
      }
    },
    waitForTimeout: async (ms: number) => {
      events.waits.push(ms);
      if (opts.waitThrows) throw new Error("wait boom");
    },
    evaluate: async (fn: { toString(): string; name?: string }, arg?: Record<string, unknown>) => {
      events.fns.push(fn.name ?? "");
      if (opts.evaluateThrows) throw new Error("eval boom");
      if (arg && typeof arg.hintRe === "string") events.hintRes.push(arg.hintRe);
      if (arg && typeof arg.minArea === "number") events.minAreas.push(arg.minArea);
      // Same isolation Playwright uses: the function body cannot see module
      // locals. A helper referenced from the snapshot would throw here.
      const run = new Function("cfg", `return (${fn.toString()})(cfg)`) as (
        cfg: Record<string, unknown>
      ) => unknown;
      return run({ ...(arg ?? {}), doc });
    }
  };
  return page;
}

describe("dismissReferralExchangeAnnouncements", () => {
  it("snapshots only the dialog, not the full-page shell or the lead copy", () => {
    const { doc } = quickConnectDoc();
    const run = new Function(
      "cfg",
      `return (${snapshotAnnouncementOverlays.toString()})(cfg)`
    ) as (cfg: Record<string, unknown>) => { overlays: { text: string; area: number }[] };
    const snap = run({
      doc,
      hintRe: OVERLAY_HINT_RE.source,
      minArea: MIN_ANNOUNCEMENT_AREA
    });
    expect(snap.overlays).toHaveLength(1);
    expect(snap.overlays[0].text).toContain("QuickConnect Email Templates");
    expect(snap.overlays[0].area).toBe(480 * 360);
    expect(snapshotAnnouncementOverlays.toString()).toContain(OVERLAY_HINT_RE.source);
  });

  it("clicks the X, waits, verifies the modal is gone, and does not press Escape", async () => {
    const { doc, close, create, later, email } = quickConnectDoc();
    const page = makePage(doc);
    const result = await dismissReferralExchangeAnnouncements(page);
    expect(result).toEqual({
      dismissed: true,
      verified: true,
      via: "close",
      reason: "dismissed"
    });
    expect(close.clicked).toBe(1);
    expect(later.clicked).toBe(0);
    expect(create.clicked).toBe(0);
    expect(email.clicked).toBe(0);
    expect(page.events.keys).toEqual([]);
    expect(page.events.waits).toEqual([ANNOUNCEMENT_DISMISS_WAIT_MS]);
    expect(page.events.hintRes).toContain(OVERLAY_HINT_RE.source);
    expect(page.events.minAreas).toContain(MIN_ANNOUNCEMENT_AREA);
  });

  it("clicks an unlabeled X (svg only) the same way", async () => {
    const { doc, close, later, create, email } = quickConnectDoc({ withAria: false });
    const page = makePage(doc);
    const result = await dismissReferralExchangeAnnouncements(page);
    expect(result.via).toBe("close");
    expect(result.verified).toBe(true);
    expect(close.clicked).toBe(1);
    expect(later.clicked).toBe(0);
    expect(create.clicked).toBe(0);
    expect(email.clicked).toBe(0);
  });

  it("clicks I'll Do This Later when the dialog has no close control", async () => {
    const built = quickConnectDoc();
    built.close.style = { ...built.close.style, display: "none" };
    built.close.box = { width: 0, height: 0, top: 0, left: 0 };
    const page = makePage(built.doc);
    const result = await dismissReferralExchangeAnnouncements(page);
    expect(result).toMatchObject({ dismissed: true, verified: true, via: "defer" });
    expect(built.later.clicked).toBe(1);
    expect(built.create.clicked).toBe(0);
    expect(built.email.clicked).toBe(0);
    expect(page.events.keys).toEqual([]);
  });

  it("closes a fixed card that has no dialog role", async () => {
    const built = quickConnectDoc();
    built.modal.attrs = {};
    built.modal.className = "promo-card";
    const page = makePage(built.doc);
    const result = await dismissReferralExchangeAnnouncements(page);
    expect(result.via).toBe("close");
    expect(result.verified).toBe(true);
    expect(built.close.clicked).toBe(1);
  });

  it("presses Escape when the close click does not remove the dialog", async () => {
    const built = quickConnectDoc({ hideOnClose: false });
    // The defer button's constructor hides the modal. This case needs both
    // clicks to leave it up so Escape is the thing that closes it.
    built.later.click = () => {
      built.later.clicked += 1;
    };
    const page = makePage(built.doc, { onEscape: () => hide(built.modal) });
    const result = await dismissReferralExchangeAnnouncements(page);
    expect(result).toMatchObject({ dismissed: true, verified: true, via: "escape" });
    expect(built.create.clicked).toBe(0);
    expect(built.email.clicked).toBe(0);
    expect(page.events.keys).toEqual(["Escape"]);
  });

  it("still returns when Escape does not remove the dialog", async () => {
    const built = quickConnectDoc({ hideOnClose: false });
    built.later.click = () => {
      built.later.clicked += 1;
    };
    const page = makePage(built.doc);
    const result = await dismissReferralExchangeAnnouncements(page);
    expect(result.reason).toBe("still_present");
    expect(result.verified).toBe(false);
    expect(result.dismissed).toBe(false);
    expect(built.create.clicked).toBe(0);
    expect(built.email.clicked).toBe(0);
    expect(page.events.keys).toEqual(["Escape"]);
  });

  it("does nothing when the page has no announcement", async () => {
    const built = quickConnectDoc();
    hide(built.modal);
    const page = makePage(built.doc);
    const result = await dismissReferralExchangeAnnouncements(page);
    expect(result).toEqual({
      dismissed: false,
      verified: true,
      via: "",
      reason: "none"
    });
    expect(built.close.clicked).toBe(0);
    expect(page.events.keys).toEqual([]);
    expect(page.events.waits).toEqual([]);
  });

  it("does not click a Provide Update dialog on the same host", async () => {
    const built = quickConnectDoc();
    built.modal.innerText = "Provide Update. Spoke with the seller. Submit Update";
    built.modal.textContent = built.modal.innerText;
    const page = makePage(built.doc);
    const result = await dismissReferralExchangeAnnouncements(page);
    expect(result.reason).toBe("none");
    expect(built.close.clicked).toBe(0);
    expect(page.events.keys).toEqual([]);
  });

  it("does not touch the page on any other host", async () => {
    const { doc, close } = quickConnectDoc();
    const page = makePage(doc, { url: "https://agents.listwithclever.com/needs-action" });
    const result = await dismissReferralExchangeAnnouncements(page);
    expect(result.reason).toBe("not_referralexchange");
    expect(page.events.fns).toEqual([]);
    expect(close.clicked).toBe(0);
    expect(page.events.keys).toEqual([]);
  });

  it("works for a realestateagents.com lead URL", async () => {
    const { doc, close } = quickConnectDoc();
    const page = makePage(doc, { url: "https://www.realestateagents.com/referrals/dan" });
    const result = await dismissReferralExchangeAnnouncements(page);
    expect(result.via).toBe("close");
    expect(close.clicked).toBe(1);
  });

  it("does not throw when the page URL, the probe, the wait, or Escape fails", async () => {
    const { doc } = quickConnectDoc();
    await expect(
      dismissReferralExchangeAnnouncements(makePage(doc, { urlThrows: true }))
    ).resolves.toMatchObject({ reason: "error", dismissed: false });
    await expect(
      dismissReferralExchangeAnnouncements(makePage(doc, { evaluateThrows: true }))
    ).resolves.toMatchObject({ reason: "error", dismissed: false });
    const waited = quickConnectDoc();
    const waitedPage = makePage(waited.doc, { waitThrows: true });
    await expect(dismissReferralExchangeAnnouncements(waitedPage)).resolves.toMatchObject({
      dismissed: true,
      verified: true,
      via: "close"
    });
    const stuck = quickConnectDoc({ hideOnClose: false });
    stuck.later.click = () => {
      stuck.later.clicked += 1;
    };
    const escapePage = makePage(stuck.doc, { escapeThrows: true });
    await expect(dismissReferralExchangeAnnouncements(escapePage)).resolves.toMatchObject({
      reason: "still_present",
      dismissed: false
    });
  });
});

describe("the forEachLink loop captures the list page before navigating away", () => {
  const server = readFileSync(new URL("../vps/aiflow-render/server.mjs", import.meta.url), "utf8");
  const start = server.indexOf("async function respondWithActions(");
  const fnBody = server.slice(start, server.indexOf("POST /pdf", start));
  const branchStart = fnBody.indexOf("if (forEachLink) {");
  const branch = fnBody.slice(branchStart, fnBody.indexOf("// When debug capture is on", branchStart));

  it("imports the overlay dismisser into the render service", () => {
    const impEnd = server.indexOf('from "./actions.mjs"');
    expect(impEnd).toBeGreaterThan(-1);
    expect(server.slice(impEnd - 500, impEnd)).toContain("dismissBlockingOverlays");
  });

  it("dismisses a blocking modal before capturing the list page", () => {
    // A Clever announcement modal (e.g. AgentProfileAnnouncementModal) over
    // the list page would otherwise be the debug screenshot instead of the
    // list, and every per-item click would pay the interception retry.
    // The dismisser only ever clicks safelisted close/agreement controls,
    // so this cannot advance a wizard the list page opened on purpose.
    const dismissAt = branch.indexOf("await dismissBlockingOverlays(page)");
    const shotAt = branch.indexOf("captureScreenshot(page)");
    expect(dismissAt).toBeGreaterThan(-1);
    expect(shotAt).toBeGreaterThan(dismissAt);
  });

  it("captures the list-page screenshot and source before performForEach navigates away", () => {
    const shotAt = branch.indexOf("const beforeBase64 = wantListDebug ? await captureScreenshot(page) : null;");
    const srcAt = branch.indexOf("const beforeSource = wantListDebug ? await capturePageSource(page) : null;");
    const loopAt = branch.indexOf(
      "await performForEach(page, forEachLink, actions, forEachMatch, listWait, {"
    );
    expect(shotAt).toBeGreaterThan(-1);
    expect(srcAt).toBeGreaterThan(shotAt);
    expect(loopAt).toBeGreaterThan(srcAt);
  });

  it("returns the list-page evidence when the loop found nothing or any item failed", () => {
    expect(branch).toContain("const listDebug = fe.items === 0 || fe.failed > 0;");
    expect(branch).toContain("html: listDebug && beforeSource ? beforeSource : \"\"");
    expect(branch).toContain("...(beforeBase64 && listDebug ? { screenshotBeforeBase64: beforeBase64 } : {})");
    expect(branch).toContain("...(beforeSource && listDebug ? { pageSourceBefore: beforeSource } : {})");
  });

  it("captures only when debug or a screenshot was asked for, so clean sweeps pay nothing extra", () => {
    expect(branch).toContain("const wantListDebug = wantDebug || wantScreenshot;");
    // The before fields ride the diagnostic flag only: a clean sweep
    // returns no list capture.
    expect(branch.indexOf("screenshotBeforeBase64")).toBeGreaterThan(
      branch.indexOf("const listDebug")
    );
  });
});

describe("the lead screenshot path dismisses before it captures", () => {
  const server = readFileSync(new URL("../vps/aiflow-render/server.mjs", import.meta.url), "utf8");
  const redeploy = readFileSync(
    new URL("../debug/aiflow-render-redeploy-source.ts", import.meta.url),
    "utf8"
  );

  it("imports the dismisser into the render service", () => {
    const impEnd = server.indexOf('from "./actions.mjs"');
    expect(impEnd).toBeGreaterThan(-1);
    expect(server.slice(impEnd - 500, impEnd)).toContain("dismissReferralExchangeAnnouncements");
  });

  it("swallows a dismissal failure so the lead still sends", () => {
    const start = server.indexOf("async function dismissAnnouncementsBeforeCapture");
    expect(start).toBeGreaterThan(-1);
    const helper = server.slice(start, server.indexOf("\nasync function", start + 20));
    expect(helper).toContain("try");
    expect(helper).toContain("catch");
    expect(helper).toContain("dismissReferralExchangeAnnouncements(page)");
  });

  it("runs on both extract paths before the page is read or screenshotted", () => {
    for (const marker of ["Unauthenticated render", "The SPA has already been settled"]) {
      const start = server.indexOf(marker);
      expect(start, marker).toBeGreaterThan(-1);
      const slice = server.slice(start, start + 8000);
      const dismissAt = slice.indexOf("await dismissAnnouncementsBeforeCapture(page)");
      const readAt = slice.indexOf("const html = await page.content()");
      const shotAt = slice.indexOf("captureScreenshot(page)");
      expect(dismissAt, marker).toBeGreaterThan(-1);
      expect(readAt, marker).toBeGreaterThan(dismissAt);
      expect(shotAt, marker).toBeGreaterThan(readAt);
    }
  });

  it("dismisses after a successful action, and not on the failure screenshot", () => {
    const start = server.indexOf("async function respondWithActions(");
    const end = server.indexOf("POST /pdf", start);
    const body = server.slice(start, end);
    const failAt = body.indexOf('error: "action_failed"');
    expect(failAt).toBeGreaterThan(-1);
    expect(body.slice(0, failAt)).not.toContain("dismissAnnouncementsBeforeCapture");
    const success = body.slice(failAt);
    const dismissAt = success.indexOf("dismissAnnouncementsBeforeCapture");
    const shotAt = success.indexOf("captureScreenshot");
    expect(dismissAt).toBeGreaterThan(-1);
    expect(shotAt).toBeGreaterThan(dismissAt);
  });

  it("does not dismiss during a dry run, which must not click", () => {
    const start = server.indexOf("async function respondWithActionChecks(");
    const body = server.slice(start, server.indexOf("\nasync function", start + 10));
    expect(body).not.toContain("dismissAnnouncementsBeforeCapture");
    expect(body).not.toContain("dismissReferralExchangeAnnouncements");
  });

  it("the render redeploy refuses a box that is missing the dismisser", () => {
    expect(redeploy).toContain("dismissReferralExchangeAnnouncements");
    expect(redeploy).toContain("dismissAnnouncementsBeforeCapture");
  });
});
