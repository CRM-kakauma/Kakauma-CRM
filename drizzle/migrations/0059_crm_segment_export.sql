-- =====================================================================
-- Segmentos → planilha: everyone in a segment in one call (a jsonb array,
-- so the API's row limit does not cut it), for the "Exportar planilha" button.
-- Customers who asked for their data to be deleted (LGPD) are left out.
-- =====================================================================

create or replace function public.crm_segment_export(p_segment text) returns jsonb
language sql stable security definer set search_path = crm, public, extensions as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'nome', c.full_name,
           'email', c.email,
           'whatsapp', nullif(c.whatsapp, ''),
           'telefone', nullif(c.phone, ''),
           'pedidos_pagos', c.total_paid_orders,
           'ultima_compra', c.last_purchase_at,
           'no_segmento_desde', m.since)
           order by c.full_name nulls last), '[]'::jsonb)
    from crm.segments s
    join crm.segment_members m using (segment_id)
    join crm.customers c on c.customer_id = m.customer_id
   where s.key = p_segment and c.anonymized_at is null
$$;

revoke all on function public.crm_segment_export(text) from public, anon, authenticated;
grant execute on function public.crm_segment_export(text) to service_role;
