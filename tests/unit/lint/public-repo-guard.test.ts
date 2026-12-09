import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'

const tracked = execFileSync('git', ['ls-files'], { encoding: 'utf8' }).split('\n').filter(Boolean)

describe('this repo is public: personal configuration stays in ~/.c3 and c3-chip', () => {
  it('tracks no live triggers file, no env file and no lens config', () => {
    const personal = tracked.filter((file) => /(^|\/)triggers\.json$|(^|\/)\.env(\.[a-z]+)?$|(^|\/)lens[^/]*\.(md|json|ya?ml)$|(^|\/)lenses\//i.test(file) && !/\.example\b/.test(file))
    expect(personal, 'Personal C3 config (triggers.json, .env, a lens) lives in ~/.c3 and the private Ideaplaces/c3-chip repo, never in this public repo. Move it there and keep only a *.example file here.').toEqual([])
  })
})
