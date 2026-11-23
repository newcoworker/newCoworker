/**
 * @vitest-environment happy-dom
 *
 * Failed save keeps Saved heading (Bugbot c66xd8Y, #2308 round 5): a later
 * failed save must clear the previous sender-identity banner, so the new
 * error shows on top of copy still claiming the last attempt saved.
 */
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AbstractIntlMessages } from "next-intl";
import en from "../messages/en.json";
import { AiFlowsManager } from "@/components/dashboard/AiFlowsManager";
import type { AiFlowRow } from "@/lib/ai-flows/db";
import { click, mount, settle, unmount, withIntl } from "./dashboard-client-render";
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

function flowRow(): AiFlowRow {
  return {
    id: FLOW_ID,
    business_id: BIZ,
    name: "Manual test flow",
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

let root: Root | null = null;
let fetchMock: ReturnType<typeof vi.fn>;
let patchCalls = 0;

function installFetch() {
  patchCalls = 0;
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "PATCH" && url.includes("/api/aiflows/")) {
      patchCalls += 1;
      if (patchCalls === 1) {
        // First save lands with a sender-identity warning: the editor stays
        // open with the "Saved, but..." banner.
        return json({
          ok: true,
          data: { id: FLOW_ID, warnings: ["SMS step does not say who it is from"] }
        });
      }
      // Second save fails.
      return json({ ok: false, error: { message: "Save failed: boom" } });
    }
    if (url.startsWith("/api/aiflows")) {
      return json({ ok: true, data: [flowRow()] });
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

function hasSavedHeading(): boolean {
  return document.body.textContent?.includes("Saved, but") ?? false;
}

beforeEach(() => {
  installFetch();
});

afterEach(async () => {
  if (root) await unmount(root);
  root = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AiFlowsManager failed save clears the Saved banner", () => {
  it("a successful save followed by a failed save renders only the error", async () => {
    const messages = en as unknown as AbstractIntlMessages;
    root = await mount(
      withIntl(
        "en",
        messages,
        createElement(AiFlowsManager, {
          businessId: BIZ,
          businessType: "salon",
          initialFlows: [flowRow()],
          initialEditId: FLOW_ID
        })
      )
    );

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
});
