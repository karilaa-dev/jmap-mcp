import { readBytes } from './http.ts'
import { z } from 'zod'
import { type Config, type Provider, UserError } from './config.ts'
import { hash, now, random, Vault } from './vault.ts'

export const fileLimit = 25 * 1024 * 1024
export const CORE = 'urn:ietf:params:jmap:core',
  MAIL = 'urn:ietf:params:jmap:mail',
  SUBMIT = 'urn:ietf:params:jmap:submission'
const sessionSchema = z.object({
  username: z.string().min(1),
  apiUrl: z.string(),
  eventSourceUrl: z.string().nullish(),
  uploadUrl: z.string().optional(),
  downloadUrl: z.string().optional(),
  primaryAccounts: z.record(z.string(), z.string()),
  accounts: z.record(
    z.string(),
    z.object({
      name: z.string(),
      isReadOnly: z.boolean(),
      accountCapabilities: z.record(z.string(), z.unknown()),
    }),
  ),
  capabilities: z.record(z.string(), z.unknown()),
})
type Session = z.infer<typeof sessionSchema>
type Tokens = { access: string; refresh?: string; expires: number }
type Endpoints = { issuer: string; authorize: string; token: string; requireIssuer: boolean }
export type Login = { provider: string; verifier: string; endpoints: Endpoints }
export type Account = {
  id: string
  profileId: string
  provider: string
  origin: string
  username: string
  accountId: string
  tokens: Tokens
  tokenEndpoint: string
}
export type Identity = { id: string; email: string; name: string }
export type Mailbox = {
  id: string
  name: string
  role: string | null
  parentId: string | null
  totalEmails: number
  unreadEmails: number
}
type Json = Record<string, unknown>

export function allowed(provider: Provider, address: string) {
  const url = new URL(address, provider.origin)
  if (
    url.username ||
    url.password ||
    url.hash ||
    ![provider.origin, ...provider.allowedOrigins].includes(url.origin)
  )
    throw new UserError('The mail server returned a URL outside the list of allowed origins.')
  return url
}
async function request(p: Provider, address: string, init: RequestInit = {}, follow = false) {
  const signal = init.signal ?? AbortSignal.timeout(15000)
  let url = allowed(p, address)
  for (let hop = 0; hop <= 4; hop++) {
    const r = await fetch(url, { ...init, signal, redirect: 'manual' })
    const location = r.headers.get('location')
    if (!follow || ![301, 302, 303, 307, 308].includes(r.status) || !location) return r
    await r.body?.cancel()
    url = allowed(p, new URL(location, url).href)
  }
  throw new UserError('Too many redirects during JMAP discovery.')
}
async function json(r: Response) {
  if (!r.ok) {
    await r.body?.cancel()
    if (r.status === 401) throw new UserError('Sign in to your email account again.')
    throw new UserError(`The mail server returned HTTP ${r.status}.`)
  }
  return JSON.parse((await readBytes(r)).toString())
}
export async function beginLogin(c: Config, p: Provider, state: string, link: boolean) {
  const issuer = p.issuer ?? p.origin
  let endpoints: Endpoints
  if (p.authorizationEndpoint && p.tokenEndpoint) {
    endpoints = { issuer, authorize: p.authorizationEndpoint, token: p.tokenEndpoint, requireIssuer: false }
  } else {
    const u = new URL(issuer)
    const discovery = new URL(
      '/.well-known/oauth-authorization-server' + (u.pathname === '/' ? '' : u.pathname),
      u,
    )
    let response = await request(p, discovery.href, {}, true)
    if (response.status === 404)
      response = await request(p, issuer.replace(/\/$/, '') + '/.well-known/openid-configuration', {}, true)
    const meta = await json(response)
    if (
      meta.issuer !== issuer ||
      typeof meta.authorization_endpoint !== 'string' ||
      typeof meta.token_endpoint !== 'string'
    )
      throw new UserError('Check the OAuth issuer and endpoint URLs in the provider settings.')
    endpoints = {
      issuer,
      authorize: meta.authorization_endpoint,
      token: meta.token_endpoint,
      requireIssuer: meta.authorization_response_iss_parameter_supported === true,
    }
  }
  allowed(p, endpoints.token)
  const url = allowed(p, endpoints.authorize)
  const verifier = random()
  for (const [k, v] of Object.entries({
    response_type: 'code',
    client_id: p.clientId,
    redirect_uri: c.base + '/oauth/callback',
    scope: p.scope,
    state,
    code_challenge_method: 'S256',
    code_challenge: hash(verifier),
  })) {
    if (v) url.searchParams.set(k, v)
  }
  if (link) url.searchParams.set('prompt', 'select_account login')
  return { url: url.href, login: { provider: p.id, verifier, endpoints } }
}
async function exchange(
  p: Provider,
  endpoint: string,
  params: Record<string, string>,
  previous?: string,
): Promise<Tokens> {
  const headers = new Headers({ Accept: 'application/json' })
  const body = new URLSearchParams(params)
  if (p.clientSecret && p.authMethod === 'client_secret_basic') {
    const form = (s: string) => new URLSearchParams({ v: s }).toString().slice(2)
    headers.set(
      'Authorization',
      'Basic ' + Buffer.from(form(p.clientId) + ':' + form(p.clientSecret)).toString('base64'),
    )
  } else {
    body.set('client_id', p.clientId)
    if (p.clientSecret) body.set('client_secret', p.clientSecret)
  }
  const r = await request(p, endpoint, { method: 'POST', headers, body })
  if ([400, 401, 403].includes(r.status))
    throw new UserError(
      'The mail server rejected the OAuth request. Check the client ID and callback URL, then sign in again.',
    )
  const token = z
    .object({
      access_token: z.string().min(1),
      token_type: z.string().regex(/^Bearer$/i),
      expires_in: z.coerce.number().positive().optional(),
      refresh_token: z.string().min(1).optional(),
    })
    .parse(await json(r))
  return {
    access: token.access_token,
    refresh: token.refresh_token ?? previous,
    expires: token.expires_in ? now() + token.expires_in : Number.MAX_SAFE_INTEGER,
  }
}
async function session(p: Provider, token: string) {
  const response = await request(
    p,
    p.sessionUrl ?? '/.well-known/jmap',
    { headers: { Authorization: 'Bearer ' + token } },
    true,
  )
  if (response.status === 401) return undefined
  const s = sessionSchema.parse(await json(response))
  allowed(p, s.apiUrl)
  const primary = s.primaryAccounts[MAIL]
  if (!primary || !s.accounts[primary]?.accountCapabilities[MAIL])
    throw new UserError('This login has no primary JMAP Mail account.')
  return s
}

export class JmapError extends UserError {
  constructor(
    method: string,
    readonly reason: string,
  ) {
    super(method + ' failed (' + reason + ').')
  }
}

export class Mail {
  constructor(
    readonly provider: Provider,
    readonly account: Account,
    readonly session: Session,
    readonly base: string,
  ) {}
  get canSubmit() {
    return !!(
      this.session.capabilities[SUBMIT] &&
      this.session.accounts[this.account.accountId].accountCapabilities[SUBMIT]
    )
  }
  get readOnly() {
    return this.session.accounts[this.account.accountId].isReadOnly
  }
  private get authorization() {
    return 'Bearer ' + this.account.tokens.access
  }
  async call<T>(name: string, args: Json): Promise<T> {
    const submission = name.startsWith('Identity/') || name.startsWith('EmailSubmission/')
    if (submission && !this.canSubmit)
      throw new UserError('The server does not advertise JMAP Submission for this account.')
    const payload = {
      using: submission ? [CORE, MAIL, SUBMIT] : [CORE, MAIL],
      methodCalls: [[name, { ...args, accountId: this.account.accountId }, 'm']],
    }
    const data = await json(
      await request(this.provider, this.session.apiUrl, {
        method: 'POST',
        headers: { Authorization: this.authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    )
    const [method, value] = data.methodResponses[0]
    if (method !== name || value.accountId !== this.account.accountId) {
      const reason = String(value.type ?? 'invalidResponse')
        .replace(/[^a-zA-Z]/g, '')
        .slice(0, 60)
      throw new JmapError(name, reason)
    }
    return value
  }
  eventSourceUrl() {
    const template = this.session.eventSourceUrl
    if (!template) throw new UserError('The mail server does not advertise JMAP EventSource.')
    const params: Record<string, string> = { types: 'Email', closeafter: 'no', ping: '30' }
    const url = template.replace(/\{(types|closeafter|ping)\}/g, (_, key) => params[key])
    return allowed(this.provider, url).href
  }
  async eventStream(signal: AbortSignal, lastId?: string) {
    const response = await request(
      this.provider,
      this.eventSourceUrl(),
      {
        signal,
        headers: {
          Authorization: this.authorization,
          Accept: 'text/event-stream',
          'Cache-Control': 'no-cache',
          ...(lastId ? { 'Last-Event-ID': lastId } : {}),
        },
      },
      true,
    )
    if (
      response.status !== 200 ||
      !response.body ||
      response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'text/event-stream'
    ) {
      await response.body?.cancel()
      throw new UserError('Could not open the JMAP event stream.')
    }
    return response.body
  }
  async mailboxes() {
    return (
      await this.call<{ list: Mailbox[] }>('Mailbox/get', {
        ids: null,
        properties: ['id', 'name', 'role', 'parentId', 'totalEmails', 'unreadEmails'],
      })
    ).list
  }
  async identities() {
    if (!this.canSubmit) return []
    return (
      await this.call<{ list: Identity[] }>('Identity/get', {
        ids: null,
        properties: ['id', 'name', 'email'],
      })
    ).list
  }
  messageUrl(emailId: string) {
    return this.base + '/message/' + this.account.id + '/' + encodeURIComponent(emailId)
  }
  get uploadLimit() {
    const core = this.session.capabilities[CORE] as { maxSizeUpload?: number }
    const advertised = core?.maxSizeUpload
    return typeof advertised === 'number' && Number.isSafeInteger(advertised) && advertised >= 0
      ? Math.min(advertised, fileLimit)
      : fileLimit
  }
  async upload(bytes: Buffer<ArrayBuffer>, type: string) {
    const template = this.session.uploadUrl
    if (!template) throw new UserError('The mail server did not provide an uploadUrl.')
    if (this.readOnly) throw new UserError('This account is read-only.')
    if (bytes.length > this.uploadLimit) throw new UserError('The file exceeds the server upload limit.')
    const url = template.replaceAll('{accountId}', encodeURIComponent(this.account.accountId))
    const response = await request(this.provider, url, {
      method: 'POST',
      headers: { Authorization: this.authorization, 'Content-Type': type },
      body: bytes,
    })
    const uploaded = await json(response)
    if (
      uploaded.accountId !== this.account.accountId ||
      uploaded.size !== bytes.length ||
      typeof uploaded.blobId !== 'string' ||
      !uploaded.blobId
    )
      throw new UserError('The mail server did not confirm the complete file upload.')
    return uploaded.blobId as string
  }
  async attachment(blobId: string) {
    const template = this.session.downloadUrl
    if (!template) throw new UserError('The server did not provide a downloadUrl.')
    const values: Record<string, string> = {
      accountId: this.account.accountId,
      blobId,
      type: 'application/octet-stream',
      name: 'attachment',
    }
    const url = template.replace(/\{(accountId|blobId|type|name)\}/g, (_, key) =>
      encodeURIComponent(values[key]),
    )
    const r = await request(this.provider, url, { headers: { Authorization: this.authorization } }, true)
    if (r.status !== 200) {
      await r.body?.cancel()
      throw new UserError('Could not download the attachment.')
    }
    return readBytes(r, fileLimit)
  }
}

export class Accounts {
  private refreshing = new Map<string, Promise<Account>>()
  constructor(
    private c: Config,
    private db: Vault,
  ) {}
  list() {
    return this.db.list<Account>('account')
  }
  // All tool calls, including direct lookups by ID, are scoped to the OAuth grant.
  view(target: string) {
    const bound = target === 'all' ? undefined : this.db.get<Account>('account', target)
    if (target !== 'all' && !bound) throw new UserError('This account has been disconnected.')
    return {
      profile: bound
        ? {
            id: bound.profileId,
            name: bound.username,
            ...(bound.username.includes('@') ? { email: bound.username } : {}),
          }
        : { id: this.db.get<string>('config', 'aggregateProfile'), nickname: 'All email accounts' },
      list: () => (bound ? [bound] : this.list()),
      open: async (id: string) => {
        if (bound && id !== bound.id)
          throw new UserError('This connection does not have access to that account.')
        return this.open(id)
      },
    }
  }
  provider(id: string) {
    const p = this.c.providers.find((p) => p.id === id)
    if (!p) throw new UserError('This provider has not been configured.')
    return p
  }
  async finish(login: Login, code: string, iss: unknown, owner: boolean) {
    const p = this.provider(login.provider)
    const { issuer, token, requireIssuer } = login.endpoints
    if ((requireIssuer || iss !== undefined) && issuer !== iss)
      throw new UserError('The OAuth issuer does not match the configured provider.')
    const tokens = await exchange(p, token, {
      grant_type: 'authorization_code',
      code,
      code_verifier: login.verifier,
      redirect_uri: this.c.base + '/oauth/callback',
    })
    const s = await session(p, tokens.access)
    if (!s) throw new UserError('The mail server rejected the access token.')
    const accountId = s.primaryAccounts[MAIL]
    const pin = this.db.get<string>('config', 'ownerAccount')
    if (owner && (p !== this.c.providers[0] || s.username !== this.c.owner || (pin && pin !== accountId)))
      throw new UserError('Sign in with the primary email account of the server owner.')
    if (owner && !pin) this.db.put('config', 'ownerAccount', accountId)
    const previous = this.list().find(
      (a) => a.provider === p.id && a.origin === p.origin && a.accountId === accountId,
    )
    // A reconnect keeps the profile identifier. Unlinking invalidates the
    // old connection ID so that earlier grants cannot regain access.
    const key = JSON.stringify([p.id, p.origin, accountId])
    const profileId = this.db.get<string>('profile', key) ?? random()
    this.db.put('profile', key, profileId)
    const a: Account = {
      profileId,
      provider: p.id,
      id: previous?.id ?? random(),
      origin: p.origin,
      accountId,
      username: s.username,
      tokens,
      tokenEndpoint: token,
    }
    if (!owner || !pin || previous) this.db.put('account', a.id, a)
    return a
  }
  private async refresh(a: Account, p: Provider): Promise<Account> {
    const current = this.db.get<Account>('account', a.id)
    if (!current) throw new UserError('This account has been disconnected.')
    if (current.tokens.access !== a.tokens.access) return current
    const pending = this.refreshing.get(a.id)
    if (pending) return pending
    const token = a.tokens.refresh
    if (!token) throw new UserError('Sign in to your email account again.')
    const job = exchange(p, a.tokenEndpoint, { grant_type: 'refresh_token', refresh_token: token }, token)
      .then((tokens) => {
        const latest = this.db.get<Account>('account', a.id)
        if (!latest) throw new UserError('This account has been disconnected.')
        if (latest.tokens.access !== a.tokens.access) return latest
        const updated = { ...a, tokens }
        this.db.put('account', a.id, updated)
        return updated
      })
      .finally(() => this.refreshing.delete(a.id))
    this.refreshing.set(a.id, job)
    return job
  }
  async open(id: string) {
    let a = this.db.get<Account>('account', id)
    if (!a) throw new UserError('Account not found. Refresh the account list.')
    const p = this.provider(a.provider)
    if (a.origin !== p.origin) throw new UserError('The provider URL has changed. Reconnect this account.')
    const expired = a.tokens.expires <= now() + 15
    if (expired) a = await this.refresh(a, p)
    let s = await session(p, a.tokens.access)
    if (!s && !expired) {
      a = await this.refresh(a, p)
      s = await session(p, a.tokens.access)
    }
    if (!s || s.primaryAccounts[MAIL] !== a.accountId || s.username !== a.username)
      throw new UserError('Sign in to your email account again.')
    return new Mail(p, a, s, this.c.base)
  }
}
