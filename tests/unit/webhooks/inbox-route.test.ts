import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { getActiveSession, getSession } = vi.hoisted(() => ({
  getActiveSession: vi.fn(), getSession: vi.fn(),
}))
vi.mock('@/lib/sdk/session-manager', () => ({ sessionManager: { getActiveSession } }))
vi.mock('@/lib/store/sessions', () => ({ getSession }))
vi.mock('@/lib/triggers/config', () => ({
  getContinuationProfile: (name: string) => name === 'research' ? { prompt: 'research.md', projectPath: '/research' } : null,
}))

import { POST } from '@/app/api/webhooks/inbox/route'
import { linkThread, sessionForThread } from '@/lib/webhooks/discord-threads'

function call(body: unknown, auth = 'Bearer s3cret') {
  return POST(new Request('http://localhost/api/webhooks/inbox', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: auth },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }))
}

const valid = { sourceChannelId: 'C1', sourceMessageId: 'M1', text: 'Daily report', agent: 'cron:hint', sessionId: 'S1' }
const local = { kind: 'local', sessionId: '213d2c04-43fe-4f01-92c9-12c7f5960030', cwd: '/worktree' }
const continuation = { kind: 'continue', profile: 'research', context: 'The source report details' }

describe('POST /api/webhooks/inbox', () => {
  let file: string

  beforeEach(() => {
    vi.resetAllMocks()
    file = join(mkdtempSync(join(tmpdir(), 'home-thread-links-')), 'threads.json')
    vi.stubEnv('C3_DISCORD_THREADS_FILE', file)
    vi.stubEnv('CCC_WEBHOOK_SECRET', 's3cret')
  })
  afterEach(() => vi.unstubAllEnvs())

  it('refuses a caller without the secret', async () => {
    expect((await call(valid, 'Bearer nope')).status).toBe(401)
    expect(sessionForThread('M1')).toBeNull()
  })

  it('refuses everyone when the server has no secret configured', async () => {
    vi.stubEnv('CCC_WEBHOOK_SECRET', undefined)
    expect((await call(valid, 'Bearer undefined')).status).toBe(401)
  })

  it('refuses malformed JSON, a non-object body, or a missing source message', async () => {
    expect((await call('not json')).status).toBe(400)
    expect((await call(null)).status).toBe(400)
    expect((await call({ ...valid, text: '' })).status).toBe(400)
    expect((await call({ ...valid, sourceMessageId: undefined })).status).toBe(400)
  })

  it.each(['sessionId', 'sourceMessageId', 'sourceChannelId', 'text'])('rejects empty and whitespace-only %s', async (field) => {
    getActiveSession.mockReturnValue({ label: 'cron:daily' })
    for (const value of ['', ' \t\n ']) {
      const response = await call({ ...valid, [field]: value })
      expect(response.status).toBe(400)
    }
    expect(getActiveSession).not.toHaveBeenCalled()
    expect(sessionForThread('M1')).toBeNull()
  })

  it('links a live cron run by message ID, even before a thread exists, and leaves the link untouched on retry', async () => {
    getActiveSession.mockReturnValue({ label: 'cron:daily' })
    getSession.mockReturnValue({ source: 'slack:old' })
    const first = await call(valid)
    expect(first.status).toBe(200)
    expect(await first.json()).toEqual({ status: 'linked' })
    expect(sessionForThread('M1')).toMatchObject({ sessionId: 'S1', trigger: 'cron:daily' })
    const saved = readFileSync(file, 'utf-8')
    const retry = await call(valid)
    expect(retry.status).toBe(200)
    expect(await retry.json()).toEqual({ status: 'already' })
    expect(readFileSync(file, 'utf-8')).toBe(saved)
  })

  it.each([undefined, { label: 'web' }, { label: 'web:daily' }])('rejects a stored cron source when the active session is %j', async (active) => {
    getActiveSession.mockReturnValue(active)
    getSession.mockReturnValue({ source: 'cron:daily' })
    const response = await call(valid)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'not-a-trigger-run' })
    expect(sessionForThread('M1')).toBeNull()
  })

  it('acknowledges web and missing sessions without trusting the agent hint', async () => {
    getSession.mockReturnValue({ source: 'web' })
    for (const report of [valid, { ...valid, sessionId: undefined }]) {
      const response = await call(report)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ status: 'not-a-trigger-run' })
    }
    expect(sessionForThread('M1')).toBeNull()
  })

  it('refuses to overwrite the link with a different session', async () => {
    getActiveSession.mockReturnValue({ label: 'cron:daily' })
    linkThread('M1', 'original', 'cron:daily')
    const response = await call(valid)
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ status: 'conflict' })
    expect(sessionForThread('M1')?.sessionId).toBe('original')
  })

  it('acknowledges an inactive session claim even if the report is already linked', async () => {
    linkThread('M1', 'original', 'cron:daily')
    getSession.mockReturnValue({ source: 'cron:daily' })
    const response = await call(valid)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'not-a-trigger-run' })
    expect(sessionForThread('M1')?.sessionId).toBe('original')
  })

  it('refuses a web label before checking for a conflicting report link', async () => {
    linkThread('M1', 'original', 'cron:daily')
    getActiveSession.mockReturnValue({ label: 'web:daily' })
    const response = await call(valid)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'not-a-trigger-run' })
    expect(sessionForThread('M1')?.sessionId).toBe('original')
  })

  it('registers reports in watch channels that have already started a channel conversation', async () => {
    linkThread('M1', 'conversation', 'superfan-tour-calls')
    getActiveSession.mockReturnValue({ label: 'slack:alerts' })
    const response = await call(valid)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'linked' })
    expect(sessionForThread('M1')).toMatchObject({
      sessionId: 'S1', trigger: 'slack:alerts', discordChannel: { sessionId: 'conversation', trigger: 'superfan-tour-calls' },
    })
  })

  it('registers a home link when only a channel conversation with the same session ID exists', async () => {
    linkThread('M1', 'S1', 'channel-conversation')
    getActiveSession.mockReturnValue({ label: 'slack:alerts' })
    const response = await call(valid)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'linked' })
    expect(sessionForThread('M1')).toMatchObject({ sessionId: 'S1', trigger: 'slack:alerts' })
  })

  it('reports a storage failure so the poster can keep the report in its outbox', async () => {
    getActiveSession.mockReturnValue({ label: 'cron:daily' })
    mkdirSync(`${file}.tmp`)
    expect((await call(valid)).status).toBe(502)
  })

  it('links a local origin without an active C3 session', async () => {
    expect(await (await call({ ...valid, origin: local })).json()).toEqual({ status: 'linked' })
    expect(sessionForThread('M1')).toMatchObject({
      sessionId: local.sessionId, trigger: 'local:213d2c04', projectPath: local.cwd, head: valid.text,
    })
    expect(getActiveSession).not.toHaveBeenCalled()
  })

  it('links a continuation origin with its context and post text', async () => {
    expect(await (await call({ ...valid, origin: continuation })).json()).toEqual({ status: 'linked' })
    expect(sessionForThread('M1')).toMatchObject({
      sessionId: 'pending:M1', trigger: 'continue:research', head: valid.text, context: continuation.context,
    })
    for (const [sourceMessageId, context] of [['empty', ''], ['max', 'x'.repeat(8000)]]) {
      expect((await call({ ...valid, sourceMessageId, origin: { ...continuation, context } })).status).toBe(200)
      expect(sessionForThread(sourceMessageId)?.context).toBe(context)
    }
  })

  it('rejects unknown continuation profiles and malformed origins', async () => {
    for (const origin of [
      { ...continuation, profile: 'unknown' }, { ...continuation, context: 'x'.repeat(8001) },
      { ...local, cwd: 'relative' }, { ...local, sessionId: 'bad-id' }, null,
    ]) {
      expect((await call({ ...valid, origin })).status).toBe(400)
    }
    expect(sessionForThread('M1')).toBeNull()
  })

  it('keeps the first origin and treats an identical registration as a retry', async () => {
    expect(await (await call({ ...valid, origin: continuation })).json()).toEqual({ status: 'linked' })
    const saved = readFileSync(file, 'utf-8')
    expect(await (await call({ ...valid, origin: continuation })).json()).toEqual({ status: 'already' })
    for (const origin of [local, { ...continuation, context: 'New details' }]) {
      const response = await call({ ...valid, origin })
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({ status: 'conflict' })
    }
    expect(readFileSync(file, 'utf-8')).toBe(saved)
  })
})
