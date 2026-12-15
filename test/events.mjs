import { createHmac, randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'

export const secret = () => 'whsec_' + randomBytes(32).toString('base64')
export const hook = (accountId, from) => ({
  name: 'email.received',
  arguments: { accountId, from },
  cursor: null,
  delivery: { mode: 'webhook', url: 'https://callback.example.test/events', secret: secret() },
})
export function notificationReceiver() {
  const state = { events: [], checks: 0, fail: false, status: 200 }
  async function post(url, { body, headers }) {
    const payload = JSON.parse(body)
    if (payload.type === 'verification') {
      state.checks++
      return Response.json({ challenge: state.fail ? 'incorrect' : payload.challenge })
    }
    state.events.push({ body, headers, url, payload })
    return new Response('', { status: state.status })
  }
  return { state, post }
}

export function checkEvent(delivery, subscriptionId, secret) {
  const { headers, payload, body } = delivery
  assert.equal(headers['x-mcp-subscription-id'], subscriptionId)
  assert.equal(headers['webhook-id'], payload.eventId)
  const sig = createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
    .update([payload.eventId, headers['webhook-timestamp'], body].join('.'))
    .digest('base64')
  assert.ok(headers['webhook-signature'].split(' ').includes('v1,' + sig))
}

export function rpc(base, token) {
  return async (method, params = {}) => {
    const res = await fetch(base + '/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ' + token,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method, id: 1, params }),
    })
    assert.equal(res.status, 200)
    return res.json()
  }
}

export async function waitUntil(check, timeout = 3000) {
  const deadline = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + check)
    await Bun.sleep(15)
  }
}
