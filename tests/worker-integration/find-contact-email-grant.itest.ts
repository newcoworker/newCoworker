import { Client } from "pg";
import { describe, expect, it } from "vitest";

/**
 * find_contact_by_lower_email is a service-role lookup. An authenticated
 * session must not be able to call it. A mocked client cannot prove the
 * grant, so this runs against the local stack the worker-integration job boots.
 */

function dbUrl(): string {
  const url = process.env.ITEST_DB_URL;
  if (!url) {
    throw new Error(
      "ITEST_DB_URL is not set. This grant check needs the session-mode database URL from supabase status (port 54322)."
    );
  }
  return url;
}

describe("find_contact_by_lower_email grants", () => {
  it("refuses an authenticated caller", async () => {
    const client = new Client({ connectionString: dbUrl() });
    await client.connect();
    try {
      await client.query("begin");
      await client.query("set local role authenticated");
      await expect(
        client.query(
          "select * from public.find_contact_by_lower_email($1::uuid, $2::text)",
          ["00000000-0000-0000-0000-000000000001", "lead@example.com"]
        )
      ).rejects.toThrow(/permission denied/i);
      await client.query("rollback");
    } finally {
      await client.end();
    }
  });
});
