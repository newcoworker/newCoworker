import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { containsJson } from "@/lib/supabase/json-contains";
import { AIFLOW_SCREENSHOT_BUCKET } from "../supabase/functions/_shared/email_screenshot_copy.ts";

/**
 * Real supabase-js serialization, with fetch captured so the
 * query string is the one the client would send. A mocked query builder
 * never calls this encoder. That is how PR #2183 stayed green: the
 * screenshot scan passed an array of objects to .contains(), the unit mock
 * recorded that array, and supabase-js joined it into "{[object Object]}".
 *
 * The nightly prune then matched nothing from 2026-11-01 through
 * 2026-11-10. Reintroducing that call fails the lint. Reintroducing that
 * encoding inside containsJson fails the query-string assertion here.
 * tests/worker-integration/json-contains.itest.ts runs the same filter
 * against a real Supabase API and expects the inserted row back.
 */

const SCREENSHOT_NEEDLE = [{ bucket: AIFLOW_SCREENSHOT_BUCKET }];
const DOC_NEEDLE = [{ storage_path: "inbound/msg1/0-quotes.pdf" }];

function capturingClient(): { client: SupabaseClient; urls: string[] } {
  const urls: string[] = [];
  const client = createClient("http://127.0.0.1:54321", "test-service-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        urls.push(url);
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
    }
  });
  return { client, urls };
}

function filterValue(url: string, column: string): string | null {
  return new URL(url).searchParams.get(column);
}

describe("containsJson wire format", () => {
  it("sends JSON text for the screenshot prune and the doc-source ownership gate", async () => {
    const { client, urls } = capturingClient();

    await containsJson(client.from("email_log").select("id"), "attachments", SCREENSHOT_NEEDLE);
    expect(filterValue(urls[0], "attachments")).toBe(`cs.${JSON.stringify(SCREENSHOT_NEEDLE)}`);
    expect(urls[0]).not.toContain("object%20Object");
    expect(urls[0]).not.toContain("[object Object]");

    await containsJson(client.from("email_log").select("id"), "attachments", DOC_NEEDLE);
    expect(filterValue(urls[1], "attachments")).toBe(`cs.${JSON.stringify(DOC_NEEDLE)}`);
  });

  it("sends JSON text for a single object", async () => {
    const { client, urls } = capturingClient();
    const needle = { run_id: "run-1" };
    await containsJson(client.from("system_logs").select("id"), "payload", needle);
    expect(filterValue(urls[0], "payload")).toBe(`cs.${JSON.stringify(needle)}`);
  });

  it("shows the raw .contains(array of objects) query string from PR #2183", async () => {
    const { client, urls } = capturingClient();
    await client
      .from("email_log")
      .select("id")
      // The assertion below is the bug. The lint rule flags this call.
      // eslint-disable-next-line ncw/no-json-contains-object -- pins the broken wire format
      .contains("attachments", SCREENSHOT_NEEDLE);

    expect(filterValue(urls[0], "attachments")).toBe("cs.{[object Object]}");
    expect(filterValue(urls[0], "attachments")).not.toBe(`cs.${JSON.stringify(SCREENSHOT_NEEDLE)}`);
  });

  it("still encodes a primitive array as a SQL array literal", async () => {
    const { client, urls } = capturingClient();
    await client.from("contacts").select("id").contains("tags", ["vip"]);
    expect(filterValue(urls[0], "tags")).toBe("cs.{vip}");
  });

  it("JSON.stringifies a plain object passed to .contains()", async () => {
    const { client, urls } = capturingClient();
    await client.from("system_logs").select("id").contains("payload", { run_id: "run-1" });
    expect(filterValue(urls[0], "payload")).toBe('cs.{"run_id":"run-1"}');
  });
});
