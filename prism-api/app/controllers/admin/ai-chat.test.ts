import assert from 'node:assert/strict'
import test from 'node:test'

import { effectiveAiChat } from '../../data/ai-chat-access.ts'
import { listChatMessages } from '../../data/chat-messages.ts'
import { getClient } from '../../data/clients.ts'
import { router } from '../../router.ts'
import { routes } from '../../routes.ts'
import { cookieHeaderFrom, formRequest, jsonRequest } from '../../../test/http.ts'
import { closeTestPersistence, installTestPersistence } from '../../../test/persistence.ts'

test.after(async () => {
  await closeTestPersistence()
})

interface PcCredential {
  clientId: string
  credential: string
}

interface Household {
  adminCookie: string
  parentCookie: string
  pc: PcCredential
}

/** A Console admin, a Parent who joined by invite, and one registered PC. */
async function setUpHousehold(): Promise<Household> {
  await installTestPersistence()
  let setup = await router.fetch(
    formRequest(routes.auth.setup.action.href(), {
      email: 'console-admin@example.com',
      name: 'Console Admin',
      password: 'password123',
    }),
  )
  let adminCookie = cookieHeaderFrom(setup)

  let invitePage = await router.fetch(
    formRequest(
      routes.admin.settings.accounts.invite.href(),
      { email: 'parent@example.com', name: 'Pat', role: 'parent' },
      { headers: { cookie: adminCookie } },
    ),
  )
  let link = (await invitePage.text()).match(/value="(https?:\/\/[^"]+\/auth\/invite\/[^"]+)"/)
  assert.ok(link)
  let accepted = await router.fetch(
    formRequest(new URL(link[1]).pathname, { name: 'Pat', password: 'parent-pass-1' }),
  )
  assert.equal(accepted.status, 302)

  let registered = await router.fetch(
    jsonRequest(routes.api.clients.register.href(), {
      body: JSON.stringify({ clientName: 'Den PC', registrationPassword: 'test-registration-password' }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    }),
  )
  assert.equal(registered.status, 200)

  return {
    adminCookie,
    parentCookie: cookieHeaderFrom(accepted),
    pc: (await registered.json()) as PcCredential,
  }
}

function uploadChatMessages(pc: PcCredential, messages: unknown[], credential = pc.credential) {
  return router.fetch(
    jsonRequest(routes.api.clients.chatMessages.href({ clientId: pc.clientId }), {
      body: JSON.stringify({ messages }),
      headers: {
        authorization: `Bearer ${credential}`,
        'content-type': 'application/json',
        'x-client-id': pc.clientId,
      },
      method: 'POST',
    }),
  )
}

function chatMessage(recordId: string, text: string) {
  return {
    kind: 'message',
    model: 'example-model',
    projectName: null,
    provider: 'codex',
    recordId,
    sentAt: new Date().toISOString(),
    text,
    threadId: 'thread-1',
    threadTitle: 'Homework',
    windowsUser: 'kid',
  }
}

test('a Parent turns AI chat off for 15 minutes from the Client page', async () => {
  let household = await setUpHousehold()
  let { clientId } = household.pc

  let response = await router.fetch(
    formRequest(
      routes.admin.clients.aiChat.href({ clientId }),
      { access: 'off', durationMinutes: '15' },
      { headers: { cookie: household.parentCookie } },
    ),
  )

  assert.equal(response.status, 302)
  let client = await getClient(clientId)
  assert.ok(client)
  assert.equal(client.ai_chat_standing, 'on')
  assert.equal(effectiveAiChat(client), 'off')
  assert.equal(effectiveAiChat(client, new Date(Date.now() + 16 * 60_000)), 'on')

  let page = await router.fetch(
    jsonRequest(routes.admin.clients.detail.href({ clientId }), {
      headers: { cookie: household.parentCookie },
    }),
  )
  let html = await page.text()
  assert.match(html, /Off for now, then on/)
  assert.match(html, /End now/)
})

test('a Client uploads Chat messages with its own credential, once per record', async () => {
  let household = await setUpHousehold()
  let batch = [chatMessage('r-1', 'How do I center a div?')]

  let refused = await uploadChatMessages(household.pc, batch, 'not-the-credential')
  let first = await uploadChatMessages(household.pc, batch)
  let retry = await uploadChatMessages(household.pc, batch)
  let malformed = await uploadChatMessages(household.pc, [{ ...batch[0], kind: 'reply' }])

  assert.equal(refused.status, 401)
  assert.equal(first.status, 204)
  assert.equal(retry.status, 204)
  assert.equal(malformed.status, 400)
  assert.equal((await listChatMessages(household.pc.clientId, 1)).total, 1)
})

test('a Parent reads Chat messages, but only a Console admin can clear them', async () => {
  let household = await setUpHousehold()
  let { clientId } = household.pc
  await uploadChatMessages(household.pc, [chatMessage('r-1', 'Write my essay on <Hamlet>')])

  let tab = await router.fetch(
    jsonRequest(`${routes.admin.clients.detail.href({ clientId })}?tab=ai-chat`, {
      headers: { cookie: household.parentCookie },
    }),
  )
  assert.equal(tab.status, 200)
  assert.match(await tab.text(), /Write my essay on &lt;Hamlet&gt;/)

  let parentClear = await router.fetch(
    formRequest(routes.admin.clients.clearChatMessages.href({ clientId }), {}, {
      headers: { cookie: household.parentCookie },
    }),
  )
  assert.equal(parentClear.status, 403)
  assert.equal((await listChatMessages(clientId, 1)).total, 1)

  let adminClear = await router.fetch(
    formRequest(routes.admin.clients.clearChatMessages.href({ clientId }), {}, {
      headers: { cookie: household.adminCookie },
    }),
  )
  assert.equal(adminClear.status, 302)
  assert.equal((await listChatMessages(clientId, 1)).total, 0)
})
