import type { Database } from 'remix/data-table'

import { connectionRegistry } from '../realtime/registry.ts'
import { compareClientVersions, normalizeClientVersion } from './client-package.ts'
import { db } from './database.ts'
import { DNS_OVERLAY_PRESET_MINUTES, type DnsOverlayPresetMinutes } from './dns-overlay.ts'
import { clients } from './schema.ts'

/** Whether AI chat is on or off for a Client (see CONTEXT.md, AI chat access). */
export type AiChatAccess = 'on' | 'off'

/** Timed AI chat access uses the DNS time limit presets. */
export const AI_CHAT_TIME_LIMIT_MINUTES = DNS_OVERLAY_PRESET_MINUTES
export type AiChatTimeLimitMinutes = DnsOverlayPresetMinutes

/** First Client release whose Service answers PrismCode (ADR 0009). */
export const AI_CHAT_MIN_CLIENT_VERSION = '0.1.11'

export class ClientNotFoundError extends Error {
  constructor() {
    super('Client not found.')
  }
}

export class InvalidAiChatChangeError extends Error {}

export class AiChatTimedNotActiveError extends Error {
  constructor() {
    super('No time limit is running for AI chat. Refresh to see the current state.')
  }
}

export interface AiChatFields {
  ai_chat_standing: string
  ai_chat_timed: string | null
  ai_chat_timed_expires_at: string | null
}

export interface AiChatTimed {
  access: AiChatAccess
  expiresAt: string
  remainingMs: number
}

/** What a Client's Service needs to enforce AI chat access, sent in `connected` and `client-state`. */
export interface AiChatAccessPayload {
  /** Lets the Service correct for its own clock when it ends a timed change. */
  serverTime: string
  standing: AiChatAccess
  timed: { access: AiChatAccess; expiresAt: string } | null
}

export function isAiChatAccess(value: unknown): value is AiChatAccess {
  return value === 'on' || value === 'off'
}

export function otherAiChatAccess(access: AiChatAccess): AiChatAccess {
  return access === 'on' ? 'off' : 'on'
}

/** Standing access is on unless a Console account turned it off. */
export function standingAiChat(fields: AiChatFields): AiChatAccess {
  return fields.ai_chat_standing === 'off' ? 'off' : 'on'
}

/** A timed change that is still running and differs from standing access, or null. */
export function activeTimedAiChat(fields: AiChatFields, now: Date = new Date()): AiChatTimed | null {
  if (!isAiChatAccess(fields.ai_chat_timed) || !fields.ai_chat_timed_expires_at) {
    return null
  }

  if (fields.ai_chat_timed === standingAiChat(fields)) {
    return null
  }

  let remainingMs = Date.parse(fields.ai_chat_timed_expires_at) - now.getTime()
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return null
  }

  return {
    access: fields.ai_chat_timed,
    expiresAt: fields.ai_chat_timed_expires_at,
    remainingMs,
  }
}

/** Whether AI chat is on right now: a running timed change, else standing access. */
export function effectiveAiChat(fields: AiChatFields, now: Date = new Date()): AiChatAccess {
  return activeTimedAiChat(fields, now)?.access ?? standingAiChat(fields)
}

/** The Service's copy of AI chat access. An ended timed change is left out. */
export function buildAiChatPayload(fields: AiChatFields, now: Date = new Date()): AiChatAccessPayload {
  let timed = activeTimedAiChat(fields, now)
  return {
    serverTime: now.toISOString(),
    standing: standingAiChat(fields),
    timed: timed ? { access: timed.access, expiresAt: timed.expiresAt } : null,
  }
}

export function clientSupportsAiChat(lastSeenVersion: string | null | undefined) {
  let version = normalizeClientVersion(lastSeenVersion)
  return version !== null && compareClientVersions(version, AI_CHAT_MIN_CLIENT_VERSION) >= 0
}

/** Sends the Client its AI chat access. Returns false when it isn't connected; it gets it on connect. */
export async function pushAiChatAccess(clientId: string, database: Database = db) {
  let client = await database.find(clients, clientId)
  if (!client) {
    return false
  }

  return connectionRegistry.sendAiChatAccess(clientId, buildAiChatPayload(client))
}

async function requireClient(database: Database, clientId: string) {
  let client = await database.find(clients, clientId)
  if (!client) {
    throw new ClientNotFoundError()
  }

  return client
}

async function changed<T>(
  clientId: string,
  database: Database,
  work: (transaction: Database) => Promise<T>,
) {
  let result = await database.transaction(work)
  let delivered = await pushAiChatAccess(clientId, database)
  return { delivered, result }
}

/** Turns AI chat on or off until someone changes it. It replaces any running timed change. */
export async function setStandingAiChat(
  clientId: string,
  access: AiChatAccess,
  database: Database = db,
) {
  return changed(clientId, database, async (transaction) => {
    let client = await requireClient(transaction, clientId)
    await transaction.update(clients, clientId, {
      ai_chat_standing: access,
      ai_chat_timed: null,
      ai_chat_timed_expires_at: null,
    })
    return client
  })
}

/** Turns AI chat on or off for a DNS time limit preset, then standing access returns. */
export async function startTimedAiChat(
  clientId: string,
  access: AiChatAccess,
  minutes: AiChatTimeLimitMinutes,
  now: Date = new Date(),
  database: Database = db,
) {
  return changed(clientId, database, async (transaction) => {
    let client = await requireClient(transaction, clientId)
    if (standingAiChat(client) === access) {
      throw new InvalidAiChatChangeError(
        access === 'on' ? 'AI chat is already on for this PC.' : 'AI chat is already off for this PC.',
      )
    }

    let expiresAt = new Date(now.getTime() + minutes * 60_000).toISOString()
    await transaction.update(clients, clientId, {
      ai_chat_timed: access,
      ai_chat_timed_expires_at: expiresAt,
    })
    return { client, expiresAt }
  })
}

/** Adds time to a running timed change. */
export async function extendTimedAiChat(
  clientId: string,
  minutes: AiChatTimeLimitMinutes,
  now: Date = new Date(),
  database: Database = db,
) {
  return changed(clientId, database, async (transaction) => {
    let client = await requireClient(transaction, clientId)
    let timed = activeTimedAiChat(client, now)
    if (!timed) {
      throw new AiChatTimedNotActiveError()
    }

    let expiresAt = new Date(Date.parse(timed.expiresAt) + minutes * 60_000).toISOString()
    await transaction.update(clients, clientId, { ai_chat_timed_expires_at: expiresAt })
    return { client, expiresAt }
  })
}

/** Ends a running timed change now; standing access returns. */
export async function endTimedAiChat(clientId: string, now: Date = new Date(), database: Database = db) {
  return changed(clientId, database, async (transaction) => {
    let client = await requireClient(transaction, clientId)
    if (!activeTimedAiChat(client, now)) {
      throw new AiChatTimedNotActiveError()
    }

    await transaction.update(clients, clientId, {
      ai_chat_timed: null,
      ai_chat_timed_expires_at: null,
    })
    return client
  })
}
