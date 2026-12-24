import type { PermissionMode } from '@anthropic-ai/claude-agent-sdk'
import fs from 'fs'
import path from 'path'

export interface ChannelTrigger {
  name: string
  /**
   * Shell command run in projectPath before the session starts, with the
   * triggering message in C3_MESSAGE, C3_CHANNEL_ID, C3_MESSAGE_TS (Slack ts
   * or Discord message id) and C3_AUTHOR. Exit 0 starts the session; any other
   * exit skips it at zero tokens. Lets an alert channel drop a signature that
   * was already investigated this week instead of paying for it again.
   */
  precheck?: string
  /**
   * How long one run of this trigger may take, in ms, before C3 ends it as
   * max-duration-exceeded. Unset means the process default (C3_MAX_SESSION_DURATION_MS,
   * 30 minutes). A reviewer that opens a pull request and then waits for CI
   * needs more: faro-review was ended at 30:27 on 2026-09-23 while writing the
   * follow-up that would have merged, and the ledger never heard of the run.
   */
  maxDurationMs?: number
  /**
   * Minimum gap in ms between two sessions on this channel. Defaults to the
   * poller's 5 minutes, which folds an alert burst into one investigation.
   * Set 0 on a channel where every message is its own case (NPS scores,
   * support tickets); a message skipped for cooldown is never retried.
   */
  cooldownMs?: number
  channelId: string
  prompt: string
  projectPath: string
  permissionMode: string
  model: string
  maxTurns?: number
  /**
   * Which Discord gateway process serves this channel. Unset is the default
   * bot (`c3-discord-bot`). A second process started with C3_DISCORD_BOT set
   * to this name, and its own token, picks up only the triggers that name it,
   * so a bot living in another server never double-fires the default one's
   * channels. See discord-bot.ts and ecosystem.config.cjs.
   */
  bot?: string
  /**
   * Only messages posted through this webhook fire the trigger. For a channel
   * where an app posts reports and people talk next to them.
   */
  webhookId?: string
  /**
   * When true, the bot opens a thread on the triggering message and every
   * reply (session link, findings, completion) goes into that thread rather
   * than the channel.
   */
  thread?: boolean
  /**
   * When true, nothing fires on its own: a person replies to a message with
   * an @mention of the bot, and the replied-to message becomes the subject
   * of the session, the person's words the request. The human decides which
   * reports are worth a session. `webhookId` then applies to the subject.
   */
  mention?: boolean
  /**
   * Bot token the webhook route posts replies with, for a trigger served by a
   * bot other than the default one. Usually `${SOME_ENV_VAR}`, expanded from
   * the server's environment like slackBotToken.
   */
  discordBotToken?: string
}

export interface SlackTrigger extends ChannelTrigger {
  slackBotToken?: string
  /** Slack workspace name. Mentorly project paths also identify existing Mentorly triggers. */
  workspace?: string
  pollIntervalMs?: number
  /** Watch only replies to bot-authored thread parents. */
  threadsOnly?: boolean
  /** Optional user token for workspace configurations that require it to read channel threads. */
  slackThreadReadToken?: string
  /** Cron trigger names allowed to publish reports to this channel. */
  reportAgents?: string[]
  /**
   * Slack user IDs of the people whose messages start or resume a session,
   * top-level and thread replies alike. Anyone else is ignored (their thread
   * replies are still read as history). Bot and app messages are unaffected.
   * Every Mentorly trigger is set to Chip alone (Chip, 2026-12-05).
   */
  allowedAuthors?: string[]
  // When false, the webhook handler skips posting "session started" and
  // "investigation complete" replies in the alert channel thread. The agent
  // is then responsible for delivering the result itself (e.g. as a DM).
  // Defaults to true so existing Mentorly-style triggers keep their behavior.
  replyInThread?: boolean
  // Slack user ID that receives C3's own notifications (session start,
  // failure) when replyInThread is false. Without it, those notices fall
  // back to the alert channel thread.
  notifyUserId?: string
  // When true, the poller adds no 👀 marker to the alert message and dedups
  // from its local ledger instead. See slack-poller.ts.
  noReaction?: boolean
  // When true, the message is copied to the Discord mirror and nothing else
  // happens: no session, no investigation. For channels that carry status
  // rather than errors (build results, budget thresholds, weekly reports),
  // where an investigation per message would be pure cost. Requires
  // discordChannelId. See src/app/api/webhooks/slack/route.ts.
  mirrorOnly?: boolean
  // Discord channel that mirrors this Slack channel. When set, the alert is
  // copied there and the agent's findings are posted as an inline reply to the
  // copy, so the conversation lives in Discord and nothing is written back to
  // the shared Slack channel. See src/lib/webhooks/discord-mirror.ts.
  discordChannelId?: string
}

export interface CronTrigger {
  name: string
  schedule: string
  prompt: string
  projectPath: string
  permissionMode: string
  model: string
  enabled?: boolean
  /**
   * Shell command run in projectPath before the session starts. Exit 0 starts
   * the session; any other exit skips it, at zero tokens, and the command's
   * stdout is logged as the reason. For the daily reviewers a quiet day used
   * to cost a full session just to discover there was nothing to review.
   */
  precheck?: string
  /**
   * How long one run of this trigger may take, in ms, before C3 ends it as
   * max-duration-exceeded. Unset means the process default (C3_MAX_SESSION_DURATION_MS,
   * 30 minutes). A reviewer that opens a pull request and then waits for CI
   * needs more: faro-review was ended at 30:27 on 2026-09-23 while writing the
   * follow-up that would have merged, and the ledger never heard of the run.
   */
  maxDurationMs?: number
  /**
   * Shell command run in projectPath once the session ends, however it ended,
   * with C3_SESSION_ID, C3_SESSION_URL, C3_RUN_STARTED_AT, C3_END_REASON and
   * C3_FAILURE (empty when the run looks healthy) in its environment. A cron
   * prompt posts its own report as its last step, so a run cut off before it
   * posts nothing; this is where the trigger says so instead. See
   * src/lib/triggers/postcheck.ts.
   */
  postcheck?: string
  /**
   * The triggers this one runs after. When one of them ends `completed`, or is
   * skipped by its precheck because it had nothing to do, C3 fires this trigger
   * at once instead of leaving it to its clock, so a chain (spec keeper, help,
   * judge, translations) runs in order and never reads half-finished work. The
   * schedule stays as the fallback for a chain that broke upstream. An entry
   * with `weekdays` (0 = Sunday, in America/Toronto) only follows on those days,
   * for a weekly agent hanging off a daily one. See src/lib/triggers/fire.ts.
   */
  after?: ChainLink[]
  sandbox?: unknown
}

export type ChainLink = string | { trigger: string; weekdays?: number[] }

export interface ContinuationProfile {
  prompt: string
  projectPath: string
  model?: string
  maxDurationMs?: number
  permissionMode?: PermissionMode
}

const CONTINUATION_PERMISSION_MODES: readonly PermissionMode[] = ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto']

interface TriggersConfig {
  channels: Record<string, ChannelTrigger>
  slack?: Record<string, SlackTrigger>
  cron?: Record<string, CronTrigger>
  continuations?: Record<string, ContinuationProfile>
}

const HOME = process.env.HOME || '/tmp'

// Config resolution order:
// 1. C3_CONFIG_DIR env var (explicit override)
// 2. ~/.c3/ (standard location, like ~/.claude/)
// 3. CWD (development)
function resolveConfigDir(): string {
  if (process.env.C3_CONFIG_DIR) {
    return process.env.C3_CONFIG_DIR
  }
  // Standard location: ~/.c3/
  const c3Dir = path.join(HOME, '.c3')
  if (fs.existsSync(path.join(c3Dir, 'triggers.json'))) {
    return c3Dir
  }
  // Development fallback
  return process.cwd()
}

const CONFIG_DIR = resolveConfigDir()
const TRIGGERS_PATH = path.join(CONFIG_DIR, 'triggers.json')
const PROMPTS_DIR = path.join(CONFIG_DIR, 'prompts')
export const SHARED_PROMPT = '_all-agents.md'

let cachedConfig: TriggersConfig | null = null
let cachedMtime: number = 0

export function expandEnvVars(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Z0-9_]+)\}/g, (_match, name) => {
      const resolved = process.env[name]
      if (resolved === undefined) {
        console.warn(`[Config] Env var ${name} referenced in triggers.json is not set`)
        return _match
      }
      return resolved
    })
  }
  if (Array.isArray(value)) return value.map(expandEnvVars)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = expandEnvVars(v)
    }
    return out
  }
  return value
}

export function loadTriggersConfig(): TriggersConfig {
  try {
    const stat = fs.statSync(TRIGGERS_PATH)
    if (cachedConfig && stat.mtimeMs === cachedMtime) {
      return cachedConfig
    }
    const raw = fs.readFileSync(TRIGGERS_PATH, 'utf-8')
    cachedConfig = expandEnvVars(JSON.parse(raw)) as TriggersConfig
    cachedMtime = stat.mtimeMs
    warnUnknownReportAgents(cachedConfig)
    return cachedConfig
  } catch {
    return { channels: {}, slack: {} }
  }
}

// A reportAgents entry is matched against the session label, which is the trigger's name.
// A prompt file name there never matches, and the agent's report is refused with a 403
// nobody sees (2026-12-02: every Mentorly prod alert ask for a week).
function warnUnknownReportAgents(config: TriggersConfig): void {
  const names = new Set<string>()
  for (const [key, t] of Object.entries(config.slack ?? {})) names.add(t.name ?? key)
  for (const [key, t] of Object.entries(config.cron ?? {})) names.add(t.name ?? key)
  for (const [key, t] of Object.entries(config.slack ?? {})) {
    for (const agent of t.reportAgents ?? []) {
      if (!names.has(agent)) console.warn(`[Config] slack trigger "${key}": reportAgents entry "${agent}" is not a trigger name`)
    }
  }
}

function resolveProjectPath(projectPath: string): string {
  return projectPath
    .replace(/^\$HOME\b/, HOME)
    .replace(/^~\//, HOME + '/')
    .replace(/^~$/, HOME)
}

export function getContinuationProfile(name: string): ContinuationProfile | null {
  const profiles = loadTriggersConfig().continuations
  if (!profiles || !Object.hasOwn(profiles, name)) return null
  const profile = profiles[name]
  if (!profile || typeof profile.prompt !== 'string' || !profile.prompt.trim() ||
      typeof profile.projectPath !== 'string' || !profile.projectPath.trim()) return null
  if (profile.permissionMode !== undefined && !CONTINUATION_PERMISSION_MODES.includes(profile.permissionMode)) return null
  return { ...profile, projectPath: resolveProjectPath(profile.projectPath) }
}

export function getChannelTrigger(channelId: string): ChannelTrigger | null {
  const config = loadTriggersConfig()
  for (const trigger of Object.values(config.channels)) {
    if (trigger.channelId === channelId) {
      return { ...trigger, projectPath: resolveProjectPath(trigger.projectPath) }
    }
  }
  return null
}

export function getSlackTrigger(channelId: string): SlackTrigger | null {
  const config = loadTriggersConfig()
  if (!config.slack) return null
  for (const trigger of Object.values(config.slack)) {
    if (trigger.channelId === channelId) {
      return { ...trigger, projectPath: resolveProjectPath(trigger.projectPath) }
    }
  }
  return null
}

export function getSlackTriggerByName(name: string): SlackTrigger | null {
  const trigger = getAllSlackTriggers().find(candidate => candidate.name === name)
  return trigger ? { ...trigger, projectPath: resolveProjectPath(trigger.projectPath) } : null
}

export function getAllSlackTriggers(): SlackTrigger[] {
  const config = loadTriggersConfig()
  if (!config.slack) return []
  return Object.values(config.slack)
}

export function getCronTrigger(name: string): CronTrigger | null {
  const config = loadTriggersConfig()
  if (!config.cron) return null
  const trigger = config.cron[name]
  if (!trigger) return null
  return { ...trigger, projectPath: resolveProjectPath(trigger.projectPath) }
}

/**
 * The enabled triggers that run after `name` on `weekday` (0 = Sunday), in
 * config order.
 */
export function getCronDependents(name: string, weekday: number): string[] {
  const config = loadTriggersConfig()
  if (!config.cron) return []
  return Object.entries(config.cron)
    .filter(([, t]) => t.enabled !== false)
    .filter(([key, t]) => chainLinks(key, t.after).some(link => link.trigger === name && (!link.weekdays || link.weekdays.includes(weekday))))
    .map(([key]) => key)
}

// A hand-edited `after` that is not a list of names or {trigger, weekdays}
// is dropped with a warning instead of throwing, because the caller runs when
// another trigger's session ends.
function chainLinks(key: string, after: unknown): { trigger: string; weekdays?: number[] }[] {
  if (after === undefined) return []
  if (!Array.isArray(after)) {
    console.warn(`[Config] cron trigger "${key}": "after" must be a list; ignored`)
    return []
  }
  return after.flatMap(link => {
    if (typeof link === 'string') return [{ trigger: link }]
    const ok =
      link && typeof link === 'object' && typeof link.trigger === 'string' &&
      (link.weekdays === undefined ||
        (Array.isArray(link.weekdays) && link.weekdays.every((d: unknown) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6)))
    if (!ok) console.warn(`[Config] cron trigger "${key}": "after" entry ${JSON.stringify(link)} ignored`)
    return ok ? [link] : []
  })
}

export function getAllCronTriggers(): CronTrigger[] {
  const config = loadTriggersConfig()
  if (!config.cron) return []
  return Object.values(config.cron)
    .filter(t => t.enabled !== false)
    .map(t => ({ ...t, projectPath: resolveProjectPath(t.projectPath) }))
}

export function loadPromptTemplate(
  templatePath: string,
  variables: Record<string, string>,
  { shared = true }: { shared?: boolean } = {},
): string {
  const fullPath = path.isAbsolute(templatePath)
    ? templatePath
    : path.join(PROMPTS_DIR, templatePath)

  let prompt = fs.readFileSync(fullPath, 'utf-8')
  // Rules every agent of this config follows (how to report, what to ask
  // for), kept in one file instead of copied into each prompt. Appended last,
  // after the trigger's own instructions, and it wins where they disagree.
  const sharedPath = path.join(PROMPTS_DIR, SHARED_PROMPT)
  const includeShared = shared
  if (includeShared && fullPath !== sharedPath && fs.existsSync(sharedPath)) {
    prompt = `${prompt.trimEnd()}\n\n${fs.readFileSync(sharedPath, 'utf-8')}`
  }
  return prompt.replace(/\{\{([^{}]+)\}\}/g, (token, key: string) =>
    Object.hasOwn(variables, key) ? variables[key] : token,
  )
}
