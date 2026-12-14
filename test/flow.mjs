import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { config } from '../src/config.ts'
import { createApp } from '../src/app.ts'
import { hash, random } from '../src/vault.ts'

export async function start(origin, port, resolveChatGPT, outbound) {
  port ??= await unusedPort()
  const base = 'http://127.0.0.1:' + port
  const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect'
  const c = config({
    PUBLIC_URL: base,
    JMAP_ORIGIN: origin,
    OWNER_USERNAME: 'alice@example.test',
    JMAP_CLIENT_ID: 'jmap-mcp',
    ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    DATABASE_PATH: ':memory:',
  })
  const service = await createApp(c, resolveChatGPT, outbound)
  const server = service.app.listen(port, '127.0.0.1')
  const jar = new Map()
  const page = async (path, fields) => {
    const res = await fetch(new URL(path, base), {
      method: fields ? 'POST' : 'GET',
      headers: {
        cookie: [...jar].map(([k, v]) => k + '=' + v).join('; '),
        ...(fields ? { origin: base } : {}),
      },
      body: fields ? new URLSearchParams(fields) : undefined,
      redirect: 'manual',
    })
    for (const value of res.headers.getSetCookie()) {
      const [k, v] = value.split(';')[0].split('=')
      jar.set(k, v)
    }
    const text = await res.text()
    return {
      status: res.status,
      location: res.headers.get('location'),
      text,
      csrf: text.match(/name="csrf" value="([^"]+)"/)?.[1],
    }
  }
  const register = async (uri = redirect, method = 'none') =>
    fetch(base + '/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: [uri],
        client_name: 'test',
        token_endpoint_auth_method: method,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    })
  const begin = async (scope = 'mail.read mail.write mail.send', clientId) => {
    clientId ??= (await (await register()).json()).client_id
    assert.ok(clientId)
    const verifier = random()
    const state = random()
    const params = {
      client_id: clientId,
      redirect_uri: redirect,
      resource: base + '/mcp',
      response_type: 'code',
      code_challenge: hash(verifier),
      code_challenge_method: 'S256',
      state,
      scope,
    }
    const auth = await page('/authorize?' + new URLSearchParams(params))
    assert.equal(auth.location, '/accounts', JSON.stringify(auth))
    return { params, verifier }
  }
  const login = async (loginServer, user) => {
    const account = await page('/accounts')
    const connect = await page('/connect', { csrf: account.csrf, provider: 'mail' })
    assert.equal(connect.status, 303, connect.text)
    const callback = await loginServer(new URL(connect.location), user)
    assert.equal(callback.origin, base)
    return page(callback)
  }
  const consent = async ({ params, verifier }, write = true, target = 'all') => {
    const account = await page('/accounts')
    assert.equal(account.status, 200)
    const fields = [
      ['csrf', account.csrf],
      ['decision', 'allow'],
      ['target', target],
    ]
    if (write) fields.push(['permissions', 'mail.send'], ['permissions', 'mail.write'])
    const r = await page('/consent', fields)
    assert.equal(r.status, 303, r.text)
    const url = new URL(r.location)
    assert.equal(url.searchParams.get('state'), params.state)
    assert.equal(url.searchParams.get('iss'), base + '/')
    return {
      grant_type: 'authorization_code',
      client_id: params.client_id,
      redirect_uri: redirect,
      resource: base + '/mcp',
      code: url.searchParams.get('code'),
      code_verifier: verifier,
    }
  }
  const token = async (fields) => {
    const res = await fetch(base + '/token', { method: 'POST', body: new URLSearchParams(fields) })
    return res.json()
  }
  const mcp = async (access) => {
    const client = new Client({ name: 'integration', version: '1' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
        requestInit: { headers: { Authorization: 'Bearer ' + access } },
      }),
    )
    const call = async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args })
      assert.ok(!r.isError, JSON.stringify(r.content))
      return r.structuredContent
    }
    return { client, call }
  }
  return {
    base,
    page,
    register,
    begin,
    login,
    consent,
    token,
    mcp,
    ...service,
    stop() {
      server.close()
      service.close()
    },
  }
}
export async function unusedPort() {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
  const port = server.port
  await server.stop(true)
  return port
}
