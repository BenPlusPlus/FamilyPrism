import { createSqliteDatabase, type SqliteDatabase } from 'remix/data-table/sqlite'

import { createPrismAuth, replacePrismAuth } from '../app/data/auth.ts'
import { replaceDatabase } from '../app/data/database.ts'

const TEST_TABLES = [
  `create table console_accounts (
    user_id text primary key,
    role text not null check (role in ('admin', 'parent')),
    created_at text not null default (datetime('now')),
    updated_at text not null default (datetime('now'))
  )`,
  `create table console_invitations (
    id text primary key,
    token_hash text not null unique,
    email text not null unique,
    name text not null,
    role text not null check (role in ('admin', 'parent')),
    invited_by_user_id text,
    expires_at text not null,
    created_at text not null default (datetime('now')),
    updated_at text not null default (datetime('now'))
  )`,
  `create table clients (
    id text primary key,
    name text not null unique,
    last_user text,
    last_screenshot_at text,
    last_seen_version text,
    history_collection integer not null default 1,
    ai_chat_standing text not null default 'on' check (ai_chat_standing in ('on', 'off')),
    ai_chat_timed text check (ai_chat_timed is null or ai_chat_timed in ('on', 'off')),
    ai_chat_timed_expires_at text,
    created_at text not null default (datetime('now')),
    updated_at text not null default (datetime('now'))
  )`,
  `create table client_credentials (
    client_id text primary key,
    credential_hash text not null,
    credential_salt text not null,
    last_used_at text,
    created_at text not null default (datetime('now')),
    updated_at text not null default (datetime('now'))
  )`,
  `create table client_groups (
    id text primary key,
    name text not null unique,
    description text,
    created_at text not null default (datetime('now')),
    updated_at text not null default (datetime('now'))
  )`,
  `create table client_group_memberships (
    client_id text not null,
    group_id text not null,
    created_at text not null default (datetime('now')),
    updated_at text not null default (datetime('now')),
    primary key (group_id, client_id)
  )`,
  `create table dns_profiles (
    id text primary key,
    name text not null unique,
    primary_ip text not null,
    secondary_ip text,
    created_at text not null default (datetime('now')),
    updated_at text not null default (datetime('now'))
  )`,
  `create table client_dns_states (
    client_id text primary key,
    command_id text not null,
    directive_kind text not null,
    profile_name text,
    primary_ip text,
    secondary_ip text,
    status text not null,
    error text,
    issued_at text not null,
    completed_at text,
    expires_at text,
    restore_command_id text,
    standing_kind text,
    standing_profile_name text,
    standing_primary_ip text,
    standing_secondary_ip text,
    standing_status text,
    standing_issued_at text,
    standing_completed_at text,
    created_at text not null default (datetime('now')),
    updated_at text not null default (datetime('now'))
  )`,
  `create table pending_dns_directives (
    client_id text primary key,
    command_id text not null,
    directive_kind text not null,
    profile_name text,
    primary_ip text,
    secondary_ip text,
    expires_at text,
    restore_command_id text,
    standing_kind text,
    standing_profile_name text,
    standing_primary_ip text,
    standing_secondary_ip text,
    standing_status text,
    standing_issued_at text,
    standing_completed_at text,
    created_at text not null default (datetime('now')),
    updated_at text not null default (datetime('now'))
  )`,
  `create table messages (
    id text primary key,
    sender_user_id text,
    target_type text not null,
    target_id text not null,
    content text not null,
    delivered_live_count integer not null default 0,
    created_at text not null default (datetime('now')),
    updated_at text not null default (datetime('now'))
  )`,
  `create table message_deliveries (
    id text primary key,
    message_id text not null,
    client_id text not null,
    status text not null,
    delivered_at text,
    created_at text not null default (datetime('now')),
    updated_at text not null default (datetime('now'))
  )`,
  `create table household_settings (
    id text primary key,
    visit_retention_days integer not null,
    time_zone text not null default 'UTC',
    created_at text not null default (datetime('now')),
    updated_at text not null default (datetime('now'))
  )`,
  `insert into household_settings (id, visit_retention_days) values ('household', 30)`,
  `create table visits (
    id text primary key,
    client_id text not null references clients (id) on delete cascade,
    windows_user text not null,
    browser text not null,
    browser_profile text not null,
    url text not null,
    url_hash text not null,
    title text not null,
    visited_at text not null,
    created_at text not null default (datetime('now')),
    updated_at text not null default (datetime('now'))
  )`,
  `create unique index visits_duplicate_idx
    on visits (client_id, windows_user, browser, browser_profile, visited_at, url_hash)`,
  `create table chat_messages (
    id text primary key,
    client_id text not null references clients (id) on delete cascade,
    record_id text not null,
    windows_user text not null,
    kind text not null check (kind in ('message', 'steer', 'answer')),
    provider text not null,
    model text,
    thread_id text not null,
    thread_title text,
    project_name text,
    text text not null,
    sent_at text not null,
    received_at text not null,
    created_at text not null default (datetime('now')),
    updated_at text not null default (datetime('now'))
  )`,
  `create unique index chat_messages_record_idx on chat_messages (client_id, record_id)`,
  `create table router_bridges (
    id text primary key,
    name text not null,
    credential_hash text not null,
    credential_salt text not null,
    last_used_at text,
    last_seen_version text,
    router_model text,
    last_report_at text,
    last_reconciled_at text,
    last_error_code text,
    last_error text,
    router_entries text,
    device_errors text,
    created_at text not null default (datetime('now')),
    updated_at text not null default (datetime('now'))
  )`,
  `create table network_devices (
    id text primary key,
    name text not null unique,
    standing_access text not null check (standing_access in ('blocked', 'allowed')),
    timed_access text check (timed_access is null or timed_access in ('blocked', 'allowed')),
    timed_expires_at text,
    access_changed_at text not null,
    created_at text not null default (datetime('now')),
    updated_at text not null default (datetime('now'))
  )`,
  `create table network_device_macs (
    mac text primary key,
    device_id text not null references network_devices (id) on delete cascade,
    created_at text not null default (datetime('now')),
    updated_at text not null default (datetime('now'))
  )`,
]

let current: SqliteDatabase | undefined

export async function closeTestPersistence() {
  await current?.close()
  current = undefined
}

export async function installTestPersistence() {
  await closeTestPersistence()

  current = createSqliteDatabase(
    {
      filename: ':memory:',
      foreignKeys: true,
    },
    {
      now: () => new Date(),
    },
  )

  for (let statement of TEST_TABLES) {
    await current.exec(statement)
  }

  replaceDatabase(current)
  replacePrismAuth(createPrismAuth())

  return current
}
