-- =====================================================================
-- Link curto no botão de um modelo aprovado do WhatsApp: o botão é
-- ".../l/{{1}}" e o código do link vai como valor da variável do botão.
-- O clique e a venda agora contam para o fluxo que envia essa mensagem
-- (antes o código não era achado no texto e ficava "nome_do_fluxo").
-- Fluxos com nome "teste…" continuam por último (0063).
-- =====================================================================

create or replace function crm.short_link_context(p_code text)
returns table (campaign text, content text, channel text)
language sql stable set search_path = crm, public, extensions as $$
  select crm.utm_slug(f.name), crm.utm_slug(t.name), t.channel
    from crm.message_templates t
    join crm.flows f on f.status <> 'ARCHIVED'
     and exists (select 1 from jsonb_array_elements(coalesce(f.graph -> 'nodes', '[]')) n
                  where n #>> '{config,template_key}' = t.key)
   where not t.archived
     and (
       -- the link written in the text
       (strpos(t.content::text, '/l/' || p_code) > 0 and t.content::text !~ ('/l/' || p_code || '[A-Za-z0-9]'))
       -- a button ".../l/{{1}}" whose value is the code
       or (strpos(t.content::text, '/l/{{') > 0 and strpos(t.content::text, '"' || p_code || '"') > 0)
     )
   order by crm.is_test_flow_name(f.name), (f.status = 'ACTIVE') desc, f.updated_at desc
   limit 1
$$;
