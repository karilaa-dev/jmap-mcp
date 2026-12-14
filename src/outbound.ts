import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import ipaddr from 'ipaddr.js'
import { UserError } from './config.ts'

// These requests originate in client-supplied file references or subscriptions.
// Never use the mail provider's HTTP client, credentials, redirects or proxy.
export function publicAddress(address: string) {
  const ip = ipaddr.parse(address)
  return ip.range() === 'unicast' && (ip.kind() === 'ipv4' || (ip.toByteArray()[0] & 0xe0) === 0x20)
}

export function destination(value: string) {
  const url = new URL(value)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    value.includes('#') ||
    !url.hostname.includes('.') ||
    isIP(url.hostname) ||
    url.hostname.startsWith('[')
  )
    throw new UserError('A public HTTPS file or callback URL is required.')
  return url
}

export async function publicRequest(value: string, post?: { headers: Record<string, string>; body: string }) {
  const url = destination(value)
  const hostname = url.hostname
  const signal = AbortSignal.timeout(post ? 10000 : 30000)
  const addresses = await lookup(hostname, { all: true })
  if (!addresses.length || !addresses.every((a) => publicAddress(a.address)))
    throw new UserError('The destination is not a public address.')
  const address = addresses.find((a) => a.family === 4) ?? addresses[0]
  // Pin the validated address. Bun uses serverName for both SNI and certificate verification.
  url.hostname = address.family === 4 ? address.address : '[' + address.address + ']'
  return fetch(url, {
    method: post ? 'POST' : 'GET',
    headers: { ...post?.headers, Host: hostname },
    body: post?.body,
    redirect: 'error',
    proxy: false,
    keepalive: false,
    signal,
    tls: { serverName: hostname, rejectUnauthorized: true },
  })
}
export type Outbound = typeof publicRequest
