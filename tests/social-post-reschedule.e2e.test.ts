/**
 * @vitest-environment happy-dom
 *
 * End-to-end reschedule: the Marketing list control, the existing
 * PATCH /api/dashboard/social-posts/:postId handler (guards unchanged),
 * and the refreshed row. This file stays in the unit suite. tests/e2e is
 * the live Gemini job and this flow does not call a model.
 */
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AbstractIntlMessages } from "next-intl";
import en from "../messages/en.json";
import { SocialPostsManager } from "@/components/dashboard/SocialPostsManager";
import { GET } from "@/app/api/dashboard/social-posts/route";
import { PATCH } from "@/app/api/dashboard/social-posts/[postId]/route";
import { formatZonedDateTime, zonedDatetimeLocalToIso } from "@/lib/social/zoned-input";
import { click, mount, setInputValue, submitForm, unmount, withIntl } from "./dashboard-client-render";
import type { Root } from "react-dom/client";

const BIZ = "11111111-1111-4111-8111-111111111111";
const POST = "22222222-2222-4222-8222-222222222222";
const ZONE = "America/Phoenix";
const ORIGINAL = "2026-11-15T15:00:00.000Z";
// The real PATCH rejects a publish time more than a minute in the past.
// Phoenix 2026-12-01T09:00 is 16:00Z, so the clock stays before that instant.
const CLOCK = new Date("2026-10-27T17:00:00.000Z");

type StoredPost = {
  id: string;
  business_id: string;
  caption: string;
  media_url: string;
  status: string;
  publish_at: string | null;
  platform: string;
  published_at: null;
  ig_media_id: null;
  ig_permalink: null;
  removed_at: null;
  error_detail: string | null;
  created_at: string;
};

const store = vi.hoisted(() => ({
  posts: [] as StoredPost[],
  user: vi.fn(),
  role: vi.fn(),
  transition: vi.fn()
}));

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

vi.mock("@/lib/auth", () => ({
  getAuthUser: store.user,
  requireBusinessRole: store.role
}));

vi.mock("@/lib/social/db", () => ({
  SOCIAL_CAPTION_MAX_LENGTH: 2200,
  listSocialPosts: async (businessId: string) =>
    store.posts.filter((post) => post.business_id === businessId),
  getSocialPost: async (businessId: string, postId: string) =>
    store.posts.find((post) => post.id === postId && post.business_id === businessId) ?? null,
  transitionSocialPost: async (
    businessId: string,
    postId: string,
    fromStatus: string,
    patch: Record<string, unknown>
  ) => store.transition(businessId, postId, fromStatus, patch),
  deleteSocialPost: async () => false
}));

vi.mock("@/lib/plans/marketing-automation", async () => {
  const actual = await vi.importActual<typeof import("@/lib/plans/marketing-automation")>(
    "@/lib/plans/marketing-automation"
  );
  return {
    MARKETING_AUTOMATION_UPGRADE_MESSAGE: actual.MARKETING_AUTOMATION_UPGRADE_MESSAGE,
    marketingAutomationAllowedForTier: actual.marketingAutomationAllowedForTier,
    marketingAutomationAllowedForBusiness: vi.fn(async () => true)
  };
});

let root: Root | null = null;

function seed() {
  store.posts = [
    {
      id: POST,
      business_id: BIZ,
      caption: "Spring special",
      media_url: "https://cdn.example/a.jpg",
      status: "scheduled",
      publish_at: ORIGINAL,
      platform: "instagram",
      published_at: null,
      ig_media_id: null,
      ig_permalink: null,
      removed_at: null,
      error_detail: null,
      created_at: "2026-11-01T00:00:00.000Z"
    }
  ];
}

function routeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input), "http://localhost");
  const method = (init?.method ?? "GET").toUpperCase();
  if (method === "PATCH") {
    const postId = url.pathname.split("/").filter(Boolean).pop() ?? "";
    return PATCH(new Request(url, init), { params: Promise.resolve({ postId }) });
  }
  return GET(new Request(url));
}

async function renderList() {
  root = await mount(
    withIntl(
      "en",
      en as unknown as AbstractIntlMessages,
      createElement(SocialPostsManager, {
        businessId: BIZ,
        igConnected: false,
        instagramUsername: null,
        marketingAllowed: true,
        timeZone: ZONE
      })
    )
  );
}

async function openAndSubmit(value: string) {
  const open = [...document.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Reschedule"
  );
  if (!open) throw new Error("Reschedule missing");
  await click(open);
  const input = document.querySelector('input[type="datetime-local"]');
  if (!(input instanceof HTMLInputElement)) throw new Error("picker missing");
  await setInputValue(input, value);
  const form = input.form;
  if (!form) throw new Error("form missing");
  await submitForm(form);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(CLOCK);
  seed();
  store.user.mockReset();
  store.user.mockResolvedValue({
    userId: "admin-1",
    email: "admin@example.com",
    isAdmin: true
  });
  store.role.mockReset();
  store.role.mockResolvedValue({
    userId: "admin-1",
    email: "admin@example.com",
    isAdmin: true
  });
  store.transition.mockReset();
  store.transition.mockImplementation(
    async (_businessId: string, postId: string, fromStatus: string, patch: Record<string, unknown>) => {
      const row = store.posts.find((post) => post.id === postId && post.status === fromStatus);
      if (!row) return false;
      Object.assign(row, patch);
      return true;
    }
  );
  refresh.mockClear();
  vi.stubGlobal("fetch", vi.fn(routeFetch));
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

describe("reschedule a scheduled social post", () => {
  it("lets an admin in view-as move the post and refresh the row", async () => {
    await renderList();
    expect(document.body.textContent).toContain(formatZonedDateTime(ORIGINAL, ZONE, "en"));
    await openAndSubmit("2026-12-01T09:00");

    const expected = zonedDatetimeLocalToIso("2026-12-01T09:00", ZONE);
    expect(store.posts[0]?.publish_at).toBe(expected);
    expect(store.posts[0]?.status).toBe("scheduled");
    expect(store.posts[0]?.error_detail).toBeNull();
    expect(store.role).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(formatZonedDateTime(expected as string, ZONE, "en"));
    expect(document.querySelector('input[type="datetime-local"]')).toBeNull();
    expect(refresh).toHaveBeenCalled();
  });

  it("shows the route's past-time rejection inline and does not write", async () => {
    await renderList();
    await openAndSubmit("2020-01-01T09:00");

    expect(document.querySelector("[role='alert']")?.textContent).toBe(
      "That time is in the past. Pick a future time."
    );
    expect(store.posts[0]?.publish_at).toBe(ORIGINAL);
    expect(store.transition).not.toHaveBeenCalled();
    expect(store.role).not.toHaveBeenCalled();
  });

  it("still requires manage_settings for a non-admin manager", async () => {
    store.user.mockResolvedValue({
      userId: "manager-1",
      email: "manager@example.com",
      isAdmin: false
    });
    await renderList();
    await openAndSubmit("2026-12-01T09:00");

    expect(store.role).toHaveBeenCalledWith(BIZ, "manage_settings");
    expect(store.posts[0]?.publish_at).toBe(zonedDatetimeLocalToIso("2026-12-01T09:00", ZONE));
  });

  it("shows the route's refusal when the post starts publishing mid-save", async () => {
    store.transition.mockImplementation(async () => false);
    await renderList();
    await openAndSubmit("2026-12-01T09:00");

    expect(document.querySelector("[role='alert']")?.textContent).toBe(
      "This post just started publishing and can't be edited."
    );
    expect(store.posts[0]?.publish_at).toBe(ORIGINAL);
  });
});
