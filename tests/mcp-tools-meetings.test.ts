/**
 * Meetings MCP tools: bookable meeting types on the Bookings page.
 * Cores are mocked. The handler output is checked against each outputSchema
 * by runTool, which is what the SDK enforces on a successful call.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const verifySupabaseAccessToken = vi.hoisted(() => vi.fn());

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

vi.mock("@/lib/mcp/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/auth")>();
  return {
    ...actual,
    verifySupabaseAccessToken,
    resolveMcpBusinessId: vi.fn(
      async (_auth: unknown, explicit?: string) =>
        explicit ?? "11111111-1111-4111-8111-111111111111"
    ),
    requireMcpBusinessRole: vi.fn(async () => "owner")
  };
});

vi.mock("@/lib/booking-page/meeting-types", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/booking-page/meeting-types")>();
  return {
    ...actual,
    listMeetingTypes: vi.fn(),
    createMeetingType: vi.fn(),
    updateMeetingType: vi.fn(),
    deleteMeetingType: vi.fn()
  };
});

vi.mock("@/lib/booking-page/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/booking-page/db")>();
  return {
    ...actual,
    listBookingPages: vi.fn()
  };
});

import { BookingPageValidationError, listBookingPages } from "@/lib/booking-page/db";
import { parseBookingPageSlug } from "@/lib/booking-page/keys";
import {
  MAX_MEETING_TYPES,
  createMeetingType,
  deleteMeetingType,
  listMeetingTypes,
  updateMeetingType,
  type BookingMeetingTypeRow
} from "@/lib/booking-page/meeting-types";
import { logger } from "@/lib/logger";
import { McpToolError, requireMcpBusinessRole, resolveMcpBusinessId } from "@/lib/mcp/auth";
import { meetingTools } from "@/lib/mcp/tools/meetings";
import { createMcpRouteHandlers } from "@/lib/mcp/server";
import { siteUrl } from "@/lib/marketing/site-url";
import { runTool } from "./helpers/run-mcp-tool";

const on = true as const; // pragma: allowlist secret
const BIZ = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const MEETING = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const EMPLOYEE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PAGE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PAGE_TWO = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const AUTH = { userId: "user-1", email: "owner@biz.com" };
const DENIED =
  "You don't have permission to do that on this business. Ask the business owner to adjust your team role.";
const SLUG_TAKEN = "That meeting link is already taken";
const TOKEN = `ncb_${"a".repeat(64)}`;

function meeting(over: Partial<BookingMeetingTypeRow> = {}): BookingMeetingTypeRow {
  return {
    id: MEETING,
    business_id: BIZ,
    name: "Discovery call",
    slug: "discovery-call",
    description: "A first conversation",
    duration_minutes: 30,
    intake_questions: [],
    assignment_mode: null,
    employee_id: null,
    payment_required: false,
    payment_amount_cents: null,
    payment_currency: "usd",
    payment_kind: "full",
    square_catalog_object_id: null,
    square_catalog_object_name: null,
    enabled: on,
    hidden: false,
    sort_order: 0,
    page_id: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...over
  };
}

function page(over: Record<string, unknown> = {}) {
  return {
    id: PAGE,
    slug: "acme",
    token: TOKEN,
    is_primary: on,
    ...over
  };
}

function tool(name: string) {
  const found = meetingTools.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
}

function suffix(base: string, n: number): string {
  const suffixText = `-${n}`;
  const head = base.slice(0, 60 - suffixText.length).replace(/-+$/g, "");
  return `${head}${suffixText}`;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireMcpBusinessRole).mockResolvedValue("owner");
  vi.mocked(resolveMcpBusinessId).mockImplementation(
    async (_auth, explicit?: string) => explicit ?? BIZ
  );
  vi.mocked(listMeetingTypes).mockResolvedValue([]);
  vi.mocked(listBookingPages).mockResolvedValue([page()] as never);
  vi.mocked(deleteMeetingType).mockResolvedValue(undefined);
  verifySupabaseAccessToken.mockResolvedValue(AUTH);
});

describe("meeting tool metadata", () => {
  it("is client-neutral and does not accept payment or Square writes", () => {
    expect(meetingTools.map((entry) => entry.name)).toEqual([
      "list_meetings",
      "get_meeting",
      "create_meeting",
      "update_meeting",
      "delete_meeting"
    ]);
    for (const entry of meetingTools) {
      expect(entry.title.length).toBeLessThanOrEqual(40);
      expect(entry.description).not.toMatch(/Claude|ChatGPT|receptionist/i);
      expect(entry.description).not.toContain("\u2014");
      expect(entry.description.toLowerCase()).toContain("appointment");
      expect(entry.schema).not.toHaveProperty("paymentRequired");
      expect(entry.schema).not.toHaveProperty("paymentAmountCents");
      expect(entry.schema).not.toHaveProperty("squareCatalogObjectId");
      expect(entry.schema).not.toHaveProperty("squareCatalogObjectName");
    }
    expect(tool("list_meetings").annotations).toEqual({
      readOnlyHint: on,
      destructiveHint: false,
      openWorldHint: false
    });
    expect(tool("create_meeting").annotations.readOnlyHint).toBe(false);
    expect(tool("create_meeting").annotations.destructiveHint).toBe(false);
    expect(tool("delete_meeting").annotations.destructiveHint).toBe(on);
    expect(tool("delete_meeting").description).toMatch(/confirm/i);
  });
});

describe("list_meetings", () => {
  it("returns every meeting with the public link and read-only payment fields", async () => {
    vi.mocked(listMeetingTypes).mockResolvedValue([
      meeting(),
      meeting({
        id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        name: "Support",
        slug: "support",
        description: null,
        enabled: false,
        hidden: on,
        sort_order: 2
      })
    ]);
    const result = (await runTool(tool("list_meetings"), { business_id: BIZ }, AUTH)) as {
      meetings: Array<Record<string, unknown>>;
    };
    expect(requireMcpBusinessRole).toHaveBeenCalledWith(AUTH, BIZ, "manage_settings");
    expect(listMeetingTypes).toHaveBeenCalledWith(BIZ);
    expect(result.meetings).toHaveLength(2);
    expect(result.meetings[0]).toMatchObject({
      id: MEETING,
      name: "Discovery call",
      slug: "discovery-call",
      durationMinutes: 30,
      shareUrl: siteUrl("/book/acme/discovery-call"),
      paymentRequired: false,
      paymentAmountCents: null,
      paymentCurrency: "usd",
      paymentKind: "full",
      squareCatalogObjectId: null,
      squareCatalogObjectName: null,
      intakeQuestions: [],
      assignmentMode: null,
      employeeId: null,
      pageId: null
    });
    expect(result.meetings[1]).toMatchObject({
      description: null,
      enabled: false,
      hidden: on,
      sortOrder: 2,
      shareUrl: siteUrl("/book/acme/support")
    });
  });

  it("uses the page token when the vanity slug is blank", async () => {
    vi.mocked(listMeetingTypes).mockResolvedValue([meeting()]);
    vi.mocked(listBookingPages).mockResolvedValue([
      page({ slug: "  ", token: `  ${TOKEN}  ` })
    ] as never);
    const result = (await runTool(tool("list_meetings"), {}, AUTH)) as {
      meetings: Array<{ shareUrl: string | null }>;
    };
    expect(result.meetings[0].shareUrl).toBe(siteUrl(`/book/${TOKEN}/discovery-call`));
  });

  it("builds the link from the meeting's own page, else the primary page", async () => {
    vi.mocked(listBookingPages).mockResolvedValue([
      page(),
      page({ id: PAGE_TWO, slug: "second-brand", is_primary: false, token: `ncb_${"b".repeat(64)}` })
    ] as never);
    vi.mocked(listMeetingTypes).mockResolvedValue([
      meeting({ page_id: PAGE_TWO }),
      meeting({ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", page_id: "not-a-page" })
    ]);
    const result = (await runTool(tool("list_meetings"), { business_id: BIZ }, AUTH)) as {
      meetings: Array<{ shareUrl: string | null; pageId: string | null }>;
    };
    expect(result.meetings[0].shareUrl).toBe(siteUrl("/book/second-brand/discovery-call"));
    expect(result.meetings[0].pageId).toBe(PAGE_TWO);
    expect(result.meetings[1].shareUrl).toBe(siteUrl("/book/acme/discovery-call"));
  });

  it("uses the only page when none is marked primary", async () => {
    vi.mocked(listMeetingTypes).mockResolvedValue([meeting({ page_id: undefined })]);
    vi.mocked(listBookingPages).mockResolvedValue([
      page({ slug: "only-brand", is_primary: false })
    ] as never);
    const result = (await runTool(tool("list_meetings"), { business_id: BIZ }, AUTH)) as {
      meetings: Array<{ shareUrl: string | null; pageId: string | null }>;
    };
    expect(result.meetings[0].shareUrl).toBe(siteUrl("/book/only-brand/discovery-call"));
    expect(result.meetings[0].pageId).toBeNull();
  });

  it("returns meetings with no link when the business has no usable page", async () => {
    vi.mocked(listMeetingTypes).mockResolvedValue([meeting({ page_id: PAGE_TWO })]);
    vi.mocked(listBookingPages).mockResolvedValue([]);
    const empty = (await runTool(tool("list_meetings"), { business_id: BIZ }, AUTH)) as {
      meetings: Array<{ shareUrl: string | null }>;
    };
    expect(empty.meetings[0].shareUrl).toBeNull();

    vi.mocked(listBookingPages).mockResolvedValue([page({ slug: null, token: "   " })] as never);
    const blank = (await runTool(tool("list_meetings"), { business_id: BIZ }, AUTH)) as {
      meetings: Array<{ shareUrl: string | null }>;
    };
    expect(blank.meetings[0].shareUrl).toBeNull();
  });

  it("still returns meetings when the page lookup fails", async () => {
    vi.mocked(listMeetingTypes).mockResolvedValue([meeting()]);
    vi.mocked(listBookingPages).mockRejectedValueOnce(new Error("pages down"));
    const result = (await runTool(tool("list_meetings"), { business_id: BIZ }, AUTH)) as {
      meetings: Array<{ shareUrl: string | null }>;
    };
    expect(result.meetings[0].shareUrl).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      "meeting tools: booking page lookup failed",
      expect.objectContaining({ businessId: BIZ, error: "pages down" })
    );

    vi.mocked(listBookingPages).mockRejectedValueOnce("down");
    const again = (await runTool(tool("list_meetings"), { business_id: BIZ }, AUTH)) as {
      meetings: Array<{ shareUrl: string | null }>;
    };
    expect(again.meetings[0].shareUrl).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      "meeting tools: booking page lookup failed",
      expect.objectContaining({ error: "down" })
    );
  });
});

describe("get_meeting", () => {
  it("returns one meeting, including questions and a deposit", async () => {
    vi.mocked(listMeetingTypes).mockResolvedValue([
      meeting({
        description: null,
        assignment_mode: "fixed",
        employee_id: EMPLOYEE,
        payment_required: on,
        payment_amount_cents: 2500,
        payment_currency: "cad",
        payment_kind: "deposit",
        square_catalog_object_id: "SQ1",
        square_catalog_object_name: "Deposit",
        intake_questions: [
          {
            id: "budget",
            label: "Budget",
            help: "Rough range",
            type: "choice",
            options: ["Under 500", "Over 500"],
            required: on,
            enabled: on
          }
        ]
      })
    ]);
    const result = (await runTool(
      tool("get_meeting"),
      { business_id: BIZ, id: MEETING },
      AUTH
    )) as { meeting: Record<string, unknown> };
    expect(result.meeting).toMatchObject({
      id: MEETING,
      description: null,
      assignmentMode: "fixed",
      employeeId: EMPLOYEE,
      paymentRequired: on,
      paymentAmountCents: 2500,
      paymentCurrency: "cad",
      paymentKind: "deposit",
      squareCatalogObjectId: "SQ1",
      squareCatalogObjectName: "Deposit",
      intakeQuestions: [
        {
          id: "budget",
          label: "Budget",
          help: "Rough range",
          type: "choice",
          options: ["Under 500", "Over 500"],
          required: on,
          enabled: on
        }
      ]
    });
  });

  it("keeps a null question list as inherit, and a missing list as null", async () => {
    vi.mocked(listMeetingTypes).mockResolvedValue([meeting({ intake_questions: null })]);
    const inherited = (await runTool(
      tool("get_meeting"),
      { id: MEETING },
      AUTH
    )) as { meeting: { intakeQuestions: unknown } };
    expect(inherited.meeting.intakeQuestions).toBeNull();

    vi.mocked(listMeetingTypes).mockResolvedValue([
      meeting({ intake_questions: undefined })
    ]);
    const missing = (await runTool(tool("get_meeting"), { id: MEETING }, AUTH)) as {
      meeting: { intakeQuestions: unknown };
    };
    expect(missing.meeting.intakeQuestions).toBeNull();
  });

  it("does not return a meeting that is not in this business", async () => {
    vi.mocked(listMeetingTypes).mockResolvedValue([meeting()]);
    await expect(
      runTool(tool("get_meeting"), { business_id: BIZ, id: EMPLOYEE }, AUTH)
    ).rejects.toThrow("That meeting no longer exists");
  });
});

describe("create_meeting", () => {
  it("derives the link from the name and asks no questions unless told", async () => {
    vi.mocked(createMeetingType).mockResolvedValue(meeting());
    const result = (await runTool(
      tool("create_meeting"),
      { business_id: BIZ, name: "Discovery call", durationMinutes: 30 },
      AUTH
    )) as { meeting: { slug: string; shareUrl: string | null } };
    expect(createMeetingType).toHaveBeenCalledTimes(1);
    const patch = vi.mocked(createMeetingType).mock.calls[0][1];
    expect(patch).toEqual({
      name: "Discovery call",
      durationMinutes: 30,
      slug: "discovery-call",
      intakeQuestions: []
    });
    expect(result.meeting.slug).toBe("discovery-call");
    expect(result.meeting.shareUrl).toBe(siteUrl("/book/acme/discovery-call"));
  });

  it("uses an explicit slug and does not look meetings up to invent one", async () => {
    vi.mocked(createMeetingType).mockResolvedValue(meeting({ slug: "intro-call" }));
    await runTool(
      tool("create_meeting"),
      { name: "Hi", durationMinutes: 15, slug: "  Intro-Call  " },
      AUTH
    );
    expect(listMeetingTypes).not.toHaveBeenCalled();
    expect(createMeetingType).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ slug: "intro-call", name: "Hi", durationMinutes: 15 })
    );
  });

  it("refuses a slug the booking page rules reject", async () => {
    await expect(
      runTool(tool("create_meeting"), { name: "Discovery call", durationMinutes: 30, slug: "X" }, AUTH)
    ).rejects.toThrow("Meeting link must be 3 to 60 lowercase letters, digits, or hyphens");
    expect(createMeetingType).not.toHaveBeenCalled();
  });

  it("refuses a name that cannot become a link", async () => {
    await expect(
      runTool(tool("create_meeting"), { name: "Hi", durationMinutes: 30 }, AUTH)
    ).rejects.toThrow(/Pass slug/);
    await expect(
      runTool(tool("create_meeting"), { name: "Book", durationMinutes: 30 }, AUTH)
    ).rejects.toThrow(/Pass slug/);
    expect(createMeetingType).not.toHaveBeenCalled();
  });

  it("picks the next free link when the derived one is taken", async () => {
    const long = `${"a".repeat(57)}-bc`;
    vi.mocked(listMeetingTypes).mockResolvedValue([meeting({ slug: long })]);
    vi.mocked(createMeetingType).mockResolvedValue(meeting({ slug: suffix(long, 2), name: long }));
    await runTool(tool("create_meeting"), { name: long, durationMinutes: 30 }, AUTH);
    const slug = vi.mocked(createMeetingType).mock.calls[0][1].slug;
    expect(slug).toBe(suffix(long, 2));
    expect(slug!.length).toBeLessThanOrEqual(60);
    expect(parseBookingPageSlug(slug)).toBe(slug);
  });

  it("stops when every numeric suffix is taken", async () => {
    const base = "discovery-call";
    const taken = [base, ...Array.from({ length: 11 }, (_item, index) => suffix(base, index + 2))];
    vi.mocked(listMeetingTypes).mockResolvedValue(
      taken.map((slug, index) => meeting({ id: MEETING, slug, sort_order: index }))
    );
    await expect(
      runTool(tool("create_meeting"), { name: "Discovery call", durationMinutes: 30 }, AUTH)
    ).rejects.toThrow(SLUG_TAKEN);
    expect(createMeetingType).not.toHaveBeenCalled();
  });

  it("retries once when a derived link collides at insert time", async () => {
    vi.mocked(createMeetingType)
      .mockRejectedValueOnce(new BookingPageValidationError(SLUG_TAKEN))
      .mockResolvedValueOnce(meeting({ slug: "discovery-call-2" }));
    const result = (await runTool(
      tool("create_meeting"),
      { name: "Discovery call", durationMinutes: 30 },
      AUTH
    )) as { meeting: { slug: string } };
    expect(vi.mocked(createMeetingType).mock.calls.map((call) => call[1].slug)).toEqual([
      "discovery-call",
      "discovery-call-2"
    ]);
    expect(result.meeting.slug).toBe("discovery-call-2");
  });

  it("surfaces the core's message when the retry also fails validation", async () => {
    vi.mocked(createMeetingType)
      .mockRejectedValueOnce(new BookingPageValidationError(SLUG_TAKEN))
      .mockRejectedValueOnce(
        new BookingPageValidationError("Duration must be 5 to 480 minutes")
      );
    const err = await runTool(
      tool("create_meeting"),
      { name: "Discovery call", durationMinutes: 30 },
      AUTH
    ).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(McpToolError);
    expect((err as Error).message).toBe("Duration must be 5 to 480 minutes");
  });

  it("does not wrap an internal failure from the retry", async () => {
    vi.mocked(createMeetingType)
      .mockRejectedValueOnce(new BookingPageValidationError(SLUG_TAKEN))
      .mockRejectedValueOnce(new Error("createMeetingType: db down"));
    const err = await runTool(
      tool("create_meeting"),
      { name: "Discovery call", durationMinutes: 30 },
      AUTH
    ).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(McpToolError);
    expect((err as Error).message).toBe("createMeetingType: db down");
  });

  it("does not retry a slug the caller chose", async () => {
    vi.mocked(createMeetingType).mockRejectedValue(new BookingPageValidationError(SLUG_TAKEN));
    const err = await runTool(
      tool("create_meeting"),
      { name: "Discovery call", durationMinutes: 30, slug: "intro-call" },
      AUTH
    ).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(McpToolError);
    expect((err as Error).message).toBe(SLUG_TAKEN);
    expect(createMeetingType).toHaveBeenCalledTimes(1);
  });

  it("passes other validation errors and the 10 meeting limit through", async () => {
    vi.mocked(createMeetingType).mockRejectedValueOnce(
      new BookingPageValidationError("Pick the employee this meeting books")
    );
    await expect(
      runTool(
        tool("create_meeting"),
        { name: "Discovery call", durationMinutes: 30, assignmentMode: "fixed" },
        AUTH
      )
    ).rejects.toThrow("Pick the employee this meeting books");

    vi.mocked(createMeetingType).mockRejectedValueOnce(
      new BookingPageValidationError(`You can have up to ${MAX_MEETING_TYPES} meeting types`)
    );
    await expect(
      runTool(tool("create_meeting"), { name: "Discovery call", durationMinutes: 30 }, AUTH)
    ).rejects.toThrow(`You can have up to ${MAX_MEETING_TYPES} meeting types`);
  });

  it("does not wrap an internal create failure", async () => {
    vi.mocked(createMeetingType).mockRejectedValueOnce(new Error("createMeetingType: db down"));
    const err = await runTool(
      tool("create_meeting"),
      { name: "Discovery call", durationMinutes: 30 },
      AUTH
    ).catch((error: unknown) => error);
    expect(err).not.toBeInstanceOf(McpToolError);
    expect((err as Error).message).toBe("createMeetingType: db down");
  });

  it("forwards the optional fields and an explicit empty question list", async () => {
    const questions = [{ id: "topic", label: "Topic", type: "text", required: false, enabled: on }];
    vi.mocked(createMeetingType).mockResolvedValue(
      meeting({
        name: "Support",
        slug: "support-call",
        description: "Help",
        duration_minutes: 45,
        intake_questions: questions,
        assignment_mode: "fixed",
        employee_id: EMPLOYEE,
        enabled: false,
        hidden: on,
        sort_order: 3
      })
    );
    await runTool(
      tool("create_meeting"),
      {
        name: "Support",
        durationMinutes: 45,
        slug: "support-call",
        description: "Help",
        intakeQuestions: questions,
        assignmentMode: "fixed",
        employeeId: EMPLOYEE,
        enabled: false,
        hidden: on,
        sortOrder: 3
      },
      AUTH
    );
    expect(createMeetingType).toHaveBeenCalledWith(BIZ, {
      name: "Support",
      durationMinutes: 45,
      slug: "support-call",
      description: "Help",
      intakeQuestions: questions,
      assignmentMode: "fixed",
      employeeId: EMPLOYEE,
      enabled: false,
      hidden: on,
      sortOrder: 3
    });

    vi.mocked(createMeetingType).mockResolvedValue(meeting());
    await runTool(
      tool("create_meeting"),
      { name: "Discovery call", durationMinutes: 30, intakeQuestions: null },
      AUTH
    );
    expect(vi.mocked(createMeetingType).mock.calls.at(-1)?.[1].intakeQuestions).toBeNull();
  });
});

describe("update_meeting", () => {
  it("sends only the fields that changed", async () => {
    vi.mocked(updateMeetingType).mockResolvedValue(meeting({ duration_minutes: 45 }));
    const result = (await runTool(
      tool("update_meeting"),
      { business_id: BIZ, id: MEETING, durationMinutes: 45 },
      AUTH
    )) as { meeting: { durationMinutes: number } };
    expect(updateMeetingType).toHaveBeenCalledWith(BIZ, MEETING, { durationMinutes: 45 });
    expect(result.meeting.durationMinutes).toBe(45);
  });

  it("passes null through so the core can restore inheritance", async () => {
    vi.mocked(updateMeetingType).mockResolvedValue(meeting());
    await runTool(
      tool("update_meeting"),
      {
        id: MEETING,
        description: null,
        intakeQuestions: null,
        assignmentMode: null,
        employeeId: null
      },
      AUTH
    );
    expect(updateMeetingType).toHaveBeenCalledWith(BIZ, MEETING, {
      description: null,
      intakeQuestions: null,
      assignmentMode: null,
      employeeId: null
    });
  });

  it("forwards a full edit", async () => {
    vi.mocked(updateMeetingType).mockResolvedValue(meeting({ name: "Support", slug: "support" }));
    await runTool(
      tool("update_meeting"),
      {
        id: MEETING,
        name: "Support",
        slug: "support",
        description: "Help",
        durationMinutes: 45,
        intakeQuestions: [],
        assignmentMode: "round_robin",
        employeeId: EMPLOYEE,
        enabled: false,
        hidden: on,
        sortOrder: 4
      },
      AUTH
    );
    expect(updateMeetingType).toHaveBeenCalledWith(BIZ, MEETING, {
      name: "Support",
      slug: "support",
      description: "Help",
      durationMinutes: 45,
      intakeQuestions: [],
      assignmentMode: "round_robin",
      employeeId: EMPLOYEE,
      enabled: false,
      hidden: on,
      sortOrder: 4
    });
  });

  it("passes validation errors through and does not wrap internal failures", async () => {
    vi.mocked(updateMeetingType).mockRejectedValueOnce(
      new BookingPageValidationError("That meeting no longer exists")
    );
    const missing = await runTool(
      tool("update_meeting"),
      { id: MEETING, name: "Support" },
      AUTH
    ).catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(McpToolError);
    expect((missing as Error).message).toBe("That meeting no longer exists");

    vi.mocked(updateMeetingType).mockRejectedValueOnce(new Error("updateMeetingType: db down"));
    const internal = await runTool(
      tool("update_meeting"),
      { id: MEETING, name: "Support" },
      AUTH
    ).catch((error: unknown) => error);
    expect(internal).not.toBeInstanceOf(McpToolError);
    expect((internal as Error).message).toBe("updateMeetingType: db down");
  });
});

describe("delete_meeting", () => {
  it("deletes a meeting in this business and says booked appointments survive", async () => {
    vi.mocked(listMeetingTypes).mockResolvedValue([meeting()]);
    const result = await runTool(tool("delete_meeting"), { business_id: BIZ, id: MEETING }, AUTH);
    expect(deleteMeetingType).toHaveBeenCalledWith(BIZ, MEETING);
    expect(result).toEqual({
      deleted: on,
      id: MEETING,
      note: "Appointments already booked under this Meeting stay on the calendar."
    });
  });

  it("does not delete an id this business does not have", async () => {
    vi.mocked(listMeetingTypes).mockResolvedValue([meeting()]);
    await expect(
      runTool(tool("delete_meeting"), { id: EMPLOYEE }, AUTH)
    ).rejects.toThrow("That meeting no longer exists");
    expect(deleteMeetingType).not.toHaveBeenCalled();
  });
});

describe("permission and business isolation", () => {
  const calls: Array<[string, Record<string, unknown>]> = [
    ["list_meetings", { business_id: BIZ }],
    ["get_meeting", { business_id: BIZ, id: MEETING }],
    ["create_meeting", { business_id: BIZ, name: "Discovery call", durationMinutes: 30 }],
    ["update_meeting", { business_id: BIZ, id: MEETING, name: "Support" }],
    ["delete_meeting", { business_id: BIZ, id: MEETING }]
  ];

  it.each(calls)("refuses %s when the role check fails, before any core", async (name, args) => {
    vi.mocked(requireMcpBusinessRole).mockRejectedValueOnce(new McpToolError(DENIED));
    await expect(runTool(tool(name), args, AUTH)).rejects.toThrow(DENIED);
    expect(listMeetingTypes).not.toHaveBeenCalled();
    expect(createMeetingType).not.toHaveBeenCalled();
    expect(updateMeetingType).not.toHaveBeenCalled();
    expect(deleteMeetingType).not.toHaveBeenCalled();
    expect(listBookingPages).not.toHaveBeenCalled();
  });

  it.each(calls)("refuses %s for a business the caller cannot use", async (name, args) => {
    vi.mocked(resolveMcpBusinessId).mockRejectedValueOnce(new McpToolError(DENIED));
    await expect(runTool(tool(name), { ...args, business_id: OTHER }, AUTH)).rejects.toThrow(DENIED);
    expect(listMeetingTypes).not.toHaveBeenCalled();
    expect(createMeetingType).not.toHaveBeenCalled();
    expect(updateMeetingType).not.toHaveBeenCalled();
    expect(deleteMeetingType).not.toHaveBeenCalled();
  });
});

describe("both MCP routes advertise Meetings", () => {
  async function listedNames(client: "claude" | "chatgpt"): Promise<string[]> {
    const { POST } = createMcpRouteHandlers({ client });
    const res = await POST(
      new Request(`https://app.example/api/mcp${client === "chatgpt" ? "/chatgpt" : ""}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer header.payload.signature"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
      })
    );
    const text = await res.text();
    const framed = text.split("\n").find((line) => line.startsWith("data: "));
    const parsed = JSON.parse(framed ? framed.slice(6) : text) as {
      result?: { tools?: Array<{ name?: string }> };
    };
    return (parsed.result?.tools ?? []).map((entry) => entry.name ?? "");
  }

  it("lists the five Meetings tools on /api/mcp and /api/mcp/chatgpt", async () => {
    const claude = await listedNames("claude");
    const chatgpt = await listedNames("chatgpt");
    for (const names of [claude, chatgpt]) {
      expect(names).toEqual(expect.arrayContaining(meetingTools.map((entry) => entry.name)));
    }
  });
});
