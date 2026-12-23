-- =====================================================================
-- Link curto: quando mais de um fluxo usa a mesma mensagem, o clique e a
-- venda contam para o fluxo que MAIS enviou essa mensagem nos últimos 14
-- dias (antes: o editado por último). Assim um fluxo novo que reaproveita
-- a mensagem não toma as vendas do fluxo principal. Fluxos "teste…"
-- continuam por último (0063).
-- =====================================================================

create or replace function crm.short_link_context(p_code text)
returns table (campaign text, content text, channel text)
language sql stable set search_path = crm, public, extensions as $$
  select crm.utm_slug(f.name), crm.utm_slug(t.name), t.channel
    from crm.message_templates t
    join crm.flows f on f.status <> 'ARCHIVED'
     and exists (select 1 from jsonb_array_elements(coalesce(f.graph -> 'nodes', '[]')) n
                  where n #>> '{config,template_key}' = t.key)
   cross join lateral (
     select count(*) as sent
       from crm.messages m
      where m.flow_id = f.flow_id and m.template_key = t.key
        and m.status = 'SENT' and m.executed_at > now() - interval '14 days'
   ) s
   where not t.archived
     and (
       -- the link written in the text
       (strpos(t.content::text, '/l/' || p_code) > 0 and t.content::text !~ ('/l/' || p_code || '[A-Za-z0-9]'))
       -- a button ".../l/{{1}}" whose value is the code
       or (strpos(t.content::text, '/l/{{') > 0 and strpos(t.content::text, '"' || p_code || '"') > 0)
     )
   order by crm.is_test_flow_name(f.name), (f.status = 'ACTIVE') desc, s.sent desc, f.updated_at desc
   limit 1
$$;
