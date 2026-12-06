/**
 * @vitest-environment happy-dom
 *
 * Reschedule control on Dashboard → Marketing. The picker speaks the
 * business timezone, calls PATCH { businessId, publishAt }, and shows
 * the route's validation errors on the row.
 */
import { createElement, type ReactNode } from "react";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AbstractIntlMessages } from "next-intl";
import { Window } from "happy-dom";
import en from "../messages/en.json";
import es from "../messages/es.json";
import {
  SocialPostsManager,
  type SocialPostItem
} from "@/components/dashboard/SocialPostsManager";
import {
  formatZonedDateTime,
  instantToZonedDatetimeLocal,
  zonedDatetimeLocalToIso
} from "@/lib/social/zoned-input";
import { click, mount, setInputValue, settle, submitForm, unmount, withIntl } from "./dashboard-client-render";
import type { Root } from "react-dom/client";

const refresh = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh })
}));

vi.mock("next/link", async () => {
  const React = await import("react");
  return {
    default: (props: { href: string; children?: ReactNode; className?: string }) =>
      React.createElement("a", { href: props.href, className: props.className }, props.children)
  };
});

const BIZ = "11111111-1111-4111-8111-111111111111";
const ZONE = "America/Phoenix";
const WHEN = "2026-11-15T15:00:00.000Z";
// Phoenix 2026-12-01T09:00 is 16:00Z, so it must stay in the future.
// Kiritimati 2026-10-28T01:00 is 11:00Z on the 27th, so it must stay in the past,
// while those same digits read as UTC are still ahead of this instant.
const CLOCK = new Date("2026-10-27T17:00:00.000Z");

let posts: SocialPostItem[] = [];
let root: Root | null = null;
let fetchMock: ReturnType<typeof vi.fn>;

function item(
  overrides: Partial<SocialPostItem> & Pick<SocialPostItem, "id" | "status" | "caption">
): SocialPostItem {
  return {
    media_url: "https://cdn.example/a.jpg",
    publish_at: overrides.status === "scheduled" ? WHEN : null,
    published_at: null,
    ig_media_id: null,
    ig_permalink: null,
    removed_at: null,
    error_detail: null,
    created_at: "2026-11-01T00:00:00.000Z",
    platform: "instagram",
    ...overrides
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

function installFetch(
  onPatch?: (
    body: { businessId: string; publishAt: string },
    url: string,
    init: RequestInit
  ) => Response | Promise<Response>
) {
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as { businessId: string; publishAt: string };
      if (onPatch) return onPatch(body, url, init);
      const id = url.split("/").pop();
      const row = posts.find((post) => post.id === id);
      if (row) row.publish_at = body.publishAt;
      return json({ ok: true, data: { post: row } });
    }
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { publishAt?: string; caption?: string };
      if (body.publishAt) {
        posts = [
          item({
            id: "33333333-3333-4333-8333-333333333333",
            status: "scheduled",
            caption: body.caption ?? "Scheduled",
            publish_at: body.publishAt
          })
        ];
      }
      return json({ ok: true, data: { post: posts[0] ?? null } });
    }
    return json({ ok: true, data: { posts } });
  });
  vi.stubGlobal("fetch", fetchMock);
}

async function renderList(
  locale: "en" | "es" = "en",
  props: Partial<{
    timeZone: string;
    marketingAllowed: boolean;
    igConnected: boolean;
    connections: Array<{
      id: string;
      pageId: string;
      pageName: string | null;
      label: string | null;
      instagramUsername: string | null;
    }>;
  }> = {}
) {
  if (root) await unmount(root);
  const messages = (locale === "en" ? en : es) as unknown as AbstractIntlMessages;
  root = await mount(
    withIntl(
      locale,
      messages,
      createElement(SocialPostsManager, {
        businessId: BIZ,
        igConnected: props.igConnected ?? false,
        instagramUsername: null,
        marketingAllowed: props.marketingAllowed ?? true,
        timeZone: props.timeZone ?? ZONE,
        connections: props.connections ?? []
      })
    )
  );
  await settle();
}

function row(caption: string): HTMLLIElement {
  const found = [...document.querySelectorAll("li")].find((li) => li.textContent?.includes(caption));
  if (!found) throw new Error(`no row for ${caption}`);
  return found as HTMLLIElement;
}

function actionLabels(caption: string): string[] {
  const span = row(caption).querySelector("span.ml-auto");
  if (!span) throw new Error(`no actions for ${caption}`);
  return [...span.querySelectorAll("button")].map((button) => button.textContent?.trim() ?? "");
}

function rescheduleButton(caption: string): HTMLButtonElement {
  const button = [...row(caption).querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === "Reschedule" || candidate.textContent?.trim() === "Reprogramar"
  );
  if (!button) throw new Error(`no reschedule button for ${caption}`);
  return button as HTMLButtonElement;
}

function timeInput(): HTMLInputElement {
  const input = document.querySelector('input[type="datetime-local"]');
  if (!input) throw new Error("datetime picker missing");
  return input as HTMLInputElement;
}

beforeEach(() => {
  // happy-dom supplies the document. Touch the constructor so the import
  // stays a real dependency rather than a type-only reference.
  expect(typeof Window).toBe("function");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(CLOCK);
  posts = [];
  refresh.mockClear();
  document.body.replaceChildren();
});

afterEach(async () => {
  if (root) {
    await unmount(root);
    root = null;
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("SocialPostsManager reschedule", () => {
  it("shows Reschedule only on scheduled rows, next to Cancel and Delete", async () => {
    posts = [
      item({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", status: "scheduled", caption: "Spring special" }),
      item({ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", status: "draft", caption: "Draft note" }),
      item({ id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", status: "publishing", caption: "Going out" }),
      item({ id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", status: "published", caption: "Live one" }),
      item({ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", status: "failed", caption: "Bad one" }),
      item({ id: "ffffffff-ffff-4fff-8fff-ffffffffffff", status: "cancelled", caption: "Stopped" }),
      item({
        id: "12121212-1212-4212-8212-121212121212",
        status: "scheduled",
        caption: "",
        media_url: "https://cdn.example/blank.jpg"
      })
    ];
    installFetch();
    await renderList();

    expect(actionLabels("Spring special")).toEqual(["Reschedule", "Cancel", "Delete"]);
    expect(actionLabels("Draft note")).toEqual(["Cancel", "Delete"]);
    expect(actionLabels("Going out")).toEqual([]);
    expect(actionLabels("Live one")).toEqual(["Delete"]);
    expect(actionLabels("Bad one")).toEqual(["Delete"]);
    expect(actionLabels("Stopped")).toEqual(["Delete"]);
    expect(rescheduleButton("https://cdn.example/blank.jpg").getAttribute("aria-label")).toBe(
      "Reschedule this post"
    );
    expect(rescheduleButton("Spring special").getAttribute("aria-expanded")).toBe("false");

    await renderList("en", { marketingAllowed: false });
    expect(actionLabels("Spring special")[0]).toBe("Reschedule");
  });

  it("prefills the post's current publish time in the business zone", async () => {
    posts = [
      item({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", status: "scheduled", caption: "Spring special" })
    ];
    installFetch();
    await renderList();

    expect(document.body.textContent).toContain(formatZonedDateTime(WHEN, ZONE, "en"));
    const button = rescheduleButton("Spring special");
    expect(button.getAttribute("aria-label")).toBe("Reschedule Spring special");
    await click(button);

    const input = timeInput();
    expect(input.value).toBe("2026-11-15T08:00");
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute("aria-invalid")).toBeNull();
    const label = document.querySelector(`label[for="${input.id}"]`);
    expect(label?.textContent).toContain("Publish time (America/Phoenix)");
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(button.getAttribute("aria-controls")).toBe("reschedule-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");

    await click([...row("Spring special").querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === "Close") as HTMLButtonElement);
    expect(document.querySelector('input[type="datetime-local"]')).toBeNull();

    await click(rescheduleButton("Spring special"));
    expect(timeInput().value).toBe("2026-11-15T08:00");
    await click(rescheduleButton("Spring special"));
    expect(document.querySelector('input[type="datetime-local"]')).toBeNull();
    expect(rescheduleButton("Spring special").getAttribute("aria-expanded")).toBe("false");
  });

  it("prefills now when a scheduled post has no publish time yet", async () => {
    posts = [
      item({
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        status: "scheduled",
        caption: "Spring special",
        publish_at: null
      })
    ];
    installFetch();
    const before = instantToZonedDatetimeLocal(new Date().toISOString(), ZONE);
    await renderList();
    await click(rescheduleButton("Spring special"));
    const after = instantToZonedDatetimeLocal(new Date().toISOString(), ZONE);
    expect([before, after]).toContain(timeInput().value);
  });

  it("PATCHes publishAt and refreshes the row", async () => {
    posts = [
      item({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", status: "scheduled", caption: "Spring special" })
    ];
    installFetch();
    await renderList();
    await click(rescheduleButton("Spring special"));
    await setInputValue(timeInput(), "2026-12-01T09:00");
    const form = document.getElementById("reschedule-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    if (!(form instanceof HTMLFormElement)) throw new Error("form missing");
    await submitForm(form);

    const expected = zonedDatetimeLocalToIso("2026-12-01T09:00", ZONE);
    const patchCall = fetchMock.mock.calls.find((call) => call[1]?.method === "PATCH");
    expect(patchCall?.[0]).toBe(
      "/api/dashboard/social-posts/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    );
    expect(patchCall?.[1]?.headers).toMatchObject({ "Content-Type": "application/json" });
    expect(JSON.parse(String(patchCall?.[1]?.body))).toEqual({ businessId: BIZ, publishAt: expected });
    expect(document.body.textContent).toContain(formatZonedDateTime(expected as string, ZONE, "en"));
    expect(document.body.textContent).not.toContain(formatZonedDateTime(WHEN, ZONE, "en"));
    expect(document.querySelector('input[type="datetime-local"]')).toBeNull();
    expect(refresh).toHaveBeenCalled();
  });

  it("shows a past-time rejection inline and leaves the row", async () => {
    posts = [
      item({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", status: "scheduled", caption: "Spring special" })
    ];
    installFetch(() => json({ ok: false, error: { message: "The publish time is in the past" } }, 400));
    await renderList();
    await click(rescheduleButton("Spring special"));
    await setInputValue(timeInput(), "2020-01-01T09:00");
    const form = timeInput().form;
    if (!form) throw new Error("form missing");
    await submitForm(form);

    const alert = document.querySelector("[role='alert']");
    expect(alert?.textContent).toBe("That time is in the past. Pick a future time.");
    expect(timeInput().getAttribute("aria-invalid")).toBe("true");
    expect(timeInput().getAttribute("aria-describedby")).toBe(alert?.id);
    expect(document.body.textContent).toContain(formatZonedDateTime(WHEN, ZONE, "en"));
    expect(posts[0]?.publish_at).toBe(WHEN);
  });

  it("shows the publishing-race sentence and any other route message inline", async () => {
    posts = [
      item({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", status: "scheduled", caption: "Spring special" })
    ];
    installFetch(() =>
      json(
        {
          ok: false,
          error: { message: "This post just started publishing and can't be edited." }
        },
        409
      )
    );
    await renderList();
    await click(rescheduleButton("Spring special"));
    const form = timeInput().form;
    if (!form) throw new Error("form missing");
    await submitForm(form);
    expect(document.querySelector("[role='alert']")?.textContent).toBe(
      "This post just started publishing and can't be edited."
    );

    installFetch(() =>
      json(
        { ok: false, error: { message: "Only draft, scheduled, or failed posts can be edited." } },
        400
      )
    );
    await renderList();
    await click(rescheduleButton("Spring special"));
    const again = timeInput().form;
    if (!again) throw new Error("form missing");
    await submitForm(again);
    expect(document.querySelector("[role='alert']")?.textContent).toBe(
      "Only draft, scheduled, or failed posts can be edited."
    );

    installFetch(() => json({ ok: false }, 500));
    await renderList();
    await click(rescheduleButton("Spring special"));
    const third = timeInput().form;
    if (!third) throw new Error("form missing");
    await submitForm(third);
    expect(document.querySelector("[role='alert']")?.textContent).toBe(
      "Could not reschedule. Try again."
    );
  });

  it("does not call PATCH for an empty or impossible civil time", async () => {
    posts = [
      item({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", status: "scheduled", caption: "Spring special" })
    ];
    installFetch();
    await renderList("en", { timeZone: "America/New_York" });
    await click(rescheduleButton("Spring special"));
    await setInputValue(timeInput(), "");
    const emptyForm = timeInput().form;
    if (!emptyForm) throw new Error("form missing");
    await submitForm(emptyForm);
    expect(document.querySelector("[role='alert']")?.textContent).toBe("Pick a valid publish time.");

    await setInputValue(timeInput(), "2026-03-08T02:30");
    await submitForm(emptyForm);
    expect(document.querySelector("[role='alert']")?.textContent).toBe("Pick a valid publish time.");
    expect(fetchMock.mock.calls.some((call) => call[1]?.method === "PATCH")).toBe(false);
  });

  it("shows the save failure when the request itself fails", async () => {
    posts = [
      item({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", status: "scheduled", caption: "Spring special" })
    ];
    installFetch(() => {
      throw new Error("offline");
    });
    await renderList();
    await click(rescheduleButton("Spring special"));
    const form = timeInput().form;
    if (!form) throw new Error("form missing");
    await submitForm(form);
    expect(document.querySelector("[role='alert']")?.textContent).toBe(
      "Could not reschedule. Try again."
    );
  });

  it("uses the Spanish catalog", async () => {
    posts = [
      item({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", status: "scheduled", caption: "Spring special" })
    ];
    installFetch(() => json({ ok: false, error: { message: "The publish time is in the past" } }, 400));
    await renderList("es");
    const button = rescheduleButton("Spring special");
    expect(button.textContent?.trim()).toBe("Reprogramar");
    expect(button.getAttribute("aria-label")).toBe("Reprogramar Spring special");
    await click(button);
    expect(document.querySelector("label")?.textContent).toContain(
      "Hora de publicación (America/Phoenix)"
    );
    const form = timeInput().form;
    if (!form) throw new Error("form missing");
    await setInputValue(timeInput(), "2020-01-01T09:00");
    await submitForm(form);
    expect(document.querySelector("[role='alert']")?.textContent).toBe(
      "Esa hora ya pasó. Elige una hora futura."
    );
  });
});

describe("SocialPostsManager schedule composer", () => {
  async function pasteImageAndTime(when: string) {
    const paste = [...document.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("paste an image link")
    );
    if (!paste) throw new Error("image link control missing");
    await click(paste);
    const url = document.querySelector('input[placeholder^="https://"]');
    if (!(url instanceof HTMLInputElement)) throw new Error("image url input missing");
    await setInputValue(url, "https://cdn.example/photo.jpg");
    const whenInput = document.getElementById("social-publish-at");
    if (!(whenInput instanceof HTMLInputElement)) throw new Error("composer time missing");
    await setInputValue(whenInput, when);
  }

  function scheduleButton(): HTMLButtonElement {
    const button = [...document.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === "Schedule post"
    );
    if (!button) throw new Error("schedule button missing");
    return button as HTMLButtonElement;
  }

  it("schedules the typed digits in the business timezone and shows that same time", async () => {
    installFetch();
    await renderList("en", { igConnected: true });
    expect(document.querySelector("label[for='social-publish-at']")?.textContent).toContain(
      "Publish at (America/Phoenix; leave empty to publish now)"
    );
    await pasteImageAndTime("2026-12-01T09:00");
    await click(scheduleButton());

    const expected = "2026-12-01T16:00:00.000Z";
    const postCall = fetchMock.mock.calls.find((call) => call[1]?.method === "POST");
    expect(JSON.parse(String(postCall?.[1]?.body)).publishAt).toBe(expected);
    expect(document.body.textContent).toContain(formatZonedDateTime(expected, ZONE, "en"));
  });

  it("rejects a business-zone time that is already past, even when the digits look future in UTC", async () => {
    installFetch();
    await renderList("en", { igConnected: true, timeZone: "Pacific/Kiritimati" });
    await pasteImageAndTime("2026-10-28T01:00");
    await click(scheduleButton());

    expect(document.querySelector("[role='alert']")?.textContent).toBe(
      'That time is in the past. Pick a future time, or use "Publish now".'
    );
    expect(fetchMock.mock.calls.some((call) => call[1]?.method === "POST")).toBe(false);
  });

  it("rejects a daylight-saving gap instead of shifting the instant", async () => {
    installFetch();
    await renderList("en", { igConnected: true, timeZone: "America/New_York" });
    await pasteImageAndTime("2026-03-08T02:30");
    await click(scheduleButton());

    expect(document.querySelector("[role='alert']")?.textContent).toBe("Pick a valid publish time.");
    expect(fetchMock.mock.calls.some((call) => call[1]?.method === "POST")).toBe(false);
  });
});

describe("marketing page timezone", () => {
  it("passes the business timezone into the social posts list", () => {
    const page = readFileSync("src/app/dashboard/marketing/page.tsx", "utf8");
    expect(page).toContain('.select("id, name, tier, timezone")');
    expect(page).toContain("timeZone={businessTimezone}");
    expect(page).toContain('rawTimezone.trim().length > 0 ? rawTimezone.trim() : "UTC"');
  });
});

describe("SocialPostsManager Post to picker (PR 6)", () => {
  const CONNECTIONS = [
    {
      id: "11111111-1111-4111-8111-111111111111",
      pageId: "page-A",
      pageName: "First Page",
      label: null,
      instagramUsername: "firstpage"
    },
    {
      id: "22222222-2222-4222-8222-222222222222",
      pageId: "page-B",
      pageName: "Second Page",
      label: "Downtown",
      instagramUsername: "secondpage"
    }
  ];

  function postToSelect(): HTMLSelectElement {
    const select = document.getElementById("social-post-to");
    if (!(select instanceof HTMLSelectElement)) throw new Error("Post to picker missing");
    return select;
  }

  it("offers each Page and sends the picked connection with the post", async () => {
    installFetch();
    await renderList("en", { igConnected: true, connections: CONNECTIONS });
    const select = postToSelect();
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "First Page (@firstpage)",
      "Downtown (@secondpage)"
    ]);
    // Default is the first live connection.
    expect(select.value).toBe(CONNECTIONS[0]?.id);

    const paste = [...document.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("paste an image link")
    );
    if (!paste) throw new Error("image link control missing");
    await click(paste);
    const url = document.querySelector('input[placeholder^="https://"]');
    if (!(url instanceof HTMLInputElement)) throw new Error("image url input missing");
    await setInputValue(url, "https://cdn.example/photo.jpg");
    const publishNow = [...document.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === "Publish now"
    );
    if (!publishNow) throw new Error("publish now missing");
    await click(publishNow);

    const postCall = fetchMock.mock.calls.find((call) => call[1]?.method === "POST");
    expect(JSON.parse(String(postCall?.[1]?.body)).connectionId).toBe(CONNECTIONS[0]?.id);

    // Pick the second Page: the next post goes there instead. A select
    // needs its own setter: setInputValue uses the input-element setter,
    // which happy-dom rejects on a select.
    select.value = CONNECTIONS[1]?.id ?? "";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();

    // The image-link input is still open from the first post; paste is a
    // toggle, clicking it again would close it.
    const url2 = document.querySelector('input[placeholder^="https://"]');
    if (!(url2 instanceof HTMLInputElement)) throw new Error("image url input missing");
    await setInputValue(url2, "https://cdn.example/photo2.jpg");
    const publishAgain = [...document.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === "Publish now"
    );
    if (!publishAgain) throw new Error("publish now missing");
    await click(publishAgain);
    const secondCall = fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")[1];
    expect(JSON.parse(String(secondCall?.[1]?.body)).connectionId).toBe(CONNECTIONS[1]?.id);
  });

  it("shows no picker when no Page can publish, and badges each row with its Page", async () => {
    posts = [
      item({
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        status: "scheduled",
        caption: "Spring special",
        meta_connection_id: "22222222-2222-4222-8222-222222222222"
      }),
      item({
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        status: "draft",
        caption: "Draft note"
      })
    ];
    installFetch();
    await renderList("en", { igConnected: true, connections: CONNECTIONS });
    expect(row("Spring special").textContent).toContain("Downtown");
    expect(row("Draft note").textContent).not.toContain("Downtown");

    await renderList("en", { igConnected: true, connections: [] });
    expect(document.getElementById("social-post-to")).toBeNull();
  });
});
