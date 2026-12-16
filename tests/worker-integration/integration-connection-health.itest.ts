/**
 * integration_connection_health against the real schema.
 *
 * A mocked builder cannot prove the table, the status check, the unique
 * key, or the service-role grant (docs/AUDIT-2026-08.md, Lesson 1).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { seedBusiness, serviceDb } from "./harness";
import {
  getIntegrationConnectionHealth,
  listIntegrationConnectionHealth,
  upsertIntegrationConnectionHealth
} from "@/lib/db/integration-connection-health";

describe("integration_connection_health", () => {
  it("round-trips a Zoom row, updates it in place, and rejects a bad status", async () => {
    const db = serviceDb();
    const businessId = await seedBusiness(db, "Health itest");
    const connectionId = randomUUID();
    try {
      await upsertIntegrationConnectionHealth(
        {
          business_id: businessId,
          provider: "zoom",
          connection_id: connectionId,
          status: "degraded",
          http_status: 503,
          fail_count: 2,
          backoff_until: "2026-12-16T13:00:00.000Z",
          degraded_since: "2026-12-16T12:00:00.000Z",
          last_notice_at: null,
          last_outage_notice_at: null,
          detail: "503"
        },
        db
      );
      const stored = await getIntegrationConnectionHealth("zoom", connectionId, db);
      expect(stored?.status).toBe("degraded");
      expect(stored?.http_status).toBe(503);
      expect(stored?.fail_count).toBe(2);

      await upsertIntegrationConnectionHealth(
        {
          business_id: businessId,
          provider: "zoom",
          connection_id: connectionId,
          status: "needs_reauth",
          http_status: 401,
          fail_count: 0,
          backoff_until: null,
          degraded_since: null,
          last_notice_at: "2026-12-16T12:05:00.000Z",
          last_outage_notice_at: null,
          detail: null
        },
        db
      );
      const listed = await listIntegrationConnectionHealth(businessId, db);
      expect(listed).toHaveLength(1);
      expect(listed[0].status).toBe("needs_reauth");
      expect(listed[0].id).toBe(stored?.id);

      const { error } = await db.from("integration_connection_health").insert({
        business_id: businessId,
        provider: "zoom",
        connection_id: randomUUID(),
        status: "not-a-status"
      });
      expect(error).not.toBeNull();

      const { error: deleteError } = await db.from("businesses").delete().eq("id", businessId);
      expect(deleteError).toBeNull();
      expect(await getIntegrationConnectionHealth("zoom", connectionId, db)).toBeNull();
    } finally {
      await db.from("businesses").delete().eq("id", businessId);
    }
  });
});
