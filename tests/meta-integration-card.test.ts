/**
 * @vitest-environment happy-dom
 *
 * Multi-Meta-Page card (PR 4 of 6): the Integrations card lists every
 * connected Page, oldest first, each with its own settings, label,
 * add-another, and downgrade copy. Written fail-first against main, where
 * the card only ever renders one connection.
 */
import { act, createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MetaIntegrationCard } from "@/components/dashboard/MetaIntegrationCard";
import { click, mount, setInputValue, settle, unmount } from "./dashboard-client-render";
import type { Root } from "react-dom/client";

vi.mock("next/link", async () => {
  const React = await import("react");
  return {
    default: (props: { href: string; children?: ReactNode; className?: string }) =>
      React.createElement("a", { href: props.href, className: props.className }, props.children)
  };
});

const BIZ = "11111111-1111-4111-8111-111111111111";

type FixtureRow = {
  id: string;
  business_id: string;
  status: "pending" | "active";
  page_id: string | null;
  page_name: string | null;
  account_name: string | null;
  label: string | null;
  dataset_id: string | null;
  capi_enabled: boolean;
  dm_auto_reply_enabled: boolean;
  is_active: boolean;
  needs_reconnect: boolean;
  has_page_token: boolean;
  created_at: string;
  updated_at: string;
};

function row(overrides: Partial<FixtureRow> & { id: string }): FixtureRow {
  return {
    business_id: BIZ,
    status: "active",
    page_id: `page-${overrides.id}`,
    page_name: `Page ${overrides.id}`,
    account_name: "Brian Lane",
    label: null,
    dataset_id: null,
    capi_enabled: true,
    dm_auto_reply_enabled: true,
    is_active: true,
    needs_reconnect: false,
    has_page_token: true,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    ...overrides
  };
}

type FetchCall = {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
  headers: unknown;
};

let rows: FixtureRow[] = [];
let calls: FetchCall[] = [];
/** When set, the connect GET for this connection id answers with the cap refusal. */
let connectErrorFor: string | null = null;
/** When set, the mount list GET waits until the gate is released. */
let mountGetGate: { promise: Promise<void>; release: () => void } | null = null;

/** Hold the next mount list GET until the returned release is called. */
function deferMountGet(): () => void {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  mountGetGate = { promise, release };
  return () => {
    mountGetGate = null;
    release();
  };
}

/** Stub window.location.assign so a navigation is observable, not performed. */
let originalAssign: typeof window.location.assign | null = null;

function stubLocationAssign(): ReturnType<typeof vi.fn> {
  const assignSpy = vi.fn();
  originalAssign = window.location.assign;
  window.location.assign = assignSpy as typeof window.location.assign;
  return assignSpy;
}

function jsonOk(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload
  } as Response;
}

function fakeFetch(input: string, init?: RequestInit): Promise<Response> {
  const url = new URL(input, "http://localhost");
  const method = init?.method ?? "GET";
  const body = init?.body
    ? (JSON.parse(init.body as string) as Record<string, unknown>)
    : null;
  calls.push({ url: input, method, body, headers: init?.headers ?? null });
  if (url.pathname === "/api/integrations/meta/connect") {
    const connectionId = url.searchParams.get("connectionId");
    if (connectionId && connectErrorFor === connectionId) {
      return Promise.resolve(
        jsonOk(
          {
            error: {
              message:
                "Unpausing this Page would exceed this business's Facebook Page limit."
            }
          },
          400
        )
      );
    }
    return Promise.resolve(
      jsonOk({ data: { loginUrl: "https://www.facebook.com/dialog/oauth?state=test" } })
    );
  }
  if (url.pathname === "/api/integrations/meta") {
    if (method === "GET") {
      const connectionId = url.searchParams.get("connectionId");
      const connection = connectionId
        ? (rows.find((r) => r.id === connectionId) ?? null)
        : (rows[0] ?? null);
      const pages =
        connection?.status === "pending" && connectionId
          ? [{ id: "page-9", name: "Page Nine" }]
          : [];
      // A held mount GET answers with the rows as they were when it was
      // sent, the stale snapshot a real slow response would carry.
      if (!connectionId && mountGetGate) {
        const snapshot = rows.map((r) => ({ ...r }));
        const gate = mountGetGate;
        return gate.promise.then(() =>
          jsonOk({
            data: {
              connection: snapshot[0] ?? null,
              connections: snapshot,
              pages: []
            }
          })
        );
      }
      return Promise.resolve(
        jsonOk({ data: { connection, connections: rows, pages } })
      );
    }
    if (method === "PATCH") {
      const target = rows.find((r) => r.id === body?.connectionId) ?? rows[0];
      if (!target) return Promise.resolve(jsonOk({ error: { message: "No Meta connection" } }, 404));
      if (body && "isActive" in body) target.is_active = body.isActive as boolean;
      if (body && "dmAutoReply" in body) {
        target.dm_auto_reply_enabled = body.dmAutoReply as boolean;
      }
      if (body && "datasetId" in body) {
        target.dataset_id = (body.datasetId as string) || null;
      }
      if (body && "label" in body) {
        const value = body.label as string;
        target.label = value.trim() ? value.trim() : null;
      }
      return Promise.resolve(jsonOk({ data: { ...target } }));
    }
    if (method === "DELETE") {
      const id = body?.connectionId as string | undefined;
      rows = id ? rows.filter((r) => r.id !== id) : [];
      return Promise.resolve(jsonOk({ data: { deleted: true } }));
    }
    if (method === "POST") {
      const target = rows.find((r) => r.id === body?.connectionId) ?? rows[0];
      if (!target) return Promise.resolve(jsonOk({ error: { message: "No Meta connection" } }, 404));
      target.status = "active";
      target.page_id = body?.pageId as string;
      target.page_name = "Page Nine";
      return Promise.resolve(jsonOk({ data: { ...target } }));
    }
  }
  return Promise.resolve(jsonOk({ data: {} }));
}

let root: Root | null = null;

beforeEach(() => {
  rows = [];
  calls = [];
  connectErrorFor = null;
  mountGetGate = null;
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
});

afterEach(async () => {
  if (root) await unmount(root);
  root = null;
  if (originalAssign) {
    window.location.assign = originalAssign;
    originalAssign = null;
  }
  vi.unstubAllGlobals();
});

async function renderCard(initial: FixtureRow[], tier: string | null) {
  rows = initial.map((r) => ({ ...r }));
  root = await mount(
    createElement(MetaIntegrationCard, {
      businessId: BIZ,
      initialConnections: rows.map((r) => ({ ...r })),
      tier
    } as never)
  );
}

function rowEl(id: string): Element {
  const el = document.querySelector(`[data-testid="meta-connection-${id}"]`);
  if (!el) throw new Error(`no row for ${id}`);
  return el;
}

function buttonIn(el: Element, text: string): Element {
  const found = [...el.querySelectorAll("button")].find((b) => b.textContent === text);
  if (!found) throw new Error(`no button "${text}"`);
  return found;
}

function patchCallsFor(id: string): Array<Record<string, unknown>> {
  return calls
    .filter((c) => c.method === "PATCH" && c.body?.connectionId === id)
    .map((c) => c.body as Record<string, unknown>);
}

async function pickOption(select: HTMLSelectElement, value: string): Promise<void> {
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
}

describe("MetaIntegrationCard multi-Page list", () => {
  it("renders every connection, not just the first, including a paused extra", async () => {
    await renderCard(
      [
        row({ id: "row-1", page_name: "Page One" }),
        row({ id: "row-2", page_name: "Page Two", is_active: false, label: "Second shop" })
      ],
      "enterprise"
    );
    expect(document.body.textContent).toContain("Page One");
    expect(document.body.textContent).toContain("Page Two");
    expect(document.body.textContent).toContain("Second shop");
    expect(rowEl("row-2").textContent).toContain("Paused");
  });

  it("sends the row connectionId for pause and unpause", async () => {
    await renderCard(
      [
        row({ id: "row-1", page_name: "Page One" }),
        row({ id: "row-2", page_name: "Page Two", is_active: false })
      ],
      "enterprise"
    );
    await click(buttonIn(rowEl("row-2"), "Turn back on"));
    expect(patchCallsFor("row-2")).toContainEqual({
      businessId: BIZ,
      connectionId: "row-2",
      isActive: true
    });
    await click(buttonIn(rowEl("row-1"), "Pause"));
    expect(patchCallsFor("row-1")).toContainEqual({
      businessId: BIZ,
      connectionId: "row-1",
      isActive: false
    });
  });

  it("sends the row connectionId for reconnect, disconnect, DM auto-reply, dataset, and label", async () => {
    await renderCard(
      [
        row({ id: "row-1", page_name: "Page One" }),
        row({ id: "row-2", page_name: "Page Two" })
      ],
      "enterprise"
    );
    const second = rowEl("row-2");

    const assign = stubLocationAssign();
    await click(buttonIn(second, "Reconnect / change Page"));
    const connectCall = calls.find((c) =>
      c.url.includes("/api/integrations/meta/connect")
    );
    expect(connectCall?.url).toBe(
      `/api/integrations/meta/connect?businessId=${BIZ}&connectionId=row-2`
    );
    expect(
      (connectCall?.headers as Record<string, string> | undefined)?.Accept
    ).toBe("application/json");
    expect(assign).toHaveBeenCalledWith(
      "https://www.facebook.com/dialog/oauth?state=test"
    );

    const dmSwitch = second.querySelector('[role="switch"]');
    if (!dmSwitch) throw new Error("no DM auto-reply switch on row 2");
    await click(dmSwitch);
    expect(patchCallsFor("row-2")).toContainEqual({
      businessId: BIZ,
      connectionId: "row-2",
      dmAutoReply: false
    });

    const dataset = second.querySelector(
      'input[aria-label="Conversions API dataset ID"]'
    ) as HTMLInputElement | null;
    if (!dataset) throw new Error("no dataset input on row 2");
    await setInputValue(dataset, "1234567890123456");
    await click(buttonIn(second, "Save"));
    expect(patchCallsFor("row-2")).toContainEqual({
      businessId: BIZ,
      connectionId: "row-2",
      datasetId: "1234567890123456"
    });

    const label = second.querySelector(
      'input[aria-label="Label for Page Two"]'
    ) as HTMLInputElement | null;
    if (!label) throw new Error("no label input on row 2");
    await setInputValue(label, "Second shop");
    await click(buttonIn(second, "Save label"));
    expect(patchCallsFor("row-2")).toContainEqual({
      businessId: BIZ,
      connectionId: "row-2",
      label: "Second shop"
    });

    await click(buttonIn(second, "Disconnect"));
    const deletes = calls.filter(
      (c) => c.method === "DELETE" && c.body?.connectionId === "row-2"
    );
    expect(deletes).toHaveLength(1);
    expect(deletes[0]?.body).toEqual({ businessId: BIZ, connectionId: "row-2" });
  });

  it("shows add another for Enterprise under the cap, pointing at mode=add", async () => {
    await renderCard([row({ id: "row-1", page_name: "Page One" })], "enterprise");
    const add = document.querySelector('a[href*="mode=add"]');
    expect(add?.getAttribute("href")).toBe(
      `/api/integrations/meta/connect?businessId=${BIZ}&mode=add`
    );
    expect(add?.textContent).toContain("Add another Page");
  });

  it("hides or disables add another at 10 connected Pages", async () => {
    const ten = Array.from({ length: 10 }, (_, i) =>
      row({ id: `row-${i + 1}`, page_name: `Page ${i + 1}` })
    );
    await renderCard(ten, "enterprise");
    expect(document.querySelector('a[href*="mode=add"]')).toBeNull();
    expect(document.body.textContent).toContain("10 connected Pages");
  });

  it("shows the Enterprise upsell, never mode=add, on Starter and Standard", async () => {
    for (const tier of ["starter", "standard"]) {
      await renderCard([row({ id: "row-1", page_name: "Page One" })], tier);
      expect(document.querySelector('a[href*="mode=add"]')).toBeNull();
      expect(document.body.textContent).toContain("Enterprise");
      if (root) await unmount(root);
      root = null;
    }
  });

  it("shows downgrade copy when the plan is not Enterprise and a connected Page is paused", async () => {
    await renderCard(
      [
        row({ id: "row-1", page_name: "Page One" }),
        row({ id: "row-2", page_name: "Page Two", is_active: false })
      ],
      "standard"
    );
    expect(document.body.textContent).toContain("paused because");
    expect(document.body.textContent).toContain("not removed");
    expect(document.body.textContent).toContain("Upgrade to Enterprise");
  });

  it("does not show downgrade copy when the only connected Page is paused", async () => {
    // A manual pause on a single-Page plan is the owner's own pause, not a
    // downgrade leftover: the row's own "Turn back on" is the way back.
    for (const tier of ["starter", "standard"]) {
      await renderCard(
        [row({ id: "row-1", page_name: "Page One", is_active: false })],
        tier
      );
      expect(document.body.textContent).not.toContain("paused because");
      expect(rowEl("row-1").textContent).toContain("Turn back on");
      if (root) await unmount(root);
      root = null;
    }
  });

  it("labels one active Page plus a pending add as Connected, not 2 Pages connected", async () => {
    await renderCard(
      [
        row({ id: "row-1", page_name: "Page One" }),
        row({
          id: "row-2",
          status: "pending",
          page_id: null,
          page_name: null,
          has_page_token: false
        })
      ],
      "enterprise"
    );
    expect(document.body.textContent).toContain("Connected");
    expect(document.body.textContent).not.toContain("2 Pages connected");
  });

  it("keeps a pause that finishes before the mount list returns", async () => {
    const release = deferMountGet();
    await renderCard(
      [
        row({ id: "row-1", page_name: "Page One" }),
        row({ id: "row-2", page_name: "Page Two" })
      ],
      "enterprise"
    );
    await click(buttonIn(rowEl("row-1"), "Pause"));
    expect(rowEl("row-1").textContent).toContain("Paused");
    release();
    await settle();
    expect(rowEl("row-1").textContent).toContain("Paused");
    expect(rowEl("row-2").textContent).not.toContain("Paused");
  });

  it("keeps a disconnect that finishes before the mount list returns", async () => {
    const release = deferMountGet();
    await renderCard(
      [
        row({ id: "row-1", page_name: "Page One" }),
        row({ id: "row-2", page_name: "Page Two" })
      ],
      "enterprise"
    );
    await click(buttonIn(rowEl("row-2"), "Disconnect"));
    expect(document.querySelector('[data-testid="meta-connection-row-2"]')).toBeNull();
    release();
    await settle();
    expect(document.querySelector('[data-testid="meta-connection-row-2"]')).toBeNull();
    expect(document.querySelector('[data-testid="meta-connection-row-1"]')).not.toBeNull();
  });

  it("Reconnect of a paused extra on a full plan stays on the card and shows the refusal", async () => {
    connectErrorFor = "row-2";
    const assign = stubLocationAssign();
    await renderCard(
      [
        row({ id: "row-1", page_name: "Page One" }),
        row({ id: "row-2", page_name: "Page Two", is_active: false })
      ],
      "standard"
    );
    await click(buttonIn(rowEl("row-2"), "Reconnect / change Page"));
    expect(assign).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(
      "exceed this business's Facebook Page limit"
    );
    expect(document.querySelector('[data-testid="meta-connection-row-2"]')).not.toBeNull();
  });

  it("keeps a single-Page business familiar: one row, same settings, no add-another on Starter", async () => {
    await renderCard([row({ id: "row-1", page_name: "Page One" })], "starter");
    expect(document.querySelectorAll('[data-testid^="meta-connection-"]')).toHaveLength(1);
    expect(rowEl("row-1").querySelector('[role="switch"]')).not.toBeNull();
    expect(
      rowEl("row-1").querySelector('input[aria-label="Conversions API dataset ID"]')
    ).not.toBeNull();
    expect(document.querySelector('a[href*="mode=add"]')).toBeNull();
  });

  it("offers a bare Connect Facebook on a first-time empty state", async () => {
    await renderCard([], "starter");
    const connect = [...document.querySelectorAll("a")].find(
      (a) => a.textContent === "Connect Facebook"
    );
    expect(connect?.getAttribute("href")).toBe(
      `/api/integrations/meta/connect?businessId=${BIZ}`
    );
  });

  it("lets a pending row pick its Page, sending that row connectionId", async () => {
    await renderCard(
      [
        row({ id: "row-1", page_name: "Page One" }),
        row({
          id: "row-2",
          status: "pending",
          page_id: null,
          page_name: null,
          has_page_token: false
        })
      ],
      "enterprise"
    );
    const second = rowEl("row-2");
    const select = second.querySelector("select") as HTMLSelectElement | null;
    if (!select) throw new Error("no Page picker on the pending row");
    expect(select.textContent).toContain("Page Nine");
    await pickOption(select, "page-9");
    await click(buttonIn(second, "Watch this Page for leads"));
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toEqual({
      businessId: BIZ,
      pageId: "page-9",
      connectionId: "row-2"
    });
  });
});
