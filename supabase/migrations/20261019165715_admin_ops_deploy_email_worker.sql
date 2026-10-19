-- Admin op: deploy the Cloudflare email worker (nc-email-inbound).
--
-- One platform worker, not a per-tenant box. The fleet page queues
-- deploy_email_worker. The worker uploads a version with the Cloudflare
-- API and then sends 100% of traffic to that version.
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
      'swap_vps',
      'deploy_email_worker'
    )
  );

comment on table public.admin_ops_jobs is
  'Admin MFA queue for chat-worker update, vps-exec, hardware migrate, billing posture, box verify, full client redeploy, a two-tenant VPS swap, and the Cloudflare email worker deploy. One step per worker invocation. Pending means a swap is waiting on an unreachable VM. Service role only.';
