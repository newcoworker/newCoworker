-- Clever accept: a 400 from the accept call can mean the lead is already gone.
--
-- Code 3 renders "Another agent at your brokerage claimed this referral
-- first." Code 1 is expired or withdrawn. Code 4 is a search that has ended.
-- The step already ends quietly on "already been claimed" (code 2). These
-- phrases join that list, capped at 5, so the failure page is a skip rather
-- than ai_flow_step_failed. Account and client-record codes stay failures.
--
-- Idempotent. A list that already contains a phrase is left alone.
--
-- grants: none (patch_clever_accept_taken): migration-only helper, dropped
-- in this file, never exposed as an RPC.

create or replace function public.patch_clever_accept_taken(node jsonb)
returns jsonb
language plpgsql
immutable
set search_path = pg_catalog, public
as $$
declare
  steps jsonb;
  i int;
  step jsonb;
  skip jsonb;
  phrases jsonb;
  extras text[] := array[
    'Another agent at your brokerage claimed',
    'expired or been withdrawn',
    'search has ended'
  ];
  phrase text;
  j int;
  found boolean;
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
      if jsonb_typeof(step) = 'object' and step ? 'skipWhenText' then
        skip := step->'skipWhenText';
        if jsonb_typeof(skip) = 'string' then
          phrases := jsonb_build_array(skip);
        elsif jsonb_typeof(skip) = 'array' then
          phrases := skip;
        else
          phrases := null;
        end if;
        if phrases is not null and lower(phrases::text) like '%already been claimed%' then
          foreach phrase in array extras loop
            exit when jsonb_array_length(phrases) >= 5;
            found := (1 = 0);
            for j in 0 .. jsonb_array_length(phrases) - 1 loop
              if lower(coalesce(phrases->>j, '')) like '%' || lower(phrase) || '%' then
                found := (1 = 1);
              end if;
            end loop;
            if found then
              continue;
            end if;
            phrases := phrases || jsonb_build_array(phrase);
          end loop;
          if phrases is distinct from skip then
            step := jsonb_set(step, '{skipWhenText}', phrases);
          end if;
        end if;
      end if;

      if jsonb_typeof(step) = 'object'
         and step->>'type' = 'branch'
         and jsonb_typeof(step->'branches') = 'array' then
        branches := '[]'::jsonb;
        for b in 0 .. jsonb_array_length(step->'branches') - 1 loop
          arm := step->'branches'->b;
          if jsonb_typeof(arm) = 'object' then
            arm := public.patch_clever_accept_taken(arm);
          end if;
          branches := branches || jsonb_build_array(arm);
        end loop;
        step := jsonb_set(step, '{branches}', branches);
      end if;

      if jsonb_typeof(step) = 'object'
         and step ? 'else'
         and jsonb_typeof(step->'else') = 'array' then
        step := jsonb_set(
          step,
          '{else}',
          public.patch_clever_accept_taken(jsonb_build_object('steps', step->'else'))->'steps'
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
  definition = public.patch_clever_accept_taken(definition),
  edit_source = 'migration',
  edit_actor = 'clever-accept-taken'
where deleted_at is null
  and definition::text ilike '%already been claimed%'
  and definition is distinct from public.patch_clever_accept_taken(definition);

drop function public.patch_clever_accept_taken(jsonb);
