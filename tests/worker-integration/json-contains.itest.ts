import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { containsJson } from "@/lib/supabase/json-contains";
import { AIFLOW_SCREENSHOT_BUCKET } from "../../supabase/functions/_shared/email_screenshot_copy.ts";
import { seedBusiness, serviceDb } from "./harness";

/**
 * The query string pinned in tests/json-contains.test.ts has to be one
 * Supabase API actually matches. This runs containsJson against the local
 * stack the worker-integration job boots.
 *
 * PR #2183 scanned email_log with
 * .contains("attachments", [{ bucket: "aiflow-screenshots" }]). supabase-js
 * sends that as cs.{[object Object]}. The row inserted below has that
 * bucket, so the helper must return it and the raw call must not. A unit
 * mock of .contains() cannot tell those apart: it never builds the query
 * string. That is why the prune deleted nothing every night from
 * 2026-11-01 through 2026-11-10 while the unit suite stayed green.
 */

const DOC_PATH = `inbound/${randomUUID()}/0-quotes.pdf`;
const SHOT_PATH = `${randomUUID()}/${randomUUID()}/step-1.jpg`;

function idsOf(data: Array<{ id: string }> | null): string[] {
  return (data ?? []).map((row) => row.id);
}

describe("json contains against Supabase API", () => {
  let db: SupabaseClient;
  let businessId = "";
  let shotId = "";
  let docId = "";

  beforeAll(async () => {
    db = serviceDb();
    businessId = await seedBusiness(db, "IT json contains");

    const shot = await db
      .from("email_log")
      .insert({
        business_id: businessId,
        direction: "inbound",
        source: "email_trigger",
        from_email: "lead@example.com",
        subject: "screenshot",
        attachments: [
          {
            filename: "step-1.jpg",
            mime_type: "image/jpeg",
            size_bytes: 12,
            storage_path: SHOT_PATH,
            bucket: AIFLOW_SCREENSHOT_BUCKET
          }
        ]
      })
      .select("id")
      .single();
    if (shot.error) throw new Error(`screenshot row: ${shot.error.message}`);
    shotId = (shot.data as { id: string }).id;

    const doc = await db
      .from("email_log")
      .insert({
        business_id: businessId,
        direction: "inbound",
        source: "email_trigger",
        from_email: "lead@example.com",
        subject: "quote",
        attachments: [
          {
            filename: "quotes.pdf",
            mime_type: "application/pdf",
            size_bytes: 20,
            storage_path: DOC_PATH,
            bucket: "email-attachments"
          }
        ]
      })
      .select("id")
      .single();
    if (doc.error) throw new Error(`document row: ${doc.error.message}`);
    docId = (doc.data as { id: string }).id;
  });

  afterAll(async () => {
    if (!businessId) return;
    await db.from("businesses").delete().eq("id", businessId);
  });

  it("matches a screenshot attachment by bucket and a document by storage_path", async () => {
    const screenshots = await containsJson(
      db.from("email_log").select("id").eq("business_id", businessId),
      "attachments",
      [{ bucket: AIFLOW_SCREENSHOT_BUCKET }]
    );
    expect(screenshots.error).toBeNull();
    expect(idsOf(screenshots.data as Array<{ id: string }> | null)).toEqual([shotId]);

    const documents = await containsJson(
      db.from("email_log").select("id").eq("business_id", businessId),
      "attachments",
      [{ storage_path: DOC_PATH }]
    );
    expect(documents.error).toBeNull();
    expect(idsOf(documents.data as Array<{ id: string }> | null)).toEqual([docId]);
  });

  it("does not return that screenshot row for the PR #2183 .contains() call", async () => {
    const broken = await db
      .from("email_log")
      .select("id")
      .eq("business_id", businessId)
      // The call the prune shipped. It must not find the row the helper finds.
      // eslint-disable-next-line ncw/no-json-contains-object -- negative control for the broken encoder
      .contains("attachments", [{ bucket: AIFLOW_SCREENSHOT_BUCKET }]);

    const ids = idsOf(broken.data as Array<{ id: string }> | null);
    expect(ids).not.toContain(shotId);
    expect(ids).not.toContain(docId);
  });
});
