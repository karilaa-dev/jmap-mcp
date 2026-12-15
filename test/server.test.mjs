import { test, expect } from 'bun:test'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from '../src/config.ts'
import { chatGPTClient } from '../src/chatgpt.ts'
import { allowed, CORE, MAIL, SUBMIT } from '../src/mail.ts'
import { Vault, hash, random } from '../src/vault.ts'
import { hook, checkEvent, notificationReceiver, rpc, secret, waitUntil } from './events.mjs'
import { publicAddress, destination, publicRequest } from '../src/outbound.ts'
import { MailEvents } from '../src/events.ts'
import { start } from './flow.mjs'

// This fixture intentionally uses opaque non-email account IDs and overlapping
// email IDs. No external provider or ChatGPT credentials are needed.
async function fixture(run, resolveChatGPT) {
  const receiver = notificationReceiver()
  const codes = new Map(),
    tokens = new Map()
  const state = { alias: 'sales@example.test', refresh: 0, submissions: 0 }
  state.streams = []
  state.changes = []
  const push = (stream, frame) => stream.controller.enqueue(new TextEncoder().encode(frame))
  state.send = (changed, id = 'resumable', stream = state.streams.at(-1)) => {
    push(stream, 'event: state\r\nid: ' + id + '\r\nda')
    push(stream, 'ta: {"@type":"StateChange",\r\ndata: "changed":' + JSON.stringify(changed) + '}\r\n\r\n')
  }
  state.ping = () => push(state.streams.at(-1), ': keepalive\n\nevent: ping\ndata: {"interval":30}\n\n')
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
          eventSourceUrl:
            state.template === undefined
              ? base + '/stream?types={types}&closeafter={closeafter}&ping={ping}'
              : state.template || undefined,
          downloadUrl: base + '/download/{accountId}/{blobId}/{name}?type={type}',
        })
      if (path === '/stream') {
        const stream = {
          accountId,
          params: Object.fromEntries(new URL(req.url).searchParams),
          accept: req.headers.get('accept'),
          lastId: req.headers.get('last-event-id'),
          closed: false,
        }
        state.streams.push(stream)
        return new Response(
          new ReadableStream({
            start(controller) {
              stream.controller = controller
              push(stream, ': ready\n\n')
            },
            cancel() {
              stream.closed = true
            },
          }),
          { headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
        )
      }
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
              { id: 'in', role: 'inbox' },
              { id: 'd', role: 'drafts' },
              { id: 's', role: 'sent' },
            ],
          }
          break
        case 'Email/changes':
          state.changes.push(args.sinceState)
          if (state.pages?.[args.sinceState]) {
            const page = state.pages[args.sinceState]
            result = {
              oldState: args.sinceState,
              updated: [],
              destroyed: [],
              created: [],
              hasMoreChanges: false,
              ...page,
            }
            await state.pause
            break
          }
          if (state.errorOnce) {
            state.errorOnce = false
            return new Response(null, { status: 503 })
          }
          if (args.sinceState === 'invalid')
            return json({ methodResponses: [['error', { type: 'cannotCalculateChanges' }, tag]] })
          result = {
            oldState: args.sinceState,
            newState: state.mailState ?? 's0',
            hasMoreChanges: false,
            created: args.sinceState !== state.mailState && state.mailState ? ['m'] : [],
            updated: [],
            destroyed: [],
          }
          break
        case 'Email/get':
          if (state.mailState) {
            result = {
              state: state.mailState,
              list: args.ids.includes('m')
                ? [
                    {
                      id: 'm',
                      threadId: 't',
                      subject: '<script>alert(1)</script>',
                      mailboxIds: { in: true },
                      keywords: {},
                      from: [main],
                      receivedAt: '2026-11-01T00:00:00Z',
                    },
                  ]
                : [],
            }
            break
          }
          result = {
            state: 's0',
            list: [
              {
                id: 'm',
                blobId: state.blobId ?? 'raw-message',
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
  const service = await start(base, undefined, resolveChatGPT, receiver.post)
  const signIn = (login = 'alice', issuer = base) =>
    service.login(async (url) => {
      const code = random()
      const callback = new URL(url.searchParams.get('redirect_uri'))
      codes.set(code, { login, challenge: url.searchParams.get('code_challenge') })
      callback.search = new URLSearchParams({ code, state: url.searchParams.get('state'), iss: issuer })
      return callback
    }, login)
  try {
    await run({ ...service, signIn, state, receiver })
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
        draftVersion: (await call('read_email', { accountId, emailId: 'm' })).email.draftVersion,
        identityId: 'main',
        from: 'alice@example.test',
        subject: 'Hi',
        to: ['t@example.test'],
      }
      const attempt = (changes) =>
        client.callTool({ name: 'send_draft', arguments: { ...input, ...changes } })
      expect((await attempt({ bcc: ['extra@example.test'] })).isError).toBeTrue()
      expect((await attempt({ from: 'sales@example.test' })).isError).toBeTrue()
      s.state.blobId = 'message-with-different-body-or-attachment'
      expect((await attempt({})).isError).toBeTrue()
      s.state.blobId = undefined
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

const clientId = 'https://chatgpt.com/oauth/client.json'
const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect'
const document = {
  client_id: clientId,
  client_name: 'ChatGPT',
  redirect_uris: [redirect],
  grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer'],
  response_types: ['code'],
  token_endpoint_auth_method: 'private_key_jwt',
  token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
}

test('ChatGPT CIMD needs no registration, enforces PKCE and supports MCP, refresh and revocation', async () => {
  const requests = []
  const resolve = chatGPTClient(async (url, init) => {
    requests.push({ url, redirect: init.redirect })
    return Response.json(document, { headers: { 'Cache-Control': 'public, max-age=300' } })
  })
  await fixture(async (s) => {
    const auth = await (await fetch(s.base + '/.well-known/oauth-authorization-server')).json()
    expect(auth.client_id_metadata_document_supported).toBe(true)
    expect(auth.authorization_response_iss_parameter_supported).toBe(true)
    expect(auth.code_challenge_methods_supported).toEqual(['S256'])
    expect(auth.token_endpoint_auth_methods_supported).toContain('none')
    expect(auth.registration_endpoint).toBe(s.base + '/register')
    for (const suffix of ['', '/mcp']) {
      const resource = await (await fetch(s.base + '/.well-known/oauth-protected-resource' + suffix)).json()
      expect(resource.authorization_servers).toEqual([auth.issuer])
      expect(resource.resource).toBe(s.base + '/mcp')
      expect(resource.scopes_supported).toEqual(['mail.read', 'mail.write', 'mail.send'])
    }
    const start = await s.begin('mail.read', clientId)
    expect((await s.page('/accounts')).text).toContain('ChatGPT is requesting access')
    await s.signIn()
    const grant = await s.consent(start, false, s.accounts.list()[0].id)
    expect(grant.client_id).toBe(clientId)
    expect((await s.token({ ...grant, code_verifier: random() })).error).toBe('invalid_grant')
    expect((await s.token({ ...grant, client_assertion: 'unsupported' })).error).toBe('invalid_client')
    expect((await s.token({ ...grant, client_secret: 'unsupported' })).error).toBe('invalid_client')
    const first = await s.token(grant)
    expect(first.scope).toBe('mail.read')
    const second = await s.token({
      client_id: clientId,
      grant_type: 'refresh_token',
      refresh_token: first.refresh_token,
      resource: grant.resource,
    })
    expect(second.access_token).toBeString()
    const { client, call } = await s.mcp(second.access_token)
    try {
      expect((await client.listTools()).tools).toHaveLength(17)
      expect((await call('get_profile')).email).toBe('alice@example.test')
      expect((await call('list_accounts')).accounts).toHaveLength(1)
    } finally {
      await client.close()
    }
    const revoke = await s.page('/revoke', { client_id: clientId, token: second.refresh_token })
    expect(revoke.status).toBe(200)
    expect(
      (await fetch(s.base + '/mcp', { headers: { Authorization: 'Bearer ' + second.access_token } })).status,
    ).toBe(401)
    expect(s.db.list('client')).toHaveLength(0)
    expect(requests).toEqual([{ url: clientId, redirect: 'error' }])
  }, resolve)
})

test('CIMD validates the exact ChatGPT URL and callback, with the same issuer on denial and SDK errors', async () => {
  let requests = 0
  await fixture(
    async (s) => {
      const params = {
        client_id: clientId,
        redirect_uri: redirect,
        response_type: 'code',
        code_challenge: hash(random()),
        code_challenge_method: 'S256',
        resource: s.base + '/mcp',
        state: random(),
      }
      const request = (changes) => s.page('/authorize?' + new URLSearchParams({ ...params, ...changes }))
      for (const id of ['https://other.example.test/client.json', clientId + '?test', clientId + '#test']) {
        const result = await request({ client_id: id })
        expect(result.status).toBe(400)
        expect(result.location).toBeNull()
      }
      expect(requests).toBe(0)
      const wrong = await request({ redirect_uri: 'https://chatgpt.com/connector/oauth/other' })
      expect(wrong.status).toBe(400)
      expect(wrong.location).toBeNull()
      for (const result of [
        await request({ code_challenge_method: 'plain' }),
        await request({ resource: 'https://other.example.test/mcp' }),
        await s.page('/authorize', { ...params, scope: 'unknown' }),
      ]) {
        const url = new URL(result.location)
        expect(url.origin + url.pathname).toBe(redirect)
        expect(url.searchParams.getAll('iss')).toEqual([s.base + '/'])
        expect(url.searchParams.get('state')).toBe(params.state)
        expect(url.searchParams.has('error')).toBe(true)
        expect(url.searchParams.has('code')).toBe(false)
      }
      await request({})
      const denial = await s.page('/consent', { decision: 'deny', csrf: (await s.page('/accounts')).csrf })
      const url = new URL(denial.location)
      expect(url.searchParams.get('iss')).toBe(s.base + '/')
      expect(url.searchParams.get('error')).toBe('access_denied')
      expect(url.searchParams.get('state')).toBe(params.state)
    },
    chatGPTClient(async () => {
      requests++
      return Response.json(document)
    }),
  )
})

test('ChatGPT metadata failures are closed, bounded and never permanently cached', async () => {
  for (const response of [
    Response.json({ ...document, client_id: 'https://other.example.test/' }),
    Response.json({ ...document, redirect_uris: ['https://other.example.test/'] }),
    Response.json({ ...document, token_endpoint_auth_methods_supported: ['private_key_jwt'] }),
    Response.json({ ...document, client_name: '' }),
    Response.json({ ...document, client_secret: 'unexpected' }),
    Response.json({ ...document, extra: 'x'.repeat(17000) }),
    Response.redirect('https://other.example.test/'),
    new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } }),
  ]) {
    const resolve = chatGPTClient(async () => response)
    await expect(resolve()).rejects.toThrow('Could not verify')
  }
  let n = 0
  const resolve = chatGPTClient(async () => {
    n++
    if (n === 1) throw Error('timeout')
    return Response.json(document, { headers: { 'Cache-Control': 'no-store, max-age=300' } })
  })
  await expect(resolve()).rejects.toThrow('Could not verify')
  await Promise.all([resolve(), resolve()])
  expect(n).toBe(2)
  await resolve()
  expect(n).toBe(3)
})

test('confidential DCR clients still require the issued secret and can exchange codes', () =>
  fixture(async (s) => {
    const registration = await s.register(redirect, 'client_secret_post')
    expect(registration.status).toBe(201)
    const client = await registration.json()
    expect(client.client_secret).toBeString()
    const auth = await s.begin('mail.read', client.client_id)
    await s.signIn()
    const grant = await s.consent(auth, false)
    expect((await s.token(grant)).error).toBe('invalid_client')
    const token = await s.token({ ...grant, client_secret: client.client_secret })
    expect(token.access_token).toBeString()
  }))

test('file descriptors pass the ChatGPT schema, links require owner login, and read grants cannot edit', () =>
  fixture(async (s) => {
    const auth = await s.begin()
    await s.signIn()
    const grant = await s.consent(auth, false)
    const { client, call } = await s.mcp((await s.token(grant)).access_token)
    try {
      const { tools } = await client.listTools()
      for (const name of ['create_draft', 'update_draft', 'forward_email']) {
        const tool = tools.find((t) => t.name === name)
        expect(tool._meta['openai/fileParams']).toEqual(['files'])
        const file = tool.inputSchema.properties.files.items
        expect(file.required.sort()).toEqual(['download_url', 'file_id'])
        expect(Object.keys(file.properties).sort()).toEqual([
          'download_url',
          'file_id',
          'file_name',
          'mime_type',
        ])
        expect(tool.annotations.readOnlyHint).toBeFalse()
      }
      const accountId = s.accounts.list()[0].id
      const { email } = await call('read_email', { accountId, emailId: 'm' })
      const denied = await client.callTool({
        name: 'update_draft',
        arguments: { accountId, emailId: 'm', draftVersion: email.draftVersion, body: 'another body' },
      })
      expect(denied.isError).toBeTrue()
      expect(denied._meta['mcp/www_authenticate'][0]).toContain('mail.write')
      const file = await call('get_attachment', { accountId, emailId: 'm', blobId: 'blob', format: 'link' })
      for (const url of [email.url, file.downloadUrl]) {
        const res = await fetch(url, { redirect: 'manual' })
        expect(res.status).toBe(303)
        expect(res.headers.get('location')).toBe(
          '/accounts?returnTo=' + encodeURIComponent(new URL(url).pathname),
        )
      }
      expect((await s.page(file.downloadUrl)).text).toBe('fixture attachment')
      expect((await s.page(email.url + '/attachment/not-in-message')).status).toBe(400)
      expect((await s.page('/accounts?returnTo=https://example.test')).location).toBeNull()
      s.state.mailState = 's1'
      const view = await s.page(email.url)
      expect(view.text).toContain('&lt;script&gt;')
      expect(view.text).not.toContain('<script>')
    } finally {
      await client.close()
    }
  }))

test('new-mail events verify callbacks, filter accounts, rotate secrets, persist retries, and stop on unsubscribe or revoke', () =>
  fixture(async (s) => {
    await s.signIn()
    await s.signIn('bob')
    const [a, b] = s.accounts.list()
    const grant = await s.consent(await s.begin(), false, a.id)
    const tokens = await s.token(grant)
    const request = rpc(s.base, tokens.access_token)
    const init = await request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    })
    expect(init.result.capabilities.events).toEqual({})
    const { events } = (await request('events/list')).result
    expect(events[0].name).toBe('email.received')
    const sub = hook(a.id, 'alice@example.test')
    const subscribe = (params) => request('events/subscribe', params)
    const receiver = s.receiver.state
    for (const bad of [
      hook(b.id),
      { ...sub, delivery: { ...sub.delivery, secret: 'whsec_YQ==' } },
      { ...sub, delivery: { ...sub.delivery, url: 'http://127.0.0.1/' } },
      { ...sub, arguments: { accountId: a.id, unknown: true } },
    ])
      expect((await subscribe(bad)).error).toBeDefined()
    expect(receiver.checks).toBe(0)
    receiver.fail = true
    expect((await subscribe(sub)).error.code).toBe(-32015)
    expect(s.db.list('mailSubscription')).toHaveLength(0)
    receiver.fail = false
    const { result } = await subscribe(sub)
    expect(result.id).toStartWith('sub_')
    expect((await subscribe(sub)).result.id).toBe(result.id)
    expect(receiver.checks).toBe(2)
    const rotated = { ...sub, delivery: { ...sub.delivery, secret: secret() } }
    expect((await subscribe(rotated)).result.id).toBe(result.id)
    expect(receiver.checks).toBe(3)
    const ignored = hook(a.id, 'somebody-else@example.test')
    expect((await subscribe(ignored)).result.id).not.toBe(result.id)
    await waitUntil(() => s.state.changes.length >= 2)
    expect(s.state.streams).toHaveLength(1)
    expect(s.state.streams[0].params).toEqual({ types: 'Email', closeafter: 'no', ping: '30' })
    expect(s.state.streams[0].accept).toBe('text/event-stream')
    await Bun.sleep(30)
    const reads = s.state.changes.length
    s.state.mailState = 's1'
    s.state.ping()
    s.state.send({ b: { Email: 's1' }, a: { Mailbox: 's1' } })
    await Bun.sleep(60)
    expect(s.state.changes.length).toBe(reads)
    expect(receiver.events).toHaveLength(0)
    receiver.status = 503
    s.state.send({ a: { Email: 's1' } })
    await waitUntil(() => s.db.get('mailSubscription', result.id).queue[0]?.attempts === 1)
    expect(receiver.events).toHaveLength(1)
    const first = receiver.events[0]
    expect(first.payload.name).toBe('email.received')
    expect(first.payload.data).toEqual({
      accountId: a.id,
      emailId: 'm',
      threadId: 't',
      url: s.base + '/message/' + a.id + '/m',
    })
    checkEvent(first, result.id, sub.delivery.secret)
    checkEvent(first, result.id, rotated.delivery.secret)
    s.state.send({ a: { Email: 's1' } })
    expect(receiver.events).toHaveLength(1)
    const pending = s.db.get('mailSubscription', result.id)
    expect(pending.queue[0].attempts).toBe(1)
    const renewed = (await subscribe({ ...rotated, ttlMs: null })).result
    expect(renewed.refreshBefore).toBeNull()
    expect(s.db.get('mailSubscription', result.id).queue).toEqual(pending.queue)
    expect(s.db.get('mailSubscription', result.id).state).toBe('s1')
    receiver.status = 200
    await waitUntil(() => receiver.events.length === 2)
    expect(receiver.events[1].payload.eventId).toBe(first.payload.eventId)
    const unsubscribe = { ...sub, delivery: { ...sub.delivery, secret: undefined } }
    expect((await request('events/unsubscribe', unsubscribe)).result).toEqual({})
    expect((await request('events/unsubscribe', unsubscribe)).result).toEqual({})
    s.state.mailState = 's2'
    s.state.send({ a: { Email: 's2' } })
    await waitUntil(() => s.db.list('mailSubscription')[0].state === 's2')
    expect(receiver.events).toHaveLength(2)
    await subscribe(sub)
    await s.page('/revoke', { client_id: grant.client_id, token: tokens.refresh_token })
    await waitUntil(() => s.state.streams[0].closed)
    expect(s.db.list('mailSubscription')).toHaveLength(0)
    expect(receiver.events).toHaveLength(2)
  }))

async function monitor(s, options = {}) {
  await s.signIn()
  const [a] = s.accounts.list()
  const grant = await s.consent(await s.begin(), false, a.id)
  const token = await s.token(grant)
  const request = rpc(s.base, token.access_token)
  const sub = { ...hook(a.id), ...options }
  const { result } = await request('events/subscribe', sub)
  await waitUntil(() => s.state.changes.length === 1)
  const saved = () => s.db.get('mailSubscription', result.id)
  return { a, token, grant, sub, request, result, saved }
}

test('stream reconnect resumes at the durable checkpoint and drains every page even without another push', () =>
  fixture(async (s) => {
    const { saved } = await monitor(s)
    const { state, receiver } = s
    state.mailState = 's1'
    state.send({ a: { Email: 's1' } })
    await waitUntil(() => receiver.state.events.length === 1)
    state.streams[0].controller.close()
    state.mailState = 's3'
    state.pages = { s1: { newState: 's2', hasMoreChanges: true } }
    await waitUntil(() => receiver.state.events.length === 2)
    expect(state.streams[1].lastId).toBe('resumable')
    expect(state.changes).toEqual(['s0', 's0', 's1', 's2'])
    expect(saved().state).toBe('s3')
    state.send({ a: { Email: 's3' } })
    await Bun.sleep(40)
    expect(receiver.state.events).toHaveLength(2)
  }))

test('a state signal during an in-flight sync is retained and transient failures recover without a new event', () =>
  fixture(async (s) => {
    const { saved } = await monitor(s)
    const { state } = s
    state.pages = { s0: { newState: 's1' } }
    let resume
    state.pause = new Promise((resolve) => (resume = resolve))
    state.send({ a: { Email: 's1' } })
    await waitUntil(() => state.changes.length === 2)
    state.errorOnce = true
    state.mailState = 's2'
    state.send({ a: { Email: 's2' } })
    await Bun.sleep(20)
    resume()
    await waitUntil(() => saved().state === 's2')
    expect(s.receiver.state.events).toHaveLength(1)
    expect(state.changes).toEqual(['s0', 's0', 's1', 's1'])
  }))

test('subscription refresh preserves its identity after OAuth rotation and reports only this grant', () =>
  fixture(async (s) => {
    const { a, token, grant, sub, result, saved } = await monitor(s, { ttlMs: 90000 })
    expect(Date.parse(result.refreshBefore) - Date.now()).toBeLessThanOrEqual(90000)
    const refreshed = await s.token({
      client_id: grant.client_id,
      grant_type: 'refresh_token',
      refresh_token: token.refresh_token,
      resource: grant.resource,
    })
    const request = rpc(s.base, refreshed.access_token)
    const renewal = (await request('events/subscribe', { ...sub, ttlMs: undefined })).result
    expect(renewal.id).toBe(result.id)
    expect(Date.parse(renewal.refreshBefore) - Date.now()).toBeGreaterThan(29 * 86400000)
    const info = async (access) => {
      const { client, call } = await s.mcp(access)
      try {
        return (await call('list_accounts')).accounts[0].notifications
      } finally {
        await client.close()
      }
    }
    const current = await info(refreshed.access_token)
    expect(current.stream).toBe('connected')
    expect(current.subscriptions).toHaveLength(1)
    expect(current.subscriptions[0].filter).toBe('all')
    expect(current.subscriptions[0].lastRenewedAt).toBeString()
    const dashboard = await s.page('/accounts')
    expect(dashboard.text).toContain('Inbox alerts · connected')
    expect(dashboard.text).toContain('Last renewal')
    expect(dashboard.text).not.toContain(saved().url)
    expect(await (await fetch(s.base + '/accounts')).text()).not.toContain('Inbox alerts')

    expect(current.subscriptions[0].refreshBefore).toBe(renewal.refreshBefore)
    expect(JSON.stringify(current)).not.toContain(saved().secret)
    expect(JSON.stringify(current)).not.toContain(saved().url)
    const other = await s.token(await s.consent(await s.begin(), false, a.id))
    expect((await info(other.access_token)).subscriptions).toEqual([])
    const perpetual = (await request('events/subscribe', { ...sub, ttlMs: null })).result
    expect(perpetual.refreshBefore).toBeNull()
    expect(saved().expires).toBeNull()
    expect(s.state.streams).toHaveLength(1)
    s.db.remove('account', a.id)
    await waitUntil(() => s.state.streams[0].closed)
    expect(saved()).toBeUndefined()
  }))

test('startup restores the delivery queue, catches up offline changes and expires the last subscription', () =>
  fixture(async (s) => {
    const { saved } = await monitor(s)
    s.receiver.state.status = 503
    s.state.mailState = 's1'
    s.state.send({ a: { Email: 's1' } })
    await waitUntil(() => saved().queue[0]?.attempts === 1)
    s.events.close()
    const stored = saved()
    stored.expires = Math.floor(Date.now() / 1000) + 2
    stored.queue[0].retryAt = 0
    s.db.put('mailSubscription', stored.id, stored, 2)
    s.state.mailState = 's2'
    s.receiver.state.status = 200
    const restarted = new MailEvents(s.db, s.accounts, s.receiver.post)
    try {
      restarted.start()
      await waitUntil(() => s.receiver.state.events.length === 3)
      const [first, retry, next] = s.receiver.state.events
      expect(retry.payload.eventId).toBe(first.payload.eventId)
      expect(next.payload.eventId).not.toBe(first.payload.eventId)
      await waitUntil(() => s.state.streams[1].closed)
      expect(saved()).toBeUndefined()
    } finally {
      restarted.close()
    }
  }))

test('streams isolate accounts and stop independently on callback removal and unsubscribe', () =>
  fixture(async (s) => {
    await s.signIn()
    await s.signIn('bob')
    const [a, b] = s.accounts.list()
    const token = await s.token(await s.consent(await s.begin()))
    const request = rpc(s.base, token.access_token)
    const sub = hook(a.id)
    const other = hook(b.id)
    await request('events/subscribe', sub)
    await request('events/subscribe', other)
    await waitUntil(() => s.state.changes.length === 2)
    expect(s.state.streams).toHaveLength(2)
    const alice = s.state.streams.find((stream) => stream.accountId === 'a')
    const bob = s.state.streams.find((stream) => stream.accountId === 'b')
    s.state.mailState = 's1'
    s.receiver.state.status = 410
    s.state.send({ a: { Email: 's1' } }, 'a1', alice)
    await waitUntil(() => alice.closed)
    expect(s.db.list('mailSubscription').map((x) => x.accountId)).toEqual([b.id])
    s.receiver.state.status = 200
    s.state.send({ b: { Email: 's1' } }, 'b1', bob)
    await waitUntil(() => s.receiver.state.events.length === 2)
    expect(s.receiver.state.events.map((e) => e.payload.data.accountId)).toEqual([a.id, b.id])
    await request('events/unsubscribe', other)
    await waitUntil(() => bob.closed)
    expect(s.db.list('mailSubscription')).toHaveLength(0)
  }))

test('expired provider history is visible and a permanent delivery failure does not block later mail', () =>
  fixture(async (s) => {
    const { saved } = await monitor(s)
    const sub = saved()
    sub.state = 'invalid'
    s.db.put('mailSubscription', sub.id, sub, 300)
    s.state.mailState = 's1'
    s.state.send({ a: { Email: 's1' } })
    await waitUntil(() => saved()?.historyResetAt)
    expect(saved().state).toBe('s1')
    expect(s.receiver.state.events).toHaveLength(0)
    s.receiver.state.status = 413
    s.state.mailState = 's2'
    s.state.send({ a: { Email: 's2' } })
    await waitUntil(() => saved()?.failedAt)
    expect(saved().queue).toHaveLength(0)
    s.receiver.state.status = 200
    s.state.mailState = 's3'
    s.state.send({ a: { Email: 's3' } })
    await waitUntil(() => saved()?.deliveredAt)
    expect(s.receiver.state.events).toHaveLength(2)
  }))

test('subscriptions require an advertised EventSource on an allowed origin', () =>
  fixture(async (s) => {
    await s.signIn()
    const [a] = s.accounts.list()
    const token = await s.token(await s.consent(await s.begin()))
    for (const template of [null, 'https://untrusted.invalid/stream']) {
      s.state.template = template
      const res = await rpc(s.base, token.access_token)('events/subscribe', hook(a.id))
      expect(res.error.message).toContain('EventSource')
    }
    expect(s.receiver.state.checks).toBe(0)
    expect(s.state.streams).toHaveLength(0)
  }))

test('change checkpoints stay account-specific and signal expired server history', () =>
  fixture(async (s) => {
    await s.signIn()
    await s.signIn('bob')
    const [a, b] = s.accounts.list()
    const { client, call } = await s.mcp(
      (await s.token(await s.consent(await s.begin(), false))).access_token,
    )
    try {
      const changes = (cursor) => call('changes_since', { accountId: a.id, cursor })
      const initial = await changes()
      expect(initial.created).toEqual([])
      expect(
        (
          await client.callTool({
            name: 'changes_since',
            arguments: { accountId: b.id, cursor: initial.cursor },
          })
        ).isError,
      ).toBeTrue()
      s.state.mailState = 's1'
      const newMail = await changes(initial.cursor)
      expect(newMail.created).toEqual(['m'])
      expect((await changes(newMail.cursor)).created).toEqual([])
      const reset = await changes(a.id + '.invalid')
      expect(reset.resetRequired).toBeTrue()
      expect(reset.cursor).toBe(newMail.cursor)
    } finally {
      await client.close()
    }
  }))

test('outbound files and callbacks block private networks and insecure destinations', async () => {
  for (const address of [
    '127.0.0.1',
    '10.0.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '192.168.0.1',
    '::1',
    '::ffff:127.0.0.1',
    'fe80::1',
    '2001:db8::1',
    'fc00::1',
    '64:ff9b::1',
    '3fff::1',
  ])
    expect(publicAddress(address)).toBeFalse()
  for (const address of ['8.8.8.8', '2606:4700:4700::1111']) expect(publicAddress(address)).toBeTrue()
  for (const url of [
    'file:///not-a-url',
    'http://example.com',
    'https://user@example.com',
    'https://127.1/',
    'https://[::1]/',
    'https://example.com:8080',
    'https://example.com/#hidden',
  ])
    expect(() => destination(url)).toThrow()
  await expect(publicRequest('https://localhost/')).rejects.toThrow()
})
