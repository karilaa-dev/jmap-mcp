import { z } from 'zod'
import { UserError } from './config.ts'
import { fileFields, prepareFiles } from './files.ts'
import type { Mail } from './mail.ts'
import {
  type Address,
  type Message,
  type SetResult,
  bodies,
  id,
  one,
  read,
  role,
  version,
} from './messages.ts'
import type { Outbound } from './outbound.ts'
import type { Vault } from './vault.ts'

const address = z.email().max(254)
const recipients = z.array(address).max(50)
const envelope = { to: recipients.min(1), cc: recipients.default([]), bcc: recipients.default([]) }
export const draftSchema = z.object({
  identityId: id,
  ...envelope,
  ...fileFields,
  subject: z
    .string()
    .max(500)
    .regex(/^[^\r\n\0]*$/),
  body: z.string().min(1).max(100000),
  replyToEmailId: id
    .optional()
    .describe('Original email to thread a reply to. Specify recipients separately.'),
})
const draftVersion = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{43}$/)
  .describe('Exact draftVersion from the reviewed draft. Refresh with read_email after any change.')
export const editSchema = z.strictObject({
  emailId: id,
  draftVersion,
  identityId: id.optional(),
  to: recipients.min(1).optional(),
  cc: recipients.optional(),
  bcc: recipients.optional(),
  subject: draftSchema.shape.subject.optional(),
  body: draftSchema.shape.body.optional(),
  keepAttachmentIds: z
    .array(id)
    .max(10)
    .optional()
    .describe(
      'Omit to keep all current attachments. Supply only the existing blob IDs to keep, or [] to remove all. New files are appended.',
    ),
  ...fileFields,
})
export const forwardSchema = draftSchema.omit({ replyToEmailId: true, subject: true, body: true }).extend({
  emailId: id,
  body: z.string().max(100000).default(''),
  subject: draftSchema.shape.subject.optional(),
  asAttachment: z
    .boolean()
    .default(false)
    .describe(
      'Attach the entire original .eml including its headers instead of quoting text and copying files.',
    ),
})
export const sendSchema = z.object({
  draftVersion,
  emailId: id,
  identityId: id,
  from: address,
  ...envelope,
  subject: z.string().max(500),
})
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
type Draft = z.infer<typeof draftSchema>
type Existing = { email: Message; state: string }

async function save(mail: Mail, input: Draft, request: Outbound, prior?: Existing, forward?: Message) {
  const from = await sender(mail, input.identityId)
  const drafts = role(await mail.mailboxes(), 'drafts')
  const toAddresses = (values: string[], prior?: Address[]) =>
    values.map((email) => {
      const name = prior?.find((a) => a.email === email)?.name
      return name ? { email, name } : { email }
    })
  const previous = prior?.email
  const parts = forward?.attachments ?? previous?.attachments ?? []
  const attachments = await prepareFiles(mail, input, parts, request)
  const item: Record<string, unknown> = {
    mailboxIds: previous?.mailboxIds ?? { [drafts]: true },
    keywords: previous?.keywords ?? { $draft: true, $seen: true },
    from: toAddresses([from], previous?.from),
    to: toAddresses(input.to, previous?.to),
    cc: toAddresses(input.cc, previous?.cc),
    bcc: toAddresses(input.bcc, previous?.bcc),
    subject: input.subject,
    bodyValues: { body: { value: input.body } },
    textBody: [{ partId: 'body', type: 'text/plain' }],
    ...(attachments.length ? { attachments: attachments.map((a) => a.bodyPart) } : {}),
  }
  if (previous) {
    for (const field of ['inReplyTo', 'references', 'replyTo'] as const)
      if (previous[field]?.length) item[field] = previous[field]
  }
  if (input.replyToEmailId) {
    const parent = await one(mail, input.replyToEmailId, ['id', 'messageId', 'references'])
    if (!parent.messageId?.length) throw new UserError('The original message has no Message-ID.')
    item.inReplyTo = parent.messageId
    item.references = [...(parent.references ?? []), ...parent.messageId].slice(-60)
  }
  // Email content is immutable. Never combine create and destroy in one
  // Email/set because JMAP permits independent failures within a single call.
  const result = await mail.call<SetResult>('Email/set', { create: { item }, ifInState: prior?.state })
  const emailId = created(result)
  let saved: Awaited<ReturnType<typeof read>>
  try {
    saved = await read(mail, emailId, 400000)
    if (
      !saved.draftVersion ||
      !saved.keywords.$draft ||
      !saved.mailboxIds[drafts] ||
      !matches(saved.from, [from]) ||
      !matches(saved.to, input.to) ||
      !matches(saved.cc, input.cc) ||
      !matches(saved.bcc, input.bcc) ||
      (saved.subject ?? '') !== input.subject ||
      saved.truncated ||
      normalize(saved.body) !== normalize(input.body) ||
      (saved.attachments?.length ?? 0) !== attachments.length ||
      attachments.some(({ size, bodyPart }, index) => {
        // Providers may assign a new blobId when building the MIME message.
        const actual = saved.attachments?.[index]
        return (
          !actual?.blobId ||
          actual.name !== bodyPart.name ||
          actual.size !== size ||
          actual.type.toLowerCase() !== bodyPart.type
        )
      })
    )
      throw Error()
  } catch {
    throw new UserError(
      'A draft was created but could not be verified. Check list_drafts before retrying. No previous draft was removed.',
    )
  }
  let warning
  if (previous) {
    try {
      if (!result.newState || previous.id === emailId) throw Error()
      const cleanup = await mail.call<SetResult>('Email/set', {
        ifInState: result.newState,
        destroy: [previous.id],
      })
      if (!cleanup.destroyed?.includes(previous.id)) throw Error()
    } catch {
      warning =
        'The replacement was saved. The original may still exist. Check Drafts and use only the new emailId.'
    }
  }
  return {
    emailId,
    identityId: input.identityId,
    from,
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    subject: input.subject,
    status: 'draft',
    draftVersion: saved.draftVersion,
    attachments: saved.attachments ?? [],
    url: saved.url,
    previousEmailId: previous?.id,
    warning,
  }
}

function normalize(value: string) {
  return value.replace(/\r\n?/g, '\n').replace(/\n$/, '')
}
export async function draft(mail: Mail, input: Draft, request: Outbound) {
  return save(mail, input, request)
}
export async function forward(mail: Mail, input: z.infer<typeof forwardSchema>, request: Outbound) {
  const original = await read(mail, input.emailId, 100000)
  if (original.keywords.$draft) throw new UserError('Select a received or sent message to forward.')
  let body = input.body
  if (input.asAttachment) {
    body ||= 'See the attached message.'
    original.attachments = [
      {
        partId: 'original',
        type: 'message/rfc822',
        blobId: original.blobId,
        name: 'original.eml',
        size: original.size,
      },
    ]
  } else {
    if (original.truncated)
      throw new UserError(
        'The message is too long to quote completely. Use asAttachment to forward it intact.',
      )
    const addresses = (list?: Address[]) => list?.map((a) => a.email).join(', ')
    const quoted = [
      '---------- Forwarded message ----------',
      'From: ' + (addresses(original.from) ?? ''),
      'Date: ' + original.receivedAt,
      'Subject: ' + (original.subject ?? ''),
      'To: ' + (addresses(original.to) ?? ''),
      ...(original.cc?.length ? ['Cc: ' + addresses(original.cc)] : []),
      '',
      original.body,
    ].join('\n')
    body = body ? body + '\n\n' + quoted : quoted
  }
  const params = draftSchema.safeParse({
    ...input,
    body,
    subject: input.subject ?? 'Fwd: ' + (original.subject ?? ''),
  })
  if (!params.success) throw new UserError('Shorten the subject or body, or attach the original message.')
  return save(mail, params.data, request, undefined, original)
}

// The supported one-replica deployment serializes edits and sends for a given
// draft. ifInState also guards edits against changes made by other mail clients.
const busy = new Set<string>()
async function exclusive<T>(mail: Mail, emailId: string, db: Vault, run: (key: string) => Promise<T>) {
  const key = JSON.stringify([mail.account.id, emailId])
  if (busy.has(key))
    throw new UserError('A draft operation is in progress. Review the result before continuing.')
  if (db.get('submission', key))
    throw new UserError('A previous attempt to send this draft was recorded. Check your Sent folder.')
  busy.add(key)
  try {
    return await run(key)
  } finally {
    busy.delete(key)
  }
}

export async function edit(mail: Mail, input: z.infer<typeof editSchema>, db: Vault, request: Outbound) {
  return exclusive(mail, input.emailId, db, async () => {
    const {
      state,
      messages: [old],
    } = await bodies(mail, [input.emailId], 400000)
    if (
      !state ||
      !old?.keywords.$draft ||
      !old.mailboxIds[role(await mail.mailboxes(), 'drafts')] ||
      old.draftVersion !== input.draftVersion
    )
      throw new UserError('The draft has changed or no longer exists. Review it again.')
    if (old.richText || old.truncated || old.from?.length !== 1)
      throw new UserError(
        'This draft cannot be safely edited as plain text. Use your mail client to preserve formatting or long content.',
      )
    if (!Object.keys(input).some((k) => !['emailId', 'draftVersion'].includes(k)))
      throw new UserError('Specify at least one edit.')
    const parts = old.attachments ?? []
    if (input.keepAttachmentIds?.some((blob) => !parts.some((p) => p.blobId === blob)))
      throw new UserError('Unknown attachment in this draft.')
    const attachments = parts.filter(
      (p) => !input.keepAttachmentIds || input.keepAttachmentIds.includes(p.blobId),
    )
    const addresses = (values?: Address[]) => values?.map((a) => a.email) ?? []
    const params = draftSchema.safeParse({
      identityId:
        input.identityId ?? (old.senderIdentities?.length === 1 ? old.senderIdentities[0].id : undefined),
      body: input.body ?? old.body,
      subject: input.subject ?? old.subject ?? '',
      to: input.to ?? addresses(old.to),
      cc: input.cc ?? addresses(old.cc),
      bcc: input.bcc ?? addresses(old.bcc),
      files: input.files,
      attachments: input.attachments,
    })
    if (!params.success)
      throw new UserError(
        'Review the sender, recipients, subject and body. A valid plain-text draft is required.',
      )
    return save(mail, params.data, request, { email: { ...old, attachments }, state })
  })
}
function matches(actual: Address[] | undefined, expected: string[]) {
  return JSON.stringify((actual ?? []).map((a) => a.email).sort()) === JSON.stringify([...expected].sort())
}
export async function send(mail: Mail, input: z.infer<typeof sendSchema>, db: Vault) {
  return exclusive(mail, input.emailId, db, async (key) => {
    const from = await sender(mail, input.identityId)
    const boxes = await mail.mailboxes()
    const drafts = role(boxes, 'drafts'),
      sent = role(boxes, 'sent')
    const email = await one(mail, input.emailId)
    if (
      version(mail, email) !== input.draftVersion ||
      !email.keywords.$draft ||
      !email.mailboxIds[drafts] ||
      from !== input.from ||
      !matches(email.from, [from]) ||
      !matches(email.to, input.to) ||
      !matches(email.cc, input.cc) ||
      !matches(email.bcc, input.bcc) ||
      (email.subject ?? '') !== input.subject
    )
      throw new UserError('The draft, sender, or recipients do not match. Review the draft before sending.')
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
  })
}
