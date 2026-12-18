import { describe, expect, it } from "vitest";
import { referralDetailUrl as renderReferralDetailUrl } from "../vps/aiflow-render/actions.mjs";
import {
  HOMELIGHT_CONTACT_RETRY_BASE_MS,
  HOMELIGHT_CONTACT_RETRY_MAX_DELAY_MS,
  HOMELIGHT_CONTACT_RETRY_WINDOW_MS,
  classifyHomeLightContactResume,
  contactBrowseFailureIsTerminal,
  contactBrowseRequest,
  absorbHomeLightContactFacts,
  contactDetailsComplete,
  contactExhaustedDespitePresentFacts,
  contactRetryDelayMs,
  contactRetrySendsOwnerAlert,
  decideHomeLightContactRetry,
  findHomeLightContactEmailStep,
  flowHasDetailsNotify,
  homeLightContactBrowseHandoffLogsAsError,
  homeLightContactExhaustedLog,
  isHomeLightContactDetailsStep,
  isHomeLightDetailsNotify,
  readContactRetryState,
  referralDetailUrl,
  refusesHandledHomeLightRun,
  runIdBounds
} from "../supabase/functions/_shared/ai_flows/homelight_contact_retry";

const WINDOW = HOMELIGHT_CONTACT_RETRY_WINDOW_MS;

const ROW = {
  kind: "click_selector",
  target:
    '[data-test="referralsList-row"]:has([data-test="referralsList-rowClientName"]:has-text("Ronald"))'
};
const NAV = {
  kind: "click_selector",
  target: 'nav[data-test="navbar"] a[href="/referrals"]'
};
const DETAILS = { kind: "click_text", target: "Contact Details" };

const CONTACT_STEP = {
  id: "contact_details_route",
  type: "browse_action",
  auth: { integrationLabel: "HomeLight" },
  actions: [NAV, ROW, DETAILS]
};

function miss(nowMs: number, startedAtMs: number | null, attempt: number) {
  return decideHomeLightContactRetry({
    nowMs,
    startedAtMs,
    attempt,
    websiteComplete: false,
    emailComplete: false
  });
}

describe("HomeLight contact retry window", () => {
  it("names 30 minutes as the cutoff", () => {
    expect(HOMELIGHT_CONTACT_RETRY_WINDOW_MS).toBe(30 * 60 * 1000);
    expect(miss(0, null, 0)).toMatchObject({ kind: "retry", startedAtMs: 0 });
    const justInside = miss(WINDOW - 1, 0, 4);
    expect(justInside.kind).toBe("retry");
    if (justInside.kind === "retry") {
      expect(justInside.delayMs).toBe(1);
      expect(justInside.resumeAtMs).toBe(WINDOW);
    }
    expect(miss(WINDOW, 0, 4)).toEqual({ kind: "exhausted", startedAtMs: 0 });
    expect(miss(WINDOW + 60_000, 0, 4)).toEqual({ kind: "exhausted", startedAtMs: 0 });
  });

  it("backs off exponentially and never waits past the window", () => {
    expect(contactRetryDelayMs(0)).toBe(HOMELIGHT_CONTACT_RETRY_BASE_MS);
    expect(contactRetryDelayMs(1)).toBe(60_000);
    expect(contactRetryDelayMs(2)).toBe(120_000);
    expect(contactRetryDelayMs(3)).toBe(240_000);
    expect(contactRetryDelayMs(4)).toBe(HOMELIGHT_CONTACT_RETRY_MAX_DELAY_MS);
    expect(contactRetryDelayMs(9)).toBe(HOMELIGHT_CONTACT_RETRY_MAX_DELAY_MS);
    const first = miss(1_000, null, 0);
    expect(first).toMatchObject({
      kind: "retry",
      delayMs: HOMELIGHT_CONTACT_RETRY_BASE_MS,
      attempt: 1,
      startedAtMs: 1_000,
      resumeAtMs: 1_000 + HOMELIGHT_CONTACT_RETRY_BASE_MS
    });
    const nearEnd = miss(WINDOW - 10_000, 0, 6);
    expect(nearEnd).toMatchObject({ kind: "retry", delayMs: 10_000, resumeAtMs: WINDOW });
  });
});

describe("HomeLight contact source races", () => {
  it("sends the team alert when the email arrives before the website recovers", () => {
    const decision = decideHomeLightContactRetry({
      nowMs: 120_000,
      startedAtMs: 0,
      attempt: 2,
      websiteComplete: false,
      emailComplete: true
    });
    expect(decision).toEqual({ kind: "deliver", source: "email" });
  });

  it("sends the team alert when the website recovers before the email arrives", () => {
    const decision = decideHomeLightContactRetry({
      nowMs: 90_000,
      startedAtMs: 0,
      attempt: 1,
      websiteComplete: true,
      emailComplete: false
    });
    expect(decision).toEqual({ kind: "deliver", source: "website" });
  });

  it("keeps waiting while both are delayed, then delivers the one that lands", () => {
    const first = miss(0, null, 0);
    expect(first.kind).toBe("retry");
    if (first.kind !== "retry") return;
    const stillWaiting = miss(first.resumeAtMs, first.startedAtMs, first.attempt);
    expect(stillWaiting.kind).toBe("retry");
    if (stillWaiting.kind !== "retry") return;
    expect(stillWaiting.resumeAtMs).toBeLessThan(WINDOW);
    const landed = decideHomeLightContactRetry({
      nowMs: stillWaiting.resumeAtMs,
      startedAtMs: stillWaiting.startedAtMs,
      attempt: stillWaiting.attempt,
      websiteComplete: false,
      emailComplete: true
    });
    expect(landed).toEqual({ kind: "deliver", source: "email" });
  });

  it("keeps waiting until the window ends, and still delivers a source that lands on the cutoff", () => {
    const first = miss(0, null, 0);
    expect(first.kind).toBe("retry");
    expect(contactRetrySendsOwnerAlert(first)).toBe(false);
    const exhausted = miss(WINDOW, 0, 5);
    expect(exhausted).toEqual({ kind: "exhausted", startedAtMs: 0 });
    expect(contactRetrySendsOwnerAlert(exhausted)).toBe(false);
    const lateEmail = decideHomeLightContactRetry({
      nowMs: WINDOW,
      startedAtMs: 0,
      attempt: 5,
      websiteComplete: false,
      emailComplete: true
    });
    expect(lateEmail).toEqual({ kind: "deliver", source: "email" });
    expect(contactRetrySendsOwnerAlert(lateEmail)).toBe(true);
  });
});

describe("HomeLight contact facts", () => {
  it("needs a phone, an email, and a street", () => {
    expect(
      contactDetailsComplete({
        lead_phone: "+14805550100",
        lead_email: "ronald@example.com",
        lead_address: "123 Main St, Queen Creek, AZ 85142"
      }).complete
    ).toBe(true);
    expect(
      contactDetailsComplete({
        lead_phone: "none",
        lead_email: "ronald@example.com",
        lead_address: "123 Main St, Queen Creek, AZ 85142"
      }).complete
    ).toBe(false);
    expect(
      contactDetailsComplete({
        lead_phone: "+14805550100",
        lead_email: "none",
        lead_address: "123 Main St, Queen Creek, AZ 85142"
      }).complete
    ).toBe(false);
    expect(
      contactDetailsComplete({
        lead_phone: "+14805550100",
        lead_email: "ronald@example.com",
        lead_address: "Queen Creek, AZ 85142"
      }).complete
    ).toBe(false);
  });

  it("records an empty window for operators and does not write an owner alert", () => {
    const selector =
      'browse_action: click_selector "[data-test="referralsList-row"]:has([data-test="referralsList-rowClientName"]:has-text("Ronald"))": Timeout 10000ms exceeded';
    const text = homeLightContactExhaustedLog({
      vars: {
        lead_first_name: "Ronald",
        lead_phone: "+14805550100",
        lead_email: "none",
        lead_address: "Queen Creek, AZ 85142",
        leadUrl: "https://hmlt.co/example"
      },
      websiteError: selector,
      attempt: 6
    });
    expect(text).toContain("No owner or team alert was sent");
    expect(text).toContain("Ronald");
    expect(text).toContain("+14805550100");
    expect(text).toContain("Queen Creek, AZ 85142");
    expect(text).toContain("https://hmlt.co/example");
    expect(text).toContain("30 minutes");
    expect(text).toContain("referralsList-row");
    expect(text.toLowerCase()).not.toContain("still trying");
    expect(text.includes("\u2014")).toBe(false);
    expect(contactRetrySendsOwnerAlert(miss(WINDOW, 0, 6))).toBe(false);
  });

  it("recognizes the contact step, the detail texts, and the mailbox read", () => {
    expect(isHomeLightContactDetailsStep(CONTACT_STEP)).toBe(true);
    expect(
      isHomeLightContactDetailsStep({
        id: "claim_click",
        type: "browse_action",
        actions: [{ kind: "click_text", target: "Call me to claim referral" }]
      })
    ).toBe(false);
    expect(isHomeLightDetailsNotify({ id: "details_team_route", type: "notify_lead_owner" })).toBe(
      true
    );
    expect(isHomeLightDetailsNotify({ id: "arrival_team", type: "notify_lead_owner" })).toBe(false);
    const definition = {
      steps: [
        {
          id: "email_now",
          type: "email_extract",
          connectionId: "mbx",
          lookbackMinutes: 60,
          fields: [{ name: "lead_phone" }]
        },
        {
          id: "wrap",
          type: "branch",
          branches: [
            {
              steps: [
                {
                  id: "email_card",
                  type: "email_extract",
                  connectionId: "mbx",
                  lookbackMinutes: 240,
                  fields: [
                    { name: "lead_phone" },
                    { name: "lead_email" },
                    { name: "lead_address" }
                  ]
                }
              ]
            }
          ],
          else: [CONTACT_STEP, { id: "details_owner_route", type: "notify_owner" }]
        }
      ]
    };
    expect(findHomeLightContactEmailStep(definition)?.id).toBe("email_card");
    expect(flowHasDetailsNotify(definition)).toBe(true);
    expect(flowHasDetailsNotify({ steps: [CONTACT_STEP] })).toBe(false);
  });
});

describe("HomeLight contact browse fallback and resume", () => {
  it("keeps the list click on the first try and opens the referral URL after that", () => {
    expect(referralDetailUrl("15525971")).toBe(
      "https://agent.homelight.com/referrals/page/1?referralId=15525971"
    );
    expect(referralDetailUrl("15525971")).toBe(renderReferralDetailUrl("15525971"));
    expect(referralDetailUrl("nope")).toBe("");
    const first = contactBrowseRequest({
      url: "https://hmlt.co/example",
      actions: [NAV, ROW, DETAILS],
      attempt: 0,
      referralId: "15525971"
    });
    expect(first.url).toBe("https://hmlt.co/example");
    expect(first.actions.map((action) => action.target)).toEqual([NAV.target, ROW.target, DETAILS.target]);
    // Joseph King, run 6a736349: the referralId URL lands on the Referrals
    // list with no detail panel open, so attempts 1 and later keep the row
    // click before Contact Details instead of dropping it.
    const later = contactBrowseRequest({
      url: "https://hmlt.co/example",
      actions: [NAV, ROW, DETAILS],
      attempt: 1,
      referralId: "15525971"
    });
    expect(later.url).toBe(referralDetailUrl("15525971"));
    expect(later.actions.map((action) => action.target)).toEqual([ROW.target, DETAILS.target]);
    expect(later.actions[1]?.alternateTargets).toEqual(["Copy Contact Info", "Contact card"]);
  });

  it("resumes a failed contact step in place and refuses a different step", () => {
    expect(classifyHomeLightContactResume({ status: "failed", step: CONTACT_STEP })).toMatchObject({
      action: "resume"
    });
    expect(
      classifyHomeLightContactResume({
        status: "failed",
        step: { id: "claim_click", type: "browse_action", actions: [{ kind: "click_text", target: "Accept" }] }
      })
    ).toMatchObject({ action: "refuse" });
    expect(classifyHomeLightContactResume({ status: "queued", step: CONTACT_STEP }).action).toBe("skip");
    expect(classifyHomeLightContactResume({ status: "done", step: CONTACT_STEP }).action).toBe("skip");
    expect(runIdBounds("9106ac0e")).toEqual({
      gte: "9106ac0e-0000-0000-0000-000000000000",
      lte: "9106ac0e-ffff-ffff-ffff-ffffffffffff"
    });
    expect(runIdBounds("9106ac0e-1111-2222-3333-444444444444")).toEqual({
      eq: "9106ac0e-1111-2222-3333-444444444444"
    });
    expect(runIdBounds("nope")).toBeNull();
    expect(refusesHandledHomeLightRun("9106ac0e")).toBe(true);
    expect(refusesHandledHomeLightRun("9106AC0E-1111-2222-3333-444444444444")).toBe(true);
    expect(refusesHandledHomeLightRun("9106ac0f-1111-2222-3333-444444444444")).toBe(false);
    expect(readContactRetryState({ __hl_contact_retry_started_at: "1970-01-01T00:00:00.000Z", __hl_contact_retry_attempt: "2" }, 0)).toEqual({
      startedAtMs: 0,
      attempt: 2
    });
    const spendCap =
      "the shared AI budget for this billing period is used up; extraction is paused until it resets";
    expect(contactBrowseFailureIsTerminal(`browse_action: ${spendCap}`)).toBe(true);
    expect(contactBrowseFailureIsTerminal(`email_extract: ${spendCap}`)).toBe(true);
    expect(contactBrowseFailureIsTerminal(spendCap)).toBe(true);
    expect(contactBrowseFailureIsTerminal("browse_action: spend cap reached")).toBe(false);
    expect(contactBrowseFailureIsTerminal("Timeout 10000ms exceeded")).toBe(false);
    const miss = 'browse_action: click_text "Contact Details": no matching control on the page';
    expect(homeLightContactBrowseHandoffLogsAsError({ websiteKind: "ok" })).toBe(false);
    expect(homeLightContactBrowseHandoffLogsAsError({ websiteKind: "defer", websiteError: spendCap })).toBe(
      false
    );
    expect(homeLightContactBrowseHandoffLogsAsError({ websiteKind: "fail", websiteError: miss })).toBe(false);
    expect(homeLightContactBrowseHandoffLogsAsError({ websiteKind: "fail" })).toBe(false);
    expect(
      homeLightContactBrowseHandoffLogsAsError({
        websiteKind: "fail",
        websiteError: `browse_action: ${spendCap}`
      })
    ).toBe(true); // pragma: allowlist secret
  });

  it("covers the empty and refused edges of the decision helpers", () => {
    expect(contactRetryDelayMs(Number.NaN)).toBe(HOMELIGHT_CONTACT_RETRY_BASE_MS);
    expect(contactRetryDelayMs(-3)).toBe(HOMELIGHT_CONTACT_RETRY_BASE_MS);
    expect(contactRetryDelayMs(16)).toBe(HOMELIGHT_CONTACT_RETRY_MAX_DELAY_MS);
    expect(readContactRetryState(null, 0)).toEqual({ startedAtMs: null, attempt: 0 });
    expect(readContactRetryState({ __hl_contact_retry_attempt: 4 }, 0).attempt).toBe(4);
    expect(readContactRetryState({ __hl_contact_retry_started_at: "not-a-date" }, 0).startedAtMs).toBeNull();
    expect(readContactRetryState({ __hl_contact_retry_attempt: "  " }, 0).attempt).toBe(0);
    expect(readContactRetryState({ __hl_contact_retry_attempt: "-2" }, 0).attempt).toBe(0);
    const negative = miss(0, null, -1);
    expect(negative).toMatchObject({ kind: "retry", attempt: 1 });

    expect(classifyHomeLightContactResume({ status: "running", step: CONTACT_STEP }).action).toBe("skip");
    expect(classifyHomeLightContactResume({ status: "canceled", step: CONTACT_STEP }).action).toBe("skip");
    expect(classifyHomeLightContactResume({ status: "dead_letter", step: CONTACT_STEP })).toMatchObject({
      action: "refuse",
      reason: "status is dead_letter"
    });
    expect(classifyHomeLightContactResume({ status: "failed", step: null })).toMatchObject({
      action: "refuse"
    });
    expect(
      classifyHomeLightContactResume({
        status: "failed",
        step: { type: "browse_action", actions: [ROW, DETAILS] }
      }).reason
    ).toBe("requeue at the contact details step");

    expect(isHomeLightContactDetailsStep(null)).toBe(false);
    expect(isHomeLightContactDetailsStep({ type: "browse_action" })).toBe(false);
    expect(isHomeLightContactDetailsStep({ type: "notify_owner" })).toBe(false);
    expect(
      isHomeLightContactDetailsStep({
        type: "browse_action",
        actions: [{ kind: "click_text", target: "  Contact Details  " }]
      })
    ).toBe(false);
    expect(isHomeLightDetailsNotify(null)).toBe(false);
    expect(isHomeLightDetailsNotify({ type: "notify_owner" })).toBe(false);
    expect(isHomeLightDetailsNotify({ id: "details_owner_x", type: "send_sms" })).toBe(false);
    expect(referralDetailUrl(null)).toBe("");
    expect(refusesHandledHomeLightRun("  9106ac0e")).toBe(true);

    expect(contactDetailsComplete(null)).toEqual({ complete: false, phone: "", email: "", address: "" });
    expect(contactDetailsComplete({ lead_phone: "+14805550100", lead_email: "not-an-email", lead_address: "1 Main" }).email).toBe("");
    expect(contactDetailsComplete({ lead_email: "a@b", lead_phone: "+14805550100", lead_address: "1 Main" }).email).toBe("");
    expect(contactDetailsComplete({ lead_email: "a@@b.com", lead_phone: "+14805550100", lead_address: "1 Main" }).email).toBe("");
    expect(
      contactDetailsComplete({
        lead_phone: "+19709855973",
        lead_email: "dobbs.3@hotmail.com",
        lead_address: "12357 N Hohokam Rd, Florence, AZ 85132"
      }).complete
    ).toBe(true);
    const partial: Record<string, unknown> = {
      lead_phone: "none",
      lead_email: "none",
      lead_address: "Florence, AZ 85132"
    };
    absorbHomeLightContactFacts(partial, {
      lead_phone: "+19709855973",
      lead_email: "dobbs.3@hotmail.com",
      lead_address: "12357 N Hohokam Rd, Florence, AZ 85132"
    });
    expect(contactDetailsComplete(partial).complete).toBe(true);
    absorbHomeLightContactFacts(partial, { lead_phone: "none", lead_address: "Mesa, AZ 85205" });
    expect(partial.lead_phone).toBe("+19709855973");
    expect(partial.lead_address).toBe("12357 N Hohokam Rd, Florence, AZ 85132");
    expect(
      contactExhaustedDespitePresentFacts({
        lead_phone: "+19709855973",
        lead_email: "dobbs.3@hotmail.com",
        lead_address: "12357 N Hohokam Rd, Florence, AZ 85132"
      })
    ).toBe(false);
    expect(
      contactExhaustedDespitePresentFacts({
        lead_phone: "+19709855973",
        lead_email: "dobbs.3@hotmail.com",
        lead_address: "Florence, AZ 85132"
      })
    ).toBe(false);
    expect(
      contactExhaustedDespitePresentFacts({
        lead_phone: "+19709855973",
        lead_email: "a@@b.com",
        lead_address: "12357 N Hohokam Rd, Florence, AZ 85132"
      })
    ).toBe(true);
    absorbHomeLightContactFacts(partial, null);
    absorbHomeLightContactFacts(partial, { lead_phone: 5 as unknown as string });
    expect(partial.lead_phone).toBe("+19709855973");
    expect(contactExhaustedDespitePresentFacts(null)).toBe(false);
    expect(contactExhaustedDespitePresentFacts(undefined)).toBe(false);
    expect(contactExhaustedDespitePresentFacts({})).toBe(false);
    expect(
      contactExhaustedDespitePresentFacts({
        lead_phone: "call me",
        lead_email: "dobbs.3@hotmail.com",
        lead_address: "12357 N Hohokam Rd, Florence, AZ 85132"
      })
    ).toBe(false);
    expect(
      contactExhaustedDespitePresentFacts({
        lead_phone: "+19709855973",
        lead_email: "not-an-email",
        lead_address: "12357 N Hohokam Rd, Florence, AZ 85132"
      })
    ).toBe(false);
    expect(
      contactExhaustedDespitePresentFacts({
        lead_phone: "+19709855973",
        lead_email: "a@nodot",
        lead_address: "12357 N Hohokam Rd, Florence, AZ 85132"
      })
    ).toBe(false);
    expect(
      contactExhaustedDespitePresentFacts({
        lead_phone: 5 as unknown as string,
        lead_email: "dobbs.3@hotmail.com",
        lead_address: "12357 N Hohokam Rd, Florence, AZ 85132"
      })
    ).toBe(false);

    const quiet = homeLightContactExhaustedLog({ vars: null, attempt: 0 });
    expect(quiet).toContain("Phone: none");
    expect(quiet).not.toContain("Last website error");

    expect(findHomeLightContactEmailStep(null)).toBeNull();
    expect(
      findHomeLightContactEmailStep({
        steps: [
          null,
          "nope",
          { type: "email_extract", fields: [{ name: "lead_phone" }] },
          { type: "email_extract", connectionId: "mbx" },
          { type: "email_extract", connectionId: "", fields: [{ name: "lead_phone" }] },
          { type: "email_extract", connectionId: "mbx", fields: [{ name: "other" }] },
          {
            type: "sequence",
            steps: [
              {
                id: "nested",
                type: "email_extract",
                connectionId: "mbx",
                fields: [{ name: "lead_email" }]
              }
            ]
          },
          {
            id: "short",
            type: "email_extract",
            connectionId: "mbx",
            lookbackMinutes: "soon",
            fields: [{ name: "lead_phone" }, { name: "lead_email" }, { name: "lead_address" }]
          },
          {
            id: "longer",
            type: "email_extract",
            connectionId: "mbx",
            lookbackMinutes: 5,
            fields: [{ name: "lead_phone" }, { name: "lead_email" }, { name: "lead_address" }]
          }
        ]
      })?.id
    ).toBe("longer");
    expect(flowHasDetailsNotify(null)).toBe(false);
    expect(flowHasDetailsNotify({ steps: "nope" })).toBe(false);

    const kept = contactBrowseRequest({
      url: "https://hmlt.co/example",
      actions: [NAV, ROW],
      attempt: 1,
      referralId: "nope"
    });
    expect(kept.url).toBe("https://hmlt.co/example");
    const onlyDetails = contactBrowseRequest({
      url: "https://hmlt.co/example",
      actions: [NAV, ROW],
      attempt: 2,
      referralId: "15525971"
    });
    expect(onlyDetails.actions.map((action) => action.kind)).toEqual([
      "click_selector",
      "click_text"
    ]);
    expect(onlyDetails.actions[0]?.target).toBe(ROW.target);
    expect(onlyDetails.actions[1]?.target).toBe("Contact Details");
    expect(onlyDetails.actions[1]?.alternateTargets).toEqual([
      "Copy Contact Info",
      "Contact card"
    ]);
  });
});
