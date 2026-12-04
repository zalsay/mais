<script setup lang="ts">
import { computed } from 'vue'
import type { CoordinatorExecutionStatus, MaisTaskRun } from '@dsh-hub/protocol'
import { useHubStore } from '../stores/hubStore.js'
import type { HubSessionView } from '../types.js'

const props = defineProps<{ runs: readonly MaisTaskRun[] }>()
const emit = defineEmits<{ openSession: [session: HubSessionView] }>()
const store = useHubStore()
const labels: Record<CoordinatorExecutionStatus, string> = {
  running: '执行中', completed: '执行已结束', failed: '执行失败', cancelled: '执行已取消',
  timed_out: '超时 · 待核实', unconfirmed: '结果未确认', context_unavailable: '原会话不可恢复',
}
const rows = computed(() => props.runs.map(run => {
  const session = run.sessionId ? store.sessions.find(s => s.serverId === run.serverId && s.sessionId === run.sessionId) : undefined
  const label = session?.serverName ?? store.nodes.find(node => node.serverId === run.serverId)?.displayName ?? run.serverId
  return { ...run, session, label }
}))
</script>

<template>
  <ul v-if="rows.length" class="space-y-1 border-t border-studio-border pt-2 text-xs text-studio-muted" aria-label="远程执行记录">
    <li v-for="run in rows" :key="run.runId" class="flex items-center justify-between gap-2">
      <div class="min-w-0">
        <p class="truncate" :title="run.session?.title || run.label">{{ run.label }}<template v-if="run.session?.title"> · {{ run.session.title }}</template></p>
        <p>{{ run.kind === 'handoff' ? '交接 · ' : '' }}{{ labels[run.status] }}</p>
      </div>
      <button v-if="run.session" type="button" class="mobile-tap shrink-0 rounded-md px-2 text-studio-accent hover:bg-studio-accent-soft"
        @click="emit('openSession', run.session)">打开会话</button>
    </li>
  </ul>
</template>
