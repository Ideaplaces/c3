import { EventEmitter } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { manager, getSlackTrigger } = vi.hoisted(() => ({
  manager: { startSession: vi.fn(), on: vi.fn(), removeListener: vi.fn(), getBufferedEvents: vi.fn() },
  getSlackTrigger: vi.fn(),
}))
vi.mock('@/lib/sdk/session-manager', () => ({ sessionManager: manager }))
vi.mock('@/lib/triggers/config', () => ({ getSlackTrigger, loadPromptTemplate: () => 'Investigate the alert' }))
vi.mock('@/lib/triggers/precheck', () => ({ runPrecheck: vi.fn() }))
vi.mock('@/lib/usage', () => ({ recordSkippedRun: vi.fn() }))
vi.mock('@/lib/models', () => ({ DEFAULT_MODEL: 'test-model' }))

import { POST } from '@/app/api/webhooks/slack/route'

const eliAlerts = {
  name: 'alerts-backend-production-eli', projectPath: '/eli', prompt: 'eli.md',
  slackBotToken: 'xoxb-test', discordChannelId: 'ELI-DISCORD', notifyUserId: 'U1',
}

function alert(extra: Record<string, unknown> = {}) {
  return POST(new Request('http://c3.test/api/webhooks/slack', {
    method: 'POST',
    headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ channelId: 'SLACK-ALERTS', channelName: 'alerts-backend-production', message: 'Queue stalled', author: 'sentry', messageTs: '171.0001', ...extra }),
  }))
}

describe('Slack alert webhook: Discord gets the investigation only when someone has to act', () => {
  let events: EventEmitter
  let calls: { url: string; body: string }[]

  beforeEach(() => {
    vi.resetAllMocks()
    const dir = mkdtempSync(join(tmpdir(), 'c3-slack-route-'))
    vi.stubEnv('CCC_WEBHOOK_SECRET', 'secret')
    vi.stubEnv('C3_DISCORD_THREADS_FILE', join(dir, 'threads.json'))
    vi.stubEnv('C3_BASE_URL', 'https://c3.test')
    vi.stubEnv('DISCORD_BOT_TOKEN', 'discord-bot')
    events = new EventEmitter()
    manager.on.mockImplementation(events.on.bind(events))
    manager.removeListener.mockImplementation(events.removeListener.bind(events))
    getSlackTrigger.mockReturnValue(eliAlerts)
    calls = []
    vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, body: String(init?.body ?? '') })
      if (url.includes('chat.getPermalink')) return Response.json({ ok: true, permalink: 'https://eli.slack.com/archives/SLACK-ALERTS/p1710001' })
      return Response.json({ id: `D${calls.length}`, ok: true })
    }))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  const discordPosts = () => calls.filter(c => c.url.startsWith('https://discord.com'))

  async function finish(text: string, reason = 'completed') {
    const res = await alert()
    expect(res.status).toBe(200)
    const { sessionId } = await res.json()
    manager.getBufferedEvents.mockReturnValue(text ? [{ message: { type: 'assistant', message: { content: text } } }] : [])
    await Promise.all(events.listeners('session_ended').map(listener => listener(sessionId, reason)))
  }

  it('never copies the raw alert into Discord: Slack already holds it', async () => {
    await alert()
    expect(discordPosts()).toEqual([])
    expect(manager.startSession).toHaveBeenCalledOnce()
  })

  it('posts nothing when the investigation asks nobody anything', async () => {
    await finish('The queue recovered on its own. Nothing needed.')
    expect(discordPosts()).toEqual([])
  })

  it('posts the investigation with the alert it is about when it ends with an ask', async () => {
    await finish('The worker is wedged.\nNeeds from you: restart the worker? I recommend yes.')
    expect(discordPosts()).toHaveLength(1)
    const content = JSON.parse(discordPosts()[0].body).content as string
    expect(content).toContain('Needs from you: restart the worker?')
    expect(content).toContain('#alerts-backend-production')
    expect(content).toContain('https://eli.slack.com/archives/SLACK-ALERTS/p1710001')
  })

  it('posts when the session failed', async () => {
    await finish('', 'crashed: stalled')
    expect(discordPosts()).toHaveLength(1)
    expect(JSON.parse(discordPosts()[0].body).content).toContain('Agent session failed')
  })

  it('posts a run whose SDK result is an error, even with partial text', async () => {
    const res = await alert()
    const { sessionId } = await res.json()
    manager.getBufferedEvents.mockReturnValue([
      { message: { type: 'assistant', message: { content: 'Looked at the queue, still digging.' } } },
      { message: { type: 'result', subtype: 'error_max_turns', is_error: true, errors: ['Reached maximum number of turns'] } },
    ])
    await Promise.all(events.listeners('session_ended').map(listener => listener(sessionId, 'completed')))
    expect(discordPosts()).toHaveLength(1)
    expect(JSON.parse(discordPosts()[0].body).content).toContain('error_max_turns')
  })

  it('posts a long investigation whose ask comes after the Discord cut', async () => {
    await finish(`${'Detail line. '.repeat(600)}\nNeeds from you: restart the worker?`)
    expect(discordPosts().length).toBeGreaterThan(0)
  })

  it('posts nothing for a bold nothing', async () => {
    await finish('Queue drained.\n**Needs from you:** nothing.')
    expect(discordPosts()).toEqual([])
  })

  it('a mirror-only trigger copies nothing to Discord and starts no session', async () => {
    getSlackTrigger.mockReturnValue({ ...eliAlerts, mirrorOnly: true })
    const res = await alert()
    expect(res.status).toBe(200)
    expect(discordPosts()).toEqual([])
    expect(manager.startSession).not.toHaveBeenCalled()
  })
})

describe('Slack thread notice: the whole investigation reaches the thread, the last section included', () => {
  let events: EventEmitter
  let slackPosts: string[]
  let slackBodies: Record<string, unknown>[]

  beforeEach(() => {
    vi.resetAllMocks()
    const dir = mkdtempSync(join(tmpdir(), 'c3-slack-route-'))
    vi.stubEnv('CCC_WEBHOOK_SECRET', 'secret')
    vi.stubEnv('C3_DISCORD_THREADS_FILE', join(dir, 'threads.json'))
    vi.stubEnv('C3_BASE_URL', 'https://c3.test')
    events = new EventEmitter()
    manager.on.mockImplementation(events.on.bind(events))
    manager.removeListener.mockImplementation(events.removeListener.bind(events))
    getSlackTrigger.mockReturnValue({ name: 'support-requests', projectPath: '/mentorly-meta', prompt: 'support.md', slackBotToken: 'xoxb-test' })
    slackPosts = []
    slackBodies = []
    vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
      if (String(input).includes('chat.postMessage')) {
        const body = JSON.parse(String(init?.body))
        slackBodies.push(body)
        slackPosts.push(body.text)
      }
      return Response.json({ ok: true })
    }))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('posts a long report in order across several messages instead of cutting the reply at the end', async () => {
    const findings = Array.from({ length: 40 }, (_, i) => `Finding ${i}: ${'detail '.repeat(20)}`).join('\n\n')
    const report = `**Issue:** booking refused\n\n${findings}\n\n**Recommended Response:**\nHi Pamela, book a time that ends by 5:00 PM on Friday.`
    const res = await alert()
    const { sessionId } = await res.json()
    manager.getBufferedEvents.mockReturnValue([{ message: { type: 'assistant', message: { content: report } } }])
    await Promise.all(events.listeners('session_ended').map(listener => listener(sessionId, 'completed')))
    await vi.waitFor(() => expect(slackPosts.at(-1)).toContain('Continue this conversation'))

    const notice = slackPosts.slice(slackPosts.findIndex(post => post.includes('Agent Investigation Complete')))
    const noticeBodies = slackBodies.slice(-notice.length)
    expect(notice.length).toBeGreaterThan(1)
    expect(notice[0]).toMatch(/^\*Agent Investigation Complete\*/)
    for (const body of noticeBodies) expect(body).toMatchObject({ channel: 'SLACK-ALERTS', thread_ts: '171.0001' })
    for (const post of notice) expect(post.length).toBeLessThanOrEqual(3500)
    const joined = slackPosts.join('\n')
    expect(joined).toContain('Finding 0:')
    expect(joined).toContain('Finding 39:')
    expect(joined).toContain('book a time that ends by 5:00 PM on Friday.')
    expect(joined.indexOf('Finding 39:')).toBeLessThan(joined.indexOf('Recommended Response'))
    expect(joined).not.toMatch(/\.\.\.\n/)
  })
  it('still posts the report when it holds a link the Slack formatter cannot decode', async () => {
    const res = await alert()
    const { sessionId } = await res.json()
    manager.getBufferedEvents.mockReturnValue([{ message: { type: 'assistant', message: { content: 'See [log](https://example.test/%FF).\n\n**Recommended Response:**\nHi Pamela.' } } }])
    await Promise.all(events.listeners('session_ended').map(listener => listener(sessionId, 'completed')))
    await vi.waitFor(() => expect(slackPosts.join('\n')).toContain('Hi Pamela.'))
  })
})
