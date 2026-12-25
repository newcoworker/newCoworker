/**
 * @vitest-environment happy-dom
 *
 * The forEachLinkMatchText box must keep raw text while typing (lupe low on
 * #2577): it used to split/trim/drop empties on every keystroke, so the
 * space inside "awaiting update" and the trailing comma before a second
 * phrase were stripped as typed and the phrases could never be entered.
 * The field now holds a draft and parses on blur, like FailWhenBlankField.
 */
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AbstractIntlMessages } from "next-intl";
import en from "../messages/en.json";
import { AiFlowsManager } from "@/components/dashboard/AiFlowsManager";
import type { AiFlowRow } from "@/lib/ai-flows/db";
import {
  blurInput,
  click,
  focusInput,
  mount,
  setInputValue,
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

function flowRow(matchText: string[]): AiFlowRow {
  return {
    id: FLOW_ID,
    business_id: BIZ,
    name: "Clever sweep",
    enabled: true,
    definition: {
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        {
          id: "s_browse",
          type: "browse_action",
          urlVar: "lead_url",
          actions: [{ kind: "click_text", target: "Save update" }],
          forEachLink: '#hub-tabpanel li[data-perf="today-row"] button.text-left',
          forEachLinkMatchText: matchText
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
let patchBodies: unknown[] = [];

function installFetch(matchText: string[]) {
  patchBodies = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "PATCH" && url.includes("/api/aiflows/")) {
      patchBodies.push(JSON.parse(String(init.body)));
      return json({ ok: true, data: { id: FLOW_ID } });
    }
    if (url.startsWith("/api/aiflows")) {
      return json({ ok: true, data: [flowRow(matchText)] });
    }
    return json({ ok: true, data: {} });
  });
  vi.stubGlobal("fetch", fetchMock);
}

function buttonWithText(text: string): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === text
  );
  if (!found) throw new Error(`Button with text "${text}" not found`);
  return found as HTMLButtonElement;
}

/** The marker-phrase box: the input whose current value is the joined phrases. */
function matchTextInput(value: string): HTMLInputElement {
  const inputs = Array.from(document.querySelectorAll("input")).filter(
    (i) => (i as HTMLInputElement).value === value
  );
  if (inputs.length !== 1) {
    throw new Error(`Expected exactly 1 input with value "${value}", found ${inputs.length}`);
  }
  return inputs[0] as HTMLInputElement;
}

/**
 * Type one character at the end of what the box currently shows, the way a
 * real user types. Appending to input.value matters: on the broken handler
 * a trailing space or comma is erased on the next render, so the next
 * letter lands on the trimmed text instead.
 */
async function typeText(input: HTMLInputElement, text: string): Promise<void> {
  for (const ch of text) {
    await setInputValue(input, input.value + ch);
  }
}

function savedStep(): Record<string, unknown> {
  expect(patchBodies.length).toBeGreaterThan(0);
  const body = patchBodies[patchBodies.length - 1] as {
    definition: { steps: Record<string, unknown>[] };
  };
  expect(body.definition.steps).toHaveLength(1);
  return body.definition.steps[0];
}

async function mountManager(matchText: string[]) {
  installFetch(matchText);
  const messages = en as unknown as AbstractIntlMessages;
  root = await mount(
    withIntl(
      "en",
      messages,
      createElement(AiFlowsManager, {
        businessId: BIZ,
        businessType: "salon",
        initialFlows: [flowRow(matchText)],
        initialEditId: FLOW_ID
      })
    )
  );
  await click(buttonWithText("Classic"));
  await settle();
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(async () => {
  if (root) await unmount(root);
  root = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AiFlowsManager forEachLinkMatchText edit keeps raw text while typing", () => {
  it("typing a space inside a phrase survives and saves the whole phrase", async () => {
    await mountManager(["awaiting"]);
    const input = matchTextInput("awaiting");
    await focusInput(input);
    await typeText(input, " update");
    // Before blur the draft is exactly what was typed, space included.
    expect(input.value).toBe("awaiting update");
    await blurInput(input);
    await click(buttonWithText("Save AiFlow"));
    await settle();
    expect(savedStep().forEachLinkMatchText).toEqual(["awaiting update"]);
  });

  it("typing a trailing comma and a second phrase saves both phrases", async () => {
    await mountManager(["awaiting update"]);
    const input = matchTextInput("awaiting update");
    await focusInput(input);
    await typeText(input, ", needs review");
    expect(input.value).toBe("awaiting update, needs review");
    await blurInput(input);
    await click(buttonWithText("Save AiFlow"));
    await settle();
    expect(savedStep().forEachLinkMatchText).toEqual(["awaiting update", "needs review"]);
  });
});
