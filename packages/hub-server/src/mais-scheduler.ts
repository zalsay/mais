import type { MaisScheduleOutcome } from '@dsh-hub/protocol'
import { CoordinatorError, type Coordinator } from './coordinator.js'
import type { CoordinatorJournal } from './coordinator-journal.js'

/** The coordinator is the only executor. The journal claims a slot before any prompt is sent. */
export class MaisScheduler {
  private timer?: ReturnType<typeof setInterval>
  private readonly pending = new Set<Promise<void>>()
  private stopped = false

  constructor(private readonly journal: CoordinatorJournal, private readonly coordinator: Coordinator,
    private readonly canRun: (owner: string) => boolean, private readonly onError: (error: unknown) => void) {}

  start(): void {
    if (this.timer || this.stopped) return
    this.timer = setInterval(() => { void this.tick().catch(this.onError) }, 5000)
    this.timer.unref()
  }

  async tick(now = Date.now()): Promise<void> {
    const capacity = 4 - this.pending.size
    if (this.stopped || capacity <= 0) return
    const claims = this.journal.claimDueSchedules(now, capacity)
    await Promise.all(claims.map(claim => {
      const work = this.run(claim).finally(() => this.pending.delete(work))
      this.pending.add(work)
      return work
    }))
  }

  private async run({ owner, schedule, requestId }: ReturnType<CoordinatorJournal['claimDueSchedules']>[number]): Promise<void> {
    let status: MaisScheduleOutcome = 'failed'
    let text = ''
    try {
      if (!this.canRun(owner)) { status = 'owner_unavailable'; return }
      await this.coordinator.start(owner, schedule.prompt, event => {
        if (event.type === 'text') text += event.text.slice(0, Math.max(0, 4000 - text.length))
      }, undefined, requestId)
      status = 'completed'
    } catch (error) {
      status = this.journal.turns(owner, requestId)[0]?.status ?? (error instanceof CoordinatorError && error.status === 409 ? 'skipped_busy' : 'failed')
    } finally {
      this.journal.finishSchedule(owner, schedule.scheduleId, status, requestId, text)
    }
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  async wait(): Promise<void> { await Promise.allSettled(this.pending) }
}
