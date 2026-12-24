import { query, type Query, type SDKMessage, type Options } from '@anthropic-ai/claude-agent-sdk'
import { EventEmitter } from 'events'
import { randomUUID } from 'crypto'
import { hostname } from 'os'

import { createSession, updateSession, getSession } from '@/lib/store/sessions'
import { getSessionJSONLPath, getSessionLastActivityMs } from '@/lib/claude-sessions/scanner'
import { readSessionJSONL } from '@/lib/claude-sessions/reader'
import { basename } from 'path'
import { DEFAULT_MODEL } from '@/lib/models'
import { recordSessionEndedWithoutResult, recordSessionUsage, startUsageTracking, trackAssistantUsage } from '@/lib/usage'
import { agentEnv } from '@/lib/sdk/agent-env'
import { isWaitingOnTask, nextOpenTasks, type OpenTasks } from '@/lib/sdk/open-tasks'
import { sandboxOptions, type SessionSandbox } from '@/lib/sdk/sandbox'

interface ActiveSession {
  id: string
  query: Query
  abortController: AbortController
  projectPath: string
  label: string
  model: string
  /** This session's own cap, when its trigger set one; else MAX_SESSION_DURATION_MS. */
  maxDurationMs?: number
}

type StartSessionParams = {
  projectPath: string
  prompt: string
  permissionMode: string
  model?: string
  /** Who started it, for the usage ledger: `cron:<trigger>`, `slack:<trigger>`, `discord:<trigger>`, `web`. */
  label?: string
  /** The trigger's own duration cap in ms; unset means the process default. */
  maxDurationMs?: number
  sandbox?: SessionSandbox
} & ({ sessionId?: string; resume?: false } | { sessionId: string; resume: true })

type ResumeSessionOptions = {
  label?: string
  maxDurationMs?: number
  model?: string
  permissionMode?: string
  projectPath?: string
}

function permissionOptions(mode?: string): Pick<Options, 'permissionMode' | 'allowDangerouslySkipPermissions'> {
  if (mode === 'acceptEdits' || mode === 'default' || mode === 'plan' || mode === 'dontAsk' || mode === 'auto') {
    return { permissionMode: mode }
  }
  return { permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true }
}

// Classic stall: the SDK generator stops emitting events for this long → abort
// and force-emit session_ended so Slack/Discord replies still fire. Configurable
// via env for jobs that legitimately think for a long time.
const STALL_TIMEOUT_MS = parseInt(process.env.C3_SESSION_STALL_TIMEOUT_MS || '600000', 10)
const STALL_CHECK_INTERVAL_MS = 60_000
// JSONL self-heal: when the SDK's on-disk session file has stopped growing
// AND the iterator has gone quiet, the agent is done but the iterator hung.
// The JSONL is our independent source of truth. Recover by force-emitting
// session_ended as 'completed' so listeners pick up the agent's final output.
const JSONL_IDLE_RECOVERY_MS = parseInt(process.env.C3_JSONL_IDLE_RECOVERY_MS || '90000', 10)
// How long a session with only a background shell open may stay silent. Anything
// else open (a sub-agent) holds it to the duration cap.
const SHELL_WAIT_MS = parseInt(process.env.C3_SHELL_WAIT_MS || '900000', 10)
// Hard cap: no session can run longer than this. Ultimate safety net.
const MAX_SESSION_DURATION_MS = parseInt(process.env.C3_MAX_SESSION_DURATION_MS || '1800000', 10)

export class SessionManager extends EventEmitter {
  private activeSessions = new Map<string, ActiveSession>()
  private eventBuffers = new Map<string, { sessionId: string; message: unknown }[]>()
  /**
   * Where the current run's events start in the session's buffer. A resumed
   * session keeps its whole history in one buffer, and a reply to the newest
   * message must be read from this run only, not from an earlier answer.
   */
  private runStart = new Map<string, number>()
  private lastEventTime = new Map<string, number>()
  private sessionStartTime = new Map<string, number>()

  /**
   * The id of a live session carrying this label, or null.
   *
   * A trigger must not start while its previous run is still going. On
   * 2026-09-14 two sessions drove the same TourCockpit catch-up loop into the
   * same checkout and the same watermarks at once, and the only reason nothing
   * was lost is that someone noticed. The cron webhook asks this before it
   * runs a precheck or starts anything; a session the watchdog has marked as
   * stalled counts as gone, because it is about to be ended anyway.
   */
  runningSessionWithLabel(label: string): string | null {
    for (const [sid, active] of this.activeSessions) {
      if (active.label === label && !this.stalledSessions.has(sid)) return sid
    }
    return null
  }
  private stalledSessions = new Map<string, string>()
  private openTasks = new Map<string, OpenTasks>()
  private reportedQueries = new WeakSet<Query>()
  private watchdogInterval: NodeJS.Timeout

  constructor() {
    super()
    this.watchdogInterval = setInterval(() => this.checkStalledSessions(), STALL_CHECK_INTERVAL_MS)
    // Don't keep the Node process alive just for this timer.
    this.watchdogInterval.unref?.()
  }

  private checkStalledSessions() {
    const now = Date.now()
    for (const [sid, active] of this.activeSessions) {
      if (this.stalledSessions.has(sid)) continue

      const lastEvent = this.lastEventTime.get(sid) ?? now
      const eventAgeMs = now - lastEvent

      const sessionStart = this.sessionStartTime.get(sid) ?? now
      const sessionAgeMs = now - sessionStart

      // Independent disk-based signal: has the SDK stopped writing the session
      // file? If yes, the agent is done or waiting on an open task, checked below.
      //
      // This counts subagent transcripts too. A session that delegates with the
      // Task tool writes nothing to its own JSONL while the subagent runs, so
      // looking at the parent file alone reports a working session as hung and
      // kills it mid-investigation.
      let jsonlIdleMs: number | null = null
      const lastActivityMs = getSessionLastActivityMs(sid)
      if (lastActivityMs !== null) {
        jsonlIdleMs = now - lastActivityMs
      }

      const isClassicStall = eventAgeMs > STALL_TIMEOUT_MS
      const isHungIterator =
        jsonlIdleMs !== null &&
        jsonlIdleMs > JSONL_IDLE_RECOVERY_MS &&
        eventAgeMs > JSONL_IDLE_RECOVERY_MS
      const isOverMaxDuration = sessionAgeMs > (active.maxDurationMs ?? MAX_SESSION_DURATION_MS)

      if (!isClassicStall && !isHungIterator && !isOverMaxDuration) continue

      const openTasks = this.openTasks.get(sid) ?? new Map<string, string>()
      const openTaskCount = openTasks.size
      if (!isOverMaxDuration && isWaitingOnTask(openTasks, eventAgeMs, SHELL_WAIT_MS)) continue

      // A wait cut short is a failure to report, never a clean recovery.
      const reason = openTaskCount > 0
        ? (isOverMaxDuration ? 'max-duration-exceeded' : 'shell-wait-expired')
        : isHungIterator
        ? 'hung-iterator-recovered'
        : isOverMaxDuration
          ? 'max-duration-exceeded'
          : 'stalled'

      console.warn(
        `[SessionManager] Session ${sid} self-healing (${reason}): ` +
          `eventAge=${Math.round(eventAgeMs / 1000)}s, ` +
          `jsonlIdle=${jsonlIdleMs !== null ? Math.round(jsonlIdleMs / 1000) + 's' : 'n/a'}, ` +
          `sessionAge=${Math.round(sessionAgeMs / 1000)}s, ` +
          `openTasks=${openTaskCount}`,
      )
      this.stalledSessions.set(sid, reason)
      // A run ended here never sends a result, so it would leave no ledger
      // line: the 30-minute run of 2026-09-23 posted, opened its pull request
      // and vanished from the rollup. Write what was counted so far.
      void recordSessionEndedWithoutResult(sid, reason, {
        label: active.label,
        projectPath: active.projectPath,
        model: active.model,
        durationMs: sessionAgeMs,
      })
      try {
        active.abortController.abort()
      } catch (err) {
        console.error(`[SessionManager] Abort failed for ${sid}:`, err)
      }
      // In case abort does not propagate into the generator, force-emit
      // session_ended after a short grace period so Slack/Discord replies fire.
      // For the hung-iterator case, the JSONL on disk already contains the full
      // agent output, so listeners extracting a summary still get it.
      setTimeout(() => {
        if (this.activeSessions.get(sid)?.query === active.query) {
          console.warn(
            `[SessionManager] Session ${sid} did not exit after abort. Force-emitting session_ended (${reason}).`,
          )
          this.reportedQueries.add(active.query)
          this.cleanupSessionState(sid)
          const isRecovery = reason === 'hung-iterator-recovered'
          // A recovered hang keeps an error its result already recorded, so a chain does not hand on.
          if (!(isRecovery && getSession(sid)?.status === 'error')) {
            updateSession(sid, {
              status: isRecovery ? 'completed' : 'error',
              ...(isRecovery ? {} : { errorMessage: `${reason}: no SDK events within timeout` }),
            })
          }
          this.emit('session_ended', sid, reason)
        }
      }, 30_000)
    }
  }

  // Cleanup that every path out of a session must call, so the session-start
  // map never leaks even if processMessages rejects synchronously.
  private cleanupSessionState(sessionId: string) {
    this.activeSessions.delete(sessionId)
    this.lastEventTime.delete(sessionId)
    this.sessionStartTime.delete(sessionId)
    this.stalledSessions.delete(sessionId)
    this.openTasks.delete(sessionId)
  }

  async startSession(params: StartSessionParams): Promise<string> {
    const { projectPath, prompt, permissionMode, model } = params
    const label = params.label ?? 'unlabelled'
    const sessionId = params.sessionId ?? randomUUID()
    // Always pin the model explicitly. Without this the SDK falls back to the
    // CLI's own default, which drifts from what we record and show for the session.
    const resolvedModel = model || DEFAULT_MODEL
    const abortController = new AbortController()

    const cleanEnv = agentEnv(process.env, sessionId, label)

    const options: Options = {
      ...(params.resume ? { resume: sessionId } : { sessionId }),
      cwd: projectPath,
      abortController,
      includePartialMessages: true,
      settingSources: ['project'],
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      env: cleanEnv,
      model: resolvedModel,
      ...permissionOptions(permissionMode),
      ...(params.sandbox ? sandboxOptions(params.sandbox, projectPath) : {}),
    }

    // Track session in CCC overlay (for active session metadata)
    createSession({
      id: sessionId,
      projectPath,
      projectName: basename(projectPath),
      machineName: hostname(),
      status: 'running',
      permissionMode: params.sandbox ? 'dontAsk' : permissionMode,
      model: resolvedModel,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      turnCount: 0,
      totalCostUsd: 0,
      firstPrompt: prompt,
      lastPrompt: prompt,
      source: label,
      ...(params.sandbox ? { sandboxed: true } : {}),
    })

    const q = query({ prompt, options })

    this.activeSessions.set(sessionId, {
      id: sessionId,
      query: q,
      abortController,
      projectPath,
      label,
      model: resolvedModel,
      ...(params.maxDurationMs ? { maxDurationMs: params.maxDurationMs } : {}),
    })
    this.sessionStartTime.set(sessionId, Date.now())
    startUsageTracking(sessionId, label)

    // Fire-and-forget, but catch rejections so a single bad session cannot
    // silently break session_ended emission for every subsequent session.
    this.processMessages(sessionId, q).catch((err) => this.onProcessMessagesRejection(sessionId, err))

    return sessionId
  }

  private onProcessMessagesRejection(sessionId: string, err: unknown) {
    console.error(`[SessionManager] processMessages rejected for ${sessionId}:`, err)
    if (!this.activeSessions.has(sessionId)) return
    this.cleanupSessionState(sessionId)
    const errMessage = err instanceof Error ? err.message : String(err)
    updateSession(sessionId, { status: 'error', errorMessage: errMessage })
    this.emit('session_ended', sessionId, errMessage)
  }

  /**
   * Continue a session with a new message. `label` and `maxDurationMs` let a
   * trigger resume its own session (a Discord thread follow-up) and still be
   * counted and capped as that trigger, not as an anonymous 'resume'.
   */
  async resumeSession(sessionId: string, prompt: string, opts: ResumeSessionOptions = {}): Promise<void> {
    if (getSession(sessionId)?.sandboxed) {
      throw new Error(`Session ${sessionId} ran sandboxed over untrusted input and cannot be resumed with full tools; start a new session and paste what it needs.`)
    }
    const active = this.activeSessions.get(sessionId)

    if (active) {
      // Session is still active, send message via streamInput
      await active.query.streamInput(
        (async function* () {
          yield {
            type: 'user' as const,
            message: { role: 'user' as const, content: prompt },
            parent_tool_use_id: null,
            session_id: sessionId,
          }
        })()
      )
      return
    }

    // Session is not active. Resume using the session ID directly.
    // CCC passes sessionId to the SDK on start, so they share the same ID.
    // CLI sessions also use the SDK session ID as the session identifier.
    const sessionMeta = getSession(sessionId)
    const projectPath = opts.projectPath ?? sessionMeta?.projectPath ?? ''

    const abortController = new AbortController()

    const cleanEnv = agentEnv(process.env, sessionId)

    this.runStart.set(sessionId, this.eventBuffers.get(sessionId)?.length ?? 0)
    const model = opts.model ?? sessionMeta?.model
    const options: Options = {
      resume: sessionId,
      ...(model ? { model } : {}),
      abortController,
      includePartialMessages: true,
      settingSources: ['project'],
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      env: cleanEnv,
      ...(projectPath && { cwd: projectPath }),
      ...permissionOptions(opts.permissionMode),
    }

    const q = query({ prompt, options })

    this.activeSessions.set(sessionId, {
      id: sessionId,
      query: q,
      abortController,
      projectPath,
      label: opts.label ?? 'resume',
      model: model ?? DEFAULT_MODEL,
      ...(opts.maxDurationMs ? { maxDurationMs: opts.maxDurationMs } : {}),
    })
    this.sessionStartTime.set(sessionId, Date.now())
    if (opts.label) startUsageTracking(sessionId, opts.label)

    // Create/update CCC overlay entry
    if (sessionMeta) {
      updateSession(sessionId, { status: 'running', lastPrompt: prompt })
    } else {
      createSession({
        id: sessionId,
        projectPath,
        projectName: basename(projectPath || 'unknown'),
        machineName: hostname(),
        status: 'running',
        permissionMode: '',
        model: '',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        turnCount: 0,
        totalCostUsd: 0,
        firstPrompt: prompt,
        lastPrompt: prompt,
        source: opts.label ?? 'resume',
      })
    }

    this.processMessages(sessionId, q).catch((err) => this.onProcessMessagesRejection(sessionId, err))
  }

  stopSession(sessionId: string): void {
    const active = this.activeSessions.get(sessionId)
    if (active) {
      this.reportedQueries.add(active.query)
      active.query.close()
      this.cleanupSessionState(sessionId)
      updateSession(sessionId, { status: 'idle' })
      this.emit('session_ended', sessionId, 'stopped')
    }
  }

  getActiveSession(sessionId: string): ActiveSession | undefined {
    return this.activeSessions.get(sessionId)
  }

  isSessionActive(sessionId: string): boolean {
    return this.activeSessions.has(sessionId)
  }

  /** The events of the session's current or last run only (see runStart). */
  getRunEvents(sessionId: string): { sessionId: string; message: unknown }[] {
    const start = this.runStart.get(sessionId)
    if (start === undefined) return this.getBufferedEvents(sessionId)
    return (this.eventBuffers.get(sessionId) ?? []).slice(start)
  }

  getBufferedEvents(sessionId: string): { sessionId: string; message: unknown }[] {
    // Check in-memory buffer first (active/recent sessions)
    const memoryBuffer = this.eventBuffers.get(sessionId)
    if (memoryBuffer && memoryBuffer.length > 0) {
      return memoryBuffer
    }

    // Fall back to Claude Code's native JSONL storage
    const jsonlPath = getSessionJSONLPath(sessionId)
    if (jsonlPath) {
      const events = readSessionJSONL(jsonlPath)
      if (events.length > 0) {
        // Cache in memory for fast subsequent reads
        this.eventBuffers.set(sessionId, events)
        return events
      }
    }

    return []
  }

  private async processMessages(sessionId: string, q: Query) {
    // Initialize event buffer only if it doesn't exist (preserves history across resumes)
    if (!this.eventBuffers.has(sessionId)) {
      this.eventBuffers.set(sessionId, [])
    }

    this.lastEventTime.set(sessionId, Date.now())

    try {
      for await (const message of q) {
        if (this.reportedQueries.has(q)) return
        this.lastEventTime.set(sessionId, Date.now())
        this.openTasks.set(sessionId, nextOpenTasks(this.openTasks.get(sessionId) ?? new Map(), message))
        // Buffer the event in memory for late subscribers
        const event = { sessionId, message }
        const buffer = this.eventBuffers.get(sessionId)
        if (buffer) {
          buffer.push(event)
        }
        // SDK automatically persists to ~/.claude/projects/ JSONL
        this.emit('sdk_event', sessionId, message)
        if (message.type === 'assistant') {
          // Live usage: alert while the run is still stoppable, not after.
          void trackAssistantUsage(sessionId, (message as { message?: { usage?: Parameters<typeof trackAssistantUsage>[1] } }).message?.usage)
        }
        this.handleMessageMetadata(sessionId, message)
      }

      // Generator completed normally
      if (this.reportedQueries.has(q)) return
      this.cleanupSessionState(sessionId)
      const currentSession = getSession(sessionId)
      if (!currentSession || !['completed', 'error'].includes(currentSession.status)) {
        updateSession(sessionId, { status: 'idle' })
      }
      this.emit('session_ended', sessionId, 'completed')
    } catch (error) {
      // The force-emit or a stop already reported this iterator. Writing again
      // would flip its row and could delete a newer run on the same id.
      if (this.reportedQueries.has(q)) {
        console.warn(`[SessionManager] Late iterator error ignored for ${sessionId}:`, error)
        return
      }
      const stallReason = this.stalledSessions.get(sessionId)
      const wasStalled = stallReason !== undefined
      const stallLabel = stallReason === 'max-duration-exceeded' || stallReason === 'shell-wait-expired' ? stallReason : 'stalled'
      const active = this.activeSessions.get(sessionId)
      const startedAt = this.sessionStartTime.get(sessionId)
      this.cleanupSessionState(sessionId)
      // A generator that threw sent no result either; the self-heal path may
      // already have written the line, in which case this is a no-op.
      void recordSessionEndedWithoutResult(sessionId, wasStalled ? stallLabel : 'error', {
        label: active?.label ?? 'unlabelled',
        projectPath: active?.projectPath ?? '',
        model: active?.model ?? '',
        durationMs: startedAt ? Date.now() - startedAt : 0,
      })
      const errorMessage = wasStalled
        ? `${stallLabel}: SDK generator aborted after no events within timeout`
        : error instanceof Error ? error.message : 'Unknown error'
      updateSession(sessionId, { status: 'error', errorMessage })
      this.emit('session_ended', sessionId, wasStalled ? stallLabel : errorMessage)
    }
  }

  private handleMessageMetadata(sessionId: string, message: SDKMessage) {
    if (message.type === 'result') {
      const active = this.activeSessions.get(sessionId)
      // Every finished run gets a ledger line; only an outlier reaches Discord.
      void recordSessionUsage(message, {
        sessionId,
        label: active?.label ?? 'unlabelled',
        projectPath: active?.projectPath ?? '',
        model: active?.model ?? '',
      })
      // The SDK can send subtype "success" with is_error set (an expired login at the first call):
      // that run did nothing, so it is an error, and a chain must not fire its next link on it.
      if (message.subtype === 'success' && !message.is_error) {
        updateSession(sessionId, {
          turnCount: message.num_turns,
          totalCostUsd: message.total_cost_usd,
          status: 'completed',
        })
      } else {
        updateSession(sessionId, {
          turnCount: message.num_turns,
          totalCostUsd: message.total_cost_usd,
          status: 'error',
          errorMessage: message.subtype === 'success' ? message.result : message.errors?.[0],
        })
      }
    }
  }
}

// Singleton, registered on globalThis. This module is loaded twice in the c3
// process: the tsx graph (server.ts, the ws handler) and the webpack bundle
// (.next webhook routes) each instantiate their own copy of the module. Two
// managers means two activeSessions maps: the browser could never see a cron,
// Slack, or Discord session as active, its Stop button was a no-op for them,
// and reattaching to a running webhook session fell back to guessing liveness
// from the JSONL file. globalThis is shared by both module graphs, so both
// resolve to the one manager that actually owns the sessions.
const globalScope = globalThis as typeof globalThis & { __c3SessionManager?: SessionManager }
export const sessionManager: SessionManager = (globalScope.__c3SessionManager ??= new SessionManager())
