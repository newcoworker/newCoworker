import { describe, expect, it } from "vitest";
import { OUTREACH_REPLY_MARKER } from "../supabase/functions/_shared/ai_flows/engine";
import {
  EMAIL_WINDOW_TEXT_MAX,
  EMAIL_RELATIONSHIP_MARKER,
  EMAIL_THREAD_CONTEXT_MAX,
  EMAIL_THREAD_HISTORY_MARKER,
  buildEmailThreadContext,
  calendarEventText,
  calendarTriggerScope,
  emailTriggerScope,
  evaluateTriggerConditions,
  firstUrlInText,
  flattenWebhookPayload,
  formatRelationshipHint,
  htmlToText,
  looksLikeStrippedTemplate,
  manualTriggerScope,
  safeRegexTest,
  tenantEmailTriggerScope,
  EMAIL_ATTACHMENT_NAMES_MAX,
  webhookTriggerScope,
  EMAIL_THREAD_REPLY_MARKER
} from "@/lib/ai-flows/trigger-eval";

describe("firstUrlInText", () => {
  it("finds a url and trims trailing punctuation", () => {
    expect(firstUrlInText("see https://rfrl.to/abc123.")).toBe("https://rfrl.to/abc123");
  });
  it("returns null when no url present", () => {
    expect(firstUrlInText("no link here")).toBeNull();
  });
});

describe("safeRegexTest", () => {
  it("matches case-insensitively by default and respects the flag", () => {
    expect(safeRegexTest("LEAD", "new lead", undefined)).toBe(true);
    expect(safeRegexTest("LEAD", "new lead", false)).toBe(false);
  });
  it("never throws on an invalid pattern", () => {
    expect(safeRegexTest("([", "anything")).toBe(false);
  });
});

describe("evaluateTriggerConditions", () => {
  const text = "New referral: https://rfrl.to/x from Jane";
  it("ANDs all conditions; empty list matches everything", () => {
    expect(evaluateTriggerConditions([], text, "a@b.c")).toBe(true);
    expect(
      evaluateTriggerConditions(
        [
          { type: "contains", value: "REFERRAL" },
          { type: "has_url" },
          { type: "from_matches", value: "@b.c" }
        ],
        text,
        "jane@b.c"
      )
    ).toBe(true);
    expect(
      evaluateTriggerConditions([{ type: "contains", value: "nope" }, { type: "has_url" }], text, "")
    ).toBe(false);
  });

  it("also tests contains against alsoMatch strings", () => {
    // A calendar title is not in the window text: without alsoMatch the
    // condition cannot see it, with it the title alone satisfies contains.
    expect(
      evaluateTriggerConditions(
        [{ type: "contains", value: "Connect" }],
        "title: Weekly sync",
        "a@b.c"
      )
    ).toBe(false);
    expect(
      evaluateTriggerConditions(
        [{ type: "contains", value: "Connect" }],
        "title: Weekly sync",
        "a@b.c",
        undefined,
        ["Connect"]
      )
    ).toBe(true);
  });

  it("tests contains and regex against the newest message only, never thread history", () => {
    // NCPO review of #2298: scope.windowText carries the prior-thread
    // context block and the relationship hint for the classifier, so a
    // keyword in either used to satisfy a condition the new mail does not.
    // The poller passes the newest message as conditionText; the window
    // text still contains the keyword, which is exactly the bug.
    const windowText =
      "[relationship] Luis Casas is an existing contact.\n" +
      "[thread history]\n2026-11-20 luis@agency.example.com: Our pricing is $100/week.\n\n" +
      "Re: [Contact form] Quick idea\nJust following up, no numbers here.";
    const newestText = "Re: [Contact form] Quick idea\nJust following up, no numbers here.";
    const from = "luis@agency.example.com";
    const pricing = [{ type: "contains" as const, value: "pricing" }];
    expect(evaluateTriggerConditions(pricing, windowText, from)).toBe(true);
    expect(
      evaluateTriggerConditions(pricing, windowText, from, undefined, undefined, newestText)
    ).toBe(false);
    expect(
      evaluateTriggerConditions(
        [{ type: "regex" as const, value: "pricing" }],
        windowText,
        from,
        undefined,
        undefined,
        newestText
      )
    ).toBe(false);
    expect(
      evaluateTriggerConditions(
        [{ type: "contains" as const, value: "following up" }],
        windowText,
        from,
        undefined,
        undefined,
        newestText
      )
    ).toBe(true);
  });

  it("tests has_url against the newest message only when conditionText is given", () => {
    const windowText =
      "[thread history]\n2026-11-20 luis@agency.example.com: See https://old.example.com/playbook\n\n" +
      "Re: a note\nNo link here.";
    const newestText = "Re: a note\nNo link here.";
    expect(evaluateTriggerConditions([{ type: "has_url" }], windowText, "")).toBe(true);
    expect(
      evaluateTriggerConditions([{ type: "has_url" }], windowText, "", undefined, undefined, newestText)
    ).toBe(false);
    expect(
      evaluateTriggerConditions(
        [{ type: "has_url" }],
        windowText,
        "",
        undefined,
        undefined,
        "Re: a note\nSee https://new.example.com/x"
      )
    ).toBe(true);
  });

  it("still tests alsoMatch strings alongside the newest message", () => {
    expect(
      evaluateTriggerConditions(
        [{ type: "contains" as const, value: "Connect" }],
        "title: Weekly sync",
        "a@b.c",
        undefined,
        ["Connect"],
        "title: Weekly sync"
      )
    ).toBe(true);
    expect(
      evaluateTriggerConditions(
        [{ type: "contains" as const, value: "Connect" }],
        "title: Weekly sync",
        "a@b.c",
        undefined,
        undefined,
        "title: Weekly sync"
      )
    ).toBe(false);
  });
  it("supports regex and case-sensitive contains", () => {
    expect(evaluateTriggerConditions([{ type: "regex", value: "rfrl\\.to/\\w+" }], text, "")).toBe(
      true
    );
    expect(
      evaluateTriggerConditions(
        [{ type: "contains", value: "REFERRAL", caseInsensitive: false }],
        text,
        ""
      )
    ).toBe(false);
  });
  it("from_matches tests the sender, not the text", () => {
    expect(evaluateTriggerConditions([{ type: "from_matches", value: "jane" }], text, "bob@x.y")).toBe(
      false
    );
  });
  it("matches a from_matches contact ref against pre-resolved identity values", () => {
    const ref = { source: "employee" as const, id: "11111111-1111-4111-8111-111111111111" };
    const conditions = [{ type: "from_matches" as const, ref }];
    const refValues = new Map([
      ["employee:11111111-1111-4111-8111-111111111111", ["+16025550121", "dave@x.com"]]
    ]);
    expect(evaluateTriggerConditions(conditions, text, "dave@x.com", refValues)).toBe(true);
    expect(evaluateTriggerConditions(conditions, text, "bob@x.y", refValues)).toBe(false);
    // No pre-resolved entry (deleted person / resolution failure) fails closed.
    expect(evaluateTriggerConditions(conditions, text, "dave@x.com")).toBe(false);
  });
  it("fails a from_matches with neither value nor ref (malformed row)", () => {
    const conditions = [{ type: "from_matches" }] as unknown as Parameters<
      typeof evaluateTriggerConditions
    >[0];
    expect(evaluateTriggerConditions(conditions, text, "dave@x.com")).toBe(false);
  });

  // ── field_equals: the flow editor Page picker ─────────────────────────
  // The picker writes an exact equality on page_id (Facebook) or
  // instagram_account_id (Instagram comment). The arm tests the STRUCTURED
  // event payload's top-level key, never the flattened text: a comment or
  // lead body can itself contain a newline plus a `page_id: <other>` line,
  // which must not become a fake field line. A missing key, or no payload
  // at all, fails closed.
  it("field_equals matches only the picked Page's events", () => {
    const acmeData = { page_id: "p1", page_name: "Acme Bakery", full_name: "Jane Doe" };
    const secondData = { page_id: "p2", page_name: "Second Shop", full_name: "Jane Doe" };
    const picked = [{ type: "field_equals" as const, field: "page_id" as const, value: "p1" }];
    expect(
      evaluateTriggerConditions(
        picked,
        flattenWebhookPayload(acmeData),
        "facebook_lead_ads",
        undefined,
        undefined,
        undefined,
        acmeData
      )
    ).toBe(true);
    expect(
      evaluateTriggerConditions(
        picked,
        flattenWebhookPayload(secondData),
        "facebook_lead_ads",
        undefined,
        undefined,
        undefined,
        secondData
      )
    ).toBe(false);
  });

  it("field_equals needs an exact value, not a prefix or a substring", () => {
    const event = { page_id: "p10", page_name: "Acme Bakery" };
    expect(
      evaluateTriggerConditions(
        [{ type: "field_equals" as const, field: "page_id" as const, value: "p1" }],
        flattenWebhookPayload(event),
        "facebook_lead_ads",
        undefined,
        undefined,
        undefined,
        event
      )
    ).toBe(false);
    // Case matters: Page ids are case-sensitive identifiers.
    expect(
      evaluateTriggerConditions(
        [{ type: "field_equals" as const, field: "page_id" as const, value: "P1" }],
        "page_id: p1",
        "facebook_lead_ads",
        undefined,
        undefined,
        undefined,
        { page_id: "p1" }
      )
    ).toBe(false);
  });

  it("field_equals works on instagram_account_id for Instagram comment flows", () => {
    const event = { instagram_account_id: "ig-1", comment_text: "how much?" };
    expect(
      evaluateTriggerConditions(
        [{ type: "field_equals" as const, field: "instagram_account_id" as const, value: "ig-1" }],
        flattenWebhookPayload(event),
        "instagram_comment",
        undefined,
        undefined,
        undefined,
        event
      )
    ).toBe(true);
    expect(
      evaluateTriggerConditions(
        [{ type: "field_equals" as const, field: "instagram_account_id" as const, value: "ig-2" }],
        flattenWebhookPayload(event),
        "instagram_comment",
        undefined,
        undefined,
        undefined,
        event
      )
    ).toBe(false);
  });

  it("field_equals ignores an injected page_id line in a comment body", () => {
    // Bugbot (PR #2432): the comment text itself carries a newline plus a
    // `page_id: p2` line, which the flattened text renders as a fake field
    // line. A pin for p2 must not match; a pin for the real Page (p1) must.
    const event = {
      page_id: "p1",
      comment_text: "love it\npage_id: p2",
      comment_id: "c1"
    };
    const text = flattenWebhookPayload(event);
    expect(text).toContain("page_id: p2");
    expect(
      evaluateTriggerConditions(
        [{ type: "field_equals" as const, field: "page_id" as const, value: "p2" }],
        text,
        "facebook_comment",
        undefined,
        undefined,
        undefined,
        event
      )
    ).toBe(false);
    expect(
      evaluateTriggerConditions(
        [{ type: "field_equals" as const, field: "page_id" as const, value: "p1" }],
        text,
        "facebook_comment",
        undefined,
        undefined,
        undefined,
        event
      )
    ).toBe(true);
  });

  it("field_equals ignores an injected page_id line in a lead form answer", () => {
    // Same injection through a lead form answer nested under field_data.
    const event = {
      page_id: "p1",
      field_data: { name: "Jane Doe", answer: "call me\npage_id: p2" }
    };
    const text = flattenWebhookPayload(event);
    expect(text).toContain("page_id: p2");
    expect(
      evaluateTriggerConditions(
        [{ type: "field_equals" as const, field: "page_id" as const, value: "p2" }],
        text,
        "facebook_lead_ads",
        undefined,
        undefined,
        undefined,
        event
      )
    ).toBe(false);
    expect(
      evaluateTriggerConditions(
        [{ type: "field_equals" as const, field: "page_id" as const, value: "p1" }],
        text,
        "facebook_lead_ads",
        undefined,
        undefined,
        undefined,
        event
      )
    ).toBe(true);
  });

  it("field_equals ignores an injected instagram_account_id line", () => {
    const event = {
      instagram_account_id: "ig-1",
      comment_text: "hi\ninstagram_account_id: ig-2"
    };
    const text = flattenWebhookPayload(event);
    expect(text).toContain("instagram_account_id: ig-2");
    expect(
      evaluateTriggerConditions(
        [{ type: "field_equals" as const, field: "instagram_account_id" as const, value: "ig-2" }],
        text,
        "instagram_comment",
        undefined,
        undefined,
        undefined,
        event
      )
    ).toBe(false);
    expect(
      evaluateTriggerConditions(
        [{ type: "field_equals" as const, field: "instagram_account_id" as const, value: "ig-1" }],
        text,
        "instagram_comment",
        undefined,
        undefined,
        undefined,
        event
      )
    ).toBe(true);
  });

  it("field_equals fails closed when the Page key is missing from the payload", () => {
    const picked = [{ type: "field_equals" as const, field: "page_id" as const, value: "p1" }];
    // No page_id key at all (and a null one): never matches.
    expect(
      evaluateTriggerConditions(
        picked,
        "page_name: Acme Bakery",
        "facebook_lead_ads",
        undefined,
        undefined,
        undefined,
        { page_name: "Acme Bakery" }
      )
    ).toBe(false);
    expect(
      evaluateTriggerConditions(
        picked,
        "page_id: p1",
        "facebook_lead_ads",
        undefined,
        undefined,
        undefined,
        { page_id: null }
      )
    ).toBe(false);
  });

  it("field_equals fails closed with no payload, even when the text has the line", () => {
    // An SMS or email window never carries a payload, so a field_equals
    // pin can never fire there, not even when the text itself reads
    // `page_id: p1`.
    const picked = [{ type: "field_equals" as const, field: "page_id" as const, value: "p1" }];
    expect(evaluateTriggerConditions(picked, "how much for a cut?", "")).toBe(false);
    expect(evaluateTriggerConditions(picked, "page_name: Acme Bakery", "")).toBe(false);
    expect(evaluateTriggerConditions(picked, "page_id: p1", "")).toBe(false);
  });

  it("field_equals matches a numeric page_id by its string form", () => {
    // Meta may send page_id as a number (webhook.ts accepts both).
    const event = { page_id: 123 };
    expect(
      evaluateTriggerConditions(
        [{ type: "field_equals" as const, field: "page_id" as const, value: "123" }],
        flattenWebhookPayload(event),
        "facebook_lead_ads",
        undefined,
        undefined,
        undefined,
        event
      )
    ).toBe(true);
    expect(
      evaluateTriggerConditions(
        [{ type: "field_equals" as const, field: "page_id" as const, value: "124" }],
        flattenWebhookPayload(event),
        "facebook_lead_ads",
        undefined,
        undefined,
        undefined,
        event
      )
    ).toBe(false);
  });

  // ── Production pin: Privyr digest emails must never start a lead flow ────
  // On 2026-07-11 a Privyr "Daily Client Summary" email started Truly's
  // lead-intake flow (its subject contains "new leads"), which extracted a
  // garbage phone and burned five Telnyx 40310 retries. The tightened
  // trigger set (from lead-forwarding@ + "new lead"; from alerts-noreply@ +
  // "new lead:") lets both real lead-alert shapes through and rejects the
  // digest. These are Truly's EXACT production conditions and the real
  // email shapes, if trigger matching semantics drift, this fails first.
  describe("Truly Privyr trigger set vs real Privyr email shapes", () => {
    const primary = [
      { type: "from_matches" as const, value: "lead-forwarding@privyr.com" },
      { type: "contains" as const, value: "new lead", caseInsensitive: true }
    ];
    const secondary = [
      { type: "from_matches" as const, value: "alerts-noreply@privyr.com" },
      { type: "contains" as const, value: "new lead:", caseInsensitive: true }
    ];
    const leadForwarding =
      "New Lead: Fah\nCongrats! You've received a new lead from Muhammad Fahad " +
      "Lead via Privyr Lead Forms - Auto Lead Name: Fah Phone: +14164560696";
    const leadAlert =
      "New Lead: Fahad\nCongrats! You have a new lead from Muhammad Fahad " +
      "Lead via Privyr Lead Forms - Auto Lead Name: Fahad Phone: +14164560696";
    const dailySummary =
      "Daily Client Summary: 31 new leads, 5 uncontacted leads\n" +
      "Daily Summary for Leads Upcoming Activities No follow-ups due " +
      "5 uncontacted leads Last 24 hours 31 new leads received " +
      "UNCONTACTED LEADS There are 5 leads that you haven't contacted yet: Shahid";

    it("a forwarded lead matches the primary trigger", () => {
      expect(
        evaluateTriggerConditions(primary, leadForwarding, "lead-forwarding@privyr.com")
      ).toBe(true);
    });
    it("a lead alert matches the secondary trigger", () => {
      expect(evaluateTriggerConditions(secondary, leadAlert, "alerts-noreply@privyr.com")).toBe(
        true
      );
    });
    it("the daily digest matches NEITHER trigger despite containing 'new leads'", () => {
      expect(
        evaluateTriggerConditions(primary, dailySummary, "alerts-noreply@privyr.com")
      ).toBe(false);
      expect(
        evaluateTriggerConditions(secondary, dailySummary, "alerts-noreply@privyr.com")
      ).toBe(false);
    });
  });
});

describe("htmlToText", () => {
  it("strips tags/scripts and decodes entities without double-unescaping", () => {
    const html =
      "<html><style>p{}</style><script>x()</script><p>Hi&nbsp;there &amp;lt; you</p></html>";
    expect(htmlToText(html)).toBe("Hi there &lt; you");
  });

  it("drops head/title/comment CONTENTS (no CSS or merge-tag leakage)", () => {
    const html =
      "<!--[if mso]><style>.m{color:red}</style><![endif]-->" +
      "<head><title>*|MC:SUBJECT|*</title><style>p{margin:10px 0;}</style></head>" +
      "<body><p>Real text</p></body>";
    expect(htmlToText(html)).toBe("Real text");
  });

  it("keeps http(s) link destinations as 'label (url)'", () => {
    expect(htmlToText('<a href="https://x.com/go?a=1">Accept</a>')).toBe(
      "Accept (https://x.com/go?a=1)"
    );
    // Non-http hrefs stay dropped.
    expect(htmlToText('<a href="mailto:a@b.com">mail</a>')).toBe("mail");
  });
});

describe("looksLikeStrippedTemplate", () => {
  it("flags an unrendered merge tag or 3+ CSS blocks", () => {
    expect(looksLikeStrippedTemplate("*|MC:SUBJECT|* hello")).toBe(true);
    expect(
      looksLikeStrippedTemplate(
        "p{ margin:0; x:1; }\ntable{ a:b; c:d; }\nimg{ e:f; g:h; }\nUse code 1234."
      )
    ).toBe(true);
  });

  it("does not flag prose or a couple of incidental braces", () => {
    expect(looksLikeStrippedTemplate("Hi, your appointment is Friday 2pm.")).toBe(false);
    expect(looksLikeStrippedTemplate("config { a:1; b:2; } and { c:3; d:4; }")).toBe(false);
  });
});

describe("manualTriggerScope", () => {
  it("extracts the url and stamps the starter", () => {
    expect(manualTriggerScope("  check https://x.com/lead  ", "owner@biz.com")).toEqual({
      channel: "manual",
      windowText: "check https://x.com/lead",
      url: "https://x.com/lead",
      from: "owner@biz.com"
    });
  });
  it("handles empty input", () => {
    expect(manualTriggerScope("", "owner@biz.com")).toEqual({
      channel: "manual",
      windowText: "",
      url: null,
      from: "owner@biz.com"
    });
  });
});

describe("emailTriggerScope", () => {
  it("combines subject + body, finds the url, and keeps provenance", () => {
    const scope = emailTriggerScope({
      id: "m1",
      fromEmail: "leads@referralexchange.com",
      subject: "New lead",
      bodyText: "Open https://rfrl.to/abc",
      receivedAt: "2026-06-09T15:00:00Z"
    });
    expect(scope).toEqual({
      channel: "email",
      windowText: "New lead\nOpen https://rfrl.to/abc",
      newestText: "New lead\nOpen https://rfrl.to/abc",
      url: "https://rfrl.to/abc",
      from: "leads@referralexchange.com",
      subject: "New lead",
      message_id: "m1",
      received_at: "2026-06-09T15:00:00Z",
      // Always present, never omitted: a step branching on it must be able to
      // tell "we have not replied" from "the poller did not look".
      thread_has_our_reply: "no",
      // No To/Cc on this fixture, so there is nobody else on the mail.
      others_to: "",
      others_cc: "",
      attachments: "",
      attachment_count: 0
    });
  });

  it("splits the prospect out of the recipients, dropping us and the sender", () => {
    /**
     * The Aug 8 referral: addressed to our team alias and the prospect, with
     * the introducer in From. Writing to the prospect DIRECTLY needs their
     * address on its own, which a reply-all cannot give you.
     */
    const scope = emailTriggerScope(
      {
        id: "m11",
        fromEmail: "redacted11@example.com",
        subject: "Referral for Bobby",
        bodyText: "Meet Bobby.",
        toRecipients: '"team@newcoworker.com" <team@newcoworker.com>, bobby@bobbyjobs.example.com',
        ccRecipients: "Assistant <assistant@kypads.com>, newcoworkerteam@gmail.com"
      },
      { selfEmail: "newcoworkerteam@gmail.com" }
    );
    // team@ is on the tenant domain and newcoworkerteam@ is the account, so
    // both drop; the sender drops; display names are stripped.
    expect(scope.others_to).toBe("bobby@bobbyjobs.example.com");
    expect(scope.others_cc).toBe("assistant@kypads.com");
  });

  it("reports nobody else when only we and the sender are on it", () => {
    // The Example B case. An empty others_to is what lets the send step skip.
    const scope = emailTriggerScope(
      {
        id: "m12",
        fromEmail: "redacted11@example.com",
        subject: "Referral for Bobby",
        bodyText: "Meet Bobby.",
        toRecipients: "team@newcoworker.com"
      },
      { selfEmail: "newcoworkerteam@gmail.com" }
    );
    expect(scope.others_to).toBe("");
    expect(scope.others_cc).toBe("");
  });

  it("never lists one person twice across To and Cc", () => {
    const scope = emailTriggerScope(
      {
        id: "m13",
        fromEmail: "redacted11@example.com",
        subject: "s",
        bodyText: "b",
        toRecipients: "bobby@x.com",
        ccRecipients: "Bobby <BOBBY@x.com>, carol@y.com"
      },
      { selfEmail: "newcoworkerteam@gmail.com" }
    );
    expect(scope.others_to).toBe("bobby@x.com");
    expect(scope.others_cc).toBe("carol@y.com");
  });

  it("marks a message on a conversation we have already replied to", () => {
    /**
     * The signal that would have saved the OAuth email (Aug 9 2026): Google
     * acknowledging our OWN verification request, on a thread Brian had
     * replied to on Jul 30, filed as routine and binned. Being in the
     * conversation does not depend on how the sender words the subject.
     */
    const scope = emailTriggerScope({
      id: "m9",
      fromEmail: "api-oauth-dev-verification@google.com",
      subject: "[Action Needed] OAuth Verification Request Acknowledgement",
      bodyText: "We have received your request.",
      threadId: "t-9",
      weRepliedOnThread: true
    });
    expect(scope.thread_has_our_reply).toBe("yes");
    // In windowText too, because `classify` reads windowText and its question
    // is not templated, so this is the only path to the model.
    expect(scope.windowText).toContain(EMAIL_THREAD_REPLY_MARKER);
    // AFTER the body, so a long message cannot clip the marker away.
    expect(String(scope.windowText).trimEnd().endsWith(EMAIL_THREAD_REPLY_MARKER)).toBe(true);
  });

  it("marks a human reply to outreach we sent, after the body", () => {
    const scope = emailTriggerScope({
      id: "m-out",
      fromEmail: "prospect@example.com",
      subject: "Re: a note",
      bodyText: "Take me off your list",
      outreachReply: true
    });
    expect(scope.thread_has_our_reply).toBe("yes");
    expect(scope.windowText).not.toContain(EMAIL_THREAD_REPLY_MARKER);
    expect(String(scope.windowText).trimEnd().endsWith(OUTREACH_REPLY_MARKER)).toBe(true);
  });

  it("keeps the thread marker and ends on the outreach marker when both apply", () => {
    const scope = emailTriggerScope({
      id: "m-both",
      fromEmail: "prospect@example.com",
      subject: "Re: a note",
      bodyText: "Thanks",
      threadId: "t-both",
      weRepliedOnThread: true,
      outreachReply: true
    });
    expect(scope.thread_has_our_reply).toBe("yes");
    expect(scope.windowText).toContain(EMAIL_THREAD_REPLY_MARKER);
    expect(String(scope.windowText).trimEnd().endsWith(OUTREACH_REPLY_MARKER)).toBe(true);
  });

  it("says nothing extra when we have never replied on the thread", () => {
    const scope = emailTriggerScope({
      id: "m10",
      fromEmail: "news@vendor.com",
      subject: "Monthly roundup",
      bodyText: "Lots of news.",
      threadId: "t-10"
    });
    expect(scope.thread_has_our_reply).toBe("no");
    expect(scope.windowText).not.toContain(EMAIL_THREAD_REPLY_MARKER);
  });
  it("clips oversized bodies and omits received_at when unknown", () => {
    const scope = emailTriggerScope({
      id: "m2",
      fromEmail: "a@b.c",
      subject: "s",
      bodyText: "x".repeat(EMAIL_WINDOW_TEXT_MAX + 500)
    });
    // The whole window must fit buildClassifyPrompt's 4000-char tail clip,
    // so the clip is the window itself, not a 6000-char run context.
    expect(scope.windowText.length).toBe(4000);
    expect("received_at" in scope).toBe(false);
  });

  it("appends attachment names after the body slice, never into newestText", () => {
    const scope = emailTriggerScope({
      id: "m-att",
      fromEmail: "billing@example.com",
      subject: "Your receipt",
      bodyText: "x".repeat(EMAIL_WINDOW_TEXT_MAX),
      attachments: [
        { filename: "Invoice-1001.pdf", mimeType: "application/pdf", sizeBytes: 10 },
        { filename: " Receipt-1001.pdf ", mimeType: "application/pdf", sizeBytes: 20 },
        { filename: "  ", mimeType: "application/pdf", sizeBytes: 0 }
      ]
    });
    // Trailing line, surviving the classify budget clip on a long body.
    expect(
      scope.windowText.endsWith(
        "\n\n[inbound attachments] Invoice-1001.pdf, Receipt-1001.pdf"
      )
    ).toBe(true);
    expect(scope.windowText.length).toBeLessThanOrEqual(4000);
    // Conditions test newestText only: the filenames must not fire them.
    expect(scope.newestText).not.toContain("[inbound attachments]");
    expect(scope.attachments).toBe("Invoice-1001.pdf, Receipt-1001.pdf");
    expect(scope.attachment_count).toBe(2);
  });

  it("carries the watched mailbox connection_id for organize steps", () => {
    const scope = emailTriggerScope(
      {
        id: "m3",
        fromEmail: "a@b.c",
        subject: "s",
        bodyText: "body"
      },
      { connectionId: "16cff2b9-b4d3-421c-b25d-b40edd80c9a8" }
    );
    expect(scope.connection_id).toBe("16cff2b9-b4d3-421c-b25d-b40edd80c9a8");
  });

  it("carries the provider thread id so a notify step can cool down per conversation", () => {
    const scope = emailTriggerScope({
      id: "m4",
      fromEmail: "redacted11@example.com",
      subject: "Re: Introductions",
      bodyText: "body",
      threadId: "199abc4d5e6f7890"
    });
    expect(scope.thread_id).toBe("199abc4d5e6f7890");
  });

  it("OMITS thread_id rather than emitting an empty one", () => {
    // A blank key must not become a shared cooldown bucket that silences
    // every alert after the first; absent means "no cooldown for this run".
    for (const threadId of [undefined, ""]) {
      const scope = emailTriggerScope({
        id: "m5",
        fromEmail: "a@b.c",
        subject: "s",
        bodyText: "body",
        ...(threadId === undefined ? {} : { threadId })
      });
      expect("thread_id" in scope).toBe(false);
    }
  });

  it("renders an invite start in the business timezone (Nov 20 2026)", () => {
    // The bug: the triage text said "Wednesday 25 Nov 2026" because it
    // copied the invite's GMT+8 wall time. The scope now carries the
    // converted time, so the alert reads Tue Nov 24, 9:00 AM MST.
    const scope = emailTriggerScope(
      {
        id: "m-invite",
        fromEmail: "calendar@kypads.com",
        subject: "Invitation: KYP Ads Free Strategy Call",
        bodyText: "Wed 25 Nov 2026 00:00 to 00:30 (GMT+8)"
      },
      { businessTimezone: "America/Phoenix" }
    );
    expect(scope.invite_start_local).toBe("Invite: Tue Nov 24, 9:00 AM MST");
  });

  it("prefers the ICS DTSTART over body prose", () => {
    const scope = emailTriggerScope(
      {
        id: "m-ics",
        fromEmail: "calendar@kypads.com",
        subject: "Invitation: KYP Ads Free Strategy Call",
        bodyText: "Wed 25 Nov 2026 00:00 to 00:30 (GMT+8)",
        icsText:
          "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART:20261125T000000Z\r\nEND:VEVENT\r\nEND:VCALENDAR"
      },
      { businessTimezone: "America/Phoenix" }
    );
    expect(scope.invite_start_local).toBe("Invite: Tue Nov 24, 5:00 PM MST");
  });

  it("omits invite_start_local when the business timezone is unknown", () => {
    const scope = emailTriggerScope({
      id: "m-no-tz",
      fromEmail: "calendar@kypads.com",
      subject: "Invitation: KYP Ads Free Strategy Call",
      bodyText: "Wed 25 Nov 2026 00:00 to 00:30 (GMT+8)"
    });
    expect("invite_start_local" in scope).toBe(false);
  });

  it("omits invite_start_local for ordinary mail", () => {
    const scope = emailTriggerScope(
      {
        id: "m-plain",
        fromEmail: "a@b.c",
        subject: "Quick question",
        bodyText: "Can we meet Wed 25 Nov 2026 at 9am? No zone attached."
      },
      { businessTimezone: "America/Phoenix" }
    );
    expect("invite_start_local" in scope).toBe(false);
  });
});

describe("tenantEmailTriggerScope", () => {
  it("tags the tenant_email channel and keeps the recipient + provenance", () => {
    const scope = tenantEmailTriggerScope({
      id: "m1",
      fromEmail: "jane@example.com",
      subject: "New lead",
      bodyText: "Open https://rfrl.to/abc",
      toEmail: "amy@newcoworker.com",
      receivedAt: "2026-06-09T15:00:00Z"
    });
    expect(scope).toEqual({
      channel: "tenant_email",
      windowText: "New lead\nOpen https://rfrl.to/abc",
      url: "https://rfrl.to/abc",
      from: "jane@example.com",
      subject: "New lead",
      message_id: "m1",
      to: "amy@newcoworker.com",
      received_at: "2026-06-09T15:00:00Z",
      image: "",
      document: "",
      document_name: "",
      attachments: "",
      attachment_count: 0
    });
  });
  it("omits to and received_at when unknown", () => {
    const scope = tenantEmailTriggerScope({
      id: "m2",
      fromEmail: "a@b.c",
      subject: "s",
      bodyText: "body"
    });
    expect("to" in scope).toBe(false);
    expect("received_at" in scope).toBe(false);
  });
  it("carries the first image attachment ref as {{trigger.image}}", () => {
    const scope = tenantEmailTriggerScope({
      id: "m3",
      fromEmail: "a@b.c",
      subject: "photo",
      bodyText: "see attached",
      imageRef: "email-attachments:inbound/m3/face.jpg"
    });
    expect(scope.image).toBe("email-attachments:inbound/m3/face.jpg");
  });
  it("carries the first document attachment as {{trigger.document}} + its filename", () => {
    const scope = tenantEmailTriggerScope({
      id: "m4",
      fromEmail: "a@b.c",
      subject: "renewal",
      bodyText: "see attached",
      documentRef: "email-attachments:inbound/m4/0-renewal.pdf",
      documentName: "renewal.pdf"
    });
    expect(scope.document).toBe("email-attachments:inbound/m4/0-renewal.pdf");
    expect(scope.document_name).toBe("renewal.pdf");
  });

  it("appends the attachments line AFTER the body slice and exposes {{trigger.attachments}}", () => {
    const scope = tenantEmailTriggerScope({
      id: "m4",
      fromEmail: "a@b.c",
      subject: "docs",
      // A body at the window cap would truncate an in-body line away, the
      // attachments line must survive it.
      bodyText: "x".repeat(EMAIL_WINDOW_TEXT_MAX),
      attachmentNames: ["license.pdf", "  proof of address.pdf  ", ""]
    });
    expect(
      scope.windowText.endsWith("\n\n[inbound attachments] license.pdf, proof of address.pdf")
    ).toBe(true);
    // The starter template's anchored trigger regex matches the appended line.
    expect(/\n\[inbound attachments\] .+$/.test(scope.windowText)).toBe(true);
    expect(scope.attachments).toBe("license.pdf, proof of address.pdf");
    expect(scope.attachment_count).toBe(2);
  });

  it("adds no attachments line when every name is blank", () => {
    const scope = tenantEmailTriggerScope({
      id: "m5",
      fromEmail: "a@b.c",
      subject: "s",
      bodyText: "body",
      attachmentNames: ["  ", ""]
    });
    expect(scope.windowText).toBe("s\nbody");
    expect(scope.attachments).toBe("");
    expect(scope.attachment_count).toBe(0);
  });

  it("caps a pathological attachment-names line", () => {
    const scope = tenantEmailTriggerScope({
      id: "m6",
      fromEmail: "a@b.c",
      subject: "s",
      bodyText: "body",
      attachmentNames: Array.from({ length: 100 }, (_, i) => `${"long".repeat(10)}-${i}.pdf`)
    });
    expect((scope.attachments as string).length).toBe(EMAIL_ATTACHMENT_NAMES_MAX);
  });
});

describe("flattenWebhookPayload", () => {
  it("renders scalars as key: value lines, nesting with dotted paths", () => {
    expect(
      flattenWebhookPayload({
        full_name: "Jane Lead",
        phone_number: "+16025550121",
        field_data: { city: "Phoenix", budget: 500000 },
        tags: ["buyer", "urgent"]
      })
    ).toBe(
      [
        "full_name: Jane Lead",
        "phone_number: +16025550121",
        "field_data.city: Phoenix",
        "field_data.budget: 500000",
        "tags.0: buyer",
        "tags.1: urgent"
      ].join("\n")
    );
  });
  it("skips null/undefined values and caps total size", () => {
    expect(flattenWebhookPayload({ a: null, b: undefined, c: "x" })).toBe("c: x");
    const big = flattenWebhookPayload({ text: "y".repeat(EMAIL_WINDOW_TEXT_MAX + 500) });
    expect(big.length).toBe(EMAIL_WINDOW_TEXT_MAX);
  });
  it("bounds hostile payloads: deep nesting and huge key counts stop early", () => {
    // 6 levels deep, beyond the depth bound, so the innermost leaf is dropped.
    const deep = { a: { b: { c: { d: { e: { f: "too deep" } } } } } };
    expect(flattenWebhookPayload(deep)).toBe("");
    const wide: Record<string, unknown> = {};
    for (let i = 0; i < 500; i++) wide[`k${i}`] = i;
    const lines = flattenWebhookPayload(wide).split("\n");
    expect(lines.length).toBeLessThanOrEqual(201);
  });
});

describe("webhookTriggerScope", () => {
  it("tags the webhook channel, flattens the payload, and finds the url", () => {
    const scope = webhookTriggerScope({
      source: "facebook_lead_ads",
      eventId: "lead-123",
      data: { full_name: "Jane", link: "https://fb.me/lead/1" }
    });
    expect(scope).toEqual({
      channel: "webhook",
      windowText: "full_name: Jane\nlink: https://fb.me/lead/1",
      url: "https://fb.me/lead/1",
      from: "facebook_lead_ads",
      event_id: "lead-123",
      // Named keys too, so a step can say {{trigger.full_name}} instead of
      // digging the value back out of the flattened blob.
      full_name: "Jane",
      link: "https://fb.me/lead/1"
    });
  });
  it("omits event_id when unknown and bounds the source label", () => {
    const scope = webhookTriggerScope({ source: "s".repeat(200), data: { a: 1 } });
    expect("event_id" in scope).toBe(false);
    expect(scope.from.length).toBe(120);
  });

  it("publishes an Instagram comment's fields under their own names", () => {
    // This is what makes reply_to_comment default to the right comment.
    const scope = webhookTriggerScope({
      source: "instagram_comment",
      eventId: "c-1",
      data: {
        comment_id: "c-1",
        comment_text: "how much?",
        username: "buyer",
        media_id: "m-9"
      }
    });
    expect(scope.comment_id).toBe("c-1");
    expect(scope.comment_text).toBe("how much?");
    expect(scope.username).toBe("buyer");
    expect(scope.media_id).toBe("m-9");
  });

  it("never lets a payload key overwrite what the trigger actually was", () => {
    // A hostile (or just careless) bridge payload carrying its own "channel"
    // or "from" must not be able to rewrite the trigger's identity, which
    // from_matches conditions and the engine both key on.
    const scope = webhookTriggerScope({
      source: "facebook_lead_ads",
      eventId: "real-id",
      data: {
        channel: "email",
        from: "somewhere_else",
        url: "https://evil.test",
        windowText: "spoofed",
        event_id: "spoofed-id"
      }
    });
    expect(scope.channel).toBe("webhook");
    expect(scope.from).toBe("facebook_lead_ads");
    expect(scope.event_id).toBe("real-id");
    expect(scope.windowText).toContain("spoofed");
    expect(scope.url).toBe("https://evil.test");
  });

  it("promotes only scalars under plain names, and truncates long values", () => {
    const scope = webhookTriggerScope({
      source: "bridge",
      data: {
        nested: { deep: "value" },
        list: [1, 2],
        nothing: null,
        count: 7,
        flag: true,
        "dotted.key": "unreachable",
        "spaced key": "unreachable",
        long: "x".repeat(900)
      }
    });
    // Numbers and booleans render as strings; objects, arrays, and null are
    // left to the flattened blob.
    expect(scope.count).toBe("7");
    expect(scope.flag).toBe("true");
    expect("nested" in scope).toBe(false);
    expect("list" in scope).toBe(false);
    expect("nothing" in scope).toBe(false);
    // `{{trigger.x}}` cannot address these, so promoting them is dead weight.
    expect("dotted.key" in scope).toBe(false);
    expect("spaced key" in scope).toBe(false);
    expect((scope.long as string).length).toBe(500);
  });

  it("caps how many payload keys a hostile payload can add", () => {
    const many: Record<string, unknown> = {};
    for (let i = 0; i < 200; i += 1) many[`k${i}`] = `v${i}`;
    const scope = webhookTriggerScope({ source: "bridge", eventId: "e", data: many });
    // 40 payload keys, plus the five the scope always carries.
    expect(Object.keys(scope).length).toBe(45);
    expect(scope.k0).toBe("v0");
    expect("k40" in scope).toBe(false);
  });
});

describe("calendarEventText", () => {
  it("renders every populated field as a labeled line, stripping description html", () => {
    const text = calendarEventText({
      id: "e1",
      title: "Roof estimate",
      description: "<p>Bring&nbsp;ladder</p>",
      location: "12 Main St",
      organizerEmail: "owner@biz.com",
      attendees: ["Jane <jane@x.com>", "bare@x.com"],
      startIso: "2026-07-09T14:00:00Z",
      endIso: "2026-07-09T15:00:00Z",
      calendar: "shared"
    });
    expect(text).toBe(
      [
        "title: Roof estimate",
        "starts: 2026-07-09T14:00:00Z",
        "ends: 2026-07-09T15:00:00Z",
        "location: 12 Main St",
        "organizer: owner@biz.com",
        "attendee: Jane <jane@x.com>",
        "attendee: bare@x.com",
        "description: Bring ladder"
      ].join("\n")
    );
  });
  it("keeps only the title line for a bare event", () => {
    expect(calendarEventText({ id: "e1", title: "Solo", calendar: "primary" })).toBe(
      "title: Solo"
    );
  });
});

describe("calendarTriggerScope", () => {
  it("tags the calendar channel and carries the event metadata keys", () => {
    const scope = calendarTriggerScope({
      id: "e1",
      title: "Estimate",
      description: "Details at https://leads.example/1",
      organizerEmail: "owner@biz.com",
      startIso: "2026-07-09T14:00:00Z",
      endIso: "2026-07-09T15:00:00Z",
      calendar: "primary"
    });
    expect(scope).toEqual({
      channel: "calendar",
      windowText:
        "title: Estimate\nstarts: 2026-07-09T14:00:00Z\nends: 2026-07-09T15:00:00Z\n" +
        "organizer: owner@biz.com\ndescription: Details at https://leads.example/1",
      url: "https://leads.example/1",
      from: "owner@biz.com",
      event_id: "e1",
      event_title: "Estimate",
      calendar: "primary",
      starts_at: "2026-07-09T14:00:00Z",
      ends_at: "2026-07-09T15:00:00Z"
    });
  });
  it("defaults from to empty, omits absent times, and bounds the title", () => {
    const scope = calendarTriggerScope({
      id: "e2",
      title: "t".repeat(400),
      calendar: "shared"
    });
    expect(scope.from).toBe("");
    expect(scope.url).toBeNull();
    expect("starts_at" in scope).toBe(false);
    expect("ends_at" in scope).toBe(false);
    expect((scope.event_title as string).length).toBe(300);
  });

  it("stores the event timezone, including UTC, and drops a blank one", () => {
    const zoned = calendarTriggerScope({
      id: "e4",
      title: "Call",
      calendar: "primary",
      timeZone: " America/Phoenix "
    });
    expect(zoned.event_timezone).toBe("America/Phoenix");
    const utc = calendarTriggerScope({
      id: "e5",
      title: "Call",
      calendar: "primary",
      timeZone: "UTC"
    });
    expect(utc.event_timezone).toBe("UTC");
    const blank = calendarTriggerScope({
      id: "e6",
      title: "Call",
      calendar: "primary",
      timeZone: "   "
    });
    expect("event_timezone" in blank).toBe(false);
  });
  it("caps windowText at the shared max", () => {
    const scope = calendarTriggerScope({
      id: "e3",
      title: "big",
      description: "x".repeat(EMAIL_WINDOW_TEXT_MAX + 100),
      calendar: "primary"
    });
    expect(scope.windowText.length).toBe(EMAIL_WINDOW_TEXT_MAX);
  });
});

describe("buildEmailThreadContext", () => {
  const prior = (from: string, snippet: string, extra: Record<string, unknown> = {}) => ({
    from,
    snippet,
    ...extra
  });

  it("returns empty when there is nothing to say", () => {
    expect(buildEmailThreadContext([])).toBe("");
    expect(buildEmailThreadContext([], "  ")).toBe("");
    expect(buildEmailThreadContext([prior("a@b.c", "   ")])).toBe("");
  });

  it("renders the relationship line and the history under their markers", () => {
    const block = buildEmailThreadContext(
      [
        prior("luis@agency.example.com", "Sending the playbook we discussed.", {
          date: "2026-11-18T10:00:00Z"
        }),
        prior("team@newcoworker.com", "Thanks, got it, will review.", {
          date: "2026-11-19T09:00:00Z",
          ours: true
        })
      ],
      "Luis Casas (luis@agency.example.com) is an existing contact."
    );
    const lines = block.split("\n");
    expect(lines[0]).toBe(
      `${EMAIL_RELATIONSHIP_MARKER} Luis Casas (luis@agency.example.com) is an existing contact.`
    );
    expect(lines[1]).toBe(EMAIL_THREAD_HISTORY_MARKER);
    expect(lines[2]).toBe("2026-11-18 luis@agency.example.com: Sending the playbook we discussed.");
    // Our own sent mail reads as "us", so the model sees the turn-taking.
    expect(lines[3]).toBe("2026-11-19 us: Thanks, got it, will review.");
  });

  it("keeps only the newest prior messages", () => {
    const many = Array.from({ length: 6 }, (_, i) =>
      prior(`s${i}@x.com`, `message ${i}`)
    );
    const block = buildEmailThreadContext(many);
    expect(block).toContain("message 2");
    expect(block).toContain("message 5");
    expect(block).not.toContain("message 0");
    expect(block).not.toContain("message 1");
  });

  it("drops the oldest history lines first when over budget, never the relationship line", () => {
    const rel = "A known sender is an existing contact.";
    const many = Array.from({ length: 4 }, (_, i) =>
      prior(`s${i}@x.com`, "x".repeat(400))
    );
    const block = buildEmailThreadContext(many, rel);
    expect(block.length).toBeLessThanOrEqual(EMAIL_THREAD_CONTEXT_MAX);
    expect(block).toContain(`${EMAIL_RELATIONSHIP_MARKER} ${rel}`);
    // At least the newest line survives: the hint is useless if the latest
    // turn is the one that got cut.
    expect(block).toContain("s3@x.com:");
  });

  it("shifts history lines away one by one when the relationship line alone busts the budget", () => {
    // Four snippets cap at 200 chars each, so history alone can never bust
    // the 1200-char budget; only an over-long relationship line can. The
    // loop must still drop history first, oldest first, and the hard slice
    // is what finally caps the relationship line itself.
    const rel = `A very well known sender: ${"detail ".repeat(300)}`;
    const block = buildEmailThreadContext(
      [prior("s0@x.com", "first turn"), prior("s1@x.com", "second turn")],
      rel
    );
    expect(block.length).toBeLessThanOrEqual(EMAIL_THREAD_CONTEXT_MAX);
    expect(block.startsWith(`${EMAIL_RELATIONSHIP_MARKER} `)).toBe(true);
    expect(block).not.toContain("first turn");
    expect(block).not.toContain("second turn");
    expect(block).not.toContain(EMAIL_THREAD_HISTORY_MARKER);
  });

  it("reads a blank sender as unknown", () => {
    const block = buildEmailThreadContext([prior("   ", "Hello there.")]);
    expect(block).toBe("[thread history]\n(unknown): Hello there.");
  });

  it("collapses whitespace and caps one snippet", () => {
    const block = buildEmailThreadContext([
      prior("a@b.c", "hello\n\n   world  ".concat(" y".repeat(300)))
    ]);
    expect(block).toContain("hello world");
    expect(block.length).toBeLessThanOrEqual(EMAIL_THREAD_CONTEXT_MAX);
    expect(block).not.toContain("\n\n");
  });
});

describe("formatRelationshipHint", () => {
  it("says nothing for a stranger with no history", () => {
    expect(
      formatRelationshipHint({ senderEmail: "new@example.com", priorInboundCount: 0 })
    ).toBe("");
    expect(
      formatRelationshipHint({ senderEmail: "  ", priorInboundCount: 3 })
    ).toBe("");
  });

  it("calls inbound-only history a one-way sender, never exchanged", () => {
    const hint = formatRelationshipHint({
      senderEmail: "billing@example.com",
      priorInboundCount: 4,
      priorOutboundCount: 0,
      weReplied: false,
      lastDate: "2026-11-18T10:00:00Z"
    });
    expect(hint).toBe(
      "billing@example.com has sent us 4 prior emails, most recent 2026-11-18; we have not replied to this sender. One-way sender, not an active two-way conversation."
    );
    expect(hint).not.toContain("exchanged");
    expect(hint).not.toContain("follow-up");
  });

  it("uses the singular for one prior inbound email from a one-way sender", () => {
    expect(
      formatRelationshipHint({ senderEmail: "billing@example.com", priorInboundCount: 1 })
    ).toBe(
      "billing@example.com has sent us 1 prior email; we have not replied to this sender. One-way sender, not an active two-way conversation."
    );
  });

  it("keeps the exchanged wording when we have sent to the sender", () => {
    expect(
      formatRelationshipHint({
        senderEmail: "luis@agency.example.com",
        priorInboundCount: 2,
        priorOutboundCount: 1,
        lastDate: "2026-11-19T15:02:00Z"
      })
    ).toBe(
      "We have exchanged 3 prior emails with luis@agency.example.com, most recent 2026-11-19. This is a follow-up, not a first contact."
    );
  });

  it("keeps the exchanged wording on a thread reply alone", () => {
    expect(
      formatRelationshipHint({
        senderEmail: "luis@agency.example.com",
        priorInboundCount: 1,
        weReplied: true
      })
    ).toBe(
      "We have exchanged 1 prior email with luis@agency.example.com. This is a follow-up, not a first contact."
    );
  });

  it("names an existing contact we have replied to, with the total count", () => {
    expect(
      formatRelationshipHint({
        senderEmail: "luis@agency.example.com",
        contactName: "Luis Casas",
        priorInboundCount: 10,
        priorOutboundCount: 2,
        lastDate: "2026-11-19T15:02:00Z"
      })
    ).toBe(
      "Luis Casas (luis@agency.example.com) is an existing contact with 12 prior emails, most recent 2026-11-19. Treat this as a message from someone we already work with, not a first contact."
    );
  });

  it("names an existing contact and says we have not replied when one-way", () => {
    expect(
      formatRelationshipHint({
        senderEmail: "luis@agency.example.com",
        contactName: "Luis Casas",
        priorInboundCount: 1
      })
    ).toBe(
      "Luis Casas (luis@agency.example.com) is an existing contact with 1 prior email; we have not replied to this sender. Treat this as a message from someone we already work with, not a first contact."
    );
  });

  it("names an existing contact with no mail on file", () => {
    expect(
      formatRelationshipHint({
        senderEmail: "luis@agency.example.com",
        contactName: "Luis Casas",
        priorInboundCount: 0
      })
    ).toContain("is an existing contact.");
  });

  it("still names an existing contact when the contacts row has no name", () => {
    expect(
      formatRelationshipHint({
        senderEmail: "luis@agency.example.com",
        contactName: null,
        hasContact: true,
        priorInboundCount: 0
      })
    ).toBe(
      "luis@agency.example.com is an existing contact. Treat this as a message from someone we already work with, not a first contact."
    );
    expect(
      formatRelationshipHint({
        senderEmail: "luis@agency.example.com",
        contactName: null,
        hasContact: true,
        priorInboundCount: 3,
        weReplied: true,
        lastDate: "2026-11-19T15:02:00Z"
      })
    ).toBe(
      "luis@agency.example.com is an existing contact with 3 prior emails, most recent 2026-11-19. Treat this as a message from someone we already work with, not a first contact."
    );
  });
});

describe("emailTriggerScope: prior thread context", () => {
  const base = {
    id: "m-ctx",
    fromEmail: "luis@agency.example.com",
    subject: "Re: [Contact form] Quick idea",
    bodyText: "Following up on the playbook I sent.",
    threadId: "t-luis"
  };

  it("prepends the context so the newest message stays last", () => {
    const context = buildEmailThreadContext(
      [{ from: "luis@agency.example.com", snippet: "Sending the playbook." }],
      "Luis Casas is an existing contact."
    );
    const scope = emailTriggerScope({ ...base, threadContext: context });
    expect(scope.windowText.startsWith(context)).toBe(true);
    expect(scope.windowText).toContain("Re: [Contact form] Quick idea");
    expect(scope.windowText).toContain("Following up on the playbook I sent.");
    // The newest message is AFTER the context, so the classify tail clip
    // keeps it.
    expect(scope.windowText.indexOf("Following up")).toBeGreaterThan(
      scope.windowText.indexOf(context)
    );
    expect(scope.thread_context).toBe(context);
  });

  it("keeps the whole scope within the window max, paying for context out of the body", () => {
    const scope = emailTriggerScope({
      ...base,
      bodyText: "y".repeat(EMAIL_WINDOW_TEXT_MAX),
      threadContext: buildEmailThreadContext([
        { from: "luis@agency.example.com", snippet: "Sending the playbook." }
      ])
    });
    expect(scope.windowText.length).toBe(4000);
    // The subject still leads the body block, and the context is intact.
    expect(scope.windowText).toContain("[thread history]");
    expect(scope.windowText).toContain("Re: [Contact form] Quick idea");
  });

  it("keeps context, subject and body start inside the classify tail clip", () => {
    // Bugbot, PR #2298 round 4: emailTriggerScope budgeted context + body
    // against 6000 chars while buildClassifyPrompt keeps only the last
    // 4000, so a long newest message dropped [relationship], [thread
    // history], the subject and the start of the body from the classify
    // prompt. The whole window must fit the clip: context first, then the
    // newest subject and start of body, markers last.
    const context = buildEmailThreadContext(
      [{ from: "luis@agency.example.com", snippet: "Sending the playbook." }],
      "Luis Casas is an existing contact."
    );
    const scope = emailTriggerScope({
      ...base,
      threadContext: context,
      bodyText: "y".repeat(EMAIL_WINDOW_TEXT_MAX),
      weRepliedOnThread: true,
      outreachReply: true
    });
    // 4000 is the classify clip (EMAIL_CLASSIFY_WINDOW_MAX in
    // trigger-eval.ts, buildClassifyPrompt's default maxChars).
    expect(scope.windowText.length).toBeLessThanOrEqual(4000);
    // Apply the same tail clip classify uses: the context, the newest
    // subject and the start of the body must survive it, markers last.
    const clipped = scope.windowText.slice(-4000);
    expect(clipped).toContain("[relationship]");
    expect(clipped).toContain("[thread history]");
    expect(clipped).toContain("Re: [Contact form] Quick idea");
    expect(clipped).toContain("yyyy");
    expect(String(scope.windowText).trimEnd().endsWith(OUTREACH_REPLY_MARKER)).toBe(true);
    expect(String(scope.windowText)).toContain(EMAIL_THREAD_REPLY_MARKER);
  });

  it("keeps the markers last, after the context and the body", () => {
    const scope = emailTriggerScope({
      ...base,
      threadContext: buildEmailThreadContext([
        { from: "luis@agency.example.com", snippet: "Sending the playbook." }
      ]),
      weRepliedOnThread: true
    });
    expect(scope.thread_has_our_reply).toBe("yes");
    expect(String(scope.windowText).trimEnd().endsWith(EMAIL_THREAD_REPLY_MARKER)).toBe(true);
  });

  it("reads the url from the newest message, not from the context", () => {
    const scope = emailTriggerScope({
      ...base,
      bodyText: "No link here.",
      threadContext: buildEmailThreadContext([
        { from: "luis@agency.example.com", snippet: "See https://old.example.com/playbook" }
      ])
    });
    expect(scope.url).toBeNull();
  });

  it("carries the newest message on its own key, without the context or the markers", () => {
    // The key trigger conditions test against: a keyword in the prior
    // thread, or in the relationship hint, must not satisfy a condition
    // the new mail does not (NCPO review of #2298).
    const scope = emailTriggerScope({
      ...base,
      threadContext: buildEmailThreadContext(
        [{ from: "luis@agency.example.com", snippet: "Our pricing is $100/week." }],
        "Luis Casas is an existing contact."
      ),
      weRepliedOnThread: true
    });
    expect(scope.newestText).toBe(
      "Re: [Contact form] Quick idea\nFollowing up on the playbook I sent."
    );
    expect(scope.newestText).not.toContain("pricing");
    expect(scope.newestText).not.toContain(EMAIL_THREAD_REPLY_MARKER);
    expect(
      evaluateTriggerConditions(
        [{ type: "contains", value: "pricing" }],
        scope.windowText,
        "luis@agency.example.com",
        undefined,
        undefined,
        scope.newestText
      )
    ).toBe(false);
  });

  it("keeps newestText and url at the 6000-char window max, even with heavy thread history", () => {
    // Loupe, PR #2298 round 6: the round-4 fix budgeted the whole window
    // against the 4000-char classify clip, so bodyWindow (and therefore
    // newestText and url) shrank from 6000 for every email flow, and the
    // cutoff moved with how much thread history was found. The 4000 budget
    // applies only to the classify-facing windowText; conditions and url
    // read the newest message at EMAIL_WINDOW_TEXT_MAX.
    const context = buildEmailThreadContext(
      [
        { from: "luis@agency.example.com", snippet: "Sending the playbook. ".repeat(10) },
        { from: "luis@agency.example.com", snippet: "Here is the pricing sheet. ".repeat(8) },
        { from: "luis@agency.example.com", snippet: "Let me know what you think. ".repeat(7) },
        { from: "luis@agency.example.com", snippet: "Following up again. ".repeat(9) }
      ],
      "Luis Casas is an existing contact."
    );
    const scope = emailTriggerScope({
      ...base,
      threadContext: context,
      bodyText:
        "x".repeat(4500) +
        "\nThe keyword is PRICING-KEYWORD and the link is https://example.com/deep-link"
    });
    // The keyword and the link sit beyond 4000 chars into the newest
    // message, past the classify budget, but inside the 6000-char window.
    expect(scope.newestText).toContain("PRICING-KEYWORD");
    expect(scope.url).toBe("https://example.com/deep-link");
    expect(
      evaluateTriggerConditions(
        [{ type: "contains", value: "PRICING-KEYWORD" }],
        scope.windowText,
        "luis@agency.example.com",
        undefined,
        undefined,
        scope.newestText
      )
    ).toBe(true);
    expect(
      evaluateTriggerConditions(
        [{ type: "has_url" }],
        scope.windowText,
        "luis@agency.example.com",
        undefined,
        undefined,
        scope.newestText
      )
    ).toBe(true);
    // The classify-facing window is still capped at 4000: the keyword and
    // the link are NOT in windowText.
    expect(scope.windowText.length).toBeLessThanOrEqual(4000);
    expect(scope.windowText).not.toContain("PRICING-KEYWORD");
    expect(scope.windowText).not.toContain("https://example.com/deep-link");
  });

  it("omits thread_context when there is no context", () => {
    const scope = emailTriggerScope({ ...base });
    expect("thread_context" in scope).toBe(false);
  });
});
