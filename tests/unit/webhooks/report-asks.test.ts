import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { chipAsks, runFailed, surfaces } from '@/lib/webhooks/report-asks'

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, '../../fixtures/ask-lines.json'), 'utf-8')) as {
  name: string
  text: string
  chipAsks: string[]
  surfaces: boolean
}[]

describe('chipAsks', () => {
  for (const c of fixture) {
    it(c.name, () => {
      expect(chipAsks(c.text)).toEqual(c.chipAsks)
    })
  }

  it('reads "Needs Chip:" as Chip', () => {
    expect(chipAsks('Needs Chip: approve the budget?')).toEqual(['approve the budget?'])
  })
})

describe('runFailed', () => {
  it('returns what broke', () => {
    expect(runFailed('**Run failed:** precheck timed out\nSession: x')).toBe('precheck timed out')
  })
  it('is null for a report that did not break', () => {
    expect(runFailed('Needs from you: merge #12?')).toBeNull()
  })
})

describe('surfaces: the same gate as post.py', () => {
  for (const c of fixture) {
    it(c.name, () => {
      expect(surfaces(c.text)).toBe(c.surfaces)
    })
  }

  it('surfaces an ask for Luca', () => {
    expect(surfaces('CI is red on main.\nNeeds Luca: rerun the e2e shard?')).toBe(true)
  })

  it('surfaces a run that says it failed', () => {
    expect(surfaces('**Run failed:** the log query timed out')).toBe(true)
  })

  it('stays quiet on a success report', () => {
    expect(surfaces('Flaky test, fix PR opened with auto-merge.\nNeeds from you: nothing.')).toBe(false)
  })
})
