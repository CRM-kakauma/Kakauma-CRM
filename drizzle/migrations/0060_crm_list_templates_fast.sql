-- =====================================================================
-- Mensagens (and the message picker of the flow editor): "statement timeout".
-- "Enviadas em 30 dias" scanned every sent message once per template; now one
-- pass over the last 30 days (index on the send date) for all templates, and
-- the flows' graphs are read once for "usada em N fluxos". Same columns and values.
-- =====================================================================

create index if not exists messages_template_sent_idx
  on crm.messages (template_id, executed_at) where status in ('SENT', 'DRY_RUN');

create or replace function public.crm_list_templates(p_channel text default null, p_include_archived boolean default false)
returns table (key text, name text, channel text, purpose text, description text, content jsonb, archived boolean,
               updated_at timestamptz, used_in_flows bigint, sent_30d bigint)
language sql stable security definer set search_path = crm, public, extensions as $$
  with sent as (
    select m.template_id, count(*) as n
      from crm.messages m
     where m.status in ('SENT', 'DRY_RUN') and m.executed_at > now() - interval '30 days'
       and m.template_id is not null
     group by m.template_id
  ),
  used as (
    select n #>> '{config,template_key}' as template_key, count(distinct f.flow_id) as n
      from crm.flows f, jsonb_array_elements(coalesce(f.graph -> 'nodes', '[]')) n
     where f.status <> 'ARCHIVED' and n #>> '{config,template_key}' is not null
     group by 1
  )
  select t.key, t.name, t.channel, t.purpose, t.description, t.content, t.archived, t.updated_at,
         coalesce(u.n, 0)::bigint, coalesce(s.n, 0)::bigint
    from crm.message_templates t
    left join sent s on s.template_id = t.template_id
    left join used u on u.template_key = t.key
   where (p_channel is null or t.channel = p_channel) and (p_include_archived or not t.archived)
   order by t.channel, t.name
$$;

revoke all on function public.crm_list_templates(text, boolean) from public, anon, authenticated;
grant execute on function public.crm_list_templates(text, boolean) to service_role;
