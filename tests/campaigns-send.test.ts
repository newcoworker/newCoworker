/**
 * Campaign sending engine (src/lib/campaigns/send.ts): unsubscribe token
 * mint/verify, audience snapshotting (suppression + tag filter + email
 * de-dupe), guarded promotion, batched sends with per-recipient outcomes,
 * completion, and per-campaign error isolation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => {
    throw new Error("default client must not be used in tests");
  })
}));
vi.mock("@/lib/campaigns/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/campaigns/db")>()),
  listDueScheduledCampaigns: vi.fn(),
  listSendingCampaigns: vi.fn(),
  listPendingRecipients: vi.fn(),
  insertCampaignRecipients: vi.fn(),
  deletePendingRecipients: vi.fn(),
  claimRecipient: vi.fn(),
  countRecipientsByStatus: vi.fn(),
  markRecipient: vi.fn(),
  stampRecipientProviderMessageId: vi.fn(),
  skipAllPendingRecipients: vi.fn(),
  patchEmailCampaign: vi.fn(),
  transitionEmailCampaign: vi.fn()
}));
vi.mock("@/lib/db/businesses", () => ({
  getBusiness: vi.fn(async () => ({
    name: "Truly Insurance",
    owner_email: "owner@truly.test",
    tier: "standard"
  }))
}));
vi.mock("@/lib/email/tenant-mailbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email/tenant-mailbox")>()),
  ensureTenantMailbox: vi.fn(async () => ({ local_part: "truly" }))
}));

import {
  CAMPAIGN_BATCH_PER_SWEEP,
  buildMarketingUnsubscribeUrl,
  marketingUnsubscribeToken,
  processCampaignSweep,
  verifyMarketingUnsubscribeToken
} from "@/lib/campaigns/send";
import {
  claimRecipient,
  countRecipientsByStatus,
  deletePendingRecipients,
  insertCampaignRecipients,
  listDueScheduledCampaigns,
  listPendingRecipients,
  listSendingCampaigns,
  markRecipient,
  patchEmailCampaign,
  stampRecipientProviderMessageId,
  skipAllPendingRecipients,
  transitionEmailCampaign,
  type CampaignRecipientRow,
  type EmailCampaignRow
} from "@/lib/campaigns/db";
import { getBusiness } from "@/lib/db/businesses";

const BIZ = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-07-16T18:00:00Z");

const listDue = vi.mocked(listDueScheduledCampaigns);
const listSending = vi.mocked(listSendingCampaigns);
const listPending = vi.mocked(listPendingRecipients);
const insertRecipients = vi.mocked(insertCampaignRecipients);
const deletePendings = vi.mocked(deletePendingRecipients);
const claim = vi.mocked(claimRecipient);
const countByStatus = vi.mocked(countRecipientsByStatus);
const mark = vi.mocked(markRecipient);
const stampMessageId = vi.mocked(stampRecipientProviderMessageId);
const skipPending = vi.mocked(skipAllPendingRecipients);
const patch = vi.mocked(patchEmailCampaign);
const transition = vi.mocked(transitionEmailCampaign);

function campaign(overrides: Partial<EmailCampaignRow> = {}): EmailCampaignRow {
  return {
    id: "c-1",
    business_id: BIZ,
    subject: "Spring special",
    body_md: "Hi!\n\nBook a check-up.",
    audience_tag: "",
    exclude_tag: "",
    include_closed: false,
    status: "scheduled",
    send_at: "2026-07-16T17:00:00Z",
    started_at: null,
    completed_at: null,
    recipients_total: 0,
    recipients_sent: 0,
    recipients_failed: 0,
    recipients_skipped: 0,
    snapshotted_at: "2026-07-16T17:00:01Z",
    created_at: "2026-07-15T00:00:00Z",
    updated_at: "2026-07-15T00:00:00Z",
    ...overrides
  };
}

function recipient(id: string, email: string): CampaignRecipientRow {
  return {
    id,
    campaign_id: "c-1",
    business_id: BIZ,
    contact_id: `contact-${id}`,
    email,
    status: "pending",
    error_detail: null,
    sent_at: null,
    provider_message_id: null,
    opened_at: null,
    clicked_at: null,
    open_code: null,
    created_at: "2026-07-16T17:00:01Z"
  };
}

/**
 * Mock for the snapshot's two reads. Table-aware: the contacts scan answers
 * `contacts`, and the board read that drives the closed-customer rule
 * answers `stages` (default none, which is the many tenants with no board).
 */
function makeDb(
  contacts: Array<{
    id: string;
    email: string | null;
    tags?: string[] | null;
    do_not_contact?: boolean;
    marketing_unsubscribed_at?: string | null;
  }> | null,
  error: { message: string } | null = null,
  stages: Array<{ id: string; pipeline_id: string; name: string; position: number }> = [],
  // When set, only the last-mile DNC re-check (select "id, do_not_contact,
  // tags") errors; the snapshot scan and the unsubscribed re-check answer
  // normally, so the test pins the DNC half of suppressedContactIds.
  dncError: { message: string } | null = null
) {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const chainFor = (table: string) => {
    const chain: Record<string, unknown> = {};
    let selected = "";
    for (const m of ["select", "eq", "not", "is", "in", "order", "limit", "contains"]) {
      chain[m] = vi.fn((...args: unknown[]) => {
        if (table === "contacts") calls.push({ name: m, args });
        if (m === "select" && typeof args[0] === "string") selected = args[0];
        return chain;
      });
    }
    (chain as { then: unknown }).then = (resolve: (v: unknown) => unknown) =>
      Promise.resolve(
        table === "pipeline_stages"
          ? { data: stages, error: null }
          : dncError && selected === "id, do_not_contact, tags"
            ? { data: null, error: dncError }
            : { data: contacts, error }
      ).then(resolve);
    return chain;
  };
  return { db: { from: vi.fn((t: string) => chainFor(t)) } as never, calls };
}

/** A board with the stages the closed-customer rule anchors on. */
const WON_BOARD = [
  { id: "s0", pipeline_id: "p1", name: "New Lead", position: 0 },
  { id: "s1", pipeline_id: "p1", name: "Engaged", position: 2 },
  { id: "s2", pipeline_id: "p1", name: "Won", position: 4 },
  { id: "s3", pipeline_id: "p1", name: "Onboarded", position: 5 }
];

const ENV_KEYS = ["NEXT_PUBLIC_APP_URL", "RESEND_API_KEY", "INTEGRATIONS_ENCRYPTION_KEY"] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.NEXT_PUBLIC_APP_URL = "https://app.test/";
  process.env.RESEND_API_KEY = "re_test";
  process.env.INTEGRATIONS_ENCRYPTION_KEY = "test-secret";
  vi.mocked(getBusiness).mockResolvedValue({
    name: "Truly Insurance",
    owner_email: "owner@truly.test",
    tier: "standard"
  } as never);
  listDue.mockResolvedValue([]);
  listSending.mockResolvedValue([]);
  listPending.mockResolvedValue([]);
  insertRecipients.mockResolvedValue(undefined);
  deletePendings.mockResolvedValue(undefined);
  claim.mockResolvedValue(true);
  countByStatus.mockResolvedValue(0);
  mark.mockResolvedValue(undefined);
  stampMessageId.mockResolvedValue(undefined);
  skipPending.mockResolvedValue(0);
  patch.mockResolvedValue(undefined);
  transition.mockResolvedValue(true);
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe("unsubscribe tokens", () => {
  it("mints per-(business, contact) tokens that verify constant-time", () => {
    const token = marketingUnsubscribeToken(BIZ, "contact-1");
    expect(token).toHaveLength(32);
    expect(verifyMarketingUnsubscribeToken(BIZ, "contact-1", token)).toBe(true);
    expect(verifyMarketingUnsubscribeToken(BIZ, "contact-2", token)).toBe(false);
    expect(verifyMarketingUnsubscribeToken(BIZ, "contact-1", "short")).toBe(false);
  });

  it("builds the unsubscribe URL off the app origin", () => {
    const url = buildMarketingUnsubscribeUrl("https://app.test/", BIZ, "contact-1");
    expect(url).toBe(
      `https://app.test/api/marketing/unsubscribe?bid=${BIZ}&c=contact-1&t=${marketingUnsubscribeToken(BIZ, "contact-1")}`
    );
  });
});

describe("processCampaignSweep, business scoping", () => {
  it("threads businessId to both campaign scans", async () => {
    await processCampaignSweep({ client: {} as never, now: () => NOW, businessId: BIZ });
    expect(listDue).toHaveBeenCalledWith(expect.any(String), expect.anything(), BIZ);
    expect(listSending).toHaveBeenCalledWith(expect.anything(), BIZ);
  });

  it("passes null (all businesses) when businessId is omitted", async () => {
    await processCampaignSweep({ client: {} as never, now: () => NOW });
    expect(listDue).toHaveBeenCalledWith(expect.any(String), expect.anything(), null);
    expect(listSending).toHaveBeenCalledWith(expect.anything(), null);
  });
});

describe("processCampaignSweep, promotion", () => {
  it("claims FIRST (single writer), then snapshots a suppressed/de-duped audience", async () => {
    const { db, calls } = makeDb([
      { id: "a", email: "jane@x.test" },
      { id: "b", email: "JANE@x.test " }, // same address, different row → one mail
      { id: "c", email: null }, // filtered defensively
      { id: "d", email: "not-an-email" } // no @ → dropped
    ]);
    listDue.mockResolvedValue([campaign()]);
    const result = await processCampaignSweep({ client: db, now: () => NOW });
    expect(result.promoted).toBe(1);
    const rows = insertRecipients.mock.calls[0][0];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ contact_id: "a", email: "jane@x.test" });
    // Claim-first: the guarded transition is the single-writer lock, an
    // overlapping sweep on a stale due-list loses it BEFORE touching any
    // recipient rows. Then stale pendings clear, rows land, and the
    // snapshot stamp + total is recorded.
    expect(transition.mock.invocationCallOrder[0]).toBeLessThan(
      deletePendings.mock.invocationCallOrder[0]
    );
    expect(deletePendings.mock.invocationCallOrder[0]).toBeLessThan(
      insertRecipients.mock.invocationCallOrder[0]
    );
    expect(transition).toHaveBeenCalledWith(
      BIZ,
      "c-1",
      "scheduled",
      { status: "sending", started_at: NOW.toISOString() },
      db
    );
    expect(patch).toHaveBeenCalledWith(
      BIZ,
      "c-1",
      { snapshotted_at: NOW.toISOString(), recipients_total: 1 },
      db
    );
    // The scan applied the customer/email/suppression filters, in a
    // deterministic order (no arbitrary-subset clipping).
    expect(calls.find((c) => c.name === "is")?.args).toEqual(["marketing_unsubscribed_at", null]);
    expect(calls.find((c) => c.name === "order")?.args).toEqual([
      "created_at",
      { ascending: true }
    ]);
  });

  it("snapshots the same audience the composer previewed, subtractions included", async () => {
    // The two used to be separate implementations with a comment asking the
    // next person to keep them in step. A preview that promises 400 and a
    // send that mails 550 is worse than either number, because the owner
    // approved the first one.
    const scan = makeDb(
      [
        { id: "a", email: "a@x.test", tags: ["VIP"] },
        { id: "b", email: "b@x.test", tags: ["VIP", "Onboarding"] },
        { id: "c", email: "c@x.test", tags: ["VIP", "Won"] }
      ],
      null,
      WON_BOARD
    );
    listDue.mockResolvedValue([
      campaign({ audience_tag: "vip", exclude_tag: "onboarding", include_closed: false })
    ]);
    await processCampaignSweep({ client: scan.db, now: () => NOW });
    const rows = insertRecipients.mock.calls[0][0];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ contact_id: "a" });
  });

  it("snapshots closed customers when the campaign asked for them", async () => {
    const scan = makeDb(
      [
        { id: "a", email: "a@x.test", tags: ["Engaged"] },
        { id: "c", email: "c@x.test", tags: ["Won"] }
      ],
      null,
      WON_BOARD
    );
    listDue.mockResolvedValue([campaign({ include_closed: true })]);
    await processCampaignSweep({ client: scan.db, now: () => NOW });
    expect(insertRecipients.mock.calls[0][0]).toHaveLength(2);
  });

  it("cannot exclude closed customers when the tenant keeps no board", async () => {
    // Fail-open on purpose: an owner read a recipient count and approved it,
    // so silently mailing FEWER people than promised would break that.
    const scan = makeDb([{ id: "c", email: "c@x.test", tags: ["Won"] }]);
    listDue.mockResolvedValue([campaign()]);
    await processCampaignSweep({ client: scan.db, now: () => NOW });
    expect(insertRecipients.mock.calls[0][0]).toHaveLength(1);
  });

  it("matches the audience tag case-insensitively; a lost claim never touches recipient rows", async () => {
    const tagged = makeDb([
      { id: "a", email: "a@x.test", tags: ["VIP", "buyer"] }, // matches "vip"
      { id: "b", email: "b@x.test", tags: ["other"] }, // no match
      { id: "c", email: "c@x.test", tags: null } // no tags at all
    ]);
    listDue.mockResolvedValue([campaign({ audience_tag: "vip" })]);
    await processCampaignSweep({ client: tagged.db, now: () => NOW });
    const rows = insertRecipients.mock.calls[0][0];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ contact_id: "a" });

    vi.clearAllMocks();
    listDue.mockResolvedValue([campaign()]);
    listSending.mockResolvedValue([]);
    transition.mockResolvedValue(false); // cancel/another sweep won the race
    const { db } = makeDb([]);
    const result = await processCampaignSweep({ client: db, now: () => NOW });
    expect(result.promoted).toBe(0);
    // The loser must not delete or insert a live campaign's queue.
    expect(deletePendings).not.toHaveBeenCalled();
    expect(insertRecipients).not.toHaveBeenCalled();
  });

  it("excludes a tag-only do-not-contact contact from the snapshot", async () => {
    const tagged = makeDb([
      { id: "a", email: "a@x.test", tags: ["VIP"] },
      { id: "d", email: "d@x.test", tags: ["VIP", "Do Not Contact"] },
      { id: "f", email: "f@x.test", tags: ["VIP"], do_not_contact: true }
    ]);
    listDue.mockResolvedValue([campaign({ audience_tag: "vip" })]);
    await processCampaignSweep({ client: tagged.db, now: () => NOW });
    const rows = insertRecipients.mock.calls[0][0];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ contact_id: "a" });
  });

  it("a snapshot failure after the claim leaves snapshotted_at unset for the drain to retry", async () => {
    const { db } = makeDb(null, { message: "scan boom" });
    listDue.mockResolvedValue([campaign()]);
    const result = await processCampaignSweep({ client: db, now: () => NOW });
    expect(result.errors).toEqual([{ campaignId: "c-1", message: expect.stringContaining("scan boom") }]);
    // The claim happened; the snapshot stamp did not.
    expect(transition).toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });
});

describe("processCampaignSweep, sending", () => {
  it("claims then sends from the tenant mailbox with unsubscribe wiring, deriving counters", async () => {
    const sendEmail = vi.fn(async () => "resend-id");
    listSending.mockResolvedValue([campaign({ status: "sending" })]);
    listPending.mockResolvedValue([recipient("r1", "jane@x.test"), recipient("r2", "bob@x.test")]);
    countByStatus.mockImplementation(async (_id, status) => (status === "sent" ? 5 : 0));
    const { db } = makeDb([]);
    const result = await processCampaignSweep({ client: db, now: () => NOW, sendEmail });

    expect(result.sent).toBe(2);
    expect(listPending).toHaveBeenCalledWith("c-1", CAMPAIGN_BATCH_PER_SWEEP, db);
    // Each recipient is claimed atomically BEFORE its send.
    expect(claim).toHaveBeenCalledWith("r1", db);
    expect(claim).toHaveBeenCalledWith("r2", db);
    // The Resend id is saved on the recipient the send just accepted.
    expect(stampMessageId).toHaveBeenCalledWith("r1", "resend-id", db);
    expect(stampMessageId).toHaveBeenCalledWith("r2", "resend-id", db);
    const [apiKey, to, subject, opts] = sendEmail.mock.calls[0] as unknown as [
      string,
      string,
      string,
      { from?: string; replyTo?: string; unsubscribeUrl?: string; html?: string }
    ];
    expect(apiKey).toBe("re_test");
    expect(to).toBe("jane@x.test");
    expect(subject).toBe("Spring special");
    expect(opts.from).toBe("Truly Insurance <truly@newcoworker.com>");
    expect(opts.replyTo).toBe("owner@truly.test");
    expect(opts.unsubscribeUrl).toContain("/api/marketing/unsubscribe?bid=");
    expect(opts.html).toContain("Spring special");
    // Counters derived from recipient rows, never read-modify-write.
    expect(patch).toHaveBeenCalledWith(
      BIZ,
      "c-1",
      { recipients_sent: 5, recipients_failed: 0, recipients_skipped: 0 },
      db
    );
  });

  it("leaves the recipient unmatched when Resend returns no message id", async () => {
    const sendEmail = vi.fn(async () => null);
    listSending.mockResolvedValue([campaign({ status: "sending" })]);
    listPending.mockResolvedValue([recipient("r1", "jane@x.test")]);
    const { db } = makeDb([]);
    const result = await processCampaignSweep({ client: db, now: () => NOW, sendEmail });
    expect(result.sent).toBe(1);
    expect(stampMessageId).not.toHaveBeenCalled();
    expect(mark).not.toHaveBeenCalled();
  });

  it("records a stamp failure without downgrading a mail that already went out", async () => {
    const sendEmail = vi.fn(async () => "resend-id");
    stampMessageId.mockRejectedValueOnce(new Error("db down"));
    listSending.mockResolvedValue([campaign({ status: "sending" })]);
    listPending.mockResolvedValue([recipient("r1", "jane@x.test")]);
    const { db } = makeDb([]);
    const result = await processCampaignSweep({ client: db, now: () => NOW, sendEmail });
    expect(result.sent).toBe(1);
    expect(result.failed).toBe(0);
    expect(mark).not.toHaveBeenCalled();
    expect(result.errors).toEqual([
      {
        campaignId: "c-1",
        message: expect.stringContaining("provider message id was not saved")
      }
    ]);
    expect(result.errors[0]?.message).toContain("db down");

    vi.clearAllMocks();
    stampMessageId.mockRejectedValueOnce("string down");
    listDue.mockResolvedValue([]);
    listSending.mockResolvedValue([campaign({ status: "sending" })]);
    listPending.mockResolvedValue([recipient("r1", "jane@x.test")]);
    claim.mockResolvedValue(true);
    countByStatus.mockResolvedValue(0);
    const second = await processCampaignSweep({
      client: makeDb([]).db,
      now: () => NOW,
      sendEmail: vi.fn(async () => "resend-id")
    });
    expect(second.sent).toBe(1);
    expect(second.failed).toBe(0);
    expect(second.errors[0]?.message).toContain("string down");
  });

  it("rewrites body URLs to per-recipient click links, and still sends when that store fails", async () => {
    const inserts: unknown[] = [];
    const sendEmail = vi.fn(async () => "resend-id");
    listSending.mockResolvedValue([
      campaign({
        status: "sending",
        body_md: "Book https://book.example/visit today.\n\nThanks."
      })
    ]);
    listPending.mockResolvedValue([recipient("r1", "jane@x.test")]);
    const { db: base } = makeDb([]);
    const db = {
      from: (table: string) => {
        if (table === "email_campaign_links") {
          return {
            insert: (row: unknown) => {
              inserts.push(row);
              return { select: async () => ({ data: [{ id: "link-1" }], error: null }) };
            }
          };
        }
        if (table === "email_campaign_recipients") {
          const chain: Record<string, unknown> = {};
          const self = () => chain;
          for (const method of ["update", "eq", "is", "select"]) chain[method] = vi.fn(self);
          (chain as { then: unknown }).then = (resolve: (value: unknown) => unknown) =>
            resolve({ data: [{ id: "r1" }], error: null });
          return chain;
        }
        return (base as { from: (table: string) => unknown }).from(table);
      }
    };
    const result = await processCampaignSweep({ client: db as never, now: () => NOW, sendEmail });
    expect(result.sent).toBe(1);
    expect(result.failed).toBe(0);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({
      original_url: "https://book.example/visit",
      recipient_id: "r1",
      contact_id: "contact-r1"
    });
    const sent = (sendEmail.mock.calls[0] as unknown[])[3] as { html?: string; text?: string };
    expect(sent.html).toContain('href="https://app.test/c/');
    expect(sent.html).toContain(">https://book.example/visit</a>");
    expect(sent.html).toContain("/api/marketing/unsubscribe");
    expect(sent.html).toContain('src="https://app.test/o/');
    expect(sent.html).toContain('width="1"');
    expect(sent.text).toContain("https://app.test/c/");
    expect(sent.text).not.toContain("https://book.example/visit");

    vi.clearAllMocks();
    const sendEmail2 = vi.fn(async () => "resend-id");
    listDue.mockResolvedValue([]);
    listSending.mockResolvedValue([
      campaign({ status: "sending", body_md: "Book https://book.example/visit today." })
    ]);
    listPending.mockResolvedValue([recipient("r1", "jane@x.test")]);
    claim.mockResolvedValue(true);
    countByStatus.mockResolvedValue(0);
    const { db: base2 } = makeDb([]);
    const failing = {
      from: (table: string) => {
        if (table === "email_campaign_links") {
          return {
            insert: () => {
              throw new Error("link store down");
            }
          };
        }
        return (base2 as { from: (table: string) => unknown }).from(table);
      }
    };
    const second = await processCampaignSweep({
      client: failing as never,
      now: () => NOW,
      sendEmail: sendEmail2
    });
    expect(second.sent).toBe(1);
    expect(second.failed).toBe(0);
    const fallback = (sendEmail2.mock.calls[0] as unknown[])[3] as { html?: string; text?: string };
    expect(fallback.html).toContain("https://book.example/visit");
    expect(fallback.html).not.toContain("/c/");
    expect(fallback.html).not.toContain("/o/");
    expect(fallback.text).toContain("https://book.example/visit");
  });

  it("skips (without emailing) recipients who unsubscribed after the snapshot", async () => {
    const sendEmail = vi.fn(async () => "resend-id");
    listSending.mockResolvedValue([campaign({ status: "sending" })]);
    listPending.mockResolvedValue([recipient("r1", "jane@x.test"), recipient("r2", "bob@x.test")]);
    // The contacts query in the SENDING phase is the suppression re-check:
    // contact-r1 comes back as unsubscribed.
    const { db } = makeDb([{ id: "contact-r1", email: "jane@x.test" }]);
    const result = await processCampaignSweep({ client: db, now: () => NOW, sendEmail });
    expect(result.sent).toBe(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect((sendEmail.mock.calls[0] as unknown[])[1]).toBe("bob@x.test");
    expect(mark).toHaveBeenCalledWith("r1", "skipped", "unsubscribed after scheduling", db);
  });

  it("skips (without emailing) a recipient who is tag-only do-not-contact at the last mile", async () => {
    const sendEmail = vi.fn(async () => "resend-id");
    listSending.mockResolvedValue([campaign({ status: "sending" })]);
    listPending.mockResolvedValue([recipient("r1", "jane@x.test"), recipient("r2", "bob@x.test")]);
    // The contacts query in the SENDING phase is the suppression re-check:
    // contact-r1 carries the DNC tag with the flag off.
    const { db } = makeDb([
      { id: "contact-r1", email: "jane@x.test", do_not_contact: false, tags: ["Do Not Contact"] }
    ]);
    const result = await processCampaignSweep({ client: db, now: () => NOW, sendEmail });
    expect(result.sent).toBe(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect((sendEmail.mock.calls[0] as unknown[])[1]).toBe("bob@x.test");
    expect(mark).toHaveBeenCalledWith("r1", "skipped", "do_not_contact", db);
  });

  it("fails the campaign (without emailing) when the do-not-contact re-check errors", async () => {
    const sendEmail = vi.fn(async () => "resend-id");
    listSending.mockResolvedValue([campaign({ status: "sending" })]);
    listPending.mockResolvedValue([recipient("r1", "jane@x.test"), recipient("r2", "bob@x.test")]);
    const { db } = makeDb([{ id: "contact-r1", email: "jane@x.test" }], null, [], {
      message: "dnc down"
    });
    const result = await processCampaignSweep({ client: db, now: () => NOW, sendEmail });
    expect(result.sent).toBe(0);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].message).toContain("suppressedContactIds");
  });

  it("a lost claim skips the recipient (overlapping sweep can't double-send)", async () => {
    const sendEmail = vi.fn(async () => "resend-id");
    claim.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    listSending.mockResolvedValue([campaign({ status: "sending" })]);
    listPending.mockResolvedValue([recipient("r1", "jane@x.test"), recipient("r2", "bob@x.test")]);
    const { db } = makeDb([]);
    const result = await processCampaignSweep({ client: db, now: () => NOW, sendEmail });
    expect(result.sent).toBe(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect((sendEmail.mock.calls[0] as unknown[])[1]).toBe("bob@x.test");
  });

  it("downgrades a claimed recipient on send failure and keeps going", async () => {
    const sendEmail = vi
      .fn()
      .mockRejectedValueOnce(new Error("bounce"))
      .mockResolvedValueOnce("resend-id");
    listSending.mockResolvedValue([campaign({ status: "sending" })]);
    listPending.mockResolvedValue([recipient("r1", "bad@x.test"), recipient("r2", "ok@x.test")]);
    const { db } = makeDb([]);
    const result = await processCampaignSweep({ client: db, now: () => NOW, sendEmail });
    expect(result.sent).toBe(1);
    expect(result.failed).toBe(1);
    expect(mark).toHaveBeenCalledWith("r1", "failed", "bounce", db);
    expect(mark).not.toHaveBeenCalledWith("r2", "sent", null, db);
  });

  it("a failed downgrade write is recorded loudly and never aborts the batch", async () => {
    const sendEmail = vi
      .fn()
      .mockRejectedValueOnce(new Error("bounce"))
      .mockResolvedValueOnce("resend-id");
    mark.mockRejectedValueOnce(new Error("db down"));
    listSending.mockResolvedValue([campaign({ status: "sending" })]);
    listPending.mockResolvedValue([recipient("r1", "bad@x.test"), recipient("r2", "ok@x.test")]);
    const { db } = makeDb([]);
    const result = await processCampaignSweep({ client: db, now: () => NOW, sendEmail });
    // The second recipient still went out despite the first's double failure.
    expect(result.sent).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.errors).toEqual([
      { campaignId: "c-1", message: expect.stringContaining("failed to send AND to downgrade") }
    ]);

    // Non-Error downgrade failures stringify too.
    vi.clearAllMocks();
    const sendEmail2 = vi.fn().mockRejectedValueOnce(new Error("bounce"));
    mark.mockRejectedValueOnce("string down");
    listDue.mockResolvedValue([]);
    listSending.mockResolvedValue([campaign({ status: "sending" })]);
    listPending.mockResolvedValue([recipient("r1", "bad@x.test")]);
    claim.mockResolvedValue(true);
    countByStatus.mockResolvedValue(0);
    const second = await processCampaignSweep({
      client: makeDb([]).db,
      now: () => NOW,
      sendEmail: sendEmail2
    });
    expect(second.errors).toEqual([
      { campaignId: "c-1", message: expect.stringContaining("string down") }
    ]);
  });

  it("re-snapshots a sending campaign whose snapshot never landed before draining", async () => {
    const sendEmail = vi.fn(async () => "resend-id");
    // Crashed between claim and snapshot: sending, but snapshotted_at null.
    listSending.mockResolvedValue([campaign({ status: "sending", snapshotted_at: null })]);
    listPending.mockResolvedValue([recipient("r1", "jane@x.test")]);
    const { db } = makeDb([{ id: "a", email: "jane@x.test" }]);
    const result = await processCampaignSweep({ client: db, now: () => NOW, sendEmail });
    // The snapshot retried (delete + insert + stamp), then the drain sent.
    expect(deletePendings).toHaveBeenCalledWith("c-1", db);
    expect(patch).toHaveBeenCalledWith(
      BIZ,
      "c-1",
      { snapshotted_at: NOW.toISOString(), recipients_total: 1 },
      db
    );
    expect(result.sent).toBe(1);
    expect(result.completed).toBe(0);
  });

  it("completes a campaign with no pending recipients left, refreshing counters", async () => {
    listSending.mockResolvedValue([campaign({ status: "sending" })]);
    listPending.mockResolvedValue([]);
    countByStatus.mockImplementation(async (_id, status) =>
      status === "sent" ? 9 : status === "failed" ? 1 : 0
    );
    const { db } = makeDb([]);
    const result = await processCampaignSweep({ client: db, now: () => NOW });
    expect(result.completed).toBe(1);
    // Completion carries freshly derived counters, a batch that crashed
    // before its counter patch can't close the campaign with stale zeros.
    expect(transition).toHaveBeenCalledWith(
      BIZ,
      "c-1",
      "sending",
      {
        status: "sent",
        completed_at: NOW.toISOString(),
        recipients_sent: 9,
        recipients_failed: 1,
        recipients_skipped: 0
      },
      db
    );

    // A lost completion race is NOT counted, the winner reports it.
    vi.clearAllMocks();
    listDue.mockResolvedValue([]);
    listSending.mockResolvedValue([campaign({ status: "sending" })]);
    listPending.mockResolvedValue([]);
    countByStatus.mockResolvedValue(0);
    transition.mockResolvedValue(false);
    const lost = await processCampaignSweep({ client: makeDb([]).db, now: () => NOW });
    expect(lost.completed).toBe(0);
  });

  it("isolates a per-campaign batch error (incl. non-Error throws) and defaults the clock", async () => {
    listSending.mockResolvedValue([campaign({ status: "sending" })]);
    listPending.mockRejectedValueOnce("string failure");
    const { db } = makeDb([]);
    const result = await processCampaignSweep({ client: db });
    expect(result.errors).toEqual([{ campaignId: "c-1", message: "string failure" }]);
  });

  it("suppression re-check tolerates a null payload and isolates a lookup failure", async () => {
    const sendEmail = vi.fn(async () => "resend-id");
    listSending.mockResolvedValue([campaign({ status: "sending" })]);
    listPending.mockResolvedValue([recipient("r1", "jane@x.test")]);
    const { db } = makeDb(null); // null contacts payload → nobody suppressed
    const ok = await processCampaignSweep({ client: db, now: () => NOW, sendEmail });
    expect(ok.sent).toBe(1);

    vi.clearAllMocks();
    listDue.mockResolvedValue([]);
    listSending.mockResolvedValue([campaign({ status: "sending" })]);
    listPending.mockResolvedValue([recipient("r1", "jane@x.test")]);
    const failing = makeDb(null, { message: "sup boom" });
    const bad = await processCampaignSweep({ client: failing.db, now: () => NOW, sendEmail });
    expect(bad.errors).toEqual([
      { campaignId: "c-1", message: expect.stringContaining("sup boom") }
    ]);
  });

  it("isolates an Error-typed batch failure too", async () => {
    listSending.mockResolvedValue([campaign({ status: "sending" })]);
    listPending.mockRejectedValueOnce(new Error("batch boom"));
    const { db } = makeDb([]);
    const result = await processCampaignSweep({ client: db });
    expect(result.errors).toEqual([{ campaignId: "c-1", message: "batch boom" }]);
  });

  it("degrades gracefully: env fallbacks, nameless business, no owner email, string send errors", async () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    delete process.env.RESEND_API_KEY;
    vi.mocked(getBusiness).mockResolvedValueOnce({
      name: "  ",
      owner_email: null,
      tier: "standard"
    } as never);
    const sendEmail = vi.fn().mockRejectedValueOnce("send blip");
    listSending.mockResolvedValue([campaign({ status: "sending" })]);
    listPending.mockResolvedValue([recipient("r1", "jane@x.test")]);
    const { db } = makeDb([]);
    const result = await processCampaignSweep({ client: db, now: () => NOW, sendEmail });
    expect(result.failed).toBe(1);
    const [apiKey, , , opts] = sendEmail.mock.calls[0] as unknown as [
      string,
      string,
      string,
      { from?: string; replyTo?: string; unsubscribeUrl?: string }
    ];
    expect(apiKey).toBe("");
    expect(opts.from).toBe("New Coworker <truly@newcoworker.com>");
    expect(opts.replyTo).toBeUndefined();
    expect(opts.unsubscribeUrl).toContain("http://localhost:3000/api/marketing/unsubscribe");
    expect(mark).toHaveBeenCalledWith("r1", "failed", "send blip", db);
  });

  it("skips promotion and closes mid-send campaigns on Starter", async () => {
    vi.mocked(getBusiness).mockResolvedValue({
      name: "Starter Co",
      owner_email: "o@s.test",
      tier: "starter"
    } as never);
    listDue.mockResolvedValue([campaign()]);
    listSending.mockResolvedValue([campaign({ status: "sending" })]);
    skipPending.mockResolvedValue(1);
    countByStatus.mockResolvedValue(0);
    const sendEmail = vi.fn();
    const { db } = makeDb([]);
    const result = await processCampaignSweep({ client: db, now: () => NOW, sendEmail });
    expect(result.promoted).toBe(0);
    expect(result.sent).toBe(0);
    expect(result.completed).toBe(1);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(skipPending).toHaveBeenCalledWith(
      "c-1",
      expect.stringMatching(/Standard/),
      db
    );
    expect(transition).toHaveBeenCalledWith(
      BIZ,
      "c-1",
      "sending",
      expect.objectContaining({ status: "sent" }),
      db
    );
  });

  it("closes an empty mid-send Starter campaign without counting a lost race", async () => {
    vi.mocked(getBusiness).mockResolvedValue({
      name: "Starter Co",
      owner_email: "o@s.test",
      tier: "starter"
    } as never);
    listDue.mockResolvedValue([]);
    listSending.mockResolvedValue([campaign({ status: "sending" })]);
    transition.mockResolvedValue(false);
    const sendEmail = vi.fn();
    const { db } = makeDb([]);
    const result = await processCampaignSweep({ client: db, now: () => NOW, sendEmail });
    expect(result.completed).toBe(0);
    expect(skipPending).toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("does not close a mid-send campaign when business lookup returns null", async () => {
    vi.mocked(getBusiness).mockResolvedValue(null);
    listDue.mockResolvedValue([]);
    listSending.mockResolvedValue([campaign({ status: "sending" })]);
    listPending.mockResolvedValue([recipient("r1", "jane@x.test")]);
    const sendEmail = vi.fn();
    const { db } = makeDb([]);
    const result = await processCampaignSweep({ client: db, now: () => NOW, sendEmail });
    expect(result.completed).toBe(0);
    expect(result.sent).toBe(0);
    expect(skipPending).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("treats a null snapshot payload as an empty audience and reports string promotion errors", async () => {
    const { db } = makeDb(null);
    listDue.mockResolvedValue([campaign()]);
    const result = await processCampaignSweep({ client: db, now: () => NOW });
    expect(result.promoted).toBe(1);
    expect(insertRecipients).toHaveBeenCalledWith([], db);
    expect(patch).toHaveBeenCalledWith(
      BIZ,
      "c-1",
      expect.objectContaining({ recipients_total: 0 }),
      db
    );

    vi.clearAllMocks();
    listDue.mockResolvedValue([campaign()]);
    listSending.mockResolvedValue([]);
    transition.mockRejectedValueOnce("promotion blip");
    const second = await processCampaignSweep({ client: makeDb([]).db, now: () => NOW });
    expect(second.errors).toEqual([{ campaignId: "c-1", message: "promotion blip" }]);
  });
});

/**
 * listDueScheduledCampaigns is `.lte(send_at, now) ORDER BY send_at LIMIT 20`
 * with no lower bound, and the tier abort left blocked rows `scheduled`. One
 * downgraded tenant holding 20+ past-due campaigns therefore occupied the
 * whole page on every pass, forever: a cross-tenant outage. And a row left
 * permanently due detonates months-stale content within a minute of an
 * upgrade. Unschedule instead: back to draft with send_at cleared.
 */
describe("processCampaignSweep, Starter scheduled rows", () => {
  it("unschedules a blocked campaign back to draft instead of leaving it due", async () => {
    vi.mocked(getBusiness).mockResolvedValue({
      name: "Starter Co",
      owner_email: "o@s.test",
      tier: "starter"
    } as never);
    listDue.mockResolvedValue([campaign()]);
    listSending.mockResolvedValue([]);
    const sendEmail = vi.fn();
    const { db } = makeDb([]);
    const result = await processCampaignSweep({ client: db, now: () => NOW, sendEmail });
    expect(result.promoted).toBe(0);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(transition).toHaveBeenCalledWith(
      BIZ,
      "c-1",
      "scheduled",
      { status: "draft", send_at: null },
      db
    );
  });

  it("does not log an unschedule it lost to a concurrent cancel", async () => {
    vi.mocked(getBusiness).mockResolvedValue({
      name: "Starter Co",
      owner_email: "o@s.test",
      tier: "starter"
    } as never);
    listDue.mockResolvedValue([campaign()]);
    listSending.mockResolvedValue([]);
    transition.mockResolvedValue(false);
    const { db } = makeDb([]);
    const result = await processCampaignSweep({ client: db, now: () => NOW, sendEmail: vi.fn() });
    expect(result.errors).toEqual([]);
  });

  it("leaves a scheduled row alone on a transient null business lookup", async () => {
    // getBusiness collapses read errors to null. That must stay a skip:
    // unscheduling on a blip would silently unschedule a paying tenant.
    vi.mocked(getBusiness).mockResolvedValue(null);
    listDue.mockResolvedValue([campaign()]);
    listSending.mockResolvedValue([]);
    const { db } = makeDb([]);
    await processCampaignSweep({ client: db, now: () => NOW, sendEmail: vi.fn() });
    expect(transition).not.toHaveBeenCalled();
  });
});
