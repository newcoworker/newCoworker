import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  defaultNotificationPreferencesRow,
  getNotificationPreferences,
  getOrCreateNotificationPreferences,
  initialNotificationPreferenceContactsFromSeeds,
  mergeNotificationContactsForDisplay,
  isUniqueViolation,
  updateNotificationPreferences,
  type NotificationPreferencesUpdate
} from "@/lib/db/notification-preferences";
import {
  NOTIFICATION_TOGGLE_KEYS,
  type NotificationToggleKey
} from "@/lib/notifications/preferences-tool";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";

const PREFS = {
  business_id: "biz-1",
  sms_urgent: true,
  email_digest: true,
  email_digest_weekly: true,
  email_urgent: true,
  dashboard_alerts: true,
  sms_warm_transfer: true,
  phone_number: null,
  alert_email: null,
  digest_email_daily: null,
  digest_email_weekly: null,
  unsubscribed_at: null,
  updated_at: "2026-01-01T00:00:00Z"
};

describe("db/notification-preferences", () => {
  beforeEach(() => vi.clearAllMocks());

  it("defaultNotificationPreferencesRow mirrors the first-insert defaults without writing", () => {
    const row = defaultNotificationPreferencesRow("biz-1");
    expect(row.business_id).toBe("biz-1");
    expect(row.sms_urgent).toBe(true);
    expect(row.email_digest).toBe(true);
    expect(row.email_digest_weekly).toBe(true);
    expect(row.email_urgent).toBe(true);
    expect(row.dashboard_alerts).toBe(true);
    expect(row.sms_warm_transfer).toBe(true);
    expect(row.image_limit_alerts).toBe(true);
    // Opt-in by design: failed-run alerts stay silent until the owner asks.
    expect(row.aiflow_failure_alerts).toBe(false);
    // Opt-in by design: client-reply pages stay silent until the owner asks
    // (KYP, Jul 20 2026, enabled per tenant, never fleet-wide by default).
    expect(row.customer_reply_alerts).toBe(false);
    expect(row.knowledge_contradiction_alerts).toBe(true); // pragma: allowlist secret
    expect(row.category_leads).toBe(true);
    expect(row.category_team).toBe(true);
    expect(row.category_system).toBe(true);
    // Opt-in by design: digests keep their full-activity gate until the
    // owner narrows them to customer-facing windows.
    expect(row.digest_customer_facing_only).toBe(false);
    // Off by design: every channel keeps firing independently until the
    // owner asks for WhatsApp to stand in for the alert text.
    expect(row.whatsapp_replaces_sms).toBe(false);
    expect(row.phone_number).toBeNull();
    expect(row.alert_email).toBeNull();
    expect(row.digest_email_daily).toBeNull();
    expect(row.digest_email_weekly).toBeNull();
    expect(row.unsubscribed_at).toBeNull();
    expect(row.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // Pure in-memory helper: must never touch the DB.
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("isUniqueViolation handles null and unique-constraint messages", () => {
    expect(isUniqueViolation(null)).toBe(false);
    expect(isUniqueViolation({ message: "duplicate key value violates unique constraint" })).toBe(
      true
    );
  });

  it("initialNotificationPreferenceContactsFromSeeds fills from user email and E.164-coerces phones", () => {
    const c = initialNotificationPreferenceContactsFromSeeds({
      userEmail: "u@example.com",
      // Too short to be a real number, coercion drops it and the seed
      // falls through to the (coercible) business phone.
      authPhone: "+1999",
      ownerEmail: "owner@biz.com",
      businessPhone: "5551112222"
    });
    expect(c.alert_email).toEqual(["u@example.com"]);
    expect(c.phone_number).toBe("+15551112222");
  });

  it("initialNotificationPreferenceContactsFromSeeds prefers a coercible auth phone", () => {
    const c = initialNotificationPreferenceContactsFromSeeds({
      userEmail: null,
      authPhone: "+19995550123",
      ownerEmail: null,
      businessPhone: "5551112222"
    });
    expect(c.phone_number).toBe("+19995550123");
  });

  it("initialNotificationPreferenceContactsFromSeeds drops uncoercible phone seeds (KYP 7-digit regression)", () => {
    // businesses.phone arrived as the 7-digit "5188192" (Jul 14 2026),
    // seeding it verbatim pre-filled an alert phone Telnyx could never
    // deliver to. An uncoercible seed must leave the field empty instead.
    const c = initialNotificationPreferenceContactsFromSeeds({
      userEmail: null,
      authPhone: null,
      ownerEmail: null,
      businessPhone: "5188192"
    });
    expect(c.phone_number).toBeNull();
  });

  it("initialNotificationPreferenceContactsFromSeeds skips blank and trims sources", () => {
    expect(
      initialNotificationPreferenceContactsFromSeeds({
        userEmail: null,
        authPhone: null,
        ownerEmail: " fallback@biz.com ",
        businessPhone: " +12225550100 "
      })
    ).toEqual({ alert_email: ["fallback@biz.com"], phone_number: "+12225550100" });

    expect(
      initialNotificationPreferenceContactsFromSeeds({
        userEmail: null,
        authPhone: null,
        ownerEmail: null,
        businessPhone: null
      })
    ).toEqual({ alert_email: null, phone_number: null });
  });

  it("initialNotificationPreferenceContactsFromSeeds prefers user email before owner", () => {
    const c = initialNotificationPreferenceContactsFromSeeds({
      userEmail: "u@prio.com",
      authPhone: null,
      ownerEmail: "owner@biz.com",
      businessPhone: "5550001111"
    });
    expect(c.alert_email).toEqual(["u@prio.com"]);
    expect(c.phone_number).toBe("+15550001111");
  });

  it("initialNotificationPreferenceContactsFromSeeds treats blank strings like null", () => {
    expect(
      initialNotificationPreferenceContactsFromSeeds({
        userEmail: " \t ",
        authPhone: "",
        ownerEmail: " owner@biz.com ",
        businessPhone: " \n "
      })
    ).toEqual({ alert_email: ["owner@biz.com"], phone_number: null });

    expect(
      initialNotificationPreferenceContactsFromSeeds({
        userEmail: "",
        authPhone: " ",
        ownerEmail: "",
        // Not a phone number at all, coercion drops it rather than
        // persisting a value Telnyx would reject at send time.
        businessPhone: "final-phone "
      })
    ).toEqual({ alert_email: null, phone_number: null });
  });
  it("mergeNotificationContactsForDisplay fills null stored fields from account seeds", () => {
    const merged = mergeNotificationContactsForDisplay(
      { alert_email: null, phone_number: null },
      {
        userEmail: "u@example.com",
        authPhone: "+15551112222",
        ownerEmail: "owner@biz.com",
        businessPhone: "+15553334444"
      }
    );
    expect(merged).toEqual({
      alert_email: ["u@example.com"],
      phone_number: "+15551112222"
    });
  });

  it("mergeNotificationContactsForDisplay keeps a real stored value over seeds", () => {
    const merged = mergeNotificationContactsForDisplay(
      { alert_email: "kept@stored.com", phone_number: "+19998887777" },
      {
        userEmail: "u@example.com",
        authPhone: "+15551112222",
        ownerEmail: "owner@biz.com",
        businessPhone: "+15553334444"
      }
    );
    expect(merged).toEqual({
      alert_email: ["kept@stored.com"],
      phone_number: "+19998887777"
    });
  });

  it("mergeNotificationContactsForDisplay treats blank stored values as empty and refills", () => {
    const merged = mergeNotificationContactsForDisplay(
      { alert_email: "   ", phone_number: "" },
      {
        userEmail: null,
        authPhone: null,
        ownerEmail: "owner@biz.com",
        businessPhone: "+15553334444"
      }
    );
    expect(merged).toEqual({
      alert_email: ["owner@biz.com"],
      phone_number: "+15553334444"
    });
  });

  it("getNotificationPreferences returns row", async () => {
    const chain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: PREFS, error: null })
    };
    const db = { from: vi.fn().mockReturnValue(chain) };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const row = await getNotificationPreferences("biz-1");
    expect(row?.business_id).toBe("biz-1");
  });

  it("getNotificationPreferences returns null when missing", async () => {
    const chain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null })
    };
    const db = { from: vi.fn().mockReturnValue(chain) };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(getNotificationPreferences("biz-1")).resolves.toBeNull();
  });

  it("getNotificationPreferences throws on error", async () => {
    const chain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: { message: "e" } })
    };
    const db = { from: vi.fn().mockReturnValue(chain) };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(getNotificationPreferences("biz-1")).rejects.toThrow("getNotificationPreferences");
  });

  it("getOrCreateNotificationPreferences returns existing", async () => {
    const chain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: PREFS, error: null })
    };
    const db = { from: vi.fn().mockReturnValue(chain) };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const row = await getOrCreateNotificationPreferences("biz-1");
    expect(row.business_id).toBe("biz-1");
  });

  it("getOrCreateNotificationPreferences inserts when missing", async () => {
    const selectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null })
    };
    const insertChain = {
      insert: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: PREFS, error: null })
    };
    const db = {
      from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(insertChain)
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const row = await getOrCreateNotificationPreferences("biz-1");
    expect(row.business_id).toBe("biz-1");
    expect(insertChain.insert).toHaveBeenCalled();
  });

  it("getOrCreateNotificationPreferences merges contactSeeds only on insert", async () => {
    const selectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null })
    };
    const insertChain = {
      insert: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: PREFS, error: null })
    };
    const db = {
      from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(insertChain)
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await getOrCreateNotificationPreferences("biz-1", {
      contactSeeds: {
        userEmail: "dash@biz.com",
        authPhone: "+15550001111",
        ownerEmail: "owner@biz.com",
        businessPhone: "Ignored when authPhone set"
      }
    });

    expect(insertChain.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        business_id: "biz-1",
        alert_email: ["dash@biz.com"],
        phone_number: "+15550001111"
      })
    );
  });

  it("getOrCreateNotificationPreferences inserts defaults when opts has client but no contactSeeds", async () => {
    const selectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null })
    };
    const insertChain = {
      insert: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: PREFS, error: null })
    };
    const shared = {
      from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(insertChain)
    };

    await getOrCreateNotificationPreferences("biz-1", { client: shared as never });

    expect(insertChain.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        alert_email: null,
        phone_number: null
      })
    );
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("getOrCreateNotificationPreferences ignores contactSeeds when row exists", async () => {
    const seeded = {
      ...PREFS,
      alert_email: ["already@saved.com"],
      phone_number: null
    };
    const chain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: seeded, error: null }),
      insert: vi.fn().mockImplementation(() => {
        throw new Error("unexpected insert");
      })
    };
    const db = { from: vi.fn().mockReturnValue(chain) };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const row = await getOrCreateNotificationPreferences("biz-1", {
      contactSeeds: {
        userEmail: "different@fresh.com",
        authPhone: null,
        ownerEmail: null,
        businessPhone: null
      }
    });
    expect(row.alert_email).toEqual(["already@saved.com"]);
  });

  it("getOrCreateNotificationPreferences throws on insert error", async () => {
    const selectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null })
    };
    const insertChain = {
      insert: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: null, error: { message: "dup" } })
    };
    const db = {
      from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(insertChain)
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(getOrCreateNotificationPreferences("biz-1")).rejects.toThrow(
      "getOrCreateNotificationPreferences"
    );
  });

  it("getOrCreateNotificationPreferences returns existing row after insert conflict", async () => {
    const selectMissingChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValueOnce({ data: null, error: null })
    };
    const insertChain = {
      insert: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: null,
        error: { code: "23505", message: "duplicate key value violates unique constraint" }
      })
    };
    const selectExistingChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValueOnce({ data: PREFS, error: null })
    };
    const db = {
      from: vi
        .fn()
        .mockReturnValueOnce(selectMissingChain)
        .mockReturnValueOnce(insertChain)
        .mockReturnValueOnce(selectExistingChain)
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(getOrCreateNotificationPreferences("biz-1")).resolves.toEqual(PREFS);
  });

  it("getOrCreateNotificationPreferences throws when insert conflict retry still finds no row", async () => {
    const selectMissingChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValueOnce({ data: null, error: null })
    };
    const insertChain = {
      insert: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: null,
        error: { code: "23505", message: "duplicate key value violates unique constraint" }
      })
    };
    const selectMissingAgainChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValueOnce({ data: null, error: null })
    };
    const db = {
      from: vi
        .fn()
        .mockReturnValueOnce(selectMissingChain)
        .mockReturnValueOnce(insertChain)
        .mockReturnValueOnce(selectMissingAgainChain)
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(getOrCreateNotificationPreferences("biz-1")).rejects.toThrow(
      "getOrCreateNotificationPreferences"
    );
  });

  it("updateNotificationPreferences updates", async () => {
    const selectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: PREFS, error: null })
    };
    const updateChain = {
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: { ...PREFS, sms_urgent: false },
        error: null
      })
    };
    const db = {
      from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(updateChain)
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const row = await updateNotificationPreferences("biz-1", { sms_urgent: false });
    expect(row.sms_urgent).toBe(false);
    expect(updateChain.update).toHaveBeenCalled();
  });

  it("updateNotificationPreferences can set sms_urgent to true", async () => {
    const selectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: { ...PREFS, sms_urgent: false }, error: null })
    };
    const updateChain = {
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: { ...PREFS, sms_urgent: true },
        error: null
      })
    };
    const db = {
      from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(updateChain)
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const row = await updateNotificationPreferences("biz-1", { sms_urgent: true });
    expect(row.sms_urgent).toBe(true);
    expect(updateChain.update).toHaveBeenCalledWith(
      expect.objectContaining({ sms_urgent: true })
    );
  });

  it("updateNotificationPreferences persists whatsapp_replaces_sms without re-subscribing", async () => {
    // The reroute preference is not a channel switch: turning it ON must not
    // clear unsubscribed_at the way re-enabling a real channel does.
    const unsubbed = { ...PREFS, unsubscribed_at: "2026-08-01T00:00:00Z" };
    const selectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: unsubbed, error: null })
    };
    const updateChain = {
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: { ...unsubbed, whatsapp_replaces_sms: true },
        error: null
      })
    };
    const db = {
      from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(updateChain)
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const row = await updateNotificationPreferences("biz-1", { whatsapp_replaces_sms: true });
    expect(row.whatsapp_replaces_sms).toBe(true);
    const patch = updateChain.update.mock.calls[0][0] as Record<string, unknown>;
    expect(patch.whatsapp_replaces_sms).toBe(true);
    expect(patch).not.toHaveProperty("unsubscribed_at");
  });

  it("updateNotificationPreferences omits unchanged fields from patch", async () => {
    const selectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: PREFS, error: null })
    };
    const updateChain = {
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: { ...PREFS, email_digest: false },
        error: null
      })
    };
    const db = {
      from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(updateChain)
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await updateNotificationPreferences("biz-1", { email_digest: false });
    expect(updateChain.update).toHaveBeenCalledWith(
      expect.objectContaining({
        email_digest: false,
        updated_at: expect.any(String)
      })
    );
    const payload = updateChain.update.mock.calls[0][0] as Record<string, unknown>;
    expect(payload).not.toHaveProperty("sms_urgent");
  });

  it("updateNotificationPreferences applies all patch fields with shared client", async () => {
    const selectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: PREFS, error: null })
    };
    const updateChain = {
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: {
          ...PREFS,
          phone_number: "+1",
          alert_email: ["a@b.com"],
          email_digest: false
        },
        error: null
      })
    };
    const shared = {
      from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(updateChain)
    };

    const row = await updateNotificationPreferences(
      "biz-1",
      {
        sms_urgent: false,
        email_urgent: true,
        dashboard_alerts: false,
        phone_number: "+1",
        alert_email: ["a@b.com"],
        email_digest: false
      },
      shared as never
    );
    expect(row.phone_number).toBe("+1");
    expect(row.alert_email).toEqual(["a@b.com"]);
    expect(updateChain.update).toHaveBeenCalledWith(
      expect.objectContaining({
        sms_urgent: false,
        email_urgent: true,
        dashboard_alerts: false,
        phone_number: "+1",
        alert_email: ["a@b.com"],
        email_digest: false
      })
    );
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("updateNotificationPreferences persists per-window digest recipient overrides", async () => {
    const selectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: PREFS, error: null })
    };
    const updateChain = {
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: {
          ...PREFS,
          digest_email_daily: ["daily@biz.com"],
          digest_email_weekly: ["weekly@biz.com"]
        },
        error: null
      })
    };
    const shared = {
      from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(updateChain)
    };

    const row = await updateNotificationPreferences(
      "biz-1",
      { digest_email_daily: ["daily@biz.com"], digest_email_weekly: ["weekly@biz.com"] },
      shared as never
    );
    expect(row.digest_email_daily).toEqual(["daily@biz.com"]);
    expect(row.digest_email_weekly).toEqual(["weekly@biz.com"]);
    expect(updateChain.update).toHaveBeenCalledWith(
      expect.objectContaining({
        digest_email_daily: ["daily@biz.com"],
        digest_email_weekly: ["weekly@biz.com"]
      })
    );
  });

  it("updateNotificationPreferences throws on update error", async () => {
    const selectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: PREFS, error: null })
    };
    const updateChain = {
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: null, error: { message: "fail" } })
    };
    const db = {
      from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(updateChain)
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(updateNotificationPreferences("biz-1", { sms_urgent: false })).rejects.toThrow(
      "updateNotificationPreferences"
    );
  });

  it("getNotificationPreferences uses injected client", async () => {
    const chain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: PREFS, error: null })
    };
    const db = { from: vi.fn().mockReturnValue(chain) };
    await getNotificationPreferences("biz-1", db as never);
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("updateNotificationPreferences accepts unsubscribed_at", async () => {
    const selectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: PREFS, error: null })
    };
    const updateChain = {
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: { ...PREFS, unsubscribed_at: "2026-05-01T00:00:00Z", sms_urgent: false },
        error: null
      })
    };
    const db = {
      from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(updateChain)
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    const row = await updateNotificationPreferences("biz-1", {
      sms_urgent: false,
      unsubscribed_at: "2026-05-01T00:00:00Z"
    });
    expect(row.unsubscribed_at).toBe("2026-05-01T00:00:00Z");
    expect(updateChain.update).toHaveBeenCalledWith(
      expect.objectContaining({ unsubscribed_at: "2026-05-01T00:00:00Z" })
    );
  });

  it("updateNotificationPreferences clears unsubscribed_at when re-enabling any toggle", async () => {
    const startingPrefs = { ...PREFS, unsubscribed_at: "2026-05-01T00:00:00Z" };
    const selectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: startingPrefs, error: null })
    };
    const updateChain = {
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: { ...startingPrefs, email_urgent: true, unsubscribed_at: null },
        error: null
      })
    };
    const db = {
      from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(updateChain)
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    await updateNotificationPreferences("biz-1", { email_urgent: true });
    expect(updateChain.update).toHaveBeenCalledWith(
      expect.objectContaining({ email_urgent: true, unsubscribed_at: null })
    );
  });

  it("updateNotificationPreferences persists image_limit_alerts and clears unsubscribed_at on re-enable", async () => {
    const startingPrefs = {
      ...PREFS,
      image_limit_alerts: false,
      unsubscribed_at: "2026-05-01T00:00:00Z"
    };
    const selectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: startingPrefs, error: null })
    };
    const updateChain = {
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: { ...startingPrefs, image_limit_alerts: true, unsubscribed_at: null },
        error: null
      })
    };
    const db = {
      from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(updateChain)
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    const row = await updateNotificationPreferences("biz-1", { image_limit_alerts: true });
    expect(row.image_limit_alerts).toBe(true);
    expect(updateChain.update).toHaveBeenCalledWith(
      expect.objectContaining({ image_limit_alerts: true, unsubscribed_at: null })
    );
  });

  it("updateNotificationPreferences: enabling aiflow_failure_alerts re-subscribes (clears unsubscribed_at)", async () => {
    // After "Unsubscribe from all", opting into failure alerts must clear the
    // unsubscribed flag, otherwise the notifications function would still
    // treat the business as unsubscribed and skip the delivery the owner just
    // asked for (Bugbot Medium on PR #587).
    const startingPrefs = {
      ...PREFS,
      aiflow_failure_alerts: false,
      unsubscribed_at: "2026-05-01T00:00:00Z"
    };
    const selectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: startingPrefs, error: null })
    };
    const updateChain = {
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: { ...startingPrefs, aiflow_failure_alerts: true, unsubscribed_at: null },
        error: null
      })
    };
    const db = {
      from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(updateChain)
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    const row = await updateNotificationPreferences("biz-1", { aiflow_failure_alerts: true });
    expect(row.aiflow_failure_alerts).toBe(true);
    expect(updateChain.update).toHaveBeenCalledWith(
      expect.objectContaining({ aiflow_failure_alerts: true, unsubscribed_at: null })
    );
  });

  it("updateNotificationPreferences: enabling customer_reply_alerts persists and re-subscribes", async () => {
    const startingPrefs = {
      ...PREFS,
      customer_reply_alerts: false,
      unsubscribed_at: "2026-05-01T00:00:00Z"
    };
    const selectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: startingPrefs, error: null })
    };
    const updateChain = {
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: { ...startingPrefs, customer_reply_alerts: true, unsubscribed_at: null },
        error: null
      })
    };
    const db = {
      from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(updateChain)
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    const row = await updateNotificationPreferences("biz-1", { customer_reply_alerts: true });
    expect(row.customer_reply_alerts).toBe(true);
    expect(updateChain.update).toHaveBeenCalledWith(
      expect.objectContaining({ customer_reply_alerts: true, unsubscribed_at: null })
    );
  });

  it("updateNotificationPreferences persists category flags WITHOUT clearing unsubscribed_at (categories are filters, not channels)", async () => {
    const startingPrefs = {
      ...PREFS,
      category_leads: true,
      unsubscribed_at: "2026-05-01T00:00:00Z"
    };
    const selectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: startingPrefs, error: null })
    };
    const updateChain = {
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: { ...startingPrefs, category_leads: false, category_system: true },
        error: null
      })
    };
    const db = {
      from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(updateChain)
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    const row = await updateNotificationPreferences("biz-1", {
      category_leads: false,
      category_system: true
    });
    expect(row.category_leads).toBe(false);
    const payload = updateChain.update.mock.calls[0][0] as Record<string, unknown>;
    expect(payload.category_leads).toBe(false);
    expect(payload.category_system).toBe(true);
    // Flipping a CATEGORY back on must not silently re-subscribe someone
    // who hit "Unsubscribe from all", only channel toggles do that.
    expect(payload.unsubscribed_at).toBeUndefined();
  });

  it("updateNotificationPreferences clears unsubscribed_at when re-enabling the weekly digest", async () => {
    const startingPrefs = {
      ...PREFS,
      email_digest_weekly: false,
      email_monthly_recap: false,
      unsubscribed_at: "2026-05-01T00:00:00Z"
    };
    const selectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: startingPrefs, error: null })
    };
    const updateChain = {
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: { ...startingPrefs, email_digest_weekly: true, unsubscribed_at: null },
        error: null
      })
    };
    const db = {
      from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(updateChain)
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    await updateNotificationPreferences("biz-1", { email_digest_weekly: true });
    expect(updateChain.update).toHaveBeenCalledWith(
      expect.objectContaining({ email_digest_weekly: true, unsubscribed_at: null })
    );
  });

  it("updateNotificationPreferences clears unsubscribed_at when re-enabling warm-transfer SMS", async () => {
    const startingPrefs = {
      ...PREFS,
      sms_warm_transfer: false,
      unsubscribed_at: "2026-05-01T00:00:00Z"
    };
    const selectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: startingPrefs, error: null })
    };
    const updateChain = {
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: { ...startingPrefs, sms_warm_transfer: true, unsubscribed_at: null },
        error: null
      })
    };
    const db = {
      from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(updateChain)
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    await updateNotificationPreferences("biz-1", { sms_warm_transfer: true });
    expect(updateChain.update).toHaveBeenCalledWith(
      expect.objectContaining({ sms_warm_transfer: true, unsubscribed_at: null })
    );
  });

  it("updateNotificationPreferences does not auto-clear unsubscribed_at when only setting toggles to false", async () => {
    const startingPrefs = { ...PREFS, unsubscribed_at: "2026-05-01T00:00:00Z" };
    const selectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: startingPrefs, error: null })
    };
    const updateChain = {
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: startingPrefs, error: null })
    };
    const db = {
      from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(updateChain)
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    await updateNotificationPreferences("biz-1", { sms_urgent: false });
    const payload = updateChain.update.mock.calls[0][0] as Record<string, unknown>;
    expect(payload).not.toHaveProperty("unsubscribed_at");
  });

  it("updateNotificationPreferences respects explicit unsubscribed_at over auto-clear", async () => {
    const selectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: PREFS, error: null })
    };
    const updateChain = {
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: { ...PREFS, sms_urgent: true, unsubscribed_at: "2026-05-01T00:00:00Z" },
        error: null
      })
    };
    const db = {
      from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(updateChain)
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    await updateNotificationPreferences("biz-1", {
      sms_urgent: true,
      unsubscribed_at: "2026-05-01T00:00:00Z"
    });
    const payload = updateChain.update.mock.calls[0][0] as Record<string, unknown>;
    expect(payload.unsubscribed_at).toBe("2026-05-01T00:00:00Z");
  });

  /**
   * The two hand-maintained lists inside updateNotificationPreferences, both
   * of which drop a column SILENTLY when a new channel forgets them: the save
   * returns 200, the toggle animates, and the column never moves.
   *
   * UPDATABLE_PREFERENCE_KEYS is now a Record over the update type, so the
   * compiler catches an omission there. The re-subscribe chain cannot be made
   * exhaustive the same way because it is a deliberate SUBSET, so it gets
   * this test instead.
   */
  describe("the update whitelist and the re-subscribe chain stay complete", () => {
    /**
     * Typed `Required<...>`, so this fixture cannot drift from the update
     * type: adding a column without adding it here is a compile error, and
     * the assertion below then proves the column actually reaches the write.
     * A hand-listed fixture would only ever prove what it happened to list.
     */
    const FULL_PATCH: Required<NotificationPreferencesUpdate> = {
      sms_urgent: false,
      whatsapp_urgent: false,
      whatsapp_replaces_sms: true,
      slack_urgent: false,
      telegram_urgent: false,
      teams_urgent: false,
      google_chat_urgent: false,
      slack_digest: false,
      push_urgent: false,
      push_replaces_sms: true,
      email_digest: false,
      email_digest_weekly: false,
      email_monthly_recap: false,
      email_urgent: false,
      dashboard_alerts: false,
      sms_warm_transfer: false,
      image_limit_alerts: false,
      aiflow_failure_alerts: false,
      customer_reply_alerts: false,
      unassigned_booking_alerts: false,
      opt_out_sms_alerts: false,
      knowledge_contradiction_alerts: false,
      booking_alert_audience: "both",
      booking_alert_member_ids: ["member-1"],
      category_leads: false,
      category_team: false,
      category_system: false,
      digest_customer_facing_only: true,
      phone_number: "+15551230000",
      alert_email: ["alerts@example.com"],
      digest_email_daily: ["daily@example.com"],
      digest_email_weekly: ["weekly@example.com"],
      unsubscribed_at: "2026-01-02T00:00:00Z"
    };

    async function capturePayload(
      patch: NotificationPreferencesUpdate,
      stored: Record<string, unknown> = PREFS
    ): Promise<Record<string, unknown>> {
      const selectChain = {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn().mockResolvedValue({ data: stored, error: null })
      };
      const updateChain = {
        update: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        select: vi.fn().mockReturnThis(),
        single: vi.fn().mockResolvedValue({ data: PREFS, error: null })
      };
      const db = {
        from: vi.fn().mockReturnValueOnce(selectChain).mockReturnValueOnce(updateChain)
      };
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
      await updateNotificationPreferences("biz-1", patch);
      return updateChain.update.mock.calls[0][0] as Record<string, unknown>;
    }

    it("writes every column the update type allows", async () => {
      const payload = await capturePayload(FULL_PATCH);
      for (const key of Object.keys(FULL_PATCH)) {
        expect(payload, `${key} was dropped on the way to the write`).toHaveProperty(key);
      }
    });

    it("re-subscribes on every channel toggle, and on nothing that only narrows one", async () => {
      /**
       * Turning a CHANNEL back on clears the unsubscribed-from-all banner.
       * Narrowing or rerouting what an already-on channel delivers does not,
       * because the owner has not asked to start hearing again:
       *   digest_customer_facing_only  trims the digest's contents
       *   category_*                   filter which events deliver at all
       * (whatsapp_replaces_sms and booking_alert_* are the same class and are
       * already covered by their own tests above.)
       */
      const NARROWING_ONLY: NotificationToggleKey[] = [
        "digest_customer_facing_only",
        "category_leads",
        "category_team",
        "category_system"
      ];

      const unsubscribed = { ...PREFS, unsubscribed_at: "2026-04-01T00:00:00Z" };
      const cleared: string[] = [];
      for (const key of NOTIFICATION_TOGGLE_KEYS) {
        const payload = await capturePayload({ [key]: true }, unsubscribed);
        if (payload.unsubscribed_at === null) cleared.push(key);
      }

      const expected = NOTIFICATION_TOGGLE_KEYS.filter(
        (k) => !NARROWING_ONLY.includes(k)
      ).slice();
      expect(cleared.sort()).toEqual(expected.sort());
    });
  });
});
