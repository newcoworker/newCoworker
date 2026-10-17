-- Admin op: swap two tenants onto each other's existing VMs.
--
-- swap_vps is the job kind. Status pending means the reachable side has
-- been moved and the other VM did not answer, so a later tick deploys that
-- side when it does. This does not stop a VM and does not turn renewal off.
--
-- No new objects. admin_ops_jobs is already service_role only.

alter table public.admin_ops_jobs drop constraint admin_ops_jobs_kind_check;

alter table public.admin_ops_jobs
  add constraint admin_ops_jobs_kind_check check (
    kind in (
      'update_chat_worker',
      'vps_exec',
      'migrate_vps_size',
      'vps_posture_check',
      'box_verify',
      'redeploy_deploy_client',
      'swap_vps'
    )
  );

alter table public.admin_ops_jobs drop constraint admin_ops_jobs_status_check;

alter table public.admin_ops_jobs
  add constraint admin_ops_jobs_status_check check (
    status in ('queued', 'running', 'succeeded', 'failed', 'cancelled', 'pending')
  );

comment on table public.admin_ops_jobs is
  'Admin MFA queue for chat-worker update, vps-exec, hardware migrate, billing posture, box verify, full client redeploy, and a two-tenant VPS swap. One step per worker invocation. Pending means a swap is waiting on an unreachable VM. Service role only.';
