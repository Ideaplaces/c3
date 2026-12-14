import { describe, it, expect, vi } from 'vitest'
import type { Client } from 'discord.js'
import { completeSession, type PendingSession } from '@/lib/discord-bot/completion'

function setup() {
  const send = vi.fn(async () => undefined)
  const client = { channels: { fetch: vi.fn(async () => ({ send })) } } as unknown as Client
  const pending = new Map<string, PendingSession>([['S1:M1', { channelId: 'C1', messageId: 'M1', threadId: 'T1', startedAt: 0 }]])
  return { send, client, pending }
}

const completion = (extra: Record<string, unknown>) => JSON.stringify({
  sessionId: 'S1', messageId: 'M1', reason: 'completed', summary: 'All green.', projectPath: '/p', failed: false, ...extra,
})

describe('completeSession', () => {
  it('posts nothing when the server held a quiet report back, and clears the pending session', async () => {
    const { send, client, pending } = setup()
    await completeSession(client, pending, new Map(), completion({ replied: false, suppressed: true }), 'https://c3.test')
    expect(send).not.toHaveBeenCalled()
    expect(pending.size).toBe(0)
  })

  it('posts the answer itself when the server could not', async () => {
    const { send, client, pending } = setup()
    await completeSession(client, pending, new Map(), completion({ replied: false }), 'https://c3.test')
    expect(send).toHaveBeenCalledOnce()
  })
})
