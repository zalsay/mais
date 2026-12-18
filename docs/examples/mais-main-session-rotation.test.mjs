import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { rotateMainSession } from './mais-main-session-rotation.mjs';

function fixture(t, turns = 21) {
  const directory = mkdtempSync(join(tmpdir(), 'mais-main-rotation-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const mainSessionId = 'session-11111111-1111-4111-8111-111111111111';
  const nextId = 'session-22222222-2222-4222-8222-222222222222';
  const currentSessionFile = join(directory, 'current-session');
  const oldEvents = [
    { type: 'user/message', time: 0, data: { content: [{ type: 'text', text: '已有交接' }], source: { kind: 'mais-session-handoff' } } },
    { type: 'user/message', time: 0, data: { content: [{ type: 'text', text: '跟进交付' }], source: { kind: 'user' } } },
    ...Array.from({ length: turns }, () => ({ type: 'turn/end', time: 0, data: { reason: { kind: 'completed' } } })),
  ];
  const selection = { provider: 'fixture', model: 'fixture-model', reasoningEffort: 'high' };
  const header = { id: mainSessionId, cwd: '/workspace', agentPreset: 'mais-preset' };
  const projections = { values: {} };
  const state = { running: false, queue: [], pendingInput: [], cursor: oldEvents.length - 1 };
  const agent = { status: 'idle', session: { seq: oldEvents.length, surface: { nodes: [0, 1] } }, model: { current: () => selection } };
  const effects = [];
  let summaryFinish = 'stop';
  let duringSummary = () => {};
  const nextSession = { id: nextId };
  const ctx = {
    agents: { get: id => id === nextId ? { session: nextSession, model: { select: value => effects.push(value) }, inject: message => effects.push(message) } : agent },
    permissionPresets: { current: () => 'read-only', set: (session, preset) => {
      assert.equal(session, nextSession);
      effects.push(preset);
    } },
    workspaceRegistry: { list: () => [{ id: 'main-workspace', sessionIds: [mainSessionId] }] },
    sessionQuery: { observeSession: async id => ({
      header, projections, events: id === nextId ? [] : oldEvents, cursor: id === nextId ? -1 : state.cursor, [Symbol.dispose]() {},
    }) },
    sessionController: {
      state: async id => id === nextId ? { ...state, cursor: -1 } : { ...state },
      resolveAgent: async () => ({ agent }),
      create: async inputs => { effects.push(inputs); return { sessionId: nextId }; },
    },
    sessions: { flush: async session => {
      assert.equal(session, nextSession);
      assert.throws(() => readFileSync(currentSessionFile), { code: 'ENOENT' });
      effects.push('flushed');
      return true;
    } },
    llm: { prepareCall: async config => ({ config, async *stream(options) {
      assert.equal(options.tools, undefined);
      assert.equal(options.sessionId, mainSessionId);
      assert.match(options.messages[0].content[0].text, /已有交接[\s\S]+跟进交付/);
      effects.push('summarized');
      duringSummary();
      yield { type: 'text', text: '待跟进交付' };
      if (summaryFinish) yield { type: 'finish', reason: { kind: summaryFinish } };
    } }) },
  };
  const runtime = {
    BlockAssembler: class {
      #blocks = [];
      push(block) { this.#blocks.push(block); }
      blocks() { return this.#blocks.filter(block => block.type === 'text'); }
      get finish() { return this.#blocks.find(block => block.type === 'finish')?.reason ?? { kind: 'stop' }; }
    },
    createUserMessage: input => input,
  };
  return {
    mainSessionId, nextId, currentSessionFile, effects, state, projections, agent, selection,
    setDuringSummary: fn => { duringSummary = fn; },
    setSummaryFinish: finish => { summaryFinish = finish; },
    rotate: (now = 60_000) => rotateMainSession(ctx, { mainSessionId, currentSessionFile }, runtime, new AbortController().signal, now),
  };
}

test('20 completed turns or insufficient idle time do not run the summarizer', async t => {
  const threshold = fixture(t, 20);
  const recent = fixture(t);
  assert.equal(await threshold.rotate(), undefined);
  assert.equal(await recent.rotate(59_999), undefined);
  assert.deepEqual(threshold.effects, []);
  assert.deepEqual(recent.effects, []);
});

test('running work, queued input, a pending question or an active goal defer rotation', async t => {
  const cases = [
    { running: true }, { queue: [{ placement: 'queued' }] }, { pendingInput: ['question'] },
  ];
  for (const state of cases) {
    const run = fixture(t);
    Object.assign(run.state, state);
    assert.equal(await run.rotate(), undefined);
    assert.deepEqual(run.effects, []);
  }
  const run = fixture(t);
  run.projections.values.goal = { goal: { phase: 'active' } };
  assert.equal(await run.rotate(), undefined);
  assert.deepEqual(run.effects, []);
});

test('the 21st completed turn produces a durable handoff before publishing the new binding', async t => {
  const run = fixture(t);
  assert.equal(await run.rotate(), run.nextId);
  assert.equal(readFileSync(run.currentSessionFile, 'utf8').trim(), run.nextId);
  assert.deepEqual(run.effects.slice(0, 4), ['summarized', { workspaceId: 'main-workspace', agentPreset: 'mais-preset' }, 'read-only', run.selection]);
  assert.equal(run.effects[4].source.kind, 'mais-session-handoff');
  assert.match(run.effects[4].content[0].text, /上一会话.*[\s\S]*待跟进交付/);
  assert.equal(run.effects[5], 'flushed');
  assert.equal(await run.rotate(), undefined);
  assert.equal(run.effects.length, 6);
});

test('new work arriving during summarization keeps the original session bound', async t => {
  const run = fixture(t);
  run.setDuringSummary(() => { run.state.cursor++; });
  assert.equal(await run.rotate(), undefined);
  assert.deepEqual(run.effects, ['summarized']);
  assert.throws(() => readFileSync(run.currentSessionFile), { code: 'ENOENT' });
});

test('an incomplete summary does not create or switch a session', async t => {
  for (const finish of ['max-tokens', undefined]) {
    const run = fixture(t);
    run.setSummaryFinish(finish);
    await assert.rejects(run.rotate(), /summary was incomplete/);
    assert.deepEqual(run.effects, ['summarized']);
    assert.throws(() => readFileSync(run.currentSessionFile), { code: 'ENOENT' });
  }
});
