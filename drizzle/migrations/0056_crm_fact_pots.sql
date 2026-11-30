-- =====================================================================
-- "Potes no pedido" on purchase and delivery facts, so a flow can start
-- only for, e.g., "Entregue" of an order with 1 pot.
--   * before a PURCHASE_PAID / RENEWAL_PAID / FULFILLMENT_* fact is stored,
--     the order it belongs to is found (by the sale code; for a delivery
--     without it, the customer's last paid order up to that moment) and
--     the fact gets: pots, offer_id, product_id, offer_name
--   * pots = the same count as the customer summary (crm.order_pots: "3 potes"
--     in the offer/product name, else the offer quantity, else 1)
--   * the trigger filter {"pots": 1} then matches like the other filters
-- Facts of the last 180 days get the same data (nothing is sent because of it).
-- =====================================================================

create or replace function crm.fact_order_info(p_customer uuid, p_sale_id text, p_at timestamptz, p_fallback boolean)
returns jsonb
language sql stable as $$
  select jsonb_strip_nulls(jsonb_build_object(
           'pots', crm.order_pots(o.offer_name, o.product_name, f.quantity, o.quantity),
           'offer_id', o.offer_id, 'product_id', o.product_id, 'offer_name', o.offer_name))
    from (
      select o.* from crm.orders o
       where o.customer_id = p_customer and o.sale_id = p_sale_id and nullif(p_sale_id, '') is not null
      union all
      (select o.* from crm.orders o
        where p_fallback and o.customer_id = p_customer and o.paid_at is not null and o.paid_at <= p_at
          and o.status in ('PAID','PARTIALLY_REFUNDED')
        order by o.paid_at desc limit 1)
      limit 1
    ) o
    left join crm.offers f on f.offer_id = o.offer_id
$$;

-- Runs before the AFTER triggers (flows, automations), so they see the pots.
create or replace function crm.customer_events_order_info() returns trigger
language plpgsql as $$
declare v_info jsonb;
begin
  if (new.fact_type in ('PURCHASE_PAID','RENEWAL_PAID') or new.fact_type like 'FULFILLMENT\_%')
     and not coalesce(new.data, '{}') ? 'pots' and new.customer_id is not null then
    v_info := crm.fact_order_info(new.customer_id, new.sale_id, coalesce(new.occurred_at, now()),
                                  new.fact_type like 'FULFILLMENT\_%');
    if v_info is not null then
      -- what the fact already says (offer of the event) wins over the order's
      new.data := v_info || coalesce(new.data, '{}');
    end if;
  end if;
  return new;
exception when others then
  -- never lose a fact because of this extra data
  return new;
end;
$$;

drop trigger if exists customer_events_order_info on crm.customer_events;
create trigger customer_events_order_info before insert on crm.customer_events
  for each row execute function crm.customer_events_order_info();

-- History (last 180 days): same data on the facts already stored. An UPDATE does not start flows.
with info as (
  select e.id, crm.fact_order_info(e.customer_id, e.sale_id, e.occurred_at, e.fact_type like 'FULFILLMENT\_%') as info
    from crm.customer_events e
   where (e.fact_type in ('PURCHASE_PAID','RENEWAL_PAID') or e.fact_type like 'FULFILLMENT\_%')
     and e.occurred_at > now() - interval '180 days'
     and not coalesce(e.data, '{}') ? 'pots'
)
update crm.customer_events e
   set data = i.info || coalesce(e.data, '{}')
  from info i
 where e.id = i.id and i.info is not null;
