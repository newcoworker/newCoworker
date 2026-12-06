/**
 * Gate the Clever accept email on parsed name, address and price
 * (scripts/oneshot/amy-clever-accept-gate.ts).
 *
 * Dec 3 10:45 AM MST, Amy got "QT, Clever" with body "New Clever lead
 * accepted: () Address: Price: none": run a6462eac step 3 browse_extract
 * returned lead_name "", lead_address "", price "none" on the
 * agents-beta.listwithclever.com invitation page, yet step 34 qt_email went
 * out. The accept email must not go out when the page parsed empty.
 *
 * The gate is a branch wrapping qt_email. A single `when` cannot express it:
 * qt_email needs lead_name non-empty AND (lead_address non-empty OR price
 * present), and one condition covers one var and one operator, so the OR
 * forks qt_email into two leaves. The second leaf is a CLONE of qt_email
 * (id qt_email_no_address) with the same to/subject/body, and the test pins
 * the two copies identical except for the id. When details are missing the
 * owner gets a notify_owner alert carrying the invitation link instead.
 *
 * The beta page itself is not fixed here: agents-beta.listwithclever.com
 * appears nowhere in the codebase, the render login is generic (form shape,
 * not host), and there is no host allowlist to add the beta host to. The
 * empty parse is consistent with the beta invitation page rendering a shell
 * without the contact card (the session set on agents.listwithclever.com
 * does not necessarily carry to the beta host, or the single-use magic link
 * was already consumed). The gate is what makes that case safe whatever the
 * cause: no details, no accept email, an alert with the link instead.
 */
import { describe, expect, it } from "vitest";
import {
  ALERT_NO_ADDRESS_PRICE_BLANK_STEP_ID,
  ALERT_NO_ADDRESS_PRICE_STEP_ID,
  ALERT_NO_NAME_NA_STEP_ID,
  ALERT_NO_NAME_NONE_STEP_ID,
  ALERT_NO_NAME_STEP_ID,
  ALERT_NO_NAME_UNKNOWN_STEP_ID,
  ADDRESS_GATE_STEP_ID,
  GATE_STEP_ID,
  PRICE_GATE_STEP_ID,
  QT_EMAIL_NO_ADDRESS_STEP_ID,
  QT_EMAIL_STEP_ID,
  SENTINEL_NAME_VALUES,
  alertMessage,
  alreadyPatched,
  inFlightRunsOrThrow,
  patchAcceptGate,
  revertAcceptGate,
  runsParkedOnStep
} from "../scripts/oneshot/amy-clever-accept-gate";
import { walkSteps } from "../scripts/oneshot/amy-clever-lead-type";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import {
  RESUME_STEP_ID_VAR,
  branchChoiceVar,
  chooseBranchArm,
  flattenSteps,
  isOnActivePath
} from "../supabase/functions/_shared/ai_flows/branching";
import type { FlowStep as EngineFlowStep } from "../supabase/functions/_shared/ai_flows/types";

type Step = Record<string, unknown> & { id: string; type: string };
type Def = { version: number; trigger: unknown; steps: Step[] };

/** The live Clever Accept shape at the points this gate depends on. */
function fixture(): Def {
  return {
    version: 1,
    trigger: {
      channel: "sms",
      correlationWindowMinutes: 15,
      conditions: [{ type: "has_url" }, { type: "contains", value: "Clever referral" }]
    },
    steps: [
      { id: "url", type: "extract_url", saveAs: "lead_url" },
      {
        id: "accept",
        type: "browse_action",
        urlVar: "lead_url",
        auth: { integrationLabel: "Clever" },
        actions: [
          { kind: "click_text", target: "Accept" },
          { kind: "click_text_while_present", target: "Next" }
        ],
        skipWhenText: "already been claimed"
      },
      {
        id: "read_details",
        type: "browse_extract",
        urlVar: "lead_url",
        auth: { integrationLabel: "Clever" },
        skipWhenText: "already been claimed",
        fields: [
          { name: "lead_name", description: "The seller's full name from the contact card" },
          { name: "lead_phone", description: "The seller's mobile phone from the contact card" },
          { name: "lead_email", description: "The seller's email address from the contact card" },
          {
            name: "lead_address",
            description: "The property street address from the contact card"
          },
          {
            name: "price",
            description:
              "The estimated home value or price shown on the lead page (e.g. $425,000). " +
              "If no value is shown, answer exactly: none"
          },
          {
            name: "price_band",
            description: "Answer exactly one lowercase token: over_1m or under_1m."
          },
          { name: "price_gate", description: "team or ai" },
          { name: "price_digits", description: "digits" }
        ],
        screenshot: true
      },
      {
        id: "clever_price_lt_1m",
        type: "math",
        operation: "less_than",
        left: "{{vars.price_digits}}",
        right: "1000000",
        saveAs: "price_under_1m"
      },
      {
        id: "save_contact",
        type: "upsert_customer",
        phoneVar: "lead_phone",
        nameVar: "lead_name",
        emailVar: "lead_email"
      },
      {
        id: QT_EMAIL_STEP_ID,
        type: "send_email",
        to: "redacted01@example.com",
        subject: "{{vars.lead_name}} QT, Clever",
        body:
          "New Clever lead accepted: {{vars.lead_name}} ({{vars.lead_phone}}) {{vars.lead_email}}\n" +
          "Address: {{vars.lead_address}}\n" +
          "Price: {{vars.price}}\n" +
          "Lead source: Clever (listwithclever.com)\n\n" +
          "Full lead details:\n{{trigger.windowText}}\n\nQT attached.",
        attachScreenshot: true
      },
      {
        id: "route",
        type: "route_to_team",
        when: { var: "price_gate", notEquals: "ai" },
        agentNames: ["Gabrielle Mota", "Amy Laidlaw", "Dave Lane"],
        offerTemplate: "New Clever lead: {{vars.lead_name}}\nReply 1 to claim.",
        ownerDirectWhen: { var: "price_under_1m", equals: "no" },
        ownerDirectTemplate: "HIGH DOLLAR CLEVER LEAD",
        responseMinutes: 10,
        ownerFallbackTemplate: "No agent claimed the Clever lead {{vars.lead_name}}"
      },
      { id: "notify", type: "notify_owner", message: "Clever lead: {{vars.lead_name}}" }
    ]
  };
}

/** The qt_email step as the fixture defines it, for byte-for-byte checks. */
function qtEmailStep(): Step {
  return fixture().steps.find((s) => s.id === QT_EMAIL_STEP_ID)!;
}

/**
 * The step ids the worker's flat execution would actually run for these
 * vars, simulated with the REAL branching engine: flatten the definition,
 * evaluate each branch step with chooseBranchArm when it is reached, record
 * the choice in the __branch_<id> var, and skip every entry whose branch
 * path disagrees with a recorded choice. That is the worker's loop.
 */
function activeIds(def: Def, vars: Record<string, unknown>): string[] {
  const flat = flattenSteps(def.steps as unknown as EngineFlowStep[]);
  const recorded: Record<string, unknown> = { ...vars };
  const active: string[] = [];
  for (const entry of flat) {
    if (!isOnActivePath(entry.branchPath, recorded)) continue;
    active.push(entry.step.id);
    if (entry.step.type === "branch") {
      recorded[branchChoiceVar(entry.step.id)] = chooseBranchArm(
        entry.step as Extract<EngineFlowStep, { type: "branch" }>,
        { vars: recorded }
      );
    }
  }
  return active;
}

describe("patchAcceptGate", () => {
  it("wraps qt_email in the gate at its trunk position", () => {
    const def = fixture();
    const { changed, problems } = patchAcceptGate(def);
    expect(problems).toEqual([]);
    expect(changed.length).toBeGreaterThan(0);

    const ids = def.steps.map((s) => s.id);
    expect(ids).toEqual([
      "url",
      "accept",
      "read_details",
      "clever_price_lt_1m",
      "save_contact",
      GATE_STEP_ID,
      "route",
      "notify"
    ]);
    const gate = def.steps.find((s) => s.id === GATE_STEP_ID)!;
    expect(gate.type).toBe("branch");
    // The outer gate holds the four name checks (blank plus the three
    // placeholder values) as its arms, so a placeholder name alerts
    // whatever the address and price are.
    expect((gate.branches as Array<{ id: string }>).map((a) => a.id)).toEqual([
      "clever_dg_no_name",
      "clever_dg_name_none",
      "clever_dg_name_unknown",
      "clever_dg_name_na"
    ]);
    // The address check nests in the outer else, and the price gate nests
    // under the no-address arm.
    expect((gate.else as Step[]).map((s) => s.id)).toEqual([ADDRESS_GATE_STEP_ID]);
    const addressGate = (gate.else as Step[])[0];
    expect(addressGate.type).toBe("branch");
    const noAddressArm = (addressGate.branches as Array<{ id: string; steps: Step[] }>).find(
      (a) => a.id === "clever_dg_no_address"
    )!;
    expect(noAddressArm.steps.map((s) => s.id)).toEqual([PRICE_GATE_STEP_ID]);
    const priceGate = noAddressArm.steps[0];
    expect(priceGate.type).toBe("branch");
    expect((priceGate.else as Step[]).map((s) => s.id)).toEqual([QT_EMAIL_NO_ADDRESS_STEP_ID]);
    expect((addressGate.else as Step[]).map((s) => s.id)).toEqual([QT_EMAIL_STEP_ID]);
  });

  it("keeps the original qt_email byte for byte on the name-and-address path", () => {
    const def = fixture();
    patchAcceptGate(def);
    const gate = def.steps.find((s) => s.id === GATE_STEP_ID)!;
    // The original is the else of the nested address gate, not the outer else.
    const addressGate = (gate.else as Step[]).find((s) => s.id === ADDRESS_GATE_STEP_ID)!;
    expect((addressGate.else as Step[]).map((s) => s.id)).toEqual([QT_EMAIL_STEP_ID]);
    expect((addressGate.else as Step[])[0]).toEqual(qtEmailStep());
    // And it exists exactly once under that id: a gate, not a copy.
    expect(walkSteps(def.steps).filter((s) => s.id === QT_EMAIL_STEP_ID)).toHaveLength(1);
  });

  it("clones qt_email for the price-only leaf, identical except for the id", () => {
    const def = fixture();
    patchAcceptGate(def);
    const clone = walkSteps(def.steps).find((s) => s.id === QT_EMAIL_NO_ADDRESS_STEP_ID)!;
    expect(clone).toBeDefined();
    const { id: _cloneId, ...cloneRest } = clone as Record<string, unknown>;
    const { id: _origId, ...origRest } = qtEmailStep() as Record<string, unknown>;
    expect(cloneRest).toEqual(origRest);
    expect(walkSteps(def.steps).filter((s) => s.id === QT_EMAIL_NO_ADDRESS_STEP_ID)).toHaveLength(1);
  });

  it("alerts name what is missing and carry the invitation link", () => {
    const def = fixture();
    patchAcceptGate(def);
    const noName = walkSteps(def.steps).find((s) => s.id === ALERT_NO_NAME_STEP_ID)!;
    const noContact = walkSteps(def.steps).find(
      (s) => s.id === ALERT_NO_ADDRESS_PRICE_STEP_ID
    )!;
    expect(noName.type).toBe("notify_owner");
    expect(noContact.type).toBe("notify_owner");
    expect(String(noName.message)).toContain("could not be read");
    expect(String(noName.message)).toContain("no lead name");
    expect(String(noName.message)).toContain("{{vars.lead_url}}");
    expect(String(noContact.message)).toContain("could not be read");
    expect(String(noContact.message)).toContain("no address and no price");
    expect(String(noContact.message)).toContain("{{vars.lead_url}}");
    // The shared copy helper says the same thing for both missing cases.
    expect(alertMessage("lead_url", "no_name")).toContain("no lead name");
    expect(alertMessage("lead_url", "no_address_price")).toContain("no address and no price");
    // The placeholder-name alerts say the same "no lead name" thing, and
    // the blank-price alert says the same "no address and no price" thing.
    for (const id of [
      ALERT_NO_NAME_NONE_STEP_ID,
      ALERT_NO_NAME_UNKNOWN_STEP_ID,
      ALERT_NO_NAME_NA_STEP_ID
    ]) {
      const alert = walkSteps(def.steps).find((s) => s.id === id)!;
      expect(alert.type).toBe("notify_owner");
      expect(String(alert.message)).toContain("no lead name");
      expect(String(alert.message)).toContain("{{vars.lead_url}}");
    }
    const blankPrice = walkSteps(def.steps).find(
      (s) => s.id === ALERT_NO_ADDRESS_PRICE_BLANK_STEP_ID
    )!;
    expect(blankPrice.type).toBe("notify_owner");
    expect(String(blankPrice.message)).toContain("no address and no price");
    expect(String(blankPrice.message)).toContain("{{vars.lead_url}}");
  });

  it("carries no em dash in any new copy", () => {
    const def = fixture();
    patchAcceptGate(def);
    for (const s of walkSteps(def.steps)) {
      for (const v of Object.values(s)) {
        if (typeof v === "string") expect(v).not.toContain("—");
      }
    }
  });

  it("produces a definition the schema accepts", () => {
    // Fixture first, so a gap in it cannot read as a bug in the patch.
    expect(() => parseAiFlowDefinition(fixture())).not.toThrow();
    const def = fixture();
    patchAcceptGate(def);
    expect(() => parseAiFlowDefinition(def)).not.toThrow();
  });

  it("is idempotent and round-trips through revert", () => {
    const def = fixture();
    const before = JSON.parse(JSON.stringify(def));
    patchAcceptGate(def);
    expect(alreadyPatched(def)).toBe(true);
    expect(patchAcceptGate(def).changed).toEqual([]);
    expect(revertAcceptGate(def)).toHaveLength(1);
    expect(def).toEqual(before);
    expect(revertAcceptGate(def)).toEqual([]);
  });

  it("REFUSES rather than half-patching when the live shape has moved", () => {
    const noQt = fixture();
    noQt.steps = noQt.steps.filter((s) => s.id !== QT_EMAIL_STEP_ID);
    expect(patchAcceptGate(noQt).problems[0]).toContain("is missing from the flow");

    const nested = fixture();
    const qt = nested.steps.find((s) => s.id === QT_EMAIL_STEP_ID)!;
    nested.steps = nested.steps.filter((s) => s.id !== QT_EMAIL_STEP_ID);
    nested.steps.push({ id: "wrap", type: "branch", question: "q", branches: [], else: [qt] });
    expect(patchAcceptGate(nested).problems[0]).toContain("no longer a trunk step");

    // No price field: the gate's price check would read an unset var, so the
    // name-only case would email instead of alerting. Say so, do not patch.
    const noPrice = fixture();
    const read = noPrice.steps.find((s) => s.id === "read_details")!;
    read.fields = (read.fields as Array<{ name: string }>).filter((f) => f.name !== "price");
    expect(patchAcceptGate(noPrice).problems[0]).toContain("price");

    const noAddress = fixture();
    const read2 = noAddress.steps.find((s) => s.id === "read_details")!;
    read2.fields = (read2.fields as Array<{ name: string }>).filter((f) => f.name !== "lead_address");
    expect(patchAcceptGate(noAddress).problems[0]).toContain("lead_address");

    // No extract_url step: the alert would have no invitation link to carry.
    const noUrl = fixture();
    noUrl.steps = noUrl.steps.filter((s) => s.type !== "extract_url");
    expect(patchAcceptGate(noUrl).problems[0]).toContain("extract_url");

    expect(patchAcceptGate({ steps: null }).problems).toEqual([
      "definition has no steps array"
    ]);
  });
});

describe("the gate routes each case", () => {
  it("the Dec 3 run: empty name, address and price alerts instead of emailing", () => {
    // Run a6462eac step 3 returned lead_name "", lead_address "", price
    // "none", and step 34 qt_email went out anyway. On the UNPATCHED
    // fixture the email is still on the taken path: that is the bug.
    expect(
      activeIds(fixture(), { lead_name: "", lead_address: "", price: "none" })
    ).toContain(QT_EMAIL_STEP_ID);

    const def = fixture();
    patchAcceptGate(def);
    const active = activeIds(def, { lead_name: "", lead_address: "", price: "none" });
    expect(active).toContain(ALERT_NO_NAME_STEP_ID);
    expect(active).not.toContain(QT_EMAIL_STEP_ID);
    expect(active).not.toContain(QT_EMAIL_NO_ADDRESS_STEP_ID);
    expect(active).not.toContain(ALERT_NO_ADDRESS_PRICE_STEP_ID);
  });

  it("a whitespace-only name is missing too", () => {
    const def = fixture();
    patchAcceptGate(def);
    const active = activeIds(def, { lead_name: "   ", lead_address: "", price: "none" });
    expect(active).toContain(ALERT_NO_NAME_STEP_ID);
    expect(active).not.toContain(QT_EMAIL_STEP_ID);
  });

  it("name only, no address and no price, alerts instead of emailing", () => {
    const def = fixture();
    patchAcceptGate(def);
    const active = activeIds(def, {
      lead_name: "Jane Seller",
      lead_address: "",
      price: "none"
    });
    expect(active).toContain(ALERT_NO_ADDRESS_PRICE_STEP_ID);
    expect(active).not.toContain(QT_EMAIL_STEP_ID);
    expect(active).not.toContain(QT_EMAIL_NO_ADDRESS_STEP_ID);
  });

  it("name plus price, no address, still emails (the price-only leaf)", () => {
    const def = fixture();
    patchAcceptGate(def);
    const active = activeIds(def, {
      lead_name: "Jane Seller",
      lead_address: "",
      price: "$425,000"
    });
    expect(active).toContain(QT_EMAIL_NO_ADDRESS_STEP_ID);
    expect(active).not.toContain(QT_EMAIL_STEP_ID);
    expect(active).not.toContain(ALERT_NO_NAME_STEP_ID);
    expect(active).not.toContain(ALERT_NO_ADDRESS_PRICE_STEP_ID);
  });

  it("name plus address, no price, still emails the original qt_email", () => {
    const def = fixture();
    patchAcceptGate(def);
    const active = activeIds(def, {
      lead_name: "Jane Seller",
      lead_address: "123 Main St, Phoenix, AZ 85001",
      price: "none"
    });
    expect(active).toContain(QT_EMAIL_STEP_ID);
    expect(active).not.toContain(QT_EMAIL_NO_ADDRESS_STEP_ID);
    expect(active).not.toContain(ALERT_NO_NAME_STEP_ID);
    expect(active).not.toContain(ALERT_NO_ADDRESS_PRICE_STEP_ID);
  });

  it("full details email the original qt_email, nothing else changes", () => {
    const def = fixture();
    patchAcceptGate(def);
    const active = activeIds(def, {
      lead_name: "Jane Seller",
      lead_address: "123 Main St, Phoenix, AZ 85001",
      price: "$425,000"
    });
    expect(active).toContain(QT_EMAIL_STEP_ID);
    expect(active).not.toContain(QT_EMAIL_NO_ADDRESS_STEP_ID);
    // The rest of the flow still runs after the email.
    expect(active).toContain("route");
    expect(active).toContain("notify");
  });

  it("a blank price with no address alerts instead of emailing (Bugbot 566p)", () => {
    const def = fixture();
    patchAcceptGate(def);
    const active = activeIds(def, {
      lead_name: "Jane Seller",
      lead_address: "",
      price: ""
    });
    expect(active).toContain(ALERT_NO_ADDRESS_PRICE_BLANK_STEP_ID);
    expect(active).not.toContain(QT_EMAIL_STEP_ID);
    expect(active).not.toContain(QT_EMAIL_NO_ADDRESS_STEP_ID);
  });

  it("a whitespace-only price with no address alerts instead of emailing", () => {
    const def = fixture();
    patchAcceptGate(def);
    const active = activeIds(def, {
      lead_name: "Jane Seller",
      lead_address: "",
      price: "   "
    });
    expect(active).toContain(ALERT_NO_ADDRESS_PRICE_BLANK_STEP_ID);
    expect(active).not.toContain(QT_EMAIL_NO_ADDRESS_STEP_ID);
  });

  it("an unset price with no address alerts instead of emailing", () => {
    const def = fixture();
    patchAcceptGate(def);
    // No price key at all: absent extract fields are stored as "".
    const active = activeIds(def, { lead_name: "Jane Seller", lead_address: "" });
    expect(active).toContain(ALERT_NO_ADDRESS_PRICE_BLANK_STEP_ID);
    expect(active).not.toContain(QT_EMAIL_NO_ADDRESS_STEP_ID);
  });

  it("a placeholder name alerts instead of emailing (lupe 52qV)", () => {
    const alertFor: Record<string, string> = {
      none: ALERT_NO_NAME_NONE_STEP_ID,
      unknown: ALERT_NO_NAME_UNKNOWN_STEP_ID,
      "n/a": ALERT_NO_NAME_NA_STEP_ID
    };
    for (const name of SENTINEL_NAME_VALUES) {
      const def = fixture();
      patchAcceptGate(def);
      const active = activeIds(def, {
        lead_name: name,
        lead_address: "123 Main St, Phoenix, AZ 85001",
        price: "$425,000"
      });
      expect(active).toContain(alertFor[name]);
      expect(active).not.toContain(QT_EMAIL_STEP_ID);
      expect(active).not.toContain(QT_EMAIL_NO_ADDRESS_STEP_ID);
    }
  });

  it("a placeholder name with no address and a price still alerts, not the clone", () => {
    const def = fixture();
    patchAcceptGate(def);
    const active = activeIds(def, {
      lead_name: "unknown",
      lead_address: "",
      price: "$425,000"
    });
    expect(active).toContain(ALERT_NO_NAME_UNKNOWN_STEP_ID);
    expect(active).not.toContain(QT_EMAIL_NO_ADDRESS_STEP_ID);
    expect(active).not.toContain(QT_EMAIL_STEP_ID);
  });
});

describe("runsParkedOnStep", () => {
  it("finds runs parked on qt_email by marker or by flat index (Bugbot 566x)", () => {
    // In the UNPATCHED fixture qt_email is flat index 5 and route is 6.
    const runs = [
      // Marker wins over a stale index: parked on qt_email even though the
      // index points at route.
      {
        id: "run-marker-qt",
        current_step: 6,
        context: { vars: { [RESUME_STEP_ID_VAR]: "qt_email" } }
      },
      // Marker says route, so not parked even though the index is qt_email.
      {
        id: "run-marker-route",
        current_step: 5,
        context: { vars: { [RESUME_STEP_ID_VAR]: "route" } }
      },
      // No marker (legacy run): fall back to the flat index.
      { id: "run-legacy-qt", current_step: 5, context: { vars: {} } },
      { id: "run-legacy-route", current_step: 6, context: {} },
      // No context at all: no marker, fall back to the flat index.
      { id: "run-no-context", current_step: 5 }
    ];
    const parked = runsParkedOnStep(fixture(), QT_EMAIL_STEP_ID, runs);
    expect(parked.map((r) => r.id)).toEqual([
      "run-marker-qt",
      "run-legacy-qt",
      "run-no-context"
    ]);
  });
});

/**
 * The in-flight runs read fails closed (lupe 8Wdw). The CLI reads the
 * ai_flow_runs in-flight query to refuse patching while a run is parked
 * on qt_email (even with --force) or while any run is in flight (unless
 * --force). If that query fails and the error is dropped, the read looks
 * like "no runs in flight" and both refusals pass, so --apply can wrap
 * qt_email while a run is parked on it. A failed read must refuse.
 *
 * The decision lives in inFlightRunsOrThrow so it is unit-testable: the
 * CLI shell is c8-ignored and spawning it against a fake PostgREST
 * server takes minutes on a loaded cell (tsx startup under contention),
 * so the shell wiring itself (try/catch around the helper, exit 1 on
 * the throw) is four lines mirroring the flow read above it.
 */
describe("inFlightRunsOrThrow (lupe 8Wdw)", () => {
  it("a failed ai_flow_runs query throws instead of reading as no runs", () => {
    expect(() =>
      inFlightRunsOrThrow({ data: null, error: { message: "boom" } })
    ).toThrow("in-flight runs read failed: boom");
  });

  it("a null data with no error reads as no runs in flight", () => {
    expect(inFlightRunsOrThrow({ data: null, error: null })).toEqual([]);
  });

  it("a healthy read passes the rows through", () => {
    const runs = [{ id: "run-1", status: "running", current_step: 5 }];
    expect(inFlightRunsOrThrow({ data: runs, error: null })).toEqual(runs);
  });
});
