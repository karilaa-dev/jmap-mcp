import { createParser } from 'eventsource-parser'
import type { Accounts } from './mail.ts'
import { now } from './vault.ts'

// One authenticated SSE connection per linked account. The stream is only a
// wake-up signal. Email/changes, using each subscription's own persisted state,
// is authoritative even when the provider omits event IDs.
export class MailStream {
  status: 'connecting' | 'connected' | 'reconnecting' = 'connecting'
  connectedAt?: string
  lastChangeAt?: string
  private stopped = false
  private controller?: AbortController
  private reconnect?: ReturnType<typeof setTimeout>
  private resume?: { url: string; id: string }
  private failures = 0

  constructor(
    private manager: Accounts,
    private accountId: string,
    private wake: () => void,
  ) {}

  start() {
    void this.listen()
  }
  close() {
    this.stopped = true
    clearTimeout(this.reconnect)
    this.controller?.abort()
  }

  private async listen() {
    const controller = (this.controller = new AbortController())
    let timeout: ReturnType<typeof setTimeout> | undefined
    let refresh: ReturnType<typeof setTimeout> | undefined
    let rotating = false
    let idleMs = 90000
    const arm = () => {
      clearTimeout(timeout)
      timeout = setTimeout(() => controller.abort(), idleMs)
      timeout.unref()
    }
    try {
      const mail = await this.manager.open(this.accountId)
      if (this.stopped) return
      const url = mail.eventSourceUrl()
      if (this.resume?.url !== url) this.resume = undefined
      // Re-open through Accounts.open inside its token refresh window.
      const remaining = mail.account.tokens.expires - now() - 10
      if (remaining < 2147483) {
        refresh = setTimeout(
          () => {
            rotating = true
            controller.abort()
          },
          Math.max(1, remaining) * 1000,
        )
        refresh.unref()
      }
      arm()
      const body = await mail.eventStream(controller.signal, this.resume?.id)
      if (controller.signal.aborted) return
      this.status = 'connected'
      this.connectedAt = new Date().toISOString()
      // Open first, then close the gap between the saved checkpoint and this
      // connection. New state events arriving during catch-up schedule another pass.
      this.wake()
      const decoder = new TextDecoder()
      const parser = createParser({
        maxBufferSize: 256 * 1024,
        onError(error) {
          if (error.type === 'max-buffer-size-exceeded') throw error
        },
        onEvent: ({ event, data, id }) => {
          if (event === 'ping') {
            const interval = JSON.parse(data)?.interval
            if (Number.isSafeInteger(interval)) idleMs = Math.max(90, Math.min(interval, 300) * 3) * 1000
            return
          }
          if (event !== 'state') return
          const change = JSON.parse(data)
          if (id !== undefined) this.resume = /^[\x21-\x7e]{1,1024}$/.test(id) ? { url, id } : undefined
          if (typeof change?.changed?.[mail.account.accountId]?.Email !== 'string') return
          this.lastChangeAt = new Date().toISOString()
          this.wake()
        },
      })
      const opened = Date.now()
      for await (const chunk of body) {
        if (controller.signal.aborted) break
        if (Date.now() - opened > 10000) this.failures = 0
        parser.feed(decoder.decode(chunk, { stream: true }))
        arm()
      }
    } catch {
      // Never log an upstream error with a bearer token or a provider URL.
    } finally {
      controller.abort()
      clearTimeout(timeout)
      clearTimeout(refresh)
      if (!this.stopped) {
        this.status = 'reconnecting'
        if (!rotating && !this.failures)
          console.warn('JMAP event stream interrupted. Reconnecting with the saved checkpoint.')
        const delay = rotating
          ? 0
          : Math.min(60000, 1000 * 2 ** Math.min(6, this.failures++)) + Math.floor(Math.random() * 500)
        this.reconnect = setTimeout(() => this.start(), delay)
        this.reconnect.unref()
      }
    }
  }
}
