import { sessionManager } from '@/lib/sdk/session-manager'
import { getContinuationProfile, getCronTrigger, getSlackTriggerByName } from '@/lib/triggers/config'
import { runningCronSession } from '@/lib/triggers/fire'
import { defaultContinuation, needsContinuation, startContinuation } from './continuation'
import { nonceFor, postDiscordMessage } from './discord-mirror'
import { isHomeThreadLabel, isThreadLinkExpired, recordHomeThreadReply, registerHomeThread, sessionForThread, type ReportThreadLabel, type ThreadLink } from './discord-threads'
import { resumeOnly, withThreadLock } from './thread-session'

export function linkHomeThread(messageId: string, sessionId: string, label: ReportThreadLabel) {
  return registerHomeThread(messageId, { sessionId, trigger: label })
}

function busy(link?: ThreadLink | null) {
  return Response.json({ status: 'busy', sessionId: link?.sessionId, trigger: link?.trigger }, { status: 409 })
}

async function postUnavailable(threadId: string, messageId: string, link: ThreadLink, token?: string, dmChannelId?: string) {
  const baseUrl = (process.env.C3_BASE_URL || 'http://localhost:8347').replace(/\/$/, '')
  const note = link.trigger.startsWith('continue:') || link.pendingStart
    ? 'This post can no longer be resumed from Discord. Its continuation profile is unavailable.'
    : `This report's session can no longer be resumed from Discord. View the original session: ${baseUrl}/sessions/${link.sessionId}`
  const posted = token && await postDiscordMessage(token, dmChannelId ?? threadId, note, dmChannelId ? messageId : undefined, undefined,
    nonceFor(`${threadId}:${messageId}:unavailable`))
  if (!posted) {
    console.error(`[Discord Home Thread] Could not post the unavailable-session note in ${threadId}`)
    return Response.json({ error: 'Could not post the session link in Discord' }, { status: 502 })
  }
  confirmReply(threadId, link, messageId)
  return Response.json({ status: 'unavailable' })
}

function confirmReply(threadId: string, link: ThreadLink, messageId: string, previous?: ThreadLink) {
  try {
    recordHomeThreadReply(threadId, link, messageId, 'resumed', previous)
  } catch (err) {
    console.error(`[Discord Home Thread] Could not confirm the receipt for ${messageId}:`, err)
  }
}

export async function handleHomeReply(options: {
  threadId: string
  channelId: string
  messageId?: string
  reply?: string | null
  author: string
  starterText?: string
  token?: string
  directMessage?: boolean
  onEnded: (sessionId: string, reason: string, projectPath: string, notice?: string) => void
}): Promise<Response | null> {
  const { threadId, messageId, reply, starterText, token } = options
  const dmChannelId = options.directMessage ? options.channelId : undefined

  return await withThreadLock(threadId, async () => {
    const existing = sessionForThread(threadId)
    const original = existing ?? (starterText === undefined ? null : defaultContinuation(threadId, starterText))
    if (!original || !isHomeThreadLabel(original.trigger)) return null
    if (dmChannelId && original.sourceChannelId && original.sourceChannelId !== dmChannelId) return null
    const link = dmChannelId ? { ...original, sourceChannelId: dmChannelId } : original
    if (!reply?.trim()) return Response.json({ status: 'ignored' })
    if (typeof messageId !== 'string' || !messageId.trim()) {
      return Response.json({ error: 'Missing messageId for a linked reply' }, { status: 400 })
    }

    const { sessionId, trigger: label } = link
    const firstReply = needsContinuation(link)
    const receipt = link.discordReplies?.[messageId]
    if (receipt === 'resumed') return Response.json({ status: 'already' })
    if (!firstReply && receipt === 'pending') {
      if (sessionManager.isSessionActive(sessionId)) return busy(link)
      return Response.json({ error: 'Previous reply delivery is unknown' }, { status: 503 })
    }
    if (isThreadLinkExpired(link)) return await postUnavailable(threadId, messageId, link, token, dmChannelId)

    const confirm = (accepted: ThreadLink) => {
      const active = dmChannelId ? { ...accepted, lastDirectReplyAt: new Date().toISOString() } : accepted
      confirmReply(threadId, active, messageId)
    }

    let recorded = false
    let staged: ThreadLink | undefined
    const recordPending = () => {
      recordHomeThreadReply(threadId, link, messageId, 'pending')
      recorded = true
    }
    try {
      if (firstReply) {
        if (!existing) recordHomeThreadReply(threadId, link, messageId)
        const started = await startContinuation(link, { ...options, reply }, next => {
          const pendingStart = next.profile
            ? { messageId, useHeadAsContext: link.trigger.startsWith('local:') || link.pendingStart?.useHeadAsContext }
            : undefined
          const pending = { ...next, pendingStart }
          recordHomeThreadReply(threadId, pending, messageId, 'pending', link)
          staged = pending
        })
        if (!started) return await postUnavailable(threadId, messageId, link, token, dmChannelId)
        confirm(started)
        console.log(`[Discord Home Thread] Started ${started.sessionId} in ${threadId} (${started.trigger})`)
        return Response.json({ status: 'started', sessionId: started.sessionId, trigger: started.trigger })
      }

      const name = label.slice(label.indexOf(':') + 1)
      const isCron = label.startsWith('cron:')
      const profile = link.profile ? getContinuationProfile(link.profile) : null
      const trigger = isCron ? getCronTrigger(name) : label.startsWith('slack:') ? getSlackTriggerByName(name) : profile
      const status = await resumeOnly({
        ...options, link, reply, model: trigger?.model, maxDurationMs: trigger?.maxDurationMs,
        permissionMode: label.startsWith('reply:') ? profile?.permissionMode ?? 'default' : undefined,
        isTriggerBusy: () => isCron && Boolean(runningCronSession(label)), beforeResume: recordPending,
      })
      if (status === 'busy') return busy(link)
      if (status === 'unavailable') return await postUnavailable(threadId, messageId, link, token, dmChannelId)

      confirm(link)
      console.log(`[Discord Home Thread] Resumed ${sessionId} in ${threadId} (${label})`)
      return Response.json({ status, sessionId, trigger: label })
    } catch (err) {
      console.error(`[Discord Home Thread] Could not answer ${messageId} in ${threadId}:`, err)
      const attempted = staged ?? (recorded ? link : undefined)
      if (attempted && !sessionManager.isSessionActive(attempted.sessionId)) {
        try {
          // A local fork already has a transcript, so keep it if the first turn could not launch.
          if (staged?.profile) recordHomeThreadReply(threadId, link, messageId, undefined, staged)
          else recordHomeThreadReply(threadId, attempted, messageId)
        } catch (writeError) {
          console.error(`[Discord Home Thread] Could not clear the receipt for ${messageId}:`, writeError)
        }
      }
      return Response.json({ error: 'Could not resume the report session' }, { status: 502 })
    }
  }, () => busy(sessionForThread(threadId)))
}
