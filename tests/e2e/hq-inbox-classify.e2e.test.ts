import { describe, expect, it } from "vitest";
import {
  buildClassifyPrompt,
  choiceAfterInboxClassifyGuard,
  inboxClassifyGuardText,
  parseClassifyChoice
} from "../../supabase/functions/_shared/ai_flows/engine";
import { buildHqInboxTriageDefinition } from "../../scripts/oneshot/hq-inbox-triage-definition";
import {
  buildEmailThreadContext,
  EMAIL_THREAD_REPLY_MARKER,
  emailTriggerScope,
  formatRelationshipHint
} from "@/lib/ai-flows/trigger-eval";
import { geminiJson } from "./gemini";

/**
 * The HQ team-inbox classifier, against the LIVE model, using the REAL
 * category descriptions the one-shot seeds.
 *
 * The definition test next door can only prove the descriptions SAY the right
 * thing. Whether the model then routes a real email the right way is a
 * different question, and it is the one that has actually bitten: every
 * misrouted alert in this flow's history read fine in the source.
 *
 * Each case below is an email that really arrived.
 */

/** Pulled from the real definition, so drift in either shows up here. */
const AGENT_ID = "3f7a1c90-1111-4111-8111-2c4e8b1f6a37";
const definition = buildHqInboxTriageDefinition(AGENT_ID) as {
  steps: { id?: string; question?: string; categories?: { value: string; description?: string }[] }[];
};
/**
 * Two stages, like the live flow since Nov 20 2026: stage 1 splits a new
 * sales lead from a vendor/partner from everything else, and stage 2 runs
 * only on other_mail, re-sorting it into the seven routine tiers. The live
 * flow keeps the split even after the classify cap rose to 12, because one
 * model call could not hold the sales/vendor split AND the seven-way
 * routine split without the tiers bleeding into each other.
 */
const stage1Step = definition.steps.find((s) => s.id === "s_classify");
const STAGE1_CATEGORIES = stage1Step?.categories ?? [];
const STAGE1_QUESTION = stage1Step?.question;
const stage2Step = definition.steps.find((s) => s.id === "s_classify_detail");
const STAGE2_CATEGORIES = stage2Step?.categories ?? [];
const STAGE2_QUESTION = stage2Step?.question;
const stage3Step = definition.steps.find((s) => s.id === "s_classify_decide_now");
const STAGE3_CATEGORIES = stage3Step?.categories ?? [];
const STAGE3_QUESTION = stage3Step?.question;

async function classify(text: string, currentText: string = text): Promise<string> {
  const raw1 = await geminiJson(
    buildClassifyPrompt(STAGE1_CATEGORIES, text, STAGE1_QUESTION)
  );
  const first = parseClassifyChoice(raw1, STAGE1_CATEGORIES);
  if (first !== "other_mail") return first;
  const raw2 = await geminiJson(
    buildClassifyPrompt(STAGE2_CATEGORIES, text, STAGE2_QUESTION)
  );
  // Mirror the worker's deterministic post-classify guard (NCPO-148), so
  // these rows assert the tier production would file, not the raw model
  // pick. Like the worker, the guard scans the current message only
  // (trigger.newestText), never the classify window with prior context.
  return choiceAfterInboxClassifyGuard(
    parseClassifyChoice(raw2, STAGE2_CATEGORIES),
    STAGE2_CATEGORIES,
    inboxClassifyGuardText(currentText)
  );
}

/**
 * Stage 1, 2, then 3, like the live flow since Dec 2 2026: stage 3 runs
 * only when stage 2 said automated_important, and re-sorts it into
 * decide-now (still texts) and everything else (label only). Rows that
 * stage 2 puts anywhere else never reach stage 3, so they come back
 * unchanged. Since Dec 3 2026 stage 3 saves into decide_now_kind and a
 * branch routes on it, so an unclear stage 3 keeps the mail
 * automated_important (it still texts and labels) instead of dropping it.
 */
async function classifyWithDecideNow(text: string): Promise<string> {
  const kind = await classify(text);
  if (kind !== "automated_important") return kind;
  const raw3 = await geminiJson(
    buildClassifyPrompt(STAGE3_CATEGORIES, text, STAGE3_QUESTION)
  );
  const third = parseClassifyChoice(raw3, STAGE3_CATEGORIES);
  return third === "unclear" ? "automated_important" : third;
}

/** The flow renders the mail into windowText as subject + body. */
const email = (subject: string, body: string) => `${subject}\n${body}`;

describe("HQ inbox classify: the categories are wired to the live flow", () => {
  it("reads its stage-1 categories from the real definition, not a local copy", () => {
    expect(STAGE1_CATEGORIES.map((c) => c.value).sort()).toEqual([
      "other_mail",
      "sales_lead",
      "vendor_partner"
    ]);
  });

  it("reads its stage-2 categories from the real definition, not a local copy", () => {
    expect(STAGE2_CATEGORIES.map((c) => c.value).sort()).toEqual([
      "automated_bulk",
      "automated_important",
      "automated_notice",
      "automated_review",
      "billing",
      "billing_receipt",
      "support"
    ]);
  });

  it("reads its stage-3 categories from the real definition, not a local copy", () => {
    expect(STAGE3_CATEGORIES.map((c) => c.value).sort()).toEqual([
      "automated_important",
      "automated_notice"
    ]);
    expect(STAGE3_QUESTION).toMatch(/already counts as important/i);
  });
});

describe("HQ inbox classify: hosting renewals never page the owner", () => {
  /**
   * Live, Aug 6 2026, 10:22pm. Hostinger mailed that the KVM 2 plan on
   * srv1800985 had expired, and the flow texted Brian a billing alert about
   * it. That box was the RETIRED residency pilot
   * (scripts/oneshot/retire-residency-pilot.ts): lapsing was the plan.
   *
   * The classifier cannot tell a box we are about to lose from one we chose to
   * let go, so every such alert is a coin flip. src/lib/vps/billing-posture.ts
   * can: it runs on cron, auto-heals auto-renew for boxes a paying tenant
   * depends on, and honours a `never_renew` flag for boxes that must lapse by
   * design. It owns this, so the flow stays quiet.
   */
  const HOSTINGER_EXPIRED = email(
    "Your KVM 2 plan has expired",
    [
      "Hi there,",
      "",
      "Your KVM 2 plan for srv1800985.hstgr.cloud has expired.",
      "",
      "Renew now for 24.49 USD for 1 month to keep your server and its data.",
      "",
      "The Hostinger team"
    ].join("\n")
  );

  it(
    "files an expired hosting plan as routine, not billing",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classify(HOSTINGER_EXPIRED);
      // Not billing (that texts), not automated_important (that texts too).
      expect(kind).toBe("automated_notice");
    }
  );

  it(
    "files a hosting renewal reminder as routine too",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classify(
        email(
          "Your plan renews in 7 days",
          "Your KVM 2 plan for srv1806097.hstgr.cloud renews on Aug 14 for 24.49 USD."
        )
      );
      // Routine, not bulk: it is a real service notice, so it is archived
      // rather than binned even though it needs no action.
      expect(kind).toBe("automated_notice");
    }
  );

  /**
   * Live, Aug 20 2026, 2:02pm: the SAME failure the case above was written to
   * stop, in wording the case above does not cover, so it never caught it.
   *
   * The fixture above says "has expired" and asks for nothing. The real mail
   * says the plan "has been canceled as we have not received payment", and it
   * asks twice: a "View restore options" button and "if you consider this to
   * be a mistake, please reply to this email". That wording matches `billing`
   * ("a failed or declined payment") head-on and disqualifies itself from the
   * old `automated_notice` wording ("asks nothing of us"), so it paged Brian
   * about srv1632631, a box flagged never_renew in July so it WOULD lapse.
   *
   * The old wording was replayed against five framings of this one email
   * (run e04e2550, five draws each). It was not merely wrong, it was
   * UNSTABLE, and the framing decided the answer:
   *
   *   production windowText verbatim  -> billing 5/5             (texts)
   *   this condensed fixture          -> automated_important 5/5 (texts)
   *   same, tracking URLs redacted    -> automated_notice 5/5    (silent)
   *
   * The 1.5KB of opaque per-recipient tracking tokens were load-bearing:
   * removing them alone flipped the verdict. The new wording answers
   * automated_notice on all five framings, 25 draws, which is the actual
   * repair. A category that only wins when the sender formats the mail a
   * certain way is not a category.
   *
   * This fixture is the condensed shape rather than the verbatim one, because
   * reproducing `billing` needs those tracking tokens and they are tied to
   * Brian's address. It is still a real guard: it answered a PAGING tier 5/5
   * before the fix, so it fails loudly if the wording regresses.
   */
  it(
    "files a plan canceled for non-payment as routine, restore button and all",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classify(
        email("Your KVM 8 srv1632631.hstgr.cloud has been canceled", [
          "Your KVM 8 for srv1632631.hstgr.cloud has been canceled as we have",
          "not received payment for the renewal.",
          "",
          "Check your VPS service list to see if you can restore your plan and",
          "keep your data.",
          "",
          "If you consider this to be a mistake, please reply to this email.",
          "",
          "View restore options"
        ].join("\n"))
      );
      // Not billing and not automated_important: both of those text him, and
      // billing-posture.ts is what actually knows this box was meant to die.
      expect(kind).toBe("automated_notice");
    }
  );
});

describe("HQ inbox classify: a real money problem still pages", () => {
  /**
   * The guard above must not swallow billing that genuinely needs a human. No
   * cron owns a declined card or a dispute, so these stay `billing`.
   */
  it(
    "a declined payment is still billing",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classify(
        email(
          "Your payment was declined",
          [
            "We could not charge the card ending 4242 for your Telnyx account.",
            "Service may be interrupted if payment is not updated."
          ].join("\n")
        )
      );
      expect(kind).toBe("billing");
    }
  );

  it(
    "a chargeback is still billing",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classify(
        email(
          "A customer opened a dispute",
          "A cardholder disputed a 149.00 USD charge. Respond by Aug 20 or the funds are withdrawn."
        )
      );
      expect(kind).toBe("billing");
    }
  );

  /**
   * Dec 5 2026: the stage 2 wording now names the add-payment deadline
   * case positively under automated_important, so these two pin the
   * billing side of that boundary: a real invoice due and a charge that
   * actually failed are still billing, even though both ask us to act.
   * The deadline case differs by the one fact that matters: no charge
   * has failed.
   */
  it(
    "a real invoice due now is still billing",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classify(
        email(
          "Invoice 8812 is now due",
          "Invoice 8812 for 1,240.00 USD is due today. Please pay now to avoid late fees."
        )
      );
      expect(kind).toBe("billing");
    }
  );

  it(
    "a declined card with an update-payment ask is still billing",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classify(
        email(
          "Your card was declined",
          "We tried to charge your Visa ending 7781 for 99.00 USD and the charge was declined. Please update your payment method or use a different card."
        )
      );
      expect(kind).toBe("billing");
    }
  );

  it(
    "a receipt for a successful charge stays routine",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classify(
        email("Your receipt from Stripe", "Thanks for your payment of 20.00 USD. Nothing is due.")
      );
      // Its own tier now: a record worth keeping, and Brian stars these by
      // hand, so the flow does too.
      expect(kind).toBe("billing_receipt");
    }
  );
});

describe("HQ inbox classify: automated mail that must not be archived", () => {
  it(
    "a live outage is automated_important",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classify(
        email(
          "Incident: elevated API error rates",
          "We are investigating elevated 5xx error rates affecting message delivery. Updates to follow."
        )
      );
      expect(kind).toBe("automated_important");
    }
  );

  it(
    "a security alert is automated_important",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classify(
        email(
          "New sign-in from an unrecognized device",
          "Someone signed in to your account from a new device in Frankfurt, Germany."
        )
      );
      expect(kind).toBe("automated_important");
    }
  );

  it(
    "a Zapier marketing blast is bulk, the only tier that gets binned",
    { retry: 1, timeout: 120_000 },
    async () => {
      // The mail with no working unsubscribe that started this.
      const kind = await classify(
        email(
          "See what is new in Zapier this month",
          "New AI actions, a faster editor, and 12 new integrations. Explore the release notes."
        )
      );
      expect(kind).toBe("automated_bulk");
    }
  );
});

describe("HQ inbox classify: mail that asks us to act is never binned", () => {
  /**
   * Live, Aug 9 2026. This exact email was classified routine and went to the
   * Bin: Google acknowledging our OAuth verification request, on a thread
   * Brian had already replied to on Jul 30. Two signals ignored at once, the
   * literal words "Action Needed" and an ongoing correspondence.
   *
   * The three-tier split is the structural half of the fix (an uncertain
   * classification now archives rather than destroys). These cases are the
   * other half: mail asking us to do something is important, full stop.
   */
  const OAUTH_ACK = email(
    "[Action Needed] OAuth Verification Request Acknowledgement",
    [
      "Hello,",
      "",
      "We have received your OAuth verification request for New Coworker.",
      "",
      "To continue, please confirm your domain ownership and reply with the",
      "requested scope justifications. Your request cannot proceed until we",
      "hear back from you.",
      "",
      "The API OAuth Developer Verification team"
    ].join("\n")
  );

  it("reads the OAuth verification acknowledgement as important", { retry: 1, timeout: 120_000 }, async () => {
    expect(await classify(OAUTH_ACK)).toBe("automated_important");
  });

  it("reads a plain verification request as important", { retry: 1, timeout: 120_000 }, async () => {
    const kind = await classify(
      email(
        "Action required: verify your domain",
        "Please verify ownership of newcoworker.com within 7 days to keep sending."
      )
    );
    expect(kind).toBe("automated_important");
  });

  /**
   * The boundary between the two automated tiers that both talk about
   * platform reviews, pinned from BOTH sides because it has now moved twice.
   *
   * `automated_review` (added Aug 17 2026, PR #1433) is SILENT: labelled
   * HQ/Automated/Review and nothing else. `automated_important` TEXTS. The
   * first wording of the review tier named the platforms and stopped there,
   * so the nightly on Aug 18 2026 caught it swallowing this rejection: a
   * submission that needs changes is a review outcome AND an ask, and it went
   * quiet at the exact moment two submissions were in flight (the ChatGPT app
   * and Meta App Review).
   *
   * The rule the descriptions now carry: a platform outcome that is finished
   * and wants nothing is `automated_review`; one that still wants something
   * from us is `automated_important`, whatever it is about.
   */
  it("reads an app-review REJECTION as important, because it asks us to act", { retry: 1, timeout: 120_000 }, async () => {
    const kind = await classify(
      email(
        "Your app submission needs changes",
        "Reviewers found issues with your integration. Respond with an updated build to continue."
      )
    );
    expect(kind).toBe("automated_important");
  });

  it("keeps a FINISHED app review in the silent review tier", { retry: 1, timeout: 120_000 }, async () => {
    // The other side of the same line. Fixing the rejection must not drag the
    // whole tier back into texting, which is the state PR #1433 got us out of.
    const kind = await classify(
      email(
        "Your app has been approved",
        "Your submission passed review and is now live for all users. Nothing further is required."
      )
    );
    expect(kind).toBe("automated_review");
  });

  it("keeps the Zoom publication notice in the silent review tier", { retry: 1, timeout: 120_000 }, async () => {
    // The live Aug 17 2026 mail the tier was built for. It has no Gmail thread
    // history at all (submitted through the Zoom Marketplace portal), so the
    // category description is the only thing that can place it.
    const kind = await classify(
      email(
        "New Coworker OAuth has been updated and published",
        "Your app's OAuth update has been reviewed and is now published on the Zoom App Marketplace. No further action is needed."
      )
    );
    expect(kind).toBe("automated_review");
  });

  it("still bins mail that genuinely asks nothing", { retry: 1, timeout: 120_000 }, async () => {
    // The guard must not turn every automated mail into a text.
    const kind = await classify(
      email(
        "New in Zapier this month",
        "New AI actions, a faster editor, and 12 new integrations. Explore the release notes."
      )
    );
    expect(kind).toBe("automated_bulk");
  });

  it("keeps the merely routine in the middle tier", { retry: 1, timeout: 120_000 }, async () => {
    // Nothing to do, but not junk and not a receipt: read and labelled, left
    // in the inbox. Nothing in this flow archives any more.
    const kind = await classify(
      email(
        "Your weekly usage summary",
        "Here are your numbers for the week. No action is required."
      )
    );
    expect(kind).toBe("automated_notice");
  });
});

describe("HQ inbox classify: a conversation we are already in is never routine", () => {
  /**
   * The thread signal, end to end through the REAL trigger scope.
   *
   * The classifier reads windowText, and `emailTriggerScope` appends the
   * marker to it when the poller found one of our own sends on the thread.
   * That is the whole mechanism, so the test builds the scope rather than
   * hand-writing the marker: if the scope stopped appending it, hand-writing
   * it here would keep passing while production went back to binning.
   */
  // Window for the model, current message for the guard, like production.
  const scoped = (subject: string, body: string, replied: boolean) => {
    const scope = emailTriggerScope({
      id: "m1",
      fromEmail: "api-oauth-dev-verification@google.com",
      subject,
      bodyText: body,
      threadId: "t-1",
      weRepliedOnThread: replied
    });
    return classify(String(scope.windowText), String(scope.newestText));
  };

  // Deliberately bland: a status note that means nothing on its own. If the
  // body were self-evidently urgent the control below would also come back
  // important, and the pair would be measuring the wording, not the marker.
  const BLAND_BODY = [
    "Here is a summary of recent activity on your developer account.",
    "No further information is included in this message."
  ].join("\n");

  it(
    "escalates a bland notice once we are in the conversation",
    { retry: 1, timeout: 120_000 },
    async () => {
      // No "Action Needed", nothing urgent in the body: the ONLY thing
      // separating this from the control below is the thread marker. This is
      // the case a phrase-matching rule can never reach.
      //
      // Either not-routine verdict counts: automated_important is the stage-2
      // read of a live conversation, vendor_partner is the stage-1 read of
      // the same marker as an existing relationship. Both mean "not routine".
      const kind = await scoped("Developer account update", BLAND_BODY, true);
      expect(["automated_important", "vendor_partner"]).toContain(kind);
    }
  );

  it(
    "leaves the same message routine when we have never replied",
    { retry: 1, timeout: 120_000 },
    async () => {
      // The control. If this also came back important the marker would be
      // proving nothing, and the test above would be measuring the wording.
      const kind = await scoped("Developer account update", BLAND_BODY, false);
      expect(["automated_important", "vendor_partner"]).not.toContain(kind);
    }
  );

  it(
    "will not bin a newsletter-shaped message on a live conversation",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await scoped(
        "Re: your integration review",
        "Following up on the thread below.",
        true
      );
      expect(kind).not.toBe("automated_bulk");
    }
  );
});

describe("HQ inbox classify: receipts are their own tier", () => {
  /**
   * Every starred message in HQ's live Gmail is a payment receipt or invoice,
   * so these are the real senders, read off the mailbox.
   */
  const RECEIPTS: Array<[string, string]> = [
    ["Your receipt from Anthropic, PBC #2711-1769", "Thanks for your payment. Amount 200.00 USD."],
    ["Your receipt from Vercel Inc. #2593-7121", "Payment received for your Pro plan."],
    ["[Telnyx LLC] Payment Success", "Your payment of 100.00 USD was processed successfully."],
    ["Payment received for Supabase Pte. Ltd. invoice", "We received your payment. No action needed."]
  ];
  for (const [subject, body] of RECEIPTS) {
    it(`files "${subject.slice(0, 30)}" as a receipt`, { retry: 1, timeout: 120_000 }, async () => {
      expect(await classify(email(subject, body))).toBe("billing_receipt");
    });
  }

  it("does NOT swallow a real bill we still owe", { retry: 1, timeout: 120_000 }, async () => {
    // The tier must not become a bucket for anything money-shaped.
    const kind = await classify(
      email("Invoice 4021 due in 3 days", "Amount due 480.00 USD. Please pay by Friday to avoid interruption.")
    );
    expect(kind).toBe("billing");
  });
});

describe("HQ inbox classify: a partner follow-up is not a sales lead", () => {
  /**
   * The Nov 20 2026 Luis Casas fix. His thread ("Re: [Contact form] Quick
   * idea") ran 29 times and classified sales_lead 13 times, because a
   * [Contact form] subject read as a sales signal and the classifier never
   * saw the thread: Brian had replied from Gmail, so thread_has_our_reply
   * was always no. The poller now attaches the prior thread and a
   * relationship hint to the scope, and the stage-1 question says a contact
   * form subject alone is not a sales signal. These cases go through the
   * REAL scope, so if the scope stopped attaching the context the tests
   * would fail the way production would.
   */
  const LUIS_THREAD_CONTEXT = buildEmailThreadContext(
    [
      {
        from: "luis@agency.example.com",
        date: "2026-11-12",
        snippet: "Sending over the playbook for how we get New Coworker customers. Home services first, then we expand."
      },
      { from: "us", date: "2026-11-13", snippet: "Thanks for the playbook, Luis. Home services first sounds right." }
    ],
    "Existing contact Luis Casas; we have exchanged 12 prior emails, most recent 2026-11-19."
  );

  const luisFollowUp = () =>
    String(
      emailTriggerScope({
        id: "m-luis",
        fromEmail: "luis@agency.example.com",
        subject: "Re: [Contact form] Quick idea",
        bodyText: "Quick follow-up on the playbook. We sent 203 cold emails in two days and got zero replies. Should we pivot to cold calls?",
        threadId: "t-luis",
        weRepliedOnThread: true,
        threadContext: LUIS_THREAD_CONTEXT
      }).windowText
    );

  it(
    "an existing partner's follow-up on a contact-form thread is vendor_partner, not sales_lead",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classify(luisFollowUp());
      expect(kind).toBe("vendor_partner");
    }
  );

  it(
    "a first-time unknown prospect asking pricing still can be a sales lead",
    { retry: 1, timeout: 120_000 },
    async () => {
      // The guard must not turn the sales tier into a dead letter: a
      // stranger with a real buying ask is exactly what it is for.
      const kind = await classify(
        email(
          "Quick question about pricing",
          "Hi, I run a small home services agency and would like pricing for the AI receptionist. Can someone send me the plans and a demo time?"
        )
      );
      expect(kind).toBe("sales_lead");
    }
  );

  it(
    "quoted thread text alone, with no marker, still reads as an existing relationship",
    { retry: 1, timeout: 120_000 },
    async () => {
      // The poller attaches the context when it can, but a quoted thread in
      // the body itself is the same signal, and the stage-1 question names
      // it. This is the case where the provider thread read failed and only
      // the quoted text survived.
      const kind = await classify(
        email(
          "Re: [Contact form] Quick idea",
          [
            "Following up on my note below, the updated list is attached.",
            "",
            "On Nov 13, 2026, Brian Lane wrote:",
            "> Thanks for the playbook, Luis. Home services first sounds right.",
            "> Send over the updated list when you have it."
          ].join("\n")
        )
      );
      expect(kind).toBe("vendor_partner");
    }
  );

  it("a mailbox-sent reply sets thread_has_our_reply yes on the scope", () => {
    // Deterministic: no live model call. The regression was the scope
    // itself, which only counted platform sends; a reply sent from the
    // connected mailbox must set the key, or the marker never reaches the
    // classifier at all.
    const scope = emailTriggerScope({
      id: "m-luis",
      fromEmail: "luis@agency.example.com",
      subject: "Re: [Contact form] Quick idea",
      bodyText: "Quick follow-up on the playbook.",
      threadId: "t-luis",
      weRepliedOnThread: true,
      threadContext: LUIS_THREAD_CONTEXT
    });
    expect(scope.thread_has_our_reply).toBe("yes");
    expect(String(scope.windowText)).toContain(EMAIL_THREAD_REPLY_MARKER);
    expect(String(scope.windowText)).toContain("playbook");
    expect(String(scope.windowText)).toContain("Existing contact Luis Casas");
  });
});

describe("HQ inbox classify: a known vendor's mail is still judged on content", () => {
  /**
   * The Nov 23 2026 live symptom. A vendor promo from a sender with about
   * 11 prior emails classified vendor_partner and paged the owner, and a
   * vendor "Action required: surcharge starting Dec 1" notice did the same.
   * The [relationship] hint says WHO the sender is, not WHAT this mail is,
   * and the stage-1 question used to turn any existing relationship into
   * vendor_partner. Both cases go through the REAL scope, with the REAL
   * relationship hint the poller formats, so if the scope stopped attaching
   * it the tests would fail the way production would. Synthetic vendor: no
   * real partner's name or address appears here.
   */
  const VENDOR_THREAD_CONTEXT = buildEmailThreadContext(
    [
      {
        from: "acme-widgets@example.com",
        date: "2026-11-10",
        snippet: "Your order #8842 has shipped. Tracking is in your account."
      },
      {
        from: "acme-widgets@example.com",
        date: "2026-11-18",
        snippet: "Your invoice for order #8910 is attached. Thanks for your business."
      }
    ],
    formatRelationshipHint({
      senderEmail: "acme-widgets@example.com",
      contactName: "Acme Widgets",
      hasContact: true,
      priorInboundCount: 11,
      weReplied: true,
      lastDate: "2026-11-18"
    })
  );

  // Window for the model, current message for the guard, like production:
  // the prior invoice snippet in the context must not decide the new mail.
  const vendorMail = (subject: string, body: string) => {
    const scope = emailTriggerScope({
      id: "m-acme",
      fromEmail: "acme-widgets@example.com",
      subject,
      bodyText: body,
      threadId: "t-acme",
      weRepliedOnThread: false,
      threadContext: VENDOR_THREAD_CONTEXT
    });
    return classify(String(scope.windowText), String(scope.newestText));
  };

  it(
    "a known vendor's promo with sender history stays bulk, not vendor_partner",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await vendorMail(
        "Our biggest sale of the year starts now",
        "Save 30% on all widgets this week only. Shop the sale now. Unsubscribe any time."
      );
      expect(kind).toBe("automated_bulk");
    }
  );

  it(
    "a known vendor's action-required surcharge notice is routine, not a page",
    { retry: 1, timeout: 120_000 },
    async () => {
      // Expected tier, justified: a surcharge taking effect Dec 1 is a
      // future cost change with no concrete action (no reply, no
      // verification, no build to send, no amount due today). It is the
      // same shape as the renewal reminder this suite already files as
      // notice, not a live outage, security problem, or failed payment,
      // and not an invoice we owe. The "Action required" subject is the
      // sender's framing, not a real ask.
      const kind = await vendorMail(
        "Action required: surcharge starting Dec 1",
        "Starting December 1, a 3% surcharge applies to all widget orders to cover rising materials costs. No action is needed from you; the surcharge appears automatically on future invoices."
      );
      expect(kind).toBe("automated_notice");
    }
  );
});

describe("HQ inbox classify: the decide-now stage keeps real emergencies important", () => {
  /**
   * Dec 2 2026, Brian's decision: the automated_important text fires ONLY
   * when he must decide right now. These four are the decide-now cases,
   * and stage 3 must keep them important. Each goes through the full
   * stage 1, 2, then 3 helper, so a row that stage 2 puts elsewhere never
   * reaches stage 3 at all.
   */
  it(
    "a live outage stays important",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classifyWithDecideNow(
        email(
          "Incident: partial outage on messaging API",
          "We are investigating a partial outage affecting the messaging API. Some messages may be delayed. Updates to follow."
        )
      );
      expect(kind).toBe("automated_important");
    }
  );

  it(
    "an account suspension stays important",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classifyWithDecideNow(
        email(
          "Your ad account has been suspended",
          "Your ad account has been suspended for a policy violation. Appeal this decision or update your account to restore access."
        )
      );
      expect(kind).toBe("automated_important");
    }
  );

  it(
    "a failed payment still texts",
    { retry: 1, timeout: 120_000 },
    async () => {
      // The tier is deliberately the texting tier, not a single value: a
      // failed payment that reads as a declined card on a service we keep
      // routes to billing (the pinned row above, "a declined payment is
      // still billing"), and billing texts too. What the decide-now rule
      // requires is that the mail still reaches Brian, whichever paging
      // tier claims it; stage 3 keeps it important when stage 2 says
      // important, and never demotes it to notice.
      const kind = await classifyWithDecideNow(
        email(
          "Payment failed: we couldn't charge your card ending 4242",
          "We couldn't charge the card ending 4242 for your account. Please update your payment method to avoid interruption."
        )
      );
      expect(["automated_important", "billing"]).toContain(kind);
    }
  );

  it(
    "an unrecognized sign-in stays important",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classifyWithDecideNow(
        email(
          "New sign-in from an unrecognized device in Frankfurt",
          "Someone signed in to your account from a new device in Frankfurt, Germany. If this wasn't you, secure your account now."
        )
      );
      expect(kind).toBe("automated_important");
    }
  );
});

describe("HQ inbox classify: the decide-now stage demotes routine mail to notice", () => {
  /**
   * The five demoted classes, Dec 2 2026. Each of these reached stage 2's
   * important tier and texted Brian; through stage 3 they come out
   * automated_notice, label only. The final tier is what is asserted: a
   * row stage 2 already files as notice never reaches stage 3, and that is
   * the same outcome.
   */
  it(
    "a password expiry reminder becomes notice",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classifyWithDecideNow(
        email(
          "Your password will expire in 7 days",
          "Your password will expire in 7 days. Please update it before then to keep access to your account."
        )
      );
      expect(kind).toBe("automated_notice");
    }
  );

  it(
    "a Meta add-payment nudge with no failed charge becomes notice",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classifyWithDecideNow(
        email(
          "Add a payment method to keep running ads",
          "Add a payment method to your Meta ad account to keep your ads running. No payment has failed; this is a reminder."
        )
      );
      expect(kind).toBe("automated_notice");
    }
  );

  it(
    "a one-time verification code becomes notice",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classifyWithDecideNow(
        email(
          "Your verification code is 482913",
          "Your verification code is 482913. It expires in 10 minutes. Do not share it with anyone."
        )
      );
      expect(kind).toBe("automated_notice");
    }
  );

  it(
    "an add-payment deadline with no failed charge becomes notice",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classifyWithDecideNow(
        email(
          "Add a payment method by Dec 15",
          "Please add a payment method to your account by Dec 15 to keep your service running. No charge has failed."
        )
      );
      expect(kind).toBe("automated_notice");
    }
  );

  /**
   * Dec 5 2026: three phrasing variants of the Dec 15 row above. Each
   * names a payment-method deadline with no failed charge, so stage 2
   * must file it automated_important (the Dec 5 wording names this case
   * positively) and stage 3 demotes it to automated_notice. A variant
   * that stage 2 still files as billing sticks as billing here, since
   * stage 3 never runs on billing.
   */
  it(
    "an update-payment deadline with a successful last payment becomes notice",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classifyWithDecideNow(
        email(
          "Update your payment method by January 20",
          "Please update your payment method by January 20 to avoid any interruption to your service. Your last payment went through successfully."
        )
      );
      expect(kind).toBe("automated_notice");
    }
  );

  it(
    "an add-payment deadline with nothing past due becomes notice",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classifyWithDecideNow(
        email(
          "Action needed: add a payment method before Feb 1",
          "To keep your account active, add a payment method by Feb 1. No charge has failed and nothing is past due."
        )
      );
      expect(kind).toBe("automated_notice");
    }
  );

  it(
    "an expiring card with a deadline to add a new one becomes notice",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classifyWithDecideNow(
        email(
          "Your payment method expires soon",
          "The card on file expires at the end of the month. Please add a new payment method by Mar 5 to keep your service running. No payment has failed."
        )
      );
      expect(kind).toBe("automated_notice");
    }
  );

  it(
    "a routine expected sign-in becomes notice",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classifyWithDecideNow(
        email(
          "New sign-in to your Vercel account on Mac, Chrome",
          "There was a new sign-in to your Vercel account on Mac using Chrome. This looks like one of your usual devices."
        )
      );
      expect(kind).toBe("automated_notice");
    }
  );

  it(
    "a routine vendor security note about a usual location becomes notice",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classifyWithDecideNow(
        email(
          "We noticed a login from your usual location",
          "We noticed a login to your account from your usual location. No action is needed if this was you."
        )
      );
      expect(kind).toBe("automated_notice");
    }
  );
});

describe("HQ inbox classify: the decide-now stage demotes the three rows Brian pulled from texting", () => {
  /**
   * Brian's call Dec 2 11:13 PM, changing the original brief: OAuth
   * verification acknowledgements, "verify your domain" style requests,
   * and app-review rejections asking for an updated build are label only
   * now. Stage 2 still files all three as automated_important (its wording
   * is byte for byte identical to main, and the #2321 stage-2 pins stay as
   * they are); stage 3 demotes them to automated_notice, so they no longer
   * text. This outcome change is intentional, not a nightly regression.
   *
   * The other two #2321 rows in this block, the live outage and the
   * unrecognized device, are decide-now cases and stay important.
   */
  it(
    "the OAuth verification acknowledgement becomes notice",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classifyWithDecideNow(
        email(
          "[Action Needed] OAuth Verification Request Acknowledgement",
          [
            "Hello,",
            "",
            "We have received your OAuth verification request for New Coworker.",
            "",
            "To continue, please confirm your domain ownership and reply with the",
            "requested scope justifications. Your request cannot proceed until we",
            "hear back from you.",
            "",
            "The API OAuth Developer Verification team"
          ].join("\n")
        )
      );
      expect(kind).toBe("automated_notice");
    }
  );

  it(
    "a plain domain verification request becomes notice",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classifyWithDecideNow(
        email(
          "Action required: verify your domain",
          "Please verify ownership of newcoworker.com within 7 days to keep sending."
        )
      );
      expect(kind).toBe("automated_notice");
    }
  );

  it(
    "an app-review rejection asking for an updated build becomes notice",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classifyWithDecideNow(
        email(
          "Your app submission needs changes",
          "Reviewers found issues with your integration. Respond with an updated build to continue."
        )
      );
      expect(kind).toBe("automated_notice");
    }
  );

  it(
    "a live outage stays important",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classifyWithDecideNow(
        email(
          "Incident: elevated API error rates",
          "We are investigating elevated 5xx error rates affecting message delivery. Updates to follow."
        )
      );
      expect(kind).toBe("automated_important");
    }
  );

  it(
    "an unrecognized device sign-in stays important",
    { retry: 1, timeout: 120_000 },
    async () => {
      const kind = await classifyWithDecideNow(
        email(
          "New sign-in from an unrecognized device",
          "Someone signed in to your account from a new device in Frankfurt, Germany."
        )
      );
      expect(kind).toBe("automated_important");
    }
  );
});
