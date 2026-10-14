/**
 * Book up to (`booking_pages.max_advance_days`) as the event-search window.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";
import { readBookingSearchHorizonDays } from "@/lib/booking-page/search-horizon";

const BIZ = "11111111-1111-4111-8111-111111111111";

function pageClient(result: { data: unknown; error: { message: string } | null }) {
  return {
    from() {
      return {
        select() {
          return {
            eq() {
              return { maybeSingle: async () => result };
            }
          };
        }
      };
    }
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("readBookingSearchHorizonDays", () => {
  it("reads Book up to, and uses 14 when the page or the value is missing", async () => {
    const sixty = pageClient({ data: { max_advance_days: 60 }, error: null });
    await expect(readBookingSearchHorizonDays(BIZ, sixty as never)).resolves.toBe(60);

    const missing = pageClient({ data: null, error: null });
    await expect(readBookingSearchHorizonDays(BIZ, missing as never)).resolves.toBe(14);

    const blank = pageClient({ data: {}, error: null });
    await expect(readBookingSearchHorizonDays(BIZ, blank as never)).resolves.toBe(14);

    const refused = pageClient({ data: null, error: { message: "down" } });
    await expect(readBookingSearchHorizonDays(BIZ, refused as never)).resolves.toBe(14);
  });

  it("uses the service client when none is passed", async () => {
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(
      pageClient({ data: { max_advance_days: 7 }, error: null }) as never
    );
    await expect(readBookingSearchHorizonDays(BIZ)).resolves.toBe(7);
    expect(createSupabaseServiceClient).toHaveBeenCalled();
  });

  it("falls back to 14 when the read throws", async () => {
    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no env"));
    await expect(readBookingSearchHorizonDays(BIZ)).resolves.toBe(14);
    expect(logger.warn).toHaveBeenCalledWith(
      "booking search horizon: page read failed, using 14 days",
      expect.objectContaining({ businessId: BIZ, error: "no env" })
    );

    const thrown = {
      from() {
        return {
          select() {
            return {
              eq() {
                return {
                  maybeSingle: async () => {
                    throw "page string";
                  }
                };
              }
            };
          }
        };
      }
    };
    await expect(readBookingSearchHorizonDays(BIZ, thrown as never)).resolves.toBe(14);
  });
});
