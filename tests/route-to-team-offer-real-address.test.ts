import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderTemplate } from "../supabase/functions/_shared/ai_flows/engine";
import { planStep } from "../supabase/functions/_shared/ai_flows/steps";

// Amy 621a5b0d, Dec 2 6:19 PM MST: three team offers for one seller lead
// read "came back on the AI follow-up sequence about selling your home in
// the area (source: ReferralExchange)", even though the same offer's next
// line had the real street address. The template in flow 9c1dbf7f is
// "about {{vars.lead_intent}} in {{vars.lead_city}}", and lead_city is the
// extractor sentinel "the area". #2391 made send_sms and send_email render
// with collapseEmpty, so a sentinel location drops its preposition phrase
// there. Team offer templates were not covered. This PR renders every
// team-facing template of route_to_team with the same collapseEmpty rule,
// and when the city var is a sentinel and the run has a real lead_address
// (or property_address), the city from that address is used instead.

const OFFER_TEMPLATE =
  "came back on the AI follow-up sequence about {{vars.lead_intent}} in {{vars.lead_city}} (source: ReferralExchange)";

const REAL_ADDRESS = "123 Example St, Mesa, AZ 85201";

function offerVars(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    vars: {
      lead_intent: "selling your home",
      lead_city: "the area",
      ...extra
    }
  };
}

const SENTINELS = ["the area", "in the area", "unknown", "none", "The Area"];

describe("route_to_team offer uses the real address city", () => {
  it.each(SENTINELS)(
    "sentinel city %p with a real address reads 'in Mesa'",
    (leadCity) => {
      expect(
        renderTemplate(
          OFFER_TEMPLATE,
          offerVars({ lead_city: leadCity, lead_address: REAL_ADDRESS }),
          { collapseEmpty: true }
        )
      ).toBe(
        "came back on the AI follow-up sequence about selling your home in Mesa (source: ReferralExchange)"
      );
    }
  );

  it.each(SENTINELS)("sentinel city %p with no address drops the phrase", (leadCity) => {
    expect(
      renderTemplate(OFFER_TEMPLATE, offerVars({ lead_city: leadCity }), { collapseEmpty: true })
    ).toBe("came back on the AI follow-up sequence about selling your home (source: ReferralExchange)");
  });

  it("a real city renders unchanged, even with an address on the run", () => {
    expect(
      renderTemplate(
        OFFER_TEMPLATE,
        offerVars({ lead_city: "Phoenix", lead_address: REAL_ADDRESS }),
        { collapseEmpty: true }
      )
    ).toBe(
      "came back on the AI follow-up sequence about selling your home in Phoenix (source: ReferralExchange)"
    );
  });

  it("reads the city from a coarse address too", () => {
    expect(
      renderTemplate(
        OFFER_TEMPLATE,
        offerVars({ lead_city: "the area", lead_address: "Mesa, AZ 85201" }),
        { collapseEmpty: true }
      )
    ).toContain("in Mesa");
  });

  it("reads the city from property_address when lead_address is absent", () => {
    expect(
      renderTemplate(
        OFFER_TEMPLATE,
        offerVars({ lead_city: "unknown", property_address: "456 Oak Ave, Tempe, AZ 85281" }),
        { collapseEmpty: true }
      )
    ).toContain("in Tempe");
  });

  it("reads the city when the address has no ZIP, or a trailing country", () => {
    expect(
      renderTemplate(
        OFFER_TEMPLATE,
        offerVars({ lead_city: "the area", lead_address: "123 Example St, Mesa, AZ" }),
        { collapseEmpty: true }
      )
    ).toContain("in Mesa");
    expect(
      renderTemplate(
        OFFER_TEMPLATE,
        offerVars({ lead_city: "the area", lead_address: "123 Example St, Mesa, AZ 85201, USA" }),
        { collapseEmpty: true }
      )
    ).toContain("in Mesa");
  });

  it("drops the phrase when the address has no parseable city", () => {
    // A street with no city segment, and a sentinel address, carry no city.
    expect(
      renderTemplate(
        OFFER_TEMPLATE,
        offerVars({ lead_city: "the area", lead_address: "123 Example St, Suite 200" }),
        { collapseEmpty: true }
      )
    ).toBe("came back on the AI follow-up sequence about selling your home (source: ReferralExchange)");
    expect(
      renderTemplate(
        OFFER_TEMPLATE,
        offerVars({ lead_city: "the area", lead_address: "none" }),
        { collapseEmpty: true }
      )
    ).toBe("came back on the AI follow-up sequence about selling your home (source: ReferralExchange)");
    expect(
      renderTemplate(
        OFFER_TEMPLATE,
        offerVars({ lead_city: "the area", lead_address: "123 Example St" }),
        { collapseEmpty: true }
      )
    ).toBe("came back on the AI follow-up sequence about selling your home (source: ReferralExchange)");
  });

  it("uses the city composed from city/state/zip vars when no street is on file", () => {
    expect(
      renderTemplate(
        OFFER_TEMPLATE,
        offerVars({ lead_city: "the area", city: "Mesa", lead_state: "AZ", lead_zip: "85201" }),
        { collapseEmpty: true }
      )
    ).toContain("in Mesa");
  });

  it("a bare sentinel with no preposition keeps #2391 behavior, even with an address", () => {
    // A sentinel that is the whole value, not a location phrase, renders
    // literally ("Details: the area"), exactly like #2391's "Details: none".
    expect(
      renderTemplate(
        "Details: {{vars.lead_city}}",
        offerVars({ lead_city: "the area", lead_address: REAL_ADDRESS }),
        { collapseEmpty: true }
      )
    ).toBe("Details: the area");
  });

  it("only city placeholders get the address city; other sentinels still drop", () => {
    expect(
      renderTemplate(
        "your move in {{vars.lead_notes}}",
        offerVars({ lead_notes: "the area", lead_address: REAL_ADDRESS }),
        { collapseEmpty: true }
      )
    ).toBe("your move");
  });

  it("does not change non-collapseEmpty rendering, address or not", () => {
    expect(
      renderTemplate(OFFER_TEMPLATE, offerVars({ lead_city: "the area", lead_address: REAL_ADDRESS }))
    ).toBe(
      "came back on the AI follow-up sequence about selling your home in the area (source: ReferralExchange)"
    );
  });
});

// NCPO follow-up (Dec 3, message 86417bab): Test Suite failed in CI on
// coverage only (statements 99.99%, branches 99.99% vs the 100% threshold).
// These made-up cases run the uncovered paths in cityForSentinelCityVar
// (lead_alert_header.ts) and the vars ?? {} branch in renderTemplate
// (engine.ts). Every case pins behavior: an address with no city drops the
// phrase, a real city still reads "in <city>".
describe("cityForSentinelCityVar coverage paths", () => {
  it("an address that is only a country drops the phrase", () => {
    for (const address of ["USA", "U.S.A.", "United States"]) {
      expect(
        renderTemplate(
          OFFER_TEMPLATE,
          offerVars({ lead_city: "the area", lead_address: address }),
          { collapseEmpty: true }
        )
      ).toBe(
        "came back on the AI follow-up sequence about selling your home (source: ReferralExchange)"
      );
    }
  });

  it("an address that is only a state or ZIP drops the phrase", () => {
    for (const address of ["AZ 85201", "AZ"]) {
      expect(
        renderTemplate(
          OFFER_TEMPLATE,
          offerVars({ lead_city: "the area", lead_address: address }),
          { collapseEmpty: true }
        )
      ).toBe(
        "came back on the AI follow-up sequence about selling your home (source: ReferralExchange)"
      );
    }
  });

  it("a state or ZIP with a trailing country and no city drops the phrase", () => {
    // After stripping the trailing country, the state/ZIP strip leaves
    // nothing, so there is no city to print.
    for (const address of ["AZ 85201, USA", "AZ, USA"]) {
      expect(
        renderTemplate(
          OFFER_TEMPLATE,
          offerVars({ lead_city: "the area", lead_address: address }),
          { collapseEmpty: true }
        )
      ).toBe(
        "came back on the AI follow-up sequence about selling your home (source: ReferralExchange)"
      );
    }
  });

  it("a city part that is itself a sentinel drops the phrase", () => {
    expect(
      renderTemplate(
        OFFER_TEMPLATE,
        offerVars({ lead_city: "the area", lead_address: "123 Example St, the area, AZ 85201" }),
        { collapseEmpty: true }
      )
    ).toBe(
      "came back on the AI follow-up sequence about selling your home (source: ReferralExchange)"
    );
  });

  it("an address with a state and no ZIP still reads the city", () => {
    expect(
      renderTemplate(
        OFFER_TEMPLATE,
        offerVars({ lead_city: "the area", lead_address: "123 Example St, Mesa, AZ" }),
        { collapseEmpty: true }
      )
    ).toContain("in Mesa");
  });

  it("an address with a state, ZIP, and trailing country still reads the city", () => {
    expect(
      renderTemplate(
        OFFER_TEMPLATE,
        offerVars({ lead_city: "the area", lead_address: "123 Example St, Mesa, AZ 85201, USA" }),
        { collapseEmpty: true }
      )
    ).toContain("in Mesa");
  });

  it("a bare lead_city sentinel with no vars drops the phrase", () => {
    // No vars object on the scope at all, so renderTemplate passes {} to
    // cityForSentinelCityVar; with no address the phrase still drops.
    expect(
      renderTemplate("selling in {{lead_city}}", { lead_city: "the area" }, { collapseEmpty: true })
    ).toBe("selling");
  });
});

// NCPO follow-up (Dec 3, message 4be2071d): cityForSentinelCityVar only
// peeled a trailing comma segment when that whole segment was exactly
// "ST 12345" or "ST", so an address that keeps city and state in one
// segment ("72 Farnsworth Drive, Mesa AZ 85209") dropped the phrase even
// though the city was in the address. These made-up cases pin the fix: a
// last segment like "Mesa AZ 85209" or "Mesa AZ" peels the trailing state
// or ZIP and returns the city.
describe("cityForSentinelCityVar single-segment city and state", () => {
  it("a last segment holding city, state, and ZIP reads the city", () => {
    for (const [address, city] of [
      ["100 Example Ave, Mesa AZ 85209", "Mesa"],
      ["72 Farnsworth Drive, Mesa AZ 85209", "Mesa"],
      ["3075 East Agritopia Loop North, Gilbert AZ 85296", "Gilbert"]
    ] as const) {
      expect(
        renderTemplate(
          OFFER_TEMPLATE,
          offerVars({ lead_city: "the area", lead_address: address }),
          { collapseEmpty: true }
        )
      ).toBe(
        `came back on the AI follow-up sequence about selling your home in ${city} (source: ReferralExchange)`
      );
    }
  });

  it("a last segment holding city, state, and ZIP with a trailing country reads the city", () => {
    expect(
      renderTemplate(
        OFFER_TEMPLATE,
        offerVars({ lead_city: "the area", lead_address: "50 Oak Rd, Gilbert AZ 85296, USA" }),
        { collapseEmpty: true }
      )
    ).toContain("in Gilbert");
  });

  it("a last segment holding city and state with no ZIP reads the city, not the state", () => {
    expect(
      renderTemplate(
        OFFER_TEMPLATE,
        offerVars({ lead_city: "the area", lead_address: "9 Pine St, Tempe AZ" }),
        { collapseEmpty: true }
      )
    ).toBe(
      "came back on the AI follow-up sequence about selling your home in Tempe (source: ReferralExchange)"
    );
  });

  it("comma-separated city, state, and ZIP still read the city", () => {
    for (const address of ["123 Example St, Mesa, AZ 85201", "123 Example St, Mesa, AZ"]) {
      expect(
        renderTemplate(
          OFFER_TEMPLATE,
          offerVars({ lead_city: "the area", lead_address: address }),
          { collapseEmpty: true }
        )
      ).toContain("in Mesa");
    }
  });

  it("a street-only last segment still drops the phrase", () => {
    expect(
      renderTemplate(
        OFFER_TEMPLATE,
        offerVars({ lead_city: "the area", lead_address: "123 Example St, Suite 200" }),
        { collapseEmpty: true }
      )
    ).toBe(
      "came back on the AI follow-up sequence about selling your home (source: ReferralExchange)"
    );
  });
});

// NCPO follow-up round 3 (Dec 3, message f028cb9f): TRAILING_STATE_ZIP
// ran on the last remaining segment even after STATE_ZIP or STATE_ONLY
// already peeled a separate state segment, so an already-isolated city
// whose last word is two letters was truncated ("St Jo" became "St").
// The trailing peel now applies only when the last comma segment was not
// already recognized as a whole-segment state or state+ZIP.
describe("cityForSentinelCityVar leaves an already-isolated city alone", () => {
  it("a comma-separated state segment leaves a two-letter city word alone", () => {
    for (const address of ["100 Main St, St Jo, TX 76246", "100 Main St, St Jo, TX"]) {
      expect(
        renderTemplate(
          OFFER_TEMPLATE,
          offerVars({ lead_city: "the area", lead_address: address }),
          { collapseEmpty: true }
        )
      ).toBe(
        "came back on the AI follow-up sequence about selling your home in St Jo (source: ReferralExchange)"
      );
    }
  });

  it("existing same-segment and comma-separated cases still read the city", () => {
    for (const [address, city] of [
      ["100 Example Ave, Mesa AZ 85209", "Mesa"],
      ["9 Pine St, Tempe AZ", "Tempe"],
      ["123 Example St, Mesa, AZ 85201", "Mesa"]
    ] as const) {
      expect(
        renderTemplate(
          OFFER_TEMPLATE,
          offerVars({ lead_city: "the area", lead_address: address }),
          { collapseEmpty: true }
        )
      ).toContain(`in ${city}`);
    }
  });

  it("a street-only last segment still drops the phrase", () => {
    expect(
      renderTemplate(
        OFFER_TEMPLATE,
        offerVars({ lead_city: "the area", lead_address: "123 Example St, Suite 200" }),
        { collapseEmpty: true }
      )
    ).toBe(
      "came back on the AI follow-up sequence about selling your home (source: ReferralExchange)"
    );
  });
});

describe("route_to_team render paths share the same rendering", () => {
  it("multi-agent offer scope (agent + deadline) reads the address city", () => {
    const scope = {
      vars: {
        lead_intent: "selling your home",
        lead_city: "the area",
        lead_address: REAL_ADDRESS
      },
      agent: { name: "Pat Example", phone: "+15550111222" },
      offer: { deadline: "9:00 AM" }
    };
    expect(renderTemplate(OFFER_TEMPLATE, scope, { collapseEmpty: true })).toContain("in Mesa");
  });

  it("solo-owner scope (agent only) reads the address city", () => {
    const scope = {
      vars: {
        lead_intent: "selling your home",
        lead_city: "unknown",
        lead_address: REAL_ADDRESS
      },
      agent: { name: "Pat Example", phone: "+15550111222" }
    };
    expect(renderTemplate(OFFER_TEMPLATE, scope, { collapseEmpty: true })).toContain("in Mesa");
  });

  it("owner-fallback scope (plain run vars) reads the address city", () => {
    expect(
      renderTemplate(
        "No one claimed it. {{vars.lead_name}} is selling your home in {{vars.lead_city}}.",
        {
          vars: {
            lead_name: "Pat Example",
            lead_city: "the area",
            lead_address: REAL_ADDRESS
          }
        },
        { collapseEmpty: true }
      )
    ).toBe("No one claimed it. Pat Example is selling your home in Mesa.");
  });

  it("deadline-reminder details template reads the address city", () => {
    expect(
      renderTemplate(
        "Lead type: seller\nSelling in {{vars.lead_city}}",
        { vars: { lead_city: "none", lead_address: REAL_ADDRESS } },
        { collapseEmpty: true }
      )
    ).toBe("Lead type: seller\nSelling in Mesa");
  });
});

describe("warm_call offerTemplate (steps.ts render site)", () => {
  it("plans 'in Mesa' for a sentinel city with a real address", () => {
    const plan = planStep(
      {
        id: "s1",
        type: "warm_call",
        phoneVar: "lead_phone",
        nameVar: "lead_name",
        offerTemplate: "about {{vars.lead_intent}} in {{vars.lead_city}}"
      } as never,
      {
        vars: {
          lead_phone: "+16025550100",
          lead_name: "Pat Example",
          lead_intent: "selling your home",
          lead_city: "the area",
          lead_address: REAL_ADDRESS
        }
      }
    );
    expect(plan.ok).toBe(true);
    const action = (plan as { action: { kind: string; offerBody: string } }).action;
    expect(action.kind).toBe("warm_call");
    expect(action.offerBody).toBe("about selling your home in Mesa");
  });

  it("plans the phrase dropped for a sentinel city with no address", () => {
    const plan = planStep(
      {
        id: "s1",
        type: "warm_call",
        phoneVar: "lead_phone",
        nameVar: "lead_name",
        offerTemplate: "about {{vars.lead_intent}} in {{vars.lead_city}}"
      } as never,
      {
        vars: {
          lead_phone: "+16025550100",
          lead_name: "Pat Example",
          lead_intent: "selling your home",
          lead_city: "the area"
        }
      }
    );
    expect(plan.ok).toBe(true);
    const action = (plan as { action: { offerBody: string } }).action;
    expect(action.offerBody).toBe("about selling your home");
  });
});

// The worker entry is Deno code the vitest suite cannot import, so the
// route_to_team render sites are pinned structurally: every render of a
// team-facing template in the worker must pass collapseEmpty.
function workerRenderCalls(src: string): { template: string; call: string }[] {
  const calls: { template: string; call: string }[] = [];
  const needle = "renderTemplate(";
  let idx = 0;
  while (true) {
    const start = src.indexOf(needle, idx);
    if (start === -1) break;
    let depth = 0;
    let i = start + needle.length - 1;
    let quote: string | null = null;
    let escaped = false;
    let lineComment = false;
    for (; i < src.length; i++) {
      const ch = src[i];
      if (lineComment) {
        if (ch === "\n") lineComment = false;
        continue;
      }
      if (quote) {
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === "\\") {
          escaped = true;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "/" && src[i + 1] === "/") {
        lineComment = true;
        i++;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) break;
      }
    }
    const call = src.slice(start, i + 1);
    const m = call.match(/renderTemplate\(\s*([\w.]+)/);
    if (m) calls.push({ template: m[1], call });
    idx = i + 1;
  }
  return calls;
}

const ROUTE_TEMPLATES = new Set([
  "action.offerTemplate",
  "action.ownerFallbackTemplate",
  "action.claimedNotifyTemplate",
  "action.ownerDirectTemplate",
  "config.detailsTemplate"
]);

describe("worker renders every route_to_team template with collapseEmpty", () => {
  const workerSrc = readFileSync(
    join(__dirname, "..", "supabase/functions/ai-flow-worker/index.ts"),
    "utf8"
  );
  const routeCalls = workerRenderCalls(workerSrc).filter((c) => ROUTE_TEMPLATES.has(c.template));

  it("finds all fifteen route_to_team template render sites", () => {
    // Auto-assign FYI, single offer, solo owner, broadcast fan-out,
    // owner-assign FYI (5 offerTemplate); release
    // notice + owner fallback (2 ownerFallbackTemplate); claim SMS,
    // claim email, auto-assign owner notice, auto-assign email,
    // owner-assign claim notice (5 claimedNotifyTemplate); owner-direct
    // alert + owner-direct nudge timeout (2 ownerDirectTemplate);
    // reminder details (1 detailsTemplate).
    expect(routeCalls.length).toBe(15);
  });

  it.each(
    [
      "action.offerTemplate",
      "action.ownerFallbackTemplate",
      "action.claimedNotifyTemplate",
      "action.ownerDirectTemplate",
      "config.detailsTemplate"
    ] as const
  )("every %p render passes collapseEmpty", (template) => {
    const calls = routeCalls.filter((c) => c.template === template);
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c.call).toContain("collapseEmpty: true");
    }
  });
});

describe("steps.ts render sites", () => {
  const stepsSrc = readFileSync(
    join(__dirname, "..", "supabase/functions/_shared/ai_flows/steps.ts"),
    "utf8"
  );

  it("warm_call offerTemplate renders with collapseEmpty", () => {
    expect(stepsSrc).toContain("renderTemplate(step.offerTemplate, scope, { collapseEmpty: true })");
  });

  it("claimedNotifyEmail (a templated address, not copy) stays plain", () => {
    expect(stepsSrc).not.toContain(
      "renderTemplate(step.claimedNotifyEmail, scope, { collapseEmpty: true })"
    );
  });
});
