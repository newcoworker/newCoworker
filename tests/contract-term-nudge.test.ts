/**
 * Pre-term contract rollover nudge: eligibility, claim-before-send, sweep.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => {
    throw new Error("default client must not be used in tests");
  })
}));
vi.mock("@/lib/stripe/client", () => ({ getStripe: vi.fn() }));

import { getStripe } from "@/lib/stripe/client";
import {
  claimContractTermNudge,
  contractTermNudgeRenewalClear,
  isContractTermNudgeCandidate,
  isContractTermNudgeDue,
  shouldRetireContractTermNudgeCandidate,
  sweepContractTermNudges,
  CONTRACT_TERM_NUDGE_BATCH_LIMIT,
  type ContractTermNudgeCandidate
} from "@/lib/billing/contract-term-nudge";
import type { sendOwnerEmail } from "@/lib/email/client";
import type { getBusiness } from "@/lib/db/businesses";
import type { resolveOwnerUiLocaleForEmail } from "@/lib/i18n/owner-locale";
import type { BusinessRow } from "@/lib/db/businesses";

const BIZ = "11111111-1111-4111-8111-111111111111";
const SUB = "22222222-2222-4222-8222-222222222222";
// Wednesday Aug 12 period end; 5 business days earlier is Wednesday Aug 5.
const PERIOD_END = "2026-08-12T18:00:00.000Z";
const NOW = new Date("2026-08-05T18:00:00.000Z");
const PERIOD_START = "2025-08-12T18:00:00.000Z";
const RENEWAL_AT = "2026-08-12T18:00:00.000Z";

function candidate(overrides: Partial<ContractTermNudgeCandidate> = {}): ContractTermNudgeCandidate {
  return {
    id: SUB,
    business_id: BIZ,
    tier: "standard",
    status: "active",
    billing_period: "annual",
    cancel_at_period_end: false,
    billing_paused: false,
    contract_auto_renew: false,
    stripe_subscription_id: "sub_live_1",
    renewal_at: RENEWAL_AT,
    stripe_current_period_start: PERIOD_START,
    stripe_current_period_end: PERIOD_END,
    contract_term_nudge_sent_at: null,
    ...overrides
  };
}

type QueryResult = { data: unknown; error: { message: string } | null };

function makeDb(opts: { select?: QueryResult; update?: QueryResult; promos?: QueryResult; pages?: QueryResult[] }) {
  const selectResult = opts.select ?? { data: [], error: null };
  const updateResult = opts.update ?? { data: { id: SUB }, error: null };
  const updateEq = vi.fn();
  const updateIs = vi.fn();
  const selectIs = vi.fn();
  const selectRange = vi.fn();
  const pages = opts.pages;
  let pageIndex = 0;

  const chainSelect: Record<string, unknown> = {};
  for (const m of ["select", "in", "eq", "is", "gt", "lte", "order", "limit", "range"]) {
    chainSelect[m] = vi.fn((...args: unknown[]) => {
      if (m === "is") selectIs(...args);
      if (m === "range") selectRange(...args);
      return chainSelect;
    });
  }
  chainSelect.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
    const result = pages ? (pages[pageIndex++] ?? { data: [], error: null }) : selectResult;
    return Promise.resolve(result).then(resolve, reject);
  };

  const promoChain: Record<string, unknown> = {};
  for (const m of ["select", "in"]) {
    promoChain[m] = vi.fn(() => promoChain);
  }
  promoChain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve(opts.promos ?? { data: [], error: null }).then(resolve, reject);

  const updateChain = {
    eq: (...args: unknown[]) => {
      updateEq(...args);
      return updateChain;
    },
    is: (...args: unknown[]) => {
      updateIs(...args);
      return updateChain;
    },
    select: () => updateChain,
    maybeSingle: vi.fn(async () => updateResult)
  };

  const root = {
    from: vi.fn((table: string) => {
      if (table === "promotion_redemptions") {
        return { select: () => promoChain };
      }
      expect(table).toBe("subscriptions");
      return {
        select: () => chainSelect,
        update: (patch: unknown) => {
          expect(patch).toMatchObject({ contract_term_nudge_sent_at: expect.any(String) });
          return updateChain;
        }
      };
    })
  };

  return { db: root as never, updateEq, updateIs, selectIs, selectRange };
}

const ownerBiz = {
  id: BIZ,
  owner_email: "owner@example.com"
} as BusinessRow;

describe("isContractTermNudgeDue / candidate", () => {
  it("is due inside the 5-business-day window", () => {
    expect(isContractTermNudgeDue(PERIOD_END, NOW)).toBe(true);
    expect(isContractTermNudgeDue(PERIOD_END, new Date("2026-08-04T18:00:00.000Z"))).toBe(false);
    expect(isContractTermNudgeDue(PERIOD_END, new Date("2026-08-12T18:00:00.000Z"))).toBe(false);
  });

  it("accepts active term plans with auto-renew off", () => {
    expect(isContractTermNudgeCandidate(candidate(), NOW)).toBe(true);
    expect(isContractTermNudgeCandidate(candidate({ billing_period: "biennial" }), NOW)).toBe(true);
  });

  it("rejects monthly, auto-renew on, paused, cancel-at-period-end, elapsed", () => {
    expect(isContractTermNudgeCandidate(candidate({ billing_period: "monthly" }), NOW)).toBe(false);
    expect(isContractTermNudgeCandidate(candidate({ contract_auto_renew: true }), NOW)).toBe(false);
    expect(isContractTermNudgeCandidate(candidate({ billing_paused: true }), NOW)).toBe(false);
    expect(isContractTermNudgeCandidate(candidate({ cancel_at_period_end: true }), NOW)).toBe(false);
    expect(isContractTermNudgeCandidate(candidate({ status: "canceled" }), NOW)).toBe(false);
    expect(isContractTermNudgeCandidate(candidate({ tier: "enterprise" }), NOW)).toBe(false);
    expect(
      isContractTermNudgeCandidate(candidate({ stripe_current_period_end: null }), NOW)
    ).toBe(false);
    expect(isContractTermNudgeDue("not-a-date", NOW)).toBe(false);
    expect(
      isContractTermNudgeCandidate(
        candidate({
          // Commitment elapsed: renewal in the past and period length monthly.
          renewal_at: "2025-01-01T00:00:00.000Z",
          stripe_current_period_start: "2026-07-12T18:00:00.000Z",
          stripe_current_period_end: "2026-08-12T18:00:00.000Z"
        }),
        NOW
      )
    ).toBe(false);
    expect(
      isContractTermNudgeCandidate(
        candidate({ contract_term_nudge_sent_at: "2026-08-01T00:00:00.000Z" }),
        NOW
      )
    ).toBe(false);
  });

  it("retires rows that can never send", () => {
    expect(shouldRetireContractTermNudgeCandidate(candidate({ tier: "enterprise" }), NOW)).toBe(
      true
    );
    // contract_auto_renew deliberately does NOT retire. Retiring stamps
    // contract_term_nudge_sent_at, which lasts for the rest of this term, and
    // this flag is both owner-toggleable and unverifiable on a row whose
    // Stripe subscription is canceled. Only conditions that can never reverse
    // belong here. A later prepaid term clears the stamp; retiring here would
    // burn the warning for the term that is still running.
    expect(
      shouldRetireContractTermNudgeCandidate(candidate({ contract_auto_renew: true }), NOW)
    ).toBe(false);
    expect(
      shouldRetireContractTermNudgeCandidate(candidate({ billing_period: "monthly" }), NOW)
    ).toBe(true);
    expect(
      shouldRetireContractTermNudgeCandidate(
        candidate({
          renewal_at: "2025-01-01T00:00:00.000Z",
          stripe_current_period_start: "2026-07-12T18:00:00.000Z",
          stripe_current_period_end: "2026-08-12T18:00:00.000Z"
        }),
        NOW
      )
    ).toBe(true);
    expect(shouldRetireContractTermNudgeCandidate(candidate(), NOW)).toBe(false);
  });
});

describe("contract term nudge re-arms on the next prepaid term", () => {
  // Auto-renew keeps the same subscription row and does not advance
  // renewal_at. The only thing that moves is the Stripe period.
  const NEXT_START = PERIOD_END;
  const NEXT_END = "2027-08-12T18:00:00.000Z";
  // Thursday Aug 12 2027; 5 business days earlier is Thursday Aug 5.
  const NEXT_NOW = new Date("2027-08-05T18:00:00.000Z");
  const STAMP = "2026-08-05T18:00:00.000Z";

  function renewalClear(input: {
    nudgeSentAt: string | null | undefined;
    previousPeriodEnd: string | null | undefined;
    nextPeriodStart: string | null | undefined;
    nextPeriodEnd: string | null | undefined;
  }) {
    return contractTermNudgeRenewalClear(
      {
        contract_term_nudge_sent_at: input.nudgeSentAt,
        stripe_current_period_end: input.previousPeriodEnd
      },
      {
        stripe_current_period_start: input.nextPeriodStart,
        stripe_current_period_end: input.nextPeriodEnd
      }
    );
  }

  function renewedRow(stamp: string | null): ContractTermNudgeCandidate {
    return candidate({
      contract_term_nudge_sent_at: stamp,
      // Original checkout stamp. Auto-renew does not move this.
      renewal_at: RENEWAL_AT,
      stripe_current_period_start: NEXT_START,
      stripe_current_period_end: NEXT_END
    });
  }

  it("nudges near term end, then refuses a second send while the stamp is set", () => {
    expect(isContractTermNudgeCandidate(candidate(), NOW)).toBe(true);
    expect(
      isContractTermNudgeCandidate(candidate({ contract_term_nudge_sent_at: STAMP }), NOW)
    ).toBe(false);
  });

  it("clears the stamp when the period advances into another prepaid term", () => {
    const cleared = { contract_term_nudge_sent_at: null };
    expect(
      renewalClear({
        nudgeSentAt: STAMP,
        previousPeriodEnd: PERIOD_END,
        nextPeriodStart: NEXT_START,
        nextPeriodEnd: NEXT_END
      })
    ).toEqual(cleared);
    // Same instant: the offset form a timestamptz column returns, versus the Z form the Stripe cache uses.
    expect(
      renewalClear({
        nudgeSentAt: STAMP,
        previousPeriodEnd: "2026-08-12T18:00:00+00:00",
        nextPeriodStart: NEXT_START,
        nextPeriodEnd: NEXT_END
      })
    ).toEqual(cleared);
    expect(
      renewalClear({
        nudgeSentAt: STAMP,
        previousPeriodEnd: PERIOD_END,
        nextPeriodStart: NEXT_START,
        nextPeriodEnd: "2028-08-12T18:00:00.000Z"
      })
    ).toEqual(cleared);
    // A few seconds of boundary skew still counts as the next term.
    expect(
      renewalClear({
        nudgeSentAt: STAMP,
        previousPeriodEnd: PERIOD_END,
        nextPeriodStart: "2026-08-12T17:00:00.000Z",
        nextPeriodEnd: NEXT_END
      })
    ).toEqual(cleared);
  });

  it("leaves the stamp when the period did not become a new prepaid term", () => {
    // Month-to-month rollover: the schedule switched to a monthly price.
    expect(
      renewalClear({
        nudgeSentAt: STAMP,
        previousPeriodEnd: PERIOD_END,
        nextPeriodStart: PERIOD_END,
        nextPeriodEnd: "2026-09-12T18:00:00.000Z"
      })
    ).toEqual({});
    // Webhook retry of the term we already warned about.
    expect(
      renewalClear({
        nudgeSentAt: STAMP,
        previousPeriodEnd: PERIOD_END,
        nextPeriodStart: PERIOD_START,
        nextPeriodEnd: PERIOD_END
      })
    ).toEqual({});
    // In-term end-date edit: the start did not move to the old end.
    expect(
      renewalClear({
        nudgeSentAt: STAMP,
        previousPeriodEnd: PERIOD_END,
        nextPeriodStart: PERIOD_START,
        nextPeriodEnd: "2026-08-20T18:00:00.000Z"
      })
    ).toEqual({});
    // Nothing to clear, or nothing to compare.
    expect(
      renewalClear({
        nudgeSentAt: null,
        previousPeriodEnd: PERIOD_END,
        nextPeriodStart: NEXT_START,
        nextPeriodEnd: NEXT_END
      })
    ).toEqual({});
    expect(
      renewalClear({
        nudgeSentAt: STAMP,
        previousPeriodEnd: null,
        nextPeriodStart: NEXT_START,
        nextPeriodEnd: NEXT_END
      })
    ).toEqual({});
    expect(
      renewalClear({
        nudgeSentAt: STAMP,
        previousPeriodEnd: PERIOD_END,
        nextPeriodStart: null,
        nextPeriodEnd: NEXT_END
      })
    ).toEqual({});
    expect(
      renewalClear({
        nudgeSentAt: STAMP,
        previousPeriodEnd: PERIOD_END,
        nextPeriodStart: NEXT_START,
        nextPeriodEnd: null
      })
    ).toEqual({});
    expect(
      renewalClear({
        nudgeSentAt: STAMP,
        previousPeriodEnd: "not-a-date",
        nextPeriodStart: NEXT_START,
        nextPeriodEnd: NEXT_END
      })
    ).toEqual({});
    expect(
      renewalClear({
        nudgeSentAt: STAMP,
        previousPeriodEnd: PERIOD_END,
        nextPeriodStart: "not-a-date",
        nextPeriodEnd: NEXT_END
      })
    ).toEqual({});
    expect(
      renewalClear({
        nudgeSentAt: STAMP,
        previousPeriodEnd: PERIOD_END,
        nextPeriodStart: NEXT_START,
        nextPeriodEnd: "not-a-date"
      })
    ).toEqual({});
    // Outside the one-hour boundary slack: this is still the old term.
    expect(
      renewalClear({
        nudgeSentAt: STAMP,
        previousPeriodEnd: PERIOD_END,
        nextPeriodStart: "2026-08-12T16:59:59.000Z",
        nextPeriodEnd: NEXT_END
      })
    ).toEqual({});

    expect(
      contractTermNudgeRenewalClear(
        { contract_term_nudge_sent_at: STAMP, stripe_current_period_end: PERIOD_END },
        {}
      )
    ).toEqual({});
    expect(
      contractTermNudgeRenewalClear(
        { contract_term_nudge_sent_at: null, stripe_current_period_end: PERIOD_END },
        {
          stripe_current_period_start: NEXT_START,
          stripe_current_period_end: NEXT_END
        }
      )
    ).toEqual({});
  });

  it("is eligible again near the next term's own end once the stamp is cleared", () => {
    expect(isContractTermNudgeCandidate(renewedRow(null), NEXT_NOW)).toBe(true);
  });

  it("is eligible near the next term's end even when the term-1 stamp was never cleared", () => {
    // Renewal-path clears are best effort (another writer can advance the
    // cached period first). A stamp from before this term's start is spent
    // for the previous term only.
    expect(isContractTermNudgeCandidate(renewedRow(STAMP), NEXT_NOW)).toBe(true);
  });
});

// The stamp-spent rule is exercised through isContractTermNudgeCandidate, its
// only production caller (the helper itself is not exported).
describe("previous-term stamps no longer block the nudge", () => {
  const NEXT_START = PERIOD_END;
  const NEXT_END = "2027-08-12T18:00:00.000Z";
  const NEXT_NOW = new Date("2027-08-05T18:00:00.000Z");

  function term2(overrides: Partial<ContractTermNudgeCandidate> = {}) {
    return candidate({
      stripe_current_period_start: NEXT_START,
      stripe_current_period_end: NEXT_END,
      ...overrides
    });
  }

  it("a missing stamp is eligible", () => {
    expect(isContractTermNudgeCandidate(term2(), NEXT_NOW)).toBe(true);
  });

  it("a stamp written inside the current term blocks", () => {
    expect(
      isContractTermNudgeCandidate(
        term2({ contract_term_nudge_sent_at: "2027-08-05T12:00:00.000Z" }),
        NEXT_NOW
      )
    ).toBe(false);
  });

  it("a stamp from before the current prepaid term does not block", () => {
    expect(
      isContractTermNudgeCandidate(
        term2({ contract_term_nudge_sent_at: "2026-08-05T18:00:00.000Z" }),
        NEXT_NOW
      )
    ).toBe(true);
  });

  it("a stamp stays blocking through the month-to-month rollover", () => {
    // renewal_at still in the future, so isCommitmentElapsed does not decide
    // this; only the monthly period length keeps the old stamp spent.
    expect(
      isContractTermNudgeCandidate(
        candidate({
          contract_term_nudge_sent_at: "2026-08-05T18:00:00.000Z",
          renewal_at: "2027-01-01T00:00:00.000Z",
          stripe_current_period_start: "2026-08-20T18:00:00.000Z",
          stripe_current_period_end: "2026-09-20T18:00:00.000Z"
        }),
        new Date("2026-09-15T18:00:00.000Z")
      )
    ).toBe(false);
  });

  it("a stamp stays blocking when the period start is missing or unreadable", () => {
    expect(
      isContractTermNudgeCandidate(
        term2({ contract_term_nudge_sent_at: "2026-08-05T18:00:00.000Z", stripe_current_period_start: null }),
        NEXT_NOW
      )
    ).toBe(false);
    expect(
      isContractTermNudgeCandidate(
        term2({
          contract_term_nudge_sent_at: "2026-08-05T18:00:00.000Z",
          stripe_current_period_start: "not-a-date"
        }),
        NEXT_NOW
      )
    ).toBe(false);
  });

  it("matches a +00:00 stamp against the Z form of the period start", () => {
    expect(
      isContractTermNudgeCandidate(
        term2({ contract_term_nudge_sent_at: "2026-08-12T18:00:00+00:00" }),
        NEXT_NOW
      )
    ).toBe(false);
  });
});

describe("claimContractTermNudge / sweep", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("claims only when stamp is still null", async () => {
    const { db, updateEq, updateIs } = makeDb({});
    await expect(claimContractTermNudge(db, SUB, NOW)).resolves.toBe(true);
    expect(updateEq).toHaveBeenCalledWith("id", SUB);
    expect(updateIs).toHaveBeenCalledWith("contract_term_nudge_sent_at", null);
  });

  it("replaces a previous term's stamp with a compare-and-set on the observed value", async () => {
    const { db, updateEq, updateIs } = makeDb({});
    await expect(
      claimContractTermNudge(db, SUB, NOW, "2025-08-05T18:00:00+00:00")
    ).resolves.toBe(true);
    expect(updateEq).toHaveBeenCalledWith("contract_term_nudge_sent_at", "2025-08-05T18:00:00+00:00");
    expect(updateIs).not.toHaveBeenCalled();
  });

  it("loses the claim when another pass already replaced the observed stamp", async () => {
    const { db } = makeDb({ update: { data: null, error: null } });
    await expect(
      claimContractTermNudge(db, SUB, NOW, "2025-08-05T18:00:00+00:00")
    ).resolves.toBe(false);
  });

  it("loads stamped rows so a previous term's stamp cannot hide this term", async () => {
    const { db, selectIs } = makeDb({ select: { data: [], error: null } });
    await sweepContractTermNudges({ client: db, now: () => NOW, resendApiKey: "re_test" });
    expect(selectIs).not.toHaveBeenCalledWith("contract_term_nudge_sent_at", null);
  });

  it("pages through the scan so stamped rows cannot starve an eligible row", async () => {
    const fullPage = Array.from({ length: CONTRACT_TERM_NUDGE_BATCH_LIMIT }, (_, i) =>
      candidate({
        id: `33333333-3333-4333-8333-${String(i).padStart(12, "0")}`,
        contract_term_nudge_sent_at: "2026-08-04T18:00:00.000Z"
      })
    );
    const { db, selectRange } = makeDb({
      pages: [
        { data: fullPage, error: null },
        { data: [candidate()], error: null }
      ]
    });
    const sendEmail = vi.fn(async () => "msg_1") as unknown as typeof sendOwnerEmail;
    const result = await sweepContractTermNudges({
      client: db,
      sendEmail,
      getBusinessRow: vi.fn(async () => ownerBiz) as unknown as typeof getBusiness,
      resolveLocale: vi.fn(async () => "en") as unknown as typeof resolveOwnerUiLocaleForEmail,
      now: () => NOW,
      resendApiKey: "re_test"
    });
    expect(result).toMatchObject({ scanned: CONTRACT_TERM_NUDGE_BATCH_LIMIT + 1, sent: 1 });
    expect(selectRange).toHaveBeenNthCalledWith(1, 0, CONTRACT_TERM_NUDGE_BATCH_LIMIT - 1);
    expect(selectRange).toHaveBeenNthCalledWith(
      2,
      CONTRACT_TERM_NUDGE_BATCH_LIMIT,
      2 * CONTRACT_TERM_NUDGE_BATCH_LIMIT - 1
    );
  });

  it("sends this term's nudge when the previous term's stamp was never cleared", async () => {
    // Term 2 runs Aug 2026 to Aug 2027; the stamp is from term 1's window.
    const stale = candidate({
      contract_term_nudge_sent_at: "2026-08-05T18:00:00+00:00",
      stripe_current_period_start: PERIOD_END,
      stripe_current_period_end: "2027-08-12T18:00:00.000Z"
    });
    const { db, updateEq } = makeDb({ select: { data: [stale], error: null } });
    const sendEmail = vi.fn(async () => "msg_1") as unknown as typeof sendOwnerEmail;
    const result = await sweepContractTermNudges({
      client: db,
      sendEmail,
      getBusinessRow: vi.fn(async () => ownerBiz) as unknown as typeof getBusiness,
      resolveLocale: vi.fn(async () => "en") as unknown as typeof resolveOwnerUiLocaleForEmail,
      now: () => new Date("2027-08-05T18:00:00.000Z"),
      resendApiKey: "re_test"
    });
    expect(result).toMatchObject({ scanned: 1, sent: 1, skipped: 0 });
    expect(updateEq).toHaveBeenCalledWith("contract_term_nudge_sent_at", "2026-08-05T18:00:00+00:00");
  });

  it("does not send again when the stamp is from this term", async () => {
    const current = candidate({ contract_term_nudge_sent_at: "2026-08-04T18:00:00.000Z" });
    const { db } = makeDb({ select: { data: [current], error: null } });
    const sendEmail = vi.fn(async () => "msg_1") as unknown as typeof sendOwnerEmail;
    const result = await sweepContractTermNudges({
      client: db,
      sendEmail,
      getBusinessRow: vi.fn(async () => ownerBiz) as unknown as typeof getBusiness,
      resolveLocale: vi.fn(async () => "en") as unknown as typeof resolveOwnerUiLocaleForEmail,
      now: () => NOW,
      resendApiKey: "re_test"
    });
    expect(result).toMatchObject({ scanned: 1, sent: 0, skipped: 1 });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("sends once for an eligible candidate", async () => {
    const { db } = makeDb({ select: { data: [candidate()], error: null } });
    const sendEmail = vi.fn(async () => "msg_1") as unknown as typeof sendOwnerEmail;
    const getBusinessRow = vi.fn(async () => ownerBiz) as unknown as typeof getBusiness;
    const resolveLocale = vi.fn(async () => "en") as unknown as typeof resolveOwnerUiLocaleForEmail;

    const result = await sweepContractTermNudges({
      client: db,
      sendEmail,
      getBusinessRow,
      resolveLocale,
      now: () => NOW,
      siteUrl: "https://www.newcoworker.com",
      resendApiKey: "re_test"
    });

    expect(result).toMatchObject({ scanned: 1, sent: 1, skipped: 0, errors: [] });
    expect(sendEmail).toHaveBeenCalledWith(
      "re_test",
      "owner@example.com",
      "A note about your New Coworker contract",
      expect.objectContaining({ text: expect.stringContaining("12-month") })
    );
  });

  it("quotes a once promo on the prepaid term and list price on the next term", async () => {
    const { db } = makeDb({
      select: { data: [candidate()], error: null },
      promos: {
        data: [
          {
            business_id: BIZ,
            tier: "standard",
            billing_period: "annual",
            created_at: PERIOD_START,
            promotion: {
              percent_off: 20,
              amount_off_cents: null,
              duration: "once",
              duration_in_months: null
            }
          }
        ],
        error: null
      }
    });
    const sendEmail = vi.fn(
      async (_key: string, _to: string, _subject: string, _body: { text: string }) => "msg_1"
    );
    const getBusinessRow = vi.fn(async () => ownerBiz) as unknown as typeof getBusiness;
    const resolveLocale = vi.fn(async () => "en") as unknown as typeof resolveOwnerUiLocaleForEmail;

    const result = await sweepContractTermNudges({
      client: db,
      sendEmail: sendEmail as unknown as typeof sendOwnerEmail,
      getBusinessRow,
      resolveLocale,
      now: () => NOW,
      siteUrl: "[REDACTED]",
      resendApiKey: "re_test"
    });

    expect(result.sent).toBe(1);
    const text = sendEmail.mock.calls[0]![3].text;
    expect(text).toContain("$87.20/mo");
    expect(text).toContain("$209/mo");
    expect(text).toContain("lock in another 12-month at $109/mo ($1,308 billed upfront)");
  });

  it("skips when RESEND_API_KEY is missing", async () => {
    const { db } = makeDb({ select: { data: [candidate()], error: null } });
    const result = await sweepContractTermNudges({
      client: db,
      now: () => NOW,
      resendApiKey: null
    });
    expect(result.skipped).toBe(1);
    expect(result.sent).toBe(0);
  });

  it("retires a loaded row that can never send", async () => {
    // The scan does not filter tier, so an enterprise term row still loads.
    // It can never be nudged, so stamp it out of the partial index.
    const row = candidate({ tier: "enterprise" });
    const { db, updateEq } = makeDb({ select: { data: [row], error: null } });
    const sendEmail = vi.fn() as unknown as typeof sendOwnerEmail;
    const result = await sweepContractTermNudges({
      client: db,
      sendEmail,
      now: () => NOW,
      resendApiKey: "re_test"
    });
    expect(result.sent).toBe(0);
    expect(result.skipped).toBe(1);
    expect(updateEq).toHaveBeenCalledWith("id", SUB);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("skips an auto-renew-on row whose Stripe subscription is still live", async () => {
    const row = candidate({ contract_auto_renew: true });
    const { db } = makeDb({ select: { data: [row], error: null } });
    const sendEmail = vi.fn() as unknown as typeof sendOwnerEmail;
    const result = await sweepContractTermNudges({
      client: db,
      sendEmail,
      autoRenewIsLive: async () => true,
      now: () => NOW,
      resendApiKey: "re_test"
    });
    expect(result.sent).toBe(0);
    expect(result.skipped).toBe(1);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("still nudges an auto-renew-on row whose Stripe subscription is canceled", async () => {
    // Amy Laidlaw Real Estate: a failed-but-charged Hostinger order left the
    // biennial contract running on a CANCELED Stripe subscription, with
    // contract_auto_renew stuck true. Nothing can renew, so the owner must
    // still get the one warning before the term lapses.
    const row = candidate({ contract_auto_renew: true });
    const { db } = makeDb({ select: { data: [row], error: null } });
    const sendEmail = vi.fn(async () => "msg_1") as unknown as typeof sendOwnerEmail;
    const getBusinessRow = vi.fn(async () =>
      ({ id: BIZ, owner_email: "owner@example.com" }) as unknown as BusinessRow
    );
    const result = await sweepContractTermNudges({
      client: db,
      sendEmail,
      getBusinessRow,
      autoRenewIsLive: async () => false,
      resolveLocale: (async () => "en") as unknown as typeof resolveOwnerUiLocaleForEmail,
      now: () => NOW,
      resendApiKey: "re_test"
    });
    expect(result.sent).toBe(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it("leaves the row unstamped when the Stripe liveness probe throws", async () => {
    // A Stripe outage must not burn the single nudge: record the error and
    // let the next daily pass retry.
    const row = candidate({ contract_auto_renew: true });
    const { db, updateEq } = makeDb({ select: { data: [row], error: null } });
    const sendEmail = vi.fn() as unknown as typeof sendOwnerEmail;
    const result = await sweepContractTermNudges({
      client: db,
      sendEmail,
      autoRenewIsLive: async () => {
        throw new Error("stripe down");
      },
      now: () => NOW,
      resendApiKey: "re_test"
    });
    expect(result.sent).toBe(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.message).toBe("stripe down");
    // Nothing was stamped: the claim update never ran.
    expect(updateEq).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("skips when owner email is missing or claim loses the race", async () => {
    const { db } = makeDb({
      select: { data: [candidate()], error: null },
      update: { data: null, error: null }
    });
    const sendEmail = vi.fn() as unknown as typeof sendOwnerEmail;
    const getBusinessRow = vi.fn(async () =>
      ({ id: BIZ, owner_email: null }) as unknown as BusinessRow
    );
    const result = await sweepContractTermNudges({
      client: db,
      sendEmail,
      getBusinessRow,
      now: () => NOW,
      resendApiKey: "re_test"
    });
    expect(result.sent).toBe(0);
    expect(result.skipped).toBe(1);
    expect(sendEmail).not.toHaveBeenCalled();

    const { db: db2 } = makeDb({
      select: { data: [candidate()], error: null },
      update: { data: null, error: null }
    });
    const getBusinessRow2 = vi.fn(async () => ownerBiz) as unknown as typeof getBusiness;
    const result2 = await sweepContractTermNudges({
      client: db2,
      sendEmail,
      getBusinessRow: getBusinessRow2,
      resolveLocale: vi.fn(async () => "en") as unknown as typeof resolveOwnerUiLocaleForEmail,
      now: () => NOW,
      resendApiKey: "re_test"
    });
    expect(result2.skipped).toBe(1);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("counts a send even when Resend returns no message id, and records row errors", async () => {
    const { db } = makeDb({ select: { data: [candidate()], error: null } });
    const sendEmail = vi.fn(async () => null) as unknown as typeof sendOwnerEmail;
    const getBusinessRow = vi.fn(async () => ownerBiz) as unknown as typeof getBusiness;
    const resolveLocale = vi.fn(async () => "en") as unknown as typeof resolveOwnerUiLocaleForEmail;
    const result = await sweepContractTermNudges({
      client: db,
      sendEmail,
      getBusinessRow,
      resolveLocale,
      now: () => NOW,
      resendApiKey: "re_test",
      siteUrl: "https://www.newcoworker.com/"
    });
    expect(result.sent).toBe(1);

    const { db: dbFail } = makeDb({ select: { data: [candidate()], error: null } });
    const boom = vi.fn(async () => {
      throw "boom";
    }) as unknown as typeof getBusiness;
    const resultFail = await sweepContractTermNudges({
      client: dbFail,
      sendEmail,
      getBusinessRow: boom,
      resolveLocale,
      now: () => NOW,
      resendApiKey: "re_test"
    });
    expect(resultFail.errors).toEqual([{ subscriptionId: SUB, message: "boom" }]);
  });

  it("throws when the candidate scan fails", async () => {
    const { db } = makeDb({ select: { data: null, error: { message: "scan fail" } } });
    await expect(
      sweepContractTermNudges({
        client: db,
        now: () => NOW,
        resendApiKey: "re_test"
      })
    ).rejects.toThrow(/loadContractTermNudgeCandidates/);
  });

  it("treats a null select payload as an empty candidate list", async () => {
    const { db } = makeDb({ select: { data: null, error: null } });
    const result = await sweepContractTermNudges({
      client: db,
      now: () => NOW,
      resendApiKey: "re_test"
    });
    expect(result).toMatchObject({ scanned: 0, sent: 0, skipped: 0 });
  });

  it("uses Date.now when the now dep is omitted", async () => {
    const { db } = makeDb({ select: { data: [], error: null } });
    const result = await sweepContractTermNudges({
      client: db,
      resendApiKey: "re_test",
      sendEmail: vi.fn() as unknown as typeof sendOwnerEmail,
      resolveLocale: vi.fn(async () => "en") as unknown as typeof resolveOwnerUiLocaleForEmail,
      getBusinessRow: vi.fn(async () => ownerBiz) as unknown as typeof getBusiness
    });
    expect(result.scanned).toBe(0);
  });

  it("throws when claim update fails", async () => {
    const { db } = makeDb({ update: { data: null, error: { message: "claim fail" } } });
    await expect(claimContractTermNudge(db, SUB, NOW)).rejects.toThrow(/claimContractTermNudge/);
  });

  it("skips cancel-at-period-end without retiring, and uses env/now defaults", async () => {
    const row = candidate({ cancel_at_period_end: true });
    const { db } = makeDb({ select: { data: [row], error: null } });
    const sendEmail = vi.fn() as unknown as typeof sendOwnerEmail;
    const result = await sweepContractTermNudges({
      client: db,
      sendEmail,
      now: () => NOW,
      resendApiKey: "re_test"
    });
    expect(result.skipped).toBe(1);
    expect(sendEmail).not.toHaveBeenCalled();

    const prevApp = process.env.NEXT_PUBLIC_APP_URL;
    const prevKey = process.env.RESEND_API_KEY;
    delete process.env.NEXT_PUBLIC_APP_URL;
    delete process.env.RESEND_API_KEY;
    try {
      const { db: db2 } = makeDb({ select: { data: [candidate()], error: null } });
      const skipped = await sweepContractTermNudges({
        client: db2,
        sendEmail,
        resolveLocale: vi.fn(async () => "en") as unknown as typeof resolveOwnerUiLocaleForEmail,
        getBusinessRow: vi.fn(async () => ownerBiz) as unknown as typeof getBusiness,
        now: () => NOW
      });
      expect(skipped.skipped).toBe(1);
      expect(skipped.sent).toBe(0);
    } finally {
      if (prevApp === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
      else process.env.NEXT_PUBLIC_APP_URL = prevApp;
      if (prevKey === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = prevKey;
    }
  });

  it("records Error.message when a row throws an Error", async () => {
    const { db } = makeDb({ select: { data: [candidate()], error: null } });
    const boom = vi.fn(async () => {
      throw new Error("row boom");
    }) as unknown as typeof getBusiness;
    const result = await sweepContractTermNudges({
      client: db,
      sendEmail: vi.fn() as unknown as typeof sendOwnerEmail,
      getBusinessRow: boom,
      now: () => NOW,
      resendApiKey: "re_test"
    });
    expect(result.errors).toEqual([{ subscriptionId: SUB, message: "row boom" }]);
  });
});

describe("default Stripe liveness probe (no autoRenewIsLive injected)", () => {
  // Exercises the REAL default wiring rather than a stand-in, so the branch
  // that decides whether a contract can renew is covered by the code path
  // production actually runs.
  beforeEach(() => {
    vi.mocked(getStripe).mockReset();
  });

  function sweepWithRealProbe(row: ContractTermNudgeCandidate, db: unknown) {
    return sweepContractTermNudges({
      client: db as never,
      sendEmail: vi.fn(async () => "msg_1") as unknown as typeof sendOwnerEmail,
      getBusinessRow: vi.fn(async () => ownerBiz) as unknown as typeof getBusiness,
      resolveLocale: (async () => "en") as unknown as typeof resolveOwnerUiLocaleForEmail,
      now: () => NOW,
      resendApiKey: "re_test"
    });
  }

  it("treats a row with no subscription id as unable to renew, without calling Stripe", async () => {
    const row = candidate({ contract_auto_renew: true, stripe_subscription_id: null });
    const { db } = makeDb({ select: { data: [row], error: null } });
    const result = await sweepWithRealProbe(row, db);
    expect(result.sent).toBe(1);
    expect(getStripe).not.toHaveBeenCalled();
  });

  it("suppresses the nudge when Stripe reports the subscription live", async () => {
    vi.mocked(getStripe).mockReturnValue({
      subscriptions: { retrieve: vi.fn(async () => ({ status: "active" })) }
    } as unknown as ReturnType<typeof getStripe>);
    const row = candidate({ contract_auto_renew: true });
    const { db } = makeDb({ select: { data: [row], error: null } });
    const result = await sweepWithRealProbe(row, db);
    expect(result.sent).toBe(0);
    expect(result.skipped).toBe(1);
  });

  it("still nudges when Stripe reports the subscription canceled", async () => {
    vi.mocked(getStripe).mockReturnValue({
      subscriptions: { retrieve: vi.fn(async () => ({ status: "canceled" })) }
    } as unknown as ReturnType<typeof getStripe>);
    const row = candidate({ contract_auto_renew: true });
    const { db } = makeDb({ select: { data: [row], error: null } });
    const result = await sweepWithRealProbe(row, db);
    expect(result.sent).toBe(1);
  });

  it("still nudges when Stripe no longer has the subscription", async () => {
    vi.mocked(getStripe).mockReturnValue({
      subscriptions: {
        retrieve: vi.fn(async () => {
          throw new Error("No such subscription: sub_gone");
        })
      }
    } as unknown as ReturnType<typeof getStripe>);
    const row = candidate({ contract_auto_renew: true });
    const { db } = makeDb({ select: { data: [row], error: null } });
    const result = await sweepWithRealProbe(row, db);
    expect(result.sent).toBe(1);
  });

  it("records a transport error and leaves the row unstamped", async () => {
    vi.mocked(getStripe).mockReturnValue({
      subscriptions: {
        retrieve: vi.fn(async () => {
          throw new Error("connection reset");
        })
      }
    } as unknown as ReturnType<typeof getStripe>);
    const row = candidate({ contract_auto_renew: true });
    const { db, updateEq } = makeDb({ select: { data: [row], error: null } });
    const result = await sweepWithRealProbe(row, db);
    expect(result.sent).toBe(0);
    expect(result.errors[0]?.message).toBe("connection reset");
    expect(updateEq).not.toHaveBeenCalled();
  });

  it("records a non-Error rejection too", async () => {
    vi.mocked(getStripe).mockReturnValue({
      subscriptions: {
        retrieve: vi.fn(async () => {
          throw "boom";
        })
      }
    } as unknown as ReturnType<typeof getStripe>);
    const row = candidate({ contract_auto_renew: true });
    const { db } = makeDb({ select: { data: [row], error: null } });
    const result = await sweepWithRealProbe(row, db);
    expect(result.errors[0]?.message).toBe("boom");
  });
});
