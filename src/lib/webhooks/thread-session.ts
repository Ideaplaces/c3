import { getSessionJSONLPath } from '@/lib/claude-sessions/scanner'
import { DEFAULT_MODEL } from '@/lib/models'
import { sessionManager } from '@/lib/sdk/session-manager'
import { getSession } from '@/lib/store/sessions'
import type { ChannelTrigger } from '@/lib/triggers/config'
import { followUpPrompt, isHomeThreadLabel, isThreadLinkExpired, linkThread, sessionForThread, type ThreadLink } from './discord-threads'

const busyThreads = new Set<string>()

/** Reserve the thread through precheck, session start or resume, and callback registration. */
export async function withThreadLock<T>(key: string | null, handle: () => Promise<T>, onBusy: () => T): Promise<T> {
  if (!key) return await handle()
  if (busyThreads.has(key)) return onBusy()
  busyThreads.add(key)
  try {
    return await handle()
  } finally {
    busyThreads.delete(key)
  }
}

export function resolveResumable(key: string, triggerName: string): string | null {
  const link = sessionForThread(key)
  const linked = link && isHomeThreadLabel(link.trigger) ? link.discordChannel : link
  if (!linked || linked.trigger !== triggerName) return null
  const { sessionId } = linked
  // A live cron session can post its Slack report before its transcript is on disk.
  if (key.startsWith('slack:') && sessionManager.isSessionActive(sessionId)) return sessionId
  return getSession(sessionId) && getSessionJSONLPath(sessionId) ? sessionId : null
}

type SessionEndListener = (sessionId: string, reason: string) => void

/** Resume a report's original session, with no fallback to starting a new one. */
export async function resumeOnly(options: {
  link: ThreadLink
  author: string
  reply: string
  model?: string
  maxDurationMs?: number
  permissionMode?: string
  isTriggerBusy: () => boolean
  beforeResume: () => void
  onEnded: (sessionId: string, reason: string, projectPath: string) => void
}): Promise<'resumed' | 'busy' | 'unavailable'> {
  const { link, author, reply, model, maxDurationMs, permissionMode, isTriggerBusy, beforeResume, onEnded } = options
  if (isThreadLinkExpired(link)) return 'unavailable'
  const { sessionId, trigger: label } = link
  if (sessionManager.isSessionActive(sessionId)) return 'busy'
  const session = getSession(sessionId)
  if ((!session && !link.projectPath) || !getSessionJSONLPath(sessionId)) return 'unavailable'
  if (isTriggerBusy()) return 'busy'

  beforeResume()
  const onSessionEnded: SessionEndListener = (sid, reason) => {
    if (sid !== sessionId) return
    sessionManager.removeListener('session_ended', onSessionEnded)
    return onEnded(sid, reason, link.projectPath ?? session?.projectPath ?? '')
  }
  sessionManager.on('session_ended', onSessionEnded)
  try {
    await sessionManager.resumeSession(sessionId, followUpPrompt(author, reply), {
      label, model, maxDurationMs, ...(permissionMode ? { permissionMode } : {}),
      ...(link.projectPath ? { projectPath: link.projectPath } : {}),
    })
    return 'resumed'
  } catch (err) {
    sessionManager.removeListener('session_ended', onSessionEnded)
    throw err
  }
}

export async function resumeOrStart(options: {
  key: string | null
  trigger: ChannelTrigger
  platform: 'Discord' | 'Slack'
  author: string
  reply?: string | null
  prompt: string | (() => string)
  startId?: string
  prepareRun?: (sessionId: string, status: 'started' | 'resumed', prompt: string) => string
  onLaunchRejected?: () => void
  onEnded?: SessionEndListener
}): Promise<{ sessionId: string; status: 'busy' | 'resumed' | 'started' }> {
  const { key, trigger, platform, author, reply, prompt, startId, prepareRun, onLaunchRejected, onEnded } = options
  const resumable = key && reply ? resolveResumable(key, trigger.name) : null
  if (resumable && sessionManager.isSessionActive(resumable)) return { sessionId: resumable, status: 'busy' }

  const label = `${platform.toLowerCase()}:${trigger.name}`
  const runOptions = { label, model: trigger.model || DEFAULT_MODEL, maxDurationMs: trigger.maxDurationMs }
  const expectedId = resumable || startId
  const onSessionEnded: SessionEndListener = (sessionId, reason) => {
    if (sessionId !== expectedId) return
    sessionManager.removeListener('session_ended', onSessionEnded)
    onEnded?.(sessionId, reason)
  }
  if (onEnded) sessionManager.on('session_ended', onSessionEnded)
  let launching = false
  try {
    if (resumable && reply) {
      const composed = followUpPrompt(author, reply, platform)
      const followUp = prepareRun ? prepareRun(resumable, 'resumed', composed) : composed
      launching = true
      await sessionManager.resumeSession(resumable, followUp, runOptions)
      console.log(`[Webhook] Resumed session ${resumable} for a reply in thread ${key} ("${trigger.name}")`)
      return { sessionId: resumable, status: 'resumed' }
    }

    const firstPrompt = typeof prompt === 'function' ? prompt() : prompt
    const preparedPrompt = prepareRun && startId ? prepareRun(startId, 'started', firstPrompt) : firstPrompt
    launching = true
    const sessionId = await sessionManager.startSession({
      ...runOptions,
      ...(startId ? { sessionId: startId } : {}),
      projectPath: trigger.projectPath,
      prompt: preparedPrompt,
      permissionMode: trigger.permissionMode || 'bypassPermissions',
    })
    launching = false
    if (key) linkThread(key, sessionId, trigger.name)
    console.log(`[Webhook] Started session ${sessionId} for trigger "${trigger.name}"`)
    return { sessionId, status: 'started' }
  } catch (err) {
    if (onEnded) sessionManager.removeListener('session_ended', onSessionEnded)
    if (onLaunchRejected && launching && expectedId && !sessionManager.isSessionActive(expectedId)) {
      onLaunchRejected()
    }
    throw err
  }
}

export function extractSessionSummary(events: { message: unknown }[], reason: string, maxChars?: number): string {
  for (let i = events.length - 1; i >= 0; i--) {
    const msg = events[i].message as { type?: string; message?: { content?: unknown } }
    if (msg.type !== 'assistant' || !msg.message) continue
    const { content } = msg.message
    if (typeof content === 'string' && content) return content.slice(0, maxChars)
    if (Array.isArray(content)) {
      const text = content.filter(part => part.type === 'text').map(part => part.text).join('\n')
      if (text) return text.slice(0, maxChars)
    }
  }
  return `Session completed (${reason})`
}
