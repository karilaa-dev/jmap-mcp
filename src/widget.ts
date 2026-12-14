import { App } from '@modelcontextprotocol/ext-apps'
declare const MANAGE_URL: string
const app = new App({ name: 'JMAP Mail', version: '0.1.0' })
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
      ? 'В настройках JMAP Mail выберите добавление аккаунта.'
      : 'После входа нажмите «Обновить».'
  } catch {
    status.textContent = 'Откройте панель в браузере ' + add.href
  }
})
type Linked = { username: string; error?: string; identities?: Array<{ email: string }> }
function paint(data?: Record<string, unknown>) {
  if (!Array.isArray(data?.accounts)) {
    status.textContent = 'Не удалось загрузить аккаунты.'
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
      aliases.textContent = account.error ?? 'Нет адресов отправителя'
    for (const { email } of account.identities ?? []) {
      const chip = document.createElement('span')
      chip.textContent = email
      aliases.append(chip)
    }
    details.append(login, aliases)
    row.append(avatar, details)
    list.append(row)
  }
  status.textContent = individual
    ? 'Добавить второй профиль можно в настройках JMAP Mail в ChatGPT.'
    : data.accounts.length
      ? ''
      : 'Подключите первый ящик.'
  const permissions = data.permissions as string[]
  document.querySelector('small')!.textContent = [
    'Чтение',
    permissions.includes('mail.write') ? 'Изменения' : '',
    permissions.includes('mail.send') ? 'Отправка' : '',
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
  status.textContent = 'Откройте панель аккаунтов в браузере.'
})
