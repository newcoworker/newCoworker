/**
 * Owner and roster names for dashboard list sort and search.
 *
 * A call or a text is stored under a phone number. The name the owner sees
 * (their own cell, a teammate) lives on the business and the roster, not on
 * the call row. The page functions pass this list into SQL so a name search
 * reaches every row, not only the page already on screen.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { businessOwnerNumbers } from "@/lib/db/contact-names";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type DashboardNameOverride = {
  e164: string;
  name: string;
  kind: "owner" | "employee";
};

export async function listDashboardNameOverrides(
  businessId: string,
  client?: SupabaseClient
): Promise<DashboardNameOverride[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const [numbers, bizRes, teamRes] = await Promise.all([
    businessOwnerNumbers(businessId, db),
    db.from("businesses").select("owner_name").eq("id", businessId).maybeSingle(),
    db
      .from("ai_flow_team_members")
      .select("phone_e164, name")
      .eq("business_id", businessId)
      .eq("active", true)
  ]);
  if (bizRes.error) throw new Error(`listDashboardNameOverrides: ${bizRes.error.message}`);
  if (teamRes.error) throw new Error(`listDashboardNameOverrides: ${teamRes.error.message}`);
  const ownerName =
    (bizRes.data as { owner_name?: string | null } | null)?.owner_name?.trim() || "Owner";
  const ownerSet = new Set(numbers);
  const out: DashboardNameOverride[] = numbers.map((e164) => ({
    e164,
    name: ownerName,
    kind: "owner"
  }));
  for (const row of (teamRes.data ?? []) as Array<{
    phone_e164: string | null;
    name: string | null;
  }>) {
    const e164 = row.phone_e164?.trim() ?? "";
    const name = row.name?.trim() ?? "";
    if (!e164 || !name || ownerSet.has(e164)) continue;
    out.push({ e164, name, kind: "employee" });
  }
  return out;
}
