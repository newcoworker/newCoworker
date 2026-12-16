import { describe, expect, it } from "vitest";
import {
  INBOUND_AUTHSERV_ID,
  alwaysAllowScopeAllowed,
  delegatedTaskStatus,
  flowRunStatusForDecision,
  approvalChoiceText,
  approvalDisambiguationText,
  approvalReplyAck,
  approvalWhenTasksUnknown,
  taskTableMissing,
  authorizedSenderRole,
  bareEmailAddress,
  emailSenderAuthenticated,
  emailThreadKey,
  bareApprovalDigit,
  looksLikeApprovalCommand,
  openApprovalGates,
  ownerCommandText,
  ownerEmailSource,
  ownerHandoffDisposition,
  parseApprovalCommand,
  pickAlwaysAllowRule,
  refuseAlwaysText,
  resolveOwnerApprovalReply,
  sortApprovalsNewestFirst,
  type OpenApproval
} from "../supabase/functions/_shared/ai_flows/owner_approval_reply";

const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const RECENT = "2026-12-16T11:00:00.000Z";

function gate(partial: Partial<OpenApproval> & Pick<OpenApproval, "id">): OpenApproval {
  return {
    kind: "flow",
    actionLabel: "email to Eli (contact form)",
    options: ["approve", "skip", "cancel"],
    alwaysAllowEligible: true, // pragma: allowlist secret
    actionKind: "send_email",
    flowId: "flow-1",
    promptedAtMs: NOW,
    ...partial
  };
}

describe("parseApprovalCommand", () => {
  it("reads yes, no, skip, cancel, digits, and always allow", () => {
    expect(parseApprovalCommand("  YES please ")).toMatchObject({ optionWord: "approve", remainder: "" });
    expect(parseApprovalCommand("y")).toMatchObject({ optionWord: "approve" });
    expect(parseApprovalCommand("yeah")).toMatchObject({ optionWord: "approve" });
    expect(parseApprovalCommand("yep")).toMatchObject({ optionWord: "approve" });
    expect(parseApprovalCommand("approved")).toMatchObject({ optionWord: "approve" });
    expect(parseApprovalCommand("*\"yes\"*")).toMatchObject({ optionWord: "approve" });
    expect(parseApprovalCommand("[Dashboard] yes\r\nmore")).toMatchObject({ optionWord: "approve" });
    expect(parseApprovalCommand("no")).toMatchObject({ optionWord: "cancel" });
    expect(parseApprovalCommand("nope")).toMatchObject({ optionWord: "cancel" });
    expect(parseApprovalCommand("nah")).toMatchObject({ optionWord: "cancel" });
    expect(parseApprovalCommand("cancel")).toMatchObject({ optionWord: "cancel" });
    expect(parseApprovalCommand("stop")).toMatchObject({ optionWord: "cancel" });
    expect(parseApprovalCommand("reject")).toMatchObject({ optionWord: "cancel" });
    expect(parseApprovalCommand("deny")).toMatchObject({ optionWord: "cancel" });
    expect(parseApprovalCommand("skip it")).toMatchObject({ optionWord: "skip", remainder: "" });
    expect(parseApprovalCommand("yes, Eli please")).toMatchObject({
      optionWord: "approve",
      remainder: "eli"
    });
    expect(parseApprovalCommand("2")).toMatchObject({ digit: 2, optionWord: null });
    expect(parseApprovalCommand("2 skip")).toMatchObject({ digit: 2, optionWord: "skip" });
    expect(parseApprovalCommand("always allow")).toMatchObject({
      alwaysAllow: true, // pragma: allowlist secret
      optionWord: "approve"
    });
    expect(parseApprovalCommand("always approve")).toMatchObject({ alwaysAllow: true }); // pragma: allowlist secret
    expect(parseApprovalCommand("yes always")).toMatchObject({ alwaysAllow: true }); // pragma: allowlist secret
    expect(parseApprovalCommand("always allow please")).toMatchObject({
      alwaysAllow: true, // pragma: allowlist secret
      optionWord: "approve",
      remainder: ""
    });
    expect(parseApprovalCommand("always allow the email to Eli")).toMatchObject({
      alwaysAllow: true, // pragma: allowlist secret
      remainder: "the email to eli"
    });
    expect(parseApprovalCommand("always allow skip")).toMatchObject({
      alwaysAllow: true, // pragma: allowlist secret
      optionWord: "skip"
    });
  });

  it("ignores ordinary prose, claims, and empty text", () => {
    expect(parseApprovalCommand("")).toBeNull();
    expect(parseApprovalCommand("   ")).toBeNull();
    expect(parseApprovalCommand("...")).toBeNull();
    expect(parseApprovalCommand("0")).toBeNull();
    expect(parseApprovalCommand("please")).toBeNull();
    expect(parseApprovalCommand("hello")).toBeNull();
    expect(parseApprovalCommand("yesterday")).toBeNull();
    expect(parseApprovalCommand("1 fred")).toBeNull();
    expect(parseApprovalCommand("1, Fred Stewart")).toBeNull();
    expect(looksLikeApprovalCommand("yes")).toBe(true); // pragma: allowlist secret
    expect(looksLikeApprovalCommand("hello")).toBe(false);
    expect(ownerCommandText("[SMS from owner] yes")).toBe("yes");
  });
});

describe("resolveOwnerApprovalReply", () => {
  const eli = gate({ id: "eli", actionLabel: "email to Eli (contact form)" });
  const ana = gate({
    id: "ana",
    actionLabel: "text to Ana (follow up)",
    actionKind: "send_sms",
    flowId: "flow-2"
  });

  it("approves, skips, or cancels the only open gate", () => {
    expect(resolveOwnerApprovalReply("yes", [eli])).toMatchObject({
      kind: "decide",
      id: "eli",
      decision: "approve",
      alwaysAllow: false
    });
    expect(resolveOwnerApprovalReply("skip", [eli])).toMatchObject({ decision: "skip" });
    expect(resolveOwnerApprovalReply("no", [eli])).toMatchObject({ decision: "deny", option: "cancel" });
    expect(resolveOwnerApprovalReply("2", [eli])).toMatchObject({ decision: "skip" });
    expect(resolveOwnerApprovalReply("1 yes", [eli])).toMatchObject({ decision: "approve" });
    expect(resolveOwnerApprovalReply("2 skip", [eli])).toMatchObject({ decision: "skip" });
  });

  it("does not execute when several gates are open until one is named", () => {
    const asked = resolveOwnerApprovalReply("yes", [eli, ana]);
    expect(asked.kind).toBe("ask");
    if (asked.kind === "ask") {
      expect(asked.text).toContain("email to Eli");
      expect(asked.text).toContain("text to Ana");
      expect(asked.text).toContain("1 yes");
    }
    expect(resolveOwnerApprovalReply("1", [eli, ana]).kind).toBe("ask");
    expect(resolveOwnerApprovalReply("yes eli", [eli, ana])).toMatchObject({ kind: "decide", id: "eli" });
    expect(resolveOwnerApprovalReply("1 yes", [eli, ana])).toMatchObject({ kind: "decide", id: "eli" });
    expect(resolveOwnerApprovalReply("2 no", [eli, ana])).toMatchObject({
      kind: "decide",
      id: "ana",
      decision: "deny"
    });
    expect(resolveOwnerApprovalReply("9 yes", [eli, ana]).kind).toBe("ask");
    expect(resolveOwnerApprovalReply("yes to", [eli, ana]).kind).toBe("ask");
    expect(resolveOwnerApprovalReply("yes pat", [eli, ana]).kind).toBe("ask");
  });

  it("leaves a single gate alone when the extra words are not its label", () => {
    expect(resolveOwnerApprovalReply("yes make it shorter", [eli])).toEqual({ kind: "none" });
    expect(resolveOwnerApprovalReply("hello", [eli])).toEqual({ kind: "none" });
    expect(resolveOwnerApprovalReply("yes", [])).toEqual({ kind: "none" });
    expect(resolveOwnerApprovalReply("9", [eli])).toEqual({ kind: "none" });
  });

  it("asks instead of guessing when the digit and the word disagree", () => {
    expect(resolveOwnerApprovalReply("1 no", [eli]).kind).toBe("ask");
    const emailTask = gate({
      id: "task",
      kind: "email_task",
      options: ["approve", "cancel"],
      actionKind: "owner_email_task",
      actionLabel: "Email task"
    });
    expect(resolveOwnerApprovalReply("skip", [emailTask]).kind).toBe("ask");
    expect(resolveOwnerApprovalReply("2 skip", [eli, emailTask]).kind).toBe("ask");
    expect(resolveOwnerApprovalReply("yes", [gate({ id: "odd", options: ["skip", "cancel"] })]).kind).toBe("ask");
    expect(resolveOwnerApprovalReply("no", [gate({ id: "noskip", options: ["approve", "skip"] })]).kind).toBe("ask");
    expect(resolveOwnerApprovalReply("9 yes", [eli]).kind).toBe("ask");
    expect(resolveOwnerApprovalReply("1 skip", [gate({ id: "noskip2", options: ["approve", "cancel"] })]).kind).toBe(
      "ask"
    );
  });

  it("grants always allow only for an eligible approve", () => {
    expect(resolveOwnerApprovalReply("always allow", [eli])).toMatchObject({
      kind: "decide",
      decision: "approve",
      alwaysAllow: true // pragma: allowlist secret
    });
    const blocked = gate({
      id: "call",
      alwaysAllowEligible: false,
      actionKind: "place_ai_call",
      actionLabel: "call to Eli"
    });
    const refused = resolveOwnerApprovalReply("always allow", [blocked]);
    expect(refused.kind).toBe("refuse_always");
    if (refused.kind === "refuse_always") expect(refused.text).toContain("call to Eli");
    expect(resolveOwnerApprovalReply("always allow skip", [eli]).kind).toBe("ask");
    expect(resolveOwnerApprovalReply("yes email to Eli (contact form)", [eli, ana])).toMatchObject({
      id: "eli"
    });
  });

  it("matches an accent-folded label", () => {
    const jose = gate({ id: "jose", actionLabel: "email to José" });
    expect(resolveOwnerApprovalReply("yes jose", [jose, ana])).toMatchObject({ id: "jose" });
  });
});

describe("approval copy", () => {
  it("names the action and the always-allow sentence", () => {
    expect(approvalDisambiguationText(["", "  hi "])).toContain("1. a pending action");
    expect(approvalChoiceText("")).toContain("that action");
    expect(approvalChoiceText("email to Eli")).toContain("email to Eli");
    expect(refuseAlwaysText("")).toContain("that action");
    expect(refuseAlwaysText("a charge")).toContain("a charge");
    expect(approvalReplyAck("approve", "email to Eli", false)).toBe("Approved: email to Eli");
    expect(approvalReplyAck("approve", "email to Eli", true)).toContain("always allow this from now on"); // pragma: allowlist secret
    expect(approvalReplyAck("skip", "email to Eli", true)).toContain("Skipped:"); // pragma: allowlist secret
  });
});

describe("decision status helpers", () => {
  it("queues an approval and rejects or cancels everything else", () => {
    expect(delegatedTaskStatus("approve")).toBe("queued");
    expect(delegatedTaskStatus("bypass_quiet_hours")).toBe("queued");
    expect(delegatedTaskStatus("deny")).toBe("rejected");
    expect(delegatedTaskStatus("skip")).toBe("rejected");
    expect(flowRunStatusForDecision("deny")).toBe("canceled");
    expect(flowRunStatusForDecision("approve")).toBe("queued");
    expect(flowRunStatusForDecision("skip")).toBe("queued");
  });
});

describe("always allow matching", () => {
  it("allows one routine kind and blocks destructive or mixed scopes", () => {
    expect(alwaysAllowScopeAllowed([])).toBe(false);
    expect(alwaysAllowScopeAllowed(["  "])).toBe(false);
    expect(alwaysAllowScopeAllowed(["send_email", "send_sms"])).toBe(false);
    expect(alwaysAllowScopeAllowed(["send_email", "send_email"])).toBe(true); // pragma: allowlist secret
    expect(alwaysAllowScopeAllowed(["send_sms"])).toBe(true); // pragma: allowlist secret
    expect(alwaysAllowScopeAllowed(["send_whatsapp"])).toBe(true); // pragma: allowlist secret
    expect(alwaysAllowScopeAllowed(["notify_owner"])).toBe(true); // pragma: allowlist secret
    expect(alwaysAllowScopeAllowed(["notify_lead_owner"])).toBe(true); // pragma: allowlist secret
    expect(alwaysAllowScopeAllowed(["owner_email_task"])).toBe(true); // pragma: allowlist secret
    expect(alwaysAllowScopeAllowed(["http_call"])).toBe(false);
    expect(alwaysAllowScopeAllowed(["delete_contact"])).toBe(false);
    expect(alwaysAllowScopeAllowed(["billing_charge"])).toBe(false);
  });

  it("prefers the flow-specific rule and ignores revoked ones", () => {
    const rules = [
      { id: "revoked", action_kind: "send_email", flow_id: "flow-1", revoked_at: "2026-01-01T00:00:00.000Z" },
      { id: "blank", action_kind: "send_email", flow_id: "flow-1", revoked_at: "  " },
      { id: "specific", action_kind: "Send_Email", flow_id: "flow-1", revoked_at: null },
      { id: "global", action_kind: "send_email", flow_id: null, revoked_at: "" },
      { id: "other", action_kind: "send_sms", flow_id: null }
    ];
    expect(pickAlwaysAllowRule(rules, { actionKind: "send_email", flowId: "flow-1" })?.id).toBe("blank");
    expect(pickAlwaysAllowRule(rules, { actionKind: "send_email", flowId: "flow-9" })?.id).toBe("global");
    expect(pickAlwaysAllowRule(rules, { actionKind: "send_email", flowId: null })?.id).toBe("global");
    expect(pickAlwaysAllowRule(rules, { actionKind: "place_ai_call", flowId: null })).toBeNull();
    expect(
      pickAlwaysAllowRule([{ id: "only", action_kind: "send_sms", flow_id: "flow-2" }], {
        actionKind: "send_sms",
        flowId: "flow-9"
      })
    ).toBeNull();
  });
});

describe("openApprovalGates", () => {
  it("keeps unexpired gates and drops ones blocked by a newer non-approval prompt", () => {
    const rows = openApprovalGates(
      [
        {
          id: "fresh",
          updated_at: RECENT,
          context: {
            approval: {
              prompted_at: RECENT,
              expires_at: "2026-12-17T11:00:00.000Z",
              action_label: "email to Eli",
              action_kinds: ["send_email", 12, " "],
              flow_id: "flow-1",
              options: ["approve", "skip", "cancel"]
            }
          }
        },
        {
          id: "old",
          updated_at: "2026-12-01T00:00:00.000Z",
          context: { approval: { prompted_at: "2026-12-01T00:00:00.000Z", expires_at: "2026-12-02T00:00:00.000Z" } }
        },
        {
          id: "legacy",
          updated_at: RECENT,
          context: null
        },
        {
          id: "mixed",
          updated_at: RECENT,
          context: {
            approval: ["not-an-object"]
          }
        }
      ],
      null,
      NOW
    );
    expect(rows.map((row) => row.id)).toEqual(["fresh", "legacy", "mixed"]);
    expect(rows[0]).toMatchObject({
      alwaysAllowEligible: true, // pragma: allowlist secret
      actionKind: "send_email",
      flowId: "flow-1",
      actionLabel: "email to Eli"
    });
    expect(rows[1].alwaysAllowEligible).toBe(false);
    expect(rows[1].actionKind).toBe("");

    const blocked = openApprovalGates(
      [
        {
          id: "fresh",
          updated_at: RECENT,
          context: { approval: { prompted_at: RECENT, expires_at: "2026-12-17T11:00:00.000Z", action_kinds: ["send_email", "send_sms"] } }
        }
      ],
      Date.parse("2026-12-16T11:30:00.000Z"),
      NOW
    );
    expect(blocked).toEqual([]);
  });

  it("sorts newest first, including a missing clock", () => {
    const sorted = sortApprovalsNewestFirst([
      gate({ id: "old", promptedAtMs: NOW - 1000 }),
      gate({ id: "none", promptedAtMs: null }),
      gate({ id: "new", promptedAtMs: NOW })
    ]);
    expect(sorted.map((row) => row.id)).toEqual(["new", "old", "none"]);
    const tied = sortApprovalsNewestFirst([
      gate({ id: "b", promptedAtMs: NOW }),
      gate({ id: "a", promptedAtMs: NOW }),
      gate({ id: "a", promptedAtMs: NOW })
    ]);
    expect(tied.map((row) => row.id)).toEqual(["a", "a", "b"]);
  });
});

describe("unknown email tasks", () => {
  it("treats only a missing task table as no waiting tasks", () => {
    expect(taskTableMissing(null)).toBe(false);
    expect(taskTableMissing(undefined)).toBe(false);
    expect(taskTableMissing({ code: "42P01" })).toBe(true); // pragma: allowlist secret
    expect(taskTableMissing({ code: "42P01", message: 'relation "owner_delegated_tasks" does not exist' })).toBe(true); // pragma: allowlist secret
    expect(taskTableMissing({ code: "42P01", message: 'relation "other" does not exist' })).toBe(false);
    expect(taskTableMissing({ code: "PGRST205", message: null })).toBe(true); // pragma: allowlist secret
    expect(taskTableMissing({ code: "PGRST205", message: "could not find the table 'owner_delegated_tasks' in the schema cache" })).toBe(true); // pragma: allowlist secret
    expect(taskTableMissing({ code: "PGRST205", message: "schema cache" })).toBe(false);
    expect(taskTableMissing({ message: 'relation "owner_delegated_tasks" does not exist' })).toBe(true); // pragma: allowlist secret
    expect(taskTableMissing({ message: "could not find the table owner_delegated_tasks in the schema cache" })).toBe(true); // pragma: allowlist secret
    expect(taskTableMissing({ message: "relation does not exist" })).toBe(false);
    expect(taskTableMissing({ message: "not in the schema cache" })).toBe(false);
    expect(taskTableMissing({ message: "owner_delegated_tasks unavailable" })).toBe(false);
    expect(taskTableMissing({ code: "42703", message: 'column "body" of relation "owner_delegated_tasks" does not exist' })).toBe(false);
    expect(taskTableMissing({ code: "PGRST204", message: "Could not find the 'body' column of 'owner_delegated_tasks' in the schema cache" })).toBe(false);
    expect(taskTableMissing({ code: "PGRST002", message: "Could not query the database for the schema cache" })).toBe(false);
    expect(taskTableMissing({ code: "57014", message: "timeout" })).toBe(false);
    expect(taskTableMissing({})).toBe(false);
  });

  it("asks by name and still accepts a named action", () => {
    const one = [gate({ id: "run-1" })];
    const bare = approvalWhenTasksUnknown("yes", one);
    expect(bare.kind).toBe("ask");
    if (bare.kind === "ask") expect(bare.text).not.toContain("1 yes");
    expect(approvalWhenTasksUnknown("yes email to Eli", one)).toMatchObject({ kind: "decide", id: "run-1" });
    expect(approvalWhenTasksUnknown("yes something else", one).kind).toBe("none");
    expect(approvalWhenTasksUnknown("hello", one).kind).toBe("none");
    expect(approvalWhenTasksUnknown("yes", []).kind).toBe("none");
    const many = [gate({ id: "a" }), gate({ id: "b", actionLabel: "text to Ana" })];
    const ask = approvalWhenTasksUnknown("yes", many);
    expect(ask.kind).toBe("ask");
    if (ask.kind === "ask") {
      expect(ask.text).toContain("text to Ana");
      expect(ask.text).toContain("action name");
      expect(ask.text).not.toContain("1 yes");
    }
    const numbered = approvalWhenTasksUnknown("1 yes", many);
    expect(numbered.kind).toBe("ask");
    if (numbered.kind === "ask") expect(numbered.text).toContain("action name");
    const unlabeled = approvalWhenTasksUnknown("yes", [gate({ id: "c", actionLabel: "  " })]);
    expect(unlabeled.kind).toBe("ask");
    if (unlabeled.kind === "ask") expect(unlabeled.text).toContain("a pending action");
    const blocked = [gate({ id: "call", actionLabel: "call to Eli", actionKind: "place_ai_call", alwaysAllowEligible: false })];
    const bareAllow = approvalWhenTasksUnknown("always allow", blocked);
    expect(bareAllow.kind).toBe("ask");
    if (bareAllow.kind === "ask") {
      expect(bareAllow.text).toContain("action name");
      expect(bareAllow.text).not.toContain("1 yes");
      expect(bareAllow.text).not.toContain("can't always allow");
    }
    const namedRefusal = approvalWhenTasksUnknown("always allow call to Eli", blocked);
    expect(namedRefusal.kind).toBe("refuse_always");
    const vague = approvalWhenTasksUnknown("yes email", [
      gate({ id: "a", actionLabel: "email to Eli" }),
      gate({ id: "b", actionLabel: "email to Ana" })
    ]);
    expect(vague.kind).toBe("ask");
    if (vague.kind === "ask") expect(vague.text).not.toContain("1 yes");
    const skipAsk = approvalWhenTasksUnknown("skip call to Eli", [
      gate({ id: "call", actionLabel: "call to Eli", options: ["approve", "cancel"], alwaysAllowEligible: false })
    ]);
    expect(skipAsk.kind).toBe("ask");
    if (skipAsk.kind === "ask") expect(skipAsk.text).toContain("Reply yes to approve");
  });
});

describe("courtesy digits", () => {
  it("folds a lone digit plus courtesy into that digit", () => {
    expect(bareApprovalDigit("1 please")).toBe("1");
    expect(bareApprovalDigit("  *2 thanks* ")).toBe("2");
    expect(bareApprovalDigit("9 thank you")).toBe("9");
    expect(bareApprovalDigit("1")).toBe("1");
    expect(bareApprovalDigit("")).toBeNull();
    expect(bareApprovalDigit("please")).toBeNull();
    expect(bareApprovalDigit("10 please")).toBeNull();
    expect(bareApprovalDigit("0")).toBeNull();
    expect(bareApprovalDigit("1 yes")).toBeNull();
    expect(bareApprovalDigit("1 Kimberly")).toBeNull();
    expect(bareApprovalDigit("yes please")).toBeNull();
    expect(bareApprovalDigit("always allow")).toBeNull();
    expect(bareApprovalDigit("1\nI'll call them at noon")).toBeNull();
    expect(bareApprovalDigit("1, please")).toBeNull();
    expect(bareApprovalDigit("1, now")).toBeNull();
    expect(bareApprovalDigit("...")).toBeNull();
    expect(bareApprovalDigit('"')).toBeNull();
  });
});

describe("email sender authentication", () => {
  const trusted = (clause: string) => `${INBOUND_AUTHSERV_ID}; ${clause}`;

  it("accepts SPF or DKIM only from our server, in the same clause", () => {
    expect(emailSenderAuthenticated(null, "ada@example.com")).toBe(false);
    expect(emailSenderAuthenticated(undefined, "ada@example.com")).toBe(false);
    expect(emailSenderAuthenticated("", "ada@example.com")).toBe(false);
    expect(emailSenderAuthenticated(trusted("spf=pass smtp.mailfrom=ada@example.com"), "not-an-email")).toBe(false);
    expect(emailSenderAuthenticated(trusted("spf=pass smtp.mailfrom=ada@example.com"), "ada@example.com", " ")).toBe(false);
    expect(emailSenderAuthenticated("spf=pass smtp.mailfrom=ada@example.com", "ada@example.com")).toBe(false);
    expect(emailSenderAuthenticated(`other.example; spf=pass smtp.mailfrom=ada@example.com`, "ada@example.com")).toBe(false);
    expect(emailSenderAuthenticated(trusted("spf=pass smtp.mailfrom=ada@example.com"), "ada@example.com")).toBe(true); // pragma: allowlist secret
    expect(emailSenderAuthenticated(`${INBOUND_AUTHSERV_ID} (1); spf=pass smtp.mailfrom=ada@example.com`, "ada@example.com")).toBe(true); // pragma: allowlist secret
    expect(emailSenderAuthenticated(`(mx.cloudflare.net); spf=pass smtp.mailfrom=ada@example.com`, "ada@example.com")).toBe(false);
    expect(emailSenderAuthenticated(trusted("spf=pass smtp.mailfrom=<ada@example.com>"), "ada@example.com")).toBe(true); // pragma: allowlist secret
    expect(
      emailSenderAuthenticated(
        trusted("spf=pass (sender is allowed) smtp.mailfrom=ada@example.com"),
        "Ada@Example.com"
      )
    ).toBe(true); // pragma: allowlist secret
    expect(emailSenderAuthenticated(trusted("spf=pass smtp.mailfrom=a@"), "ada@example.com")).toBe(false);
    expect(emailSenderAuthenticated(trusted("spf=pass smtp.mailfrom=example.com"), "ada@example.com")).toBe(true); // pragma: allowlist secret
    expect(emailSenderAuthenticated(trusted("spf=pass smtp.mailfrom=bounce@example.com"), "ada@example.com")).toBe(true); // pragma: allowlist secret
    expect(emailSenderAuthenticated(trusted("spf=pass smtp.mailfrom=evil@other.test"), "ada@example.com")).toBe(false);
    expect(emailSenderAuthenticated(trusted("spf=pass"), "ada@example.com")).toBe(false);
    expect(emailSenderAuthenticated(trusted("spf=pass smtp.helo=x; spf=fail smtp.mailfrom=ada@example.com"), "ada@example.com")).toBe(false);
    expect(
      emailSenderAuthenticated(
        `${INBOUND_AUTHSERV_ID}; spf=fail smtp.mailfrom=ada@example.com, ${INBOUND_AUTHSERV_ID}; spf=pass smtp.mailfrom=ada@example.com`,
        "ada@example.com"
      )
    ).toBe(false);
    expect(
      emailSenderAuthenticated(
        `other.example; spf=pass smtp.mailfrom=ada@example.com, ${INBOUND_AUTHSERV_ID}; spf=pass smtp.mailfrom=ada@example.com`,
        "ada@example.com"
      )
    ).toBe(true); // pragma: allowlist secret
    expect(emailSenderAuthenticated(`not a result, ${trusted("spf=pass smtp.mailfrom=ada@example.com")}`, "ada@example.com")).toBe(true); // pragma: allowlist secret
    expect(emailSenderAuthenticated(`; ignored, ${trusted("spf=pass smtp.mailfrom=ada@example.com")}`, "ada@example.com")).toBe(true); // pragma: allowlist secret
    expect(emailSenderAuthenticated("no semicolon here", "ada@example.com")).toBe(false);

    expect(emailSenderAuthenticated(`${INBOUND_AUTHSERV_ID} 1; spf=pass smtp.mailfrom=ada@example.com`, "ada@example.com")).toBe(true); // pragma: allowlist secret
    expect(emailSenderAuthenticated(`(note) ${INBOUND_AUTHSERV_ID}; spf=pass smtp.mailfrom=ada@example.com`, "ada@example.com")).toBe(true); // pragma: allowlist secret
    expect(emailSenderAuthenticated(`) ${INBOUND_AUTHSERV_ID}; spf=pass smtp.mailfrom=ada@example.com`, "ada@example.com")).toBe(true); // pragma: allowlist secret
    expect(emailSenderAuthenticated(trusted("spf=pass (ok, designated) smtp.mailfrom=ada@example.com"), "ada@example.com")).toBe(true); // pragma: allowlist secret
    expect(emailSenderAuthenticated(trusted('spf=pass smtp.mailfrom=ada@example.com "note, still"'), "ada@example.com")).toBe(true); // pragma: allowlist secret
    expect(emailSenderAuthenticated(`${INBOUND_AUTHSERV_ID}; spf=fail smtp.mailfrom=ada@example.com, evil_mta; spf=pass smtp.mailfrom=ada@example.com`, "ada@example.com")).toBe(false);
    expect(emailSenderAuthenticated(`${INBOUND_AUTHSERV_ID}; spf=fail smtp.mailfrom=ada@example.com, other.example (not ours); spf=pass smtp.mailfrom=ada@example.com`, "ada@example.com")).toBe(false);
    expect(emailSenderAuthenticated(`${INBOUND_AUTHSERV_ID}; spf=fail smtp.mailfrom=ada@example.com, other.example 1; spf=pass smtp.mailfrom=ada@example.com`, "ada@example.com")).toBe(false);
    expect(emailSenderAuthenticated('"mx.cloudflare.net"; spf=pass smtp.mailfrom=ada@example.com', "ada@example.com")).toBe(false);
    expect(emailSenderAuthenticated(`${INBOUND_AUTHSERV_ID} spf=pass smtp.mailfrom=ada@example.com`, "ada@example.com")).toBe(false);

    expect(emailSenderAuthenticated(trusted("dkim=pass header.d=example.com"), "ada@example.com")).toBe(true); // pragma: allowlist secret
    expect(emailSenderAuthenticated(trusted("dkim=pass header.d=other.test header.i=@example.com"), "ada@example.com")).toBe(true); // pragma: allowlist secret
    expect(emailSenderAuthenticated(trusted("dkim=pass header.i=example.com"), "ada@example.com")).toBe(true); // pragma: allowlist secret
    expect(emailSenderAuthenticated(trusted("dkim=pass header.i=@example.com"), "ada@example.com")).toBe(true); // pragma: allowlist secret
    expect(emailSenderAuthenticated(trusted("dkim=pass header.d=other.test header.i=@nope.test"), "ada@example.com")).toBe(false);
    expect(emailSenderAuthenticated(trusted("dkim=pass; header.d=example.com"), "ada@example.com")).toBe(false);
    expect(emailSenderAuthenticated(trusted("dkim=pass header.d=other.test"), "ada@example.com")).toBe(false);
    expect(emailSenderAuthenticated(trusted("dkim=pass"), "ada@example.com")).toBe(false);
    expect(emailSenderAuthenticated(trusted("spf=pass dkim=pass header.d=example.com"), "ada@example.com")).toBe(true); // pragma: allowlist secret
    expect(emailSenderAuthenticated(trusted("dmarc=pass header.from=example.com"), "ada@example.com")).toBe(false);
  });
});

describe("owner email handoff helpers", () => {
  it("classifies the sender, the source, and the thread", () => {
    expect(bareEmailAddress("Ada <Ada@Example.com>")).toBe("ada@example.com");
    expect(bareEmailAddress("ada@example.com")).toBe("ada@example.com");
    expect(ownerEmailSource({ coworkerAddress: "", ccAddresses: [] })).toBe("email_to");
    expect(
      ownerEmailSource({
        coworkerAddress: "coworker@example.com",
        ccAddresses: ["Coworker <coworker@example.com>"]
      })
    ).toBe("email_cc");
    expect(ownerEmailSource({ coworkerAddress: "coworker@example.com", ccAddresses: ["other@example.com"] })).toBe(
      "email_to"
    );
    expect(emailThreadKey({ messageId: "<m>", references: "<root@x> <mid@x>", inReplyTo: "<irt>" })).toBe("<root@x>");
    expect(emailThreadKey({ messageId: "<m>", references: "  ", inReplyTo: "<irt>" })).toBe("<irt>");
    expect(emailThreadKey({ messageId: "  bare  " })).toBe("bare");
    expect(emailThreadKey({ messageId: "x".repeat(250) })).toHaveLength(200);
    expect(emailThreadKey({ messageId: "   ", references: null, inReplyTo: null })).toBe("");
    expect(authorizedSenderRole("owner")).toBe("owner");
    expect(authorizedSenderRole("manager")).toBe("manager");
    expect(authorizedSenderRole("staff")).toBe("staff");
    expect(authorizedSenderRole("revoked")).toBeNull();
    expect(authorizedSenderRole(null)).toBeNull();
    expect(authorizedSenderRole(undefined)).toBeNull();
    expect(ownerHandoffDisposition({ role: null, hasAlwaysAllow: true })).toEqual({ // pragma: allowlist secret
      handled: false,
      reason: "not_authorized"
    });
    expect(ownerHandoffDisposition({ role: "staff", hasAlwaysAllow: false })).toEqual({
      handled: true, // pragma: allowlist secret
      status: "needs_approval"
    });
    expect(ownerHandoffDisposition({ role: "owner", hasAlwaysAllow: true })).toEqual({ // pragma: allowlist secret
      handled: true, // pragma: allowlist secret
      status: "queued"
    });
  });
});
