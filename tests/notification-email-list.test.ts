import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EmailAddressList } from "@/components/dashboard/EmailAddressList";
import {
  addEmailRow,
  alertDeliveryEmails,
  canAddEmailRow,
  emailRowsFromStored,
  notificationEmailInputError,
  notificationEmailsFromStored,
  parseNotificationEmailInput,
  removeEmailRow,
  resolveOwnerAlertEmails
} from "@/lib/notifications/email-list";
import {
  MAX_NOTIFICATION_EMAILS,
  resolveDigestRecipientEmails
} from "../supabase/functions/_shared/notification_email_list";

describe("notificationEmailsFromStored", () => {
  it("reads a legacy single address and a list, and drops junk", () => {
    expect(notificationEmailsFromStored("  Amy@BlsHealing.net ")).toEqual(["amy@blshealing.net"]);
    expect(notificationEmailsFromStored(null)).toEqual([]);
    expect(notificationEmailsFromStored(undefined)).toEqual([]);
    expect(notificationEmailsFromStored(12)).toEqual([]);
    expect(notificationEmailsFromStored("   ")).toEqual([]);
    expect(notificationEmailsFromStored("not-an-email")).toEqual([]);
    expect(
      notificationEmailsFromStored([
        "amy@blshealing.net",
        "Amy@BlsHealing.net",
        "not-an-email",
        4,
        "   ",
        "redacted01@example.com"
      ])
    ).toEqual(["amy@blshealing.net", "redacted01@example.com"]);
  });
});

describe("parseNotificationEmailInput", () => {
  it("accepts one address, a list, blanks, and case-duplicates", () => {
    expect(parseNotificationEmailInput(null)).toEqual({ ok: true, emails: null });
    expect(parseNotificationEmailInput(undefined)).toEqual({ ok: true, emails: null });
    expect(parseNotificationEmailInput("")).toEqual({ ok: true, emails: null });
    expect(parseNotificationEmailInput("   ")).toEqual({ ok: true, emails: null });
    expect(parseNotificationEmailInput([])).toEqual({ ok: true, emails: null });
    expect(parseNotificationEmailInput(["", "  "])).toEqual({ ok: true, emails: null });
    expect(parseNotificationEmailInput(" Amy@BlsHealing.net ")).toEqual({
      ok: true,
      emails: ["amy@blshealing.net"]
    });
    expect(
      parseNotificationEmailInput([
        "amy@blshealing.net",
        " Amy@BlsHealing.net ",
        "",
        "redacted01@example.com"
      ])
    ).toEqual({
      ok: true,
      emails: ["amy@blshealing.net", "redacted01@example.com"]
    });
  });

  it("rejects a bad address, a non-list, and a non-string entry", () => {
    expect(parseNotificationEmailInput("not-an-email")).toEqual({
      ok: false,
      code: "invalid_email"
    });
    expect(parseNotificationEmailInput(4)).toEqual({ ok: false, code: "invalid_email" });
    expect(parseNotificationEmailInput(["ok@biz.com", 4])).toEqual({
      ok: false,
      code: "invalid_email"
    });
    expect(parseNotificationEmailInput(["ok@biz.com", "nope"])).toEqual({
      ok: false,
      code: "invalid_email"
    });
  });

  it("rejects a list past the cap and keeps a full list that only repeats", () => {
    const ten = Array.from({ length: MAX_NOTIFICATION_EMAILS }, (_, i) => `user${i}@biz.com`);
    expect(parseNotificationEmailInput(ten)).toEqual({ ok: true, emails: ten });
    expect(parseNotificationEmailInput([...ten, "user0@biz.com"])).toEqual({
      ok: true,
      emails: ten
    });
    expect(parseNotificationEmailInput([...ten, "extra@biz.com"])).toEqual({
      ok: false,
      code: "too_many"
    });
  });

  it("names neither the cap nor a limit in the refusal copy", () => {
    for (const code of ["invalid_email", "too_many"] as const) {
      const message = notificationEmailInputError(code);
      expect(message).not.toMatch(/limit/i);
      expect(message).not.toMatch(/\b10\b/);
    }
    expect(notificationEmailInputError("invalid_email")).toBe("Enter a valid email address.");
    expect(notificationEmailInputError("too_many")).toBe("Could not save those email addresses.");
  });
});

describe("email row editing", () => {
  it("starts from stored addresses, or one blank row", () => {
    expect(emailRowsFromStored(null)).toEqual([""]);
    expect(emailRowsFromStored(["amy@blshealing.net"])).toEqual(["amy@blshealing.net"]);
  });

  it("adds a blank row until the field is full, then leaves the rows alone", () => {
    expect(canAddEmailRow(["a@b.com"])).toBe(true);
    expect(addEmailRow(["a@b.com"])).toEqual(["a@b.com", ""]);
    const full = Array.from({ length: MAX_NOTIFICATION_EMAILS }, () => "a@b.com");
    expect(canAddEmailRow(full)).toBe(false);
    expect(addEmailRow(full)).toBe(full);
  });

  it("removes an extra row and leaves the first row in place", () => {
    expect(removeEmailRow(["a@b.com", "c@d.com", "e@f.com"], 1)).toEqual(["a@b.com", "e@f.com"]);
    expect(removeEmailRow(["a@b.com", "c@d.com"], 0)).toEqual(["a@b.com", "c@d.com"]);
    expect(removeEmailRow(["a@b.com"], 3)).toEqual(["a@b.com"]);
  });
});

describe("recipient resolution", () => {
  it("prefers the alert list, then the owner, then the operator fallback", () => {
    expect(
      resolveOwnerAlertEmails({
        alertEmail: ["amy@blshealing.net", "Amy@BlsHealing.net", "ops@blshealing.net"],
        ownerEmail: "owner@biz.com",
        fallbackEmail: "admin@example.com"
      })
    ).toEqual(["amy@blshealing.net", "ops@blshealing.net"]);
    expect(
      resolveOwnerAlertEmails({
        alertEmail: "legacy@biz.com",
        ownerEmail: "owner@biz.com",
        fallbackEmail: null
      })
    ).toEqual(["legacy@biz.com"]);
    expect(
      resolveOwnerAlertEmails({
        alertEmail: null,
        ownerEmail: "  owner@biz.com ",
        fallbackEmail: "admin@example.com"
      })
    ).toEqual(["owner@biz.com"]);
    expect(
      resolveOwnerAlertEmails({
        alertEmail: "",
        ownerEmail: "   ",
        fallbackEmail: " admin@example.com "
      })
    ).toEqual(["admin@example.com"]);
    expect(
      resolveOwnerAlertEmails({
        alertEmail: null,
        ownerEmail: null,
        fallbackEmail: "  "
      })
    ).toEqual([]);
  });

  it("sends a contact-owned alert to that teammate, and stays with the owner otherwise", () => {
    const owner = ["amy@blshealing.net", "ops@blshealing.net"];
    expect(alertDeliveryEmails(owner, null)).toEqual(owner);
    expect(alertDeliveryEmails(owner, { emailTarget: "business_owner", email: null })).toEqual(
      owner
    );
    expect(
      alertDeliveryEmails(owner, { emailTarget: "contact_owner", email: "dave@example.com" })
    ).toEqual(["dave@example.com"]);
    expect(alertDeliveryEmails(owner, { emailTarget: "contact_owner", email: "" })).toEqual(owner);
  });

  it("sends the weekly summary to every address on that list, including a team mailbox", () => {
    expect(
      resolveDigestRecipientEmails({
        window: "weekly",
        digestDaily: ["daily@biz.com"],
        digestWeekly: ["amy@blshealing.net", "redacted01@example.com"],
        alertEmail: ["other@biz.com"],
        ownerEmail: "owner@biz.com",
        adminEmail: "admin@example.com"
      })
    ).toEqual(["amy@blshealing.net", "redacted01@example.com"]);
  });

  it("uses the daily list for the daily window, and the alert chain when a window is unset", () => {
    expect(
      resolveDigestRecipientEmails({
        window: "daily",
        digestDaily: "daily@biz.com",
        digestWeekly: ["weekly@biz.com"],
        alertEmail: ["amy@blshealing.net"],
        ownerEmail: null,
        adminEmail: null
      })
    ).toEqual(["daily@biz.com"]);
    expect(
      resolveDigestRecipientEmails({
        window: "weekly",
        digestDaily: null,
        digestWeekly: null,
        alertEmail: ["amy@blshealing.net", "redacted01@example.com"],
        ownerEmail: "owner@biz.com",
        adminEmail: "admin@example.com"
      })
    ).toEqual(["amy@blshealing.net", "redacted01@example.com"]);
    expect(
      resolveDigestRecipientEmails({
        window: "daily",
        digestDaily: [],
        digestWeekly: null,
        alertEmail: null,
        ownerEmail: null,
        adminEmail: "admin@example.com"
      })
    ).toEqual(["admin@example.com"]);
  });
});

function renderList(rows: string[], showInvalid = false): string {
  return renderToStaticMarkup(
    createElement(EmailAddressList, {
      idPrefix: "weekly",
      label: "Weekly digest email (optional)",
      rows,
      onChange: () => undefined,
      placeholder: "defaults to alert email",
      addLabel: "Add another email",
      removeLabel: "Remove email",
      invalidLabel: "Enter a valid email address.",
      showInvalid
    })
  );
}

describe("EmailAddressList", () => {
  it("offers add on the first row and remove only on an extra row", () => {
    const one = renderList(["amy@blshealing.net"]);
    expect(one).toContain("Add another email");
    expect(one).toContain("Weekly digest email (optional)");
    expect(one).not.toContain("Remove email");

    const two = renderList(["amy@blshealing.net", "redacted01@example.com"]);
    expect(two).toContain("Add another email");
    expect(two.match(/data-testid="weekly-remove-/g)).toHaveLength(1);
    expect(two).toContain('data-testid="weekly-remove-1"');
    expect(two).not.toContain("weekly-remove-0");
  });

  it("hides add once the field is full, with no mention of a cap", () => {
    const rows = Array.from({ length: MAX_NOTIFICATION_EMAILS }, (_, i) => `user${i}@biz.com`);
    const html = renderList(rows);
    expect(html).not.toContain("Add another email");
    expect(html).not.toContain("weekly-add");
    expect(html.match(/data-testid="weekly-remove-/g)).toHaveLength(MAX_NOTIFICATION_EMAILS - 1);
    expect(html.toLowerCase()).not.toMatch(/limit/);
    expect(html).not.toMatch(/\b10\b/);
  });

  it("shows the invalid-address message only when asked", () => {
    expect(renderList(["nope"], true)).toContain("Enter a valid email address.");
    expect(renderList(["amy@blshealing.net"])).not.toContain("Enter a valid email address.");
  });
});
