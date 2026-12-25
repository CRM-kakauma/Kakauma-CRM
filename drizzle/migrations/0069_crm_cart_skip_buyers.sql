-- =====================================================================
-- Carrinho abandonado para quem já comprou: nunca sai.
--   1. Mensagem que esperava na fila (ex.: horário de envio) quando a
--      pessoa comprou: o fluxo atingiu o objetivo, a mensagem é pulada
--      (goal_reached).
--   2. A loja costuma avisar o carrinho abandonado minutos DEPOIS da
--      venda. Em fluxo de carrinho abandonado, quem pagou uma compra nas
--      24 h antes de entrar (ou depois) não recebe; o fluxo termina como
--      objetivo atingido (already_bought).
-- =====================================================================

create or replace function crm.claim_messages(p_limit int default 100, p_wa_senders jsonb default null)
returns table (message_id uuid, channel text, purpose text, template_key text, content jsonb, team_text text,
               customer jsonb, flow_key text, is_test boolean, wa_sender text)
language plpgsql as $$
#variable_conflict use_column
declare
  m record; v_reason text; v_cust jsonb; v_when timestamptz;
  v_cap int := coalesce(crm.setting_num('max_actions_per_customer_per_day'), 3)::int;
  -- WhatsApp (API oficial): new people per 24 h the number may start a conversation with
  v_wa_limit int := coalesce(crm.setting_num('whatsapp_daily_limit'), 0)::int;
  v_wa_free timestamptz;
  -- official numbers ("1" = the main one); each has the daily limit on its own
  v_senders text[] := coalesce((select array_agg(x) from jsonb_array_elements_text(p_wa_senders) x), array['1']);
  v_used jsonb;          -- people per number in the last 24 h, read once per call
  v_sender text;
  v_best text;
  v_ok text[];           -- numbers that can send this message (its template exists there)
begin
  for m in
    select ms.*, t.purpose, t.content, t.archived, f.key as fkey, coalesce(en.is_test, false) as test
      from crm.messages ms
      left join crm.message_templates t using (template_id)
      left join crm.flows f on f.flow_id = ms.flow_id
      left join crm.flow_enrollments en on en.enrollment_id = ms.enrollment_id
     where (ms.status = 'QUEUED' and ms.scheduled_for <= now())
        or (ms.status = 'PROCESSING' and ms.updated_at < now() - interval '15 minutes')
     order by ms.scheduled_for
     for update of ms skip locked
     limit greatest(p_limit, 1)
  loop
    -- a send interrupted midway (the request was cut after the provider got it, before the CRM
    -- wrote the result) may have reached the customer: never sent again, so nobody gets it twice
    if m.status = 'PROCESSING' and m.channel <> 'team' then
      update crm.messages set status = 'FAILED', executed_at = now(), updated_at = now(),
             error = 'Envio interrompido no meio: pode ter chegado ao cliente, por isso não foi reenviado'
       where message_id = m.message_id;
      continue;
    end if;
    v_cust := crm.message_customer(m.customer_id);
    v_reason := null;
    if m.channel <> 'team' then
      if m.content is null then v_reason := 'template_missing';
      elsif not m.test and m.enrollment_id is not null and exists (
              select 1 from crm.flow_enrollments en where en.enrollment_id = m.enrollment_id and en.status = 'GOAL') then
        -- the person reached the flow's goal (e.g. bought) while the message waited in the queue
        v_reason := 'goal_reached';
      elsif not m.test and m.enrollment_id is not null and exists (
              select 1 from crm.flow_enrollments en join crm.flows f2 on f2.flow_id = en.flow_id
               where en.enrollment_id = m.enrollment_id and f2.trigger_fact = 'CHECKOUT_ABANDONED'
                 and exists (select 1 from crm.customer_events e
                              where e.customer_id = m.customer_id and e.fact_type = 'PURCHASE_PAID'
                                and e.occurred_at > en.entered_at - interval '24 hours')) then
        -- abandoned cart of someone who bought (the store often reports the cart minutes AFTER the sale)
        v_reason := 'already_bought';
        update crm.flow_enrollments set status = 'GOAL', exit_reason = 'goal:PURCHASE_PAID', finished_at = now(),
               next_run_at = null, updated_at = now()
         where enrollment_id = m.enrollment_id and status in ('ACTIVE','WAITING');
      elsif m.purpose = 'marketing' and exists (select 1 from crm.channel_optouts o where o.customer_id = m.customer_id
                                                   and o.channel in (m.channel, 'all')) then
        v_reason := 'opt_out';
      elsif (m.channel = 'email' and v_cust ->> 'email' is null)
         or (m.channel in ('sms','rcs','whatsapp') and v_cust ->> 'phone' is null) then
        v_reason := 'no_contact_for_' || m.channel;
      elsif m.purpose = 'marketing' and not m.test and m.template_key is not null and exists (
              select 1 from crm.messages x where x.customer_id = m.customer_id and x.message_id <> m.message_id
                 and x.template_key = m.template_key and x.status in ('SENT','PROCESSING')
                 and coalesce(x.executed_at, x.updated_at) > now() - interval '24 hours') then
        -- the same marketing message twice in a day (e.g. two abandoned carts in a row)
        v_reason := 'repeated_24h';
      elsif m.purpose = 'marketing' and not m.test and
            (select count(*) from crm.messages x where x.customer_id = m.customer_id and x.message_id <> m.message_id
                and x.channel <> 'team' and x.status in ('SENT','DRY_RUN','PROCESSING')
                and coalesce(x.executed_at, x.updated_at) > now() - interval '24 hours')
          + (select count(*) from crm.automation_runs x where x.customer_id = m.customer_id
                and x.status in ('SENT','DRY_RUN','PROCESSING')
                and coalesce(x.executed_at, x.updated_at) > now() - interval '24 hours') >= v_cap then
        v_reason := 'daily_cap';
      elsif m.purpose = 'marketing' and not m.test then
        v_when := crm.next_send_time(now());
        if v_when > now() then
          update crm.messages set scheduled_for = v_when, status = 'QUEUED', updated_at = now() where message_id = m.message_id;
          continue;
        end if;
      end if;
    end if;

    if v_reason is not null then
      update crm.messages set status = 'SKIPPED', skip_reason = v_reason, executed_at = now(), updated_at = now()
       where message_id = m.message_id;
      continue;
    end if;

    -- WhatsApp: which number sends it, and its daily limit. A person stays on the number they
    -- already talk to; a new person goes to the number furthest below its share (whatsapp_share_N). When every number
    -- is full, the message waits in the queue until a 24 h window frees a place.
    v_sender := null;
    if m.channel = 'whatsapp' then
      select array_agg(s order by i) into v_ok from unnest(v_senders) with ordinality u(s, i)
       where s = '1' or nullif(m.content #>> '{meta,name}', '') is null
          or nullif(m.content #>> array['alt', s, 'meta', 'name'], '') is not null;
      v_ok := coalesce(v_ok, array['1']);
      if m.status = 'QUEUED' and m.wa_sender is not null and m.wa_sender = any(v_ok) then
        -- the number was chosen when the message was queued (e.g. a test by a given number)
        v_sender := m.wa_sender;
      else
        select coalesce(x.wa_sender, '1') into v_sender from crm.messages x
         where x.customer_id = m.customer_id and x.channel = 'whatsapp' and x.message_id <> m.message_id
           and x.status in ('SENT','PROCESSING') and coalesce(x.executed_at, x.updated_at) > now() - interval '30 days'
         order by coalesce(x.executed_at, x.updated_at) desc limit 1;
        if not (v_sender = any(v_ok)) then v_sender := null; end if;
      end if;
      if not m.test and (v_wa_limit > 0 or array_length(v_ok, 1) > 1) and not (v_sender is not null and exists (
           select 1 from crm.messages x where x.customer_id = m.customer_id and x.channel = 'whatsapp'
              and coalesce(x.wa_sender, '1') = v_sender and x.message_id <> m.message_id
              and x.status in ('SENT','PROCESSING') and coalesce(x.executed_at, x.updated_at) > now() - interval '24 hours')) then
        if v_used is null then
          select coalesce(jsonb_object_agg(s, (select count(distinct x.customer_id) from crm.messages x
                                                where x.channel = 'whatsapp' and coalesce(x.wa_sender, '1') = s
                                                  and x.status in ('SENT','PROCESSING')
                                                  and coalesce(x.executed_at, x.updated_at) > now() - interval '24 hours')), '{}')
            into v_used from unnest(v_senders) s;
        end if;
        -- the number they talk to, if it has room; otherwise the one with the most room
        if v_sender is not null and v_wa_limit > 0 and (v_used ->> v_sender)::int >= v_wa_limit then
          v_sender := null;
        end if;
        if v_sender is null then
          -- the share of each number (whatsapp_share_N, e.g. 40 and 60): the one furthest below its share
          select s into v_best from unnest(v_ok) with ordinality u(s, i)
           where v_wa_limit = 0 or (v_used ->> s)::int < v_wa_limit
           order by (v_used ->> s)::numeric / greatest(coalesce(crm.setting_num('whatsapp_share_' || s), 1), 0.0001), i
           limit 1;
          v_sender := v_best;
        end if;
        if v_sender is null then
          if v_wa_free is null then
            select min(t) + interval '24 hours' + interval '1 minute' into v_wa_free
              from (select min(coalesce(x.executed_at, x.updated_at)) as t from crm.messages x
                     where x.channel = 'whatsapp' and x.status in ('SENT','PROCESSING')
                       and coalesce(x.wa_sender, '1') = any(v_ok)
                       and coalesce(x.executed_at, x.updated_at) > now() - interval '24 hours'
                     group by coalesce(x.wa_sender, '1'), x.customer_id) w;
            v_wa_free := greatest(coalesce(v_wa_free, now() + interval '1 hour'), now() + interval '5 minutes');
          end if;
          update crm.messages set scheduled_for = v_wa_free, updated_at = now() where message_id = m.message_id;
          continue;
        end if;
        v_used := jsonb_set(v_used, array[v_sender], to_jsonb((v_used ->> v_sender)::int + 1));
      end if;
      v_sender := coalesce(v_sender, '1');
    end if;
    update crm.messages set status = 'PROCESSING', attempts = attempts + 1, updated_at = now(), wa_sender = v_sender
     where message_id = m.message_id;
    return query select m.message_id, m.channel, coalesce(m.purpose, 'transactional'), m.template_key, m.content,
                        m.team_text, v_cust, m.fkey, m.test, v_sender;
  end loop;
end;
$$;
