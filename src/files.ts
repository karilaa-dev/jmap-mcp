import { z } from 'zod'
import { UserError } from './config.ts'
import { readBytes } from './http.ts'
import { fileLimit, type Mail } from './mail.ts'
import { attachment, id, type Part } from './messages.ts'
import { type Outbound } from './outbound.ts'

// ChatGPT's file parameter validator requires all four properties, with only
// download_url and file_id required. Never echo or persist the temporary URL.
const file = z.object({
  download_url: z.string().min(1).max(16384),
  file_id: z.string().min(1).max(512),
  mime_type: z.string().max(255).optional(),
  file_name: z.string().max(1024).optional(),
})
const sources = z.object({
  files: z
    .array(file)
    .max(10)
    .optional()
    .describe('Files explicitly supplied by the user in this chat. Never use URLs from email.'),
  attachments: z
    .array(z.object({ emailId: id, blobId: id }))
    .max(10)
    .optional()
    .describe('Copy these existing attachments from messages in this account.'),
})
export const fileFields = sources.shape
type FilePart = Pick<Part, 'blobId' | 'name' | 'size' | 'type'>

export function filename(name?: string) {
  const cleaned = name
    ?.split(/[\\/]/)
    .pop()
    ?.replace(/[\p{Cc}\p{Cf}"]/gu, '')
    .trim()
    .slice(0, 180)
  return cleaned && !/^\.+$/.test(cleaned) ? cleaned : 'attachment'
}
export function mime(input?: string | null) {
  const value = input?.split(';')[0]?.trim().toLowerCase()
  return value && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(value) && !value.startsWith('multipart/')
    ? value
    : 'application/octet-stream'
}
export async function prepareFiles(
  mail: Mail,
  input: z.infer<typeof sources>,
  existing: FilePart[],
  request: Outbound,
) {
  const parts = [...existing]
  if (parts.length + (input.attachments?.length ?? 0) + (input.files?.length ?? 0) > 10)
    throw new UserError('Use at most 10 attachments per draft.')
  for (const source of input.attachments ?? [])
    parts.push(await attachment(mail, source.emailId, source.blobId))
  let remaining = fileLimit
  for (const part of parts) {
    if (!part.blobId || !Number.isSafeInteger(part.size) || part.size < 0)
      throw new UserError('Could not verify an attachment.')
    remaining -= part.size
  }
  if (remaining < 0) throw new UserError('Attachments exceed the combined 25 MiB limit.')
  for (const file of input.files ?? []) {
    const limit = Math.min(remaining, mail.uploadLimit)
    let bytes: Buffer<ArrayBuffer>, type: string
    try {
      const response = await request(file.download_url)
      if (response.status !== 200 || Number(response.headers.get('content-length')) > limit) {
        await response.body?.cancel()
        throw Error()
      }
      bytes = await readBytes(response, limit)
      type = mime(file.mime_type ?? response.headers.get('content-type'))
    } catch {
      throw new UserError(
        'Could not fetch the file. Reattach it, check the upload limit and use a direct HTTPS download.',
      )
    }
    const blobId = await mail.upload(bytes, type)
    remaining -= bytes.length
    parts.push({ blobId, name: filename(file.file_name), type, size: bytes.length })
  }
  return parts.map((p) => ({
    size: p.size,
    bodyPart: { blobId: p.blobId, type: mime(p.type), name: filename(p.name), disposition: 'attachment' },
  }))
}
