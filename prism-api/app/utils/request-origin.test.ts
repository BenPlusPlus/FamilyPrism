import assert from 'node:assert/strict'
import test from 'node:test'

import { requestWithPublicOrigin } from './request-origin.ts'

test('requestWithPublicOrigin leaves a request on the public origin untouched', async () => {
  let request = new Request('http://localhost:44100/admin/clients?notice=Saved', {
    method: 'POST',
    body: 'name=Ada',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  })

  let rewritten = requestWithPublicOrigin(request, new URL('http://localhost:44100'))

  assert.equal(rewritten, request)
  assert.equal(await rewritten.text(), 'name=Ada')
})

test('requestWithPublicOrigin replaces the socket host and drops a non-public port', async () => {
  let request = new Request('http://127.0.0.1:44100/admin/clients?tab=dns', {
    method: 'POST',
    body: 'name=Ada',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  })

  let rewritten = requestWithPublicOrigin(request, new URL('https://prism.example'))

  assert.equal(rewritten.url, 'https://prism.example/admin/clients?tab=dns')
  assert.equal(rewritten.method, 'POST')
  assert.equal(await rewritten.text(), 'name=Ada')
})
