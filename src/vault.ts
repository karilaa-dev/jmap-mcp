import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { Database } from 'bun:sqlite'
import type { Config } from './config.ts'

export const random = () => randomBytes(32).toString('base64url')
export const hash = (value: string) => createHash('sha256').update(value).digest('base64url')
export const now = () => Math.floor(Date.now() / 1000)

// Random bearer credentials are lookup keys only. The encrypted value is bound
// to its row, so swapping two accounts or changing an expiry breaks authentication.
export class Vault {
  private removeListeners = new Set<(kind: string) => void>()
  private db: Database
  private key: Buffer
  constructor(c: Config) {
    if (c.db !== ':memory:') mkdirSync(dirname(c.db), { recursive: true, mode: 0o700 })
    this.db = new Database(c.db)
    this.key = c.key
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS records (
        kind TEXT NOT NULL, id TEXT NOT NULL, expires INTEGER NOT NULL,
        value BLOB NOT NULL, PRIMARY KEY (kind,id)
      );
      CREATE INDEX IF NOT EXISTS ttl ON records(expires);`)
    const owner = JSON.stringify([c.base, c.owner, c.providers[0].origin, c.providers[0].id])
    const stored = this.get<string>('config', 'owner')
    if (stored && owner !== stored) throw Error('Owner or public URL changed. Use a separate database.')
    if (!stored) {
      this.put('config', 'owner', owner)
      this.put('config', 'aggregateProfile', random())
    }
    this.clean()
  }
  clean() {
    this.db.query('DELETE FROM records WHERE expires<=?').run(now())
  }
  close() {
    this.db.close()
  }
  put(kind: string, id: string, value: unknown, ttl?: number) {
    const expires = ttl ? now() + ttl : Number.MAX_SAFE_INTEGER
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce)
    const key = hash(id)
    cipher.setAAD(Buffer.from(JSON.stringify([kind, key, expires])))
    const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()])
    this.db
      .query(
        'INSERT INTO records VALUES(?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET expires=excluded.expires,value=excluded.value',
      )
      .run(kind, key, expires, Buffer.concat([nonce, cipher.getAuthTag(), body]))
  }
  private read<T>(kind: string, row: unknown): T {
    const { id, expires, value } = row as { id: string; expires: number; value: Uint8Array }
    const data = Buffer.from(value)
    const decipher = createDecipheriv('aes-256-gcm', this.key, data.subarray(0, 12))
    decipher.setAuthTag(data.subarray(12, 28))
    decipher.setAAD(Buffer.from(JSON.stringify([kind, id, expires])))
    return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString())
  }
  get<T>(kind: string, id: string): T | undefined {
    const row = this.db
      .query('SELECT * FROM records WHERE kind=? AND id=? AND expires>?')
      .get(kind, hash(id), now())
    if (row) return this.read<T>(kind, row)
  }
  list<T>(kind: string): T[] {
    return this.db
      .query('SELECT * FROM records WHERE kind=? AND expires>? ORDER BY rowid')
      .all(kind, now())
      .map((row) => this.read<T>(kind, row))
  }
  expiresAt(kind: string, id: string) {
    const row = this.db
      .query('SELECT expires FROM records WHERE kind=? AND id=? AND expires>?')
      .get(kind, hash(id), now()) as { expires: number } | null
    return row?.expires
  }
  onRemove(listener: (kind: string) => void) {
    this.removeListeners.add(listener)
    return () => this.removeListeners.delete(listener)
  }
  remove(kind: string, id?: string) {
    if (id === undefined) this.db.query('DELETE FROM records WHERE kind=?').run(kind)
    else this.db.query('DELETE FROM records WHERE kind=? AND id=?').run(kind, hash(id))
    for (const listener of this.removeListeners) listener(kind)
  }
  take<T>(kind: string, id: string) {
    const row = this.db
      .query('DELETE FROM records WHERE kind=? AND id=? AND expires>? RETURNING *')
      .get(kind, hash(id), now())
    if (row) return this.read<T>(kind, row)
  }
}
