import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..");

function source(path: string): string {
  return readFileSync(join(ROOT, path), "utf8");
}

describe("dashboard history pages page on the server", () => {
  it("loads call history as a keyset page and scrolls for the next one", () => {
    const page = source("src/app/dashboard/calls/page.tsx");
    const list = source("src/components/dashboard/CallsList.tsx");
    expect(page).toContain("listCallHistoryPage");
    expect(page).not.toContain("limit: 50");
    expect(page).toContain("answeringMachineResult: row.answering_machine_result ?? null");
    expect(page).toContain("voicemailLeft: row.voicemail_left === true");
    expect(list).toContain("useInfinitePage");
    expect(list).toContain("InfiniteScrollFooter");
    expect(list).toContain("/api/dashboard/calls");
    expect(list).not.toContain("sortRows");
  });

  it("loads text threads as a keyset page and older messages by scrolling up", () => {
    const page = source("src/app/dashboard/messages/page.tsx");
    const list = source("src/components/dashboard/MessagesList.tsx");
    const thread = source("src/components/dashboard/SmsThreadHistory.tsx");
    expect(page).toContain("listSmsThreadPage");
    expect(page).not.toContain("listConversationsForBusiness");
    expect(list).toContain("useInfinitePage");
    expect(list).toContain("/api/dashboard/messages?");
    expect(thread).toContain('placement="start"');
    expect(thread).toContain("encodeKeysetCursor");
    expect(thread).not.toContain("smsThreadLoadEarlier");
  });

  it("loads the contact directory as a keyset page with server-side filters", () => {
    const page = source("src/app/dashboard/customers/page.tsx");
    const list = source("src/components/dashboard/CustomersList.tsx");
    expect(page).toContain("loadContactDirectoryPage");
    expect(page).not.toContain("MAX_LIST_LIMIT");
    expect(list).toContain("useInfinitePage");
    expect(list).toContain("paged");
    expect(list).toContain("InfiniteScrollFooter");
  });

  it("pages emails, runs, web chat, messenger, and bookings on the server", () => {
    expect(source("src/app/dashboard/emails/page.tsx")).toContain("listEmailLogPage");
    expect(source("src/app/dashboard/emails/page.tsx")).not.toContain("limit: 100");
    expect(source("src/components/dashboard/EmailsList.tsx")).toContain("useInfinitePage");
    expect(source("src/components/dashboard/EmailsList.tsx")).not.toContain("sortRows");
    expect(source("src/app/dashboard/aiflows/runs/page.tsx")).toContain("listAiFlowRunsPage");
    expect(source("src/app/dashboard/aiflows/runs/page.tsx")).not.toContain("limit: 100");
    expect(source("src/app/dashboard/webchat/page.tsx")).toContain("listWebchatSessionPage");
    expect(source("src/app/dashboard/webchat/page.tsx")).not.toContain("limit: 50");
    expect(source("src/app/dashboard/messenger/page.tsx")).toContain("listMessengerConversationPage");
    expect(source("src/app/dashboard/whatsapp/page.tsx")).toContain('platform: "whatsapp"');
    expect(source("src/app/api/dashboard/booking-page/route.ts")).toContain("listUpcomingBookingsPage");
  });
});
