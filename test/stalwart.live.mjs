import { test, expect } from 'bun:test'
import { lab } from './lab.mjs'
import { start, unusedPort } from './flow.mjs'

test('Stalwart 1.3.0 / two logins, identity aliases, draft, local submission and reading', async () => {
  const port = await unusedPort()
  const env = await lab('http://127.0.0.1:' + port + '/oauth/callback')
  let service
  try {
    service = await start(env.base, port)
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
      const draft = await call('create_draft', {
        accountId: a.id,
        identityId: alias.id,
        to: ['bob-alias@example.test'],
        body: 'Checking local delivery — sent from an alias.',
        subject: 'Hello from JMAP',
      })
      const { status: _, ...envelope } = draft
      expect((await call('read_email', { accountId: a.id, emailId: draft.emailId })).email.body).toContain(
        'Checking local delivery —',
      )
      expect((await call('send_draft', envelope)).status).toBe('submitted')
      let match
      for (let i = 0; i < 25 && !match; i++) {
        const search = await call('search_emails', { accountId: bob.accountId })
        match = search.groups[0].messages[0]
        if (!match) await Bun.sleep(600)
      }
      expect(match?.from[0].email).toBe('alice-alias@example.test')
      const read = { accountId: bob.accountId, emailId: match.id }
      const received = (await call('read_email', read)).email
      expect(received.body).toContain('Checking local delivery —')
      expect(received.matchingIdentities[0].email).toBe('bob-alias@example.test')
      expect((await call('get_thread', { accountId: bob.accountId, threadId: match.threadId })).total).toBe(1)
      expect((await call('update_email', { ...read, seen: true })).updated).toBe(true)
      const reply = await call('create_draft', {
        accountId: bob.accountId,
        identityId: received.matchingIdentities[0].id,
        to: [alias.email],
        replyToEmailId: match.id,
        body: 'Thanks for the message.',
        subject: 'Re: Hello from JMAP',
      })
      const replyMail = await call('read_email', { accountId: bob.accountId, emailId: reply.emailId })
      expect(replyMail.email.inReplyTo).toHaveLength(1)
    } finally {
      await client.close()
    }
  } finally {
    env.stop()
    service?.stop()
  }
})
