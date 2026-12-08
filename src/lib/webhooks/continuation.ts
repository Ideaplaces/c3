import { forkSession } from '@anthropic-ai/claude-agent-sdk'
import { randomUUID } from 'node:crypto'
import { getSessionJSONLPath } from '@/lib/claude-sessions/scanner'
import { sessionManager } from '@/lib/sdk/session-manager'
import { getSession } from '@/lib/store/sessions'
import { getContinuationProfile, loadPromptTemplate } from '@/lib/triggers/config'
import { DISCORD_DRAFT_INSTRUCTION, followUpPrompt, type ThreadLink } from './discord-threads'

interface ContinuationReply {
  threadId: string
  channelId: string
  author: string
  reply: string
  onEnded: (sessionId: string, reason: string, projectPath: string) => void
}

export function defaultContinuation(threadId: string, head: string): ThreadLink {
  return { sessionId: `pending:${threadId}`, trigger: 'continue:default', linkedAt: new Date().toISOString(), head }
}

export function needsContinuation(link: ThreadLink): boolean {
  if (link.trigger.startsWith('local:') || link.trigger.startsWith('continue:')) return true
  // SessionManager writes the overlay before invoking the SDK. Without it or a
  // transcript, a staged profile launch can retry with the reserved ID.
  return Boolean(link.pendingStart && !sessionManager.isSessionActive(link.sessionId) &&
    !getSession(link.sessionId) && !getSessionJSONLPath(link.sessionId))
}

async function prepareContinuation(link: ThreadLink, { reply, author, threadId, channelId }: ContinuationReply) {
  const local = link.trigger.startsWith('local:')
  if (local && link.projectPath && getSessionJSONLPath(link.sessionId)) {
    try {
      const { sessionId } = await forkSession(link.sessionId, { dir: link.projectPath })
      return {
        sessionId, resume: true as const, projectPath: link.projectPath, label: 'reply:local',
        prompt: followUpPrompt(author, reply), permissionMode: 'default',
      }
    } catch (err) {
      console.warn(`[Discord Continuation] Could not fork ${link.sessionId} in ${threadId}:`, err)
    }
  }

  const profile = link.profile ?? (local ? 'default' : link.trigger.slice('continue:'.length))
  const config = getContinuationProfile(profile)
  if (!config) {
    console.warn(`[Discord Continuation] No profile "${profile}" for ${threadId}`)
    return null
  }
  const head = link.head ?? ''
  try {
    const prompt = loadPromptTemplate(config.prompt, {
      head, context: local || link.pendingStart?.useHeadAsContext ? head : link.context ?? '', reply, author, threadId, channelId,
    })
    return {
      sessionId: link.pendingStart ? link.sessionId : randomUUID(), label: `reply:${profile}`, profile, projectPath: config.projectPath,
      prompt: `${prompt.trimEnd()}\n\n${DISCORD_DRAFT_INSTRUCTION}`,
      model: config.model, maxDurationMs: config.maxDurationMs, permissionMode: config.permissionMode ?? 'default',
    }
  } catch (err) {
    console.error(`[Discord Continuation] Could not load profile "${profile}" for ${threadId}:`, err)
    return null
  }
}

export async function startContinuation(
  link: ThreadLink, options: ContinuationReply, beforeStart: (next: ThreadLink) => void,
): Promise<ThreadLink | null> {
  const prepared = await prepareContinuation(link, options)
  if (!prepared) return null

  const { profile, ...start } = prepared
  const { sessionId, label, projectPath } = start
  const { pendingStart, ...previous } = link
  const discordReplies = { ...link.discordReplies }
  if (pendingStart) delete discordReplies[pendingStart.messageId]
  const next = { ...previous, discordReplies, sessionId, trigger: label, projectPath, ...(profile ? { profile } : {}) }
  beforeStart(next)
  const onSessionEnded = (id: string, reason: string) => {
    if (id !== sessionId) return
    sessionManager.removeListener('session_ended', onSessionEnded)
    return options.onEnded(id, reason, projectPath)
  }
  sessionManager.on('session_ended', onSessionEnded)
  try {
    await sessionManager.startSession(start)
  } catch (err) {
    sessionManager.removeListener('session_ended', onSessionEnded)
    throw err
  }
  return next
}
