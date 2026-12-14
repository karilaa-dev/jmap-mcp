import { convert } from 'html-to-text'
import { z } from 'zod'
import { UserError } from './config.ts'
import { type Mail, type Mailbox, type Identity, fileLimit, JmapError } from './mail.ts'
import { hash } from './vault.ts'

export const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-zA-Z0-9_-]+$/)
export const searchSchema = z.object({
  text: z.string().max(1000).optional(),
  from: z.string().max(320).optional(),
  to: z.string().max(320).optional(),
  cc: z.string().max(320).optional(),
  bcc: z.string().max(320).optional(),
  body: z.string().max(1000).optional(),
  flagged: z.boolean().optional(),
  subject: z.string().max(500).optional(),
  inMailbox: id.optional(),
  unread: z.boolean().optional(),
  hasAttachment: z.boolean().optional(),
  after: z.iso.datetime().optional(),
  before: z.iso.datetime().optional(),
  position: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(40).default(10),
})
export const updateSchema = z.object({
  emailId: id,
  seen: z.boolean().optional(),
  flagged: z.boolean().optional(),
  moveToRole: z
    .enum(['inbox', 'archive', 'trash', 'junk'])
    .optional()
    .describe('Move to a single folder by role. Omit moveToMailboxId when using this.'),
  moveToMailboxId: id
    .optional()
    .describe('Replaces all current folders with this folder. Use list_mailboxes first.'),
})

export type Address = { email: string; name?: string }
export type Part = { partId: string; type: string; name?: string; blobId: string; size: number }
export type Message = {
  blobId: string
  size: number
  receivedAt: string
  inReplyTo?: string[]
  replyTo?: Address[]
  id: string
  threadId: string
  subject: string
  mailboxIds: Record<string, boolean>
  keywords: Record<string, boolean>
  messageId?: string[]
  references?: string[]
  from?: Address[]
  to?: Address[]
  cc?: Address[]
  bcc?: Address[]
  attachments?: Part[]
  textBody?: Part[]
  htmlBody?: Part[]
  bodyValues?: Record<string, { value: string; isTruncated: boolean }>
}
const summary = [
  'id',
  'threadId',
  'subject',
  'from',
  'to',
  'cc',
  'receivedAt',
  'sentAt',
  'preview',
  'hasAttachment',
  'keywords',
  'mailboxIds',
]
const fields = [
  ...summary,
  'blobId',
  'size',
  'bcc',
  'replyTo',
  'messageId',
  'inReplyTo',
  'references',
  'attachments',
]
export const role = (boxes: Mailbox[], name: string) => {
  const box = boxes.find((b) => b.role === name)
  if (!box) throw new UserError('The server did not report a folder with the role ' + name + '.')
  return box.id
}

async function get(mail: Mail, ids: string[], properties: string[], extra: object = {}) {
  return mail.call<{ state: string; list: Message[]; notFound?: string[] }>('Email/get', {
    ids,
    properties,
    ...extra,
  })
}
export async function one(mail: Mail, emailId: string, properties = fields, extra: object = {}) {
  const email = (await get(mail, [emailId], properties, extra)).list[0]
  if (!email || email.id !== emailId) throw new UserError('Message not found in the selected account.')
  return email
}
export async function search(mail: Mail, params: z.infer<typeof searchSchema>, drafts = false) {
  const { unread, flagged, position, limit, ...rest } = params
  const filter: Record<string, unknown> = { ...rest }
  if (unread !== undefined) filter[unread ? 'notKeyword' : 'hasKeyword'] = '$seen'
  if (drafts) {
    filter.inMailbox = role(await mail.mailboxes(), 'drafts')
    filter.hasKeyword = '$draft'
  }
  const query = await mail.call<{ ids: string[]; position: number; total?: number }>('Email/query', {
    filter:
      flagged === undefined
        ? filter
        : { operator: 'AND', conditions: [filter, { [flagged ? 'hasKeyword' : 'notKeyword']: '$flagged' }] },
    sort: [{ property: 'receivedAt', isAscending: false }],
    position,
    limit,
    calculateTotal: true,
  })
  const found = query.ids.length ? await get(mail, query.ids, summary) : { list: [], notFound: [] }
  const byId = new Map(found.list.map((m) => [m.id, m]))
  const next = query.position + query.ids.length
  return {
    total: query.total,
    nextPosition: (query.total !== undefined ? next < query.total : query.ids.length === limit) ? next : null,
    messages: query.ids.flatMap((id) => (byId.has(id) ? [linked(mail, byId.get(id)!)] : [])),
    notFound: found.notFound,
  }
}
function linked(mail: Mail, email: Message) {
  return { ...email, url: mail.messageUrl(email.id) }
}

// The RFC 8621 blob identifies the entire immutable RFC 5322 message,
// including every header, MIME body part and attachment.
export function version(mail: Mail, email: Message) {
  if (!email.blobId) throw new UserError('The server did not provide a draft blob ID.')
  return hash(JSON.stringify([mail.account.id, email.id, email.blobId]))
}
export async function bodies(mail: Mail, ids: string[], maxBytes: number) {
  const result = await get(mail, ids, [...fields, 'textBody', 'htmlBody', 'bodyValues'], {
    fetchTextBodyValues: true,
    fetchHTMLBodyValues: true,
    maxBodyValueBytes: maxBytes,
  })
  const identities = await mail.identities().catch(() => [])
  const byId = new Map(result.list.map((m) => [m.id, m]))
  return {
    state: result.state,
    messages: ids.flatMap((id) => {
      const email = byId.get(id)
      return email ? [present(mail, email, identities, maxBytes)] : []
    }),
    notFound: ids.filter((id) => !byId.has(id)),
  }
}

function present(mail: Mail, message: Message, identities: Identity[], maxBytes: number) {
  const { textBody, htmlBody, bodyValues, ...email } = message
  const parts = (textBody?.length ? textBody : (htmlBody ?? [])).filter(
    (p) => !p.type || p.type.startsWith('text/'),
  )
  const values = parts.map((p) => bodyValues?.[p.partId])
  const plain = values
    .map((v, i) => {
      const text = v?.value ?? ''
      return parts[i].type === 'text/html' || (!parts[i].type && !textBody?.length)
        ? convert(text, { wordwrap: false, selectors: [{ selector: 'img', format: 'skip' }] })
        : text
    })
    .join('\n')
  const recipients = new Set(
    [...(email.to ?? []), ...(email.cc ?? []), ...(email.bcc ?? [])].map((a) => a.email.toLowerCase()),
  )
  const matchingIdentities = identities.filter((i) => recipients.has(i.email.toLowerCase()))
  const draft = email.keywords?.$draft && email.blobId
  const bytes = Buffer.from(plain)
  let end = Math.min(bytes.length, maxBytes)
  while (end && (bytes[end] & 0xc0) === 0x80) end--
  return {
    ...linked(mail, email),
    ...(draft
      ? {
          draftVersion: version(mail, email),
          senderIdentities: identities.filter((i) => email.from?.some((a) => a.email === i.email)),
          richText: [...(htmlBody ?? []), ...(textBody ?? [])].some((p) => p.type === 'text/html'),
        }
      : {}),
    matchingIdentities,
    body: bytes.subarray(0, end).toString(),
    truncated: bytes.length > maxBytes || values.some((v) => !v || v.isTruncated),
  }
}
export async function read(mail: Mail, emailId: string, maxBytes: number) {
  const email = (await bodies(mail, [emailId], maxBytes)).messages[0]
  if (!email) throw new UserError('Message not found in the selected account.')
  return email
}

export async function thread(mail: Mail, threadId: string, position: number) {
  const { list } = await mail.call<{ list: { emailIds: string[] }[] }>('Thread/get', { ids: [threadId] })
  if (!list.length) throw new UserError('Thread not found.')
  const ids = list[0].emailIds
  const result = await get(mail, ids.slice(position, position + 30), summary)
  return {
    messages: result.list.map((m) => linked(mail, m)),
    total: ids.length,
    nextPosition: position + 30 < ids.length ? position + 30 : null,
  }
}
export async function attachment(mail: Mail, emailId: string, blobId: string) {
  const email = await one(mail, emailId, ['id', 'attachments'])
  const part = email.attachments?.find((a) => a.blobId === blobId)
  if (!part) throw new UserError('Attachment not found in this message.')
  if (!Number.isSafeInteger(part.size) || part.size < 0) throw new UserError('Invalid attachment size.')
  if (part.size > fileLimit) throw new UserError('The attachment exceeds the 25 MiB limit.')
  return part
}
export async function download(mail: Mail, emailId: string, blobId: string) {
  const part = await attachment(mail, emailId, blobId)
  return { part, bytes: await mail.attachment(blobId) }
}

export type SetResult = {
  newState: string
  destroyed?: string[]
  created?: { item?: { id: string } }
  notCreated?: { item?: { type: string } }
  updated?: Record<string, unknown>
  notUpdated?: Record<string, { type: string }>
}
export const batchUpdateSchema = updateSchema
  .omit({ emailId: true })
  .extend({ emailIds: z.array(id).min(1).max(40) })
export async function updateMany(mail: Mail, input: z.infer<typeof batchUpdateSchema>) {
  if (mail.readOnly) throw new UserError('This account is read-only.')
  const patch: Record<string, unknown> = {}
  if (input.seen !== undefined) patch['keywords/$seen'] = input.seen || null
  if (input.flagged !== undefined) patch['keywords/$flagged'] = input.flagged || null
  if (input.moveToMailboxId && input.moveToRole)
    throw new UserError('Choose just one destination using a folder ID or a role.')
  if (input.moveToMailboxId || input.moveToRole) {
    const boxes = await mail.mailboxes()
    const folder = input.moveToRole ? role(boxes, input.moveToRole) : input.moveToMailboxId!
    if (!boxes.some((b) => b.id === folder)) throw new UserError('Folder not found.')
    patch.mailboxIds = { [folder]: true }
  }
  if (!Object.keys(patch).length) throw new UserError('Select at least one change.')
  const ids = [...new Set(input.emailIds)]
  const result = await mail.call<SetResult>('Email/set', {
    update: Object.fromEntries(ids.map((id) => [id, patch])),
  })
  const updated = ids.filter((id) => Object.hasOwn(result.updated ?? {}, id))
  return {
    updated,
    failed: ids
      .filter((id) => !updated.includes(id))
      .map((emailId) => ({ emailId, reason: result.notUpdated?.[emailId]?.type ?? 'unknown' })),
  }
}
export async function update(mail: Mail, input: z.infer<typeof updateSchema>) {
  const { failed } = await updateMany(mail, { ...input, emailIds: [input.emailId] })
  if (failed.length) throw new UserError('Could not update the message (' + failed[0].reason + ').')
  return { emailId: input.emailId, updated: true }
}

export async function threads(
  mail: Mail,
  threadIds: string[],
  position: number,
  limit: number,
  maxBytes: number,
) {
  const { list } = await mail.call<{ list: { id: string; emailIds: string[] }[] }>('Thread/get', {
    ids: threadIds,
  })
  const byId = new Map(list.map((t) => [t.id, t.emailIds]))
  const ids = list.flatMap((t) => t.emailIds.slice(position, position + limit))
  const data = ids.length ? await bodies(mail, ids, maxBytes) : { messages: [], notFound: [] }
  const emails = new Map(data.messages.map((m) => [m.id, m]))
  return {
    threads: threadIds.map((threadId) => {
      const all = byId.get(threadId)
      if (!all) return { threadId, notFound: true }
      const page = all.slice(position, position + limit)
      return {
        threadId,
        total: all.length,
        nextPosition: position + limit < all.length ? position + limit : null,
        messages: page.flatMap((id) => (emails.has(id) ? [emails.get(id)!] : [])),
        missingEmailIds: page.filter((id) => !emails.has(id)),
      }
    }),
  }
}

type Changes = {
  created: string[]
  updated: string[]
  destroyed: string[]
  newState: string
  hasMoreChanges: boolean
}
export async function baseline(mail: Mail) {
  const { state } = await get(mail, [], ['id'])
  if (typeof state !== 'string' || !state) throw new UserError('The server did not return an email state.')
  return state
}
export async function changes(mail: Mail, sinceState: string, maxChanges: number, monitor = false) {
  const delta = await mail.call<Changes>('Email/changes', { sinceState, maxChanges })
  // Subscriptions need only routing information about newly created messages.
  const ids = monitor ? delta.created : [...delta.created, ...delta.updated]
  const properties = monitor ? ['id', 'threadId', 'mailboxIds', 'keywords', 'receivedAt', 'from'] : summary
  const found = ids.length ? await get(mail, ids, properties) : { list: [], notFound: [] }
  return {
    ...delta,
    messages: found.list.map((m) => linked(mail, m)),
    notFound: found.notFound ?? [],
  }
}
export async function changesSince(mail: Mail, cursor: string | undefined, limit: number) {
  // Keep client checkpoints stateless and scoped to this particular linked account.
  const prefix = mail.account.id + '.'
  if (cursor && !cursor.startsWith(prefix)) throw new UserError('Use the cursor from this account.')
  if (cursor) {
    try {
      const { created, updated, destroyed, messages, notFound, newState, hasMoreChanges } = await changes(
        mail,
        cursor.slice(prefix.length),
        limit,
      )
      return {
        created,
        updated,
        destroyed,
        messages,
        notFound,
        cursor: prefix + newState,
        hasMoreChanges,
        resetRequired: false,
      }
    } catch (error) {
      if (!(error instanceof JmapError && error.reason === 'cannotCalculateChanges')) throw error
    }
  }
  return {
    created: [],
    updated: [],
    destroyed: [],
    messages: [],
    notFound: [],
    cursor: prefix + (await baseline(mail)),
    hasMoreChanges: false,
    resetRequired: !!cursor,
  }
}
