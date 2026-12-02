import { describe, expect, it } from "vitest";
import { renderTemplate } from "../supabase/functions/_shared/ai_flows/engine";
import { planStep } from "../supabase/functions/_shared/ai_flows/steps";

// Amy 621a5b0d: 25 texts since Nov 21 contain "in the area", latest Dec 1
// 8:36 AM ("following up again on your move in the area"). Flow 9c1dbf7f's
// extract_text field lead_city says "If it does not say, answer exactly:
// the area", and templates interpolate it. The platform must not print that
// filler: when a template variable resolves to a known placeholder sentinel,
// the sentence renders without that phrase.

const SENTINELS = [
  "the area",
  "in the area",
  "unknown",
  "none",
  "not given",
  "The Area",
  // NCPO fix brief 16 (Dec 2): more filler phrasings are sentinels too.
  "nearby",
  "around your neighborhood",
  "your area",
  "around here",
  "your neighborhood",
  "the neighborhood",
  "this area",
  "that area"
];

describe("no in-the-area filler", () => {
  it.each(SENTINELS)(
    "renders 'your move' when lead_city is the sentinel %p",
    (leadCity) => {
      expect(
        renderTemplate("your move in {{vars.lead_city}}", { vars: { lead_city: leadCity } }, { collapseEmpty: true })
      ).toBe("your move");
    }
  );

  it("renders a real city normally", () => {
    expect(
      renderTemplate("your move in {{vars.lead_city}}", { vars: { lead_city: "Phoenix" } }, { collapseEmpty: true })
    ).toBe("your move in Phoenix");
    expect(
      renderTemplate("your move in {{vars.lead_city}}", { vars: { lead_city: "Scottsdale" } }, { collapseEmpty: true })
    ).toBe("your move in Scottsdale");
    expect(
      renderTemplate("your move in {{vars.lead_city}}", { vars: { lead_city: "Mesa" } }, { collapseEmpty: true })
    ).toBe("your move in Mesa");
  });

  it("matches new sentinels with trim and lowercase", () => {
    // isSentinel trims and lowercases before the set lookup, so a filler
    // with surrounding whitespace or shouting case still drops the phrase.
    expect(
      renderTemplate("your move in {{vars.lead_city}}", { vars: { lead_city: "  Nearby  " } }, { collapseEmpty: true })
    ).toBe("your move");
    expect(
      renderTemplate("your move in {{vars.lead_city}}", { vars: { lead_city: "YOUR AREA" } }, { collapseEmpty: true })
    ).toBe("your move");
    expect(
      renderTemplate("your move in {{vars.lead_city}}", { vars: { lead_city: "  This Area " } }, { collapseEmpty: true })
    ).toBe("your move");
  });

  it("drops the phrase for a missing city too", () => {
    expect(
      renderTemplate("your move in {{vars.lead_city}}", { vars: { lead_city: "" } }, { collapseEmpty: true })
    ).toBe("your move");
    expect(
      renderTemplate("your move in {{vars.lead_city}}", { vars: {} }, { collapseEmpty: true })
    ).toBe("your move");
  });

  it("drops other location prepositions before a sentinel", () => {
    expect(
      renderTemplate("Meet at {{vars.lead_city}}", { vars: { lead_city: "the area" } }, { collapseEmpty: true })
    ).toBe("Meet");
    expect(
      renderTemplate(
        "I'm calling from {{vars.lead_city}} today",
        { vars: { lead_city: "unknown" } },
        { collapseEmpty: true }
      )
    ).toBe("I'm calling today");
    expect(
      renderTemplate("Meet at {{vars.lead_city}}", { vars: { lead_city: "Tempe" } }, { collapseEmpty: true })
    ).toBe("Meet at Tempe");
  });

  it("keeps a bare sentinel with no preposition (Details: none)", () => {
    // A sentinel that is the whole value, not a location phrase, is a
    // meaningful statement ("no notes"), and the Meta lead owner brief
    // relies on it rendering literally.
    expect(
      renderTemplate("Details: {{vars.lead_notes}}", { vars: { lead_notes: "none" } }, { collapseEmpty: true })
    ).toBe("Details: none");
  });

  it("does not change non-collapseEmpty rendering", () => {
    // collapseEmpty is the human-facing message path only; every other
    // caller keeps byte-identical behavior, sentinel included.
    expect(renderTemplate("your move in {{vars.lead_city}}", { vars: { lead_city: "the area" } })).toBe(
      "your move in the area"
    );
  });

  it("send_sms plans 'following up again on your move' for a sentinel city", () => {
    const plan = planStep(
      {
        id: "s1",
        type: "send_sms",
        to: "{{vars.lead_phone}}",
        body: "following up again on your move in {{vars.lead_city}}"
      } as never,
      { vars: { lead_phone: "+16025550100", lead_city: "the area" } }
    );
    expect(plan.ok).toBe(true);
    const action = (plan as { action: { kind: string; to: string; body: string } }).action;
    expect(action.kind).toBe("send_sms");
    expect(action.to).toBe("+16025550100");
    expect(action.body).toBe("following up again on your move");
  });

  it("send_sms plans the city normally for a real city", () => {
    const plan = planStep(
      {
        id: "s1",
        type: "send_sms",
        to: "{{vars.lead_phone}}",
        body: "following up again on your move in {{vars.lead_city}}"
      } as never,
      { vars: { lead_phone: "+16025550100", lead_city: "Phoenix" } }
    );
    expect(plan.ok).toBe(true);
    const action = (plan as { action: { body: string } }).action;
    expect(action.body).toBe("following up again on your move in Phoenix");
  });

  it("send_email plans 'following up again on your move' for a sentinel city", () => {
    const plan = planStep(
      {
        id: "s1",
        type: "send_email",
        to: "{{vars.lead_email}}",
        subject: "Following up",
        body: "following up again on your move in {{vars.lead_city}}"
      } as never,
      { vars: { lead_email: "lead@example.com", lead_city: "the area" } }
    );
    expect(plan.ok).toBe(true);
    const action = (plan as { action: { body: string } }).action;
    expect(action.body).toBe("following up again on your move");
  });

  it("send_email plans the city normally for a real city", () => {
    const plan = planStep(
      {
        id: "s1",
        type: "send_email",
        to: "{{vars.lead_email}}",
        subject: "Following up",
        body: "following up again on your move in {{vars.lead_city}}"
      } as never,
      { vars: { lead_email: "lead@example.com", lead_city: "Phoenix" } }
    );
    expect(plan.ok).toBe(true);
    const action = (plan as { action: { body: string } }).action;
    expect(action.body).toBe("following up again on your move in Phoenix");
  });
});
