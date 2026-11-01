import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, describe, expect, it } from "vitest";
import {
  applyPastedContactIdentity,
  saveLeadOnFirstSight
} from "../../supabase/functions/_shared/ai_flows/lead_contact_sight";
import { serviceDb } from "./harness";

/**
 * A contact write or email lookup scoped to business A must not read or
 * change business B, on every plan tier and for service_role, authenticated,
 * and anon. Anon and authenticated are also refused the email lookup itself.
 */

const TIERS = ["starter", "standard", "enterprise"] as const;
const URL = (process.env.ITEST_SUPABASE_URL ?? "http://127.0.0.1:54321").replace(/\/$/, "");

type RoleName = "service_role" | "authenticated" | "anon";

function anonKey(): string {
  const key = process.env.ITEST_ANON_KEY?.trim() ?? "";
  if (!key) {
    throw new Error(
      "ITEST_ANON_KEY is not set. The worker-integration job exports the anon key from supabase status."
    );
  }
  return key;
}

function clientFor(key: string): SupabaseClient {
  return createClient(URL, key, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
}

async function roleClients(
  service: SupabaseClient
): Promise<{ clients: Record<RoleName, SupabaseClient>; userId: string }> {
  const key = anonKey();
  const email = `cross-${randomUUID().slice(0, 8)}@example.com`;
  const loginSecret = randomUUID();
  const created = await service.auth.admin.createUser({
    email,
    password: loginSecret,
    email_confirm: true
  });
  if (created.error || !created.data.user) {
    throw new Error(`createUser: ${created.error?.message ?? "no user"}`);
  }
  const signer = clientFor(key);
  const signed = await signer.auth.signInWithPassword({ email, password: loginSecret });
  if (signed.error || !signed.data.session) {
    throw new Error(`signIn: ${signed.error?.message ?? "no session"}`);
  }
  const authenticated = clientFor(key);
  const session = await authenticated.auth.setSession({
    access_token: signed.data.session.access_token,
    refresh_token: signed.data.session.refresh_token
  });
  if (session.error) throw new Error(`setSession: ${session.error.message}`);
  return {
    userId: created.data.user.id,
    clients: {
      service_role: service,
      anon: clientFor(key),
      authenticated
    }
  };
}

describe("cross-business contact identity", () => {
  const service = serviceDb();
  const userIds: string[] = [];

  afterAll(async () => {
    for (const id of userIds) {
      await service.auth.admin.deleteUser(id);
    }
  });

  it("keeps another business's contact untouched for every tier and role", async () => {
    const { clients, userId } = await roleClients(service);
    userIds.push(userId);

    for (let i = 0; i < TIERS.length; i++) {
      const tierA = TIERS[i]!;
      const tierB = TIERS[(i + 1) % TIERS.length]!;
      const suffix = randomUUID().slice(0, 8);
      const email = `casey-${suffix}@example.com`;
      const idA = randomUUID();
      const idB = randomUUID();
      const { error: bizErr } = await service.from("businesses").insert([
        {
          id: idA,
          name: `A ${tierA} ${suffix}`,
          owner_email: `a-${suffix}@example.com`,
          tier: tierA,
          status: "online"
        },
        {
          id: idB,
          name: `B ${tierB} ${suffix}`,
          owner_email: `b-${suffix}@example.com`,
          tier: tierB,
          status: "online"
        }
      ]);
      if (bizErr) throw new Error(bizErr.message);
      const { data: seeded, error: seedErr } = await service
        .from("contacts")
        .insert({
          business_id: idB,
          customer_e164: `+1480555${suffix.replace(/\D/g, "").padEnd(4, "0").slice(0, 4)}`,
          display_name: "C. Bee",
          email,
          tags: ["Keep"],
          type: "customer",
          name_source: "auto"
        })
        .select("id, display_name, email, business_id, customer_e164")
        .single();
      if (seedErr || !seeded) throw new Error(seedErr?.message ?? "no contact");
      const before = { ...seeded };

      for (const role of ["anon", "authenticated", "service_role"] as const) {
        const db = clients[role];
        await applyPastedContactIdentity(db, {
          businessId: idA,
          row: {
            id: seeded.id,
            display_name: "C. Bee",
            customer_e164: seeded.customer_e164,
            email,
            tags: ["Keep"],
            type: "customer",
            name_source: "auto"
          },
          name: "Casey Bee",
          email: "pasted@example.com"
        }).catch(() => undefined);

        await saveLeadOnFirstSight(db, {
          businessId: idA,
          vars: { lead_name: "Casey Bee", lead_email: email },
          isStaff: async () => false
        }).catch(() => undefined);

        const looked = await db.rpc("find_contact_by_lower_email", {
          p_business_id: idA,
          p_email: email
        });
        if (role === "service_role") {
          const rows = (Array.isArray(looked.data) ? looked.data : looked.data ? [looked.data] : []) as Array<{
            id: string;
            business_id: string;
          }>;
          expect(looked.error).toBeNull();
          expect(rows).toHaveLength(1);
          expect(rows[0]?.id).not.toBe(seeded.id);
          expect(rows[0]?.business_id).toBe(idA);
        } else {
          expect(looked.error?.message ?? "").toMatch(/permission denied/i);
          expect(looked.data).toBeNull();
        }

        const { data: after, error: readErr } = await service
          .from("contacts")
          .select("id, display_name, email, business_id, customer_e164")
          .eq("id", seeded.id)
          .single();
        expect(readErr).toBeNull();
        expect(after).toEqual(before);
      }
    }
  });
});
