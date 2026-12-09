import { apply as mountMcp, Config, inject } from '@deepseek-ai/dsh-mcp-client'

export { Config, inject }
export const name = 'mais-coordinator-tools'

export async function apply(ctx, config) {
  await mountMcp(ctx, config)
  const required = [
    'delegate', 'delegate_many', 'list_workers', 'list_children', 'handoff',
    'list_tasks', 'create_task', 'update_task', 'list_schedules', 'create_schedule', 'cancel_schedule',
    'remember', 'recall', 'forget',
  ]
  if (required.some(tool => !ctx.tools.get(`mcp__mais__${tool}`))) {
    throw new Error('Mais coordinator tools failed to register')
  }
  // ACP may answer initialize while a sibling Cordis plugin is still mounting.
  // Signal the Hub only after the actual DSH tool registry can see both tools.
  const ready = new URL('/ready', process.env.MAIS_COORDINATOR_MCP_URL)
  const response = await fetch(ready, {
    method: 'POST',
    headers: { Authorization: process.env.MAIS_COORDINATOR_MCP_AUTH },
    signal: AbortSignal.timeout(5000),
  })
  if (response.status !== 204) throw new Error('Mais coordinator readiness check failed')
}
