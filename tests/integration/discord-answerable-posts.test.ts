import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { manager, getSession, transcriptPath, forkSession, listeners, threadSend, callbackServer } = vi.hoisted(() => ({
  manager: {
    getActiveSession: vi.fn(), isSessionActive: vi.fn(), getRunEvents: vi.fn(), runningSessionWithLabel: vi.fn(),
    startSession: vi.fn(), resumeSession: vi.fn(), on: vi.fn(), removeListener: vi.fn(),
  },
  getSession: vi.fn(), transcriptPath: vi.fn(), forkSession: vi.fn(),
  listeners: new Map<string, (message: unknown) => Promise<void>>(), threadSend: vi.fn(),
  callbackServer: {} as { handle: (req: unknown, res: unknown) => Promise<void> },
}))
vi.mock('discord.js', () => ({
  Client: class {
    user = { id: 'chip-bot' }
    channels = { fetch: async (id: string) => ({ id, parentId: 'home', isThread: () => true, send: threadSend }) }
    on(event: string, listener: (message: unknown) => Promise<void>) { listeners.set(event, listener) }
    login() {}
  },
  GatewayIntentBits: { Guilds: 1, GuildMessages: 2, MessageContent: 4 },
  MessageReferenceType: { Default: 0, Forward: 1 },
  ThreadAutoArchiveDuration: { ThreeDays: 4320 },
}))
vi.mock('http', () => ({ default: {
  createServer: (handle: typeof callbackServer.handle) => {
    callbackServer.handle = handle
    return { listen() {} }
  },
} }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ forkSession }))
vi.mock('@/lib/sdk/session-manager', () => ({ sessionManager: manager }))
vi.mock('@/lib/store/sessions', () => ({ getSession }))
vi.mock('@/lib/claude-sessions/scanner', () => ({ getSessionJSONLPath: transcriptPath }))
vi.mock('@/lib/usage', () => ({ recordSkippedRun: vi.fn() }))

const baseUrl = 'https://c3.test'
const head = 'A report from Chip Bot'
const localId = '213d2c04-43fe-4f01-92c9-12c7f5960030'
const forkId = '557d145b-3f75-4f2c-ab55-aeace82134d6'
const local = { kind: 'local', sessionId: localId, cwd: '/source-worktree' }
const continuation = { kind: 'continue', profile: 'research', context: 'Source evidence' }

describe('Discord answerable posts', () => {
  let events: EventEmitter
  let register: (request: Request) => Promise<Response>
  let reply: (request: Request) => Promise<Response>
  let threadStore: typeof import('@/lib/webhooks/discord-threads')
  let nonceFor: typeof import('@/lib/webhooks/discord-mirror').nonceFor
  let deliveries: { url: string; content: string; nonce: string; enforce_nonce: boolean }[]
  let callbacks: string[]
  let callbackTransport: ((body: string) => Promise<Response>) | undefined
  let beforeWebhookResponse: (() => Promise<void>) | undefined
  let failContent: string | undefined
  let failAnswer: boolean

  beforeEach(async () => {
    vi.resetAllMocks()
    vi.resetModules()
    const dir = mkdtempSync(join(tmpdir(), 'c3-answerable-'))
    vi.stubEnv('C3_CONFIG_DIR', dir)
    vi.stubEnv('C3_DISCORD_THREADS_FILE', join(dir, 'threads.json'))
    vi.stubEnv('CCC_URL', baseUrl)
    vi.stubEnv('CCC_WEBHOOK_SECRET', 'secret')
    vi.stubEnv('C3_BASE_URL', baseUrl)
    vi.stubEnv('C3_DISCORD_BOT', 'default')
    vi.stubEnv('C3_DISCORD_BOT_TOKEN_ENV', 'DISCORD_BOT_TOKEN')
    vi.stubEnv('DISCORD_BOT_TOKEN', 'discord-bot')
    mkdirSync(join(dir, 'prompts'))
    writeFileSync(join(dir, 'prompts', 'continue.md'), 'Head={{head}}\nContext={{context}}\nReply={{reply}}\nAuthor={{author}}\nThread={{threadId}}\nChannel={{channelId}}')
    writeFileSync(join(dir, 'triggers.json'), JSON.stringify({
      channels: {}, continuations: {
        default: { prompt: 'continue.md', projectPath: '/default' },
        research: { prompt: 'continue.md', projectPath: '/research', model: 'research-model', maxDurationMs: 3000, permissionMode: 'default' },
      },
    }))
    events = new EventEmitter()
    manager.on.mockImplementation(events.on.bind(events))
    manager.removeListener.mockImplementation(events.removeListener.bind(events))
    manager.startSession.mockImplementation(async ({ sessionId }) => sessionId)
    threadSend.mockResolvedValue(undefined)
    forkSession.mockResolvedValue({ sessionId: forkId })
    transcriptPath.mockReturnValue('/transcript.jsonl')
    getSession.mockReturnValue({ projectPath: '/active-worktree' })
    deliveries = []
    callbacks = []
    callbackTransport = undefined
    beforeWebhookResponse = undefined
    failContent = undefined
    failAnswer = false
    register = (await import('@/app/api/webhooks/inbox/route')).POST
    reply = (await import('@/app/api/webhooks/discord/route')).POST
    threadStore = await import('@/lib/webhooks/discord-threads')
    nonceFor = (await import('@/lib/webhooks/discord-mirror')).nonceFor
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const req = new Request(input, init)
      if (req.url === `${baseUrl}/api/webhooks/discord`) {
        const response = await reply(req)
        await beforeWebhookResponse?.()
        return response
      }
      if (new URL(req.url).pathname === '/callback') {
        const body = await req.text()
        callbacks.push(body)
        return callbackTransport ? await callbackTransport(body) : Response.json({ ok: true })
      }
      expect(new URL(req.url).hostname).toBe('discord.com')
      const delivery = await req.json()
      deliveries.push({ url: req.url, ...delivery })
      if (delivery.content === failContent || (failAnswer && delivery.content.startsWith('**Session completed**'))) {
        return new Response(null, { status: 403 })
      }
      return Response.json({ id: 'answer' })
    }))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  function request(route: string, body: object) {
    return new Request(`${baseUrl}/api/webhooks/${route}`, {
      method: 'POST', headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
  }

  function registration(origin: object) {
    return register(request('inbox', { sourceChannelId: 'home', sourceMessageId: 'head', text: head, origin }))
  }

  function sendReply(messageId = 'reply-1', starter: object = {}) {
    return reply(request('discord', {
      channelId: 'home', threadId: 'head', messageId, author: 'Chip', homeThread: true, followUp: 'What happened?',
      callbackUrl: `${baseUrl}/callback`, ...starter,
    }))
  }

  async function finish(sessionId: string, content: string) {
    manager.getRunEvents.mockReturnValue([{ message: { type: 'assistant', message: { content } } }])
    await Promise.all(events.listeners('session_ended').map(listener => listener(sessionId, 'completed')))
  }

  function message(id: string, content: string, author = { id: 'chip', username: 'Chip', bot: false }) {
    return { id, content, author, embeds: [], attachments: new Map(), mentions: { users: new Map() }, system: false, react: vi.fn() }
  }

  async function deliverCallback(body: string, onReceived?: () => void) {
    const req = Object.assign(new EventEmitter(), { method: 'POST', url: '/callback' })
    const res = { writeHead: vi.fn(), end: vi.fn() }
    const handled = callbackServer.handle(req, res)
    req.emit('data', Buffer.from(body))
    req.emit('end')
    onReceived?.()
    await handled
    return new Response(null, { status: res.writeHead.mock.calls[0][0] })
  }

  it.each(['a new thread', 'an existing thread', 'a creation race'])('answers a channel Reply on the head ID with %s', async (scenario) => {
    await import('../../discord-bot')
    const receive = listeners.get('messageCreate')!
    const startThread = vi.fn().mockResolvedValue({ id: 'head' })
    if (scenario === 'a creation race') startThread.mockRejectedValueOnce(new Error('Thread already exists'))
    const target = {
      ...message('head', head, { id: 'chip-bot', username: 'Chip Bot', bot: true }),
      thread: scenario === 'an existing thread' ? { id: 'head' } : null, startThread,
    }
    const fetchTarget = vi.fn().mockResolvedValue(target)
    const channel = { id: 'home', isThread: () => false, messages: { fetch: fetchTarget } }
    const channelReply = { ...message('reply-1', 'What happened?'), channelId: 'home', channel, reference: { type: 0, messageId: 'head' } }
    await receive({ ...channelReply, reference: { type: 1, messageId: 'head' } })
    expect(fetchTarget).not.toHaveBeenCalled()
    await receive({ ...channelReply, content: ' ' })
    expect(fetchTarget).not.toHaveBeenCalled()
    for (const author of [{ id: 'human', bot: false }, { id: 'other-bot', bot: true }]) {
      fetchTarget.mockResolvedValueOnce({ ...target, author })
      await receive(channelReply)
      expect(manager.startSession).not.toHaveBeenCalled()
      expect(startThread).not.toHaveBeenCalled()
    }
    await receive(channelReply)
    if (scenario === 'an existing thread') expect(startThread).not.toHaveBeenCalled()
    else expect(startThread).toHaveBeenCalledExactlyOnceWith({ name: head, autoArchiveDuration: 4320 })
    const link = threadStore.sessionForThread('head')
    expect(link).toMatchObject({ trigger: 'reply:default' })
    await finish(link!.sessionId, 'The report is ready.')
    expect(deliveries).toEqual([expect.objectContaining({
      url: 'https://discord.com/api/v10/channels/head/messages', content: expect.stringContaining('The report is ready.'),
    })])
    await receive(channelReply)
    expect(manager.startSession).toHaveBeenCalledOnce()
    expect(manager.resumeSession).not.toHaveBeenCalled()

    const thread = { id: 'head', parentId: 'home', isThread: () => true, fetchStarterMessage: async () => target }
    await receive({ ...message('reply-2', 'What about tomorrow?'), channelId: 'head', channel: thread })
    expect(manager.resumeSession).toHaveBeenCalledExactlyOnceWith(
      link!.sessionId, expect.stringContaining('<message>\nWhat about tomorrow?\n</message>'), expect.anything(),
    )
    await finish(link!.sessionId, 'Tomorrow is covered.')
    expect(deliveries.at(-1)).toMatchObject({
      url: 'https://discord.com/api/v10/channels/head/messages', content: expect.stringContaining('Tomorrow is covered.'),
    })
  })

  it('forks a local link once and resumes the fork on the next reply', async () => {
    expect((await registration(local)).status).toBe(200)
    expect(await (await sendReply()).json()).toMatchObject({ status: 'started', sessionId: forkId, trigger: 'reply:local' })
    expect(forkSession).toHaveBeenCalledExactlyOnceWith(localId, { dir: local.cwd })
    expect(manager.startSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: forkId, resume: true, projectPath: local.cwd, prompt: expect.stringContaining('What happened?'),
    }))
    expect(await (await registration(local)).json()).toEqual({ status: 'already' })
    expect((await registration(continuation)).status).toBe(409)
    expect(await (await sendReply('reply-2')).json()).toMatchObject({ status: 'resumed', sessionId: forkId })
    expect(manager.resumeSession).toHaveBeenCalledExactlyOnceWith(forkId, expect.stringContaining('What happened?'), expect.anything())
  })

  it('keeps the fork ID when the first launch is rejected and reuses it on retry', async () => {
    await registration(local)
    manager.startSession.mockImplementationOnce(async () => {
      expect(threadStore.sessionForThread('head')).toMatchObject({
        sessionId: forkId, trigger: 'reply:local', discordReplies: { 'reply-1': 'pending' },
      })
      throw new Error('Cannot launch first turn')
    })
    expect((await sendReply()).status).toBe(502)
    expect(await (await sendReply()).json()).toMatchObject({ status: 'resumed', sessionId: forkId })
    expect(forkSession).toHaveBeenCalledOnce()
    expect(manager.resumeSession).toHaveBeenCalledExactlyOnceWith(forkId, expect.stringContaining('What happened?'), expect.objectContaining({
      permissionMode: 'default',
    }))
  })

  it.each(['missing transcript', 'fork failure'])('uses the default profile with the head as context after %s', async (failure) => {
    if (failure === 'missing transcript') transcriptPath.mockReturnValue(null)
    else forkSession.mockRejectedValueOnce(new Error('Cannot fork transcript'))
    await registration(local)
    expect(await (await sendReply()).json()).toMatchObject({ status: 'started', trigger: 'reply:default' })
    expect(manager.startSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      projectPath: '/default', prompt: expect.stringContaining(`Context=${head}\nReply=What happened?`),
    }))
    expect(manager.resumeSession).not.toHaveBeenCalled()
  })

  it('fills the named profile on the first reply and resumes it on the second', async () => {
    await registration(continuation)
    const first = await (await sendReply()).json()
    expect(first).toMatchObject({ status: 'started', trigger: 'reply:research' })
    expect(manager.startSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: first.sessionId, projectPath: '/research', model: 'research-model', maxDurationMs: 3000, permissionMode: 'default',
      prompt: expect.stringContaining(`Head=${head}\nContext=Source evidence\nReply=What happened?\nAuthor=Chip\nThread=head\nChannel=home`),
    }))
    expect(threadStore.sessionForThread('head')).toMatchObject({ trigger: 'reply:research', sessionId: first.sessionId })
    expect(await (await sendReply('reply-2', { followUp: 'What about tomorrow?' })).json()).toMatchObject({ status: 'resumed', sessionId: first.sessionId })
    expect(manager.resumeSession).toHaveBeenCalledExactlyOnceWith(first.sessionId, expect.stringContaining('<message>\nWhat about tomorrow?\n</message>'), expect.objectContaining({
      model: 'research-model', maxDurationMs: 3000, permissionMode: 'default',
    }))
    expect(manager.resumeSession.mock.calls[0][1]).not.toContain('Source evidence')
  })

  it('keeps the post, context and reply literal when they contain template syntax', async () => {
    await register(request('inbox', {
      sourceChannelId: 'home', sourceMessageId: 'head', text: 'Price: $& {{reply}}',
      origin: { ...continuation, context: 'Source: {{author}}' },
    }))
    await sendReply('reply-1', { followUp: 'Check $& and {{threadId}}.' })
    expect(manager.startSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      prompt: expect.stringContaining('Head=Price: $& {{reply}}\nContext=Source: {{author}}\nReply=Check $& and {{threadId}}.'),
    }))
  })

  it('recovers a staged profile reply that never reached the SDK after a restart', async () => {
    await registration(continuation)
    const origin = threadStore.sessionForThread('head')!
    const sessionId = '05885323-a9df-4568-914f-9fd16968b324'
    threadStore.recordHomeThreadReply('head', {
      ...origin, sessionId, trigger: 'reply:research', profile: 'research', projectPath: '/research', pendingStart: { messageId: 'reply-1' },
    }, 'reply-1', 'pending', origin)
    getSession.mockReturnValue(undefined)
    transcriptPath.mockReturnValue(null)
    expect(await (await sendReply()).json()).toMatchObject({ status: 'started', sessionId })
    expect(manager.startSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId, prompt: expect.stringContaining('Context=Source evidence'),
    }))
  })

  it('rejects a continuation profile with an invalid SDK permission mode', async () => {
    writeFileSync(join(process.env.C3_CONFIG_DIR!, 'triggers.json'), JSON.stringify({
      channels: {}, continuations: { research: { projectPath: '/research', prompt: 'continue.md', permissionMode: 'acceptEdit' } },
    }))
    expect((await registration(continuation)).status).toBe(400)
    expect(threadStore.sessionForThread('head')).toBeNull()
  })

  it('starts once when the same first reply arrives concurrently and then retries', async () => {
    await registration(continuation)
    let release!: () => void
    let entered!: () => void
    const launched = new Promise<void>(resolve => { release = resolve })
    const starting = new Promise<void>(resolve => { entered = resolve })
    manager.startSession.mockImplementationOnce(async ({ sessionId }) => {
      entered()
      await launched
      return sessionId
    })
    const first = sendReply()
    await starting
    const duplicate = await sendReply()
    release()
    expect((await first).status).toBe(200)
    expect(duplicate.status).toBe(409)
    expect(await (await sendReply()).json()).toEqual({ status: 'already' })
    expect(manager.startSession).toHaveBeenCalledOnce()
    expect(manager.resumeSession).not.toHaveBeenCalled()
  })

  it('starts the default profile for an unlinked bot starter in a thread', async () => {
    await import('../../discord-bot')
    const starter = message('head', head, { id: 'chip-bot', username: 'Chip Bot', bot: true })
    const channel = { id: 'head', parentId: 'home', isThread: () => true, fetchStarterMessage: async () => starter }
    await listeners.get('messageCreate')!({ ...message('reply-1', 'What happened?'), channelId: 'head', channel })
    expect(manager.startSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      projectPath: '/default', prompt: expect.stringContaining(`Head=${head}\nContext=\nReply=What happened?`),
    }))
  })

  it('uses one Discord nonce for a retried busy notice', async () => {
    await import('../../discord-bot')
    threadStore.linkThread('head', 'report-session', 'cron:daily')
    manager.isSessionActive.mockReturnValue(true)
    const channel = { id: 'head', parentId: 'home', isThread: () => true, fetchStarterMessage: async () => null }
    const receive = listeners.get('messageCreate')!
    const incoming = { ...message('reply-1', 'What happened?'), channelId: 'head', channel }
    await receive(incoming)
    await receive(incoming)
    const notice = expect.objectContaining({ nonce: nonceFor('head:reply-1:busy'), enforceNonce: true })
    expect(threadSend.mock.calls).toEqual([[notice], [notice]])
    expect(manager.resumeSession).not.toHaveBeenCalled()
  })

  it('posts an unavailable note when the default profile is missing', async () => {
    writeFileSync(join(process.env.C3_CONFIG_DIR!, 'triggers.json'), JSON.stringify({ channels: {} }))
    expect(await (await sendReply('reply-1', { starterText: head, starterAuthorIsBot: true })).json()).toEqual({ status: 'unavailable' })
    expect(deliveries).toEqual([expect.objectContaining({ content: expect.stringContaining('can no longer be resumed') })])
    expect(manager.startSession).not.toHaveBeenCalled()
  })

  it('deduplicates an unavailable note while the expired report link is retained', async () => {
    const linkedAt = new Date(Date.now() - 31 * 86_400_000)
    threadStore.linkThread('head', 'report-session', 'cron:daily', linkedAt)
    expect(await (await sendReply()).json()).toEqual({ status: 'unavailable' })
    expect(await (await sendReply()).json()).toEqual({ status: 'already' })
    expect(deliveries).toHaveLength(1)
  })

  it('posts exact drafts with individual nonces and keeps the rest of the answer', async () => {
    threadStore.linkThread('head', 'report-session', 'cron:daily')
    expect((await sendReply()).status).toBe(200)
    const draft = 'x'.repeat(2000)
    await finish('report-session', `Before.\n<draft>\n${draft}\n</draft>\nBetween.\n<draft> Send this. </draft>\nAfter.`)
    expect(deliveries.map(({ content }) => content)).toEqual([
      expect.stringContaining('Before.\n\nBetween.\n\nAfter.'), draft, 'Send this.',
    ])
    expect(deliveries.map(({ nonce, enforce_nonce }) => [nonce, enforce_nonce])).toEqual([
      [nonceFor('report-session:reply-1'), true],
      [nonceFor('report-session:reply-1:draft:0'), true],
      [nonceFor('report-session:reply-1:draft:1'), true],
    ])
    expect(await (await sendReply()).json()).toEqual({ status: 'already' })
    await finish('report-session', 'unexpected')
    expect(deliveries).toHaveLength(3)
  })

  it.each(['HTTP 500', 'lost response'])('retries the remaining draft with the same nonce after callback %s', async failure => {
    await import('../../discord-bot')
    threadStore.linkThread('head', 'report-session', 'cron:daily')
    const channel = { id: 'head', parentId: 'home', isThread: () => true, fetchStarterMessage: async () => null }
    await listeners.get('messageCreate')!({ ...message('reply-1', 'What happened?'), channelId: 'head', channel })
    failAnswer = true
    callbackTransport = async body => {
      const response = await deliverCallback(body)
      if (failure === 'lost response' && callbacks.length === 1) throw new Error('Callback response lost')
      return response
    }
    threadSend.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Gateway unavailable'))
    await finish('report-session', 'Answer. <draft>Draft one.</draft> <draft>Draft two.</draft>')
    expect(callbacks).toEqual([callbacks[0], callbacks[0]])
    expect((await deliverCallback(callbacks[0])).status).toBe(200)
    expect(threadSend.mock.calls).toEqual([
      [expect.objectContaining({ content: expect.stringContaining('Answer.'), nonce: nonceFor('report-session:reply-1') })],
      [expect.objectContaining({ content: 'Draft one.', nonce: nonceFor('report-session:reply-1:draft:0'), enforceNonce: true })],
      [expect.objectContaining({ content: 'Draft two.', nonce: nonceFor('report-session:reply-1:draft:1'), enforceNonce: true })],
      [expect.objectContaining({ content: 'Draft two.', nonce: nonceFor('report-session:reply-1:draft:1'), enforceNonce: true })],
    ])
  })

  it('delivers a fallback draft when completion arrives before the gateway gets the session ID', async () => {
    await import('../../discord-bot')
    threadStore.linkThread('head', 'report-session', 'cron:daily')
    failContent = 'Copy this.'
    let received!: () => void
    const callbackStarted = new Promise<void>(resolve => { received = resolve })
    callbackTransport = body => deliverCallback(body, received)
    let completion!: Promise<void>
    beforeWebhookResponse = async () => {
      completion = finish('report-session', 'Answer. <draft>Copy this.</draft>')
      await callbackStarted
    }
    const channel = { id: 'head', parentId: 'home', isThread: () => true, fetchStarterMessage: async () => null }
    await listeners.get('messageCreate')!({ ...message('reply-1', 'What happened?'), channelId: 'head', channel })
    await completion
    expect(threadSend).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      content: 'Copy this.', nonce: nonceFor('report-session:reply-1:draft:0'), enforceNonce: true,
    }))
  })

  it('leaves an oversized draft in the answer and still delivers a later short draft', async () => {
    threadStore.linkThread('head', 'report-session', 'cron:daily')
    await sendReply()
    await finish('report-session', `Answer. <draft>${'x'.repeat(2001)}</draft> <draft>Short draft.</draft>`)
    expect(deliveries.map(({ content }) => content)).toEqual([
      expect.stringContaining('Answer. <draft>xxxxx'), 'Short draft.',
    ])
    expect(deliveries[1].nonce).toBe(nonceFor('report-session:reply-1:draft:1'))
  })
})
