import { forkSession } from '@anthropic-ai/claude-agent-sdk'
import { randomUUID } from 'node:crypto'
import { getSessionJSONLPath, projectPathForTranscript } from '@/lib/claude-sessions/scanner'
import { sessionManager } from '@/lib/sdk/session-manager'
import { getSession } from '@/lib/store/sessions'
import { getContinuationProfile, loadPromptTemplate } from '@/lib/triggers/config'
import { DISCORD_DRAFT_INSTRUCTION, followUpPrompt, type ThreadLink } from './discord-threads'

interface ContinuationReply {
  threadId: string
  channelId: string
  author: string
  reply: string
  onEnded: (sessionId: string, reason: string, projectPath: string, notice?: string) => void
}

const FORK_FALLBACK_NOTICE = 'Could not fork the session that posted this; answering from a fresh session.'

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
  const transcript = local && !getSession(link.sessionId)?.sandboxed ? getSessionJSONLPath(link.sessionId) : null
  const forkDir = transcript
    ? getSession(link.sessionId)?.projectPath ?? projectPathForTranscript(transcript, link.sessionId) ?? link.projectPath
    : undefined
  if (forkDir) {
    try {
      const { sessionId } = await forkSession(link.sessionId, { dir: forkDir })
      return {
        sessionId, resume: true as const, projectPath: forkDir, label: 'reply:local',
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
      notice: local || link.pendingStart?.useHeadAsContext ? FORK_FALLBACK_NOTICE : undefined,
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

  const { profile, notice, ...start } = prepared
  const { sessionId, label, projectPath } = start
  const { pendingStart, ...previous } = link
  const discordReplies = { ...link.discordReplies }
  if (pendingStart) delete discordReplies[pendingStart.messageId]
  const next = { ...previous, discordReplies, sessionId, trigger: label, projectPath, ...(profile ? { profile } : {}) }
  beforeStart(next)
  const onSessionEnded = (id: string, reason: string) => {
    if (id !== sessionId) return
    sessionManager.removeListener('session_ended', onSessionEnded)
    return options.onEnded(id, reason, projectPath, notice)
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
