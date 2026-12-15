import { column as c, table } from 'remix/data-table'

export const CONSOLE_ROLES = ['admin', 'parent'] as const

export const consoleAccounts = table({
  name: 'console_accounts',
  columns: {
    user_id: c.varchar(255).notNull().references('user', 'id').onDelete('cascade'),
    role: c.enum(CONSOLE_ROLES).notNull(),
  },
  primaryKey: 'user_id',
  timestamps: {
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  },
})

export const consoleInvitations = table({
  name: 'console_invitations',
  columns: {
    id: c.varchar(255).notNull().primaryKey(),
    token_hash: c.varchar(64).notNull().unique(),
    email: c.varchar(255).notNull().unique(),
    name: c.varchar(100).notNull(),
    role: c.enum(CONSOLE_ROLES).notNull(),
    invited_by_user_id: c
      .varchar(255)
      .nullable()
      .references('console_accounts', 'user_id')
      .onDelete('set null'),
    expires_at: c.varchar(64).notNull(),
  },
  timestamps: {
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  },
})

export const AI_CHAT_ACCESS = ['on', 'off'] as const

export const clients = table({
  name: 'clients',
  columns: {
    id: c.varchar(255).notNull().primaryKey(),
    ai_chat_standing: c.enum(AI_CHAT_ACCESS).notNull().default('on'),
    ai_chat_timed: c.enum(AI_CHAT_ACCESS).nullable(),
    ai_chat_timed_expires_at: c.varchar(64).nullable(),
    history_collection: c.boolean().notNull().default(true),
    last_screenshot_at: c.varchar(64).nullable(),
    last_seen_version: c.varchar(64).nullable(),
    last_user: c.varchar(255).nullable(),
    name: c.varchar(255).notNull().unique(),
  },
  timestamps: {
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  },
})

export const clientCredentials = table({
  name: 'client_credentials',
  columns: {
    client_id: c.varchar(255).notNull().references('clients', 'id').onDelete('cascade'),
    credential_hash: c.text().notNull(),
    credential_salt: c.varchar(255).notNull(),
    last_used_at: c.varchar(64).nullable(),
  },
  primaryKey: 'client_id',
  timestamps: {
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  },
})

export const clientGroups = table({
  name: 'client_groups',
  columns: {
    id: c.varchar(255).notNull().primaryKey(),
    name: c.varchar(255).notNull().unique(),
    description: c.text().nullable(),
  },
  timestamps: {
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  },
})

export const dnsProfiles = table({
  name: 'dns_profiles',
  columns: {
    id: c.varchar(255).notNull().primaryKey(),
    name: c.varchar(100).notNull().unique(),
    primary_ip: c.varchar(45).notNull(),
    secondary_ip: c.varchar(45).nullable(),
  },
  timestamps: {
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  },
})

export const clientDnsStates = table({
  name: 'client_dns_states',
  columns: {
    client_id: c.varchar(255).notNull().references('clients', 'id').onDelete('cascade'),
    command_id: c.varchar(255).notNull(),
    directive_kind: c.enum(['profile', 'reset', 'block']).notNull(),
    profile_name: c.varchar(100).nullable(),
    primary_ip: c.varchar(45).nullable(),
    secondary_ip: c.varchar(45).nullable(),
    status: c.enum(['pending', 'delivered', 'applied', 'failed']).notNull(),
    error: c.text().nullable(),
    issued_at: c.varchar(64).notNull(),
    completed_at: c.varchar(64).nullable(),
    expires_at: c.varchar(64).nullable(),
    restore_command_id: c.varchar(255).nullable(),
    standing_kind: c.enum(['profile', 'reset', 'block']).nullable(),
    standing_profile_name: c.varchar(100).nullable(),
    standing_primary_ip: c.varchar(45).nullable(),
    standing_secondary_ip: c.varchar(45).nullable(),
    standing_status: c.varchar(16).nullable(),
    standing_issued_at: c.varchar(64).nullable(),
    standing_completed_at: c.varchar(64).nullable(),
  },
  primaryKey: 'client_id',
  timestamps: {
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  },
})

export const pendingDnsDirectives = table({
  name: 'pending_dns_directives',
  columns: {
    client_id: c.varchar(255).notNull().references('clients', 'id').onDelete('cascade'),
    command_id: c.varchar(255).notNull(),
    directive_kind: c.enum(['profile', 'reset', 'block']).notNull(),
    profile_name: c.varchar(100).nullable(),
    primary_ip: c.varchar(45).nullable(),
    secondary_ip: c.varchar(45).nullable(),
    expires_at: c.varchar(64).nullable(),
    restore_command_id: c.varchar(255).nullable(),
    standing_kind: c.enum(['profile', 'reset', 'block']).nullable(),
    standing_profile_name: c.varchar(100).nullable(),
    standing_primary_ip: c.varchar(45).nullable(),
    standing_secondary_ip: c.varchar(45).nullable(),
    standing_status: c.varchar(16).nullable(),
    standing_issued_at: c.varchar(64).nullable(),
    standing_completed_at: c.varchar(64).nullable(),
  },
  primaryKey: 'client_id',
  timestamps: {
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  },
})

export const clientGroupMemberships = table({
  name: 'client_group_memberships',
  columns: {
    client_id: c.varchar(255).notNull().references('clients', 'id').onDelete('cascade'),
    group_id: c.varchar(255).notNull().references('client_groups', 'id').onDelete('cascade'),
  },
  primaryKey: ['group_id', 'client_id'],
  timestamps: {
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  },
})

export const messages = table({
  name: 'messages',
  columns: {
    id: c.varchar(255).notNull().primaryKey(),
    sender_user_id: c.varchar(255).nullable().references('console_accounts', 'user_id').onDelete('set null'),
    target_type: c.enum(['client', 'group']).notNull(),
    target_id: c.varchar(255).notNull(),
    content: c.text().notNull(),
    delivered_live_count: c.integer().notNull().default(0),
  },
  timestamps: {
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  },
})

export const messageDeliveries = table({
  name: 'message_deliveries',
  columns: {
    id: c.varchar(255).notNull().primaryKey(),
    message_id: c.varchar(255).notNull().references('messages', 'id').onDelete('cascade'),
    client_id: c.varchar(255).notNull().references('clients', 'id').onDelete('cascade'),
    status: c.enum(['delivered', 'offline']).notNull(),
    delivered_at: c.varchar(64).nullable(),
  },
  timestamps: {
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  },
})

export const householdSettings = table({
  name: 'household_settings',
  columns: {
    id: c.varchar(255).notNull().primaryKey(),
    visit_retention_days: c.integer().notNull(),
    time_zone: c.varchar(64).notNull(),
  },
  timestamps: {
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  },
})

export const visits = table({
  name: 'visits',
  columns: {
    id: c.varchar(255).notNull().primaryKey(),
    client_id: c.varchar(255).notNull().references('clients', 'id').onDelete('cascade'),
    windows_user: c.varchar(255).notNull(),
    browser: c.enum(['Chrome', 'Edge', 'Firefox']).notNull(),
    browser_profile: c.varchar(255).notNull(),
    url: c.text().notNull(),
    url_hash: c.varchar(64).notNull(),
    title: c.text().notNull(),
    visited_at: c.varchar(64).notNull(),
  },
  timestamps: {
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  },
})

export const CHAT_MESSAGE_KINDS = ['message', 'steer', 'answer'] as const

export const chatMessages = table({
  name: 'chat_messages',
  columns: {
    id: c.varchar(255).notNull().primaryKey(),
    client_id: c.varchar(255).notNull().references('clients', 'id').onDelete('cascade'),
    record_id: c.varchar(64).notNull(),
    windows_user: c.varchar(255).notNull(),
    kind: c.enum(CHAT_MESSAGE_KINDS).notNull(),
    provider: c.varchar(100).notNull(),
    model: c.varchar(255).nullable(),
    thread_id: c.varchar(255).notNull(),
    thread_title: c.text().nullable(),
    project_name: c.text().nullable(),
    text: c.text().notNull(),
    sent_at: c.varchar(64).notNull(),
    received_at: c.varchar(64).notNull(),
  },
  timestamps: {
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  },
})

export const DEVICE_ACCESS = ['blocked', 'allowed'] as const

/** The optional Router bridge (ADR 0007). At most one row. */
export const routerBridges = table({
  name: 'router_bridges',
  columns: {
    id: c.varchar(255).notNull().primaryKey(),
    name: c.varchar(100).notNull(),
    credential_hash: c.text().notNull(),
    credential_salt: c.varchar(255).notNull(),
    last_used_at: c.varchar(64).nullable(),
    last_seen_version: c.varchar(64).nullable(),
    router_model: c.varchar(100).nullable(),
    last_report_at: c.varchar(64).nullable(),
    last_reconciled_at: c.varchar(64).nullable(),
    last_error_code: c.varchar(32).nullable(),
    last_error: c.text().nullable(),
    router_entries: c.text().nullable(),
    device_errors: c.text().nullable(),
  },
  timestamps: {
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  },
})

export const networkDevices = table({
  name: 'network_devices',
  columns: {
    id: c.varchar(255).notNull().primaryKey(),
    name: c.varchar(100).notNull().unique(),
    standing_access: c.enum(DEVICE_ACCESS).notNull(),
    timed_access: c.enum(DEVICE_ACCESS).nullable(),
    timed_expires_at: c.varchar(64).nullable(),
    access_changed_at: c.varchar(64).notNull(),
  },
  timestamps: {
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  },
})

export const networkDeviceMacs = table({
  name: 'network_device_macs',
  columns: {
    mac: c.varchar(17).notNull().primaryKey(),
    device_id: c.varchar(255).notNull().references('network_devices', 'id').onDelete('cascade'),
  },
  primaryKey: 'mac',
  timestamps: {
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  },
})
