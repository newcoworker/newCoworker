import { describe, expect, it, vi } from "vitest";
import {
  ownerFallbackAckClaim,
  persistOwnerFallbackDigitAck,
  proseClaimBlockedBySettledFallback
} from "../supabase/functions/_shared/ai_flows/owner_fallback_ack";
import { classifyStaleOfferReply } from "../supabase/functions/_shared/ai_flows/stale_offer";

const OWNER = "+16025550122";
const DAVE = "+16025550101";
const AT = Date.parse("2026-10-20T20:51:55Z");

describe("owner fallback ack and a prose claim", () => {
  it("an owner's 1 after fallback does not claim when a prose claim already stamped the run", () => {
    const outcome = classifyStaleOfferReply({
      candidates: [
        {
          id: "run-1",
          status: "done",
          awaiting_agent_e164: null,
          updated_at: new Date(AT).toISOString(),
          context: {
            routing: {
              tried: [OWNER],
              owner_fallback_at_ms: AT - 1000,
              claimed_by: DAVE,
              claimed_name: "Dave Lane"
            }
          }
        }
      ],
      from: OWNER,
      digit: "1",
      nowMs: AT,
      windowMs: 24 * 60 * 60 * 1000
    });
    expect(outcome).toEqual({
      runId: "run-1",
      kind: "claimed_by_other",
      claimedName: "Dave Lane"
    });
    expect(
      proseClaimBlockedBySettledFallback(
        { owner_fallback_at_ms: AT, claimed_by: DAVE },
        OWNER
      )
    ).toBe(true);
    expect(
      proseClaimBlockedBySettledFallback(
        { owner_fallback_at_ms: AT, claimed_by: OWNER },
        OWNER
      )
    ).toBe(false);
    expect(proseClaimBlockedBySettledFallback(null, OWNER)).toBe(false);
    expect(proseClaimBlockedBySettledFallback({ claimed_by: DAVE }, OWNER)).toBe(false);
    expect(
      proseClaimBlockedBySettledFallback({ owner_fallback_at_ms: AT, claimed_by: "  " }, OWNER)
    ).toBe(false);
  });

  it("stamps the owner only when fallback fired and nobody has claimed", () => {
    expect(ownerFallbackAckClaim({ owner_fallback_at_ms: AT }, OWNER, AT, [OWNER])).toEqual({
      owner_fallback_at_ms: AT,
      claimed_by: OWNER,
      claimed_at_ms: AT
    });
    expect(
      ownerFallbackAckClaim(
        { owner_fallback_at_ms: AT, owner_fallback_e164: OWNER } as Parameters<
          typeof ownerFallbackAckClaim
        >[0],
        OWNER,
        AT
      )
    ).toEqual({
      owner_fallback_at_ms: AT,
      owner_fallback_e164: OWNER,
      claimed_by: OWNER,
      claimed_at_ms: AT
    });
    expect(
      ownerFallbackAckClaim(
        { owner_fallback_at_ms: AT, owner_fallback_e164: DAVE } as Parameters<
          typeof ownerFallbackAckClaim
        >[0],
        OWNER,
        AT
      )
    ).toBeNull();
    expect(ownerFallbackAckClaim({ owner_fallback_at_ms: AT }, DAVE, AT, [OWNER])).toBeNull();
    expect(ownerFallbackAckClaim({ owner_fallback_at_ms: AT, claimed_by: DAVE }, OWNER, AT, [OWNER])).toBe(
      null
    );
    expect(ownerFallbackAckClaim({}, OWNER, AT, [OWNER])).toBeNull();
    expect(ownerFallbackAckClaim({ owner_fallback_at_ms: AT }, "  ", AT, [OWNER])).toBeNull();
    expect(
      ownerFallbackAckClaim(
        { owner_fallback_at_ms: AT, owner_fallback_e164: 4 } as unknown as Parameters<
          typeof ownerFallbackAckClaim
        >[0],
        OWNER,
        AT
      )
    ).toBeNull();
  });

  it("persists the stamp with a revision compare-and-swap and swallows a bad read", async () => {
    const queries: string[] = [];
    const supabase = {
      from: (table: string) => {
        queries.push(table);
        const chain: Record<string, unknown> = {};
        const result =
          queries.length === 1
            ? {
                data: {
                  id: "run-1",
                  revision: 3,
                  context: { routing: { owner_fallback_at_ms: AT }, vars: { lead_phone: "+14805550111" } }
                },
                error: null
              }
            : { data: [{ id: "run-1" }], error: null };
        for (const method of ["select", "eq", "update", "maybeSingle"]) {
          chain[method] = vi.fn(() => chain);
        }
        (chain as { then: unknown }).then = (resolve: (value: unknown) => unknown) =>
          Promise.resolve(result).then(resolve);
        return chain;
      }
    };
    expect(
      await persistOwnerFallbackDigitAck(supabase, {
        businessId: "biz",
        runId: "run-1",
        senderE164: OWNER,
        ownerE164s: [OWNER],
        nowMs: AT
      })
    ).toBe(true);

    const already = {
      from: () => {
        const chain: Record<string, unknown> = {};
        for (const method of ["select", "eq", "maybeSingle"]) chain[method] = () => chain;
        (chain as { then: unknown }).then = (resolve: (value: unknown) => unknown) =>
          Promise.resolve({
            data: { id: "run-1", revision: 3, context: { routing: { owner_fallback_at_ms: AT, claimed_by: DAVE } } },
            error: null
          }).then(resolve);
        return chain;
      }
    };
    expect(
      await persistOwnerFallbackDigitAck(already, {
        businessId: "biz",
        runId: "run-1",
        senderE164: OWNER
      })
    ).toBe(false);

    const broken = { from: () => { throw new Error("down"); } };
    expect(
      await persistOwnerFallbackDigitAck(broken, {
        businessId: "biz",
        runId: "run-1",
        senderE164: OWNER
      })
    ).toBe(false);

    const readError = {
      from: () => {
        const chain: Record<string, unknown> = {};
        for (const method of ["select", "eq", "maybeSingle"]) chain[method] = () => chain;
        (chain as { then: unknown }).then = (resolve: (value: unknown) => unknown) =>
          Promise.resolve({ data: null, error: { message: "nope" } }).then(resolve);
        return chain;
      }
    };
    expect(
      await persistOwnerFallbackDigitAck(readError, {
        businessId: "biz",
        runId: "run-1",
        senderE164: OWNER
      })
    ).toBe(false);

    const noRouting = {
      from: () => {
        const chain: Record<string, unknown> = {};
        for (const method of ["select", "eq", "maybeSingle"]) chain[method] = () => chain;
        (chain as { then: unknown }).then = (resolve: (value: unknown) => unknown) =>
          Promise.resolve({ data: { id: "run-1", revision: 1, context: { vars: {} } }, error: null }).then(
            resolve
          );
        return chain;
      }
    };
    expect(
      await persistOwnerFallbackDigitAck(noRouting, {
        businessId: "biz",
        runId: "run-1",
        senderE164: OWNER
      })
    ).toBe(false);

    let writes = 0;
    const writeError = {
      from: () => {
        writes += 1;
        const chain: Record<string, unknown> = {};
        for (const method of ["select", "eq", "update", "maybeSingle"]) chain[method] = () => chain;
        const result =
          writes === 1
            ? { data: { id: "run-1", revision: 2, context: { routing: { owner_fallback_at_ms: AT } } }, error: null }
            : { data: null, error: { message: "conflict" } };
        (chain as { then: unknown }).then = (resolve: (value: unknown) => unknown) =>
          Promise.resolve(result).then(resolve);
        return chain;
      }
    };
    expect(
      await persistOwnerFallbackDigitAck(writeError, {
        businessId: "biz",
        runId: "run-1",
        senderE164: OWNER,
        ownerE164s: [OWNER],
        nowMs: AT
      })
    ).toBe(false);

    const lost = {
      from: () => {
        const chain: Record<string, unknown> = {};
        for (const method of ["select", "eq", "update", "maybeSingle"]) chain[method] = () => chain;
        (chain as { then: unknown }).then = (resolve: (value: unknown) => unknown) =>
          Promise.resolve({
            data: { id: "run-1", revision: 2, context: null },
            error: null
          }).then(resolve);
        return chain;
      }
    };
    expect(
      await persistOwnerFallbackDigitAck(lost, {
        businessId: "biz",
        runId: "run-1",
        senderE164: OWNER
      })
    ).toBe(false);

    let emptyWrites = 0;
    const emptyWrite = {
      from: () => {
        emptyWrites += 1;
        const chain: Record<string, unknown> = {};
        for (const method of ["select", "eq", "update", "maybeSingle"]) chain[method] = () => chain;
        const result =
          emptyWrites === 1
            ? {
                data: { id: "run-1", revision: 2, context: { routing: { owner_fallback_at_ms: AT } } },
                error: null
              }
            : { data: null, error: null };
        (chain as { then: unknown }).then = (resolve: (value: unknown) => unknown) =>
          Promise.resolve(result).then(resolve);
        return chain;
      }
    };
    expect(
      await persistOwnerFallbackDigitAck(emptyWrite, {
        businessId: "biz",
        runId: "run-1",
        senderE164: OWNER,
        ownerE164s: [OWNER],
        nowMs: AT
      })
    ).toBe(false);
  });
});
