import { version } from '../package.json'
import { resolve } from 'node:path'
import express, { type ErrorRequestHandler } from 'express'
import { createOAuthMetadata, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js'
import { metadataHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/metadata.js'
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js'
import { type Config, scopes } from './config.ts'
import { Accounts } from './mail.ts'
import { authorizationIssuer, checkClientMethod, OAuth } from './oauth.ts'
import { chatGPTClient } from './chatgpt.ts'
import { Vault } from './vault.ts'
import { pages } from './pages.ts'
import { MailEvents } from './events.ts'
import { publicRequest } from './outbound.ts'
import { mcp } from './mcp.ts'

export async function createApp(c: Config, resolveChatGPT = chatGPTClient(), outbound = publicRequest) {
  const db = new Vault(c)
  const accounts = new Accounts(c, db)
  const events = new MailEvents(db, accounts, outbound)
  const oauth = new OAuth(c, db, resolveChatGPT)
  const app = express()
  app.disable('x-powered-by')
  // Only a directly attached local reverse proxy may supply the client address.
  app.set('trust proxy', 'loopback, linklocal, uniquelocal')
  app.use((_req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    })
    next()
  })
  app.get('/healthz', (_req, res) => res.json({ ok: true, version }))
  for (const asset of ['icon.svg', 'mail.css'])
    app.get('/' + asset, (_req, res) => res.sendFile(resolve(import.meta.dir, '../public', asset)))
  app.get('/.well-known/oauth-protected-resource', (_req, res) =>
    res.set('Access-Control-Allow-Origin', '*').json({
      resource: c.resource,
      authorization_servers: [c.base + '/'],
      scopes_supported: scopes,
      resource_name: 'JMAP Mail',
    }),
  )
  const authOptions = {
    provider: oauth,
    issuerUrl: new URL(c.base),
    resourceServerUrl: new URL(c.resource),
    resourceName: 'JMAP Mail',
    scopesSupported: scopes,
    clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
  }
  const metadata = {
    ...createOAuthMetadata(authOptions),
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    revocation_endpoint_auth_methods_supported: ['client_secret_post', 'none'],
  }
  app.use('/.well-known/oauth-authorization-server', metadataHandler(metadata))
  // Correlate edge events with the origin without recording URLs, credentials or mail.
  app.all(['/authorize', '/register', '/token', '/mcp'], (req, res, next) => {
    const ray = req.get('cf-ray')
    if (ray && /^[a-f0-9]{16}(?:-[a-z]{3})?$/i.test(ray)) {
      const path = req.path
      res.once('finish', () =>
        console.info(JSON.stringify({ ray, method: req.method, path, status: res.statusCode })),
      )
    }
    next()
  })
  app.use('/authorize', authorizationIssuer(metadata.issuer))
  app.post(['/token', '/revoke'], express.urlencoded({ extended: false }), checkClientMethod)
  app.use(mcpAuthRouter(authOptions))
  app.use(
    '/mcp',
    (req, res, next) => {
      const origin = req.get('Origin')
      if (origin && origin !== c.base && origin !== 'https://chatgpt.com') {
        res.sendStatus(403)
        return
      }
      next()
    },
    requireBearerAuth({
      verifier: oauth,
      expectedResource: new URL(c.resource),
      resourceMetadataUrl: c.base + '/.well-known/oauth-protected-resource/mcp',
    }),
  )
  app.post('/mcp', express.json({ limit: '1mb' }), await mcp(c, db, accounts, outbound, events))
  app.all('/mcp', (_req, res) => res.set('Allow', 'POST').sendStatus(405))
  app.use(express.urlencoded({ extended: false, limit: '16kb' }), pages(c, db, accounts, oauth))
  const handleError: ErrorRequestHandler = (error, _req, res, _next) => {
    if (res.headersSent) {
      res.end()
      return
    }
    res
      .status(error.status === 413 ? 413 : error.status === 400 ? 400 : 500)
      .json({ error: 'request_failed' })
  }
  app.use(handleError)
  const timer = setInterval(() => db.clean(), 600000)
  timer.unref()
  const monitor = setInterval(
    () => void events.tick().catch(() => console.warn('Could not check mail subscriptions.')),
    30000,
  )
  monitor.unref()
  return {
    app,
    db,
    accounts,
    events,
    close() {
      clearInterval(monitor)
      events.close()
      clearInterval(timer)
      db.close()
    },
  }
}
