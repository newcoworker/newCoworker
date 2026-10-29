/**
 * The Prospecting sweep (src/lib/outreach/sweep.ts): one pass over every
 * business the feature is on for.
 *
 * The invariants under test are the ones that cost money or credibility:
 * paid Places queries are stamped before they are bought, the send is claimed
 * before the mail leaves, the daily cap and weekday window are obeyed, two
 * follow-ups per silent prospect (day-3 then day-10), and nothing that cannot
 * be pitched honestly is pitched at all.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const dbSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => dbSpy())
}));

const recordSystemLogSpy = vi.fn(async () => {});
vi.mock("@/lib/db/system-logs", () => ({
  recordSystemLog: (...args: unknown[]) => recordSystemLogSpy(...(args as []))
}));

import {
  draftDomainFor,
  editProspectDraft,
  MAX_EDITED_BODY_CHARS,
  MAX_EDITED_SUBJECT_CHARS,
  processOutreachSweep,
  upsertProspectDraft,
  recordOutreachEmailLog,
  regenerateProspectDraft,
  REWRITE_BATCH_SIZE,
  sendDraftsNow,
  SEND_NOW_BATCH,
  rewriteAllProspectDrafts,
  sendProspectNow
} from "@/lib/outreach/sweep";
import { PROSPECT_OUTREACH_SOURCE } from "@/lib/ai-flows/templates";
import * as db from "@/lib/outreach/db";
import { OUTREACH_ACTIVE_PAGE_SIZE } from "@/lib/outreach/db";
import type { OutreachProspectRow, OutreachSettingsRow } from "@/lib/outreach/db";
import {
  followupDueWindows,
  followupSubjectFor
} from "@/lib/outreach/followup";
import { HQ_BUSINESS_ID } from "@/lib/vps/shared-hardware";

const BIZ = "11111111-1111-4111-8111-111111111111";

/** Monday 09:00 America/Phoenix, inside the default 8 to 11 window. */
const MONDAY_MORNING = new Date("2026-07-27T16:00:00Z");
/** Monday 13:00 Phoenix, past the window. */
const MONDAY_AFTERNOON = new Date("2026-07-27T20:00:00Z");

function settings(over: Partial<OutreachSettingsRow> = {}): OutreachSettingsRow {
  return {
    business_id: BIZ,
    mode: "auto",
    search_terms: ["hvac"],
    cities: ["Phoenix"],
    daily_cap: 12,
    send_window_start_hour: 8,
    send_window_end_hour: 11,
    from_connection_id: null,
    send_as_email: null,
    booking_meeting_type_id: null,
    booking_link_on_first_touch: false,
    postal_address: "1 Example Plaza, Phoenix AZ",
    postal_address_exempt: false,
    value_prop: "We answer every call and text for you.",
    sender_name: "Brian",
    last_discovery_at: null,
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-07-01T00:00:00Z",
    ...over
  };
}

function prospect(over: Partial<OutreachProspectRow> = {}): OutreachProspectRow {
  return {
    id: "22222222-2222-4222-8222-222222222222",
    business_id: BIZ,
    domain: "acmehvac.com",
    business_name: "Acme HVAC",
    email: "info@acmehvac.com",
    phone: "(602) 555-0100",
    website: "https://acmehvac.com",
    vertical: "hvac",
    city: "Phoenix",
    google_hours: null,
    rating: null,
    review_count: null,
    findings: [{ code: "no_online_booking", detail: "No booking link." }],
    pitch_subject: "Acme HVAC: booking a job without the phone tag",
    pitch_paragraphs: "Hi Acme HVAC,\n\nbody",
    pitch_body: "Hi Acme HVAC,\n\nbody\n\nunsubscribe",
    include_booking_link: null,
    status: "drafted",
    status_detail: null,
    contact_id: null,
    drafted_at: "2026-07-27T15:00:00Z",
    queued_at: null,
    sent_at: null,
    followup_1_at: null,
    followup_2_at: null,
    nudged_at: null,
    contacted_stage_at: null,
    replied_at: null,
    created_at: "2026-07-27T14:00:00Z",
    updated_at: "2026-07-27T15:00:00Z",
    ...over
  };
}

/** Sensible no-op stubs; each test overrides only what it is about. */
function baseDeps(over: Record<string, unknown> = {}) {
  return {
    client: {} as never,
    now: () => MONDAY_MORNING,
    placesApiKey: "places-key",
    appUrl: "https://app.example.com",
    searchPlacesImpl: vi.fn(async () => []),
    probeSiteImpl: vi.fn(async () => ({
      findings: [{ code: "no_online_booking", detail: "No booking link." }],
      email: "info@acmehvac.com",
      reachable: true as const
    })),
    polishImpl: vi.fn(async (_biz: string, paragraphs: string[]) => paragraphs),
    sendEmailImpl: vi.fn(async () => ({
      ok: true as const,
      provider: "google" as const,
      messageId: "msg-1",
      threadId: "thread-1"
    })),
    sendFromConnectionImpl: vi.fn(async () => ({
      ok: true as const,
      provider: "google" as const,
      messageId: "msg-2",
      threadId: "thread-2"
    })),
    getMailboxConnectionImpl: vi.fn(async () => ({
      id: "conn-row",
      connection_id: "nango-conn",
      provider_config_key: "google-mail"
    })),
    // A connected mailbox is the normal case; the tests that care about its
    // absence override this with null.
    resolveEmailConnectionImpl: vi.fn(async () => ({
      provider: "google" as const,
      providerConfigKey: "google-mail",
      connectionId: "nango-conn"
    })),
    rememberThreadImpl: vi.fn(async () => {}),
    getBusinessImpl: vi.fn(async () => ({
      id: BIZ,
      name: "New Coworker",
      timezone: "America/Phoenix",
      website_url: "https://www.newcoworker.com",
      tier: "standard"
    })),
    schedulingLinkImpl: vi.fn(async () => ({
      url: "https://app.example.com/book/hq",
      title: "Book a call",
      meetings: ["Book a call"],
      kind: "booking_page" as const
    })),
    processFlowEventImpl: vi.fn(async () => ({
      enqueued: 1,
      flowsEvaluated: 1,
      flowsMatched: 1
    })),
    recordEmailLogImpl: vi.fn(async () => {}),
    fireLifecycleStageImpl: vi.fn(async () => "moved" as const),
    // Nobody has booked or advanced, which is the case every phase-4 test
    // below is about. The engagement check has its own suite
    // (outreach-engagement.test.ts); the tests that care about the
    // SUPPRESSION it drives override this.
    findEngagedImpl: vi.fn(async () => ({ engaged: new Set<string>(), readFailed: false })),
    listInboxRepliesImpl: vi.fn(async () => {}),
    ...over
  } as never;
}

/** Ledger stubs. Each test sets only the calls its phase makes. */
function stubLedger(over: Record<string, unknown> = {}) {
  const defaults = {
    listActiveOutreachSettings: vi.fn(async () => [settings()]),
    claimDiscoveryRun: vi.fn(async () => true),
    getOutreachSettings: vi.fn(async () => settings()),
    getProspect: vi.fn(async () => prospect()),
    upsertOutreachSettings: vi.fn(async () => settings()),
    existingProspectDomains: vi.fn(async () => new Set<string>()),
    insertProspects: vi.fn(async () => []),
    listProspectsByStatus: vi.fn(async () => []),
    listProspectsToProbe: vi.fn(async () => []),
    listProspectsDueForFollowup: vi.fn(async () => []),
    patchProspect: vi.fn(async () => true),
    transitionProspect: vi.fn(async () => true),
    claimProspectFollowup: vi.fn(async () => true),
    countProspectsSentSince: vi.fn(async () => 0),
    countProspectsNudgedSince: vi.fn(async () => 0),
    listProspectsContactedSince: vi.fn(async () => []),
    listProspectsToRewrite: vi.fn(async () => []),
    countProspectsToRewrite: vi.fn(async () => 0),
    countProspectsByStatus: vi.fn(async () => 0),
    insertDraftedProspect: vi.fn(async (row: unknown) => ({ ...prospect(), ...(row as object) })),
    findProspectByDomain: vi.fn(async () => null),
    findProspectByEmail: vi.fn(async () => null),
    tryTransitionProspect: vi.fn(async () => "moved" as const),
    unsubscribedProspectBlocks: vi.fn(async () => ({ blocked: false, detail: null })),
    ...over
  };
  for (const [name, impl] of Object.entries(defaults)) {
    // Cast through a function-only view of the module: keyof includes the
    // exported constants, which vi.spyOn rightly refuses.
    vi.spyOn(db as unknown as Record<string, () => unknown>, name).mockImplementation(
      impl as never
    );
  }
  return defaults;
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("processOutreachSweep: the outer loop", () => {
  it("counts every active business and never lets one failure stop the rest", async () => {
    const other = settings({ business_id: "33333333-3333-4333-8333-333333333333" });
    stubLedger({
      listActiveOutreachSettings: vi.fn(async () => [settings(), other])
    });
    const getBusinessImpl = vi.fn(async (id: string) => {
      if (id === BIZ) throw new Error("read exploded");
      return { id, name: "Other", timezone: "UTC", website_url: null };
    });
    const result = await processOutreachSweep(baseDeps({ getBusinessImpl }));
    expect(result.businesses).toBe(2);
    expect(result.errors).toEqual([{ businessId: BIZ, message: "read exploded" }]);
    // The failure is recorded where the owner's system log will show it.
    expect(recordSystemLogSpy).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ, event: "outreach_sweep_failed" }),
      expect.anything()
    );
  });

  it("walks past the first page, so a big fleet is not silently truncated", async () => {
    // A full page means "there may be more". The old single capped read left
    // the tail of the tenant list permanently unswept.
    const page = (n: number, offset: number) =>
      Array.from({ length: n }, (_, i) =>
        settings({ business_id: `biz-${offset + i}`, mode: "manual" })
      );
    const listSpy = vi.fn(async (_db: unknown, offset = 0) =>
      offset === 0 ? page(OUTREACH_ACTIVE_PAGE_SIZE, 0) : page(3, 200)
    );
    stubLedger({ listActiveOutreachSettings: listSpy });
    const result = await processOutreachSweep(
      baseDeps({ getBusinessImpl: vi.fn(async () => null) })
    );
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(result.businesses).toBe(OUTREACH_ACTIVE_PAGE_SIZE + 3);
  });

  it("does nothing at all when no business has the feature on", async () => {
    stubLedger({ listActiveOutreachSettings: vi.fn(async () => []) });
    const result = await processOutreachSweep(baseDeps());
    expect(result).toMatchObject({ businesses: 0, discovered: 0, drafted: 0, sent: 0 });
  });

  it("sweeps only the given business when businessId is set, for a VPS worker", async () => {
    // The ledger stub honors the filter the way the real query does: a
    // filtered page holds at most the one tenant's row.
    const listSpy = vi.fn(async (_db: unknown, _offset = 0, businessId?: string) =>
      businessId === BIZ ? [settings()] : []
    );
    stubLedger({ listActiveOutreachSettings: listSpy });
    const result = await processOutreachSweep(baseDeps({ businessId: BIZ }));
    expect(listSpy).toHaveBeenCalledWith(expect.anything(), 0, BIZ);
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(result.businesses).toBe(1);
    expect(result.errors).toEqual([]);
  });

  it("passes no business filter on the central full-fleet pass", async () => {
    const listSpy = vi.fn(async () => [settings()]);
    stubLedger({ listActiveOutreachSettings: listSpy });
    await processOutreachSweep(baseDeps());
    expect(listSpy).toHaveBeenCalledWith(expect.anything(), 0, undefined);
  });

  it("survives a system-log write that itself fails", async () => {
    stubLedger();
    recordSystemLogSpy.mockRejectedValueOnce(new Error("log down"));
    const result = await processOutreachSweep(
      baseDeps({
        getBusinessImpl: vi.fn(async () => {
          throw new Error("boom");
        })
      })
    );
    expect(result.errors).toHaveLength(1);
  });

  it("records a non-Error thrown anywhere in a business's pass", async () => {
    stubLedger();
    const result = await processOutreachSweep(
      baseDeps({
        getBusinessImpl: vi.fn(async () => {
          throw "the database went away";
        })
      })
    );
    expect(result.errors).toEqual([{ businessId: BIZ, message: "the database went away" }]);
  });
});

describe("tenant resolution", () => {
  it("skips Starter businesses without spending Places or sending", async () => {
    stubLedger();
    const searchPlacesImpl = vi.fn(async () => []);
    const result = await processOutreachSweep(
      baseDeps({
        searchPlacesImpl,
        getBusinessImpl: vi.fn(async () => ({
          id: BIZ,
          name: "Starter Co",
          timezone: "America/Phoenix",
          website_url: null,
          tier: "starter"
        }))
      })
    );
    expect(result.notes).toEqual([
      { businessId: BIZ, note: "prospecting requires the Standard plan" }
    ]);
    expect(searchPlacesImpl).not.toHaveBeenCalled();
  });

  it("reports a missing business, postal address, or value proposition as a note", async () => {
    stubLedger();
    const gone = await processOutreachSweep(
      baseDeps({ getBusinessImpl: vi.fn(async () => null) })
    );
    expect(gone.notes).toEqual([{ businessId: BIZ, note: "business row is gone" }]);

    // Blank and absent both count: the DB constraint is the primary gate, this
    // is the belt-and-braces one.
    for (const postal_address of ["  ", null]) {
      stubLedger({
        listActiveOutreachSettings: vi.fn(async () => [settings({ postal_address })])
      });
      const noAddress = await processOutreachSweep(baseDeps());
      expect(noAddress.notes).toEqual([
        { businessId: BIZ, note: "no postal address configured" }
      ]);
    }

    stubLedger({
      listActiveOutreachSettings: vi.fn(async () => [settings({ value_prop: null })])
    });
    const noValueProp = await processOutreachSweep(baseDeps());
    expect(noValueProp.notes).toEqual([
      { businessId: BIZ, note: "no value proposition configured" }
    ]);
  });

  it("treats a business with no timezone as UTC for the send window", async () => {
    // 16:00 UTC on a Monday is outside an 8 to 11 window read in UTC, so the
    // absent timezone must not silently become the server's own.
    stubLedger({
      listProspectsByStatus: vi.fn(async (_b: string, statuses: string[]) =>
        statuses.includes("drafted") ? [prospect()] : []
      )
    });
    const result = await processOutreachSweep(
      baseDeps({
        getBusinessImpl: vi.fn(async () => ({
          id: BIZ,
          name: "New Coworker",
          website_url: null,
          tier: "standard"
        }))
      })
    );
    expect(result.sent).toBe(0);
    expect(result.notes).toContainEqual({ businessId: BIZ, note: "outside the send window" });
  });

  it("still runs when the booking-link lookup fails: the pitch just asks for a reply", async () => {
    const ledger = stubLedger({
      listProspectsToProbe: vi.fn(async () => [prospect({ status: "discovered" })])
    });
    const schedulingLinkImpl = vi.fn(async () => {
      throw new Error("calendar down");
    });
    const result = await processOutreachSweep(baseDeps({ schedulingLinkImpl }));
    expect(result.drafted).toBe(1);
    const body = (ledger.transitionProspect as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[3]
      .pitch_body as string;
    expect(body).toContain("Just reply if you want to hear more.");
  });
});

describe("phase 1: discovery", () => {
  it("claims the day BEFORE buying queries, so a crash cannot re-buy them", async () => {
    const order: string[] = [];
    const ledger = stubLedger({
      claimDiscoveryRun: vi.fn(async () => {
        order.push("stamp");
        return true;
      }),
      insertProspects: vi.fn(async () => [{ id: "p1" }])
    });
    const searchPlacesImpl = vi.fn(async () => {
      order.push("query");
      return [
        {
          displayName: "Acme HVAC",
          websiteUri: "https://acmehvac.com",
          nationalPhoneNumber: "(602) 555-0100",
          businessStatus: "OPERATIONAL"
        }
      ];
    });
    const result = await processOutreachSweep(baseDeps({ searchPlacesImpl }));
    expect(order[0]).toBe("stamp");
    expect(order).toContain("query");
    expect(result.discovered).toBe(1);
    expect(ledger.claimDiscoveryRun).toHaveBeenCalledWith(
      BIZ,
      MONDAY_MORNING.toISOString(),
      "2026-07-27T00:00:00.000Z",
      expect.anything()
    );
  });

  it("skips domains already in the ledger before they cost a probe", async () => {
    const ledger = stubLedger({
      existingProspectDomains: vi.fn(async () => new Set(["acmehvac.com"]))
    });
    const searchPlacesImpl = vi.fn(async () => [
      {
        displayName: "Acme HVAC",
        websiteUri: "https://acmehvac.com",
        nationalPhoneNumber: "",
        businessStatus: "OPERATIONAL"
      }
    ]);
    await processOutreachSweep(baseDeps({ searchPlacesImpl }));
    expect(ledger.insertProspects).toHaveBeenCalledWith([], expect.anything());
  });

  it("does not file a domain whose phone is already unsubscribed", async () => {
    const ledger = stubLedger({
      unsubscribedProspectBlocks: vi.fn(async () => ({
        blocked: true,
        detail: "this phone is already unsubscribed"
      }))
    });
    const searchPlacesImpl = vi.fn(async () => [
      {
        displayName: "Acme HVAC",
        websiteUri: "https://acmehvac.com",
        nationalPhoneNumber: "(602) 555-0100",
        businessStatus: "OPERATIONAL"
      }
    ]);
    const result = await processOutreachSweep(baseDeps({ searchPlacesImpl }));
    expect(result.discovered).toBe(0);
    expect(ledger.insertProspects).toHaveBeenCalledWith([], expect.anything());
  });

  it("files a phone-less discovery as null, not as a blank", async () => {
    const ledger = stubLedger();
    const searchPlacesImpl = vi.fn(async () => [
      {
        displayName: "Acme HVAC",
        websiteUri: "https://acmehvac.com",
        nationalPhoneNumber: "",
        businessStatus: "OPERATIONAL"
      }
    ]);
    await processOutreachSweep(baseDeps({ searchPlacesImpl }));
    // "Has a phone" stays a single question downstream.
    expect(ledger.insertProspects).toHaveBeenCalledWith(
      [expect.objectContaining({ domain: "acmehvac.com", phone: null })],
      expect.anything()
    );
  });

  it("notes a missing Places key or empty targeting instead of failing", async () => {
    stubLedger();
    const noKey = await processOutreachSweep(baseDeps({ placesApiKey: "" }));
    expect(noKey.notes).toEqual([
      { businessId: BIZ, note: "no Places API key configured" }
    ]);

    stubLedger({
      listActiveOutreachSettings: vi.fn(async () => [settings({ search_terms: [], cities: [] })])
    });
    const noTargeting = await processOutreachSweep(baseDeps());
    expect(noTargeting.notes).toEqual([
      { businessId: BIZ, note: "no search terms or cities configured" }
    ]);
  });

  it("buys nothing when another pass already claimed today's discovery", async () => {
    // The claim is atomic, so the loser skips instead of re-buying the same
    // paid searches a concurrent pass is already running.
    stubLedger({ claimDiscoveryRun: vi.fn(async () => false) });
    const searchPlacesImpl = vi.fn(async () => []);
    const result = await processOutreachSweep(baseDeps({ searchPlacesImpl }));
    expect(searchPlacesImpl).not.toHaveBeenCalled();
    expect(result.discovered).toBe(0);
  });

  it("buys at most the Standard budget of paid queries per day", async () => {
    // 2 terms x 7 cities = a 14-slot rotation, far more than one day's budget.
    stubLedger({
      listActiveOutreachSettings: vi.fn(async () => [
        settings({
          search_terms: ["hvac", "plumber"],
          cities: ["A", "B", "C", "D", "E", "F", "G"]
        })
      ])
    });
    const searchPlacesImpl = vi.fn(async () => []);
    await processOutreachSweep(baseDeps({ searchPlacesImpl }));
    expect(searchPlacesImpl).toHaveBeenCalledTimes(6);
  });

  it("doubles the daily query budget for an Enterprise tenant", async () => {
    stubLedger({
      listActiveOutreachSettings: vi.fn(async () => [
        settings({
          search_terms: ["hvac", "plumber"],
          cities: ["A", "B", "C", "D", "E", "F", "G"]
        })
      ])
    });
    const searchPlacesImpl = vi.fn(async () => []);
    await processOutreachSweep(
      baseDeps({
        searchPlacesImpl,
        getBusinessImpl: vi.fn(async () => ({
          id: BIZ,
          name: "New Coworker",
          timezone: "America/Phoenix",
          website_url: "https://www.newcoworker.com",
          tier: "enterprise"
        }))
      })
    );
    expect(searchPlacesImpl).toHaveBeenCalledTimes(12);
  });

  it("reads the Places key from the environment when none is injected", async () => {
    stubLedger();
    const previous = process.env.GOOGLE_PLACES_API_KEY;
    delete process.env.GOOGLE_PLACES_API_KEY;
    const result = await processOutreachSweep(baseDeps({ placesApiKey: undefined }));
    expect(result.notes).toEqual([{ businessId: BIZ, note: "no Places API key configured" }]);
    process.env.GOOGLE_PLACES_API_KEY = previous;
  });
});

describe("phase 2: drafting", () => {
  const discovered = () => [prospect({ status: "discovered", email: null, pitch_body: null })];

  function draftLedger(over: Record<string, unknown> = {}) {
    return stubLedger({
      listProspectsToProbe: vi.fn(async () => discovered()),
      ...over
    });
  }

  it("probes, claims the address, and stores a pitch carrying the compliance footer", async () => {
    const ledger = draftLedger();
    const result = await processOutreachSweep(baseDeps());
    expect(result.drafted).toBe(1);
    // The address claim is an unguarded patch; the draft itself is a guarded
    // transition off `discovered`, so the two land on different writers.
    const patches = (ledger.patchProspect as ReturnType<typeof vi.fn>).mock.calls;
    expect(patches[0][2]).toMatchObject({ email: "info@acmehvac.com" });
    const claim = (ledger.transitionProspect as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(claim[2]).toBe("discovered");
    const draft = claim[3];
    expect(draft.status).toBe("drafted");
    expect(draft.pitch_subject).toContain("Acme HVAC");
    expect(draft.pitch_body).toContain("/api/outreach/unsubscribe?");
    expect(draft.pitch_body).toContain("1 Example Plaza, Phoenix AZ");
  });

  it("drops the compose when the prospect was retired while it ran", async () => {
    // A pass takes seconds per prospect (a probe, then a model call), and the
    // owner can call off the whole trade while it runs. Before the guard, the
    // compose finished and moved a just-skipped prospect BACK to `drafted`, and
    // in automatic mode that draft then went out: the trade the owner stopped
    // got emailed anyway.
    const ledger = draftLedger({ transitionProspect: vi.fn(async () => false) });
    const result = await processOutreachSweep(baseDeps());
    expect(result.drafted).toBe(0);
    // Recorded rather than swallowed: a silent zero looks like a probe failure.
    expect(result.notes).toContainEqual({
      businessId: BIZ,
      note: "acmehvac.com: retired while it was being drafted"
    });
    // The claim was attempted, and nothing else was written after it lost.
    expect((ledger.transitionProspect as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });

  it("stores the editable middle beside the assembled body", async () => {
    // The two must agree, because the owner edits the first and the prospect
    // reads the second. Storing only the body is what would force an edit box
    // to contain the compliance footer.
    const ledger = draftLedger();
    await processOutreachSweep(baseDeps());
    const draft = (ledger.transitionProspect as ReturnType<typeof vi.fn>).mock.calls[0][3];
    expect(draft.pitch_paragraphs).toContain("Hi Acme HVAC,");
    expect(draft.pitch_paragraphs).not.toContain("unsubscribe");
    expect(draft.pitch_body).toContain(draft.pitch_paragraphs);
  });

  it("ends the first email on a reply ask by default, and offers the calendar only when the tenant switched it on", async () => {
    // The zero-reply fix: the tenant HAS a booking link (baseDeps resolves
    // one), and the first email still does not carry it unless
    // booking_link_on_first_touch says so. The footer is untouched either way.
    const quiet = draftLedger();
    await processOutreachSweep(baseDeps());
    const first = (quiet.transitionProspect as ReturnType<typeof vi.fn>).mock.calls[0][3];
    expect(first.pitch_body).toContain("Just reply if you want to hear more.");
    expect(first.pitch_body).not.toContain("grab a time");
    expect(first.pitch_body).not.toContain("/book/hq");
    expect(first.pitch_body).toContain("/api/outreach/unsubscribe?");
    expect(first.pitch_body).toContain("1 Example Plaza, Phoenix AZ");

    const linked = draftLedger({
      listActiveOutreachSettings: vi.fn(async () => [settings({ booking_link_on_first_touch: true })])
    });
    await processOutreachSweep(baseDeps());
    const withLink = (linked.transitionProspect as ReturnType<typeof vi.fn>).mock.calls[0][3];
    expect(withLink.pitch_body).toContain("You can grab a time here: https://app.example.com/book/hq");
    expect(withLink.pitch_body).not.toContain("Just reply");
  });

  it("falls back to the business profile address when none was typed in", async () => {
    // The Enterprise waiver removed the typed field, not the footer line: an
    // address already on the business profile is the next best source.
    const ledger = draftLedger({
      listActiveOutreachSettings: vi.fn(async () => [settings({ postal_address: null })])
    });
    const result = await processOutreachSweep(
      baseDeps({
        getBusinessImpl: vi.fn(async () => ({
          id: BIZ,
          name: "New Coworker",
          timezone: "America/Phoenix",
          website_url: "https://www.newcoworker.com",
          address: "9 Profile Street, Phoenix AZ",
          tier: "enterprise"
        }))
      })
    );
    expect(result.drafted).toBe(1);
    const body = (ledger.transitionProspect as ReturnType<typeof vi.fn>).mock.calls[0][3]
      .pitch_body as string;
    expect(body).toContain("9 Profile Street, Phoenix AZ");
  });

  it("drafts for HQ on Standard with no address anywhere, and prints no blank line", async () => {
    // The id waiver holds even when the row reads Standard. That is the
    // backstop: HQ's entitlement is Enterprise, and a Standard label must
    // not put the postal blocker back. A profile address, when there is
    // one, still fills the footer.
    const ledger = draftLedger({
      listActiveOutreachSettings: vi.fn(async () => [
        settings({
          business_id: HQ_BUSINESS_ID,
          postal_address: null,
          postal_address_exempt: true
        })
      ])
    });
    const result = await processOutreachSweep(
      baseDeps({
        getBusinessImpl: vi.fn(async () => ({
          id: HQ_BUSINESS_ID,
          name: "Acme",
          timezone: "America/Phoenix",
          website_url: null,
          address: null,
          tier: "standard"
        }))
      })
    );
    expect(result.drafted).toBe(1);
    expect(result.notes).toEqual([]);
    const body = (ledger.transitionProspect as ReturnType<typeof vi.fn>).mock.calls[0][3]
      .pitch_body as string;
    expect(body).toContain("/api/outreach/unsubscribe?");
    expect(body.trimEnd().split("\n").pop()).toContain("/api/outreach/unsubscribe?");
  });

  it("drafts for an exempt tier with no address anywhere, and prints no blank line", async () => {
    // Blank and absent both count as no address on the profile, the same way
    // the settings field treats them.
    for (const address of [null, "   ", undefined]) {
      const ledger = draftLedger({
        listActiveOutreachSettings: vi.fn(async () => [settings({ postal_address: null })])
      });
      const result = await processOutreachSweep(
        baseDeps({
          getBusinessImpl: vi.fn(async () => ({
            id: BIZ,
            name: "New Coworker",
            timezone: "America/Phoenix",
            website_url: "https://www.newcoworker.com",
            address,
            tier: "enterprise"
          }))
        })
      );
      expect(result.drafted).toBe(1);
      expect(result.notes).toEqual([]);
      const body = (ledger.transitionProspect as ReturnType<typeof vi.fn>).mock.calls[0][3]
        .pitch_body as string;
      // The unsubscribe link is never waived, and the mail ends on it rather
      // than on a blank line where an address should have been.
      expect(body).toContain("/api/outreach/unsubscribe?");
      expect(body.trimEnd().split("\n").pop()).toContain("/api/outreach/unsubscribe?");
    }
  });

  it("never lends the profile address to a tier that must type one", async () => {
    // The page and the sender have to agree. describeBlockers names the typed
    // field and the check constraint requires it, so a Standard tenant with a
    // profile address but a blank panel field must NOT send: a Marketing page
    // saying outreach cannot run while mail goes out is the worst outcome
    // available. This is also the downgrade case, since Enterprise to Standard
    // leaves a stale postal_address_exempt behind and the tier is re-read here.
    stubLedger({
      listActiveOutreachSettings: vi.fn(async () => [
        settings({ postal_address: null, postal_address_exempt: true })
      ])
    });
    const result = await processOutreachSweep(
      baseDeps({
        getBusinessImpl: vi.fn(async () => ({
          id: BIZ,
          name: "New Coworker",
          timezone: "America/Phoenix",
          website_url: null,
          address: "9 Profile Street, Phoenix AZ",
          tier: "standard"
        }))
      })
    );
    expect(result.notes).toEqual([{ businessId: BIZ, note: "no postal address configured" }]);
    expect(result.drafted).toBe(0);
  });

  it("still refuses a tier that must type an address and has none", async () => {
    // The waiver is per tier, so Standard keeps the hard stop even when the
    // business profile has no address either.
    stubLedger({
      listActiveOutreachSettings: vi.fn(async () => [settings({ postal_address: null })])
    });
    const result = await processOutreachSweep(
      baseDeps({
        getBusinessImpl: vi.fn(async () => ({
          id: BIZ,
          name: "New Coworker",
          timezone: "America/Phoenix",
          website_url: null,
          address: null,
          tier: "standard"
        }))
      })
    );
    expect(result.notes).toEqual([{ businessId: BIZ, note: "no postal address configured" }]);
  });

  it("retires an unreachable site, an address-less one, and one with nothing to say", async () => {
    for (const [probeResult, expected] of [
      [
        { findings: [], email: null, reachable: false as const, failure: "site unreadable" },
        "site unreadable"
      ],
      // Unreachable with no reason given still gets an honest ledger detail.
      [{ findings: [], email: null, reachable: false as const }, "site unreadable"],
      [
        { findings: [{ code: "no_online_booking", detail: "d" }], email: null, reachable: true as const },
        "no published contact address"
      ],
      [
        { findings: [], email: "info@acmehvac.com", reachable: true as const },
        "nothing checkable to say about their site"
      ]
    ] as const) {
      const ledger = draftLedger();
      const result = await processOutreachSweep(
        baseDeps({ probeSiteImpl: vi.fn(async () => probeResult) })
      );
      expect(result.skipped).toBe(1);
      expect(result.drafted).toBe(0);
      expect(
        (ledger.patchProspect as ReturnType<typeof vi.fn>).mock.calls[0][2]
      ).toMatchObject({ status: "skipped", status_detail: expected });
    }
  });

  it("leaves a probe in place when the suppression check cannot finish", async () => {
    const ledger = draftLedger({
      unsubscribedProspectBlocks: vi.fn(async () => ({
        blocked: true,
        uncertain: true,
        detail: "could not confirm this contact is not unsubscribed"
      }))
    });
    const result = await processOutreachSweep(baseDeps());
    expect(result.skipped).toBe(0);
    expect(result.drafted).toBe(0);
    expect(ledger.patchProspect).not.toHaveBeenCalled();
  });

  it("retires a probe whose email or phone is already unsubscribed", async () => {
    const ledger = draftLedger({
      unsubscribedProspectBlocks: vi.fn(async () => ({
        blocked: true,
        detail: "this email is already unsubscribed"
      }))
    });
    const result = await processOutreachSweep(baseDeps());
    expect(result.skipped).toBe(1);
    expect(result.drafted).toBe(0);
    expect(ledger.patchProspect).toHaveBeenCalledWith(
      BIZ,
      prospect().id,
      expect.objectContaining({
        status: "skipped",
        status_detail: "this email is already unsubscribed"
      }),
      expect.anything()
    );
  });

  it("retires a prospect whose address another prospect already owns", async () => {
    // The partial unique index refuses the claim: a duplicate to retire, not
    // an error to crash on.
    const ledger = draftLedger({
      patchProspect: vi
        .fn()
        .mockResolvedValueOnce(false)
        .mockResolvedValue(true)
    });
    const result = await processOutreachSweep(baseDeps());
    expect(result.skipped).toBe(1);
    expect(
      (ledger.patchProspect as ReturnType<typeof vi.fn>).mock.calls[1][2]
    ).toMatchObject({ status: "skipped", status_detail: "another prospect already uses this address" });
  });

  it("falls back to the domain when the ledger has no website URL", async () => {
    const probeSiteImpl = vi.fn(async () => ({
      findings: [{ code: "no_online_booking", detail: "d" }],
      email: "info@acmehvac.com",
      reachable: true as const
    }));
    draftLedger({
      listProspectsToProbe: vi.fn(async () => [
        prospect({ status: "discovered", website: null, email: null })
      ])
    });
    await processOutreachSweep(baseDeps({ probeSiteImpl }));
    expect(probeSiteImpl).toHaveBeenCalledWith("https://acmehvac.com", "acmehvac.com");
  });

  it("polishes only the middle paragraphs, never the footer", async () => {
    const polishImpl = vi.fn(async () => ["Hi Acme HVAC,", "Polished middle."]);
    const ledger = draftLedger();
    await processOutreachSweep(baseDeps({ polishImpl }));
    const polishInput = polishImpl.mock.calls[0] as unknown as [string, string[]];
    expect(polishInput[1].join("\n")).not.toContain("unsubscribe");
    const body = (ledger.transitionProspect as ReturnType<typeof vi.fn>).mock.calls[0][3]
      .pitch_body as string;
    expect(body).toContain("Polished middle.");
    expect(body).toContain("/api/outreach/unsubscribe?");
  });

  it("uses the configured app URL, falling back to the environment", async () => {
    const ledger = draftLedger();
    const previous = process.env.NEXT_PUBLIC_APP_URL;
    delete process.env.NEXT_PUBLIC_APP_URL;
    await processOutreachSweep(baseDeps({ appUrl: undefined }));
    const body = (ledger.transitionProspect as ReturnType<typeof vi.fn>).mock.calls[0][3]
      .pitch_body as string;
    expect(body).toContain("http://localhost:3000/api/outreach/unsubscribe?");
    process.env.NEXT_PUBLIC_APP_URL = previous;
  });
});

describe("phase 3: sending", () => {
  function sendLedger(over: Record<string, unknown> = {}) {
    return stubLedger({
      listProspectsByStatus: vi.fn(async (_b: string, statuses: string[]) =>
        statuses.includes("drafted") ? [prospect()] : []
      ),
      ...over
    });
  }

  it("puts a first pitch back to drafted when the suppression check cannot finish", async () => {
    const ledger = sendLedger({
      unsubscribedProspectBlocks: vi.fn(async () => ({
        blocked: true,
        uncertain: true,
        detail: "could not confirm this contact is not unsubscribed"
      }))
    });
    const deps = baseDeps();
    const result = await processOutreachSweep(deps);
    expect(result.sent).toBe(0);
    expect(
      (deps as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl
    ).not.toHaveBeenCalled();
    expect(ledger.patchProspect).toHaveBeenCalledWith(
      BIZ,
      prospect().id,
      { sent_at: null, status: "drafted" },
      expect.anything()
    );
  });

  it("does not send when the address or phone is already unsubscribed on another row", async () => {
    const ledger = sendLedger({
      unsubscribedProspectBlocks: vi.fn(async () => ({
        blocked: true,
        detail: "this email is already unsubscribed"
      }))
    });
    const deps = baseDeps();
    const result = await processOutreachSweep(deps);
    expect(result.sent).toBe(0);
    expect(
      (deps as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl
    ).not.toHaveBeenCalled();
    expect(ledger.patchProspect).toHaveBeenCalledWith(
      BIZ,
      prospect().id,
      expect.objectContaining({
        status: "skipped",
        status_detail: "this email is already unsubscribed",
        sent_at: null
      }),
      expect.anything()
    );
  });

  it("claims the prospect BEFORE the mail leaves, then hands off to the tenant's flow", async () => {
    const ledger = sendLedger();
    const deps = baseDeps();
    const result = await processOutreachSweep(deps);
    expect(result.sent).toBe(1);
    expect(ledger.transitionProspect).toHaveBeenCalledWith(
      BIZ,
      prospect().id,
      "drafted",
      { status: "sent", sent_at: MONDAY_MORNING.toISOString() },
      expect.anything()
    );
    const send = (deps as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl;
    expect(send).toHaveBeenCalledWith(BIZ, {
      toEmail: "info@acmehvac.com",
      subject: prospect().pitch_subject,
      bodyText: prospect().pitch_body,
      // No alias configured: an explicit null, so the mailbox default applies.
      sendAs: null,
      outboundMessageId: expect.stringMatching(/^<outreach\.[^@>]+@[^>]+>$/)
    });
    expect(
      (deps as unknown as { recordEmailLogImpl: ReturnType<typeof vi.fn> }).recordEmailLogImpl
    ).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        threadId: "thread-1",
        messageRef: expect.stringMatching(/^<outreach\.[^@>]+@[^>]+>$/),
        providerMessageId: "msg-1"
      })
    );
    const flow = (deps as unknown as { processFlowEventImpl: ReturnType<typeof vi.fn> })
      .processFlowEventImpl;
    expect(flow).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({
        source: PROSPECT_OUTREACH_SOURCE,
        eventId: `outreach:${prospect().id}`
      }),
      expect.anything(),
      // Platform hand-off after our own send: internal origin, exempt from
      // the webhook tier gate.
      { origin: "internal" }
    );
  });

  it("abandons a claimed send when the prospect opted out in the meantime", async () => {
    // The claim is guarded on status, so an opt-out landing BEFORE it loses
    // cleanly. One landing just after it is caught here, or we would mail
    // somebody who has already asked to stop.
    // The undo restores the state the abort reason implies. Clearing sent_at
    // alone would leave a row reading `sent` with no send behind it: invisible
    // to the queue, unsendable, and counted as outreach by the funnel.
    for (const [current, expectedPatch] of [
      [prospect({ status: "unsubscribed" }), { sent_at: null, status: "unsubscribed" }],
      [prospect({ replied_at: "2026-07-27T15:59:00Z" }), { sent_at: null, status: "replied" }]
    ] as const) {
      const ledger = sendLedger({ getProspect: vi.fn(async () => current) });
      const deps = baseDeps();
      const result = await processOutreachSweep(deps);
      expect(result.sent).toBe(0);
      expect(
        (deps as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl
      ).not.toHaveBeenCalled();
      expect(ledger.patchProspect).toHaveBeenCalledWith(
        BIZ,
        prospect().id,
        expectedPatch,
        expect.anything()
      );
    }
  });

  it("undoes its claim even when the row vanished under it", async () => {
    const ledger = sendLedger({ getProspect: vi.fn(async () => null) });
    const deps = baseDeps();
    const result = await processOutreachSweep(deps);
    expect(result.sent).toBe(0);
    expect(
      (deps as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl
    ).not.toHaveBeenCalled();
    // The write hits nothing when the row is genuinely gone. It is issued
    // anyway so that every abort path undoes its own claim by construction.
    expect(ledger.patchProspect).toHaveBeenCalledWith(
      BIZ,
      prospect().id,
      { sent_at: null, status: "drafted" },
      expect.anything()
    );
  });

  it("does not send twice when another pass already claimed the prospect", async () => {
    sendLedger({ transitionProspect: vi.fn(async () => false) });
    const deps = baseDeps();
    const result = await processOutreachSweep(deps);
    expect(result.sent).toBe(0);
    expect(
      (deps as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl
    ).not.toHaveBeenCalled();
  });

  it("respects the weekday window and the daily cap", async () => {
    sendLedger();
    const afternoon = await processOutreachSweep(baseDeps({ now: () => MONDAY_AFTERNOON }));
    expect(afternoon.sent).toBe(0);
    expect(afternoon.notes).toContainEqual({
      businessId: BIZ,
      note: "outside the send window"
    });

    sendLedger({ countProspectsSentSince: vi.fn(async () => 12) });
    const capped = await processOutreachSweep(baseDeps());
    expect(capped.sent).toBe(0);
    expect(capped.notes).toContainEqual({ businessId: BIZ, note: "daily cap reached" });
  });

  it("only asks for as many drafts as the cap still allows", async () => {
    const ledger = sendLedger({ countProspectsSentSince: vi.fn(async () => 10) });
    await processOutreachSweep(baseDeps());
    expect(ledger.listProspectsByStatus).toHaveBeenCalledWith(
      BIZ,
      ["drafted"],
      2,
      expect.anything()
    );
  });

  it("counts today's follow-ups against the same cap as first pitches", async () => {
    // 8 first pitches plus 4 follow-ups already used the 12-a-day allowance, so
    // nothing more goes out even though neither count alone reaches the cap.
    const ledger = sendLedger({
      countProspectsSentSince: vi.fn(async () => 8),
      countProspectsNudgedSince: vi.fn(async () => 4)
    });
    const result = await processOutreachSweep(baseDeps());
    expect(result.sent).toBe(0);
    expect(result.notes).toContainEqual({ businessId: BIZ, note: "daily cap reached" });
    expect(ledger.listProspectsByStatus).not.toHaveBeenCalledWith(
      BIZ,
      ["drafted"],
      expect.anything(),
      expect.anything()
    );
  });

  it("scans the sending mailbox for replies even in manual mode", async () => {
    sendLedger({
      listActiveOutreachSettings: vi.fn(async () => [settings({ mode: "manual" })])
    });
    const listInboxRepliesImpl = vi.fn(async () => {});
    await processOutreachSweep(baseDeps({ listInboxRepliesImpl }));
    expect(listInboxRepliesImpl).toHaveBeenCalled();
  });

  it("keeps drafting when the reply scan fails", async () => {
    const ledger = sendLedger();
    const result = await processOutreachSweep(
      baseDeps({
        listInboxRepliesImpl: vi.fn(async () => {
          throw new Error("gmail down");
        })
      })
    );
    expect(result.sent).toBe(1);
    expect(result.errors).toEqual([]);
    expect(ledger.transitionProspect).toHaveBeenCalled();

    const again = await processOutreachSweep(
      baseDeps({
        listInboxRepliesImpl: vi.fn(async () => {
          throw "gmail down";
        })
      })
    );
    expect(again.sent).toBe(1);
    expect(again.errors).toEqual([]);
  });

  it("never sends in manual mode: the drafts wait for the owner", async () => {
    sendLedger({
      listActiveOutreachSettings: vi.fn(async () => [settings({ mode: "manual" })])
    });
    const deps = baseDeps();
    const result = await processOutreachSweep(deps);
    expect(result.sent).toBe(0);
    expect(
      (deps as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl
    ).not.toHaveBeenCalled();
  });

  it("records a refused send as failed and clears the premature sent stamp", async () => {
    const ledger = sendLedger();
    const result = await processOutreachSweep(
      baseDeps({
        sendEmailImpl: vi.fn(async () => ({ ok: false as const, detail: "email_not_connected" }))
      })
    );
    expect(result.sent).toBe(0);
    expect(ledger.patchProspect).toHaveBeenCalledWith(
      BIZ,
      prospect().id,
      { status: "failed", status_detail: "email_not_connected", sent_at: null },
      expect.anything()
    );
  });

  it("records a thrown send as failed rather than losing the prospect in 'sent'", async () => {
    const ledger = sendLedger();
    const result = await processOutreachSweep(
      baseDeps({
        sendEmailImpl: vi.fn(async () => {
          throw new Error("gmail 500");
        })
      })
    );
    expect(result.sent).toBe(0);
    expect(ledger.patchProspect).toHaveBeenCalledWith(
      BIZ,
      prospect().id,
      expect.objectContaining({ status: "failed", status_detail: "gmail 500", sent_at: null }),
      expect.anything()
    );
  });

  it("says so when no flow MATCHED, not merely when none exists", async () => {
    // A tenant can have other webhook flows enabled while the prospect
    // follow-through one is missing or switched off. Counting enabled flows
    // would call that fine and file nothing, silently.
    sendLedger();
    const result = await processOutreachSweep(
      baseDeps({
        processFlowEventImpl: vi.fn(async () => ({
          enqueued: 0,
          flowsEvaluated: 3,
          flowsMatched: 0
        }))
      })
    );
    expect(result.sent).toBe(1);
    expect(result.notes).toContainEqual({
      businessId: BIZ,
      note: "no flow matched, so the prospect was emailed but not filed"
    });
  });

  it("treats a matched-but-not-enqueued event as the redelivery it is", async () => {
    sendLedger();
    const result = await processOutreachSweep(
      baseDeps({
        processFlowEventImpl: vi.fn(async () => ({
          enqueued: 0,
          flowsEvaluated: 1,
          flowsMatched: 1
        }))
      })
    );
    expect(result.sent).toBe(1);
    expect(result.notes).toEqual([]);
  });

  it("registers the thread so the coworker can answer the prospect's reply", async () => {
    sendLedger();
    const deps = baseDeps();
    await processOutreachSweep(deps);
    expect(
      (deps as unknown as { rememberThreadImpl: ReturnType<typeof vi.fn> }).rememberThreadImpl
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        provider: "google",
        threadId: "thread-1",
        correspondentEmail: "info@acmehvac.com",
        sentMessageRef: "msg-1"
      }),
      expect.anything()
    );
  });

  it("sends fine when the provider reports no thread id (Microsoft)", async () => {
    sendLedger();
    const deps = baseDeps({
      sendEmailImpl: vi.fn(async () => ({
        ok: true as const,
        provider: "microsoft" as const,
        messageId: "msg-1",
        threadId: null
      }))
    });
    const result = await processOutreachSweep(deps);
    expect(result.sent).toBe(1);
    // Nothing to register, so the coworker does not own the thread. Graph
    // also never stamps the Message-ID we minted, so the log must not store
    // it: a later reply is matched on the sender address instead.
    expect(
      (deps as unknown as { rememberThreadImpl: ReturnType<typeof vi.fn> }).rememberThreadImpl
    ).not.toHaveBeenCalled();
    const logged = (
      deps as unknown as { recordEmailLogImpl: ReturnType<typeof vi.fn> }
    ).recordEmailLogImpl.mock.calls[0]?.[1] as { messageRef?: string };
    expect(logged.messageRef).toBeUndefined();
  });

  it("sends from the mailbox the owner picked for outreach", async () => {
    sendLedger({
      listActiveOutreachSettings: vi.fn(async () => [
        settings({ from_connection_id: "conn-row" })
      ])
    });
    const deps = baseDeps();
    const result = await processOutreachSweep(deps);
    expect(result.sent).toBe(1);
    const viaConnection = (
      deps as unknown as { sendFromConnectionImpl: ReturnType<typeof vi.fn> }
    ).sendFromConnectionImpl;
    expect(viaConnection).toHaveBeenCalledWith(
      BIZ,
      { provider: "google", providerConfigKey: "google-mail", connectionId: "nango-conn" },
      expect.objectContaining({ toEmail: "info@acmehvac.com" })
    );
    // The default-connection path is NOT used when a choice was stored.
    expect(
      (deps as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl
    ).not.toHaveBeenCalled();
  });

  it("sends as the configured alias, through the default mailbox and a pinned one alike", async () => {
    // Which mailbox sends and which address it sends as are separate choices,
    // so the alias has to reach the provider whichever way the mailbox was
    // resolved. Missing it on one path would make the setting appear to work
    // for a one-mailbox tenant and silently stop the day a second is pinned.
    sendLedger({
      listActiveOutreachSettings: vi.fn(async () => [
        settings({ send_as_email: "team@acmehq.com" })
      ])
    });
    const viaDefault = baseDeps();
    await processOutreachSweep(viaDefault);
    expect(
      (viaDefault as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl
    ).toHaveBeenCalledWith(BIZ, expect.objectContaining({ sendAs: "team@acmehq.com" }));

    sendLedger({
      listActiveOutreachSettings: vi.fn(async () => [
        settings({ from_connection_id: "conn-row", send_as_email: "team@acmehq.com" })
      ])
    });
    const viaPin = baseDeps();
    await processOutreachSweep(viaPin);
    expect(
      (viaPin as unknown as { sendFromConnectionImpl: ReturnType<typeof vi.fn> })
        .sendFromConnectionImpl
    ).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ connectionId: "nango-conn" }),
      expect.objectContaining({ sendAs: "team@acmehq.com" })
    );
  });

  it("passes no alias when none is configured, so the provider default is untouched", async () => {
    // Null and whitespace both mean "not set". The send path receives an
    // explicit null rather than the raw column, so a stray space in the row
    // can never become a From header.
    for (const stored of [null, "   "]) {
      sendLedger({
        listActiveOutreachSettings: vi.fn(async () => [settings({ send_as_email: stored })])
      });
      const deps = baseDeps();
      await processOutreachSweep(deps);
      expect(
        (deps as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl
      ).toHaveBeenCalledWith(BIZ, expect.objectContaining({ sendAs: null }));
    }
  });

  it("logs the alias as the sending address once the provider reports it", async () => {
    // The send result's fromEmail is the wire From, which with an alias IS the
    // alias. email_log then says what the recipient saw instead of the account
    // the connection metadata names.
    sendLedger({
      listActiveOutreachSettings: vi.fn(async () => [
        settings({ send_as_email: "team@acmehq.com" })
      ])
    });
    const deps = baseDeps({
      sendEmailImpl: vi.fn(async (_biz: string, args: { sendAs?: string | null }) => ({
        ok: true as const,
        provider: "google" as const,
        messageId: "msg-1",
        threadId: "thread-1",
        fromEmail: args.sendAs ?? "owner@acmehq.com"
      }))
    });
    await processOutreachSweep(deps);
    expect(
      (deps as unknown as { recordEmailLogImpl: ReturnType<typeof vi.fn> }).recordEmailLogImpl
    ).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ from: "team@acmehq.com" }));
  });

  it("stops the pass rather than sending from the wrong address when that mailbox is gone", async () => {
    // Never sending from an address the owner did not choose is the original
    // rule and it still holds. What changed is the shape of the refusal: this
    // used to be discovered one prospect at a time, AFTER the claim, so every
    // draft was stamped `failed`, which is terminal. A disconnected mailbox is
    // a configuration problem, and it must not eat the queue on the way to
    // being noticed.
    for (const getMailboxConnectionImpl of [
      vi.fn(async () => null),
      vi.fn(async () => ({
        id: "conn-row",
        connection_id: "nango-conn",
        provider_config_key: "google-calendar"
      }))
    ]) {
      const ledger = sendLedger({
        listActiveOutreachSettings: vi.fn(async () => [
          settings({ from_connection_id: "conn-row" })
        ])
      });
      const deps = baseDeps({ getMailboxConnectionImpl });
      const result = await processOutreachSweep(deps);
      expect(result.sent).toBe(0);
      expect(result.notes).toContainEqual({
        businessId: BIZ,
        note: "the mailbox chosen for outreach is no longer connected"
      });
      // Nothing claimed, nothing stamped, nothing sent: the drafts survive to
      // go out on the first pass after the mailbox is reconnected.
      expect(ledger.transitionProspect).not.toHaveBeenCalled();
      expect(ledger.patchProspect).not.toHaveBeenCalled();
      expect(
        (deps as unknown as { sendFromConnectionImpl: ReturnType<typeof vi.fn> })
          .sendFromConnectionImpl
      ).not.toHaveBeenCalled();
    }
  });

  it("still refuses mid-pass if the mailbox disappears after the pre-flight", async () => {
    // The pre-flight narrows this window, it does not close it: the owner can
    // disconnect between the check and the provider call. The send path keeps
    // its own guard so the race fails closed rather than quietly falling back
    // to the default address, which is the whole point of pinning one.
    const ledger = sendLedger({
      listActiveOutreachSettings: vi.fn(async () => [settings({ from_connection_id: "conn-row" })])
    });
    const getMailboxConnectionImpl = vi
      .fn()
      // The pre-flight sees it.
      .mockResolvedValueOnce({
        id: "conn-row",
        connection_id: "nango-conn",
        provider_config_key: "google-mail"
      })
      // By the time the send looks, it is gone.
      .mockResolvedValue(null);
    const result = await processOutreachSweep(baseDeps({ getMailboxConnectionImpl }));
    expect(result.sent).toBe(0);
    // Here the claim HAS happened, so the row is released the normal way.
    expect(ledger.patchProspect).toHaveBeenCalledWith(
      BIZ,
      prospect().id,
      expect.objectContaining({ status: "failed", status_detail: "email_not_connected" }),
      expect.anything()
    );
  });

  it("stops the pass when no mailbox is connected at all", async () => {
    // The commoner case, and the one that used to burn a whole queue quietly:
    // an owner who switched Prospecting on before connecting a mailbox watched
    // drafted fall and failed rise with no explanation anywhere on the page.
    const ledger = sendLedger();
    const deps = baseDeps({ resolveEmailConnectionImpl: vi.fn(async () => null) });
    const result = await processOutreachSweep(deps);
    expect(result.sent).toBe(0);
    expect(result.notes).toContainEqual({
      businessId: BIZ,
      note: "no mailbox connected to send from"
    });
    expect(ledger.transitionProspect).not.toHaveBeenCalled();
    expect(
      (deps as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl
    ).not.toHaveBeenCalled();
  });

  it("keeps the send when the flow hand-off itself fails, however it failed", async () => {
    for (const thrown of [new Error("queue down"), "queue down"]) {
      sendLedger();
      const result = await processOutreachSweep(
        baseDeps({
          processFlowEventImpl: vi.fn(async () => {
            throw thrown;
          })
        })
      );
      // The mail already went; the hand-off is bookkeeping.
      expect(result.sent).toBe(1);
      expect(result.notes).toContainEqual({
        businessId: BIZ,
        note: "flow hand-off failed: queue down"
      });
    }
  });

  it("logs the send onto email_log so it shows on the owner's Emails page", async () => {
    sendLedger();
    const deps = baseDeps();
    await processOutreachSweep(deps);
    expect(
      (deps as unknown as { recordEmailLogImpl: ReturnType<typeof vi.fn> }).recordEmailLogImpl
    ).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        businessId: BIZ,
        to: "info@acmehvac.com",
        // The default mock reports no sending address (a legacy connection
        // with bare metadata), so the log falls back to who signed the mail.
        from: "Brian",
        providerMessageId: "msg-1"
      })
    );
  });

  it("logs the real mailbox address when the send reports one", async () => {
    sendLedger();
    const deps = baseDeps({
      sendEmailImpl: vi.fn(async () => ({
        ok: true as const,
        provider: "google" as const,
        messageId: "msg-1",
        threadId: "thread-1",
        fromEmail: "brian@acmehq.com"
      }))
    });
    await processOutreachSweep(deps);
    // The address beats the signature: it is what replies actually go to.
    expect(
      (deps as unknown as { recordEmailLogImpl: ReturnType<typeof vi.fn> }).recordEmailLogImpl
    ).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ from: "brian@acmehq.com" })
    );
  });

  it("logs the business name when no sender name is configured", async () => {
    sendLedger({
      listActiveOutreachSettings: vi.fn(async () => [settings({ sender_name: null })])
    });
    const deps = baseDeps();
    await processOutreachSweep(deps);
    expect(
      (deps as unknown as { recordEmailLogImpl: ReturnType<typeof vi.fn> }).recordEmailLogImpl
    ).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ from: "New Coworker" }));
  });

  it("refuses to send a draft missing its address or pitch text", async () => {
    for (const broken of [
      prospect({ email: null }),
      prospect({ pitch_subject: "   " }),
      prospect({ pitch_body: null })
    ]) {
      const ledger = sendLedger({
        listProspectsByStatus: vi.fn(async (_b: string, statuses: string[]) =>
          statuses.includes("drafted") ? [broken] : []
        )
      });
      const deps = baseDeps();
      const result = await processOutreachSweep(deps);
      expect(result.sent).toBe(0);
      // A blank cold email is worse than none, and a silent fallback would
      // hide whatever produced the bad row.
      expect(ledger.patchProspect).toHaveBeenCalledWith(
        BIZ,
        broken.id,
        {
          status: "failed",
          status_detail: "draft is missing its address or pitch text",
          sent_at: null
        },
        expect.anything()
      );
      expect(
        (deps as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl
      ).not.toHaveBeenCalled();
    }
  });

  it("records a non-Error throw from the provider library", async () => {
    const ledger = sendLedger();
    const result = await processOutreachSweep(
      baseDeps({
        sendEmailImpl: vi.fn(async () => {
          // Some provider clients reject with a string, not an Error.
          throw "smtp said no";
        })
      })
    );
    expect(result.sent).toBe(0);
    expect(ledger.patchProspect).toHaveBeenCalledWith(
      BIZ,
      prospect().id,
      expect.objectContaining({ status: "failed", status_detail: "smtp said no" }),
      expect.anything()
    );
  });

  it("passes a phone-less prospect to the flow as the extractor's 'none' sentinel", async () => {
    // Null AND blank: a blank is the trap, since it is neither null nor 'none'
    // and would sail through the flow's gate into a phone-keyed CRM.
    for (const phone of [null, "   "]) {
      sendLedger({
        listProspectsByStatus: vi.fn(async (_b: string, statuses: string[]) =>
          statuses.includes("drafted") ? [prospect({ phone })] : []
        )
      });
      const deps = baseDeps();
      await processOutreachSweep(deps);
      const flow = (deps as unknown as { processFlowEventImpl: ReturnType<typeof vi.fn> })
        .processFlowEventImpl;
      const payload = flow.mock.calls[0][1] as { data: Record<string, string> };
      expect(payload.data.prospect_phone).toBe("none");
    }
  });
});

describe("phase 4: the follow-up sequence", () => {
  const DAY3_SENT_AT = "2026-07-20T16:00:00Z";
  const DAY10_SENT_AT = "2026-07-15T16:00:00Z";
  const PRIOR_FOLLOWUP = "2026-07-22T16:00:00Z";

  function day3Prospect(over: Partial<OutreachProspectRow> = {}) {
    return prospect({ status: "sent", sent_at: DAY3_SENT_AT, ...over });
  }

  function day10Prospect(over: Partial<OutreachProspectRow> = {}) {
    return prospect({
      id: "33333333-3333-4333-8333-333333333333",
      status: "sent",
      sent_at: DAY10_SENT_AT,
      followup_1_at: PRIOR_FOLLOWUP,
      nudged_at: PRIOR_FOLLOWUP,
      ...over
    });
  }

  function dueFor(stamp: string, rows: OutreachProspectRow[]) {
    return vi.fn(async (_b: string, stepStamp: string) => (stepStamp === stamp ? rows : []));
  }

  function nudgeLedger(over: Record<string, unknown> = {}) {
    return stubLedger({
      listProspectsDueForFollowup: dueFor("followup_1_at", [day3Prospect()]),
      ...over
    });
  }

  it("releases a follow-up claim when the suppression check cannot finish", async () => {
    const ledger = nudgeLedger({
      unsubscribedProspectBlocks: vi.fn(async () => ({
        blocked: true,
        uncertain: true,
        detail: "could not confirm this contact is not unsubscribed"
      }))
    });
    const deps = baseDeps();
    const result = await processOutreachSweep(deps);
    expect(result.nudged).toBe(0);
    expect(
      (deps as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl
    ).not.toHaveBeenCalled();
    const patch = (ledger.patchProspect as ReturnType<typeof vi.fn>).mock.calls[0][2] as {
      status?: string;
    };
    expect(patch).toMatchObject({ followup_1_at: null, nudged_at: null });
    expect(patch.status).toBeUndefined();
  });

  it("does not send a follow-up to a phone that is already unsubscribed", async () => {
    const ledger = nudgeLedger({
      unsubscribedProspectBlocks: vi.fn(async () => ({
        blocked: true,
        detail: "this phone is already unsubscribed"
      }))
    });
    const deps = baseDeps();
    const result = await processOutreachSweep(deps);
    expect(result.nudged).toBe(0);
    expect(
      (deps as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl
    ).not.toHaveBeenCalled();
    expect(ledger.patchProspect).toHaveBeenCalledWith(
      BIZ,
      prospect().id,
      expect.objectContaining({
        status: "skipped",
        status_detail: "this phone is already unsubscribed",
        followup_1_at: null
      }),
      expect.anything()
    );
  });

  it("sends the day-3 bump with a unique subject, no booking link, and the footer intact", async () => {
    const ledger = nudgeLedger();
    const deps = baseDeps();
    const result = await processOutreachSweep(deps);
    expect(result.nudged).toBe(1);
    expect(ledger.claimProspectFollowup).toHaveBeenCalledWith(
      BIZ,
      prospect().id,
      "followup_1_at",
      MONDAY_MORNING.toISOString(),
      expect.anything()
    );
    const send = (deps as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl;
    const args = send.mock.calls[0][1] as { subject: string; bodyText: string };
    expect(args.subject).toBe(followupSubjectFor(1, prospect().id, prospect().pitch_subject));
    expect(args.subject).not.toBe(prospect().pitch_subject);
    expect(args.bodyText).toContain("/api/outreach/unsubscribe?");
    expect(args.bodyText).toContain("1 Example Plaza, Phoenix AZ");
    expect(args.bodyText).toContain("Instant Form");
    expect(args.bodyText).toContain("Worth a look?");
    expect(args.bodyText).toContain("Just reply if you want to hear more.");
    expect(args.bodyText).not.toContain("grab a time");
    expect(args.bodyText.toLowerCase()).not.toMatch(/checking in|i wrote last week/);
  });

  it("sends the day-10 last bump with the booking link and a different unique subject", async () => {
    const row = day10Prospect();
    stubLedger({
      listProspectsDueForFollowup: dueFor("followup_2_at", [row])
    });
    const deps = baseDeps();
    const result = await processOutreachSweep(deps);
    expect(result.nudged).toBe(1);
    const send = (deps as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl;
    const args = send.mock.calls[0][1] as { subject: string; bodyText: string };
    expect(args.subject).toBe(followupSubjectFor(2, row.id, row.pitch_subject));
    expect(args.subject).not.toBe(row.pitch_subject);
    expect(args.bodyText).toContain("You can grab a time here: https://app.example.com/book/hq");
    expect(args.bodyText).toContain("Relevant?");
    expect(args.bodyText).not.toContain("Just reply");

    stubLedger({
      listProspectsDueForFollowup: dueFor("followup_2_at", [row])
    });
    const noLink = baseDeps({ schedulingLinkImpl: vi.fn(async () => null) });
    await processOutreachSweep(noLink);
    const plain = (noLink as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl
      .mock.calls[0][1] as { bodyText: string };
    expect(plain.bodyText).toContain("Just reply if you want to hear more.");
  });

  it("does not re-send the old day-5 slot to an already-nudged row; day-10 is still available", async () => {
    const already = day3Prospect({
      followup_1_at: PRIOR_FOLLOWUP,
      nudged_at: PRIOR_FOLLOWUP
    });
    const later = day10Prospect();
    const ledger = stubLedger({
      listProspectsDueForFollowup: dueFor("followup_2_at", [later])
    });
    const result = await processOutreachSweep(baseDeps());
    expect(result.nudged).toBe(1);
    expect(ledger.claimProspectFollowup).toHaveBeenCalledWith(
      BIZ,
      later.id,
      "followup_2_at",
      MONDAY_MORNING.toISOString(),
      expect.anything()
    );
    expect(ledger.claimProspectFollowup).not.toHaveBeenCalledWith(
      BIZ,
      already.id,
      "followup_1_at",
      expect.anything(),
      expect.anything()
    );
  });

  it("catch-up: a never-nudged row past day 10 gets only the last bump, not a stacked pair", async () => {
    const catchup = prospect({
      status: "sent",
      sent_at: DAY10_SENT_AT,
      followup_1_at: null,
      followup_2_at: null
    });
    const ledger = stubLedger({
      listProspectsDueForFollowup: dueFor("followup_2_at", [catchup])
    });
    const result = await processOutreachSweep(baseDeps());
    expect(result.nudged).toBe(1);
    expect(ledger.claimProspectFollowup).toHaveBeenCalledTimes(1);
    expect(ledger.claimProspectFollowup).toHaveBeenCalledWith(
      BIZ,
      catchup.id,
      "followup_2_at",
      MONDAY_MORNING.toISOString(),
      expect.anything()
    );
  });

  it("does not send the same prospect twice when both queries return it", async () => {
    const row = day10Prospect({ followup_1_at: null, nudged_at: null });
    const ledger = stubLedger({
      listProspectsDueForFollowup: vi.fn(async () => [row])
    });
    const result = await processOutreachSweep(baseDeps());
    expect(result.nudged).toBe(1);
    expect(ledger.claimProspectFollowup).toHaveBeenCalledTimes(1);
    expect(ledger.claimProspectFollowup).toHaveBeenCalledWith(
      BIZ,
      row.id,
      "followup_2_at",
      MONDAY_MORNING.toISOString(),
      expect.anything()
    );
  });

  it("asks day-10 then day-3, with windows that do not overlap", async () => {
    const ledger = nudgeLedger();
    await processOutreachSweep(baseDeps());
    const windows = followupDueWindows(MONDAY_MORNING);
    expect(ledger.listProspectsDueForFollowup).toHaveBeenNthCalledWith(
      1,
      BIZ,
      "followup_2_at",
      {
        sentAfterIso: windows.staleIso,
        sentBeforeIso: windows.day10Iso,
        sentAfterInclusive: true
      },
      5,
      expect.anything()
    );
    expect(ledger.listProspectsDueForFollowup).toHaveBeenNthCalledWith(
      2,
      BIZ,
      "followup_1_at",
      {
        sentAfterIso: windows.day10Iso,
        sentBeforeIso: windows.day3Iso,
        sentAfterInclusive: false
      },
      5,
      expect.anything()
    );
  });

  it("skips the day-3 query when day-10 already filled the allowance", async () => {
    const ledger = stubLedger({
      countProspectsSentSince: vi.fn(async () => 11),
      listProspectsDueForFollowup: dueFor("followup_2_at", [day10Prospect()])
    });
    await processOutreachSweep(baseDeps());
    expect(ledger.listProspectsDueForFollowup).toHaveBeenCalledTimes(1);
    expect(ledger.listProspectsDueForFollowup).toHaveBeenCalledWith(
      BIZ,
      "followup_2_at",
      expect.any(Object),
      1,
      expect.anything()
    );
  });

  it("spends only what the cap has left, and stops when first pitches used it", async () => {
    const ledger = nudgeLedger({ countProspectsSentSince: vi.fn(async () => 10) });
    await processOutreachSweep(baseDeps());
    expect(ledger.listProspectsDueForFollowup).toHaveBeenCalledWith(
      BIZ,
      "followup_2_at",
      expect.any(Object),
      2,
      expect.anything()
    );

    const exhausted = nudgeLedger({
      countProspectsSentSince: vi.fn(async () => 11),
      listProspectsByStatus: vi.fn(async (_b: string, statuses: string[]) =>
        statuses.includes("drafted") ? [prospect()] : []
      )
    });
    const result = await processOutreachSweep(baseDeps());
    expect(result.sent).toBe(1);
    expect(result.nudged).toBe(0);
    expect(exhausted.listProspectsDueForFollowup).not.toHaveBeenCalled();
  });

  it("a failed follow-up keeps the original send and frees that step to retry", async () => {
    for (const sendEmailImpl of [
      vi.fn(async () => ({ ok: false as const, detail: "email_not_connected" })),
      vi.fn(async () => {
        throw new Error("gmail 500");
      })
    ]) {
      const ledger = nudgeLedger();
      const result = await processOutreachSweep(baseDeps({ sendEmailImpl }));
      expect(result.nudged).toBe(0);
      const patch = (ledger.patchProspect as ReturnType<typeof vi.fn>).mock.calls[0][2];
      expect(patch).toMatchObject({ followup_1_at: null, nudged_at: null });
      expect(patch.status).toBeUndefined();
      expect(patch).not.toHaveProperty("sent_at");
    }
  });

  it("a failed day-10 restores nudged_at to the earlier step instead of clearing it", async () => {
    const row = day10Prospect();
    const ledger = stubLedger({
      listProspectsDueForFollowup: dueFor("followup_2_at", [row])
    });
    const result = await processOutreachSweep(
      baseDeps({
        sendEmailImpl: vi.fn(async () => ({ ok: false as const, detail: "email_not_connected" }))
      })
    );
    expect(result.nudged).toBe(0);
    const patch = (ledger.patchProspect as ReturnType<typeof vi.fn>).mock.calls[0][2];
    expect(patch).toMatchObject({
      followup_2_at: null,
      nudged_at: PRIOR_FOLLOWUP
    });
    expect(patch).not.toHaveProperty("sent_at");
  });

  it("nudges nobody outside the send window", async () => {
    const ledger = nudgeLedger();
    await processOutreachSweep(baseDeps({ now: () => MONDAY_AFTERNOON }));
    expect(ledger.listProspectsDueForFollowup).not.toHaveBeenCalled();
  });

  it("greets a nameless prospect neutrally", async () => {
    nudgeLedger({
      listProspectsDueForFollowup: dueFor("followup_1_at", [
        day3Prospect({ business_name: "  ", pitch_subject: null })
      ])
    });
    const deps = baseDeps();
    await processOutreachSweep(deps);
    const send = (deps as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl;
    const args = send.mock.calls[0][1] as { subject: string; bodyText: string };
    expect(args.bodyText).toContain("Hi there,");
    expect(args.subject).toBe(followupSubjectFor(1, prospect().id, null));
  });

  it("counts nothing when the follow-up claim is lost to another pass", async () => {
    nudgeLedger({ claimProspectFollowup: vi.fn(async () => false) });
    const deps = baseDeps();
    const result = await processOutreachSweep(deps);
    expect(result.nudged).toBe(0);
    expect(
      (deps as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl
    ).not.toHaveBeenCalled();
  });

  it("does not follow up with a prospect who already booked or advanced", async () => {
    const ledger = nudgeLedger();
    const deps = baseDeps({
      findEngagedImpl: vi.fn(async () => ({
        engaged: new Set([prospect().id]),
        readFailed: false
      }))
    });
    const result = await processOutreachSweep(deps);
    expect(result.nudged).toBe(0);
    expect(result.skipped).toBe(1);
    expect(ledger.claimProspectFollowup).not.toHaveBeenCalled();
  });

  it("retires the engaged prospect so it cannot starve the queue behind it", async () => {
    const ledger = nudgeLedger();
    const deps = baseDeps({
      findEngagedImpl: vi.fn(async () => ({
        engaged: new Set([prospect().id]),
        readFailed: false
      }))
    });
    await processOutreachSweep(deps);
    expect(ledger.patchProspect).toHaveBeenCalledWith(
      BIZ,
      prospect().id,
      expect.objectContaining({ status: "replied", replied_at: expect.any(String) }),
      expect.anything()
    );
    expect(ledger.patchProspect).not.toHaveBeenCalledWith(
      BIZ,
      prospect().id,
      expect.objectContaining({ followup_1_at: expect.anything() }),
      expect.anything()
    );
  });

  it("checks engagement BEFORE claiming, so the common case never undoes", async () => {
    const ledger = nudgeLedger();
    const findEngagedImpl = vi.fn(async () => ({
      engaged: new Set<string>(),
      readFailed: false
    }));
    await processOutreachSweep(baseDeps({ findEngagedImpl }));
    expect(findEngagedImpl).toHaveBeenCalled();
    const engagedAt = findEngagedImpl.mock.invocationCallOrder[0];
    const claimedAt = (ledger.claimProspectFollowup as ReturnType<typeof vi.fn>).mock
      .invocationCallOrder[0];
    expect(engagedAt).toBeLessThan(claimedAt);
  });

  it("holds the whole batch, and says so, when engagement cannot be read", async () => {
    const ledger = nudgeLedger();
    const deps = baseDeps({
      findEngagedImpl: vi.fn(async () => ({ engaged: new Set<string>(), readFailed: true }))
    });
    const result = await processOutreachSweep(deps);
    expect(result.nudged).toBe(0);
    expect(ledger.claimProspectFollowup).not.toHaveBeenCalled();
    expect(result.notes.some((n) => n.note.includes("held this pass's follow-ups"))).toBe(
      true
    );
  });

  it("abandons a claimed follow-up when the prospect replied, opted out, or vanished", async () => {
    for (const current of [prospect({ status: "unsubscribed" }), null]) {
      const ledger = nudgeLedger({ getProspect: vi.fn(async () => current) });
      const deps = baseDeps();
      const result = await processOutreachSweep(deps);
      expect(result.nudged).toBe(0);
      expect(
        (deps as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl
      ).not.toHaveBeenCalled();
      expect(ledger.patchProspect).toHaveBeenCalledWith(
        BIZ,
        prospect().id,
        { followup_1_at: null, nudged_at: null },
        expect.anything()
      );
    }
  });

  it("abandons a claimed day-10 without erasing the earlier step", async () => {
    const row = day10Prospect();
    const ledger = stubLedger({
      listProspectsDueForFollowup: dueFor("followup_2_at", [row]),
      getProspect: vi.fn(async () => ({ ...row, status: "unsubscribed" }))
    });
    const result = await processOutreachSweep(baseDeps());
    expect(result.nudged).toBe(0);
    expect(ledger.patchProspect).toHaveBeenCalledWith(
      BIZ,
      row.id,
      { followup_2_at: null, nudged_at: PRIOR_FOLLOWUP },
      expect.anything()
    );
  });

  it("skips a due row with no address rather than burning its step", async () => {
    const ledger = nudgeLedger({
      listProspectsDueForFollowup: dueFor("followup_1_at", [day3Prospect({ email: null })])
    });
    const deps = baseDeps();
    const result = await processOutreachSweep(deps);
    expect(result.nudged).toBe(0);
    expect(ledger.transitionProspect).not.toHaveBeenCalled();
    expect(ledger.claimProspectFollowup).not.toHaveBeenCalled();
    expect(
      (deps as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl
    ).not.toHaveBeenCalled();
  });
});

describe("sendProspectNow (the owner pressed Send in manual mode)", () => {
  function nowLedger(over: Record<string, unknown> = {}) {
    return stubLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual" })),
      getProspect: vi.fn(async () => prospect()),
      ...over
    });
  }

  it("sends through the same path the sweep uses, including the flow hand-off", async () => {
    const ledger = nowLedger();
    const deps = baseDeps();
    const result = await sendProspectNow(BIZ, prospect().id, deps);
    expect(result).toEqual({ ok: true, notes: [] });
    // Same guarded claim as the automatic path: one prospect, one email.
    expect(ledger.transitionProspect).toHaveBeenCalledWith(
      BIZ,
      prospect().id,
      "drafted",
      { status: "sent", sent_at: MONDAY_MORNING.toISOString() },
      expect.anything()
    );
    expect(
      (deps as unknown as { processFlowEventImpl: ReturnType<typeof vi.fn> }).processFlowEventImpl
    ).toHaveBeenCalled();
  });

  it("ignores the send window, because the owner chose this moment", async () => {
    nowLedger();
    const result = await sendProspectNow(
      BIZ,
      prospect().id,
      baseDeps({ now: () => MONDAY_AFTERNOON })
    );
    expect(result.ok).toBe(true);
  });

  it("still honors the daily cap, counting today's follow-ups too", async () => {
    nowLedger({
      countProspectsSentSince: vi.fn(async () => 8),
      countProspectsNudgedSince: vi.fn(async () => 4)
    });
    const deps = baseDeps();
    expect(await sendProspectNow(BIZ, prospect().id, deps)).toEqual({
      ok: false,
      reason: "cap_reached"
    });
    expect(
      (deps as unknown as { sendEmailImpl: ReturnType<typeof vi.fn> }).sendEmailImpl
    ).not.toHaveBeenCalled();
  });

  it("refuses when the business is unconfigured, or its setup is incomplete", async () => {
    nowLedger({ getOutreachSettings: vi.fn(async () => null) });
    expect(await sendProspectNow(BIZ, prospect().id, baseDeps())).toEqual({
      ok: false,
      reason: "not_configured"
    });

    nowLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual", value_prop: null }))
    });
    expect(await sendProspectNow(BIZ, prospect().id, baseDeps())).toEqual({
      ok: false,
      reason: "not_configured",
      detail: "no value proposition configured"
    });
  });

  it("refuses with tier_blocked on Starter", async () => {
    nowLedger();
    expect(
      await sendProspectNow(
        BIZ,
        prospect().id,
        baseDeps({
          getBusinessImpl: vi.fn(async () => ({
            id: BIZ,
            name: "Starter Co",
            timezone: "America/Phoenix",
            website_url: null,
            tier: "starter"
          }))
        })
      )
    ).toEqual({
      ok: false,
      reason: "tier_blocked",
      detail: "prospecting requires the Standard plan"
    });
  });

  it("refuses a prospect that is gone, already handled, or missing its text", async () => {
    nowLedger({ getProspect: vi.fn(async () => null) });
    expect(await sendProspectNow(BIZ, prospect().id, baseDeps())).toEqual({
      ok: false,
      reason: "not_found"
    });

    nowLedger({ getProspect: vi.fn(async () => prospect({ status: "sent" })) });
    expect(await sendProspectNow(BIZ, prospect().id, baseDeps())).toEqual({
      ok: false,
      reason: "not_drafted"
    });

    const ledger = nowLedger({ getProspect: vi.fn(async () => prospect({ pitch_body: null })) });
    expect(await sendProspectNow(BIZ, prospect().id, baseDeps())).toEqual({
      ok: false,
      reason: "not_drafted",
      detail: "the draft has no address or pitch text"
    });
    // Recorded, not just reported: otherwise the broken draft stays in the
    // queue and the owner can press Send on it forever.
    expect(ledger.patchProspect).toHaveBeenCalledWith(
      BIZ,
      prospect().id,
      {
        status: "failed",
        status_detail: "draft is missing its address or pitch text",
        sent_at: null
      },
      expect.anything()
    );
  });

  it("reports a send that failed, and a send with no flow to file it", async () => {
    nowLedger();
    expect(
      await sendProspectNow(
        BIZ,
        prospect().id,
        baseDeps({
          sendEmailImpl: vi.fn(async () => ({ ok: false as const, detail: "email_not_connected" }))
        })
      )
    ).toEqual({ ok: false, reason: "send_failed" });

    nowLedger();
    const noFlow = await sendProspectNow(
      BIZ,
      prospect().id,
      baseDeps({
        processFlowEventImpl: vi.fn(async () => ({
          enqueued: 0,
          flowsEvaluated: 2,
          flowsMatched: 0
        }))
      })
    );
    // The mail went; the owner is told the filing did not happen.
    expect(noFlow).toEqual({
      ok: true,
      notes: ["no flow matched, so the prospect was emailed but not filed"]
    });
  });

  it("does not send when another pass already claimed the prospect", async () => {
    nowLedger({ transitionProspect: vi.fn(async () => false) });
    expect(await sendProspectNow(BIZ, prospect().id, baseDeps())).toEqual({
      ok: false,
      reason: "send_failed"
    });
  });
});

describe("draftDomainFor (the suppression key for a draft that arrived without a Places hit)", () => {
  it("prefers the named domain, accepting a bare host or a URL, and normalizes it", () => {
    expect(draftDomainFor("AcmeHVAC.com", "info@other.com")).toBe("acmehvac.com");
    expect(draftDomainFor("https://www.acmehvac.com/contact?x=1", "info@other.com")).toBe(
      "acmehvac.com"
    );
    expect(draftDomainFor("  ", "info@acmehvac.com")).toBe("acmehvac.com");
  });

  it("falls back to the address's host", () => {
    expect(draftDomainFor(undefined, "Info@AcmeHVAC.com")).toBe("acmehvac.com");
  });

  it("refuses a shared mail host, inferred or named, and anything that is not a domain", () => {
    // Filing gmail.com would claim the ledger slot for every later
    // Gmail-hosted prospect of the tenant, so the address alone is not enough.
    expect(draftDomainFor(undefined, "bob@gmail.com")).toBeNull();
    expect(draftDomainFor("gmail.com", "bob@gmail.com")).toBeNull();
    // Matched on the brand label, so the country variants are caught too
    // (Bugbot, PR #1803): yahoo.co.uk is exactly as shared as yahoo.com.
    for (const host of ["yahoo.co.uk", "hotmail.fr", "outlook.com.br", "live.de", "btinternet.com"]) {
      expect(draftDomainFor(undefined, `bob@${host}`), host).toBeNull();
    }
    // A business whose domain merely CONTAINS a brand label is not shared.
    expect(draftDomainFor(undefined, "info@gmailrepairs.com")).toBe("gmailrepairs.com");
    expect(draftDomainFor(undefined, "not-an-email")).toBeNull();
    expect(draftDomainFor(undefined, "")).toBeNull();
    expect(draftDomainFor("localhost", "a@b")).toBeNull();
  });
});

describe("upsertProspectDraft (a connector handed us a written pitch)", () => {
  const input = {
    businessName: " Wolfgangs Cooling ",
    email: " Andrea.Martinez@TurnpointServices.com ",
    city: " Tempe AZ ",
    subject: " Wolfgangs Cooling: the customers who would rather text ",
    paragraphs: "Hi Wolfgangs Cooling,\n\n\n  I was looking you up in Tempe AZ.  \n\nWorth a quick look?\n"
  };

  function createLedger(over: Record<string, unknown> = {}) {
    return stubLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual" })),
      ...over
    });
  }

  it("writes one drafted row with the footer assembled around the caller's paragraphs", async () => {
    const ledger = createLedger();
    const deps = baseDeps();
    const result = await upsertProspectDraft(BIZ, input, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.mode).toBe("manual");
    expect(result.created).toBe(true);

    const insert = ledger.insertDraftedProspect as ReturnType<typeof vi.fn>;
    expect(insert).toHaveBeenCalledTimes(1);
    const [row, client] = insert.mock.calls[0];
    // Written through the injected client, the same one every other phase uses.
    expect(client).toBe((deps as { client: unknown }).client);
    expect(row).toMatchObject({
      business_id: BIZ,
      domain: "turnpointservices.com",
      business_name: "Wolfgangs Cooling",
      // Lowercased like the probe writes it, so the lower(email) unique index
      // and findProspectByEmail's equality read agree.
      email: "andrea.martinez@turnpointservices.com",
      phone: null,
      website: null,
      vertical: "",
      city: "Tempe AZ",
      // No probe ran, so there is no evidence: Write it again refuses honestly.
      findings: [],
      pitch_subject: "Wolfgangs Cooling: the customers who would rather text",
      pitch_paragraphs:
        "Hi Wolfgangs Cooling,\n\nI was looking you up in Tempe AZ.\n\nWorth a quick look?",
      drafted_at: MONDAY_MORNING.toISOString()
    });
    // The id is minted before the write so the unsubscribe link can name it.
    expect(row.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(row.pitch_body).toContain(`p=${row.id}`);
    expect(row.pitch_body.startsWith("Hi Wolfgangs Cooling,\n\nI was looking you up")).toBe(true);
    // The tenant default (off) decides the CTA when the caller said nothing:
    // a soft reply ask, no calendar, and no decision recorded on the row.
    expect(row.pitch_body).toContain("Just reply if you want to hear more.");
    expect(row.pitch_body).not.toContain("grab a time");
    expect(row.include_booking_link).toBeNull();
    expect(row.pitch_body).toContain("/api/outreach/unsubscribe?");
    expect(row.pitch_body).toContain("1 Example Plaza, Phoenix AZ");
    // The insert goes straight to drafted (that is insertDraftedProspect's
    // contract); nothing else in the ledger is touched.
    expect(ledger.insertProspects).not.toHaveBeenCalled();
    expect(ledger.transitionProspect).not.toHaveBeenCalled();
    expect(ledger.patchProspect).not.toHaveBeenCalled();
    expect(result.prospect.id).toBe(row.id);
  });

  it("carries the optional identity fields through, and the named domain wins", async () => {
    const ledger = createLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "auto" }))
    });
    const result = await upsertProspectDraft(
      BIZ,
      {
        ...input,
        domain: "www.wolfgangscooling.com",
        vertical: " hvac ",
        website: " https://wolfgangscooling.com ",
        phone: " (480) 555-0100 "
      },
      baseDeps()
    );
    expect(result.ok && result.mode).toBe("auto");
    const [row] = (ledger.insertDraftedProspect as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(row).toMatchObject({
      domain: "wolfgangscooling.com",
      vertical: "hvac",
      website: "https://wolfgangscooling.com",
      phone: "+14805550100"
    });
  });

  it("stores a formatted international phone as the E.164 contact key", async () => {
    const ledger = createLedger();
    await upsertProspectDraft(
      BIZ,
      { ...input, phone: "+61 415 972 868" },
      baseDeps()
    );
    const [row] = (ledger.insertDraftedProspect as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(row.phone).toBe("+61415972868");
  });

  it("stores blank optional fields as null, never as empty strings", async () => {
    // "Has a phone" must stay a single question downstream: the flow hand-off
    // gates filing on the phone, and a blank would sail through as truthy.
    const ledger = createLedger();
    await upsertProspectDraft(BIZ, { ...input, phone: "  ", website: "" }, baseDeps());
    const [row] = (ledger.insertDraftedProspect as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(row.phone).toBeNull();
    expect(row.website).toBeNull();
  });

  it("keeps an unparseable phone as given so extract can still try", async () => {
    // storedProspectPhone falls back to the trimmed raw when coerceDialableE164
    // returns null. That branch must stay covered at the 100% gate.
    const ledger = createLedger();
    await upsertProspectDraft(
      BIZ,
      { ...input, phone: "ask front desk" },
      baseDeps()
    );
    const [row] = (ledger.insertDraftedProspect as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(row.phone).toBe("ask front desk");
  });

  it("puts the booking link in this one draft when the caller asks, and records that it did", async () => {
    // Tenant default off; the connector opts this prospect in. The decision
    // is stored beside the body so a later edit or rewrite re-assembles to
    // the same answer instead of reverting to the default.
    const ledger = createLedger();
    const result = await upsertProspectDraft(BIZ, { ...input, includeBookingLink: true }, baseDeps());
    const [row] = (ledger.insertDraftedProspect as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(row.include_booking_link).toBe(true);
    expect(row.pitch_body).toContain("You can grab a time here: https://app.example.com/book/hq");
    expect(row.pitch_body).not.toContain("Just reply");
    expect(result.ok && result.prospect.include_booking_link).toBe(true);

    // The other direction too: an explicit false under a tenant whose default
    // is ON keeps the calendar out of this one email.
    const linkedTenant = createLedger({
      getOutreachSettings: vi.fn(async () =>
        settings({ mode: "manual", booking_link_on_first_touch: true })
      )
    });
    await upsertProspectDraft(BIZ, { ...input, includeBookingLink: false }, baseDeps());
    const [plain] = (linkedTenant.insertDraftedProspect as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(plain.include_booking_link).toBe(false);
    expect(plain.pitch_body).toContain("Just reply if you want to hear more.");
  });

  it("a re-pitch keeps the row's booking-link decision unless the caller supplies one", async () => {
    const existing = prospect({
      status: "drafted",
      domain: "turnpointservices.com",
      include_booking_link: true
    });
    const ledger = createLedger({
      insertDraftedProspect: vi.fn(async () => null),
      findProspectByDomain: vi.fn(async () => existing),
      findProspectByEmail: vi.fn(async () => existing)
    });
    // Unsaid means unchanged, like the phone and the website.
    await upsertProspectDraft(BIZ, input, baseDeps());
    const kept = (ledger.tryTransitionProspect as ReturnType<typeof vi.fn>).mock.calls[0][3];
    expect(kept.include_booking_link).toBe(true);
    expect(kept.pitch_body).toContain("grab a time");

    // Said, it replaces the stored decision and the body follows.
    await upsertProspectDraft(BIZ, { ...input, includeBookingLink: false }, baseDeps());
    const changed = (ledger.tryTransitionProspect as ReturnType<typeof vi.fn>).mock.calls[1][3];
    expect(changed.include_booking_link).toBe(false);
    expect(changed.pitch_body).toContain("Just reply if you want to hear more.");
  });

  it("refuses empty or oversized text before reading anything", async () => {
    const ledger = createLedger();
    expect(await upsertProspectDraft(BIZ, { ...input, subject: "  " }, baseDeps())).toEqual({
      ok: false,
      reason: "empty_text"
    });
    expect(await upsertProspectDraft(BIZ, { ...input, paragraphs: "\n\n" }, baseDeps())).toEqual({
      ok: false,
      reason: "empty_text"
    });
    expect(
      await upsertProspectDraft(
        BIZ,
        { ...input, subject: "s".repeat(MAX_EDITED_SUBJECT_CHARS + 1) },
        baseDeps()
      )
    ).toEqual({ ok: false, reason: "too_long" });
    expect(
      await upsertProspectDraft(
        BIZ,
        { ...input, paragraphs: "x".repeat(MAX_EDITED_BODY_CHARS + 1) },
        baseDeps()
      )
    ).toEqual({ ok: false, reason: "too_long" });
    expect(ledger.getOutreachSettings).not.toHaveBeenCalled();
    expect(ledger.insertDraftedProspect).not.toHaveBeenCalled();
  });

  it("refuses an address whose host cannot identify the business", async () => {
    const ledger = createLedger();
    const result = await upsertProspectDraft(BIZ, { ...input, email: "bob@gmail.com" }, baseDeps());
    expect(result).toMatchObject({ ok: false, reason: "invalid_domain" });
    expect(result.ok === false && result.detail).toMatch(/shared mail host/);
    expect(ledger.insertDraftedProspect).not.toHaveBeenCalled();
  });

  it("refuses an unconfigured or downgraded tenant, and says which", async () => {
    createLedger({ getOutreachSettings: vi.fn(async () => null) });
    expect(await upsertProspectDraft(BIZ, input, baseDeps())).toEqual({
      ok: false,
      reason: "not_configured"
    });

    createLedger();
    expect(
      await upsertProspectDraft(
        BIZ,
        input,
        baseDeps({
          getBusinessImpl: vi.fn(async () => ({
            id: BIZ,
            name: "Starter Co",
            timezone: "America/Phoenix",
            tier: "starter"
          }))
        })
      )
    ).toEqual({
      ok: false,
      reason: "tier_blocked",
      detail: "prospecting requires the Standard plan"
    });

    const ledger = createLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual", value_prop: "" }))
    });
    expect(await upsertProspectDraft(BIZ, input, baseDeps())).toEqual({
      ok: false,
      reason: "not_configured",
      detail: "no value proposition configured"
    });
    expect(ledger.insertDraftedProspect).not.toHaveBeenCalled();
  });

  describe("when the insert loses to a row already on the ledger", () => {
    const existingId = "33333333-3333-4333-8333-333333333333";
    function collided(over: Record<string, unknown> = {}) {
      return createLedger({
        insertDraftedProspect: vi.fn(async () => null),
        ...over
      });
    }

    it("re-pitches a waiting draft in place, guarded on it still being a draft", async () => {
      // An agent re-running its prospecting pass refreshes its drafts instead
      // of being told they exist. The identity fields come along, the footer
      // is re-assembled around the new paragraphs with the EXISTING row's
      // unsubscribe link, and findings are left alone (still no probe).
      const waiting = prospect({
        id: existingId,
        domain: "turnpointservices.com",
        status: "drafted",
        pitch_subject: "old subject",
        pitch_paragraphs: "old body",
        city: "Phoenix"
      });
      const ledger = collided({
        findProspectByDomain: vi.fn(async () => waiting),
        findProspectByEmail: vi.fn(async () => waiting)
      });
      const result = await upsertProspectDraft(BIZ, input, baseDeps());
      expect(result.ok && result.created).toBe(false);
      if (!result.ok) throw new Error("unreachable");
      expect(result.mode).toBe("manual");
      const transition = ledger.tryTransitionProspect as ReturnType<typeof vi.fn>;
      expect(transition).toHaveBeenCalledTimes(1);
      const [, id, fromStatus, patch] = transition.mock.calls[0];
      expect(id).toBe(existingId);
      expect(fromStatus).toBe("drafted");
      expect(patch).toMatchObject({
        business_name: "Wolfgangs Cooling",
        email: "andrea.martinez@turnpointservices.com",
        city: "Tempe AZ",
        pitch_subject: "Wolfgangs Cooling: the customers who would rather text",
        pitch_paragraphs:
          "Hi Wolfgangs Cooling,\n\nI was looking you up in Tempe AZ.\n\nWorth a quick look?",
        status: "drafted",
        status_detail: null,
        drafted_at: MONDAY_MORNING.toISOString()
      });
      expect(patch).not.toHaveProperty("findings");
      expect(patch.pitch_body).toContain(`p=${existingId}`);
      expect(patch.pitch_body).toContain("1 Example Plaza, Phoenix AZ");
      expect(result.prospect).toMatchObject({ id: existingId, city: "Tempe AZ", status: "drafted" });
      // The plain (throwing) transition is never used for a write that
      // carries the address key.
      expect(ledger.transitionProspect).not.toHaveBeenCalled();
    });

    it("keeps the stored phone, website, and vertical when the caller did not supply them", async () => {
      // A Places-discovered row already knows the prospect's phone, and that
      // phone is what lets the outreach flow file them as a contact after the
      // send. A connector re-pitching without one must not blank it (Bugbot,
      // PR #1803). The same holds for the city when the caller sent none.
      const found = prospect({
        id: existingId,
        status: "discovered",
        email: null,
        phone: "(602) 555-0100",
        website: "https://acmehvac.com",
        vertical: "hvac",
        city: "Phoenix"
      });
      const ledger = collided({ findProspectByDomain: vi.fn(async () => found) });
      await upsertProspectDraft(BIZ, { ...input, city: "" }, baseDeps());
      const [, , , patch] = (ledger.tryTransitionProspect as ReturnType<typeof vi.fn>).mock.calls[0];
      for (const key of ["phone", "website", "vertical", "city"]) {
        expect(patch, key).not.toHaveProperty(key);
      }
      // And when the caller DID supply them, they win.
      collided({ findProspectByDomain: vi.fn(async () => found) });
      const ledger2 = stubLedger({
        getOutreachSettings: vi.fn(async () => settings({ mode: "manual" })),
        insertDraftedProspect: vi.fn(async () => null),
        findProspectByDomain: vi.fn(async () => found)
      });
      await upsertProspectDraft(
        BIZ,
        { ...input, phone: "(480) 555-0199", website: "https://new.example", vertical: "plumbing" },
        baseDeps()
      );
      const [, , , patch2] = (ledger2.tryTransitionProspect as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(patch2).toMatchObject({
        phone: "+14805550199",
        website: "https://new.example",
        vertical: "plumbing",
        city: "Tempe AZ"
      });
    });

    it("also claims a discovered row the sweep has not written to yet", async () => {
      // Discovered means the sweep found the domain and would probe it next.
      // The agent's pitch wins the row the same way the sweep's would: a
      // guarded transition from the status just read.
      const found = prospect({ id: existingId, status: "discovered", email: null, pitch_body: null });
      const ledger = collided({ findProspectByDomain: vi.fn(async () => found) });
      const result = await upsertProspectDraft(BIZ, input, baseDeps());
      expect(result.ok && result.created).toBe(false);
      const [, , fromStatus] = (ledger.tryTransitionProspect as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(fromStatus).toBe("discovered");
    });

    it("finds the row by address when the domain is new to the ledger", async () => {
      const byEmail = prospect({ id: existingId, domain: "other.com", status: "drafted" });
      const ledger = collided({ findProspectByEmail: vi.fn(async () => byEmail) });
      expect((await upsertProspectDraft(BIZ, input, baseDeps())).ok).toBe(true);
      expect((ledger.tryTransitionProspect as ReturnType<typeof vi.fn>).mock.calls[0][1]).toBe(existingId);
    });

    it("saves nothing when the suppression check cannot finish", async () => {
      const ledger = createLedger({
        unsubscribedProspectBlocks: vi.fn(async () => ({
          blocked: true,
          uncertain: true,
          detail: "could not confirm this contact is not unsubscribed"
        }))
      });
      expect(
        await upsertProspectDraft(BIZ, { ...input, phone: "(602) 555-0100" }, baseDeps())
      ).toEqual({
        ok: false,
        reason: "unavailable",
        detail: "could not confirm this contact is not unsubscribed"
      });
      expect(ledger.insertDraftedProspect).not.toHaveBeenCalled();
    });

    it("refuses a new draft when that email or phone is already unsubscribed", async () => {
      const ledger = createLedger({
        unsubscribedProspectBlocks: vi.fn(async () => ({
          blocked: true,
          detail: "this phone is already unsubscribed"
        }))
      });
      expect(
        await upsertProspectDraft(BIZ, { ...input, phone: "(602) 555-0100" }, baseDeps())
      ).toEqual({
        ok: false,
        reason: "duplicate",
        detail: "this phone is already unsubscribed"
      });
      expect(ledger.insertDraftedProspect).not.toHaveBeenCalled();
    });

    it("never writes over a prospect that is past the draft stage, and names the status", async () => {
      // The ledger doing its job: sent, replied, skipped, unsubscribed, and
      // failed are things that happened, and a re-pitch would be a second
      // cold email to somebody who already heard from us or said stop.
      for (const status of ["sent", "replied", "booked", "unsubscribed", "skipped", "failed"] as const) {
        const ledger = collided({
          findProspectByDomain: vi.fn(async () => prospect({ id: existingId, domain: "acmehvac.com", status }))
        });
        expect(await upsertProspectDraft(BIZ, input, baseDeps())).toEqual({
          ok: false,
          reason: "duplicate",
          detail: `acmehvac.com is already ${status}`
        });
        expect(ledger.tryTransitionProspect).not.toHaveBeenCalled();
      }
    });

    it("refuses when the domain and the address belong to two different prospects", async () => {
      const ledger = collided({
        findProspectByDomain: vi.fn(async () => prospect({ id: existingId, status: "drafted" })),
        findProspectByEmail: vi.fn(async () =>
          prospect({ id: "44444444-4444-4444-8444-444444444444", status: "drafted" })
        )
      });
      expect(await upsertProspectDraft(BIZ, input, baseDeps())).toEqual({
        ok: false,
        reason: "duplicate",
        detail: "turnpointservices.com and andrea.martinez@turnpointservices.com already belong to two different prospects"
      });
      expect(ledger.tryTransitionProspect).not.toHaveBeenCalled();
    });

    it("reports the ledger changing underneath: a vanished row, a claim lost mid-write, or an address taken mid-write", async () => {
      collided();
      expect(await upsertProspectDraft(BIZ, input, baseDeps())).toEqual({
        ok: false,
        reason: "duplicate",
        detail: "the ledger changed underneath, retry"
      });

      // The sweep sent the draft (or probed and retired the discovered row)
      // between the read and the write; the guarded transition matches no
      // row and the pitch is dropped rather than written over a sent mail.
      collided({
        findProspectByDomain: vi.fn(async () => prospect({ id: existingId, domain: "acmehvac.com", status: "drafted" })),
        tryTransitionProspect: vi.fn(async () => "stale" as const)
      });
      expect(await upsertProspectDraft(BIZ, input, baseDeps())).toEqual({
        ok: false,
        reason: "duplicate",
        detail: "acmehvac.com changed while being updated"
      });

      // Another row of the business took the address between the read and
      // the write. The unique index refuses the update, and that is a
      // refusal to report, not a 500 (Bugbot, PR #1803).
      collided({
        findProspectByDomain: vi.fn(async () => prospect({ id: existingId, domain: "acmehvac.com", status: "drafted" })),
        tryTransitionProspect: vi.fn(async () => "conflict" as const)
      });
      expect(await upsertProspectDraft(BIZ, input, baseDeps())).toEqual({
        ok: false,
        reason: "duplicate",
        detail: "andrea.martinez@turnpointservices.com already belongs to another prospect"
      });
    });
  });
});

describe("editProspectDraft and regenerateProspectDraft (the owner reworked a draft)", () => {
  function draftLedger(over: Record<string, unknown> = {}) {
    return stubLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual" })),
      getProspect: vi.fn(async () => prospect()),
      ...over
    });
  }

  it("keeps the owner's words and re-assembles the footer around them", async () => {
    // The point of the whole split: an edit box that cannot delete the
    // unsubscribe link or the postal address, because it never held them.
    const ledger = draftLedger();
    const result = await editProspectDraft(
      BIZ,
      prospect().id,
      { subject: "  A subject the owner wrote  ", paragraphs: "Hi there,\n\nMy own pitch." },
      baseDeps()
    );
    expect(result.ok).toBe(true);
    const patch = (ledger.transitionProspect as ReturnType<typeof vi.fn>).mock.calls[0][3];
    expect(patch.pitch_subject).toBe("A subject the owner wrote");
    expect(patch.pitch_paragraphs).toBe("Hi there,\n\nMy own pitch.");
    expect(patch.pitch_body).toContain("My own pitch.");
    expect(patch.pitch_body).toContain("/api/outreach/unsubscribe?");
    expect(patch.pitch_body).toContain("1 Example Plaza, Phoenix AZ");
    // Guarded on it still being a draft, exactly like Send and Skip.
    expect((ledger.transitionProspect as ReturnType<typeof vi.fn>).mock.calls[0][2]).toBe("drafted");
    // No decision about the link was made, so none is recorded and the tenant
    // default (off) decides the CTA.
    expect(patch.include_booking_link).toBeNull();
    expect(patch.pitch_body).toContain("Just reply if you want to hear more.");
    expect(result.ok && result.prospect.include_booking_link).toBeNull();
  });

  it("keeps the draft's own booking-link decision unless the edit says otherwise", async () => {
    // A connector marked this draft for the link. The dashboard's Save draft
    // passes no flag, and must not quietly undo that mark by re-saving text.
    const marked = draftLedger({
      getProspect: vi.fn(async () => prospect({ include_booking_link: true }))
    });
    await editProspectDraft(BIZ, prospect().id, { subject: "s", paragraphs: "Hi." }, baseDeps());
    const kept = (marked.transitionProspect as ReturnType<typeof vi.fn>).mock.calls[0][3];
    expect(kept.include_booking_link).toBe(true);
    expect(kept.pitch_body).toContain("You can grab a time here: https://app.example.com/book/hq");

    // An explicit false takes the link out and records the decision.
    await editProspectDraft(
      BIZ,
      prospect().id,
      { subject: "s", paragraphs: "Hi.", includeBookingLink: false },
      baseDeps()
    );
    const removed = (marked.transitionProspect as ReturnType<typeof vi.fn>).mock.calls[1][3];
    expect(removed.include_booking_link).toBe(false);
    expect(removed.pitch_body).not.toContain("grab a time");

    // An explicit null hands the draft back to the tenant default.
    await editProspectDraft(
      BIZ,
      prospect().id,
      { subject: "s", paragraphs: "Hi.", includeBookingLink: null },
      baseDeps()
    );
    const reset = (marked.transitionProspect as ReturnType<typeof vi.fn>).mock.calls[2][3];
    expect(reset.include_booking_link).toBeNull();
    expect(reset.pitch_body).toContain("Just reply if you want to hear more.");

    // And true on a row that had no decision adds the link.
    const unmarked = draftLedger();
    await editProspectDraft(
      BIZ,
      prospect().id,
      { subject: "s", paragraphs: "Hi.", includeBookingLink: true },
      baseDeps()
    );
    const added = (unmarked.transitionProspect as ReturnType<typeof vi.fn>).mock.calls[0][3];
    expect(added.include_booking_link).toBe(true);
    expect(added.pitch_body).toContain("grab a time");
  });

  it("normalizes ragged spacing into paragraphs", async () => {
    const ledger = draftLedger();
    await editProspectDraft(
      BIZ,
      prospect().id,
      { subject: "s", paragraphs: "One.\n\n\n   \n\nTwo.   \n\n" },
      baseDeps()
    );
    const patch = (ledger.transitionProspect as ReturnType<typeof vi.fn>).mock.calls[0][3];
    expect(patch.pitch_paragraphs).toBe("One.\n\nTwo.");
  });

  it("refuses an empty draft or one longer than a cold email should be", async () => {
    const ledger = draftLedger();
    for (const edit of [
      { subject: "  ", paragraphs: "text" },
      { subject: "s", paragraphs: "   " }
    ]) {
      expect(await editProspectDraft(BIZ, prospect().id, edit, baseDeps())).toEqual({
        ok: false,
        reason: "empty_text"
      });
    }
    expect(
      await editProspectDraft(
        BIZ,
        prospect().id,
        { subject: "s", paragraphs: "x".repeat(MAX_EDITED_BODY_CHARS + 1) },
        baseDeps()
      )
    ).toEqual({ ok: false, reason: "too_long" });
    expect(
      await editProspectDraft(
        BIZ,
        prospect().id,
        { subject: "s".repeat(MAX_EDITED_SUBJECT_CHARS + 1), paragraphs: "text" },
        baseDeps()
      )
    ).toEqual({ ok: false, reason: "too_long" });
    // Refused before any write: a bad edit must not touch the ledger.
    expect(ledger.transitionProspect).not.toHaveBeenCalled();
  });

  it("counts text made only of blank lines as empty, before it can be split away", async () => {
    // The failure this guards: text that is truthy on the way in but splits to
    // no paragraphs would save a pitch that is only CTA, signature, and
    // footer, and it would still be sendable. The trim runs first, so every
    // shape of blank line is refused here rather than emptied later.
    const ledger = draftLedger();
    for (const paragraphs of ["\n\n", "  \n\n  ", "\n \n \n", "\r\n\r\n", "\t\n\n\t"]) {
      expect(
        await editProspectDraft(BIZ, prospect().id, { subject: "s", paragraphs }, baseDeps())
      ).toEqual({ ok: false, reason: "empty_text" });
    }
    expect(ledger.transitionProspect).not.toHaveBeenCalled();
  });

  it("never writes a draft whose paragraphs are empty", async () => {
    // The invariant stated as an assertion on the write itself, so it holds
    // however the text arrived.
    const ledger = draftLedger();
    await editProspectDraft(
      BIZ,
      prospect().id,
      { subject: "s", paragraphs: "\n\n  Still something to say.  \n\n" },
      baseDeps()
    );
    const patch = (ledger.transitionProspect as ReturnType<typeof vi.fn>).mock.calls[0][3];
    expect(patch.pitch_paragraphs).toBe("Still something to say.");
    expect(patch.pitch_body.startsWith("Still something to say.")).toBe(true);
  });

  it("refuses a prospect that is gone, no longer a draft, or claimed mid-edit", async () => {
    draftLedger({ getProspect: vi.fn(async () => null) });
    expect(
      await editProspectDraft(BIZ, prospect().id, { subject: "s", paragraphs: "p" }, baseDeps())
    ).toEqual({ ok: false, reason: "not_found" });

    draftLedger({ getProspect: vi.fn(async () => prospect({ status: "sent" })) });
    expect(
      await editProspectDraft(BIZ, prospect().id, { subject: "s", paragraphs: "p" }, baseDeps())
    ).toEqual({ ok: false, reason: "not_drafted" });

    // The queue can be minutes stale: the sweep may have sent this prospect
    // between the read and the write, and the guarded update is what catches
    // it. Rewriting the stored copy of a mail already in someone's inbox
    // would make the ledger disagree with reality.
    draftLedger({ transitionProspect: vi.fn(async () => false) });
    expect(
      await editProspectDraft(BIZ, prospect().id, { subject: "s", paragraphs: "p" }, baseDeps())
    ).toEqual({ ok: false, reason: "not_drafted" });
  });

  it("refuses an unconfigured or downgraded tenant, and says which", async () => {
    draftLedger({ getOutreachSettings: vi.fn(async () => null) });
    expect(await regenerateProspectDraft(BIZ, prospect().id, baseDeps())).toEqual({
      ok: false,
      reason: "not_configured"
    });

    draftLedger();
    expect(
      await regenerateProspectDraft(
        BIZ,
        prospect().id,
        baseDeps({ getBusinessImpl: vi.fn(async () => null) })
      )
    ).toEqual({ ok: false, reason: "not_configured", detail: "business row is gone" });

    draftLedger();
    expect(
      await regenerateProspectDraft(
        BIZ,
        prospect().id,
        baseDeps({
          getBusinessImpl: vi.fn(async () => ({
            id: BIZ,
            name: "Starter Co",
            timezone: "America/Phoenix",
            website_url: null,
            tier: "starter"
          }))
        })
      )
    ).toEqual({
      ok: false,
      reason: "tier_blocked",
      detail: "prospecting requires the Standard plan"
    });
  });

  it("writes the pitch again from the stored findings, without re-probing", async () => {
    const probeSiteImpl = vi.fn(async () => {
      throw new Error("regenerate must not fetch the prospect's site");
    });
    const polishImpl = vi.fn(async () => ["Hi Acme HVAC,", "A second attempt."]);
    const ledger = draftLedger();
    const result = await regenerateProspectDraft(
      BIZ,
      prospect().id,
      baseDeps({ polishImpl, probeSiteImpl })
    );
    expect(result.ok).toBe(true);
    expect(probeSiteImpl).not.toHaveBeenCalled();
    const patch = (ledger.transitionProspect as ReturnType<typeof vi.fn>).mock.calls[0][3];
    expect(patch.pitch_paragraphs).toBe("Hi Acme HVAC,\n\nA second attempt.");
    expect(patch.pitch_body).toContain("A second attempt.");
    expect(patch.pitch_body).toContain("/api/outreach/unsubscribe?");
    // The polish pass never sees the footer, on this path either.
    expect((polishImpl.mock.calls[0] as unknown as [string, string[]])[1].join("\n")).not.toContain(
      "unsubscribe"
    );
    // No decision on the row, so the tenant default (off) decides the CTA.
    expect(patch.include_booking_link).toBeNull();
    expect(patch.pitch_body).toContain("Just reply if you want to hear more.");
  });

  it("rewrites the words, not the booking-link decision", async () => {
    // "Again" is about the wording. A draft marked for the link keeps the
    // link through a rewrite, under a tenant whose default is off.
    const ledger = draftLedger({
      getProspect: vi.fn(async () => prospect({ include_booking_link: true }))
    });
    const result = await regenerateProspectDraft(BIZ, prospect().id, baseDeps());
    expect(result.ok).toBe(true);
    const patch = (ledger.transitionProspect as ReturnType<typeof vi.fn>).mock.calls[0][3];
    expect(patch.include_booking_link).toBe(true);
    expect(patch.pitch_body).toContain("You can grab a time here: https://app.example.com/book/hq");
  });

  it("refuses to rewrite a draft with nothing checkable left to say", async () => {
    // The row was pitchable when it was drafted, but the finding vocabulary
    // can change under a stored row, and a vague compliment is spam whatever
    // the footer says.
    draftLedger({ getProspect: vi.fn(async () => prospect({ findings: [] })) });
    expect(await regenerateProspectDraft(BIZ, prospect().id, baseDeps())).toEqual({
      ok: false,
      reason: "not_pitchable"
    });

    draftLedger({
      getProspect: vi.fn(async () => prospect({ findings: null as never }))
    });
    expect(await regenerateProspectDraft(BIZ, prospect().id, baseDeps())).toEqual({
      ok: false,
      reason: "not_pitchable"
    });
  });

  it("cannot be lost to a claim race either", async () => {
    draftLedger({ transitionProspect: vi.fn(async () => false) });
    expect(await regenerateProspectDraft(BIZ, prospect().id, baseDeps())).toEqual({
      ok: false,
      reason: "not_drafted"
    });
  });
});

describe("recordOutreachEmailLog", () => {
  it("writes the outbound row", async () => {
    const insert = vi.fn(async (_row: { body_preview: string }) => ({ error: null }));
    const client = { from: vi.fn(() => ({ insert })) } as never;
    await recordOutreachEmailLog(client, {
      businessId: BIZ,
      to: "info@acmehvac.com",
      from: "Brian",
      subject: "s",
      body: "b".repeat(600),
      providerMessageId: "msg-1"
    });
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        business_id: BIZ,
        direction: "outbound",
        source: "owner_mailbox",
        provider_message_id: "msg-1"
      })
    );
    expect(insert.mock.calls[0][0]).not.toHaveProperty("thread_id");
    expect(insert.mock.calls[0][0]).not.toHaveProperty("message_ref");
    // Only a preview is logged, matching the flow worker's own email_log write.
    expect(insert.mock.calls[0][0].body_preview).toHaveLength(500);
  });

  it("stores the provider thread and the RFC message id when the send has them", async () => {
    const insert = vi.fn(async () => ({ error: null }));
    const client = { from: vi.fn(() => ({ insert })) } as never;
    await recordOutreachEmailLog(client, {
      businessId: BIZ,
      to: "info@acmehvac.com",
      from: "Brian",
      subject: "s",
      body: "hello",
      providerMessageId: "msg-1",
      threadId: " thread-9 ",
      messageRef: " <outreach.abc@example.com> "
    });
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        thread_id: "thread-9",
        message_ref: "<outreach.abc@example.com>"
      })
    );
  });

  it("never throws when the log write fails: the mail has already gone", async () => {
    const insert = vi.fn(async () => ({ error: { message: "log table down" } }));
    const client = { from: vi.fn(() => ({ insert })) } as never;
    await expect(
      recordOutreachEmailLog(client, {
        businessId: BIZ,
        to: "a@b.com",
        from: "Brian",
        subject: "s",
        body: "b",
        providerMessageId: null
      })
    ).resolves.toBeUndefined();
  });
});

describe("rewriteAllProspectDrafts (Write it again, for every waiting draft)", () => {
  /** The drafts a run has not reached yet, in the order the cursor hands them over. */
  function queue(n: number, over: Partial<OutreachProspectRow> = {}): OutreachProspectRow[] {
    return Array.from({ length: n }, (_, i) =>
      prospect({ id: `p-${i}`, business_name: `Prospect ${i}`, ...over })
    );
  }

  it("rewrites the batch, hands back a cursor, and reports what is left", async () => {
    const ledger = stubLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual" })),
      listProspectsToRewrite: vi.fn(async () => queue(3)),
      countProspectsToRewrite: vi.fn(async () => 140)
    });
    const result = await rewriteAllProspectDrafts(BIZ, {}, baseDeps());
    expect(result).toEqual({
      ok: true,
      // The run's own clock, so every later batch reads the same slice
      // boundary rather than a moving "now".
      startedAt: MONDAY_MORNING.toISOString(),
      rewritten: 3,
      skipped: 0,
      remaining: 140
    });
    expect(ledger.listProspectsToRewrite).toHaveBeenCalledWith(
      BIZ,
      MONDAY_MORNING.toISOString(),
      REWRITE_BATCH_SIZE,
      expect.anything()
    );
    // Three drafts rewritten means three guarded writes, each still keyed on
    // the row being a draft.
    const writes = (ledger.transitionProspect as ReturnType<typeof vi.fn>).mock.calls;
    expect(writes).toHaveLength(3);
    expect(writes.map((c) => c[1])).toEqual(["p-0", "p-1", "p-2"]);
    expect(writes.every((c) => c[2] === "drafted")).toBe(true);
  });

  it("writes the same email the single-draft button writes", async () => {
    // The two buttons share one composer on purpose: a bulk rewrite that
    // produced a subtly different email from the one the owner previewed by
    // pressing Write it again on a single draft would be the worst kind of
    // surprise, since it lands on every draft at once.
    stubLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual" })),
      listProspectsToRewrite: vi.fn(async () => [prospect()])
    });
    const bulk = await rewriteAllProspectDrafts(BIZ, {}, baseDeps());
    const bulkPatch = (
      (await import("@/lib/outreach/db")).transitionProspect as ReturnType<typeof vi.fn>
    ).mock.calls[0][3];
    expect(bulk.ok).toBe(true);

    stubLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual" })),
      getProspect: vi.fn(async () => prospect())
    });
    const single = await regenerateProspectDraft(BIZ, prospect().id, baseDeps());
    expect(single).toEqual({ ok: true, prospect: bulkPatch });
  });

  it("picks up the settings the owner just changed, which is the whole point", async () => {
    // The drafts outlive the settings that produced them. Change the offer and
    // the queue still holds the old wording until something rewrites it.
    stubLedger({
      getOutreachSettings: vi.fn(async () =>
        settings({ mode: "manual", value_prop: "We give you an AI coworker.", sender_name: "Bri" })
      ),
      listProspectsToRewrite: vi.fn(async () => [prospect()])
    });
    await rewriteAllProspectDrafts(BIZ, {}, baseDeps());
    const patch = (
      (await import("@/lib/outreach/db")).transitionProspect as ReturnType<typeof vi.fn>
    ).mock.calls[0][3];
    expect(patch.pitch_paragraphs).toContain("We give you an AI coworker.");
    expect(patch.pitch_body).toContain("Bri");
    // Still no footer inside the editable paragraphs, and still assembled
    // around them.
    expect(patch.pitch_paragraphs).not.toContain("/api/outreach/unsubscribe?");
    expect(patch.pitch_body).toContain("/api/outreach/unsubscribe?");
  });

  it("re-composes from the stored findings, so a bulk press never re-probes anyone", async () => {
    // A button that fetches a few hundred strangers' websites on one click is a
    // different thing from a button that rewrites a few hundred emails.
    const probeSiteImpl = vi.fn(async () => ({ reachable: false as const, failure: "no" }));
    stubLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual" })),
      listProspectsToRewrite: vi.fn(async () => queue(5))
    });
    await rewriteAllProspectDrafts(BIZ, {}, baseDeps({ probeSiteImpl }));
    expect(probeSiteImpl).not.toHaveBeenCalled();
  });

  it("carries the caller's cursor instead of starting a fresh slice each batch", async () => {
    // Without this, batch two would re-read the rows batch one just stamped,
    // and a long queue would never finish.
    const ledger = stubLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual" })),
      listProspectsToRewrite: vi.fn(async () => [])
    });
    const since = "2026-08-19T05:09:13.000Z";
    const result = await rewriteAllProspectDrafts(BIZ, { since }, baseDeps());
    expect(result).toEqual({ ok: true, startedAt: since, rewritten: 0, skipped: 0, remaining: 0 });
    expect(ledger.listProspectsToRewrite).toHaveBeenCalledWith(
      BIZ,
      since,
      REWRITE_BATCH_SIZE,
      expect.anything()
    );
  });

  it("stamps a draft it cannot rewrite, so the cursor cannot stall on it", async () => {
    // A row whose findings no longer say anything checkable is left as it is,
    // but it still sits before the cursor. Without the stamp every later batch
    // would read the same row back and the loop would never end.
    const ledger = stubLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual" })),
      listProspectsToRewrite: vi.fn(async () => [prospect({ id: "p-stuck", findings: [] })])
    });
    expect(await rewriteAllProspectDrafts(BIZ, {}, baseDeps())).toEqual({
      ok: true,
      startedAt: MONDAY_MORNING.toISOString(),
      rewritten: 0,
      skipped: 1,
      remaining: 0
    });
    const writes = (ledger.transitionProspect as ReturnType<typeof vi.fn>).mock.calls;
    expect(writes).toHaveLength(1);
    // Nothing but the timestamp, and still guarded on the row being a draft.
    expect(writes[0][1]).toBe("p-stuck");
    expect(writes[0][2]).toBe("drafted");
    expect(writes[0][3]).toEqual({});
  });

  it("counts a draft that stopped being one as skipped, and does not touch it again", async () => {
    // The sweep can send a draft between the batch read and the batch write.
    // The guarded write reports that, and there is nothing to stamp: a sent row
    // is no longer in the cursor's window at all.
    const ledger = stubLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual" })),
      listProspectsToRewrite: vi.fn(async () => [prospect()]),
      transitionProspect: vi.fn(async () => false)
    });
    expect(await rewriteAllProspectDrafts(BIZ, {}, baseDeps())).toMatchObject({
      ok: true,
      rewritten: 0,
      skipped: 1
    });
    expect((ledger.transitionProspect as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });

  it("refuses an unconfigured or downgraded tenant before spending a single model call", async () => {
    stubLedger({ getOutreachSettings: vi.fn(async () => null) });
    expect(await rewriteAllProspectDrafts(BIZ, {}, baseDeps())).toEqual({
      ok: false,
      reason: "not_configured"
    });

    const ledger = stubLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual" })),
      listProspectsToRewrite: vi.fn(async () => queue(3))
    });
    const polishImpl = vi.fn(async (_biz: string, paragraphs: string[]) => paragraphs);
    expect(
      await rewriteAllProspectDrafts(
        BIZ,
        {},
        baseDeps({
          polishImpl,
          getBusinessImpl: vi.fn(async () => ({
            id: BIZ,
            name: "Starter Co",
            timezone: "America/Phoenix",
            website_url: null,
            tier: "starter"
          }))
        })
      )
    ).toEqual({
      ok: false,
      reason: "tier_blocked",
      detail: "prospecting requires the Standard plan"
    });
    // A bulk press is the expensive one to get wrong: the tier gate runs before
    // the queue is even read.
    expect(ledger.listProspectsToRewrite).not.toHaveBeenCalled();
    expect(polishImpl).not.toHaveBeenCalled();

    stubLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual", postal_address: null }))
    });
    expect(await rewriteAllProspectDrafts(BIZ, {}, baseDeps())).toEqual({
      ok: false,
      reason: "not_configured",
      detail: "no postal address configured"
    });
  });
});

describe("sendProspectNow with no mailbox (the owner pressed Send too early)", () => {
  it("refuses without touching the draft", async () => {
    // One press used to claim the draft, fail the send, and stamp it `failed`,
    // which is terminal: the owner lost the draft as well as the send, and the
    // fix (connect a mailbox) could not bring it back.
    const ledger = stubLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual" })),
      getProspect: vi.fn(async () => prospect())
    });
    const result = await sendProspectNow(
      BIZ,
      prospect().id,
      baseDeps({ resolveEmailConnectionImpl: vi.fn(async () => null) })
    );
    expect(result).toEqual({
      ok: false,
      reason: "no_mailbox",
      detail: "no mailbox connected to send from"
    });
    expect(ledger.transitionProspect).not.toHaveBeenCalled();
    expect(ledger.patchProspect).not.toHaveBeenCalled();
  });
});

describe("sendDraftsNow (the owner pressed Send all)", () => {
  function sendable(n: number): OutreachProspectRow[] {
    return Array.from({ length: n }, (_, i) => prospect({ id: `s-${i}` }));
  }

  it("sends inside today's cap and reports what is left over", async () => {
    // "All" cannot mean all: a few hundred cold emails leaving one mailbox in
    // a burst is how a sending domain gets rate limited, and the cap is the
    // tenant's own rule. It is enforced, and the leftover is reported rather
    // than silently dropped.
    stubLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual", daily_cap: 3 })),
      listProspectsByStatus: vi.fn(async () => sendable(3)),
      countProspectsSentSince: vi.fn(async () => 1),
      countProspectsByStatus: vi.fn(async () => 20)
    });
    const result = await sendDraftsNow(BIZ, baseDeps());
    expect(result).toMatchObject({ ok: true, sent: 3, remaining: 20, allowanceLeft: 0 });
  });

  it("counts follow-ups against the same allowance, because a nudge is cold mail too", async () => {
    stubLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual", daily_cap: 5 })),
      listProspectsByStatus: vi.fn(async () => []),
      countProspectsSentSince: vi.fn(async () => 2),
      countProspectsNudgedSince: vi.fn(async () => 3)
    });
    const result = await sendDraftsNow(BIZ, baseDeps());
    expect(result).toMatchObject({ ok: true, sent: 0, allowanceLeft: 0 });
  });

  it("sends nothing at all once the cap is spent, without claiming a single draft", async () => {
    const ledger = stubLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual", daily_cap: 2 })),
      listProspectsByStatus: vi.fn(async () => sendable(5)),
      countProspectsSentSince: vi.fn(async () => 2)
    });
    expect(await sendDraftsNow(BIZ, baseDeps())).toMatchObject({ ok: true, sent: 0 });
    // Not even read: over the cap there is nothing to do, and claiming a row
    // it cannot send would strand it.
    expect(ledger.listProspectsByStatus).not.toHaveBeenCalled();
  });

  it("caps one request at the batch size, so the caller loops instead of timing out", async () => {
    const ledger = stubLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual", daily_cap: 200 })),
      listProspectsByStatus: vi.fn(async () => [])
    });
    await sendDraftsNow(BIZ, baseDeps());
    expect(ledger.listProspectsByStatus).toHaveBeenCalledWith(
      BIZ,
      ["drafted"],
      SEND_NOW_BATCH,
      expect.anything()
    );
  });

  it("ignores the send window, because the owner is choosing this moment", async () => {
    // The single Send button beside each draft ignores it for the same reason.
    stubLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual" })),
      listProspectsByStatus: vi.fn(async () => sendable(1))
    });
    const result = await sendDraftsNow(BIZ, baseDeps({ now: () => MONDAY_AFTERNOON }));
    expect(result).toMatchObject({ ok: true, sent: 1 });
  });

  it("carries the send's own notes back, so a filed-nowhere prospect is visible", async () => {
    // The mail went out but no flow matched it, so nothing filed the prospect
    // and nobody was told. That is the note the sweep already records, and a
    // manual press must not swallow it just because there is no cron log to
    // read afterwards.
    stubLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual" })),
      listProspectsByStatus: vi.fn(async () => sendable(1))
    });
    const result = await sendDraftsNow(
      BIZ,
      baseDeps({
        processFlowEventImpl: vi.fn(async () => ({
          enqueued: 0,
          flowsEvaluated: 1,
          flowsMatched: 0
        }))
      })
    );
    expect(result).toMatchObject({ ok: true, sent: 1 });
    expect(result.ok && result.notes).toEqual([
      "no flow matched, so the prospect was emailed but not filed"
    ]);
  });

  it("refuses before claiming anything when there is no mailbox, or no plan", async () => {
    const ledger = stubLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual" })),
      listProspectsByStatus: vi.fn(async () => sendable(3))
    });
    expect(
      await sendDraftsNow(BIZ, baseDeps({ resolveEmailConnectionImpl: vi.fn(async () => null) }))
    ).toEqual({
      ok: false,
      reason: "no_mailbox",
      detail: "no mailbox connected to send from"
    });
    expect(ledger.listProspectsByStatus).not.toHaveBeenCalled();

    stubLedger({ getOutreachSettings: vi.fn(async () => null) });
    expect(await sendDraftsNow(BIZ, baseDeps())).toEqual({ ok: false, reason: "not_configured" });

    stubLedger({ getOutreachSettings: vi.fn(async () => settings({ mode: "manual" })) });
    expect(
      await sendDraftsNow(
        BIZ,
        baseDeps({
          getBusinessImpl: vi.fn(async () => ({
            id: BIZ,
            name: "Starter Co",
            timezone: "America/Phoenix",
            website_url: null,
            tier: "starter"
          }))
        })
      )
    ).toEqual({
      ok: false,
      reason: "tier_blocked",
      detail: "prospecting requires the Standard plan"
    });

    // Classified by the discriminant, not by matching the note's wording: a
    // config gap is not a plan problem, and telling a paying tenant to upgrade
    // over a missing footer address would be the wrong instruction entirely.
    stubLedger({
      getOutreachSettings: vi.fn(async () => settings({ mode: "manual", postal_address: null }))
    });
    expect(await sendDraftsNow(BIZ, baseDeps())).toEqual({
      ok: false,
      reason: "not_configured",
      detail: "no postal address configured"
    });
  });
});

describe("the Contacted stage (an emailed prospect is not a new lead)", () => {
  it("moves everyone emailed recently, and does it on a LATER pass than the send", async () => {
    // The board is keyed on contacts, and a cold-emailed prospect has none at
    // the moment the mail leaves: the outreach flow files them about a minute
    // afterwards. Measured on the live tenant: a send at 00:55:59 produced a
    // contact at 00:57:02. Firing inside the send would tag nothing, and the
    // flow would then file them as "New Lead", sitting beside leads nobody has
    // touched while the Contacted column read zero.
    const emailed = prospect({ id: "p-sent", phone: "(480) 999-5302" });
    const ledger = stubLedger({
      listActiveOutreachSettings: vi.fn(async () => [settings({ mode: "manual" })]),
      listProspectsContactedSince: vi.fn(async () => [emailed])
    });
    const fireLifecycleStageImpl = vi.fn(async () => "moved" as const);
    await processOutreachSweep(baseDeps({ fireLifecycleStageImpl }));
    expect(fireLifecycleStageImpl).toHaveBeenCalledWith(
      BIZ,
      "(480) 999-5302",
      "contacted",
      { dedupeSuffix: "p-sent" }
    );
    // Bounded and recent: this runs every pass, so it must never be a scan.
    const call = (ledger.listProspectsContactedSince as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(call[1] < MONDAY_MORNING.toISOString()).toBe(true);
    expect(typeof call[2]).toBe("number");
  });

  it("runs for a manual tenant too, and outside the send window", async () => {
    // A manual tenant sends with the Send button, so their board deserves the
    // same truth. Reading and tagging is not sending, so neither the window nor
    // the cap has any claim on it.
    const fireLifecycleStageImpl = vi.fn(async () => "moved" as const);
    stubLedger({
      listActiveOutreachSettings: vi.fn(async () => [settings({ mode: "manual" })]),
      listProspectsContactedSince: vi.fn(async () => [prospect({ phone: "+14809995302" })])
    });
    await processOutreachSweep(baseDeps({ fireLifecycleStageImpl, now: () => MONDAY_AFTERNOON }));
    expect(fireLifecycleStageImpl).toHaveBeenCalledWith(
      BIZ,
      "+14809995302",
      "contacted",
      expect.anything()
    );
  });

  it("stamps what it handled, so the queue drains instead of re-reading the same rows", async () => {
    // Without the marker this phase can only read "recently emailed", which is
    // a window it cannot work through: a tenant near the 200/day ceiling has
    // more prospects in the window than one pass may read, the same rows come
    // back every pass, and everything behind them ages out still in New Lead.
    const ledger = stubLedger({
      listActiveOutreachSettings: vi.fn(async () => [settings({ mode: "manual" })]),
      listProspectsContactedSince: vi.fn(async () => [prospect({ id: "p-done" })])
    });
    await processOutreachSweep(baseDeps());
    expect(ledger.patchProspect).toHaveBeenCalledWith(
      BIZ,
      "p-done",
      { contacted_stage_at: MONDAY_MORNING.toISOString() },
      expect.anything()
    );
  });

  it("leaves a genuinely racing prospect unstamped, so a later pass retries it", async () => {
    // The contact does not exist YET: the outreach flow files it about a minute
    // after the send. Stamping that would abandon the prospect in New Lead for
    // good, which is the exact bug this phase exists to fix.
    const ledger = stubLedger({
      listActiveOutreachSettings: vi.fn(async () => [settings({ mode: "manual" })]),
      listProspectsContactedSince: vi.fn(async () => [
        prospect({ id: "p-early", sent_at: new Date(MONDAY_MORNING.getTime() - 60_000).toISOString() })
      ])
    });
    await processOutreachSweep(
      baseDeps({ fireLifecycleStageImpl: vi.fn(async () => "no_contact" as const) })
    );
    expect(ledger.patchProspect).not.toHaveBeenCalled();
  });

  it("stops waiting for a contact that is never coming, so it cannot starve the queue", async () => {
    // Past the grace window "no contact" is an answer, not a race: the tenant's
    // outreach flow is off, or filing failed, or the number will not normalize.
    // Left unstamped forever those rows collect at the head of an oldest-first
    // capped queue and starve every prospect behind them whose contact DOES
    // exist, until those age out of the window still in New Lead.
    const ledger = stubLedger({
      listActiveOutreachSettings: vi.fn(async () => [settings({ mode: "manual" })]),
      listProspectsContactedSince: vi.fn(async () => [
        prospect({
          id: "p-hopeless",
          sent_at: new Date(MONDAY_MORNING.getTime() - 2 * 60 * 60 * 1000).toISOString()
        })
      ])
    });
    await processOutreachSweep(
      baseDeps({ fireLifecycleStageImpl: vi.fn(async () => "no_contact" as const) })
    );
    expect(ledger.patchProspect).toHaveBeenCalledWith(
      BIZ,
      "p-hopeless",
      { contacted_stage_at: MONDAY_MORNING.toISOString() },
      expect.anything()
    );
  });

  it("stops waiting on a prospect with no send stamp at all", async () => {
    // Defensive: a row in this queue always has sent_at, but a null one must
    // read as "long past the race" rather than sitting in it forever.
    const ledger = stubLedger({
      listActiveOutreachSettings: vi.fn(async () => [settings({ mode: "manual" })]),
      listProspectsContactedSince: vi.fn(async () => [prospect({ id: "p-nostamp", sent_at: null })])
    });
    await processOutreachSweep(
      baseDeps({ fireLifecycleStageImpl: vi.fn(async () => "no_contact" as const) })
    );
    expect(ledger.patchProspect).toHaveBeenCalledWith(
      BIZ,
      "p-nostamp",
      { contacted_stage_at: MONDAY_MORNING.toISOString() },
      expect.anything()
    );
  });

  it("never lets the list read stop the mail either", async () => {
    // The per-prospect catch does not cover this one: the query runs before the
    // loop, and the phase runs before the send.
    stubLedger({
      listProspectsByStatus: vi.fn(async (_b: string, statuses: string[]) =>
        statuses.includes("drafted") ? [prospect()] : []
      ),
      listProspectsContactedSince: vi.fn(async () => {
        throw new Error("read exploded");
      })
    });
    const result = await processOutreachSweep(baseDeps());
    expect(result.errors).toEqual([]);
    expect(result.sent).toBe(1);
    expect(result.notes).toContainEqual({
      businessId: BIZ,
      note: "could not move emailed prospects to Contacted: read exploded"
    });
  });

  it("never lets an unmovable board stop the mail", async () => {
    // The sweep's job is sending. A stage that will not move is a cosmetic
    // problem and must not become an outage.
    // A sendable queue, so the assertion that the mail still went out is real.
    // However it failed: a thrown string is not an Error, and reading .message
    // off one would record "undefined" as the reason.
    for (const thrown of [new Error("board exploded"), "board exploded"]) {
      stubLedger({
        listProspectsByStatus: vi.fn(async (_b: string, statuses: string[]) =>
          statuses.includes("drafted") ? [prospect()] : []
        ),
        listProspectsContactedSince: vi.fn(async () => [prospect()])
      });
      const result = await processOutreachSweep(
        baseDeps({
          fireLifecycleStageImpl: vi.fn(async () => {
            throw thrown;
          })
        })
      );
      // Recorded, not swallowed, and the pass carried on: this phase runs
      // BEFORE the send, so an exception escaping it would stop the mail.
      expect(result.errors).toEqual([]);
      expect(result.notes).toContainEqual({
        businessId: BIZ,
        note: "could not move emailed prospects to Contacted: board exploded"
      });
      expect(result.sent).toBe(1);
    }
  });
});
