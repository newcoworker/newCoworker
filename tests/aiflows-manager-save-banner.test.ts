/**
 * @vitest-environment happy-dom
 *
 * Failed save keeps Saved heading (Bugbot c66xd8Y, #2308 round 5): a later
 * failed save must clear the previous sender-identity banner, so the new
 * error shows on top of copy still claiming the last attempt saved. The
 * 6-item ask (NCPO review PASSED) also covers a thrown fetch, stale errors
 * across editor opens, and the banner going stale once the editor diverges.
 */
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AbstractIntlMessages } from "next-intl";
import en from "../messages/en.json";
import { AiFlowsManager } from "@/components/dashboard/AiFlowsManager";
import type { AiFlowRow } from "@/lib/ai-flows/db";
import {
  click,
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
const FLOW_ID_2 = "33333333-3333-4333-8333-333333333333";

function flowRow(id = FLOW_ID, name = "Manual test flow"): AiFlowRow {
  return {
    id,
    business_id: BIZ,
    name,
    enabled: true,
    definition: {
      version: 1,
      trigger: { channel: "manual" },
      steps: [{ id: "s_first", type: "send_sms", to: "{{vars.lead_phone}}", body: "Hi" }]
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

type PatchOutcome =
  | { kind: "json"; body: unknown; status?: number }
  | { kind: "throw"; error: Error };

let root: Root | null = null;
let fetchMock: ReturnType<typeof vi.fn>;
let patchCalls = 0;
let patchScript: PatchOutcome[] = [];

function installFetch(script: PatchOutcome[]) {
  patchScript = script;
  patchCalls = 0;
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "PATCH" && url.includes("/api/aiflows/")) {
      patchCalls += 1;
      const outcome = patchScript[Math.min(patchCalls - 1, patchScript.length - 1)];
      if (outcome.kind === "throw") throw outcome.error;
      return json(outcome.body, outcome.status ?? 200);
    }
    if (url.startsWith("/api/aiflows")) {
      return json({ ok: true, data: [flowRow(), flowRow(FLOW_ID_2, "Second flow")] });
    }
    return json({ ok: true, data: {} });
  });
  vi.stubGlobal("fetch", fetchMock);
}

function saveButton(): HTMLButtonElement {
  const buttons = Array.from(document.querySelectorAll("button"));
  const found = buttons.find((b) => b.textContent?.trim() === "Save AiFlow");
  if (!found) throw new Error("Save AiFlow button not found");
  return found as HTMLButtonElement;
}

function editButtons(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll('button[aria-label="Edit"]')) as HTMLButtonElement[];
}

function nameInputWithValue(value: string): HTMLInputElement {
  const inputs = Array.from(document.querySelectorAll("input"));
  const found = inputs.find((i) => i.value === value);
  if (!found) throw new Error(`Flow name input with value "${value}" not found`);
  return found as HTMLInputElement;
}

function nameInput(): HTMLInputElement {
  return nameInputWithValue("Manual test flow");
}

function hasSavedHeading(): boolean {
  return document.body.textContent?.includes("Saved, but") ?? false;
}

async function mountManager() {
  const messages = en as unknown as AbstractIntlMessages;
  root = await mount(
    withIntl(
      "en",
      messages,
      createElement(AiFlowsManager, {
        businessId: BIZ,
        businessType: "salon",
        initialFlows: [flowRow(), flowRow(FLOW_ID_2, "Second flow")],
        initialEditId: FLOW_ID
      })
    )
  );
}

beforeEach(() => {
  installFetch([]);
});

afterEach(async () => {
  if (root) await unmount(root);
  root = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AiFlowsManager failed save clears the Saved banner", () => {
  it("a successful save followed by a failed save renders only the error", async () => {
    installFetch([
      {
        kind: "json",
        body: { ok: true, data: { id: FLOW_ID, warnings: ["SMS step does not say who it is from"] } }
      },
      { kind: "json", body: { ok: false, error: { message: "Save failed: boom" } } }
    ]);
    await mountManager();

    // First save: lands with a sender-identity warning, banner appears.
    await click(saveButton());
    await settle();
    expect(patchCalls).toBe(1);
    expect(hasSavedHeading()).toBe(true);

    // Second save: fails. Only the error may show.
    await click(saveButton());
    await settle();
    expect(patchCalls).toBe(2);
    expect(document.body.textContent).toContain("Save failed: boom");
    expect(hasSavedHeading()).toBe(false);
  });

  it("a thrown fetch shows the Save failed error", async () => {
    installFetch([{ kind: "throw", error: new Error("network down") }]);
    await mountManager();

    await click(saveButton());
    await settle();
    expect(patchCalls).toBe(1);
    expect(document.body.textContent).toContain("Save failed");
    expect(hasSavedHeading()).toBe(false);
  });

  it("opening another flow after a failed save shows no stale error", async () => {
    installFetch([{ kind: "json", body: { ok: false, error: { message: "Save failed: boom" } } }]);
    await mountManager();

    await click(saveButton());
    await settle();
    expect(patchCalls).toBe(1);
    expect(document.body.textContent).toContain("Save failed: boom");

    // Close the editor (the flow list only renders once it is closed), then
    // open the second flow: the failed save's error must not follow.
    const cancel = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Cancel"
    );
    if (!cancel) throw new Error("Cancel button not found");
    await click(cancel);
    await settle();
    const edits = editButtons();
    expect(edits.length).toBeGreaterThanOrEqual(2);
    await click(edits[1]);
    await settle();
    expect(document.body.textContent).not.toContain("Save failed: boom");
    expect(nameInputWithValue("Second flow").value).toBe("Second flow");
  });

  it("editing after save-with-warnings hides the Saved banner", async () => {
    installFetch([
      {
        kind: "json",
        body: { ok: true, data: { id: FLOW_ID, warnings: ["SMS step does not say who it is from"] } }
      }
    ]);
    await mountManager();

    // Save lands with a sender-identity warning, banner appears.
    await click(saveButton());
    await settle();
    expect(patchCalls).toBe(1);
    expect(hasSavedHeading()).toBe(true);

    // Edit the name: the editor diverged from its saved baseline, so the
    // "Saved, but..." banner must go (it describes the saved definition,
    // not the draft now on screen).
    await setInputValue(nameInput(), "Manual test flow (edited)");
    await settle();
    expect(hasSavedHeading()).toBe(false);
  });
});
