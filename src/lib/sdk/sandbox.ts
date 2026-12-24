import type { HookCallback, Options } from '@anthropic-ai/claude-agent-sdk'
import fs from 'fs'
import path from 'path'

export type SandboxMcpServer = { command: string; args?: string[]; env?: Record<string, string> }

export interface SessionSandbox {
  tools: string[]
  readRoots: string[]
  mcpServers: Record<string, SandboxMcpServer>
}

const READ_ONLY_TOOLS = new Set(['Read', 'Grep', 'Glob'])
const ALWAYS_ALLOWED = ['ToolSearch']
const NEVER = ['Bash', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Agent', 'Task', 'Skill', 'KillShell', 'BashOutput']

export function parseSandbox(trigger: string, raw: unknown): SessionSandbox | undefined {
  if (raw === undefined || raw === null) return undefined
  const fail = (why: string): never => {
    throw new Error(`[Sandbox] trigger "${trigger}": ${why}`)
  }
  if (typeof raw !== 'object') fail('sandbox must be an object')
  const { tools, readRoots, mcpServers } = raw as Record<string, unknown>
  if (!Array.isArray(tools) || !tools.every(t => typeof t === 'string')) fail('sandbox.tools must be a list of tool names')
  for (const tool of tools as string[]) {
    if (!READ_ONLY_TOOLS.has(tool)) {
      fail(`"${tool}" cannot be sandboxed: a sandbox lists only ${[...READ_ONLY_TOOLS].join(', ')}; anything that writes or reaches out goes through one of its MCP servers`)
    }
  }
  if (!Array.isArray(readRoots) || readRoots.length === 0) fail('sandbox.readRoots must list at least one absolute folder')
  for (const root of readRoots as unknown[]) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) fail(`read root ${JSON.stringify(root)} must be an absolute path`)
  }
  const servers = (mcpServers ?? {}) as Record<string, SandboxMcpServer>
  if (typeof servers !== 'object' || Array.isArray(servers)) fail('sandbox.mcpServers must be an object')
  for (const [name, server] of Object.entries(servers)) {
    if (!/^[a-z0-9-]+$/.test(name)) fail(`MCP server name "${name}" must be lowercase letters, digits and dashes`)
    if (!server || typeof server.command !== 'string') fail(`MCP server "${name}" needs a command`)
  }
  return { tools: tools as string[], readRoots: (readRoots as string[]).map(r => realOrResolved(r)), mcpServers: servers }
}

function realOrResolved(p: string): string {
  const resolved = path.resolve(p)
  try {
    return fs.realpathSync(resolved)
  } catch {
    const parent = path.dirname(resolved)
    return parent === resolved ? resolved : path.join(realOrResolved(parent), path.basename(resolved))
  }
}

function inside(p: string, roots: string[]): boolean {
  const real = realOrResolved(p)
  return roots.some(root => real === root || real.startsWith(root.endsWith(path.sep) ? root : root + path.sep))
}

function climbs(pattern: unknown): boolean {
  return typeof pattern === 'string' && (path.isAbsolute(pattern) || pattern.split(/[\\/]/).includes('..'))
}

export type SandboxVerdict = { allow: true } | { allow: false; reason: string }

export function sandboxDecision(sandbox: SessionSandbox, tool: string, input: Record<string, unknown>, cwd: string): SandboxVerdict {
  const deny = (reason: string): SandboxVerdict => ({ allow: false, reason: `Sandboxed session: ${reason}` })
  if (ALWAYS_ALLOWED.includes(tool)) return { allow: true }
  const mcp = /^mcp__([^_]+(?:_[^_]+)*)__/.exec(tool)
  if (mcp) {
    return Object.hasOwn(sandbox.mcpServers, mcp[1]) ? { allow: true } : deny(`${tool} is not one of this session's MCP servers`)
  }
  if (!sandbox.tools.includes(tool)) return deny(`${tool} is not available here; this session may only read and use its own MCP tools`)
  const target = tool === 'Read' ? input.file_path : input.path
  if (typeof target === 'string' && target.startsWith('~')) return deny('give an absolute path; ~ is not expanded here')
  const where = typeof target === 'string' && target ? path.resolve(cwd, target) : cwd
  if (!inside(where, sandbox.readRoots)) return deny(`${where} is outside the folders this session may read (${sandbox.readRoots.join(', ')})`)
  if (tool === 'Glob' && climbs(input.pattern)) return deny('a glob pattern may not be absolute or climb with ..')
  if (tool === 'Grep' && climbs(input.glob)) return deny('a grep glob may not be absolute or climb with ..')
  return { allow: true }
}

export function sandboxOptions(sandbox: SessionSandbox, cwd: string): Partial<Options> {
  const guard: HookCallback = async input => {
    if (input.hook_event_name !== 'PreToolUse') return {}
    const verdict = sandboxDecision(sandbox, input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>, cwd)
    if (verdict.allow) return {}
    console.warn(`[Sandbox] denied ${input.tool_name}: ${verdict.reason}`)
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: verdict.reason } }
  }
  const mcpServers = Object.fromEntries(
    Object.entries(sandbox.mcpServers).map(([name, s]) => [name, { type: 'stdio' as const, command: s.command, args: s.args ?? [], env: s.env }]),
  )
  return {
    tools: [...sandbox.tools, ...ALWAYS_ALLOWED],
    allowedTools: [...sandbox.tools, ...ALWAYS_ALLOWED, ...Object.keys(sandbox.mcpServers).map(name => `mcp__${name}`)],
    disallowedTools: NEVER,
    permissionMode: 'dontAsk',
    allowDangerouslySkipPermissions: false,
    settingSources: [],
    strictMcpConfig: true,
    mcpServers,
    hooks: { PreToolUse: [{ hooks: [guard] }] },
  }
}
