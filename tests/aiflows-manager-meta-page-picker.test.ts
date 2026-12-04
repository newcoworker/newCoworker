/**
 * @vitest-environment happy-dom
 *
 * Flow editor Page picker (PR 5 of 6, gap fix): a Meta webhook flow's trigger
 * editor offers a picker of the business's connected Pages. Picking one
 * writes an equals condition on page_id (Facebook lead/comment flows) or
 * instagram_account_id (Instagram comment flows); the row shows the picked
 * Page by name or label and removes like any other condition. The picker
 * never appears for non-Meta triggers, and the existing from_matches source
 * pins keep working alongside the pin.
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

function flowRow(
  id: string,
  name: string,
  definition: AiFlowRow["definition"]
): AiFlowRow {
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

function webhookFlow(id: string, name: string, source: string): AiFlowRow {
  return flowRow(id, name, {
    version: 1,
    trigger: {
      channel: "webhook",
      conditions: [{ type: "from_matches", value: source }]
    },
    steps: []
  } as AiFlowRow["definition"]);
}

const LEAD_FLOW = webhookFlow(
  "11111111-1111-4111-8111-111111111111",
  "Lead flow",
  "facebook_lead_ads"
);
const IG_COMMENT_FLOW = webhookFlow(
  "22222222-2222-4222-8222-222222222222",
  "IG comment flow",
  "instagram_comment"
);
const MANUAL_FLOW = flowRow("33333333-3333-4333-8333-333333333333", "Manual flow", {
  version: 1,
  trigger: { channel: "manual" },
  steps: []
} as AiFlowRow["definition"]);
const BRIDGE_FLOW = webhookFlow(
  "44444444-4444-4444-8444-444444444444",
  "Bridge flow",
  "zapier"
);

function pinnedLeadFlow(): AiFlowRow {
  return flowRow("55555555-5555-4555-8555-555555555555", "Pinned lead flow", {
    version: 1,
    trigger: {
      channel: "webhook",
      conditions: [
        { type: "from_matches", value: "facebook_lead_ads" },
        { type: "field_equals", field: "page_id", value: "p1" }
      ]
    },
    steps: []
  } as AiFlowRow["definition"]);
}

function pinnedIgFlow(): AiFlowRow {
  return flowRow("66666666-6666-4666-8666-666666666666", "Pinned IG flow", {
    version: 1,
    trigger: {
      channel: "webhook",
      conditions: [
        { type: "from_matches", value: "instagram_comment" },
        { type: "field_equals", field: "instagram_account_id", value: "ig-1" }
      ]
    },
    steps: []
  } as AiFlowRow["definition"]);
}

function stalePinFlow(): AiFlowRow {
  // A leftover instagram pin on a Facebook flow (from an earlier source
  // switch): the picker must clear it the next time a Page is picked.
  return flowRow("77777777-7777-4777-8777-777777777777", "Stale pin flow", {
    version: 1,
    trigger: {
      channel: "webhook",
      conditions: [
        { type: "from_matches", value: "facebook_lead_ads" },
        { type: "field_equals", field: "instagram_account_id", value: "ig-1" },
        { type: "field_equals", field: "page_id", value: "p1" }
      ]
    },
    steps: []
  } as AiFlowRow["definition"]);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

let root: Root | null = null;
let patchBodies: unknown[] = [];
let currentFlows: AiFlowRow[] = [];

function installFetch(flows: AiFlowRow[]) {
  patchBodies = [];
  // Stateful: a save updates the stored row, so re-opening the editor shows
  // the saved definition (the real list refresh does the same).
  currentFlows = JSON.parse(JSON.stringify(flows)) as AiFlowRow[];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("/api/integrations/meta")) {
        return json({ ok: true, data: { connection: null, connections: CONNECTIONS, pages: [] } });
      }
      if (init?.method === "PATCH" && url.includes("/api/aiflows/")) {
        const body = JSON.parse(String(init.body)) as { definition: AiFlowRow["definition"] };
        patchBodies.push(body);
        const id = url.split("/api/aiflows/")[1];
        const row = currentFlows.find((f) => f.id === id);
        if (row) row.definition = body.definition;
        return json({ ok: true, data: {} });
      }
      if (url.startsWith("/api/aiflows")) {
        return json({ ok: true, data: currentFlows });
      }
      return json({ ok: true, data: {} });
    })
  );
}

function pagePicker(): HTMLSelectElement | null {
  return document.querySelector(
    'select[aria-label="Pin this flow to one Page"]'
  ) as HTMLSelectElement | null;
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

function sourceInput(): HTMLInputElement {
  const found = document.querySelector(
    'input[placeholder="text / sender"]'
  ) as HTMLInputElement | null;
  if (!found) throw new Error("from_matches source input not found");
  return found;
}

async function setSourceValue(value: string) {
  await setInputValue(sourceInput(), value);
  await settle();
}

function saveButton(): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === "Save AiFlow"
  );
  if (!found) throw new Error("Save AiFlow button not found");
  return found as HTMLButtonElement;
}

async function mountEditor(flows: AiFlowRow[], editId: string) {
  const messages = en as unknown as AbstractIntlMessages;
  root = await mount(
    withIntl(
      "en",
      messages,
      createElement(AiFlowsManager, {
        businessId: BIZ,
        businessType: "salon",
        initialFlows: flows,
        initialEditId: editId
      })
    )
  );
  await settle();
}

function savedConditions(): Array<Record<string, unknown>> {
  expect(patchBodies.length).toBeGreaterThan(0);
  const last = patchBodies[patchBodies.length - 1] as {
    definition: { trigger: { conditions: Array<Record<string, unknown>> } };
  };
  return last.definition.trigger.conditions;
}

beforeEach(() => {
  // Classic editor: the trigger condition rows render there (and in visual
  // mode only when the trigger node is selected).
  window.localStorage.setItem("aiflow-editor-mode", "classic");
});

afterEach(async () => {
  if (root) await unmount(root);
  root = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("AiFlowsManager Meta Page picker", () => {
  it("pins a lead flow to one Page with a page_id equals condition", async () => {
    installFetch([LEAD_FLOW]);
    await mountEditor([LEAD_FLOW], LEAD_FLOW.id);

    const picker = pagePicker();
    expect(picker).not.toBeNull();
    const options = Array.from(picker!.options).map((o) => o.textContent?.trim());
    expect(options).toEqual(["All Pages", "Main Page (Acme Bakery)", "Second Shop"]);

    await setSelectValue(picker!, "p1");
    expect(bodyText()).toContain("Page equals Acme Bakery");

    await click(saveButton());
    await settle();
    const conditions = savedConditions();
    expect(conditions).toContainEqual({ type: "field_equals", field: "page_id", value: "p1" });
    // The source pin survives alongside the Page pin.
    expect(conditions).toContainEqual({ type: "from_matches", value: "facebook_lead_ads" });
  });

  it("pins an Instagram comment flow by instagram_account_id", async () => {
    installFetch([IG_COMMENT_FLOW]);
    await mountEditor([IG_COMMENT_FLOW], IG_COMMENT_FLOW.id);

    const picker = pagePicker();
    expect(picker).not.toBeNull();
    await setSelectValue(picker!, "p1");
    expect(bodyText()).toContain("Page equals Acme Bakery");

    await click(saveButton());
    await settle();
    expect(savedConditions()).toContainEqual({
      type: "field_equals",
      field: "instagram_account_id",
      value: "ig-1"
    });
  });

  it("removes the pin when the picker goes back to All Pages", async () => {
    installFetch([LEAD_FLOW]);
    await mountEditor([LEAD_FLOW], LEAD_FLOW.id);

    const picker = pagePicker();
    expect(picker).not.toBeNull();
    await setSelectValue(picker!, "p1");
    await click(saveButton());
    await settle();
    expect(savedConditions()).toContainEqual({
      type: "field_equals",
      field: "page_id",
      value: "p1"
    });

    // Saving closes the editor; re-open it from the refreshed list, where
    // the pin is still on, then pick All Pages to drop it.
    const editButtons = Array.from(
      document.querySelectorAll('button[aria-label="Edit"]')
    ) as HTMLButtonElement[];
    expect(editButtons.length).toBeGreaterThan(0);
    await click(editButtons[0]);
    await settle();
    expect(pagePicker()).not.toBeNull();
    expect(bodyText()).toContain("Page equals Acme Bakery");

    await setSelectValue(pagePicker()!, "");
    expect(bodyText()).not.toContain("Page equals Acme Bakery");
    await click(saveButton());
    await settle();
    expect(savedConditions()).not.toContainEqual(
      expect.objectContaining({ type: "field_equals" })
    );
  });

  it("does not offer the picker for non-Meta triggers", async () => {
    installFetch([MANUAL_FLOW]);
    await mountEditor([MANUAL_FLOW], MANUAL_FLOW.id);
    expect(pagePicker()).toBeNull();
  });

  it("does not offer the picker for a bridge webhook flow", async () => {
    installFetch([BRIDGE_FLOW]);
    await mountEditor([BRIDGE_FLOW], BRIDGE_FLOW.id);
    expect(pagePicker()).toBeNull();
  });

  it("switching facebook_lead_ads to instagram_comment drops the stale Page pin", async () => {
    const flow = pinnedLeadFlow();
    installFetch([flow]);
    await mountEditor([flow], flow.id);

    expect(pagePicker()).not.toBeNull();
    expect(bodyText()).toContain("Page equals Acme Bakery");

    await setSourceValue("instagram_comment");
    expect(bodyText()).not.toContain("Page equals Acme Bakery");

    await click(saveButton());
    await settle();
    const conditions = savedConditions();
    expect(conditions).toContainEqual({ type: "from_matches", value: "instagram_comment" });
    expect(conditions).not.toContainEqual(
      expect.objectContaining({ type: "field_equals" })
    );
  });

  it("switching instagram_comment to facebook_lead_ads drops the stale pin", async () => {
    const flow = pinnedIgFlow();
    installFetch([flow]);
    await mountEditor([flow], flow.id);

    expect(pagePicker()).not.toBeNull();
    expect(bodyText()).toContain("Page equals Acme Bakery");

    await setSourceValue("facebook_lead_ads");
    expect(bodyText()).not.toContain("Page equals Acme Bakery");

    await click(saveButton());
    await settle();
    const conditions = savedConditions();
    expect(conditions).toContainEqual({ type: "from_matches", value: "facebook_lead_ads" });
    expect(conditions).not.toContainEqual(
      expect.objectContaining({ type: "field_equals" })
    );
  });

  it("switching facebook_lead_ads to facebook_comment may keep the page_id pin", async () => {
    const flow = pinnedLeadFlow();
    installFetch([flow]);
    await mountEditor([flow], flow.id);

    await setSourceValue("facebook_comment");
    expect(bodyText()).toContain("Page equals Acme Bakery");

    await click(saveButton());
    await settle();
    const conditions = savedConditions();
    expect(conditions).toContainEqual({ type: "from_matches", value: "facebook_comment" });
    expect(conditions).toContainEqual({ type: "field_equals", field: "page_id", value: "p1" });
  });

  it("switching to a non-Meta source drops every Page pin", async () => {
    const flow = pinnedLeadFlow();
    installFetch([flow]);
    await mountEditor([flow], flow.id);

    await setSourceValue("zapier");
    expect(bodyText()).not.toContain("Page equals Acme Bakery");

    await click(saveButton());
    await settle();
    const conditions = savedConditions();
    expect(conditions).toContainEqual({ type: "from_matches", value: "zapier" });
    expect(conditions).not.toContainEqual(
      expect.objectContaining({ type: "field_equals" })
    );
  });

  it("typing through a partial value keeps the pin", async () => {
    const flow = pinnedLeadFlow();
    installFetch([flow]);
    await mountEditor([flow], flow.id);

    expect(pagePicker()).not.toBeNull();
    expect(bodyText()).toContain("Page equals Acme Bakery");

    // A backspace leaves the source mid-word: the pin must survive the
    // partial value, and retyping the full source must not lose it.
    await setSourceValue("facebook_lead_ad");
    expect(bodyText()).toContain("Page equals Acme Bakery");

    await setSourceValue("facebook_lead_ads");
    expect(bodyText()).toContain("Page equals Acme Bakery");

    await click(saveButton());
    await settle();
    const conditions = savedConditions();
    expect(conditions).toContainEqual({ type: "from_matches", value: "facebook_lead_ads" });
    expect(conditions).toContainEqual({ type: "field_equals", field: "page_id", value: "p1" });
  });

  it("typing between Facebook sources through a partial value keeps the page_id pin", async () => {
    const flow = pinnedLeadFlow();
    installFetch([flow]);
    await mountEditor([flow], flow.id);

    // The Bugbot case: a backspace or a character between
    // facebook_lead_ads and facebook_comment must not drop the pin.
    await setSourceValue("facebook_lead_ad");
    expect(bodyText()).toContain("Page equals Acme Bakery");

    await setSourceValue("facebook_comment");
    expect(bodyText()).toContain("Page equals Acme Bakery");

    await click(saveButton());
    await settle();
    const conditions = savedConditions();
    expect(conditions).toContainEqual({ type: "from_matches", value: "facebook_comment" });
    expect(conditions).toContainEqual({ type: "field_equals", field: "page_id", value: "p1" });
  });

  it("typing a non-Meta source drops the pin once it is committed", async () => {
    const flow = pinnedLeadFlow();
    installFetch([flow]);
    await mountEditor([flow], flow.id);

    // Typing "zapier" one character at a time: no intermediate value can
    // become a Meta source, so the pin drops and the committed source
    // saves without it.
    for (const partial of ["z", "za", "zap", "zapi", "zapier"]) {
      await setSourceValue(partial);
    }
    expect(bodyText()).not.toContain("Page equals Acme Bakery");

    await click(saveButton());
    await settle();
    const conditions = savedConditions();
    expect(conditions).toContainEqual({ type: "from_matches", value: "zapier" });
    expect(conditions).not.toContainEqual(
      expect.objectContaining({ type: "field_equals" })
    );
  });

  it("saving with a prefix source drops the Page pin", async () => {
    const flow = pinnedLeadFlow();
    installFetch([flow]);
    await mountEditor([flow], flow.id);

    // Typing keeps the pin while the value is still incomplete...
    await setSourceValue("facebook");
    expect(bodyText()).toContain("Page equals Acme Bakery");

    // ...but the value is final at save time, so the pin drops.
    await click(saveButton());
    await settle();
    const conditions = savedConditions();
    expect(conditions).toContainEqual({ type: "from_matches", value: "facebook" });
    expect(conditions).not.toContainEqual(
      expect.objectContaining({ type: "field_equals" })
    );
  });

  it("saving with an Instagram prefix source drops the Page pin", async () => {
    const flow = pinnedIgFlow();
    installFetch([flow]);
    await mountEditor([flow], flow.id);

    await setSourceValue("instagram");
    expect(bodyText()).toContain("Page equals Acme Bakery");

    await click(saveButton());
    await settle();
    const conditions = savedConditions();
    expect(conditions).toContainEqual({ type: "from_matches", value: "instagram" });
    expect(conditions).not.toContainEqual(
      expect.objectContaining({ type: "field_equals" })
    );
  });

  it("saving with an extended source drops the Page pin", async () => {
    const flow = pinnedLeadFlow();
    installFetch([flow]);
    await mountEditor([flow], flow.id);

    await setSourceValue("facebook_lead_ads_v2");
    expect(bodyText()).toContain("Page equals Acme Bakery");

    await click(saveButton());
    await settle();
    const conditions = savedConditions();
    expect(conditions).toContainEqual({ type: "from_matches", value: "facebook_lead_ads_v2" });
    expect(conditions).not.toContainEqual(
      expect.objectContaining({ type: "field_equals" })
    );
  });

  it("saving with an exact Meta source keeps the matching pin and drops a stale one", async () => {
    const flow = stalePinFlow();
    installFetch([flow]);
    await mountEditor([flow], flow.id);

    // No typing: the save-time cleanup alone reconciles the pins against
    // the final source.
    await click(saveButton());
    await settle();
    const conditions = savedConditions();
    expect(conditions).toContainEqual({ type: "from_matches", value: "facebook_lead_ads" });
    expect(conditions).toContainEqual({ type: "field_equals", field: "page_id", value: "p1" });
    expect(conditions).not.toContainEqual(
      expect.objectContaining({ type: "field_equals", field: "instagram_account_id" })
    );
  });

  it("picking a Page removes every field_equals pin, not only the current field", async () => {
    const flow = stalePinFlow();
    installFetch([flow]);
    await mountEditor([flow], flow.id);

    const picker = pagePicker();
    expect(picker).not.toBeNull();
    await setSelectValue(picker!, "p2");
    expect(bodyText()).toContain("Page equals Second Shop");

    await click(saveButton());
    await settle();
    const conditions = savedConditions();
    expect(conditions).toContainEqual({ type: "field_equals", field: "page_id", value: "p2" });
    expect(conditions).not.toContainEqual(
      expect.objectContaining({ type: "field_equals", field: "instagram_account_id" })
    );
    expect(conditions.filter((c) => c.type === "field_equals")).toHaveLength(1);
  });
});
