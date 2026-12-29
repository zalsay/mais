import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const readSource = (rel: string) => readFile(resolve(process.cwd(), rel), 'utf8')

describe('Workspace per-node start new conversation button', () => {
  it('renders an 开启新对话 button on every server group header regardless of session count', async () => {
    const src = await readSource('packages/web-ui/src/components/AgentCardsCanvas.vue')
    const headerStart = src.indexOf('v-for="group in serverGroups"')
    const bodyStart = src.indexOf('v-if="!isCollapsed(group.serverId)"', headerStart)
    expect(headerStart).toBeGreaterThan(-1)
    expect(bodyStart).toBeGreaterThan(headerStart)
    const header = src.slice(headerStart, bodyStart)

    expect(header).toContain('开启新对话')
    expect(header).toContain('data-node-new-session="group.serverId"')
    expect(header).toContain(':aria-label="`开启新对话 · ${group.serverName}`"')
    expect(header).toContain('@click.stop="startConversation(group)"')
    expect(header).toContain(':disabled="group.nodeStatus !== \'online\' || Boolean(startingServerId)"')
    expect(header).toContain('startError?.serverId === group.serverId')
    expect(header).not.toContain('v-if="group.sessionCount === 0')

    expect(src).toContain("group.nodeStatus !== 'online' || startingServerId.value")
    expect(src).toContain("emit('newSession', group.serverId)")
    expect(src).toContain("store.createNewSession({ serverId: group.serverId, cwd: '/' })")
  })

  it('routes node newSession event into NewSessionModal preselected to that node', async () => {
    const app = await readSource('packages/web-ui/src/App.vue')
    expect(app).toContain('@new-session="openNewSession"')
    expect(app).toContain(':initial-server-id="newSessionServerId"')
    expect(app).toMatch(/function openNewSession\(serverId\?: string\): void \{\s*newSessionServerId\.value = serverId\s*showNewSession\.value = true/)

    const modal = await readSource('packages/web-ui/src/components/NewSessionModal.vue')
    expect(modal).toContain('const preferred = props.initialServerId && onlineNodes.value.some(n => n.serverId === props.initialServerId)')
  })
})
