import { DISCORD_CONTENT_LIMIT } from '../webhooks/discord-mirror'

export interface DiscordDraft {
  content: string
  nonce?: string
}

// Match block fences (including quotes), inline fences and code spans before draft tags.
const DRAFT_TOKENS = /^ {0,3}(?:>[ \t]*)*(`{3,})(?!`)[^`\r\n]*\r?\n[\s\S]*?(?:^ {0,3}(?:>[ \t]*)*\1`*[ \t]*(?=\r?$)|(?![\s\S]))|(?<!`)(`{3,})(?!`)[\s\S]*?(?<!`)\2(?!`)|(?<!`)(`{1,2})(?!`)[^\r\n]*?(?<!`)\3(?!`)|<\/?draft>/gm

export function extractDiscordDrafts(text: string): { answer: string; drafts: { content: string; index: number }[]; oversized: boolean } {
  const drafts: { content: string; index: number }[] = []
  const answer: string[] = []
  let oversized = false
  let copiedThrough = 0
  let opening: number | undefined
  let index = 0
  for (const { 0: token, index: offset } of text.matchAll(DRAFT_TOKENS)) {
    if (token === '<draft>') {
      opening ??= offset
    } else if (token === '</draft>' && opening !== undefined) {
      const content = text.slice(opening + '<draft>'.length, offset).trim()
      if (content.length > DISCORD_CONTENT_LIMIT) {
        oversized = true
      } else {
        answer.push(text.slice(copiedThrough, opening))
        copiedThrough = offset + token.length
        if (content) drafts.push({ content, index })
      }
      index++
      opening = undefined
    }
  }
  answer.push(text.slice(copiedThrough))
  return { answer: answer.join(''), drafts, oversized }
}
