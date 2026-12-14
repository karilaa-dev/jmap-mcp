import { Router, type Request, type Response } from 'express'
import { parseCookie } from 'cookie'
import { rateLimit } from 'express-rate-limit'
import { type Config, explain, UserError } from './config.ts'
import { type Login, Accounts, beginLogin } from './mail.ts'
import { type Consent, OAuth, cookie, cookieName, chatGPT } from './oauth.ts'
import { Vault, hash, random } from './vault.ts'

const escape = (s: string) =>
  s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
function page(heading: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${heading} · JMAP Mail</title><link rel="icon" href="/icon.svg"><link rel="stylesheet" href="/mail.css"></head>
    <body><main><header><img src="/icon.svg" alt="" width="36" height="36">JMAP Mail</header>
    <h1>${heading}</h1>${body}</main></body></html>`
}
type Flow = { login: Login; browser: string; owner: boolean; session?: string }
export function pages(c: Config, db: Vault, accounts: Accounts, oauth: OAuth) {
  const router = Router()
  const get = (req: Request, key: string) => parseCookie(req.headers.cookie ?? '')[cookieName(c, key)] ?? ''
  const session = (req: Request) => (db.get('session', get(req, 'session')) ? get(req, 'session') : '')
  const csrf = (req: Request, browser: string) =>
    hash([browser, get(req, 'session'), get(req, 'consent')].join('.'))
  const fail = (res: Response, error: unknown) =>
    res
      .status(400)
      .send(
        page(
          'Unable to continue',
          `<p role="alert">${escape(explain(error))}</p><a href="/accounts">Back to accounts</a>`,
        ),
      )
  router.get('/', (_req, res) => res.redirect('/accounts'))
  router.get(['/accounts', '/accounts/add'], async (req, res) => {
    const active = session(req)
    const handle = get(req, 'consent')
    const pending = db.get<Consent>('consent', handle)
    const browser = get(req, 'browser') || random()
    cookie(c, res, 'browser', browser, 3600)
    const hidden = `<input type="hidden" name="csrf" value="${csrf(req, browser)}">`
    const form = (path: string, content: string, label: string) =>
      `<form method="post" action="/${path}" aria-label="${escape(label)}">${hidden}${content}</form>`
    const add = (index: number, label: string) =>
      form(
        'connect',
        `<button name="provider" value="${escape(c.providers[index].id)}">${escape(label)} <span aria-hidden="true">↗</span></button>`,
        label,
      )
    const client = pending && (chatGPT(pending.redirect) ? 'ChatGPT' : escape(new URL(pending.redirect).host))
    const cancel = pending
      ? form('consent', '<button class="quiet" name="decision" value="deny">Cancel</button>', 'Cancel')
      : ''
    if (!active) {
      res.send(
        page(
          'Owner sign-in',
          `<p>${client ? client + ' is requesting access to your email. ' : ''}Sign in with your primary email account. Your password stays with your mail provider.</p>
       ${add(0, 'Sign in with ' + c.providers[0].name)}${cancel}<footer>${escape(new URL(c.providers[0].origin).host)}</footer>`,
        ),
      )
      return
    }
    const linked = accounts.list()
    const items = await Promise.all(
      linked.map(async (a) => {
        let addresses: string
        try {
          const mail = await accounts.open(a.id)
          const identities = await mail.identities()
          addresses = identities.length
            ? identities.map((i) => `<span class="alias">${escape(i.email)}</span>`).join('')
            : 'No sender addresses available'
        } catch (e) {
          addresses = escape(explain(e))
        }
        return `<li><div class="row"><strong>${escape(a.username)}</strong><small>${escape(new URL(a.origin).host)}</small></div><div class="aliases">${addresses}</div>
        <details><summary>Disconnect</summary><p>All connected clients will lose access to this account. Your email will stay on the mail server.</p>
        ${form('unlink', `<button class="danger" name="id" value="${a.id}">Disconnect account</button>`, 'Disconnect ' + a.username)}</details></li>`
      }),
    )
    const connect = c.providers
      .map((p, i) => add(i, c.providers.length === 1 ? 'Add account' : 'Add account with ' + p.name))
      .join('')
    const options = linked
      .map(
        (a) =>
          `<label><input type="radio" name="target" value="${a.id}" ${linked.length === 1 ? 'checked' : ''} required><span>${escape(a.username)}<small>${escape(new URL(a.origin).host)}</small></span></label>`,
      )
      .join('')
    const permit = pending
      ? `<section><h2>Grant access to ${client}</h2><p>Choose an account and permissions. Select a single account to give it a separate profile in ChatGPT.</p>
      ${form(
        'consent',
        `<fieldset><legend>Accounts for this connection</legend>${options}
      <label><input type="radio" name="target" value="all" required><span>All accounts<small>These permissions will also apply to accounts you add later.</small></span></label></fieldset>
      <fieldset><legend>Permissions</legend>${pending.permissions.map((s) => `<label><input type="checkbox" name="permissions" value="${s}" ${s === 'mail.read' ? 'checked disabled' : ''}>${s === 'mail.read' ? 'Search and read email and attachments' : s === 'mail.write' ? 'Create drafts, move messages, mark them as read or unread, and add or remove stars' : 'Send email from saved drafts'}</label>`).join('')}</fieldset><button name="decision" value="allow">Allow access</button>`,
        'Email access',
      )}${cancel}</section>`
      : ''
    res.send(
      page(
        'Email accounts',
        `<p>Sign in to each account separately. JMAP Mail retrieves the available sender addresses from your mail server.</p>
       <ul role="list">${items.join('')}</ul>${connect}${permit}
       <footer>${form('logout', '<button class="quiet">Sign out of account settings</button>', 'Sign out')}
       <details><summary>Revoke MCP access</summary><p>ChatGPT and other clients will need your permission to reconnect.</p>${form('revoke-all', '<button class="danger">Revoke all permissions</button>', 'Revoke permissions')}</details></footer>`,
      ),
    )
  })
  router.get('/oauth/callback', async (req, res) => {
    try {
      const flow = typeof req.query.state === 'string' && db.take<Flow>('login', req.query.state)
      if (!flow || flow.browser !== get(req, 'browser') || (!flow.owner && flow.session !== session(req)))
        throw new UserError('This sign-in request has expired. Start again in the same browser.')
      if (typeof req.query.code !== 'string')
        throw new UserError('Sign-in was canceled or the mail server did not return an authorization code.')
      await accounts.finish(flow.login, req.query.code, req.query.iss, flow.owner)
      if (flow.owner) {
        const key = random()
        db.put('session', key, true, 3600)
        cookie(c, res, 'session', key, 3600)
      }
      res.redirect(303, '/accounts')
    } catch (e) {
      fail(res, e)
    }
  })
  router.post(
    ['/connect', '/unlink', '/consent', '/logout', '/revoke-all'],
    rateLimit({ windowMs: 60000, limit: 30 }),
    async (req, res) => {
      try {
        const browser = get(req, 'browser')
        if (
          !browser ||
          req.body?.csrf !== csrf(req, browser) ||
          (req.headers.origin && req.headers.origin !== c.base)
        )
          throw new UserError('Refresh the page and try again.')
        const active = session(req)
        if (req.path === '/connect') {
          const p = accounts.provider(req.body.provider)
          if (!active && p !== c.providers[0]) throw new UserError('Sign in as the server owner first.')
          const state = random()
          const { url, login } = await beginLogin(c, p, state, !!active)
          db.put('login', state, { login, browser, owner: !active, session: active }, 600)
          res.redirect(303, url)
          return
        }
        if (req.path === '/consent') {
          const allow = req.body.decision === 'allow'
          if (allow && !active) throw new UserError('Sign in as the server owner first.')
          const permissions = ['mail.read', ...[req.body.permissions].flat()]
          const redirect = oauth.complete(get(req, 'consent'), allow, permissions, req.body.target)
          cookie(c, res, 'consent', '', 0)
          res.redirect(303, redirect)
          return
        }
        if (!active) throw new UserError('Your session has expired.')
        if (req.path === '/unlink' && typeof req.body.id === 'string') db.remove('account', req.body.id)
        if (req.path === '/revoke-all') oauth.revokeAll()
        if (req.path === '/logout') {
          db.remove('session', active)
          cookie(c, res, 'session', '', 0)
        }
        res.redirect(303, '/accounts')
      } catch (e) {
        fail(res, e)
      }
    },
  )
  return router
}
