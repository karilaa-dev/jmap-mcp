import { convert } from 'html-to-text'
import { z } from 'zod'
import { UserError } from './config.ts'
import { type Mail, type Mailbox } from './mail.ts'
import type { Vault } from './vault.ts'

export const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-zA-Z0-9_-]+$/)
export const searchSchema = z.object({
  text: z.string().max(1000).optional(),
  from: z.string().max(320).optional(),
  to: z.string().max(320).optional(),
  subject: z.string().max(500).optional(),
  inMailbox: id.optional(),
  unread: z.boolean().optional(),
  hasAttachment: z.boolean().optional(),
  after: z.iso.datetime().optional(),
  before: z.iso.datetime().optional(),
  position: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(40).default(10),
})
const address = z.email().max(254)
const recipients = z.array(address).max(50)
const envelope = { to: recipients.min(1), cc: recipients.default([]), bcc: recipients.default([]) }
export const draftSchema = z.object({
  identityId: id,
  ...envelope,
  subject: z
    .string()
    .max(500)
    .regex(/^[^\r\n\0]*$/),
  body: z.string().min(1).max(100000),
  replyToEmailId: id
    .optional()
    .describe('Original email to thread a reply to. Specify recipients separately.'),
})
export const sendSchema = z.object({
  emailId: id,
  identityId: id,
  from: address,
  ...envelope,
  subject: z.string().max(500),
})
export const updateSchema = z.object({
  emailId: id,
  seen: z.boolean().optional(),
  flagged: z.boolean().optional(),
  moveToMailboxId: id
    .optional()
    .describe('Replaces all current folders with this folder. Use list_mailboxes first.'),
})

type Address = { email: string; name?: string }
type Part = { partId: string; type: string; name?: string; blobId: string; size: number }
type Message = {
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
const fields = [...summary, 'bcc', 'replyTo', 'messageId', 'inReplyTo', 'references', 'attachments']
const role = (boxes: Mailbox[], name: string) => {
  const box = boxes.find((b) => b.role === name)
  if (!box) throw new UserError('The server did not report a folder with the role ' + name + '.')
  return box.id
}

async function get(mail: Mail, ids: string[], properties: string[], extra: object = {}) {
  return mail.call<{ list: Message[]; notFound?: string[] }>('Email/get', { ids, properties, ...extra })
}
async function one(mail: Mail, emailId: string, properties = fields, extra: object = {}) {
  const email = (await get(mail, [emailId], properties, extra)).list[0]
  if (!email || email.id !== emailId) throw new UserError('Message not found in the selected account.')
  return email
}
export async function search(mail: Mail, params: z.infer<typeof searchSchema>) {
  const { unread, position, limit, ...rest } = params
  const filter: Record<string, unknown> = { ...rest }
  if (unread !== undefined) filter[unread ? 'notKeyword' : 'hasKeyword'] = '$seen'
  const query = await mail.call<{ ids: string[]; position: number; total?: number }>('Email/query', {
    filter,
    sort: [{ property: 'receivedAt', isAscending: false }],
    position,
    limit,
    calculateTotal: true,
  })
  const found = query.ids.length ? await get(mail, query.ids, summary) : { list: [] }
  const byId = new Map(found.list.map((m) => [m.id, m]))
  const next = query.position + query.ids.length
  return {
    total: query.total,
    nextPosition: (query.total !== undefined ? next < query.total : query.ids.length === limit) ? next : null,
    messages: query.ids.map((id) => byId.get(id)).filter(Boolean),
    notFound: found.notFound,
  }
}
export async function read(mail: Mail, emailId: string, maxBytes: number) {
  const { textBody, htmlBody, bodyValues, ...email } = await one(
    mail,
    emailId,
    [...fields, 'textBody', 'htmlBody', 'bodyValues'],
    {
      fetchTextBodyValues: true,
      fetchHTMLBodyValues: true,
      maxBodyValueBytes: maxBytes,
    },
  )
  const parts = textBody?.length ? textBody : (htmlBody ?? [])
  const values = parts.map((p) => bodyValues?.[p.partId])
  const text = values.map((v) => v?.value ?? '').join('\n')
  const plain = textBody?.length
    ? text
    : convert(text, { wordwrap: false, selectors: [{ selector: 'img', format: 'skip' }] })
  // Only suggest addresses that are currently authorized by Identity/get.
  // Missing submission rights must not break read-only mailbox access.
  const recipients = new Set(
    [...(email.to ?? []), ...(email.cc ?? []), ...(email.bcc ?? [])].map((a) => a.email.toLowerCase()),
  )
  const identities = await mail.identities().catch(() => [])
  const matchingIdentities = identities.filter((i) => recipients.has(i.email.toLowerCase()))
  return {
    ...email,
    matchingIdentities,
    body: plain.slice(0, maxBytes),
    truncated: plain.length > maxBytes || values.some((v) => !v || v.isTruncated),
  }
}
export async function thread(mail: Mail, threadId: string, position: number) {
  const { list } = await mail.call<{ list: { emailIds: string[] }[] }>('Thread/get', { ids: [threadId] })
  if (!list.length) throw new UserError('Thread not found.')
  const ids = list[0].emailIds
  const result = await get(mail, ids.slice(position, position + 30), summary)
  return {
    messages: result.list,
    total: ids.length,
    nextPosition: position + 30 < ids.length ? position + 30 : null,
  }
}
export async function download(mail: Mail, emailId: string, blobId: string) {
  const email = await one(mail, emailId, ['id', 'attachments'])
  const part = email.attachments?.find((a) => a.blobId === blobId)
  if (!part) throw new UserError('Attachment not found in this message.')
  if (part.size > 512 * 1024) throw new UserError('The attachment exceeds the 512 KiB limit.')
  return { part, bytes: await mail.attachment(blobId) }
}

type SetResult = {
  created?: { item?: { id: string } }
  notCreated?: { item?: { type: string } }
  updated?: Record<string, unknown>
  notUpdated?: Record<string, { type: string }>
}
function created(result: SetResult) {
  if (!result.created?.item?.id)
    throw new UserError(
      'The mail server rejected the request (' + (result.notCreated?.item?.type ?? 'unknown') + ').',
    )
  return result.created.item.id
}
async function sender(mail: Mail, identityId: string) {
  if (mail.readOnly) throw new UserError('This account is read-only.')
  const identity = (await mail.identities()).find((i) => i.id === identityId)
  if (!identity || !address.safeParse(identity.email).success)
    throw new UserError('Refresh the sender list and select a valid identityId.')
  return identity.email
}
export async function draft(mail: Mail, input: z.infer<typeof draftSchema>) {
  const from = await sender(mail, input.identityId)
  const drafts = role(await mail.mailboxes(), 'drafts')
  const toAddresses = (values: string[]) => values.map((email) => ({ email }))
  const item: Record<string, unknown> = {
    mailboxIds: { [drafts]: true },
    keywords: { $draft: true, $seen: true },
    from: [{ email: from }],
    to: toAddresses(input.to),
    cc: toAddresses(input.cc),
    bcc: toAddresses(input.bcc),
    subject: input.subject,
    bodyValues: { body: { value: input.body } },
    textBody: [{ partId: 'body', type: 'text/plain' }],
  }
  if (input.replyToEmailId) {
    const parent = await one(mail, input.replyToEmailId, ['id', 'messageId', 'references'])
    if (!parent.messageId?.length) throw new UserError('The original message has no Message-ID.')
    item.inReplyTo = parent.messageId
    item.references = [...(parent.references ?? []), ...parent.messageId].slice(-60)
  }
  const result = await mail.call<SetResult>('Email/set', { create: { item } })
  return {
    emailId: created(result),
    identityId: input.identityId,
    from,
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    subject: input.subject,
    status: 'draft',
  }
}
function matches(actual: Address[] | undefined, expected: string[]) {
  return JSON.stringify((actual ?? []).map((a) => a.email).sort()) === JSON.stringify([...expected].sort())
}
export async function send(mail: Mail, input: z.infer<typeof sendSchema>, db: Vault) {
  const from = await sender(mail, input.identityId)
  const boxes = await mail.mailboxes()
  const drafts = role(boxes, 'drafts'),
    sent = role(boxes, 'sent')
  const email = await one(mail, input.emailId)
  if (
    !email.keywords.$draft ||
    !email.mailboxIds[drafts] ||
    from !== input.from ||
    !matches(email.from, [from]) ||
    !matches(email.to, input.to) ||
    !matches(email.cc, input.cc) ||
    !matches(email.bcc, input.bcc) ||
    email.subject !== input.subject
  )
    throw new UserError('The draft, sender, or recipients do not match. Review the draft before sending.')
  const key = JSON.stringify([mail.account.id, input.emailId])
  if (db.get('submission', key))
    throw new UserError('A previous attempt to send this draft was recorded. Check your Sent folder.')
  // A timeout may happen after the server accepted the mail. Never retry blindly.
  db.put('submission', key, true, 7 * 86400)
  let result: SetResult
  try {
    result = await mail.call<SetResult>('EmailSubmission/set', {
      create: { item: { identityId: input.identityId, emailId: input.emailId } },
      onSuccessUpdateEmail: {
        '#item': { 'keywords/$draft': null, ['mailboxIds/' + drafts]: null, ['mailboxIds/' + sent]: true },
      },
    })
  } catch {
    throw new UserError('Delivery status is unknown. Check your Sent folder and do not retry.')
  }
  if (result.notCreated?.item) db.remove('submission', key)
  return { submissionId: created(result), emailId: email.id, from, status: 'submitted' }
}
export async function update(mail: Mail, input: z.infer<typeof updateSchema>) {
  if (mail.readOnly) throw new UserError('This account is read-only.')
  const patch: Record<string, unknown> = {}
  if (input.seen !== undefined) patch['keywords/$seen'] = input.seen || null
  if (input.flagged !== undefined) patch['keywords/$flagged'] = input.flagged || null
  if (input.moveToMailboxId) {
    if (!(await mail.mailboxes()).some((b) => b.id === input.moveToMailboxId))
      throw new UserError('Folder not found.')
    patch.mailboxIds = { [input.moveToMailboxId]: true }
  }
  if (!Object.keys(patch).length) throw new UserError('Select at least one change.')
  const result = await mail.call<SetResult>('Email/set', { update: { [input.emailId]: patch } })
  if (!Object.hasOwn(result.updated ?? {}, input.emailId))
    throw new UserError(
      'Could not update the message (' + (result.notUpdated?.[input.emailId]?.type ?? 'unknown') + ').',
    )
  return { emailId: input.emailId, updated: true }
}
