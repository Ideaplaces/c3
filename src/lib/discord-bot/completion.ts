import type { Client, TextChannel, ThreadChannel } from 'discord.js'
import type { DiscordDraft } from './drafts'
import { formatSessionResult, type SessionResultLike } from './logic'

export interface PendingSession {
  channelId: string
  messageId: string
  threadId?: string
  directMessage?: boolean
  startedAt: number
  completing?: boolean
  answerPosted?: boolean
  draftsPosted?: number
}

interface Completion extends SessionResultLike {
  messageId: string
  replied?: boolean
  suppressed?: boolean
  nonce?: string
  drafts?: DiscordDraft[]
  archiveAfterReply?: boolean
}

export async function completeSession(
  client: Client, pendingSessions: Map<string, PendingSession>, registeringReplies: Map<string, Promise<void>>, body: string, baseUrl: string,
) {
  const data = JSON.parse(body) as Completion
  const pendingKey = `${data.sessionId}:${data.messageId}`
  if (!pendingSessions.has(pendingKey)) await registeringReplies.get(data.messageId)
  const pending = pendingSessions.get(pendingKey)
  if (!pending || pending.completing) return
  pending.completing = true
  try {
    if (!data.suppressed && (!data.replied || data.drafts?.length)) await postCompletion(client, pending, data, baseUrl)
    pendingSessions.delete(pendingKey)
  } finally {
    pending.completing = false
  }
}

async function postCompletion(client: Client, pending: PendingSession, data: Completion, baseUrl: string) {
  const target = await client.channels.fetch(pending.threadId ?? pending.channelId)
  if (!target || !('send' in target)) throw new Error('Discord completion channel is unavailable')
  const content = formatSessionResult(data, baseUrl)
  const message = { content, ...(data.nonce ? { nonce: data.nonce, enforceNonce: true } : {}) }

  if (pending.threadId || pending.directMessage) {
    const reply = pending.directMessage ? { messageReference: pending.messageId, failIfNotExists: false } : undefined
    if (!data.replied && !pending.answerPosted) {
      await target.send({ ...message, ...(reply ? { reply, allowedMentions: { parse: [], repliedUser: false } } : {}) })
      pending.answerPosted = true
    }
    const drafts = data.drafts ?? []
    for (let index = pending.draftsPosted ?? 0; index < drafts.length; index++) {
      const { content, nonce } = drafts[index]
      await target.send({
        content, nonce, enforceNonce: Boolean(nonce), ...(reply ? { reply } : {}),
        allowedMentions: { parse: [], repliedUser: false },
      })
      pending.draftsPosted = index + 1
    }
    if (pending.threadId && data.archiveAfterReply) {
      try {
        await (target as ThreadChannel).setArchived(true)
      } catch (err) {
        console.warn(`[Bot] Could not archive completed thread ${pending.threadId}:`, err)
      }
    }
    console.log(`[Bot] Posted session result in ${pending.threadId ?? pending.channelId}`)
    return
  }
  try {
    const originalMessage = await (target as TextChannel).messages.fetch(pending.messageId)
    await originalMessage.reply(message)
    console.log(`[Bot] Replied to message ${pending.messageId} with session result`)
  } catch {
    await (target as TextChannel).send(message)
    console.log(`[Bot] Posted session result in channel ${pending.channelId}`)
  }
}
