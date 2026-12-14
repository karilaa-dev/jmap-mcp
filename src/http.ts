import { UserError } from './config.ts'

export async function readBytes(r: Response, limit = 8 * 1024 * 1024) {
  const chunks: Uint8Array[] = []
  let size = 0
  if (r.body)
    for await (const bytes of r.body) {
      size += bytes.length
      if (size > limit) throw new UserError('The response exceeds the size limit.')
      chunks.push(bytes)
    }
  return Buffer.concat(chunks)
}
