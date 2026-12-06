/**
 * Regression pins for the HQ team-inbox triage flow
 * (scripts/oneshot/hq-inbox-triage-definition.ts).
 *
 * Every defect this flow shipped was a silent one. On Aug 5 2026 Brian got two
 * texts minutes apart about ONE Gmail thread:
 *
 *   [AiFlow] Sales email in the team inbox from redacted11@example.com: - James is
 *   introducing Brian and King so Brian can discuss automation options ...
 *
 *   [AiFlow] Sales email in the team inbox from redacted11@example.com:
 *   Re: Introductions - The sender is clarifying that James replied to the
 *   wrong person in the email thread.
 *
 * Four causes, none of which failed anything:
 *   1. the subject was AI-extracted from an unlabeled subject+body blob and
 *      came back "", leaving the bare separator at the front of text one;
 *   2. that separator was an em dash (rule 4), which gsmSafeSmsText rewrites
 *      to "-" on the way out, so the rule was broken in live copy invisibly;
 *   3. nothing knew both emails were one thread, so each got its own alert;
 *   4. the gist prompt invited narration ("The sender is clarifying...")
 *      instead of an ask.
 *
 * These assertions are the tripwire for all four.
 *
 * Nov 20 2026, a fifth: Luis Casas's thread ("Re: [Contact form] Quick
 * idea") ran 29 times and classified sales_lead 13 times, because a contact
 * form subject read as a sales signal and the classifier never saw the
 * thread. The live flow was reworked the same day into two stages (a
 * sales/vendor/everything-else first pass, then the seven-way routine split
 * on other_mail) with a vendor arm that texted, and this file pins that
 * shape too, so a future --apply cannot wipe it back to one stage. Dec 1
 * 2026 the vendor arm lost its text: partner mail is label only now, and
 * this file pins that shape too, so a future --apply cannot page Brian
 * for it again.
 */
import { describe, expect, it } from "vitest";

import {
  FLOW_NAME,
  GMAIL_CONNECTION_ROW_ID,
  THREAD_COOLDOWN,
  buildHqInboxTriageDefinition
} from "../scripts/oneshot/hq-inbox-triage-definition";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import { evaluateStepCondition, renderTemplate } from "../supabase/functions/_shared/ai_flows/engine";
import { branchChoiceVar, isOnActivePath } from "../supabase/functions/_shared/ai_flows/branching";
import { planStep } from "../supabase/functions/_shared/ai_flows/steps";
import type {
  FlowStep as EngineFlowStep,
  StepCondition
} from "../supabase/functions/_shared/ai_flows/types";
import { prepareSmsBody } from "../supabase/functions/_shared/ai_flows/compliance";

type StepJson = {
  id?: string;
  type?: string;
  message?: string;
  /** run_agent: the rendered text handed to the saved agent instructions. */
  input?: string;
  cooldown?: { key?: string; minutes?: number };
  when?: { var?: string; equals?: string; notEquals?: string };
  /** branch: the arms, each with its own condition and steps. */
  branches?: {
    id?: string;
    label?: string;
    condition?: { var?: string; equals?: string; notEquals?: string };
    steps?: StepJson[];
  }[];
  /** branch: the steps that run when no arm matches. */
  else?: StepJson[];
  fields?: { name?: string; description?: string }[];
  categories?: { value?: string; description?: string }[];
  /** classify: the question the model answers. */
  question?: string;
  /** classify/extract: the var the answer is saved as. */
  saveAs?: string;
  addLabels?: string[];
  moveToFolder?: string;
  trash?: boolean;
  /** email_organize: the filing actions taken on the triggering message. */
  markRead?: boolean;
  markUnread?: boolean;
  /** email_organize: the display-only 1-10 importance score template. */
  importanceTemplate?: string;
  archive?: boolean;
  star?: boolean;
};

/** Any uuid: the applier supplies the real one after upserting the agent. */
const AGENT_ID = "3f7a1c90-1111-4111-8111-2c4e8b1f6a37";

const definition = buildHqInboxTriageDefinition(AGENT_ID) as { steps: StepJson[] };
/** The branch arms hold the real work now, so flatten before asserting. */
const steps: StepJson[] = definition.steps.flatMap((s) =>
  s.type === "branch"
    ? [s, ...((s as { branches?: { steps: StepJson[] }[] }).branches ?? []).flatMap((b) => b.steps)]
    : [s]
);
const notifySteps = steps.filter((s) => s.type === "notify_owner");
const NOTIFY_IDS = [
  "s_notify_sales",
  "s_notify_support",
  "s_notify_billing",
  "s_notify_automated"
];

describe("HQ inbox triage: the definition is valid and authorable", () => {
  it("passes the real authoring validator", () => {
    // Not a formality: this is what rejected {{trigger.subject}} as an
    // "unknown trigger field" before PR #1185 widened TRIGGER_SCOPE_KEYS, and
    // it is what caps the field/category description lengths.
    expect(() => parseAiFlowDefinition(buildHqInboxTriageDefinition(AGENT_ID))).not.toThrow();
  });

  it("stays out of the daily summary email", () => {
    // A mailbox poller's run count measures how much mail arrived, not how
    // much happened. On Aug 17 2026 this flow put 17 identical lines into a
    // 21-event daily summary and buried the day's one real call under them.
    // It texts Brian the moment anything here needs him, so its runs are the
    // one part of that email he could never act on.
    const def = buildHqInboxTriageDefinition(AGENT_ID) as { options?: { hideFromDigest?: boolean } };
    expect(def.options?.hideFromDigest).toBe(true);
    expect(parseAiFlowDefinition(def).options?.hideFromDigest).toBe(true);
  });

  it("keeps the upsert key and the watched mailbox", () => {
    // The applier finds the live row BY NAME, so a rename orphans the flow
    // and silently creates a second one.
    expect(FLOW_NAME).toBe("Team inbox triage (HQ)");
    expect(GMAIL_CONNECTION_ROW_ID).toBe("16cff2b9-b4d3-421c-b25d-b40edd80c9a8");
  });
});

describe("HQ inbox triage: the drafter is told who will receive the reply", () => {
  /**
   * Live, Aug 6 2026. James referred a client named Bobby without putting him
   * on the email, and the draft opened "Bobby, please reach out with any
   * questions", so the sentence written for the prospect reached only the
   * introducer. The drafter could not have known: the input carried From and
   * the body, never the recipient list.
   *
   * Both halves have to hold together, which is why they are asserted here
   * rather than at either end. The scope emitting `to`/`cc` buys nothing if
   * the step never templates them, and templating them throws at authoring
   * time if the keys are not allowlisted. That second half is not hypothetical:
   * {{trigger.message_ref}} shipped emitted-but-unreferenceable for exactly
   * this reason.
   */
  it("feeds the recipient headers into BOTH draft inputs", () => {
    for (const id of ["s_draft_prospect", "s_draft_intro"]) {
      const draft = steps.find((s) => s.id === id);
      expect(draft?.input, id).toContain("To: {{trigger.to}}");
      expect(draft?.input, id).toContain("Cc: {{trigger.cc}}");
      // And the sender, which decides who gets thanked.
      expect(draft?.input, id).toContain("From: {{trigger.from}}");
    }
  });

  it("accepts those refs through the real authoring validator", () => {
    // parseAiFlowDefinition is what rejects an unknown trigger field, so this
    // is the assertion that `to` and `cc` are in TRIGGER_SCOPE_KEYS.
    expect(() => parseAiFlowDefinition(buildHqInboxTriageDefinition(AGENT_ID))).not.toThrow();
  });
});

describe("HQ inbox triage: the subject comes from the trigger, never a model", () => {
  it("has no extracted subject field", () => {
    const extract = steps.find((s) => s.id === "s_extract");
    const names = (extract?.fields ?? []).map((f) => f.name);
    expect(names).not.toContain("email_subject");
  });

  it("templates the verbatim trigger subject in every alert", () => {
    // Sales, support, billing, and the automated mail that actually matters.
    expect(notifySteps).toHaveLength(4);
    for (const step of notifySteps) {
      expect(step.message, step.id).toContain("{{trigger.subject}}");
      expect(step.message, step.id).not.toContain("{{vars.email_subject}}");
    }
  });
});

describe("HQ inbox triage: one alert per conversation", () => {
  it("cools every alert down on the Gmail thread id", () => {
    for (const id of NOTIFY_IDS) {
      const step = steps.find((s) => s.id === id);
      expect(step?.cooldown, id).toEqual(THREAD_COOLDOWN);
      expect(step?.cooldown?.key, id).toBe("{{trigger.thread_id}}");
    }
  });

  it("uses a window long enough to cover a working day", () => {
    // Short enough that tomorrow's genuinely new reply still alerts.
    expect(THREAD_COOLDOWN.minutes).toBe(720);
    expect(THREAD_COOLDOWN.minutes).toBeLessThan(24 * 60);
  });

  it("files the mail whether or not the alert was suppressed", () => {
    // The cooldown silences notify_owner only. If filing ever became
    // conditional on the alert, a quiet reply would sit unlabeled forever.
    const organize = steps.filter((s) => s.type === "email_organize");
    expect(organize).toHaveLength(10);
    for (const step of organize) {
      expect(step.cooldown, step.id).toBeUndefined();
      expect(step.addLabels?.[0], step.id).toMatch(/^HQ\//);
    }
  });
});

describe("HQ inbox triage: the alert is actionable", () => {
  /**
   * NO LINK, deliberately, after trying two of them.
   *
   * The Gmail deep link opened Gmail on the WEB from a phone, so Brian had to
   * sign in and hunt for the message his own text had just summarized.
   * Swapping it for our own /dashboard/emails?id= only moved the login wall.
   * The text now carries what it takes to act (sender, subject, ask, and the
   * full draft) and approval is a digit reply, which needs no browser at all.
   * Re-adding a link should mean re-litigating that, not a quiet edit.
   */
  it("sends no link at all, in any alert or the approval gate", () => {
    for (const step of notifySteps) {
      expect(step.message, step.id).not.toMatch(/https?:\/\//);
    }
    const gate = steps.find((x) => x.id === "s_gate") as { prompt?: string } | undefined;
    expect(gate?.prompt).toBeDefined();
    expect(gate?.prompt).not.toMatch(/https?:\/\//);
  });

  it("never reaches for Gmail web or the dashboard again", () => {
    const json = JSON.stringify(definition);
    expect(json).not.toContain("mail.google.com");
    expect(json).not.toContain("/dashboard/emails");
  });

  it("asks the gist for an ask, and for silence when there is none", () => {
    const gist = steps
      .find((s) => s.id === "s_extract")
      ?.fields?.find((f) => f.name === "email_gist");
    // "The sender is clarifying that James replied to the wrong person" is a
    // true sentence and a useless alert.
    expect(gist?.description).toMatch(/start with the ask/i);
    expect(gist?.description).toMatch(/never with 'The sender'/i);
    expect(gist?.description).toMatch(/empty string/i);
  });

  it("requires a NEW ask before paging the owner as a sales lead", () => {
    const sales = steps
      .find((s) => s.id === "s_classify")
      ?.categories?.find((c) => c.value === "sales_lead");
    expect(sales?.description).toMatch(/NEW/);
    expect(sales?.description).toMatch(/thank-you|thread-correction/i);
  });

  it("labels each alert with its kind and names the sender", () => {
    // The first two words say what arrived, so the text is triageable from a
    // lock screen. "alert" rather than "email" on the automated one: that arm
    // only fires for mail with a real consequence if ignored.
    const openings: Record<string, string> = {
      s_notify_sales: "Sales email from ",
      s_notify_support: "Support email from ",
      s_notify_billing: "Billing email from ",
      s_notify_automated: "Automated alert from "
    };
    expect(notifySteps.map((s) => s.id).sort()).toEqual(Object.keys(openings).sort());
    for (const step of notifySteps) {
      expect(step.message?.startsWith(openings[step.id ?? ""]), step.id).toBe(true);
      expect(step.message, step.id).toContain("{{trigger.from}}");
      expect(step.message, step.id).toContain("{{vars.email_sender}}");
    }
  });
});

describe("HQ inbox triage: automated mail is split by consequence", () => {
  /**
   * Zapier and friends send mail with no working unsubscribe. It piled up
   * unread in the team inbox and every real message had to be picked out of
   * it. `automated_notice` was already a classify category, but NOTHING acted
   * on it: the run recognised the mail and then left it exactly where it was.
   *
   * The split is by consequence, not by sender. A Zapier outage notice and a
   * Zapier newsletter arrive from the same place and want opposite handling.
   */
  const category = (value: string) =>
    steps.find((s) => s.id === "s_classify_detail")?.categories?.find((c) => c.value === value);

  it("offers both an important and a routine automated category", () => {
    // The November 23 2026 restore puts the August wording back: the #2298
    // "decide now" and "failed payment we keep" phrasings are gone from the
    // live copy, and the pins below assert what the live copy actually says.
    // #2298 moved money-urgent vocabulary into the important tier and
    // dropped the action and conversation cues; the nightly regression (run
    // 45271457088) showed that cost the tier its rows.
    expect(category("automated_important")?.description).toMatch(/asks us to do, verify or respond/i);
    expect(category("automated_important")?.description).toMatch(/outage|suspension/i);
    expect(category("automated_important")?.description).toMatch(/continues a conversation we are in/i);
    expect(category("automated_notice")?.description).toMatch(/digest|receipt/i);
    // Judged by whether it asks anything of us, never by who sent it.
    expect(category("automated_notice")?.description).toMatch(/asks nothing of us/i);
    // The third tier: the only one that is ever destroyed.
    expect(category("automated_bulk")?.description).toMatch(/marketing|newsletter|promotion/i);
  });

  it("only labels the merely routine, leaving it in the inbox", () => {
    /**
     * The middle tier, and the reason it exists. On Aug 9 2026 an email titled
     * "[Action Needed] OAuth Verification Request Acknowledgement", on a thread
     * Brian had already replied to, was read as routine and went to the Bin.
     *
     * It no longer archives either: mail disappearing from the inbox is the
     * complaint that started all of this, so an uncertain classification now
     * costs nothing at all.
     */
    const step = steps.find((s) => s.id === "s_org_automated");
    expect(step?.when).toEqual({ var: "email_kind", equals: "automated_notice" });
    expect(step?.addLabels).toEqual(["HQ/Automated"]);
    expect(step?.trash).toBeUndefined();
    expect(step?.archive).toBeUndefined();
    expect(notifySteps.some((n) => n.when?.equals === "automated_notice")).toBe(false);
  });

  it("gives platform outcomes their own silent tier", () => {
    /**
     * The Zoom miss, Aug 17 2026. "New Coworker OAuth has been updated and
     * published" classified `automated_notice` and was handled identically to
     * a Slack "Find and join channels" digest, because those were the only two
     * options: text him, or make it look like wallpaper.
     *
     * Silent is the whole point of the rung. A tier that texts is the tier
     * above it, and this one existing to NOT text is what makes the middle
     * case expressible at all.
     */
    const cat = (steps.find((s) => s.id === "s_classify_detail")?.categories ?? []).find(
      (c) => c.value === "automated_review"
    );
    expect(cat?.description).toMatch(/app review|marketplace publication/i);
    expect(cat?.description).toMatch(/OAuth|verification/i);

    const step = steps.find((s) => s.id === "s_org_review");
    expect(step?.when).toEqual({ var: "email_kind", equals: "automated_review" });
    expect(step?.addLabels).toEqual(["HQ/Automated/Review"]);
    expect(step?.trash).toBeUndefined();
    expect(step?.archive).toBeUndefined();
    // Silent, and its own label rather than a star: every starred message in
    // this mailbox is a payment receipt and that signal stays single-meaning.
    expect(notifySteps.some((n) => n.when?.equals === "automated_review")).toBe(false);
    expect(step?.star).toBeUndefined();
  });

  it("keeps hosting renewals routine even with the review tier in play", () => {
    // The review tier is the nearest neighbour to this carve-out and the most
    // likely thing to swallow it: a renewal notice IS a platform telling us
    // about a service we run on. It must stay routine, because
    // src/lib/vps/billing-posture.ts owns fleet renewals and this classifier
    // cannot tell a box we are losing from one we chose to let lapse. The
    // #2298 wording named the case "host plan-expired" rather than "hosting
    // renewal"; the November 23 2026 restore puts the August wording back.
    const cat = (v: string) =>
      (steps.find((s) => s.id === "s_classify_detail")?.categories ?? []).find((c) => c.value === v)
        ?.description ?? "";
    expect(cat("automated_notice")).toMatch(/hosting renewal/i);
    expect(cat("automated_review")).not.toMatch(/renewal/i);
  });

  /**
   * Aug 20 2026: "Your KVM 8 srv1632631.hstgr.cloud has been canceled as we
   * have not received payment for the renewal" texted a billing alert about a
   * box we had deliberately flagged never_renew in July.
   *
   * The carve-out has to survive that wording in ALL THREE tiers that page
   * the owner, not just the one that happened to win. Fixing only `billing`
   * hands the same mail to `automated_important`, which texts as well, and
   * the false alarm looks fixed while it moves one category sideways.
   */
  it("keeps a hosting plan canceled for non-payment out of every paging tier", () => {
    const cat = (v: string) =>
      (steps.find((s) => s.id === "s_classify_detail")?.categories ?? []).find((c) => c.value === v)
        ?.description ?? "";

    // The routine tier owns it in the sender's own vocabulary: the #2298
    // wording named "host plan-expired" and "KVM ended"; the November 23
    // 2026 restore puts the August "hosting renewal" and "canceled or asking
    // us to restore" back.
    expect(cat("automated_notice")).toMatch(/hosting renewal/i);
    expect(cat("automated_notice")).toMatch(/asking us to restore/i);

    // Both tiers that TEXT disclaim it. Excluding only one moves the false
    // alarm to the other rather than ending it.
    expect(cat("billing")).toMatch(/NOT hosting notices/i);
    expect(cat("automated_important")).toMatch(/NOT hosting notices/i);

    // The guard must not swallow real money problems: no cron owns a failed
    // or declined charge, a dispute or an invoice we owe, so billing still
    // claims those.
    expect(cat("billing")).toMatch(/failed\/declined charge/i);
    expect(cat("billing")).toMatch(/dispute on a service we keep/i);
    expect(cat("billing")).toMatch(/invoice we owe/i);
  });

  /**
   * Dec 3 2026 nightly (run 47100691726): "Add a payment method by Dec 15 /
   * Please add a payment method to your account by Dec 15 to keep your
   * service running" classified `billing` at stage 2, so stage 3 never ran
   * and the row stuck as billing instead of demoting to automated_notice.
   * "by Dec 15" plus "keep your service running" reads as an invoice we
   * owe. The billing description therefore names the carve-out explicitly:
   * an add-payment deadline with no failed charge is NOT billing, so the
   * row falls to automated_important (it asks us to do something) and stage
   * 3 demotes it to automated_notice, the path #2403 already wrote.
   */
  it("keeps an add-payment deadline with no failed charge out of billing", () => {
    const cat = (v: string) =>
      (steps.find((s) => s.id === "s_classify_detail")?.categories ?? []).find((c) => c.value === v)
        ?.description ?? "";

    expect(cat("billing")).toMatch(/add-payment deadline/i);
    expect(cat("billing")).toMatch(/no failed charge/i);

    // The new carve-out must not swallow real money problems, and must not
    // drop the existing carve-outs.
    expect(cat("billing")).toMatch(/failed\/declined charge/i);
    expect(cat("billing")).toMatch(/dispute on a service we keep/i);
    expect(cat("billing")).toMatch(/invoice we owe/i);
    expect(cat("billing")).toMatch(/NOT paid receipts/i);
    expect(cat("billing")).toMatch(/NOT statement-available with no receipt/i);
    expect(cat("billing")).toMatch(/NOT hosting notices/i);

    // The positive half: the deadline row is named as automated_important
    // now, so stage 2 files it there and stage 3 (not billing) sorts it.
    // The wording is compressed: the classify step caps every category
    // description at 200 chars (schema.ts), so the full brief phrasing
    // ("including reminders to add or update a payment method by a date
    // when no charge has failed") does not fit alongside the action cue,
    // the named cases, the conversation cue and the NOT item. The word
    // "method" is load-bearing: without it the clause read as a payment
    // deadline and filed a real invoice due in 3 days here instead of
    // billing (live 0/3, Dec 5 2026). An invoice due is money owed;
    // this clause is only about the card on file. The wording went
    // through three live rounds to find one that holds every row: the
    // verb version moved the vendor surcharge row to bulk (live 0/3),
    // and so did the noun version with the shortened "(stage 3 sorts)"
    // parenthetical, while the first version held the surcharge row
    // 3/3. This version keeps "method" and the full parenthetical.
    expect(cat("automated_important")).toMatch(
      /add-payment-method reminders with no failed charge/i
    );
    expect(cat("automated_important")).toMatch(/stage 3 sorts these/i);
  });

  it("keeps a platform outcome that still asks us something OUT of the review tier", () => {
    /**
     * The neighbour ABOVE the review tier, which the first wording missed.
     *
     * The Aug 18 2026 nightly caught "Your app submission needs changes /
     * Respond with an updated build to continue" classifying
     * `automated_review`, the SILENT tier, while the ChatGPT app and Meta App
     * Review were both in flight. The description named the platforms and
     * stopped, so it read as "any mail about a review" rather than "a review
     * that is over".
     *
     * The live boundary is pinned in tests/e2e/hq-inbox-classify.e2e.test.ts
     * against the real model. This is the deterministic half: the copy has to
     * SAY the outcome is finished, because a tier that texts and a tier that
     * is silent cannot be told apart by anything else here.
     */
    const cat = (v: string) =>
      (steps.find((s) => s.id === "s_classify_detail")?.categories ?? []).find((c) => c.value === v)
        ?.description ?? "";
    expect(cat("automated_review")).toMatch(/done|finished|no reply|nothing further/i);
    // And the tier that DOES page still owns what asks us to do, verify or
    // respond: the #2298 "decide now" phrasing is gone in the restore.
    expect(cat("automated_important")).toMatch(/asks us to do, verify or respond/i);
  });

  it("scores every filed message for the Emails page, and routes on none of it", () => {
    /**
     * The display-only 1-10 score. Every email_organize step carries it, so the
     * sort covers the whole mailbox rather than whichever tiers happened to get
     * the field.
     *
     * The second half is the load-bearing half: nothing may BRANCH on the
     * score. A model's number on an unanchored scale is steady enough to order
     * a list and not steady enough to decide whether to page someone, so the
     * routing stays on classify categories, which are prose a human can edit.
     */
    const organize = steps.filter((s) => s.type === "email_organize");
    expect(organize.length).toBeGreaterThan(0);
    for (const step of organize) {
      expect(step.importanceTemplate, step.id).toBe("{{vars.email_importance}}");
    }
    // The var it reads is really produced, and produced with anchors: an
    // unanchored 1-10 is where models cluster and drift.
    const field = (steps.find((s) => s.id === "s_extract")?.fields ?? []).find(
      (f) => f.name === "email_importance"
    );
    expect(field?.description).toMatch(/1-10/);
    // "1-10 only" is the live wording: the value is templated straight into
    // importanceTemplate, so it must come back a bare number, not prose.
    expect(field?.description).toMatch(/1-10 only/i);

    // No gate, anywhere, reads the score.
    for (const step of steps) {
      expect(step.when?.var, step.id).not.toBe("email_importance");
    }
    const branches = definition.steps.filter((s) => s.type === "branch") as {
      branches?: { condition?: { var?: string } }[];
    }[];
    for (const branch of branches) {
      for (const arm of branch.branches ?? []) {
        expect(arm.condition?.var).not.toBe("email_importance");
      }
    }
  });

  it("never marks a message read or unread, in any tier", () => {
    /**
     * Brian's rule, Aug 17 2026. Three steps used to set `markRead: true`, so
     * routine mail arrived already read: a Zoom Marketplace approval notice
     * and a Telnyx rate-change notice both landed that way the same morning,
     * and the read mark is what hid them.
     *
     * `markUnread` fails this too, deliberately. With nothing marking mail
     * read, forcing `automated_important` back to unread can only undo a human
     * who read it before the poll ran. Read state belongs to the reader.
     */
    for (const step of steps.filter((s) => s.type === "email_organize")) {
      expect(step.markRead, `${step.id} must not mark read`).toBeUndefined();
      expect(step.markUnread, `${step.id} must not mark unread`).toBeUndefined();
    }
  });

  it("keeps every send inside a branch, so the poller never marks mail read", () => {
    /**
     * The second read-marking path, and the one a future edit is most likely
     * to trip. `markGmailMessageHandled` (src/lib/ai-flows/email-poll.ts) marks
     * the TRIGGERING message read for any flow carrying an unconditional
     * `send_email` on the trunk, whatever the steps below say. Both of this
     * flow's sends live inside the `b_sales` arm behind a `when`, which is what
     * keeps the whole mailbox out of that path.
     */
    expect(definition.steps.filter((s) => s.type === "send_email")).toEqual([]);
    // And they do still exist, one arm down, so this stays a real constraint
    // rather than passing because the sends were deleted.
    expect(steps.filter((s) => s.type === "send_email").map((s) => s.id)).toEqual([
      "s_send_intro",
      "s_send_prospect"
    ]);
  });

  it("never removes anything from the inbox, by archive or by folder move", () => {
    // In Gmail a folder move strips the INBOX label, so it archives by another
    // name. Brian went looking for the Bobby referral on Aug 8 2026 and could
    // not find it: it was under HQ/Sales alone. Labels only now.
    for (const step of steps.filter((s) => s.type === "email_organize")) {
      expect(step.archive, step.id).toBeUndefined();
      expect(step.moveToFolder, step.id).toBeUndefined();
    }
  });

  it("stars billing receipts and leaves them where they are", () => {
    // Read off the live mailbox first: every starred message in HQ's Gmail is
    // a payment receipt or invoice, all left in the inbox.
    const step = steps.find((s) => s.id === "s_org_receipt");
    expect(step?.when).toEqual({ var: "email_kind", equals: "billing_receipt" });
    expect(step?.star).toBe(true);
    expect(step?.addLabels).toEqual(["HQ/Billing"]);
    expect(step?.trash).toBeUndefined();
    // A receipt needs no human, so it must not text.
    expect(notifySteps.some((n) => n.when?.equals === "billing_receipt")).toBe(false);
  });

  it("teaches every tier that an ongoing conversation is not routine", () => {
    // The wording-independent half of the OAuth fix. A phrase match cannot
    // reach a bland message; being in the thread can. Since the November 2026
    // two-stage split, the signal lives in stage 1, not in the detail tiers:
    // the s_classify question tells the model that quoted thread text or a
    // [thread] marker showing an existing relationship is vendor_partner, and
    // the poller attaches the thread context and the marker to windowText so
    // the model can see it. The detail tier that still names it is bulk:
    // mail we are already corresponding on is never bulk.
    const stage1 = steps.find((s) => s.id === "s_classify");
    expect(stage1?.question).toMatch(/\[thread\] marker/i);
    expect(stage1?.question).toMatch(/vendor_partner, not sales_lead/i);
    const cat = (v: string) =>
      (steps.find((s) => s.id === "s_classify_detail")?.categories ?? []).find((c) => c.value === v)
        ?.description ?? "";
    expect(cat("automated_bulk")).toMatch(/not already corresponding/i);
  });

  it("labels the bulk tier in place, and never texts about it", () => {
    const step = steps.find((s) => s.id === "s_org_bulk");
    expect(step?.when).toEqual({ var: "email_kind", equals: "automated_bulk" });
    expect(step?.trash).toBeUndefined();
    expect(step?.addLabels).toEqual(["HQ/Automated"]);
    expect(notifySteps.some((n) => n.when?.equals === "automated_bulk")).toBe(false);
  });

  it("never bins anything: no step in the flow carries trash", () => {
    // The bulk tier used to move mail to the Gmail bin, which hides it from
    // the inbox, label views and default search all at once. On Aug 21 2026
    // a real vendor email (TAC Security's CSM asking for an intro call)
    // classified automated_bulk and vanished that way, so binning is gone
    // from every tier (Brian's rule): a misclassification may only ever
    // mislabel, never remove.
    const binning = steps.filter((s) => s.trash === true);
    expect(binning.map((s) => s.id)).toEqual([]);
  });

  it("texts about important automated mail and leaves it in the inbox", () => {
    const notify = steps.find((s) => s.id === "s_notify_automated");
    expect(notify?.type).toBe("notify_owner");
    expect(notify?.when).toEqual({ var: "email_kind", equals: "automated_important" });

    const organize = steps.find((s) => s.id === "s_org_automated_important");
    // In the inbox ON PURPOSE: the owner's own inbox has to keep showing the
    // thing that needs action, so this one is never archived. It used to
    // additionally force the message unread, which is now covered by the
    // blanket rule above (nothing in this flow touches read state at all).
    expect(organize?.archive).toBeUndefined();
    expect(organize?.addLabels).toEqual(["HQ/Automated"]);
  });
});

describe("HQ inbox triage: two-stage classify keeps partner mail out of sales", () => {
  /**
   * Nov 20 2026. Luis Casas's thread ("Re: [Contact form] Quick idea") ran
   * 29 times and classified sales_lead 13 times: a [Contact form] subject
   * read as a sales signal, and the classifier never saw the thread because
   * Brian's Gmail replies left no platform row. The live flow was reworked
   * the same day into two stages, and this file pins that shape so a future
   * --apply cannot wipe it back to one stage.
   */
  const stage1 = steps.find((s) => s.id === "s_classify");
  const stage2 = steps.find((s) => s.id === "s_classify_detail");

  it("splits stage 1 into sales lead, vendor partner, or everything else", () => {
    expect(stage1?.categories?.map((c) => c.value)).toEqual([
      "sales_lead",
      "vendor_partner",
      "other_mail"
    ]);
    // A contact form subject alone is not a sales signal, and quoted thread
    // text or a [thread] marker showing an existing relationship is a
    // partner, not a lead.
    expect(stage1?.question).toMatch(/\[Contact form\] subject is not by itself a sales signal/i);
    expect(stage1?.question).toMatch(/quoted thread text or a \[thread\] marker/i);
    expect(stage1?.question).toMatch(/pick vendor_partner, not sales_lead/i);
    const sales = stage1?.categories?.find((c) => c.value === "sales_lead");
    expect(sales?.description).toMatch(/Not a vendor, partner/i);
  });

  it("carves bulk and routine vendor mail out of vendor_partner", () => {
    // Nov 23 2026. The relationship hint says WHO the sender is, not WHAT
    // this mail is, and the marker rule used to promote every vendor promo
    // and every vendor service notice to the partner tier, which pages the
    // owner for mail that belongs in stage 2. A bulk promo, newsletter,
    // price change, or vendor notice is other_mail even from a sender we
    // know; the relationship signal decides only the sales_lead vs
    // vendor_partner split, and content signals decide the detail tier.
    // The first carve-out wording (without "price change") still let a
    // surcharge notice through as vendor_partner on both passes of live
    // run 45293101319, so the question now names price changes and the
    // vendor_partner description disclaims bulk and vendor notices.
    expect(stage1?.question).toMatch(/bulk promo, newsletter, price change, or vendor notice/i);
    expect(stage1?.question).toMatch(/is other_mail, not vendor_partner/i);
    const vendor = stage1?.categories?.find((c) => c.value === "vendor_partner");
    expect(vendor?.description).toMatch(/Not bulk or vendor notices/i);
  });

  it("keeps the action and conversation cues on automated_important", () => {
    // Nov 23 2026. The November rewrite dropped the general action cue,
    // the named cases, and the conversation cue from automated_important,
    // and the Nov 23 nightly caught all six pinned rows moving at once.
    // The description is the August wording that scored 12/12 on every
    // pinned case, hosting exclusion included.
    const important = stage2?.categories?.find((c) => c.value === "automated_important");
    expect(important?.description).toMatch(/asks us to do, verify or respond/i);
    expect(important?.description).toMatch(/outage, incident, security alert/i);
    expect(important?.description).toMatch(/continues a conversation we are in/i);
    expect(important?.description).toMatch(/NOT hosting notices/i);
    const notice = stage2?.categories?.find((c) => c.value === "automated_notice");
    expect(notice?.description).toMatch(/asks nothing of us/i);
    expect(notice?.description).toMatch(/not part of a conversation we are in/i);
    expect(notice?.description).toMatch(/ANY hosting renewal or server notice/i);
    // The importance band is display-only, but the same rewrite narrowed
    // its 9-10 band to confirmed unauthorized access, which would rank a
    // genuine security alert as routine on the dashboard sort.
    const field = (steps.find((s) => s.id === "s_extract")?.fields ?? []).find(
      (f) => f.name === "email_importance"
    );
    expect(field?.description).toMatch(/9-10 only a live outage, security alert/i);
  });

  it("runs stage 2 only on other_mail and overwrites the same var", () => {
    expect(stage2?.when).toEqual({ var: "email_kind", equals: "other_mail" });
    // Same saveAs, so every branch arm and organize step below reads the
    // fine tier without knowing there were two calls.
    expect(stage2?.saveAs).toBe("email_kind");
    expect(stage1?.saveAs).toBe("email_kind");
    expect(stage2?.categories?.map((c) => c.value).sort()).toEqual([
      "automated_bulk",
      "automated_important",
      "automated_notice",
      "automated_review",
      "billing",
      "billing_receipt",
      "support"
    ]);
  });

  it("keeps automated_review, and keeps it silent", () => {
    // The review tier is the one the split could most easily have dropped:
    // it is not sales, not support, not billing, and its whole point is to
    // NOT text. If it vanished, platform outcomes would land in the routine
    // tier and read like wallpaper again.
    const review = stage2?.categories?.find((c) => c.value === "automated_review");
    expect(review?.description).toMatch(/DONE and needs no reply/i);
    expect(notifySteps.some((n) => n.when?.equals === "automated_review")).toBe(false);
    const step = steps.find((s) => s.id === "s_org_review");
    expect(step?.when).toEqual({ var: "email_kind", equals: "automated_review" });
    expect(step?.addLabels).toEqual(["HQ/Automated/Review"]);
  });

  it("labels vendor mail only: no text, no draft, no send", () => {
    // Dec 1 2026. Two texts went out on partner mail that should never have
    // paged Brian: partners@partners.zapier.com asking for a docs update,
    // and a one-word "Stop" reply to our own cold outreach. Brian's rule is
    // SMS only for things he must decide right now; partner mail is label
    // only. The b_vendor arm is gone, so vendor_partner takes the silent
    // else path and is filed by s_org_partner under HQ/Partner.
    //
    // The Luis Casas reason for never drafting or answering vendor mail
    // stands: his follow-ups were classified sales_lead and drafted replies
    // as if he were a new prospect. No drafter, no gate, no send, and now
    // no text either. Brian answers him himself, from the labeled inbox.
    //
    // The lookup is by id, not by type: main's stage 3 added a second
    // branch step (s_route_decide_now) ahead of s_route, so the first
    // branch step is no longer the route branch this test pins.
    const branch = definition.steps.find((s) => s.id === "s_route") as {
      branches?: {
        id: string;
        condition?: { var?: string; equals?: string };
        steps: StepJson[];
      }[];
    };
    // No arm conditions on vendor_partner, so no step inside any arm can
    // inherit the kind.
    expect(branch?.branches?.some((b) => b.id === "b_vendor")).toBe(false);
    for (const arm of branch?.branches ?? []) {
      expect(arm.condition?.equals).not.toBe("vendor_partner");
    }
    // No notify step anywhere can fire for vendor_partner: each notify
    // either sits in an arm gated on another kind, or carries its own
    // when on another kind. A trunk-level notify with no when at all
    // would page for every kind, including this one.
    const armOf = (id: string) =>
      branch?.branches?.find((b) => b.steps.some((s) => s.id === id));
    for (const step of notifySteps) {
      const arm = armOf(step.id ?? "");
      if (arm) {
        expect(arm.condition?.equals, step.id).not.toBe("vendor_partner");
      } else {
        expect(step.when?.equals, step.id).not.toBe("vendor_partner");
        expect(step.when, step.id).toBeDefined();
      }
    }
    // No send_email step is reachable for vendor_partner either: both sends
    // live in the sales arm, behind the gate.
    const sends = steps.filter((s) => s.type === "send_email");
    expect(sends.map((s) => s.id)).toEqual(["s_send_intro", "s_send_prospect"]);
    for (const send of sends) {
      expect(armOf(send.id ?? "")?.id, send.id).toBe("b_sales");
    }
  });

  it("files vendor mail under HQ/Partner", () => {
    const step = steps.find((s) => s.id === "s_org_partner");
    expect(step?.when).toEqual({ var: "email_kind", equals: "vendor_partner" });
    expect(step?.addLabels).toEqual(["HQ/Partner"]);
    expect(step?.importanceTemplate).toBe("{{vars.email_importance}}");
    expect(step?.trash).toBeUndefined();
    expect(step?.archive).toBeUndefined();
  });
});

describe("HQ inbox triage: the text a phone actually receives", () => {
  /** Render like the worker does: collapseEmpty, then the outbound pipeline. */
  const renderAlert = (id: string, vars: Record<string, string>, trigger: Record<string, string>) =>
    prepareSmsBody(
      `[AiFlow] ${renderTemplate(
        steps.find((s) => s.id === id)?.message ?? "",
        { vars, trigger },
        { collapseEmpty: true }
      ).trim()}`
    );

  const EMAIL_LOG_ID = "7c1f2ab4-3d5e-4f60-9a81-2b3c4d5e6f70";
  const TRIGGER = {
    from: "redacted11@example.com",
    subject: "Introductions",
    message_id: "199abc4d5e6f7890",
    thread_id: "199abc4d5e6f7890",
    email_log_id: EMAIL_LOG_ID
  };
  const DASH = `https://www.newcoworker.com/dashboard/emails?id=${EMAIL_LOG_ID}`;

  it("reads cleanly with everything populated", () => {
    expect(
      renderAlert(
        "s_notify_sales",
        {
          email_sender: "James (KYP Ads)",
          email_gist: "Wants to introduce King to discuss automation for a clinic lead flow."
        },
        TRIGGER
      )
    ).toBe(
      "[AiFlow] Sales email from redacted11@example.com James (KYP Ads). Subject: Introductions. " +
        "Wants to introduce King to discuss automation for a clinic lead flow."
    );
  });

  it("leaves NO dangling separator when both extracted fields come back empty", () => {
    // This is the exact failure Brian saw. The old template rendered
    // "...from redacted11@example.com: - James is introducing..." because an empty
    // subject collapsed and left its separator stranded. Whatever the model
    // returns, the text must still read as a sentence.
    const out = renderAlert("s_notify_sales", { email_sender: "", email_gist: "" }, TRIGGER);
    expect(out).toBe("[AiFlow] Sales email from redacted11@example.com. Subject: Introductions.");
    expect(out).not.toMatch(/[.:]\s*[-.]\s/);
    expect(out).not.toMatch(/\s{2}/);
  });

  it("survives every combination of missing extracted fields", () => {
    for (const email_sender of ["", "James (KYP Ads)"]) {
      for (const email_gist of ["", "Wants pricing."]) {
        const out = renderAlert("s_notify_sales", { email_sender, email_gist }, TRIGGER);
        const label = JSON.stringify({ email_sender, email_gist });
        expect(out, label).not.toMatch(/\s{2}/); // no gap where a value was
        expect(out, label).not.toMatch(/[.:]\s*[-.]\s/); // no orphaned separator
        expect(out, label).not.toMatch(/https?:\/\//);
      }
    }
  });

  it("still ends as a clean sentence now that no link trails it", () => {
    // The link used to be the last token, so removing it exposed whatever
    // separator sat in front of it. A trailing space, period-space, or bare
    // hyphen is exactly the class of defect that started this whole thread.
    const out = renderAlert(
      "s_notify_sales",
      { email_sender: "James (KYP Ads)", email_gist: "Wants pricing." },
      TRIGGER
    );
    expect(out).not.toMatch(/https?:\/\//);
    expect(out).toBe(out.trimEnd());
    expect(out).toMatch(/[.!?]$/);
    expect(out).not.toMatch(/[.:]\s*[-.]\s*$/);
    expect(out).not.toMatch(/\s{2}/);
  });

  it("appends the invite start in the owner's timezone when the mail is an invite", () => {
    // Nov 20 2026: the triage text said "Wednesday 25 Nov 2026" because it
    // copied the invite's GMT+8 wall time. The scope now carries the
    // converted time, and the alert ends with it.
    expect(
      renderAlert(
        "s_notify_sales",
        {
          email_sender: "James (KYP Ads)",
          email_gist: "Wants a strategy call."
        },
        { ...TRIGGER, invite_start_local: "Invite: Tue Nov 24, 9:00 AM MST" }
      )
    ).toBe(
      "[AiFlow] Sales email from redacted11@example.com James (KYP Ads). Subject: Introductions. " +
        "Wants a strategy call. Invite: Tue Nov 24, 9:00 AM MST"
    );
  });

  it("leaves no dangling Invite label when the mail is not an invite", () => {
    // The var is absent from the scope for ordinary mail, so the template
    // must collapse the whole fragment, label included, not leave "Invite:"
    // stranded at the end of the text.
    const out = renderAlert(
      "s_notify_sales",
      { email_sender: "James (KYP Ads)", email_gist: "Wants pricing." },
      TRIGGER
    );
    expect(out).not.toContain("Invite");
    expect(out).toBe(
      "[AiFlow] Sales email from redacted11@example.com James (KYP Ads). Subject: Introductions. " +
        "Wants pricing."
    );
  });

  it("fits in one or two segments with a realistic payload", () => {
    // Operational SMS is metered per segment; an alert that routinely ran to
    // four parts would be a cost regression, not just an ugly one.
    const out = renderAlert(
      "s_notify_sales",
      {
        email_sender: "James (KYP Ads)",
        email_gist: "Wants a demo of the voice coworker for a 12-clinic group by Friday."
      },
      { ...TRIGGER, subject: "Re: Introductions and next steps for the clinic rollout" }
    );
    expect(out.length).toBeLessThanOrEqual(306); // 2 GSM segments
  });
});

describe("HQ inbox triage: invite times render in the owner's timezone", () => {
  it("templates the invite start into every owner alert", () => {
    // Nov 20 2026: the triage text copied the invite's GMT+8 wall time.
    // Every arm must carry the converted time, not just sales.
    expect(notifySteps.map((s) => s.id).sort()).toEqual([...NOTIFY_IDS].sort());
    for (const step of notifySteps) {
      expect(step.message, step.id).toContain("{{trigger.invite_start_local}}");
    }
  });

  it("tells the gist extractor not to copy an invite's wall-clock time", () => {
    // The converted time is the source of truth, so the gist must not
    // restate the wrong one alongside it.
    const gistStep = steps.find((s) =>
      s.fields?.some((f) => f.name === "email_gist")
    );
    const gist = gistStep?.fields?.find((f) => f.name === "email_gist");
    expect(gist?.description).toContain("do not copy its wall-clock date or time");
    expect(gist?.description).toContain("rendered separately in the owner's time zone");
  });
});

describe("HQ inbox triage: writing rules hold in the shipped copy", () => {
  it("carries no em dash anywhere in the definition", () => {
    // The live text's bare "-" WAS an em dash: gsmSafeSmsText rewrites the
    // character on the way out, so the rule can be broken in shipped copy
    // without ever showing the character. Asserted on the whole serialized
    // definition, prompts included (rule 4 covers AI prompts too).
    expect(JSON.stringify(definition)).not.toContain("—");
  });

  it("never calls the product an AI receptionist", () => {
    expect(JSON.stringify(definition)).not.toMatch(/ai receptionist/i);
  });
});

describe("HQ inbox triage: a sales lead gets answered, not just announced", () => {
  const inArm = (id: string) => steps.find((s) => s.id === id) as Record<string, unknown> | undefined;

  it("drafts BOTH notes and sends them as two separate emails", () => {
    /**
     * Aug 9 2026. One reply-all thanking the introducer and pitching the
     * prospect reads oddly to both: each sees a paragraph written for the
     * other, and on a phone the recipient list is not even visible, so it
     * looks like a direct message that mentions a stranger.
     */
    expect(inArm("s_draft_prospect")).toMatchObject({ type: "run_agent", agentId: AGENT_ID });
    expect(inArm("s_draft_intro")).toMatchObject({ type: "run_agent", agentId: AGENT_ID });
    // Each note says which one it is, or the agent cannot tell them apart.
    expect(String(inArm("s_draft_prospect")?.input)).toContain("WRITE: PROSPECT");
    expect(String(inArm("s_draft_intro")?.input)).toContain("WRITE: INTRODUCER");
    // They save to different vars, or the second overwrites the first.
    expect(inArm("s_draft_prospect")?.saveAs).toBe("email_draft_prospect");
    expect(inArm("s_draft_intro")?.saveAs).toBe("email_draft_intro");

    // Both threaded, and NEITHER reply-all: mirroring would put both parties
    // back on both messages and undo the whole point of writing two.
    for (const id of ["s_send_intro", "s_send_prospect"]) {
      expect(inArm(id), id).toMatchObject({
        type: "send_email",
        replyToEmailLogId: "{{trigger.email_log_id}}",
        replyAll: false
      });
    }
  });

  it("addresses each note to its own person", () => {
    // The introducer is in From; the prospect is whoever is left after us and
    // the sender, which is exactly what others_to resolves to.
    expect(inArm("s_send_intro")?.to).toBe("{{trigger.from}}");
    expect(inArm("s_send_prospect")?.to).toBe("{{trigger.others_to}}");
    // Extra prospects ride on cc, since `to` takes a single address.
    expect(inArm("s_send_prospect")?.cc).toEqual(["{{trigger.others_cc}}"]);
    // And the two notes never cross: neither carries the other's body.
    expect(String(inArm("s_send_intro")?.body)).toBe("{{vars.email_draft_intro}}");
    expect(String(inArm("s_send_prospect")?.body)).toBe("{{vars.email_draft_prospect}}");
  });

  it("signs both emails with the branded platform signature", () => {
    /**
     * The real sign-off (logo, founder, phone) from branded-html.ts, composed
     * by the send path rather than written by the model: a signature is exact
     * by nature, and a model asked for one invents a title or a phone number.
     * I hand-wrote a replacement once and it was wrong on every line.
     */
    for (const id of ["s_send_intro", "s_send_prospect"]) {
      expect(inArm(id), id).toMatchObject({ brandedSignature: true });
      // Still plain text in the definition: the HTML part is built at send
      // time, so no markup ever sits in a flow template.
      expect(String(inArm(id)?.body), id).not.toMatch(/<[a-z]/i);
    }
  });

  it("shows Brian both notes, labelled with who gets each", () => {
    const prompt = String(inArm("s_gate")?.prompt);
    expect(prompt).toContain("{{vars.email_draft_intro}}");
    expect(prompt).toContain("{{vars.email_draft_prospect}}");
    // Labelled by recipient, or two blocks of text are indistinguishable.
    expect(prompt).toContain("To {{trigger.from}}:");
    expect(prompt).toContain("To {{trigger.others_to}}:");
  });

  it("lets Brian answer the gate with changes, and rewinds to the FIRST draft", () => {
    // His actual reply shape is a pick PLUS a change, which a digit cannot
    // express. The rewind must land on the first drafting step so BOTH notes
    // are rewritten: rewinding to the second would leave a stale prospect
    // note beside a freshly changed introducer note.
    expect(inArm("s_gate")).toMatchObject({
      allowModify: { redraftStepId: "s_draft_prospect" }
    });
    const ids = steps.map((x) => x.id);
    expect(ids.indexOf("s_draft_prospect")).toBeLessThan(ids.indexOf("s_draft_intro"));
  });

  it("feeds his words back into both redrafts", () => {
    // The rewind only does something if each drafter reads what he said.
    for (const id of ["s_draft_prospect", "s_draft_intro"]) {
      expect(String(inArm(id)?.input), id).toContain("{{vars.approval_note}}");
    }
  });

  it("still tells him when the drafter declines to answer", () => {
    // A real sales lead must never resolve to silence. Everything hangs off
    // the INTRODUCER note, because there is always a sender: the prospect
    // note is NO_REPLY whenever nobody else is on the mail, which is a normal
    // outcome rather than a decline.
    expect(inArm("s_gate")).toMatchObject({ when: { notEquals: "NO_REPLY" } });
    expect(inArm("s_send_intro")).toMatchObject({ when: { notEquals: "NO_REPLY" } });
    expect(inArm("s_notify_sales")).toMatchObject({ when: { equals: "NO_REPLY" } });
  });

  it("skips only the prospect note when there is no prospect", () => {
    // Two independent guards, because either alone leaves a hole: the drafter
    // returns NO_REPLY, and the send's templated `to` renders empty, which the
    // planner skips rather than failing the run.
    expect(inArm("s_send_prospect")).toMatchObject({
      when: { var: "email_draft_prospect", notEquals: "NO_REPLY" },
      to: "{{trigger.others_to}}"
    });
  });

  it("leaves support and billing on the alert-only path", () => {
    // Deliberate first rollout: only sales leads are answered automatically.
    for (const id of ["s_notify_support", "s_notify_billing"]) {
      expect(inArm(id), id).toMatchObject({ type: "notify_owner" });
    }
    expect(inArm("s_send_support")).toBeUndefined();
    expect(inArm("s_send_billing")).toBeUndefined();
  });
});

describe("HQ inbox triage: moving the paging did not lose the cooldown", () => {
  it("does NOT cool the approval gate, so every real follow-up still asks", () => {
    /**
     * A reversal, and the reason matters.
     *
     * The gate carried THREAD_COOLDOWN while it was an ALERT: a second message
     * on a conversation Brian had already been texted about stayed quiet
     * (#1191). It is now the APPROVAL, and since Aug 10 2026 the email
     * coworker no longer answers threads we have written on. A cooled gate
     * therefore means a genuine follow-up is classified, filed, and answered
     * by nobody: no reply, no text, silence.
     *
     * The #1191 duplicate is still covered by a better guard: a message with
     * no new ask makes the drafter return NO_REPLY, so no gate parks at all,
     * and the fallback alert keeps its cooldown so owner PAGING stays deduped.
     */
    const gate = steps.find((s) => s.id === "s_gate") as Record<string, unknown> | undefined;
    expect(gate?.cooldown).toBeUndefined();
    // The gate only exists when there IS a draft, which is what replaces it.
    expect(gate?.when).toEqual({ var: "email_draft_intro", notEquals: "NO_REPLY" });
    // And the alert that fires when there is no draft is still deduped.
    const notify = steps.find((s) => s.id === "s_notify_sales") as Record<string, unknown> | undefined;
    expect(notify?.cooldown).toEqual(THREAD_COOLDOWN);
  });

  it("leaves every owner-paging step in this flow cooled down", () => {
    // Whole-flow sweep rather than a per-step list, so a future step that
    // texts the owner cannot be added without a cooldown decision.
    // The approval gate is deliberately NOT cooled (see above): it is the
    // approval, not an alert, and cooling it silences a real follow-up.
    const paging = steps.filter((s) => s.type === "notify_owner");
    expect(paging.length).toBeGreaterThanOrEqual(4);
    for (const step of paging) {
      expect((step as Record<string, unknown>).cooldown, step.id).toEqual(THREAD_COOLDOWN);
    }
  });
});

describe("HQ inbox triage: nothing sends without a human saying so", () => {
  it("puts BOTH sends directly after the gate, and says the gate guards two", () => {
    /**
     * The gate's skip semantics guard "the steps directly after it", and a
     * cooling gate takes the same path. That advance defaulted to ONE step,
     * so a gate followed by two sends skipped the introducer note and mailed
     * the prospect anyway, with nobody having approved it.
     *
     * Adjacency AND the count are both load-bearing, so both are pinned: a
     * step inserted between them, or a third send added without bumping
     * guardsNextSteps, puts unapproved mail in front of a stranger.
     */
    const arm = (
      definition.steps.find((s) => s.id === "s_route") as {
        branches?: { id: string; steps: { id: string; type: string }[] }[];
      }
    ).branches?.find((b) => b.id === "b_sales");
    const ids = (arm?.steps ?? []).map((s) => s.id);
    const gateAt = ids.indexOf("s_gate");
    expect(ids[gateAt + 1]).toBe("s_send_intro");
    expect(ids[gateAt + 2]).toBe("s_send_prospect");

    const gate = steps.find((x) => x.id === "s_gate") as { guardsNextSteps?: number } | undefined;
    expect(gate?.guardsNextSteps).toBe(2);
  });

  it("declares a guard count that matches the sends actually behind the gate", () => {
    // Derived rather than hard-coded, so adding a third send fails here
    // instead of silently escaping the approval.
    const arm = (
      definition.steps.find((s) => s.id === "s_route") as {
        branches?: { id: string; steps: { id: string; type: string }[] }[];
      }
    ).branches?.find((b) => b.id === "b_sales");
    const armSteps = arm?.steps ?? [];
    const gateAt = armSteps.findIndex((s) => s.id === "s_gate");
    let sendsBehind = 0;
    for (let i = gateAt + 1; i < armSteps.length && armSteps[i].type === "send_email"; i += 1) {
      sendsBehind += 1;
    }
    const gate = steps.find((x) => x.id === "s_gate") as { guardsNextSteps?: number } | undefined;
    expect(gate?.guardsNextSteps ?? 1).toBe(sendsBehind);
  });

  it("has exactly one step that can send mail, and it sits behind the gate", () => {
    // A second send anywhere in the flow would not be covered by the gate,
    // and this is email to a stranger from Brian's own address.
    const sends = steps.filter((s) => s.type === "send_email");
    expect(sends.map((s) => s.id)).toEqual(["s_send_intro", "s_send_prospect"]);
    // Both sit behind the one gate, and the gate says it covers both.
    const gate = steps.find((x) => x.id === "s_gate") as { guardsNextSteps?: number } | undefined;
    expect(gate?.guardsNextSteps).toBe(sends.length);
  });
});

describe("HQ inbox triage: stage 3 narrows automated_important to decide-now only", () => {
  /**
   * Dec 2 2026, Brian's decision: the automated_important owner-notify text
   * fires ONLY when he must decide right now. Password reminders, OTP codes,
   * Meta billing hygiene, add-payment deadlines with no failed charge, and
   * routine expected sign-in mail all reached stage 2's important tier and
   * texted him, because stage 2's wording was written when the tier was the
   * only one that could page.
   *
   * Follow-up, Brian's call Dec 2 11:13 PM: OAuth verification
   * acknowledgements, "verify your domain" style requests, and app-review
   * rejections asking for an updated build are label only too. They do not
   * text, even though stage 2 still files them as automated_important.
   * Only the four decide-now cases keep texting, plus a reply that
   * continues a conversation we are in (the part 1 hard constraint that
   * the conversation-we-are-in rows keep their tier still stands; the
   * follow-up changed only the three platform-ask rows).
   *
   * Stage 3 is a small classify step after s_classify_detail and before
   * s_route that re-sorts automated_important into decide-now (still texts)
   * and everything else (label only). Stage 1 and stage 2 text stays byte
   * for byte identical: the Nov 2026 history says reworded tier wording is
   * how the nightly regressed (#2298 tried "decide now" wording in stage 2
   * and the Nov 23 nightly moved six pinned rows at once; #2321 restored the
   * August wording).
   */
  const stage3 = definition.steps.find((s) => s.id === "s_classify_decide_now");
  const stage1 = steps.find((s) => s.id === "s_classify");
  const stage2 = steps.find((s) => s.id === "s_classify_detail");

  it("exists, runs only on automated_important, and saves into decide_now_kind", () => {
    expect(stage3?.type).toBe("classify");
    expect(stage3?.when).toEqual({ var: "email_kind", equals: "automated_important" });
    // Never email_kind: classifyStep writes the reserved "unclear" fallback
    // into saveAs on an unparseable response, which would overwrite the
    // successful stage 2 tier. s_route_decide_now routes on this var.
    expect(stage3?.saveAs).toBe("decide_now_kind");
  });

  it("sits after s_classify_detail and before s_route_decide_now", () => {
    const ids = definition.steps.map((s) => s.id);
    expect(ids.indexOf("s_classify_decide_now")).toBe(ids.indexOf("s_classify_detail") + 1);
    expect(ids.indexOf("s_classify_decide_now")).toBe(ids.indexOf("s_route_decide_now") - 1);
    expect(ids.indexOf("s_route_decide_now")).toBe(ids.indexOf("s_route") - 1);
  });

  it("has exactly two categories, both 200 characters or fewer", () => {
    expect(stage3?.categories?.map((c) => c.value)).toEqual([
      "automated_important",
      "automated_notice"
    ]);
    for (const c of stage3?.categories ?? []) {
      expect(c.description?.length, c.value).toBeGreaterThan(0);
      expect(c.description?.length, c.value).toBeLessThanOrEqual(200);
    }
  });

  it("names the four decide-now cases on the important side", () => {
    const important = stage3?.categories?.find((c) => c.value === "automated_important");
    expect(important?.description).toMatch(/outage|incident/i);
    expect(important?.description).toMatch(/suspension/i);
    expect(important?.description).toMatch(/failed payment/i);
    expect(important?.description).toMatch(/unrecognized login/i);
    // And keeps the conversation reply: a reply that continues a
    // conversation we are in still texts.
    expect(important?.description).toMatch(/conversation we are in/i);
    // But NOT the three platform asks Brian pulled from texting Dec 2
    // 11:13 PM: OAuth verification, domain verification, and app-review
    // rejections are label only now, so the important side must not name
    // them.
    expect(important?.description).not.toMatch(/verify|OAuth|domain|app-review/i);
  });

  it("names the demoted classes on the notice side", () => {
    const notice = stage3?.categories?.find((c) => c.value === "automated_notice");
    expect(notice?.description).toMatch(/password/i);
    expect(notice?.description).toMatch(/one-time code/i);
    expect(notice?.description).toMatch(/add-payment|billing hygiene/i);
    expect(notice?.description).toMatch(/expected sign-in/i);
    // The three Brian pulled from texting Dec 2 11:13 PM.
    expect(notice?.description).toMatch(/OAuth/i);
    expect(notice?.description).toMatch(/domain verification/i);
    expect(notice?.description).toMatch(/app-review/i);
  });

  it("asks whether Brian must act now, on mail that already counts as important", () => {
    expect(stage3?.question).toMatch(/already counts as important/i);
    expect(stage3?.question).toMatch(/decide or act|act now|must act/i);
  });

  it("leaves stage 1 and stage 2 category descriptions byte for byte identical", () => {
    // Pinned exactly as main has them today. Any rewording here is how the
    // Nov 23 nightly moved six pinned rows at once; #2321 restored the
    // August wording, and this is the tripwire that keeps it restored.
    expect(stage1?.categories).toEqual([
      {
        value: "sales_lead",
        description:
          "A NEW prospect's first actionable ask about buying or trying New Coworker. Not a vendor, partner, or anyone we already work with. A [Contact form] subject or a thank-you is not enough."
      },
      {
        value: "vendor_partner",
        description:
          "A vendor, partner, or existing working relationship. Follow-ups, playbooks, status updates, or collaboration asks from people we correspond with. Not a new sales lead. Not bulk or vendor notices."
      },
      {
        value: "other_mail",
        description:
          "Everything else: support, billing, receipts, bulk, platform reviews, and routine or important automated notices."
      }
    ]);
    expect(stage2?.categories).toEqual([
      {
        value: "support",
        description:
          "An existing customer or user needing help, reporting a problem, or asking an account question"
      },
      {
        value: "billing",
        description:
          "Invoice we owe, failed/declined charge, dispute on a service we keep. NOT paid receipts, NOT statement-available with no receipt, NOT hosting notices, NOT add-payment deadline with no failed charge."
      },
      {
        value: "automated_important",
        description:
          "Asks us to do, verify or respond, outage, incident, security alert, continues a conversation we are in; add-payment-method reminders with no failed charge (stage 3 sorts these). NOT hosting notices"
      },
      {
        value: "billing_receipt",
        description:
          "Paid receipt/invoice PDF or charge confirmation IN the email or attachment. Statement-available / log-in-to-view with NO receipt is NOT this."
      },
      {
        value: "automated_bulk",
        description:
          "Bulk mail nobody ever needs to read again and that we are not already corresponding on: marketing, newsletters, product announcements, promotions, event invitations, vendor drip campaigns"
      },
      {
        value: "automated_review",
        description:
          "A platform outcome that is DONE and needs no reply: our app review approved or published, a marketplace listing live, OAuth or domain verified, a rate change on a service we run on"
      },
      {
        value: "automated_notice",
        description:
          "Routine mail that asks nothing of us, not part of a conversation we are in: alert copies, calendar invites, digests. ANY hosting renewal or server notice, even canceled or asking us to restore"
      }
    ]);
  });

  it("keeps the full stage 2 category list unchanged", () => {
    expect(stage2?.categories?.map((c) => c.value).sort()).toEqual([
      "automated_bulk",
      "automated_important",
      "automated_notice",
      "automated_review",
      "billing",
      "billing_receipt",
      "support"
    ]);
  });

  it("still texts only on automated_important, with the cooldown", () => {
    const notify = steps.find((s) => s.id === "s_notify_automated");
    expect(notify?.when).toEqual({ var: "email_kind", equals: "automated_important" });
    expect(notify?.cooldown).toEqual(THREAD_COOLDOWN);
    // No notify_owner step is reachable for automated_notice: the demoted
    // classes are label only.
    expect(notifySteps.some((n) => n.when?.equals === "automated_notice")).toBe(false);
  });

  it("still passes the real authoring validator with stage 3 in place", () => {
    expect(() => parseAiFlowDefinition(buildHqInboxTriageDefinition(AGENT_ID))).not.toThrow();
  });
});

describe("HQ inbox triage: a stage 3 unclear must not drop already-important mail", () => {
  /**
   * Dec 3 2026 follow-up fix. Stage 3 used to save into email_kind, and
   * classifyStep always writes parseClassifyChoice into vars[saveAs], so an
   * unparseable or missing model response became the reserved fallback
   * "unclear" and overwrote the successful stage 2 automated_important.
   * After that the mail matched no branch arm, no notify, and no organize
   * step: it neither texted nor got an HQ/Automated label. The comment on
   * s_route that unclear is "filed by the organize steps below" was wrong:
   * no organize when matches unclear.
   *
   * Stage 3 now saves into decide_now_kind, and a branch step after it
   * routes on that var: still-important (or unclear) texts and labels,
   * demoted labels only. email_kind is never overwritten by stage 3, so an
   * unclear keeps the mail important. A failed parse on a demoted class
   * stays important and texts once; that is the accepted cost, and it is
   * strictly better than a decide-now mail falling silent.
   *
   * The simulation below is the worker's own planner: planStep for stage 3
   * (which returns the classify action with its saveAs), then the worker's
   * write of the model's parsed choice into that var, then planStep for the
   * branch (which records the chosen arm). No model call runs here.
   */
  const stage3 = definition.steps.find((s) => s.id === "s_classify_decide_now");
  const branch = definition.steps.find((s) => s.id === "s_route_decide_now");
  const notify = steps.find((s) => s.id === "s_notify_automated");
  const orgImportant = steps.find((s) => s.id === "s_org_automated_important");
  const orgDemoted = steps.find((s) => s.id === "s_org_automated_demoted");
  const orgNotice = steps.find((s) => s.id === "s_org_automated");

  const asEngine = (s: StepJson | undefined) => s as unknown as EngineFlowStep;
  const asCondition = (c: StepJson["when"]) => c as unknown as StepCondition;

  type Stage3Outcome = "automated_important" | "automated_notice" | "unclear";

  /**
   * Run the planner the way the worker would after stage 2 said
   * automated_important and stage 3 answered with `outcome`. Returns the
   * run vars after the worker's write of the parsed choice.
   */
  function runStage3(outcome: Stage3Outcome): Record<string, unknown> {
    const vars: Record<string, unknown> = { email_kind: "automated_important" };
    const plan = planStep(asEngine(stage3), { vars });
    expect(plan.ok).toBe(true);
    if (!plan.ok || plan.action.kind !== "classify") {
      throw new Error("stage 3 did not plan as a classify step");
    }
    // The worker writes the model's parsed choice (or the reserved
    // "unclear" on an unparseable or missing response) into saveAs.
    vars[plan.action.saveAs] = outcome;
    return vars;
  }

  /** Plan the decide-now branch on the vars stage 3 left; record its choice. */
  function runBranch(vars: Record<string, unknown>): string {
    expect(branch?.when).toBeDefined();
    expect(evaluateStepCondition(asCondition(branch?.when), { vars })).toBe(true);
    const plan = planStep(asEngine(branch), { vars });
    expect(plan.ok).toBe(true);
    if (!plan.ok || plan.action.kind !== "set_vars") {
      throw new Error("decide-now branch did not plan as a set_vars step");
    }
    const chosen = plan.action.vars[branchChoiceVar("s_route_decide_now")];
    expect(typeof chosen).toBe("string");
    vars[branchChoiceVar("s_route_decide_now")] = chosen;
    return chosen;
  }

  it("stage 3 saves into decide_now_kind, never into email_kind", () => {
    expect(stage3?.type).toBe("classify");
    expect(stage3?.saveAs).toBe("decide_now_kind");
    expect(stage3?.saveAs).not.toBe("email_kind");
  });

  it("after a stage 3 unclear, email_kind is still automated_important", () => {
    const vars = runStage3("unclear");
    expect(vars.decide_now_kind).toBe("unclear");
    expect(vars.email_kind).toBe("automated_important");
  });

  it("after a stage 3 unclear, the mail still texts and still gets the HQ/Automated label", () => {
    const vars = runStage3("unclear");
    expect(runBranch(vars)).toBe("b_still_important");
    // The notify and organize steps sit on the still-important arm, and
    // their own whens still match: email_kind was never overwritten.
    const path = [{ branchStepId: "s_route_decide_now", armId: "b_still_important" }];
    expect(isOnActivePath(path, vars)).toBe(true);
    expect(evaluateStepCondition(asCondition(notify?.when), { vars })).toBe(true);
    expect(evaluateStepCondition(asCondition(orgImportant?.when), { vars })).toBe(true);
    expect(notify?.type).toBe("notify_owner");
    expect(notify?.cooldown).toEqual(THREAD_COOLDOWN);
    expect(orgImportant?.addLabels).toEqual(["HQ/Automated"]);
  });

  it("a successful automated_notice still demotes: no text, label only", () => {
    const vars = runStage3("automated_notice");
    expect(runBranch(vars)).toBe("b_demoted");
    // The notify step is on the other arm, so the worker skips it as
    // branch_not_taken; the demoted organize step is on the taken arm.
    const stillPath = [{ branchStepId: "s_route_decide_now", armId: "b_still_important" }];
    const demotedPath = [{ branchStepId: "s_route_decide_now", armId: "b_demoted" }];
    expect(isOnActivePath(stillPath, vars)).toBe(false);
    expect(isOnActivePath(demotedPath, vars)).toBe(true);
    expect(evaluateStepCondition(asCondition(orgDemoted?.when), { vars })).toBe(true);
    expect(orgDemoted?.type).toBe("email_organize");
    expect(orgDemoted?.addLabels).toEqual(["HQ/Automated"]);
    // The label comes from the demoted arm's own organize step, not from
    // s_org_automated: email_kind is still automated_important, so that
    // step's when (automated_notice) does not match demoted mail.
    expect(evaluateStepCondition(asCondition(orgNotice?.when), { vars })).toBe(false);
  });

  it("a successful automated_important still texts and labels", () => {
    const vars = runStage3("automated_important");
    expect(runBranch(vars)).toBe("b_still_important");
    const path = [{ branchStepId: "s_route_decide_now", armId: "b_still_important" }];
    expect(isOnActivePath(path, vars)).toBe(true);
    expect(evaluateStepCondition(asCondition(notify?.when), { vars })).toBe(true);
    expect(evaluateStepCondition(asCondition(orgImportant?.when), { vars })).toBe(true);
  });

  it("the branch runs only on automated_important, so its arms cannot fire for other mail", () => {
    // Stage 3 never ran here, so decide_now_kind is absent: a bare
    // notEquals arm would pass on the missing var. The branch's own when
    // is the guard that closes that trap.
    for (const kind of ["support", "automated_notice", "automated_bulk", "billing"]) {
      expect(
        evaluateStepCondition(asCondition(branch?.when), { vars: { email_kind: kind } })
      ).toBe(false);
    }
    expect(
      evaluateStepCondition(asCondition(branch?.when), {
        vars: { email_kind: "automated_important" }
      })
    ).toBe(true);
  });

  it("the branch sits after stage 3 and before s_route, with two arms and an empty else", () => {
    const ids = definition.steps.map((s) => s.id);
    expect(ids.indexOf("s_route_decide_now")).toBe(ids.indexOf("s_classify_decide_now") + 1);
    expect(ids.indexOf("s_route_decide_now")).toBe(ids.indexOf("s_route") - 1);
    expect(branch?.type).toBe("branch");
    expect(branch?.when).toEqual({ var: "email_kind", equals: "automated_important" });
    expect(branch?.branches?.map((b) => b.id)).toEqual(["b_still_important", "b_demoted"]);
    expect(branch?.branches?.[0].condition).toEqual({
      var: "decide_now_kind",
      notEquals: "automated_notice"
    });
    expect(branch?.branches?.[1].condition).toEqual({
      var: "decide_now_kind",
      equals: "automated_notice"
    });
    expect(branch?.else).toEqual([]);
  });

  it("the demoted organize step labels HQ/Automated and never reads, archives, or trashes", () => {
    expect(orgDemoted?.type).toBe("email_organize");
    expect(orgDemoted?.addLabels).toEqual(["HQ/Automated"]);
    expect(orgDemoted?.markRead).toBeUndefined();
    expect(orgDemoted?.markUnread).toBeUndefined();
    expect(orgDemoted?.archive).toBeUndefined();
    expect(orgDemoted?.trash).toBeUndefined();
  });
});
