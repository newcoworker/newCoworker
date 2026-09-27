-- Operator hardware choice, separate from the deployed box size.
--
-- businesses.vps_size records the box that is actually deployed. Provisioning
-- writes it for every new box, including a tier default, so a Standard
-- signup is stored as kvm2. That record is not an operator choice. Treating
-- it as one bought KIN another kvm2 on 2026-09-27 after they had downgraded
-- to Starter.
--
-- vps_size_override is set only by an explicit admin size migration, and by
-- the backfill below for pins that no subscribed plan explains. Null means
-- the next purchase follows resolveHardwarePurchaseSize.
--
-- grants: none (businesses.vps_size_override): adds a column to
-- public.businesses, which already has its service_role grants.

alter table public.businesses
  add column if not exists vps_size_override text;

alter table public.businesses
  drop constraint if exists businesses_vps_size_override_check;

alter table public.businesses
  add constraint businesses_vps_size_override_check
  check (
    vps_size_override is null
    or vps_size_override in ('kvm1', 'kvm2', 'kvm4', 'kvm8')
  );

comment on column public.businesses.vps_size_override is
  'Operator hardware choice (kvm1|kvm2|kvm4|kvm8). Null means the next purchase follows resolveHardwarePurchaseSize. A value here wins even when it matches a previous plan default.';

-- Freeze pins that are not the current tier default and are not the default
-- of any other tier this business has subscribed to. That keeps an Enterprise
-- kvm1 downsize and a kvm4 escalation. A Starter kvm2 with a Standard
-- subscription is a leftover and stays null, so the next purchase buys kvm1.
update public.businesses b
set vps_size_override = b.vps_size
where b.vps_size is not null
  and b.vps_size is distinct from (
    case b.tier
      when 'starter' then 'kvm1'
      when 'standard' then 'kvm2'
      when 'enterprise' then 'kvm8'
      else null
    end
  )
  and not exists (
    select 1
    from public.subscriptions s
    where s.business_id = b.id
      and s.tier is distinct from b.tier
      and b.vps_size = (
        case s.tier
          when 'starter' then 'kvm1'
          when 'standard' then 'kvm2'
          when 'enterprise' then 'kvm8'
          else null
        end
      )
  );
