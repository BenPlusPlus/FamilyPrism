import assert from 'node:assert/strict'
import test from 'node:test'

import type { WebSocket } from 'ws'

import {
  AiChatTimedNotActiveError,
  buildAiChatPayload,
  clientSupportsAiChat,
  effectiveAiChat,
  endTimedAiChat,
  extendTimedAiChat,
  InvalidAiChatChangeError,
  setStandingAiChat,
  startTimedAiChat,
} from './ai-chat-access.ts'
import { getClient, registerClient } from './clients.ts'
import { connectionRegistry } from '../realtime/registry.ts'
import { closeTestPersistence, installTestPersistence } from '../../test/persistence.ts'

test.after(async () => {
  await closeTestPersistence()
})

const NOW = new Date('2026-12-15T18:00:00.000Z')

function minutesAfter(date: Date, minutes: number) {
  return new Date(date.getTime() + minutes * 60_000)
}

/** A fake connected PC that keeps what the server sends it. */
function connect(clientId: string) {
  let sent: unknown[] = []
  let socket = {
    readyState: 1,
    close() {},
    send(body: string) {
      sent.push(JSON.parse(body))
    },
  } as unknown as WebSocket
  connectionRegistry.register(clientId, socket)
  return {
    disconnect: () => connectionRegistry.unregister(clientId, socket),
    sent,
  }
}

async function loadFields(clientId: string) {
  let client = await getClient(clientId)
  assert.ok(client)
  return client
}

test('AI chat is on for a new Client, with nothing timed', async () => {
  await installTestPersistence()
  let { client } = await registerClient('Den PC')

  assert.equal(effectiveAiChat(client, NOW), 'on')
  assert.deepEqual(buildAiChatPayload(client, NOW), {
    serverTime: NOW.toISOString(),
    standing: 'on',
    timed: null,
  })
})

test('a timed off applies until its deadline, then standing access returns', async () => {
  await installTestPersistence()
  let { client } = await registerClient('Den PC')

  let { result } = await startTimedAiChat(client.id, 'off', 15, NOW)
  let fields = await loadFields(client.id)

  assert.equal(result.expiresAt, minutesAfter(NOW, 15).toISOString())
  assert.equal(effectiveAiChat(fields, minutesAfter(NOW, 14)), 'off')
  assert.deepEqual(buildAiChatPayload(fields, minutesAfter(NOW, 14)).timed, {
    access: 'off',
    expiresAt: minutesAfter(NOW, 15).toISOString(),
  })

  assert.equal(effectiveAiChat(fields, minutesAfter(NOW, 15)), 'on')
  assert.equal(buildAiChatPayload(fields, minutesAfter(NOW, 15)).timed, null)
})

test('a timed change must differ from standing access', async () => {
  await installTestPersistence()
  let { client } = await registerClient('Den PC')

  await assert.rejects(startTimedAiChat(client.id, 'on', 30, NOW), InvalidAiChatChangeError)

  await setStandingAiChat(client.id, 'off')
  await assert.rejects(startTimedAiChat(client.id, 'off', 30, NOW), InvalidAiChatChangeError)
  await startTimedAiChat(client.id, 'on', 30, NOW)
  assert.equal(effectiveAiChat(await loadFields(client.id), minutesAfter(NOW, 1)), 'on')
})

test('adding time extends the running deadline, not from now', async () => {
  await installTestPersistence()
  let { client } = await registerClient('Den PC')
  await setStandingAiChat(client.id, 'off')
  await startTimedAiChat(client.id, 'on', 15, NOW)

  let { result } = await extendTimedAiChat(client.id, 30, minutesAfter(NOW, 10))

  assert.equal(result.expiresAt, minutesAfter(NOW, 45).toISOString())
})

test('adding time or ending it needs a running timed change', async () => {
  await installTestPersistence()
  let { client } = await registerClient('Den PC')
  await startTimedAiChat(client.id, 'off', 5, NOW)

  await assert.rejects(extendTimedAiChat(client.id, 5, minutesAfter(NOW, 6)), AiChatTimedNotActiveError)
  await assert.rejects(endTimedAiChat(client.id, minutesAfter(NOW, 6)), AiChatTimedNotActiveError)
})

test('ending a timed change or setting standing access clears it', async () => {
  await installTestPersistence()
  let { client } = await registerClient('Den PC')

  await startTimedAiChat(client.id, 'off', 60, NOW)
  await endTimedAiChat(client.id, minutesAfter(NOW, 1))
  assert.equal(effectiveAiChat(await loadFields(client.id), minutesAfter(NOW, 2)), 'on')

  await startTimedAiChat(client.id, 'off', 60, NOW)
  await setStandingAiChat(client.id, 'on')
  let fields = await loadFields(client.id)
  assert.equal(fields.ai_chat_timed, null)
  assert.equal(effectiveAiChat(fields, minutesAfter(NOW, 2)), 'on')
})

test('a connected PC is sent every change as client-state; an offline one is not', async () => {
  await installTestPersistence()
  let { client } = await registerClient('Den PC')
  let pc = connect(client.id)

  try {
    let off = await setStandingAiChat(client.id, 'off')
    let timed = await startTimedAiChat(client.id, 'on', 30)

    assert.equal(off.delivered, true)
    assert.equal(timed.delivered, true)
    assert.equal(pc.sent.length, 2)
    assert.deepEqual(
      pc.sent.map((payload) => {
        let { aiChat, type } = payload as { aiChat: { standing: string; timed: { access: string } | null }; type: string }
        return [type, aiChat.standing, aiChat.timed?.access ?? null]
      }),
      [
        ['client-state', 'off', null],
        ['client-state', 'off', 'on'],
      ],
    )
  } finally {
    pc.disconnect()
  }

  let offline = await setStandingAiChat(client.id, 'on')
  assert.equal(offline.delivered, false)
})

test('only Clients from the first PrismCode-aware release can enforce AI chat', () => {
  assert.equal(clientSupportsAiChat(null), false)
  assert.equal(clientSupportsAiChat('0.1.10'), false)
  assert.equal(clientSupportsAiChat('0.1.11'), true)
  assert.equal(clientSupportsAiChat('0.2.0'), true)
})
