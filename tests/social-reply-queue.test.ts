/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import es from "../messages/es.json";
import {
  SocialReplyQueue,
  type SocialReplyCopy,
  type SocialReplyQueueItem
} from "@/components/dashboard/SocialReplyQueue";
import { click, mount, unmount, withIntl } from "./dashboard-client-render";
import type { Root } from "react-dom/client";

const BIZ = "11111111-1111-4111-8111-111111111111";

const DRAFT: SocialReplyQueueItem = {
  id: "22222222-2222-4222-8222-222222222222",
  platform: "facebook",
  kind: "comment",
  author_name: "Jane",
  body: "Thank you!",
  draft_text: "Thank you, Jane!",
  classification: "positive_simple",
  status: "pending_review",
  last_error: "Page permission missing"
};

let root: Root | null = null;
let fetchMock: ReturnType<typeof vi.fn>;

async function render(locale: "en" | "es", drafts: SocialReplyQueueItem[] = [DRAFT]) {
  const messages = locale === "en" ? en : es;
  root = await mount(
    withIntl(
      locale,
      messages,
      createElement(SocialReplyQueue, {
        businessId: BIZ,
        initialAutoPositive: false,
        initialDrafts: drafts,
        copy: (messages.dashboard as { socialReplies: SocialReplyCopy }).socialReplies
      })
    )
  );
}

beforeEach(() => {
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })); // pragma: allowlist secret
  vi.stubGlobal("fetch", fetchMock);
});

describe("SocialReplyQueue", () => {
  it("posts an edited draft and removes it from the queue", async () => {
    await render("en");
    expect(document.body.textContent).toContain("Comment and review replies");
    expect(document.body.textContent).toContain("Simple praise");
    expect(document.body.textContent).toContain("Page permission missing");
    const area = document.querySelector("textarea");
    if (!(area instanceof HTMLTextAreaElement)) throw new Error("draft box missing");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      if (!setter) throw new Error("textarea setter missing");
      setter.call(area, "Edited thanks");
      area.dispatchEvent(new Event("input", { bubbles: true })); // pragma: allowlist secret
      area.dispatchEvent(new Event("change", { bubbles: true })); // pragma: allowlist secret
    });
    const post = [...document.querySelectorAll("button")].find((button) => button.textContent === "Post reply");
    if (!post) throw new Error("post button missing");
    await click(post);
    const call = fetchMock.mock.calls.find((entry) => (entry[1] as RequestInit | undefined)?.method === "POST");
    expect(JSON.parse(String(call?.[1] && (call[1] as RequestInit).body))).toMatchObject({
      businessId: BIZ,
      action: "approve",
      text: "Edited thanks"
    });
    expect(document.body.textContent).toContain("Nothing is waiting");
    await unmount(root!);
  });

  it("switches a failed post to the check-the-post action without a reload", async () => {
    fetchMock.mockResolvedValueOnce(new Response("no", { status: 409 }));
    await render("en");
    const post = [...document.querySelectorAll("button")].find((button) => button.textContent === "Post reply");
    if (!post) throw new Error("post button missing");
    await click(post);
    const again = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "I checked the post. Send again."
    );
    if (!again) throw new Error("confirm button missing");
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })); // pragma: allowlist secret
    await click(again);
    const call = fetchMock.mock.calls.filter((entry) => (entry[1] as RequestInit | undefined)?.method === "POST").at(-1);
    expect(JSON.parse(String(call?.[1] && (call[1] as RequestInit).body))).toMatchObject({
      action: "approve",
      confirmUncertain: true // pragma: allowlist secret
    });
    await unmount(root!);
  });

  it("asks the owner to check the post before sending a failed reply again", async () => {
    await render("en", [{ ...DRAFT, status: "failed", last_error: "The send may have reached Meta." }]);
    expect(document.body.textContent).toContain("The send may have reached Meta.");
    const again = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "I checked the post. Send again."
    );
    if (!again) throw new Error("confirm button missing");
    await click(again);
    const call = fetchMock.mock.calls.find((entry) => (entry[1] as RequestInit | undefined)?.method === "POST");
    expect(JSON.parse(String(call?.[1] && (call[1] as RequestInit).body))).toMatchObject({
      action: "approve",
      confirmUncertain: true // pragma: allowlist secret
    });
    await unmount(root!);
  });

  it("rolls the switch back when the save fails, and keeps a draft when dismiss fails", async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") return new Response("no", { status: 500 });
      return new Response("no", { status: 409 });
    });
    await render("es", [
      { ...DRAFT, platform: "instagram", kind: "review", classification: "question", last_error: null, author_name: null, body: "" }
    ]);
    expect(document.body.textContent).toContain("Respuestas a comentarios");
    expect(document.body.textContent).toContain("Tiene una pregunta");
    const toggle = document.querySelector("[role='switch']");
    if (!toggle) throw new Error("switch missing");
    await click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(document.body.textContent).toContain("No se pudo guardar");
    const dismiss = [...document.querySelectorAll("button")].find((button) => button.textContent === "Descartar");
    if (!dismiss) throw new Error("dismiss missing");
    await click(dismiss);
    expect(document.body.textContent).toContain("No se pudo descartar");
    fetchMock.mockImplementation(async () => new Response("{}", { status: 200 }));
    await click(dismiss);
    expect(document.body.textContent).toContain("No hay nada esperando");
    await unmount(root!);
  });

  it("shows the empty queue and a network error on approve", async () => {
    await render("en", []);
    expect(document.body.textContent).toContain("Nothing is waiting for a reply.");
    await unmount(root!);

    fetchMock.mockRejectedValue(new Error("offline"));
    await render("en", [{ ...DRAFT, classification: "unknown", kind: "comment", platform: "facebook" }]);
    expect(document.body.textContent).toContain("Not clearly positive");
    const post = [...document.querySelectorAll("button")].find((button) => button.textContent === "Post reply");
    if (!post) throw new Error("post missing");
    await click(post);
    expect(document.querySelector("[role='alert']")?.textContent).toContain("Could not post");
    await unmount(root!);
  });
});
