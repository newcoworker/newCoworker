/**
 * booking_pages calendar access against the integration database.
 *
 * A mocked query builder will happily update a column that does not exist.
 * This seeds a booking page plus real workspace and CalDAV rows, then runs
 * the store the Bookings page and the availability merge both call.
 *
 * CalDAV wins calendar resolution over a fallback Google row, so the CalDAV
 * account is the booking account. An empty legacy include list reads every
 * connected calendar. A non-empty list is a deliberate subset, folded into
 * exclusions on the first read, before any later write of the old column.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { seedBusiness, serviceDb, SUPABASE_URL } from "./harness";
import { useLocalStackEnv } from "./guarded-fetch";
import { resolveCalendarConnection } from "@/lib/voice-tools/connections";
import {
  listBusySourceAccounts,
  listSelectedBusyConnections,
  saveCalendarAccess
} from "@/lib/calendar-tools/busy-source-store";

async function writeLegacyRefs(businessId: string, refs: string[]): Promise<void> {
  const { error } = await db
    .from("booking_pages")
    .update({ busy_source_refs: refs })
    .eq("business_id", businessId);
  if (error) throw new Error(error.message);
}

async function storedRefs(businessId: string): Promise<unknown> {
  const { data, error } = await db
    .from("booking_pages")
    .select("busy_source_refs")
    .eq("business_id", businessId)
    .single();
  if (error) throw new Error(error.message);
  return data.busy_source_refs;
}

let db: SupabaseClient;

beforeAll(() => {
  useLocalStackEnv(SUPABASE_URL);
  db = serviceDb();
});

type SeededCalendars = {
  googleId: string;
  outlookId: string;
  gmailId: string;
  inactiveId: string;
  caldavId: string;
};

async function seedCalendars(businessId: string): Promise<SeededCalendars> {
  const googleId = await insertWorkspace(businessId, {
    provider_config_key: "google",
    email: "extra@example.com",
    created_at: "2026-01-02T00:00:00.000Z",
    oauth_scope: "https://www.googleapis.com/auth/calendar.events"
  });
  const outlookId = await insertWorkspace(businessId, {
    provider_config_key: "outlook",
    email: "owner@contoso.com",
    created_at: "2026-01-03T00:00:00.000Z"
  });
  const gmailId = await insertWorkspace(businessId, {
    provider_config_key: "gmail",
    email: "mail-only@example.com",
    created_at: "2026-01-04T00:00:00.000Z",
    oauth_scope: "https://www.googleapis.com/auth/gmail.modify"
  });
  const inactiveId = await insertWorkspace(businessId, {
    provider_config_key: "google",
    email: "off@example.com",
    created_at: "2026-01-05T00:00:00.000Z",
    is_active: false
  });
  const caldavId = randomUUID();
  const { error: caldavError } = await db.from("caldav_connections").insert({
    id: caldavId,
    business_id: businessId,
    server_url: "https://caldav.icloud.com",
    username: "owner@icloud.com",
    password_encrypted: "enc:v1:itest",
    calendar_name: "Home",
    is_active: true
  });
  if (caldavError) throw new Error(`insertCaldav: ${caldavError.message}`);
  return { googleId, outlookId, gmailId, inactiveId, caldavId };
}

async function seedPage(businessId: string): Promise<void> {
  const token = `ncb_${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "")}`.slice(
    0,
    68
  );
  const { error } = await db.from("booking_pages").insert({
    business_id: businessId,
    token,
    enabled: true,
    is_primary: true,
    allowed_durations: [30],
    min_notice_minutes: 120,
    max_advance_days: 30
  });
  if (error) throw new Error(`seedPage: ${error.message}`);
}

async function insertWorkspace(
  businessId: string,
  over: {
    provider_config_key: string;
    email: string;
    created_at: string;
    is_active?: boolean;
    oauth_scope?: string | null;
  }
): Promise<string> {
  const id = randomUUID();
  const { error } = await db.from("workspace_oauth_connections").insert({
    id,
    business_id: businessId,
    provider_config_key: over.provider_config_key,
    connection_id: `direct:${id}`,
    metadata: { provider_account_email: over.email },
    transport: "direct",
    is_active: over.is_active ?? true,
    oauth_scope: over.oauth_scope ?? null,
    access_token_encrypted: `itest-at-${id.slice(0, 8)}`,
    refresh_token_encrypted: `itest-rt-${id.slice(0, 8)}`,
    token_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    needs_reauth: false,
    created_at: over.created_at,
    last_healthy_at: "2026-10-06T12:00:00.000Z"
  });
  if (error) throw new Error(`insertWorkspace: ${error.message}`);
  return id;
}

describe("booking_pages.busy_source_refs", () => {
  it("reads every connected calendar when the owner never chose a subset", async () => {
    const businessId = await seedBusiness(db, "Busy source refs");
    await seedPage(businessId);
    const { googleId, outlookId, gmailId, inactiveId, caldavId } = await seedCalendars(businessId);

    await expect(storedRefs(businessId)).resolves.toEqual([]);

    const booking = await resolveCalendarConnection(businessId);
    expect(booking).toMatchObject({ provider: "caldav", connectionId: caldavId });

    const listed = await listBusySourceAccounts(businessId);
    const refs = listed.accounts.map((account) => account.ref);
    expect(refs).toContain(`workspace:${googleId}`);
    expect(refs).toContain(`workspace:${outlookId}`);
    expect(refs).toContain(`caldav:${caldavId}`);
    expect(refs).not.toContain(`workspace:${gmailId}`);
    expect(refs).not.toContain(`workspace:${inactiveId}`);
    const caldav = listed.accounts.find((account) => account.ref === `caldav:${caldavId}`);
    expect(caldav).toMatchObject({ alwaysIncluded: true, selected: true });
    const google = listed.accounts.find((account) => account.ref === `workspace:${googleId}`);
    expect(google).toMatchObject({
      alwaysIncluded: false,
      selected: true,
      provider: "google",
      email: "extra@example.com"
    });
    const outlook = listed.accounts.find((account) => account.ref === `workspace:${outlookId}`);
    expect(outlook).toMatchObject({
      alwaysIncluded: false,
      selected: true,
      provider: "microsoft",
      email: "owner@contoso.com"
    });

    const selected = await listSelectedBusyConnections(businessId, booking!);
    expect(selected.stale).toBe(false);
    expect(selected.connections).toEqual([
      {
        ref: `workspace:${googleId}`,
        provider: "google",
        connectionId: `direct:${googleId}`,
        providerConfigKey: "google"
      },
      {
        ref: `workspace:${outlookId}`,
        provider: "microsoft",
        connectionId: `direct:${outlookId}`,
        providerConfigKey: "outlook"
      }
    ]);

    const { data: row, error: readError } = await db
      .from("booking_pages")
      .select("busy_source_refs, calendar_read_exclusions, calendar_access_migrated")
      .eq("business_id", businessId)
      .single();
    if (readError) throw new Error(readError.message);
    expect(row.busy_source_refs).toEqual([]);
    expect(row.calendar_read_exclusions).toEqual([]);
    expect(row.calendar_access_migrated).toBe(true);
  });

  it("folds a deliberate legacy include list into exclusions on first read", async () => {
    const businessId = await seedBusiness(db, "Busy source refs subset");
    await seedPage(businessId);
    const { googleId, outlookId, inactiveId, caldavId } = await seedCalendars(businessId);
    const googleRef = `workspace:${googleId}`;
    const outlookRef = `workspace:${outlookId}`;
    // Write the old opt-in list before any read. The first list migrates
    // the page, and a later write of this column is ignored.
    await writeLegacyRefs(businessId, [googleRef, `workspace:${inactiveId}`]);

    const booking = await resolveCalendarConnection(businessId);
    expect(booking).toMatchObject({ provider: "caldav", connectionId: caldavId });

    const listed = await listBusySourceAccounts(businessId);
    const google = listed.accounts.find((account) => account.ref === googleRef);
    const outlook = listed.accounts.find((account) => account.ref === outlookRef);
    const caldav = listed.accounts.find((account) => account.ref === `caldav:${caldavId}`);
    expect(google).toMatchObject({ selected: true, alwaysIncluded: false });
    expect(outlook).toMatchObject({ selected: false, alwaysIncluded: false });
    expect(caldav).toMatchObject({ selected: true, alwaysIncluded: true });

    const selected = await listSelectedBusyConnections(businessId, booking!);
    expect(selected.stale).toBe(false);
    expect(selected.connections).toEqual([
      {
        ref: googleRef,
        provider: "google",
        connectionId: `direct:${googleId}`,
        providerConfigKey: "google"
      }
    ]);

    const { data: row, error: readError } = await db
      .from("booking_pages")
      .select("busy_source_refs, calendar_read_exclusions, calendar_access_migrated")
      .eq("business_id", businessId)
      .single();
    if (readError) throw new Error(readError.message);
    expect(row.busy_source_refs).toEqual([googleRef, `workspace:${inactiveId}`]);
    expect(row.calendar_read_exclusions).toEqual([outlookRef]);
    expect(row.calendar_access_migrated).toBe(true);
  });

  it("rejects a non-array and reports a business with no booking page", async () => {
    const businessId = await seedBusiness(db, "Busy source refs constraint");
    await seedPage(businessId);
    const { error } = await db
      .from("booking_pages")
      .update({ busy_source_refs: { nope: true } })
      .eq("business_id", businessId);
    expect(error).toBeTruthy();
    expect(error?.code).toBe("23514");

    const bare = await seedBusiness(db, "Busy source refs no page");
    await expect(
      saveCalendarAccess(bare, { readExclusions: [], writeExtras: [] })
    ).resolves.toEqual({
      ok: false,
      detail: "no_booking_page"
    });
  });

  it("marks a stored ref that matches no calendar account as stale", async () => {
    const businessId = await seedBusiness(db, "Busy source refs stale");
    await seedPage(businessId);
    const googleId = await insertWorkspace(businessId, {
      provider_config_key: "google",
      email: "book@example.com",
      created_at: "2026-01-01T00:00:00.000Z"
    });
    const booking = await resolveCalendarConnection(businessId);
    expect(booking).toMatchObject({
      provider: "google",
      connectionId: `direct:${googleId}`,
      providerConfigKey: "google"
    });
    const missing = `workspace:${randomUUID()}`;
    await writeLegacyRefs(businessId, [missing]);
    const selected = await listSelectedBusyConnections(businessId, booking!);
    expect(selected).toEqual({ connections: [], stale: true });
  });
});
