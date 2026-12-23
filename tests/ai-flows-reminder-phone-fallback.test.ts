/**
 * Reminder phone fallback (NCPO-134): a calendar event_start reminder
 * whose templated recipient rendered empty/"none" resolves the
 * invitee's number from the matched contact, a same-email duplicate,
 * or a lead record tied by email / website answer, and alerts the
 * owner when no unambiguous number exists. Never by name.
 *
 * Fixtures are fake (555 numbers, example domains) per repo rules;
 * they mirror the shape of the KYP Ads cases in the brief: a matched
 * contact with a real phone, an email-only matched contact with the
 * phone on a same-email duplicate, and email-only matched contacts
 * whose phone sits on a lead record under a different email, tied
 * only by the website answer.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { planStep } from "../supabase/functions/_shared/ai_flows/steps";
import { simulateTestAction } from "../supabase/functions/_shared/ai_flows/test_mode";
import type { FlowStep } from "../supabase/functions/_shared/ai_flows/types";
import {
  dialablePhonesFromContact,
  eventTitleFromWindowText,
  formatReminderEventTime,
  inviteeNameFromWindowText,
  normalizeWebsiteHost,
  reminderNoPhoneOwnerMessage,
  resolveReminderPhoneFallback,
  websiteHostsFromWindowText,
  type ReminderPhoneFallbackInput
} from "../supabase/functions/_shared/ai_flows/reminder_phone_fallback";

const MATCHED_PHONE = "+16475550147";
const DUPLICATE_PHONE = "+13105550190";
const LEAD_PHONE = "+17805550140";
const OTHER_PHONE = "+16025550177";

function input(over: Partial<ReminderPhoneFallbackInput> = {}): ReminderPhoneFallbackInput {
  return {
    matchedContact: null,
    sameEmailContacts: [],
    leadRows: [],
    inviteeEmail: "invitee@example.com",
    websiteHosts: [],
    ...over
  };
}

describe("resolveReminderPhoneFallback", () => {
  it("tier 1: matched contact with a real phone sends to it", () => {
    expect(
      resolveReminderPhoneFallback(
        input({
          matchedContact: {
            id: "c1",
            customer_e164: MATCHED_PHONE,
            alias_e164s: [OTHER_PHONE],
            email: "invitee@example.com"
          }
        })
      )
    ).toEqual({ kind: "resolved", phone: MATCHED_PHONE, source: "matched_contact" });
  });

  it("tier 1: email-only matched contact falls to its single dialable alias", () => {
    expect(
      resolveReminderPhoneFallback(
        input({
          matchedContact: {
            id: "c1",
            customer_e164: "email:invitee@example.com",
            alias_e164s: [MATCHED_PHONE, "not-a-phone"],
            email: "invitee@example.com"
          }
        })
      )
    ).toEqual({ kind: "resolved", phone: MATCHED_PHONE, source: "matched_contact" });
  });

  it("tier 1: matched contact with no primary key at all uses its alias", () => {
    expect(
      resolveReminderPhoneFallback(
        input({
          matchedContact: { id: "c1", customer_e164: null, alias_e164s: [MATCHED_PHONE] }
        })
      )
    ).toEqual({ kind: "resolved", phone: MATCHED_PHONE, source: "matched_contact" });
  });

  it("tier 1: two dialable aliases and no primary is ambiguous, later tiers do not paper over it", () => {
    expect(
      resolveReminderPhoneFallback(
        input({
          matchedContact: {
            id: "c1",
            customer_e164: "email:invitee@example.com",
            alias_e164s: [MATCHED_PHONE, OTHER_PHONE],
            email: "invitee@example.com"
          },
          leadRows: [{ email: "invitee@example.com", phone_e164: LEAD_PHONE, fields: {} }]
        })
      )
    ).toEqual({ kind: "ambiguous" });
  });

  it("tier 2: email-only matched contact, phone on a same-email duplicate", () => {
    expect(
      resolveReminderPhoneFallback(
        input({
          matchedContact: {
            id: "c1",
            customer_e164: "email:invitee@example.com",
            alias_e164s: [],
            email: "invitee@example.com"
          },
          sameEmailContacts: [
            {
              id: "c1",
              customer_e164: "email:invitee@example.com",
              alias_e164s: [],
              email: "invitee@example.com"
            },
            {
              id: "c2",
              customer_e164: DUPLICATE_PHONE,
              alias_e164s: [],
              email: "Invitee@Example.com"
            }
          ]
        })
      )
    ).toEqual({ kind: "resolved", phone: DUPLICATE_PHONE, source: "same_email_contact" });
  });

  it("tier 2: an email-keyed duplicate row counts, two distinct phones is ambiguous", () => {
    expect(
      resolveReminderPhoneFallback(
        input({
          sameEmailContacts: [
            { id: "c2", customer_e164: DUPLICATE_PHONE, alias_e164s: [], email: "invitee@example.com" },
            {
              id: "c3",
              customer_e164: OTHER_PHONE,
              alias_e164s: [],
              email: "invitee@example.com"
            }
          ]
        })
      )
    ).toEqual({ kind: "ambiguous" });
    // The email: key alone does not carry a phone, so it adds nothing.
    expect(
      resolveReminderPhoneFallback(
        input({
          sameEmailContacts: [
            {
              id: "c2",
              customer_e164: "email:invitee@example.com",
              alias_e164s: [DUPLICATE_PHONE],
              email: null
            }
          ]
        })
      )
    ).toEqual({ kind: "resolved", phone: DUPLICATE_PHONE, source: "same_email_contact" });
  });

  it("tier 2: contacts carrying a different email never count", () => {
    expect(
      resolveReminderPhoneFallback(
        input({
          sameEmailContacts: [
            {
              id: "c2",
              customer_e164: DUPLICATE_PHONE,
              alias_e164s: [],
              email: "someone-else@example.com"
            }
          ]
        })
      )
    ).toEqual({ kind: "not_found" });
  });

  it("tier 3: website answer ties the booking to exactly one lead phone (different emails)", () => {
    const windowText = [
      "title: Free Strategy Call",
      "invitee name: Megan Example",
      "invitee email: meg@example.com",
      'answer "Your Business Website": Megandjohn.example.com'
    ].join("\n");
    expect(
      resolveReminderPhoneFallback(
        input({
          matchedContact: {
            id: "c1",
            customer_e164: "email:meg@example.com",
            alias_e164s: [],
            email: "meg@example.com"
          },
          inviteeEmail: "meg@example.com",
          websiteHosts: websiteHostsFromWindowText(windowText),
          leadRows: [
            {
              email: "megan-personal@example.com",
              phone_e164: LEAD_PHONE,
              fields: { website: "Megandjohn.example.com" }
            },
            {
              email: "unrelated@example.com",
              phone_e164: OTHER_PHONE,
              fields: { website: "other.example.com" }
            }
          ]
        })
      )
    ).toEqual({
      kind: "resolved",
      phone: LEAD_PHONE,
      source: "lead_record",
      leadEmails: ["megan-personal@example.com"]
    });
  });

  it("tier 3: www/scheme/path variants of the website answer still tie", () => {
    expect(
      resolveReminderPhoneFallback(
        input({
          inviteeEmail: "admin@glam.example.com",
          websiteHosts: websiteHostsFromWindowText(
            'answer "Your Business Website": Www.glam.example.com'
          ),
          leadRows: [
            {
              email: "personal@example.com",
              phone_e164: LEAD_PHONE,
              fields: { website: "https://www.glam.example.com/book?x=1" }
            }
          ]
        })
      )
    ).toEqual({
      kind: "resolved",
      phone: LEAD_PHONE,
      source: "lead_record",
      leadEmails: ["personal@example.com"]
    });
  });

  it("tier 3: lead row tied by invitee email alone", () => {
    expect(
      resolveReminderPhoneFallback(
        input({
          leadRows: [
            { email: "INVITEE@example.com", phone_e164: LEAD_PHONE, fields: {} },
            { email: "invitee@example.com", phone_e164: LEAD_PHONE, fields: null }
          ]
        })
      )
    ).toEqual({
      kind: "resolved",
      phone: LEAD_PHONE,
      source: "lead_record",
      leadEmails: ["invitee@example.com"]
    });
  });

  it("tier 3: website shared by two phones is ambiguous", () => {
    expect(
      resolveReminderPhoneFallback(
        input({
          websiteHosts: ["shared.example.com"],
          leadRows: [
            {
              email: "a@example.com",
              phone_e164: LEAD_PHONE,
              fields: { website: "shared.example.com" }
            },
            {
              email: "b@example.com",
              phone_e164: OTHER_PHONE,
              fields: { website: "www.shared.example.com" }
            }
          ]
        })
      )
    ).toEqual({ kind: "ambiguous" });
  });

  it("tier 3: email row and website row naming different phones is ambiguous", () => {
    expect(
      resolveReminderPhoneFallback(
        input({
          websiteHosts: ["acme.example.com"],
          leadRows: [
            { email: "invitee@example.com", phone_e164: LEAD_PHONE, fields: {} },
            {
              email: "other@example.com",
              phone_e164: OTHER_PHONE,
              fields: { website: "acme.example.com" }
            }
          ]
        })
      )
    ).toEqual({ kind: "ambiguous" });
  });

  it("tier 3: generic and placeholder website answers never tie", () => {
    for (const answer of [
      "facebook.com",
      "www.instagram.com",
      "linkedin.com",
      "none.com",
      "na.com",
      "google.com",
      "m.facebook.com",
      "none",
      "n/a",
      "na",
      "no website"
    ]) {
      expect(normalizeWebsiteHost(answer)).toBeNull();
      expect(
        resolveReminderPhoneFallback(
          input({
            websiteHosts: websiteHostsFromWindowText(
              `answer "Your Business Website": ${answer}`
            ),
            leadRows: [
              {
                email: "other@example.com",
                phone_e164: LEAD_PHONE,
                fields: { website: answer }
              }
            ]
          })
        )
      ).toEqual({ kind: "not_found" });
    }
  });

  it("no phone anywhere is not_found; a truncated fetch downgrades a hit to ambiguous", () => {
    expect(resolveReminderPhoneFallback(input())).toEqual({ kind: "not_found" });
    expect(
      resolveReminderPhoneFallback(
        input({
          matchedContact: { id: "c1", customer_e164: MATCHED_PHONE, alias_e164s: [] },
          truncated: true
        })
      )
    ).toEqual({ kind: "ambiguous" });
  });

  it("undialable lead phones and malformed fields are ignored", () => {
    expect(
      resolveReminderPhoneFallback(
        input({
          leadRows: [
            { email: "invitee@example.com", phone_e164: "555-0140", fields: "junk" },
            { email: "invitee@example.com", phone_e164: null, fields: ["junk"] },
            { email: null, phone_e164: LEAD_PHONE, fields: { website: 42 } }
          ]
        })
      )
    ).toEqual({ kind: "not_found" });
  });

  it("no invitee email: email tiers are skipped, website tier still works", () => {
    expect(
      resolveReminderPhoneFallback(
        input({
          inviteeEmail: null,
          sameEmailContacts: [
            { id: "c2", customer_e164: DUPLICATE_PHONE, alias_e164s: [], email: "x@example.com" }
          ],
          websiteHosts: ["acme.example.com"],
          leadRows: [
            {
              email: "other@example.com",
              phone_e164: LEAD_PHONE,
              fields: { website: "acme.example.com" }
            }
          ]
        })
      )
    ).toEqual({
      kind: "resolved",
      phone: LEAD_PHONE,
      source: "lead_record",
      leadEmails: ["other@example.com"]
    });
  });

  it("tier 3: leadEmails dedupe lowercased, drop blanks and non-emails, keep alternate emails", () => {
    expect(
      resolveReminderPhoneFallback(
        input({
          websiteHosts: ["acme.example.com"],
          leadRows: [
            {
              email: " Owner@Example.com ",
              phone_e164: LEAD_PHONE,
              fields: { website: "acme.example.com" }
            },
            {
              email: "owner@example.com",
              phone_e164: LEAD_PHONE,
              fields: { website: "www.acme.example.com" }
            },
            { email: "  ", phone_e164: null, fields: { website: "acme.example.com" } },
            { email: "not-an-email", phone_e164: null, fields: { website: "acme.example.com" } },
            { email: null, phone_e164: LEAD_PHONE, fields: { website: "acme.example.com" } },
            {
              email: "unrelated@example.com",
              phone_e164: OTHER_PHONE,
              fields: { website: "other.example.com" }
            }
          ]
        })
      )
    ).toEqual({
      kind: "resolved",
      phone: LEAD_PHONE,
      source: "lead_record",
      leadEmails: ["owner@example.com"]
    });
  });
});

describe("normalizeWebsiteHost / websiteHostsFromWindowText", () => {
  it("normalizes scheme, www, port, path, case, and trailing dot", () => {
    expect(normalizeWebsiteHost("HTTPS://WWW.Acme-Widgets.example.com:8443/book?x=1#y")).toBe(
      "acme-widgets.example.com"
    );
    expect(normalizeWebsiteHost("acme.example.com.")).toBe("acme.example.com");
  });

  it("rejects non-hosts", () => {
    for (const raw of ["", "   ", "localhost", "-bad.example.com", "bad-.example.com", "a b.com"]) {
      expect(normalizeWebsiteHost(raw)).toBeNull();
    }
  });

  it("rejects an email typed as a website and shared mailbox domains", () => {
    // The part after @ is a mailbox provider domain unrelated leads
    // share; it must never become a website tie.
    expect(normalizeWebsiteHost("owner@acme.example.com")).toBeNull();
    expect(normalizeWebsiteHost("someone@gmail.com")).toBeNull();
    for (const host of [
      "gmail.com",
      "mail.gmail.com",
      "yahoo.com",
      "outlook.com",
      "hotmail.com",
      "icloud.com",
      "aol.com",
      "proton.me",
      "protonmail.com",
      "live.com",
      "msn.com",
      "me.com",
      "comcast.net"
    ]) {
      expect(normalizeWebsiteHost(host)).toBeNull();
      expect(normalizeWebsiteHost(`www.${host}`)).toBeNull();
    }
    // Lookalike business domains are not mailbox providers.
    expect(normalizeWebsiteHost("acme.com")).toBe("acme.com");
    expect(normalizeWebsiteHost("alive.example.com")).toBe("alive.example.com");
  });

  it("extracts answer and plain website lines, de-duped", () => {
    const text = [
      'answer "Your Business Website": Acme.example.com',
      "website: https://www.acme.example.com/about",
      "Your Business Website: other.example.com",
      "answer \"How did you hear about us\": google.com",
      "notes: see acme.example.com"
    ].join("\n");
    expect(websiteHostsFromWindowText(text)).toEqual([
      "acme.example.com",
      "other.example.com"
    ]);
    expect(websiteHostsFromWindowText("")).toEqual([]);
  });

  it("extracts website answers from the flattened description line, multiple Q&A on one line", () => {
    // calendarEventText flattens the description through htmlToText:
    // every invitee line and Q&A answer shares one description: line.
    const flattened =
      "title: Free Strategy Call\n" +
      "starts: 2026-12-23T15:00:00.000Z\n" +
      "description: invitee name: Megan Example invitee email: meg@example.com " +
      'answer "How did you hear about us": Google search ' +
      'answer "Your Business Website": Megandjohn.example.com ' +
      'answer "What is your monthly revenue?": $10k ' +
      "website: (second.example.com), answer \"Phone\": none";
    // Only the structured answer counts on the flattened line: the
    // plain "website:" label mid-line is prose, not a field.
    expect(websiteHostsFromWindowText(flattened)).toEqual(["megandjohn.example.com"]);
    // The flattened host ties the lead exactly like the line form.
    expect(
      resolveReminderPhoneFallback(
        input({
          inviteeEmail: "meg@example.com",
          websiteHosts: websiteHostsFromWindowText(flattened),
          leadRows: [
            {
              email: "megan-personal@example.com",
              phone_e164: LEAD_PHONE,
              fields: { website: "megandjohn.example.com" }
            }
          ]
        })
      )
    ).toEqual({
      kind: "resolved",
      phone: LEAD_PHONE,
      source: "lead_record",
      leadEmails: ["megan-personal@example.com"]
    });
    // A flattened email answer never becomes a mailbox-domain tie.
    expect(
      websiteHostsFromWindowText(
        'description: answer "Your Business Website": someone@gmail.com answer "Phone": none'
      )
    ).toEqual([]);
  });

  it("plain website labels count only at a trimmed line start, never mid-prose", () => {
    // Unflattened field lines, every plain variant, still normalize
    // (scheme/www/path, punctuation around the token).
    const lines = [
      "  website: (https://www.Line.example.com/about),",
      "Business Website: biz.example.com",
      "your website: your.example.com",
      "Your Business Website: both.example.com"
    ].join("\n");
    expect(websiteHostsFromWindowText(lines)).toEqual([
      "line.example.com",
      "biz.example.com",
      "your.example.com",
      "both.example.com"
    ]);
    // The same words mid-prose name someone else's site (organizer,
    // company, venue) and must not tie the booking to that host.
    for (const prose of [
      "description: organizer website: organizer.example.com",
      "description: company website: company.example.com",
      "Please see our website: prose.example.com for details",
      "notes: your website: your-prose.example.com",
      "notes: business website: biz-prose.example.com",
      "notes: your business website: both-prose.example.com",
      "description: invitee name: Megan Example website: flattened.example.com"
    ]) {
      expect(websiteHostsFromWindowText(prose)).toEqual([]);
    }
    // A prose mention does not shadow a real structured answer.
    expect(
      websiteHostsFromWindowText(
        "description: organizer website: organizer.example.com " +
          'answer "Your Business Website": Megandjohn.example.com'
      )
    ).toEqual(["megandjohn.example.com"]);
  });
});

describe("dialablePhonesFromContact", () => {
  it("collects primary plus aliases, de-duped, skipping email keys and junk", () => {
    expect(
      dialablePhonesFromContact({
        customer_e164: MATCHED_PHONE,
        alias_e164s: [MATCHED_PHONE, OTHER_PHONE, "email:x@example.com", 42, null]
      })
    ).toEqual([MATCHED_PHONE, OTHER_PHONE]);
    expect(dialablePhonesFromContact({ customer_e164: null, alias_e164s: "junk" })).toEqual([]);
    expect(dialablePhonesFromContact({})).toEqual([]);
  });
});

describe("owner alert copy and event labels", () => {
  it("names the invitee, email, event, and time; ambiguous says more than one number", () => {
    expect(
      reminderNoPhoneOwnerMessage({
        inviteeName: "Megan Example",
        inviteeEmail: "meg@example.com",
        eventTitle: "Free Strategy Call",
        eventTimeLabel: "Dec 23, 2026, 8:00 AM America/Phoenix",
        ambiguous: false
      })
    ).toBe(
      "Reminder not sent: I couldn't find a phone number for Megan Example " +
        "(meg@example.com) for Free Strategy Call at Dec 23, 2026, 8:00 AM " +
        "America/Phoenix. Please text them yourself if they should get a reminder."
    );
    expect(
      reminderNoPhoneOwnerMessage({
        inviteeName: null,
        inviteeEmail: null,
        eventTitle: null,
        eventTimeLabel: null,
        ambiguous: true
      })
    ).toBe(
      "Reminder not sent: I found more than one possible number for the invitee. " +
        "Please text them yourself if they should get a reminder."
    );
  });

  it("formats the event time in a known timezone, else keeps the ISO", () => {
    expect(formatReminderEventTime("2026-12-23T15:00:00.000Z", "America/Phoenix")).toBe(
      "Dec 23, 2026, 8:00 AM America/Phoenix"
    );
    expect(formatReminderEventTime("2026-12-23T15:00:00.000Z", null)).toBe(
      "2026-12-23T15:00:00.000Z"
    );
    expect(formatReminderEventTime("2026-12-23T15:00:00.000Z", "Not/AZone")).toBe(
      "2026-12-23T15:00:00.000Z"
    );
    expect(formatReminderEventTime("not-a-date", "America/Phoenix")).toBe("not-a-date");
    expect(formatReminderEventTime(null, "America/Phoenix")).toBeNull();
  });

  it("reads invitee name and title lines from windowText", () => {
    const text = "title: Free Strategy Call\ninvitee name: Megan Example\ninvitee email: meg@example.com";
    expect(inviteeNameFromWindowText(text)).toBe("Megan Example");
    expect(eventTitleFromWindowText(text)).toBe("Free Strategy Call");
    expect(inviteeNameFromWindowText("invitee name: \ntitle: ")).toBeNull();
    expect(eventTitleFromWindowText("title: \ntitle: Real Title")).toBe("Real Title");
    expect(inviteeNameFromWindowText("invitee name: \ninvitee name: Real Name")).toBe(
      "Real Name"
    );
    expect(eventTitleFromWindowText("")).toBeNull();
  });

  it("reads invitee name and title from flattened text, stopping at the next label", () => {
    const flattened =
      "description: invitee name: Megan Example invitee email: meg@example.com " +
      'invitee timezone: America/Phoenix answer "Your Business Website": acme.example.com';
    expect(inviteeNameFromWindowText(flattened)).toBe("Megan Example");
    expect(
      eventTitleFromWindowText(
        "title: Free Strategy Call starts: 2026-12-23T15:00:00.000Z description: invitee name: Megan"
      )
    ).toBe("Free Strategy Call");
    // An empty flattened value does not swallow the next label.
    expect(inviteeNameFromWindowText("description: invitee name: invitee email: meg@example.com")).toBeNull();
    expect(eventTitleFromWindowText("description: title: starts: 2026-12-23T15:00:00.000Z")).toBeNull();
  });
});


describe("planner no-recipient skip carries the normal send fields", () => {
  it("send_sms skip keeps quiet hours, media, and screenshot for the fallback rewrite", () => {
    const step: FlowStep = {
      id: "remind",
      type: "send_sms",
      to: "{{vars.lead_phone}}",
      body: "Reminder for {{vars.lead_name}}",
      quietHours: { timezone: "America/Phoenix", noSendAfter: "22:00", resumeAt: "08:30" },
      mediaUrlVar: "promo_image",
      attachScreenshot: true
    };
    const vars = { lead_phone: "none", lead_name: "Megan", promo_image: "https://example.com/p.png" };
    const skipped = planStep(step, { vars });
    expect(skipped).toEqual({
      ok: true,
      action: {
        kind: "send_sms",
        to: "",
        body: "Reminder for Megan",
        quiet: {
          timezone: "America/Phoenix",
          noSendAfter: "22:00",
          resumeAt: "08:30",
          emailTo: "",
          emailSubject: "Following up on your inquiry"
        },
        mediaUrl: "https://example.com/p.png",
        attachScreenshot: true,
        skipReason: "no_recipient_phone"
      }
    });
    // The same fields a resolved recipient would plan, so the worker
    // rewrite (fill `to`, drop skipReason) defers in quiet hours and
    // attaches media exactly like a normal send.
    const normal = planStep(step, { vars: { ...vars, lead_phone: LEAD_PHONE } });
    expect(normal.ok && skipped.ok && normal.action.kind === "send_sms" && skipped.action.kind === "send_sms"
      ? {
          quiet: skipped.action.quiet,
          mediaUrl: skipped.action.mediaUrl,
          attachScreenshot: skipped.action.attachScreenshot
        }
      : null).toEqual(
      normal.ok && normal.action.kind === "send_sms"
        ? {
            quiet: normal.action.quiet,
            mediaUrl: normal.action.mediaUrl,
            attachScreenshot: normal.action.attachScreenshot
          }
        : null
    );
    // Test-mode simulation still reports the plain skip.
    if (skipped.ok) {
      expect(simulateTestAction(skipped.action, { vars: {} })).toEqual({
        simulated: "send_sms",
        skipped: "no_recipient_phone"
      });
    }
  });

  it("send_whatsapp skip carries every field its normal send plans", () => {
    const step: FlowStep = {
      id: "remind-wa",
      type: "send_whatsapp",
      to: "{{vars.lead_phone}}",
      body: "Reminder"
    };
    const skipped = planStep(step, { vars: { lead_phone: "" } });
    expect(skipped).toEqual({
      ok: true,
      action: { kind: "send_whatsapp", to: "", body: "Reminder", skipReason: "no_recipient_phone" }
    });
    if (skipped.ok) {
      expect(simulateTestAction(skipped.action, { vars: {} })).toEqual({
        simulated: "send_whatsapp",
        skipped: "no_recipient_phone"
      });
    }
  });
});

describe("worker wiring (source pins)", () => {
  const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");

  it("resolves before the reschedule guard, only on live calendar event_start sends", () => {
    const resolveAt = worker.indexOf("await maybeResolveReminderPhoneFallback(");
    const guardAt = worker.indexOf("const reminderSkip = await reminderGuardStepSkip(");
    expect(resolveAt).toBeGreaterThan(-1);
    expect(guardAt).toBeGreaterThan(resolveAt);
    // Live-only, calendar channel, event_start trigger, when-guard
    // respected: the enclosing condition is shared with the guard.
    const enclosing = worker.slice(worker.lastIndexOf("Reminder reschedule guard (NCPO-132", resolveAt), resolveAt);
    expect(enclosing).toContain("!scope.testMode");
    expect(enclosing).toContain('scope.trigger.channel === "calendar"');
    expect(enclosing).toContain("flowHasEventStartTrigger(def)");
    // This run really fired from event_start (mixed-trigger flows).
    expect(worker).toContain("reminderGuardRunIsEventStart(supabase, run, def, scope)");
  });

  it("excludes teammate, toRef, group, owner-facing, and internal-var recipients", () => {
    const applicable = worker.slice(
      worker.indexOf("function reminderPhoneFallbackApplicable"),
      worker.indexOf("function reminderInviteeIdentity")
    );
    expect(applicable).toContain("step.toAgentName || step.toAgentNameVar || step.toRef");
    expect(applicable).toContain("step.replyToGroup || step.ownerFacing");
    expect(applicable).toContain("agent|teammate|owner|staff|employee|claimer|claimed");
    expect(applicable).toContain("EMPTYISH_RECIPIENTS.includes(rendered)");
  });

  it("binds the resolution to the recipient template so later steps never inherit it", () => {
    expect(worker).toContain("scope.vars[REMINDER_PHONE_TEMPLATE_VAR] = step.to ?? \"\"");
    expect(worker).toContain(
      "reminderPhoneVar(scope, REMINDER_PHONE_TEMPLATE_VAR) === (step.to ?? \"\")"
    );
  });

  it("guard gates the fallback recipient as the invitee, paired with the invitee email", () => {
    expect(worker).toContain("pairs.push({ phone: fallbackPhone, email: fallbackEmail })");
    expect(worker).toContain("!recipientIsFallback");
    // Staff check still runs: phoneKnownInvitee is event-known only.
    expect(worker).toContain(
      "const phoneKnownInvitee = recipient.phone !== null && phones.has(recipient.phone)"
    );
  });

  it("runs every lead-send protection on the resolved number, email DNC included", () => {
    const gate = worker.slice(
      worker.indexOf("async function reminderPhoneFallbackBlockReason"),
      worker.indexOf("async function reminderPhoneFallbackBlockReason") + 2200
    );
    expect(gate).toContain("staffNumberCheck");
    expect(gate).toContain("businessSelfNumbers");
    expect(gate).toContain("isContactDoNotContact");
    expect(gate).toContain("isContactEmailDoNotContact");
    expect(gate).toContain("isContactPhoneUnreachable");
    expect(gate).toContain("isRecipientOptedOut");
    // Both send paths consult it before sending, and a block skips
    // with the source recorded and no owner alert.
    expect(worker.match(/reminderPhoneFallbackBlockReason\(/g)?.length).toBe(3);
    expect(worker).toContain("phone_source: action.reminderPhoneSource");
  });

  it("defers the no-phone alert until the guard clears: rescheduled/cancelled means zero alert", () => {
    // Resolution stamps a pending alert only; it never notifies or
    // logs the no-phone skip itself.
    const resolve = worker.slice(
      worker.indexOf("async function maybeResolveReminderPhoneFallback"),
      worker.indexOf("async function maybeAlertReminderNoPhone")
    );
    expect(resolve).toContain("scope.vars[REMINDER_PHONE_PENDING_ALERT_VAR] =");
    expect(resolve).not.toContain("notifyOwnerStep(");
    expect(resolve).not.toContain("ai_flow_reminder_skipped_no_phone");
    expect(resolve).not.toContain("REMINDER_PHONE_ALERTED_VAR] =");
    // The caller fires the alert only on the guard-null path, before
    // the held-step skip continues the run.
    const guardAt = worker.indexOf("const reminderSkip = await reminderGuardStepSkip(");
    const alertAt = worker.indexOf("await maybeAlertReminderNoPhone(");
    const heldAt = worker.indexOf("if (reminderSkip !== null) {", guardAt);
    expect(guardAt).toBeGreaterThan(-1);
    expect(alertAt).toBeGreaterThan(guardAt);
    expect(heldAt).toBeGreaterThan(alertAt);
    expect(worker.slice(guardAt, heldAt)).toContain("if (reminderSkip === null) {");
    // The guard can hold a no-phone reminder at all: it gates on the
    // invitee email identity when no number resolved.
    expect(worker).toContain('key: fallbackEmail ?? "reminder-no-phone"');
    // Once per run, bound to the resolved template, still-empty
    // recipient only.
    const alert = worker.slice(
      worker.indexOf("async function maybeAlertReminderNoPhone"),
      worker.indexOf("async function reminderPhoneFallbackBlockReason")
    );
    expect(alert).toContain(
      "if (reminderPhoneVar(scope, REMINDER_PHONE_ALERTED_VAR) !== null) return;"
    );
    expect(alert).toContain("if (!reminderPhoneFallbackApplicable(step, scope)) return;");
    expect(alert).toContain(
      "reminderPhoneVar(scope, REMINDER_PHONE_TEMPLATE_VAR) !== (step.to ?? \"\")"
    );
  });

  it("alerts the owner once per run with the no-phone idempotency key and logs the skip", () => {
    expect(worker).toContain("`aiflow-reminder-nophone:${run.id}`");
    expect(worker).toContain("{ skipRender: true, idempotencyKey: `aiflow-reminder-nophone:${run.id}` }");
    expect(worker).toContain('event: "ai_flow_reminder_skipped_no_phone"');
    expect(worker).toContain("reason: status");
    expect(worker).toContain("invitee_email: reminderPhoneVar(scope, REMINDER_PHONE_EMAIL_VAR)");
    // Once per run: status stamp short-circuits repeat steps, and
    // the alerted stamp records the outcome for the step result.
    expect(worker).toContain(
      "if (reminderPhoneVar(scope, REMINDER_PHONE_STATUS_VAR) !== null) return;"
    );
    expect(worker).toContain('scope.vars[REMINDER_PHONE_ALERTED_VAR] = alerted ? "1" : "failed"');
    // The caller key reaches every notify channel: alpha suffixes it,
    // the email fallback dedupes on it.
    expect(worker).toContain("`${opts.idempotencyKey}:alpha`");
    expect(worker).toContain(
      "...(opts?.idempotencyKey ? { dedupeKey: opts.idempotencyKey } : {})"
    );
  });

  it("checks do-not-contact on every matching lead row email, not only the invitee", () => {
    const gate = worker.slice(
      worker.indexOf("async function reminderPhoneFallbackBlockReason"),
      worker.indexOf("async function reminderPhoneFallbackBlockReason") + 2600
    );
    expect(gate).toContain("leadEmails?: string[]");
    expect(gate).toContain("for (const leadEmail of leadEmails ?? [])");
    expect(gate).toContain("emailsToCheck.add(normalized)");
    expect(gate).toContain("for (const email of emailsToCheck)");
    // Resolution stamps the lead emails, the rewrite carries them,
    // and both send paths pass them to the gate.
    expect(worker).toContain(
      "scope.vars[REMINDER_PHONE_LEAD_EMAILS_VAR] = JSON.stringify(resolution.leadEmails)"
    );
    expect(worker).toContain("action.reminderPhoneLeadEmails = leadEmails");
    expect(worker.match(/action\.reminderPhoneLeadEmails/g)?.length).toBe(3);
  });

  it("queries contacts and lead_submissions scoped to the business", () => {
    const resolve = worker.slice(
      worker.indexOf("async function maybeResolveReminderPhoneFallback"),
      worker.indexOf("async function reminderPhoneFallbackBlockReason")
    );
    expect(resolve).toContain('.from("contacts")');
    expect(resolve).toContain('.from("lead_submissions")');
    expect(resolve).toContain('.eq("business_id", run.business_id)');
    expect(resolve).toContain('.filter("fields->>website", "ilike"');
    expect(resolve).toContain("emailContactKey(identity.email)");
  });
});
