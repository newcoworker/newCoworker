/**
 * The owner PostgREST policies can update ai_flows.definition directly.
 * The guard trigger refuses a change to debugLevel or debugMaxUntil unless
 * the caller is service_role. A manager has no update policy, so that write
 * is refused too. A service_role write lands.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createFlow, seedBusiness, serviceDb, SUPABASE_URL } from "./harness";

const PASS = "itest-owner-pass";
const ANON = process.env.ITEST_ANON_KEY ?? "";

const PLAIN = {
  version: 1,
  trigger: { channel: "manual" },
  steps: [{ id: "s1", type: "notify_owner", message: "Hello" }]
};

let db: SupabaseClient;

beforeAll(() => {
  db = serviceDb();
  if (!ANON) {
    throw new Error("ITEST_ANON_KEY is not set. Export the local anon key from supabase status.");
  }
});

async function signIn(email: string): Promise<SupabaseClient> {
  const { data, error } = await db.auth.admin.createUser({
    email,
    password: PASS,
    email_confirm: true
  });
  if (error && !/already been registered/i.test(error.message)) {
    throw new Error(`createUser ${email}: ${error.message}`);
  }
  const client = createClient(SUPABASE_URL, ANON, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  const signed = await client.auth.signInWithPassword({ email, password: PASS });
  if (signed.error) throw new Error(`signIn ${email}: ${signed.error.message}`);
  return client;
}

describe("ai_flows debug level guard", () => {
  it("refuses an owner and a manager, and allows the service role", async () => {
    const stamp = Date.now().toString(36);
    const ownerEmail = `owner-${stamp}@example.com`;
    const managerEmail = `manager-${stamp}@example.com`;
    const businessId = await seedBusiness(db, "Debug gate");
    const { error: ownerStamp } = await db
      .from("businesses")
      .update({ owner_email: ownerEmail })
      .eq("id", businessId);
    expect(ownerStamp).toBeNull();

    const flowId = await createFlow(db, businessId, PLAIN);
    const until = "2026-11-03T16:00:00.000Z";
    const maxed = {
      ...PLAIN,
      options: { debugLevel: "max", debugMaxUntil: until }
    };
    const { error: asService } = await db
      .from("ai_flows")
      .update({ definition: maxed })
      .eq("id", flowId);
    expect(asService).toBeNull();

    const owner = await signIn(ownerEmail);
    const manager = await signIn(managerEmail);
    const { error: memberErr } = await db.from("business_members").insert({
      business_id: businessId,
      email: managerEmail,
      role: "manager",
      status: "active",
      invited_by: ownerEmail
    });
    expect(memberErr).toBeNull();

    const ownerChange = await owner
      .from("ai_flows")
      .update({
        definition: {
          ...PLAIN,
          options: { debugLevel: "max", debugMaxUntil: "2099-01-01T00:00:00.000Z" }
        }
      })
      .eq("id", flowId);
    expect(ownerChange.error?.message ?? "").toMatch(/service role/);

    const ownerEcho = await owner
      .from("ai_flows")
      .update({ name: "Echo", definition: maxed })
      .eq("id", flowId)
      .select("name")
      .single();
    expect(ownerEcho.error).toBeNull();
    expect(ownerEcho.data?.name).toBe("Echo");

    const ownerInsert = await owner.from("ai_flows").insert({
      business_id: businessId,
      name: "Direct max",
      definition: {
        ...PLAIN,
        options: { debugLevel: "max", debugMaxUntil: "2099-01-01T00:00:00.000Z" }
      }
    });
    expect(ownerInsert.error?.message ?? "").toMatch(/service role/);

    const managerChange = await manager
      .from("ai_flows")
      .update({
        definition: {
          ...PLAIN,
          options: { debugLevel: "max", debugMaxUntil: "2099-01-01T00:00:00.000Z" }
        }
      })
      .eq("id", flowId)
      .select("id");
    expect(managerChange.data ?? []).toEqual([]);

    const { data: stored, error: readErr } = await db
      .from("ai_flows")
      .select("definition")
      .eq("id", flowId)
      .single();
    expect(readErr).toBeNull();
    expect((stored?.definition as { options?: { debugLevel?: string; debugMaxUntil?: string } }).options).toEqual({
      debugLevel: "max",
      debugMaxUntil: until
    });
  });
});
