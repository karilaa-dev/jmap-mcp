import { readFileSync } from 'node:fs'
import { z } from 'zod'

const https = z.url().refine((value) => {
  const u = new URL(value)
  return (
    !u.username &&
    !u.password &&
    !u.hash &&
    (u.protocol === 'https:' ||
      (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)))
  )
}, 'Expected HTTPS or loopback HTTP')
const origin = https
  .refine((value) => new URL(value).origin + '/' === new URL(value).href, 'Expected an origin without path')
  .transform((value) => new URL(value).origin)

const providerSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9_-]{1,48}$/),
    name: z.string().min(1),
    origin,
    clientId: z.string().min(1),
    clientSecret: z.string().min(1).optional(),
    authMethod: z.enum(['client_secret_post', 'client_secret_basic']).default('client_secret_post'),
    scope: z.string().default('urn:ietf:params:oauth:scope:mail offline_access'),
    sessionUrl: https.optional(),
    issuer: https.optional(),
    authorizationEndpoint: https.optional(),
    tokenEndpoint: https.optional(),
    allowedOrigins: z.array(origin).default([]),
  })
  .strict()
  .refine((p) => !!p.authorizationEndpoint === !!p.tokenEndpoint, 'Set both OAuth endpoints or use discovery')

export type Provider = z.infer<typeof providerSchema>
export function config(env: NodeJS.ProcessEnv = process.env) {
  const base = origin.parse(env.PUBLIC_URL)
  const owner = z.string().trim().min(1).parse(env.OWNER_USERNAME)
  if (!/^[0-9a-f]{64}$/i.test(env.ENCRYPTION_KEY ?? ''))
    throw Error('ENCRYPTION_KEY must be 32 random bytes in hex. See bun run setup.')
  const providers = z
    .array(providerSchema)
    .min(1)
    .parse(
      env.PROVIDERS_FILE
        ? JSON.parse(readFileSync(env.PROVIDERS_FILE, 'utf8'))
        : [
            {
              id: 'mail',
              name: env.JMAP_NAME ?? 'Stalwart',
              origin: env.JMAP_ORIGIN,
              clientId: env.JMAP_CLIENT_ID ?? 'jmap-mcp',
              clientSecret: env.JMAP_CLIENT_SECRET || undefined,
              scope: env.JMAP_SCOPE,
            },
          ],
    )
  if (new Set(providers.map((p) => p.id)).size !== providers.length) throw Error('Duplicate provider ID')
  const redirectUris = (env.MCP_REDIRECT_URIS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((uri) => https.parse(uri))
  return {
    base,
    owner,
    providers,
    redirectUris,
    resource: base + '/mcp',
    key: Buffer.from(env.ENCRYPTION_KEY!, 'hex'),
    db: env.DATABASE_PATH ?? 'data/mail.sqlite',
    host: env.HOST ?? '127.0.0.1',
    port: z.coerce
      .number()
      .int()
      .min(1)
      .max(65535)
      .parse(env.PORT ?? 3100),
  }
}
export type Config = ReturnType<typeof config>
export const scopes = ['mail.read', 'mail.write', 'mail.send']
export class UserError extends Error {}
export function explain(error: unknown) {
  return error instanceof UserError
    ? error.message
    : 'Could not reach the mail server. Check your connection and server settings.'
}
