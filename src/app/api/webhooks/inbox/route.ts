import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { sessionManager } from '@/lib/sdk/session-manager'
import { getContinuationProfile } from '@/lib/triggers/config'
import { isReportThreadLabel, registerHomeThread, sessionForThread } from '@/lib/webhooks/discord-threads'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const nonempty = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim())
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

function registered(status: ReturnType<typeof registerHomeThread>) {
  return Response.json({ status }, { status: status === 'conflict' ? 409 : 200 })
}

function originKey(...fields: string[]): string {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

/**
 * The shared Discord poster calls this after posting a report, before a thread
 * exists. A thread opened on that report has the same ID as the source message.
 */
export async function POST(request: Request) {
  const expected = process.env.CCC_WEBHOOK_SECRET
  if (!expected || request.headers.get('Authorization') !== `Bearer ${expected}`) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return Response.json({ error: 'Body is not JSON' }, { status: 400 })
  }
  if (!isRecord(body)) {
    return Response.json({ error: 'Expected a report object' }, { status: 400 })
  }
  const { sourceChannelId, sourceMessageId, text, sessionId, origin } = body
  if (!nonempty(sourceChannelId) || !nonempty(sourceMessageId) || !nonempty(text)) {
    return Response.json({ error: 'sourceChannelId, sourceMessageId and text are required' }, { status: 400 })
  }
  if (sessionId !== undefined && !nonempty(sessionId)) {
    return Response.json({ error: 'sessionId must be a nonempty string' }, { status: 400 })
  }
  if (origin !== undefined && !isRecord(origin)) return Response.json({ error: 'Invalid origin' }, { status: 400 })

  try {
    if (!origin || origin.kind === 'c3') {
      const label = sessionId ? sessionManager.getActiveSession(sessionId)?.label : undefined
      if (!sessionId || !isReportThreadLabel(label)) return Response.json({ status: 'not-a-trigger-run' })
      return registered(registerHomeThread(sourceMessageId, { sessionId, trigger: label, sourceChannelId }))
    }
    if (origin.kind === 'local') {
      const { sessionId: id, cwd } = origin
      if (typeof id !== 'string' || !UUID.test(id) || !nonempty(cwd) || !isAbsolute(cwd) || cwd.includes('\0')) {
        return Response.json({ error: 'Local origin requires a session UUID and an absolute cwd' }, { status: 400 })
      }
      return registered(registerHomeThread(sourceMessageId, {
        sessionId: id, trigger: `local:${id.slice(0, 8)}`, projectPath: cwd, head: text, sourceChannelId,
        registration: originKey(sourceChannelId, 'local', id, cwd),
      }))
    }
    if (origin.kind === 'continue') {
      const { profile, context } = origin
      if (!nonempty(profile) || typeof context !== 'string' || context.length > 8000) {
        return Response.json({ error: 'Continuation origin requires a profile and context of at most 8000 characters' }, { status: 400 })
      }
      const registration = originKey(sourceChannelId, 'continue', profile, context)
      if (sessionForThread(sourceMessageId)?.registration === registration) return registered('already')
      if (!getContinuationProfile(profile)) return Response.json({ error: 'Unknown continuation profile' }, { status: 400 })
      return registered(registerHomeThread(sourceMessageId, {
        sessionId: `pending:${sourceMessageId}`, trigger: `continue:${profile}`, head: text, context, registration, sourceChannelId,
      }))
    }
    return Response.json({ error: 'Unknown origin kind' }, { status: 400 })
  } catch (err) {
    console.error(`[Discord Home Thread] Could not link report ${sourceMessageId}:`, err)
    return Response.json({ error: 'Could not link report' }, { status: 502 })
  }
}
