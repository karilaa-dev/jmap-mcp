import { test, expect } from 'bun:test'
import { edit, send } from '../src/drafts.ts'
import { prepareFiles } from '../src/files.ts'
import { fileLimit } from '../src/mail.ts'
import { version } from '../src/messages.ts'

// These failure modes are hard to produce deterministically with a real server.
// A partial write, stale state or incomplete replacement must not lose the source.
function fixture() {
  const db = { get: () => undefined }
  const source = {
    id: 'a',
    blobId: 'original',
    keywords: { $draft: true },
    mailboxIds: { d: true },
    subject: 'Draft',
    from: [{ email: 'sender@example.test' }],
    to: [{ email: 'receiver@example.test', name: 'Receiver' }],
    textBody: [{ partId: '1', type: 'text/plain' }],
    bodyValues: { 1: { value: 'a message' } },
    attachments: [{ type: 'text/plain', name: 'one.txt', size: 10, blobId: 'part' }],
    inReplyTo: ['id@example.test'],
    references: ['id@example.test'],
  }
  const state = { writes: [], replacement: { ...source, id: 'b', blobId: 'edited', subject: 'Edited' } }
  const mail = {
    account: { id: 'one' },
    messageUrl: (id) => 'https://example.test/' + id,
    identities: async () => [{ id: 'sender', email: 'sender@example.test' }],
    mailboxes: async () => [
      { id: 'd', role: 'drafts' },
      { id: 's', role: 'sent' },
    ],
    async call(method, args) {
      if (method === 'Email/get')
        return { state: 'before', list: [args.ids[0] === 'a' ? source : state.replacement] }
      if (method !== 'Email/set') throw Error('Unexpected method')
      state.writes.push(args)
      if (args.create)
        return state.failed
          ? { notCreated: { item: { type: 'overQuota' } } }
          : { newState: 'after', created: { item: { id: 'b' } } }
      if (state.conflict) throw Error('stateMismatch')
      return { destroyed: args.destroy }
    },
  }
  const input = { emailId: 'a', draftVersion: version(mail, source), subject: 'Edited' }
  return { source, mail, state, db, input, edit: () => edit(mail, input, db) }
}

test('edits never destroy a draft when creation fails or the saved file differs', async () => {
  for (const failure of ['overQuota', 'wrongSize', 'missingBlob', 'wrongBody']) {
    const f = fixture()
    if (failure === 'overQuota') f.state.failed = true
    if (failure === 'wrongSize') f.state.replacement.attachments = [{ ...f.source.attachments[0], size: 9 }]
    if (failure === 'wrongBody') f.state.replacement.bodyValues = { 1: { value: 'changed' } }
    if (failure === 'missingBlob') f.state.replacement.blobId = null
    await expect(f.edit()).rejects.toThrow()
    expect(f.state.writes).toHaveLength(1)
    expect(f.state.writes[0].destroy).toBeUndefined()
  }
})

test('editing checks both mailbox states, preserves threading and reports failed cleanup', async () => {
  const f = fixture()
  f.state.conflict = true
  const replacement = await f.edit()
  expect(replacement.emailId).toBe('b')
  expect(replacement.warning).toContain('original')
  const [save, cleanup] = f.state.writes
  expect(save.ifInState).toBe('before')
  expect(save.create.item.to).toEqual(f.source.to)
  expect(save.create.item.inReplyTo).toEqual(f.source.inReplyTo)
  expect(save.create.item.references).toEqual(f.source.references)
  expect(cleanup).toEqual({ ifInState: 'after', destroy: ['a'] })
})

test('draft locks, rich text, stale input and missing attachment references prevent unsafe edits', async () => {
  for (const failure of ['rich', 'stale', 'missing', 'notDraft']) {
    const f = fixture()
    if (failure === 'rich') f.source.htmlBody = [{ type: 'text/html' }]
    if (failure === 'stale') f.input.draftVersion = 'old'
    if (failure === 'missing') f.input.keepAttachmentIds = ['unknown']
    if (failure === 'notDraft') f.source.keywords = {}
    await expect(f.edit()).rejects.toThrow()
    expect(f.state.writes).toHaveLength(0)
  }
  const f = fixture()
  const writing = f.edit()
  await expect(send(f.mail, f.input, f.db)).rejects.toThrow('in progress')
  expect((await writing).emailId).toBe('b')
})

test('file transfer enforces aggregate, provider and streaming limits before saving', async () => {
  const mail = {
    uploadLimit: 4,
    upload: () => {
      throw Error('Upload should not run')
    },
  }
  const input = { files: [{ download_url: 'https://example.test/document?private=1', file_id: 'file_1' }] }
  await expect(prepareFiles(mail, input, [{ blobId: 'big', size: fileLimit + 1 }])).rejects.toThrow('25 MiB')
  for (const response of [
    new Response('12345'),
    new Response('1', { headers: { 'Content-Length': '30' } }),
    new Response(null, { status: 302 }),
  ]) {
    await expect(prepareFiles(mail, input, [], async () => response)).rejects.toThrow(
      'Could not fetch the file',
    )
  }
  const existing = Array(10).fill({ size: 1, blobId: 'small' })
  await expect(prepareFiles(mail, input, existing)).rejects.toThrow('10 attachments')
})
