/**
 * Prospecting suppression (src/lib/outreach/suppress.ts): an opt-out must land
 * on BOTH axes, because outreach and campaigns read different tables. Stamping
 * only the ledger would let a later campaign email someone who already asked
 * to be left alone.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const defaultClientSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => defaultClientSpy())
}));

const getProspectSpy = vi.fn();
const patchProspectSpy = vi.fn(async () => true);
vi.mock("@/lib/outreach/db", () => ({
  getProspect: (...args: unknown[]) => getProspectSpy(...(args as [])),
  patchProspect: (...args: unknown[]) => patchProspectSpy(...(args as []))
}));

import { suppressContactByEmail, suppressProspect } from "@/lib/outreach/suppress";

const BIZ = "11111111-1111-4111-8111-111111111111";
const PROSPECT = "22222222-2222-4222-8222-222222222222";

type Chain = Record<string, ReturnType<typeof vi.fn>> & PromiseLike<unknown>;

function chain(terminal?: unknown): Chain {
  const c: Record<string, unknown> = {};
  for (const m of ["update", "select", "eq", "ilike", "is"]) c[m] = vi.fn(() => c);
  c.then = (resolve: (v: unknown) => unknown) => Promise.resolve(terminal).then(resolve);
  return c as Chain;
}

function makeDb(c: unknown) {
  return { from: vi.fn(() => c) } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  patchProspectSpy.mockResolvedValue(true);
});

describe("suppressProspect", () => {
  it("retires the ledger row AND stamps the contact holding that address", async () => {
    getProspectSpy.mockResolvedValue({ id: PROSPECT, email: "Owner@Acme.com" });
    const c = chain({ error: null });
    await suppressProspect(BIZ, PROSPECT, makeDb(c));

    expect(patchProspectSpy).toHaveBeenCalledWith(
      BIZ,
      PROSPECT,
      {
        status: "unsubscribed",
        status_detail: "unsubscribed via link",
        replied_at: expect.any(String)
      },
      expect.anything()
    );
    // The contact stamp is the campaign axis: normalized address, idempotent.
    // Equality rather than ILIKE, or an underscore in the local part would act
    // as a wildcard and could suppress somebody else.
    expect(c.eq).toHaveBeenCalledWith("email", "owner@acme.com");
    expect(c.ilike).not.toHaveBeenCalled();
    expect(c.is).toHaveBeenCalledWith("marketing_unsubscribed_at", null);
  });

  it("records the reason when the opt-out arrived as a reply instead of a click", async () => {
    getProspectSpy.mockResolvedValue({ id: PROSPECT, email: null });
    await suppressProspect(BIZ, PROSPECT, makeDb(chain({ error: null })), "asked to stop by reply");
    expect(patchProspectSpy).toHaveBeenCalledWith(
      BIZ,
      PROSPECT,
      {
        status: "unsubscribed",
        status_detail: "asked to stop by reply",
        replied_at: expect.any(String)
      },
      expect.anything()
    );
  });

  it("keeps an existing reply time when the unsubscribe link arrives later", async () => {
    getProspectSpy.mockResolvedValue({
      id: PROSPECT,
      email: null,
      replied_at: "2026-08-01T00:00:00.000Z"
    });
    await suppressProspect(BIZ, PROSPECT, makeDb(chain({ error: null })));
    expect(patchProspectSpy).toHaveBeenCalledWith(
      BIZ,
      PROSPECT,
      {
        status: "unsubscribed",
        status_detail: "unsubscribed via link",
        replied_at: "2026-08-01T00:00:00.000Z"
      },
      expect.anything()
    );
  });

  it("does nothing, and says nothing, for a prospect that is not there", async () => {
    getProspectSpy.mockResolvedValue(null);
    const db = makeDb(chain({ error: null }));
    await expect(suppressProspect(BIZ, PROSPECT, db)).resolves.toBeUndefined();
    expect(patchProspectSpy).not.toHaveBeenCalled();
  });

  it("works through the default client", async () => {
    getProspectSpy.mockResolvedValue({ id: PROSPECT, email: null });
    defaultClientSpy.mockReturnValue(makeDb(chain({ error: null })));
    await suppressProspect(BIZ, PROSPECT);
    expect(patchProspectSpy).toHaveBeenCalled();
  });
});

describe("suppressContactByEmail", () => {
  it("never throws when the stamp fails: the ledger row is already retired", async () => {
    await expect(
      suppressContactByEmail(BIZ, "a@b.com", makeDb(chain({ error: { message: "down" } })))
    ).resolves.toBeUndefined();
  });

  it("works through the default client", async () => {
    defaultClientSpy.mockReturnValue(makeDb(chain({ error: null })));
    await expect(suppressContactByEmail(BIZ, "a@b.com")).resolves.toBeUndefined();
  });

  it("tags the contact Unsubscribed and keeps the tags they already have", async () => {
    const updates: unknown[] = [];
    const db = contactsDb([{ id: "c1", tags: ["VIP", 3] }], updates);
    await suppressContactByEmail(BIZ, "Owner@Acme.com", db);
    expect(updates).toContainEqual({ tags: ["VIP", "Unsubscribed"] });
    expect(updates).toContainEqual({ marketing_unsubscribed_at: expect.any(String) });
  });

  it("does not write the tag again when the contact already has it", async () => {
    const updates: unknown[] = [];
    const db = contactsDb([{ id: "c1", tags: ["unsubscribed"] }], updates);
    await suppressContactByEmail(BIZ, "a@b.com", db);
    expect(updates.some((patch) => typeof patch === "object" && patch && "tags" in patch)).toBe(
      false
    );
  });

  it("skips a row with no id and treats a missing tag list as empty", async () => {
    const updates: unknown[] = [];
    const db = contactsDb([{ tags: "nope" }, { id: "c2", tags: null }], updates);
    await suppressContactByEmail(BIZ, "a@b.com", db);
    expect(updates).toContainEqual({ tags: ["Unsubscribed"] });
  });

  it("does not throw when the tag read or the tag write fails", async () => {
    await expect(
      suppressContactByEmail(BIZ, "a@b.com", contactsDb([], [], { readError: "down" }))
    ).resolves.toBeUndefined();
    await expect(
      suppressContactByEmail(BIZ, "a@b.com", contactsDb([{ id: "c1", tags: [] }], [], { writeError: "down" }))
    ).resolves.toBeUndefined();
    await expect(
      suppressContactByEmail(
        BIZ,
        "a@b.com",
        { from: () => { throw new Error("gone"); } } as never
      )
    ).resolves.toBeUndefined();
    await expect(
      suppressContactByEmail(BIZ, "a@b.com", { from: () => { throw "gone"; } } as never)
    ).resolves.toBeUndefined();
    const throwingAfterStamp = (boom: unknown) => {
      let calls = 0;
      return {
        from: () => {
          calls += 1;
          if (calls > 1) throw boom;
          return {
            update: () => ({
              eq: () => ({ eq: () => ({ is: () => Promise.resolve({ error: null }) }) })
            })
          };
        }
      } as never;
    };
    await expect(
      suppressContactByEmail(BIZ, "a@b.com", throwingAfterStamp(new Error("tag down")))
    ).resolves.toBeUndefined();
    await expect(
      suppressContactByEmail(BIZ, "a@b.com", throwingAfterStamp("tag down"))
    ).resolves.toBeUndefined();
  });
});

function contactsDb(
  rows: Array<{ id?: string; tags?: unknown }>,
  updates: unknown[],
  faults: { readError?: string; writeError?: string } = {}
) {
  return {
    from: () => ({
      update(patch: unknown) {
        updates.push(patch);
        const end = {
          is: () => Promise.resolve({ error: null }),
          then: (resolve: (value: unknown) => unknown) =>
            Promise.resolve({ error: faults.writeError ? { message: faults.writeError } : null }).then(
              resolve
            )
        };
        return { eq: () => ({ eq: () => end }) };
      },
      select() {
        return {
          eq: () => ({
            eq: () =>
              Promise.resolve({
                data: faults.readError ? null : rows,
                error: faults.readError ? { message: faults.readError } : null
              })
          })
        };
      }
    })
  } as never;
}
