/**
 * @vitest-environment happy-dom
 *
 * Dashboard edit must not flatten an array marker into one combined needle
 * (lupe low on #2411, comment r4789603565): the AlreadyDoneMarkers box shows
 * an array joined with ", ", and onChange used to store the whole box text as
 * one string, so any edit flattened ["already been claimed",
 * "no longer available"] into a single needle classifyPageMarkers never
 * matches. continueWhenText shares the path. update_flow / MCP is unaffected;
 * this is only the dashboard edit path.
 */
import { act, createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AbstractIntlMessages } from "next-intl";
import en from "../messages/en.json";
import { AiFlowsManager } from "@/components/dashboard/AiFlowsManager";
import type { AiFlowRow } from "@/lib/ai-flows/db";
import {
  click,
  mount,
  settle,
  unmount,
  withIntl
} from "./dashboard-client-render";
import type { Root } from "react-dom/client";

vi.mock("next/link", async () => {
  const React = await import("react");
  return {
    default: (props: { href: string; children?: ReactNode; className?: string }) =>
      React.createElement("a", { href: props.href, className: props.className }, props.children)
  };
});

const BIZ = "11111111-1111-4111-8111-111111111111";
const FLOW_ID = "22222222-2222-4222-8222-222222222222";

const CLAIMED = ["already been claimed", "no longer available"];

function flowRow(markers: {
  skipWhenText?: string | string[];
  continueWhenText?: string | string[];
}): AiFlowRow {
  return {
    id: FLOW_ID,
    business_id: BIZ,
    name: "Manual test flow",
    enabled: true,
    definition: {
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        {
          id: "s_browse",
          type: "browse_action",
          urlVar: "lead_url",
          actions: [{ kind: "click_text", target: "Claim" }],
          ...(markers.skipWhenText !== undefined
            ? { skipWhenText: markers.skipWhenText }
            : {}),
          ...(markers.continueWhenText !== undefined
            ? { continueWhenText: markers.continueWhenText }
            : {})
        }
      ]
    },
    created_by: null,
    created_at: "2026-11-01T00:00:00.000Z",
    updated_at: "2026-11-01T00:00:00.000Z"
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

let root: Root | null = null;
let fetchMock: ReturnType<typeof vi.fn>;
let patchBodies: unknown[] = [];

function installFetch() {
  patchBodies = [];
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "PATCH" && url.includes("/api/aiflows/")) {
      patchBodies.push(JSON.parse(String(init.body)));
      return json({ ok: true, data: { id: FLOW_ID } });
    }
    if (url.startsWith("/api/aiflows?")) {
      return json({ ok: true, data: [flowRow({ skipWhenText: CLAIMED })] });
    }
    if (url.startsWith("/api/aiflows")) {
      return json({ ok: true, data: [flowRow({ skipWhenText: CLAIMED })] });
    }
    return json({ ok: true, data: {} });
  });
  vi.stubGlobal("fetch", fetchMock);
}

function buttonWithText(text: string): HTMLButtonElement {
  const buttons = Array.from(document.querySelectorAll("button"));
  const found = buttons.find((b) => b.textContent?.trim() === text);
  if (!found) throw new Error(`Button with text "${text}" not found`);
  return found as HTMLButtonElement;
}

function textareaWithPlaceholder(placeholder: string): HTMLTextAreaElement {
  const areas = Array.from(document.querySelectorAll(`textarea[placeholder="${placeholder}"]`));
  if (areas.length !== 1) {
    throw new Error(`Expected exactly 1 textarea with placeholder "${placeholder}", found ${areas.length}`);
  }
  return areas[0] as HTMLTextAreaElement;
}

function stopInput(): HTMLTextAreaElement {
  return textareaWithPlaceholder("already claimed");
}

function continueInput(): HTMLTextAreaElement {
  return textareaWithPlaceholder("you accepted this lead");
}

/**
 * Set a textarea's value the way React expects: the native setter plus
 * input/change events, so the onChange handler runs. Mirrors setInputValue
 * in dashboard-client-render, which is typed for HTMLInputElement.
 */
async function setTextareaValue(textarea: HTMLTextAreaElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    if (!setter) throw new Error("HTMLTextAreaElement value setter missing");
    setter.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

/** Focus a textarea the way a real user does, so onFocus handlers run. */
async function focusTextarea(textarea: HTMLTextAreaElement): Promise<void> {
  await act(async () => {
    textarea.focus();
  });
  await settle();
}

/**
 * Blur a textarea the way a real user does when they click elsewhere:
 * in a real browser the mousedown moves focus and the input's onBlur fires
 * before the click handler. happy-dom's click does not move focus, so tests
 * that type and then save must blur explicitly.
 */
async function blurTextarea(textarea: HTMLTextAreaElement): Promise<void> {
  await act(async () => {
    textarea.blur();
  });
  await settle();
}

function savedStep(): Record<string, unknown> {
  expect(patchBodies.length).toBeGreaterThan(0);
  const body = patchBodies[patchBodies.length - 1] as {
    definition: { steps: Record<string, unknown>[] };
  };
  expect(body.definition.steps).toHaveLength(1);
  return body.definition.steps[0];
}

/**
 * Type one character at the end of what the box currently shows, the way a
 * real user types. Appending to input.value (not to a fixed string) matters:
 * on the broken handler a trailing space or comma is erased on the next
 * render, so the next letter lands on the trimmed text instead.
 */
async function typeChar(input: HTMLTextAreaElement, ch: string): Promise<void> {
  await setTextareaValue(input, input.value + ch);
}

async function typeText(input: HTMLTextAreaElement, text: string): Promise<void> {
  for (const ch of text) {
    await typeChar(input, ch);
  }
}

async function mountManager(markers: {
  skipWhenText?: string | string[];
  continueWhenText?: string | string[];
}) {
  const messages = en as unknown as AbstractIntlMessages;
  root = await mount(
    withIntl(
      "en",
      messages,
      createElement(AiFlowsManager, {
        businessId: BIZ,
        businessType: "salon",
        initialFlows: [flowRow(markers)],
        initialEditId: FLOW_ID
      })
    )
  );
  // The step list (with the marker boxes) renders in classic mode.
  await click(buttonWithText("Classic"));
  await settle();
}

beforeEach(() => {
  window.localStorage.clear();
  installFetch();
});

afterEach(async () => {
  if (root) await unmount(root);
  root = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AiFlowsManager marker edit keeps an array an array", () => {
  it("editing the joined two-phrase box without changing the phrases still saves an array of two", async () => {
    await mountManager({ skipWhenText: CLAIMED });
    expect(stopInput().value).toBe("already been claimed\nno longer available");
    await focusTextarea(stopInput());
    // A real edit: type a character, then delete it again. The phrases never
    // change, but onChange fires twice, so a flattening onChange would store
    // the joined text as one needle.
    await setTextareaValue(stopInput(), "already been claimed\nno longer available!");
    await setTextareaValue(stopInput(), "already been claimed\nno longer available");
    // Clicking Save in a real browser blurs the box first; the blur is what
    // commits the typed text to the stored value.
    await blurTextarea(stopInput());
    await click(buttonWithText("Save AiFlow"));
    await settle();
    expect(savedStep().skipWhenText).toEqual(["already been claimed", "no longer available"]);
  });

  it("a typo in the second phrase still saves an array of two", async () => {
    await mountManager({ skipWhenText: CLAIMED });
    await focusTextarea(stopInput());
    await setTextareaValue(stopInput(), "already been claimed\nno longer availabel");
    await blurTextarea(stopInput());
    await click(buttonWithText("Save AiFlow"));
    await settle();
    expect(savedStep().skipWhenText).toEqual(["already been claimed", "no longer availabel"]);
  });

  it("a single new phrase with no comma becomes a string", async () => {
    await mountManager({ skipWhenText: "already claimed" });
    expect(stopInput().value).toBe("already claimed");
    await focusTextarea(stopInput());
    await setTextareaValue(stopInput(), "lead taken");
    await blurTextarea(stopInput());
    await click(buttonWithText("Save AiFlow"));
    await settle();
    expect(savedStep().skipWhenText).toBe("lead taken");
  });

  it("six phrases are capped at five per markerTextSchema", async () => {
    await mountManager({ skipWhenText: CLAIMED });
    await focusTextarea(stopInput());
    await setTextareaValue(stopInput(), "one\ntwo\nthree\nfour\nfive\nsix");
    await blurTextarea(stopInput());
    await click(buttonWithText("Save AiFlow"));
    await settle();
    expect(savedStep().skipWhenText).toEqual(["one", "two", "three", "four", "five"]);
  });

  it("saving with no edit keeps the original array", async () => {
    await mountManager({ skipWhenText: CLAIMED });
    await click(buttonWithText("Save AiFlow"));
    await settle();
    expect(savedStep().skipWhenText).toEqual(["already been claimed", "no longer available"]);
  });

  it("continueWhenText shares the path: editing its joined box still saves an array of two", async () => {
    await mountManager({ continueWhenText: ["you accepted this lead", "details pending"] });
    expect(continueInput().value).toBe("you accepted this lead\ndetails pending");
    await focusTextarea(continueInput());
    await setTextareaValue(continueInput(), "you accepted this lead\ndetails pendin");
    await blurTextarea(continueInput());
    await click(buttonWithText("Save AiFlow"));
    await settle();
    expect(savedStep().continueWhenText).toEqual(["you accepted this lead", "details pendin"]);
  });

  it("typing a trailing space after 'lead' then 't' keeps the space in the box", async () => {
    await mountManager({ skipWhenText: "lead" });
    expect(stopInput().value).toBe("lead");
    await focusTextarea(stopInput());
    // The space must survive the next render: on the broken handler the box
    // redisplays as "lead", so the next letter becomes "leadt".
    await typeChar(stopInput(), " ");
    expect(stopInput().value).toBe("lead ");
    await typeChar(stopInput(), "t");
    expect(stopInput().value).toBe("lead t");
    await blurTextarea(stopInput());
    await click(buttonWithText("Save AiFlow"));
    await settle();
    expect(savedStep().skipWhenText).toBe("lead t");
  });

  it("typing a newline after a first phrase lets a second phrase start", async () => {
    await mountManager({ skipWhenText: "lead" });
    expect(stopInput().value).toBe("lead");
    await focusTextarea(stopInput());
    await setTextareaValue(stopInput(), "already been claimed");
    // The newline must survive the next render: the box shows the raw typed
    // text while focused, so a second phrase can be started with Enter.
    await typeChar(stopInput(), "\n");
    expect(stopInput().value).toBe("already been claimed\n");
    await typeText(stopInput(), "no longer available");
    expect(stopInput().value).toBe("already been claimed\nno longer available");
    await blurTextarea(stopInput());
    await click(buttonWithText("Save AiFlow"));
    await settle();
    expect(savedStep().skipWhenText).toEqual(["already been claimed", "no longer available"]);
  });

  it("focusing then blurring a stored string containing a comma without editing keeps the string", async () => {
    await mountManager({ skipWhenText: "Sorry, this lead was claimed" });
    expect(stopInput().value).toBe("Sorry, this lead was claimed");
    await focusTextarea(stopInput());
    await blurTextarea(stopInput());
    await click(buttonWithText("Save AiFlow"));
    await settle();
    // A blur that changed nothing must leave the stored value alone: parsing
    // the joined text would split the single comma-containing phrase into an
    // array, and "Sorry" alone would then match almost any page.
    expect(savedStep().skipWhenText).toBe("Sorry, this lead was claimed");
  });

  it("YB0H: a typo edit to a stored comma-containing phrase keeps it one string", async () => {
    await mountManager({ skipWhenText: "Sorry, this lead was claimed" });
    expect(stopInput().value).toBe("Sorry, this lead was claimed");
    await focusTextarea(stopInput());
    await typeChar(stopInput(), "!");
    expect(stopInput().value).toBe("Sorry, this lead was claimed!");
    await blurTextarea(stopInput());
    await click(buttonWithText("Save AiFlow"));
    await settle();
    // Commas stay inside a phrase: the edit must not split the single
    // stored phrase into an array, or "Sorry" alone would then match
    // almost any page.
    expect(savedStep().skipWhenText).toBe("Sorry, this lead was claimed!");
  });

  it("a stored comma-containing phrase saves unchanged with no edit", async () => {
    await mountManager({ skipWhenText: "Sorry, no longer available" });
    expect(stopInput().value).toBe("Sorry, no longer available");
    await click(buttonWithText("Save AiFlow"));
    await settle();
    expect(savedStep().skipWhenText).toBe("Sorry, no longer available");
  });

  it("a typo edit to 'Sorry, no longer available' keeps it one string", async () => {
    await mountManager({ skipWhenText: "Sorry, no longer available" });
    await focusTextarea(stopInput());
    await typeChar(stopInput(), "!");
    await blurTextarea(stopInput());
    await click(buttonWithText("Save AiFlow"));
    await settle();
    expect(savedStep().skipWhenText).toBe("Sorry, no longer available!");
  });

  it("a trailing empty line while typing is kept in the box until blur", async () => {
    await mountManager({ skipWhenText: "lead" });
    expect(stopInput().value).toBe("lead");
    await focusTextarea(stopInput());
    // Pressing Enter after a phrase leaves an empty line in the box while
    // typing; the blank line is only dropped when the text is parsed on blur.
    await typeChar(stopInput(), "\n");
    expect(stopInput().value).toBe("lead\n");
    await blurTextarea(stopInput());
    expect(stopInput().value).toBe("lead");
    await click(buttonWithText("Save AiFlow"));
    await settle();
    expect(savedStep().skipWhenText).toBe("lead");
  });
});
