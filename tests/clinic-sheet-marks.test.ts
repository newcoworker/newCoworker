import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { markClinicSheetCell } from "@/lib/clinic-sheets/marks";
import { CLINIC_SHEETS_SCOPE } from "@/lib/clinic-sheets/read";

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

function textResponse(status: number, body: string): Response {
  return new Response(body, { status });
}

function jwtScope(body: string): string {
  const assertion = new URLSearchParams(body).get("assertion") ?? "";
  const payload = assertion.split(".")[1] ?? "";
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as { scope?: string };
  return claims.scope ?? "";
}

type Script = {
  meta?: unknown;
  header?: unknown;
  cell?: unknown;
  putStatus?: number;
  tokenStatus?: number;
  throwOn?: "token" | "meta" | "header" | "cell";
  throwValue?: unknown;
};

function scriptedFetch(script: Script, puts: Array<{ url: string; body: string }>) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (isGoogleTokenUrl(url)) {
      if (script.throwOn === "token") throw script.throwValue ?? new Error("token down");
      if (script.tokenStatus) return textResponse(script.tokenStatus, "nope");
      const body = typeof init?.body === "string" ? init.body : "";
      expect(jwtScope(body)).toBe(CLINIC_SHEETS_SCOPE);
      return jsonResponse({ access_token: "tok" });
    }
    if (url.includes("valueInputOption")) {
      puts.push({ url, body: typeof init?.body === "string" ? init.body : "" });
      if (script.putStatus) return textResponse(script.putStatus, "denied");
      return jsonResponse({ updatedCells: 1 });
    }
    if (!url.includes("/values/")) {
      if (script.throwOn === "meta") throw script.throwValue ?? new Error("meta down");
      return jsonResponse(script.meta ?? { sheets: [{ properties: { sheetId: 7, title: "New Patients" } }] });
    }
    if (url.includes("A1%3A")) {
      if (script.throwOn === "header") throw new Error("header down");
      return jsonResponse(script.header ?? { values: [["Sent Welcome Email", "Called", "Texted"]] });
    }
    if (script.throwOn === "cell") throw new Error("cell down");
    return jsonResponse(script.cell ?? { values: [[""]] });
  }) as typeof fetch;
}

const base = {
  key: KEY,
  spreadsheetId: "sheet-1",
  sheetGid: 7,
  sheetRow: 4,
  nowMs: 1_700_000_000_000
};

describe("markClinicSheetCell", () => {
  it("writes SENT into an empty welcome-email cell and asks for the edit scope", async () => {
    const puts: Array<{ url: string; body: string }> = [];
    const result = await markClinicSheetCell({
      ...base,
      mark: "welcome_email",
      fetchImpl: scriptedFetch({}, puts)
    });
    expect(result).toEqual({ ok: true, wrote: true });
    expect(puts[0]?.body).toContain("SENT");
    expect(puts[0]?.url).toContain("A4");
  });

  it("writes X for the call column and leaves a filled cell alone", async () => {
    const puts: Array<{ url: string; body: string }> = [];
    const wrote = await markClinicSheetCell({
      ...base,
      mark: "called",
      fetchImpl: scriptedFetch({ cell: { values: [[""]] }, header: { values: [["Sent Welcome Email", "Called", "Texted"]] } }, puts)
    });
    expect(wrote).toEqual({ ok: true, wrote: true });
    expect(puts[0]?.url).toContain("B4");
    expect(puts[0]?.body).toContain("X");

    const skipped = await markClinicSheetCell({
      ...base,
      mark: "texted",
      fetchImpl: scriptedFetch({ cell: { values: [["x"]] } }, [])
    });
    expect(skipped).toEqual({ ok: true, wrote: false, reason: "already_marked" });
  });

  it("skips a sheet that has no matching header and a gid that is not on the file", async () => {
    const missing = await markClinicSheetCell({
      ...base,
      mark: "called",
      fetchImpl: scriptedFetch({ header: { values: [["Email", "Notes"]] } }, [])
    });
    expect(missing).toEqual({ ok: true, wrote: false, reason: "missing_column" });

    const noValues = await markClinicSheetCell({
      ...base,
      mark: "texted",
      fetchImpl: scriptedFetch({ header: {} }, [])
    });
    expect(noValues).toEqual({ ok: true, wrote: false, reason: "missing_column" });

    const gid = await markClinicSheetCell({
      ...base,
      mark: "called",
      fetchImpl: scriptedFetch({
        meta: { sheets: ["nope", { properties: { sheetId: 7, title: 3 } }, { properties: { sheetId: 9, title: "Other" } }] }
      }, [])
    });
    expect(gid).toEqual({ ok: false, reason: "sheet gid not found" });
  });

  it("quotes a tab title and still writes when the cell read has no values array", async () => {
    const puts: Array<{ url: string; body: string }> = [];
    const result = await markClinicSheetCell({
      ...base,
      mark: "welcome_email",
      fetchImpl: scriptedFetch({
        meta: { sheets: [{ properties: { sheetId: 7, title: "O'Brien" } }] },
        cell: {}
      }, puts)
    });
    expect(result).toEqual({ ok: true, wrote: true });
    expect(decodeURIComponent(puts[0]?.url ?? "")).toContain("O''Brien");
  });

  it("returns the Sheets error for a failed read or a refused write", async () => {
    const meta = await markClinicSheetCell({
      ...base,
      mark: "called",
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
        return textResponse(403, "meta forbidden");
      }) as typeof fetch
    });
    expect(meta).toEqual({ ok: false, reason: "HTTP 403 meta forbidden" });

    const header = await markClinicSheetCell({
      ...base,
      mark: "called",
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
        if (!url.includes("/values/")) return jsonResponse({ sheets: [{ properties: { sheetId: 7, title: "New Patients" } }] });
        return textResponse(500, "header broke");
      }) as typeof fetch
    });
    expect(header).toEqual({ ok: false, reason: "HTTP 500 header broke" });

    const cell = await markClinicSheetCell({
      ...base,
      mark: "called",
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
        if (!url.includes("/values/")) return jsonResponse({ sheets: [{ properties: { sheetId: 7, title: "New Patients" } }] });
        if (url.includes("A1%3A")) return jsonResponse({ values: [["Called"]] });
        return textResponse(403, "cell forbidden");
      }) as typeof fetch
    });
    expect(cell).toEqual({ ok: false, reason: "HTTP 403 cell forbidden" });

    const puts: Array<{ url: string; body: string }> = [];
    const denied = await markClinicSheetCell({
      ...base,
      mark: "called",
      fetchImpl: scriptedFetch({ header: { values: [["Called"]] }, putStatus: 403 }, puts)
    });
    expect(denied).toEqual({ ok: false, reason: "HTTP 403 denied" });
  });

  it("reports a token failure, including a non-Error throw", async () => {
    const down = await markClinicSheetCell({
      ...base,
      mark: "called",
      fetchImpl: scriptedFetch({ throwOn: "token" }, [])
    });
    expect(down).toEqual({ ok: false, reason: "token down" });

    const weird = await markClinicSheetCell({
      ...base,
      mark: "called",
      fetchImpl: scriptedFetch({ throwOn: "token", throwValue: "boom" }, [])
    });
    expect(weird).toEqual({ ok: false, reason: "boom" });
  });

  it("uses the real fetch when none is injected, and treats a null header cell as blank", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = scriptedFetch({ header: { values: [[null, "Called"]] } }, []);
    try {
      const result = await markClinicSheetCell({ ...base, mark: "called" });
      expect(result.ok).toBe(true);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("treats a meta body that is not a sheet list as no gid", async () => {
    const result = await markClinicSheetCell({
      ...base,
      mark: "called",
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
        return jsonResponse(null);
      }) as typeof fetch
    });
    expect(result).toEqual({ ok: false, reason: "sheet gid not found" });

    const numberBody = await markClinicSheetCell({
      ...base,
      mark: "called",
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (isGoogleTokenUrl(url)) return jsonResponse({ access_token: "tok" });
        return jsonResponse(1);
      }) as typeof fetch
    });
    expect(numberBody).toEqual({ ok: false, reason: "sheet gid not found" });
  });
});
