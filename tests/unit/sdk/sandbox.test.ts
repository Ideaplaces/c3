import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { parseSandbox, sandboxDecision, sandboxOptions, type SessionSandbox } from '@/lib/sdk/sandbox'

let root: string
let outside: string
let sandbox: SessionSandbox

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-root-'))
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-out-'))
  fs.writeFileSync(path.join(root, 'ok.txt'), 'ok')
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret')
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'))
  sandbox = parseSandbox('t', {
    tools: ['Read', 'Grep', 'Glob'],
    readRoots: [root],
    mcpServers: { watch: { command: 'python3', args: ['server.py'] } },
  })!
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(outside, { recursive: true, force: true })
})

const decide = (tool: string, input: Record<string, unknown> = {}) => sandboxDecision(sandbox, tool, input, root)

describe('parseSandbox', () => {
  it('refuses a tool that can write, run or reach the network', () => {
    for (const tool of ['Bash', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Agent', 'Task']) {
      expect(() => parseSandbox('t', { tools: [tool], readRoots: ['/tmp'] })).toThrow(/cannot be sandboxed/)
    }
  })

  it('refuses a relative read root and a missing one', () => {
    expect(() => parseSandbox('t', { tools: ['Read'], readRoots: ['tmp'] })).toThrow(/absolute/)
    expect(() => parseSandbox('t', { tools: ['Read'] })).toThrow(/readRoots/)
    expect(() => parseSandbox('t', { tools: ['Read'], readRoots: [] })).toThrow(/readRoots/)
  })

  it('refuses malformed tools and MCP servers', () => {
    expect(() => parseSandbox('t', { tools: 'Read', readRoots: ['/tmp'] })).toThrow(/tools/)
    expect(() => parseSandbox('t', { tools: [], readRoots: ['/tmp'], mcpServers: [] })).toThrow(/mcpServers/)
    expect(() => parseSandbox('t', { tools: [], readRoots: ['/tmp'], mcpServers: { Bad_Name: { command: 'x' } } })).toThrow(/lowercase/)
    expect(() => parseSandbox('t', { tools: [], readRoots: ['/tmp'], mcpServers: { ok: {} } })).toThrow(/command/)
  })

  it('reads as no sandbox when the trigger sets none', () => {
    expect(parseSandbox('t', undefined)).toBeUndefined()
  })
})

describe('sandboxDecision', () => {
  it('allows a listed read tool inside a root', () => {
    expect(decide('Read', { file_path: path.join(root, 'ok.txt') })).toEqual({ allow: true })
    expect(decide('Grep', { pattern: 'x', path: root })).toEqual({ allow: true })
    expect(decide('Glob', { pattern: '*.txt' })).toEqual({ allow: true })
  })

  it('denies a read outside every root, through .. or a symlink', () => {
    expect(decide('Read', { file_path: path.join(outside, 'secret.txt') }).allow).toBe(false)
    expect(decide('Read', { file_path: path.join(root, '..', path.basename(outside), 'secret.txt') }).allow).toBe(false)
    expect(decide('Read', { file_path: path.join(root, 'link.txt') }).allow).toBe(false)
    expect(decide('Grep', { pattern: 'x', path: outside }).allow).toBe(false)
  })

  it('denies a home-relative path instead of reading it as a folder under cwd', () => {
    expect(decide('Read', { file_path: '~/.ssh/id_rsa' }).allow).toBe(false)
    expect(decide('Grep', { pattern: 'x', path: '~' }).allow).toBe(false)
  })

  it('checks the path a Glob is given, not only cwd', () => {
    expect(decide('Glob', { pattern: '*', path: outside }).allow).toBe(false)
  })

  it('treats the filesystem root as a root that holds everything', () => {
    const all = parseSandbox('t', { tools: ['Read'], readRoots: ['/'] })!
    expect(sandboxDecision(all, 'Read', { file_path: path.join(outside, 'secret.txt') }, root)).toEqual({ allow: true })
  })

  it('denies a glob pattern that climbs out or is absolute', () => {
    expect(decide('Glob', { pattern: '../**/*' }).allow).toBe(false)
    expect(decide('Glob', { pattern: '/etc/**' }).allow).toBe(false)
    expect(decide('Grep', { pattern: 'x', glob: '../**' }).allow).toBe(false)
  })

  it('denies a root that is only a prefix of the path', () => {
    expect(decide('Read', { file_path: `${root}-other/x` }).allow).toBe(false)
  })

  it('allows only the tools of the sandbox own MCP servers', () => {
    expect(decide('mcp__watch__post')).toEqual({ allow: true })
    expect(decide('mcp__other__post').allow).toBe(false)
  })

  it('denies every tool it was not given', () => {
    for (const tool of ['Bash', 'Write', 'Edit', 'WebFetch', 'Agent', 'Task', 'Skill', 'CronCreate']) {
      expect(decide(tool, { command: 'true' }).allow).toBe(false)
    }
  })
})

describe('sandboxOptions', () => {
  it('pins the toolset, denies what is not pre-approved and loads no project settings', () => {
    const opts = sandboxOptions(sandbox, root)
    expect(opts.tools).toEqual(['Read', 'Grep', 'Glob', 'ToolSearch'])
    expect(opts.permissionMode).toBe('dontAsk')
    expect(opts.settingSources).toEqual([])
    expect(opts.strictMcpConfig).toBe(true)
    expect(opts.allowedTools).toContain('mcp__watch')
    expect(opts.disallowedTools).toEqual(expect.arrayContaining(['Bash', 'Write', 'Edit', 'WebFetch', 'WebSearch', 'Agent', 'Task']))
    expect(opts.allowDangerouslySkipPermissions).toBe(false)
    expect(opts.mcpServers).toEqual({ watch: { type: 'stdio', command: 'python3', args: ['server.py'], env: undefined } })
    expect(Object.keys(opts.mcpServers ?? {})).toEqual(['watch'])
    expect(opts.hooks?.PreToolUse).toHaveLength(1)
  })

  it('its hook denies a tool outside the sandbox', async () => {
    const hook = sandboxOptions(sandbox, root).hooks!.PreToolUse![0].hooks[0]
    const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf /' }, tool_use_id: 'x', session_id: 's', transcript_path: '', cwd: root }
    const out = await hook(input as never, 'x', { signal: new AbortController().signal })
    expect(out).toMatchObject({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' } })
  })

  it('its hook lets other hook events through', async () => {
    const hook = sandboxOptions(sandbox, root).hooks!.PreToolUse![0].hooks[0]
    const out = await hook({ hook_event_name: 'PostToolUse', tool_name: 'Bash' } as never, 'x', { signal: new AbortController().signal })
    expect(out).toEqual({})
  })
})
