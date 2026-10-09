import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  clinicSheetsAccessToken,
  clinicSheetsKeyFromEnv,
  readClinicSheetTab,
  type ClinicSheetTokenCache
} from "@/lib/clinic-sheets/read";
import { CLINIC_SHEET_MAX_ROWS, CLINIC_SHEET_PAGE_ROWS, clinicSheetRowLimit } from "@/lib/clinic-sheets/rows";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEY = {
  client_email: "clinic-sheets@new-coworker.iam.gserviceaccount.com",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  project_id: "new-coworker"
};

function isGoogleTokenUrl(raw: string): boolean {
  try {
    return new URL(raw).hostname === "oauth2.googleapis.com";
  } catch {
    return false;
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

const noopSleep = async () => {};

function metaSheet(partial: {
  sheetId?: number;
  title?: string;
  rowCount?: number;
  grid?: boolean;
} = {}): { sheets: Array<{ properties?: Record<string, unknown> }> } {
  const properties: Record<string, unknown> = {};
  if (partial.sheetId !== undefined) properties.sheetId = partial.sheetId;
  if (partial.title !== undefined) properties.title = partial.title;
  if (partial.rowCount !== undefined) properties.gridProperties = { rowCount: partial.rowCount };
  if (partial.grid && partial.rowCount === undefined) properties.gridProperties = {};
  return { sheets: [{ properties }] };
}

describe("clinicSheetsKeyFromEnv", () => {
  it("returns null for a missing or unusable key", () => {
    expect(clinicSheetsKeyFromEnv(null)).toBeNull();
    expect(clinicSheetsKeyFromEnv("")).toBeNull();
    expect(clinicSheetsKeyFromEnv("not-json")).toBeNull();
  });

  it("returns the service account fields", () => {
    expect(clinicSheetsKeyFromEnv(JSON.stringify(KEY))?.client_email).toBe(KEY.client_email);
  });
});

describe("readClinicSheetTab", () => {
  it("returns the grid for the gid, including a renamed tab", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (isGoogleTokenUrl(url)) {
        return jsonResponse({ access_token: "tok" });
      }
      if (url.includes("/values/")) {
        return jsonResponse({ values: [["First Name"], ["Ada", null]] });
      }
      return jsonResponse(metaSheet({ sheetId: 660314714, title: "Zapier_data renamed", rowCount: 40 }));
    }) as typeof fetch;

    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 660314714,
      fetchImpl,
      nowMs: 1_700_000_000_000
    });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.truncated).toBe(false);
    expect(read.grid.title).toBe("Zapier_data renamed");
    expect(read.grid.values).toEqual([
      ["First Name"],
      ["Ada", ""]
    ]);
    expect(urls.some((url) => url.includes("gridProperties.rowCount"))).toBe(true);
    expect(urls.some((url) => url.includes("Zapier_data%20renamed") && url.includes("A1%3AZ40"))).toBe(
      true
    );
  });

  it("uses the global fetch when none is injected", async () => {
    const fetchImpl = vi.fn(async () => {
      throw "default fetch";
    });
    vi.stubGlobal("fetch", fetchImpl);
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      sleepImpl: noopSleep
    });
    expect(read).toMatchObject({ ok: false, status: 0, detail: "default fetch", stage: "token" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("reports a token exchange failure that is not an Error", async () => {
    const fetchImpl = (async () => {
      throw "token down";
    }) as typeof fetch;
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl,
      sleepImpl: noopSleep
    });
    expect(read).toMatchObject({ ok: false, status: 0, detail: "token down", stage: "token" });
  });

  it("reports a token exchange failure", async () => {
    const fetchImpl = (async () => new Response("nope", { status: 401 })) as typeof fetch;
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl,
      nowMs: 1_700_000_000_000
    });
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.status).toBe(401);
    expect(read.stage).toBe("token");
    expect(read.detail).toContain("401");
  });

  it("reports a metadata failure, including a removed share", async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
      return new Response("The caller does not have permission", { status: 403 });
    }) as typeof fetch;
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl
    });
    expect(read).toMatchObject({ ok: false, status: 403 });
  });

  it("reports a missing gid", async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
      return jsonResponse({ sheets: [{ properties: { sheetId: 9, title: "Other" } }] });
    }) as typeof fetch;
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl
    });
    expect(read).toEqual({ ok: false, status: 404, detail: "sheet gid not found", stage: "gid" });
  });

  it("reports a values read failure", async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
      if (url.includes("/values/")) return new Response("boom", { status: 500 });
      return jsonResponse({ sheets: [{ properties: { sheetId: 1, title: "Tab" } }] });
    }) as typeof fetch;
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl,
      sleepImpl: noopSleep
    });
    expect(read).toMatchObject({ ok: false, status: 500, detail: "boom", stage: "values" });
  });

  it("treats a sheet with no value rows as an empty grid", async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
      if (url.includes("/values/")) return jsonResponse({});
      return jsonResponse({ sheets: [{ properties: { sheetId: 1, title: "Tab" } }] });
    }) as typeof fetch;
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl
    });
    expect(read).toEqual({ ok: true, grid: { title: "Tab", values: [] }, truncated: false });
  });

  it("retries a values HTTP 500 and then returns the grid", async () => {
    let valuesCalls = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
      if (url.includes("/values/")) {
        valuesCalls += 1;
        if (valuesCalls === 1) {
          return new Response('{"error":{"code":500,"message":"Internal error encountered."}}', {
            status: 500
          });
        }
        return jsonResponse({ values: [["First Name"], ["Ada"]] });
      }
      return jsonResponse(metaSheet({ sheetId: 1, title: "Tab", rowCount: 20 }));
    }) as typeof fetch;
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "1_9n-2eJeK6wLQ_KNa4k427SxJUaZhsbkY5cjTPPime8",
      sheetGid: 1,
      fetchImpl
    });
    expect(valuesCalls).toBe(2);
    expect(read).toEqual({
      ok: true,
      truncated: false,
      grid: { title: "Tab", values: [["First Name"], ["Ada"]] }
    });
  });

  it("retries a metadata 503, returns a values 429 without another try, and does not retry a 403", async () => {
    const delays: number[] = [];
    let metaCalls = 0;
    let valuesCalls = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
      if (url.includes("/values/")) {
        valuesCalls += 1;
        return new Response("slow down", { status: 429 });
      }
      metaCalls += 1;
      if (metaCalls === 1) return new Response("unavailable", { status: 503 });
      return jsonResponse(metaSheet({ sheetId: 1, title: "Tab", rowCount: 2 }));
    }) as typeof fetch;
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl,
      sleepImpl: async (ms) => {
        delays.push(ms);
      }
    });
    expect(read).toMatchObject({ ok: false, status: 429, stage: "values" });
    expect(metaCalls).toBe(2);
    expect(valuesCalls).toBe(1);
    expect(delays.length).toBe(1);
    expect(delays[0]).toBeGreaterThanOrEqual(250);
    expect(delays[0]).toBeLessThan(350);

    const forbidden = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
      return new Response("nope", { status: 403 });
    }) as typeof fetch;
    const denied = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl: forbidden,
      sleepImpl: async () => {
        throw new Error("403 must not be retried");
      }
    });
    expect(denied).toMatchObject({ ok: false, status: 403, stage: "metadata" });
  });

  it("retries a request timeout and a token HTTP 500, and stops on a token 401", async () => {
    let tokenCalls = 0;
    let valuesCalls = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (isGoogleTokenUrl(url)) {
        tokenCalls += 1;
        if (tokenCalls === 1) return new Response("token down", { status: 500 });
        return jsonResponse({ access_token: "tok" });
      }
      if (url.includes("/values/")) {
        valuesCalls += 1;
        if (valuesCalls === 1) return new Response("timeout", { status: 408 });
        return jsonResponse({ values: [] });
      }
      return jsonResponse(metaSheet({ sheetId: 1, title: "Tab" }));
    }) as typeof fetch;
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl,
      sleepImpl: noopSleep
    });
    expect(tokenCalls).toBe(2);
    expect(valuesCalls).toBe(2);
    expect(read).toMatchObject({ ok: true, truncated: false });

    let deniedTokens = 0;
    const unauthorized = (async () => {
      deniedTokens += 1;
      return new Response("no", { status: 401 });
    }) as typeof fetch;
    const denied = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl: unauthorized,
      sleepImpl: async () => {
        throw new Error("401 must not be retried");
      }
    });
    expect(deniedTokens).toBe(1);
    expect(denied).toMatchObject({ ok: false, status: 401, stage: "token" });
  });

  it("retries a values fetch that throws and then reads the grid", async () => {
    let valuesCalls = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
      if (url.includes("/values/")) {
        valuesCalls += 1;
        if (valuesCalls === 1) throw new Error("socket hang up");
        return jsonResponse({ values: [["First Name", "Last"], ["Ada", 1]] });
      }
      return jsonResponse(metaSheet({ sheetId: 1, title: "Tab", rowCount: 5 }));
    }) as typeof fetch;
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl,
      sleepImpl: noopSleep
    });
    expect(valuesCalls).toBe(2);
    expect(read).toEqual({
      ok: true,
      truncated: false,
      grid: {
        title: "Tab",
        values: [
          ["First Name", "Last"],
          ["Ada", "1"]
        ]
      }
    });
  });

  it("does not retry a metadata or values body that is not JSON", async () => {
    const badMeta = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
      return new Response("not-json", { status: 200 });
    }) as typeof fetch;
    const metaRead = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl: badMeta,
      sleepImpl: async () => {
        throw new Error("bad metadata json must not be retried");
      }
    });
    expect(metaRead).toMatchObject({ ok: false, status: 200, stage: "metadata" });

    const untitled = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
      return jsonResponse({ sheets: [{ properties: { sheetId: 1 } }] });
    }) as typeof fetch;
    const noTitle = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl: untitled
    });
    expect(noTitle).toMatchObject({ ok: false, status: 404, stage: "gid" });

    let valuesCalls = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
      if (url.includes("/values/")) {
        valuesCalls += 1;
        return new Response("not-json", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return jsonResponse(metaSheet({ sheetId: 1, title: "Tab", rowCount: 3 }));
    }) as typeof fetch;
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl,
      sleepImpl: async () => {
        throw new Error("bad json must not be retried");
      }
    });
    expect(valuesCalls).toBe(1);
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.stage).toBe("values");
    expect(read.status).toBe(200);
  });

  it("treats a null metadata body and a non-object values body as an empty miss", async () => {
    const missing = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
      return jsonResponse(null);
    }) as typeof fetch;
    const gid = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl: missing
    });
    expect(gid).toMatchObject({ ok: false, status: 404, stage: "gid" });

    const numeric = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
      if (url.includes("/values/")) return jsonResponse(1);
      return jsonResponse(1);
    }) as typeof fetch;
    const noProps = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl: numeric
    });
    expect(noProps).toMatchObject({ ok: false, status: 404, stage: "gid" });

    const blankProps = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
      return jsonResponse({ sheets: [{}] });
    }) as typeof fetch;
    const missingProps = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl: blankProps
    });
    expect(missingProps).toMatchObject({ ok: false, status: 404, stage: "gid" });
  });

  it("pages a full window and stops when a later window is short", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
      if (url.includes("/values/")) {
        if (url.includes(`A1%3AZ${CLINIC_SHEET_PAGE_ROWS}`)) {
          return jsonResponse({ values: Array.from({ length: CLINIC_SHEET_PAGE_ROWS }, () => ["x"]) });
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ values: [["y"], "nope", [undefined]] }),
          text: async () => ""
        } as Response;
      }
      return jsonResponse(
        metaSheet({ sheetId: 1, title: "Tab", rowCount: CLINIC_SHEET_PAGE_ROWS + 10 })
      );
    }) as typeof fetch;
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl
    });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.truncated).toBe(false);
    expect(read.grid.values).toHaveLength(CLINIC_SHEET_PAGE_ROWS + 3);
    expect(read.grid.values.at(-2)).toEqual([]);
    expect(read.grid.values.at(-1)).toEqual([""]);
    expect(urls.some((url) => url.includes(`A${CLINIC_SHEET_PAGE_ROWS + 1}%3A`))).toBe(true);
    expect(urls.some((url) => url.includes(`A${CLINIC_SHEET_PAGE_ROWS * 2 + 1}`))).toBe(false);
  });

  it("reports truncation when every window through the cap is full", async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
      if (url.includes("/values/")) {
        return jsonResponse({ values: Array.from({ length: CLINIC_SHEET_PAGE_ROWS }, () => ["x"]) });
      }
      return jsonResponse(
        metaSheet({ sheetId: 1, title: "Tab", rowCount: clinicSheetRowLimit(1_000_000).limit + 50 })
      );
    }) as typeof fetch;
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl
    });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.truncated).toBe(true);
    expect(read.grid.values).toHaveLength(clinicSheetRowLimit(1_000_000).limit);
  });

  it("does not mark a grid that fits as truncated when the last window is full", async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
      if (url.includes("/values/")) return jsonResponse({ values: [["only"]] });
      return jsonResponse(metaSheet({ sheetId: 1, title: "Tab", rowCount: 1, grid: true }));
    }) as typeof fetch;
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl
    });
    expect(read).toEqual({
      ok: true,
      truncated: false,
      grid: { title: "Tab", values: [["only"]] }
    });
  });

  it("reads a sheet whose grid properties omit the row count as one page", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
      if (url.includes("/values/")) return jsonResponse({ values: [["H"]] });
      return jsonResponse(metaSheet({ sheetId: 1, title: "O'Brien", grid: true }));
    }) as typeof fetch;
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl
    });
    expect(read.ok).toBe(true);
    expect(
      urls.some(
        (url) => url.includes("O''Brien") && url.includes(`A1%3AZ${CLINIC_SHEET_PAGE_ROWS}`)
      )
    ).toBe(true);
  });

  it("reads a remembered tab without listing tabs, including a later short page", async () => {
    const urls: string[] = [];
    let valuesCalls = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("/values/")) {
        valuesCalls += 1;
        if (valuesCalls === 1) {
          return jsonResponse({ values: Array.from({ length: CLINIC_SHEET_PAGE_ROWS }, () => ["x"]) });
        }
        return jsonResponse({ values: [["y"]] });
      }
      return new Response("metadata must not be called", { status: 500 });
    }) as typeof fetch;
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      token: "already",
      knownTitle: "Remembered",
      fetchImpl
    });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.grid.title).toBe("Remembered");
    expect(read.truncated).toBe(false);
    expect(read.grid.values).toHaveLength(CLINIC_SHEET_PAGE_ROWS + 1);
    expect(urls.some((url) => url.includes("fields="))).toBe(false);
    expect(urls.some((url) => isGoogleTokenUrl(url))).toBe(false);
    expect(urls.some((url) => url.includes("Remembered") && url.includes(`A1%3AZ${CLINIC_SHEET_PAGE_ROWS}`))).toBe(
      true
    );
  });

  it("reports truncation when a remembered tab fills the row cap", async () => {
    let valuesCalls = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/values/")) {
        valuesCalls += 1;
        return jsonResponse({ values: Array.from({ length: CLINIC_SHEET_PAGE_ROWS }, () => ["x"]) });
      }
      return new Response("no", { status: 500 });
    }) as typeof fetch;
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      token: "already",
      knownTitle: "Remembered",
      fetchImpl
    });
    expect(valuesCalls).toBe(CLINIC_SHEET_MAX_ROWS / CLINIC_SHEET_PAGE_ROWS);
    expect(read).toMatchObject({ ok: true, truncated: true });
  });

  it("does not list tabs when a remembered title hits a 429 or a 500", async () => {
    const limited = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/values/")) return new Response("quota", { status: 429 });
      return new Response("metadata", { status: 200 });
    }) as typeof fetch;
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      token: "already",
      knownTitle: "Remembered",
      fetchImpl: limited,
      sleepImpl: async () => {
        throw new Error("429 must not be retried");
      }
    });
    expect(read).toMatchObject({ ok: false, status: 429, stage: "values" });

    let valuesCalls = 0;
    let metaCalls = 0;
    const flaky = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("fields=")) {
        metaCalls += 1;
        return new Response("metadata", { status: 200 });
      }
      valuesCalls += 1;
      if (valuesCalls === 1) return new Response("down", { status: 500 });
      return jsonResponse({ values: [["H"]] });
    }) as typeof fetch;
    const recovered = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      token: "already",
      knownTitle: "Remembered",
      fetchImpl: flaky,
      sleepImpl: noopSleep
    });
    expect(recovered).toMatchObject({ ok: true, truncated: false });
    expect(valuesCalls).toBe(2);
    expect(metaCalls).toBe(0);
  });

  it("refreshes tab metadata when the remembered title is rejected", async () => {
    const urls: string[] = [];
    let valuesCalls = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("/values/")) {
        valuesCalls += 1;
        if (url.includes("Old%20Name") || url.includes("Old Name")) {
          return new Response("Unable to parse range", { status: 400 });
        }
        return jsonResponse({ values: [["First Name"], ["Ada"]] });
      }
      return jsonResponse(metaSheet({ sheetId: 1, title: "New Name", rowCount: 2 }));
    }) as typeof fetch;
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      token: "already",
      knownTitle: "Old Name",
      fetchImpl,
      sleepImpl: async () => {
        throw new Error("a 400 must not be retried");
      }
    });
    expect(valuesCalls).toBe(2);
    expect(read).toEqual({
      ok: true,
      truncated: false,
      grid: { title: "New Name", values: [["First Name"], ["Ada"]] }
    });
    expect(urls.some((url) => url.includes("fields="))).toBe(true);
  });

  it("returns the metadata or values failure when a remembered title is rejected", async () => {
    const metaDenied = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/values/")) return new Response("bad range", { status: 400 });
      return new Response("no share", { status: 403 });
    }) as typeof fetch;
    const denied = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      token: "already",
      knownTitle: "Old Name",
      fetchImpl: metaDenied,
      sleepImpl: noopSleep
    });
    expect(denied).toMatchObject({ ok: false, status: 403, stage: "metadata" });

    const valuesDown = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("Old")) return new Response("bad range", { status: 400 });
      if (url.includes("/values/")) return new Response("down", { status: 500 });
      return jsonResponse(metaSheet({ sheetId: 1, title: "New Name", rowCount: 2 }));
    }) as typeof fetch;
    const failed = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      token: "already",
      knownTitle: "Old",
      fetchImpl: valuesDown,
      sleepImpl: noopSleep
    });
    expect(failed).toMatchObject({ ok: false, status: 500, stage: "values" });
  });

  it("lists tabs when the remembered title is blank", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("/values/")) return jsonResponse({ values: [["H"]] });
      return jsonResponse(metaSheet({ sheetId: 1, title: "Tab", rowCount: 1 }));
    }) as typeof fetch;
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      token: "already",
      knownTitle: "   ",
      fetchImpl
    });
    expect(read).toMatchObject({ ok: true, grid: { title: "Tab" } });
    expect(urls.some((url) => url.includes("fields="))).toBe(true);
  });

  it("does not retry a token 429", async () => {
    let tokenCalls = 0;
    const fetchImpl = (async () => {
      tokenCalls += 1;
      return new Response("quota", { status: 429 });
    }) as typeof fetch;
    const read = await readClinicSheetTab({
      key: KEY,
      spreadsheetId: "sheet-1",
      sheetGid: 1,
      fetchImpl,
      sleepImpl: async () => {
        throw new Error("token 429 must not be retried");
      }
    });
    expect(tokenCalls).toBe(1);
    expect(read).toMatchObject({ ok: false, status: 429, stage: "token" });
  });
});

describe("clinicSheetsAccessToken", () => {
  const NOW = 1_700_000_000_000;

  function tokenFetch(tokens: string[]): typeof fetch {
    return (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (!isGoogleTokenUrl(url)) return new Response("not token", { status: 500 });
      const next = tokens.shift();
      if (!next) return new Response("empty", { status: 500 });
      if (next.startsWith("HTTP ")) {
        return new Response(next, { status: Number(next.slice(5, 8)) });
      }
      return jsonResponse({ access_token: next });
    }) as typeof fetch;
  }

  it("reuses a token until near expiry and mints again after that", async () => {
    const cache: ClinicSheetTokenCache = { current: null };
    const fetchImpl = tokenFetch(["first", "second"]);
    const first = await clinicSheetsAccessToken({
      key: KEY,
      fetchImpl,
      nowMs: NOW,
      sleepImpl: noopSleep,
      cache
    });
    expect(first).toEqual({ ok: true, token: "first" });
    const again = await clinicSheetsAccessToken({
      key: KEY,
      fetchImpl,
      nowMs: NOW + 49 * 60 * 1000,
      sleepImpl: noopSleep,
      cache
    });
    expect(again).toEqual({ ok: true, token: "first" });
    const expired = await clinicSheetsAccessToken({
      key: KEY,
      fetchImpl,
      nowMs: cache.current!.freshUntilMs,
      sleepImpl: noopSleep,
      cache
    });
    expect(expired).toEqual({ ok: true, token: "second" });
  });

  it("mints a new token for a different robot and when no cache is passed", async () => {
    const cache: ClinicSheetTokenCache = {
      current: { email: "other@x", token: "stale", freshUntilMs: NOW + 60_000 }
    };
    const fetchImpl = tokenFetch(["fresh"]);
    const other = await clinicSheetsAccessToken({
      key: KEY,
      fetchImpl,
      nowMs: NOW,
      cache
    });
    expect(other).toEqual({ ok: true, token: "fresh" });
    expect(cache.current?.email).toBe(KEY.client_email);

    const uncached = tokenFetch(["once", "twice"]);
    const a = await clinicSheetsAccessToken({
      key: KEY,
      fetchImpl: uncached,
      nowMs: NOW,
      sleepImpl: noopSleep
    });
    const b = await clinicSheetsAccessToken({
      key: KEY,
      fetchImpl: uncached,
      nowMs: NOW,
      sleepImpl: noopSleep
    });
    expect(a).toEqual({ ok: true, token: "once" });
    expect(b).toEqual({ ok: true, token: "twice" });
  });

  it("does not store a failed mint, and uses the global fetch when none is passed", async () => {
    const cache: ClinicSheetTokenCache = { current: null };
    const denied = await clinicSheetsAccessToken({
      key: KEY,
      fetchImpl: tokenFetch(["HTTP 401"]),
      nowMs: NOW,
      sleepImpl: async () => {
        throw new Error("401 must not be retried");
      },
      cache
    });
    expect(denied).toMatchObject({ ok: false, status: 401, stage: "token" });
    expect(cache.current).toBeNull();

    const fetchImpl = vi.fn(async () => jsonResponse({ access_token: "global" }));
    vi.stubGlobal("fetch", fetchImpl);
    const minted = await clinicSheetsAccessToken({ key: KEY, nowMs: NOW, sleepImpl: noopSleep });
    expect(minted).toEqual({ ok: true, token: "global" });
    expect(fetchImpl).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
