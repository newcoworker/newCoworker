import { describe, expect, it } from "vitest";
import { isLeadNotificationSms } from "../supabase/functions/_shared/lead_notification_sms.ts";

describe("isLeadNotificationSms", () => {
  it.each([
    "Your lead Name: Test Lead A Phone: +15555550101 Favorited 123 Example Street",
    "New Portal Lead! Name: Test Lead B",
    "Lead alert Name: Test Lead A Email: lead@example.com",
    "Viewed Property: 123 Example Street Name: Test Lead A",
    "Requested a tour Name: Test Lead A Phone: +15555550101",
    "Lead details Name: Test Lead A Phone: +15555550101 Email: lead@example.com"
  ])("detects %s", (text) => {
    expect(isLeadNotificationSms(text)).toBe(true);
  });

  it.each([
    "Hi, I favorited a house on your site",
    "your lead agent was great",
    "Can you send me the property details?",
    "Name: Test Lead A",
    "Name: Test A Phone: +15555550101 Email: a@example.com",
    "Lead Name: Test A Phone: +15555550101",
    "I toured it yesterday. Address: 123 Example Street. Can we talk?",
    "We viewed the home and loved it. Property: 123 Example Street",
    "Your lead agent sent me this. Address: 123 Example Street. Is it still available?",
    ""
  ])("does not detect %s", (text) => {
    expect(isLeadNotificationSms(text)).toBe(false);
  });
});
