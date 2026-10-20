import { beforeEach, describe, expect, it, vi } from "vitest";

const client = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => client())
}));

import {
  cancelSetmoreBusyBlock,
  deleteSetmoreBusyBlock,
  ensureSetmoreSettings,
  getSetmoreSettings,
  listSetmoreBusyBlocks,
  listSetmoreFeedsDue,
  markSetmoreFeedFetched,
  replaceSetmoreIcalBlocks,
  saveSetmoreSettings,
  touchSetmoreWebhook,
  upsertSetmoreBusyBlock
} from "@/lib/setmore/db";

const BIZ = "11111111-1111-4111-8111-111111111111";
const ROW = {
  business_id: BIZ,
  booking_page_url: null,
  disable_native_booking: false,
  ical_feed_url: null,
  ical_etag: null,
  ical_fetched_at: null,
  webhook_secret: "a".repeat(48),
  last_webhook_at: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z"
};

function chain(terminal: unknown = { data: null, error: null }) {
  const c: Record<string, unknown> = {};
  const self = () => c;
  for (const method of [
    "select",
    "insert",
    "update",
    "delete",
    "eq",
    "not",
    "or",
    "order",
    "limit",
    "lt",
    "gt",
    "in",
    "upsert"
  ]) {
    c[method] = vi.fn(self);
  }
  c.single = vi.fn();
  c.maybeSingle = vi.fn();
  c.then = (resolve: (value: unknown) => unknown) => Promise.resolve(terminal).then(resolve);
  return c;
}

function use(...chains: Array<ReturnType<typeof chain>>) {
  let i = 0;
  client.mockImplementation(() => ({ from: vi.fn(() => chains[i++]) }));
}

beforeEach(() => {
  client.mockReset();
});

describe("setmore settings rows", () => {
  it("reads, creates, and recovers a duplicate insert", async () => {
    const read = chain();
    read.maybeSingle = vi.fn(async () => ({ data: ROW, error: null }));
    use(read);
    expect(await getSetmoreSettings(BIZ)).toEqual(ROW);

    const missing = chain();
    missing.maybeSingle = vi.fn(async () => ({ data: null, error: null }));
    const inserted = chain();
    inserted.single = vi.fn(async () => ({ data: ROW, error: null }));
    use(missing, inserted);
    expect(await ensureSetmoreSettings(BIZ)).toEqual(ROW);
    expect(inserted.insert).toHaveBeenCalled();

    const againMissing = chain();
    againMissing.maybeSingle = vi.fn(async () => ({ data: null, error: null }));
    const dup = chain();
    dup.single = vi.fn(async () => ({ data: null, error: { message: "duplicate key" } }));
    const recovered = chain();
    recovered.maybeSingle = vi.fn(async () => ({ data: ROW, error: null }));
    use(againMissing, dup, recovered);
    expect(await ensureSetmoreSettings(BIZ)).toEqual(ROW);
  });

  it("throws when the read, the insert, or the duplicate recovery fails", async () => {
    const bad = chain();
    bad.maybeSingle = vi.fn(async () => ({ data: null, error: { message: "boom" } }));
    use(bad);
    await expect(getSetmoreSettings(BIZ)).rejects.toThrow(/boom/);

    const missing = chain();
    missing.maybeSingle = vi.fn(async () => ({ data: null, error: null }));
    const failed = chain();
    failed.single = vi.fn(async () => ({ data: null, error: { message: "nope" } }));
    use(missing, failed);
    await expect(ensureSetmoreSettings(BIZ)).rejects.toThrow(/nope/);

    const missing2 = chain();
    missing2.maybeSingle = vi.fn(async () => ({ data: null, error: null }));
    const dup = chain();
    dup.single = vi.fn(async () => ({ data: null, error: { message: "unique violation" } }));
    const empty = chain();
    empty.maybeSingle = vi.fn(async () => ({ data: null, error: null }));
    use(missing2, dup, empty);
    await expect(ensureSetmoreSettings(BIZ)).rejects.toThrow(/unique/);
  });

  it("saves a patch and clears the feed cache when the url changes", async () => {
    const existing = chain();
    existing.maybeSingle = vi.fn(async () => ({ data: ROW, error: null }));
    const saved = chain();
    saved.single = vi.fn(async () => ({ data: { ...ROW, booking_page_url: "https://setmore.com/book" }, error: null }));
    use(existing, saved);
    const row = await saveSetmoreSettings(BIZ, {
      bookingPageUrl: "https://setmore.com/book",
      disableNativeBooking: true,
      icalFeedUrl: "https://setmore.com/feed.ics"
    });
    expect(row.booking_page_url).toBe("https://setmore.com/book");
    expect(saved.update).toHaveBeenCalledWith(
      expect.objectContaining({
        booking_page_url: "https://setmore.com/book",
        disable_native_booking: true,
        ical_feed_url: "https://setmore.com/feed.ics",
        ical_etag: null,
        ical_fetched_at: null
      })
    );
  });

  it("throws when the save returns an error or no row", async () => {
    const existing = chain();
    existing.maybeSingle = vi.fn(async () => ({ data: ROW, error: null }));
    const failed = chain();
    failed.single = vi.fn(async () => ({ data: null, error: { message: "nope" } }));
    use(existing, failed);
    await expect(saveSetmoreSettings(BIZ, { bookingPageUrl: null })).rejects.toThrow(/nope/);

    const existing2 = chain();
    existing2.maybeSingle = vi.fn(async () => ({ data: ROW, error: null }));
    const empty = chain();
    empty.single = vi.fn(async () => ({ data: null, error: null }));
    use(existing2, empty);
    await expect(saveSetmoreSettings(BIZ, {})).rejects.toThrow(/no row/);
  });

  it("touches the webhook, marks a fetch, and lists due feeds", async () => {
    const touched = chain({ error: null });
    use(touched);
    await touchSetmoreWebhook(BIZ);
    expect(touched.update).toHaveBeenCalled();

    const marked = chain({ error: null });
    use(marked);
    await markSetmoreFeedFetched(BIZ, "etag");
    expect(marked.update).toHaveBeenCalledWith(expect.objectContaining({ ical_etag: "etag" }));

    const listed = chain({ data: [ROW], error: null });
    use(listed);
    expect(await listSetmoreFeedsDue(new Date("2026-06-01T00:00:00Z"))).toEqual([ROW]);

    const none = chain({ data: null, error: null });
    use(none);
    expect(await listSetmoreFeedsDue(new Date())).toEqual([]);
  });

  it("throws when the touch, mark, or list fails", async () => {
    use(chain({ error: { message: "touch" } }));
    await expect(touchSetmoreWebhook(BIZ)).rejects.toThrow(/touch/);
    use(chain({ error: { message: "mark" } }));
    await expect(markSetmoreFeedFetched(BIZ, null)).rejects.toThrow(/mark/);
    use(chain({ error: { message: "list" } }));
    await expect(listSetmoreFeedsDue(new Date())).rejects.toThrow(/list/);
  });
});

describe("setmore busy blocks", () => {
  it("upserts, cancels, and deletes", async () => {
    use(chain({ error: null }));
    await upsertSetmoreBusyBlock(BIZ, {
      source: "zapier",
      externalId: "1",
      status: "active",
      startsAt: "2026-06-01T15:00:00Z",
      endsAt: "2026-06-01T15:30:00Z",
      title: "Visit",
      customerName: "Ada",
      customerEmail: "ada@example.com",
      customerPhone: "+1555",
      serviceName: "Scar",
      staffName: "Sam"
    });

    const cancelled = chain({ data: [{ id: "row" }], error: null });
    use(cancelled);
    expect(await cancelSetmoreBusyBlock(BIZ, "zapier", "1")).toBe(true);
    use(chain({ data: [], error: null }));
    expect(await cancelSetmoreBusyBlock(BIZ, "zapier", "missing")).toBe(false);

    use(chain({ error: null }));
    await deleteSetmoreBusyBlock(BIZ, "zapier", "1");
  });

  it("throws on write failures", async () => {
    use(chain({ error: { message: "up" } }));
    await expect(
      upsertSetmoreBusyBlock(BIZ, {
        source: "ical",
        externalId: "1",
        status: "active",
        startsAt: "2026-06-01T15:00:00Z",
        endsAt: "2026-06-01T15:30:00Z"
      })
    ).rejects.toThrow(/up/);
    use(chain({ error: { message: "cancel" } }));
    await expect(cancelSetmoreBusyBlock(BIZ, "ical", "1")).rejects.toThrow(/cancel/);
    use(chain({ error: { message: "del" } }));
    await expect(deleteSetmoreBusyBlock(BIZ, "ical", "1")).rejects.toThrow(/del/);
  });

  it("skips junk rows and reports an incomplete read at the cap", async () => {
    const rows = [
      { starts_at: "nope", ends_at: "2026-06-01T16:00:00Z" },
      { starts_at: "2026-06-01T15:00:00Z", ends_at: "2026-06-01T15:00:00Z" },
      { starts_at: "2026-06-01T15:00:00Z", ends_at: "2026-06-01T16:00:00Z" }
    ];
    use(chain({ data: rows, error: null }));
    const read = await listSetmoreBusyBlocks(BIZ, new Date("2026-06-01T00:00:00Z"), new Date("2026-06-02T00:00:00Z"));
    expect(read.complete).toBe(true);
    expect(read.blocks).toHaveLength(1);

    use(chain({ data: null, error: null }));
    expect((await listSetmoreBusyBlocks(BIZ, new Date(), new Date())).blocks).toEqual([]);

    const capped = Array.from({ length: 500 }, () => ({
      starts_at: "2026-06-01T15:00:00Z",
      ends_at: "2026-06-01T16:00:00Z"
    }));
    use(chain({ data: capped, error: null }));
    expect((await listSetmoreBusyBlocks(BIZ, new Date(), new Date())).complete).toBe(false);

    use(chain({ error: { message: "read" } }));
    await expect(listSetmoreBusyBlocks(BIZ, new Date(), new Date())).rejects.toThrow(/read/);
  });

  it("replaces ical blocks by deleting the old set, earliest first", async () => {
    const removed = chain({ error: null });
    const upserts = chain({ error: null });
    use(removed, upserts);
    await replaceSetmoreIcalBlocks(BIZ, [
      {
        source: "zapier",
        externalId: "later",
        status: "active",
        startsAt: "2026-06-01T16:00:00Z",
        endsAt: "2026-06-01T17:00:00Z",
        title: "Later",
        customerName: "Ada",
        customerEmail: "ada@example.com",
        customerPhone: "+1555",
        serviceName: "Cut",
        staffName: "Sam"
      },
      {
        source: "ical",
        externalId: "sooner",
        status: "active",
        startsAt: "2026-06-01T15:00:00Z",
        endsAt: "2026-06-01T16:00:00Z"
      }
    ]);
    expect(removed.delete).toHaveBeenCalled();
    expect(removed.eq).toHaveBeenCalledWith("source", "ical");
    expect(upserts.upsert).toHaveBeenCalledWith(
      [
        expect.objectContaining({ external_id: "sooner", source: "ical" }),
        expect.objectContaining({ external_id: "later", source: "ical" })
      ],
      { onConflict: "business_id,source,external_id" }
    );

    const cleared = chain({ error: null });
    use(cleared);
    await replaceSetmoreIcalBlocks(BIZ, []);
    expect(cleared.delete).toHaveBeenCalled();
    expect(cleared.upsert).not.toHaveBeenCalled();
  });

  it("throws when the ical delete or the rewrite fails", async () => {
    use(chain({ error: { message: "del" } }));
    await expect(replaceSetmoreIcalBlocks(BIZ, [])).rejects.toThrow(/del/);

    use(chain({ error: null }), chain({ error: { message: "up" } }));
    await expect(
      replaceSetmoreIcalBlocks(BIZ, [
        {
          source: "ical",
          externalId: "keep",
          status: "active",
          startsAt: "2026-06-01T15:00:00Z",
          endsAt: "2026-06-01T16:00:00Z"
        }
      ])
    ).rejects.toThrow(/up/);
  });
});
