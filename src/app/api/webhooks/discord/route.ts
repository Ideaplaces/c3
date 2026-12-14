import { extractDiscordDrafts } from '@/lib/discord-bot/drafts'
import { formatSessionResult, isHomeReplyTrigger } from '@/lib/discord-bot/logic'
import { sessionManager } from '@/lib/sdk/session-manager'
import { getChannelTrigger, loadPromptTemplate } from '@/lib/triggers/config'
import { runPrecheck } from '@/lib/triggers/precheck'
import { recordSkippedRun } from '@/lib/usage'
import { nonceFor, postDiscordMessage } from '@/lib/webhooks/discord-mirror'
import { archiveThread, directMessageConversation, sessionForThread, shouldArchiveThread } from '@/lib/webhooks/discord-threads'
import { detectSessionFailure } from '@/lib/webhooks/failure-detector'
import { surfaces } from '@/lib/webhooks/report-asks'
import { handleHomeReply } from '@/lib/webhooks/home-thread'
import { extractSessionSummary, resumeOrStart, withThreadLock } from '@/lib/webhooks/thread-session'

export async function POST(request: Request) {
  const authHeader = request.headers.get('Authorization')
  const expectedSecret = process.env.CCC_WEBHOOK_SECRET
  if (!expectedSecret || authHeader !== `Bearer ${expectedSecret}`) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const body = await request.json()
  const {
    channelId, message, author, messageId, threadId, threadCreated, followUp,
    homeThread, preferHome, directMessage, originReply, callbackUrl, starterText, starterAuthorIsBot, authorIsBot,
  } = body as {
    channelId?: string; message?: string; author?: string; messageId?: string; threadId?: string; threadCreated?: boolean
    callbackUrl?: string
    /** The person's new message alone, the original session already has the context. */
    followUp?: string
    homeThread?: boolean
    preferHome?: boolean
    directMessage?: { targetId?: string }
    starterText?: string
    starterAuthorIsBot?: boolean
    authorIsBot?: boolean
    /** The reply's own thread when a trigger is configured directly on it. */
    originReply?: { threadId: string; parentChannelId?: string | null; messageId: string; text: string }
  }
  const reply = typeof followUp === 'string' && followUp.trim() ? followUp : null
  const replyThreadId = originReply?.threadId || threadId
  const isThreadReply = replyThreadId && (homeThread === true || Boolean(originReply) || typeof followUp === 'string')
  if (!channelId || (!message && !isThreadReply)) {
    return Response.json({ error: 'Missing channelId or message' }, { status: 400 })
  }

  const botStarter = starterAuthorIsBot === true && typeof starterText === 'string' ? starterText : undefined
  if (directMessage) {
    if (!reply) return Response.json({ status: 'ignored' })
    if (typeof messageId !== 'string' || !messageId.trim()) {
      return Response.json({ error: 'Missing messageId for a direct reply' }, { status: 400 })
    }
    if (directMessage.targetId !== undefined &&
        (typeof directMessage.targetId !== 'string' || !directMessage.targetId.trim() || botStarter === undefined)) {
      return Response.json({ error: 'Expected a verified direct reply target' }, { status: 400 })
    }
    return await withThreadLock(`discord-dm-reply:${messageId}`, async () => {
      // A Reply to the bot's own answer (not a registered post) continues the conversation that answer belongs to.
      const target = directMessage.targetId && sessionForThread(directMessage.targetId) ? directMessage.targetId : undefined
      const conversationId = target ?? directMessageConversation(channelId, messageId) ?? directMessage.targetId
      if (!conversationId) return Response.json({ status: 'ignored' })
      const token = process.env.DISCORD_BOT_TOKEN
      const handled = await handleHomeReply({
        channelId, threadId: conversationId, messageId, reply, author: author || 'someone', token, starterText: botStarter,
        directMessage: true,
        onEnded: (sessionId, reason, projectPath, notice) => postSessionResult({
          sessionId, reason, projectPath, channelId, messageId, callbackUrl, token, notice,
          directMessage: true, automatic: false,
        }),
      })
      return handled ?? Response.json({ status: 'ignored' })
    }, () => Response.json({ status: 'busy' }, { status: 409 }))
  }

  const trigger = getChannelTrigger(channelId)
  let parentTrigger = trigger
  if (originReply) parentTrigger = originReply.parentChannelId ? getChannelTrigger(originReply.parentChannelId) : null
  const preferConfiguredHome = preferHome === true && !originReply && parentTrigger && isHomeReplyTrigger(parentTrigger)
  if (replyThreadId && isThreadReply && (!parentTrigger?.thread || preferConfiguredHome)) {
    const replyMessageId = originReply?.messageId ?? messageId
    const configuredToken = (homeThread === true || preferConfiguredHome) && !originReply ? undefined : trigger?.discordBotToken
    const token = configuredToken || process.env.DISCORD_BOT_TOKEN
    const handled = await handleHomeReply({
      channelId: originReply?.parentChannelId || channelId,
      threadId: replyThreadId, messageId: replyMessageId, reply: originReply?.text ?? reply, author: author || 'someone', token,
      starterText: homeThread === true || preferConfiguredHome ? botStarter : undefined,
      onEnded: (sessionId, reason, projectPath, notice) => postSessionResult({
        sessionId, reason, projectPath, channelId, threadId: replyThreadId, messageId: replyMessageId, callbackUrl,
        token, notice, automatic: false,
      }),
    })
    if (handled) return handled
  }
  if (homeThread === true) return Response.json({ status: 'ignored' })

  if (!trigger) {
    if (replyThreadId) return Response.json({ status: 'ignored' })
    console.log(`[Webhook] No trigger configured for channel ${channelId}`)
    return Response.json({ error: 'Channel not configured' }, { status: 404 })
  }
  if (!message) return Response.json({ error: 'Missing message' }, { status: 400 })

  console.log(`[Webhook] Trigger "${trigger.name}" fired by ${author} in channel ${channelId}`)

  const threadKey = trigger.thread && threadId ? threadId : null
  const token = trigger.discordBotToken || process.env.DISCORD_BOT_TOKEN
  const handle = async (): Promise<Response> => {
    const prompt = loadPromptTemplate(trigger.prompt, {
      message,
      author: author || 'unknown',
      channel: trigger.name,
      channelId,
      messageId: messageId || '',
      threadId: threadId || '',
      timestamp: new Date().toISOString(),
    })

    if (trigger.precheck) {
      const check = await runPrecheck(trigger.precheck, trigger.projectPath, {
        C3_MESSAGE: String(message),
        C3_CHANNEL_ID: String(trigger.channelId ?? ''),
        C3_MESSAGE_TS: messageId || '',
        C3_AUTHOR: author || '',
      })
      if (!check.proceed) {
        console.log(`[Discord Webhook] Precheck skipped "${trigger.name}" (exit ${check.exitCode}): ${check.reason}`)
        recordSkippedRun(`discord:${trigger.name}`, trigger.projectPath, check.reason)
        // Only an empty thread the bot just opened is safe to archive here.
        if (token && threadKey && threadCreated === true && !followUp && trigger.webhookId) await archiveThread(token, threadKey)
        return Response.json({ trigger: trigger.name, status: 'skipped', reason: check.reason })
      }
    }

    const { sessionId, status } = await resumeOrStart({
      key: threadKey, trigger, platform: 'Discord', author: author || 'someone', reply, prompt,
    })
    if (status === 'busy') {
      return Response.json({ trigger: trigger.name, status, sessionId }, { status: 409 })
    }

    const automatic = !reply && (authorIsBot === true || (Boolean(trigger.webhookId) && !trigger.mention))
    const onSessionEnded = async (sid: string, reason: string) => {
      if (sid !== sessionId) return
      sessionManager.removeListener('session_ended', onSessionEnded)
      await postSessionResult({
        sessionId, reason, projectPath: trigger.projectPath, channelId, threadId, messageId, callbackUrl, token,
        automatic,
      })
    }
    sessionManager.on('session_ended', onSessionEnded)
    return Response.json({ sessionId, trigger: trigger.name, status })
  }

  return await withThreadLock(threadKey, handle, () => Response.json({ trigger: trigger.name, status: 'busy' }, { status: 409 }))
}

async function postSessionResult(options: {
  sessionId: string
  reason: string
  projectPath: string
  channelId: string
  threadId?: string
  messageId?: string
  callbackUrl?: string
  token?: string
  directMessage?: boolean
  notice?: string
  automatic: boolean
}): Promise<void> {
  const { sessionId, reason, projectPath, channelId, threadId, messageId, callbackUrl, token, directMessage, notice, automatic } = options
  console.log(`[Webhook] Session ${sessionId} ended (${reason})`)
  try {
    const events = sessionManager.getRunEvents(sessionId)
    const failure = detectSessionFailure(events, reason)
    const summary = extractSessionSummary(events, reason)
    const { answer, drafts, oversized } = (threadId || directMessage) && !failure.failed
      ? extractDiscordDrafts(summary)
      : { answer: summary, drafts: [], oversized: false }
    const notices = notice ? [notice] : []
    if (oversized) notices.push("A draft exceeded Discord's 2,000-character limit. Read it in full in the session.")
    const result = {
      sessionId, reason, summary: answer.slice(0, 1500), projectPath, failed: failure.failed,
      failureReason: failure.failed ? failure.reason : undefined,
      ...(notices.length ? { notices } : {}),
    }

    const nonce = messageId ? nonceFor(`${sessionId}:${messageId}`) : undefined
    const pendingDrafts = drafts.map(({ content, index }) => ({
      content, nonce: nonceFor(`${sessionId}:${messageId ?? threadId}:draft:${index}`),
    }))
    const archive = threadId && shouldArchiveThread({ automatic, failed: failure.failed, summary })
    const suppressed = automatic && !failure.failed && !drafts.length && !surfaces(summary)
    let replied = false
    if (suppressed) {
      console.log(`[Webhook] Session ${sessionId} needs nobody, no Discord reply (the session is the record)`)
      if (token && archive) await archiveThread(token, threadId)
    } else if (token && (threadId || messageId)) {
      const destination = threadId ?? channelId
      const replyTo = threadId ? undefined : messageId
      const baseUrl = process.env.C3_BASE_URL || 'http://localhost:8347'
      const content = formatSessionResult(result, baseUrl)
      const posted = await postDiscordMessage(token, destination, content, replyTo, undefined, nonce)
      if (posted) {
        replied = true
        console.log(`[Webhook] Discord reply sent for session ${sessionId}`)
        while (pendingDrafts.length) {
          const draft = pendingDrafts[0]
          if (!await postDiscordMessage(token, destination, draft.content, replyTo, undefined, draft.nonce)) break
          pendingDrafts.shift()
        }
        if (threadId && !pendingDrafts.length && archive) {
          await archiveThread(token, threadId)
        }
      } else {
        console.error(`[Webhook] Discord reply failed for session ${sessionId}`)
      }
    }

    // The bot also receives the completion to clear its pending session.
    if (callbackUrl) {
      const request = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...result, replied, nonce, messageId, ...(suppressed ? { suppressed: true } : {}),
          ...(pendingDrafts.length ? { drafts: pendingDrafts, archiveAfterReply: Boolean(archive) } : {}),
        }),
      }
      const callback = await notifyGateway(callbackUrl, request, Boolean(pendingDrafts.length))
      if (!callback.ok) console.error(`[Webhook] Discord callback for ${sessionId} failed: HTTP ${callback.status}`)
    }
  } catch (err) {
    console.error(`[Webhook] Discord completion failed for session ${sessionId}:`, err)
  }
}

async function notifyGateway(url: string, request: RequestInit, retryDraftDelivery: boolean): Promise<Response> {
  try {
    const response = await fetch(url, request)
    if (!retryDraftDelivery || response.status < 500) return response
  } catch (err) {
    if (!retryDraftDelivery) throw err
    console.warn('[Webhook] Lost Discord draft callback response, retrying:', err)
  }
  return await fetch(url, request)
}
