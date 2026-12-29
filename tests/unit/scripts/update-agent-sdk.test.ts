import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const SCRIPT = resolve(__dirname, '../../../scripts/update-agent-sdk.sh')

const STUB = `#!/usr/bin/env bash
echo "$(basename "$0") $*" >> "$CALLS"
case "$(basename "$0") $1" in
  "npm view") echo 9.9.9 ;;
  "git branch") echo main ;;
esac
exit 0
`

describe('scripts/update-agent-sdk.sh', () => {
  let root: string
  let repo: string
  let home: string
  let calls: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'c3-updater-'))
    repo = join(root, 'repo')
    home = join(root, 'home')
    calls = join(root, 'calls.log')
    mkdirSync(join(repo, 'scripts'), { recursive: true })
    copyFileSync(SCRIPT, join(repo, 'scripts', 'update-agent-sdk.sh'))
    mkdirSync(join(repo, 'node_modules/@anthropic-ai/claude-agent-sdk'), { recursive: true })
    writeFileSync(join(repo, 'node_modules/@anthropic-ai/claude-agent-sdk/package.json'), '{"version":"1.0.0"}')
    mkdirSync(join(home, '.c3/logs'), { recursive: true })
    mkdirSync(join(home, '.ccc/data'), { recursive: true })
    const bin = join(root, 'bin')
    mkdirSync(bin)
    for (const tool of ['npm', 'npx', 'git', 'curl']) {
      writeFileSync(join(bin, tool), STUB)
      chmodSync(join(bin, tool), 0o755)
    }
    writeFileSync(calls, '')
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const run = (sessions: unknown[] | string) => {
    writeFileSync(join(home, '.ccc/data/sessions.json'), typeof sessions === 'string' ? sessions : JSON.stringify(sessions))
    return spawnSync('bash', [join(repo, 'scripts', 'update-agent-sdk.sh'), '--force', '--no-post'], {
      encoding: 'utf8',
      env: { NODE_ENV: 'test', HOME: home, CALLS: calls, PATH: `${join(root, 'bin')}:/usr/bin:/bin` },
    })
  }

  const expectUntouched = (result: ReturnType<typeof run>, reason: RegExp) => {
    const invoked = readFileSync(calls, 'utf8')
    const log = readFileSync(join(home, '.c3/logs/update-agent-sdk.log'), 'utf8').trim().split('\n')
    expect(result.status).toBe(0)
    expect(invoked, 'Installing or building under a live c3 server swaps its files without a restart: on 2026-12-29 the Next 16 build left the running Next 15 server failing every image and JS chunk until a restart.').not.toMatch(/^(npm (i|ci|run)|npx|git (pull|commit|push|merge-base))\b/m)
    expect(log.at(-1)).toMatch(reason)
    expect(log.at(-1), 'c3-update-and-restart.sh marks main live only on this line, so a deferral must not end with it').not.toMatch(/Local instance restarted\.$/)
  }

  it('leaves node_modules and .next alone while a session is live, so the running server is not served a build it did not load', () => {
    expectUntouched(run([{ status: 'running', updatedAt: new Date().toISOString() }]), /not installed, restart deferred, 1 session\(s\) running$/)
  })

  it('counts every fresh running session, not only the first', () => {
    const now = new Date().toISOString()
    expectUntouched(run([{ status: 'running', updatedAt: now }, { status: 'running', updatedAt: now }]), /not installed, restart deferred, 2 session\(s\) running$/)
  })

  it('treats a session store it cannot read as live, since the store is rewritten in place and can be read mid-write', () => {
    expectUntouched(run('[{"status": "runn'), /not installed, restart deferred, unknown session\(s\) running$/)
  })

  it('installs, builds and restarts when no session is live', () => {
    const result = run([{ status: 'running', updatedAt: '2000-01-01T00:00:00Z' }])
    const invoked = readFileSync(calls, 'utf8')
    expect(result.status).toBe(0)
    expect(invoked).toMatch(/^npm i --save-exact/m)
    expect(invoked).toMatch(/^npm run build/m)
    expect(invoked).toMatch(/^npx pm2 restart c3 --update-env/m)
  })
})
