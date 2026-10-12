import { describe, expect, it } from "vitest";
import { metaDmAutoReplyEnabled } from "@/lib/meta/dm-auto-reply";

describe("metaDmAutoReplyEnabled", () => {
  it("stays on unless Messenger or Instagram is explicitly off", () => {
    expect(metaDmAutoReplyEnabled("messenger", true)).toBe(true);
    expect(metaDmAutoReplyEnabled("messenger", undefined)).toBe(true);
    expect(metaDmAutoReplyEnabled("messenger", null)).toBe(true);
    expect(metaDmAutoReplyEnabled("instagram", true)).toBe(true);
    expect(metaDmAutoReplyEnabled("messenger", false)).toBe(false);
    expect(metaDmAutoReplyEnabled("instagram", false)).toBe(false);
  });

  it("never gates WhatsApp, which is a different connection", () => {
    expect(metaDmAutoReplyEnabled("whatsapp", false)).toBe(true);
    expect(metaDmAutoReplyEnabled("whatsapp", undefined)).toBe(true);
    expect(metaDmAutoReplyEnabled("whatsapp", null)).toBe(true);
  });
});
