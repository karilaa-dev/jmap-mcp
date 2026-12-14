import { test, expect } from 'bun:test'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from '../src/config.ts'
import { allowed, CORE, MAIL, SUBMIT } from '../src/mail.ts'
import { Vault, hash, random } from '../src/vault.ts'
import { start } from './flow.mjs'

// This fixture intentionally uses opaque non-email account IDs and overlapping
// email IDs. No external provider or ChatGPT credentials are needed.
async function fixture(run) {
  const codes = new Map(),
    tokens = new Map()
  const state = { alias: 'sales@example.test', refresh: 0, submissions: 0 }
  let base
  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const path = new URL(req.url).pathname
      const json = Response.json
      if (path === '/.well-known/oauth-authorization-server')
        return json({
          issuer: base,
          authorization_endpoint: base + '/login',
          token_endpoint: base + '/token',
          authorization_response_iss_parameter_supported: true,
        })
      if (path === '/token') {
        const body = new URLSearchParams(await req.text())
        let login
        if (body.get('grant_type') === 'authorization_code') {
          const key = body.get('code')
          const entry = codes.get(key)
          if (!entry || entry.challenge !== hash(body.get('code_verifier')))
            return new Response(null, { status: 400 })
          codes.delete(key)
          login = entry.login
        } else {
          login = tokens.get(body.get('refresh_token'))
          if (!login) return new Response(null, { status: 400 })
          state.refresh++
          await Bun.sleep(20)
        }
        const access_token = random(),
          refresh_token = random()
        tokens.set(access_token, login)
        tokens.set(refresh_token, login)
        return json({ access_token, refresh_token, token_type: 'Bearer', expires_in: 3600 })
      }
      const login = tokens.get(req.headers.get('authorization')?.slice(7))
      if (!login) return new Response(null, { status: 401 })
      if (path === '/.well-known/jmap') return Response.redirect(base + '/session', 307)
      const accountId = login === 'alice' ? 'a' : 'b'
      const capabilities = { [CORE]: {}, [MAIL]: {}, [SUBMIT]: {} }
      if (path === '/session')
        return json({
          username: login + '@example.test',
          capabilities,
          accounts: { [accountId]: { name: login, isReadOnly: false, accountCapabilities: capabilities } },
          primaryAccounts: { [MAIL]: accountId },
          apiUrl: base + '/jmap',
          downloadUrl: base + '/download/{accountId}/{blobId}/{name}?type={type}',
        })
      if (path === '/download/a/blob/attachment') return new Response('fixture attachment')
      const [[method, args, tag]] = (await req.json()).methodCalls
      if (args.accountId !== accountId) return new Response(null, { status: 403 })
      const main = { id: 'main', email: login + '@example.test', name: login }
      let result
      switch (method) {
        case 'Identity/get':
          result = {
            list: [
              main,
              ...(login === 'alice' && state.alias
                ? [{ id: 'alias', email: state.alias, name: 'Sales' }]
                : []),
            ],
          }
          break
        case 'Mailbox/get':
          result = {
            list: [
              { id: 'd', role: 'drafts' },
              { id: 's', role: 'sent' },
            ],
          }
          break
        case 'Email/get':
          result = {
            list: [
              {
                id: 'm',
                from: [main],
                keywords: { $draft: true },
                mailboxIds: { d: true },
                to: [{ email: 't@example.test' }],
                subject: 'Hi',
                htmlBody: [{ partId: '1' }],
                bodyValues: { 1: { value: '<p>Hello <b>world</b></p>' } },
                attachments: [{ blobId: 'blob', type: 'text/plain', name: 'a.txt', size: 18 }],
              },
            ],
          }
          break
        case 'Email/query':
          result = { ids: ['m'], position: 0, total: 1 }
          break
        case 'EmailSubmission/set':
          state.submissions++
          result = { created: { item: { id: 'sent' } } }
          break
        default:
          return new Response(null, { status: 400 })
      }
      return json({ methodResponses: [[method, { accountId, ...result }, tag]] })
    },
  })
  base = upstream.url.origin
  const service = await start(base)
  const signIn = (login = 'alice', issuer = base) =>
    service.login(async (url) => {
      const code = random()
      const callback = new URL(url.searchParams.get('redirect_uri'))
      codes.set(code, { login, challenge: url.searchParams.get('code_challenge') })
      callback.search = new URLSearchParams({ code, state: url.searchParams.get('state'), iss: issuer })
      return callback
    }, login)
  try {
    await run({ ...service, signIn, state })
  } finally {
    service.stop()
    await upstream.stop(true)
  }
}

test('discovery, registration allowlist, owner login, issuer and browser binding', () =>
  fixture(async (s) => {
    const page = await fetch(s.base + '/accounts')
    // no-referrer makes Chromium send Origin: null on form POSTs.
    expect(page.headers.get('Referrer-Policy')).toBe('same-origin')
    for (const path of ['/icon.svg', '/mail.css']) {
      expect((await fetch(s.base + path)).status).toBe(200)
    }
    const unauthorized = await fetch(s.base + '/mcp', { method: 'POST' })
    expect(unauthorized.status).toBe(401)
    expect(unauthorized.headers.get('WWW-Authenticate')).toContain(
      '/.well-known/oauth-protected-resource/mcp',
    )
    const meta = await (await fetch(s.base + '/.well-known/oauth-protected-resource/mcp')).json()
    expect(meta.resource).toBe(s.base + '/mcp')
    expect((await s.register('https://other.example.test/redirect')).status).toBe(400)
    expect((await s.register('https://chatgpt.com/connector/oauth/test-123')).status).toBe(201)
    expect((await s.page('/connect', { provider: 'mail', csrf: 'wrong' })).status).toBe(400)
    expect((await s.page('/oauth/callback?state=bad&code=invalid')).status).toBe(400)
    expect((await s.signIn('alice', 'https://wrong.example.test')).status).toBe(400)
    expect((await s.signIn('bob')).status).toBe(400)
    expect(s.accounts.list()).toHaveLength(0)
    expect((await s.signIn()).status).toBe(303)
    expect((await s.signIn()).status).toBe(303)
    expect(s.accounts.list()).toHaveLength(1)
  }))
test('OAuth enforces PKCE, one-time code, refresh rotation, audience, read-only and revocation', () =>
  fixture(async (s) => {
    const auth = await s.begin()
    const signIn = await s.page('/accounts')
    expect(signIn.text).toContain('<html lang="en">')
    expect(signIn.text).toContain('ChatGPT is requesting access to your email.')
    await s.signIn()
    const consent = await s.page('/accounts')
    expect(consent.text).toContain('Grant access to ChatGPT')
    expect(consent.text).toContain('These permissions will also apply to accounts you add later.')
    const grant = await s.consent(auth, false)
    expect((await s.token({ ...grant, code_verifier: random() })).error).toBe('invalid_grant')
    const first = await s.token(grant)
    expect(first.scope).toBe('mail.read')
    expect((await s.token(grant)).error).toBe('invalid_grant')
    const refresh = {
      grant_type: 'refresh_token',
      client_id: grant.client_id,
      refresh_token: first.refresh_token,
    }
    expect((await s.token({ ...refresh, resource: 'https://another.example.test/mcp' })).error).toBe(
      'invalid_target',
    )
    expect((await s.token({ ...refresh, scope: 'mail.send' })).error).toBe('invalid_scope')
    const second = await s.token(refresh)
    expect(second.refresh_token).not.toBe(first.refresh_token)
    const { client } = await s.mcp(second.access_token)
    try {
      const r = await client.callTool({
        name: 'update_email',
        arguments: { accountId: 'x', emailId: 'm', seen: true },
      })
      expect(r.isError).toBeTrue()
      expect(r._meta['mcp/www_authenticate'][0]).toContain('insufficient_scope')
      expect((await s.token(refresh)).error).toBe('invalid_grant')
      expect(
        (await fetch(s.base + '/mcp', { headers: { Authorization: 'Bearer ' + second.access_token } }))
          .status,
      ).toBe(401)
    } finally {
      await client.close()
    }
  }))
test('MCP widget, fresh aliases, account isolation, text extraction, attachments and single-flight refresh', () =>
  fixture(async (s) => {
    const auth = await s.begin()
    await s.signIn()
    const token = await s.token(await s.consent(auth))
    const { client, call } = await s.mcp(token.access_token)
    try {
      const { tools } = await client.listTools()
      const uri = tools.find((t) => t.name === 'list_accounts')._meta.ui.resourceUri
      const widget = (await client.readResource({ uri })).contents[0]
      expect(widget.mimeType).toBe('text/html;profile=mcp-app')
      expect(widget.text).toContain('<html lang="en">')
      expect(widget.text).toContain('Add account')
      expect(widget.text).toContain(s.base + '/accounts/add')
      expect(widget.text).not.toContain(token.access_token)
      const first = (await call('list_accounts')).accounts[0]
      expect(first.identities[1].email).toBe(s.state.alias)
      await s.signIn('bob')
      s.state.alias = 'new@example.test'
      const updated = (await call('list_accounts')).accounts
      expect(updated).toHaveLength(2)
      expect(updated.find((a) => a.accountId === first.accountId).identities[1].email).toBe(s.state.alias)
      const group = (await call('search_emails')).groups
      expect(group).toHaveLength(2)
      expect(group[0].messages[0].from[0].email).not.toBe(group[1].messages[0].from[0].email)
      const accountId = first.accountId
      const a = s.db.get('account', accountId)
      a.tokens.expires = 0
      s.db.put('account', a.id, a)
      await Promise.all([s.accounts.open(a.id), s.accounts.open(a.id)])
      expect(s.state.refresh).toBe(1)
      expect((await call('read_email', { accountId, emailId: 'm' })).email.body).toBe('Hello world')
      expect((await call('get_attachment', { accountId, emailId: 'm', blobId: 'blob' })).text).toBe(
        'fixture attachment',
      )
      const csrf = (await s.page('/accounts')).csrf
      expect((await s.page('/unlink', { id: accountId, csrf })).status).toBe(303)
      expect((await call('list_accounts')).accounts).toHaveLength(1)
      expect(
        (await client.callTool({ name: 'read_email', arguments: { accountId, emailId: 'm' } })).isError,
      ).toBeTrue()
      await s.page('/revoke-all', { csrf })
      expect(
        (await fetch(s.base + '/mcp', { headers: { Authorization: 'Bearer ' + token.access_token } })).status,
      ).toBe(401)
    } finally {
      await client.close()
    }
  }))
test('submission rejects mismatched recipients, removed aliases and duplicate requests', () =>
  fixture(async (s) => {
    const auth = await s.begin()
    await s.signIn()
    const token = await s.token(await s.consent(auth))
    const { client, call } = await s.mcp(token.access_token)
    try {
      const accountId = (await call('list_accounts')).accounts[0].accountId
      const input = {
        accountId,
        emailId: 'm',
        identityId: 'main',
        from: 'alice@example.test',
        subject: 'Hi',
        to: ['t@example.test'],
      }
      const attempt = (changes) =>
        client.callTool({ name: 'send_draft', arguments: { ...input, ...changes } })
      expect((await attempt({ bcc: ['extra@example.test'] })).isError).toBeTrue()
      expect((await attempt({ from: 'sales@example.test' })).isError).toBeTrue()
      s.state.alias = ''
      expect((await attempt({ identityId: 'alias' })).isError).toBeTrue()
      expect(s.state.submissions).toBe(0)
      await Promise.all([attempt({}), attempt({})])
      expect(s.state.submissions).toBe(1)
    } finally {
      await client.close()
    }
  }))
test('encrypted storage survives restart and refuses owner change, untrusted origins and HTTP', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jmap-test-'))
  try {
    const c = config({
      OWNER_USERNAME: 'user',
      PUBLIC_URL: 'https://mcp.example.test',
      ENCRYPTION_KEY: 'a'.repeat(64),
      DATABASE_PATH: join(dir, 'test.db'),
      JMAP_ORIGIN: 'https://mail.example.test',
      JMAP_CLIENT_ID: 'client',
    })
    const db = new Vault(c)
    db.put('test', 'credential', { token: 'top-secret-access-value' })
    db.close()
    expect(readFileSync(c.db).includes('top-secret-access-value')).toBeFalse()
    const restored = new Vault(c)
    expect(restored.take('test', 'credential').token).toBe('top-secret-access-value')
    expect(restored.get('test', 'credential')).toBeUndefined()
    restored.close()
    expect(() => new Vault({ ...c, owner: 'someone-else' })).toThrow()
    expect(() => allowed(c.providers[0], 'https://wrong.example.test/jmap')).toThrow()
    expect(() => allowed(c.providers[0], 'http://mail.example.test')).toThrow()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('individual ChatGPT profiles are stable, disjoint, and lose access on unlink', () =>
  fixture(async (s) => {
    const connect = async (id) => {
      const grant = await s.consent(await s.begin(), true, id)
      const tokens = await s.token(grant)
      return { tokens, grant, ...(await s.mcp(tokens.access_token)) }
    }
    await s.signIn()
    await s.signIn('bob')
    const [alice, bob] = s.accounts.list()
    const a = await connect(alice.id)
    const b = await connect(bob.id)
    try {
      const { tools } = await a.client.listTools()
      const tool = tools.find((t) => t._meta?.['openai/profile'] === true)
      expect(tool.name).toBe('get_profile')
      expect(tool.outputSchema.additionalProperties).toBe(false)
      const profile = await a.call('get_profile')
      expect(profile.email).toBe('alice@example.test')
      expect((await b.call('get_profile')).id).not.toBe(profile.id)
      expect((await a.call('list_accounts')).accounts.map((a) => a.username)).toEqual(['alice@example.test'])
      expect((await b.call('search_emails')).groups[0].accountId).toBe(bob.id)
      expect(
        (await a.client.callTool({ name: 'read_email', arguments: { accountId: bob.id, emailId: 'm' } }))
          .isError,
      ).toBeTrue()
      const refresh = await s.token({
        grant_type: 'refresh_token',
        refresh_token: a.tokens.refresh_token,
        client_id: a.grant.client_id,
      })
      const rotated = await s.mcp(refresh.access_token)
      try {
        expect(await rotated.call('get_profile')).toEqual(profile)
      } finally {
        await rotated.client.close()
      }
      await s.page('/unlink', { id: alice.id, csrf: (await s.page('/accounts')).csrf })
      await s.signIn('alice')
      const relinked = s.accounts.list().find((a) => a.username === alice.username)
      expect(relinked.id).not.toBe(alice.id)
      expect(relinked.profileId).toBe(profile.id)
      expect(
        (await fetch(s.base + '/mcp', { headers: { Authorization: 'Bearer ' + refresh.access_token } }))
          .status,
      ).toBe(401)
      expect((await b.call('get_profile')).email).toBe('bob@example.test')
    } finally {
      await a.client.close()
      await b.client.close()
    }
  }))
