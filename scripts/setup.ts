import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
const file = await Bun.file(import.meta.dir + '/../.env.example').text()
if (await Bun.file('.env').exists()) throw Error('Файл .env уже существует. Он оставлен без изменений.')
writeFileSync('.env', file.replace('ENCRYPTION_KEY=', 'ENCRYPTION_KEY=' + randomBytes(32).toString('hex')), {
  flag: 'wx',
  mode: 0o600,
})
console.log('Ключ создан. Укажите свои PUBLIC_URL, OWNER_USERNAME и JMAP_ORIGIN в .env.')
