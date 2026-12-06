/**
 * Messenger inbox rows (src/components/dashboard/channel-index-rows.ts):
 * the Page badge (PR 6) and the Page display-name map behind it.
 */
import { describe, expect, it } from "vitest";
import {
  messengerIndexRow,
  metaPageDisplayNames
} from "@/components/dashboard/channel-index-rows";

const CONVERSATION = {
  id: "conv-1",
  display_name: "Ada",
  contact_phone: "+16025551234",
  psid: "psid-1",
  platform: "messenger",
  message_count: 3,
  last_user_message_at: "2026-12-03T10:00:00.000Z",
  page_id: "page-B"
};

describe("messengerIndexRow Page badge", () => {
  it("badges the row with the Page name when known", () => {
    const row = messengerIndexRow(CONVERSATION, "Second Page");
    expect(row.badge).toBe("Second Page");
    expect(row.title).toBe("Ada");
  });

  it("has no badge when the Page is unknown", () => {
    expect(messengerIndexRow(CONVERSATION).badge).toBeUndefined();
    expect(messengerIndexRow(CONVERSATION, null).badge).toBeUndefined();
    expect(messengerIndexRow({ ...CONVERSATION, page_id: null }).badge).toBeUndefined();
  });
});

describe("metaPageDisplayNames", () => {
  it("prefers the owner label, then the Page name, then the raw id", () => {
    const names = metaPageDisplayNames([
      { page_id: "p1", page_name: "First Page", label: "Downtown" },
      { page_id: "p2", page_name: "Second Page", label: null },
      { page_id: "p3", page_name: null, label: null },
      { page_id: null, page_name: "No id", label: null }
    ]);
    expect(names.get("p1")).toBe("Downtown");
    expect(names.get("p2")).toBe("Second Page");
    expect(names.get("p3")).toBe("p3");
    expect(names.size).toBe(3);
  });
});
