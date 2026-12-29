import { sql, type Database, type SqlStatement } from 'remix/data-table'
import { lt } from 'remix/data-table/operators'

import { db } from './database.ts'
import { CHAT_MESSAGE_KINDS, chatMessages, clients } from './schema.ts'
import { getVisitRetentionDays } from './visits.ts'
import { generateId } from '../utils/secrets.ts'

export type ChatMessageKind = (typeof CHAT_MESSAGE_KINDS)[number]

export const CHAT_MESSAGE_PAGE_SIZE = 50
export const MAX_CHAT_MESSAGE_BATCH = 100
/** Longer text is cut by the Service before it records it; the server refuses anything longer. */
export const MAX_CHAT_MESSAGE_TEXT_LENGTH = 100_000

export type ChatMessageInput = {
  kind: ChatMessageKind
  model: string | null
  projectName: string | null
  provider: string
  recordId: string
  sentAt: string
  text: string
  threadId: string
  threadTitle: string | null
  windowsUser: string
}

export type ChatMessageView = {
  id: string
  kind: ChatMessageKind
  model: string | null
  projectName: string | null
  provider: string
  receivedAt: string
  sentAt: string
  text: string
  threadId: string
  threadTitle: string | null
  windowsUser: string
}

export type ChatMessageList = {
  messages: ChatMessageView[]
  page: number
  pageCount: number
  total: number
  windowsUsers: string[]
}

function retentionCutoff(now: Date, retentionDays: number) {
  return new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString()
}

/**
 * Postgres can't store NUL in text. Refusing the batch over one would leave the Service retrying it
 * forever, with every later Chat message stuck behind it.
 */
function withoutNul<T extends string | null>(value: T) {
  return (value?.replaceAll('\0', '\uFFFD') ?? null) as T
}

/** Chat messages follow Visit retention, counted from when the server received them. */
async function purgeExpiredChatMessages(now: Date, database: Database) {
  let retentionDays = await getVisitRetentionDays(database)
  await database.deleteMany(chatMessages, {
    where: lt('received_at', retentionCutoff(now, retentionDays)),
  })
}

/**
 * Stores Chat messages a Client's Service uploaded. A record already stored for the Client is
 * skipped, so the Service can retry a batch it isn't sure arrived.
 */
export async function ingestChatMessages(
  clientId: string,
  batch: ChatMessageInput[],
  now: Date = new Date(),
  database: Database = db,
) {
  let client = await database.find(clients, clientId)
  if (!client) {
    return { stored: 0 }
  }

  await purgeExpiredChatMessages(now, database)
  if (batch.length === 0) {
    return { stored: 0 }
  }

  let receivedAt = now.toISOString()
  return database.transaction(async (transaction) => {
    let stored = 0
    for (let message of batch) {
      let result = await transaction.exec(sql`
        insert into chat_messages (
          id, client_id, record_id, windows_user, kind, provider, model, thread_id, thread_title,
          project_name, text, sent_at, received_at
        ) values (
          ${generateId()},
          ${clientId},
          ${withoutNul(message.recordId)},
          ${withoutNul(message.windowsUser)},
          ${message.kind},
          ${withoutNul(message.provider)},
          ${withoutNul(message.model)},
          ${withoutNul(message.threadId)},
          ${withoutNul(message.threadTitle)},
          ${withoutNul(message.projectName)},
          ${withoutNul(message.text)},
          ${new Date(message.sentAt).toISOString()},
          ${receivedAt}
        )
        on conflict (client_id, record_id) do nothing
      `)
      stored += result.affectedRows ?? 0
    }

    return { stored }
  })
}

function chatMessageWhere(clientId: string, filter: { search?: string; windowsUser?: string }) {
  let clauses: SqlStatement[] = [sql`client_id = ${clientId}`]
  if (filter.windowsUser) {
    clauses.push(sql`windows_user = ${filter.windowsUser}`)
  }
  if (filter.search) {
    let pattern = `%${filter.search.replace(/[#%_]/g, '#$&')}%`
    clauses.push(sql`lower(text) like lower(${pattern}) escape '#'`)
  }

  return clauses.reduce((left, right) => sql`${left} and ${right}`)
}

/** A page of a Client's Chat messages, newest first by when the server received them. */
export async function listChatMessages(
  clientId: string,
  requestedPage: number,
  now: Date = new Date(),
  options: { database?: Database; pageSize?: number; search?: string; windowsUser?: string } = {},
): Promise<ChatMessageList> {
  let database = options.database ?? db
  let pageSize =
    typeof options.pageSize === 'number' && Number.isInteger(options.pageSize) && options.pageSize > 0
      ? options.pageSize
      : CHAT_MESSAGE_PAGE_SIZE

  await purgeExpiredChatMessages(now, database)

  let where = chatMessageWhere(clientId, options)
  let totalResult = await database.exec(sql`select count(*) as total from chat_messages where ${where}`)
  let total = Number(totalResult.rows?.[0]?.total ?? 0)
  let pageCount = Math.max(1, Math.ceil(total / pageSize))
  let page = Number.isInteger(requestedPage) ? Math.min(Math.max(1, requestedPage), pageCount) : 1
  let offset = (page - 1) * pageSize

  let [listResult, userRows] = await Promise.all([
    database.exec(
      sql`select * from chat_messages where ${where} order by received_at desc, sent_at desc, id desc limit ${pageSize} offset ${offset}`,
    ),
    database.exec(
      sql`select distinct windows_user from chat_messages where client_id = ${clientId} order by windows_user asc`,
    ),
  ])

  let rows = (listResult.rows ?? []) as Array<{
    id: string
    kind: ChatMessageKind
    model: string | null
    project_name: string | null
    provider: string
    received_at: string
    sent_at: string
    text: string
    thread_id: string
    thread_title: string | null
    windows_user: string
  }>

  return {
    messages: rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      model: row.model,
      projectName: row.project_name,
      provider: row.provider,
      receivedAt: row.received_at,
      sentAt: row.sent_at,
      text: row.text,
      threadId: row.thread_id,
      threadTitle: row.thread_title,
      windowsUser: row.windows_user,
    })),
    page,
    pageCount,
    total,
    windowsUsers: ((userRows.rows ?? []) as Array<{ windows_user: string }>).map(
      (row) => row.windows_user,
    ),
  }
}

export async function clearClientChatMessages(clientId: string, database: Database = db) {
  await database.deleteMany(chatMessages, { where: { client_id: clientId } })
}
