-- =====================================================================
-- Link curto fixo (ex.: botão de um modelo aprovado do WhatsApp): o
-- clique e a venda contam para o fluxo de verdade que envia a mensagem,
-- nunca para um fluxo de teste que use a mesma mensagem.
--
--   Antes ganhava o fluxo ativo mais recente: um fluxo "teste001" criado
--   depois do "Carrinho abandonado WhatsApp" passou a levar as vendas dele.
--   Agora um fluxo cujo nome começa com "teste" só conta quando nenhum
--   outro fluxo usa a mensagem.
-- =====================================================================

create or replace function crm.is_test_flow_name(p_name text) returns boolean
language sql immutable as $$ select coalesce(p_name, '') ~* '^\s*teste' $$;

create or replace function crm.short_link_context(p_code text)
returns table (campaign text, content text, channel text)
language sql stable set search_path = crm, public, extensions as $$
  select crm.utm_slug(f.name), crm.utm_slug(t.name), t.channel
    from crm.message_templates t
    join crm.flows f on f.status <> 'ARCHIVED'
     and exists (select 1 from jsonb_array_elements(coalesce(f.graph -> 'nodes', '[]')) n
                  where n #>> '{config,template_key}' = t.key)
   where not t.archived and strpos(t.content::text, '/l/' || p_code) > 0
     and t.content::text !~ ('/l/' || p_code || '[A-Za-z0-9]')
   order by crm.is_test_flow_name(f.name), (f.status = 'ACTIVE') desc, f.updated_at desc
   limit 1
$$;
