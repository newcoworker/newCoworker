/**
 * @vitest-environment happy-dom
 *
 * Flow editor Page filter (PR 5 of 6): the AiFlows list offers a Page
 * dropdown fed by the connected Meta Pages, filters the list to the flows
 * that listen to that Page's leads and comments, and explains that each
 * event carries its Page name and label and that comment replies go out
 * from the matching Page.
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

const CONNECTIONS = [
  {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    business_id: BIZ,
    status: "active",
    page_id: "p1",
    page_name: "Acme Bakery",
    label: "Main Page",
    account_name: "Acme",
    instagram_account_id: "ig-1",
    instagram_username: "acmebakery",
    is_active: true,
    has_page_token: true,
    needs_reconnect: false,
    dm_auto_reply_enabled: true
  },
  {
    id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    business_id: BIZ,
    status: "active",
    page_id: "p2",
    page_name: "Second Shop",
    label: null,
    account_name: "Second",
    instagram_account_id: "ig-2",
    instagram_username: "secondshop",
    is_active: true,
    has_page_token: true,
    needs_reconnect: false,
    dm_auto_reply_enabled: true
  }
];

function flowRow(id: string, name: string, definition: AiFlowRow["definition"]): AiFlowRow {
  return {
    id,
    business_id: BIZ,
    name,
    enabled: true,
    definition,
    created_by: null,
    created_at: "2026-11-01T00:00:00.000Z",
    updated_at: "2026-11-01T00:00:00.000Z"
  };
}

const EVERY_PAGE_LEAD_FLOW = flowRow("11111111-1111-4111-8111-111111111111", "Lead flow for every Page", {
  version: 1,
  trigger: {
    channel: "webhook",
    conditions: [{ type: "from_matches", value: "facebook_lead_ads" }]
  },
  steps: []
} as AiFlowRow["definition"]);

const ACME_LEAD_FLOW = flowRow("22222222-2222-4222-8222-222222222222", "Acme lead flow", {
  version: 1,
  trigger: {
    channel: "webhook",
    conditions: [
      { type: "from_matches", value: "facebook_lead_ads" },
      { type: "contains", value: "Acme Bakery" }
    ]
  },
  steps: []
} as AiFlowRow["definition"]);

const MANUAL_FLOW = flowRow("33333333-3333-4333-8333-333333333333", "Manual flow", {
  version: 1,
  trigger: { channel: "manual" },
  steps: []
} as AiFlowRow["definition"]);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

let root: Root | null = null;

function installFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/integrations/meta")) {
        return json({ ok: true, data: { connection: null, connections: CONNECTIONS, pages: [] } });
      }
      return json({ ok: true, data: {} });
    })
  );
}

function pageSelect(): HTMLSelectElement {
  const found = document.querySelector('select[aria-label="Filter flows by Page"]');
  if (!found) throw new Error("Page filter select not found");
  return found as HTMLSelectElement;
}

async function setSelectValue(select: HTMLSelectElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
    if (!setter) throw new Error("HTMLSelectElement value setter missing");
    setter.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
}

function bodyText(): string {
  return document.body.textContent ?? "";
}

function showsFlow(name: string): boolean {
  return bodyText().includes(name);
}

async function mountManager(flows: AiFlowRow[]) {
  const messages = en as unknown as AbstractIntlMessages;
  root = await mount(
    withIntl(
      "en",
      messages,
      createElement(AiFlowsManager, {
        businessId: BIZ,
        businessType: "salon",
        initialFlows: flows
      })
    )
  );
  await settle();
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

describe("AiFlowsManager Meta Page filter", () => {
  it("lists the connected Pages and explains how events carry them", async () => {
    await mountManager([EVERY_PAGE_LEAD_FLOW, ACME_LEAD_FLOW, MANUAL_FLOW]);

    const select = pageSelect();
    const options = Array.from(select.options).map((o) => o.textContent?.trim());
    expect(options).toEqual(["All Pages", "Main Page (Acme Bakery)", "Second Shop"]);
    expect(bodyText()).toContain("Leads and comments carry the Page they came from");
    expect(bodyText()).toContain("a comment reply goes out from the Page the comment was left on");
    expect(showsFlow("Lead flow for every Page")).toBe(true);
    expect(showsFlow("Acme lead flow")).toBe(true);
    expect(showsFlow("Manual flow")).toBe(true);
  });

  it("narrows the list to the flows that listen to the chosen Page", async () => {
    await mountManager([EVERY_PAGE_LEAD_FLOW, ACME_LEAD_FLOW, MANUAL_FLOW]);

    await setSelectValue(pageSelect(), "p1");
    expect(showsFlow("Lead flow for every Page")).toBe(true);
    expect(showsFlow("Acme lead flow")).toBe(true);
    expect(showsFlow("Manual flow")).toBe(false);

    await setSelectValue(pageSelect(), "p2");
    expect(showsFlow("Lead flow for every Page")).toBe(true);
    expect(showsFlow("Acme lead flow")).toBe(false);
    expect(showsFlow("Manual flow")).toBe(false);

    await setSelectValue(pageSelect(), "");
    expect(showsFlow("Acme lead flow")).toBe(true);
    expect(showsFlow("Manual flow")).toBe(true);
  });

  it("says so plainly when no flow listens to the chosen Page", async () => {
    await mountManager([ACME_LEAD_FLOW, MANUAL_FLOW]);

    await setSelectValue(pageSelect(), "p2");
    expect(showsFlow("Acme lead flow")).toBe(false);
    expect(showsFlow("Manual flow")).toBe(false);
    expect(bodyText()).toContain("No flows for this Page yet.");
  });

  it("hides the filter when no Meta Page is connected", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/integrations/meta")) {
          return json({ ok: true, data: { connection: null, connections: [], pages: [] } });
        }
        return json({ ok: true, data: {} });
      })
    );
    await mountManager([EVERY_PAGE_LEAD_FLOW, MANUAL_FLOW]);
    expect(document.querySelector('select[aria-label="Filter flows by Page"]')).toBeNull();
    expect(showsFlow("Lead flow for every Page")).toBe(true);
    expect(showsFlow("Manual flow")).toBe(true);
  });
});
