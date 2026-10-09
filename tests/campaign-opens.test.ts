/**
 * Campaign open pixel: short code on the recipient, 1x1 image in the HTML,
 * and the /o/<code> beacon (first human GET stamps opened_at and tags).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));
vi.mock("@/lib/contacts/edit-events", () => ({
  fireTagChangeEvents: vi.fn()
}));

import { fireTagChangeEvents } from "@/lib/contacts/edit-events";
import {
  appendCampaignOpenPixel,
  assignCampaignOpenCode,
  CAMPAIGN_OPEN_GIF,
  campaignOpenPixelUrl,
  recordCampaignOpenBeacon
} from "@/lib/campaigns/opens";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CAMPAIGN = "22222222-2222-4222-8222-222222222222";
const TAG = "campaign:22222222:opened";

const fireTags = vi.mocked(fireTagChangeEvents);

beforeEach(() => {
  vi.clearAllMocks();
  fireTags.mockResolvedValue(undefined);
});

describe("open pixel markup", () => {
  it("builds a pixel URL and inserts the image before the body close", () => {
    expect(campaignOpenPixelUrl("https://app.test/", "abcdefgh")).toBe("https://app.test/o/abcdefgh");
    expect(CAMPAIGN_OPEN_GIF.subarray(0, 3).toString("ascii")).toBe("GIF");
    const html = appendCampaignOpenPixel("<html><body>Hi</body></html>", "https://app.test/o/abcdefgh");
    expect(html).toContain('<img src="https://app.test/o/abcdefgh"');
    expect(html.indexOf("<img")).toBeLessThan(html.indexOf("</body>"));
    expect(appendCampaignOpenPixel("<p>Hi</p>", 'https://app.test/o/a"b')).toBe(
      '<p>Hi</p><img src="https://app.test/o/a&quot;b" width="1" height="1" alt="" style="display:block;border:0;outline:none;height:1px;width:1px;">'
    );
    expect(appendCampaignOpenPixel("<p>Hi</p>", null)).toBe("<p>Hi</p>");
  });
});

type WriteStep = {
  data?: unknown;
  error?: { message: string; code?: string } | null;
  throwValue?: unknown;
};

function assignDb(steps: WriteStep[], existing?: WriteStep) {
  let n = 0;
  const db = {
    from: () => {
      const chain: Record<string, unknown> = {};
      const self = () => chain;
      for (const method of ["update", "eq", "is", "select"]) chain[method] = vi.fn(self);
      chain.maybeSingle = async () => {
        if (existing?.throwValue) throw existing.throwValue;
        return { data: existing?.data ?? null, error: existing?.error ?? null };
      };
      (chain as { then: unknown }).then = (
        resolve: (value: unknown) => unknown,
        reject?: (reason: unknown) => unknown
      ) => {
        const step = steps[Math.min(n, Math.max(steps.length - 1, 0))];
        n += 1;
        if (!step) {
          resolve({ data: null, error: null });
          return;
        }
        if (step.throwValue) {
          reject?.(step.throwValue);
          return;
        }
        resolve({ data: step.data ?? null, error: step.error ?? null });
      };
      return chain;
    }
  };
  return db as never;
}

describe("assignCampaignOpenCode", () => {
  it("stores a code, retries a collision, and reuses a code already on the row", async () => {
    const stored = await assignCampaignOpenCode(
      assignDb([{ data: [{ id: "r1" }], error: null }]),
      "r1"
    );
    expect(stored).toMatch(/^[a-z2-7]{8}$/);

    let n = 0;
    const randomBytes = () => {
      const bytes = new Uint8Array(8);
      bytes[0] = n;
      n += 1;
      return bytes;
    };
    const retried = await assignCampaignOpenCode(
      assignDb([
        { data: null, error: { message: "dup", code: "23505" } },
        { data: [{ id: "r1" }], error: null }
      ]),
      "r1",
      randomBytes
    );
    expect(retried).toBe("baaaaaaa");

    const reused = await assignCampaignOpenCode(
      assignDb([{ data: [], error: null }], { data: { open_code: "abcdefgh" }, error: null }),
      "r1"
    );
    expect(reused).toBe("abcdefgh");
  });

  it("returns null when the code cannot be stored", async () => {
    const denied = await assignCampaignOpenCode(
      assignDb([{ data: null, error: { message: "nope", code: "42501" } }]),
      "r1"
    );
    expect(denied).toBeNull();

    const missing = await assignCampaignOpenCode(
      assignDb([{ data: [], error: null }], { data: null, error: null }),
      "r1"
    );
    expect(missing).toBeNull();

    const junk = await assignCampaignOpenCode(
      assignDb([{ data: { id: "r1" }, error: null }], { data: { open_code: "NOPE" }, error: null }),
      "r1"
    );
    expect(junk).toBeNull();

    const blank = await assignCampaignOpenCode(
      assignDb([{ data: null, error: null }], { data: { open_code: null }, error: null }),
      "r1"
    );
    expect(blank).toBeNull();

    const readError = await assignCampaignOpenCode(
      assignDb([{ data: [], error: null }], { data: null, error: { message: "read" } }),
      "r1"
    );
    expect(readError).toBeNull();

    const readThrow = await assignCampaignOpenCode(
      assignDb([{ data: [], error: null }], { throwValue: new Error("read down") }),
      "r1"
    );
    expect(readThrow).toBeNull();

    const threw = await assignCampaignOpenCode(
      assignDb([{ throwValue: new Error("db down") }]),
      "r1"
    );
    expect(threw).toBeNull();

    const threwString = await assignCampaignOpenCode(
      assignDb([{ throwValue: "string down" }]),
      "r1"
    );
    expect(threwString).toBeNull();

    const collisions = await assignCampaignOpenCode(
      assignDb([{ data: null, error: { message: "dup", code: "23505" } }]),
      "r1"
    );
    expect(collisions).toBeNull();
  });
});

const RECIPIENT = {
  id: "r1",
  campaign_id: CAMPAIGN,
  contact_id: "contact-1",
  business_id: BIZ
};

const CONTACT = {
  customer_e164: "+14155550100",
  tags: ["VIP"],
  alias_e164s: ["+14155550999"],
  updated_at: "2026-10-09T18:00:00.000Z"
};

function openDb(opts: {
  lookup?: unknown;
  lookupError?: { message: string } | null;
  lookupThrow?: unknown;
  fromThrow?: unknown;
  stamp?: { data: unknown; error: { message: string } | null };
  clear?: { data: unknown; error: { message: string } | null };
  clearThrow?: unknown;
  contact?: unknown;
  contactError?: { message: string } | null;
  contactWrites?: WriteStep[];
}) {
  const recipientUpdates: unknown[] = [];
  let recipientAwait = 0;
  let contactWrite = 0;
  const db = {
    from: (table: string) => {
      if (opts.fromThrow) throw opts.fromThrow;
      const chain: Record<string, unknown> = {};
      const self = () => chain;
      for (const method of ["select", "eq", "is", "update"]) chain[method] = vi.fn(self);
      if (table === "email_campaign_recipients") {
        chain.update = vi.fn((payload: unknown) => {
          recipientUpdates.push(payload);
          return chain;
        });
        chain.maybeSingle = async () => {
          if (opts.lookupThrow) throw opts.lookupThrow;
          return {
            data: opts.lookup === undefined ? RECIPIENT : opts.lookup,
            error: opts.lookupError ?? null
          };
        };
        (chain as { then: unknown }).then = (
          resolve: (value: unknown) => unknown,
          reject?: (reason: unknown) => unknown
        ) => {
          recipientAwait += 1;
          if (recipientAwait > 1 && opts.clearThrow) {
            reject?.(opts.clearThrow);
            return;
          }
          const result =
            recipientAwait === 1
              ? (opts.stamp ?? { data: [{ id: "r1" }], error: null })
              : (opts.clear ?? { data: [{ id: "r1" }], error: null });
          resolve(result);
        };
      }
      if (table === "contacts") {
        chain.update = vi.fn(() => chain);
        chain.maybeSingle = async () => ({
          data: opts.contactError ? null : opts.contact === undefined ? CONTACT : opts.contact,
          error: opts.contactError ?? null
        });
        (chain as { then: unknown }).then = (
          resolve: (value: unknown) => unknown,
          reject?: (reason: unknown) => unknown
        ) => {
          const step = opts.contactWrites?.[Math.min(contactWrite, (opts.contactWrites?.length ?? 1) - 1)] ?? {
            data: [{ id: "contact-1" }],
            error: null
          };
          contactWrite += 1;
          if (step.throwValue) {
            reject?.(step.throwValue);
            return;
          }
          resolve({ data: step.data ?? null, error: step.error ?? null });
        };
      }
      return chain;
    }
  };
  return { db: db as never, recipientUpdates };
}

const HUMAN = { code: "abcdefgh", method: "GET", userAgent: "Mozilla/5.0" };

describe("recordCampaignOpenBeacon", () => {
  it("stamps the first human load and adds the opened tag", async () => {
    const { db, recipientUpdates } = openDb({});
    await recordCampaignOpenBeacon(db, HUMAN);
    expect(TAG.length).toBeLessThanOrEqual(40);
    expect(recipientUpdates[0]).toEqual({ opened_at: expect.any(String) });
    expect(fireTags).toHaveBeenCalledWith(BIZ, {
      canonicalE164: "+14155550100",
      aliasE164s: ["+14155550999"],
      previousTags: ["VIP"],
      nextTags: ["VIP", TAG]
    });
  });

  it("does not count a bad code, a miss, a bot, a HEAD, or a repeat", async () => {
    const bad = openDb({});
    await recordCampaignOpenBeacon(bad.db, { ...HUMAN, code: "nope" });
    expect(bad.recipientUpdates).toEqual([]);

    const missing = openDb({ lookup: null });
    await recordCampaignOpenBeacon(missing.db, HUMAN);
    expect(missing.recipientUpdates).toEqual([]);
    expect(fireTags).not.toHaveBeenCalled();

    const lookupError = openDb({ lookupError: { message: "down" } });
    await recordCampaignOpenBeacon(lookupError.db, HUMAN);
    expect(lookupError.recipientUpdates).toEqual([]);

    const head = openDb({});
    await recordCampaignOpenBeacon(head.db, { ...HUMAN, method: "HEAD" });
    expect(head.recipientUpdates).toEqual([]);

    const bot = openDb({});
    await recordCampaignOpenBeacon(bot.db, { ...HUMAN, userAgent: "WhatsApp/2.1" });
    expect(bot.recipientUpdates).toEqual([]);

    const noUa = openDb({});
    await recordCampaignOpenBeacon(noUa.db, { ...HUMAN, userAgent: null });
    expect(noUa.recipientUpdates).toEqual([]);

    const repeat = openDb({ stamp: { data: [], error: null } });
    await recordCampaignOpenBeacon(repeat.db, HUMAN);
    const nullStamp = openDb({ stamp: { data: null, error: null } });
    await recordCampaignOpenBeacon(nullStamp.db, HUMAN);
    expect(fireTags).not.toHaveBeenCalled();
  });

  it("still returns after a failed write, and clears the stamp so a later load can retry", async () => {
    const stampFail = openDb({ stamp: { data: null, error: { message: "stamp" } } });
    await expect(recordCampaignOpenBeacon(stampFail.db, HUMAN)).resolves.toBeUndefined();

    const contactFail = openDb({ contactError: { message: "contact" } });
    await recordCampaignOpenBeacon(contactFail.db, HUMAN);
    expect(contactFail.recipientUpdates[1]).toEqual({ opened_at: null });

    const clearError = openDb({
      contactWrites: [{ throwValue: "string down" }],
      clear: { data: null, error: { message: "clear" } }
    });
    await recordCampaignOpenBeacon(clearError.db, HUMAN);

    const clearEmpty = openDb({
      contactWrites: [{ throwValue: new Error("write down") }],
      clear: { data: [], error: null }
    });
    await recordCampaignOpenBeacon(clearEmpty.db, HUMAN);

    const clearMissing = openDb({
      contactWrites: [{ throwValue: new Error("write down") }],
      clear: { data: null, error: null }
    });
    await recordCampaignOpenBeacon(clearMissing.db, HUMAN);

    const clearThrow = openDb({
      contactWrites: [{ throwValue: new Error("write down") }],
      clearThrow: "clear down"
    });
    await recordCampaignOpenBeacon(clearThrow.db, HUMAN);

    const lookupThrow = openDb({ lookupThrow: new Error("lookup down") });
    await recordCampaignOpenBeacon(lookupThrow.db, HUMAN);

    const fromThrow = openDb({ fromThrow: "from down" });
    await recordCampaignOpenBeacon(fromThrow.db, HUMAN);
  });
});
