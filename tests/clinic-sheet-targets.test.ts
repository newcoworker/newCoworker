/**
 * Pins loadClinicSheetTargets: the poller and the push webhook read the
 * clinic_sheet_targets table, and each target carries the location id
 * and timezone of its business_locations row. A read error, a malformed
 * row, or zero rows fails closed, never a silent empty poll.
 */
import { describe, expect, it } from "vitest";
import {
  CLINIC_SHEETS_BUSINESS_ID,
  loadClinicSheetTargets
} from "@/lib/clinic-sheets/config";

type QueryCapture = {
  columns: string;
  eqColumn: string;
  eqValue: string;
  orderColumn: string;
};

function targetRow(overrides: Record<string, unknown> = {}) {
  return {
    spreadsheet_id: "sheet-1",
    sheet_gid: 7,
    clinic_name: "Eros Vitality",
    require_10_day: false,
    location_id: "loc-eros",
    business_locations: { timezone: "America/New_York" },
    ...overrides
  };
}

function makeDb(
  rows: unknown[] | null,
  error: { message: string } | null = null,
  capture?: QueryCapture
) {
  return {
    from(table: string) {
      expect(table).toBe("clinic_sheet_targets");
      return {
        select(columns: string) {
          return {
            eq(column: string, value: string) {
              return {
                order(orderColumn: string) {
                  if (capture) {
                    capture.columns = columns;
                    capture.eqColumn = column;
                    capture.eqValue = value;
                    capture.orderColumn = orderColumn;
                  }
                  return Promise.resolve({ data: rows, error });
                }
              };
            }
          };
        }
      };
    }
  };
}

describe("loadClinicSheetTargets", () => {
  it("maps rows to targets with the location id and timezone", async () => {
    const capture = {} as QueryCapture;
    const rows = [
      targetRow(),
      targetRow({
        spreadsheet_id: "sheet-2",
        sheet_gid: 9,
        clinic_name: "Dane Functional Health",
        require_10_day: true,
        location_id: "loc-dane",
        business_locations: { timezone: "America/Los_Angeles" }
      })
    ];
    const result = await loadClinicSheetTargets(makeDb(rows, null, capture) as never);
    expect(result).toEqual({
      ok: true,
      targets: [
        {
          spreadsheetId: "sheet-1",
          sheetGid: 7,
          clinicName: "Eros Vitality",
          require10Day: false,
          locationId: "loc-eros",
          timezone: "America/New_York"
        },
        {
          spreadsheetId: "sheet-2",
          sheetGid: 9,
          clinicName: "Dane Functional Health",
          require10Day: true,
          locationId: "loc-dane",
          timezone: "America/Los_Angeles"
        }
      ]
    });
    expect(capture.eqColumn).toBe("business_id");
    expect(capture.eqValue).toBe(CLINIC_SHEETS_BUSINESS_ID);
    expect(capture.orderColumn).toBe("clinic_name");
    expect(capture.columns).toContain("business_locations");
    expect(capture.columns).toContain("timezone");
  });

  it("keeps a null location timezone as a fall-through, not an error", async () => {
    const result = await loadClinicSheetTargets(
      makeDb([targetRow({ business_locations: { timezone: null } })]) as never
    );
    expect(result).toEqual({
      ok: true,
      targets: [
        expect.objectContaining({ clinicName: "Eros Vitality", timezone: null })
      ]
    });
  });

  it("accepts a numeric string gid, the shape PostgREST can return for a bigint", async () => {
    const result = await loadClinicSheetTargets(
      makeDb([targetRow({ sheet_gid: "660314714" })]) as never
    );
    expect(result).toEqual({
      ok: true,
      targets: [expect.objectContaining({ sheetGid: 660314714 })]
    });
  });

  it("fails closed on a read error, a throw, a malformed row, and zero rows", async () => {
    const readError = await loadClinicSheetTargets(
      makeDb(null, { message: "table down" }) as never
    );
    expect(readError).toEqual({ ok: false, error: "table down" });

    const throwing = {
      from() {
        throw new Error("client down");
      }
    };
    expect(await loadClinicSheetTargets(throwing as never)).toEqual({
      ok: false,
      error: "client down"
    });

    const malformed = await loadClinicSheetTargets(
      makeDb([targetRow({ location_id: "  " })]) as never
    );
    expect(malformed.ok).toBe(false);

    const nonIntegerGid = await loadClinicSheetTargets(
      makeDb([targetRow({ sheet_gid: 7.5 })]) as never
    );
    expect(nonIntegerGid.ok).toBe(false);

    const badZone = await loadClinicSheetTargets(
      makeDb([targetRow({ business_locations: { timezone: 42 } })]) as never
    );
    expect(badZone.ok).toBe(false);

    const empty = await loadClinicSheetTargets(makeDb([]) as never);
    expect(empty).toEqual({ ok: false, error: "No clinic sheet targets are configured" });

    const noRows = await loadClinicSheetTargets(makeDb(null) as never);
    expect(noRows.ok).toBe(false);
  });
});
