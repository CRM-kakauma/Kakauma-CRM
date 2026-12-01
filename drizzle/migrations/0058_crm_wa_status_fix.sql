-- =====================================================================
-- WhatsApp (atendimento): messages stuck with the clock ("enviando").
--   * a status that arrives before its message (Evolution sends "sent" at the
--     same moment as the message itself) is kept and applied when the message
--     arrives — before, it was lost
--   * fetching a conversation again from Evolution also brings the status
--     (it only moves forward)
--   * the answer says how many statuses found their message (for the logs)
-- =====================================================================

create table if not exists crm.wa_status_backlog (
  instance text not null,
  wa_id text not null,
  status text not null,
  created_at timestamptz not null default now(),
  primary key (instance, wa_id)
);
alter table crm.wa_status_backlog enable row level security;
revoke all on crm.wa_status_backlog from public, anon, authenticated;

create or replace function public.crm_wa_ingest(p_instance text, p_messages jsonb default '[]',
                                                p_statuses jsonb default '[]', p_state text default null,
                                                p_history boolean default false)
returns jsonb
language plpgsql security definer set search_path = crm, public, extensions as $$
declare
  m jsonb;
  s jsonb;
  v_chat uuid;
  v_at timestamptz;
  v_inserted boolean;
  v_rank jsonb := '{"pending":0,"sent":1,"delivered":2,"read":3,"failed":4}';
  v_status text;
  v_new text;
  n_matched int := 0;
  n_waiting int := 0;
begin
  if p_instance is null or p_instance = '' then raise exception 'instance required'; end if;
  insert into crm.wa_instances (name, label) values (p_instance, p_instance) on conflict (name) do nothing;
  if p_state is not null then
    update crm.wa_instances set state = p_state, updated_at = now() where name = p_instance;
  end if;

  for m in select * from jsonb_array_elements(coalesce(p_messages, '[]')) loop
    continue when nullif(m ->> 'wa_id', '') is null or nullif(m ->> 'remote_jid', '') is null;
    v_at := coalesce((m ->> 'at')::timestamptz, now());
    insert into crm.wa_chats as c (instance, remote_jid, phone, name, customer_id)
    values (p_instance, m ->> 'remote_jid', nullif(m ->> 'phone', ''),
            case when not coalesce((m ->> 'from_me')::boolean, false) then nullif(m ->> 'push_name', '') end,
            crm.wa_customer_for(nullif(m ->> 'phone', '')))
    on conflict (instance, remote_jid) do update set
      phone = coalesce(c.phone, excluded.phone),
      name = coalesce(excluded.name, c.name),
      customer_id = coalesce(c.customer_id, excluded.customer_id),
      updated_at = now()
    returning chat_id into v_chat;

    insert into crm.wa_messages (chat_id, instance, wa_id, from_me, type, body, media, status, sent_by, at)
    values (v_chat, p_instance, m ->> 'wa_id', coalesce((m ->> 'from_me')::boolean, false),
            coalesce(nullif(m ->> 'type', ''), 'text'), m ->> 'body', nullif(m -> 'media', 'null'::jsonb),
            nullif(m ->> 'status', ''), nullif(m ->> 'sent_by', ''), v_at)
    on conflict (instance, wa_id) do update set
      sent_by = coalesce(crm.wa_messages.sent_by, excluded.sent_by),
      body = coalesce(crm.wa_messages.body, excluded.body),
      media = coalesce(crm.wa_messages.media, excluded.media),
      -- history brings the status Evolution has now: it only moves forward
      status = case when coalesce((v_rank ->> excluded.status)::int, -1) > coalesce((v_rank ->> crm.wa_messages.status)::int, -1)
                    then excluded.status else crm.wa_messages.status end
    returning (xmax = 0), status into v_inserted, v_status;
    -- a status that arrived before its message (Evolution sends both at once): applied now
    select b.status into v_new from crm.wa_status_backlog b where b.instance = p_instance and b.wa_id = m ->> 'wa_id';
    if v_new is not null then
      delete from crm.wa_status_backlog b where b.instance = p_instance and b.wa_id = m ->> 'wa_id';
      if coalesce((v_rank ->> v_new)::int, -1) > coalesce((v_rank ->> v_status)::int, -1) then
        update crm.wa_messages set status = v_new where instance = p_instance and wa_id = m ->> 'wa_id';
        v_status := v_new;
      end if;
    end if;
    if not v_inserted then
      -- the same message again (webhook retry, history): only its status may have moved
      update crm.wa_chats c set last_status = v_status
       where c.chat_id = v_chat and c.last_from_me and c.last_message_at = v_at
         and c.last_status is distinct from v_status;
      continue;
    end if;

    update crm.wa_chats c set
      last_message_at = greatest(coalesce(c.last_message_at, v_at), v_at),
      last_preview = case when v_at >= coalesce(c.last_message_at, '-infinity') then
                       left(coalesce(nullif(m ->> 'body', ''), case m ->> 'type'
                         when 'image' then '📷 Foto' when 'video' then '🎥 Vídeo' when 'audio' then '🎤 Áudio'
                         when 'document' then '📄 Documento' when 'sticker' then 'Figurinha'
                         when 'location' then '📍 Localização' when 'contact' then '👤 Contato'
                         else 'Mensagem' end), 160) else c.last_preview end,
      last_from_me = case when v_at >= coalesce(c.last_message_at, '-infinity')
                          then coalesce((m ->> 'from_me')::boolean, false) else c.last_from_me end,
      last_status = case when v_at >= coalesce(c.last_message_at, '-infinity')
                         then v_status else c.last_status end,
      -- a new message from the customer is unread; an answer (CRM or phone) reads the chat
      unread = case when p_history then c.unread
                    when coalesce((m ->> 'from_me')::boolean, false) then 0
                    else c.unread + 1 end,
      archived = case when not coalesce((m ->> 'from_me')::boolean, false) and not p_history then false else c.archived end,
      updated_at = now()
     where c.chat_id = v_chat;
  end loop;

  for s in select * from jsonb_array_elements(coalesce(p_statuses, '[]')) loop
    continue when nullif(s ->> 'wa_id', '') is null;
    if not exists (select 1 from crm.wa_messages w where w.instance = p_instance and w.wa_id = s ->> 'wa_id') then
      -- its message has not arrived yet: kept until it does (the higher status wins)
      insert into crm.wa_status_backlog as b (instance, wa_id, status) values (p_instance, s ->> 'wa_id', s ->> 'status')
      on conflict (instance, wa_id) do update set
        status = case when coalesce((v_rank ->> excluded.status)::int, -1) > coalesce((v_rank ->> b.status)::int, -1)
                      then excluded.status else b.status end;
      n_waiting := n_waiting + 1;
      continue;
    end if;
    n_matched := n_matched + 1;
    -- statuses only move forward (a late "delivered" never hides "read")
    update crm.wa_messages w set status = s ->> 'status'
     where w.instance = p_instance and w.wa_id = s ->> 'wa_id'
       and coalesce((v_rank ->> (s ->> 'status'))::int, -1) > coalesce((v_rank ->> w.status)::int, -1);
    update crm.wa_chats c set last_status = w.status
      from crm.wa_messages w
     where w.instance = p_instance and w.wa_id = s ->> 'wa_id' and c.chat_id = w.chat_id
       and c.last_from_me and c.last_message_at = w.at;
  end loop;
  return jsonb_build_object('ok', true, 'statuses_matched', n_matched, 'statuses_waiting', n_waiting);
end;
$$;

-- statuses waiting for a message that never came are dropped after 3 days
create or replace function crm.wa_status_backlog_prune() returns trigger
language plpgsql as $$
begin
  if random() < 0.01 then
    delete from crm.wa_status_backlog where created_at < now() - interval '3 days';
  end if;
  return null;
end;
$$;
drop trigger if exists wa_status_backlog_prune on crm.wa_status_backlog;
create trigger wa_status_backlog_prune after insert on crm.wa_status_backlog
  for each statement execute function crm.wa_status_backlog_prune();

revoke all on function public.crm_wa_ingest(text, jsonb, jsonb, text, boolean) from public, anon, authenticated;
grant execute on function public.crm_wa_ingest(text, jsonb, jsonb, text, boolean) to service_role;
