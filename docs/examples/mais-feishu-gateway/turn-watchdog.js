/**
 * 一轮对话的心跳策略：把「到点就判失败」换成「按事件活性判断」。
 *
 * - 每 progressMs 推一次进度（只要这一轮还在跑）；
 * - 连续 idleWarnMs 没有任何会话事件 → 提醒一次"可能卡住"，但仍继续等；
 * - 累计超过 hardMs → 判定超时。
 *
 * 纯函数式策略，便于单测；网关只负责在 tick 时执行返回的动作。
 */
export function createWatchdog(options = {}) {
  const progressMs = options.progressMs ?? 10 * 60 * 1000;
  const idleWarnMs = options.idleWarnMs ?? 15 * 60 * 1000;
  const hardMs = options.hardMs ?? 60 * 60 * 1000;

  let startedAt = 0;
  let lastEventAt = 0;
  let lastProgressAt = 0;
  let idleWarned = false;
  let steps = 0;
  let status = '';

  /** 会话事件即心跳：记录时间、步数与最近状态摘要。 */
  function onEvent(event, now = Date.now()) {
    lastEventAt = now;
    idleWarned = false;
    if (!event) return;
    switch (event.type) {
      case 'tool/result':
        status = '工具已返回';
        break;
      case 'assistant/message':
        status = '正在生成回复';
        break;
      case 'step/end':
        steps += 1;
        status = `已完成第 ${steps} 步`;
        break;
      case 'llm/retry':
        status = '上游重试中';
        break;
      case 'turn/end':
        status = '已结束';
        break;
      default:
        break;
    }
  }

  function start(now = Date.now()) {
    startedAt = now;
    lastEventAt = now;
    lastProgressAt = now;
    idleWarned = false;
    steps = 0;
    status = '已开始';
  }

  /** @returns {{ kind: 'progress'|'idle-warn'|'timeout'|null, elapsedMs: number, quietMs: number, steps: number, status: string }} */
  function tick(now = Date.now()) {
    const elapsedMs = now - startedAt;
    const quietMs = now - lastEventAt;
    const base = { elapsedMs, quietMs, steps, status };

    if (elapsedMs >= hardMs) return { ...base, kind: 'timeout' };

    if (quietMs >= idleWarnMs && !idleWarned) {
      idleWarned = true;
      return { ...base, kind: 'idle-warn' };
    }

    if (elapsedMs - (lastProgressAt - startedAt) >= progressMs) {
      lastProgressAt = now;
      return { ...base, kind: 'progress' };
    }

    return { ...base, kind: null };
  }

  /** 只读当前状态，不触发任何动作（给 /status 用）。 */
  function peek(now = Date.now()) {
    return {
      elapsedMs: startedAt ? now - startedAt : 0,
      quietMs: lastEventAt ? now - lastEventAt : 0,
      steps,
      status,
      running: startedAt > 0,
    };
  }

  return { start, onEvent, tick, peek, options: { progressMs, idleWarnMs, hardMs } };
}

/** 把毫秒说成「12 分钟」这种人话。 */
export function humanMinutes(ms) {
  const minutes = Math.max(1, Math.round(ms / 60000));
  return `${minutes} 分钟`;
}
