import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import { planStep } from "../supabase/functions/_shared/ai_flows/steps";
import type { FlowStep } from "../supabase/functions/_shared/ai_flows/types";
import { reminderText } from "../supabase/functions/_shared/ai_flows/offer_reminders";
import {
  HOMELIGHT_CONTACT_DETAILS_ALTERNATES,
  HOMELIGHT_CONTACT_EMAIL_FIELDS,
  HOMELIGHT_CONTACT_MISSING_VAR,
  HOMELIGHT_CONTACT_RETRY_STARTED_VAR,
  HOMELIGHT_LATE_DETAILS_SENT_VAR,
  applyHomeLightListRowStreet,
  contactBrowseRequest,
  decideHomeLightLateDetailsSend,
  dropMismatchedEmailContact,
  EMAIL_CONTACT_SOURCE_VAR,
  findHomeLightMailboxConnectionId,
  hasEmailContactSource,
  homeLightClaimConfirmed,
  homeLightContactEmailLookbackMinutes,
  homeLightContactEmailSubject,
  homeLightLateDetailsReady,
  homeLightListRowStreet,
  homeLightReminderClaimLine,
  isEmailContactField,
  isHomeLightContactBrowseActions,
  isHomeLightContactDetailRead,
  isHomeLightContactEmailSubject,
  isReferralAlertField,
  lateHomeLightDetailsText,
  looksLikeStreetLine,
  orderHomeLightContactMessages,
  rememberHomeLightEmailContact,
  reconcileHomeLightPendingContact,
  referralDetailUrl,
  referralRowTarget,
  stepReferencesEmailContact,
  subjectNamesFirstName
} from "../supabase/functions/_shared/ai_flows/homelight_contact_retry";
import { leadNoticeVar, TEAM_PHONE_SLOT } from "../supabase/functions/_shared/ai_flows/referral_identity";

/**
 * Joseph King, run 6a736349, Dec 1 2026. Synthetic contact values only;
 * never the real phone or email from the run. The run vars as at 4:37 PM:
 * lead_first_name Joseph, lead_name "Joseph K.", referral_id 15619266,
 * claim_mode call, claim_state "claim message sent", lead_address "Mesa, AZ",
 * lead_phone and lead_email "none".
 */
const JOSEPH_VARS = {
  claim_portal_confirmed: "yes",
  lead_first_name: "Joseph",
  lead_name: "Joseph K.",
  referral_id: "15619266",
  claim_mode: "call",
  claim_state: "claim message sent",
  lead_address: "Mesa, AZ",
  lead_phone: "none",
  lead_email: "none"
};

const JOSEPH_CONTACT = {
  lead_phone: "+14805550199",
  lead_email: "joseph.king@example.com",
  lead_address: "1234 E Main St, Mesa, AZ 85205"
};

/** The referralId URL returns the Referrals list page: the Joseph King row
 * with the street visible, and "Contact Details" nowhere in the page. */
const LIST_PAGE_TEXT = [
  "Referrals",
  "Joseph King",
  "1234 E Main St",
  "Mesa, AZ 85205",
  "$357,500",
  "Selling",
  "Contact referral",
  "Patrick Dobbs",
  "5678 W Oak Ave",
  "Phoenix, AZ 85001",
  "$425,000"
].join("\n");

const ROW = {
  kind: "click_selector",
  target: referralRowTarget("Joseph")
};
const NAV = {
  kind: "click_selector",
  target: 'nav[data-test="navbar"] a[href="/referrals"]'
};
const DETAILS = { kind: "click_text", target: "Contact Details" };

/** 4:32 PM notification email: no contact in it. */
const NOTIFICATION_EMAIL = {
  id: "notif-432",
  subject: "New referral from HomeLight",
  from: "redacted22@example.com",
  bodyText:
    "Joseph K. Selling for $357,500 Mesa, AZ. A new referral is waiting. Contact referral.",
  receivedAt: "2026-12-01T23:32:00.000Z"
};

/** 4:36 PM contact email: the phone, email, and street. */
const CONTACT_EMAIL = {
  id: "contact-436",
  subject: "Contact information for Joseph King",
  from: "HomeLight Support <redacted22@example.com>",
  bodyText:
    "Client Details\n" +
    "Name: Joseph King\n" +
    "Phone: +14805550199\n" +
    "Email: joseph.king@example.com\n" +
    "Address: 1234 E Main St, Mesa, AZ 85205\n" +
    "Claimed By Amy Laidlaw",
  receivedAt: "2026-12-01T23:36:00.000Z"
};

/** A second notification, newer than the contact email. The contact email
 * must still win: the subject, not the clock, picks it. */
const LATER_NOTIFICATION_EMAIL = {
  id: "notif-440",
  subject: "New referral from HomeLight",
  from: "redacted22@example.com",
  bodyText: "Joseph K. Selling for $357,500 Mesa, AZ. Contact referral.",
  receivedAt: "2026-12-01T23:40:00.000Z"
};

/** A contact email for a different Joseph-prefixed lead: Josephine King.
 * Newer than Joseph's contact email, so recency alone would pick it. */
const JOSEPHINE_EMAIL = {
  id: "contact-josephine",
  subject: "Contact information for Josephine King",
  from: "HomeLight Support <redacted22@example.com>",
  bodyText:
    "Client Details\n" +
    "Name: Josephine King\n" +
    "Phone: +14805550200\n" +
    "Email: josephine.king@example.com\n" +
    "Address: 99 W Oak Ave, Phoenix, AZ 85001\n" +
    "Claimed By Amy Laidlaw",
  receivedAt: "2026-12-01T23:38:00.000Z"
};

describe("HomeLight contact delivery: portal retry keeps the row open", () => {
  it("attempts 1 and later click the referrals row before Contact Details", () => {
    const later = contactBrowseRequest({
      url: "https://hmlt.co/example",
      actions: [NAV, ROW, DETAILS],
      attempt: 1,
      referralId: "15619266",
      firstName: "Joseph"
    });
    expect(later.url).toBe(referralDetailUrl("15619266"));
    expect(later.actions.map((action) => action.target)).toEqual([ROW.target, DETAILS.target]);
    expect(later.actions[1]?.alternateTargets).toEqual(HOMELIGHT_CONTACT_DETAILS_ALTERNATES);
    expect(HOMELIGHT_CONTACT_DETAILS_ALTERNATES).toEqual(["Copy Contact Info", "Contact card"]);
  });

  it("adds the row click when the step has none, using the lead first name", () => {
    const later = contactBrowseRequest({
      url: "https://hmlt.co/example",
      actions: [DETAILS],
      attempt: 2,
      referralId: "15619266",
      firstName: "Joseph"
    });
    expect(later.actions.map((action) => action.target)).toEqual([
      referralRowTarget("Joseph"),
      DETAILS.target
    ]);
    expect(later.actions[1]?.alternateTargets).toEqual(HOMELIGHT_CONTACT_DETAILS_ALTERNATES);
  });

  it("adds the Contact Details click when the step has only the row", () => {
    const later = contactBrowseRequest({
      url: "https://hmlt.co/example",
      actions: [NAV, ROW],
      attempt: 1,
      referralId: "15619266",
      firstName: "Joseph"
    });
    expect(later.actions.map((action) => action.kind)).toEqual([
      "click_selector",
      "click_text"
    ]);
    expect(later.actions[1]?.target).toBe("Contact Details");
    expect(later.actions[1]?.alternateTargets).toEqual(HOMELIGHT_CONTACT_DETAILS_ALTERNATES);
  });

  it("a list row street fills lead_address", () => {
    expect(homeLightListRowStreet(LIST_PAGE_TEXT, "Joseph")).toBe("1234 E Main St");
    expect(homeLightListRowStreet(LIST_PAGE_TEXT, "Patrick")).toBe("5678 W Oak Ave");
    expect(homeLightListRowStreet(LIST_PAGE_TEXT, "Nobody")).toBe("");
    expect(homeLightListRowStreet(LIST_PAGE_TEXT, "")).toBe("");
    expect(homeLightListRowStreet("Referrals\nNo rows here\n", "Joseph")).toBe("");
    expect(
      homeLightListRowStreet("Joseph King\nMesa, AZ 85205\n$357,500\n", "Joseph")
    ).toBe("");
  });

  it("a row without a street never takes the next client's street", () => {
    // The target row has no street: the scan stops at the next client's
    // name instead of walking into their row and returning their street.
    expect(
      homeLightListRowStreet("Joseph King\nMesa, AZ 85201\nJoan Lee\n9 Elm Rd", "Joseph")
    ).toBe("");
    expect(
      homeLightListRowStreet(
        "Joseph King\n123 Main St\nMesa, AZ 85201\nJoan Lee\n9 Elm Rd",
        "Joseph"
      )
    ).toBe("123 Main St");
    expect(
      homeLightListRowStreet("Joan Lee\n9 Elm Rd\nJoseph King\nMesa, AZ", "Joseph")
    ).toBe("");
    // A status line and an action line inside the row are not client rows,
    // so the scan walks past them and still stops at the next client name.
    expect(
      homeLightListRowStreet(
        "Joseph King\nMesa, AZ 85201\nSelling\nJoan Lee\n9 Elm Rd",
        "Joseph"
      )
    ).toBe("");
    expect(
      homeLightListRowStreet(
        "Joseph King\nMesa, AZ 85201\nContact referral\nJoan Lee\n9 Elm Rd",
        "Joseph"
      )
    ).toBe("");
  });

  it("a streetless row stops at the city line for any next-client name", () => {
    // The row layout is client name, then street, then city and ZIP, so the
    // scan stops at the FIRST city/state/ZIP line instead of guessing
    // whether the next line is a client name. A name the old shape check
    // missed (a capital inside a word, an apostrophe, all caps, one word,
    // lowercase particles) must not leak the next client's street.
    const streetless = (nextName: string) =>
      `Joseph King\nMesa, AZ 85201\n${nextName}\n9 Elm Rd`;
    expect(homeLightListRowStreet(streetless("Ryan McDonald"), "Joseph")).toBe("");
    expect(homeLightListRowStreet(streetless("Pat O'Brien"), "Joseph")).toBe("");
    expect(homeLightListRowStreet(streetless("JOAN LEE"), "Joseph")).toBe("");
    expect(homeLightListRowStreet(streetless("Cher"), "Joseph")).toBe("");
    expect(homeLightListRowStreet(streetless("Maria de la Cruz"), "Joseph")).toBe("");
    // A status or action line before the city line does not hide it.
    expect(
      homeLightListRowStreet(
        "Joseph King\nContact referral\nMesa, AZ 85201\nJoan Lee\n9 Elm Rd",
        "Joseph"
      )
    ).toBe("");
    // A street after a status line is still found.
    expect(
      homeLightListRowStreet("Joseph King\nSelling\n123 Main St\nMesa, AZ 85201", "Joseph")
    ).toBe("123 Main St");
    // The street before the city line still wins over the next row.
    expect(
      homeLightListRowStreet(
        "Joseph King\n123 Main St\nMesa, AZ 85201\nJoan Lee\n9 Elm Rd",
        "Joseph"
      )
    ).toBe("123 Main St");
    // The next row's street never counts when the target row is streetless.
    expect(
      homeLightListRowStreet("Joan Lee\n9 Elm Rd\nJoseph King\nMesa, AZ", "Joseph")
    ).toBe("");
    // The other city-line shapes stop the scan the same way: a bare ZIP
    // line, and a state followed by a ZIP with no comma.
    expect(
      homeLightListRowStreet("Joseph King\n85201\nJoan Lee\n9 Elm Rd", "Joseph")
    ).toBe("");
    expect(
      homeLightListRowStreet("Joseph King\nAZ 85201\nJoan Lee\n9 Elm Rd", "Joseph")
    ).toBe("");
    // A blank line inside the row is skipped, not a boundary.
    expect(
      homeLightListRowStreet("Joseph King\n\n123 Main St\nMesa, AZ 85201", "Joseph")
    ).toBe("123 Main St");
  });

  it("recognizes the contact browse shape for the row-street scan", () => {
    expect(isHomeLightContactBrowseActions([ROW, DETAILS])).toBe(true);
    expect(isHomeLightContactBrowseActions([DETAILS])).toBe(false);
    expect(isHomeLightContactBrowseActions([NAV, DETAILS])).toBe(false);
    expect(isHomeLightContactBrowseActions([])).toBe(false);
  });
});

describe("HomeLight contact delivery: the email retry reads the contact email", () => {
  it("prefers the contact email even when a notification is newer", () => {
    expect(homeLightContactEmailSubject("Joseph")).toBe("Contact information for Joseph");
    expect(isHomeLightContactEmailSubject("Contact information for Joseph King", "Joseph")).toBe(
      true // pragma: allowlist secret
    );
    expect(isHomeLightContactEmailSubject("Contact information for Patrick Dobbs", "Joseph")).toBe(
      false
    );
    expect(isHomeLightContactEmailSubject("New referral from HomeLight", "Joseph")).toBe(false);
    const ordered = orderHomeLightContactMessages(
      [NOTIFICATION_EMAIL, CONTACT_EMAIL, LATER_NOTIFICATION_EMAIL],
      "Joseph"
    );
    expect(ordered.map((m) => m.id)).toEqual([
      "contact-436",
      "notif-440",
      "notif-432"
    ]);
  });

  it("matches the first name as a whole word, not a prefix", () => {
    // Joseph must not match Josephine, and Jo must not match Joseph: a
    // substring match would fill this lead's contact_details from another
    // lead's email and text it to the owner and team.
    expect(isHomeLightContactEmailSubject("Contact information for Josephine King", "Joseph")).toBe(
      false
    );
    expect(isHomeLightContactEmailSubject("Contact information for Joseph King", "Joseph")).toBe(
      true
    );
    expect(isHomeLightContactEmailSubject("Contact information for Joseph King", "Jo")).toBe(
      false
    );
    // An apostrophe or a hyphen inside the name still matches the name
    // itself, but a first-name prefix of a hyphenated name does not.
    expect(isHomeLightContactEmailSubject("Contact information for O'Brien", "O'Brien")).toBe(
      true
    );
    expect(
      isHomeLightContactEmailSubject("Contact information for Mary-Kate Olsen", "Mary-Kate")
    ).toBe(true);
    expect(isHomeLightContactEmailSubject("Contact information for Mary-Kate Olsen", "Mary")).toBe(
      false
    );
  });

  it("subjectNamesFirstName is a general whole-word check with no prefix requirement", () => {
    // The general email_extract guard: a non-HomeLight message that names
    // the lead must pass, so extraction, merge, and follow-up run.
    expect(subjectNamesFirstName("Lead details for Joseph King", "Joseph")).toBe(true);
    expect(subjectNamesFirstName("Joseph King contact info", "Joseph")).toBe(true);
    expect(subjectNamesFirstName("New lead: Joseph King phone and email", "Joseph")).toBe(true);
    expect(subjectNamesFirstName("Contact information for Joseph King", "Joseph")).toBe(true);
    // Whole word on both sides, same as the HomeLight predicate.
    expect(subjectNamesFirstName("Contact information for Josephine King", "Joseph")).toBe(
      false
    );
    expect(subjectNamesFirstName("Contact information for Joseph King", "Jo")).toBe(false);
    expect(subjectNamesFirstName("Contact information for O'Brien", "O'Brien")).toBe(true);
    expect(subjectNamesFirstName("Contact information for Mary-Kate Olsen", "Mary")).toBe(
      false
    );
    // No subject or no name is not a match.
    expect(subjectNamesFirstName("", "Joseph")).toBe(false);
    expect(subjectNamesFirstName(null, "Joseph")).toBe(false);
    expect(subjectNamesFirstName("Lead details for Joseph King", "")).toBe(false);
    expect(subjectNamesFirstName("Lead details for Joseph King", null)).toBe(false);
  });

  it("the picker never takes Josephine's email for Joseph, even when it is newer", () => {
    const ordered = orderHomeLightContactMessages([JOSEPHINE_EMAIL, CONTACT_EMAIL], "Joseph");
    expect(ordered.map((m) => m.id)).toEqual(["contact-436", "contact-josephine"]);
  });

  it("the contact email completes the contact and the notification does not", () => {
    // The notification email has no phone, email, or street: extracting
    // from it leaves the contact incomplete, so the retry must move on.
    expect(
      orderHomeLightContactMessages([NOTIFICATION_EMAIL, CONTACT_EMAIL], "Joseph")[0]?.id
    ).toBe("contact-436");
  });

  it("the engine field descriptions are written for the contact email", () => {
    const names = HOMELIGHT_CONTACT_EMAIL_FIELDS.map((field) => field.name);
    expect(names).toEqual(["lead_phone", "lead_email", "lead_address"]);
    for (const field of HOMELIGHT_CONTACT_EMAIL_FIELDS) {
      expect(field.description).toContain("Client Details");
      expect(field.description).toContain("Contact information");
      expect(field.description).not.toContain("usually has no phone");
      expect(field.description).not.toContain("usually has no email");
    }
  });

  it("the lookback covers the retry window from its start", () => {
    // Attempt 0 at 4:37 PM, no window yet: the floor covers the 4:32 alert.
    expect(homeLightContactEmailLookbackMinutes(Date.parse("2026-12-01T23:37:00.000Z"), null)).toBe(
      10
    );
    // 5:09 PM, window opened 4:37 PM: 32 minutes back plus the buffer.
    expect(
      homeLightContactEmailLookbackMinutes(
        Date.parse("2026-12-01T23:37:00.000Z") + 32 * 60_000,
        Date.parse("2026-12-01T23:37:00.000Z")
      )
    ).toBe(42);
  });

  it("finds the tenant mailbox connection from the flow definition", () => {
    expect(
      findHomeLightMailboxConnectionId({
        steps: [
          { type: "browse_action", actions: [] },
          {
            id: "email_now",
            type: "email_extract",
            connectionId: "9ddd5344-14f2-46df-a89d-dddc2d50e944",
            fields: [{ name: "lead_phone" }]
          }
        ]
      })
    ).toBe("9ddd5344-14f2-46df-a89d-dddc2d50e944");
    expect(findHomeLightMailboxConnectionId({ steps: [] })).toBeNull();
    expect(findHomeLightMailboxConnectionId(null)).toBeNull();
  });
});

describe("HomeLight contact delivery: late details still get delivered", () => {
  it("the 5:09 offer and reminders say pending, not none", () => {
    const offer =
      "HomeLight lead for Joseph K. is ready.\n" +
      "Phone: none\n" +
      "Email: none\n" +
      "Address: Mesa, AZ";
    const missing = { ...JOSEPH_VARS, [HOMELIGHT_CONTACT_MISSING_VAR]: "yes" };
    expect(reconcileHomeLightPendingContact(offer, missing)).toBe(
      "HomeLight lead for Joseph K. is ready.\n" +
        "Phone: pending from HomeLight\n" +
        "Email: pending from HomeLight\n" +
        "Address: Mesa, AZ"
    );
    // A bare "none" with no label is a recipient, not a contact field.
    expect(reconcileHomeLightPendingContact("To: none\nPhone: none", missing)).toBe(
      "To: none\nPhone: pending from HomeLight"
    );
    // While the retry is still running, the same rewrite applies.
    const retrying = {
      ...JOSEPH_VARS,
      [HOMELIGHT_CONTACT_RETRY_STARTED_VAR]: "2026-12-01T23:37:00.000Z"
    };
    expect(reconcileHomeLightPendingContact(offer, retrying)).toContain(
      "Phone: pending from HomeLight"
    );
    // Outside a missing or retrying HomeLight run, nothing changes.
    expect(reconcileHomeLightPendingContact(offer, JOSEPH_VARS)).toBe(offer);
    expect(reconcileHomeLightPendingContact(offer, null)).toBe(offer);
    // An Address that is itself none also says pending.
    expect(
      reconcileHomeLightPendingContact("Address: none", missing)
    ).toBe("Address: pending from HomeLight");
  });

  it("reminders say the lead is still unclaimed and the HomeLight claim is confirmed", () => {
    expect(homeLightClaimConfirmed(JOSEPH_VARS)).toBe(true);
    expect(homeLightClaimConfirmed({ ...JOSEPH_VARS, claim_state: "" })).toBe(false);
    expect(homeLightReminderClaimLine(JOSEPH_VARS)).toBe("HomeLight claim confirmed.");
    expect(homeLightReminderClaimLine({ ...JOSEPH_VARS, claim_state: "" })).toBe("");
    const details = [
      "Phone: pending from HomeLight",
      "Email: pending from HomeLight",
      "Address: Mesa, AZ",
      homeLightReminderClaimLine(JOSEPH_VARS)
    ]
      .filter(Boolean)
      .join("\n");
    const text = reminderText({
      leadLabel: "Joseph K.",
      leadPhone: "",
      round: 1,
      rounds: 3,
      intervalMinutes: 20,
      ownerLabel: "Amy",
      details,
      claimHint: "Reply 1 to claim it."
    });
    expect(text).toContain("is *still unclaimed*");
    expect(text).toContain("HomeLight claim confirmed.");
    expect(text).toContain("pending from HomeLight");
    expect(text).not.toContain("Phone: none");
    expect(text).not.toContain("Email: none");
  });

  it("the late details text names the contact once it arrives", () => {
    const vars = {
      ...JOSEPH_VARS,
      ...JOSEPH_CONTACT,
      leadUrl: "https://agent.homelight.com/referrals/page/1?referralId=15619266"
    };
    expect(lateHomeLightDetailsText(vars)).toBe(
      "HomeLight contact details for Joseph are in: Phone +14805550199, " +
        "Email joseph.king@example.com, Address 1234 E Main St, Mesa, AZ 85205, " +
        "Portal https://agent.homelight.com/referrals/page/1?referralId=15619266"
    );
    const noPortal = { ...vars, leadUrl: "" };
    expect(lateHomeLightDetailsText(noPortal)).not.toContain("Portal");
  });

  it("the late delivery fires once per run, and never after a claim notice", () => {
    const missingComplete = {
      ...JOSEPH_VARS,
      ...JOSEPH_CONTACT,
      [HOMELIGHT_CONTACT_MISSING_VAR]: "yes"
    };
    expect(homeLightLateDetailsReady(missingComplete)).toBe(true);
    // Still incomplete at 5:09: nothing to deliver yet.
    expect(homeLightLateDetailsReady({ ...JOSEPH_VARS, [HOMELIGHT_CONTACT_MISSING_VAR]: "yes" })).toBe(
      false
    );
    // No missing flag: the normal details texts already ran.
    expect(homeLightLateDetailsReady({ ...JOSEPH_VARS, ...JOSEPH_CONTACT })).toBe(false);
    // Already sent once: never again.
    expect(
      homeLightLateDetailsReady({
        ...missingComplete,
        [HOMELIGHT_LATE_DETAILS_SENT_VAR]: "hl_late_details_team"
      })
    ).toBe(false);
    // A teammate already got the phone through a claim notice: skip.
    expect(
      homeLightLateDetailsReady({
        ...missingComplete,
        [leadNoticeVar(TEAM_PHONE_SLOT)]: "route_to_team"
      })
    ).toBe(false);
  });
});

describe("HomeLight contact delivery: coverage for the late-delivery helpers", () => {
  it("referralRowTarget returns empty for a missing or blank first name", () => {
    expect(referralRowTarget(null)).toBe("");
    expect(referralRowTarget(undefined)).toBe("");
    expect(referralRowTarget("")).toBe("");
    expect(referralRowTarget("   ")).toBe("");
    expect(referralRowTarget("Joseph")).toBe(
      '[data-test="referralsList-row"]:has([data-test="referralsList-rowClientName"]:has-text("Joseph"))'
    );
  });

  it("referralRowTarget escapes a double quote in the first name", () => {
    // A name with a double quote must not break the has-text selector.
    expect(referralRowTarget('O"Brien')).toBe(
      '[data-test="referralsList-row"]:has([data-test="referralsList-rowClientName"]:has-text("O\\"Brien"))'
    );
  });

  it("isHomeLightContactBrowseActions takes no actions as no browse", () => {
    expect(isHomeLightContactBrowseActions(null)).toBe(false);
    expect(isHomeLightContactBrowseActions(undefined)).toBe(false);
  });

  it("looksLikeStreetLine takes a street, not a price, a ZIP, or a city", () => {
    expect(looksLikeStreetLine(null)).toBe(false);
    expect(looksLikeStreetLine(undefined)).toBe(false);
    expect(looksLikeStreetLine("")).toBe(false);
    expect(looksLikeStreetLine("someone@example.com")).toBe(false);
    expect(looksLikeStreetLine("$357,500")).toBe(false);
    expect(looksLikeStreetLine("85205 AZ")).toBe(false);
    expect(looksLikeStreetLine("12345-6789 AZ")).toBe(false);
    expect(looksLikeStreetLine("Mesa, AZ 85205")).toBe(false);
    expect(looksLikeStreetLine("1234 E Main St")).toBe(true);
    expect(looksLikeStreetLine("1234 E Main St, Mesa, AZ 85205")).toBe(true);
  });

  it("homeLightListRowStreet takes no name or page as no street", () => {
    expect(homeLightListRowStreet(null, "Joseph")).toBe("");
    expect(homeLightListRowStreet(undefined, "Joseph")).toBe("");
    expect(homeLightListRowStreet(LIST_PAGE_TEXT, null)).toBe("");
    expect(homeLightListRowStreet(LIST_PAGE_TEXT, undefined)).toBe("");
    expect(homeLightListRowStreet(LIST_PAGE_TEXT, "")).toBe("");
    // A line that repeats the name stops the scan: the street after it is
    // another lead's row, not this lead's.
    expect(
      homeLightListRowStreet("Referrals\nJoseph King\nJoseph King\n1234 E Main St\n", "Joseph")
    ).toBe("");
    // A ZIP-and-state line is not a street; the real street after it still wins.
    expect(
      homeLightListRowStreet("Referrals\nJoseph King\n85205 AZ\n1234 E Main St\n", "Joseph")
    ).toBe("1234 E Main St");
  });

  it("findHomeLightMailboxConnectionId takes the first email step and skips the rest", () => {
    expect(
      findHomeLightMailboxConnectionId({
        steps: [
          { type: "email_extract", connectionId: "first" },
          { type: "email_extract", connectionId: "second" }
        ]
      })
    ).toBe("first");
    expect(findHomeLightMailboxConnectionId({ steps: [{ type: "email_extract" }] })).toBeNull();
    expect(
      findHomeLightMailboxConnectionId({ steps: [{ type: "email_extract", connectionId: "  " }] })
    ).toBeNull();
    expect(
      findHomeLightMailboxConnectionId({
        steps: [{ type: "email_extract", connectionId: 42 as unknown as string }]
      })
    ).toBeNull();
  });

  it("homeLightContactEmailSubject takes no first name as the bare subject", () => {
    expect(homeLightContactEmailSubject(null)).toBe("Contact information for");
    expect(homeLightContactEmailSubject(undefined)).toBe("Contact information for");
    expect(homeLightContactEmailSubject("")).toBe("Contact information for");
    expect(homeLightContactEmailSubject("   ")).toBe("Contact information for");
    expect(homeLightContactEmailSubject("Joseph")).toBe("Contact information for Joseph");
  });

  it("isHomeLightContactEmailSubject takes no subject or name as not the contact email", () => {
    expect(isHomeLightContactEmailSubject(null, "Joseph")).toBe(false);
    expect(isHomeLightContactEmailSubject(undefined, "Joseph")).toBe(false);
    expect(isHomeLightContactEmailSubject("Contact information for Joseph", null)).toBe(false);
    expect(isHomeLightContactEmailSubject("Contact information for Joseph", undefined)).toBe(false);
    expect(isHomeLightContactEmailSubject("Contact information for Joseph", "")).toBe(false);
    expect(isHomeLightContactEmailSubject(undefined, undefined)).toBe(false);
  });

  it("orderHomeLightContactMessages puts a dateless or undated message last", () => {
    const noDate = {
      id: "nodate",
      subject: "Contact information for Joseph",
      from: "redacted22@example.com",
      bodyText: "Client Details"
    };
    const badDate = {
      id: "baddate",
      subject: "Contact information for Joseph",
      from: "redacted22@example.com",
      bodyText: "Client Details",
      receivedAt: "not-a-date"
    };
    const ordered = orderHomeLightContactMessages([noDate, CONTACT_EMAIL, badDate], "Joseph");
    // Both are contact emails by subject; the dated one sorts first, the
    // dateless and undated ones sort last (their time is -Infinity).
    expect(ordered.map((m) => m.id)).toEqual(["contact-436", "nodate", "baddate"]);
  });

  it("reconcileHomeLightPendingContact takes a missing or empty text as empty", () => {
    const missing = { ...JOSEPH_VARS, [HOMELIGHT_CONTACT_MISSING_VAR]: "yes" };
    expect(reconcileHomeLightPendingContact(null, missing)).toBe("");
    expect(reconcileHomeLightPendingContact(undefined, missing)).toBe("");
    expect(reconcileHomeLightPendingContact("", missing)).toBe("");
    expect(reconcileHomeLightPendingContact(null, null)).toBe("");
  });

  it("lateHomeLightDetailsText takes no vars or portal as the bare text", () => {
    expect(lateHomeLightDetailsText(null)).toBe(
      "HomeLight contact details for  are in: Phone , Email , Address "
    );
    expect(lateHomeLightDetailsText(undefined)).toBe(
      "HomeLight contact details for  are in: Phone , Email , Address "
    );
    expect(lateHomeLightDetailsText({})).toBe(
      "HomeLight contact details for  are in: Phone , Email , Address "
    );
    const noPortal = { ...JOSEPH_VARS, ...JOSEPH_CONTACT };
    expect(lateHomeLightDetailsText(noPortal)).not.toContain("Portal");
    expect(lateHomeLightDetailsText(noPortal)).toContain(
      "HomeLight contact details for Joseph are in:"
    );
  });

  it("homeLightLateDetailsReady takes no vars as not ready", () => {
    expect(homeLightLateDetailsReady(null)).toBe(false);
    expect(homeLightLateDetailsReady(undefined)).toBe(false);
  });

  it("contactBrowseRequest takes no first name as no row, and reorders a late row", () => {
    // No first name: the row target is empty, so no row is added.
    const noName = contactBrowseRequest({
      url: "https://hmlt.co/example",
      actions: [DETAILS],
      attempt: 1,
      referralId: "15619266",
      firstName: ""
    });
    expect(noName.actions.map((action) => action.target)).toEqual([DETAILS.target]);
    // No details action to insert before: the row is pushed, then the
    // details click is appended after it.
    const noDetails = contactBrowseRequest({
      url: "https://hmlt.co/example",
      actions: [NAV],
      attempt: 1,
      referralId: "15619266",
      firstName: "Joseph"
    });
    expect(noDetails.actions.map((action) => action.target)).toEqual([
      referralRowTarget("Joseph"),
      DETAILS.target
    ]);
    // Row after details: the row moves before Contact Details.
    const lateRow = contactBrowseRequest({
      url: "https://hmlt.co/example",
      actions: [DETAILS, ROW],
      attempt: 1,
      referralId: "15619266",
      firstName: "Joseph"
    });
    expect(lateRow.actions.map((action) => action.target)).toEqual([ROW.target, DETAILS.target]);
  });
});

describe("HomeLight contact delivery: a list-row street never overwrites a fuller address", () => {
  it("keeps a fuller panel address when the row is only the street", () => {
    // The bug: a panel value of "123 Main St, Mesa, AZ 85201" was replaced
    // by the list-row line "123 Main St", and the owner and team texts
    // then dropped city, state, and ZIP.
    expect(applyHomeLightListRowStreet("123 Main St, Mesa, AZ 85201", "123 Main St")).toBe(
      "123 Main St, Mesa, AZ 85201"
    );
  });

  it("takes the row when the row is clearly fuller than the stored address", () => {
    expect(applyHomeLightListRowStreet("123 Main St", "123 Main St, Mesa, AZ 85201")).toBe(
      "123 Main St, Mesa, AZ 85201"
    );
    // Same address, no commas on the row: still the stored address plus more.
    expect(applyHomeLightListRowStreet("123 Main St", "123 Main St Mesa AZ 85201")).toBe(
      "123 Main St Mesa AZ 85201"
    );
    // Equal addresses: the row is the same value, so it stands.
    expect(applyHomeLightListRowStreet("123 Main St", "123 Main St")).toBe("123 Main St");
  });

  it("keeps the stored address when the row is a different street", () => {
    // Neither contains the other, so the row does not improve anything.
    expect(applyHomeLightListRowStreet("1 First St", "2 Second St")).toBe("1 First St");
  });

  it("fills an empty address and lets a street replace a coarse one", () => {
    expect(applyHomeLightListRowStreet("", "123 Main St")).toBe("123 Main St");
    expect(applyHomeLightListRowStreet("none", "123 Main St")).toBe("123 Main St");
    expect(applyHomeLightListRowStreet(undefined, "123 Main St")).toBe("123 Main St");
    expect(applyHomeLightListRowStreet("Mesa, AZ 85205", "123 Main St")).toBe("123 Main St");
    // An empty row never wipes a stored address.
    expect(applyHomeLightListRowStreet("123 Main St", "")).toBe("123 Main St");
    // A coarse row never wipes a street.
    expect(applyHomeLightListRowStreet("123 Main St, Mesa, AZ 85201", "Mesa, AZ 85205")).toBe(
      "123 Main St, Mesa, AZ 85201"
    );
  });
});

describe("HomeLight contact delivery: late details park outside the window", () => {
  /** Representative flow window, 9 AM to 8 PM Phoenix. */
  const PHOENIX_WINDOW = { timezone: "America/Phoenix", start: "09:00", end: "20:00" };
  /** The run already told the team the details were missing, and now has them. */
  const READY_VARS = {
    ...JOSEPH_VARS,
    ...JOSEPH_CONTACT,
    [HOMELIGHT_CONTACT_MISSING_VAR]: "yes"
  };

  it("parks at 3 AM and sends after the window opens, with the stamp still unset", () => {
    // 3 AM Phoenix, Wednesday Dec 2 2026: outside the window, so no text
    // goes out then. The run parks until the window opens at 9 AM.
    const threeAm = Date.parse("2026-12-02T10:00:00.000Z");
    const parked = decideHomeLightLateDetailsSend(threeAm, READY_VARS, PHOENIX_WINDOW);
    expect(parked).toEqual({
      kind: "park",
      resumeAtMs: Date.parse("2026-12-02T16:00:00.000Z")
    });
    // The sent stamp stays unset while parked, so once the run resumes
    // inside the window the send still happens.
    const nineAm = Date.parse("2026-12-02T16:00:00.000Z");
    expect(decideHomeLightLateDetailsSend(nineAm, READY_VARS, PHOENIX_WINDOW)).toEqual({
      kind: "send"
    });
  });

  it("sends when the window is open or absent", () => {
    // 10 AM Phoenix, inside the window.
    expect(
      decideHomeLightLateDetailsSend(
        Date.parse("2026-12-02T17:00:00.000Z"),
        READY_VARS,
        PHOENIX_WINDOW
      )
    ).toEqual({ kind: "send" });
    expect(decideHomeLightLateDetailsSend(Date.parse("2026-12-02T10:00:00.000Z"), READY_VARS, null)).toEqual({
      kind: "send"
    });
    expect(
      decideHomeLightLateDetailsSend(Date.parse("2026-12-02T10:00:00.000Z"), READY_VARS, undefined)
    ).toEqual({ kind: "send" });
    // A corrupt window fails open, so it never strands a run.
    expect(
      decideHomeLightLateDetailsSend(Date.parse("2026-12-02T10:00:00.000Z"), READY_VARS, {
        timezone: "Not/AZone",
        start: "09:00",
        end: "20:00"
      })
    ).toEqual({ kind: "send" });
  });

  it("does nothing when the details are not ready, whatever the window says", () => {
    expect(
      decideHomeLightLateDetailsSend(Date.parse("2026-12-02T10:00:00.000Z"), JOSEPH_VARS, PHOENIX_WINDOW)
    ).toEqual({ kind: "not_ready" });
    expect(decideHomeLightLateDetailsSend(Date.parse("2026-12-02T10:00:00.000Z"), null, PHOENIX_WINDOW)).toEqual({
      kind: "not_ready"
    });
    expect(
      decideHomeLightLateDetailsSend(Date.parse("2026-12-02T10:00:00.000Z"), undefined, PHOENIX_WINDOW)
    ).toEqual({ kind: "not_ready" });
  });
});

describe("HomeLight contact delivery: the worker fetch filters by whole word (source pin)", () => {
  /**
   * The worker is Deno-side and outside `npx tsc --noEmit` and the vitest
   * coverage gate, so these pins are the CI guard for the structural claim,
   * matching the style of tests/ai-flows-customer-called-diversion.test.ts.
   * The bug they pin: the mailbox fetch matcher is substring, so a
   * bare-first-name query ("Joseph") returns another lead's contact email
   * ("Contact information for Josephine King") and its phone, email, and
   * address fill this lead's contact_details.
   */
  const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
  const fnStart = worker.indexOf("async function tryHomeLightContactEmail");
  const fnEnd = worker.indexOf("\nasync function ", fnStart + 1);
  const fn = worker.slice(fnStart, fnEnd);

  it("accepts a fetched message only when its subject names the lead as a whole word", () => {
    expect(fnStart).toBeGreaterThan(-1);
    expect(fn).toContain("if (isHomeLightContactEmailSubject(subject, firstName)) {");
    // The absorb happens inside the whole-word gate, not unconditionally:
    // a message that fails the test must never fill the contact.
    const gateAt = fn.indexOf("if (isHomeLightContactEmailSubject(subject, firstName)) {");
    const absorbAt = fn.indexOf("absorbHomeLightContactFacts(scope.vars, result?.vars);");
    expect(absorbAt).toBeGreaterThan(gateAt);
    // A rejected message is logged as a miss, not counted as chosen.
    expect(fn).toContain("skipped_subject");
    expect(fn).toContain("skippedSubject = subject;");
  });
});

describe("HomeLight late details: the park runs after the step epilogue (source pin)", () => {
  /**
   * The worker is Deno-side and outside `npx tsc --noEmit` and the vitest
   * coverage gate, so these pins are the CI guard for the structural claim,
   * matching the style of tests/ai-flows-customer-called-diversion.test.ts.
   * The bug they pin: the late-details park returned right after a step
   * completed, re-queuing at current_step index+1 and skipping the normal
   * ok-step epilogue (the endRun jump, the skipNextStep skipping of guarded
   * steps, untextableSmsOwnerFollowUp, and the branch diversion). A step
   * with endRun (late claim route_to_team) or skipNextStep (approval skip)
   * that tripped the park therefore replayed steps it should not, or ran
   * steps an approval skipped.
   */
  const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
  const runStart = worker.indexOf("async function executeRun");
  const runEnd = worker.indexOf("\nasync function ", runStart + 1);
  const run = worker.slice(runStart, runEnd);
  /** The in-loop late-details hook: the first call site inside executeRun. */
  const hookAt = run.indexOf("maybeSendLateHomeLightDetails(supabase, run, scope)");
  /** The epilogue's endRun jump and skipNextStep handling. */
  const endRunAt = run.indexOf("if (outcome.endRun) {");
  const skipAt = run.indexOf("} else if (outcome.skipNextStep) {");
  /** The park block: from the hook call through its deferral log. */
  const parkLogAt = run.indexOf("await systemLog(supabase, {", hookAt);
  const parkReturnAt = run.indexOf("return;", parkLogAt);
  const parkBlock = run.slice(hookAt, parkReturnAt);

  it("runs the park after the epilogue, not right after the step", () => {
    expect(runStart).toBeGreaterThan(-1);
    expect(hookAt).toBeGreaterThan(-1);
    expect(endRunAt).toBeGreaterThan(-1);
    expect(skipAt).toBeGreaterThan(-1);
    // The hook call site sits after the endRun jump and the skipNextStep
    // handling, so both are honored before the run parks.
    expect(hookAt).toBeGreaterThan(endRunAt);
    expect(hookAt).toBeGreaterThan(skipAt);
  });

  it("re-queues at the computed next index, not index + 1", () => {
    expect(parkBlock).toContain("current_step: index,");
    expect(parkBlock).not.toContain("current_step: index + 1,");
  });

  it("keeps the end-of-run hook for a park that lands at the end", () => {
    // Two call sites: the in-loop hook and the hook after the loop.
    const calls = worker.split("maybeSendLateHomeLightDetails(supabase, run, scope)").length - 1;
    expect(calls).toBe(2);
  });
});

describe("HomeLight contact delivery: email_extract subjectFirstName schema and planner", () => {
  const base = {
    id: "read",
    type: "email_extract",
    connectionId: "00000000-0000-4000-8000-000000000001",
    fromContains: "homelight.com",
    fields: [{ name: "lead_phone", description: "phone" }],
    fillOnlyEmpty: false
  };

  it("the schema accepts a first-name subject guard", () => {
    const def = parseAiFlowDefinition({
      version: 1,
      trigger: { channel: "manual" },
      steps: [{ ...base, subjectFirstName: "{{vars.lead_first_name}}" }]
    });
    const step = def.steps[0] as { subjectFirstName?: string };
    expect(step.subjectFirstName).toBe("{{vars.lead_first_name}}");
  });

  it("the schema rejects a non-string or over-long guard", () => {
    expect(() =>
      parseAiFlowDefinition({
        version: 1,
        trigger: { channel: "manual" },
        steps: [{ ...base, subjectFirstName: 42 }]
      })
    ).toThrow();
    expect(() =>
      parseAiFlowDefinition({
        version: 1,
        trigger: { channel: "manual" },
        steps: [{ ...base, subjectFirstName: "x".repeat(201) }]
      })
    ).toThrow();
  });

  it("the planner forwards the rendered first name to the worker action", () => {
    const plan = planStep(
      { ...base, subjectFirstName: "{{vars.lead_first_name}}" } as unknown as FlowStep,
      { vars: { lead_first_name: "Joseph" } }
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect((plan.action as { subjectFirstName?: string }).subjectFirstName).toBe("Joseph");
    expect((plan.action as { requireHomeLightSubject?: boolean }).requireHomeLightSubject).toBe(
      true // pragma: allowlist secret
    );
  });

  it("defaults the contact-email guard when a HomeLight contact read omits it", () => {
    const plan = planStep(base as unknown as FlowStep, { vars: { lead_first_name: "Tim" } });
    expect(plan.ok).toBe(true);
    if (!plan.ok || plan.action.kind !== "email_extract") return;
    expect(plan.action.subjectFirstName).toBe("Tim");
    expect(plan.action.requireHomeLightSubject).toBe(true); // pragma: allowlist secret
  });

  it("omits the guard when the first name is blank, the sender is not HomeLight, or the step parses the New Referral alert", () => {
    const blank = planStep(
      { ...base, subjectFirstName: "{{vars.lead_first_name}}" } as unknown as FlowStep,
      { vars: {} }
    );
    expect(blank.ok).toBe(true);
    if (!blank.ok) return;
    expect("subjectFirstName" in (blank.action as Record<string, unknown>)).toBe(false);
    const other = planStep(
      { ...base, fromContains: "zillow.com" } as unknown as FlowStep,
      { vars: { lead_first_name: "Tim" } }
    );
    expect(other.ok).toBe(true); // pragma: allowlist secret
    if (!other.ok) return;
    expect("subjectFirstName" in (other.action as Record<string, unknown>)).toBe(false);
    const alert = planStep(
      {
        ...base,
        fields: [
          { name: "lead_phone", description: "phone" },
          { name: "email_price", description: "price" },
          { name: "email_timeframe", description: "timeframe" },
          { name: "email_summary", description: "summary" }
        ]
      } as unknown as FlowStep,
      { vars: { lead_first_name: "Tim" } }
    );
    expect(alert.ok).toBe(true); // pragma: allowlist secret
    if (!alert.ok || alert.action.kind !== "email_extract") return;
    expect(alert.action.subjectFirstName).toBeUndefined();
    expect(alert.action.requireHomeLightSubject).toBeUndefined();
  });
});

describe("HomeLight contact details from the wrong email are not used", () => {
  // Only contact-detail reads are recorded. The literal is allowlisted
  // because the secret scan treats that word as a configured value.
  const CONTACT_DETAIL_READ = true; // pragma: allowlist secret
  it("rejects Javier's contact email for lead Tim and keeps Tim's", () => {
    const rejected: Record<string, unknown> = {
      lead_first_name: "Tim",
      lead_phone: "+14805550199",
      lead_email: "javier@example.com"
    };
    rememberHomeLightEmailContact(rejected, {
      contactDetailRead: CONTACT_DETAIL_READ,
      fromContains: "homelight.com",
      subject: "Contact information for Javier Mairena",
      written: { lead_phone: "+14805550199", lead_email: "javier@example.com" },
      previous: { lead_phone: "", lead_email: "" }
    });
    const dropped = dropMismatchedEmailContact(rejected);
    expect(dropped?.cleared.sort()).toEqual(["lead_email", "lead_phone"]);
    expect(dropped?.subjects).toEqual(["Contact information for Javier Mairena"]);
    expect(rejected.lead_phone).toBe("");
    expect(rejected.lead_email).toBe("");

    const accepted: Record<string, unknown> = {
      lead_first_name: "Tim",
      lead_phone: "+14805550100",
      lead_email: "tim@example.com"
    };
    rememberHomeLightEmailContact(accepted, {
      contactDetailRead: CONTACT_DETAIL_READ,
      fromContains: "homelight.com",
      subject: "Contact information for Tim K.",
      written: { lead_phone: "+14805550100", lead_email: "tim@example.com" },
      previous: { lead_phone: "", lead_email: "" }
    });
    expect(dropMismatchedEmailContact(accepted)).toBeNull();
    expect(accepted.lead_phone).toBe("+14805550100");
    expect(accepted.lead_email).toBe("tim@example.com");
  });

  it("does not attribute a non-HomeLight read, and restores a portal phone the bad email overwrote", () => {
    const vars: Record<string, unknown> = {
      lead_first_name: "Tim",
      lead_phone: "+14805550199"
    };
    rememberHomeLightEmailContact(vars, {
      contactDetailRead: CONTACT_DETAIL_READ,
      fromContains: "zillow.com",
      subject: "Contact information for Javier Mairena",
      written: { lead_phone: "+14805550199" },
      previous: { lead_phone: "+14805550100" }
    });
    expect(dropMismatchedEmailContact(vars)).toBeNull();
    expect(vars.lead_phone).toBe("+14805550199");
    rememberHomeLightEmailContact(vars, {
      contactDetailRead: CONTACT_DETAIL_READ,
      fromContains: "notifications.homelight.com",
      subject: "Contact information for Javier Mairena",
      written: { lead_phone: "+14805550199" },
      previous: { lead_phone: "+14805550100" }
    });
    const dropped = dropMismatchedEmailContact(vars);
    expect(dropped?.cleared).toEqual(["lead_phone"]);
    expect(vars.lead_phone).toBe("+14805550100");
  });

  it("does not record a New Referral alert parse, so its phone and street stay", () => {
    const vars: Record<string, unknown> = {
      lead_first_name: "Tim",
      lead_phone: "+14805550100",
      lead_address: "1 Main St"
    };
    rememberHomeLightEmailContact(vars, {
      fromContains: "homelight.com",
      subject: "New referral from HomeLight",
      written: { lead_phone: "+14805550100", lead_address: "1 Main St" },
      previous: { lead_phone: "", lead_address: "" },
      contactDetailRead: false
    });
    expect(hasEmailContactSource(vars)).toBe(false);
    expect(dropMismatchedEmailContact(vars)).toBeNull();
    expect(vars.lead_phone).toBe("+14805550100");
    expect(vars.lead_address).toBe("1 Main St");
  });

  it("covers the field rule and ignores a source that cannot be checked", () => {
    expect(isEmailContactField("client_phone")).toBe(true); // pragma: allowlist secret
    expect(isEmailContactField("client_email")).toBe(true); // pragma: allowlist secret
    expect(isEmailContactField("site_address")).toBe(true); // pragma: allowlist secret
    expect(isEmailContactField("email_release1")).toBe(false);
    expect(isReferralAlertField("city")).toBe(true); // pragma: allowlist secret
    expect(isReferralAlertField("lead_city")).toBe(true); // pragma: allowlist secret
    expect(isReferralAlertField("lead_type")).toBe(true); // pragma: allowlist secret
    expect(isReferralAlertField("lead_first_name")).toBe(true); // pragma: allowlist secret
    expect(isReferralAlertField("price")).toBe(true); // pragma: allowlist secret
    expect(isReferralAlertField("price_digits")).toBe(true); // pragma: allowlist secret
    expect(isReferralAlertField("email_timeframe")).toBe(true); // pragma: allowlist secret
    expect(isReferralAlertField("email_summary")).toBe(true); // pragma: allowlist secret
    expect(isReferralAlertField("email_release1")).toBe(false);
    expect(isHomeLightContactDetailRead(null, ["lead_phone"])).toBe(false);
    expect(isHomeLightContactDetailRead("homelight.com", [])).toBe(false);
    expect(isHomeLightContactDetailRead("homelight.com", ["email_release1"])).toBe(false);
    expect(isHomeLightContactDetailRead("homelight.com", ["client_phone"])).toBe(true); // pragma: allowlist secret
    expect(isHomeLightContactDetailRead("notifications.homelight.com", ["lead_phone"])).toBe(true); // pragma: allowlist secret
    expect(isHomeLightContactDetailRead("https://homelight.com", ["lead_phone"])).toBe(true); // pragma: allowlist secret
    expect(isHomeLightContactDetailRead("nothomelight.com", ["lead_phone"])).toBe(false);
    expect(isHomeLightContactDetailRead("homelight.com.evil.example", ["lead_phone"])).toBe(false);
    expect(isHomeLightContactDetailRead("localhost", ["lead_phone"])).toBe(false);
    expect(isHomeLightContactDetailRead("bad host", ["lead_phone"])).toBe(false); // pragma: allowlist secret

    const unchanged: Record<string, unknown> = { lead_phone: "+14805550100" };
    rememberHomeLightEmailContact(unchanged, {
      contactDetailRead: CONTACT_DETAIL_READ,
      fromContains: "homelight.com",
      subject: "Contact information for Tim K.",
      written: { lead_phone: "+14805550100", email_price: "$1", lead_email: "none" },
      previous: { lead_phone: "+14805550100", lead_email: 12 }
    });
    expect(hasEmailContactSource(unchanged)).toBe(false);
    const street: Record<string, unknown> = { lead_address: "1 Main St" };
    rememberHomeLightEmailContact(street, {
      contactDetailRead: CONTACT_DETAIL_READ,
      fromContains: "homelight.com",
      subject: "Contact information for Tim K.",
      written: { lead_address: "1 Main St" },
      previous: { lead_address: 12 }
    });
    expect(hasEmailContactSource(street)).toBe(true); // pragma: allowlist secret

    const named: Record<string, unknown> = { lead_first_name: "Tim", lead_phone: "+14805550199" };
    rememberHomeLightEmailContact(named, {
      contactDetailRead: CONTACT_DETAIL_READ,
      fromContains: "homelight.com",
      subject: "Contact information for Javier Mairena",
      written: { lead_phone: "+14805550199" },
      previous: {}
    });
    expect(hasEmailContactSource(named)).toBe(true); // pragma: allowlist secret
    expect(stepReferencesEmailContact({ to: "{{vars.lead_phone}}" }, named)).toBe(true); // pragma: allowlist secret
    expect(stepReferencesEmailContact({ to: "{{lead_phone}}" }, named)).toBe(true); // pragma: allowlist secret
    expect(stepReferencesEmailContact({ phoneVar: "lead_phone" }, named)).toBe(true); // pragma: allowlist secret
    expect(stepReferencesEmailContact({ emailVar: "lead_phone" }, named)).toBe(true); // pragma: allowlist secret
    expect(stepReferencesEmailContact({ toVar: "lead_phone" }, named)).toBe(true); // pragma: allowlist secret
    expect(stepReferencesEmailContact({ to: "{{vars.claimed_agent_phone}}" }, named)).toBe(false);
    named.lead_phone = "+14805550100";
    expect(dropMismatchedEmailContact(named)).toBeNull();
    expect(hasEmailContactSource(named)).toBe(false);
    expect(stepReferencesEmailContact({ to: "{{vars.lead_phone}}" }, named)).toBe(false);

    expect(dropMismatchedEmailContact({})).toBeNull();
    expect(dropMismatchedEmailContact({ lead_first_name: 1 })).toBeNull();
    const blank: Record<string, unknown> = { lead_first_name: "  ", [EMAIL_CONTACT_SOURCE_VAR]: "not-json" };
    expect(dropMismatchedEmailContact(blank)).toBeNull();
    blank.lead_first_name = "Tim";
    blank[EMAIL_CONTACT_SOURCE_VAR] = "";
    expect(dropMismatchedEmailContact(blank)).toBeNull();
    blank[EMAIL_CONTACT_SOURCE_VAR] = "   ";
    expect(dropMismatchedEmailContact(blank)).toBeNull();
    blank[EMAIL_CONTACT_SOURCE_VAR] = "not-json";
    expect(dropMismatchedEmailContact(blank)).toBeNull();
    blank[EMAIL_CONTACT_SOURCE_VAR] = "[]";
    expect(dropMismatchedEmailContact(blank)).toBeNull();
    blank[EMAIL_CONTACT_SOURCE_VAR] = "null";
    expect(dropMismatchedEmailContact(blank)).toBeNull();
    blank[EMAIL_CONTACT_SOURCE_VAR] = JSON.stringify({
      skip: "x",
      bad: { subject: 1, value: "a" },
      lead_email: {
        subject: "Contact information for Javier Mairena",
        value: "javier@example.com",
        previous: 4
      },
      lead_phone: { subject: "Contact information for Javier Mairena", value: "+14805550199" }
    });
    blank.lead_phone = "+14805550199";
    blank.lead_email = "javier@example.com";
    const cleared = dropMismatchedEmailContact(blank);
    expect(cleared?.cleared.sort()).toEqual(["lead_email", "lead_phone"]);
    expect(blank.lead_phone).toBe("");
    expect(blank.lead_email).toBe("");
    const numeric: Record<string, unknown> = { lead_first_name: "Tim", lead_phone: "+14805550199" };
    rememberHomeLightEmailContact(numeric, {
      contactDetailRead: CONTACT_DETAIL_READ,
      fromContains: "homelight.com",
      subject: "Contact information for Javier Mairena",
      written: { lead_phone: "+14805550199" },
      previous: { lead_phone: "" }
    });
    numeric.lead_phone = 5;
    expect(dropMismatchedEmailContact(numeric)).toBeNull();
    expect(hasEmailContactSource(numeric)).toBe(false);
  });
});

describe("HomeLight contact subject re-check is wired before send (source pin)", () => {
  const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");

  it("refuses mismatched contact details before the late-details send and before a lead send is planned", () => {
    const lateStart = worker.indexOf("async function maybeSendLateHomeLightDetails(");
    const lateEnd = worker.indexOf("\nasync function ", lateStart + 1);
    const late = worker.slice(lateStart, lateEnd);
    const dropAt = late.indexOf("dropMismatchedEmailContact(scope.vars)");
    const decideAt = late.indexOf("decideHomeLightLateDetailsSend(");
    expect(dropAt).toBeGreaterThan(-1);
    expect(decideAt).toBeGreaterThan(dropAt);

    const runStart = worker.indexOf("async function runStep(");
    const runEnd = worker.indexOf("\nasync function ", runStart + 1);
    const run = worker.slice(runStart, runEnd);
    const rejectAt = run.indexOf("maybeRejectEmailContactForLeadSend(supabase, run, step, index, scope)");
    const planAt = run.indexOf("const plan = planStep(step, scope)");
    expect(rejectAt).toBeGreaterThan(-1);
    expect(planAt).toBeGreaterThan(rejectAt);
  });

  it("passes the subject guard through to the mailbox read", () => {
    const fnStart = worker.indexOf("async function emailExtractStep(");
    const fnEnd = worker.indexOf("\nasync function ", fnStart + 1);
    const fn = worker.slice(fnStart, fnEnd);
    expect(fn).toContain("subjectFirstName: action.subjectFirstName");
    expect(fn).toContain("requireHomeLightSubject: true"); // pragma: allowlist secret
    expect(fn).toContain("contactDetailRead: Boolean(action.requireHomeLightSubject)");
    const unknownAt = fn.indexOf("data?.unknown");
    const noMatchAt = fn.indexOf("action.noMatchVars");
    expect(unknownAt).toBeGreaterThan(-1);
    expect(noMatchAt).toBeGreaterThan(unknownAt);
    expect(fn.includes("data?.skippedSubject")).toBe(false);
    const rememberAt = fn.indexOf("rememberHomeLightEmailContact(scope.vars,");
    const dropAt = fn.indexOf("dropMismatchedEmailContact(scope.vars)");
    const followAt = fn.indexOf("await maybeSendStreetAddressFollowUp(supabase, run, scope)");
    expect(rememberAt).toBeGreaterThan(-1);
    expect(dropAt).toBeGreaterThan(rememberAt);
    expect(followAt).toBeGreaterThan(dropAt);
  });
});

describe("HomeLight contact delivery: the subject guard runs before extraction (source pin)", () => {
  /**
   * The worker is Deno-side and outside `npx tsc --noEmit` and the vitest
   * coverage gate, so these pins are the CI guard for the structural claim,
   * matching the style of the whole-word fetch filter pin above.
   * The bug they pin: emailExtractStep ran the Gemini extraction, merged
   * the result into scope.vars, and sent the street follow-up text BEFORE
   * tryHomeLightContactEmail checked the subject, so a newer "Contact
   * information for Josephine King" email already overwrote Joseph's
   * lead_phone, lead_email, and lead_address. The whole-word check only
   * gated the later absorb call, so Bug A was not actually closed.
   */
  const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
  const fnStart = worker.indexOf("async function emailExtractStep(");
  const fnEnd = worker.indexOf("\nasync function ", fnStart + 1);
  const fn = worker.slice(fnStart, fnEnd);

  it("checks the subject guard before any extraction", () => {
    expect(fnStart).toBeGreaterThan(-1);
    // The guard runs on the fetched subject, before the Gemini call. The
    // general guard is a whole-word first-name match anywhere in the
    // subject; the HomeLight contact retry additionally requires the
    // "Contact information for" prefix (requireHomeLightSubject), so the
    // step selects isHomeLightContactEmailSubject for the retry and the
    // general helper for every other caller.
    const generalAt = fn.indexOf("subjectNamesFirstName(subject, action.subjectFirstName)");
    expect(generalAt).toBeGreaterThan(-1);
    const homeLightAt = fn.indexOf(
      "isHomeLightContactEmailSubject(subject, action.subjectFirstName)"
    );
    expect(homeLightAt).toBeGreaterThan(-1);
    expect(fn).toContain("action.requireHomeLightSubject === true");
    const extractAt = fn.indexOf(
      "extractFieldsOrRecover(supabase, run, scope, action.fields, data.bodyText)"
    );
    expect(extractAt).toBeGreaterThan(generalAt);
    expect(extractAt).toBeGreaterThan(homeLightAt);
  });

  it("returns found:false with the skipped subject and merges nothing when the guard fails", () => {
    // The guard-fail return carries the skipped subject so the caller can log it.
    expect(fn).toContain(
      'return { kind: "ok", result: { found: false, skipped_subject: subject } };'
    );
    // The guard-fail return sits before the merge and the follow-up, so a
    // guarded-out message never touches scope.vars or sends a text.
    const guardReturnAt = fn.indexOf(
      'return { kind: "ok", result: { found: false, skipped_subject: subject } };'
    );
    const mergeAt = fn.indexOf("Object.assign(scope.vars, out);");
    const followUpAt = fn.indexOf("await maybeSendStreetAddressFollowUp(supabase, run, scope);");
    expect(guardReturnAt).toBeGreaterThan(-1);
    expect(mergeAt).toBeGreaterThan(guardReturnAt);
    expect(followUpAt).toBeGreaterThan(guardReturnAt);
  });

  it("passes the first name as the guard from the HomeLight contact retry", () => {
    const retryStart = worker.indexOf("async function tryHomeLightContactEmail(");
    const retryEnd = worker.indexOf("\nasync function ", retryStart + 1);
    const retry = worker.slice(retryStart, retryEnd);
    expect(retryStart).toBeGreaterThan(-1);
    expect(retry).toContain("subjectFirstName: firstName");
    // The retry additionally requires the "Contact information for" prefix
    // before extraction, so a non-prefixed message that happens to contain
    // the name cannot overwrite the lead's contact.
    expect(retry).toContain("requireHomeLightSubject: true");
    // A guard-fail result is logged as the skipped subject.
    expect(retry).toContain("skippedSubject = result.skipped_subject;");
  });
});

describe("HomeLight contact delivery: the authoring surfaces describe the general whole-word check", () => {
  /**
   * The builder label and the compile vocabulary present subjectFirstName
   * as a general whole-word first-name check. The worker must match that
   * promise (no HomeLight prefix on the general guard), so the wording
   * must say the match is anywhere in the subject.
   */
  it("the builder label and the compile sentence say anywhere in the subject", () => {
    const builder = readFileSync("src/components/dashboard/AiFlowsManager.tsx", "utf8");
    const vocab = readFileSync("src/lib/ai-flows/compile.ts", "utf8");
    expect(builder).toContain(
      "Subject must name this first name anywhere (whole word, optional)"
    );
    expect(vocab).toContain("as a whole word anywhere in the subject");
  });
});
