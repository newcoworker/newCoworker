---
name: tenant-vps-swap
description: admin op that swaps two tenants onto each other's existing VMs without stopping either box
metadata:
  type: project
---

Admin op `swap_vps`, button **Swap VPS with another tenant**, on a tenant's `/admin/[businessId]` page in the **Box operations** section. It is not on the fleet page.

This is not `migrate_vps_size`, not `debug/migrate-vps-size.ts --adopt-vm`, and not `releaseVpsToPool`. Those paths buy or adopt a VM, back up the old box fail-closed, then stop the old VM and turn renewal off. A swap keeps both VMs running and leaves renewal as it is.

What it does, in order:

1. Back up a box that answers (vault and memory into `business-backups`). A box that does not answer uses that tenant's latest `data_backups` row. No stored backup fails the job before any write.
2. Reassign each existing SSH key to the incoming tenant. The key is already on the disk, so the VM is not recreated.
3. Point `businesses.hostinger_vps_id` and `vps_size` at the destination inventory plan. `vps_size_override` is not touched. Do not use `updateBusinessStatus` (that also changes status).
4. Move `subscriptions.hostinger_billing_subscription_id` to the destination VM only when that inventory billing id is a non-null string. A null would wipe the link.
5. Restore the tarball, then redeploy `deploy-client` with the incoming tenant's Cloudflare tunnel token. Leaving the old token on the box is the Jul 15 KYP bug.
6. Reconnect Telnyx media origin and reassert the DID connection.

`vps_inventory` update writes only `assigned_business_id`, `assigned_at`, `notes`, and `updated_at`. Omit `hostinger_billing_subscription_id`, `plan`, `expires_at`, and `never_renew`: an omitted key keeps the value, an explicit null wipes the billing id. Notes say the VM was not stopped and renewal was not turned off. Predicate is `vm_id` AND `assigned_business_id` in `[from, to]`, then read the row back.

A deploy onto a VM that does not answer sets the job `pending`. The every-5-minute provisioning-retry cron calls `resumePendingSwapsLive` and kicks the job when port 22 answers. A second live swap of either tenant is 409 until the open job is cancelled. Dry-run is allowed while one is open. The swap claims the hardware-migration lease (`try_claim_vps_migration`, target size `swap`) for both tenants before it writes. The lease owner is `swap:<job id>`, not the admin email: Move hardware claims with that email, and a shared owner would let the swap extend the move's lease. A job renews `swap:<job id>` before it claims, including before a checkpoint exists. A crashed first backup still recognizes its own lease. A miss before that checkpoint refuses the job. A miss after it waits, and the other tenant is still renewed in the same tick. The provisioning retry renews that lease (`renew_vps_migration_lock`) while the job is open, including a pending wait. A miss on one tenant still renews the other in the same tick, so one lost lease cannot let the second expire. Move hardware, the term-renewal sweep, and the contract-upgrade sweep all refuse a business that holds the lease, so they cannot stop either VM. The lease is released when the swap finishes or fails. A cancel leaves it until it expires, about 60 minutes, because releasing by business id would delete a lease the swap does not own. Residency other than `supabase` is refused, because the swap only moves vault and memory. A null residency mode is treated as supabase and is allowed. Shared hardware (HQ) is refused.

Swap-back is the same button on either tenant page with the other business id. Cancel a still-pending job first, or the new one is 409.

KYP Ads `056034a7-e84c-444d-8d15-747eeb1fa899` (VM 2019601, maintenance) onto Scar Fairy `6cc2d7ba-a007-49d4-93a4-586967e147f1` (VM 2017320): open KYP's admin page, uncheck dry-run, paste Scar's id, confirm by typing it again. MFA is the existing admin AAL2 gate.
