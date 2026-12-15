drop index if exists chat_messages_client_received_at_idx;
drop index if exists chat_messages_record_idx;
drop table if exists chat_messages;
alter table clients
  drop column ai_chat_timed_expires_at,
  drop column ai_chat_timed,
  drop column ai_chat_standing;
