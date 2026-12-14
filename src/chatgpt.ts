import { ServerError } from '@modelcontextprotocol/sdk/server/auth/errors.js'
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js'
import { z } from 'zod'
import { readBytes } from './http.ts'
import { now } from './vault.ts'

export const chatGPTClientId = 'https://chatgpt.com/oauth/client.json'
export const chatGPTCallback = 'https://chatgpt.com/connector_platform_oauth_redirect'

const metadata = z.object({
  client_id: z.literal(chatGPTClientId),
  client_name: z.string().trim().min(1),
  redirect_uris: z.array(z.string().url()).refine((uris) => uris.includes(chatGPTCallback)),
  grant_types: z
    .array(z.string())
    .refine((types) => types.includes('authorization_code') && types.includes('refresh_token')),
  response_types: z.array(z.string()).refine((types) => types.includes('code')),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
  token_endpoint_auth_method: z.string().optional(),
  client_secret: z.never().optional(),
})

type FetchDocument = (url: string, options: RequestInit) => Promise<Response>

// Only the stable ChatGPT client is trusted for CIMD. Never fetch a URL supplied by a request.
export function chatGPTClient(fetchDocument: FetchDocument = fetch) {
  let cached: { client: OAuthClientInformationFull; expires: number } | undefined
  let pending: Promise<OAuthClientInformationFull> | undefined

  async function load(): Promise<OAuthClientInformationFull> {
    try {
      const response = await fetchDocument(chatGPTClientId, {
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      })
      const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
      if (response.status !== 200 || type !== 'application/json') {
        await response.body?.cancel()
        throw Error()
      }
      const doc = metadata.parse(JSON.parse((await readBytes(response, 16384)).toString()))
      // ChatGPT publishes a legacy JWT preference alongside the methods it supports.
      const methods = doc.token_endpoint_auth_methods_supported ?? [doc.token_endpoint_auth_method]
      if (!methods.includes('none')) throw Error()
      const client = {
        client_id: doc.client_id,
        client_name: doc.client_name,
        redirect_uris: [chatGPTCallback],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }
      const policy = response.headers.get('cache-control') ?? ''
      const maxAge = Number(policy.match(/(?:^|,)\s*max-age=(\d+)/i)?.[1] ?? 0)
      const age = Number(response.headers.get('age') ?? 0)
      const ttl = Math.min(300, maxAge - Math.max(0, age))
      if (ttl > 0 && !/no-store|no-cache/i.test(policy)) cached = { client, expires: now() + ttl }
      return client
    } catch {
      throw new ServerError('Could not verify the ChatGPT OAuth client metadata.')
    }
  }
  return async () => {
    if (cached && cached.expires > now()) return cached.client
    pending ??= load().finally(() => {
      pending = undefined
    })
    return pending
  }
}
