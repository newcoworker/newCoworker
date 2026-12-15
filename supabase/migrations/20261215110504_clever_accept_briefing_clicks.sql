-- Clever accept: walk the briefing that now sits in front of the contact card.
--
-- From 2026-12-13 the accept click reserves the lead ("Lead is now reserved",
-- "No other agents can claim this lead") and opens a three-step briefing.
-- Steps 1 and 2 are "Continue". Step 3 is "I agree, introduce me", which sends
-- the client introduction and only then shows "You just accepted" with the
-- contact card. The stored action list still clicks "Next" until it is gone
-- and then requires that heading, so the step fails on the reserved screen,
-- the contact card is never read, and the introduction is never sent.
--
-- This adds those two clicks after the Next loop on any browse_action whose
-- expectText or continueWhenText is the Clever accept heading. A while-present
-- click of a missing label already succeeds with zero clicks, so a deal that
-- skips the briefing is unchanged. A page that never shows "You just accepted"
-- still fails, and claim-by-hand still fires.
--
-- Idempotent. Re-applying finds both labels and writes nothing.
--
-- grants: none (patch_clever_accept_briefing): migration-only helper, dropped
-- in this file, never exposed as an RPC.

create or replace function public.patch_clever_accept_briefing(node jsonb)
returns jsonb
language plpgsql
immutable
set search_path = pg_catalog, public
as $$
declare
  steps jsonb;
  i int;
  step jsonb;
  actions jsonb;
  action jsonb;
  j int;
  n int;
  target text;
  markers text;
  has_continue boolean;
  has_intro boolean;
  insert_at int;
  new_actions jsonb;
  branches jsonb;
  b int;
  arm jsonb;
begin
  if jsonb_typeof(node) <> 'object' then
    return node;
  end if;

  if node ? 'steps' and jsonb_typeof(node->'steps') = 'array' then
    steps := '[]'::jsonb;
    for i in 0 .. jsonb_array_length(node->'steps') - 1 loop
      step := node->'steps'->i;
      if jsonb_typeof(step) <> 'object' then
        steps := steps || jsonb_build_array(step);
        continue;
      end if;

      if step->>'type' = 'browse_action'
         and coalesce(step->>'forEachLink', '') = '' then
        markers := lower(
          coalesce(step->>'expectText', '') || E'\n' || coalesce(step->>'continueWhenText', '')
        );
        if markers like '%you just accepted%' then
          actions := coalesce(step->'actions', '[]'::jsonb);
          if jsonb_typeof(actions) = 'array' then
            has_continue := false;
            has_intro := false;
            n := jsonb_array_length(actions);
            for j in 0 .. n - 1 loop
              action := actions->j;
              if action->>'kind' = 'click_text_while_present' then
                target := lower(btrim(coalesce(action->>'target', '')));
                if target = 'continue' then
                  has_continue := (target = 'continue');
                elsif target = 'i agree, introduce me' then
                  has_intro := (target = 'i agree, introduce me');
                end if;
              end if;
            end loop;
            if not has_continue or not has_intro then
              insert_at := n;
              for j in 0 .. n - 1 loop
                action := actions->j;
                if action->>'kind' = 'click_text_while_present'
                   and lower(btrim(coalesce(action->>'target', ''))) = 'next' then
                  insert_at := j + 1;
                end if;
              end loop;
              if has_continue then
                for j in 0 .. n - 1 loop
                  action := actions->j;
                  if action->>'kind' = 'click_text_while_present'
                     and lower(btrim(coalesce(action->>'target', ''))) = 'continue' then
                    insert_at := j + 1;
                  end if;
                end loop;
              end if;
              new_actions := '[]'::jsonb;
              for j in 0 .. insert_at - 1 loop
                new_actions := new_actions || jsonb_build_array(actions->j);
              end loop;
              if not has_continue then
                new_actions := new_actions || jsonb_build_array(
                  jsonb_build_object(
                    'kind', 'click_text_while_present',
                    'target', 'Continue'
                  )
                );
              end if;
              if not has_intro then
                new_actions := new_actions || jsonb_build_array(
                  jsonb_build_object(
                    'kind', 'click_text_while_present',
                    'target', 'I agree, introduce me'
                  )
                );
              end if;
              for j in insert_at .. n - 1 loop
                new_actions := new_actions || jsonb_build_array(actions->j);
              end loop;
              step := jsonb_set(step, '{actions}', new_actions);
            end if;
          end if;
        end if;
      end if;

      if step->>'type' = 'branch' and jsonb_typeof(step->'branches') = 'array' then
        branches := '[]'::jsonb;
        for b in 0 .. jsonb_array_length(step->'branches') - 1 loop
          arm := step->'branches'->b;
          if jsonb_typeof(arm) = 'object' then
            arm := public.patch_clever_accept_briefing(arm);
          end if;
          branches := branches || jsonb_build_array(arm);
        end loop;
        step := jsonb_set(step, '{branches}', branches);
      end if;

      if step ? 'else' and jsonb_typeof(step->'else') = 'array' then
        step := jsonb_set(
          step,
          '{else}',
          public.patch_clever_accept_briefing(jsonb_build_object('steps', step->'else'))->'steps'
        );
      end if;

      steps := steps || jsonb_build_array(step);
    end loop;
    node := jsonb_set(node, '{steps}', steps);
  end if;

  return node;
end;
$$;

update public.ai_flows
set
  definition = public.patch_clever_accept_briefing(definition),
  edit_source = 'migration',
  edit_actor = 'clever-accept-briefing'
where deleted_at is null
  and definition::text ilike '%you just accepted%'
  and definition is distinct from public.patch_clever_accept_briefing(definition);

drop function public.patch_clever_accept_briefing(jsonb);
