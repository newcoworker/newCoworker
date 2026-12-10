/**
 * The Bookings dashboard endpoint's GET path, which is where an owner's
 * page and its first meeting come into existence.
 *
 * Both provisions are "so the owner lands on something usable": the page
 * exists before it is asked for, and it always has at least one meeting,
 * because meetings are the only way a visitor books.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ getAuthUser: vi.fn(), requireBusinessRole: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: vi.fn(() => ({ success: true })) }));
vi.mock("@/lib/booking-page/db", async () => {
  const actual = await vi.importActual<typeof import("@/lib/booking-page/db")>(
    "@/lib/booking-page/db"
  );
  return {
    BookingPageValidationError: actual.BookingPageValidationError,
    getBookingPageForBusiness: vi.fn(),
    listUpcomingBookingsPage: vi.fn(),
    listRecentBookingsPage: vi.fn(),
    rotateBookingPageToken: vi.fn(),
    upsertBookingPage: vi.fn(),
    updateBookingPageById: vi.fn()
  };
});
vi.mock("@/lib/booking-page/meeting-types", () => ({ ensureDefaultMeetingType: vi.fn() }));
vi.mock("@/lib/booking-page/service", () => ({ probeCalendarAvailability: vi.fn() }));
vi.mock("@/lib/voice-tools/connections", () => ({ resolveCalendarConnection: vi.fn() }));
vi.mock("@/lib/db/employees", () => ({ listTeamMembers: vi.fn() }));
vi.mock("@/lib/db/implicit-contact-owner", () => ({ resolveImplicitContactOwner: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/booking-page/upcoming-guests", async () => {
  const actual = await vi.importActual<typeof import("@/lib/booking-page/upcoming-guests")>(
    "@/lib/booking-page/upcoming-guests"
  );
  return {
    ...actual,
    resolveUpcomingBookingGuests: vi.fn(async (_businessId: string, rows: readonly unknown[]) =>
      (rows as Array<Record<string, unknown>>).map((row) => ({
        ...row,
        guest_label: "Guest",
        contact_href: null
      }))
    )
  };
});

import { GET, PATCH } from "@/app/api/dashboard/booking-page/route";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import {
  BookingPageValidationError,
  getBookingPageForBusiness,
  listRecentBookingsPage,
  listUpcomingBookingsPage,
  updateBookingPageById,
  upsertBookingPage
} from "@/lib/booking-page/db";
import { ensureDefaultMeetingType } from "@/lib/booking-page/meeting-types";
import { probeCalendarAvailability } from "@/lib/booking-page/service";
import { resolveCalendarConnection } from "@/lib/voice-tools/connections";
import { listTeamMembers } from "@/lib/db/employees";
import { resolveImplicitContactOwner } from "@/lib/db/implicit-contact-owner";
import { logger } from "@/lib/logger";
import { resolveUpcomingBookingGuests } from "@/lib/booking-page/upcoming-guests";

const BIZ = "11111111-1111-4111-8111-111111111111";
const BASE = "http://localhost/api/dashboard/booking-page";

const mockUser = vi.mocked(getAuthUser);
const mockRole = vi.mocked(requireBusinessRole);
const mockLimit = vi.mocked(rateLimit);
const mockGetPage = vi.mocked(getBookingPageForBusiness);
const mockUpsert = vi.mocked(upsertBookingPage);
const mockUpdateById = vi.mocked(updateBookingPageById);
const mockEnsureMeeting = vi.mocked(ensureDefaultMeetingType);
const mockUpcoming = vi.mocked(listUpcomingBookingsPage);
const mockRecent = vi.mocked(listRecentBookingsPage);
const mockProbe = vi.mocked(probeCalendarAvailability);
const mockConn = vi.mocked(resolveCalendarConnection);
const mockRoster = vi.mocked(listTeamMembers);
const mockWarn = vi.mocked(logger.warn);
const mockGuests = vi.mocked(resolveUpcomingBookingGuests);

const page = { id: "page-1", business_id: BIZ, token: "tok", enabled: true } as never;

function get(): Promise<Response> {
  return GET(new Request(`${BASE}?businessId=${BIZ}`));
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUser.mockResolvedValue({ id: "u-1", isAdmin: false } as never);
  mockRole.mockResolvedValue(undefined as never);
  mockLimit.mockReturnValue({ success: true } as never);
  mockGetPage.mockResolvedValue(page);
  mockUpsert.mockResolvedValue(page);
  mockUpdateById.mockResolvedValue(page);
  mockEnsureMeeting.mockResolvedValue({ meetingType: null, pageQuestionsCleared: false });
  mockUpcoming.mockResolvedValue({ rows: [], nextCursor: null });
  mockRecent.mockResolvedValue({ rows: [], nextCursor: null });
  mockGuests.mockImplementation(async (_businessId, rows) =>
    rows.map((row) => ({
      ...row,
      guest_label: "Guest",
      contact_href: null
    }))
  );
  mockProbe.mockResolvedValue("ok" as never);
  mockConn.mockResolvedValue(null as never);
  mockRoster.mockResolvedValue([]);
  // Default: not a solo-owner business.
  vi.mocked(resolveImplicitContactOwner).mockResolvedValue(null);
});

describe("GET /api/dashboard/booking-page", () => {
  it("gives an existing page its first meeting on the way out", async () => {
    mockRecent.mockResolvedValue({
      rows: [
        {
          id: "recent-1",
          attendee_key: "phone:+14805550123",
          attendee_name: null,
          attendee_email: null,
          start_at: "2026-10-21T15:00:00.000Z",
          event_id: "evt-1",
          zoom_meeting_id: "99",
          meet_join_url: null,
          attendance_status: "no_show",
          meeting_type_id: null
        }
      ],
      nextCursor: null
    });
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      data: {
        page: { id: "page-1" },
        recent: [{ id: "recent-1", attendance_status: "no_show" }]
      }
    });
    expect(mockEnsureMeeting).toHaveBeenCalledWith(page);
    expect(mockRecent).toHaveBeenCalledWith(BIZ);
    // The page already existed, so nothing was created for it.
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it("answers the solo-owner hint, reusing the members already loaded", async () => {
    const members = [
      { id: "mem-owner", name: "Brian", phone_e164: "+16026866672", active: true }
    ];
    mockRoster.mockResolvedValue(members as never);
    vi.mocked(resolveImplicitContactOwner).mockResolvedValue({ id: "mem-owner", name: "Brian" });
    const res = await get();
    expect(await res.json()).toMatchObject({
      data: { implicitOwner: { id: "mem-owner", name: "Brian" } }
    });
    // The resolver must receive the roster the route already read: a real
    // team pays zero extra queries for this field.
    expect(resolveImplicitContactOwner).toHaveBeenCalledWith(BIZ, undefined, members);
  });

  it("answers implicitOwner null for a real team", async () => {
    const res = await get();
    expect(await res.json()).toMatchObject({ data: { implicitOwner: null } });
  });

  it("accepts the broadcast assignment mode on PATCH", async () => {
    const res = await PATCH(
      new Request(`${BASE}?businessId=${BIZ}`, {
        method: "PATCH",
        body: JSON.stringify({ assignmentMode: "broadcast" })
      })
    );
    expect(res.status).toBe(200);
    expect(mockUpsert).toHaveBeenCalledWith(BIZ, { assignmentMode: "broadcast" });
  });

  it("saves a logo URL and the footer flag on the primary page on PATCH", async () => {
    const res = await PATCH(
      new Request(`${BASE}?businessId=${BIZ}`, {
        method: "PATCH",
        body: JSON.stringify({
          logoUrl: "https://cdn.example.com/logo.png",
          hidePoweredBy: true
        })
      })
    );
    expect(res.status).toBe(200);
    expect(mockUpsert).toHaveBeenCalledWith(BIZ, {
      logoUrl: "https://cdn.example.com/logo.png",
      hidePoweredBy: true
    });
    expect(mockUpdateById).not.toHaveBeenCalled();
  });

  it("routes a PATCH with a pageId to that page instead of the primary", async () => {
    const pageId = "22222222-2222-4222-8222-222222222222";
    const res = await PATCH(
      new Request(`${BASE}?businessId=${BIZ}`, {
        method: "PATCH",
        body: JSON.stringify({
          pageId,
          logoUrl: "https://cdn.example.com/fillrate.png",
          hidePoweredBy: true
        })
      })
    );
    expect(res.status).toBe(200);
    expect(mockUpdateById).toHaveBeenCalledWith(BIZ, pageId, {
      logoUrl: "https://cdn.example.com/fillrate.png",
      hidePoweredBy: true
    });
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it("saves colors, sender identity, custom copy, and logo variants on PATCH", async () => {
    const res = await PATCH(
      new Request(`${BASE}?businessId=${BIZ}`, {
        method: "PATCH",
        body: JSON.stringify({
          brandPrimaryColor: "#C6A34F",
          brandTextColor: "#0B0B09",
          brandBackgroundColor: "#F3EFE6",
          senderDisplayName: "Samantha from Fillrate",
          replyToEmail: "hello@fillrate.media",
          confirmationText: "See you {date} at {time}.",
          reminderText: "Reminder: {date} at {time}.",
          logoUrlLight: "https://cdn.example.com/square-light.png",
          logoUrlWide: "https://cdn.example.com/wide-dark.png",
          logoUrlWideLight: "https://cdn.example.com/wide-light.png",
          faviconUrl: "https://cdn.example.com/favicon.png"
        })
      })
    );
    expect(res.status).toBe(200);
    expect(mockUpsert).toHaveBeenCalledWith(BIZ, {
      brandPrimaryColor: "#C6A34F",
      brandTextColor: "#0B0B09",
      brandBackgroundColor: "#F3EFE6",
      senderDisplayName: "Samantha from Fillrate",
      replyToEmail: "hello@fillrate.media",
      confirmationText: "See you {date} at {time}.",
      reminderText: "Reminder: {date} at {time}.",
      logoUrlLight: "https://cdn.example.com/square-light.png",
      logoUrlWide: "https://cdn.example.com/wide-dark.png",
      logoUrlWideLight: "https://cdn.example.com/wide-light.png",
      faviconUrl: "https://cdn.example.com/favicon.png"
    });
  });

  it("maps a db validation error on PATCH to a 400 (the logo rule lives in the db layer)", async () => {
    // The https-only logo rule is enforced by validatePatch in the db
    // layer (covered in booking-page-db); the route's job is mapping that
    // rejection to a 400 instead of a 500.
    mockUpsert.mockRejectedValueOnce(
      new BookingPageValidationError("Logo must be a public https URL of 500 characters or fewer")
    );
    const res = await PATCH(
      new Request(`${BASE}?businessId=${BIZ}`, {
        method: "PATCH",
        body: JSON.stringify({ logoUrl: "http://cdn.example.com/logo.png" })
      })
    );
    expect(res.status).toBe(400);
  });

  it("answers with the page as the ensure pass left it", async () => {
    mockGetPage.mockResolvedValue({ ...(page as object), intake_questions: [{ id: "q" }] } as never);
    mockEnsureMeeting.mockResolvedValue({ meetingType: null, pageQuestionsCleared: true });
    const res = await get();
    // The questions moved onto the meetings that were inheriting them, so
    // the dashboard must not keep offering them as the page's.
    expect(await res.json()).toMatchObject({ data: { page: { intake_questions: [] } } });
  });

  it("provisions the page and its meeting together on a first view", async () => {
    mockGetPage.mockResolvedValue(null);
    await get();
    expect(mockUpsert).toHaveBeenCalledWith(BIZ, { enabled: true });
    expect(mockEnsureMeeting).toHaveBeenCalledWith(page);
  });

  it("skips both for a Calendly tenant, whose booking lives elsewhere", async () => {
    mockGetPage.mockResolvedValue(null);
    mockConn.mockResolvedValue({ provider: "calendly" } as never);
    const res = await get();
    expect(await res.json()).toMatchObject({ data: { page: null, calendarProvider: "calendly" } });
    expect(mockUpsert).not.toHaveBeenCalled();
    expect(mockEnsureMeeting).not.toHaveBeenCalled();
  });

  it("still serves the dashboard when the meeting provision fails", async () => {
    mockEnsureMeeting.mockRejectedValue(new Error("insert denied"));
    const res = await get();
    expect(res.status).toBe(200);
    expect(mockWarn).toHaveBeenCalledWith(
      "booking-page: default meeting provision failed",
      expect.objectContaining({ businessId: BIZ, error: "insert denied" })
    );
  });

  it("logs a non-Error rejection as text rather than losing it", async () => {
    mockEnsureMeeting.mockRejectedValue("timeout");
    expect((await get()).status).toBe(200);
    expect(mockWarn).toHaveBeenCalledWith(
      "booking-page: default meeting provision failed",
      expect.objectContaining({ error: "timeout" })
    );
  });

  it("labels upcoming rows on the first page and on a cursor page", async () => {
    const row = {
      id: "book-1",
      attendee_key: "phone:+17196960714",
      attendee_name: "Pat",
      attendee_email: null,
      start_at: "2026-12-01T15:00:00.000Z",
      event_id: "evt-1",
      zoom_meeting_id: null,
      meet_join_url: null,
      attendance_status: null,
      meeting_type_id: null
    };
    const recent = {
      id: "recent-1",
      attendee_key: "phone:+17190000099",
      attendee_name: "Rae",
      attendee_email: null,
      start_at: "2026-10-21T15:00:00.000Z",
      event_id: "evt-r",
      zoom_meeting_id: null,
      meet_join_url: null,
      attendance_status: "attended" as const,
      meeting_type_id: null
    };
    mockUpcoming.mockResolvedValue({ rows: [row], nextCursor: "2026-12-01T15:00:00.000Z|book-1" });
    mockRecent.mockResolvedValue({ rows: [recent], nextCursor: null });
    mockGuests.mockImplementation(async (_businessId, rows) =>
      rows.map((entry) => ({
        ...entry,
        guest_label: entry.attendee_name === "Rae" ? "Rae" : "Ada Lovelace",
        contact_href:
          entry.attendee_name === "Rae"
            ? "/dashboard/customers/%2B17190000099"
            : "/dashboard/customers/%2B17196960714"
      }))
    );

    const first = await get();
    expect(mockGuests).toHaveBeenCalledWith(BIZ, [row]);
    expect(mockGuests).toHaveBeenCalledWith(BIZ, [recent]);
    expect(await first.json()).toMatchObject({
      data: {
        upcoming: [
          { guest_label: "Ada Lovelace", contact_href: "/dashboard/customers/%2B17196960714" }
        ],
        recent: [{ guest_label: "Rae", contact_href: "/dashboard/customers/%2B17190000099" }],
        nextCursor: "2026-12-01T15:00:00.000Z|book-1"
      }
    });

    mockGuests.mockClear();
    mockUpcoming.mockResolvedValue({ rows: [row], nextCursor: null });
    mockGuests.mockResolvedValue([
      { ...row, guest_label: "Ada Lovelace", contact_href: "/dashboard/customers/%2B17196960714" }
    ] as never);
    const more = await GET(new Request(`${BASE}?businessId=${BIZ}&cursor=abc`));
    expect(mockGuests).toHaveBeenCalledWith(BIZ, [row]);
    expect(await more.json()).toMatchObject({
      data: {
        upcoming: [
          { guest_label: "Ada Lovelace", contact_href: "/dashboard/customers/%2B17196960714" }
        ],
        nextCursor: null
      }
    });
  });

  it("still serves bookings when the contact lookup fails", async () => {
    const row = {
      id: "book-1",
      attendee_key: "phone:+17196960714",
      attendee_name: "Pat",
      attendee_email: "pat@example.com",
      start_at: "2026-12-01T15:00:00.000Z",
      event_id: "evt-1",
      zoom_meeting_id: null,
      meet_join_url: null,
      attendance_status: null,
      meeting_type_id: null
    };
    const recent = {
      id: "recent-1",
      attendee_key: "email:rae@example.com",
      attendee_name: null,
      attendee_email: "rae@example.com",
      start_at: "2026-10-21T15:00:00.000Z",
      event_id: "evt-r",
      zoom_meeting_id: null,
      meet_join_url: null,
      attendance_status: "no_show" as const,
      meeting_type_id: null
    };
    mockUpcoming.mockResolvedValue({ rows: [row], nextCursor: "cur" });
    mockRecent.mockResolvedValue({ rows: [recent], nextCursor: null });
    mockGuests.mockRejectedValue(new Error("contacts down"));

    const first = await get();
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      data: {
        page: { id: "page-1" },
        upcoming: [{ guest_label: "Pat", contact_href: null }],
        recent: [
          {
            guest_label: "rae@example.com",
            contact_href: null,
            attendance_status: "no_show"
          }
        ],
        nextCursor: "cur"
      }
    });
    expect(mockWarn).toHaveBeenCalledWith(
      "booking-page: guest labels failed",
      expect.objectContaining({ businessId: BIZ, error: "contacts down" })
    );

    mockWarn.mockClear();
    mockGuests.mockRejectedValue("timeout");
    mockUpcoming.mockResolvedValue({ rows: [row], nextCursor: null });
    const more = await GET(new Request(`${BASE}?businessId=${BIZ}&cursor=abc`));
    expect(more.status).toBe(200);
    expect(await more.json()).toMatchObject({
      data: {
        upcoming: [{ guest_label: "Pat", contact_href: null }],
        nextCursor: null
      }
    });
    expect(mockWarn).toHaveBeenCalledWith(
      "booking-page: guest labels failed",
      expect.objectContaining({ businessId: BIZ, error: "timeout" })
    );
  });

  it("refuses an anonymous caller and rate-limits a hot loop", async () => {
    mockUser.mockResolvedValue(null as never);
    expect((await get()).status).toBe(401);

    mockUser.mockResolvedValue({ id: "u-1", isAdmin: false } as never);
    mockLimit.mockReturnValue({ success: false } as never);
    expect((await get()).status).toBe(429);
  });
});
