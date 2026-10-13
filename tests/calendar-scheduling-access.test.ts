/**
 * Scheduling-platform rows on the Bookings read/write card.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/vagaro-connections", () => ({ getPublicVagaroConnection: vi.fn() }));
vi.mock("@/lib/db/acuity-connections", () => ({ getPublicAcuityConnection: vi.fn() }));
vi.mock("@/lib/db/cal-connections", () => ({ getPublicCalConnection: vi.fn() }));
vi.mock("@/lib/db/calendly-connections", () => ({ listCalendlyConnections: vi.fn() }));
vi.mock("@/lib/voice-tools/connections", () => ({ resolveCalendarConnection: vi.fn() }));

import { getPublicVagaroConnection } from "@/lib/db/vagaro-connections";
import { getPublicAcuityConnection } from "@/lib/db/acuity-connections";
import { getPublicCalConnection } from "@/lib/db/cal-connections";
import { listCalendlyConnections } from "@/lib/db/calendly-connections";
import { resolveCalendarConnection } from "@/lib/voice-tools/connections";
import { listSchedulingCalendarChoices } from "@/lib/calendar-tools/scheduling-access";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CAL = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ACUITY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const VAGARO = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CALENDLY = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getPublicVagaroConnection).mockResolvedValue(null);
  vi.mocked(getPublicAcuityConnection).mockResolvedValue(null);
  vi.mocked(getPublicCalConnection).mockResolvedValue(null);
  vi.mocked(listCalendlyConnections).mockResolvedValue([]);
  vi.mocked(resolveCalendarConnection).mockResolvedValue(null);
});

describe("listSchedulingCalendarChoices", () => {
  it("lists active scheduling accounts and locks the booking account", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "cal",
      connectionId: CAL.toUpperCase(),
      providerConfigKey: "cal"
    } as never);
    vi.mocked(getPublicVagaroConnection).mockResolvedValue({
      id: VAGARO,
      is_active: false,
      needs_reauth: false
    } as never);
    vi.mocked(getPublicAcuityConnection).mockResolvedValue({
      id: ACUITY,
      is_active: true,
      needs_reauth: true
    } as never);
    vi.mocked(getPublicCalConnection).mockResolvedValue({
      id: CAL,
      is_active: true,
      needs_reauth: false,
      account_email: null,
      account_name: null,
      username: "ba-fitness"
    } as never);
    vi.mocked(listCalendlyConnections).mockResolvedValue([
      {
        id: CALENDLY,
        is_active: true,
        needs_reauth: false,
        account_email: "brett@example.com"
      },
      {
        id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
        is_active: true,
        needs_reauth: false,
        account_email: "  "
      },
      {
        id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        is_active: false,
        needs_reauth: false,
        account_email: "off@example.com"
      }
    ] as never);

    const choices = await listSchedulingCalendarChoices(BIZ);
    expect(choices).toEqual([
      {
        ref: `acuity:${ACUITY}`,
        provider: "acuity",
        label: "Acuity",
        email: null,
        needsReauth: true,
        alwaysIncluded: false
      },
      {
        ref: `cal:${CAL}`,
        provider: "cal",
        label: "Cal.com: ba-fitness",
        email: "ba-fitness",
        needsReauth: false,
        alwaysIncluded: true
      },
      {
        ref: `calendly:${CALENDLY}`,
        provider: "calendly",
        label: "Calendly: brett@example.com",
        email: "brett@example.com",
        needsReauth: false,
        alwaysIncluded: false
      },
      {
        ref: "calendly:ffffffff-ffff-4fff-8fff-ffffffffffff",
        provider: "calendly",
        label: "Calendly",
        email: null,
        needsReauth: false,
        alwaysIncluded: false
      }
    ]);
  });

  it("uses the account name when Cal.com has no username, and returns nothing when nothing is connected", async () => {
    vi.mocked(getPublicCalConnection).mockResolvedValue({
      id: CAL,
      is_active: true,
      needs_reauth: false,
      account_email: "owner@cal.com",
      account_name: "Ignored",
      username: "ignored"
    } as never);
    const emailed = await listSchedulingCalendarChoices(BIZ);
    expect(emailed[0]).toMatchObject({ label: "Cal.com: owner@cal.com", email: "owner@cal.com" });

    vi.mocked(getPublicCalConnection).mockResolvedValue({
      id: CAL,
      is_active: true,
      needs_reauth: false,
      account_email: null,
      account_name: "BA Fitness",
      username: null
    } as never);
    const named = await listSchedulingCalendarChoices(BIZ);
    expect(named).toEqual([
      expect.objectContaining({ label: "Cal.com: BA Fitness", email: "BA Fitness", alwaysIncluded: false })
    ]);

    vi.mocked(getPublicCalConnection).mockResolvedValue({
      id: CAL,
      is_active: true,
      needs_reauth: false,
      account_email: null,
      account_name: null,
      username: null
    } as never);
    const bare = await listSchedulingCalendarChoices(BIZ);
    expect(bare[0]).toMatchObject({ label: "Cal.com", email: null });

    vi.mocked(getPublicCalConnection).mockResolvedValue(null);
    vi.mocked(getPublicVagaroConnection).mockResolvedValue({
      id: VAGARO,
      is_active: true,
      needs_reauth: false
    } as never);
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "vagaro",
      connectionId: VAGARO,
      providerConfigKey: "vagaro"
    } as never);
    const vagaro = await listSchedulingCalendarChoices(BIZ);
    expect(vagaro).toEqual([
      expect.objectContaining({ provider: "vagaro", label: "Vagaro", alwaysIncluded: true, email: null })
    ]);

    vi.mocked(getPublicVagaroConnection).mockResolvedValue(null);
    vi.mocked(resolveCalendarConnection).mockResolvedValue(null);
    await expect(listSchedulingCalendarChoices(BIZ)).resolves.toEqual([]);
  });
});
