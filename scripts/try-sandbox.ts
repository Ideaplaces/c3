import { query } from '@anthropic-ai/claude-agent-sdk'
import { randomUUID } from 'crypto'
import { getCronTrigger, loadPromptTemplate } from '../src/lib/triggers/config'
import { parseSandbox, sandboxOptions } from '../src/lib/sdk/sandbox'

const [name, extra = ''] = process.argv.slice(2)
if (!name) {
  console.error('usage: npx tsx scripts/try-sandbox.ts <cron trigger> [extra prompt]')
  process.exit(2)
}
const trigger = getCronTrigger(name)
if (!trigger) throw new Error(`no cron trigger "${name}"`)
const sandbox = parseSandbox(trigger.name, trigger.sandbox)
if (!sandbox) throw new Error(`trigger "${name}" has no sandbox`)
const sessionId = randomUUID()
const prompt = loadPromptTemplate(trigger.prompt, { sessionId, sessionUrl: `(local try, ${sessionId})`, triggerName: name, projectPath: trigger.projectPath, resumeCommand: '', schedule: '', timestamp: new Date().toISOString() }, { shared: false })

async function main() {
  const q = query({
    prompt: extra ? `${prompt}\n\n${extra}` : prompt,
    options: { sessionId, cwd: trigger!.projectPath, model: trigger!.model, systemPrompt: { type: 'preset', preset: 'claude_code' }, ...sandboxOptions(sandbox!, trigger!.projectPath) },
  })
  for await (const m of q) {
    if (m.type === 'assistant') {
      for (const block of m.message.content) {
        if (block.type === 'tool_use') console.log(`TOOL ${block.name} ${JSON.stringify(block.input).slice(0, 300)}`)
        if (block.type === 'text') console.log(`TEXT ${block.text.slice(0, 1500)}`)
      }
    }
    if (m.type === 'user' && Array.isArray(m.message.content)) {
      for (const block of m.message.content) {
        if (typeof block === 'object' && block.type === 'tool_result') console.log(`RESULT ${JSON.stringify(block.content).slice(0, 400)}`)
      }
    }
    if (m.type === 'result') console.log(`END ${m.subtype} turns=${m.num_turns} cost=${m.total_cost_usd}`)
  }
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
