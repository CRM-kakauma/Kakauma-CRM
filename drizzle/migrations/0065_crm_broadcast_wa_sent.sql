-- =====================================================================
-- KAKAUMA CRM — Disparo a cada N mensagens de WhatsApp enviadas
--
--   A third kind of schedule for a disparo, started by a count instead of
--   the clock:
--     schedule: { mode: 'wa_sent', every: 10, segments: ['teste2', 'teste3', …] }
--   Every N WhatsApp messages really sent by the flows, ONE segment of the
--   list enters the disparo; the next time it is the next segment's turn, and
--   after the last one it starts over.
--   What counts: crm.messages, channel whatsapp, status SENT. Tests, dry runs
--   and the messages of these disparos themselves do not count (otherwise a
--   segment with N people would start the next run by itself, forever).
--   The count is read by the cron (every 5 minutes). When many messages went
--   out between two readings, each segment is fired at most once per reading
--   and the remaining full groups of N are dropped, not accumulated.
--   While the disparo is paused or a draft, nothing is counted.
--   audience also accepts 'every_time': the customer receives on every run.
--   Opt-out, sending hours, daily cap and the 24 h repeat rule still apply.
-- =====================================================================

alter table crm.flows add column if not exists wa_sent_mark timestamptz;       -- messages up to here were counted
alter table crm.flows add column if not exists wa_sent_turn int not null default 0;  -- runs so far (whose turn it is)
alter table crm.broadcast_runs add column if not exists segment_key text;

create index if not exists messages_wa_sent_idx on crm.messages (executed_at)
  where channel = 'whatsapp' and status = 'SENT';

-- WhatsApp messages counted for a disparo since its mark, oldest first.
create or replace function crm.wa_sent_since(p_mark timestamptz) returns table (sent_at timestamptz, n bigint)
language sql stable as $$
  select m.executed_at, row_number() over (order by m.executed_at, m.message_id)
    from crm.messages m
    left join crm.flows f on f.flow_id = m.flow_id
    left join crm.flow_enrollments en on en.enrollment_id = m.enrollment_id
   where m.channel = 'whatsapp' and m.status = 'SENT' and m.executed_at > p_mark
     and not coalesce(en.is_test, false)
     and coalesce(f.broadcast #>> '{schedule,mode}', '') <> 'wa_sent'
$$;

create or replace function public.crm_set_broadcast(p_key text, p_segment text, p_schedule jsonb, p_audience text,
                                                    p_actor text default null)
returns jsonb
language plpgsql security definer set search_path = crm, public, extensions as $$
declare
  f crm.flows;
  v_next timestamptz;
  v_seg text := p_segment;
  v_new jsonb;
begin
  perform crm.set_actor(p_actor);
  select * into f from crm.flows where key = p_key for update;
  if not found then raise exception 'Disparo não encontrado'; end if;
  if f.trigger_fact <> 'BROADCAST' then raise exception 'Este fluxo é uma jornada, não um disparo'; end if;
  if p_schedule ->> 'mode' = 'wa_sent' then
    if jsonb_typeof(p_schedule -> 'segments') is distinct from 'array' or jsonb_array_length(p_schedule -> 'segments') = 0 then
      raise exception 'Escolha ao menos um segmento para o rodízio';
    end if;
    if exists (select 1 from jsonb_array_elements_text(p_schedule -> 'segments') k
                where not exists (select 1 from crm.segments s where s.key = k)) then
      raise exception 'Um segmento do rodízio não existe mais';
    end if;
    if coalesce(p_schedule ->> 'every', '') !~ '^[0-9]{1,5}$' or (p_schedule ->> 'every')::int < 1 then
      raise exception 'Informe a cada quantas mensagens dispara (1 ou mais)';
    end if;
    v_seg := p_schedule -> 'segments' ->> 0;
  end if;
  if not exists (select 1 from crm.segments where key = v_seg) then
    raise exception 'Escolha o segmento que vai receber';
  end if;
  if p_audience is null or p_audience not in ('once_ever','once_per_journey','every_time') then
    raise exception 'Regra de envio inválida';
  end if;
  if p_schedule ->> 'mode' = 'once' then
    if nullif(p_schedule ->> 'at', '') is null then raise exception 'Escolha a data e a hora do disparo'; end if;
    perform (p_schedule ->> 'at')::timestamp;
  elsif p_schedule ->> 'mode' = 'daily' then
    perform coalesce(nullif(p_schedule ->> 'time', ''), '10:00')::time;
  elsif p_schedule ->> 'mode' is distinct from 'wa_sent' then
    raise exception 'Escolha quando o disparo acontece';
  end if;
  v_next := crm.broadcast_next_run(p_schedule, now());
  v_new := jsonb_build_object('segment', v_seg, 'schedule', p_schedule, 'audience', p_audience);
  update crm.flows set
    broadcast = v_new, next_run_at = v_next, updated_at = now(),
    -- the count starts now, and goes on when only other settings were changed
    wa_sent_mark = case when p_schedule ->> 'mode' = 'wa_sent' then
                     case when f.broadcast #>> '{schedule,mode}' = 'wa_sent' then coalesce(f.wa_sent_mark, now()) else now() end
                   end
   where flow_id = f.flow_id;
  insert into crm.audit_logs (entity, entity_id, field, old_value, new_value, actor)
  values ('flows', p_key, 'broadcast', f.broadcast::text, v_new::text, crm.current_actor());
  return jsonb_build_object('next_run_at', v_next);
end;
$$;

-- One run of a disparo: everyone in the segment (the one whose turn it is) enters, except who already received it.
create or replace function crm.run_broadcast(p_flow uuid, p_manual boolean default false) returns jsonb
language plpgsql as $$
declare
  f crm.flows;
  v_trigger text;
  v_run uuid;
  v_aud text;
  v_seg text;
  m record;
  v_key text;
  v_en uuid;
  n_aud int := 0; n_in int := 0; n_already int := 0; n_busy int := 0;
begin
  select * into f from crm.flows where flow_id = p_flow;
  v_aud := coalesce(f.broadcast ->> 'audience', 'once_ever');
  v_seg := f.broadcast ->> 'segment';
  if f.broadcast #>> '{schedule,mode}' = 'wa_sent' then
    v_seg := f.broadcast #> '{schedule,segments}'
               ->> (f.wa_sent_turn % jsonb_array_length(f.broadcast #> '{schedule,segments}'));
    update crm.flows set wa_sent_turn = wa_sent_turn + 1 where flow_id = f.flow_id;
  end if;
  v_trigger := (select n ->> 'id' from crm.flow_versions v, jsonb_array_elements(v.graph -> 'nodes') n
                 where v.flow_id = f.flow_id and v.version = f.version and n ->> 'type' = 'trigger' limit 1);
  insert into crm.broadcast_runs (flow_id, scheduled_for, status, manual, segment_key)
  values (f.flow_id, coalesce(f.next_run_at, now()), 'DONE', p_manual, v_seg) returning run_id into v_run;

  for m in select sm.customer_id from crm.segment_members sm join crm.segments s using (segment_id)
            join crm.customers c on c.customer_id = sm.customer_id
           where s.key = v_seg and c.anonymized_at is null loop
    n_aud := n_aud + 1;
    v_key := case v_aud when 'once_per_journey' then crm.current_journey(m.customer_id)
                        when 'every_time' then v_run::text else 'ever' end;
    if exists (select 1 from crm.broadcast_deliveries d
                where d.flow_id = f.flow_id and d.customer_id = m.customer_id and d.dedupe_key = v_key) then
      n_already := n_already + 1;
      continue;
    end if;
    if exists (select 1 from crm.flow_enrollments en where en.flow_id = f.flow_id and en.customer_id = m.customer_id
                and en.status in ('ACTIVE','WAITING')) then
      n_busy := n_busy + 1;
      continue;
    end if;
    insert into crm.flow_enrollments (flow_id, version, customer_id, current_node, next_run_at)
    values (f.flow_id, f.version, m.customer_id, v_trigger, now())
    returning enrollment_id into v_en;
    insert into crm.broadcast_deliveries (flow_id, customer_id, dedupe_key, run_id, enrollment_id)
    values (f.flow_id, m.customer_id, v_key, v_run, v_en);
    n_in := n_in + 1;
  end loop;

  update crm.broadcast_runs set audience = n_aud, enrolled = n_in, already_received = n_already,
         still_in_flow = n_busy, status = case when n_aud = 0 then 'EMPTY' else 'DONE' end
   where run_id = v_run;
  update crm.flows set last_run_at = now(), updated_at = now() where flow_id = f.flow_id;
  return jsonb_build_object('flow', f.key, 'segment', v_seg, 'audience', n_aud, 'enrolled', n_in,
                            'already_received', n_already, 'still_in_flow', n_busy);
end;
$$;

-- Disparos by count: fires the ones that reached N messages.
create or replace function crm.run_wa_sent_broadcasts() returns jsonb
language plpgsql as $$
declare
  f crm.flows;
  v_every int;
  v_blocks int;
  v_mark timestamptz;
  out jsonb := '[]';
begin
  -- not running: nothing accumulates to be fired at once when it is resumed
  update crm.flows set wa_sent_mark = now()
   where broadcast #>> '{schedule,mode}' = 'wa_sent' and (status <> 'ACTIVE' or version <= 0) and status <> 'ARCHIVED';
  for f in select * from crm.flows
            where trigger_fact = 'BROADCAST' and status = 'ACTIVE' and version > 0
              and broadcast #>> '{schedule,mode}' = 'wa_sent' and wa_sent_mark is not null
            order by key
            for update skip locked loop
    v_every := (f.broadcast #>> '{schedule,every}')::int;
    select count(*) / v_every into v_blocks from crm.wa_sent_since(f.wa_sent_mark);
    continue when v_blocks = 0;
    -- the messages after the last full group stay for the next count
    select sent_at into v_mark from crm.wa_sent_since(f.wa_sent_mark) where n = v_blocks::bigint * v_every;
    update crm.flows set wa_sent_mark = v_mark where flow_id = f.flow_id;
    for i in 1 .. least(v_blocks, jsonb_array_length(f.broadcast #> '{schedule,segments}')) loop
      out := out || crm.run_broadcast(f.flow_id);
    end loop;
  end loop;
  return out;
end;
$$;

-- The cron (every 5 minutes): runs the disparos that are due.
create or replace function public.crm_run_due_broadcasts() returns jsonb
language plpgsql security definer set search_path = crm, public, extensions as $$
declare
  f crm.flows;
  out jsonb := '[]';
begin
  for f in select * from crm.flows
            where trigger_fact = 'BROADCAST' and status = 'ACTIVE' and version > 0
              and broadcast is not null and next_run_at is not null and next_run_at <= now()
            order by next_run_at
            for update skip locked loop
    if f.next_run_at < now() - interval '3 hours' then
      -- too late to send (paused, platform down): not fired now, next one scheduled
      insert into crm.broadcast_runs (flow_id, scheduled_for, status) values (f.flow_id, f.next_run_at, 'MISSED');
      out := out || jsonb_build_object('flow', f.key, 'missed', f.next_run_at);
    else
      out := out || crm.run_broadcast(f.flow_id);
    end if;
    update crm.flows set next_run_at = crm.broadcast_next_run(broadcast -> 'schedule', now()) where flow_id = f.flow_id;
  end loop;
  return out || crm.run_wa_sent_broadcasts();
end;
$$;

-- the history says which segment each run was for
create or replace function public.crm_broadcast_runs(p_key text) returns jsonb
language sql stable security definer set search_path = crm, public, extensions as $$
  select coalesce(jsonb_agg(to_jsonb(r) - 'flow_id' order by r.ran_at desc), '[]')
    from (select r.*, (select s.name from crm.segments s where s.key = r.segment_key) as segment_name
            from crm.broadcast_runs r join crm.flows f using (flow_id)
           where f.key = p_key order by r.ran_at desc limit 50) r
$$;

revoke all on function crm.wa_sent_since(timestamptz) from public, anon, authenticated;
revoke all on function crm.run_wa_sent_broadcasts() from public, anon, authenticated;
