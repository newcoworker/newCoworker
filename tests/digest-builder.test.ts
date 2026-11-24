import { describe, expect, it } from "vitest";
import {
  AI_FLOW_RECAP_MAX_RUNS,
  DIGEST_EVENT_LINKS_MAX,
  STOPPED_RUNS_CEILING,
  STOPPED_RUNS_PAGE_SIZE,
  attachStoppedFlows,
  buildAiFlowRecapLine,
  buildDigestEmailModel,
  buildDigestEventLinks,
  contactOptOutsFromRows,
  groupSmsThreads,
  hasCustomerFacingDigestActivity,
  hasDigestActivity,
  hiddenDigestFlowIds,
  isRenderableSmsSender,
  loadStoppedRuns,
  OWNER_DIRECTED_SMS_SOURCES,
  ownerDirectedSmsSourceNotIn,
  routingSummary,
  smsCounterpartFromPayload,
  totalDigestEvents,
  outreachOptOutsFromRows,
  windowLabel,
  type DigestActivity,
  type DigestAiFlowRun
} from "../supabase/functions/_shared/digest_builder.ts";

function emptyActivity(): DigestActivity {
  return {
    chatTurns: 0,
    smsInbound: 0,
    smsOutbound: 0,
    smsThreads: [],
    calls: [],
    aiFlowRuns: [],
    newCustomers: [],
    urgentAlerts: 0,
    notificationsDelivered: 0
  };
}

function makeRun(overrides: Partial<DigestAiFlowRun> = {}): DigestAiFlowRun {
  return {
    flowName: "Lead intake",
    status: "done",
    created_at: "2026-06-11T12:00:00Z",
    context: {},
    ...overrides
  };
}

describe("digest_builder routingSummary", () => {
  it("returns null when context has no routing", () => {
    expect(routingSummary({})).toBeNull();
  });

  it("returns null when routing is not an object", () => {
    expect(routingSummary({ routing: "weird" })).toBeNull();
  });

  it("returns null when there are no offers at all", () => {
    expect(routingSummary({ routing: { tried: [] } })).toBeNull();
  });

  it("summarizes a claimed run with claimed_name (singular agent)", () => {
    expect(
      routingSummary({ routing: { claimed_name: "Gabrielle Mota", claimed_by: "+15550001111" } })
    ).toBe("offered to 1 agent · claimed by Gabrielle Mota");
  });

  it("falls back to claimed_by when claimed_name missing", () => {
    expect(routingSummary({ routing: { tried: ["a", "b"], claimed_by: "+15550001111" } })).toBe(
      "offered to 3 agents · claimed by +15550001111"
    );
  });

  it("reports awaiting reply for a live offer", () => {
    expect(routingSummary({ routing: { tried: ["a"], offered: "+15552223333" } })).toBe(
      "offered to 2 agents · awaiting reply"
    );
  });

  it("reports owner fallback when offers exhausted with no claim", () => {
    expect(routingSummary({ routing: { tried: ["a", "b"], offered: "" } })).toBe(
      "offered to 2 agents · no claim (owner fallback)"
    );
  });
});

describe("digest_builder buildAiFlowRecapLine", () => {
  it("renders flow name and status alone for an empty context", () => {
    expect(buildAiFlowRecapLine(makeRun())).toBe("Lead intake, done");
  });

  it("includes routing, lead fields, and actions_taken", () => {
    const line = buildAiFlowRecapLine(
      makeRun({
        context: {
          routing: { claimed_name: "Gabrielle" },
          vars: {
            lead_name: "Sam Seller",
            phone: "+15558675309",
            lead_email: "sam@example.com",
            actions_taken: "Sent intro SMS; booked walkthrough"
          }
        }
      })
    );
    expect(line).toBe(
      "Lead intake, done · offered to 1 agent · claimed by Gabrielle · " +
        "lead: Sam Seller, +15558675309, sam@example.com · " +
        "Sent intro SMS; booked walkthrough"
    );
  });

  it("prefers lead_* keys over bare aliases and skips blank/non-string values", () => {
    const line = buildAiFlowRecapLine(
      makeRun({
        context: {
          vars: { lead_name: "  ", name: "Alias Name", lead_phone: 12345, email: "e@x.com" }
        }
      })
    );
    // lead_name blank -> falls to name alias; lead_phone non-string -> phone
    // alias absent; lead_email absent -> email alias.
    expect(line).toBe("Lead intake, done · lead: Alias Name, e@x.com");
  });

  it("truncates an over-long actions_taken log", () => {
    const actions = "x".repeat(500);
    const line = buildAiFlowRecapLine(makeRun({ context: { vars: { actions_taken: actions } } }));
    const tail = line.split(" · ")[1];
    expect(tail.length).toBe(220);
    expect(tail.endsWith("…")).toBe(true);
  });

  it("ignores empty or non-string actions_taken", () => {
    expect(
      buildAiFlowRecapLine(makeRun({ context: { vars: { actions_taken: "   " } } }))
    ).toBe("Lead intake, done");
    expect(
      buildAiFlowRecapLine(makeRun({ context: { vars: { actions_taken: 42 } } }))
    ).toBe("Lead intake, done");
  });
});

describe("digest_builder activity totals", () => {
  it("counts every customer-visible surface", () => {
    const a: DigestActivity = {
      ...emptyActivity(),
      chatTurns: 2,
      smsInbound: 3,
      smsOutbound: 4,
      calls: [{ caller_e164: "+1", status: "completed", started_at: "t" }],
      aiFlowRuns: [makeRun()],
      newCustomers: [{ display_name: null, customer_e164: "+2" }]
    };
    expect(totalDigestEvents(a)).toBe(12);
    expect(hasDigestActivity(a)).toBe(true);
  });

  it("treats urgent alerts / notifications alone as no activity", () => {
    const a = { ...emptyActivity(), urgentAlerts: 5, notificationsDelivered: 2 };
    expect(hasDigestActivity(a)).toBe(false);
  });

  it("counts a prospect opt-out as activity the owner should see", () => {
    const a: DigestActivity = {
      ...emptyActivity(),
      outreachOptOuts: [
        {
          email: "pat@example.com",
          name: "Pat's Plumbing",
          at: "2026-10-23T15:00:00Z",
          detail: "asked to stop by reply"
        }
      ]
    };
    expect(totalDigestEvents(a)).toBe(1);
    expect(hasDigestActivity(a)).toBe(true);
    expect(hasCustomerFacingDigestActivity(a)).toBe(true);
    // Absent opt-outs leave the existing totals alone.
    expect(totalDigestEvents(emptyActivity())).toBe(0);
    expect(hasCustomerFacingDigestActivity(emptyActivity())).toBe(false);
  });
});

describe("owner-directed SMS sources", () => {
  it("excludes voice-bridge owner texts and keeps customer follow-ups in the digest gate", () => {
    const filter = ownerDirectedSmsSourceNotIn();
    for (const source of [
      "owner_notify",
      "owner_alert",
      "agent_offer",
      "voice_owner_summary",
      "voice_transfer_alert",
      "voice_missed_live"
    ]) {
      expect(OWNER_DIRECTED_SMS_SOURCES).toContain(source);
      expect(filter).toContain(`"${source}"`);
    }
    expect(filter).not.toContain("missed_call_autotext");
    expect(filter).not.toContain("voice_follow_up");
  });
});

describe("digest_builder hasCustomerFacingDigestActivity", () => {
  it("ignores routine-only windows: chat, AiFlow runs, owner-directed sends, delivered notifications", () => {
    const a: DigestActivity = {
      ...emptyActivity(),
      chatTurns: 7,
      aiFlowRuns: [makeRun(), makeRun()],
      // Owner pages only: total outbound moved, customer-directed did not.
      smsOutbound: 3,
      smsOutboundCustomer: 0,
      notificationsDelivered: 4
    };
    expect(hasDigestActivity(a)).toBe(true);
    expect(hasCustomerFacingDigestActivity(a)).toBe(false);
  });

  it("treats a missing smsOutboundCustomer as zero", () => {
    const a: DigestActivity = { ...emptyActivity(), smsOutbound: 2 };
    expect(a.smsOutboundCustomer).toBeUndefined();
    expect(hasCustomerFacingDigestActivity(a)).toBe(false);
  });

  it.each([
    ["inbound texts", { smsInbound: 1 }],
    ["customer-directed outbound texts", { smsOutboundCustomer: 1 }],
    ["calls", { calls: [{ caller_e164: "+1", status: "completed", started_at: "t" }] }],
    ["new customers", { newCustomers: [{ display_name: null, customer_e164: "+2" }] }],
    ["urgent alerts", { urgentAlerts: 1 }]
  ] as Array<[string, Partial<DigestActivity>]>)(
    "passes the gate on %s alone",
    (_label, overrides) => {
      const a: DigestActivity = { ...emptyActivity(), ...overrides };
      expect(hasCustomerFacingDigestActivity(a)).toBe(true);
    }
  );
});

describe("outreachOptOutsFromRows", () => {
  it("keeps rows with an email and drops the rest", () => {
    expect(
      outreachOptOutsFromRows([
        {
          email: " pat@example.com ",
          business_name: " Pat's Plumbing ",
          updated_at: "2026-10-23T15:00:00Z",
          status_detail: " asked to stop by reply "
        },
        { email: "  ", business_name: "Nope" },
        null,
        "junk",
        { business_name: "missing email" },
        {
          email: "plain@example.com",
          business_name: 12,
          updated_at: 12,
          status_detail: 12
        }
      ])
    ).toEqual([
      {
        email: "pat@example.com",
        name: "Pat's Plumbing",
        at: "2026-10-23T15:00:00Z",
        detail: "asked to stop by reply"
      },
      { email: "plain@example.com", name: "", at: "" }
    ]);
    expect(outreachOptOutsFromRows(null)).toEqual([]);
    expect(outreachOptOutsFromRows({ email: "pat@example.com" })).toEqual([]);
  });
});

describe("digest email model prospect opt-outs", () => {
  it("adds a Prospecting section and does not page beyond the summary", () => {
    const model = buildDigestEmailModel({
      window: "daily",
      businessName: "HQ",
      activity: {
        ...emptyActivity(),
        outreachOptOuts: [
          {
            email: "pat@example.com",
            name: "Pat's Plumbing",
            at: "2026-10-23T15:00:00Z",
            detail: "asked to stop by reply"
          },
          { email: "quiet@example.com", name: "", at: "2026-10-23T16:00:00Z" }
        ]
      }
    });
    const section = model.sections.find((s) => s.heading === "Prospecting");
    expect(section?.lines).toEqual([
      "Prospect opted out: pat@example.com (Pat's Plumbing) (asked to stop by reply)",
      "Prospect opted out: quiet@example.com"
    ]);
  });

  it("caps the prospecting section and counts the rest", () => {
    const outreachOptOuts = Array.from({ length: 12 }, (_, i) => ({
      email: `p${i}@example.com`,
      name: "",
      at: "2026-10-23T15:00:00Z"
    }));
    const model = buildDigestEmailModel({
      window: "daily",
      businessName: "HQ",
      activity: { ...emptyActivity(), outreachOptOuts }
    });
    const section = model.sections.find((s) => s.heading === "Prospecting");
    expect(section?.lines).toHaveLength(11);
    expect(section?.lines.at(-1)).toBe("…and 2 more");
  });
});

describe("digest email model contact opt-outs", () => {
  const oneOptOut = {
    name: "Test Person",
    phone: "+15551234567",
    at: "2026-11-23T10:00:00Z",
    quote: "STOP",
    stoppedFlows: ["Follow up"]
  };
  const unnamedOptOut = {
    name: "+15559876543",
    phone: "+15559876543",
    at: "2026-11-23T11:00:00Z",
    quote: "STOP",
    stoppedFlows: []
  };
  const quotelessOptOut = {
    name: "No Quote",
    phone: "+15550001111",
    at: "2026-11-23T12:00:00Z",
    stoppedFlows: []
  };

  it("(f) renders an Opt-outs section, counts it in the totals, and it alone makes the digest customer-facing", () => {
    const activity: DigestActivity = {
      ...emptyActivity(),
      contactOptOuts: [oneOptOut, unnamedOptOut, quotelessOptOut]
    };
    expect(totalDigestEvents(activity)).toBe(3);
    expect(hasDigestActivity(activity)).toBe(true);
    expect(hasCustomerFacingDigestActivity(activity)).toBe(true);
    const model = buildDigestEmailModel({
      window: "daily",
      businessName: "HQ",
      activity
    });
    const section = model.sections.find((s) => s.heading === "Opt-outs (3)");
    expect(section?.lines).toEqual([
      'Test Person (+15551234567) texted "STOP". Stopped: Follow up',
      '+15559876543 texted "STOP"',
      'No Quote (+15550001111) texted "STOP"'
    ]);
    // Alone, with no other activity, the opt-out still sends the summary.
    const alone: DigestActivity = { ...emptyActivity(), contactOptOuts: [oneOptOut] };
    expect(totalDigestEvents(alone)).toBe(1);
    expect(hasCustomerFacingDigestActivity(alone)).toBe(true);
    expect(buildDigestEmailModel({ window: "daily", businessName: "HQ", activity: alone }).subject).toContain(
      "(1 event)"
    );
  });

  it("(f) caps the opt-outs section and counts the rest", () => {
    const contactOptOuts = Array.from({ length: 12 }, (_, i) => ({
      name: `Person ${i}`,
      phone: `+1555000000${i}`,
      at: "2026-11-23T10:00:00Z",
      quote: "STOP",
      stoppedFlows: []
    }));
    const model = buildDigestEmailModel({
      window: "daily",
      businessName: "HQ",
      activity: { ...emptyActivity(), contactOptOuts }
    });
    const section = model.sections.find((s) => s.heading === "Opt-outs (12)");
    expect(section?.lines).toHaveLength(11);
    expect(section?.lines.at(-1)).toBe("…and 2 more");
  });

  it("(f) links each opt-out to the customer page", () => {
    const links = buildDigestEventLinks({
      ...emptyActivity(),
      contactOptOuts: [oneOptOut, { ...unnamedOptOut, at: "" }]
    });
    expect(links).toContainEqual({
      label: "Contact opted out: Test Person (+15551234567)",
      href: "/dashboard/customers/%2B15551234567",
      at: "2026-11-23T10:00:00Z"
    });
    expect(links).toContainEqual({
      label: "Contact opted out: +15559876543",
      href: "/dashboard/customers/%2B15559876543"
    });
  });

  it("(a) renders the Opt-outs section from the contact record alone, with no notification row involved", () => {
    // (a) plus addendum (1) and (2): the section is built from the contacts
    // do_not_contact flag, never from a delivered dashboard notice, so
    // dashboard_alerts off and category_system off cannot suppress it, and
    // dashboard on cannot duplicate it (one row per contact, see (c)).
    const contactOptOuts = contactOptOutsFromRows([
      {
        customer_e164: "+15551234567",
        display_name: "Test Person",
        do_not_contact_at: "2026-11-23T10:00:00Z",
        do_not_contact_quote: "STOP"
      }
    ]);
    const model = buildDigestEmailModel({
      window: "daily",
      businessName: "HQ",
      activity: { ...emptyActivity(), contactOptOuts }
    });
    const section = model.sections.find((s) => s.heading === "Opt-outs (1)");
    expect(section?.lines).toEqual(['Test Person (+15551234567) texted "STOP"']);
  });
});

describe("contactOptOutsFromRows", () => {
  it("(g) keeps contacts flagged do_not_contact and drops the rest", () => {
    expect(
      contactOptOutsFromRows([
        {
          customer_e164: " +15551234567 ",
          display_name: " Test Person ",
          do_not_contact_at: "2026-11-23T10:00:00Z",
          do_not_contact_quote: " STOP "
        },
        {
          customer_e164: "+15559876543",
          display_name: "   ",
          do_not_contact_at: "2026-11-23T11:00:00Z",
          do_not_contact_quote: "Please stop now."
        },
        {
          customer_e164: "+15550001111",
          display_name: null,
          do_not_contact_at: 12345,
          do_not_contact_quote: ""
        },
        { customer_e164: "   ", display_name: "No phone" },
        { display_name: "No phone either" },
        null,
        "junk"
      ])
    ).toEqual([
      {
        name: "Test Person",
        phone: "+15551234567",
        at: "2026-11-23T10:00:00Z",
        quote: "STOP"
      },
      {
        name: "+15559876543",
        phone: "+15559876543",
        at: "2026-11-23T11:00:00Z",
        quote: "Please stop now."
      },
      {
        name: "+15550001111",
        phone: "+15550001111",
        at: "",
        quote: "STOP"
      }
    ]);
    expect(contactOptOutsFromRows(null)).toEqual([]);
    expect(contactOptOutsFromRows({})).toEqual([]);
  });

  it("(b) shows the contact's name for an opt-out from before #2319", () => {
    // No notification row exists for this contact at all: #2319's dashboard
    // notice (the first to carry contact_name) was never written for it.
    // The name comes from the contact record, so the digest lists the name
    // instead of the number alone.
    expect(
      contactOptOutsFromRows([
        {
          customer_e164: "+15552223333",
          display_name: "Pre-2319 Person",
          do_not_contact_at: "2026-11-20T09:00:00Z",
          do_not_contact_quote: "STOP"
        }
      ])
    ).toEqual([
      {
        name: "Pre-2319 Person",
        phone: "+15552223333",
        at: "2026-11-20T09:00:00Z",
        quote: "STOP"
      }
    ]);
  });

  it("(c) counts a second STOP from the same contact once", () => {
    // A second STOP re-flags the same contact row, so the query returns one
    // row per contact; a repeated row here must still collapse to one entry,
    // keeping the most recent flag time.
    expect(
      contactOptOutsFromRows([
        {
          customer_e164: "+15554445555",
          display_name: "Twice Stopper",
          do_not_contact_at: "2026-11-23T12:00:00Z",
          do_not_contact_quote: "STOP"
        },
        {
          customer_e164: "+15554445555",
          display_name: "Twice Stopper",
          do_not_contact_at: "2026-11-23T11:00:00Z",
          do_not_contact_quote: "STOP"
        }
      ])
    ).toEqual([
      {
        name: "Twice Stopper",
        phone: "+15554445555",
        at: "2026-11-23T12:00:00Z",
        quote: "STOP"
      }
    ]);
  });

  it("carries trimmed, deduped aliases, and drops blank-only lists", () => {
    // alias_e164s is matching-only data for attachStoppedFlows: a merged
    // contact whose run context holds the alias still gets its Stopped list.
    // Blank or whitespace entries carry no signal and must not produce an
    // aliases key, so rows without real aliases keep their exact shape.
    expect(
      contactOptOutsFromRows([
        {
          customer_e164: "+15551234567",
          display_name: "Merged Person",
          do_not_contact_at: "2026-11-23T10:00:00Z",
          do_not_contact_quote: "STOP",
          alias_e164s: [" +15550001111 ", "+15550001111", " +15552223333 ", " ", "", 123, null]
        },
        {
          customer_e164: "+15559876543",
          display_name: "Blank Aliases",
          do_not_contact_at: "2026-11-23T11:00:00Z",
          do_not_contact_quote: "STOP",
          alias_e164s: [" ", "", "   "]
        }
      ])
    ).toEqual([
      {
        name: "Merged Person",
        phone: "+15551234567",
        at: "2026-11-23T10:00:00Z",
        quote: "STOP",
        aliases: ["+15550001111", "+15552223333"]
      },
      {
        name: "Blank Aliases",
        phone: "+15559876543",
        at: "2026-11-23T11:00:00Z",
        quote: "STOP"
      }
    ]);
  });
});

describe("digest_builder windowLabel", () => {
  it("labels daily and weekly windows", () => {
    expect(windowLabel("daily")).toEqual({ title: "Daily summary", span: "the last 24 hours" });
    expect(windowLabel("weekly")).toEqual({ title: "Weekly summary", span: "the last 7 days" });
  });
});

describe("attachStoppedFlows", () => {
  const baseOptOut = {
    name: "Test Person",
    phone: "+15551234567",
    at: "2026-11-23T10:00:00Z",
    quote: "STOP"
  };
  const otherOptOut = {
    name: "Other Person",
    phone: "+15559876543",
    at: "2026-11-23T11:00:00Z",
    quote: "STOP"
  };

  function stoppedRun(overrides: Record<string, unknown> = {}) {
    return {
      context: { trigger: { from: "+15551234567" } },
      created_at: "2026-11-23T10:05:00Z",
      ai_flows: { name: "Follow up" },
      ...overrides
    };
  }

  it("attaches two flows to the contact that stopped them", () => {
    const out = attachStoppedFlows([baseOptOut], [
      stoppedRun({ ai_flows: { name: "Nurture" }, created_at: "2026-11-23T10:06:00Z" }),
      stoppedRun({ ai_flows: { name: "Follow up" }, created_at: "2026-11-23T10:05:00Z" })
    ]);
    expect(out).toEqual([{ ...baseOptOut, stoppedFlows: ["Nurture", "Follow up"] }]);
  });

  it("leaves a contact with no in-flight runs without a Stopped line", () => {
    const out = attachStoppedFlows([baseOptOut], [
      stoppedRun({ context: { trigger: { from: "+15559999999" } } })
    ]);
    expect(out).toEqual([baseOptOut]);
    expect("stoppedFlows" in out[0]).toBe(false);
    const model = buildDigestEmailModel({
      window: "daily",
      businessName: "HQ",
      activity: { ...emptyActivity(), contactOptOuts: out }
    });
    expect(model.sections.find((s) => s.heading === "Opt-outs (1)")?.lines).toEqual([
      'Test Person (+15551234567) texted "STOP"'
    ]);
  });

  it("lists the same flow once when two runs of it were stopped", () => {
    const out = attachStoppedFlows([baseOptOut], [
      stoppedRun({ created_at: "2026-11-23T10:06:00Z" }),
      stoppedRun({ created_at: "2026-11-23T10:05:00Z" })
    ]);
    expect(out).toEqual([{ ...baseOptOut, stoppedFlows: ["Follow up"] }]);
  });

  it("matches the contact phone in each of the four context fields", () => {
    const out = attachStoppedFlows([baseOptOut], [
      stoppedRun({ context: { trigger: { from: "+15551234567" } }, ai_flows: { name: "Trigger flow" } }),
      stoppedRun({ context: { vars: { lead_phone: "+15551234567" } }, ai_flows: { name: "Vars flow" } }),
      stoppedRun({ context: { waiting_reply: { from: "+15551234567" } }, ai_flows: { name: "Reply flow" } }),
      stoppedRun({ context: { waiting_call: { to: "+15551234567" } }, ai_flows: { name: "Call flow" } })
    ]);
    expect(out[0].stoppedFlows).toEqual(["Trigger flow", "Vars flow", "Reply flow", "Call flow"]);
  });

  it("falls back to AiFlow when the run carries no flow name", () => {
    const out = attachStoppedFlows([baseOptOut], [
      stoppedRun({ ai_flows: null }),
      stoppedRun({ ai_flows: [] }),
      stoppedRun({ ai_flows: {} }),
      stoppedRun({ ai_flows: "Follow up" }),
      stoppedRun({ ai_flows: { name: "   " } }),
      stoppedRun({ ai_flows: [{ name: "Array flow" }] })
    ]);
    expect(out[0].stoppedFlows).toEqual(["AiFlow", "Array flow"]);
  });

  it("ignores runs with no phone and rows that are not objects", () => {
    const out = attachStoppedFlows([baseOptOut], [
      stoppedRun({ context: null }),
      stoppedRun({ context: "junk" }),
      stoppedRun({ context: { trigger: "x" } }),
      stoppedRun({ context: { trigger: { from: 12345 } } }),
      stoppedRun({ context: { trigger: {} } }),
      null,
      "junk",
      { context: { trigger: { from: "   " } }, ai_flows: { name: "Blank" } }
    ]);
    expect(out).toEqual([baseOptOut]);
  });

  it("returns the opt-outs unchanged when there are no runs", () => {
    expect(attachStoppedFlows([baseOptOut], [])).toEqual([baseOptOut]);
    expect(attachStoppedFlows([baseOptOut], null)).toEqual([baseOptOut]);
    expect(attachStoppedFlows([baseOptOut], "junk")).toEqual([baseOptOut]);
  });

  it("attaches each contact only its own flows", () => {
    const out = attachStoppedFlows([baseOptOut, otherOptOut], [
      stoppedRun({ ai_flows: { name: "Follow up" } }),
      stoppedRun({
        context: { trigger: { from: "+15559876543" } },
        ai_flows: { name: "Other flow" }
      })
    ]);
    expect(out).toEqual([
      { ...baseOptOut, stoppedFlows: ["Follow up"] },
      { ...otherOptOut, stoppedFlows: ["Other flow"] }
    ]);
  });

  it("renders the Stopped list end to end", () => {
    const contactOptOuts = attachStoppedFlows(
      contactOptOutsFromRows([
        {
          customer_e164: "+15551234567",
          display_name: "Test Person",
          do_not_contact_at: "2026-11-23T10:00:00Z",
          do_not_contact_quote: "STOP"
        }
      ]),
      [
        stoppedRun({ ai_flows: { name: "Follow up" } }),
        stoppedRun({
          ai_flows: { name: "Nurture" },
          context: { vars: { lead_phone: " +15551234567 " } }
        })
      ]
    );
    const model = buildDigestEmailModel({
      window: "daily",
      businessName: "HQ",
      activity: { ...emptyActivity(), contactOptOuts }
    });
    expect(model.sections.find((s) => s.heading === "Opt-outs (1)")?.lines).toEqual([
      'Test Person (+15551234567) texted "STOP". Stopped: Follow up, Nurture'
    ]);
  });

  it("attaches a run whose context holds the alias, not the primary", () => {
    // A merged contact whose run context holds the alias gets a named
    // opt-out line but no Stopped list unless the alias matches too.
    const aliasedOptOut = { ...baseOptOut, aliases: ["+15550001111"] };
    const out = attachStoppedFlows([aliasedOptOut], [
      stoppedRun({
        context: { vars: { lead_phone: "+15550001111" } },
        ai_flows: { name: "Alias flow" }
      })
    ]);
    expect(out).toEqual([{ ...aliasedOptOut, stoppedFlows: ["Alias flow"] }]);
  });

  it("still attaches on the primary when aliases are present", () => {
    // Pin: adding aliases must not change primary matching.
    const aliasedOptOut = { ...baseOptOut, aliases: ["+15550001111"] };
    const out = attachStoppedFlows([aliasedOptOut], [stoppedRun()]);
    expect(out).toEqual([{ ...aliasedOptOut, stoppedFlows: ["Follow up"] }]);
  });

  it("never attaches contact A's alias to contact B", () => {
    const aliasedOptOut = { ...baseOptOut, aliases: ["+15550001111"] };
    const out = attachStoppedFlows([aliasedOptOut, otherOptOut], [
      stoppedRun({
        context: { trigger: { from: "+15550001111" } },
        ai_flows: { name: "Alias flow" }
      })
    ]);
    expect(out).toEqual([
      { ...aliasedOptOut, stoppedFlows: ["Alias flow"] },
      otherOptOut
    ]);
    expect("stoppedFlows" in out[1]).toBe(false);
  });

  it("lists the same flow once when it matches through primary and alias", () => {
    // The same flow stopped two runs of the contact, one holding the
    // primary, one holding the alias: one entry, newest first.
    const aliasedOptOut = { ...baseOptOut, aliases: ["+15550001111"] };
    const out = attachStoppedFlows([aliasedOptOut], [
      stoppedRun({ ai_flows: { name: "Follow up" } }),
      stoppedRun({
        context: { vars: { lead_phone: "+15550001111" } },
        ai_flows: { name: "Follow up" }
      })
    ]);
    expect(out).toEqual([{ ...aliasedOptOut, stoppedFlows: ["Follow up"] }]);
  });

  it("ignores blank or whitespace aliases when matching", () => {
    // Blank alias entries carry no signal; they must not break matching on
    // the real alias or the primary.
    const aliasedOptOut = { ...baseOptOut, aliases: [" ", "", "+15550001111"] };
    const out = attachStoppedFlows([aliasedOptOut], [
      stoppedRun({
        context: { trigger: { from: "+15550001111" } },
        ai_flows: { name: "Alias flow" }
      }),
      stoppedRun({ ai_flows: { name: "Primary flow" } })
    ]);
    expect(out[0].stoppedFlows).toEqual(["Alias flow", "Primary flow"]);
  });

  it("never displays aliases in the rendered line", () => {
    const aliasedOptOut = { ...baseOptOut, aliases: ["+15550001111"] };
    const contactOptOuts = attachStoppedFlows([aliasedOptOut], [
      stoppedRun({
        context: { vars: { lead_phone: "+15550001111" } },
        ai_flows: { name: "Alias flow" }
      })
    ]);
    const model = buildDigestEmailModel({
      window: "daily",
      businessName: "HQ",
      activity: { ...emptyActivity(), contactOptOuts }
    });
    const lines = model.sections.find((s) => s.heading === "Opt-outs (1)")?.lines;
    expect(lines).toEqual(['Test Person (+15551234567) texted "STOP". Stopped: Alias flow']);
    expect(lines?.join(" ")).not.toContain("+15550001111");
  });
});

describe("loadStoppedRuns", () => {
  const BUSINESS = "biz-1";
  const SINCE = "2026-11-23T00:00:00Z";
  const TARGET_PHONE = "+15551234567";

  type CanceledRunRow = {
    id: string;
    business_id: string;
    status: string;
    context: {
      canceled: { by: string; at: string };
      trigger?: { from: string };
      vars?: { lead_phone: string };
    };
    created_at: string;
    ai_flows: { name: string } | null;
  };

  function canceledRun(opts: {
    id?: string;
    businessId?: string;
    phone?: string;
    flowName?: string;
    createdAt?: string;
    cancelAt?: string;
  } = {}): CanceledRunRow {
    return {
      id: opts.id ?? "run-001",
      business_id: opts.businessId ?? BUSINESS,
      status: "canceled",
      context: {
        canceled: { by: "do_not_contact", at: opts.cancelAt ?? "2026-11-23T10:00:00Z" },
        trigger: { from: opts.phone ?? TARGET_PHONE }
      },
      created_at: opts.createdAt ?? "2026-11-23T09:00:00Z",
      ai_flows: { name: opts.flowName ?? "Follow up" }
    };
  }

  /**
   * Minimal in-memory PostgREST stand-in: applies the loader's filters in
   * order, then its orders, then the requested range, so the tests measure
   * the loader's query shape (tenant scope, window, cancel-time order
   * with the id tie-break) instead of reimplementing it. Every call is
   * recorded so the tests can pin the query itself.
   */
  type FakeCall = {
    table: string;
    select: string;
    filters: Array<{ op: "eq" | "gte"; column: string; value: string }>;
    orders: Array<{ column: string; ascending: boolean }>;
    range: [number, number];
  };

  function fakeColumnValue(row: CanceledRunRow, column: string): string {
    const parts = column.split(/->>?/);
    let cur: unknown = row;
    for (const part of parts) {
      if (!cur || typeof cur !== "object") return "";
      cur = (cur as Record<string, unknown>)[part];
    }
    return typeof cur === "string" ? cur : "";
  }

  class FakeCanceledRunsTable {
    private readonly client: FakeCanceledRunsClient;
    private readonly table: string;

    constructor(client: FakeCanceledRunsClient, table: string) {
      this.client = client;
      this.table = table;
    }

    select(columns: string): FakeCanceledRunsQuery {
      const query = new FakeCanceledRunsQuery(this.client, this.table);
      return query.select(columns);
    }
  }

  class FakeCanceledRunsQuery {
    private readonly client: FakeCanceledRunsClient;
    private readonly table: string;
    private selectCols = "";
    private filters: FakeCall["filters"] = [];
    private orders: FakeCall["orders"] = [];

    constructor(client: FakeCanceledRunsClient, table: string) {
      this.client = client;
      this.table = table;
    }

    select(columns: string): this {
      this.selectCols = columns;
      return this;
    }

    eq(column: string, value: string): this {
      this.filters.push({ op: "eq", column, value });
      return this;
    }

    gte(column: string, value: string): this {
      this.filters.push({ op: "gte", column, value });
      return this;
    }

    order(column: string, opts: { ascending: boolean }): this {
      this.orders.push({ column, ascending: opts.ascending });
      return this;
    }

    async range(from: number, to: number): Promise<{
      data: unknown;
      error: { message: string } | null;
    }> {
      const pageIndex = this.client.calls.length;
      this.client.calls.push({
        table: this.table,
        select: this.selectCols,
        filters: this.filters,
        orders: this.orders,
        range: [from, to]
      });
      if (this.client.errorOnPage === pageIndex) {
        return { data: null, error: { message: "boom" } };
      }
      if (this.client.nonArrayOnPage === pageIndex) {
        return { data: null, error: null };
      }
      const kept = this.client.rows.filter((row) =>
        this.filters.every(({ op, column, value }) => {
          const actual = fakeColumnValue(row, column);
          return op === "eq" ? actual === value : actual >= value;
        })
      );
      const sorted = [...kept].sort((a, b) => {
        for (const { column, ascending } of this.orders) {
          const av = fakeColumnValue(a, column);
          const bv = fakeColumnValue(b, column);
          if (av === bv) continue;
          return ascending ? (av < bv ? -1 : 1) : av < bv ? 1 : -1;
        }
        return 0;
      });
      return { data: sorted.slice(from, to + 1), error: null };
    }
  }

  class FakeCanceledRunsClient {
    readonly rows: CanceledRunRow[];
    readonly calls: FakeCall[] = [];
    errorOnPage?: number;
    nonArrayOnPage?: number;

    constructor(rows: CanceledRunRow[]) {
      this.rows = rows;
    }

    from(table: string): FakeCanceledRunsTable {
      return new FakeCanceledRunsTable(this, table);
    }
  }

  function targetOptOut() {
    return {
      name: "Test Person",
      phone: TARGET_PHONE,
      at: "2026-11-23T10:00:00Z",
      quote: "STOP"
    };
  }

  it("pins the paging defaults: 100-row pages, 1000-row ceiling", () => {
    expect(STOPPED_RUNS_PAGE_SIZE).toBe(100);
    expect(STOPPED_RUNS_CEILING).toBe(1000);
  });

  it("keeps a created-before-the-window flow canceled inside it, past 100 newer-created runs", async () => {
    // The regression: the old read ordered by created_at desc with
    // .limit(100), so this target (created 10 days ago, canceled 1h ago)
    // sorted last and dropped first. Cancel-time order keeps it.
    const target = canceledRun({
      id: "run-target",
      flowName: "Target flow",
      createdAt: "2026-11-13T09:00:00Z",
      cancelAt: "2026-11-23T10:00:00Z"
    });
    const others = Array.from({ length: 100 }, (_, i) =>
      canceledRun({
        id: `run-other-${String(i).padStart(3, "0")}`,
        phone: `+1555000${String(1000 + i)}`,
        flowName: `Other flow ${i}`,
        createdAt: "2026-11-23T09:00:00Z",
        cancelAt: "2026-11-23T09:30:00Z"
      })
    );
    const client = new FakeCanceledRunsClient([target, ...others]);
    const { runs, incomplete } = await loadStoppedRuns(client, BUSINESS, SINCE);
    expect(incomplete).toBe(false);
    expect(runs).toHaveLength(101);
    const out = attachStoppedFlows([targetOptOut()], runs);
    expect(out[0].stoppedFlows).toContain("Target flow");
    // The query itself: tenant scope, window on the cancel time, cancel
    // time desc with the id tie-break, and id in the select.
    expect(client.calls).toHaveLength(2);
    expect(client.calls[0].table).toBe("ai_flow_runs");
    expect(client.calls[0].select).toContain("id");
    expect(client.calls[0].filters).toContainEqual({ op: "eq", column: "business_id", value: BUSINESS });
    expect(client.calls[0].filters).toContainEqual({ op: "eq", column: "status", value: "canceled" });
    expect(client.calls[0].filters).toContainEqual({
      op: "eq",
      column: "context->canceled->>by",
      value: "do_not_contact"
    });
    expect(client.calls[0].filters).toContainEqual({
      op: "gte",
      column: "context->canceled->>at",
      value: SINCE
    });
    expect(client.calls[0].orders).toEqual([
      { column: "context->canceled->>at", ascending: false },
      { column: "id", ascending: false }
    ]);
    expect(client.calls[0].range).toEqual([0, 99]);
    expect(client.calls[1].range).toEqual([100, 199]);
  });

  it("keeps the same flow at exactly 100 in-window cancels", async () => {
    const target = canceledRun({
      id: "run-target",
      flowName: "Target flow",
      createdAt: "2026-11-13T09:00:00Z",
      cancelAt: "2026-11-23T10:00:00Z"
    });
    const others = Array.from({ length: 99 }, (_, i) =>
      canceledRun({
        id: `run-other-${String(i).padStart(3, "0")}`,
        phone: `+1555000${String(1000 + i)}`,
        flowName: `Other flow ${i}`,
        createdAt: "2026-11-23T09:00:00Z",
        cancelAt: "2026-11-23T09:30:00Z"
      })
    );
    const client = new FakeCanceledRunsClient([target, ...others]);
    const { runs, incomplete } = await loadStoppedRuns(client, BUSINESS, SINCE);
    expect(incomplete).toBe(false);
    expect(runs).toHaveLength(100);
    const out = attachStoppedFlows([targetOptOut()], runs);
    expect(out[0].stoppedFlows).toContain("Target flow");
  });

  it("never skips or repeats rows tied on cancel time across a page boundary", async () => {
    const rows = Array.from({ length: 7 }, (_, i) =>
      canceledRun({
        id: `run-${String(i + 1).padStart(3, "0")}`,
        flowName: `Flow ${i + 1}`,
        cancelAt: "2026-11-23T10:00:00Z"
      })
    );
    const client = new FakeCanceledRunsClient(rows);
    const { runs, incomplete } = await loadStoppedRuns(client, BUSINESS, SINCE, { pageSize: 3 });
    expect(incomplete).toBe(false);
    expect((runs as CanceledRunRow[]).map((r) => r.id)).toEqual([
      "run-007",
      "run-006",
      "run-005",
      "run-004",
      "run-003",
      "run-002",
      "run-001"
    ]);
  });

  it("keeps the created-before, canceled-inside shape in the weekly 7d window", async () => {
    const since = "2026-11-16T00:00:00Z";
    const target = canceledRun({
      id: "run-target",
      flowName: "Weekly flow",
      createdAt: "2026-11-13T09:00:00Z",
      cancelAt: "2026-11-21T10:00:00Z"
    });
    const tooOld = canceledRun({
      id: "run-old",
      flowName: "Old flow",
      createdAt: "2026-11-10T09:00:00Z",
      cancelAt: "2026-11-15T10:00:00Z"
    });
    const client = new FakeCanceledRunsClient([target, tooOld]);
    const { runs, incomplete } = await loadStoppedRuns(client, BUSINESS, since);
    expect(incomplete).toBe(false);
    expect(runs).toHaveLength(1);
    const out = attachStoppedFlows([targetOptOut()], runs);
    expect(out[0].stoppedFlows).toEqual(["Weekly flow"]);
  });

  it("never lets another tenant's cancels attach or crowd out this tenant", async () => {
    const target = canceledRun({
      id: "run-target",
      flowName: "Target flow",
      createdAt: "2026-11-13T09:00:00Z",
      cancelAt: "2026-11-23T10:00:00Z"
    });
    const others = Array.from({ length: 100 }, (_, i) =>
      canceledRun({
        id: `run-other-${String(i).padStart(3, "0")}`,
        businessId: "biz-2",
        phone: `+1555000${String(1000 + i)}`,
        flowName: `Other flow ${i}`,
        createdAt: "2026-11-23T09:00:00Z",
        cancelAt: "2026-11-23T09:30:00Z"
      })
    );
    const client = new FakeCanceledRunsClient([target, ...others]);
    const { runs, incomplete } = await loadStoppedRuns(client, BUSINESS, SINCE);
    expect(incomplete).toBe(false);
    expect(runs).toHaveLength(1);
    const out = attachStoppedFlows([targetOptOut()], runs);
    expect(out[0].stoppedFlows).toEqual(["Target flow"]);
  });

  it("leaves a contact with no in-window cancels without a Stopped line", async () => {
    const client = new FakeCanceledRunsClient([
      canceledRun({ id: "run-other", phone: "+15559876543", flowName: "Other flow" })
    ]);
    const { runs, incomplete } = await loadStoppedRuns(client, BUSINESS, SINCE);
    expect(incomplete).toBe(false);
    const out = attachStoppedFlows([targetOptOut()], runs);
    expect(out).toEqual([targetOptOut()]);
    expect("stoppedFlows" in out[0]).toBe(false);
  });

  it("marks the Stopped list incomplete when the ceiling is hit", async () => {
    const rows = Array.from({ length: 7 }, (_, i) =>
      canceledRun({ id: `run-${String(i + 1).padStart(3, "0")}`, flowName: `Flow ${i + 1}` })
    );
    const client = new FakeCanceledRunsClient(rows);
    const { runs, incomplete } = await loadStoppedRuns(client, BUSINESS, SINCE, {
      pageSize: 2,
      ceiling: 5
    });
    expect(runs).toHaveLength(5);
    expect(incomplete).toBe(true);
    const out = attachStoppedFlows([targetOptOut()], runs, { incomplete });
    expect(out[0].stoppedFlowsIncomplete).toBe(true);
    const model = buildDigestEmailModel({
      window: "daily",
      businessName: "HQ",
      activity: { ...emptyActivity(), contactOptOuts: out }
    });
    const lines = model.sections.find((s) => s.heading === "Opt-outs (1)")?.lines;
    expect(lines?.[0]).toContain("(incomplete list)");
  });

  it("does not mark incomplete when the load ends exactly at the ceiling", async () => {
    const rows = Array.from({ length: 5 }, (_, i) =>
      canceledRun({ id: `run-${String(i + 1).padStart(3, "0")}`, flowName: `Flow ${i + 1}` })
    );
    const client = new FakeCanceledRunsClient(rows);
    const { runs, incomplete } = await loadStoppedRuns(client, BUSINESS, SINCE, {
      pageSize: 2,
      ceiling: 5
    });
    expect(runs).toHaveLength(5);
    expect(incomplete).toBe(false);
    const out = attachStoppedFlows([targetOptOut()], runs, { incomplete });
    expect("stoppedFlowsIncomplete" in out[0]).toBe(false);
  });

  it("truncates to the ceiling when a page overshoots it", async () => {
    const rows = Array.from({ length: 7 }, (_, i) =>
      canceledRun({ id: `run-${String(i + 1).padStart(3, "0")}`, flowName: `Flow ${i + 1}` })
    );
    const client = new FakeCanceledRunsClient(rows);
    const { runs, incomplete } = await loadStoppedRuns(client, BUSINESS, SINCE, {
      pageSize: 3,
      ceiling: 5
    });
    expect(runs).toHaveLength(5);
    expect(incomplete).toBe(true);
  });

  it("throws when a page read fails, so the digest sends without Stopped lines", async () => {
    const client = new FakeCanceledRunsClient([
      canceledRun({ id: "run-001" }),
      canceledRun({ id: "run-002" }),
      canceledRun({ id: "run-003" })
    ]);
    client.errorOnPage = 1;
    await expect(
      loadStoppedRuns(client, BUSINESS, SINCE, { pageSize: 2 })
    ).rejects.toThrow("boom");
  });

  it("throws when the first page read fails", async () => {
    const client = new FakeCanceledRunsClient([canceledRun({ id: "run-001" })]);
    client.errorOnPage = 0;
    await expect(loadStoppedRuns(client, BUSINESS, SINCE)).rejects.toThrow("boom");
  });

  it("throws when the ceiling peek read fails", async () => {
    const rows = Array.from({ length: 7 }, (_, i) =>
      canceledRun({ id: `run-${String(i + 1).padStart(3, "0")}`, flowName: `Flow ${i + 1}` })
    );
    const client = new FakeCanceledRunsClient(rows);
    client.errorOnPage = 2;
    await expect(
      loadStoppedRuns(client, BUSINESS, SINCE, { pageSize: 3, ceiling: 5 })
    ).rejects.toThrow("boom");
  });

  it("marks incomplete when a page overshoots the ceiling and the peek is empty", async () => {
    // 6 rows, pageSize 3, ceiling 5: pages of 3 and 3 push runs to 6, the
    // peek past the ceiling finds nothing, but the 6th loaded row is
    // itself proof the list is partial, so the truncate must not be silent.
    const rows = Array.from({ length: 6 }, (_, i) =>
      canceledRun({ id: `run-${String(i + 1).padStart(3, "0")}`, flowName: `Flow ${i + 1}` })
    );
    const client = new FakeCanceledRunsClient(rows);
    const { runs, incomplete } = await loadStoppedRuns(client, BUSINESS, SINCE, {
      pageSize: 3,
      ceiling: 5
    });
    expect(runs).toHaveLength(5);
    expect(incomplete).toBe(true);
  });

  it("marks incomplete when a short last page overshoots the ceiling", async () => {
    // 7 rows in one short page of 10, ceiling 5: the loop breaks on the
    // short page before any ceiling check, so the truncate after the loop
    // must still mark the list incomplete.
    const rows = Array.from({ length: 7 }, (_, i) =>
      canceledRun({ id: `run-${String(i + 1).padStart(3, "0")}`, flowName: `Flow ${i + 1}` })
    );
    const client = new FakeCanceledRunsClient(rows);
    const { runs, incomplete } = await loadStoppedRuns(client, BUSINESS, SINCE, {
      pageSize: 10,
      ceiling: 5
    });
    expect(runs).toHaveLength(5);
    expect(incomplete).toBe(true);
  });

  it("does not mark incomplete when the peek past the ceiling is empty", async () => {
    const rows = Array.from({ length: 4 }, (_, i) =>
      canceledRun({ id: `run-${String(i + 1).padStart(3, "0")}`, flowName: `Flow ${i + 1}` })
    );
    const client = new FakeCanceledRunsClient(rows);
    const { runs, incomplete } = await loadStoppedRuns(client, BUSINESS, SINCE, {
      pageSize: 2,
      ceiling: 4
    });
    expect(runs).toHaveLength(4);
    expect(incomplete).toBe(false);
  });

  it("treats a non-array page as an empty page", async () => {
    const client = new FakeCanceledRunsClient([canceledRun({ id: "run-001" })]);
    client.nonArrayOnPage = 0;
    const { runs, incomplete } = await loadStoppedRuns(client, BUSINESS, SINCE);
    expect(runs).toEqual([]);
    expect(incomplete).toBe(false);
  });
});

describe("digest_builder buildDigestEmailModel", () => {
  it("builds a full daily model with every section", () => {
    const activity: DigestActivity = {
      chatTurns: 1,
      smsInbound: 2,
      smsOutbound: 3,
      smsThreads: [],
      calls: [
        { caller_e164: "+15550001111", status: "completed", started_at: "t1" },
        { caller_e164: null, status: "errored", started_at: "t2" }
      ],
      aiFlowRuns: [makeRun()],
      newCustomers: [
        { display_name: "Pat", customer_e164: "+15552220000" },
        { display_name: null, customer_e164: "+15553330000" }
      ],
      urgentAlerts: 1,
      notificationsDelivered: 4
    };
    const model = buildDigestEmailModel({
      window: "daily",
      businessName: "Acme Plumbing",
      activity
    });

    expect(model.subject).toBe("Daily summary, Acme Plumbing (11 events)");
    expect(model.intro).toContain("the last 24 hours");
    expect(model.sections.map((s) => s.heading)).toEqual([
      "Conversations",
      "Calls (2)",
      "AiFlow runs (1)",
      "New customers (2)",
      "Status"
    ]);
    const convo = model.sections[0];
    expect(convo.lines).toEqual(["Dashboard chat: 1 turn", "Texts: 2 received, 3 sent"]);
    expect(model.sections[1].lines).toEqual([
      "+15550001111, completed",
      "unknown caller, errored"
    ]);
    expect(model.sections[2].lines).toEqual(["Lead intake, done"]);
    expect(model.sections[3].lines).toEqual(["Pat (+15552220000)", "+15553330000"]);
    expect(model.sections[4].lines).toEqual([
      "Urgent alerts: 1",
      "Notifications delivered: 4"
    ]);
    expect(model.activitySummary).toBe("11 events, 2 calls, 5 texts, 1 AiFlow runs, 1 urgent");
  });

  it("pluralizes chat turns and omits empty sections", () => {
    const model = buildDigestEmailModel({
      window: "weekly",
      businessName: "Acme",
      activity: { ...emptyActivity(), chatTurns: 2 }
    });
    expect(model.subject).toBe("Weekly summary, Acme (2 events)");
    expect(model.sections.map((s) => s.heading)).toEqual(["Conversations", "Status"]);
    expect(model.sections[0].lines).toEqual(["Dashboard chat: 2 turns"]);
    expect(model.activitySummary).toBe("2 events");
  });

  it("skips the conversations section entirely when there are no chats or texts", () => {
    const model = buildDigestEmailModel({
      window: "daily",
      businessName: "Acme",
      activity: {
        ...emptyActivity(),
        calls: [{ caller_e164: "+1", status: "completed", started_at: "t" }]
      }
    });
    expect(model.subject).toContain("(1 event)");
    expect(model.sections.map((s) => s.heading)).toEqual(["Calls (1)", "Status"]);
    expect(model.activitySummary).toBe("1 events, 1 calls");
  });

  it("caps long call, run, and customer lists with overflow lines", () => {
    const calls = Array.from({ length: 12 }, (_, i) => ({
      caller_e164: `+1555000${i}`,
      status: "completed",
      started_at: "t"
    }));
    const runs = Array.from({ length: AI_FLOW_RECAP_MAX_RUNS + 2 }, () => makeRun());
    const customers = Array.from({ length: 11 }, (_, i) => ({
      display_name: null,
      customer_e164: `+1666000${i}`
    }));
    const model = buildDigestEmailModel({
      window: "daily",
      businessName: "Acme",
      activity: { ...emptyActivity(), calls, aiFlowRuns: runs, newCustomers: customers }
    });

    const callSection = model.sections.find((s) => s.heading === "Calls (12)")!;
    expect(callSection.lines).toHaveLength(11);
    expect(callSection.lines.at(-1)).toBe("…and 2 more");

    const runSection = model.sections.find((s) =>
      s.heading.startsWith("AiFlow runs")
    )!;
    expect(runSection.lines).toHaveLength(AI_FLOW_RECAP_MAX_RUNS + 1);
    expect(runSection.lines.at(-1)).toBe("…and 2 more runs");

    const custSection = model.sections.find((s) => s.heading.startsWith("New customers"))!;
    expect(custSection.lines).toHaveLength(11);
    expect(custSection.lines.at(-1)).toBe("…and 1 more");
  });
});

describe("buildDigestEventLinks", () => {
  it("returns no events for an empty window", () => {
    expect(buildDigestEventLinks(emptyActivity())).toEqual([]);
  });

  it("builds one deep link per call, run, and customer plus text/chat roll-ups", () => {
    const activity: DigestActivity = {
      ...emptyActivity(),
      chatTurns: 3,
      smsInbound: 2,
      smsOutbound: 1,
      calls: [
        { caller_e164: "+15551111111", status: "completed", started_at: "2026-06-11T10:00:00Z" },
        { caller_e164: null, status: "missed", started_at: "2026-06-11T11:00:00Z" }
      ],
      aiFlowRuns: [makeRun({ flowName: "ReferralExchange lead", status: "done" })],
      newCustomers: [
        { display_name: "Domenico Siciliano", customer_e164: "+14695555555" },
        { display_name: null, customer_e164: "+14805555555" }
      ]
    };
    const events = buildDigestEventLinks(activity);
    expect(events).toEqual([
      {
        label: "Call: +15551111111 (completed)",
        href: "/dashboard/calls",
        at: "2026-06-11T10:00:00Z"
      },
      {
        label: "Call: unknown caller (missed)",
        href: "/dashboard/calls",
        at: "2026-06-11T11:00:00Z"
      },
      {
        label: "AiFlow: ReferralExchange lead (done)",
        href: "/dashboard/aiflows",
        at: "2026-06-11T12:00:00Z"
      },
      {
        label: "New customer: Domenico Siciliano (+14695555555)",
        href: "/dashboard/customers/%2B14695555555"
      },
      {
        label: "New customer: +14805555555",
        href: "/dashboard/customers/%2B14805555555"
      },
      { label: "Texts: 2 received, 1 sent", href: "/dashboard/messages" },
      { label: "Dashboard chat: 3 turns", href: "/dashboard/chat" }
    ]);
  });

  it("uses singular wording for one chat turn and includes texts when only outbound exist", () => {
    const events = buildDigestEventLinks({
      ...emptyActivity(),
      chatTurns: 1,
      smsOutbound: 4
    });
    expect(events).toEqual([
      { label: "Texts: 0 received, 4 sent", href: "/dashboard/messages" },
      { label: "Dashboard chat: 1 turn", href: "/dashboard/chat" }
    ]);
  });

  it("links a prospect opt-out to the marketing page", () => {
    const events = buildDigestEventLinks({
      ...emptyActivity(),
      outreachOptOuts: [
        {
          email: "pat@example.com",
          name: "Pat's Plumbing",
          at: "2026-10-23T15:00:00Z",
          detail: "asked to stop by reply"
        },
        { email: "quiet@example.com", name: "", at: "" }
      ]
    });
    expect(events).toEqual([
      {
        label: "Prospect opted out: pat@example.com (Pat's Plumbing): asked to stop by reply",
        href: "/dashboard/marketing",
        at: "2026-10-23T15:00:00Z"
      },
      {
        label: "Prospect opted out: quiet@example.com",
        href: "/dashboard/marketing"
      }
    ]);
  });

  it("caps the stored events list", () => {
    const calls = Array.from({ length: DIGEST_EVENT_LINKS_MAX + 5 }, (_, i) => ({
      caller_e164: `+1555${String(i).padStart(7, "0")}`,
      status: "completed",
      started_at: "2026-06-11T10:00:00Z"
    }));
    const events = buildDigestEventLinks({ ...emptyActivity(), calls });
    expect(events).toHaveLength(DIGEST_EVENT_LINKS_MAX);
  });

  it("emits one deep-linked event per texting thread, newest-thread first", () => {
    const events = buildDigestEventLinks({
      ...emptyActivity(),
      smsInbound: 3,
      smsOutbound: 2,
      smsThreads: [
        {
          counterpart: "+14695555555",
          inbound: 2,
          outbound: 1,
          lastAt: "2026-06-11T12:00:00Z"
        },
        { counterpart: "73339", inbound: 1, outbound: 1, lastAt: "2026-06-11T09:00:00Z" }
      ]
    });
    expect(events).toEqual([
      {
        label: "Texts with +14695555555: 2 received, 1 sent",
        href: "/dashboard/messages/%2B14695555555",
        at: "2026-06-11T12:00:00Z"
      },
      {
        label: "Texts with 73339: 1 received, 1 sent",
        href: "/dashboard/messages/73339",
        at: "2026-06-11T09:00:00Z"
      }
    ]);
  });

  it("falls back to the index roll-up when counts exist but no thread parsed", () => {
    const events = buildDigestEventLinks({
      ...emptyActivity(),
      smsInbound: 1,
      smsOutbound: 0,
      smsThreads: []
    });
    expect(events).toEqual([{ label: "Texts: 1 received, 0 sent", href: "/dashboard/messages" }]);
  });

  it("adds an index roll-up alongside per-thread links when some texts are unparsed", () => {
    const events = buildDigestEventLinks({
      ...emptyActivity(),
      // 3 inbound counted but only 2 mapped to a thread -> 1 unparsed.
      smsInbound: 3,
      smsOutbound: 1,
      smsThreads: [
        { counterpart: "+14695555555", inbound: 2, outbound: 1, lastAt: "2026-06-11T12:00:00Z" }
      ]
    });
    expect(events).toEqual([
      {
        label: "Texts with +14695555555: 2 received, 1 sent",
        href: "/dashboard/messages/%2B14695555555",
        at: "2026-06-11T12:00:00Z"
      },
      { label: "Texts: 3 received, 1 sent", href: "/dashboard/messages" }
    ]);
  });

  it("reserves the text roll-up and chat from the cap when detail overflows", () => {
    const calls = Array.from({ length: DIGEST_EVENT_LINKS_MAX + 5 }, (_, i) => ({
      caller_e164: `+1555${String(i).padStart(7, "0")}`,
      status: "completed",
      started_at: "2026-06-11T10:00:00Z"
    }));
    const events = buildDigestEventLinks({
      ...emptyActivity(),
      chatTurns: 2,
      smsInbound: 4,
      smsOutbound: 0,
      smsThreads: [
        { counterpart: "+19998887777", inbound: 4, outbound: 0, lastAt: "2026-06-11T11:00:00Z" }
      ],
      calls
    });
    expect(events).toHaveLength(DIGEST_EVENT_LINKS_MAX);
    // Even buried behind 35 calls, the texts and chat are guaranteed a slot.
    expect(events.at(-1)).toEqual({ label: "Dashboard chat: 2 turns", href: "/dashboard/chat" });
    expect(events.at(-2)).toEqual({ label: "Texts: 4 received, 0 sent", href: "/dashboard/messages" });
  });

  it("reserves chat from the cap even when there are no texts", () => {
    const calls = Array.from({ length: DIGEST_EVENT_LINKS_MAX + 5 }, (_, i) => ({
      caller_e164: `+1555${String(i).padStart(7, "0")}`,
      status: "completed",
      started_at: "2026-06-11T10:00:00Z"
    }));
    const events = buildDigestEventLinks({ ...emptyActivity(), chatTurns: 1, calls });
    expect(events).toHaveLength(DIGEST_EVENT_LINKS_MAX);
    expect(events.at(-1)).toEqual({ label: "Dashboard chat: 1 turn", href: "/dashboard/chat" });
  });
});

describe("digest_builder isRenderableSmsSender", () => {
  it("accepts E.164 and 3-8 digit short codes, rejects everything else", () => {
    expect(isRenderableSmsSender("+14695555555")).toBe(true);
    expect(isRenderableSmsSender("73339")).toBe(true);
    expect(isRenderableSmsSender("123")).toBe(true);
    expect(isRenderableSmsSender("123456789")).toBe(false);
    expect(isRenderableSmsSender("notaphone")).toBe(false);
    expect(isRenderableSmsSender("")).toBe(false);
  });
});

describe("digest_builder smsCounterpartFromPayload", () => {
  function env(from: unknown) {
    return { data: { payload: { from } } };
  }

  it("reads from an object phone_number", () => {
    expect(smsCounterpartFromPayload(env({ phone_number: "+14695555555" }))).toBe("+14695555555");
  });

  it("reads a bare string sender (short code)", () => {
    expect(smsCounterpartFromPayload(env("73339"))).toBe("73339");
  });

  it("returns null for unrenderable, missing, or malformed shapes", () => {
    expect(smsCounterpartFromPayload(env({ phone_number: "garbage" }))).toBeNull();
    expect(smsCounterpartFromPayload(env("garbage"))).toBeNull();
    expect(smsCounterpartFromPayload(env(undefined))).toBeNull();
    expect(smsCounterpartFromPayload(env({}))).toBeNull();
    expect(smsCounterpartFromPayload({ data: {} })).toBeNull();
    expect(smsCounterpartFromPayload({})).toBeNull();
    expect(smsCounterpartFromPayload(null)).toBeNull();
    expect(smsCounterpartFromPayload("nope")).toBeNull();
  });
});

describe("digest_builder groupSmsThreads", () => {
  it("groups by counterpart, tallies direction, and sorts newest-thread first", () => {
    const threads = groupSmsThreads([
      { counterpart: "+1111", direction: "inbound", at: "2026-06-11T08:00:00Z" },
      { counterpart: "+1111", direction: "outbound", at: "2026-06-11T09:00:00Z" },
      { counterpart: "+2222", direction: "inbound", at: "2026-06-11T07:00:00Z" },
      { counterpart: "+1111", direction: "inbound", at: "2026-06-11T08:30:00Z" }
    ]);
    expect(threads).toEqual([
      { counterpart: "+1111", inbound: 2, outbound: 1, lastAt: "2026-06-11T09:00:00Z" },
      { counterpart: "+2222", inbound: 1, outbound: 0, lastAt: "2026-06-11T07:00:00Z" }
    ]);
  });

  it("keeps the earliest lastAt when later messages are older and handles empty input", () => {
    expect(groupSmsThreads([])).toEqual([]);
    const threads = groupSmsThreads([
      { counterpart: "+1", direction: "outbound", at: "2026-06-11T12:00:00Z" },
      { counterpart: "+1", direction: "inbound", at: "2026-06-11T06:00:00Z" }
    ]);
    expect(threads).toEqual([
      { counterpart: "+1", inbound: 1, outbound: 1, lastAt: "2026-06-11T12:00:00Z" }
    ]);
  });

  it("treats threads with identical lastAt as equal in the sort", () => {
    const threads = groupSmsThreads([
      { counterpart: "+1", direction: "inbound", at: "2026-06-11T10:00:00Z" },
      { counterpart: "+2", direction: "inbound", at: "2026-06-11T10:00:00Z" }
    ]);
    expect(threads).toEqual([
      { counterpart: "+1", inbound: 1, outbound: 0, lastAt: "2026-06-11T10:00:00Z" },
      { counterpart: "+2", inbound: 1, outbound: 0, lastAt: "2026-06-11T10:00:00Z" }
    ]);
  });

  it("reorders an earlier-seen thread below a later one (newest first)", () => {
    const threads = groupSmsThreads([
      { counterpart: "+1", direction: "inbound", at: "2026-06-11T08:00:00Z" },
      { counterpart: "+2", direction: "inbound", at: "2026-06-11T10:00:00Z" }
    ]);
    expect(threads).toEqual([
      { counterpart: "+2", inbound: 1, outbound: 0, lastAt: "2026-06-11T10:00:00Z" },
      { counterpart: "+1", inbound: 1, outbound: 0, lastAt: "2026-06-11T08:00:00Z" }
    ]);
  });
});

describe("hiddenDigestFlowIds", () => {
  /**
   * The per-flow digest mute (`definition.options.hideFromDigest`). It exists
   * because HQ's Gmail triage polls all day: the Aug 17 2026 daily summary was
   * 17 identical "Team inbox triage (HQ), done" lines with the day's one real
   * call underneath them.
   *
   * Its output is used to exclude runs in the QUERY, not after it, because the
   * runs read is capped at 25 rows and a chatty flow would otherwise evict the
   * runs the owner wanted rather than merely sit beside them.
   */
  it("returns only the flows that opted out", () => {
    expect(
      hiddenDigestFlowIds([
        { id: "muted", definition: { options: { hideFromDigest: true } } },
        { id: "loud", definition: { options: { hideFromDigest: false } } },
        { id: "unset", definition: { options: { starAlerts: true } } },
        { id: "no-options", definition: { steps: [] } }
      ])
    ).toEqual(["muted"]);
  });

  it("treats an unreadable stored definition as not hidden, never a throw", () => {
    // A digest is a display concern and definitions in the table can predate
    // any given schema version. Failing here would cost the business its whole
    // summary email over a shape nobody can read.
    expect(
      hiddenDigestFlowIds([
        { id: "a", definition: null },
        { id: "b", definition: "not an object" },
        { id: "c", definition: [] },
        { id: "d", definition: { options: null } },
        { id: "e", definition: { options: [] } },
        { id: "f" },
        { id: 7, definition: { options: { hideFromDigest: true } } },
        { id: "", definition: { options: { hideFromDigest: true } } },
        {}
      ])
    ).toEqual([]);
  });

  it("takes only a literal true, so a truthy string does not mute a flow", () => {
    // The value is read straight off stored JSON, where a hand-edited "true"
    // or a 1 is exactly the kind of thing that shows up. Silently muting a
    // flow the owner never muted is the failure worth ruling out.
    expect(
      hiddenDigestFlowIds([
        { id: "a", definition: { options: { hideFromDigest: "true" } } },
        { id: "b", definition: { options: { hideFromDigest: 1 } } }
      ])
    ).toEqual([]);
  });

  it("returns an empty list for no flows at all", () => {
    expect(hiddenDigestFlowIds([])).toEqual([]);
  });
});
