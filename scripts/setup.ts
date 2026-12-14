import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
const file = await Bun.file(import.meta.dir + '/../.env.example').text()
if (await Bun.file('.env').exists()) throw Error('.env already exists. No changes were made.')
writeFileSync('.env', file.replace('ENCRYPTION_KEY=', 'ENCRYPTION_KEY=' + randomBytes(32).toString('hex')), {
  flag: 'wx',
  mode: 0o600,
})
console.log('Encryption key generated. Set PUBLIC_URL, OWNER_USERNAME, and JMAP_ORIGIN in .env.')
