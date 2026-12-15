import { version } from '../package.json'
import { App } from '@modelcontextprotocol/ext-apps'
declare const MANAGE_URL: string
const app = new App({ name: 'JMAP Mail', version })
const list = document.querySelector('ul')!
const status = document.querySelector('p')!
const reload = document.querySelector('button')!
const add = document.querySelector('a')!
const settings = 'https://chatgpt.com/plugins'
let individual = false
add.href = MANAGE_URL
add.addEventListener('click', async (event) => {
  event.preventDefault()
  try {
    const opened = await app.openLink({ url: add.href })
    if (opened.isError) throw Error()
    status.textContent = individual
      ? 'Select Add account in the JMAP Mail settings.'
      : 'After signing in, select Refresh.'
  } catch {
    status.textContent = 'Open this link in your browser to continue. ' + add.href
  }
})
type Linked = {
  notifications?: { stream: string }
  username: string
  error?: string
  identities?: Array<{ email: string }>
}
function paint(data?: Record<string, unknown>) {
  if (!Array.isArray(data?.accounts)) {
    status.textContent = 'Could not load accounts.'
    return
  }
  individual = data.mode === 'individual'
  add.href = individual ? settings : MANAGE_URL
  list.replaceChildren()
  for (const account of data.accounts as Linked[]) {
    const row = document.createElement('li')
    const avatar = document.createElement('i')
    avatar.setAttribute('aria-hidden', 'true')
    avatar.textContent = account.username.charAt(0).toUpperCase()
    const details = document.createElement('div')
    const login = document.createElement('strong')
    login.textContent = account.username
    const aliases = document.createElement('div')
    if (account.error || !account.identities?.length)
      aliases.textContent = account.error ?? 'No sender addresses available'
    for (const { email } of account.identities ?? []) {
      const chip = document.createElement('span')
      chip.textContent = email
      aliases.append(chip)
    }
    details.append(login, aliases)
    if (account.notifications) {
      const alerts = document.createElement('small')
      const stream = account.notifications.stream
      alerts.textContent =
        stream === 'inactive' ? 'Inbox alerts are off for this connection' : 'Inbox alerts · ' + stream
      details.append(alerts)
    }
    row.append(avatar, details)
    list.append(row)
  }
  status.textContent = individual
    ? 'To add another profile, open the JMAP Mail settings in ChatGPT.'
    : data.accounts.length
      ? ''
      : 'Connect your first email account.'
  const permissions = data.permissions as string[]
  document.querySelector('small')!.textContent = [
    'Read',
    permissions.includes('mail.write') ? 'Write' : '',
    permissions.includes('mail.send') ? 'Send' : '',
  ]
    .filter(Boolean)
    .join(' · ')
}
app.ontoolresult = (r) => paint(r.structuredContent)
reload.onclick = async () => {
  reload.disabled = true
  try {
    paint((await app.callServerTool({ name: 'list_accounts', arguments: {} })).structuredContent)
  } catch {
    paint()
  } finally {
    reload.disabled = false
  }
}
app.connect().catch(() => {
  status.textContent = 'Open the account settings in your browser.'
})
