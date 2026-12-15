-- AI chat access per Client (ADR 0009). Standing access is 'on' or 'off'; a timed change applies
-- the other one until ai_chat_timed_expires_at, then standing access returns.
alter table clients
  add column ai_chat_standing varchar(8) not null default 'on'
    check (ai_chat_standing in ('on', 'off')),
  add column ai_chat_timed varchar(8)
    check (ai_chat_timed is null or ai_chat_timed in ('on', 'off')),
  add column ai_chat_timed_expires_at varchar(64);

-- Chat messages the Service recorded before PrismCode sent them to a model. record_id is the
-- Service's id for the record, so a retried upload doesn't store it twice. sent_at comes from the
-- PC's clock and is only shown; received_at is the server's clock and drives order and retention,
-- so a PC clock set back can't hide or expire messages.
create table chat_messages (
  id varchar(255) primary key,
  client_id varchar(255) not null references clients (id) on delete cascade,
  record_id varchar(64) not null,
  windows_user varchar(255) not null,
  kind varchar(16) not null check (kind in ('message', 'steer', 'answer')),
  provider varchar(100) not null,
  model varchar(255),
  thread_id varchar(255) not null,
  thread_title text,
  project_name text,
  text text not null,
  sent_at varchar(64) not null,
  received_at varchar(64) not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index chat_messages_record_idx on chat_messages (client_id, record_id);
create index chat_messages_client_received_at_idx on chat_messages (client_id, received_at desc);
