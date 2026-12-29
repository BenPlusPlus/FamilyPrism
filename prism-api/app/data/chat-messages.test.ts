import assert from 'node:assert/strict'
import test from 'node:test'

import {
  clearClientChatMessages,
  ingestChatMessages,
  listChatMessages,
  type ChatMessageInput,
} from './chat-messages.ts'
import { registerClient } from './clients.ts'
import { setVisitRetentionDays } from './visits.ts'
import { closeTestPersistence, installTestPersistence } from '../../test/persistence.ts'

test.after(async () => {
  await closeTestPersistence()
})

const NOW = new Date('2026-12-15T18:00:00.000Z')

function daysAfter(date: Date, days: number) {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000)
}

let nextRecord = 1

function message(overrides: Partial<ChatMessageInput> = {}): ChatMessageInput {
  return {
    kind: 'message',
    model: 'example-model',
    projectName: 'homework',
    provider: 'claudeAgent',
    recordId: `record-${nextRecord++}`,
    sentAt: NOW.toISOString(),
    text: 'Explain photosynthesis.',
    threadId: 'thread-1',
    threadTitle: 'Science',
    windowsUser: 'kid',
    ...overrides,
  }
}

test('a retried upload stores each record once', async () => {
  await installTestPersistence()
  let { client } = await registerClient('Den PC')
  let batch = [message(), message({ text: 'And respiration?' })]

  let first = await ingestChatMessages(client.id, batch, NOW)
  let retry = await ingestChatMessages(client.id, batch, NOW)

  assert.equal(first.stored, 2)
  assert.equal(retry.stored, 0)
  assert.equal((await listChatMessages(client.id, 1, NOW)).total, 2)
})

test('a NUL in one message is replaced, so it cannot block the batch', async () => {
  await installTestPersistence()
  let { client } = await registerClient('Den PC')

  await ingestChatMessages(
    client.id,
    [message({ text: 'pasted\0text', threadTitle: 'a\0b' }), message({ text: 'next' })],
    NOW,
  )

  let { messages } = await listChatMessages(client.id, 1, NOW)
  assert.deepEqual(messages.map((entry) => entry.text).sort(), ['next', 'pasted\uFFFDtext'])
  assert.ok(messages.some((entry) => entry.threadTitle === 'a\uFFFDb'))
})

test('a PC clock set back can neither expire nor bury new messages', async () => {
  await installTestPersistence()
  let { client } = await registerClient('Den PC')
  await ingestChatMessages(client.id, [message({ text: 'earlier, honest clock' })], NOW)

  let later = daysAfter(NOW, 1)
  await ingestChatMessages(
    client.id,
    [message({ sentAt: daysAfter(NOW, -400).toISOString(), text: 'clock set back' })],
    later,
  )

  let list = await listChatMessages(client.id, 1, later)
  assert.deepEqual(
    list.messages.map((entry) => entry.text),
    ['clock set back', 'earlier, honest clock'],
  )
  assert.equal(list.messages[0]?.sentAt, daysAfter(NOW, -400).toISOString())
})

test('messages are kept for visit retention, counted from when they arrived', async () => {
  await installTestPersistence()
  let { client } = await registerClient('Den PC')
  await setVisitRetentionDays(7, NOW)
  await ingestChatMessages(client.id, [message({ text: 'old' })], NOW)
  await ingestChatMessages(client.id, [message({ text: 'recent' })], daysAfter(NOW, 5))

  let list = await listChatMessages(client.id, 1, daysAfter(NOW, 8))

  assert.deepEqual(
    list.messages.map((entry) => entry.text),
    ['recent'],
  )
})

test('the log filters by Windows user and searches text literally', async () => {
  await installTestPersistence()
  let { client } = await registerClient('Den PC')
  await ingestChatMessages(
    client.id,
    [
      message({ text: 'What is 100% of 5?', windowsUser: 'kid' }),
      message({ text: 'What is 1005?', windowsUser: 'kid' }),
      message({ text: 'Fix my build', windowsUser: 'teen' }),
    ],
    NOW,
  )

  let teen = await listChatMessages(client.id, 1, NOW, { windowsUser: 'teen' })
  let percent = await listChatMessages(client.id, 1, NOW, { search: '100%' })

  assert.deepEqual(teen.messages.map((entry) => entry.text), ['Fix my build'])
  assert.deepEqual(teen.windowsUsers, ['kid', 'teen'])
  assert.deepEqual(percent.messages.map((entry) => entry.text), ['What is 100% of 5?'])
})

test("each Client's log is separate, and clearing one leaves the others", async () => {
  await installTestPersistence()
  let den = await registerClient('Den PC')
  let kitchen = await registerClient('Kitchen PC')
  await ingestChatMessages(den.client.id, [message({ recordId: 'same-id', text: 'den' })], NOW)
  await ingestChatMessages(kitchen.client.id, [message({ recordId: 'same-id', text: 'kitchen' })], NOW)

  await clearClientChatMessages(den.client.id)

  assert.equal((await listChatMessages(den.client.id, 1, NOW)).total, 0)
  assert.deepEqual(
    (await listChatMessages(kitchen.client.id, 1, NOW)).messages.map((entry) => entry.text),
    ['kitchen'],
  )
})
