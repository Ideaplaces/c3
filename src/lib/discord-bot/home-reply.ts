import { ThreadAutoArchiveDuration, type Client, type Message, type ThreadChannel } from 'discord.js'

export async function fetchOwnReplyTarget(client: Client, reply: Message, targetId: string): Promise<Message | null> {
  try {
    const target = await reply.channel.messages.fetch(targetId)
    return target.id === targetId && target.author.id === client.user?.id ? target : null
  } catch (err) {
    console.warn(`[Bot] Could not fetch reply target ${targetId}:`, err)
    return null
  }
}

export async function fetchHomeStarter(client: Client, thread: ThreadChannel): Promise<Message | null> {
  try {
    const starter = await thread.fetchStarterMessage()
    return starter?.id === thread.id && starter.author.id === client.user?.id ? starter : null
  } catch (err) {
    console.warn(`[Bot] Could not fetch starter for thread ${thread.id}:`, err)
    return null
  }
}

export async function ensureHomeReplyThread(client: Client, starter: Message, channelId: string, name: string): Promise<boolean> {
  if (starter.thread) return true
  try {
    await starter.startThread({ name, autoArchiveDuration: ThreadAutoArchiveDuration.ThreeDays })
    return true
  } catch (err) {
    // Discord gives the thread the starter's ID, including when another reply opened it first.
    try {
      const thread = await client.channels.fetch(starter.id, { force: true })
      if (thread?.isThread() && thread.id === starter.id && thread.parentId === channelId) return true
    } catch (fetchError) {
      console.warn(`[Bot] Could not look up thread on ${starter.id}:`, fetchError)
    }
    console.error(`[Bot] Could not open a thread on ${starter.id}:`, err)
    return false
  }
}
