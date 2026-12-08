import { DISCORD_CONTENT_LIMIT } from '../webhooks/discord-mirror.js'

export interface DiscordDraft {
  content: string
  nonce?: string
}

export function extractDiscordDrafts(text: string): { answer: string; drafts: { content: string; index: number }[] } {
  const drafts: { content: string; index: number }[] = []
  let index = 0
  const answer = text.replace(/<draft>([\s\S]*?)<\/draft>/g, (block, body: string) => {
    const content = body.trim()
    const draftIndex = index++
    if (content.length > DISCORD_CONTENT_LIMIT) return block
    if (content) drafts.push({ content, index: draftIndex })
    return ''
  })
  return { answer, drafts }
}
