import { test, expect } from 'bun:test'
import { hook, rpc, notificationReceiver, checkEvent, waitUntil } from './events.mjs'
import { Mail } from '../src/mail.ts'
import { lab } from './lab.mjs'
import { start, unusedPort } from './flow.mjs'

test('Stalwart 1.3.0 / two logins, identity aliases, draft, local submission and reading', async () => {
  const port = await unusedPort()
  const env = await lab('http://127.0.0.1:' + port + '/oauth/callback')
  let service
  try {
    const fileBytes = Buffer.alloc(800 * 1024, 42)
    const file = {
      download_url: 'https://files.example.test/upload',
      file_id: 'file_1',
      file_name: 'report.pdf',
      mime_type: 'application/pdf',
    }
    const receiver = notificationReceiver()
    service = await start(env.base, port, undefined, async (url, post) => {
      if (post) return receiver.post(url, post)
      expect(url).toBe(file.download_url)
      return new Response(fileBytes)
    })
    const loginServer = async (url, user) => {
      expect(url.origin).toBe(env.base)
      const response = await fetch(env.base + '/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'authCode',
          accountName: user + '@example.test',
          accountSecret: env.password,
          consent: true,
          query: url.search.slice(1),
        }),
      })
      const data = await response.json()
      expect(data.type).toBe('authenticated')
      return new URL(data.location)
    }
    // Optionally validate OpenAI's published client document against a real
    // Stalwart flow. All credentials, accounts and email stay in the local lab.
    const useChatGPT = process.env.TEST_CHATGPT_CIMD === '1'
    const auth = await service.begin(
      undefined,
      useChatGPT ? 'https://chatgpt.com/oauth/client.json' : undefined,
    )
    const aliceLogin = await service.login(loginServer, 'alice')
    expect(aliceLogin.text).not.toContain('Unable to continue')
    expect(aliceLogin.status).toBe(303)
    const grant = await service.consent(auth)
    const tokens = await service.token(grant)
    expect(tokens.access_token).toBeString()
    if (useChatGPT) expect(service.db.list('client')).toHaveLength(0)
    const { client, call } = await service.mcp(tokens.access_token)
    try {
      expect((await call('list_accounts')).accounts.length).toBe(1)
      expect((await service.login(loginServer, 'bob')).status).toBe(303)
      const { accounts } = await call('list_accounts')
      expect(accounts.length).toBe(2)
      const alice = accounts.find((a) => a.username === 'alice@example.test')
      const bob = accounts.find((a) => a.username === 'bob@example.test')
      expect(alice.identities).toHaveLength(2)
      const alias = alice.identities.find((i) => i.email === 'alice-alias@example.test')
      expect(alias).toBeDefined()
      expect(bob.identities).toHaveLength(2)
      const personalGrant = await service.consent(await service.begin(), false, bob.accountId)
      const personal = await service.mcp((await service.token(personalGrant)).access_token)
      try {
        expect((await personal.call('get_profile')).email).toBe('bob@example.test')
        expect((await personal.call('list_accounts')).accounts).toHaveLength(1)
        const crossAccount = await personal.client.callTool({
          name: 'list_mailboxes',
          arguments: { accountId: alice.accountId },
        })
        expect(crossAccount.isError).toBe(true)
      } finally {
        await personal.client.close()
      }
      const a = service.db.get('account', alice.accountId)
      a.tokens.expires = 1
      service.db.put('account', a.id, a)
      const { mailboxes } = await call('list_mailboxes', { accountId: a.id })
      expect(mailboxes.length).toBeGreaterThan(2)
      const checkpoint = await call('changes_since', { accountId: bob.accountId })
      const sub = hook(bob.accountId, alias.email)
      const subscription = (await rpc(service.base, tokens.access_token)('events/subscribe', sub)).result
      expect(subscription.id).toBeString()
      const status = async () =>
        (await call('list_accounts')).accounts.find((a) => a.accountId === bob.accountId).notifications
      await waitUntil(async () => (await status()).stream === 'connected')
      if (process.env.TEST_JMAP_IDLE === '1') {
        // Let the initial catch-up settle, then wait through Stalwart's first heartbeat.
        await Bun.sleep(500)
        const before = await status()
        const original = Mail.prototype.call
        let queries = 0
        Mail.prototype.call = function (method, ...args) {
          if (method === 'Email/changes') queries++
          return original.call(this, method, ...args)
        }
        try {
          await Bun.sleep(32000)
          expect(queries).toBe(0)
          expect((await status()).connectedAt).toBe(before.connectedAt)
        } finally {
          Mail.prototype.call = original
        }
      }
      const first = await call('create_draft', {
        files: [file],
        accountId: a.id,
        identityId: alias.id,
        to: ['bob-alias@example.test'],
        body: 'Checking local delivery — sent from an alias.',
        subject: 'Hello from JMAP',
      })
      const drafts = await call('list_drafts', { accountId: a.id })
      expect(drafts.messages.map((m) => m.id)).toEqual([first.emailId])
      expect(first.attachments[0].name).toBe('report.pdf')
      expect(first.attachments[0].size).toBe(fileBytes.length)
      const draft = await call('update_draft', {
        accountId: a.id,
        emailId: first.emailId,
        draftVersion: first.draftVersion,
        body: 'Checking local delivery — edited.',
      })
      expect(draft.warning).toBeUndefined()
      expect(draft.attachments[0].size).toBe(fileBytes.length)
      expect(draft.draftVersion).not.toBe(first.draftVersion)
      expect(draft.emailId).not.toBe(first.emailId)
      expect((await call('list_drafts', { accountId: a.id })).messages.map((m) => m.id)).toEqual([
        draft.emailId,
      ])
      const { status: _, ...envelope } = draft
      expect(
        (
          await client.callTool({
            name: 'send_draft',
            arguments: { ...envelope, draftVersion: first.draftVersion },
          })
        ).isError,
      ).toBeTrue()
      expect((await call('read_email', { accountId: a.id, emailId: draft.emailId })).email.body).toContain(
        'Checking local delivery —',
      )
      expect((await call('send_draft', envelope)).status).toBe('submitted')
      // Wait for the signed webhook before making any request to Bob's mailbox.
      await waitUntil(() => receiver.state.events.length > 0, 15000)
      expect((await status()).lastChangeAt).toBeString()
      const match = (await call('search_emails', { accountId: bob.accountId })).groups[0].messages[0]
      expect(match?.from[0].email).toBe('alice-alias@example.test')
      const read = { accountId: bob.accountId, emailId: match.id }
      const received = (await call('read_email', read)).email
      expect(received.body).toContain('Checking local delivery — edited.')
      expect(receiver.state.events).toHaveLength(1)
      expect(receiver.state.events[0].payload.data.emailId).toBe(match.id)
      checkEvent(receiver.state.events[0], subscription.id, sub.delivery.secret)
      const delta = await call('changes_since', { accountId: bob.accountId, cursor: checkpoint.cursor })
      expect(delta.created).toContain(match.id)
      expect(delta.messages[0].url).toBe(received.url)
      const folder = await call('batch_read_email_threads', {
        accountId: bob.accountId,
        threadIds: [match.threadId],
      })
      expect(folder.threads[0].messages[0].body).toBe(received.body)
      expect(
        (await call('batch_read_email', { accountId: bob.accountId, emailIds: [match.id] })).messages[0].body,
      ).toBe(received.body)
      expect((await service.page(received.url)).text).toContain('Checking local delivery')
      const blobId = received.attachments[0].blobId
      const fileResult = await client.callTool({ name: 'get_attachment', arguments: { ...read, blobId } })
      expect(fileResult.content[1].type).toBe('resource')
      expect(Buffer.from(fileResult.content[1].resource.blob, 'base64').equals(fileBytes)).toBeTrue()
      expect((await service.page(fileResult.structuredContent.downloadUrl)).text.length).toBe(
        fileBytes.length,
      )
      const sending = {
        accountId: bob.accountId,
        identityId: received.matchingIdentities[0].id,
        to: [alias.email],
      }
      const forward = await call('forward_email', { ...sending, emailId: match.id, body: 'Please check.' })
      expect(forward.attachments[0].size).toBe(fileBytes.length)
      expect(
        (await call('read_email', { accountId: bob.accountId, emailId: forward.emailId })).email.body,
      ).toContain('Checking local delivery')
      const eml = await call('forward_email', { ...sending, emailId: match.id, asAttachment: true })
      expect(eml.attachments[0].type).toBe('message/rfc822')
      const clean = await call('update_draft', {
        accountId: bob.accountId,
        emailId: forward.emailId,
        draftVersion: forward.draftVersion,
        keepAttachmentIds: [],
      })
      expect(clean.attachments).toHaveLength(0)
      expect(received.matchingIdentities[0].email).toBe('bob-alias@example.test')
      expect((await call('get_thread', { accountId: bob.accountId, threadId: match.threadId })).total).toBe(1)
      expect((await call('update_email', { ...read, seen: true })).updated).toBe(true)
      const batch = await call('batch_update_emails', {
        accountId: bob.accountId,
        emailIds: [match.id, eml.emailId],
        flagged: true,
      })
      expect(batch.updated).toHaveLength(2)
      const starred = await call('search_emails', { accountId: bob.accountId, flagged: true, unread: false })
      expect(starred.groups[0].messages).toHaveLength(2)
      await Bun.sleep(1500)
      expect(receiver.state.events).toHaveLength(1)
      const reply = await call('create_draft', {
        accountId: bob.accountId,
        identityId: received.matchingIdentities[0].id,
        to: [alias.email],
        replyToEmailId: match.id,
        attachments: [{ emailId: match.id, blobId }],
        body: 'Thanks for the message.',
        subject: 'Re: Hello from JMAP',
      })
      const replyMail = await call('read_email', { accountId: bob.accountId, emailId: reply.emailId })
      expect(replyMail.email.inReplyTo).toHaveLength(1)
      expect(replyMail.email.attachments[0].size).toBe(fileBytes.length)
    } finally {
      await client.close()
    }
  } finally {
    env.stop()
    service?.stop()
  }
})
