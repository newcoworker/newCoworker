/**
 * Inventory and business-pointer writes for a tenant VPS swap.
 *
 * These touch only the columns the swap owns. hostinger_billing_subscription_id,
 * plan, expires_at, and never_renew stay as they are: an omitted key keeps
 * the stored value, and an explicit null would wipe it. Renewal is not
 * changed here, and the VM is not stopped.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export async function reassignInventoryForSwap(
  input: {
    vmId: number;
    fromBusinessId: string;
    toBusinessId: string;
    notes: string;
    now?: Date;
  },
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const nowIso = (input.now ?? new Date()).toISOString();
  const { data: existing, error: readErr } = await db
    .from("vps_inventory")
    .select("vm_id, state, assigned_business_id")
    .eq("vm_id", input.vmId)
    .maybeSingle();
  if (readErr) throw new Error(`swap inventory: ${readErr.message}`);
  if (!existing) throw new Error(`swap inventory: vm ${input.vmId} has no row`);
  const row = existing as { state: string; assigned_business_id: string | null };
  if (row.state !== "assigned") {
    throw new Error(`swap inventory: vm ${input.vmId} is ${row.state}`);
  }
  const owner = row.assigned_business_id;
  if (owner !== input.toBusinessId && owner !== input.fromBusinessId) {
    throw new Error(
      `swap inventory: vm ${input.vmId} is assigned to ${owner ?? "nobody"}, not ${input.fromBusinessId}`
    );
  }
  const patch = {
    assigned_business_id: input.toBusinessId,
    assigned_at: nowIso,
    notes: input.notes,
    updated_at: nowIso
  };
  const { data: written, error } = await db
    .from("vps_inventory")
    .update(patch)
    .eq("vm_id", input.vmId)
    .in("assigned_business_id", [input.fromBusinessId, input.toBusinessId])
    .select("vm_id, assigned_business_id")
    .maybeSingle();
  if (error) throw new Error(`swap inventory: ${error.message}`);
  const saved = written as { assigned_business_id: string | null } | null;
  if (!saved || saved.assigned_business_id !== input.toBusinessId) {
    throw new Error(`swap inventory: vm ${input.vmId} assignment changed under us`);
  }
}

export async function setBusinessVpsPointer(
  input: { businessId: string; vmId: string; plan: string },
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("businesses")
    .update({ hostinger_vps_id: input.vmId, vps_size: input.plan })
    .eq("id", input.businessId)
    .select("id, hostinger_vps_id, vps_size")
    .maybeSingle();
  if (error) throw new Error(`swap pointer: ${error.message}`);
  const saved = data as { hostinger_vps_id: string | null; vps_size: string | null } | null;
  if (!saved) throw new Error(`swap pointer: no row written for ${input.businessId}`);
  if (saved.hostinger_vps_id !== input.vmId || saved.vps_size !== input.plan) {
    throw new Error(
      `swap pointer: read-back vm ${saved.hostinger_vps_id} plan ${saved.vps_size} !== ${input.vmId} ${input.plan}`
    );
  }
}
