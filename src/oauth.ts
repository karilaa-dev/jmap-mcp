import type { RequestHandler, Response } from 'express'
import type {
  OAuthServerProvider,
  AuthorizationParams,
} from '@modelcontextprotocol/sdk/server/auth/provider.js'
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js'
import type {
  OAuthClientInformationFull as Client,
  OAuthTokenRevocationRequest,
} from '@modelcontextprotocol/sdk/shared/auth.js'
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js'
import { type Config, scopes } from './config.ts'
import { chatGPTCallback, chatGPTClient, chatGPTClientId } from './chatgpt.ts'
import { now, random, Vault } from './vault.ts'

export type Consent = {
  clientId: string
  redirect: string
  state?: string
  challenge: string
  permissions: string[]
  resource: string
}
type Code = Consent & { target: string }
type Grant = Pick<Code, 'clientId' | 'permissions' | 'resource' | 'target'> & { family: string }
type Access = Grant & { expires: number }

export function cookieName(c: Config, key: string) {
  return (c.base.startsWith('https:') ? '__Host-' : '') + 'jmap_' + key
}
export function cookie(c: Config, res: Response, key: string, value: string, seconds: number) {
  res.cookie(cookieName(c, key), value, {
    maxAge: seconds * 1000,
    path: '/',
    httpOnly: true,
    secure: c.base.startsWith('https:'),
    sameSite: 'lax',
  })
}
export function chatGPT(uri: string) {
  return uri === chatGPTCallback || /^https:\/\/chatgpt\.com\/connector\/oauth\/[a-zA-Z0-9_-]+$/.test(uri)
}

// The SDK builds error redirects before our consent handler runs. Attach the
// same RFC 9207 issuer as complete() without changing internal redirects.
export function authorizationIssuer(issuer: string): RequestHandler {
  return (req, res, next) => {
    const location = res.location.bind(res)
    res.location = (address) => {
      if (!URL.canParse(address)) return location(address)
      const callback = new URL(address)
      if (!callback.searchParams.has('error')) return location(address)
      callback.searchParams.set('iss', issuer)
      const state = (req.method === 'POST' ? req.body : req.query)?.state
      if (typeof state === 'string') callback.searchParams.set('state', state)
      return location(callback.href)
    }
    next()
  }
}

// The SDK accepts extra credentials on public clients. Only "none" is
// negotiated for the ChatGPT document, even when it lists other methods.
export const checkClientMethod: RequestHandler = (req, res, next) => {
  const body = req.body
  if (
    body?.client_id === chatGPTClientId &&
    (req.headers.authorization !== undefined ||
      body.client_secret !== undefined ||
      body.client_assertion !== undefined ||
      body.client_assertion_type !== undefined)
  ) {
    res.status(400).json({ error: 'invalid_client' })
    return
  }
  next()
}

const refreshLife = 90 * 86400
export class OAuth implements OAuthServerProvider {
  readonly clientsStore: OAuthRegisteredClientsStore
  constructor(
    private c: Config,
    private db: Vault,
    resolveChatGPT = chatGPTClient(),
  ) {
    const allowed = (uri: string) => chatGPT(uri) || c.redirectUris.includes(uri)
    this.clientsStore = {
      getClient: (id) => {
        if (id === chatGPTClientId) return resolveChatGPT()
        const client = db.get<Client>('client', id)
        if (client?.redirect_uris.every(allowed)) return client
      },
      registerClient: (metadata) => {
        if (!metadata.redirect_uris.length || !metadata.redirect_uris.every(allowed))
          throw new InvalidClientMetadataError('Redirect URI is not on the allowlist')
        if (
          !['none', 'client_secret_post'].includes(
            metadata.token_endpoint_auth_method ?? 'client_secret_post',
          )
        )
          throw new InvalidClientMetadataError('Unsupported token endpoint authentication method')
        const client = { ...metadata, client_id: random(), client_id_issued_at: now() }
        db.put('client', client.client_id, client)
        return client
      },
    }
  }
  async authorize(client: Client, params: AuthorizationParams, res: Response) {
    if (params.resource?.href !== this.c.resource) throw new InvalidTargetError('Expected ' + this.c.resource)
    if (
      !/^[a-zA-Z0-9_-]{43}$/.test(params.codeChallenge) ||
      !client.redirect_uris.includes(params.redirectUri)
    )
      throw new InvalidRequestError('Invalid PKCE challenge or redirect URI')
    const permissions = params.scopes?.length ? params.scopes : scopes
    if (!permissions.includes('mail.read') || permissions.some((s) => !scopes.includes(s)))
      throw new InvalidScopeError('Unknown mail permission')
    const pending: Consent = {
      clientId: client.client_id,
      redirect: params.redirectUri,
      state: params.state,
      challenge: params.codeChallenge,
      permissions,
      resource: this.c.resource,
    }
    const handle = random()
    this.db.put('consent', handle, pending, 900)
    cookie(this.c, res, 'consent', handle, 900)
    res.redirect(303, '/accounts')
  }
  private exists(target: string) {
    return target === 'all' || (typeof target === 'string' && !!this.db.get('account', target))
  }
  complete(handle: string, allow: boolean, approved: string[], target: string) {
    if (allow && !this.exists(target)) throw new InvalidRequestError('Invalid account')
    const pending = this.db.take<Consent>('consent', handle)
    if (!pending) throw new InvalidRequestError('Consent expired')
    const url = new URL(pending.redirect)
    if (pending.state) url.searchParams.set('state', pending.state)
    url.searchParams.set('iss', this.c.base + '/')
    if (allow) {
      const code = random()
      const permissions = pending.permissions.filter((p) => approved.includes(p))
      this.db.put('code', code, { ...pending, permissions, target }, 90)
      url.searchParams.set('code', code)
    } else url.searchParams.set('error', 'access_denied')
    return url.href
  }
  async challengeForAuthorizationCode(client: Client, code: string) {
    const grant = this.db.get<Consent>('code', code)
    if (!grant || grant.clientId !== client.client_id) throw new InvalidGrantError('Invalid code')
    return grant.challenge
  }
  async exchangeAuthorizationCode(
    client: Client,
    code: string,
    _verifier?: string,
    redirect?: string,
    resource?: URL,
  ) {
    const grant = this.db.take<Code>('code', code)
    if (
      !grant ||
      !this.exists(grant.target) ||
      grant.clientId !== client.client_id ||
      redirect !== grant.redirect ||
      resource?.href !== grant.resource
    )
      throw new InvalidGrantError('Invalid code, redirect or resource')
    return this.issue({
      target: grant.target,
      clientId: grant.clientId,
      permissions: grant.permissions,
      resource: grant.resource,
      family: random(),
    })
  }
  private issue(grant: Grant) {
    const access_token = random(),
      refresh_token = random(),
      expires_in = 1800
    this.db.put('family', grant.family, true, refreshLife)
    this.db.put('access', access_token, { ...grant, expires: now() + expires_in }, expires_in)
    this.db.put('refresh', refresh_token, grant, refreshLife)
    return {
      access_token,
      refresh_token,
      expires_in,
      token_type: 'Bearer',
      scope: grant.permissions.join(' '),
    }
  }
  async exchangeRefreshToken(client: Client, token: string, requested?: string[], resource?: URL) {
    const grant = this.db.get<Grant>('refresh', token)
    if (
      !grant ||
      !this.exists(grant.target) ||
      grant.clientId !== client.client_id ||
      !this.db.get('family', grant.family)
    ) {
      const replay = this.db.get<Grant>('used', token)
      if (replay?.clientId === client.client_id) this.db.remove('family', replay.family)
      throw new InvalidGrantError('Invalid refresh token')
    }
    if (resource && resource.href !== grant.resource) throw new InvalidTargetError('Invalid resource')
    if (
      requested &&
      (!requested.includes('mail.read') || requested.some((s) => !grant.permissions.includes(s)))
    )
      throw new InvalidScopeError('Cannot widen permissions')
    this.db.remove('refresh', token)
    this.db.put('used', token, grant, refreshLife)
    return this.issue({ ...grant, permissions: requested ?? grant.permissions })
  }
  async verifyAccessToken(token: string) {
    const grant = this.db.get<Access>('access', token)
    if (
      !grant ||
      !this.exists(grant.target) ||
      grant.resource !== this.c.resource ||
      !this.db.get('family', grant.family) ||
      // CIMD is verified at authorization and token exchange. A valid bearer
      // grant must not depend on a network fetch for each MCP request.
      (grant.clientId !== chatGPTClientId && !(await this.clientsStore.getClient(grant.clientId)))
    )
      throw new InvalidTokenError('Access expired or revoked')
    return {
      token,
      extra: { target: grant.target, family: grant.family },
      clientId: grant.clientId,
      scopes: grant.permissions,
      resource: new URL(grant.resource),
      expiresAt: grant.expires,
    }
  }
  async revokeToken(client: Client, { token }: OAuthTokenRevocationRequest) {
    const grant = this.db.get<Grant>('access', token) ?? this.db.get<Grant>('refresh', token)
    if (grant?.clientId === client.client_id) this.db.remove('family', grant.family)
  }
  revokeAll() {
    for (const kind of ['mailSubscription', 'family', 'consent', 'code', 'refresh', 'access', 'used'])
      this.db.remove(kind)
  }
}
