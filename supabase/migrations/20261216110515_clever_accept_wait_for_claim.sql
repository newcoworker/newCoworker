-- Clever accept: wait for the accept request before looking for Continue.
--
-- The accept call is a GET that the portal allows up to 30 seconds. While it
-- runs the button reads "Claiming" and the briefing is not on the page, so a
-- Continue click fired immediately does nothing. The heading check then fails
-- on that in-flight page. This stamps the Continue action with a 34s appear
-- wait and tells it to skip the clicks when "You just accepted" is already up.
--
-- Idempotent. A Continue action that already carries both fields is left as it is.
--
-- grants: none (patch_clever_accept_settle): migration-only helper, dropped
-- in this file, never exposed as an RPC.

create or replace function public.patch_clever_accept_settle(node jsonb)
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
  new_actions jsonb;
  dirty boolean;
  markers text;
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
        actions := step->'actions';
        if markers like '%you just accepted%' and jsonb_typeof(actions) = 'array' then
          new_actions := '[]'::jsonb;
          dirty := (1 = 0);
          n := jsonb_array_length(actions);
          for j in 0 .. n - 1 loop
            action := actions->j;
            if action->>'kind' = 'click_text_while_present'
               and lower(btrim(coalesce(action->>'target', ''))) = 'continue'
               and (
                 coalesce(action->>'untilText', '') <> 'You just accepted'
                 or coalesce(action->>'appearWithinMs', '') <> '34000'
               ) then
              action := action || jsonb_build_object(
                'appearWithinMs', 34000,
                'untilText', 'You just accepted'
              );
              dirty := (1 = 1);
            end if;
            new_actions := new_actions || jsonb_build_array(action);
          end loop;
          if dirty then
            step := jsonb_set(step, '{actions}', new_actions);
          end if;
        end if;
      end if;

      if step->>'type' = 'branch' and jsonb_typeof(step->'branches') = 'array' then
        branches := '[]'::jsonb;
        for b in 0 .. jsonb_array_length(step->'branches') - 1 loop
          arm := step->'branches'->b;
          if jsonb_typeof(arm) = 'object' then
            arm := public.patch_clever_accept_settle(arm);
          end if;
          branches := branches || jsonb_build_array(arm);
        end loop;
        step := jsonb_set(step, '{branches}', branches);
      end if;

      if step ? 'else' and jsonb_typeof(step->'else') = 'array' then
        step := jsonb_set(
          step,
          '{else}',
          public.patch_clever_accept_settle(jsonb_build_object('steps', step->'else'))->'steps'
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
  definition = public.patch_clever_accept_settle(definition),
  edit_source = 'migration',
  edit_actor = 'clever-accept-settle'
where deleted_at is null
  and definition::text ilike '%you just accepted%'
  and definition is distinct from public.patch_clever_accept_settle(definition);

drop function public.patch_clever_accept_settle(jsonb);
