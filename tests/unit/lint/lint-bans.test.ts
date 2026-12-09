import { beforeAll, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { ESLint } from 'eslint'
import { banIds, compareToBaseline, raises } from '../../../scripts/lint-baseline.mjs'
import { findings } from '../../../scripts/ci/comment-gate.mjs'

const eslint = new ESLint()

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })
beforeAll(async () => {
  await eslint.lintText('export {}\n', { filePath: join(process.cwd(), 'src/lib/probe.ts') })
})

async function bans(code: string, file: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: join(process.cwd(), file) })
  return result.messages.map((m) => /^([a-z][a-z-]*[a-z]): /.exec(m.message)?.[1]).filter((b): b is string => Boolean(b))
}

describe('the bans fire where they apply, each message led by its id', () => {
  it('a .then or .finally chain', async () => {
    expect(await bans('export const f = (p: Promise<number>) => p.then((n) => n + 1)\n', 'src/lib/probe.ts')).toEqual(['no-then'])
    expect(await bans('export const f = (p: Promise<void>) => p.finally(() => undefined)\n', 'cron-scheduler-probe.ts')).toEqual(['no-then'])
  })

  it('a dash between words in a string or in JSX, but not a lone dash and not in a test', async () => {
    expect(await bans('export const s = "Started \u2014 waiting"\n', 'src/lib/probe.ts')).toEqual(['no-dash'])
    expect(await bans('export const P = () => <p>one \u2013 two</p>\n', 'src/components/Probe.tsx')).toEqual(['no-dash'])
    expect(await bans('export const s = "\u2014"\n', 'src/lib/probe.ts')).toEqual([])
    expect(await bans('export const s = "a \u2014 b"\n', 'tests/unit/probe.test.ts')).toEqual([])
  })

  it('a common port', async () => {
    expect(await bans('export const port = Number(process.env.PORT) || 3000\n', 'server-probe.ts')).toEqual(['no-common-port'])
    expect(await bans('export const cfg = { port: 8080 }\n', 'src/lib/probe.ts')).toEqual(['no-common-port'])
    expect(await bans('export const port = 7300\n', 'src/lib/probe.ts')).toEqual([])
    expect(await bans('export const cfg = { "port": 8080 }\n', 'src/lib/probe.ts')).toEqual(['no-common-port'])
    expect(await bans('export const SERVER_PORT = 8080\nexport const o = { API_PORT: 8000 }\nexport const devPort = parseInt(process.env.X ?? "3000") || 3000\n', 'src/lib/probe.ts')).toEqual(['no-common-port', 'no-common-port', 'no-common-port', 'no-common-port'])
    expect(await bans('export const reportDelayMs = 3000\nexport const importTimeout = 8000\nexport const o = { transportTimeoutMs: 8000 }\nexport const supportPoll = async () => { await new Promise((r) => setTimeout(r, 3000)) }\n', 'src/lib/probe.ts')).toEqual([])
  })

  it('the message says why and what to do instead', async () => {
    const [result] = await eslint.lintText('export const cfg = { port: 3000 }\n', { filePath: join(process.cwd(), 'src/lib/probe.ts') })
    expect(result.messages[0].message).toMatch(/5000 to 9999/)
  })
})

describe('the baseline only shrinks', () => {
  it('one more than the baseline fails, and a new file is held to zero', () => {
    expect(compareToBaseline({ 'a.ts': { 'no-then': 3 } }, { 'a.ts': { 'no-then': 2 } }).over).toHaveLength(1)
    expect(compareToBaseline({ 'new.ts': { 'no-dash': 1 } }, {}).over).toHaveLength(1)
  })

  it('one fewer asks for the baseline to be recorded', () => {
    expect(compareToBaseline({ 'a.ts': { 'no-then': 1 } }, { 'a.ts': { 'no-then': 2 } }).under).toHaveLength(1)
  })

  it('recording a raise is refused for a ban that existed before', () => {
    expect(raises({ 'a.ts': { 'no-then': 3 } }, { 'a.ts': { 'no-then': 2 } })).toHaveLength(1)
    expect(raises({ 'a.ts': { 'no-new': 3 } }, {}, ['no-new'])).toHaveLength(1)
  })

  it('reads the ban ids out of lint/bans.mjs', () => {
    expect(banIds("{ id: 'no-then', files }, { id: 'no-dash' }")).toEqual(['no-then', 'no-dash'])
  })
})

describe('the comment gate', () => {
  const diffOf = (file: string, lines: string[]) => `--- a/${file}\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`

  it('fails a new comment without a link, in src and in the top-level entry points', () => {
    expect(findings(diffOf('src/lib/probe.ts', ['// retry here because the bot is slow', 'const a = 1']))).toEqual([{ file: 'src/lib/probe.ts', line: 1, kind: 'comment' }])
    expect(findings(diffOf('cron-scheduler.ts', ['// wait a bit', 'const a = 1']))).toEqual([{ file: 'cron-scheduler.ts', line: 1, kind: 'comment' }])
  })

  it('keeps a comment that links its source', () => {
    expect(findings(diffOf('src/lib/probe.ts', ['// https://github.com/discordjs/discord.js/issues/1', 'const a = 1']))).toEqual([])
  })

  it('fails a lint disable without a reason, even in a test', () => {
    expect(findings(diffOf('tests/unit/probe.test.ts', ['// eslint-disable-next-line no-console', 'console.log(1)']))).toEqual([{ file: 'tests/unit/probe.test.ts', line: 1, kind: 'disable' }])
  })
})
