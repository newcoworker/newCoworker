import { describe, expect, it, vi } from "vitest";
import {
  claimAlertAudience,
  claimByHandMessage,
  isPartnerLeadClaimStep,
  sendClaimByHandAlert
} from "../supabase/functions/_shared/ai_flows/claim_failure_alert";
import type { RosterPhoneRow } from "../supabase/functions/_shared/ai_flows/roster_availability";

/**
 * A partner-lead claim click that does not succeed (HomeLight run
 * 51ffe613, HTTP 404 on the claim, no matching control) must fail the run
 * in the open and tell the owner to claim the lead by hand. The audience
 * is the team-broadcast roster plus the account owner, then the same
 * time-off filter live transfer already uses.
 */

const CLOCK = { isoDate: "2026-10-20", weekday: "tue" as const, minutes: 10 * 60 };
const DAVE = "+16025245719";
const GABBY = "+14807202013";
const JASON = "+14807039575";
const AMY = "+16025550122";

function row(
  id: string,
  phone: string,
  extra: Partial<RosterPhoneRow> & { tags?: string[] | null } = {}
): RosterPhoneRow & { tags?: string[] | null } {
  return { id, name: id, phone_e164: phone, ...extra };
}

const ROSTER: Array<RosterPhoneRow & { tags?: string[] | null }> = [
  row("dave", DAVE, { team_broadcast_enabled: true, tags: ["seller", "buyer"] }),
  row("gabby", GABBY, { team_broadcast_enabled: true, tags: ["seller"] }),
  row("jason", JASON, { team_broadcast_enabled: true, tags: ["buyer"] }),
  row("amy", AMY, {
    routing_enabled: false,
    named_routing_enabled: true,
    named_broadcast_enabled: true,
    team_broadcast_enabled: false,
    tags: ["seller", "buyer"]
  })
];

describe("isPartnerLeadClaimStep", () => {
  it("recognizes HomeLight claim steps and a Clever accept step", () => {
    for (const id of ["claim_click", "claim_text", "claim_retry", "claim_again", "claim-retry", "Claim_Click"]) {
      expect(isPartnerLeadClaimStep({ id, type: "browse_action", actions: [] })).toBe(true);
    }
    expect(
      isPartnerLeadClaimStep({
        id: " accept ",
        type: "browse_action",
        actions: [{ target: "Something else" }]
      })
    ).toBe(true);
  });

  it("recognizes a claim or Accept click even when the step id does not say so", () => {
    expect(
      isPartnerLeadClaimStep({
        id: "open_row",
        type: "browse_action",
        actions: [{ target: "Call me to claim referral" }]
      })
    ).toBe(true);
    expect(
      isPartnerLeadClaimStep({
        id: "open_row",
        type: "browse_action",
        actions: [{ target: "  Accept  " }]
      })
    ).toBe(true);
    expect(
      isPartnerLeadClaimStep({
        id: "open_row",
        type: "browse_action",
        actions: [{ target: "call me to CLAIM" }, { target: "Referrals" }]
      })
    ).toBe(true);
  });

  it("ignores portal navigation, extracts, and ids that only start with claim", () => {
    expect(
      isPartnerLeadClaimStep({
        id: "claimed_agent",
        type: "browse_action",
        actions: [{ target: "Referrals" }]
      })
    ).toBe(false);
    expect(
      isPartnerLeadClaimStep({
        id: "accepted",
        type: "browse_action",
        actions: [{ target: "Referrals" }]
      })
    ).toBe(false);
    expect(
      isPartnerLeadClaimStep({
        id: "claim_verify",
        type: "browse_extract",
        actions: [{ target: "Call me to claim referral" }]
      })
    ).toBe(false);
    expect(
      isPartnerLeadClaimStep({
        id: "open_referrals",
        type: "browse_action",
        actions: [{ target: "Referrals" }, {}]
      })
    ).toBe(false);
    expect(isPartnerLeadClaimStep({ id: "", type: "browse_action" })).toBe(false);
    expect(isPartnerLeadClaimStep({ type: "browse_action", actions: [{ target: "Referrals" }] })).toBe(
      false
    );
    expect(isPartnerLeadClaimStep({ type: "send_sms" })).toBe(false);
  });
});

describe("claimByHandMessage", () => {
  const full = {
    lead_name: "Maria",
    lead_type: "seller",
    city: "Mesa",
    price: "$420K",
    lead_phone: "+16025550100",
    lead_email: "maria@example.com",
    leadUrl: "https://hmlt.co/abc"
  };

  it("names the lead, the deal, both ways to reach them, and the portal link", () => {
    const message = claimByHandMessage(full, { url: "https://example.com/ignored" });
    expect(message).toBe(
      "Claim this lead by hand: Maria, seller in Mesa (~$420K). +16025550100, maria@example.com.\nPortal: https://hmlt.co/abc"
    );
    expect(message).not.toContain("\u2014");
  });

  it("drops the extractor's none placeholder and falls through invitee fields", () => {
    expect(
      claimByHandMessage(
        {
          lead_name: "none",
          lead_first_name: "NONE",
          invitee_name: "James",
          lead_phone: " none ",
          invitee_phone: "+16025550111",
          lead_email: "",
          invitee_email: "james@example.com",
          lead_url: "none",
          page_url: "https://portal.example/lead"
        },
        null
      )
    ).toBe(
      "Claim this lead by hand: James. +16025550111, james@example.com.\nPortal: https://portal.example/lead"
    );
  });

  it("uses the first name, a city without a type, and portal_url in that order", () => {
    expect(
      claimByHandMessage(
        { lead_first_name: "Maria", city: "Mesa", portal_url: "https://portal.example/m" },
        { url: "https://example.com/nope" }
      )
    ).toBe("Claim this lead by hand: Maria, in Mesa.\nPortal: https://portal.example/m");
  });

  it("says this lead when nobody was extracted, and takes the link from the trigger", () => {
    expect(claimByHandMessage({ lead_name: "  ", price: 420 }, null)).toBe(
      "Claim this lead by hand: this lead."
    );
    expect(
      claimByHandMessage(
        { lead_type: "seller", price: "$420K" },
        { url: "  ", windowText: "see https://hmlt.co/from-text now" }
      )
    ).toBe("Claim this lead by hand: this lead, seller (~$420K).\nPortal: https://hmlt.co/from-text");
    expect(claimByHandMessage({}, { url: 12, windowText: "no link here" })).toBe(
      "Claim this lead by hand: this lead."
    );
    expect(claimByHandMessage(null, { url: " https://hmlt.co/direct " })).toBe(
      "Claim this lead by hand: this lead.\nPortal: https://hmlt.co/direct"
    );
    expect(
      claimByHandMessage(
        {
          lead_first_name: "Sharon",
          lead_type: "seller",
          city: "Mesa",
          price: "$640K",
          lead_phone: "+16025550122",
          lead_address: "123 Main St, Mesa, AZ 85205"
        },
        { url: "https://hmlt.co/sharon" },
        `click failed ${"x".repeat(200)}`
      )
    ).toBe(
      "A referral run failed: Sharon, seller in Mesa (~$640K). +16025550122. click failed " +
        `${"x".repeat(107)}\nAddress: 123 Main St, Mesa, AZ 85205\nPortal: https://hmlt.co/sharon`
    );
    expect(claimByHandMessage({ lead_name: "Sharon" }, null, "   ")).toBe(
      "Claim this lead by hand: Sharon."
    );
  });

  it("keeps the lead summary and drops the referrals-row selector", () => {
    const selector =
      'browse_action: click_selector "[data-test="referralsList-row"]:has([data-test="referralsList-rowClientName"]:has-text("Ronald"))": Timeout 10000ms exceeded';
    const message = claimByHandMessage(
      {
        lead_first_name: "Ronald",
        lead_type: "seller",
        city: "Queen Creek",
        lead_phone: "+14805550100",
        leadUrl: "https://hmlt.co/example"
      },
      null,
      selector
    );
    expect(message).toContain("A referral run failed: Ronald, seller in Queen Creek");
    expect(message).toContain("+14805550100");
    expect(message).toContain("https://hmlt.co/example");
    expect(message).not.toContain("referralsList");
    expect(message).not.toContain("click_selector");
    expect(message).not.toContain("browse_action");
    expect(message).not.toContain("Timeout");
    expect(message).not.toContain("data-test");
    expect(message.toLowerCase()).not.toContain("still trying");
    expect(message.toLowerCase()).not.toContain("pending");
    expect(message.includes("\u2014")).toBe(false);
  });
});

describe("claimAlertAudience", () => {
  it("texts available teammates and the owner, and skips the person on time off", () => {
    expect(
      claimAlertAudience({
        roster: ROSTER,
        offIds: new Set(["gabby"]),
        clock: CLOCK,
        ownerE164: AMY,
        leadTag: "seller"
      })
    ).toEqual({
      recipients: [DAVE, AMY],
      ownerKeptDespiteTimeOff: false,
      fellBackToOwner: false
    });
  });

  it("drops the owner when someone else can take the lead", () => {
    expect(
      claimAlertAudience({
        roster: ROSTER,
        offIds: new Set(["amy"]),
        clock: CLOCK,
        ownerE164: AMY,
        leadTag: "seller"
      }).recipients
    ).toEqual([DAVE, GABBY]);
  });

  it("keeps the owner when every teammate is on time off", () => {
    expect(
      claimAlertAudience({
        roster: ROSTER,
        offIds: new Set(["dave", "gabby", "jason", "amy"]),
        clock: CLOCK,
        ownerE164: AMY,
        leadTag: "seller"
      })
    ).toEqual({
      recipients: [AMY],
      ownerKeptDespiteTimeOff: true,
      fellBackToOwner: false
    });
  });

  it("keeps an owner number that is not on the roster when the team is on time off", () => {
    const team = [row("gabby", GABBY, { team_broadcast_enabled: true })];
    expect(
      claimAlertAudience({
        roster: team,
        offIds: new Set(["gabby"]),
        clock: CLOCK,
        ownerE164: AMY,
        leadTag: null
      })
    ).toEqual({
      recipients: [AMY],
      ownerKeptDespiteTimeOff: false,
      fellBackToOwner: false
    });
  });

  it("returns nobody when the team is off and the account has no owner number", () => {
    expect(
      claimAlertAudience({
        roster: [row("gabby", GABBY, { team_broadcast_enabled: true })],
        offIds: new Set(["gabby"]),
        clock: CLOCK,
        ownerE164: " ",
        leadTag: ""
      })
    ).toEqual({
      recipients: [],
      ownerKeptDespiteTimeOff: false,
      fellBackToOwner: false
    });
  });
});

type RowResult = { data?: unknown; error?: { message: string } | null };

function claimDb(tables: Record<string, RowResult>, opts: { throwInsert?: boolean } = {}) {
  const inserts: Array<{ table: string; row: Record<string, unknown> }> = [];
  const db = {
    from(table: string) {
      const api = {
        select() {
          return api;
        },
        eq() {
          return api;
        },
        maybeSingle() {
          return Promise.resolve(tables[table] ?? { data: null, error: null });
        },
        insert(row: Record<string, unknown>) {
          inserts.push({ table, row });
          if (opts.throwInsert && table === "notifications") {
            return Promise.reject(new Error("insert boom"));
          }
          const scripted = tables[`${table}:insert`];
          return Promise.resolve({ error: scripted?.error ?? null });
        },
        then(onFulfilled: (value: RowResult) => unknown, onRejected?: (reason: unknown) => unknown) {
          return Promise.resolve(tables[table] ?? { data: null, error: null }).then(
            onFulfilled,
            onRejected
          );
        }
      };
      return api;
    }
  };
  return { db, inserts };
}

const BIZ = "biz-1";
const RUN = "run-1";
const FLOW = "flow-1";
const NOW = new Date("2026-10-20T17:00:00Z");

function loadedTables(over: Record<string, RowResult> = {}): Record<string, RowResult> {
  return {
    businesses: { data: { timezone: "America/Phoenix" }, error: null },
    ai_flow_team_members: {
      data: [
        {
          id: "dave",
          name: "Dave",
          phone_e164: DAVE,
          team_broadcast_enabled: true,
          tags: ["seller"]
        },
        {
          id: "gabby",
          name: "Gabby",
          phone_e164: GABBY,
          team_broadcast_enabled: true,
          tags: ["seller"]
        },
        {
          id: "jason",
          name: "Jason",
          phone_e164: JASON,
          team_broadcast_enabled: true,
          tags: ["buyer"]
        },
        {
          id: "amy",
          name: "Amy",
          phone_e164: AMY,
          team_broadcast_enabled: false,
          named_routing_enabled: true,
          tags: ["seller"]
        }
      ],
      error: null
    },
    employee_time_off: {
      data: [{ member_id: "gabby", starts_on: "2026-10-15", ends_on: "2026-11-01" }],
      error: null
    },
    business_telnyx_settings: { data: { forward_to_e164: AMY }, error: null },
    ...over
  };
}

describe("sendClaimByHandAlert", () => {
  it("does nothing for a simulated test run", async () => {
    const { db, inserts } = claimDb({});
    const sendSms = vi.fn(async () => ({ ok: true }));
    await expect(
      sendClaimByHandAlert(db, {
        businessId: BIZ,
        runId: RUN,
        flowId: FLOW,
        vars: { lead_name: "Maria" },
        trigger: { test_mode: true },
        testMode: true,
        sendSms
      })
    ).resolves.toBe("skipped_test");
    expect(inserts).toEqual([]);
    expect(sendSms).not.toHaveBeenCalled();
  });

  it("logs the lead, writes a dashboard row, and texts the available people", async () => {
    const { db, inserts } = claimDb(loadedTables());
    const sendSms = vi.fn(async (_to: string, _text: string) => ({ ok: true }));
    const result = await sendClaimByHandAlert(db, {
      businessId: BIZ,
      runId: RUN,
      flowId: FLOW,
      vars: {
        lead_name: "Maria",
        lead_type: "seller",
        city: "Mesa",
        price: "$420K",
        lead_phone: "+16025550100",
        lead_email: "maria@example.com",
        lead_url: "https://hmlt.co/abc"
      },
      trigger: { channel: "sms", windowText: "HomeLight referral" },
      now: NOW,
      sendSms
    });
    expect(result).toBe("alerted");
    const log = inserts.find((row) => row.table === "system_logs");
    expect(log?.row.event).toBe("ai_flow_claim_by_hand");
    expect(log?.row.level).toBe("error");
    expect(log?.row.message).toContain("Claim this lead by hand: Maria");
    expect(log?.row.message).toContain("https://hmlt.co/abc");
    expect(log?.row.payload).toMatchObject({
      run_id: RUN,
      flow_id: FLOW,
      recipients: [DAVE, AMY],
      owner_kept_despite_time_off: false,
      fell_back_to_owner: false
    });
    const note = inserts.find((row) => row.table === "notifications");
    expect(note?.row.delivery_channel).toBe("dashboard");
    expect(note?.row.status).toBe("sent");
    expect(note?.row.summary).toContain("Claim this lead by hand");
    expect(note?.row.payload).toMatchObject({
      taskType: "aiflow_claim_by_hand",
      runId: RUN,
      flowId: FLOW
    });
    expect(sendSms.mock.calls.map((call) => call[0])).toEqual([DAVE, AMY]);
    expect(sendSms.mock.calls[0][1]).toContain("[AiFlow] Claim this lead by hand: Maria");
    expect(sendSms.mock.calls[0][1]).not.toContain(GABBY);
    expect(log?.row.payload).not.toHaveProperty("error");
  });

  it("keeps the raw failure on the system log and out of the text", async () => {
    const selector =
      'browse_action: click_selector "[data-test="referralsList-row"]:has-text("Ronald")"';
    const { db, inserts } = claimDb(loadedTables());
    const sendSms = vi.fn(async (_to: string, _text: string) => ({ ok: true }));
    const result = await sendClaimByHandAlert(db, {
      businessId: BIZ,
      runId: RUN,
      flowId: FLOW,
      vars: { lead_name: "Ronald", lead_type: "seller", city: "Queen Creek" },
      trigger: { channel: "sms" },
      now: NOW,
      reason: selector,
      sendSms
    });
    expect(result).toBe("alerted");
    const log = inserts.find((row) => row.table === "system_logs");
    expect(log?.row.payload).toMatchObject({ error: selector });
    expect(log?.row.message).toContain("A referral run failed: Ronald");
    expect(log?.row.message).not.toContain("referralsList");
    expect(sendSms.mock.calls[0][1]).not.toContain("click_selector");
    const note = inserts.find((row) => row.table === "notifications");
    expect(note?.row.summary).not.toContain("referralsList");
  });

  it("texts only the owner when the roster lookup fails", async () => {
    const { db, inserts } = claimDb(
      loadedTables({ businesses: { data: null, error: { message: "timezone down" } } })
    );
    const sendSms = vi.fn(async (_to: string, _text: string) => ({ ok: false }));
    const result = await sendClaimByHandAlert(db, {
      businessId: BIZ,
      runId: RUN,
      flowId: FLOW,
      vars: { lead_name: "Maria", lead_url: "https://hmlt.co/abc" },
      trigger: { channel: "sms" },
      now: NOW,
      sendSms
    });
    expect(result).toBe("alerted");
    expect(sendSms).toHaveBeenCalledTimes(1);
    expect(sendSms.mock.calls[0][0]).toBe(AMY);
    const log = inserts.find((row) => row.table === "system_logs");
    expect(log?.row.payload).toMatchObject({
      recipients: [AMY],
      fell_back_to_owner: true
    });
  });

  it("reports failed when the owner number cannot be read either", async () => {
    const boom = { data: null, error: { message: "settings down" } };
    const { db, inserts } = claimDb(loadedTables({ business_telnyx_settings: boom }));
    const sendSms = vi.fn(async (_to: string, _text: string) => ({ ok: true }));
    await expect(
      sendClaimByHandAlert(db, {
        businessId: BIZ,
        runId: RUN,
        flowId: FLOW,
        vars: { lead_name: "Maria" },
        trigger: {},
        now: NOW,
        sendSms
      })
    ).resolves.toBe("failed");
    expect(inserts).toEqual([]);
    expect(sendSms).not.toHaveBeenCalled();
  });

  it("reports failed when the dashboard row is rejected and no text is accepted", async () => {
    const { db, inserts } = claimDb(
      loadedTables({
        "notifications:insert": { error: { message: "row rejected" } }
      })
    );
    const sendSms = vi.fn(async (to: string, _text: string) => {
      if (to === DAVE) throw new Error("telnyx down");
      return { ok: false };
    });
    await expect(
      sendClaimByHandAlert(db, {
        businessId: BIZ,
        runId: RUN,
        flowId: FLOW,
        vars: { lead_name: "Maria", lead_type: "seller" },
        trigger: { channel: "webhook" },
        now: NOW,
        sendSms
      })
    ).resolves.toBe("failed");
    expect(inserts.some((row) => row.table === "system_logs")).toBe(true);
    expect(sendSms).toHaveBeenCalledTimes(2);
  });

  it("still alerts when the dashboard insert throws but a text is accepted", async () => {
    const { db } = claimDb(loadedTables(), { throwInsert: true });
    const sendSms = vi.fn(async (to: string, _text: string) => ({ ok: to === AMY }));
    await expect(
      sendClaimByHandAlert(db, {
        businessId: BIZ,
        runId: RUN,
        flowId: FLOW,
        vars: { lead_name: "Maria", lead_type: "seller" },
        trigger: { channel: "webhook" },
        now: NOW,
        sendSms
      })
    ).resolves.toBe("alerted");
    expect(sendSms.mock.calls.map((call) => call[0])).toEqual([DAVE, AMY]);
  });

  it("reports failed when the dashboard insert throws and no SMS sender is wired", async () => {
    const { db } = claimDb(loadedTables(), { throwInsert: true });
    await expect(
      sendClaimByHandAlert(db, {
        businessId: BIZ,
        runId: RUN,
        flowId: FLOW,
        vars: {},
        trigger: { windowText: "plain text, no url" },
        now: NOW
      })
    ).resolves.toBe("failed");
  });

  it("logs with nobody to text when the roster cannot be read and there is no owner number", async () => {
    const { db, inserts } = claimDb(
      loadedTables({
        businesses: { data: null, error: { message: "timezone down" } },
        business_telnyx_settings: { data: null, error: null }
      })
    );
    const sendSms = vi.fn(async () => ({ ok: true }));
    await expect(
      sendClaimByHandAlert(db, {
        businessId: BIZ,
        runId: RUN,
        flowId: FLOW,
        vars: { lead_name: "Maria" },
        trigger: { channel: "sms" },
        sendSms
      })
    ).resolves.toBe("alerted");
    expect(sendSms).not.toHaveBeenCalled();
    const log = inserts.find((row) => row.table === "system_logs");
    expect(log?.row.payload).toMatchObject({ recipients: [], fell_back_to_owner: false });
  });

  it("logs the lead with nobody to text when the account has no owner number", async () => {
    const { db, inserts } = claimDb(
      loadedTables({
        ai_flow_team_members: { data: [], error: null },
        employee_time_off: { data: [], error: null },
        business_telnyx_settings: { data: { forward_to_e164: "  " }, error: null }
      })
    );
    const sendSms = vi.fn(async () => ({ ok: true }));
    await expect(
      sendClaimByHandAlert(db, {
        businessId: BIZ,
        runId: RUN,
        flowId: FLOW,
        vars: { lead_name: "Maria" },
        trigger: null,
        sendSms
      })
    ).resolves.toBe("alerted");
    expect(sendSms).not.toHaveBeenCalled();
    const log = inserts.find((row) => row.table === "system_logs");
    expect(log?.row.payload).toMatchObject({ recipients: [], fell_back_to_owner: false });
  });
});
