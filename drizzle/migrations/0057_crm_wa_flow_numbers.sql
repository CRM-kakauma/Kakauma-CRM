-- =====================================================================
-- Mais de um número de WhatsApp nos envios dos fluxos.
--   * crm.wa_instances.send_flows: the number also sends the flows' messages
--     (the main one, EVOLUTION_INSTANCE, always does)
--   * crm_wa_flow_instances(customer, main): the numbers to try, in order:
--       1. the number this customer already talks with (a chat with messages),
--       2. else one fixed by the customer (so a customer always gets the same number),
--       then the others (used only when the first is disconnected / missing)
-- =====================================================================

alter table crm.wa_instances add column if not exists send_flows boolean not null default false;

create or replace function public.crm_wa_set_flows(p_name text, p_on boolean, p_actor text default null) returns void
language plpgsql security definer set search_path = crm, public, extensions as $$
begin
  perform crm.set_actor(p_actor);
  update crm.wa_instances set send_flows = coalesce(p_on, false), updated_at = now() where name = p_name;
  if not found then raise exception 'Número % não encontrado', p_name; end if;
  insert into crm.audit_logs (entity, entity_id, field, old_value, new_value, actor)
  values ('wa_instances', p_name, 'send_flows', null, coalesce(p_on, false)::text, crm.current_actor());
end;
$$;

create or replace function public.crm_wa_flow_instances(p_customer uuid, p_main text) returns text[]
language sql stable security definer set search_path = crm, public, extensions as $$
  with pool as (
    select name from crm.wa_instances where send_flows and name is distinct from p_main
    union
    select p_main where nullif(p_main, '') is not null
  ),
  ranked as (select name, row_number() over (order by name) - 1 as i, count(*) over () as n from pool),
  talked as (
    -- the number of the customer's latest conversation (with messages) among the flows' numbers
    select c.instance from crm.wa_chats c join pool p on p.name = c.instance
     where c.customer_id = p_customer and c.last_message_at is not null
     order by c.last_message_at desc limit 1
  ),
  first as (
    select coalesce((select instance from talked),
                    (select name from ranked
                      where i = abs(hashtext(coalesce(p_customer::text, ''))) % greatest(n, 1))) as name
  )
  select coalesce(array_agg(r.name order by (r.name = f.name) desc, r.name), array[]::text[])
    from ranked r, first f
$$;

do $$
declare fn text;
begin
  foreach fn in array array['crm_wa_set_flows(text,boolean,text)', 'crm_wa_flow_instances(uuid,text)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', fn);
    execute format('grant execute on function public.%s to service_role', fn);
  end loop;
end;
$$;
