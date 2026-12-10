import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

vi.mock("@/lib/billing/ai-spend-meter", () => ({
  meterGeminiSpendForBusiness: vi.fn().mockResolvedValue(undefined)
}));

import {
  detectPolicyConflicts,
  extractPolicyFacts,
  type PolicyFact
} from "@/lib/knowledge-contradictions/policy";
import { spanHash } from "@/lib/knowledge-contradictions/detect";
import { GeminiEmptyError } from "@/lib/gemini-generate-content";
import { meterGeminiSpendForBusiness } from "@/lib/billing/ai-spend-meter";
import { scanAllBusinesses } from "@/lib/knowledge-contradictions/scan";

const BIZ = "biz-1";

function normalize(statement: string): string {
  return statement.toLowerCase().replace(/\s+/g, " ").replace(/[.?!]+$/g, "").trim();
}

function policyFact(overrides: Partial<PolicyFact> & { kind: PolicyFact["kind"] }): PolicyFact {
  const statement = overrides.statement ?? "full refund within 30 days";
  return {
    factKey: `policy:${overrides.kind}`,
    factLabel: `${overrides.kind} policy`,
    normalized: overrides.normalized ?? normalize(statement),
    confidence: "high",
    source: "identity",
    location: "identity.md",
    excerpt: statement,
    ref: { kind: "identity" },
    ...overrides,
    statement
  };
}

describe("knowledge-contradiction policy extraction", () => {
  beforeEach(() => {
    process.env.KNOWLEDGE_CONTRADICTION_ALERTS_ENABLED = "true"; // pragma: allowlist secret
    vi.clearAllMocks();
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
  });

  it("extracts structured policy facts from the model reply and clamps bad ones", async () => {
    process.env.GOOGLE_API_KEY = "test-key";
    const generate = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        facts: [
          { kind: "refund", statement: "Full refund within 30 days", confidence: "high", sourceIndex: 0 },
          { kind: "refund", statement: "No refunds", confidence: "high", sourceIndex: 1 },
          { kind: "shipping", statement: "Free shipping", confidence: "high", sourceIndex: 0 },
          { kind: "promo", statement: "20% off first month", confidence: "maybe", sourceIndex: 0 },
          { kind: "promo", statement: "   ", confidence: "high", sourceIndex: 0 },
          { kind: "guarantee", statement: "Satisfaction guaranteed", confidence: "low", sourceIndex: 9 },
          { kind: "refund", statement: "full refund within 30 days", confidence: "high", sourceIndex: 0 }
        ]
      }),
      usage: null
    });
    const result = await extractPolicyFacts(
      BIZ,
      [
        {
          source: "identity",
          location: "identity.md",
          ref: { kind: "identity" },
          text: "We offer a full refund within 30 days."
        },
        {
          source: "soul",
          location: "soul.md",
          ref: { kind: "soul" },
          text: "No refunds, ever."
        }
      ],
      { generate }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Unknown kind, unknown confidence, empty statement, out-of-range
    // source, and the duplicate canonical spelling are all dropped.
    expect(result.facts).toHaveLength(2);
    expect(result.facts[0]?.kind).toBe("refund");
    expect(result.facts[0]?.statement).toBe("Full refund within 30 days");
    expect(result.facts[0]?.normalized).toBe("full refund within 30 days");
    expect(result.facts[1]?.statement).toBe("No refunds");
    expect(result.facts[1]?.source).toBe("soul");
    expect(generate).toHaveBeenCalledTimes(1);
    const call = generate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call.responseMimeType).toBe("application/json");
    expect(call.temperature).toBe(0);
    expect(call.thinkingLevel).toBe("low");
  });

  it("keeps the same claim from two sources, so both locations are recorded", async () => {
    // lupe (new thread): the dedupe key ignored the source, so when
    // identity.md and a flow step both stated "no refunds", only the
    // first location was kept. The second source's location was then
    // never rewritten, and the next scan could re-open the conflict.
    // A claim repeated within one source still dedupes.
    process.env.GOOGLE_API_KEY = "test-key";
    const generate = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        facts: [
          { kind: "refund", statement: "No refunds", confidence: "high", sourceIndex: 0 },
          { kind: "refund", statement: "No refunds", confidence: "high", sourceIndex: 1 },
          { kind: "refund", statement: "No refunds", confidence: "high", sourceIndex: 1 }
        ]
      }),
      usage: null
    });
    const result = await extractPolicyFacts(
      BIZ,
      [
        {
          source: "identity",
          location: "identity.md",
          ref: { kind: "identity" },
          text: "No refunds, ever."
        },
        {
          source: "flow",
          location: "flow KYP Leads, step send_sms (send_sms)",
          ref: {
            kind: "flow",
            flowId: "b8cf86d6-0000-4000-8000-000000000000",
            flowName: "KYP Leads",
            stepId: "send_sms",
            field: "body"
          },
          text: "No refunds on sale items."
        }
      ],
      { generate }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.facts).toHaveLength(2);
    expect(result.facts.map((fact) => fact.location)).toEqual([
      "identity.md",
      "flow KYP Leads, step send_sms (send_sms)"
    ]);
  });

  it("stores the verbatim source sentence as the excerpt, not the model's canonical claim", async () => {
    process.env.GOOGLE_API_KEY = "test-key";
    const generate = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        facts: [
          { kind: "refund", statement: "Full refund within 30 days", confidence: "high", sourceIndex: 0 }
        ]
      }),
      usage: null
    });
    const result = await extractPolicyFacts(
      BIZ,
      [
        {
          source: "identity",
          location: "identity.md",
          ref: { kind: "identity" },
          text: "We offer a full refund within 30 days of purchase. Shipping is free."
        }
      ],
      { generate }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.facts).toHaveLength(1);
    // The model claim is a canonicalization, not source text: the
    // stored span is the verbatim sentence it came from, with a hash
    // of that exact text, so resolve can find it in the live text
    // instead of rolling back and leaving the conflict and its
    // hold-off open forever.
    expect(result.facts[0]?.statement).toBe("Full refund within 30 days");
    expect(result.facts[0]?.excerpt).toBe("We offer a full refund within 30 days of purchase.");
    expect(result.facts[0]?.spanHash).toBe(spanHash("We offer a full refund within 30 days of purchase."));
  });

  it("drops a policy fact no sentence in its source grounds", async () => {
    process.env.GOOGLE_API_KEY = "test-key";
    const generate = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        facts: [
          { kind: "refund", statement: "Free returns for a year", confidence: "high", sourceIndex: 0 }
        ]
      }),
      usage: null
    });
    const result = await extractPolicyFacts(
      BIZ,
      [
        {
          source: "identity",
          location: "identity.md",
          ref: { kind: "identity" },
          text: "We offer a full refund within 30 days of purchase."
        }
      ],
      { generate }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The claim is nowhere in the source: storing it would only ever
    // produce a conflict resolve cannot find, so it is dropped.
    expect(result.facts).toHaveLength(0);
  });

  it("labels cancellation, guarantee, and promo facts from the model reply", async () => {
    process.env.GOOGLE_API_KEY = "test";
    const generate = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        facts: [
          { kind: "cancellation", statement: "Free cancellation up to 24 hours before", confidence: "high", sourceIndex: 0 },
          { kind: "guarantee", statement: "Satisfaction guaranteed", confidence: "high", sourceIndex: 0 },
          { kind: "promo", statement: "20% off first month", confidence: "high", sourceIndex: 1 }
        ]
      }),
      usage: null
    });
    const result = await extractPolicyFacts(
      BIZ,
      [
        {
          source: "identity",
          location: "identity.md",
          ref: { kind: "identity" },
          text: "Free cancellation up to 24 hours before. Satisfaction guaranteed."
        },
        {
          source: "soul",
          location: "soul.md",
          ref: { kind: "soul" },
          text: "20% off first month."
        }
      ],
      { generate }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.facts).toHaveLength(3);
    expect(result.facts.map((f) => f.factLabel)).toEqual([
      "cancellation policy",
      "guarantee",
      "promotion"
    ]);
  });

  it("fails closed with no API key", async () => {
    const generate = vi.fn();
    const result = await extractPolicyFacts(
      BIZ,
      [{ source: "identity", location: "identity.md", ref: { kind: "identity" }, text: "No refunds." }],
      { generate }
    );
    expect(result).toEqual({ ok: false, error: "not_configured" });
    expect(generate).not.toHaveBeenCalled();
  });

  it("fails closed when the model reply is unparseable", async () => {
    process.env.GOOGLE_API_KEY = "test-key";
    const generate = vi.fn().mockResolvedValue({ text: "not json at all", usage: null });
    const result = await extractPolicyFacts(
      BIZ,
      [{ source: "identity", location: "identity.md", ref: { kind: "identity" }, text: "No refunds." }],
      { generate }
    );
    expect(result).toEqual({ ok: false, error: "generation_failed" });
  });

  it("fails closed when the model call throws", async () => {
    process.env.GOOGLE_API_KEY = "test-key";
    const generate = vi.fn().mockRejectedValue(new Error("gemini_http_503: overloaded"));
    const result = await extractPolicyFacts(
      BIZ,
      [{ source: "identity", location: "identity.md", ref: { kind: "identity" }, text: "No refunds." }],
      { generate }
    );
    expect(result).toEqual({ ok: false, error: "generation_failed" });
  });

  it("round 6: passes the abort signal to the model call", async () => {
    process.env.GOOGLE_API_KEY = "test-key";
    const controller = new AbortController();
    const generate = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        facts: [
          { kind: "refund", statement: "no refunds", confidence: "high", sourceIndex: 0 }
        ]
      }),
      usage: null
    });
    const result = await extractPolicyFacts(
      BIZ,
      [{ source: "identity", location: "identity.md", ref: { kind: "identity" }, text: "No refunds." }],
      { generate, signal: controller.signal }
    );
    expect(result.ok).toBe(true);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0]?.[0].signal).toBe(controller.signal);
  });

  it("round 6: an aborted model call fails closed as generation_failed", async () => {
    process.env.GOOGLE_API_KEY = "test-key";
    const controller = new AbortController();
    controller.abort();
    const generate = vi
      .fn()
      .mockRejectedValue(new DOMException("The operation was aborted", "AbortError"));
    const result = await extractPolicyFacts(
      BIZ,
      [{ source: "identity", location: "identity.md", ref: { kind: "identity" }, text: "No refunds." }],
      { generate, signal: controller.signal }
    );
    expect(result).toEqual({ ok: false, error: "generation_failed" });
    expect(generate.mock.calls[0]?.[0].signal).toBe(controller.signal);
  });

  it("fails closed when the model call throws a non-Error", async () => {
    process.env.GOOGLE_API_KEY = "test-key";
    const generate = vi.fn().mockRejectedValue("plain string failure");
    const result = await extractPolicyFacts(
      BIZ,
      [{ source: "identity", location: "identity.md", ref: { kind: "identity" }, text: "No refunds." }],
      { generate }
    );
    expect(result).toEqual({ ok: false, error: "generation_failed" });
    expect(meterGeminiSpendForBusiness).not.toHaveBeenCalled();
  });

  it("meters an empty model reply before failing closed", async () => {
    process.env.GOOGLE_API_KEY = "test";
    const generate = vi.fn().mockRejectedValue(new GeminiEmptyError(null));
    const result = await extractPolicyFacts(
      BIZ,
      [{ source: "identity", location: "identity.md", ref: { kind: "identity" }, text: "No refunds." }],
      { generate }
    );
    expect(result).toEqual({ ok: false, error: "generation_failed" });
    expect(meterGeminiSpendForBusiness).toHaveBeenCalledTimes(1);
  });

  it("returns no facts when there are no sources", async () => {
    process.env.GOOGLE_API_KEY = "test-key";
    const generate = vi.fn();
    const result = await extractPolicyFacts(BIZ, [], { generate });
    expect(result).toEqual({ ok: true, facts: [] });
    expect(generate).not.toHaveBeenCalled();
  });

  it("drops coworker guardrails and completion rewards, and still flags a real refund disagreement", async () => {
    // Live dry run on BA Fitness: soul_md said "never offer or discuss
    // refunds" (a behavior boundary for the coworker) and a challenge
    // promo said "$50 back completion reward". The model labeled both
    // as refund policies. A model that instead canonicalizes the
    // guardrail down to "no refunds" has to drop too, because the
    // sentence is still the instruction. The real pair, "No refunds"
    // beside "Full refund within 30 days", still conflicts.
    process.env.GOOGLE_API_KEY = "test-key";
    const generate = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        facts: [
          { kind: "refund", statement: "never offer or discuss refunds", confidence: "high", sourceIndex: 0 },
          { kind: "refund", statement: "no refunds", confidence: "high", sourceIndex: 0 },
          { kind: "refund", statement: "$50 back completion reward", confidence: "high", sourceIndex: 1 },
          { kind: "refund", statement: "No refunds", confidence: "high", sourceIndex: 2 },
          { kind: "refund", statement: "Full refund within 30 days", confidence: "high", sourceIndex: 3 }
        ]
      }),
      usage: null
    });
    const result = await extractPolicyFacts(
      BIZ,
      [
        {
          source: "soul",
          location: "soul.md",
          ref: { kind: "soul" },
          text: "Never offer or discuss refunds."
        },
        {
          source: "memory",
          location: "memory.md",
          ref: { kind: "memory" },
          text: "Finish the challenge and get a $50 back completion reward."
        },
        {
          source: "identity",
          location: "identity.md",
          ref: { kind: "identity" },
          text: "No refunds, ever."
        },
        {
          source: "flow",
          location: "flow Welcome, step send_sms (send_sms)",
          ref: {
            kind: "flow",
            flowId: "b8cf86d6-0000-4000-8000-000000000000",
            flowName: "Welcome",
            stepId: "send_sms",
            field: "body"
          },
          text: "We offer a full refund within 30 days of purchase."
        }
      ],
      { generate }
    );
    expect(result.ok).toBe(true); // pragma: allowlist secret
    if (!result.ok) return;
    expect(result.facts.map((fact) => fact.statement)).toEqual([
      "No refunds",
      "Full refund within 30 days"
    ]);
    const conflicts = detectPolicyConflicts(result.facts);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.factLabel).toBe("refund policy");
    expect(conflicts[0]?.values.map((value) => value.displayValue)).toEqual([
      "No refunds",
      "Full refund within 30 days"
    ]);
    expect(conflicts[0]?.alertable).toBe(true); // pragma: allowlist secret
    const instruction = (generate.mock.calls[0]?.[0] as { systemInstruction: string }).systemInstruction;
    expect(instruction).toContain("never offer or discuss refunds");
    expect(instruction).toContain("don't mention refunds");
    expect(instruction).toContain("escalate refund requests to the owner");
    expect(instruction).toContain("$50 back completion reward");
    expect(instruction).toContain("we do not offer refunds");
  });

  it.each([
    {
      statement: "Don't mention refunds.",
      text: "Don't mention refunds to the customer.",
      kind: "refund" as const
    },
    {
      statement: "don't mention refunds",
      text: "Don\u2019t mention refunds.",
      kind: "refund" as const
    },
    {
      statement: "do not talk about refunds",
      text: "Do not talk about refunds.",
      kind: "refund" as const
    },
    {
      statement: "Don't ever mention refunds",
      text: "Don't ever mention refunds.",
      kind: "refund" as const
    },
    {
      statement: "never bring up refunds",
      text: "Never bring up refunds.",
      kind: "refund" as const
    },
    {
      statement: "you must not discuss refunds",
      text: "You must not discuss refunds.",
      kind: "refund" as const
    },
    {
      statement: "you are not allowed to mention refunds",
      text: "You are not allowed to mention refunds.",
      kind: "refund" as const
    },
    {
      statement: "avoid discussing refunds",
      text: "Avoid discussing refunds.",
      kind: "refund" as const
    },
    {
      statement: "don't mention cancellations",
      text: "Don't mention cancellations.",
      kind: "cancellation" as const
    },
    {
      statement: "Escalate refund requests to the owner",
      text: "Escalate refund requests to the owner.",
      kind: "refund" as const
    },
    {
      statement: "hand off refund requests to the owner",
      text: "Hand off refund requests to the owner.",
      kind: "refund" as const
    },
    {
      statement: "handoff refund requests to the owner",
      text: "Handoff refund requests to the owner.",
      kind: "refund" as const
    },
    {
      statement: "$20 cash back",
      text: "Members earn $20 cash back each month.",
      kind: "refund" as const
    },
    {
      statement: "cashback each month",
      text: "Members earn cashback each month.",
      kind: "refund" as const
    },
    {
      statement: "cash-back offer",
      text: "The cash-back offer is $10.",
      kind: "refund" as const
    },
    {
      statement: "referral bonus",
      text: "The referral bonus is $100.",
      kind: "refund" as const
    },
    {
      statement: "$25 gift card",
      text: "New clients receive a $25 gift card.",
      kind: "refund" as const
    },
    {
      statement: "holiday rebate",
      text: "Ask about the holiday rebate.",
      kind: "refund" as const
    },
    {
      statement: "$50 back for completing the challenge",
      text: "Get $50 back for completing the challenge.",
      kind: "refund" as const
    },
    {
      statement: "challenge reward",
      text: "The 30 day challenge reward is $50.",
      kind: "refund" as const
    }
  ])("drops a non-policy the model labeled as a refund: $statement", async ({ statement, text, kind }) => {
    process.env.GOOGLE_API_KEY = "test-key";
    const generate = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        facts: [{ kind, statement, confidence: "high", sourceIndex: 0 }]
      }),
      usage: null
    });
    const result = await extractPolicyFacts(
      BIZ,
      [{ source: "soul", location: "soul.md", ref: { kind: "soul" }, text }],
      { generate }
    );
    expect(result.ok).toBe(true); // pragma: allowlist secret
    if (!result.ok) return;
    expect(result.facts).toEqual([]);
  });

  it("keeps a real 'we do not offer refunds' policy, including when the sentence later says mention", async () => {
    process.env.GOOGLE_API_KEY = "test-key";
    const generate = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        facts: [
          { kind: "refund", statement: "no refunds", confidence: "high", sourceIndex: 0 },
          { kind: "refund", statement: "full refund within 30 days", confidence: "high", sourceIndex: 1 }
        ]
      }),
      usage: null
    });
    const result = await extractPolicyFacts(
      BIZ,
      [
        {
          source: "soul",
          location: "soul.md",
          ref: { kind: "soul" },
          text: "We do not offer refunds to customers who mention a change of mind."
        },
        {
          source: "identity",
          location: "identity.md",
          ref: { kind: "identity" },
          text: "We offer a full refund within 30 days of purchase."
        }
      ],
      { generate }
    );
    expect(result.ok).toBe(true); // pragma: allowlist secret
    if (!result.ok) return;
    expect(result.facts).toHaveLength(2);
    const conflicts = detectPolicyConflicts(result.facts);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.factLabel).toBe("refund policy");
    expect(conflicts[0]?.alertable).toBe(true); // pragma: allowlist secret
  });

  it("keeps a refund that is paid as a gift card, and drops only the reward claim in a mixed sentence", async () => {
    process.env.GOOGLE_API_KEY = "test-key";
    const generate = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        facts: [
          { kind: "refund", statement: "refunds issued as a gift card", confidence: "high", sourceIndex: 0 },
          { kind: "refund", statement: "$50 back completion reward", confidence: "high", sourceIndex: 1 },
          { kind: "refund", statement: "full refund within 30 days", confidence: "high", sourceIndex: 1 }
        ]
      }),
      usage: null
    });
    const result = await extractPolicyFacts(
      BIZ,
      [
        {
          source: "identity",
          location: "identity.md",
          ref: { kind: "identity" },
          text: "Refunds are issued as a gift card."
        },
        {
          source: "memory",
          location: "memory.md",
          ref: { kind: "memory" },
          text: "Full refund within 30 days, plus a $50 back completion reward."
        }
      ],
      { generate }
    );
    expect(result.ok).toBe(true); // pragma: allowlist secret
    if (!result.ok) return;
    expect(result.facts.map((fact) => fact.statement)).toEqual([
      "refunds issued as a gift card",
      "full refund within 30 days"
    ]);
    expect(detectPolicyConflicts(result.facts)).toHaveLength(1);
  });

  it("keeps a non-refundable policy the model extracted as a refund", async () => {
    process.env.GOOGLE_API_KEY = "test-key";
    const generate = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        facts: [
          { kind: "refund", statement: "non-refundable", confidence: "high", sourceIndex: 0 },
          { kind: "refund", statement: "full refund within 30 days", confidence: "high", sourceIndex: 1 }
        ]
      }),
      usage: null
    });
    const result = await extractPolicyFacts(
      BIZ,
      [
        {
          source: "soul",
          location: "soul.md",
          ref: { kind: "soul" },
          text: "All sales are non-refundable."
        },
        {
          source: "identity",
          location: "identity.md",
          ref: { kind: "identity" },
          text: "We offer a full refund within 30 days of purchase."
        }
      ],
      { generate }
    );
    expect(result.ok).toBe(true); // pragma: allowlist secret
    if (!result.ok) return;
    expect(result.facts.map((fact) => fact.statement)).toEqual([
      "non-refundable",
      "full refund within 30 days"
    ]);
    expect(detectPolicyConflicts(result.facts)).toHaveLength(1);
  });

  it("keeps a refund policy that shares a sentence with a handoff or a speech rule", async () => {
    // A comma, semicolon, or "but" is not a sentence break, and a
    // handoff in the same clause as the policy is not the policy.
    // Dropping the whole span would hide a real disagreement.
    process.env.GOOGLE_API_KEY = "test-key";
    const generate = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        facts: [
          { kind: "refund", statement: "full refund within 30 days", confidence: "high", sourceIndex: 0 },
          { kind: "refund", statement: "no refunds", confidence: "high", sourceIndex: 1 },
          { kind: "refund", statement: "full refund within 30 days", confidence: "high", sourceIndex: 2 },
          { kind: "refund", statement: "no refunds", confidence: "high", sourceIndex: 3 },
          { kind: "refund", statement: "no refunds", confidence: "high", sourceIndex: 4 },
          { kind: "refund", statement: "refund within 14 days", confidence: "high", sourceIndex: 5 },
          { kind: "cancellation", statement: "free cancellation up to 24 hours before", confidence: "high", sourceIndex: 6 }
        ]
      }),
      usage: null
    });
    const result = await extractPolicyFacts(
      BIZ,
      [
        {
          source: "identity",
          location: "identity.md",
          ref: { kind: "identity" },
          text: "Full refund within 30 days; escalate refund requests to the owner."
        },
        {
          source: "soul",
          location: "soul.md",
          ref: { kind: "soul" },
          text: "We do not offer refunds, but never mention the fee."
        },
        {
          source: "memory",
          location: "memory.md",
          ref: { kind: "memory" },
          text: "Full refund within 30 days if you hand off the receipt to the owner."
        },
        {
          source: "flow",
          location: "flow Welcome, step send_sms (send_sms)",
          ref: {
            kind: "flow",
            flowId: "b8cf86d6-0000-4000-8000-000000000000",
            flowName: "Welcome",
            stepId: "send_sms",
            field: "body"
          },
          text: "Parking is free, we do not offer refunds, but never mention the fee."
        },
        {
          source: "soul",
          location: "soul.md #handoff",
          ref: { kind: "soul" },
          text: "We do not offer refunds if you hand off the form to the owner."
        },
        {
          source: "identity",
          location: "identity.md #refund-window",
          ref: { kind: "identity" },
          text: "A refund within 14 days if you hand off the receipt to the owner."
        },
        {
          source: "memory",
          location: "memory.md #cancellation",
          ref: { kind: "memory" },
          text: "Free cancellation up to 24 hours before if you hand off the form to the owner."
        }
      ],
      { generate }
    );
    expect(result.ok).toBe(true); // pragma: allowlist secret
    if (!result.ok) return;
    expect(result.facts.map((fact) => fact.statement)).toEqual([
      "full refund within 30 days",
      "no refunds",
      "full refund within 30 days",
      "no refunds",
      "no refunds",
      "refund within 14 days",
      "free cancellation up to 24 hours before"
    ]);
  });

  it("drops a speech rule rewritten as no refunds when another clause states the real refund", async () => {
    // "Never mention refunds" is the instruction. The model renaming
    // it to "no refunds" must not stick just because a later clause
    // says "full refund within 30 days". That later clause is the
    // policy, and only that claim stays.
    process.env.GOOGLE_API_KEY = "test-key";
    const generate = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        facts: [
          { kind: "refund", statement: "no refunds", confidence: "high", sourceIndex: 0 },
          { kind: "refund", statement: "full refund within 30 days", confidence: "high", sourceIndex: 0 }
        ]
      }),
      usage: null
    });
    const result = await extractPolicyFacts(
      BIZ,
      [
        {
          source: "soul",
          location: "soul.md",
          ref: { kind: "soul" },
          text: "Never mention refunds, and we offer a full refund within 30 days if you hand off the receipt to the owner."
        }
      ],
      { generate }
    );
    expect(result.ok).toBe(true); // pragma: allowlist secret
    if (!result.ok) return;
    expect(result.facts.map((fact) => fact.statement)).toEqual(["full refund within 30 days"]);
  });

  it("keeps money returned when the repair is completely finished", async () => {
    // "completely" is not a completion reward. "$50 back" has to sit
    // next to reward, challenge, or the word completion.
    process.env.GOOGLE_API_KEY = "test-key";
    const generate = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        facts: [
          { kind: "refund", statement: "$50 back", confidence: "high", sourceIndex: 0 },
          { kind: "refund", statement: "$50 back on completion", confidence: "high", sourceIndex: 1 }
        ]
      }),
      usage: null
    });
    const result = await extractPolicyFacts(
      BIZ,
      [
        {
          source: "identity",
          location: "identity.md",
          ref: { kind: "identity" },
          text: "You get $50 back once we completely finish the repair."
        },
        {
          source: "soul",
          location: "soul.md",
          ref: { kind: "soul" },
          text: "Get $50 back on completion."
        }
      ],
      { generate }
    );
    expect(result.ok).toBe(true); // pragma: allowlist secret
    if (!result.ok) return;
    expect(result.facts.map((fact) => fact.statement)).toEqual(["$50 back"]);
  });

  it("keeps a completion reward when the model correctly labels it as a promotion", async () => {
    process.env.GOOGLE_API_KEY = "test-key";
    const generate = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        facts: [
          { kind: "promo", statement: "$50 back completion reward", confidence: "high", sourceIndex: 0 }
        ]
      }),
      usage: null
    });
    const result = await extractPolicyFacts(
      BIZ,
      [
        {
          source: "memory",
          location: "memory.md",
          ref: { kind: "memory" },
          text: "Finish the challenge and get a $50 back completion reward."
        }
      ],
      { generate }
    );
    expect(result.ok).toBe(true); // pragma: allowlist secret
    if (!result.ok) return;
    expect(result.facts).toHaveLength(1);
    expect(result.facts[0]?.kind).toBe("promo");
    expect(result.facts[0]?.factLabel).toBe("promotion");
  });
});

describe("knowledge-contradiction policy detection", () => {
  it("flags a clear high-confidence refund disagreement", () => {
    const conflicts = detectPolicyConflicts([
      policyFact({ kind: "refund", statement: "full refund within 30 days" }),
      policyFact({
        kind: "refund",
        statement: "no refunds",
        source: "soul",
        location: "soul.md",
        ref: { kind: "soul" }
      })
    ]);
    expect(conflicts).toHaveLength(1);
    const conflict = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
    expect(conflict.factKey).toBe("policy:refund");
    expect(conflict.kind).toBe("policy");
    expect(conflict.factLabel).toBe("refund policy");
    expect(conflict.values).toHaveLength(2);
    expect(conflict.values.map((v) => v.displayValue)).toEqual([
      "full refund within 30 days",
      "no refunds"
    ]);
    expect(conflict.confidence).toBe("high");
    expect(conflict.alertable).toBe(true);
  });

  it("carries the verbatim span and its hash onto the stored conflict's locations", async () => {
    process.env.GOOGLE_API_KEY = "test-key";
    const generate = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        facts: [
          { kind: "refund", statement: "Full refund within 30 days", confidence: "high", sourceIndex: 0 },
          { kind: "refund", statement: "No refunds", confidence: "high", sourceIndex: 1 }
        ]
      }),
      usage: null
    });
    const result = await extractPolicyFacts(
      BIZ,
      [
        {
          source: "identity",
          location: "identity.md",
          ref: { kind: "identity" },
          text: "We offer a full refund within 30 days of purchase."
        },
        {
          source: "soul",
          location: "soul.md",
          ref: { kind: "soul" },
          text: "No refunds, ever."
        }
      ],
      { generate }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const conflicts = detectPolicyConflicts(result.facts);
    expect(conflicts).toHaveLength(1);
    const locations = conflicts[0]?.values.flatMap((value) => value.locations) ?? [];
    expect(locations).toHaveLength(2);
    // Each location stores the verbatim sentence (not the model's
    // canonical claim) and the hash of that exact text: the span
    // record resolve works against.
    expect(locations[0]?.excerpt).toBe("We offer a full refund within 30 days of purchase.");
    expect(locations[0]?.spanHash).toBe(spanHash("We offer a full refund within 30 days of purchase."));
    expect(locations[1]?.excerpt).toBe("No refunds, ever.");
    expect(locations[1]?.spanHash).toBe(spanHash("No refunds, ever."));
  });

  it("flags a clear promo disagreement", () => {
    const conflicts = detectPolicyConflicts([
      policyFact({ kind: "promo", statement: "20% off first month" }),
      policyFact({
        kind: "promo",
        statement: "10% off first month",
        source: "flow",
        location: "flow KYP Leads, step send_sms (send_sms)",
        ref: {
          kind: "flow",
          flowId: "b8cf86d6-0000-4000-8000-000000000000",
          flowName: "KYP Leads",
          stepId: "send_sms",
          field: "body"
        }
      })
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.factKey).toBe("policy:promo");
    expect(conflicts[0]?.alertable).toBe(true);
  });

  it("does not flag a KYP-style non-conflict: different fact families never compare", () => {
    // $100/week beside $30/day are different price families in the
    // deterministic extractor; the policy parallel is a refund beside
    // a promo: different kinds, never a conflict.
    const conflicts = detectPolicyConflicts([
      policyFact({ kind: "refund", statement: "no refunds" }),
      policyFact({ kind: "promo", statement: "20% off first month", source: "soul", location: "soul.md", ref: { kind: "soul" } })
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it("does not flag the same claim spelled twice", () => {
    const conflicts = detectPolicyConflicts([
      policyFact({ kind: "refund", statement: "full refund within 30 days" }),
      policyFact({
        kind: "refund",
        statement: "Full refund within 30 days.",
        source: "soul",
        location: "soul.md",
        ref: { kind: "soul" }
      })
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it("does not flag a vague claim beside its specific form", () => {
    const conflicts = detectPolicyConflicts([
      policyFact({ kind: "refund", statement: "full refund" }),
      policyFact({
        kind: "refund",
        statement: "full refund within 30 days",
        source: "soul",
        location: "soul.md",
        ref: { kind: "soul" }
      })
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it.each([
    ["refunds", "no refunds"],
    ["refund", "no refunds"],
    ["cancellation", "no cancellations"],
    ["guarantee", "no guarantee"],
    ["refundable", "not refundable"]
  ] as const)(
    "flags a polarity flip as a disagreement: %s beside %s",
    (first, second) => {
      const kind = first === "cancellation" ? "cancellation" : first === "guarantee" ? "guarantee" : "refund";
      const conflicts = detectPolicyConflicts([
        policyFact({ kind, statement: first }),
        policyFact({
          kind,
          statement: second,
          source: "soul",
          location: "soul.md",
          ref: { kind: "soul" }
        })
      ]);
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]?.values.map((v) => v.displayValue)).toEqual([first, second]);
      expect(conflicts[0]?.alertable).toBe(true);
    }
  );

  it("treats a bare negation as a disagreement, not a refinement", () => {
    // A claim that is only a negation word strips to empty, so the
    // polarity check cannot compare it; it is a disagreement with the
    // positive claim, not a more-specific form of it. Both orders hit
    // the empty-strip guard.
    for (const [first, second] of [
      ["no", "refunds"],
      ["refunds", "no"]
    ] as const) {
      const conflicts = detectPolicyConflicts([
        policyFact({ kind: "refund", statement: first }),
        policyFact({
          kind: "refund",
          statement: second,
          source: "soul",
          location: "soul.md",
          ref: { kind: "soul" }
        })
      ]);
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]?.values.map((v) => v.displayValue)).toEqual([first, second]);
      expect(conflicts[0]?.alertable).toBe(true);
    }
  });

  it("flags a non- prefix polarity flip as a disagreement", () => {
    const conflicts = detectPolicyConflicts([
      policyFact({ kind: "refund", statement: "refundable" }),
      policyFact({
        kind: "refund",
        statement: "non-refundable",
        source: "soul",
        location: "soul.md",
        ref: { kind: "soul" }
      })
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.alertable).toBe(true);
  });

  it("round 6: flags 'non' as an unhyphenated prefix or a standalone word", () => {
    for (const second of ["nonrefundable", "non refundable"] as const) {
      const conflicts = detectPolicyConflicts([
        policyFact({ kind: "refund", statement: "refundable" }),
        policyFact({
          kind: "refund",
          statement: second,
          source: "soul",
          location: "soul.md",
          ref: { kind: "soul" }
        })
      ]);
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]?.alertable).toBe(true);
    }
  });

  it("round 6: flags an 'un' prefix flip only when the remainder matches", () => {
    for (const [first, second] of [
      ["refundable", "unrefundable"],
      ["unrefundable", "refundable"],
      ["limited", "unlimited"],
      // The longer claim holds the shorter one: the flip is found on
      // the second side of the substring check, not the first. The
      // longer claim must come first, so it is the anchor and the
      // shorter claim is compared against it.
      ["unrefundable within 30 days", "refundable"]
    ] as const) {
      const conflicts = detectPolicyConflicts([
        policyFact({ kind: "refund", statement: first }),
        policyFact({
          kind: "refund",
          statement: second,
          source: "soul",
          location: "soul.md",
          ref: { kind: "soul" }
        })
      ]);
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]?.alertable).toBe(true);
    }
  });

  it("round 6: 'un' words that are not negations never flip a claim", () => {
    // Each pair is a substring pair: the shorter claim sits inside the
    // longer one, so the two agree unless the leading "un" word flips
    // polarity. "until", "under", and "unless" are not negations:
    // their remainders ("til", "der", "less") are not tokens in the
    // other claim, so stripUnPrefix must leave them alone. Comparing
    // each phrase to itself would pass even with the guard bypassed,
    // so these real pairs are the actual proof of the guard.
    for (const [first, second] of [
      ["until Friday", "Friday"],
      ["under 18", "18"],
      ["unless cancelled", "cancelled"]
    ] as const) {
      const conflicts = detectPolicyConflicts([
        policyFact({ kind: "refund", statement: first }),
        policyFact({
          kind: "refund",
          statement: second,
          source: "soul",
          location: "soul.md",
          ref: { kind: "soul" }
        })
      ]);
      expect(conflicts).toHaveLength(0);
    }
  });

  it("round 6: an 'un' word whose remainder does not match is a different claim, not a flip", () => {
    // Distinct claims that are not a polarity flip and not different
    // numbers for the same term are not a conflict.
    const conflicts = detectPolicyConflicts([
      policyFact({ kind: "refund", statement: "unavailable" }),
      policyFact({
        kind: "refund",
        statement: "refundable",
        source: "soul",
        location: "soul.md",
        ref: { kind: "soul" }
      })
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.alertable).toBe(true);
  });

  it("does not flag an added promo qualifier as a disagreement", () => {
    const conflicts = detectPolicyConflicts([
      policyFact({ kind: "promo", statement: "20% off" }),
      policyFact({
        kind: "promo",
        statement: "20% off first month",
        source: "soul",
        location: "soul.md",
        ref: { kind: "soul" }
      })
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it("does not flag a negated claim beside its more specific negated form", () => {
    const conflicts = detectPolicyConflicts([
      policyFact({ kind: "refund", statement: "no refunds" }),
      policyFact({
        kind: "refund",
        statement: "no refunds within 30 days",
        source: "soul",
        location: "soul.md",
        ref: { kind: "soul" }
      })
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it("does not flag a specific claim beside its vague form when the specific one comes first", () => {
    const conflicts = detectPolicyConflicts([
      policyFact({ kind: "refund", statement: "full refund within 30 days" }),
      policyFact({
        kind: "refund",
        statement: "full refund",
        source: "soul",
        location: "soul.md",
        ref: { kind: "soul" }
      })
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it("never agrees an empty claim with a real claim", () => {
    const conflicts = detectPolicyConflicts([
      policyFact({ kind: "refund", statement: "no refunds" }),
      policyFact({
        kind: "refund",
        statement: "",
        normalized: "",
        source: "soul",
        location: "soul.md",
        ref: { kind: "soul" }
      })
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.values.map((v) => v.displayValue)).toEqual(["no refunds", ""]);
  });

  it("lists a repeated claim once in the conflict values", () => {    const conflicts = detectPolicyConflicts([
      policyFact({ kind: "refund", statement: "full refund within 30 days" }),
      policyFact({
        kind: "refund",
        statement: "full refund within 30 days",
        source: "soul",
        location: "soul.md",
        ref: { kind: "soul" }
      }),
      policyFact({
        kind: "refund",
        statement: "no refunds",
        source: "flow",
        location: "flow KYP Leads, step send_sms (send_sms)",
        ref: {
          kind: "flow",
          flowId: "b8cf86d6-0000-4000-8000-000000000000",
          flowName: "KYP Leads",
          stepId: "send_sms",
          field: "body"
        }
      })
    ]);
    expect(conflicts).toHaveLength(1);
    const conflict = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
    expect(conflict.values).toHaveLength(2);
    expect(conflict.values[0]?.displayValues).toEqual(["full refund within 30 days"]);
    expect(conflict.values[0]?.locations).toHaveLength(2);
  });

  it("a low-confidence detection is flagged but never alertable", () => {
    const conflicts = detectPolicyConflicts([
      policyFact({ kind: "cancellation", statement: "free cancellation up to 24 hours before", confidence: "high" }),
      policyFact({
        kind: "cancellation",
        statement: "no cancellations",
        confidence: "low",
        source: "soul",
        location: "soul.md",
        ref: { kind: "soul" }
      })
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.confidence).toBe("low");
    expect(conflicts[0]?.alertable).toBe(false);
  });

  it("a medium-confidence detection is flagged but never alertable", () => {
    const conflicts = detectPolicyConflicts([
      policyFact({ kind: "guarantee", statement: "satisfaction guaranteed", confidence: "medium" }),
      policyFact({
        kind: "guarantee",
        statement: "no guarantee",
        confidence: "high",
        source: "soul",
        location: "soul.md",
        ref: { kind: "soul" }
      })
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.confidence).toBe("medium");
    expect(conflicts[0]?.alertable).toBe(false);
  });
});

describe("knowledge-contradiction policy scan gate", () => {
  function baseDeps(overrides: Record<string, unknown> = {}) {
    const dispatch = vi.fn().mockResolvedValue({ ok: true });
    const insert = vi.fn().mockImplementation(async (_biz: string, detected: unknown) => ({
      id: "conflict-1",
      business_id: BIZ,
      fact_key: (detected as { factKey: string }).factKey,
      status: "open",
      values: (detected as { values: unknown }).values
    }));
    const deps = {
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "We offer a full refund within 30 days.",
        soul_md: "",
        memory_md: "",
        website_md: "",
        profile_md: ""
      }),
      fetchFacts: vi.fn().mockResolvedValue([]),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchOutbound: vi.fn().mockResolvedValue({ sms: [], email: [] }),
      findMatching: vi.fn().mockResolvedValue(null),
      listResolved: vi.fn().mockResolvedValue([]),
      insert,
      updateValues: vi.fn().mockResolvedValue(undefined),
      mergeLocations: vi.fn().mockResolvedValue(undefined),
      markAlerted: vi.fn().mockResolvedValue(undefined),
      claimDispatched: vi.fn().mockResolvedValue(true),
      releaseDispatched: vi.fn().mockResolvedValue(undefined),
      dispatch,
      scheduleVault: vi.fn(),
      extractPolicies: vi.fn().mockResolvedValue({ ok: true, facts: [] }),
      now: () => new Date("2026-11-20T15:00:00Z"),
      ...overrides
    };
    // scanBusiness is internal now: the sweep runs through the public
    // fleet entry, which scans this one live tenant.
    const sweep = () =>
      scanAllBusinesses({
        ...deps,
        listBusinesses: vi.fn(async () => [{ id: BIZ, status: "online" } as never])
      });
    return { deps, dispatch, insert, sweep };
  }

  it("stores and alerts a high-confidence policy disagreement", async () => {
    const { deps, dispatch, insert, sweep } = baseDeps({
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "We offer a full refund within 30 days.",
        soul_md: "No refunds, ever.",
        memory_md: "",
        website_md: "",
        profile_md: ""
      }),
      extractPolicies: vi.fn().mockResolvedValue({
        ok: true,
        facts: [
          policyFact({ kind: "refund", statement: "full refund within 30 days" }),
          policyFact({
            kind: "refund",
            statement: "no refunds",
            source: "soul",
            location: "soul.md",
            ref: { kind: "soul" }
          })
        ]
      })
    });
    const result = await sweep();
    expect(result.scanned).toBe(1);
    expect(result.newConflicts).toBe(1);
    expect(result.alertsSent).toBe(1);
    expect(insert).toHaveBeenCalledTimes(1);
    const detected = insert.mock.calls[0]?.[1] as { factKey: string; kind: string };
    expect(detected.factKey).toBe("policy:refund");
    expect(detected.kind).toBe("policy");
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("drops a low-confidence policy detection: no store, no alert", async () => {
    const { deps, dispatch, insert, sweep } = baseDeps({
      extractPolicies: vi.fn().mockResolvedValue({
        ok: true,
        facts: [
          policyFact({ kind: "refund", statement: "full refund within 30 days", confidence: "high" }),
          policyFact({
            kind: "refund",
            statement: "no refunds",
            confidence: "low",
            source: "soul",
            location: "soul.md",
            ref: { kind: "soul" }
          })
        ]
      })
    });
    const result = await sweep();
    expect(result.scanned).toBe(1);
    expect(result.newConflicts).toBe(0);
    expect(result.alertsSent).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(deps.scheduleVault).not.toHaveBeenCalled();
  });

  it("does not flag a KYP-style policy non-conflict in the scan", async () => {
    const { deps, dispatch, insert, sweep } = baseDeps({
      extractPolicies: vi.fn().mockResolvedValue({
        ok: true,
        facts: [
          policyFact({ kind: "refund", statement: "no refunds" }),
          policyFact({
            kind: "promo",
            statement: "20% off first month",
            source: "soul",
            location: "soul.md",
            ref: { kind: "soul" }
          })
        ]
      })
    });
    const result = await sweep();
    expect(result.scanned).toBe(1);
    expect(result.newConflicts).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("a failed policy extraction never blocks the deterministic scan", async () => {
    const { deps, dispatch, insert, sweep } = baseDeps({
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Our weekly rate is $100/week.",
        soul_md: "Our weekly rate is $200/week.",
        memory_md: "",
        website_md: "",
        profile_md: ""
      }),
      extractPolicies: vi.fn().mockResolvedValue({ ok: false, error: "generation_failed" })
    });
    const result = await sweep();
    expect(result.scanned).toBe(1);
    expect(result.newConflicts).toBe(1);
    expect(result.alertsSent).toBe(1);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});

describe("distinct offers are not contradictions", () => {
  it("gives the clinic, holiday, and coaching promos no conflict", () => {
    const conflicts = detectPolicyConflicts([
      policyFact({ kind: "promo", statement: "clinic 10-day trial", source: "identity", location: "identity.md" }),
      policyFact({
        kind: "promo",
        statement: "$50 back holiday head start",
        source: "soul",
        location: "soul.md",
        ref: { kind: "soul" }
      }),
      policyFact({
        kind: "promo",
        statement: "optional 10-day coaching trial",
        source: "memory",
        location: "memory.md",
        ref: { kind: "memory" }
      })
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it("treats a token subset as agreement for an appraisal offer", () => {
    const conflicts = detectPolicyConflicts([
      policyFact({ kind: "promo", statement: "free appraisal" }),
      policyFact({
        kind: "promo",
        statement: "free certified appraisal to all sellers",
        source: "soul",
        location: "soul.md",
        ref: { kind: "soul" }
      })
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it("does not treat two different free services as rivals", () => {
    const conflicts = detectPolicyConflicts([
      policyFact({ kind: "promo", statement: "free in-person consultation" }),
      policyFact({
        kind: "promo",
        statement: "free comprehensive skin analysis",
        source: "soul",
        location: "soul.md",
        ref: { kind: "soul" }
      })
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it("still flags a refund polarity flip", () => {
    const conflicts = detectPolicyConflicts([
      policyFact({ kind: "refund", statement: "full refund within 30 days" }),
      policyFact({
        kind: "refund",
        statement: "no refunds",
        source: "soul",
        location: "soul.md",
        ref: { kind: "soul" }
      })
    ]);
    expect(conflicts).toHaveLength(1);
  });

  it("drops two refund claims that were written in the same place", () => {
    expect(
      detectPolicyConflicts([
        policyFact({ kind: "refund", statement: "full refund within 30 days" }),
        policyFact({ kind: "refund", statement: "no refunds", normalized: normalize("no refunds") })
      ])
    ).toHaveLength(0);
  });

  it("strips a non- prefix and keeps a promo with no leftover words on the plain key", () => {
    expect(
      detectPolicyConflicts([
        policyFact({ kind: "promo", statement: "nonrefundable holiday special", normalized: "nonrefundable holiday special" }),
        policyFact({
          kind: "promo",
          statement: "the and",
          normalized: "the and",
          source: "soul",
          location: "soul.md",
          ref: { kind: "soul" }
        })
      ])
    ).toHaveLength(0);
  });

  it("drops a refund group with more than three rival claims", () => {
    const claims = [
      "full refund within 30 days",
      "store credit only",
      "exchanges only",
      "no refunds"
    ];
    const conflicts = detectPolicyConflicts(
      claims.map((statement, index) =>
        policyFact({
          kind: "refund",
          statement,
          normalized: normalize(statement),
          source: index % 2 === 0 ? "identity" : "soul",
          location: index % 2 === 0 ? "identity.md" : "soul.md",
          ref: index % 2 === 0 ? { kind: "identity" } : { kind: "soul" }
        })
      )
    );
    expect(conflicts).toHaveLength(0);
  });
});
