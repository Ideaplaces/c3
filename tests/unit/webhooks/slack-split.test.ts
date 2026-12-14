import { describe, expect, it } from 'vitest'
import { joinSlackFooter, splitSlackText } from '@/lib/webhooks/slack-message'

describe('splitSlackText: a long report is split, never cut', () => {
  it('keeps a short report whole', () => {
    expect(splitSlackText('one\n\ntwo', 100)).toEqual(['one\n\ntwo'])
  })

  it('splits on line ends and loses no text', () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i} ${'x'.repeat(20)}`)
    const parts = splitSlackText(lines.join('\n'), 100)
    expect(parts.length).toBeGreaterThan(1)
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(100)
    expect(parts.join('\n')).toBe(lines.join('\n'))
  })

  it('hard splits a single line longer than the limit', () => {
    const parts = splitSlackText('y'.repeat(250), 100)
    expect(parts.map(p => p.length)).toEqual([100, 100, 50])
  })
})

describe('joinSlackFooter', () => {
  it('appends the footer to the last message when it fits', () => {
    expect(joinSlackFooter(['a', 'b'], 'footer', 100)).toEqual(['a', 'b\n\nfooter'])
  })

  it('posts the footer on its own when the last message is full', () => {
    expect(joinSlackFooter(['z'.repeat(99)], 'footer', 100)).toEqual(['z'.repeat(99), 'footer'])
  })

  it('posts the footer alone when there is no report', () => {
    expect(joinSlackFooter([], 'footer')).toEqual(['footer'])
  })
})

describe('splitSlackText keeps formatting across a break', () => {
  it('closes a code block at the break and reopens it in the next message', () => {
    const text = `${'a'.repeat(80)}\n\`\`\`\nSELECT 1;\nSELECT 2;\n\`\`\``
    const parts = splitSlackText(text, 95)
    expect(parts.length).toBeGreaterThan(1)
    for (const part of parts) expect((part.match(/```/g) ?? []).length % 2).toBe(0)
  })

  it('keeps the leading spaces of the first line of a later message', () => {
    expect(splitSlackText(`${'x'.repeat(95)}\n    indented line`, 100)[1]).toBe('    indented line')
  })
})

describe('splitSlackText boundaries', () => {
  it('keeps a message that fills the limit exactly in one part', () => {
    expect(splitSlackText('a'.repeat(100), 100)).toEqual(['a'.repeat(100)])
  })

  it('loses no character, spaces included, on a hard split', () => {
    expect(splitSlackText('aaaaa bbbb', 5).join('')).toBe('aaaaa bbbb')
  })

  it('hard splits a long line in the middle of a report', () => {
    expect(splitSlackText(`intro\n${'z'.repeat(12)}`, 10)).toEqual(['intro', 'z'.repeat(10), 'zz'])
  })
})

describe('joinSlackFooter boundaries', () => {
  it('joins when the last message and the footer fill the limit exactly', () => {
    expect(joinSlackFooter(['a'.repeat(4)], 'f'.repeat(4), 10)).toEqual([`${'a'.repeat(4)}\n\n${'f'.repeat(4)}`])
  })

  it('returns the given footer when there is no report', () => {
    expect(joinSlackFooter([], 'Continue here')).toEqual(['Continue here'])
  })
})
