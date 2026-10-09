import { describe, expect, it } from "vitest";
import {
  chatDraftsFromJobPayload,
  shouldWatchChatJob
} from "@/lib/dashboard-chat/chat-job-client";

describe("shouldWatchChatJob", () => {
  it("watches worker and background jobs, and not an inline reply", () => {
    expect(shouldWatchChatJob("worker", "job-1")).toBe(true);
    expect(shouldWatchChatJob("background", "job-1")).toBe(true);
    expect(shouldWatchChatJob("inline", "job-1")).toBe(false);
    expect(shouldWatchChatJob("inline", undefined)).toBe(false);
    expect(shouldWatchChatJob(undefined, undefined)).toBe(false);
    expect(shouldWatchChatJob("worker", "")).toBe(false);
    expect(shouldWatchChatJob("worker", undefined)).toBe(false);
  });
});

describe("chatDraftsFromJobPayload", () => {
  it("returns nothing for a non-array", () => {
    expect(chatDraftsFromJobPayload(null)).toEqual([]);
    expect(chatDraftsFromJobPayload(undefined)).toEqual([]);
    expect(chatDraftsFromJobPayload({ kind: "aiflow" })).toEqual([]);
    expect(chatDraftsFromJobPayload("nope")).toEqual([]);
  });

  it("keeps only drafts the card can render", () => {
    expect(
      chatDraftsFromJobPayload([
        null,
        1,
        { kind: "nope" },
        { kind: "aiflow", warnings: [] },
        { kind: "aiflow", definition: { version: 1 } },
        { kind: "aiflow", definition: { version: 1 }, warnings: ["check the trigger"] },
        { kind: "agent", instructions: "Help.", outputFormat: "markdown" },
        { kind: "agent", name: "Helper", outputFormat: "markdown" },
        { kind: "agent", name: "Helper", instructions: "Help.", outputFormat: 1 },
        { kind: "agent", name: "Helper", instructions: "Help.", outputFormat: "nope" },
        { kind: "agent", name: "Helper", instructions: "Help.", outputFormat: "pdf" }
      ])
    ).toEqual([
      {
        kind: "aiflow",
        definition: { version: 1 },
        warnings: ["check the trigger"]
      },
      { kind: "agent", name: "Helper", instructions: "Help.", outputFormat: "pdf" }
    ]);
  });
});
