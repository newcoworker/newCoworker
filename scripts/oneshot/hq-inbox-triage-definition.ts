/**
 * The HQ team-inbox triage flow's definition, extracted from its applier so
 * tests can pin the copy without the applier's env load and Supabase
 * connection running as a side effect (same split as
 * kyp-lead-flow-definition.ts).
 *
 * Why it is pinned: every defect this flow shipped on Aug 5 2026 was a quiet
 * one. An em dash rendered as a bare hyphen, a model-extracted subject came
 * back empty and left a hole in the text, and a reply on a thread Brian had
 * already been told about texted him again. None of it failed a test, because
 * none of it was under one. tests/oneshot-hq-inbox-triage-definition.test.ts
 * is that test.
 *
 * See setup-hq-inbox-triage-flow.ts for the operational notes (drift history,
 * how to apply).
 */

import { NO_REPLY_SENTINEL } from "./hq-inbox-reply-drafter.ts";

/** The HQ tenant (New Coworker, internal). */
export const HQ_BUSINESS_ID = "8f3a5c21-7e94-4b6a-9d02-c4e8b1f6a37d";

/** Upsert key: the flow is looked up by name, so this must not change. */
export const FLOW_NAME = "Team inbox triage (HQ)";

/** workspace_oauth_connections.id of the HQ Google (Gmail) connection. */
export const GMAIL_CONNECTION_ROW_ID = "16cff2b9-b4d3-421c-b25d-b40edd80c9a8";

/**
 * NO LINK IN THE ALERT. Deliberate, after trying two.
 *
 * `mail.google.com/#all/<id>` opened Gmail on the WEB from a phone, so Brian
 * had to sign in and hunt for the message his own text had just summarized.
 * Swapping it for our own /dashboard/emails?id=<uuid> moved the login wall
 * rather than removing it: the dashboard still wants a session on a phone that
 * usually does not have one.
 *
 * So the text carries everything needed to act instead of a pointer to it: who
 * sent it, the subject, the ask, and the full draft. Approval is a digit
 * reply, which needs no browser at all. The mail is labelled and filed in
 * Gmail either way, so it is one search from the inbox when he does want it.
 */

/**
 * One text per Gmail conversation per working day. Brian got an intro AND its
 * "Re:" reply as two near-identical alerts minutes apart; the second carried
 * no new ask. A reply the next day is genuinely new and alerts again.
 */
export const THREAD_COOLDOWN = { key: "{{trigger.thread_id}}", minutes: 720 } as const;

/**
 * NEVER MARKS READ. Not one step, not one tier. Brian's rule, Aug 17 2026.
 *
 * Three `email_organize` steps used to carry `markRead: true`
 * (`automated_notice`, `billing_receipt`, `automated_bulk`), so mail that had
 * never been in front of a human arrived already read. Two live examples on
 * Aug 17: a Zoom Marketplace notice that our OAuth update was approved and
 * published, and a Telnyx notice that Global Voice Conversational rates change
 * on Aug 20. Both are routine by the classifier's definition and both are
 * things Brian wanted to actually see. The read mark is what hid them.
 *
 * The reasoning it replaced was sound but solved the wrong problem: bulk mail
 * with no working unsubscribe was piling up unread, and marking it read
 * cleared the badge. Labels already solve that, and they solve it without the
 * flow lying about what a human has looked at. An unread count that is honest
 * is worth more than an unread count that is small.
 *
 * `markUnread` is gone for the same reason, from the other direction: with
 * nothing marking mail read, forcing `automated_important` back to unread can
 * only ever undo a human who read it in the minute before the poll. Read state
 * belongs to the reader. This flow labels, stars, and bins; it does not touch
 * whether a message has been read.
 *
 * The OTHER path that can mark a triggering email read is the poller
 * (`markGmailMessageHandled` in src/lib/ai-flows/email-poll.ts), and it does
 * not reach this flow: it fires only for a flow with an UNCONDITIONAL
 * `send_email` on the trunk, and every send here sits inside the `b_sales`
 * branch behind a `when`. That predicate was deliberately narrowed for exactly
 * this flow; see its comment. Adding a trunk-level unguarded `send_email` here
 * would silently re-enable read-marking on every message the flow sees.
 *
 * `tests/oneshot-hq-inbox-triage-definition.test.ts` fails on any step that
 * sets either field, so this cannot come back by accident.
 */

/**
 * @param replyDrafterAgentId `business_agents.id` of the reply drafter the
 *   applier upserts before authoring. Passed in rather than hardcoded because
 *   the agent is created by the same one-shot: a literal uuid here would be a
 *   promise the seeding step has to keep, and the two would drift the first
 *   time the agent was recreated.
 */
export function buildHqInboxTriageDefinition(replyDrafterAgentId: string) {
  return {
    version: 1,
    /**
     * OUT OF THE DAILY SUMMARY. Brian's request, Aug 17 2026.
     *
     * This flow polls Gmail on a timer, so its run count tracks how much mail
     * arrived, not how much happened. The Aug 17 daily summary was 21 events,
     * 17 of them one line each reading "Team inbox triage (HQ), done", with the
     * day's single real call and single new customer underneath. The summary is
     * for the things Brian did not already watch happen; this flow texts him
     * the moment anything here needs him, so its runs are the one part of that
     * email he can never act on.
     *
     * Pinned here rather than left to the dashboard toggle for the same reason
     * everything else in this file is pinned: re-running the applier resets the
     * live row to this definition, so a preference that lived only in the
     * dashboard would silently revert on the next `--apply`.
     *
     * Note this is a DIFFERENT control from `digest_customer_facing_only`
     * (set on HQ by set-hq-digest-prefs.ts), which decides whether the digest
     * sends at all on a quiet day. That one did not help here: Aug 17 had a
     * real call and a real new customer, so the digest correctly sent, and then
     * buried both.
     */
    options: { hideFromDigest: true },
    trigger: {
      channel: "email",
      connectionId: GMAIL_CONNECTION_ROW_ID,
      conditions: []
    },
    steps: [
      {
        id: "s_extract",
        type: "extract_text",
        fields: [
          // No email_subject field: {{trigger.subject}} carries the real subject
          // line verbatim, for free. Asking the model to find it inside an
          // unlabeled "subject\nbody" blob is a guess, and on Aug 5 it guessed
          // "" and shipped an alert whose subject slot was simply blank.
          {
            name: "email_sender",
            description:
              "Who the sender is, as a person and a company, from the signature or the body. Format: 'Name (Company)'. Just the name if there is no company, and an empty string if neither is stated. The email address alone does not count, we already have it."
          },
          /**
           * DISPLAY ONLY, and anchored on purpose.
           *
           * Nothing branches on this number: it sorts the dashboard Emails page
           * so a day's mail can be skimmed worst-first. Routing stays on
           * `s_classify`, whose categories are prose that can be argued with.
           *
           * The bands exist because an unanchored 1-10 is where models cluster
           * and drift. Naming what a 3 and an 8 actually look like will not make
           * the score reproducible, but it keeps it roughly monotonic, which is
           * all an ordering needs. Digits-only because the value is templated
           * straight into `importanceTemplate`, and prose there scores nothing.
           */
          {
            name: "email_importance",
            description:
              "How much this needs Brian, 1-10 only. 1-2 bulk; 3-4 routine notices, sign-in FYIs, OTPs, host expired or renew-now; 5-6 awaited result or cost change; 7-8 customer awaiting reply; 9-10 only a live outage, security alert, suspension we still run, or failed payment."
          },
          {
            name: "email_gist",
            description:
              "Max 18 words: what this sender wants DONE. Start with the ask ('Wants a demo...', 'Needs pricing...'), never with 'The sender' or 'They are'. Keep names, amounts, dates. Empty string if no new ask. For invites, do not copy its wall-clock date or time; rendered separately in the owner's time zone."
          }
        ]
      },
      {
        id: "s_classify",
        /**
         * TWO STAGES, because one model call cannot hold the sales/vendor
         * split AND the seven-way routine split in one question without the
         * tiers bleeding into each other (classify was capped at 8
         * categories, and the live flow keeps the split even after the cap
         * rose to 12).
         *
         * Stage 1 answers only "is this a NEW sales lead, a vendor or
         * partner, or anything else". Stage 2 (s_classify_detail) runs only
         * on other_mail and re-sorts it into the original seven tiers, so
         * the branch arms below keep reading email_kind unchanged.
         *
         * The question carries the Nov 20 2026 Luis Casas fix: his thread
         * ("Re: [Contact form] Quick idea") ran 29 times and classified
         * sales_lead 13 times, because a [Contact form] subject read as a
         * sales signal and the classifier never saw the thread. A contact
         * form subject alone is not a sales signal, and quoted thread text
         * or a [thread] marker showing a vendor, partner, or existing
         * relationship is vendor_partner, not sales_lead. The thread context
         * the poller now attaches (prior messages plus a relationship hint)
         * is what lets the model see that; the question is the instruction
         * that tells it what to do with it.
         *
         * The last sentence is the Nov 23 2026 correction to that fix: the
         * relationship hint says WHO the sender is, not WHAT this mail is.
         * A bulk promo, newsletter, price change, or vendor notice from a
         * sender we already know is other_mail, not vendor_partner. Without
         * the carve-out the marker rule promoted every vendor promo and
         * every vendor service notice to the partner tier, which pages the
         * owner for mail that belongs in stage 2. The first carve-out
         * wording still let a surcharge notice through as vendor_partner
         * on both passes of live run 45293101319, so it now names price
         * changes explicitly, and the vendor_partner description below
         * disclaims bulk and vendor notices outright. The relationship
         * signal decides only the sales_lead vs vendor_partner split;
         * content signals decide the detail tier even when the sender has
         * history.
         */
        type: "classify",
        question:
          "What kind of email is this? A [Contact form] subject is not by itself a sales signal. If quoted thread text or a [thread] marker shows a vendor or partner relationship, pick vendor_partner, not sales_lead. A bulk promo, newsletter, price change, or vendor notice is other_mail, not vendor_partner.",
        categories: [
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
        ],
        saveAs: "email_kind"
      },
      {
        id: "s_classify_detail",
        /**
         * Stage 2 of the Nov 20 2026 split: runs only when stage 1 said
         * other_mail, and overwrites email_kind with the fine tier, so every
         * branch arm and organize step below reads the same var as before.
         *
         * The November rewrite made the descriptions shorter and more
         * operational, each tier saying what it IS in the sender's
         * vocabulary ("host plan-expired, KVM ended") rather than what it
         * is NOT. That rewrite dropped the general action cue ("asks us to
         * do, verify or respond"), the named cases (outage, incident,
         * security alert, breakage), and the conversation cue from
         * automated_important, and gave its neighbours money-urgent
         * vocabulary ("pay hygiene" in notice, "failed payment we keep"
         * in important). The Nov 23 nightly caught all six pinned rows
         * moving at once: verification requests, the OAuth ack, and the
         * app-review rejection lost their tier, the security alert fell
         * to notice, the bland notice on a live thread went routine, and
         * a real bill was claimed by both neighbours. The important and
         * notice descriptions are therefore restored to the August
         * wording, which scored 12/12 on every pinned case including
         * both hosting neighbours. The hosting carve-outs survive the
         * move: billing-posture.ts owns fleet renewals, so a hosting
         * notice is never billing and never important, whatever it asks
         * for (Aug 6 and Aug 20 2026 both paged Brian about boxes
         * flagged never_renew precisely so they would lapse).
         *
         * automated_review is still here, and still silent: a platform
         * outcome that is DONE and needs no reply. An outcome that still
         * wants something from us belongs in automated_important, which is
         * the tier that texts.
         *
         * Dec 5 2026: the classify step caps every category description
         * at 200 chars (schema.ts), so both descriptions below are
         * compressed to fit: billing keeps all three money cases and
         * every NOT item, automated_important keeps the action cue, the
         * named cases, the conversation cue and the NOT item, and names
         * the add-payment deadline case positively. The fuller phrasing
         * ("a charge that failed or was declined", "including reminders
         * to add or update a payment method by a date when no charge has
         * failed") does not fit the cap, so it lives in the unit test
         * comments instead. The word "method" is load-bearing in the
         * compressed clause: without it the model read an invoice due in
         * 3 days as a payment deadline, so that pinned row went 0/3
         * live. An invoice due is money owed; this clause is only about
         * the card on file. The wording went through three live rounds:
         * the verb version moved the vendor surcharge row to bulk
         * (0/3), and so did the noun version with the shortened
         * "(stage 3 sorts)" parenthetical; the first version held the
         * surcharge row 3/3. This version keeps "method" and the full
         * parenthetical.
         */
        type: "classify",
        when: { var: "email_kind", equals: "other_mail" },
        question:
          "This is not a new sales lead and not a vendor or partner email. Which of these fits?",
        categories: [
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
        ],
        saveAs: "email_kind"
      },
      {
        id: "s_classify_decide_now",
        /**
         * Stage 3 of the Dec 2 2026 narrowing: runs only when stage 2 said
         * automated_important, and saves the fine tier into decide_now_kind,
         * NOT into email_kind. A branch step below (s_route_decide_now)
         * routes on that var: still-important (or unclear) texts and
         * labels, demoted labels only.
         *
         * It must not save into email_kind. classifyStep always writes
         * parseClassifyChoice into vars[saveAs], and an unparseable or
         * missing model response becomes the reserved fallback "unclear".
         * When stage 3 saved into email_kind, that fallback overwrote the
         * successful stage 2 automated_important, and the mail then matched
         * no branch arm, no notify, and no organize step: it neither texted
         * nor got an HQ/Automated label. There is no authorable set_vars
         * step in the schema, so the demotion is expressed as a branch on
         * the new var instead: prefer an explicit branch to an LLM classify
         * step when the rule is knowable.
         *
         * Brian's decision: the automated_important owner-notify text fires
         * ONLY when he must decide right now. Password reminders, OTP codes,
         * Meta billing hygiene, add-payment deadlines with no failed charge,
         * and routine expected sign-in mail all reached stage 2's important
         * tier and texted him, because stage 2's wording was written when
         * the tier was the only one that could page.
         *
         * Follow-up, Brian's call Dec 2 11:13 PM: OAuth verification
         * acknowledgements, "verify your domain" style requests, and
         * app-review rejections asking for an updated build are label only
         * too, even though stage 2 still files them as automated_important.
         * Only the four decide-now cases keep texting, plus a reply that
         * continues a conversation we are in (the part 1 hard constraint
         * that the conversation-we-are-in rows keep their tier still
         * stands; the follow-up changed only the three platform-ask rows).
         *
         * Stage 1 and stage 2 text stays byte for byte identical: the Nov
         * 2026 history says reworded tier wording is how the nightly
         * regressed (#2298 tried "decide now" wording in stage 2 and the
         * Nov 23 nightly moved six pinned rows at once; #2321 restored the
         * August wording). Demoting rows here keeps the #2321 rows safe by
         * construction, gives the demotion its own full character budget,
         * and costs one cheap extra model call only on mail that was already
         * going to text.
         *
         * Uncertainty lands in automated_notice ONLY for the demoted
         * classes. A real outage or unrecognized-login mail must never fall
         * to notice, so the important side is worded to win ties on those
         * four cases: it leads with them, and the notice side names only
         * the demoted classes, never the decide-now ones. A parse failure
         * is different from a tie: it lands in the reserved "unclear", and
         * the branch below treats unclear as still important, so a model
         * failure on decide-now mail texts once rather than dropping the
         * mail silently.
         */
        type: "classify",
        when: { var: "email_kind", equals: "automated_important" },
        question:
          "This mail already counts as important. Does Brian have to decide or act on it right now?",
        categories: [
          {
            value: "automated_important",
            description:
              "Must act NOW: live outage or incident, suspension, failed payment, unrecognized login or possible unauthorized access. Or a reply in a conversation we are in."
          },
          {
            value: "automated_notice",
            description:
              "Everything else: password reminders, one-time codes, Meta billing hygiene, add-payment deadlines with no failed charge, expected sign-in mail, OAuth or domain verification, app-review rejections."
          }
        ],
        saveAs: "decide_now_kind"
      },
      /**
       * Decide-now routing for mail stage 2 already marked
       * automated_important.
       *
       * Stage 3 saves its fine tier into decide_now_kind (see above), so
       * this branch is the step that acts on it. It is gated on email_kind
       * itself, which is exactly the condition stage 3 ran under, so
       * decide_now_kind is always set inside: the notEquals arm below is
       * safe, because a missing var would pass notEquals and a branch with
       * no gate would text for mail stage 3 never saw.
       *
       * - b_still_important: stage 3 said automated_important, or it could
       *   not pick a category (unclear). The mail still texts once and
       *   still gets HQ/Automated. A rare model failure on a demoted class
       *   stays important and texts once; that is the accepted cost, and
       *   it is strictly better than a decide-now mail falling silent.
       * - b_demoted: stage 3 said automated_notice. Label only, never a
       *   text. The label comes from the organize step in this arm, not
       *   from s_org_automated below: email_kind is still
       *   automated_important here, so that step's when does not match.
       */
      {
        id: "s_route_decide_now",
        type: "branch",
        when: { var: "email_kind", equals: "automated_important" },
        question: "Did stage 3 keep this mail important, or demote it to label only?",
        branches: [
          {
            id: "b_still_important",
            label: "Still important: text and label",
            condition: { var: "decide_now_kind", notEquals: "automated_notice" },
            steps: [
              /**
               * The automated mail that DOES matter: an outage, a security alert, a
               * lapsing plan, a broken integration. One text, and the mail is left
               * in the inbox on purpose, so the owner's own inbox still shows the
               * thing needing action. Labelled but never archived.
               */
              {
                id: "s_notify_automated",
                type: "notify_owner",
                when: { var: "email_kind", equals: "automated_important" },
                cooldown: THREAD_COOLDOWN,
                message: `Automated alert from {{trigger.from}} {{vars.email_sender}}. Subject: {{trigger.subject}}. {{vars.email_gist}} {{trigger.invite_start_local}}`
              },
              {
                id: "s_org_automated_important",
                type: "email_organize",
                connectionId: GMAIL_CONNECTION_ROW_ID,
                importanceTemplate: "{{vars.email_importance}}",
                when: { var: "email_kind", equals: "automated_important" },
                addLabels: ["HQ/Automated"]
              }
            ]
          },
          {
            id: "b_demoted",
            label: "Demoted: label only, never text",
            condition: { var: "decide_now_kind", equals: "automated_notice" },
            steps: [
              {
                id: "s_org_automated_demoted",
                type: "email_organize",
                connectionId: GMAIL_CONNECTION_ROW_ID,
                importanceTemplate: "{{vars.email_importance}}",
                when: { var: "email_kind", equals: "automated_important" },
                addLabels: ["HQ/Automated"]
              }
            ]
          }
        ],
        else: []
      },
      /**
       * Sales leads get answered, not just announced.
       *
       * A branch rather than three `when` guards because a step's `when` takes
       * exactly ONE condition, and this arm needs both "it is a sales lead"
       * and "the drafter produced something". The arm supplies the first, so
       * the steps inside only have to test the second.
       *
       * The gate's own park text IS the alert here: one message carrying the
       * gist, the draft and the options, instead of an alert followed by a
       * separate approval prompt.
       */
      {
        id: "s_route",
        type: "branch",
        question: "How should this email be handled?",
        branches: [
          {
            id: "b_sales",
            label: "Sales lead: draft both notes and ask",
            condition: { var: "email_kind", equals: "sales_lead" },
            steps: [
              /**
               * TWO notes, not one, and they go out as two emails.
               *
               * A single reply-all thanking the introducer and pitching the
               * prospect reads oddly to both: each sees a paragraph written
               * for the other, and on a phone the recipient list is not even
               * visible, so it looks like a direct message that mentions a
               * stranger. Brian asked for them tailored (Aug 9 2026).
               *
               * The PROSPECT note first, because the gate's redraft rewinds to
               * the first step and both notes should be rewritten together
               * when he asks for changes.
               */
              {
                id: "s_draft_prospect",
                type: "run_agent",
                agentId: replyDrafterAgentId,
                input:
                  "WRITE: PROSPECT\n\n" +
                  "From: {{trigger.from}}\nTo: {{trigger.to}}\nCc: {{trigger.cc}}\nSubject: {{trigger.subject}}\n\n{{trigger.windowText}}\n\nOwner's requested changes (empty on the first draft): {{vars.approval_note}}",
                saveAs: "email_draft_prospect"
              },
              {
                id: "s_draft_intro",
                type: "run_agent",
                agentId: replyDrafterAgentId,
                input:
                  "WRITE: INTRODUCER\n\n" +
                  "From: {{trigger.from}}\nTo: {{trigger.to}}\nCc: {{trigger.cc}}\nSubject: {{trigger.subject}}\n\n{{trigger.windowText}}\n\nOwner's requested changes (empty on the first draft): {{vars.approval_note}}",
                saveAs: "email_draft_intro"
              },
              {
                // Gated on the INTRODUCER note: there is always a sender, so
                // that note exists whenever there is anything to say at all.
                // The prospect note is NO_REPLY when nobody else is on the
                // mail, and its send skips on the same condition.
                id: "s_gate",
                type: "approval_gate",
                when: { var: "email_draft_intro", notEquals: NO_REPLY_SENTINEL },
                allowModify: { redraftStepId: "s_draft_prospect" },
                // TWO sends sit behind this gate. Both "skip" and a cooling
                // gate advance past the steps they guard, and that advance is
                // one by default: without this, skipping would drop the
                // introducer note and still mail the prospect unapproved.
                guardsNextSteps: 2,
                //
                // NO COOLDOWN, deliberately, and this is a reversal.
                //
                // It used to carry THREAD_COOLDOWN so a second message on a
                // conversation Brian had already been texted about stayed
                // quiet (#1191). That made sense while the gate was an ALERT.
                // It is now the APPROVAL, and the coworker no longer answers
                // threads we have written on, so a cooled gate means a genuine
                // follow-up is classified, filed, and answered by nobody: no
                // reply, no text, silence. An approval that skips itself is
                // not an approval.
                //
                // The duplicate #1191 was about is still covered, by a better
                // guard: a message carrying no new ask makes the drafter
                // return NO_REPLY, so no gate parks and no text is sent, and
                // the fallback alert below keeps the cooldown so the OWNER
                // paging stays deduped.
                prompt:
                  "Sales email from {{trigger.from}} {{vars.email_sender}}. {{vars.email_gist}}\n\n" +
                  "To {{trigger.from}}:\n{{vars.email_draft_intro}}\n\n" +
                  "To {{trigger.others_to}}:\n{{vars.email_draft_prospect}}"
              },
              {
                id: "s_send_intro",
                type: "send_email",
                when: { var: "email_draft_intro", notEquals: NO_REPLY_SENTINEL },
                to: "{{trigger.from}}",
                subject: "Re: {{trigger.subject}}",
                body: "{{vars.email_draft_intro}}",
                // Threaded so it lands in the original conversation, but NOT
                // reply-all: mirroring would put the prospect back on this
                // note and undo the whole point of writing two.
                replyToEmailLogId: "{{trigger.email_log_id}}",
                replyAll: false,
                // The real sign-off: logo, founder, phone, from
                // branded-html.ts and docs/email-signatures.html. Composed by
                // the send path, never by the model, and only ever for the
                // platform's own business.
                brandedSignature: true,
                fromConnectionId: GMAIL_CONNECTION_ROW_ID
              },
              {
                // Skips itself when others_to renders empty, which is the
                // planner's templated-recipient skip path, and the drafter
                // returns NO_REPLY for the same case.
                id: "s_send_prospect",
                type: "send_email",
                when: { var: "email_draft_prospect", notEquals: NO_REPLY_SENTINEL },
                to: "{{trigger.others_to}}",
                cc: ["{{trigger.others_cc}}"],
                subject: "Re: {{trigger.subject}}",
                body: "{{vars.email_draft_prospect}}",
                replyToEmailLogId: "{{trigger.email_log_id}}",
                replyAll: false,
                // The real sign-off: logo, founder, phone, from
                // branded-html.ts and docs/email-signatures.html. Composed by
                // the send path, never by the model, and only ever for the
                // platform's own business.
                brandedSignature: true,
                fromConnectionId: GMAIL_CONNECTION_ROW_ID
              },
              {
                // The drafter declined outright. Still tell Brian: a real
                // sales lead must never resolve to silence.
                id: "s_notify_sales",
                type: "notify_owner",
                when: { var: "email_draft_intro", equals: NO_REPLY_SENTINEL },
                cooldown: THREAD_COOLDOWN,
                message: `Sales email from {{trigger.from}} {{vars.email_sender}}. Subject: {{trigger.subject}}. {{vars.email_gist}} {{trigger.invite_start_local}}`
              }
            ]
          },
          {
            id: "b_vendor",
            label: "Vendor/partner: alert only",
            condition: { var: "email_kind", equals: "vendor_partner" },
            steps: [
              {
                // NOTIFY ONLY, deliberately. A vendor or partner follow-up is
                // never answered by the flow: no drafter, no gate, no send.
                // The Nov 20 2026 Luis Casas thread is why this arm exists:
                // his follow-ups were classified sales_lead and drafted
                // replies as if he were a new prospect. He gets a text and a
                // HQ/Partner label, and Brian answers him himself.
                id: "s_notify_partner",
                type: "notify_owner",
                cooldown: THREAD_COOLDOWN,
                message: `Partner or vendor email from {{trigger.from}} {{vars.email_sender}}. Subject: {{trigger.subject}}. {{vars.email_gist}} {{trigger.invite_start_local}}`
              }
            ]
          },
          {
            id: "b_support",
            label: "Support: alert only",
            condition: { var: "email_kind", equals: "support" },
            steps: [
              {
                id: "s_notify_support",
                type: "notify_owner",
                cooldown: THREAD_COOLDOWN,
                message: `Support email from {{trigger.from}} {{vars.email_sender}}. Subject: {{trigger.subject}}. {{vars.email_gist}} {{trigger.invite_start_local}}`
              }
            ]
          },
          {
            id: "b_billing",
            label: "Billing: alert only",
            condition: { var: "email_kind", equals: "billing" },
            steps: [
              {
                id: "s_notify_billing",
                type: "notify_owner",
                cooldown: THREAD_COOLDOWN,
                message: `Billing email from {{trigger.from}} {{vars.email_sender}}. Subject: {{trigger.subject}}. {{vars.email_gist}} {{trigger.invite_start_local}}`
              }
            ]
          }
        ],
        // automated_notice lands here: filed by s_org_automated below, and
        // silent. Stage 3's "unclear" never reaches this branch as a value:
        // stage 3 saves into decide_now_kind, and s_route_decide_now keeps
        // unclear mail important, so it texts and labels before s_route.
        else: []
      },
      /**
       * LABEL ONLY, never a folder move. In Gmail a move strips the INBOX
       * label, so triaged mail vanished from the inbox: Brian went looking
       * for the Bobby referral on Aug 8 2026 and could not find it, because
       * it was sitting under HQ/Sales alone. Nothing in this flow removes a
       * message from the inbox any more.
       */
      {
        id: "s_org_sales",
        type: "email_organize",
        connectionId: GMAIL_CONNECTION_ROW_ID,
        importanceTemplate: "{{vars.email_importance}}",
        when: { var: "email_kind", equals: "sales_lead" },
        addLabels: ["HQ/Sales"]
      },
      {
        id: "s_org_partner",
        type: "email_organize",
        connectionId: GMAIL_CONNECTION_ROW_ID,
        importanceTemplate: "{{vars.email_importance}}",
        when: { var: "email_kind", equals: "vendor_partner" },
        addLabels: ["HQ/Partner"]
      },
      {
        id: "s_org_support",
        type: "email_organize",
        connectionId: GMAIL_CONNECTION_ROW_ID,
        importanceTemplate: "{{vars.email_importance}}",
        when: { var: "email_kind", equals: "support" },
        addLabels: ["HQ/Support"]
      },
      {
        id: "s_org_billing",
        type: "email_organize",
        connectionId: GMAIL_CONNECTION_ROW_ID,
        importanceTemplate: "{{vars.email_importance}}",
        when: { var: "email_kind", equals: "billing" },
        addLabels: ["HQ/Billing"]
      },
      /**
       * Routine automated mail: file it, never mention it.
       *
       * Zapier and friends send mail with no working unsubscribe, so it
       * accumulated unread in the team inbox and every real message had to be
       * picked out of it. Until Aug 2026 `automated_notice` was classified and
       * then nothing happened to it, which is the worst of both: the run did
       * the work of recognising the mail and left it exactly where it was.
       *
       * LABELLED, and that is all. See NEVER MARKS READ below for why the
       * `markRead: true` this step used to carry is gone. Nothing in this flow
       * archives either: mail disappearing from the inbox is the complaint
       * that started this, and "where did it go" is a worse failure than an
       * unread message Brian can scroll past.
       *
       * This is still the tier uncertainty lands in, and it now costs
       * nothing at all: the message stays exactly where it was, in the state
       * it was in, filed under a label. Only the unmistakably-bulk tier below
       * is destroyed, and even that is recoverable for 30 days.
       */
      {
        id: "s_org_automated",
        type: "email_organize",
        connectionId: GMAIL_CONNECTION_ROW_ID,
        importanceTemplate: "{{vars.email_importance}}",
        when: { var: "email_kind", equals: "automated_notice" },
        addLabels: ["HQ/Automated"]
      },
      /**
       * The review tier: worth Brian's eyes, not worth his phone.
       *
       * SILENT on purpose. Its whole reason for existing is that the choice was
       * previously "text him" or "make it look like a newsletter", and the
       * right answer for a Zoom publication notice is neither. A nested label
       * gives it its own row in Gmail's sidebar, so `HQ/Automated/Review` reads
       * at a glance as the pile worth skimming.
       *
       * A nested label rather than a star, deliberately: every starred message
       * in this mailbox is a payment receipt, and that signal is currently
       * clean. Two meanings on one star costs more than it buys.
       */
      {
        id: "s_org_review",
        type: "email_organize",
        connectionId: GMAIL_CONNECTION_ROW_ID,
        importanceTemplate: "{{vars.email_importance}}",
        when: { var: "email_kind", equals: "automated_review" },
        addLabels: ["HQ/Automated/Review"]
      },
      /**
       * Receipts get STARRED, because that is what Brian does by hand.
       *
       * Read against the live mailbox before writing this: every starred
       * message in HQ's Gmail is a payment receipt or invoice (Anthropic,
       * Vercel, Supabase, Telnyx, Google Payments, Resend, Cursor, the
       * Arizona Corporation Commission), and all of them are left in the
       * inbox. So the flow does the same and they stay findable with
       * `is:starred`.
       */
      {
        id: "s_org_receipt",
        type: "email_organize",
        connectionId: GMAIL_CONNECTION_ROW_ID,
        importanceTemplate: "{{vars.email_importance}}",
        when: { var: "email_kind", equals: "billing_receipt" },
        star: true,
        addLabels: ["HQ/Billing"]
      },
      /**
       * Bulk mail is labelled and left in the inbox, the same treatment as
       * automated_notice. This step carried `trash: true` until Aug 21 2026,
       * when an intro from TAC Security's Customer Success manager (a vendor
       * we actively pay, asking for a call) classified automated_bulk and
       * went to the Gmail bin a minute after arriving. The bin hides a
       * message from the inbox, from label views and from default search at
       * once, so a misclassification there removed mail from every surface
       * Brian actually reads. No tier removes mail from the inbox any more
       * (Brian's rule, the same shape as the markRead removal): a mistake
       * may only ever mislabel, never remove.
       */
      {
        id: "s_org_bulk",
        type: "email_organize",
        connectionId: GMAIL_CONNECTION_ROW_ID,
        importanceTemplate: "{{vars.email_importance}}",
        when: { var: "email_kind", equals: "automated_bulk" },
        addLabels: ["HQ/Automated"]
      }
    ]
  };
}
