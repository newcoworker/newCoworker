import { describe, expect, it } from "vitest";
import {
  MATH_NOT_A_NUMBER,
  SHARE_URL_TOKEN,
  browserStepFailureOutcome,
  computeMath,
  emailExtractTransportOutcome,
  planStep,
  resolveOfferWindow,
  resolveRecipientZone,
  resolveStaffZone,
  type StepScope
} from "../supabase/functions/_shared/ai_flows/steps";
import type { FlowStep } from "../supabase/functions/_shared/ai_flows/types";
import { CLEVER_TAKEN_MARKERS } from "../supabase/functions/_shared/ai_flows/clever_accept_briefing";
import { normalizeBrowseUrl } from "../supabase/functions/_shared/ai_flows/browse";
import { smsQuietDecision } from "../supabase/functions/_shared/ai_flows/quiet_hours";

describe("planStep: send_whatsapp", () => {
  const base = { id: "w", type: "send_whatsapp", body: "Hi {{vars.name}}" };

  it("passes named-agent and contact-ref recipients through unrendered", () => {
    const agent = planStep(
      { ...base, toAgentName: " Dave " } as FlowStep,
      { vars: { name: "Joe" } }
    );
    expect(agent).toEqual({
      ok: true,
      action: { kind: "send_whatsapp", to: "", body: "Hi {{vars.name}}", toAgentName: "Dave" }
    });

    const ref = { source: "contact", id: "33333333-3333-4333-8333-333333333333", label: "Joe" };
    const contact = planStep({ ...base, toRef: ref } as FlowStep, { vars: {} });
    expect(contact).toEqual({
      ok: true,
      action: { kind: "send_whatsapp", to: "", body: "Hi {{vars.name}}", toRef: ref }
    });
  });

  it("resolves toAgentNameVar to its value, skipping when no teammate is named", () => {
    const named = planStep({ ...base, toAgentNameVar: "claimed_agent" } as FlowStep, {
      vars: { claimed_agent: " Dave Lane " }
    });
    expect(named).toEqual({
      ok: true,
      action: {
        kind: "send_whatsapp",
        to: "",
        body: "Hi {{vars.name}}",
        toAgentNameValue: "Dave Lane"
      }
    });

    const unclaimed = planStep({ ...base, toAgentNameVar: "claimed_agent" } as FlowStep, {
      vars: { claimed_agent: "none" }
    });
    expect(unclaimed).toEqual({
      ok: true,
      action: {
        kind: "send_whatsapp",
        to: "",
        body: "Hi {{vars.name}}",
        skipReason: "no_teammate_named"
      }
    });
  });

  it("renders templated recipients/bodies with lead-data-gap skip semantics", () => {
    const rendered = planStep(
      { ...base, to: "{{vars.lead_phone}}" } as FlowStep,
      { vars: { lead_phone: "(840) 275-3158", name: "Joe" } }
    );
    expect(rendered).toEqual({
      ok: true,
      action: { kind: "send_whatsapp", to: "+18402753158", body: "Hi Joe" }
    });

    // Templated recipient resolved empty → planned SKIP.
    const emptyVar = planStep(
      { ...base, to: "{{vars.lead_phone}}" } as FlowStep,
      { vars: { lead_phone: "none", name: "Joe" } }
    );
    expect(emptyVar).toEqual({
      ok: true,
      action: {
        kind: "send_whatsapp",
        to: "",
        body: "Hi Joe",
        skipReason: "no_recipient_phone"
      }
    });

    // Templated recipient unparseable → planned SKIP.
    const unparseable = planStep(
      { ...base, to: "{{vars.lead_phone}}" } as FlowStep,
      { vars: { lead_phone: "call the office", name: "Joe" } }
    );
    expect(unparseable).toEqual({
      ok: true,
      action: {
        kind: "send_whatsapp",
        to: "",
        body: "Hi Joe",
        skipReason: "unparseable_recipient_phone"
      }
    });

    // LITERAL bad recipients stay hard failures.
    expect(planStep({ ...base, to: "" } as FlowStep, { vars: { name: "Joe" } })).toEqual({
      ok: false,
      error: "send_whatsapp: recipient is empty after templating"
    });
    expect(
      planStep({ ...base, to: "not a phone" } as FlowStep, { vars: { name: "Joe" } })
    ).toEqual({
      ok: false,
      error: 'send_whatsapp: recipient "not a phone" is not a valid phone number'
    });
  });

  it("keeps an already-E.164 recipient as-is", () => {
    // NANP-plausible on purpose: +1 numbers are now re-checked against the
    // NANP rules even when already E.164 (a 1-leading exchange like the old
    // +15551234567 fixture is undialable and no longer passes through).
    expect(
      planStep({ ...base, to: "+15559990000" } as FlowStep, { vars: { name: "Joe" } })
    ).toEqual({ ok: true, action: { kind: "send_whatsapp", to: "+15559990000", body: "Hi Joe" } });
  });

  it("accepts plus-less international digits (wa_id round-trips from inbound vars)", () => {
    expect(
      planStep({ ...base, to: "{{vars.lead_phone}}" } as FlowStep, {
        vars: { lead_phone: "447911123456", name: "Joe" }
      })
    ).toEqual({ ok: true, action: { kind: "send_whatsapp", to: "+447911123456", body: "Hi Joe" } });

    // Leading-zero national formats stay unparseable (E.164 never starts
    // with 0), and templated ones skip rather than fail.
    expect(
      planStep({ ...base, to: "{{vars.lead_phone}}" } as FlowStep, {
        vars: { lead_phone: "07911123456", name: "Joe" }
      })
    ).toEqual({
      ok: true,
      action: {
        kind: "send_whatsapp",
        to: "",
        body: "Hi Joe",
        skipReason: "unparseable_recipient_phone"
      }
    });
  });

  it("never resurrects an impossible +1 number via the international fallback", () => {
    // Country code 1 is NANP-only: +1 with 13 national digits is undialable
    // on WhatsApp too, whether it arrives +-prefixed (structural E.164 pass)
    // or as a bare digit run the wa_id fallback would otherwise + up.
    for (const value of ["+16133439985030", "16133439985030"]) {
      expect(
        planStep({ ...base, to: "{{vars.lead_phone}}" } as FlowStep, {
          vars: { lead_phone: value, name: "Joe" }
        })
      ).toEqual({
        ok: true,
        action: {
          kind: "send_whatsapp",
          to: "",
          body: "Hi Joe",
          skipReason: "unparseable_recipient_phone"
        }
      });
    }
  });

  it("treats a wholly absent `to` as a literal empty recipient (hard failure)", () => {
    expect(planStep({ ...base } as FlowStep, { vars: { name: "Joe" } })).toEqual({
      ok: false,
      error: "send_whatsapp: recipient is empty after templating"
    });
  });

  it("fails when the body renders empty", () => {
    expect(
      planStep(
        { id: "w", type: "send_whatsapp", to: "+15551234567", body: "{{vars.gone}}" } as FlowStep,
        { vars: {} }
      )
    ).toEqual({ ok: false, error: "send_whatsapp: body is empty after templating" });
  });
});

describe("planStep: doc_extract", () => {
  const FIELDS = [{ name: "renewal_date", description: "the renewal date" }];
  const base = { id: "d1", type: "doc_extract" as const, fields: FIELDS };
  const scopeWithDoc: StepScope = {
    vars: {},
    trigger: {
      document: "email-attachments:inbound/msg1/0-renewal.pdf",
      document_name: "renewal.pdf"
    }
  };

  it("defaults the source to {{trigger.document}}", () => {
    const plan = planStep(base as FlowStep, scopeWithDoc);
    expect(plan).toEqual({
      ok: true,
      action: {
        kind: "doc_extract",
        sourceRef: "email-attachments:inbound/msg1/0-renewal.pdf",
        fields: FIELDS
      }
    });
  });

  it("renders a custom sourceTemplate", () => {
    const plan = planStep(
      { ...base, sourceTemplate: "{{vars.doc_ref}}" } as FlowStep,
      { vars: { doc_ref: "email-attachments:inbound/msg2/1-policy.pdf" }, trigger: {} }
    );
    expect(plan.ok && plan.action.kind === "doc_extract" && plan.action.sourceRef).toBe(
      "email-attachments:inbound/msg2/1-policy.pdf"
    );
  });

  it("plans a SKIP when the trigger carries no document", () => {
    const plan = planStep(base as FlowStep, { vars: {}, trigger: {} });
    expect(plan.ok && plan.action.kind === "doc_extract" && plan.action.skipReason).toBe(
      "no document on this trigger to read"
    );
  });

  it("renders the filing title (audience defaults to staff; blank title falls back)", () => {
    const plan = planStep(
      { ...base, fileAs: { titleTemplate: "Renewal, {{trigger.document_name}}" } } as FlowStep,
      scopeWithDoc
    );
    expect(plan.ok && plan.action.kind === "doc_extract" ? plan.action : null).toMatchObject({
      fileTitle: "Renewal, renewal.pdf",
      fileAudience: "staff"
    });

    const blank = planStep(
      {
        ...base,
        fileAs: { titleTemplate: "{{vars.missing_title}}", audience: "both" as const }
      } as FlowStep,
      scopeWithDoc
    );
    expect(blank.ok && blank.action.kind === "doc_extract" ? blank.action : null).toMatchObject({
      fileTitle: "Filed document",
      fileAudience: "both"
    });
  });

  it("record sinks: resolves contactPhoneVar from scope (empty value still rides along)", () => {
    const step = {
      ...base,
      fileAs: {
        titleTemplate: "Quote",
        contactPhoneVar: "lead_phone",
        recordFieldsFromExtraction: true,
        renewalDateField: "renewal_date"
      }
    } as FlowStep;
    const plan = planStep(step, {
      ...scopeWithDoc,
      vars: { lead_phone: " +16025550121 " }
    });
    expect(plan.ok && plan.action.kind === "doc_extract" ? plan.action : null).toMatchObject({
      fileContactPhone: "+16025550121",
      fileRecordFields: true,
      fileRenewalField: "renewal_date"
    });

    // An unfilled var passes "" through so the platform reports the note
    // instead of silently unlinking.
    const empty = planStep(step, scopeWithDoc);
    expect(empty.ok && empty.action.kind === "doc_extract" ? empty.action : null).toMatchObject({
      fileContactPhone: ""
    });
  });

  it("record sinks: a contactPhoneVar naming one of THIS step's fields passes the field name", () => {
    const step = {
      ...base,
      fields: [...FIELDS, { name: "customer_phone" }],
      fileAs: { titleTemplate: "Quote", contactPhoneVar: "customer_phone" }
    } as FlowStep;
    const plan = planStep(step, scopeWithDoc);
    const action = plan.ok && plan.action.kind === "doc_extract" ? plan.action : null;
    expect(action).toMatchObject({ fileContactField: "customer_phone" });
    expect(action && "fileContactPhone" in action).toBe(false);
  });

  it("record sinks: no sinks configured plans the original compact action", () => {
    const plan = planStep(
      { ...base, fileAs: { titleTemplate: "Quote" } } as FlowStep,
      scopeWithDoc
    );
    const action = plan.ok && plan.action.kind === "doc_extract" ? plan.action : null;
    expect(action && "fileContactPhone" in action).toBe(false);
    expect(action && "fileContactField" in action).toBe(false);
    expect(action && "fileRecordFields" in action).toBe(false);
    expect(action && "fileRenewalField" in action).toBe(false);
  });
});

describe("planStep: share_document", () => {
  const DOC_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const base = { id: "sd1", type: "share_document" as const, documentId: DOC_ID };

  it("renders the recipient and shields the {{share_url}} token from the var renderer", () => {
    const plan = planStep(
      {
        ...base,
        documentTitle: "Price sheet",
        to: "{{vars.lead_phone}}",
        messageTemplate: "Hi {{vars.lead_name}}, here it is: {{ share_url }}",
        saveAs: "doc_url"
      } as FlowStep,
      { vars: { lead_phone: "(555) 234-5678", lead_name: "Sam" } }
    );
    expect(plan).toEqual({
      ok: true,
      action: {
        kind: "share_document",
        documentId: DOC_ID,
        documentTitle: "Price sheet",
        via: "sms",
        to: "+15552345678",
        message: `Hi Sam, here it is: ${SHARE_URL_TOKEN}`,
        saveAs: "doc_url"
      }
    });
  });

  it("keeps an already-E.164 recipient and defaults the message to empty", () => {
    const plan = planStep({ ...base, to: "+15559990000" } as FlowStep, { vars: {} });
    expect(plan.ok && plan.action.kind === "share_document" && plan.action.to).toBe("+15559990000");
    expect(plan.ok && plan.action.kind === "share_document" && plan.action.message).toBe("");
  });

  it("plans a SKIP when a templated recipient resolves to nothing usable", () => {
    for (const value of ["", "none", "N/A"]) {
      const plan = planStep({ ...base, to: "{{vars.lead_phone}}" } as FlowStep, {
        vars: { lead_phone: value }
      });
      expect(plan.ok && plan.action.kind === "share_document" && plan.action.skipReason).toBe(
        "no_recipient"
      );
    }
  });

  it("hard-fails a LITERAL empty recipient (flow-config bug, not a lead-data gap)", () => {
    const plan = planStep({ ...base, to: "none" } as FlowStep, { vars: {} });
    expect(plan).toEqual({
      ok: false,
      error: "share_document: recipient is empty after templating"
    });
  });

  it("skips an unparseable templated phone but hard-fails a literal one", () => {
    for (const value of ["call me maybe", "+16133439985030"]) {
      const templated = planStep({ ...base, to: "{{vars.lead_phone}}" } as FlowStep, {
        vars: { lead_phone: value }
      });
      expect(
        templated.ok && templated.action.kind === "share_document" && templated.action.skipReason,
        value
      ).toBe("unparseable_recipient_phone");
    }
    const literal = planStep({ ...base, to: "not-a-phone" } as FlowStep, { vars: {} });
    expect(literal.ok).toBe(false);
    if (!literal.ok) expect(literal.error).toContain("not a valid phone number");
  });

  it("email delivery accepts an @-bearing recipient and rejects the rest", () => {
    const ok = planStep(
      { ...base, via: "email" as const, to: "{{vars.lead_email}}" } as FlowStep,
      { vars: { lead_email: "lead@example.com" } }
    );
    expect(ok).toEqual({
      ok: true,
      action: {
        kind: "share_document",
        documentId: DOC_ID,
        via: "email",
        to: "lead@example.com",
        message: ""
      }
    });
    const templatedBad = planStep(
      { ...base, via: "email" as const, to: "{{vars.lead_email}}" } as FlowStep,
      { vars: { lead_email: "no-at-sign" } }
    );
    expect(
      templatedBad.ok &&
        templatedBad.action.kind === "share_document" &&
        templatedBad.action.skipReason
    ).toBe("unparseable_recipient_email");
    const literalBad = planStep(
      { ...base, via: "email" as const, to: "no-at-sign" } as FlowStep,
      { vars: {} }
    );
    expect(literalBad.ok).toBe(false);
    if (!literalBad.ok) expect(literalBad.error).toContain("not an email address");
  });
});

describe("planStep: sleep", () => {
  it("plans a relative wait with the re-entry marker, capping minutes at 30 days", () => {
    const plan = planStep({ id: "z1", type: "sleep", minutes: 300 } as FlowStep, { vars: {} });
    expect(plan).toEqual({
      ok: true,
      action: { kind: "sleep", minutes: 300, marker: "__slept_z1" }
    });
    const capped = planStep({ id: "z1", type: "sleep", minutes: 999999 } as FlowStep, { vars: {} });
    expect(capped.ok && capped.action.kind === "sleep" && capped.action.minutes).toBe(43200);
  });
  it("plans an until-time wait carrying the timezone", () => {
    const plan = planStep(
      { id: "z2", type: "sleep", untilTime: "08:30", timezone: "America/Toronto" } as FlowStep,
      { vars: {} }
    );
    expect(plan).toEqual({
      ok: true,
      action: {
        kind: "sleep",
        untilTime: "08:30",
        timezone: "America/Toronto",
        marker: "__slept_z2"
      }
    });
  });
  it("completes as a no-op on re-entry (the worker stamped the marker before parking)", () => {
    const plan = planStep({ id: "z1", type: "sleep", minutes: 300 } as FlowStep, {
      vars: { __slept_z1: "1" }
    });
    expect(plan).toEqual({ ok: true, action: { kind: "set_vars", vars: {} } });
  });
});

describe("computeMath", () => {
  it("number ops with loose parsing and float-noise-free formatting", () => {
    expect(computeMath("add", "$1,200", "300")).toBe("1500");
    expect(computeMath("subtract", "10", "4.5")).toBe("5.5");
    expect(computeMath("multiply", "0.1", "3")).toBe("0.3");
    expect(computeMath("divide", "9", "2")).toBe("4.5");
    expect(computeMath("round", "4.6", "")).toBe("5");
  });

  it("saves the sentinel on unparseable operands and divide-by-zero", () => {
    expect(computeMath("add", "ten", "1")).toBe(MATH_NOT_A_NUMBER);
    expect(computeMath("add", "1", "")).toBe(MATH_NOT_A_NUMBER);
    expect(computeMath("divide", "1", "0")).toBe(MATH_NOT_A_NUMBER);
    expect(computeMath("round", "", "")).toBe(MATH_NOT_A_NUMBER);
    // A 400-digit "number" passes the shape check but overflows to Infinity.
    expect(computeMath("round", "9".repeat(400), "")).toBe(MATH_NOT_A_NUMBER);
  });

  /**
   * The deterministic threshold gate. Born from a $613K lead extracted as
   * price "$613K" AND price_band "over_1m" in the same LLM call: the number
   * was right, the judgment about the number was wrong, and three gates keyed
   * on the judgment. Arithmetic cannot contradict its own operand.
   */
  it("less_than: yes/no on the comparison, loose parsing, sentinel on junk", () => {
    expect(computeMath("less_than", "613000", "1000000")).toBe("yes");
    expect(computeMath("less_than", "$1,200,000", "1000000")).toBe("no");
    expect(computeMath("less_than", "1000000", "1000000")).toBe("no");
    expect(computeMath("less_than", "0", "1000000")).toBe("yes");
    expect(computeMath("less_than", "none", "1000000")).toBe(MATH_NOT_A_NUMBER);
    expect(computeMath("less_than", "613000", "")).toBe(MATH_NOT_A_NUMBER);
  });

  it("date ops: add minutes and whole-day diffs (negative when right is earlier)", () => {
    expect(computeMath("date_add_minutes", "2026-07-10T12:00:00Z", "90")).toBe(
      "2026-07-10T13:30:00.000Z"
    );
    expect(computeMath("date_diff_days", "2026-07-10T00:00:00Z", "2026-08-09T12:00:00Z")).toBe(
      "30"
    );
    expect(computeMath("date_diff_days", "2026-08-09T00:00:00Z", "2026-07-10T00:00:00Z")).toBe(
      "-30"
    );
    expect(computeMath("date_add_minutes", "not-a-date", "90")).toBe(MATH_NOT_A_NUMBER);
    expect(computeMath("date_add_minutes", "2026-07-10T12:00:00Z", "soon")).toBe(
      MATH_NOT_A_NUMBER
    );
    expect(computeMath("date_diff_days", "junk", "2026-07-10T00:00:00Z")).toBe(MATH_NOT_A_NUMBER);
  });
});

describe("planStep: math", () => {
  it("renders operands against the scope and saves the computed result", () => {
    const plan = planStep(
      {
        id: "m1",
        type: "math",
        operation: "add",
        left: "{{vars.lead_score}}",
        right: "10",
        saveAs: "lead_score"
      } as FlowStep,
      { vars: { lead_score: "15" } }
    );
    expect(plan).toEqual({
      ok: true,
      action: { kind: "set_vars", vars: { lead_score: "25" } }
    });
  });

  it("round ignores the (absent) right operand", () => {
    const plan = planStep(
      { id: "m2", type: "math", operation: "round", left: "4.4", saveAs: "n" } as FlowStep,
      { vars: {} }
    );
    expect(plan).toEqual({ ok: true, action: { kind: "set_vars", vars: { n: "4" } } });
  });
});

describe("planStep: sleep date-anchored modes", () => {
  it("untilDateTemplate renders + parses to untilIso", () => {
    const plan = planStep(
      { id: "z3", type: "sleep", untilDateTemplate: "{{vars.renewal_date}}" } as FlowStep,
      { vars: { renewal_date: "2026-08-01T12:00:00Z" } }
    );
    expect(plan).toEqual({
      ok: true,
      action: { kind: "sleep", untilIso: "2026-08-01T12:00:00.000Z", marker: "__slept_z3" }
    });
  });

  it("relativeToTemplate applies the signed offset (negative = before)", () => {
    const plan = planStep(
      {
        id: "z4",
        type: "sleep",
        relativeToTemplate: "{{trigger.starts_at}}",
        offsetMinutes: -120
      } as FlowStep,
      { vars: {}, trigger: { starts_at: "2026-08-01T12:00:00Z" } }
    );
    expect(plan).toEqual({
      ok: true,
      action: { kind: "sleep", untilIso: "2026-08-01T10:00:00.000Z", marker: "__slept_z4" }
    });
  });

  it("an unparseable/empty render passes untilIso: null (worker fails open)", () => {
    const junk = planStep(
      { id: "z5", type: "sleep", untilDateTemplate: "{{vars.renewal_date}}" } as FlowStep,
      { vars: { renewal_date: "next spring" } }
    );
    expect(junk.ok && junk.action.kind === "sleep" && junk.action.untilIso).toBeNull();
    const empty = planStep(
      { id: "z6", type: "sleep", untilDateTemplate: "{{vars.renewal_date}}" } as FlowStep,
      { vars: {} }
    );
    expect(empty.ok && empty.action.kind === "sleep" && empty.action.untilIso).toBeNull();
  });
});

describe("planStep: goal", () => {
  const step = {
    id: "g1",
    type: "goal",
    label: "Appointment booked",
    events: [{ kind: "appointment_booked" }]
  } as FlowStep;

  it("reports passed_inline when execution simply arrives", () => {
    expect(planStep(step, { vars: {} })).toEqual({
      ok: true,
      action: { kind: "goal", label: "Appointment booked", reachedVia: "passed_inline" }
    });
  });

  it("reports the jump event when applyGoalEvent stamped the reached-via var", () => {
    const plan = planStep(step, { vars: { __goal_g1: "appointment_booked" } });
    expect(plan).toEqual({
      ok: true,
      action: { kind: "goal", label: "Appointment booked", reachedVia: "appointment_booked" }
    });
  });

  it("treats a non-string/empty marker as passed_inline", () => {
    expect(planStep(step, { vars: { __goal_g1: "" } })).toEqual({
      ok: true,
      action: { kind: "goal", label: "Appointment booked", reachedVia: "passed_inline" }
    });
    expect(planStep(step, { vars: { __goal_g1: 7 } })).toEqual({
      ok: true,
      action: { kind: "goal", label: "Appointment booked", reachedVia: "passed_inline" }
    });
  });
});

describe("planStep: wait_for_reply", () => {
  const step = {
    id: "w1",
    type: "wait_for_reply",
    phoneVar: "lead_phone",
    timeoutMinutes: 300
  } as FlowStep;

  it("parks on the normalized phone with the default saveAs and per-step marker", () => {
    const plan = planStep(step, { vars: { lead_phone: "(647) 449-4244" } });
    expect(plan).toEqual({
      ok: true,
      action: {
        kind: "wait_for_reply",
        from: "+16474494244",
        saveAs: "reply_text",
        marker: "__waited_w1",
        timeoutMinutes: 300
      }
    });
  });
  it("defaults the timeout to 24h and caps it at 30 days", () => {
    const noTimeout = planStep(
      { id: "w2", type: "wait_for_reply", phoneVar: "p" } as FlowStep,
      { vars: { p: "+16025550121" } }
    );
    expect(noTimeout.ok && noTimeout.action.kind === "wait_for_reply" && noTimeout.action.timeoutMinutes).toBe(1440);
    const capped = planStep(
      { id: "w3", type: "wait_for_reply", phoneVar: "p", timeoutMinutes: 999999 } as FlowStep,
      { vars: { p: "+16025550121" } }
    );
    expect(capped.ok && capped.action.kind === "wait_for_reply" && capped.action.timeoutMinutes).toBe(43200);
  });
  it("timeoutMinutesTemplate wins when it renders to a positive number", () => {
    const timeoutOf = (vars: Record<string, string>): number | false => {
      const plan = planStep(
        {
          id: "w4",
          type: "wait_for_reply",
          phoneVar: "p",
          timeoutMinutes: 60,
          timeoutMinutesTemplate: "{{vars.report_wait_minutes}}"
        } as FlowStep,
        { vars: { p: "+16025550121", ...vars } }
      );
      return plan.ok && plan.action.kind === "wait_for_reply" && plan.action.timeoutMinutes;
    };
    // A math step's "eta + 60" output sizes the window dynamically.
    expect(timeoutOf({ report_wait_minutes: "90" })).toBe(90);
    // Unparseable (math's not_a_number sentinel), empty, zero, or negative
    // renders all fall back to the static timeoutMinutes.
    expect(timeoutOf({ report_wait_minutes: "not_a_number" })).toBe(60);
    expect(timeoutOf({})).toBe(60);
    expect(timeoutOf({ report_wait_minutes: "0" })).toBe(60);
    expect(timeoutOf({ report_wait_minutes: "-15" })).toBe(60);
    // A rendered value still respects the 30-day ceiling.
    expect(timeoutOf({ report_wait_minutes: "999999" })).toBe(43200);
  });
  it("completes only via ITS OWN marker, a stale saveAs from an earlier wait still parks", () => {
    // Marker set (this step's resume/timeout ran) → no-op completion.
    const resolved = planStep(step, {
      vars: { lead_phone: "+16474494244", reply_text: "yes please", __waited_w1: "1" }
    });
    expect(resolved).toEqual({ ok: true, action: { kind: "set_vars", vars: {} } });
    // saveAs set by an EARLIER wait but no marker for THIS step → park again
    // (Bugbot 868c00ba: two waits sharing reply_text must both wait).
    const stale = planStep(step, {
      vars: { lead_phone: "+16474494244", reply_text: "earlier answer" }
    });
    expect(stale.ok && stale.action.kind).toBe("wait_for_reply");
  });
  it("resolves straight to the no-reply branch when the phone is unusable", () => {
    for (const vars of [{}, { lead_phone: "none" }, { lead_phone: "12345" }]) {
      const plan = planStep(step, { vars });
      expect(plan).toEqual({
        ok: true,
        action: { kind: "set_vars", vars: { reply_text: "no_reply", __waited_w1: "1" } }
      });
    }
  });
});

describe("planStep: classify", () => {
  const step = {
    id: "c1",
    type: "classify",
    textVar: "reply_text",
    question: "Why are they shopping?",
    categories: [
      { value: "wants_a_call", description: "asks to talk" },
      { value: "not_interested" }
    ],
    saveAs: "intent"
  } as FlowStep;

  it("plans a model call for real text (var source)", () => {
    const plan = planStep(step, { vars: { reply_text: "can someone ring me today?" } });
    expect(plan).toEqual({
      ok: true,
      action: {
        kind: "classify",
        text: "can someone ring me today?",
        question: "Why are they shopping?",
        categories: [
          { value: "wants_a_call", description: "asks to talk" },
          { value: "not_interested" }
        ],
        saveAs: "intent"
      }
    });
  });

  it("reads the triggering message when no textVar is set", () => {
    const plan = planStep(
      { id: "c2", type: "classify", categories: [{ value: "a" }, { value: "b" }], saveAs: "x" } as FlowStep,
      { trigger: { windowText: "hello there" } }
    );
    expect(plan.ok && plan.action.kind === "classify" && plan.action.text).toBe("hello there");
  });

  it("pre-resolves sentinels without a model call: empty → unclear, engine sentinels pass through", () => {
    const empty = planStep(step, { vars: {} });
    expect(empty.ok && empty.action.kind === "classify" && empty.action.resolved).toBe("unclear");
    const noReply = planStep(step, { vars: { reply_text: "no_reply" } });
    expect(noReply.ok && noReply.action.kind === "classify" && noReply.action.resolved).toBe(
      "no_reply"
    );
    const called = planStep(step, { vars: { reply_text: "customer_called" } });
    expect(called.ok && called.action.kind === "classify" && called.action.resolved).toBe(
      "customer_called"
    );
  });
});

describe("planStep: update_contact", () => {
  const step = {
    id: "u1",
    type: "update_contact",
    phoneVar: "lead_phone",
    addTags: ["Contacted"],
    removeTags: ["New Lead"]
  } as FlowStep;

  it("resolves the phone and carries the tag lists", () => {
    const plan = planStep(step, { vars: { lead_phone: "(647) 449-4244" } });
    expect(plan).toEqual({
      ok: true,
      action: {
        kind: "update_contact",
        e164: "+16474494244",
        addTags: ["Contacted"],
        removeTags: ["New Lead"]
      }
    });
  });

  it("keys by the EMAIL when there is no usable phone, so an email-only lead can be tagged", () => {
    // Without this the tag write skips, and every tag-triggered cadence stays
    // closed to a lead who only ever gave us an address.
    const withEmail = { ...step, emailVar: "lead_email" } as FlowStep;
    const plan = planStep(withEmail, {
      vars: { lead_phone: "none", lead_email: " redacted20@example.com " }
    });
    expect(plan).toEqual({
      ok: true,
      action: {
        kind: "update_contact",
        e164: "email:redacted20@example.com",
        addTags: ["Contacted"],
        removeTags: ["New Lead"]
      }
    });
  });

  it("prefers the phone whenever there is one, even with an email var set", () => {
    const withEmail = { ...step, emailVar: "lead_email" } as FlowStep;
    const plan = planStep(withEmail, {
      vars: { lead_phone: "+16474494244", lead_email: "redacted19@example.com" }
    });
    expect(plan.ok && plan.action.kind === "update_contact" && plan.action.e164).toBe(
      "+16474494244"
    );
  });

  it("still skips when neither the phone nor the email is usable", () => {
    const withEmail = { ...step, emailVar: "lead_email" } as FlowStep;
    const plan = planStep(withEmail, { vars: { lead_phone: "none", lead_email: "none" } });
    expect(plan.ok && plan.action.kind === "update_contact" && plan.action.skipReason).toBe(
      "no_contact_phone"
    );
  });

  it("renders noteTemplate into the action's note, and omits it when empty", () => {
    const withNote = planStep(
      {
        id: "u4",
        type: "update_contact",
        phoneVar: "p",
        addTags: ["Needs Follow Up"],
        noteTemplate: "auto_first_contact: already called {{vars.lead_name}}"
      } as FlowStep,
      { vars: { p: "+16025550121", lead_name: "Jessica" } }
    );
    expect(withNote).toEqual({
      ok: true,
      action: {
        kind: "update_contact",
        e164: "+16025550121",
        addTags: ["Needs Follow Up"],
        removeTags: [],
        note: "auto_first_contact: already called Jessica"
      }
    });
    // A template rendering to whitespace must not put an empty note line on
    // the event: absent and empty have to look the same downstream.
    const blankNote = planStep(
      {
        id: "u5",
        type: "update_contact",
        phoneVar: "p",
        addTags: ["VIP"],
        noteTemplate: "{{vars.missing_var}}"
      } as FlowStep,
      { vars: { p: "+16025550121" } }
    );
    expect(blankNote).toEqual({
      ok: true,
      action: { kind: "update_contact", e164: "+16025550121", addTags: ["VIP"], removeTags: [] }
    });
  });

  it("defaults absent tag lists to empty arrays", () => {
    const addOnly = planStep(
      { id: "u2", type: "update_contact", phoneVar: "p", addTags: ["VIP"] } as FlowStep,
      { vars: { p: "+16025550121" } }
    );
    expect(addOnly).toEqual({
      ok: true,
      action: { kind: "update_contact", e164: "+16025550121", addTags: ["VIP"], removeTags: [] }
    });
    const removeOnly = planStep(
      { id: "u3", type: "update_contact", phoneVar: "p", removeTags: ["Lost"] } as FlowStep,
      { vars: { p: "+16025550121" } }
    );
    expect(removeOnly).toEqual({
      ok: true,
      action: { kind: "update_contact", e164: "+16025550121", addTags: [], removeTags: ["Lost"] }
    });
  });

  it("skips (never fails) when the phone is unusable, tag bookkeeping is auxiliary", () => {
    for (const vars of [{}, { lead_phone: "none" }, { lead_phone: "12345" }]) {
      const plan = planStep(step, { vars });
      expect(plan).toEqual({
        ok: true,
        action: {
          kind: "update_contact",
          e164: "",
          addTags: ["Contacted"],
          removeTags: ["New Lead"],
          skipReason: "no_contact_phone"
        }
      });
    }
  });
});

describe("planStep: unknown step types", () => {
  it("returns undefined for a step type this build doesn't know (the worker guards on it)", () => {
    // Runtime version skew: a stored definition can carry a step type newer
    // than the deployed worker. planStep's exhaustive switch falls through to
    // undefined; the worker converts that into a readable run failure telling
    // ops to redeploy, never a bare TypeError.
    const plan = planStep(
      { id: "x", type: "step_from_the_future" } as unknown as FlowStep,
      { vars: {} }
    );
    expect(plan).toBeUndefined();
  });
});

describe("planStep: voice steps are rejected by the async worker", () => {
  it.each<FlowStep>([
    { id: "r", type: "ring_handoff", toE164: "+16025245719" },
    { id: "a", type: "voice_ai_intake", notifyE164: "+16025550122" },
    { id: "t", type: "voice_transfer", toE164: "+16025550122" },
    { id: "o", type: "outbound_call", notifyE164: "+16025550122" }
  ])("fails for %s (runs on the call path, not the worker)", (step) => {
    const r = planStep(step, { trigger: {} });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.error).toContain("voice steps run on the call path");
  });
});

describe("planStep: extract_url", () => {
  const step: FlowStep = { id: "s", type: "extract_url", saveAs: "lead_url" };
  it("uses the engine-extracted trigger.url", () => {
    const scope: StepScope = { trigger: { url: "https://rfrl.to/x" } };
    expect(planStep(step, scope)).toEqual({
      ok: true,
      action: { kind: "set_vars", vars: { lead_url: "https://rfrl.to/x" } }
    });
  });
  it("falls back to scanning trigger.windowText", () => {
    const scope: StepScope = { trigger: { windowText: "lead at https://rfrl.to/y now" } };
    expect(planStep(step, scope)).toEqual({
      ok: true,
      action: { kind: "set_vars", vars: { lead_url: "https://rfrl.to/y" } }
    });
  });
  it("fails when no URL is present", () => {
    expect(planStep(step, { trigger: {} })).toEqual({
      ok: false,
      error: "extract_url: no URL in the triggering messages"
    });
  });
});

describe("planStep: browse_extract", () => {
  const step: FlowStep = {
    id: "b",
    type: "browse_extract",
    urlVar: "lead_url",
    fields: [{ name: "seller_phone" }]
  };
  it("returns a browse action when the urlVar is set", () => {
    const scope: StepScope = { vars: { lead_url: "https://rfrl.to/x" } };
    expect(planStep(step, scope)).toEqual({
      ok: true,
      action: { kind: "browse", url: "https://rfrl.to/x", fields: [{ name: "seller_phone" }] }
    });
  });
  it("fails when the urlVar is missing or non-string", () => {
    expect(planStep(step, { vars: {} }).ok).toBe(false);
    expect(planStep(step, { vars: { lead_url: 123 } })).toEqual({
      ok: false,
      error: 'browse_extract: urlVar "lead_url" is not set'
    });
  });
  it("plans a fixed url with no urlVar, even in a schedule-trigger scope", () => {
    const fixed: FlowStep = {
      id: "b",
      type: "browse_extract",
      url: "https://agents.listwithclever.com/today",
      fields: [{ name: "seller_phone" }]
    };
    // A schedule trigger starts with no URL variable at all.
    const scope: StepScope = { trigger: { url: null, windowText: "" }, vars: {} };
    expect(planStep(fixed, scope)).toEqual({
      ok: true,
      action: {
        kind: "browse",
        url: "https://agents.listwithclever.com/today",
        fields: [{ name: "seller_phone" }]
      }
    });
  });
  it("renders templates in a fixed url from vars", () => {
    const fixed: FlowStep = {
      id: "b",
      type: "browse_extract",
      url: "https://example.com/leads/{{vars.lead_id}}",
      fields: [{ name: "seller_phone" }]
    };
    const r = planStep(fixed, { vars: { lead_id: "abc123" } });
    expect(r.ok && r.action.kind === "browse" && r.action.url).toBe(
      "https://example.com/leads/abc123"
    );
  });
  it("urlVar wins over url when set; url is the fallback when the var is empty", () => {
    const both: FlowStep = {
      id: "b",
      type: "browse_extract",
      url: "https://example.com/today",
      urlVar: "lead_url",
      fields: [{ name: "seller_phone" }]
    };
    const fromVar = planStep(both, { vars: { lead_url: "https://rfrl.to/x" } });
    expect(fromVar.ok && fromVar.action.kind === "browse" && fromVar.action.url).toBe(
      "https://rfrl.to/x"
    );
    for (const vars of [{}, { lead_url: "" }, { lead_url: "   " }, { lead_url: 123 }]) {
      const r = planStep(both, { vars });
      expect(r.ok && r.action.kind === "browse" && r.action.url).toBe("https://example.com/today");
    }
  });
  it("fails when a fixed url renders empty, and when neither url nor urlVar is set", () => {
    const templated: FlowStep = {
      id: "b",
      type: "browse_extract",
      url: "https://example.com/{{vars.lead_id}}",
      fields: [{ name: "seller_phone" }]
    };
    // The literal origin survives rendering, so this plans; the worker's
    // normalizeBrowseUrl is the backstop for a malformed resolved URL.
    expect(planStep(templated, { vars: {} }).ok).toBe(true);
    // A hand-edited definition whose url is only a template can render
    // empty; that fails the step instead of browsing "".
    const bare = { ...templated, url: "{{vars.lead_id}}" } as FlowStep;
    expect(planStep(bare, { vars: {} })).toEqual({
      ok: false,
      error: "browse_extract: url rendered empty"
    });
    const neither = { id: "b", type: "browse_extract", fields: [{ name: "x" }] } as FlowStep;
    expect(planStep(neither, { vars: {} })).toEqual({
      ok: false,
      error: "browse_extract: no url or urlVar configured"
    });
  });
  it("a resolved fixed url on an unsafe host is still refused by normalizeBrowseUrl", () => {
    const fixed: FlowStep = {
      id: "b",
      type: "browse_extract",
      url: "http://169.254.169.254/latest/meta-data",
      fields: [{ name: "seller_phone" }]
    };
    const r = planStep(fixed, { vars: {} });
    expect(r.ok && r.action.kind === "browse").toBe(true);
    if (r.ok && r.action.kind === "browse") {
      expect(normalizeBrowseUrl(r.action.url)).toBeNull();
    }
  });
  it("carries the screenshot flag into the browse action", () => {
    const withShot: FlowStep = {
      id: "b",
      type: "browse_extract",
      urlVar: "lead_url",
      fields: [{ name: "seller_phone" }],
      screenshot: true
    };
    const r = planStep(withShot, { vars: { lead_url: "https://rfrl.to/x" } });
    expect(r.ok && r.action.kind === "browse" && r.action.screenshot).toBe(true);
  });
  it("carries a trimmed skipWhenText marker into the browse action", () => {
    const withSkip: FlowStep = {
      id: "b",
      type: "browse_extract",
      urlVar: "lead_url",
      fields: [{ name: "seller_phone" }],
      skipWhenText: "  already been claimed  "
    };
    const r = planStep(withSkip, { vars: { lead_url: "https://rfrl.to/x" } });
    expect(r.ok && r.action.kind === "browse" && r.action.skipWhenText).toEqual([
      "already been claimed",
      ...CLEVER_TAKEN_MARKERS
    ]);
  });
  it("carries a skipWhenText array into the browse action, trimmed, shape kept", () => {
    const withSkip: FlowStep = {
      id: "b",
      type: "browse_extract",
      urlVar: "lead_url",
      fields: [{ name: "seller_phone" }],
      skipWhenText: ["  already been claimed  ", "no longer available"]
    };
    const r = planStep(withSkip, { vars: { lead_url: "https://rfrl.to/x" } });
    expect(r.ok && r.action.kind === "browse" && r.action.skipWhenText).toEqual([
      "already been claimed",
      "no longer available",
      ...CLEVER_TAKEN_MARKERS
    ]);
  });
  it("omits a skipWhenText array that is blank after trim", () => {
    const blank: FlowStep = {
      id: "b",
      type: "browse_extract",
      urlVar: "lead_url",
      fields: [{ name: "seller_phone" }],
      skipWhenText: ["", "   "]
    };
    const r = planStep(blank, { vars: { lead_url: "https://rfrl.to/x" } });
    expect(r.ok && r.action.kind === "browse" && "skipWhenText" in r.action).toBe(false);
  });
  it("omits skipWhenText when unset", () => {
    const r = planStep(step, { vars: { lead_url: "https://rfrl.to/x" } });
    expect(r.ok && r.action.kind === "browse" && "skipWhenText" in r.action).toBe(false);
  });
  it("omits skipWhenText when blank after trim", () => {
    const blank: FlowStep = {
      id: "b",
      type: "browse_extract",
      urlVar: "lead_url",
      fields: [{ name: "seller_phone" }],
      skipWhenText: "   "
    };
    const r = planStep(blank, { vars: { lead_url: "https://rfrl.to/x" } });
    expect(r.ok && r.action.kind === "browse" && "skipWhenText" in r.action).toBe(false);
  });
  it("carries a trimmed continueWhenText marker into the browse action", () => {
    const withContinue: FlowStep = {
      id: "b",
      type: "browse_extract",
      urlVar: "lead_url",
      fields: [{ name: "seller_phone" }],
      continueWhenText: "  details pending  "
    };
    const r = planStep(withContinue, { vars: { lead_url: "https://rfrl.to/x" } });
    expect(r.ok && r.action.kind === "browse" && r.action.continueWhenText).toBe("details pending");
  });
  it("omits continueWhenText when unset", () => {
    const r = planStep(step, { vars: { lead_url: "https://rfrl.to/x" } });
    expect(r.ok && r.action.kind === "browse" && "continueWhenText" in r.action).toBe(false);
  });
  it("omits continueWhenText when blank after trim", () => {
    const blank: FlowStep = {
      id: "b",
      type: "browse_extract",
      urlVar: "lead_url",
      fields: [{ name: "seller_phone" }],
      continueWhenText: "   "
    };
    const r = planStep(blank, { vars: { lead_url: "https://rfrl.to/x" } });
    expect(r.ok && r.action.kind === "browse" && "continueWhenText" in r.action).toBe(false);
  });
  it("carries an auth config into the browse action", () => {
    const authed: FlowStep = {
      id: "b",
      type: "browse_extract",
      urlVar: "lead_url",
      fields: [{ name: "seller_phone" }],
      auth: { integrationLabel: "Referral Exchange", login: { usernameSelector: "#email" } }
    };
    expect(planStep(authed, { vars: { lead_url: "https://rfrl.to/x" } })).toEqual({
      ok: true,
      action: {
        kind: "browse",
        url: "https://rfrl.to/x",
        fields: [{ name: "seller_phone" }],
        auth: { integrationLabel: "Referral Exchange", login: { usernameSelector: "#email" } }
      }
    });
  });
  it("carries extractLinks alongside fields into the browse action", () => {
    const withLinks: FlowStep = {
      id: "b",
      type: "browse_extract",
      urlVar: "lead_url",
      fields: [{ name: "seller_phone" }],
      extractLinks: [{ name: "claim_link", matchText: "Call me to claim referral" }]
    };
    const r = planStep(withLinks, { vars: { lead_url: "https://rfrl.to/x" } });
    expect(r).toEqual({
      ok: true,
      action: {
        kind: "browse",
        url: "https://rfrl.to/x",
        fields: [{ name: "seller_phone" }],
        extractLinks: [{ name: "claim_link", matchText: "Call me to claim referral" }]
      }
    });
  });
  it("supports a links-only browse_extract (no fields key in the action)", () => {
    const linksOnly: FlowStep = {
      id: "b",
      type: "browse_extract",
      urlVar: "lead_url",
      extractLinks: [{ name: "claim_link", matchText: "claim" }]
    };
    const r = planStep(linksOnly, { vars: { lead_url: "https://rfrl.to/x" } });
    expect(r.ok && "fields" in r.action).toBe(false);
    expect(r).toEqual({
      ok: true,
      action: {
        kind: "browse",
        url: "https://rfrl.to/x",
        extractLinks: [{ name: "claim_link", matchText: "claim" }]
      }
    });
  });
});

describe("planStep: extract_text", () => {
  const step: FlowStep = {
    id: "t",
    type: "extract_text",
    fields: [{ name: "buyer_phone" }, { name: "buyer_name" }]
  };
  it("returns an extract_text action carrying the trigger windowText and fields", () => {
    const scope: StepScope = { trigger: { windowText: "New inquiry: Jane 480-555-0100" } };
    expect(planStep(step, scope)).toEqual({
      ok: true,
      action: {
        kind: "extract_text",
        text: "New inquiry: Jane 480-555-0100",
        fields: [{ name: "buyer_phone" }, { name: "buyer_name" }]
      }
    });
  });
  it("reads the triggering SMS, not an older alert still in the window", () => {
    const tim =
      "New HomeLight Referral: Tim K. - $495K seller in Mesa, AZ https://hmlt.co/tim";
    const javier =
      "New HomeLight Referral: Javier M. - $422K seller in Mesa, AZ https://hmlt.co/javier";
    const planned = planStep(step, {
      trigger: { windowText: `${tim}\n${javier}`, url: "https://hmlt.co/javier" }
    });
    expect(planned.ok).toBe(true); // pragma: allowlist secret
    if (planned.ok) expect(planned.action).toMatchObject({ kind: "extract_text", text: javier });
  });

  it("fails when there is no message text to read", () => {
    expect(planStep(step, { trigger: {} })).toEqual({
      ok: false,
      error: "extract_text: no message text to read"
    });
    expect(planStep(step, { trigger: { windowText: "   " } }).ok).toBe(false);
  });
});

describe("planStep: email_extract", () => {
  const base: FlowStep = {
    id: "e",
    type: "email_extract",
    connectionId: "11111111-1111-1111-1111-111111111111",
    fromContains: "homelight.com",
    matchTemplates: ["{{vars.lead_first_name}}", "{{vars.city}}"],
    lookbackMinutes: 30,
    fillOnlyEmpty: true,
    fields: [{ name: "lead_phone" }, { name: "lead_address" }]
  };
  it("renders every body-match term and carries the mailbox config", () => {
    const scope: StepScope = { vars: { lead_first_name: "Javier", city: "Mesa, AZ" } };
    expect(planStep(base, scope)).toEqual({
      ok: true,
      action: {
        kind: "email_extract",
        connectionId: "11111111-1111-1111-1111-111111111111",
        fromContains: "homelight.com",
        bodyContains: ["Javier", "Mesa, AZ"],
        lookbackMinutes: 30,
        fields: [{ name: "lead_phone" }, { name: "lead_address" }],
        fillOnlyEmpty: true, // pragma: allowlist secret
        // HomeLight contact-detail read: default the subject guard to the
        // lead's first name and require the contact-email prefix.
        subjectFirstName: "Javier",
        requireHomeLightSubject: true // pragma: allowlist secret
      }
    });
  });
  it("does not default the contact-email prefix on a New Referral alert parse", () => {
    const alert = {
      ...base,
      fields: [
        { name: "lead_phone" },
        { name: "email_price" },
        { name: "email_timeframe" },
        { name: "email_summary" }
      ]
    };
    const r = planStep(alert, { vars: { lead_first_name: "Tim", city: "Mesa" } });
    expect(r.ok).toBe(true); // pragma: allowlist secret
    if (!r.ok || r.action.kind !== "email_extract") return;
    expect(r.action.subjectFirstName).toBeUndefined();
    expect(r.action.requireHomeLightSubject).toBeUndefined();
  });
  it("drops terms that render blank so a missing optional var never blocks the match", () => {
    const r = planStep(base, { vars: { lead_first_name: "Javier" } });
    expect(r.ok && r.action.kind === "email_extract" && r.action.bodyContains).toEqual(["Javier"]);
  });
  it("treats a missing matchTemplates as no body filter", () => {
    const step: FlowStep = { ...base, matchTemplates: undefined };
    const r = planStep(step, { vars: {} });
    expect(r.ok && r.action.kind === "email_extract" && r.action.bodyContains).toEqual([]);
  });
  it("defaults lookback to 60 minutes and fillOnlyEmpty to false when omitted", () => {
    const step: FlowStep = {
      id: "e",
      type: "email_extract",
      connectionId: "11111111-1111-1111-1111-111111111111",
      fields: [{ name: "lead_phone" }]
    };
    const r = planStep(step, { vars: {} });
    expect(r.ok && r.action.kind === "email_extract" && r.action.lookbackMinutes).toBe(60);
    expect(r.ok && r.action.kind === "email_extract" && r.action.fillOnlyEmpty).toBe(false);
    expect(r.ok && r.action.kind === "email_extract" && r.action.fromContains).toBe("");
    expect(r.ok && r.action.kind === "email_extract" && r.action.continueOnFailure).toBeUndefined();
  });
  it("carries continueOnFailure only when the step opts in", () => {
    const r = planStep({ ...base, continueOnFailure: true }, { vars: {} });
    expect(r.ok && r.action.kind === "email_extract" && r.action.continueOnFailure).toBe(true);
    const off = planStep({ ...base, continueOnFailure: false }, { vars: {} });
    expect(off.ok && off.action.kind === "email_extract" && off.action.continueOnFailure).toBeUndefined();
  });
});

describe("emailExtractTransportOutcome", () => {
  it("fails the step unless the read is allowed to continue", () => {
    expect(emailExtractTransportOutcome(false, "mailbox down")).toEqual({
      kind: "fail",
      error: "mailbox down"
    });
    expect(emailExtractTransportOutcome(true, "mailbox down")).toEqual({
      kind: "ok",
      skipped: true,
      result: { skipped: "mailbox_unavailable", error: "mailbox down" }
    });
  });
});

describe("planStep: send_sms", () => {
  const step: FlowStep = {
    id: "x",
    type: "send_sms",
    to: "{{vars.seller_phone}}",
    body: "Hi, are you still interested? - {{trigger.from}}"
  };
  it("templates recipient + body", () => {
    const scope: StepScope = {
      vars: { seller_phone: "+16026866672" },
      trigger: { from: "+15551112222" }
    };
    expect(planStep(step, scope)).toEqual({
      ok: true,
      action: {
        kind: "send_sms",
        to: "+16026866672",
        body: "Hi, are you still interested? - +15551112222"
      }
    });
  });
  it("plans a SKIP when a templated recipient resolves empty (lead-data gap, not config bug)", () => {
    expect(planStep(step, { vars: {}, trigger: { from: "+1" } })).toEqual({
      ok: true,
      action: {
        kind: "send_sms",
        to: "",
        body: "Hi, are you still interested? - +1",
        skipReason: "no_recipient_phone"
      }
    });
  });
  it("carries attachScreenshot on a real send and on the no-recipient skip (fallback rewrite)", () => {
    const withShot = planStep(
      { ...step, attachScreenshot: true },
      { vars: { seller_phone: "+15555550123" }, trigger: { from: "+15551112222" } }
    );
    expect(withShot.ok && withShot.action.kind === "send_sms" && withShot.action.attachScreenshot).toBe(
      true
    );
    const skipped = planStep(
      { ...step, attachScreenshot: true },
      { vars: {}, trigger: { from: "+1" } }
    );
    expect(skipped.ok && skipped.action.kind === "send_sms" && skipped.action.skipReason).toBe(
      "no_recipient_phone"
    );
    // The no-recipient skip carries it too: the reminder phone
    // fallback may rewrite that skip into a send, which must attach
    // exactly like the normal send. A skip that stays a skip never
    // reaches the attach path.
    expect(
      skipped.ok && skipped.action.kind === "send_sms" && skipped.action.attachScreenshot
    ).toBe(true);
  });
  it("carries ownerFacing only on a real send, and never by default", () => {
    // Footer scope, inverted: the worker skips the footer only for a
    // recipient positively known to be internal. The planner passes the
    // step's explicit owner-facing flag through; an ordinary lead text
    // carries no flag, so the footer stays.
    const flagged = planStep(
      { ...step, ownerFacing: true },
      { vars: { seller_phone: "+15555550123" }, trigger: { from: "+15551112222" } }
    );
    expect(flagged.ok && flagged.action.kind === "send_sms" && flagged.action.ownerFacing).toBe(
      true
    );
    const plain = planStep(step, {
      vars: { seller_phone: "+15555550123" },
      trigger: { from: "+15551112222" }
    });
    expect(plain.ok && plain.action.kind === "send_sms" && "ownerFacing" in plain.action).toBe(
      false
    );
    const skipped = planStep({ ...step, ownerFacing: true }, { vars: {}, trigger: { from: "+1" } });
    expect(skipped.ok && skipped.action.kind === "send_sms" && "ownerFacing" in skipped.action).toBe(
      false
    );
  });

  it("carries ownerFacing through the toAgentName / toAgentNameVar / toRef / replyToGroup paths", () => {
    // Every real-send arm threads the flag: each is its own branch in
    // planStep, and the 100% coverage gate needs the true side of each.
    const scope: StepScope = {
      vars: { claimed_agent: "Dave Lane" },
      trigger: { to: "+15550000000", participants: ["+15550000000", "+16025550121"] }
    };
    const agent = planStep(
      { id: "a", type: "send_sms", toAgentName: "Dave", body: "heads up", ownerFacing: true },
      scope
    );
    expect(agent.ok && agent.action.kind === "send_sms" && agent.action.ownerFacing).toBe(true);
    const handOff = planStep(
      {
        id: "h",
        type: "send_sms",
        toAgentNameVar: "claimed_agent",
        body: "heads up",
        ownerFacing: true
      },
      scope
    );
    expect(handOff.ok && handOff.action.kind === "send_sms" && handOff.action.ownerFacing).toBe(
      true
    );
    const ref = planStep(
      {
        id: "r",
        type: "send_sms",
        toRef: { source: "employee", id: "11111111-1111-1111-1111-111111111111", label: "Dave" },
        body: "heads up",
        ownerFacing: true
      },
      scope
    );
    expect(ref.ok && ref.action.kind === "send_sms" && ref.action.ownerFacing).toBe(true);
    const group = planStep(
      { id: "g", type: "send_sms", replyToGroup: true, body: "heads up", ownerFacing: true },
      scope
    );
    expect(group.ok && group.action.kind === "send_sms" && group.action.ownerFacing).toBe(true);
  });
  it("plans a SKIP for 'none'-class templated recipients (extraction answered 'none')", () => {
    for (const none of ["none", "N/A", "unknown", "null", "na"]) {
      const r = planStep(step, { vars: { seller_phone: none }, trigger: { from: "+1" } });
      expect(r.ok && r.action.kind === "send_sms" && r.action.skipReason).toBe(
        "no_recipient_phone"
      );
    }
  });
  it("fails when `to` is absent and replyToGroup is off", () => {
    const noTo: FlowStep = { id: "x", type: "send_sms", body: "hi" };
    expect(planStep(noTo, {})).toEqual({
      ok: false,
      error: "send_sms: recipient is empty after templating"
    });
  });
  it("coerces a page-formatted NANP recipient to E.164 (Telnyx only accepts E.164)", () => {
    const scope: StepScope = { vars: { seller_phone: "(840) 275-3158" } };
    const r = planStep(step, scope);
    expect(r.ok && r.action.kind === "send_sms" && r.action.to).toBe("+18402753158");
  });
  it("coerces an 11-digit 1-prefixed recipient to E.164", () => {
    const scope: StepScope = { vars: { seller_phone: "1-840-275-3158" } };
    const r = planStep(step, scope);
    expect(r.ok && r.action.kind === "send_sms" && r.action.to).toBe("+18402753158");
  });
  it("plans a SKIP when a templated recipient is not a parseable phone", () => {
    const scope: StepScope = { vars: { seller_phone: "call the office" } };
    expect(planStep(step, scope)).toEqual({
      ok: true,
      action: {
        kind: "send_sms",
        to: "",
        // {{trigger.from}} resolves empty (no trigger in scope) and the body
        // is trimmed by the planner.
        body: "Hi, are you still interested? -",
        skipReason: "unparseable_recipient_phone"
      }
    });
  });
  it("plans a SKIP for an impossible +1 recipient (KYP Ads, Aug 1 2026)", () => {
    // +16133439985030 passes the structural isE164 check (14 digits), so it
    // used to short-circuit past the NANP rules straight into a guaranteed
    // Telnyx 40310 that killed the run. It is a lead-data gap: skip.
    const scope: StepScope = { vars: { seller_phone: "+16133439985030" } };
    const r = planStep(step, scope);
    expect(r.ok && r.action.kind === "send_sms" && r.action.skipReason).toBe(
      "unparseable_recipient_phone"
    );
  });
  it("still HARD-FAILS a literal (non-templated) bad recipient, that's a config bug", () => {
    const literal: FlowStep = { id: "x", type: "send_sms", to: "call the office", body: "hi" };
    expect(planStep(literal, {})).toEqual({
      ok: false,
      error: 'send_sms: recipient "call the office" is not a valid phone number'
    });
  });
  it("passes an already-E.164 international recipient through untouched", () => {
    const scope: StepScope = { vars: { seller_phone: "+447911123456" } };
    const r = planStep(step, scope);
    expect(r.ok && r.action.kind === "send_sms" && r.action.to).toBe("+447911123456");
  });
  it("fails when the body resolves empty", () => {
    const blankBody: FlowStep = { id: "x", type: "send_sms", to: "+16026866672", body: "{{vars.msg}}" };
    expect(planStep(blankBody, { vars: {} })).toEqual({
      ok: false,
      error: "send_sms: body is empty after templating"
    });
  });
  it("still plans normally when the step carries a `when` guard (guard is the worker's job)", () => {
    const gated: FlowStep = {
      id: "x",
      type: "send_sms",
      to: "{{vars.lead_phone}}",
      body: "buyer copy",
      when: { var: "lead_type", contains: "buyer" }
    };
    expect(planStep(gated, { vars: { lead_phone: "+16026866672", lead_type: "buyer" } })).toEqual({
      ok: true,
      action: { kind: "send_sms", to: "+16026866672", body: "buyer copy" }
    });
  });

  it("passes toAgentName + UNRENDERED body through (worker resolves the agent)", () => {
    const agentSend: FlowStep = {
      id: "x",
      type: "send_sms",
      toAgentName: "Dave",
      body: "{{agent.name}}, offers: {{trigger.windowText}}"
    };
    expect(planStep(agentSend, { trigger: { windowText: "Cash: $400k" } })).toEqual({
      ok: true,
      action: {
        kind: "send_sms",
        to: "",
        toAgentName: "Dave",
        body: "{{agent.name}}, offers: {{trigger.windowText}}"
      }
    });
  });

  it("carries quiet hours into a toAgentName send", () => {
    const agentSend: FlowStep = {
      id: "x",
      type: "send_sms",
      toAgentName: "Dave",
      body: "{{agent.name}}, heads up",
      quietHours: { timezone: "America/Phoenix", noSendAfter: "22:00", resumeAt: "08:30" }
    };
    const r = planStep(agentSend, {});
    expect(r).toEqual({
      ok: true,
      action: {
        kind: "send_sms",
        to: "",
        toAgentName: "Dave",
        body: "{{agent.name}}, heads up",
        quiet: {
          timezone: "America/Phoenix",
          noSendAfter: "22:00",
          resumeAt: "08:30",
          emailTo: "",
          emailSubject: "Following up on your inquiry"
        }
      }
    });
  });

  it("renders toAgentNameVar to its value and passes an UNRENDERED body through", () => {
    const handOff: FlowStep = {
      id: "x",
      type: "send_sms",
      toAgentNameVar: "claimed_agent",
      body: "{{agent.name}}, this lead is yours"
    };
    expect(planStep(handOff, { vars: { claimed_agent: "  Dave Lane  " } })).toEqual({
      ok: true,
      action: {
        kind: "send_sms",
        to: "",
        toAgentNameValue: "Dave Lane",
        body: "{{agent.name}}, this lead is yours"
      }
    });
  });

  it("passes a PHONE-valued toAgentNameVar through for the worker to match on the roster", () => {
    // claimed_agent falls back to the claimer's number when their roster row
    // has no name; the worker resolves it against phone_e164.
    const handOff: FlowStep = {
      id: "x",
      type: "send_sms",
      toAgentNameVar: "claimed_agent",
      body: "this lead is yours"
    };
    expect(planStep(handOff, { vars: { claimed_agent: "+16025245719" } })).toEqual({
      ok: true,
      action: {
        kind: "send_sms",
        to: "",
        toAgentNameValue: "+16025245719",
        body: "this lead is yours"
      }
    });
  });

  it("skips a toAgentNameVar send when the var is empty, unset, or \"none\"", () => {
    const handOff: FlowStep = {
      id: "x",
      type: "send_sms",
      toAgentNameVar: "claimed_agent",
      body: "yours"
    };
    // "none" is what route_to_team writes when nobody claimed the lead.
    for (const vars of [{}, { claimed_agent: "" }, { claimed_agent: "  " }, { claimed_agent: "None" }, { claimed_agent: 7 }]) {
      expect(planStep(handOff, { vars: vars as Record<string, unknown> })).toEqual({
        ok: true,
        action: { kind: "send_sms", to: "", body: "yours", skipReason: "no_teammate_named" }
      });
    }
  });

  it("carries quiet hours and media through a toAgentNameVar send", () => {
    const handOff: FlowStep = {
      id: "x",
      type: "send_sms",
      toAgentNameVar: "claimed_agent",
      body: "{{agent.name}}, yours",
      mediaUrlVar: "flyer_url",
      quietHours: { timezone: "America/Phoenix", noSendAfter: "22:00", resumeAt: "08:30" }
    };
    const r = planStep(handOff, {
      vars: { claimed_agent: "Dave Lane", flyer_url: "https://signed.example/p.png" }
    });
    expect(r).toEqual({
      ok: true,
      action: {
        kind: "send_sms",
        to: "",
        toAgentNameValue: "Dave Lane",
        body: "{{agent.name}}, yours",
        mediaUrl: "https://signed.example/p.png",
        quiet: {
          timezone: "America/Phoenix",
          noSendAfter: "22:00",
          resumeAt: "08:30",
          emailTo: "",
          emailSubject: "Following up on your inquiry"
        }
      }
    });
  });

  it("passes toRef + UNRENDERED body through (worker resolves the number/source)", () => {
    const refSend: FlowStep = {
      id: "x",
      type: "send_sms",
      toRef: { source: "employee", id: "11111111-1111-1111-1111-111111111111", label: "Dave" },
      body: "{{agent.name}}, offers: {{trigger.windowText}}"
    };
    expect(planStep(refSend, { trigger: { windowText: "Cash: $400k" } })).toEqual({
      ok: true,
      action: {
        kind: "send_sms",
        to: "",
        toRef: { source: "employee", id: "11111111-1111-1111-1111-111111111111", label: "Dave" },
        body: "{{agent.name}}, offers: {{trigger.windowText}}"
      }
    });
  });

  it("carries quiet hours into a toRef send", () => {
    const refSend: FlowStep = {
      id: "x",
      type: "send_sms",
      toRef: { source: "contact", id: "22222222-2222-2222-2222-222222222222" },
      body: "Hi there",
      quietHours: { timezone: "America/Phoenix", noSendAfter: "22:00", resumeAt: "08:30" }
    };
    const r = planStep(refSend, {});
    expect(r).toEqual({
      ok: true,
      action: {
        kind: "send_sms",
        to: "",
        toRef: { source: "contact", id: "22222222-2222-2222-2222-222222222222" },
        body: "Hi there",
        quiet: {
          timezone: "America/Phoenix",
          noSendAfter: "22:00",
          resumeAt: "08:30",
          emailTo: "",
          emailSubject: "Following up on your inquiry"
        }
      }
    });
  });
});

describe("planStep: send_sms quietHours", () => {
  const base: FlowStep = {
    id: "x",
    type: "send_sms",
    to: "{{vars.lead_phone}}",
    body: "hi",
    quietHours: {
      timezone: "America/Phoenix",
      noSendAfter: "22:00",
      resumeAt: "08:30",
      emailFallbackVar: "lead_email",
      emailSubject: "Re: {{vars.lead_name}}",
      emailFromConnectionId: "22222222-2222-4222-8222-222222222222"
    }
  };
  it("resolves the email fallback var and renders the subject", () => {
    const r = planStep(base, {
      vars: { lead_phone: "+16025550100", lead_email: " lead@x.com ", lead_name: "Pat" }
    });
    expect(r).toEqual({
      ok: true,
      action: {
        kind: "send_sms",
        to: "+16025550100",
        body: "hi",
        quiet: {
          timezone: "America/Phoenix",
          noSendAfter: "22:00",
          resumeAt: "08:30",
          emailTo: "lead@x.com",
          emailSubject: "Re: Pat",
          emailFromConnectionId: "22222222-2222-4222-8222-222222222222"
        }
      }
    });
  });
  it("uses an empty emailTo when the fallback var is missing or non-string", () => {
    const r = planStep(base, { vars: { lead_phone: "+16025550100", lead_email: 42 } });
    expect(r.ok && r.action.kind === "send_sms" && r.action.quiet?.emailTo).toBe("");
  });
  it('rejects a non-address fallback value (extraction answers like "none")', () => {
    const r = planStep(base, { vars: { lead_phone: "+16025550100", lead_email: "none" } });
    expect(r.ok && r.action.kind === "send_sms" && r.action.quiet?.emailTo).toBe("");
  });
  it("defaults the email subject and omits the connection id when unset", () => {
    const noExtras: FlowStep = {
      id: "x",
      type: "send_sms",
      to: "+16025550100",
      body: "hi",
      quietHours: { timezone: "America/Phoenix", noSendAfter: "22:00", resumeAt: "08:30" }
    };
    const r = planStep(noExtras, { vars: {} });
    expect(r.ok && r.action.kind === "send_sms" && r.action.quiet).toEqual({
      timezone: "America/Phoenix",
      noSendAfter: "22:00",
      resumeAt: "08:30",
      emailTo: "",
      emailSubject: "Following up on your inquiry"
    });
  });
  it("omits quiet entirely when the step has no quietHours", () => {
    const plain: FlowStep = { id: "x", type: "send_sms", to: "+16025550100", body: "hi" };
    const r = planStep(plain, {});
    expect(r.ok && r.action.kind === "send_sms" && "quiet" in r.action).toBe(false);
  });
});

describe("planStep: send_email", () => {
  const step: FlowStep = {
    id: "e",
    type: "send_email",
    to: "redacted01@example.com",
    subject: "{{vars.lead_name}} BS RX",
    body: "New buyer lead {{vars.lead_name}}."
  };
  it("templates subject + body and defaults attachScreenshot to false", () => {
    expect(planStep(step, { vars: { lead_name: "Jane Doe" } })).toEqual({
      ok: true,
      action: {
        kind: "send_email",
        to: "redacted01@example.com",
        subject: "Jane Doe BS RX",
        body: "New buyer lead Jane Doe.",
        attachScreenshot: false
      }
    });
  });
  it("rewrites the lead source to the tenant display name when the run vars carry it", () => {
    const seeded = {
      __lead_source_display_names: JSON.stringify({ ReferralExchange: "Realestateagents.com" })
    };
    const r = planStep(
      {
        ...step,
        subject: "New lead via ReferralExchange",
        body: "Lead came through RealEstateAgents.com."
      },
      { vars: { lead_name: "Jane", ...seeded } }
    );
    expect(r.ok && r.action.kind === "send_email" && r.action.subject).toBe(
      "New lead via Realestateagents.com"
    );
    expect(r.ok && r.action.kind === "send_email" && r.action.body).toBe(
      "Lead came through Realestateagents.com."
    );
    // No seeded var: an owner email keeps the internal name (the #2292 rule).
    const plain = planStep(
      {
        ...step,
        subject: "New lead via ReferralExchange",
        body: "Lead came through RealEstateAgents.com."
      },
      { vars: { lead_name: "Jane" } }
    );
    expect(plain.ok && plain.action.kind === "send_email" && plain.action.subject).toBe(
      "New lead via ReferralExchange"
    );
    expect(plain.ok && plain.action.kind === "send_email" && plain.action.body).toBe(
      "Lead came through RealEstateAgents.com."
    );
  });
  it("carries attachScreenshot through", () => {
    const r = planStep({ ...step, attachScreenshot: true }, { vars: { lead_name: "Jane" } });
    expect(r.ok && r.action.kind === "send_email" && r.action.attachScreenshot).toBe(true);
  });
  it("plans a SKIP when a templated recipient resolves empty (lead-data gap, not config bug)", () => {
    // The HomeLight regression: the portal had not released the client's email
    // yet, so {{vars.lead_email}} rendered "" and the run died at this step,
    // taking both late-contact retry rungs with it.
    expect(planStep({ ...step, to: "{{vars.lead_email}}" }, { vars: { lead_name: "J" } })).toEqual({
      ok: true,
      action: {
        kind: "send_email",
        to: "",
        subject: "J BS RX",
        body: "New buyer lead J.",
        attachScreenshot: false,
        skipReason: "no_recipient_email"
      }
    });
  });
  it("plans a SKIP for 'none'-class templated recipients (extraction answered 'none')", () => {
    for (const none of ["none", "N/A", "unknown", "null", "na"]) {
      const r = planStep(
        { ...step, to: "{{vars.lead_email}}" },
        { vars: { lead_name: "J", lead_email: none } }
      );
      expect(r.ok && r.action.kind === "send_email" && r.action.skipReason).toBe(
        "no_recipient_email"
      );
    }
  });
  it("skips BEFORE validating subject, so a blank subject on a skipped mail is not a failure", () => {
    const r = planStep(
      { ...step, to: "{{vars.lead_email}}", subject: "{{vars.ghost}}" },
      { vars: { lead_name: "J" } }
    );
    expect(r.ok && r.action.kind === "send_email" && r.action.skipReason).toBe(
      "no_recipient_email"
    );
  });
  it("still FAILS when a literal recipient is empty or a sentinel (that is a flow-config bug)", () => {
    // Deliberately louder than the worker's LEAD_EMAIL_RE net, and matched to
    // send_sms / send_whatsapp / share_document: nobody types "none" as an
    // address on purpose, so the author should hear about it rather than have
    // every run quietly skip the send. Verified against the live fleet as
    // affecting zero flows at the time of the change.
    for (const bad of ["   ", "none", "N/A", "unknown"]) {
      expect(planStep({ ...step, to: bad }, { vars: { lead_name: "J" } })).toEqual({
        ok: false,
        error: "send_email: recipient is empty after templating"
      });
    }
  });
  it("fails when the subject resolves empty", () => {
    expect(planStep({ ...step, subject: "{{vars.ghost}}" }, { vars: { lead_name: "J" } })).toEqual({
      ok: false,
      error: "send_email: subject is empty after templating"
    });
  });
  it("fails when the body resolves empty", () => {
    expect(planStep({ ...step, body: "{{vars.ghost}}" }, { vars: { lead_name: "J" } })).toEqual({
      ok: false,
      error: "send_email: body is empty after templating"
    });
  });
  it("renders {{coworker.email}} from scope into body/cc", () => {
    const r = planStep(
      { ...step, body: "Reach me at {{coworker.email}}", cc: ["{{coworker.email}}"] },
      { vars: { lead_name: "Jane" }, coworker: { email: "amy@newcoworker.com" } }
    );
    expect(r.ok && r.action.kind === "send_email" && r.action.body).toBe(
      "Reach me at amy@newcoworker.com"
    );
    expect(r.ok && r.action.kind === "send_email" && r.action.cc).toEqual([
      "amy@newcoworker.com"
    ]);
  });
  it("carries fromConnectionId through (owner-mailbox send)", () => {
    const r = planStep(
      { ...step, fromConnectionId: "33333333-3333-4333-8333-333333333333" },
      { vars: { lead_name: "Jane" } }
    );
    expect(r.ok && r.action.kind === "send_email" && r.action.fromConnectionId).toBe(
      "33333333-3333-4333-8333-333333333333"
    );
  });
  it("renders, validates, lowercases and de-dups cc; drops empty/invalid; splits CSV", () => {
    const r = planStep(
      {
        ...step,
        // CSV in one slot, an uppercase dup, a missing var (empty), and an
        // invalid token, only the valid, de-duplicated addresses survive.
        cc: ["Manager@x.com, ops@x.com", "MANAGER@x.com", "{{vars.missing}}", "not-an-email"],
        bcc: ["archive@x.com"]
      },
      { vars: { lead_name: "Jane" } }
    );
    expect(r.ok && r.action.kind === "send_email" && r.action.cc).toEqual([
      "manager@x.com",
      "ops@x.com"
    ]);
    expect(r.ok && r.action.kind === "send_email" && r.action.bcc).toEqual(["archive@x.com"]);
  });
  it("caps cc at 10 recipients", () => {
    const many = Array.from({ length: 13 }, (_, i) => `u${i}@x.com`);
    const r = planStep({ ...step, cc: many }, { vars: { lead_name: "Jane" } });
    expect(r.ok && r.action.kind === "send_email" && r.action.cc).toHaveLength(10);
  });
  it("omits cc/bcc entirely when none are configured or all resolve empty", () => {
    const r = planStep(
      { ...step, cc: ["{{vars.missing}}"], bcc: [] },
      { vars: { lead_name: "Jane" } }
    );
    expect(r.ok && r.action.kind === "send_email" && "cc" in r.action).toBe(false);
    expect(r.ok && r.action.kind === "send_email" && "bcc" in r.action).toBe(false);
  });
  it("renders attachDocumentTemplate into attachDocumentRef", () => {
    const r = planStep(
      { ...step, attachDocumentTemplate: "business-docs:{{vars.quote_document_id}}" },
      { vars: { lead_name: "Jane", quote_document_id: "44444444-4444-4444-8444-444444444444" } }
    );
    expect(r.ok && r.action.kind === "send_email" && r.action.attachDocumentRef).toBe(
      "business-docs:44444444-4444-4444-8444-444444444444"
    );
  });
  it("a blank-rendered attachment ref plans the send without an attachment", () => {
    const r = planStep(
      { ...step, attachDocumentTemplate: "{{vars.missing_document}}" },
      { vars: { lead_name: "Jane" } }
    );
    expect(r.ok && r.action.kind === "send_email" && "attachDocumentRef" in r.action).toBe(false);
    // A bare prefix (the id var collapsed empty) counts as blank too.
    const bare = planStep(
      { ...step, attachDocumentTemplate: "business-docs:{{vars.missing_document}}" },
      { vars: { lead_name: "Jane" } }
    );
    expect(bare.ok && bare.action.kind === "send_email" && "attachDocumentRef" in bare.action).toBe(
      false
    );
  });
});

describe("planStep: send_email reply-all opt-out", () => {
  const base = {
    id: "s",
    type: "send_email",
    to: "a@b.c",
    subject: "s",
    body: "b",
    replyToEmailLogId: "{{trigger.email_log_id}}",
    fromConnectionId: "11111111-1111-4111-8111-111111111111"
  };
  const scope = {
    vars: {},
    trigger: {
      channel: "email",
      windowText: "hi",
      url: null,
      from: "a@b.c",
      email_log_id: "22222222-2222-4222-8222-222222222222"
    }
  };

  it("carries replyAll:false into the action", () => {
    // Dropped here, the route would mirror the original's recipients and put
    // both parties back on both of the tailored notes.
    const plan = planStep({ ...base, replyAll: false } as never, scope as never);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.action).toMatchObject({ kind: "send_email", replyAll: false });
  });

  it("carries brandedSignature into the action, and omits it when unset", () => {
    // Dropped here, the send path never sees the request and the reply goes
    // out unsigned, with the step still reporting success.
    const signed = planStep({ ...base, brandedSignature: true } as never, scope as never);
    expect(signed.ok).toBe(true);
    if (!signed.ok) return;
    expect(signed.action).toMatchObject({ kind: "send_email", brandedSignature: true });

    const plain = planStep(base as never, scope as never);
    expect(plain.ok).toBe(true);
    if (!plain.ok) return;
    expect(plain.action).not.toHaveProperty("brandedSignature");
  });

  it("omits replyAll when the step did not opt out", () => {
    // Never an explicit true: the route treats "not false" as mirror, and an
    // emitted true would make the default look like a per-step decision.
    for (const step of [base, { ...base, replyAll: true }]) {
      const plan = planStep(step as never, scope as never);
      expect(plan.ok).toBe(true);
      if (!plan.ok) return;
      expect(plan.action).not.toHaveProperty("replyAll");
    }
  });
});

describe("planStep: notify_owner", () => {
  it("templates the message", () => {
    const step: FlowStep = { id: "n", type: "notify_owner", message: "New lead {{vars.seller_phone}}" };
    expect(planStep(step, { vars: { seller_phone: "+16026866672" } })).toEqual({
      ok: true,
      action: { kind: "notify_owner", message: "New lead +16026866672" } // pragma: allowlist secret
    });
  });
  it("fails when every placeholder is empty and the message is not a lead alert", () => {
    const step: FlowStep = { id: "n", type: "notify_owner", message: "{{vars.x}}" };
    expect(planStep(step, { vars: {} })).toEqual({
      ok: false,
      error: "notify_owner: message is empty after templating"
    });
  });

  it("keeps a scheduled alert whose placeholder is empty", () => {
    const step: FlowStep = {
      id: "n",
      type: "notify_owner",
      message: "Weekly update: {{vars.summary}}. Review the dashboard."
    };
    expect(planStep(step, { vars: { summary: "" }, trigger: { scheduled_for: "Tuesday" } })).toEqual({
      ok: true,
      // No lead context at all (a weekly batch alert), so no "Lead type:
      // Unknown" line is prepended.
      action: { kind: "notify_owner", message: "Weekly update:. Review the dashboard." }
    });
  });

  it("replaces a scaffolded lead alert when every field rendered empty", () => {
    const step: FlowStep = {
      id: "n",
      type: "notify_owner",
      message:
        "New lead: {{vars.lead_name}}, {{vars.lead_phone}} / {{vars.lead_email}}. Industry: {{vars.lead_industry}}."
    };
    const plan = planStep(step, {
      vars: { lead_name: "", lead_phone: "", lead_email: "", lead_industry: "" },
      trigger: { windowText: "full_name: Ada Lovelace\nphone: +14155550100" }
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok || plan.action.kind !== "notify_owner") return;
    expect(plan.action.message).toContain("full_name: Ada Lovelace");
    expect(plan.action.message).not.toContain("New lead:");
  });

  it("fails when a message with no placeholders resolves empty", () => {
    const step: FlowStep = { id: "n", type: "notify_owner", message: "   " };
    expect(planStep(step, { vars: {} })).toEqual({
      ok: false,
      error: "notify_owner: message is empty after templating"
    });
  });
  it("renders the cooldown key and carries the step id with it", () => {
    const step: FlowStep = {
      id: "s_notify_sales",
      type: "notify_owner",
      message: "Sales email",
      cooldown: { key: "{{trigger.thread_id}}", minutes: 720 }
    };
    expect(planStep(step, { vars: {}, trigger: { thread_id: "199abc" } })).toEqual({
      ok: true,
      action: {
        kind: "notify_owner",
        message: "Sales email",
        cooldown: { stepId: "s_notify_sales", key: "199abc", minutes: 720 }
      }
    });
  });
  it("DROPS the cooldown when its key renders empty, rather than sharing a blank key", () => {
    // A mailbox with no conversation id must fall back to per-message alerts.
    // Keying them all on "" would silence every alert after the first, which
    // is the opposite of failing safe for a lead notification.
    const step: FlowStep = {
      id: "n",
      type: "notify_owner",
      message: "Sales email",
      cooldown: { key: "{{trigger.thread_id}}", minutes: 720 }
    };
    expect(planStep(step, { vars: {}, trigger: {} })).toEqual({
      ok: true,
      action: { kind: "notify_owner", message: "Sales email" }
    });
  });

  it("prints no Lead type line when the run has no vars object", () => {
    const step: FlowStep = { id: "n", type: "notify_owner", message: "Hello" };
    expect(planStep(step, {})).toEqual({
      ok: true,
      action: { kind: "notify_owner", message: "Hello" }
    });
  });

  it("omits the Lead type line for a lead run whose buyer/seller is unknown", () => {
    const step: FlowStep = { id: "n", type: "notify_owner", message: "New lead {{vars.lead_name}}" };
    expect(planStep(step, { vars: { lead_name: "Ravi" } })).toEqual({
      ok: true,
      action: { kind: "notify_owner", message: "New lead Ravi" }
    });
  });
});

describe("planStep: notify_lead_owner", () => {
  it("templates the message and resolves the locator var VALUES", () => {
    const step: FlowStep = {
      id: "f",
      type: "notify_lead_owner",
      phoneVar: "lead_phone",
      nameVar: "lead_name",
      message: "Reply from {{vars.lead_name}}: {{vars.full_message}}"
    };
    expect(
      planStep(step, {
        vars: {
          lead_phone: "480-274-0963",
          lead_name: "Jennifer Phillips",
          full_message: "I have a few questions before we would like to tour the property"
        }
      })
    ).toEqual({
      ok: true,
      action: {
        kind: "notify_lead_owner",
        message:
          "Reply from Jennifer Phillips: I have a few questions before we would like to tour the property",
        phone: "480-274-0963",
        name: "Jennifer Phillips"
      }
    });
  });

  it("omits empty/absent locators so the worker falls back cleanly", () => {
    const step: FlowStep = {
      id: "f",
      type: "notify_lead_owner",
      phoneVar: "lead_phone",
      message: "hello"
    };
    const r = planStep(step, { vars: { lead_phone: "   " } });
    expect(r).toEqual({
      ok: true,
      // A blank phone is no lead context, so no "Lead type: Unknown" line.
      action: { kind: "notify_lead_owner", message: "hello" }
    });
  });

  it("carries attachScreenshot on the team-fallback alert", () => {
    const step: FlowStep = {
      id: "f",
      type: "notify_lead_owner",
      message: "Phone: {{vars.lead_phone}}",
      phoneVar: "lead_phone",
      unownedFallback: "team",
      attachScreenshot: true
    };
    expect(planStep(step, { vars: { lead_phone: "+14805550123" } })).toEqual({
      ok: true,
      action: {
        kind: "notify_lead_owner",
        message: "Phone: +14805550123",
        phone: "+14805550123",
        unownedFallback: "team",
        attachScreenshot: true
      }
    });
  });

  it("sends a manual alert when a lead template renders empty", () => {
    const step: FlowStep = { id: "f", type: "notify_lead_owner", message: "{{vars.lead_name}}" };
    const plan = planStep(step, { vars: { lead_name: "" } });
    expect(plan.ok).toBe(true);
    if (!plan.ok || plan.action.kind !== "notify_lead_owner") return;
    expect(plan.action.message).toContain("Please handle this lead yourself.");
    expect(plan.action.phone).toBeUndefined();
  });

  it("fails when every placeholder is empty and the message is not a lead alert", () => {
    const step: FlowStep = { id: "f", type: "notify_lead_owner", message: "{{vars.x}}" };
    expect(planStep(step, { vars: {} })).toEqual({
      ok: false,
      error: "notify_lead_owner: message is empty after templating"
    });
  });

  it("fails when a message with no placeholders resolves empty", () => {
    const step: FlowStep = { id: "f", type: "notify_lead_owner", message: "   " };
    expect(planStep(step, { vars: {} })).toEqual({
      ok: false,
      error: "notify_lead_owner: message is empty after templating"
    });
  });

  it("prints no Lead type line when the run has no vars object", () => {
    const step: FlowStep = { id: "f", type: "notify_lead_owner", message: "Hello" };
    expect(planStep(step, {})).toEqual({
      ok: true,
      action: { kind: "notify_lead_owner", message: "Hello" }
    });
  });
});

describe("planStep: route_to_team ownerDirectNudges passthrough", () => {
  const base = {
    id: "r",
    type: "route_to_team",
    offerTemplate: "offer",
    ownerFallbackTemplate: "fallback",
    ownerDirectWhen: { var: "price_band", equals: "over_1m" },
    ownerDirectTemplate: "kept for you"
  } as const;

  it("carries ownerDirectNudges only when explicitly true", () => {
    const withNudges = planStep({ ...base, ownerDirectNudges: true } as FlowStep, { vars: {} });
    expect(
      withNudges.ok &&
        withNudges.action.kind === "route_to_team" &&
        withNudges.action.ownerDirectNudges
    ).toBe(true);

    const without = planStep({ ...base } as FlowStep, { vars: {} });
    expect(
      without.ok && without.action.kind === "route_to_team" && "ownerDirectNudges" in without.action
    ).toBe(false);
  });
});

describe("planStep: approval_gate", () => {
  it("returns an await_approval action with templated prompt", () => {
    const step: FlowStep = { id: "a", type: "approval_gate", prompt: "Send to {{vars.seller_phone}}?" };
    expect(planStep(step, { vars: { seller_phone: "+16026866672" } })).toEqual({
      ok: true,
      action: { kind: "await_approval", prompt: "Send to +16026866672?" }
    });
  });

  it("carries guardsNextSteps into the action, and omits it when unset", () => {
    /**
     * The worker reads this off the ACTION to decide how many steps a "skip"
     * covers. Dropped in the planner, a gate fronting two sends would skip one
     * and deliver the other unapproved, which for the HQ sales arm is an email
     * to a stranger from Brian's own address.
     */
    const guarded: FlowStep = {
      id: "a",
      type: "approval_gate",
      prompt: "ok?",
      guardsNextSteps: 2
    } as FlowStep;
    const plan = planStep(guarded, { vars: {} });
    expect(plan).toEqual({
      ok: true,
      action: { kind: "await_approval", prompt: "ok?", guardsNextSteps: 2 }
    });

    // Omitted rather than emitted as 1, so the worker's own default stays the
    // single source of truth for what "unset" means.
    const plain = planStep({ id: "a", type: "approval_gate", prompt: "ok?" }, { vars: {} });
    expect(plain).toEqual({ ok: true, action: { kind: "await_approval", prompt: "ok?" } });
  });
});

describe("planStep: route_to_team", () => {
  const base: FlowStep = {
    id: "r",
    type: "route_to_team",
    offerTemplate: "New lead {{vars.lead_name}}, reply 1/2",
    ownerFallbackTemplate: "No one claimed {{vars.lead_name}}",
    claimedNotifyTemplate: "{{agent.name}} claimed it"
  };
  it("passes templates through UNRENDERED (agent is resolved by the worker)", () => {
    expect(planStep(base, { vars: { lead_name: "Pat" } })).toEqual({
      ok: true,
      action: {
        kind: "route_to_team",
        offerTemplate: "New lead {{vars.lead_name}}, reply 1/2",
        responseMinutes: 10,
        ownerFallbackTemplate: "No one claimed {{vars.lead_name}}",
        claimedNotifyTemplate: "{{agent.name}} claimed it",
        attachScreenshot: false
      }
    });
  });
  it("carries attachScreenshot through (defaults false)", () => {
    const r = planStep({ ...base, attachScreenshot: true }, {});
    expect(r.ok && r.action.kind === "route_to_team" && r.action.attachScreenshot).toBe(true);
  });
  it("defaults responseMinutes to 10 and rounds/clamps a provided value", () => {
    const r1 = planStep({ ...base, responseMinutes: 3 }, {});
    expect(r1.ok && r1.action.kind === "route_to_team" && r1.action.responseMinutes).toBe(3);
    const r2 = planStep({ ...base, responseMinutes: 0 }, {});
    // min(1) clamp
    expect(r2.ok && r2.action.kind === "route_to_team" && r2.action.responseMinutes).toBe(1);
  });
  it("drops an empty claimedNotifyTemplate to undefined", () => {
    const r = planStep({ ...base, claimedNotifyTemplate: "   " }, {});
    expect(r.ok && r.action.kind === "route_to_team" && r.action.claimedNotifyTemplate).toBeUndefined();
  });
  it("omits claimedNotifyTemplate entirely (optional)", () => {
    const { claimedNotifyTemplate: _omit, ...noClaim } = base as Extract<
      FlowStep,
      { type: "route_to_team" }
    >;
    void _omit;
    const r = planStep(noClaim, {});
    expect(r.ok && r.action.kind === "route_to_team" && r.action.claimedNotifyTemplate).toBeUndefined();
  });
  it("fails when offerTemplate is blank", () => {
    expect(planStep({ ...base, offerTemplate: "   " }, {})).toEqual({
      ok: false,
      error: "route_to_team: offerTemplate is empty"
    });
  });
  it("fails when ownerFallbackTemplate is blank", () => {
    expect(planStep({ ...base, ownerFallbackTemplate: "" }, {})).toEqual({
      ok: false,
      error: "route_to_team: ownerFallbackTemplate is empty"
    });
  });
  it("carries agentName + offerWindow through, dropping a blank agentName", () => {
    const window = {
      timezone: "America/Phoenix",
      quietStart: "21:00",
      quietEnd: "08:30",
      graceMinutes: 10
    };
    const r = planStep({ ...base, agentName: " Dave ", offerWindow: window }, {});
    expect(r.ok && r.action.kind === "route_to_team" && r.action.agentName).toBe("Dave");
    expect(r.ok && r.action.kind === "route_to_team" && r.action.offerWindow).toEqual(window);
    const blank = planStep({ ...base, agentName: "   " }, {});
    expect(blank.ok && blank.action.kind === "route_to_team" && "agentName" in blank.action).toBe(
      false
    );
  });
  it("carries agentRef through when set, omits it otherwise", () => {
    const ref = { source: "employee", id: "33333333-3333-3333-3333-333333333333", label: "Dave" } as const;
    const r = planStep({ ...base, agentRef: ref }, {});
    expect(r.ok && r.action.kind === "route_to_team" && r.action.agentRef).toEqual(ref);
    const without = planStep({ ...base }, {});
    expect(without.ok && without.action.kind === "route_to_team" && "agentRef" in without.action).toBe(
      false
    );
  });
  it("carries the dynamic pin (agentNameVar) through when set, omits it otherwise", () => {
    const r = planStep({ ...base, agentNameVar: "assigned_agent" }, {});
    expect(r.ok && r.action.kind === "route_to_team" && r.action.agentNameVar).toBe(
      "assigned_agent"
    );
    const without = planStep({ ...base }, {});
    expect(
      without.ok && without.action.kind === "route_to_team" && "agentNameVar" in without.action
    ).toBe(false);
  });
  it("carries firstToClaim only as an explicit opt-out (undefined/true mean ON)", () => {
    const off = planStep({ ...base, firstToClaim: false }, {});
    expect(off.ok && off.action.kind === "route_to_team" && off.action.firstToClaim).toBe(false);
    const defaulted = planStep(base, {});
    expect(
      defaulted.ok && defaulted.action.kind === "route_to_team" && "firstToClaim" in defaulted.action
    ).toBe(false);
    const explicitOn = planStep({ ...base, firstToClaim: true }, {});
    expect(
      explicitOn.ok &&
        explicitOn.action.kind === "route_to_team" &&
        "firstToClaim" in explicitOn.action
    ).toBe(false);
  });

  it("carries preferContactOwner only when explicitly true (owner-first routing)", () => {
    const on = planStep({ ...base, preferContactOwner: true }, {});
    expect(
      on.ok && on.action.kind === "route_to_team" && on.action.preferContactOwner
    ).toBe(true);
    const defaulted = planStep(base, {});
    expect(
      defaulted.ok &&
        defaulted.action.kind === "route_to_team" &&
        "preferContactOwner" in defaulted.action
    ).toBe(false);
    const explicitOff = planStep({ ...base, preferContactOwner: false }, {});
    expect(
      explicitOff.ok &&
        explicitOff.action.kind === "route_to_team" &&
        "preferContactOwner" in explicitOff.action
    ).toBe(false);
  });

  it("carries the keep-for-owner rule through UNRENDERED, trimmed", () => {
    const r = planStep(
      {
        ...base,
        ownerDirectWhen: { var: "price_band", equals: "over_1m" },
        ownerDirectTemplate: "  Kept for you: {{vars.lead_name}} "
      },
      { vars: { lead_name: "Pat" } }
    );
    expect(r.ok && r.action.kind === "route_to_team" && r.action.ownerDirectWhen).toEqual({
      var: "price_band",
      equals: "over_1m"
    });
    expect(r.ok && r.action.kind === "route_to_team" && r.action.ownerDirectTemplate).toBe(
      "Kept for you: {{vars.lead_name}}"
    );
  });

  it("drops a half-configured keep-for-owner rule instead of half-applying it", () => {
    const onlyWhen = planStep(
      { ...base, ownerDirectWhen: { var: "price_band", equals: "over_1m" } },
      {}
    );
    expect(
      onlyWhen.ok && onlyWhen.action.kind === "route_to_team" && "ownerDirectWhen" in onlyWhen.action
    ).toBe(false);
    const blankTemplate = planStep(
      {
        ...base,
        ownerDirectWhen: { var: "price_band", equals: "over_1m" },
        ownerDirectTemplate: "   "
      },
      {}
    );
    expect(
      blankTemplate.ok &&
        blankTemplate.action.kind === "route_to_team" &&
        "ownerDirectTemplate" in blankTemplate.action
    ).toBe(false);
  });

  it("renders claimedNotifyEmail, normalizing case/whitespace", () => {
    const r = planStep({ ...base, claimedNotifyEmail: "  Team@AmyLaidlaw.com " }, {});
    expect(r.ok && r.action.kind === "route_to_team" && r.action.claimedNotifyEmail).toBe(
      "team@amylaidlaw.com"
    );
    const templated = planStep(
      { ...base, claimedNotifyEmail: "{{vars.notify_to}}" },
      { vars: { notify_to: "ops@example.com" } }
    );
    expect(
      templated.ok &&
        templated.action.kind === "route_to_team" &&
        templated.action.claimedNotifyEmail
    ).toBe("ops@example.com");
  });

  it("drops an undeliverable claimedNotifyEmail instead of failing (degrades to SMS-only)", () => {
    // A template resolving to nothing (extraction miss) and a non-address
    // both degrade to the SMS-only claim notice, never a step failure.
    const unresolved = planStep({ ...base, claimedNotifyEmail: "{{vars.notify_to}}" }, { vars: {} });
    expect(
      unresolved.ok &&
        unresolved.action.kind === "route_to_team" &&
        "claimedNotifyEmail" in unresolved.action
    ).toBe(false);
    const junk = planStep({ ...base, claimedNotifyEmail: "not-an-email" }, {});
    expect(
      junk.ok && junk.action.kind === "route_to_team" && "claimedNotifyEmail" in junk.action
    ).toBe(false);
    const omitted = planStep(base, {});
    expect(
      omitted.ok && omitted.action.kind === "route_to_team" && "claimedNotifyEmail" in omitted.action
    ).toBe(false);
  });

  it("never carries the removed claimTimeframeOption/lateClaimOption digits", () => {
    // Reply digits are universal ("1" claim, "2" pass); legacy fields on an
    // old stored step type are ignored by planStep, not forwarded.
    const r = planStep({ ...base, claimTimeframeOption: 3, lateClaimOption: 4 } as FlowStep, {});
    expect(r.ok && r.action.kind === "route_to_team" && "claimTimeframeOption" in r.action).toBe(
      false
    );
    expect(r.ok && r.action.kind === "route_to_team" && "lateClaimOption" in r.action).toBe(false);
  });
});

describe("planStep: browse_action", () => {
  const base: FlowStep = {
    id: "u",
    type: "browse_action",
    urlVar: "lead_url",
    actions: [
      { kind: "click_text", target: "Leave an update" },
      { kind: "click_text", target: "No interaction yet" },
      { kind: "fill_placeholder", target: "Add an update", valueTemplate: "AI: {{vars.actions_taken}}" }
    ]
  };
  it("keeps alternate click targets, and drops blanks", () => {
    const r = planStep(
      {
        ...base,
        actions: [
          {
            kind: "click_text",
            target: "Call me to claim referral",
            alternateTargets: [
              '[data-test="submit-claim-referral"]',
              "  ",
              "{{vars.claim_label}}",
              "{{vars.missing_label}}"
            ]
          }
        ]
      },
      {
        vars: {
          lead_url: "https://hmlt.co/x",
          claim_label: "Claim referral",
          missing_label: ""
        }
      }
    );
    expect(r.ok && r.action.kind === "browse_action" && r.action.actions).toEqual([
      {
        kind: "click_text",
        target: "Call me to claim referral",
        value: "",
        alternateTargets: ['[data-test="submit-claim-referral"]', "Claim referral"]
      }
    ]);
  });
  it("renders fill values and defaults click values to empty strings", () => {
    const r = planStep(base, { vars: { lead_url: "https://rfrl.to/x", actions_taken: "texted lead" } });
    expect(r).toEqual({
      ok: true,
      action: {
        kind: "browse_action",
        url: "https://rfrl.to/x",
        auth: undefined,
        actions: [
          { kind: "click_text", target: "Leave an update", value: "" },
          { kind: "click_text", target: "No interaction yet", value: "" },
          { kind: "fill_placeholder", target: "Add an update", value: "AI: texted lead" }
        ],
        screenshot: false
      }
    });
  });
  it("carries auth + screenshot through", () => {
    const r = planStep(
      { ...base, auth: { integrationLabel: "Referral Exchange" }, screenshot: true },
      { vars: { lead_url: "https://rfrl.to/x" } }
    );
    expect(r.ok && r.action.kind === "browse_action" && r.action.screenshot).toBe(true);
    expect(
      r.ok && r.action.kind === "browse_action" && r.action.auth?.integrationLabel
    ).toBe("Referral Exchange");
  });
  it("carries an action's optional flag through, and only when set", () => {
    const r = planStep(
      {
        ...base,
        actions: [
          { kind: "click_text", target: "Provide Update" },
          {
            kind: "select_option",
            target: 'select[id="How would you classify this customer?"]',
            valueTemplate: "Active/progressing",
            optional: true
          }
        ]
      },
      { vars: { lead_url: "https://rfrl.to/x" } }
    );
    expect(r.ok && r.action.kind === "browse_action" && r.action.actions).toEqual([
      { kind: "click_text", target: "Provide Update", value: "" },
      {
        kind: "select_option",
        target: 'select[id="How would you classify this customer?"]',
        value: "Active/progressing",
        optional: true
      }
    ]);
  });

  it("fails when the urlVar is missing", () => {
    expect(planStep(base, { vars: {} })).toEqual({
      ok: false,
      error: 'browse_action: urlVar "lead_url" is not set'
    });
  });
  it("plans a fixed url with no urlVar, even in a schedule-trigger scope", () => {
    const fixed: FlowStep = {
      id: "sweep_today",
      type: "browse_action",
      url: "https://agents.listwithclever.com/today",
      auth: { integrationLabel: "Clever" },
      forEachLink: "#hub-tabpanel ol > li button.text-left",
      actions: [{ kind: "click_text", target: "No change" }]
    };
    const scope: StepScope = { trigger: { url: null, windowText: "" }, vars: {} };
    const r = planStep(fixed, scope);
    expect(r.ok && r.action.kind === "browse_action" && r.action.url).toBe(
      "https://agents.listwithclever.com/today"
    );
    expect(r.ok && r.action.kind === "browse_action" && r.action.forEachLink).toBe(
      "#hub-tabpanel ol > li button.text-left"
    );
  });
  it("urlVar wins over url when set; url is the fallback when the var is empty", () => {
    const both: FlowStep = {
      id: "u",
      type: "browse_action",
      url: "https://example.com/today",
      urlVar: "lead_url",
      actions: [{ kind: "click_text", target: "No change" }]
    };
    const fromVar = planStep(both, { vars: { lead_url: "https://rfrl.to/x" } });
    expect(fromVar.ok && fromVar.action.kind === "browse_action" && fromVar.action.url).toBe(
      "https://rfrl.to/x"
    );
    const fallback = planStep(both, { vars: { lead_url: "" } });
    expect(fallback.ok && fallback.action.kind === "browse_action" && fallback.action.url).toBe(
      "https://example.com/today"
    );
  });
  it("renders templates in a fixed url from vars", () => {
    const fixed: FlowStep = {
      id: "u",
      type: "browse_action",
      url: "https://example.com/leads/{{vars.lead_id}}",
      actions: [{ kind: "click_text", target: "No change" }]
    };
    const r = planStep(fixed, { vars: { lead_id: "abc123" } });
    expect(r.ok && r.action.kind === "browse_action" && r.action.url).toBe(
      "https://example.com/leads/abc123"
    );
  });
  it("fails when no actions are configured", () => {
    expect(planStep({ ...base, actions: [] }, { vars: { lead_url: "https://rfrl.to/x" } })).toEqual({
      ok: false,
      error: "browse_action: no actions configured"
    });
  });
  it("renders a braced target and leaves literal targets byte-identical", () => {
    // `click_text "{{vars.lead_name}}"` is how a flow opens ONE lead's row on
    // a portal list whose rows carry no hrefs (HomeLight's dashboard), where
    // forEachLink cannot reach and a search fill races the re-render.
    const named: FlowStep = {
      id: "u",
      type: "browse_action",
      urlVar: "lead_url",
      actions: [
        { kind: "click_text", target: "Referrals" },
        { kind: "click_text", target: "{{vars.lead_name}}" }
      ]
    };
    const r = planStep(named, {
      vars: { lead_url: "https://agent.homelight.com/referrals", lead_name: " Thomas Larkin " }
    });
    expect(r.ok && r.action.kind === "browse_action" && r.action.actions).toEqual([
      { kind: "click_text", target: "Referrals", value: "" },
      // Rendered AND trimmed: a padded var must not defeat the text match.
      { kind: "click_text", target: "Thomas Larkin", value: "" }
    ]);
  });
  it("fails at plan time when a braced target renders empty", () => {
    // Passing "" to the sidecar would wait the full click timeout on nothing
    // and blame the page for a value the run never had.
    const named: FlowStep = {
      id: "u",
      type: "browse_action",
      urlVar: "lead_url",
      actions: [{ kind: "click_text", target: "{{vars.lead_name}}" }]
    };
    expect(
      planStep(named, { vars: { lead_url: "https://agent.homelight.com/referrals" } })
    ).toEqual({
      ok: false,
      error: 'browse_action: action target "{{vars.lead_name}}" rendered empty'
    });
  });
  it("fails at plan time when a blank name would match every list row", () => {
    const named: FlowStep = {
      id: "u",
      type: "browse_action",
      urlVar: "lead_url",
      actions: [
        {
          kind: "click_selector",
          target:
            '[data-test="referralsList-row"]:has([data-test="referralsList-rowClientName"]:has-text("{{vars.lead_first_name}}"))'
        }
      ]
    };
    expect(
      planStep(named, { vars: { lead_url: "https://agent.homelight.com/referrals", lead_first_name: " " } })
    ).toEqual({
      ok: false,
      error:
        'browse_action: action target "[data-test="referralsList-row"]:has([data-test="referralsList-rowClientName"]:has-text("{{vars.lead_first_name}}"))" rendered an empty :has-text(), which matches every row'
    });
    const namedOk = planStep(named, {
      vars: { lead_url: "https://agent.homelight.com/referrals", lead_first_name: "Brad" }
    });
    expect(namedOk.ok && namedOk.action.kind === "browse_action" && namedOk.action.actions[0].target).toContain(
      'has-text("Brad")'
    );
    const alternate: FlowStep = {
      id: "u",
      type: "browse_action",
      urlVar: "lead_url",
      actions: [
        {
          kind: "click_text",
          target: "Contact Details",
          alternateTargets: [':has-text("{{vars.lead_first_name}}")']
        }
      ]
    };
    expect(
      planStep(alternate, { vars: { lead_url: "https://agent.homelight.com/referrals" } })
    ).toEqual({
      ok: false,
      error:
        'browse_action: action target "Contact Details" rendered an empty :has-text(), which matches every row'
    });
  });
  it("passes a click_text_while_present action through unchanged", () => {
    const wizard: FlowStep = {
      id: "u",
      type: "browse_action",
      urlVar: "lead_url",
      actions: [{ kind: "click_text_while_present", target: "Next" }]
    };
    const r = planStep(wizard, { vars: { lead_url: "https://listwithclever.com/x" } });
    expect(r.ok && r.action.kind === "browse_action" && r.action.actions).toEqual([
      { kind: "click_text_while_present", target: "Next", value: "" }
    ]);
  });
  it("carries same-pass extraction fields through (1b)", () => {
    const withFields: FlowStep = {
      ...base,
      fields: [{ name: "lead_name" }, { name: "lead_phone" }]
    };
    const r = planStep(withFields, { vars: { lead_url: "https://listwithclever.com/x" } });
    expect(r.ok && r.action.kind === "browse_action" && r.action.fields).toEqual([
      { name: "lead_name" },
      { name: "lead_phone" }
    ]);
  });
  it("omits fields entirely when none are configured", () => {
    const r = planStep(base, { vars: { lead_url: "https://rfrl.to/x" } });
    expect(r.ok && r.action.kind === "browse_action" && "fields" in r.action).toBe(false);
  });
});

describe("planStep: send_sms replyToGroup", () => {
  const step: FlowStep = {
    id: "g",
    type: "send_sms",
    replyToGroup: true,
    body: "Hi {{vars.seller_first_name}}!"
  };
  it("replies to every participant except our own number, de-duped; skips junk entries", () => {
    const scope: StepScope = {
      vars: { seller_first_name: "Pat" },
      trigger: {
        to: "+16025550000",
        // Includes our own number (dropped), a dup (de-duped), a non-string
        // (skipped) and a whitespace-only entry (skipped after trim).
        participants: [
          "+16025550000",
          "+14805551111",
          "+14805552222",
          "+14805551111",
          12345,
          "   "
        ]
      }
    };
    expect(planStep(step, scope)).toEqual({
      ok: true,
      action: {
        kind: "send_sms",
        to: "+14805551111",
        recipients: ["+14805551111", "+14805552222"],
        body: "Hi Pat!"
      }
    });
  });
  it("ignores the templated `to` when replyToGroup is set", () => {
    const withTo: FlowStep = { ...step, to: "+19999999999" };
    const r = planStep(withTo, {
      trigger: { to: "+16025550000", participants: ["+16025550000", "+14805551111"] }
    });
    expect(r.ok && r.action.kind === "send_sms" && r.action.recipients).toEqual(["+14805551111"]);
  });
  it("fails when the thread has no other participants", () => {
    expect(
      planStep(step, { trigger: { to: "+16025550000", participants: ["+16025550000"] } })
    ).toEqual({
      ok: false,
      error: "send_sms: replyToGroup but the trigger has no other group participants"
    });
    expect(planStep(step, { trigger: { to: "+16025550000" } }).ok).toBe(false);
  });
  it("still carries quiet hours into a group reply", () => {
    const withQuiet: FlowStep = {
      ...step,
      quietHours: { timezone: "America/Phoenix", noSendAfter: "22:00", resumeAt: "08:30" }
    };
    const r = planStep(withQuiet, {
      trigger: { to: "+16025550000", participants: ["+16025550000", "+14805551111"] }
    });
    expect(r.ok && r.action.kind === "send_sms" && r.action.quiet).toEqual({
      timezone: "America/Phoenix",
      noSendAfter: "22:00",
      resumeAt: "08:30",
      emailTo: "",
      emailSubject: "Following up on your inquiry"
    });
  });
});

describe("planStep: http_call", () => {
  it("defaults method to GET and templates path/body", () => {
    const step: FlowStep = {
      id: "h",
      type: "http_call",
      label: "crm"
    };
    expect(planStep(step, {})).toEqual({
      ok: true,
      action: { kind: "http_call", label: "crm", method: "GET", path: "", body: "", saveAs: undefined }
    });
  });
  it("honors method/path/body/saveAs", () => {
    const step: FlowStep = {
      id: "h",
      type: "http_call",
      label: "crm",
      method: "post",
      path: "/leads/{{vars.seller_phone}}",
      bodyTemplate: '{"phone":"{{vars.seller_phone}}"}',
      saveAs: "crm_resp"
    };
    expect(planStep(step, { vars: { seller_phone: "+16026866672" } })).toEqual({
      ok: true,
      action: {
        kind: "http_call",
        label: "crm",
        method: "POST",
        path: "/leads/+16026866672",
        body: '{"phone":"+16026866672"}',
        saveAs: "crm_resp"
      }
    });
  });
});

describe("planStep: browse_action rememberUrlKeyedByVar", () => {
  const base: FlowStep = {
    id: "acc",
    type: "browse_action",
    urlVar: "lead_url",
    actions: [{ kind: "click_text", target: "Accept" }],
    rememberUrlKeyedByVar: "lead_phone"
  };
  it("passes the remember-key VAR NAME through (resolved post-extraction by the worker)", () => {
    // Even when the var isn't in scope yet (it's extracted in the same pass),
    // the planner forwards the name so the worker can resolve it afterward.
    const r = planStep(base, { vars: { lead_url: "https://x" } });
    expect(r.ok && r.action.kind === "browse_action" && r.action.rememberKeyVar).toBe("lead_phone");
  });
  it("omits rememberKeyVar when not configured", () => {
    const noRemember: FlowStep = { ...base, rememberUrlKeyedByVar: undefined };
    const r = planStep(noRemember, { vars: { lead_url: "https://x" } });
    expect(r.ok && r.action.kind === "browse_action" && "rememberKeyVar" in r.action).toBe(false);
  });
  it("passes forEachLink through to the action", () => {
    const loop: FlowStep = {
      id: "loop",
      type: "browse_action",
      urlVar: "lead_url",
      forEachLink: "a.needs-action",
      actions: [{ kind: "click_text", target: "Provide Update" }]
    };
    const r = planStep(loop, { vars: { lead_url: "https://x" } });
    expect(r.ok && r.action.kind === "browse_action" && r.action.forEachLink).toBe("a.needs-action");
  });
  it("resolves forEachLinkMatchVar into a deduped, trimmed forEachMatch list", () => {
    const loop: FlowStep = {
      id: "loop",
      type: "browse_action",
      urlVar: "lead_url",
      forEachLink: "a.needs-action",
      forEachLinkMatchVar: "lead_names",
      actions: [{ kind: "click_text", target: "Provide Update" }]
    };
    const r = planStep(loop, {
      vars: { lead_url: "https://x", lead_names: "Jane Doe, John Smith\nJane Doe; Bo" }
    });
    expect(r.ok && r.action.kind === "browse_action" && r.action.forEachMatch).toEqual([
      "Jane Doe",
      "John Smith",
      "Bo"
    ]);
  });
  it("attaches an EMPTY forEachMatch when the match var resolves to no names (filter nothing, not all)", () => {
    const loop: FlowStep = {
      id: "loop",
      type: "browse_action",
      urlVar: "lead_url",
      forEachLink: "a.needs-action",
      forEachLinkMatchVar: "lead_names",
      actions: [{ kind: "click_text", target: "Provide Update" }]
    };
    const r = planStep(loop, { vars: { lead_url: "https://x", lead_names: "  , ; \n " } });
    expect(r.ok && r.action.kind === "browse_action" && r.action.forEachMatch).toEqual([]);
  });
  it("attaches an EMPTY forEachMatch when the match var is not a string in scope", () => {
    const loop: FlowStep = {
      id: "loop",
      type: "browse_action",
      urlVar: "lead_url",
      forEachLink: "a.needs-action",
      forEachLinkMatchVar: "lead_names",
      actions: [{ kind: "click_text", target: "Provide Update" }]
    };
    const r = planStep(loop, { vars: { lead_url: "https://x" } });
    expect(r.ok && r.action.kind === "browse_action" && r.action.forEachMatch).toEqual([]);
  });
  it("omits forEachMatch when forEachLinkMatchVar is unset", () => {
    const loop: FlowStep = {
      id: "loop",
      type: "browse_action",
      urlVar: "lead_url",
      forEachLink: "a.needs-action",
      actions: [{ kind: "click_text", target: "Provide Update" }]
    };
    const r = planStep(loop, { vars: { lead_url: "https://x", lead_names: "Jane" } });
    expect(r.ok && r.action.kind === "browse_action" && "forEachMatch" in r.action).toBe(false);
  });
  it("resolves forEachLinkMatchText into a deduped, trimmed forEachMatchText list", () => {
    const loop: FlowStep = {
      id: "loop",
      type: "browse_action",
      urlVar: "lead_url",
      forEachLink: "li button.text-left",
      forEachLinkMatchText: [" awaiting update ", "Awaiting Update", "update due"],
      actions: [{ kind: "click_text", target: "No change" }]
    };
    const r = planStep(loop, { vars: { lead_url: "https://x" } });
    expect(r.ok && r.action.kind === "browse_action" && r.action.forEachMatchText).toEqual([
      "awaiting update",
      "update due"
    ]);
  });
  it("omits forEachMatchText when unset or when the step does not loop", () => {
    const loop: FlowStep = {
      id: "loop",
      type: "browse_action",
      urlVar: "lead_url",
      forEachLink: "li button.text-left",
      actions: [{ kind: "click_text", target: "No change" }]
    };
    const r = planStep(loop, { vars: { lead_url: "https://x" } });
    expect(r.ok && r.action.kind === "browse_action" && "forEachMatchText" in r.action).toBe(
      false
    );
    const stale = {
      ...loop,
      forEachLink: undefined,
      forEachLinkMatchText: ["awaiting update"]
    } as FlowStep;
    const r2 = planStep(stale, { vars: { lead_url: "https://x" } });
    expect(r2.ok && r2.action.kind === "browse_action" && "forEachMatchText" in r2.action).toBe(
      false
    );
  });
  it("forwards forEachSetupActions with templates rendered", () => {
    const loop = {
      id: "loop",
      type: "browse_action",
      urlVar: "lead_url",
      forEachLink: ".todo-row",
      forEachSetupActions: [
        { kind: "click_text", target: "This week" },
        { kind: "click_text", target: "{{vars.tab_label}}" }
      ],
      actions: [{ kind: "click_text", target: "We Spoke" }]
    } as FlowStep;
    const r = planStep(loop, { vars: { lead_url: "https://x", tab_label: "This week" } });
    expect(r.ok && r.action.kind === "browse_action" && r.action.forEachSetupActions).toEqual([
      { kind: "click_text", target: "This week", value: "" },
      { kind: "click_text", target: "This week", value: "" }
    ]);
  });
  it("fails when a forEachSetupActions target renders empty", () => {
    const loop = {
      id: "loop",
      type: "browse_action",
      urlVar: "lead_url",
      forEachLink: ".todo-row",
      forEachSetupActions: [{ kind: "click_text", target: "{{vars.missing_tab}}" }],
      actions: [{ kind: "click_text", target: "We Spoke" }]
    } as FlowStep;
    const r = planStep(loop, { vars: { lead_url: "https://x" } });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain("setup action");
  });
  it("omits forEachSetupActions when unset", () => {
    const loop: FlowStep = {
      id: "loop",
      type: "browse_action",
      urlVar: "lead_url",
      forEachLink: "a.needs-action",
      actions: [{ kind: "click_text", target: "Provide Update" }]
    };
    const r = planStep(loop, { vars: { lead_url: "https://x" } });
    expect(r.ok && r.action.kind === "browse_action" && "forEachSetupActions" in r.action).toBe(false);
  });
  it("renders click_role / select_option values", () => {
    const step: FlowStep = {
      id: "a",
      type: "browse_action",
      urlVar: "lead_url",
      actions: [
        { kind: "click_role", target: "option", valueTemplate: "Choose {{vars.day}}" },
        { kind: "select_option", target: "#status", valueTemplate: "We Spoke" }
      ]
    };
    const r = planStep(step, { vars: { lead_url: "https://x", day: "Thursday" } });
    expect(r.ok && r.action.kind === "browse_action" && r.action.actions).toEqual([
      { kind: "click_role", target: "option", value: "Choose Thursday" },
      { kind: "select_option", target: "#status", value: "We Spoke" }
    ]);
  });
});

describe("planStep: browse_action skipWhenText", () => {
  const base: FlowStep = {
    id: "acc",
    type: "browse_action",
    urlVar: "lead_url",
    actions: [{ kind: "click_text", target: "Accept" }]
  };
  it("carries a trimmed skipWhenText marker through to the action", () => {
    const step: FlowStep = { ...base, skipWhenText: "  already been claimed  " };
    const r = planStep(step, { vars: { lead_url: "https://x" } });
    expect(r.ok && r.action.kind === "browse_action" && r.action.skipWhenText).toEqual([
      "already been claimed",
      ...CLEVER_TAKEN_MARKERS
    ]);
  });
  it("carries a skipWhenText array through to the action, trimmed, shape kept", () => {
    const step: FlowStep = {
      ...base,
      skipWhenText: ["  already been claimed  ", "no longer available"]
    };
    const r = planStep(step, { vars: { lead_url: "https://x" } });
    expect(r.ok && r.action.kind === "browse_action" && r.action.skipWhenText).toEqual([
      "already been claimed",
      "no longer available",
      ...CLEVER_TAKEN_MARKERS
    ]);
  });
  it("omits skipWhenText when unset", () => {
    const r = planStep(base, { vars: { lead_url: "https://x" } });
    expect(r.ok && r.action.kind === "browse_action" && "skipWhenText" in r.action).toBe(false);
  });
  it("omits skipWhenText when blank after trim", () => {
    const step: FlowStep = { ...base, skipWhenText: "   " };
    const r = planStep(step, { vars: { lead_url: "https://x" } });
    expect(r.ok && r.action.kind === "browse_action" && "skipWhenText" in r.action).toBe(false);
  });
});

describe("planStep: browse_action continueWhenText", () => {
  const base: FlowStep = {
    id: "acc",
    type: "browse_action",
    urlVar: "lead_url",
    actions: [{ kind: "click_text", target: "Accept" }]
  };
  it("carries a trimmed continueWhenText marker through to the action", () => {
    const step: FlowStep = { ...base, continueWhenText: "  you just accepted your  " };
    const r = planStep(step, { vars: { lead_url: "https://x" } });
    expect(r.ok && r.action.kind === "browse_action" && r.action.continueWhenText).toBe(
      "you just accepted your"
    );
  });
  it("omits continueWhenText when unset", () => {
    const r = planStep(base, { vars: { lead_url: "https://x" } });
    expect(r.ok && r.action.kind === "browse_action" && "continueWhenText" in r.action).toBe(false);
  });
  it("omits continueWhenText when blank after trim", () => {
    const step: FlowStep = { ...base, continueWhenText: "   " };
    const r = planStep(step, { vars: { lead_url: "https://x" } });
    expect(r.ok && r.action.kind === "browse_action" && "continueWhenText" in r.action).toBe(false);
  });
  it("carries both markers when both are set", () => {
    const step: FlowStep = {
      ...base,
      skipWhenText: "already been claimed",
      continueWhenText: "you just accepted your"
    };
    const r = planStep(step, { vars: { lead_url: "https://x" } });
    expect(r.ok && r.action.kind === "browse_action" && r.action.skipWhenText).toEqual([
      "already been claimed",
      ...CLEVER_TAKEN_MARKERS
    ]);
    expect(r.ok && r.action.kind === "browse_action" && r.action.continueWhenText).toBe(
      "you just accepted your"
    );
  });
});

describe("planStep: browse_action continueWhenMissingControl", () => {
  const base: FlowStep = {
    id: "again",
    type: "browse_action",
    urlVar: "lead_url",
    actions: [{ kind: "click_text", target: "Call me again" }]
  };
  it("forwards the flag and save-as var", () => {
    const step: FlowStep = {
      ...base,
      continueWhenMissingControl: true,
      missingControlSaveAs: "claim_again_click"
    };
    const r = planStep(step, { vars: { lead_url: "https://x" } });
    expect(
      r.ok && r.action.kind === "browse_action" && r.action.continueWhenMissingControl
    ).toBe(true);
    expect(
      r.ok && r.action.kind === "browse_action" && r.action.missingControlSaveAs
    ).toBe("claim_again_click");
  });
  it("omits both when unset", () => {
    const r = planStep(base, { vars: { lead_url: "https://x" } });
    expect(
      r.ok && r.action.kind === "browse_action" && "continueWhenMissingControl" in r.action
    ).toBe(false);
    expect(
      r.ok && r.action.kind === "browse_action" && "missingControlSaveAs" in r.action
    ).toBe(false);
  });
  it("omits a false flag so the worker does not treat it as opted in", () => {
    const step: FlowStep = { ...base, continueWhenMissingControl: false };
    const r = planStep(step, { vars: { lead_url: "https://x" } });
    expect(
      r.ok && r.action.kind === "browse_action" && "continueWhenMissingControl" in r.action
    ).toBe(false);
  });
});

describe("planStep: recall_url", () => {
  it("gathers normalized, deduped keys from participants and keyVars", () => {
    const step: FlowStep = {
      id: "r",
      type: "recall_url",
      keyFromTrigger: "participants",
      keyVars: ["seller_phone"],
      saveAs: "connection_url"
    };
    const r = planStep(step, {
      trigger: { participants: ["+16025550100", "(602) 555-0100", "602-555-0200"] },
      vars: { seller_phone: "6025550300" }
    });
    expect(r).toEqual({
      ok: true,
      action: {
        kind: "recall_url",
        keys: ["+16025550100", "+16025550200", "+16025550300"],
        saveAs: "connection_url"
      }
    });
  });
  it("returns empty keys when nothing resolves", () => {
    const step: FlowStep = { id: "r", type: "recall_url", keyVars: ["x"], saveAs: "u" };
    const r = planStep(step, { vars: { x: "nope" } });
    expect(r).toEqual({ ok: true, action: { kind: "recall_url", keys: [], saveAs: "u" } });
  });
  it("ignores non-string and duplicate participants, with no keyVars", () => {
    const step: FlowStep = {
      id: "r",
      type: "recall_url",
      keyFromTrigger: "participants",
      saveAs: "u"
    };
    const r = planStep(step, {
      trigger: { participants: ["+16025550100", 12345, "(602) 555-0100"] }
    });
    expect(r).toEqual({
      ok: true,
      action: { kind: "recall_url", keys: ["+16025550100"], saveAs: "u" }
    });
  });
  it("yields no keys when participants is not an array", () => {
    const step: FlowStep = {
      id: "r",
      type: "recall_url",
      keyFromTrigger: "participants",
      saveAs: "u"
    };
    expect(planStep(step, { trigger: {} })).toEqual({
      ok: true,
      action: { kind: "recall_url", keys: [], saveAs: "u" }
    });
  });
});

describe("planStep: upsert_customer", () => {
  const base: FlowStep = {
    id: "save",
    type: "upsert_customer",
    phoneVar: "lead_phone",
    nameVar: "lead_name",
    emailVar: "lead_email"
  };
  it("passes an already-E.164 phone through and reads name/email vars", () => {
    const r = planStep(base, {
      vars: { lead_phone: "+14804929641", lead_name: "Manny Rosales", lead_email: "m@example.com" }
    });
    expect(r).toEqual({
      ok: true,
      action: {
        kind: "upsert_customer",
        e164: "+14804929641",
        name: "Manny Rosales",
        email: "m@example.com"
      }
    });
  });
  it("normalizes a loose North-American number and trims the name/email", () => {
    const r = planStep(base, {
      vars: { lead_phone: "(480) 492-9641", lead_name: "  Manny  ", lead_email: "  M@Example.com " }
    });
    expect(r).toEqual({
      ok: true,
      action: { kind: "upsert_customer", e164: "+14804929641", name: "Manny", email: "M@Example.com" }
    });
  });
  it("yields empty name/email when those vars are absent or non-string", () => {
    const noNames: FlowStep = { id: "save", type: "upsert_customer", phoneVar: "lead_phone" };
    expect(planStep(noNames, { vars: { lead_phone: "+14804929641" } })).toEqual({
      ok: true,
      action: { kind: "upsert_customer", e164: "+14804929641", name: "", email: "" }
    });
    const r = planStep(base, { vars: { lead_phone: "+14804929641", lead_name: 42, lead_email: null } });
    expect(r).toEqual({
      ok: true,
      action: { kind: "upsert_customer", e164: "+14804929641", name: "", email: "" }
    });
  });
  it("DROPS a greeting placeholder name (never files a contact called 'there')", () => {
    // Several library templates tell the extractor "'there' if unknown" and
    // then feed lead_name straight into this step, so the placeholder would be
    // written as a real person's name. Same doctrine as the language var
    // below: an untrustworthy value leaves the stored field alone.
    for (const placeholder of ["there", "  There ", "none", "unknown", "N/A", "the lead"]) {
      const r = planStep(base, {
        vars: { lead_phone: "+14804929641", lead_name: placeholder, lead_email: "m@example.com" }
      });
      expect(r, placeholder).toEqual({
        ok: true,
        action: {
          kind: "upsert_customer",
          e164: "+14804929641",
          name: "",
          email: "m@example.com"
        }
      });
    }
    // A real name containing a placeholder word is untouched.
    const real = planStep(base, {
      vars: { lead_phone: "+14804929641", lead_name: "Theresa", lead_email: "" }
    });
    expect(real).toEqual({
      ok: true,
      action: { kind: "upsert_customer", e164: "+14804929641", name: "Theresa", email: "" }
    });
  });
  it("carries a supported language and DROPS anything else (never junk on the contact)", () => {
    const withLang: FlowStep = { ...base, languageVar: "lead_language" } as FlowStep;
    const es = planStep(withLang, {
      vars: { lead_phone: "+14804929641", lead_language: " ES " }
    });
    expect(es.ok && es.action.kind === "upsert_customer" && es.action.language).toBe("es");
    // "none" is what the extraction answers when it does not know, and any
    // other value is equally untrustworthy: both leave the stored language be.
    for (const value of ["none", "spanish", "", 42, null]) {
      const r = planStep(withLang, {
        vars: { lead_phone: "+14804929641", lead_language: value }
      });
      expect(r.ok && r.action.kind === "upsert_customer" && "language" in r.action).toBe(false);
    }
    // No languageVar at all: unchanged shape.
    const none = planStep(base, { vars: { lead_phone: "+14804929641" } });
    expect(none.ok && none.action.kind === "upsert_customer" && "language" in none.action).toBe(
      false
    );
  });
  it("SKIPS (never fails) when the phone var is missing, filing is bookkeeping", () => {
    // A "none"/empty/scrubbed phone slips past a notEquals-"none" when-guard
    // as the empty string; the send steps skip gracefully for that value, so
    // the filing step must too (Bugbot on the Kav calendar-filing PR).
    const r = planStep(base, { vars: {} });
    expect(r).toEqual({
      ok: true,
      action: {
        kind: "upsert_customer",
        e164: "",
        name: "",
        email: "",
        skipReason: "no_contact_phone"
      }
    });
  });
  it("SKIPS when the phone var is not a usable number", () => {
    const r = planStep(base, { vars: { lead_phone: "call me", lead_name: "X" } });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.action).toMatchObject({
        kind: "upsert_customer",
        skipReason: "no_contact_phone"
      });
    }
  });
  it("files an email-only lead keyed by their address instead of skipping", () => {
    // The ReferralExchange / Realtor.com shape. Before this, a lead with an
    // address and no number got NO contact row at all: invisible in Contacts,
    // untaggable, unownable, unreachable by any tag-triggered cadence.
    const r = planStep(base, {
      vars: { lead_phone: "none", lead_name: "Valerie Marino", lead_email: "redacted20@example.com" }
    });
    expect(r).toEqual({
      ok: true,
      action: {
        kind: "upsert_customer",
        e164: "email:redacted20@example.com",
        name: "Valerie Marino",
        email: "redacted20@example.com",
        // Carried only on the email-keyed path: the duplicate-lead guard has no
        // lead_phone to match on, so it matches this var instead.
        emailVar: "lead_email"
      }
    });
  });

  it("prefers a real phone over the email, and carries no emailVar then", () => {
    const r = planStep(base, {
      vars: { lead_phone: "+14804929641", lead_email: "redacted20@example.com" }
    });
    expect(r).toEqual({
      ok: true,
      action: {
        kind: "upsert_customer",
        e164: "+14804929641",
        name: "",
        email: "redacted20@example.com"
      }
    });
  });

  it("still skips when the phone is unusable and the email is junk", () => {
    const r = planStep(base, { vars: { lead_phone: "call me", lead_email: "none" } });
    expect(r.ok && r.action.kind === "upsert_customer" && r.action.skipReason).toBe(
      "no_contact_phone"
    );
  });

  it("refuses an address carrying a PostgREST filter metacharacter", () => {
    // The address is interpolated into an `.or()` filter by the duplicate-lead
    // guard, so a comma or paren would change which rows match.
    for (const junk of [
      "a,b@example.com",
      "a(b@example.com",
      'a"b@example.com',
      // `*` is PostgREST's ilike wildcard alias and survives no escaping.
      "a*b@example.com"
    ]) {
      const r = planStep(base, { vars: { lead_phone: "none", lead_email: junk } });
      expect(r.ok && r.action.kind === "upsert_customer" && r.action.skipReason, junk).toBe(
        "no_contact_phone"
      );
    }
  });

  it("SKIPS an impossible +1 number instead of filing it as customer_e164", () => {
    // The KYP Aug 1 2026 lead: this exact value was written to the contact
    // row and every later dial of that contact would have failed at Telnyx.
    const r = planStep(base, { vars: { lead_phone: "+16133439985030", lead_name: "X" } });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.action).toMatchObject({
        kind: "upsert_customer",
        skipReason: "no_contact_phone"
      });
    }
  });
});

describe("planStep: generate_image", () => {
  it("renders the prompt template and plans the generation", () => {
    const plan = planStep(
      {
        id: "g1",
        type: "generate_image",
        promptTemplate: "A flyer for {{vars.listing_address}}",
        saveAs: "flyer_url"
      } as FlowStep,
      { vars: { listing_address: "12 Oak St" } }
    );
    expect(plan).toEqual({
      ok: true,
      action: { kind: "generate_image", prompt: "A flyer for 12 Oak St", saveAs: "flyer_url" }
    });
  });

  it("fails when the prompt renders empty", () => {
    const plan = planStep(
      { id: "g1", type: "generate_image", promptTemplate: "{{vars.missing}}", saveAs: "img" } as FlowStep,
      { vars: {} }
    );
    expect(plan).toEqual({
      ok: false,
      error: "generate_image: prompt is empty after templating"
    });
  });

  it("carries a rendered inputImageTemplate as the edit source", () => {
    const plan = planStep(
      {
        id: "g2",
        type: "generate_image",
        promptTemplate: "Age this face 20 years",
        inputImageTemplate: "{{trigger.image}}",
        saveAs: "aged"
      } as FlowStep,
      { vars: {}, trigger: { image: "https://media.telnyx.com/photo.jpg" } }
    );
    expect(plan).toEqual({
      ok: true,
      action: {
        kind: "generate_image",
        prompt: "Age this face 20 years",
        inputImage: "https://media.telnyx.com/photo.jpg",
        saveAs: "aged"
      }
    });
  });

  it("generates from scratch when the input template renders empty (no photo attached)", () => {
    const plan = planStep(
      {
        id: "g3",
        type: "generate_image",
        promptTemplate: "a flyer",
        inputImageTemplate: "{{trigger.image}}",
        saveAs: "img"
      } as FlowStep,
      { vars: {}, trigger: { image: "" } }
    );
    expect(plan.ok && plan.action.kind === "generate_image" && plan.action.inputImage).toBeUndefined();
  });
});

describe("planStep: send_sms mediaUrlVar (MMS attach)", () => {
  it("attaches the resolved image URL on a plain 1:1 send", () => {
    const plan = planStep(
      {
        id: "s1",
        type: "send_sms",
        to: "+16025550121",
        body: "See the flyer!",
        mediaUrlVar: "flyer_url"
      } as FlowStep,
      { vars: { flyer_url: " https://signed.example/p.png " } }
    );
    expect(plan).toEqual({
      ok: true,
      action: {
        kind: "send_sms",
        to: "+16025550121",
        body: "See the flyer!",
        mediaUrl: "https://signed.example/p.png"
      }
    });
  });

  it("degrades to a plain text send when the var is empty, non-URL prose, or not a string", () => {
    for (const vars of [
      {},
      { flyer_url: "" },
      { flyer_url: "the image could not be generated" },
      { flyer_url: 42 as unknown as string }
    ]) {
      const plan = planStep(
        {
          id: "s1",
          type: "send_sms",
          to: "+16025550121",
          body: "hi",
          mediaUrlVar: "flyer_url"
        } as FlowStep,
        { vars }
      );
      expect(plan.ok && plan.action.kind === "send_sms" && plan.action.mediaUrl).toBeUndefined();
    }
  });

  it("carries the media URL through the toAgentName / toRef / replyToGroup paths", () => {
    const scope: StepScope = {
      vars: { flyer_url: "https://signed.example/p.png" },
      trigger: { to: "+15550000000", participants: ["+15550000000", "+16025550121"] }
    };
    const agent = planStep(
      {
        id: "a",
        type: "send_sms",
        toAgentName: "Dave",
        body: "flyer for {{agent.name}}",
        mediaUrlVar: "flyer_url"
      } as FlowStep,
      scope
    );
    expect(agent.ok && agent.action.kind === "send_sms" && agent.action.mediaUrl).toBe(
      "https://signed.example/p.png"
    );
    const ref = planStep(
      {
        id: "r",
        type: "send_sms",
        toRef: { source: "contact", id: "33333333-3333-4333-8333-333333333333" },
        body: "flyer",
        mediaUrlVar: "flyer_url"
      } as FlowStep,
      scope
    );
    expect(ref.ok && ref.action.kind === "send_sms" && ref.action.mediaUrl).toBe(
      "https://signed.example/p.png"
    );
    const group = planStep(
      {
        id: "g",
        type: "send_sms",
        replyToGroup: true,
        body: "flyer",
        mediaUrlVar: "flyer_url"
      } as FlowStep,
      scope
    );
    expect(group.ok && group.action.kind === "send_sms" && group.action.mediaUrl).toBe(
      "https://signed.example/p.png"
    );
  });
});

describe("planStep: reply_to_comment", () => {
  const base = {
    id: "r",
    type: "reply_to_comment",
    replyMode: "public",
    body: "Thanks {{trigger.username}}!"
  };

  /** The scope an instagram_comment webhook run actually carries. */
  const commentScope: StepScope = {
    vars: {},
    trigger: {
      channel: "webhook",
      from: "instagram_comment",
      comment_id: "c-1",
      username: "buyer",
      event_id: "c-1",
      instagram_account_id: "ig-1"
    }
  };

  /** The scope a facebook_comment webhook run actually carries. */
  const fbCommentScope: StepScope = {
    vars: {},
    trigger: {
      channel: "webhook",
      from: "facebook_comment",
      comment_id: "fb-c-1",
      username: "buyer",
      event_id: "fb-c-1",
      page_id: "p1"
    }
  };

  it("defaults to the comment that triggered the run, and renders the body", () => {
    expect(planStep(base as FlowStep, commentScope)).toEqual({
      ok: true,
      action: {
        kind: "reply_to_comment",
        replyMode: "public",
        platform: "instagram",
        commentId: "c-1",
        instagramAccountId: "ig-1",
        body: "Thanks buyer!"
      }
    });
  });

  it("carries the triggering Facebook Page so the reply goes out from it", () => {
    expect(planStep(base as FlowStep, fbCommentScope)).toEqual({
      ok: true,
      action: {
        kind: "reply_to_comment",
        replyMode: "public",
        platform: "facebook",
        commentId: "fb-c-1",
        pageId: "p1",
        body: "Thanks buyer!"
      }
    });
  });

  it("omits the Page when the trigger carries no Page or account id", () => {
    const plan = planStep(base as FlowStep, {
      vars: {},
      trigger: { channel: "webhook", from: "instagram_comment", comment_id: "c-1", event_id: "c-1" }
    });
    const action = (plan as { action: Record<string, unknown> }).action;
    expect(action).not.toHaveProperty("pageId");
    expect(action).not.toHaveProperty("instagramAccountId");
  });

  it("does NOT carry the trigger Page for an explicitly named comment", () => {
    // A named comment may live on another Page; routing it by the trigger's
    // Page would post from the wrong one, so the worker falls back to the
    // legacy first-connection lookup for that path.
    const plan = planStep(
      { ...base, commentId: "{{vars.found_comment}}" } as FlowStep,
      { vars: { found_comment: "c-other" }, trigger: fbCommentScope.trigger }
    );
    const action = (plan as { action: Record<string, unknown> }).action;
    expect(action.commentId).toBe("c-other");
    expect(action).not.toHaveProperty("pageId");
    expect(action).not.toHaveProperty("instagramAccountId");
  });

  it("carries the private mode through", () => {
    const plan = planStep({ ...base, replyMode: "private" } as FlowStep, commentScope);
    expect((plan as { action: { replyMode: string } }).action.replyMode).toBe("private");
  });

  it("falls back to event_id for a run enqueued before comment_id existed", () => {
    // Runs parked across the deploy that added named trigger keys still only
    // have event_id, which for a comment event IS the comment id.
    const legacy: StepScope = {
      vars: {},
      trigger: { channel: "webhook", from: "instagram_comment", event_id: "c-legacy" }
    };
    const plan = planStep(base as FlowStep, legacy);
    expect((plan as { action: { commentId: string } }).action.commentId).toBe("c-legacy");
  });

  it("keeps the Facebook surface even when it has nothing to answer", () => {
    // The skip note names the network, so the owner reads "the Facebook
    // public reply" rather than a generic one.
    const plan = planStep(base as FlowStep, {
      vars: {},
      trigger: { channel: "webhook", from: "facebook_comment" }
    });
    expect((plan as { action: { platform: string; skipReason?: string } }).action).toMatchObject({
      platform: "facebook",
      skipReason: "no_comment_id"
    });
  });

  it("answers a different comment when one is named explicitly", () => {
    const plan = planStep(
      { ...base, commentId: "{{vars.found_comment}}" } as FlowStep,
      { vars: { found_comment: "c-other" }, trigger: commentScope.trigger }
    );
    expect((plan as { action: { commentId: string } }).action.commentId).toBe("c-other");
  });

  it("skips (never fails) when there is no comment to answer", () => {
    // A flow with several triggers can reach this step off a non-comment
    // event; that must not sink the whole run.
    expect(planStep(base as FlowStep, { vars: {}, trigger: { channel: "email" } })).toEqual({
      ok: true,
      action: {
        kind: "reply_to_comment",
        replyMode: "public",
        platform: "instagram",
        commentId: "",
        // collapseEmpty tidies the gap the missing var left.
        body: "Thanks!",
        skipReason: "no_comment_id"
      }
    });
  });

  it("does NOT fall back to the trigger when an explicit comment renders empty", () => {
    // Asking for a specific comment and getting nothing must not silently
    // redirect the reply onto the triggering comment instead.
    const plan = planStep(
      { ...base, commentId: "{{vars.missing}}" } as FlowStep,
      { vars: {}, trigger: commentScope.trigger }
    );
    expect((plan as { action: { skipReason?: string } }).action.skipReason).toBe("no_comment_id");
  });

  it("fails when the reply text templates to nothing", () => {
    // An empty public comment is not a thing Instagram accepts, and posting
    // a blank reply on a tenant's post would be worse than not replying.
    expect(
      planStep({ ...base, body: "{{vars.nothing}}" } as FlowStep, commentScope)
    ).toEqual({ ok: false, error: "reply_to_comment: body is empty after templating" });
  });
});

describe("reply_to_comment: a missing app permission reads as OUR gap", () => {
  it("never tells the owner to reconnect or implies they did something wrong", async () => {
    // The Facebook public-reply permission is not granted to our app yet.
    // The note must not send the owner to reconnect a healthy connection, and
    // must not show them a raw Graph error for something they cannot fix.
    const fs = await import("node:fs/promises");
    const src = await fs.readFile("supabase/functions/ai-flow-worker/index.ts", "utf8");
    const start = src.indexOf("async function replyToCommentStep(");
    const body = src.slice(start, src.indexOf("\nasync function ", start + 10));
    const branch = body.slice(
      body.indexOf('reason === "permission_not_granted"'),
      body.indexOf('reason === "refused"')
    );
    expect(branch).toContain("isn't approved by");
    expect(branch).toContain("Nothing is wrong with your connection");
    expect(branch).not.toMatch(/reconnect/i);
    // It is a SKIP, not a failure: retrying cannot grant a permission.
    expect(branch).toContain("skipped: true");
  });
});

describe("reply_to_comment: owner-facing copy names the right network", () => {
  it("has no hardcoded network name left in the worker's step messages", async () => {
    // Bugbot caught three appendActionTaken lines still saying "Instagram"
    // inside a function that had already computed `network`. A Facebook
    // comment flow reporting "Instagram is not connected" sends the owner to
    // the wrong integrations page. This pins the whole function rather than
    // the three lines, so the next one added cannot regress.
    const fs = await import("node:fs/promises");
    const src = await fs.readFile("supabase/functions/ai-flow-worker/index.ts", "utf8");
    const start = src.indexOf("async function replyToCommentStep(");
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start, src.indexOf("\nasync function ", start + 10));

    for (const line of body.split("\n")) {
      // appendActionTaken and fail messages are what the owner reads.
      if (!/appendActionTaken|error:/.test(line) && !/^\s*`/.test(line)) continue;
      // The one legitimate mention: the Instagram-only case where a Page must
      // be LINKED to an IG account, which has no Facebook equivalent.
      if (line.includes("no Facebook Page is linked to the Instagram account")) continue;
      expect(line).not.toMatch(/\bInstagram\b/);
    }
  });
});

describe("reply_to_comment: the worker sends the Page with the reply", () => {
  async function replyStepSource(): Promise<string> {
    const fs = await import("node:fs/promises");
    const src = await fs.readFile("supabase/functions/ai-flow-worker/index.ts", "utf8");
    const start = src.indexOf("async function replyToCommentStep(");
    expect(start).toBeGreaterThan(-1);
    return src.slice(start, src.indexOf("\nasync function ", start + 10));
  }

  it("posts the trigger Page (Facebook) or IG account (Instagram) to the endpoint", async () => {
    // The endpoint can only route to the matching Page when the worker tells
    // it which one the comment was left on. Without these fields every reply
    // goes out from the business's first connection.
    const body = await replyStepSource();
    expect(body).toContain("pageId: action.pageId");
    expect(body).toContain("instagramAccountId: action.instagramAccountId");
  });

  it("reports a missing Page as a skip, never as a retryable failure", async () => {
    // A Page with no connection will not gain one on retry, and retrying
    // would only burn the budget. The outcome is the existing not_connected:
    // there is no separate reason for a missing Page row.
    const body = await replyStepSource();
    expect(body).not.toContain("no_connection_for_page");
    const branch = body.slice(
      body.indexOf('reason === "not_connected"'),
      body.indexOf('reason === "connection_inactive"')
    );
    expect(branch.length).toBeGreaterThan(0);
    expect(branch).toContain("skipped: true");
    expect(branch).toContain("is not connected");
  });
});

describe("planStep: public lead source name on lead-facing copy", () => {
  const spoken = "We're following up on your inquiry through ReferralExchange.";

  it("leaves the vendor name in a planned SMS so a roster number can stay internal", () => {
    const step = {
      id: "sms",
      type: "send_sms",
      to: "{{vars.claimed_agent_phone}}",
      body: spoken
    } as FlowStep;
    const plan = planStep(step, { vars: { claimed_agent_phone: "+16025550100" } });
    expect(plan.ok && plan.action.kind === "send_sms" && plan.action.body).toBe(spoken);
    const literal = planStep(
      { id: "sms", type: "send_sms", to: "+16025550100", body: spoken } as FlowStep,
      {}
    );
    expect(literal.ok && literal.action.kind === "send_sms" && literal.action.body).toBe(spoken);
  });

  it("leaves the after-hours email subject for the worker to rewrite", () => {
    const step = {
      id: "sms",
      type: "send_sms",
      to: "+16025550100",
      body: spoken,
      quietHours: {
        timezone: "America/Phoenix",
        noSendAfter: "22:00",
        resumeAt: "08:30",
        emailSubject: "Your ReferralExchange inquiry"
      }
    } as FlowStep;
    const plan = planStep(step, {});
    expect(plan.ok && plan.action.kind === "send_sms" && plan.action.quiet?.emailSubject).toBe(
      "Your ReferralExchange inquiry"
    );
  });

  it("leaves the internal name on a teammate text", () => {
    const step = {
      id: "sms",
      type: "send_sms",
      toAgentName: "Amy",
      body: "New ReferralExchange lead."
    } as FlowStep;
    const plan = planStep(step, {});
    expect(plan.ok && plan.action.kind === "send_sms" && plan.action.body).toBe(
      "New ReferralExchange lead."
    );
  });

  it("rewrites a lead email and leaves an owner email alone", () => {
    const lead = planStep(
      {
        id: "e",
        type: "send_email",
        to: "{{vars.lead_email}}",
        subject: "Your ReferralExchange inquiry",
        body: spoken
      } as FlowStep,
      { vars: { lead_email: "Pat@Example.com", name: "Pat" } }
    );
    expect(lead.ok && lead.action.kind === "send_email" && lead.action.subject).toBe(
      "Your RealEstateAgents.com inquiry"
    );
    expect(lead.ok && lead.action.kind === "send_email" && lead.action.body).toContain(
      "RealEstateAgents.com"
    );
    expect(lead.ok && lead.action.kind === "send_email" && lead.action.body).not.toContain(
      "ReferralExchange"
    );

    const owner = planStep(
      {
        id: "e",
        type: "send_email",
        to: "amy@example.com",
        subject: "QT ReferralExchange",
        body: "Lead source: ReferralExchange"
      } as FlowStep,
      {
        vars: {
          name: "Pat",
          owner_email: "amy@example.com",
          agent_email: "amy@example.com",
          team_email: "amy@example.com",
          staff_email: "amy@example.com",
          qt_email: "amy@example.com",
          lead_email: "pat@example.com"
        }
      }
    );
    expect(owner.ok && owner.action.kind === "send_email" && owner.action.body).toBe(
      "Lead source: ReferralExchange"
    );
    expect(owner.ok && owner.action.kind === "send_email" && owner.action.subject).toBe(
      "QT ReferralExchange"
    );

    for (const key of ["seller_email", "buyer_email", "invitee_email"] as const) {
      const planned = planStep(
        {
          id: "e",
          type: "send_email",
          to: "{{vars." + key + "}}",
          subject: "Hi",
          body: spoken
        } as FlowStep,
        { vars: { [key]: "lead@x.com" } }
      );
      expect(planned.ok && planned.action.kind === "send_email" && planned.action.body).toContain(
        "RealEstateAgents.com"
      );
    }
  });

  it("treats email, contact_email, and customer_email vars as the lead", () => {
    const body = spoken;
    const byVar = (vars: StepScope["vars"], to: string) =>
      planStep(
        { id: "e", type: "send_email", to, subject: "Hi", body } as FlowStep,
        { vars }
      );
    const emailVar = byVar({ email: "lead@x.com" }, "lead@x.com");
    expect(
      emailVar.ok && emailVar.action.kind === "send_email" && emailVar.action.body
    ).toContain("RealEstateAgents.com");
    const customer = byVar({ customer_email: "lead@x.com" }, "lead@x.com");
    expect(
      customer.ok && customer.action.kind === "send_email" && customer.action.body
    ).toContain("RealEstateAgents.com");
    const fromTrigger = planStep(
      { id: "e", type: "send_email", to: "lead@x.com", subject: "Hi", body } as FlowStep,
      { trigger: { contact_email: "Lead@X.com" } }
    );
    expect(fromTrigger.ok && fromTrigger.action.kind === "send_email" && fromTrigger.action.body).toContain(
      "RealEstateAgents.com"
    );
    const fromAddress = planStep(
      { id: "e", type: "send_email", to: "lead@x.com", subject: "Hi", body } as FlowStep,
      { trigger: { contact_email: 4, from: "lead@x.com" } }
    );
    expect(fromAddress.ok && fromAddress.action.kind === "send_email" && fromAddress.action.body).toContain(
      "RealEstateAgents.com"
    );
  });

  it("does not treat a non-address, a phone from, or an unmatched trigger as the lead", () => {
    const body = spoken;
    const untouched = (scope: StepScope, to: string) => {
      const plan = planStep(
        { id: "e", type: "send_email", to, subject: "Hi", body } as FlowStep,
        scope
      );
      expect(plan.ok && plan.action.kind === "send_email" && plan.action.body).toBe(body);
    };
    untouched({}, "office");
    untouched({}, "amy@example.com");
    untouched({ vars: { lead_email: 4 } }, "amy@example.com");
    untouched(
      { trigger: { contact_email: "other@x.com", from: "+16025550100" } },
      "amy@example.com"
    );
  });

  it("rewrites a lead WhatsApp and a public comment, and leaves a teammate WhatsApp raw", () => {
    const wa = planStep(
      { id: "w", type: "send_whatsapp", to: "+16025550100", body: spoken } as FlowStep,
      {}
    );
    expect(wa.ok && wa.action.kind === "send_whatsapp" && wa.action.body).toBe(spoken);
    const agent = planStep(
      {
        id: "w",
        type: "send_whatsapp",
        toAgentName: "Amy",
        body: "ReferralExchange lead"
      } as FlowStep,
      {}
    );
    expect(agent.ok && agent.action.kind === "send_whatsapp" && agent.action.body).toBe(
      "ReferralExchange lead"
    );
    const comment = planStep(
      {
        id: "r",
        type: "reply_to_comment",
        replyMode: "public",
        body: spoken
      } as FlowStep,
      { trigger: { from: "instagram_comment", comment_id: "c-1" } }
    );
    expect(comment.ok && comment.action.kind === "reply_to_comment" && comment.action.body).toContain(
      "RealEstateAgents.com"
    );
  });

  it("rewrites the voicemail the lead hears and leaves the stored call briefing internal", () => {
    const plan = planStep(
      {
        id: "call",
        type: "place_ai_call",
        toVar: "lead_phone",
        personaTemplate: "Hi, inquiry through ReferralExchange.",
        contextTemplate: "source: ReferralExchange",
        voicemailTemplate: "Following up on your inquiry through Referral Exchange.",
        notifyE164: "+16025550199"
      } as FlowStep,
      { vars: { lead_phone: "+16025550100" } }
    );
    expect(plan.ok && plan.action.kind === "place_ai_call" && plan.action.persona).toBe(
      "Hi, inquiry through ReferralExchange."
    );
    expect(plan.ok && plan.action.kind === "place_ai_call" && plan.action.contextNote).toBe(
      "source: ReferralExchange"
    );
    expect(plan.ok && plan.action.kind === "place_ai_call" && plan.action.voicemailScript).toBe(
      "Following up on your inquiry through RealEstateAgents.com."
    );
  });

  it("rewrites a document text the lead is sent", () => {
    const plan = planStep(
      {
        id: "sd",
        type: "share_document",
        documentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        to: "+16025550100",
        messageTemplate: "Your ReferralExchange packet: {{ share_url }}"
      } as FlowStep,
      {}
    );
    expect(plan.ok && plan.action.kind === "share_document" && plan.action.message).toContain(
      "Your RealEstateAgents.com packet:"
    );
    expect(plan.ok && plan.action.kind === "share_document" && plan.action.message).toContain(
      "{{share_url}}"
    );
  });
});

describe("followUpCadenceStep: a nurture pause uses the nurture default for the reply cutoff", () => {
  it("computes pauseDays from the nurture default when the flow sets none", async () => {
    // #2299's responsePauseStartedAtMs subtracts only the flow's own pause
    // days. A nurture flow with no pauseOnResponse still pauses 5 days on
    // a reply, so the cutoff must use the pause length the nurture pause
    // actually applies: with the flow-only days (null) the cutoff is 0,
    // the reply that opened the pause counts again at the pause-end wake,
    // and the series re-pauses forever instead of resuming. The default
    // now lives in nurturePauseDays (flow, then cadence, then 5 days),
    // which the worker calls here; the helper's own tests pin the
    // fallback.
    const fs = await import("node:fs/promises");
    const src = await fs.readFile("supabase/functions/ai-flow-worker/index.ts", "utf8");
    const start = src.indexOf("async function followUpCadenceStep(");
    const body = src.slice(start, src.indexOf("\nasync function ", start + 10));
    expect(body).toContain("nurturePauseDays(cadence, pauseOnResponseDays(");
    // Round 3 of #2600 folded the cutoff into cadenceRecordedPause so a
    // wait-sequence hold counts as a recorded pause too; the pauseDays
    // computed above still feed it, and its replyCutoffMs is the pause
    // start (end minus the pause length), pinned behaviorally in
    // tests/follow-up-cadence.test.ts.
    expect(body).toContain("cadenceRecordedPause(scope.vars, pauseDays)");
    expect(body).toContain("Math.max(prior.anchorMs, recordedPause.replyCutoffMs)");
  });
});

describe("followUpCadenceStep: a nurture reply pauses for the cadence's own pauseDays", () => {
  it("honors cadence.nurture.pauseDays when the flow sets no pauseOnResponse", async () => {
    // #2300 round 5: the worker paused 5 days on every nurture reply
    // even when the cadence set its own pauseDays, because it read only
    // the flow's pauseOnResponse (or the 5-day default). The decision
    // layer already fell back to cadence.nurture.pauseDays, so the two
    // disagreed: the worker stamped a 5-day pause while the decision
    // deferred for the cadence's own length. The flow-only expression
    // must be gone, not just supplemented.
    const fs = await import("node:fs/promises");
    const src = await fs.readFile("supabase/functions/ai-flow-worker/index.ts", "utf8");
    const start = src.indexOf("async function followUpCadenceStep(");
    const body = src.slice(start, src.indexOf("\nasync function ", start + 10));
    expect(body).toContain("nurturePauseDays(cadence, pauseOnResponseDays(");
    expect(body).not.toContain("pauseOnResponseDays(scope.definition?.options) ?? NURTURE_DEFAULT_PAUSE_DAYS");
  });
});

describe("followUpCadenceStep: the reply cutoff is the pause start, not the pause end", () => {
  it("passes the pause start to followUpHumanReplied", async () => {
    // Bugbot: the backstop used the pause end as the reply cutoff, so a
    // reply that arrived during the pause was invisible when the inbound
    // extension missed, and the next touch went out at the wake.
    const fs = await import("node:fs/promises");
    const src = await fs.readFile("supabase/functions/ai-flow-worker/index.ts", "utf8");
    const start = src.indexOf("async function followUpCadenceStep(");
    const body = src.slice(start, src.indexOf("\nasync function ", start + 10));
    // Round 3 of #2600 folded the cutoff into cadenceRecordedPause so a
    // wait-sequence hold counts as a recorded pause too. Its
    // replyCutoffMs is the later pause start (each pause end minus its
    // own length), pinned behaviorally in tests/follow-up-cadence.test.ts;
    // the worker must pass that start, never the pause end.
    expect(body).toContain("cadenceRecordedPause(scope.vars, pauseDays)");
    expect(body).toContain("Math.max(prior.anchorMs, recordedPause.replyCutoffMs)");
    expect(body).not.toContain("Math.max(prior.anchorMs, recordedPauseUntilMs)");
  });
});

describe("followUpCadenceStep: the backstop stamps nurture pauses from the reply and finite pauses from the wake", () => {
  it("measures the nurture pause from the reply and a finite pause from the wake", async () => {
    // Round 20, item b (o6i3/o5mi): the round 18 reply-anchored stamp
    // now applies to non-nurture flows too, so on a finite
    // pauseOnResponse flow a late wake saw an expired pause and ended
    // the series as human_replied. Nurture keeps the reply-anchored
    // stamp (a late wake must not stretch it); a finite flow stamps
    // from the wake, matching the inbound pause write, so a late wake
    // still defers for the full pause.
    const fs = await import("node:fs/promises");
    const src = await fs.readFile("supabase/functions/ai-flow-worker/index.ts", "utf8");
    const start = src.indexOf("async function followUpCadenceStep(");
    const body = src.slice(start, src.indexOf("\nasync function ", start + 10));
    expect(body).toContain(
      "responsePauseStampFromMs(nurture, replyTrigger.createdAtMs, nowMs)"
    );
    expect(body).not.toContain(
      "responsePauseUntilMs(replyTrigger.createdAtMs > 0 ? replyTrigger.createdAtMs : nowMs, pauseDays)"
    );
  });
});

describe("planStep: send_sms quietHours resolve the recipient zone", () => {
  const base: FlowStep = {
    id: "x",
    type: "send_sms",
    to: "+16025550100",
    body: "hi",
    quietHours: { timezone: "recipient", noSendAfter: "22:00", resumeAt: "08:30" }
  };
  const quietZone = (r: ReturnType<typeof planStep>): string | undefined =>
    r.ok && r.action.kind === "send_sms" ? r.action.quiet?.timezone : undefined;

  it("resolves the sentinel to the contact zone first", () => {
    const r = planStep(base, {
      vars: {},
      contactTimezone: "America/Chicago",
      locationTimezone: "America/Los_Angeles",
      businessTimezone: "America/New_York"
    });
    expect(quietZone(r)).toBe("America/Chicago");
  });

  it("falls through to the location zone when the contact has none", () => {
    const r = planStep(base, {
      vars: {},
      locationTimezone: "America/Los_Angeles",
      businessTimezone: "America/New_York"
    });
    expect(quietZone(r)).toBe("America/Los_Angeles");
  });

  it("falls through to the business zone when neither contact nor location has one", () => {
    const r = planStep(base, { vars: {}, businessTimezone: "America/New_York" });
    expect(quietZone(r)).toBe("America/New_York");
  });

  it("lets a known contact zone beat an explicit IANA zone (the literal is the location default)", () => {
    const explicit: FlowStep = {
      ...base,
      quietHours: { timezone: "America/Denver", noSendAfter: "22:00", resumeAt: "08:30" }
    };
    const r = planStep(explicit, {
      vars: {},
      contactTimezone: "America/Chicago",
      locationTimezone: "America/Los_Angeles",
      businessTimezone: "America/New_York"
    });
    expect(quietZone(r)).toBe("America/Chicago");
  });

  it("lets an opt-in author lock restore the literal-wins order", () => {
    const locked: FlowStep = {
      ...base,
      quietHours: {
        timezone: "America/Denver",
        lockTimezone: true,
        noSendAfter: "22:00",
        resumeAt: "08:30"
      }
    };
    const r = planStep(locked, { vars: {}, contactTimezone: "America/Chicago" });
    expect(quietZone(r)).toBe("America/Denver");
  });

  it("lets a locked literal beat ambiguous candidate zones", () => {
    // A 701 lead with a locked Denver window: the ambiguous-candidates
    // branch must not run first and drag the Chicago/Denver intersection
    // in front of the lock.
    const locked: FlowStep = {
      ...base,
      quietHours: {
        timezone: "America/Denver",
        lockTimezone: true,
        noSendAfter: "22:00",
        resumeAt: "08:30"
      }
    };
    const r = planStep(locked, {
      vars: {},
      contactTimezoneCandidates: ["America/Chicago", "America/Denver"],
      locationTimezone: "America/Los_Angeles",
      businessTimezone: "America/New_York"
    });
    expect(quietZone(r)).toBe("America/Denver");
    expect(
      r.ok && r.action.kind === "send_sms" ? r.action.quiet?.candidateTimezones : undefined
    ).toBeUndefined();
  });

  it("carries the author lock on the quiet plan so the worker can honor it downstream", () => {
    // The stale-reminder check runs in the worker, after planning, so the
    // plan must carry the lock: a locked Denver step dates the "today"
    // check in Denver even when the contact is on the Chicago clock.
    const locked: FlowStep = {
      ...base,
      quietHours: {
        timezone: "America/Denver",
        lockTimezone: true,
        noSendAfter: "22:00",
        resumeAt: "08:30"
      }
    };
    const r = planStep(locked, { vars: {}, contactTimezone: "America/Chicago" });
    expect(
      r.ok && r.action.kind === "send_sms" ? r.action.quiet?.lockTimezone : undefined
    ).toBe(true);
    // Pin: an unlocked plan carries no lock flag.
    const unlocked = planStep(base, { vars: {}, contactTimezone: "America/Chicago" });
    expect(
      unlocked.ok && unlocked.action.kind === "send_sms"
        ? unlocked.action.quiet?.lockTimezone
        : undefined
    ).toBeUndefined();
  });

  it("carries ambiguous candidate zones and leaves the single zone empty", () => {
    const r = planStep(base, {
      vars: {},
      contactTimezoneCandidates: ["America/New_York", "America/Chicago"],
      locationTimezone: "America/Los_Angeles",
      businessTimezone: "America/New_York"
    });
    expect(quietZone(r)).toBe("");
    expect(
      r.ok && r.action.kind === "send_sms" ? r.action.quiet?.candidateTimezones : undefined
    ).toEqual(["America/New_York", "America/Chicago"]);
  });

  it("prefers a known unique contact zone over ambiguous candidates", () => {
    const r = planStep(base, {
      vars: {},
      contactTimezone: "America/Chicago",
      contactTimezoneCandidates: ["America/New_York", "America/Chicago"]
    });
    expect(quietZone(r)).toBe("America/Chicago");
    expect(
      r.ok && r.action.kind === "send_sms" ? r.action.quiet?.candidateTimezones : undefined
    ).toBeUndefined();
  });

  it("keeps a literal zone unchanged when the scope carries no zones", () => {
    const literal: FlowStep = {
      ...base,
      quietHours: { timezone: "America/Phoenix", noSendAfter: "22:00", resumeAt: "08:30" }
    };
    const r = planStep(literal, { vars: {} });
    expect(quietZone(r)).toBe("America/Phoenix");
  });

  it("resolves to empty when nothing resolves (the quiet helpers defer an hour on an empty zone)", () => {
    const r = planStep(base, { vars: {} });
    expect(quietZone(r)).toBe("");
  });
});

describe("planStep + smsQuietDecision: a 701 lead on the Chicago clock", () => {
  // BA Fitness run cee8911b: the mountain steps hardcode quietHours.timezone
  // America/Denver, the WLC location is America/Denver, the business is
  // America/New_York, and the lead is in Fargo, on the Chicago clock. The
  // 701 area code alone is multi-zone (Chicago plus Denver, southwestern ND
  // is Mountain), so it never infers a single zone; this case carries the
  // known Chicago zone on the scope, and planStep resolves the
  // Denver-authored window onto the Chicago clock.
  const step: FlowStep = {
    id: "x",
    type: "send_sms",
    to: "+17015550100",
    body: "hi",
    quietHours: { timezone: "America/Denver", noSendAfter: "21:00", resumeAt: "09:00" }
  };
  const scope: StepScope = {
    vars: {},
    contactTimezone: "America/Chicago",
    locationTimezone: "America/Denver",
    businessTimezone: "America/New_York"
  };
  const quietZone = (r: ReturnType<typeof planStep>): string | undefined =>
    r.ok && r.action.kind === "send_sms" ? r.action.quiet?.timezone : undefined;
  // Nov 17 2026: Denver is MST (UTC-7), Chicago is CST (UTC-6).
  // 8:53 PM MST is 9:53 PM CST; 9 AM CST the next morning is 15:00 UTC.
  const atMst = (hour: number, minute: number): number =>
    Date.UTC(2026, 10, 17, hour + 7, minute);
  const resume9amChicago = Date.UTC(2026, 10, 18, 15, 0);

  it("resolves the Denver-authored window onto the Chicago clock", () => {
    expect(quietZone(planStep(step, scope))).toBe("America/Chicago");
  });

  it("defers the Nov 17 8:53 PM MST send to 9 AM Chicago", () => {
    const zone = quietZone(planStep(step, scope)) ?? "";
    expect(
      smsQuietDecision(atMst(20, 53), { timezone: zone, noSendAfter: "21:00", resumeAt: "09:00" })
    ).toEqual({ allowed: false, resumeAtMs: resume9amChicago });
  });

  it("defers at 8:30 PM MST and sends at 7:30 PM MST", () => {
    const zone = quietZone(planStep(step, scope)) ?? "";
    expect(
      smsQuietDecision(atMst(20, 30), { timezone: zone, noSendAfter: "21:00", resumeAt: "09:00" })
    ).toEqual({ allowed: false, resumeAtMs: resume9amChicago });
    expect(
      smsQuietDecision(atMst(19, 30), { timezone: zone, noSendAfter: "21:00", resumeAt: "09:00" })
    ).toEqual({ allowed: true });
  });
});

describe("planStep + smsQuietDecision: a 701 lead on the multi-zone intersection", () => {
  // 701 / North Dakota spans Chicago and Denver (southwestern ND is
  // Mountain), so the area code alone never infers one zone: the worker
  // sets scope.contactTimezoneCandidates to both, planStep leaves the
  // single quiet zone empty, and the decision defers when ANY candidate
  // zone is inside quiet hours. Gail's case still defers: at 8:53 PM MST
  // the Chicago clock reads 9:53 PM, inside the 21:00-09:00 window, even
  // though Denver is still open. The all-zones resume is 9 AM Denver
  // (10 AM Chicago), the later of the two morning resumes.
  const step: FlowStep = {
    id: "x",
    type: "send_sms",
    to: "+17015550100",
    body: "hi",
    quietHours: { timezone: "America/Denver", noSendAfter: "21:00", resumeAt: "09:00" }
  };
  const scope: StepScope = {
    vars: {},
    contactTimezoneCandidates: ["America/Chicago", "America/Denver"],
    locationTimezone: "America/Denver",
    businessTimezone: "America/New_York"
  };
  const quiet = (r: ReturnType<typeof planStep>) =>
    r.ok && r.action.kind === "send_sms" ? r.action.quiet : undefined;
  // Nov 17 2026: Denver is MST (UTC-7), Chicago is CST (UTC-6).
  // 8:53 PM MST is 9:53 PM CST; 9 AM MST the next morning is 16:00 UTC.
  const atMst = (hour: number, minute: number): number =>
    Date.UTC(2026, 10, 17, hour + 7, minute);
  const resume9amDenver = Date.UTC(2026, 10, 18, 16, 0);

  it("carries both candidate zones and leaves the single zone empty", () => {
    const q = quiet(planStep(step, scope));
    expect(q?.timezone).toBe("");
    expect(q?.candidateTimezones).toEqual(["America/Chicago", "America/Denver"]);
  });

  it("defers the Nov 17 8:53 PM MST send to 9 AM Denver", () => {
    const q = quiet(planStep(step, scope));
    expect(q).toBeDefined();
    expect(
      smsQuietDecision(atMst(20, 53), {
        timezone: q?.timezone ?? "",
        noSendAfter: q?.noSendAfter ?? "",
        resumeAt: q?.resumeAt ?? "",
        candidateTimezones: q?.candidateTimezones
      })
    ).toEqual({
      allowed: false,
      resumeAtMs: resume9amDenver,
      resumeTimeZone: "America/Denver"
    });
  });

  it("defers at 8:30 PM MST and sends at 7:30 PM MST", () => {
    const q = quiet(planStep(step, scope));
    expect(q).toBeDefined();
    const cfg = {
      timezone: q?.timezone ?? "",
      noSendAfter: q?.noSendAfter ?? "",
      resumeAt: q?.resumeAt ?? "",
      candidateTimezones: q?.candidateTimezones
    };
    expect(smsQuietDecision(atMst(20, 30), cfg)).toEqual({
      allowed: false,
      resumeAtMs: resume9amDenver,
      resumeTimeZone: "America/Denver"
    });
    expect(smsQuietDecision(atMst(19, 30), cfg)).toEqual({ allowed: true });
  });
});

describe("resolveRecipientZone", () => {
  it("resolves contact, then location, then business when no explicit zone is passed", () => {
    expect(
      resolveRecipientZone({
        vars: {},
        contactTimezone: "America/Chicago",
        locationTimezone: "America/Los_Angeles",
        businessTimezone: "America/New_York"
      })
    ).toBe("America/Chicago");
    expect(
      resolveRecipientZone({
        vars: {},
        locationTimezone: "America/Los_Angeles",
        businessTimezone: "America/New_York"
      })
    ).toBe("America/Los_Angeles");
    expect(resolveRecipientZone({ vars: {}, businessTimezone: "America/New_York" })).toBe(
      "America/New_York"
    );
  });

  it("resolves to empty when nothing resolves (the quiet helpers defer an hour on an empty zone)", () => {
    expect(resolveRecipientZone({ vars: {} })).toBe("");
  });

  it("lets an opt-in author lock restore the literal-wins order", () => {
    const scope: StepScope = {
      vars: {},
      contactTimezone: "America/Chicago",
      businessTimezone: "America/New_York"
    };
    expect(resolveRecipientZone(scope, "America/Denver", true)).toBe("America/Denver");
    expect(resolveRecipientZone(scope, "America/Denver", false)).toBe("America/Chicago");
    expect(resolveRecipientZone(scope, "America/Denver")).toBe("America/Chicago");
  });
});

describe("resolveStaffZone", () => {
  it("lets an explicit IANA zone win over the team member zone", () => {
    expect(
      resolveStaffZone(
        { vars: {}, locationTimezone: "America/Los_Angeles", businessTimezone: "America/New_York" },
        "America/Denver",
        "America/Phoenix"
      )
    ).toBe("America/Denver");
  });

  it("prefers the team member, then the location, then the business", () => {
    const scope = { vars: {}, locationTimezone: "America/Los_Angeles", businessTimezone: "America/New_York" };
    expect(resolveStaffZone(scope, "recipient", "America/Phoenix")).toBe("America/Phoenix");
    expect(resolveStaffZone(scope, "recipient")).toBe("America/Los_Angeles");
    expect(resolveStaffZone({ vars: {}, businessTimezone: "America/New_York" }, "recipient")).toBe(
      "America/New_York"
    );
  });

  it("resolves the scope clock when no explicit zone is passed", () => {
    expect(
      resolveStaffZone(
        { vars: {}, locationTimezone: "America/Los_Angeles", businessTimezone: "America/New_York" },
        undefined,
        "America/Phoenix"
      )
    ).toBe("America/Phoenix");
    expect(resolveStaffZone({ vars: {}, businessTimezone: "America/New_York" })).toBe(
      "America/New_York"
    );
  });

  it("resolves to empty when nothing resolves (the quiet helpers defer an hour on an empty zone)", () => {
    expect(resolveStaffZone({ vars: {} }, "recipient")).toBe("");
  });
});

describe("planStep: place_ai_call callWindow resolves the recipient zone", () => {
  const base = {
    id: "call",
    type: "place_ai_call",
    toVar: "lead_phone",
    personaTemplate: "Hi",
    callWindow: { timezone: "recipient", start: "09:00", end: "17:00" }
  } as FlowStep;
  const windowZone = (r: ReturnType<typeof planStep>): string | undefined =>
    r.ok && r.action.kind === "place_ai_call" ? r.action.callWindow?.timezone : undefined;

  it("resolves the sentinel to the contact zone first", () => {
    const r = planStep(base, {
      vars: { lead_phone: "+16025550100" },
      contactTimezone: "America/Chicago",
      locationTimezone: "America/Los_Angeles",
      businessTimezone: "America/New_York"
    });
    expect(windowZone(r)).toBe("America/Chicago");
  });

  it("falls through to the location, then the business zone", () => {
    const r = planStep(base, {
      vars: { lead_phone: "+16025550100" },
      locationTimezone: "America/Los_Angeles",
      businessTimezone: "America/New_York"
    });
    expect(windowZone(r)).toBe("America/Los_Angeles");
    const biz = planStep(base, {
      vars: { lead_phone: "+16025550100" },
      businessTimezone: "America/New_York"
    });
    expect(windowZone(biz)).toBe("America/New_York");
  });

  it("lets the contact zone win over a typed zone (Nov 23 rule: callWindow follows the contact's own clock)", () => {
    const explicit = {
      ...base,
      callWindow: { timezone: "America/Denver", start: "09:00", end: "17:00" }
    } as FlowStep;
    const r = planStep(explicit, {
      vars: { lead_phone: "+16025550100" },
      contactTimezone: "America/Chicago"
    });
    expect(windowZone(r)).toBe("America/Chicago");
  });

  it("keeps a typed zone when the contact has none", () => {
    const explicit = {
      ...base,
      callWindow: { timezone: "America/Denver", start: "09:00", end: "17:00" }
    } as FlowStep;
    const r = planStep(explicit, {
      vars: { lead_phone: "+16025550100" },
      businessTimezone: "America/New_York"
    });
    expect(windowZone(r)).toBe("America/Denver");
  });

  it("resolves to empty when nothing resolves (fail-open on main; #2261 flips this to defer)", () => {
    const r = planStep(base, { vars: { lead_phone: "+16025550100" } });
    expect(windowZone(r)).toBe("");
  });
});

describe("planStep: place_ai_call callWindow windows list is preserved and zoned", () => {
  // The list is the allowed set; the legacy pair rides along untouched
  // (first touch reads it) and the contact zone still wins.
  const base = {
    id: "call",
    type: "place_ai_call",
    toVar: "lead_phone",
    personaTemplate: "Hi",
    callWindow: {
      timezone: "recipient",
      start: "08:30",
      end: "20:00",
      windows: [
        { start: "17:00", end: "20:00", daysOfWeek: [1, 2, 3, 4, 5] },
        { start: "10:00", end: "18:00", daysOfWeek: [0, 6] }
      ]
    }
  } as FlowStep;
  const plannedWindow = (r: ReturnType<typeof planStep>) =>
    r.ok && r.action.kind === "place_ai_call" ? r.action.callWindow : undefined;

  it("passes the list through and stamps the contact zone (contact wins)", () => {
    const r = planStep(base, {
      vars: { lead_phone: "+16025550100" },
      contactTimezone: "America/Chicago",
      locationTimezone: "America/Los_Angeles",
      businessTimezone: "America/New_York"
    });
    const w = plannedWindow(r);
    expect(w?.timezone).toBe("America/Chicago");
    expect(w?.windows).toEqual([
      { start: "17:00", end: "20:00", daysOfWeek: [1, 2, 3, 4, 5] },
      { start: "10:00", end: "18:00", daysOfWeek: [0, 6] }
    ]);
    expect(w?.start).toBe("08:30");
    expect(w?.end).toBe("20:00");
  });
});

describe("planStep: sleep untilTime resolves the recipient zone", () => {
  const base = { id: "z2", type: "sleep", untilTime: "08:30", timezone: "recipient" } as FlowStep;
  const sleepZone = (r: ReturnType<typeof planStep>): string | undefined =>
    r.ok && r.action.kind === "sleep" ? r.action.timezone : undefined;

  it("resolves the sentinel to the contact zone first", () => {
    const r = planStep(base, {
      vars: {},
      contactTimezone: "America/Chicago",
      locationTimezone: "America/Los_Angeles",
      businessTimezone: "America/New_York"
    });
    expect(sleepZone(r)).toBe("America/Chicago");
  });

  it("keeps a literal zone unchanged when the scope carries no zones", () => {
    const literal = { id: "z2", type: "sleep", untilTime: "08:30", timezone: "America/Phoenix" } as FlowStep;
    const r = planStep(literal, { vars: {} });
    expect(sleepZone(r)).toBe("America/Phoenix");
  });

  it("keeps a typed zone even when the contact has one (Nov 23 rule: sleep keeps the zone typed into the step)", () => {
    const literal = { id: "z2", type: "sleep", untilTime: "08:30", timezone: "America/Phoenix" } as FlowStep;
    const r = planStep(literal, {
      vars: {},
      contactTimezone: "America/Chicago",
      locationTimezone: "America/Los_Angeles",
      businessTimezone: "America/New_York"
    });
    expect(sleepZone(r)).toBe("America/Phoenix");
  });

  it("resolves to empty when nothing resolves (fail-open on main; #2261 flips this to defer)", () => {
    const r = planStep(base, { vars: {} });
    expect(sleepZone(r)).toBe("");
  });
});

describe("resolveOfferWindow", () => {
  const window = { timezone: "recipient", quietStart: "21:00", quietEnd: "08:30" };

  it("prefers the team member, then the location, then the business", () => {
    const scope = { vars: {}, locationTimezone: "America/Los_Angeles", businessTimezone: "America/New_York" };
    expect(resolveOfferWindow(scope, window, "America/Phoenix")?.timezone).toBe("America/Phoenix");
    expect(resolveOfferWindow(scope, window)?.timezone).toBe("America/Los_Angeles");
    expect(
      resolveOfferWindow({ vars: {}, businessTimezone: "America/New_York" }, window)?.timezone
    ).toBe("America/New_York");
  });

  it("lets an explicit IANA zone win over the team member zone", () => {
    const explicit = { timezone: "America/Denver", quietStart: "21:00", quietEnd: "08:30" };
    expect(
      resolveOfferWindow(
        { vars: {}, businessTimezone: "America/New_York" },
        explicit,
        "America/Phoenix"
      )?.timezone
    ).toBe("America/Denver");
  });

  it("passes an absent window through as undefined", () => {
    expect(resolveOfferWindow({ vars: {} }, undefined)).toBeUndefined();
  });

  it("resolves to empty when nothing resolves (offer deadlines stay fail-open per #2261)", () => {
    expect(resolveOfferWindow({ vars: {} }, window)?.timezone).toBe("");
  });
});

describe("clinic run location: a sheet-enqueued lead resolves on the clinic clock", () => {
  // The worker loads trigger.clinic_location_id into scope.locationTimezone
  // (the run location) when the step names no location of its own. These
  // cases pin the planner side of that contract: a Mountain clinic resolves
  // Mountain, an Eastern clinic stays Eastern, and a stored contact zone
  // still wins over the clinic.
  const businessTimezone = "America/New_York";
  const denverScope: StepScope = { vars: {}, locationTimezone: "America/Denver", businessTimezone };
  const easternScope: StepScope = {
    vars: {},
    locationTimezone: "America/New_York",
    businessTimezone
  };

  it("resolves quiet hours to Mountain for a Weight Loss Champion lead", () => {
    const step: FlowStep = {
      id: "x",
      type: "send_sms",
      to: "+16025550100",
      body: "hi",
      quietHours: { timezone: "recipient", noSendAfter: "22:00", resumeAt: "08:30" }
    };
    const r = planStep(step, denverScope);
    expect(r.ok && r.action.kind === "send_sms" ? r.action.quiet?.timezone : undefined).toBe(
      "America/Denver"
    );
  });

  it("keeps quiet hours Eastern for an Eastern clinic lead", () => {
    const step: FlowStep = {
      id: "x",
      type: "send_sms",
      to: "+16025550100",
      body: "hi",
      quietHours: { timezone: "recipient", noSendAfter: "22:00", resumeAt: "08:30" }
    };
    const r = planStep(step, easternScope);
    expect(r.ok && r.action.kind === "send_sms" ? r.action.quiet?.timezone : undefined).toBe(
      "America/New_York"
    );
  });

  it("resolves the call window and the sleep wait to Mountain for a Denver clinic lead", () => {
    const call = planStep(
      {
        id: "call",
        type: "place_ai_call",
        toVar: "lead_phone",
        personaTemplate: "Hi",
        callWindow: { timezone: "recipient", start: "09:00", end: "17:00" }
      } as FlowStep,
      { ...denverScope, vars: { lead_phone: "+16025550100" } }
    );
    expect(
      call.ok && call.action.kind === "place_ai_call" ? call.action.callWindow?.timezone : undefined
    ).toBe("America/Denver");
    const sleep = planStep(
      { id: "z2", type: "sleep", untilTime: "08:30", timezone: "recipient" } as FlowStep,
      denverScope
    );
    expect(sleep.ok && sleep.action.kind === "sleep" ? sleep.action.timezone : undefined).toBe(
      "America/Denver"
    );
  });

  it("resolves a shared offer deadline to Mountain for a Denver clinic lead", () => {
    const window = { timezone: "recipient", quietStart: "21:00", quietEnd: "08:30" };
    expect(resolveOfferWindow(denverScope, window)?.timezone).toBe("America/Denver");
    expect(resolveOfferWindow(easternScope, window)?.timezone).toBe("America/New_York");
  });

  it("still lets a stored contact zone win over the clinic location", () => {
    const step: FlowStep = {
      id: "x",
      type: "send_sms",
      to: "+16025550100",
      body: "hi",
      quietHours: { timezone: "recipient", noSendAfter: "22:00", resumeAt: "08:30" }
    };
    const r = planStep(step, { ...denverScope, contactTimezone: "America/Chicago" });
    expect(r.ok && r.action.kind === "send_sms" ? r.action.quiet?.timezone : undefined).toBe(
      "America/Chicago"
    );
  });

  it("uses the business zone when a named location left the slot unset", () => {
    // A named locationId whose row is missing, blank, or unreadable leaves
    // locationTimezone unset. Quiet hours, the call window, and the sleep
    // then use the business, not a clinic that was never written into the slot.
    const quiet: FlowStep = {
      id: "x",
      type: "send_sms",
      to: "+16025550100",
      body: "hi",
      quietHours: { timezone: "recipient", noSendAfter: "22:00", resumeAt: "08:30" }
    };
    const businessOnly: StepScope = { vars: {}, businessTimezone };
    const quietPlan = planStep(quiet, businessOnly);
    expect(
      quietPlan.ok && quietPlan.action.kind === "send_sms"
        ? quietPlan.action.quiet?.timezone
        : undefined
    ).toBe("America/New_York");
    const call = planStep(
      {
        id: "call",
        type: "place_ai_call",
        toVar: "lead_phone",
        personaTemplate: "Hi",
        callWindow: { timezone: "recipient", start: "09:00", end: "17:00" }
      } as FlowStep,
      { ...businessOnly, vars: { lead_phone: "+16025550100" } }
    );
    expect(
      call.ok && call.action.kind === "place_ai_call" ? call.action.callWindow?.timezone : undefined
    ).toBe("America/New_York");
    const sleep = planStep(
      { id: "z2", type: "sleep", untilTime: "08:30", timezone: "recipient" } as FlowStep,
      businessOnly
    );
    expect(sleep.ok && sleep.action.kind === "sleep" ? sleep.action.timezone : undefined).toBe(
      "America/New_York"
    );
  });
});


describe("named screenshots and skippable browser steps (planner)", () => {
  it("browse_extract: screenshotName implies screenshot and carries continueOnFailure", () => {
    const plan = planStep(
      {
        id: "lead",
        type: "browse_extract",
        url: "https://portal.example/lead",
        fields: [{ name: "lead_name" }],
        screenshot: false,
        screenshotName: "lead_info",
        continueOnFailure: true
      } as FlowStep,
      { vars: {} }
    );
    expect(plan).toMatchObject({
      ok: true,
      action: {
        kind: "browse",
        screenshot: true,
        screenshotName: "lead_info",
        continueOnFailure: true
      }
    });
  });

  it("browse_extract defaults stay exact when the new fields are absent or off", () => {
    const absent = planStep(
      {
        id: "lead",
        type: "browse_extract",
        url: "https://portal.example/lead",
        fields: [{ name: "lead_name" }]
      } as FlowStep,
      { vars: {} }
    );
    expect(absent.ok && absent.action.kind === "browse" && absent.action.screenshot).toBeUndefined();
    expect(absent.ok && "screenshotName" in absent.action).toBe(false);
    expect(absent.ok && "continueOnFailure" in absent.action).toBe(false);

    const off = planStep(
      {
        id: "lead",
        type: "browse_extract",
        url: "https://portal.example/lead",
        fields: [{ name: "lead_name" }],
        screenshot: false,
        continueOnFailure: false
      } as FlowStep,
      { vars: {} }
    );
    expect(off.ok && off.action.kind === "browse" && off.action.screenshot).toBe(false);
    expect(off.ok && "continueOnFailure" in off.action).toBe(false);
  });

  it("browse_action: screenshotName implies screenshot and carries continueOnFailure", () => {
    const plan = planStep(
      {
        id: "houses",
        type: "browse_action",
        url: "https://portal.example/lead",
        actions: [{ kind: "click_text", target: "Homes they may like" }],
        screenshotName: "houses",
        continueOnFailure: true
      } as FlowStep,
      { vars: {} }
    );
    expect(plan).toMatchObject({
      ok: true,
      action: {
        kind: "browse_action",
        screenshot: true,
        screenshotName: "houses",
        continueOnFailure: true
      }
    });

    const plain = planStep(
      {
        id: "houses",
        type: "browse_action",
        url: "https://portal.example/lead",
        actions: [{ kind: "click_text", target: "Homes they may like" }],
        continueOnFailure: false
      } as FlowStep,
      { vars: {} }
    );
    expect(plain.ok && plain.action.kind === "browse_action" && plain.action.screenshot).toBe(false);
    expect(plain.ok && "screenshotName" in plain.action).toBe(false);
    expect(plain.ok && "continueOnFailure" in plain.action).toBe(false);
  });

  it("send_sms carries attachScreenshots on a send and on the no-recipient skip", () => {
    const step = {
      id: "txt",
      type: "send_sms",
      to: "{{vars.lead_phone}}",
      body: "New buyer lead",
      attachScreenshots: ["lead_info", "houses"]
    } as FlowStep;
    const sent = planStep(step, { vars: { lead_phone: "+15555550123" } });
    expect(sent).toMatchObject({
      ok: true,
      action: { kind: "send_sms", attachScreenshots: ["lead_info", "houses"] }
    });
    const skipped = planStep(step, { vars: {} });
    expect(skipped).toMatchObject({
      ok: true,
      action: {
        kind: "send_sms",
        skipReason: "no_recipient_phone",
        attachScreenshots: ["lead_info", "houses"]
      }
    });
  });

  it("send_email carries attachScreenshots on a send and on the no-recipient skip", () => {
    const step = {
      id: "mail",
      type: "send_email",
      to: "{{vars.lead_email}}",
      subject: "New buyer lead",
      body: "Screenshots attached",
      attachScreenshots: "all"
    } as FlowStep;
    expect(planStep(step, { vars: { lead_email: "agent@example.com" } })).toMatchObject({
      ok: true,
      action: { kind: "send_email", attachScreenshots: "all" }
    });
    expect(planStep(step, { vars: {} })).toMatchObject({
      ok: true,
      action: { kind: "send_email", skipReason: "no_recipient_email", attachScreenshots: "all" }
    });
  });

  it("notify_lead_owner carries attachScreenshots", () => {
    const plan = planStep(
      {
        id: "own",
        type: "notify_lead_owner",
        message: "New buyer lead",
        attachScreenshots: ["houses"]
      } as FlowStep,
      { vars: {} }
    );
    expect(plan).toMatchObject({
      ok: true,
      action: { kind: "notify_lead_owner", attachScreenshots: ["houses"] }
    });
  });

  it("route_to_team carries offer and owner-direct attach lists only with a complete owner rule", () => {
    const base = {
      id: "route",
      type: "route_to_team",
      offerTemplate: "New buyer lead, reply 1 to claim",
      ownerFallbackTemplate: "No one claimed the lead",
      attachScreenshots: ["lead_info", "more_info", "houses"]
    };
    const complete = planStep(
      {
        ...base,
        ownerDirectWhen: { var: "price_band", equals: "over_1m" },
        ownerDirectTemplate: "Kept for you",
        ownerDirectAttachScreenshots: ["lead_info", "houses"]
      } as FlowStep,
      { vars: {} }
    );
    expect(complete).toMatchObject({
      ok: true,
      action: {
        kind: "route_to_team",
        attachScreenshots: ["lead_info", "more_info", "houses"],
        ownerDirectAttachScreenshots: ["lead_info", "houses"]
      }
    });

    for (const extra of [
      { ownerDirectAttachScreenshots: ["lead_info"] },
      {
        ownerDirectWhen: { var: "price_band", equals: "over_1m" },
        ownerDirectAttachScreenshots: ["lead_info"]
      },
      { ownerDirectTemplate: "Kept for you", ownerDirectAttachScreenshots: ["lead_info"] }
    ]) {
      const plan = planStep({ ...base, ...extra } as FlowStep, { vars: {} });
      expect(plan.ok && plan.action.kind === "route_to_team").toBe(true);
      expect(plan.ok && "ownerDirectAttachScreenshots" in plan.action).toBe(false);
      expect(plan).toMatchObject({
        ok: true,
        action: { attachScreenshots: ["lead_info", "more_info", "houses"] }
      });
    }
  });

  it("browserStepFailureOutcome fails by default and skips only on opt-in", () => {
    expect(browserStepFailureOutcome(false, "login failed")).toEqual({
      kind: "fail",
      error: "login failed"
    });
    expect(
      browserStepFailureOutcome(false, "login failed", { screenshot_path: "biz/run/fail.jpg" })
    ).toEqual({
      kind: "fail",
      error: "login failed",
      result: { screenshot_path: "biz/run/fail.jpg" }
    });
    expect(browserStepFailureOutcome(true, "login failed")).toEqual({
      kind: "ok",
      skipped: true,
      result: { skipped: "browser_failed", error: "login failed" }
    });
    expect(
      browserStepFailureOutcome(true, "login failed", {
        screenshot_path: "biz/run/fail.jpg",
        skipped: "stale",
        error: "stale"
      })
    ).toEqual({
      kind: "ok",
      skipped: true,
      result: {
        screenshot_path: "biz/run/fail.jpg",
        skipped: "browser_failed",
        error: "login failed"
      }
    });
  });
});
