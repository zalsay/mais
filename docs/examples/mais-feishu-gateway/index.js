// 飞书私聊入口，复用 Mais 主会话和已加入的 Bot 会话。
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import * as lark from '@larksuiteoapi/node-sdk';
import { humanMinutes } from './turn-watchdog.js';
import { formatQuestion, parseAnswer, buildAnswer } from './ask-bridge.js';

export const name = 'feishu-gateway';
export const inject = ['sessionController'];

const MAX_EVENTS = 100;
const MAX_TEXT = 4000;
const MAIN_LABEL = 'Mais 主 Bot';
const SWITCH_BOT = 'switch_bot';

function fail(code, message, extra) {
  const error = new Error(message);
  error.code = code;
  if (extra) Object.assign(error, extra);
  return error;
}

function parseText(message) {
  if (message.message_type !== 'text') return '';
  try {
    const parsed = JSON.parse(message.content ?? '{}');
    return typeof parsed.text === 'string' ? parsed.text.trim() : '';
  } catch {
    return '';
  }
}

function chunk(text, size = MAX_TEXT) {
  if (text.length <= size) return [text];
  const out = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

class Store {
  constructor(dir) {
    this.file = path.join(dir, 'state.json');
    this.dir = dir;
    this.writes = Promise.resolve();
    this.data = { users: [], conversations: {} };
  }

  async load() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'));
      this.data = {
        users: Array.isArray(parsed.users) ? parsed.users.filter((x) => typeof x === 'string') : [],
        conversations: parsed.conversations && typeof parsed.conversations === 'object' ? parsed.conversations : {},
      };
    } catch {
      /* 首次运行或文件损坏：从空状态开始 */
    }
    return this.data;
  }

  save() {
    const snapshot = JSON.stringify(this.data);
    const tmp = `${this.file}.${process.pid}.tmp`;
    const write = this.writes.catch(() => {}).then(async () => {
      await writeFile(tmp, snapshot, { mode: 0o600 });
      await rename(tmp, this.file);
    });
    this.writes = write;
    return write;
  }

  conversation(key) {
    if (!this.data.conversations[key]) {
      this.data.conversations[key] = { events: [] };
    }
    return this.data.conversations[key];
  }

  seen(conv, id) {
    return conv.events.includes(id);
  }

  remember(conv, id) {
    conv.events.push(id);
    if (conv.events.length > MAX_EVENTS) conv.events.splice(0, conv.events.length - MAX_EVENTS);
  }
}

export function apply(ctx, config = {}) {
  const { mainSessionId, currentSessionFile, credentialsFile, stateDir, hubUrl, tokenFile } = config;
  const askTimeoutMs = config.askTimeoutMs ?? 30 * 60 * 1000;
  const turnTimeoutMs = config.heartbeatHardMs ?? 60 * 60 * 1000;
  const store = new Store(stateDir);
  const queues = new Map();
  const pendingAsks = new Map();
  let client;
  let ws;
  let credentials;
  let switches = Promise.resolve();
  const lifecycle = new AbortController();

  function activeMainSession() {
    if (!currentSessionFile) return mainSessionId;
    let sessionId;
    try { sessionId = readFileSync(currentSessionFile, 'utf8').trim(); }
    catch (error) { if (error.code === 'ENOENT') return mainSessionId; throw error; }
    if (!/^session-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(sessionId)) throw fail('CONFIG', '主会话绑定无效');
    return sessionId;
  }

  /** 依次把问题发到飞书，收齐答案后返回结构化回答。 */
  function askInFeishu(chatId, request) {
    const questions = Array.isArray(request?.questions) ? request.questions : [];
    if (!questions.length) return Promise.resolve(undefined);
    return new Promise((resolve, reject) => {
      const session = { index: 0, answers: [], resolve, reject };
      const askNext = async () => {
        if (session.index >= questions.length) {
          pendingAsks.delete(chatId);
          cleanup();
          resolve(buildAnswer(questions, session.answers));
          return;
        }
        const item = questions[session.index];
        const head = questions.length > 1 ? `需要你确认（${session.index + 1}/${questions.length}）\n` : '需要你确认\n';
        await reply(chatId, head + formatQuestion(item, session.index, questions.length));
      };
      const onAbort = () => {
        pendingAsks.delete(chatId);
        cleanup();
        reject(fail('ASK_ABORTED', '提问已被取消'));
      };
      const cleanup = () => {
        clearTimeout(savedTimer);
        request?.signal?.removeEventListener?.('abort', onAbort);
      };
      // 用户在飞书里半天不回，就把这次提问交还给 Web 端，避免一直占着。
      const savedTimer = setTimeout(() => {
        pendingAsks.delete(chatId);
        cleanup();
        reject(fail('ASK_TIMEOUT', '飞书侧等待超时'));
      }, askTimeoutMs);
      savedTimer.unref?.();
      if (request?.signal) {
        if (request.signal.aborted) return onAbort();
        request.signal.addEventListener('abort', onAbort, { once: true });
      }
      pendingAsks.set(chatId, {
        answer(text) {
          const item = questions[session.index];
          const parsed = parseAnswer(text, item);
          if (!parsed) return false;
          session.answers.push(parsed);
          session.index += 1;
          askNext().catch((error) => { log('ask next failed', error?.message ?? error); });
          return true;
        },
      });
      askNext().catch((error) => {
        pendingAsks.delete(chatId);
        cleanup();
        reject(error);
      });
    }).catch((error) => {
      log('ask in feishu failed', error?.code ?? '', error?.message ?? error);
      throw error;
    });
  }

  const logFile = path.join(stateDir, 'gateway.log');
  const statusFile = path.join(stateDir, 'status.json');
  function log(...args) {
    const line = `${new Date().toISOString()} ${args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 4, breakLength: 200, maxArrayLength: 20 }))).join(' ')}`;
    console.error('[feishu-gateway]', ...args);
    try {
      appendFileSync(logFile, line + '\n', { mode: 0o600 });
    } catch { /* ignore */ }
  }
  function status(state, extra = {}) {
    try {
      writeFileSync(statusFile, JSON.stringify({ state, at: Date.now(), ...extra }), { mode: 0o600 });
    } catch { /* ignore */ }
  }

  async function sendFeishu(chatId, type, content) {
    const result = await client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: chatId, msg_type: type, content: JSON.stringify(content) },
    });
    if (result?.code !== undefined && result.code !== 0) throw fail('REPLY_FAILED', `飞书拒绝消息（${result.code}）`);
  }

  async function reply(chatId, text, label) {
    const prefix = label ? `【${label}】\n` : '';
    for (const part of chunk(text, MAX_TEXT - prefix.length)) {
      await sendFeishu(chatId, 'text', { text: prefix + part });
    }
  }

  async function hub(resource = '', payload, search = '') {
    if (!hubUrl || !tokenFile) throw fail('HUB_CONFIG', '尚未配置 Mais 已加入 Bot 的连接。');
    const token = (await readFile(tokenFile, 'utf8')).trim();
    const url = new URL(hubUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      throw fail('HUB_CONFIG', 'Mais Bot 接口需要 HTTPS 地址。');
    }
    url.pathname = url.pathname.replace(/\/$/, '') + '/api/native-tools/bots' + resource;
    url.search = search;
    const options = {
      redirect: 'error',
      signal: AbortSignal.any([lifecycle.signal, AbortSignal.timeout(10000)]),
      headers: { authorization: `Bearer ${token}` },
    };
    if (payload) Object.assign(options, {
      method: 'POST',
      headers: { ...options.headers, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const response = await fetch(url, options);
    return { ok: response.ok, data: await response.json() };
  }

  async function joinedBots() {
    const { ok, data } = await hub();
    if (!ok || !Array.isArray(data.bots)) throw fail('ROSTER', '暂时无法读取 Mais 已加入的 Bot。');
    return data.bots;
  }

  function botState(bot) {
    if (!bot) return '已移除或授权已过期';
    return [!bot.online && '离线', !bot.canSend && '只读'].filter(Boolean).join('、');
  }

  function conversationFor(userId, chatId, eventId) {
    if (!eventId || chatId !== credentials.chatId || !store.data.users.includes(userId)) return;
    const key = `${chatId}\u0000${userId}`;
    const conv = store.conversation(key);
    if (store.seen(conv, eventId)) return;
    store.remember(conv, eventId);
    return { key, conv };
  }

  async function showBotPicker(chatId, selectedShareId) {
    const bots = [{ shareId: '', label: MAIN_LABEL, online: true, canSend: true }, ...await joinedBots()];
    const counts = new Map();
    for (const bot of bots) counts.set(bot.label, (counts.get(bot.label) ?? 0) + 1);
    const seen = new Map();
    const buttons = bots.map(bot => {
      const availability = botState(bot);
      const selected = bot.shareId === selectedShareId;
      const ordinal = (seen.get(bot.label) ?? 0) + 1;
      seen.set(bot.label, ordinal);
      const label = counts.get(bot.label) > 1 ? `${bot.label} #${ordinal}` : bot.label;
      return {
        tag: 'button',
        type: selected ? 'primary' : 'default',
        text: { tag: 'plain_text', content: label + (availability ? `（${availability}）` : '') + (selected ? ' · 当前' : '') },
        disabled: Boolean(availability),
        behaviors: [{ type: 'callback', value: { action: SWITCH_BOT, shareId: bot.shareId } }],
      };
    });
    await sendFeishu(chatId, 'interactive', {
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: '切换 Bot' } },
      body: { elements: buttons },
    });
  }

  async function handleMenu(data) {
    if (data.event_key !== SWITCH_BOT) return;
    const chatId = credentials.chatId;
    const entry = conversationFor(data.operator?.operator_id?.open_id, chatId, data.event_id ?? data.uuid);
    if (!entry) return;
    await store.save();
    await showBotPicker(chatId, entry.conv.selectedShareId ?? '');
  }

  async function handleBotChoice(data) {
    const { action, shareId } = data.action?.value ?? {};
    if (action !== SWITCH_BOT || typeof shareId !== 'string' || (shareId && !/^[A-Za-z0-9_-]{1,64}$/.test(shareId))) return;
    const chatId = data.context?.open_chat_id;
    const entry = conversationFor(data.operator?.open_id, chatId, data.event_id);
    if (!entry) return;
    let label = MAIN_LABEL;
    if (shareId) {
      const bot = (await joinedBots()).find(bot => bot.shareId === shareId);
      const availability = botState(bot);
      if (availability) {
        await store.save();
        return reply(chatId, `无法切换：${availability}。请重新打开「切换 Bot」。`);
      }
      label = bot.label;
    }
    if (shareId) entry.conv.selectedShareId = shareId;
    else delete entry.conv.selectedShareId;
    await store.save();
    await reply(chatId, `当前对话：${label}`);
  }

  async function runRemoteTurn(chatId, shareId, text, eventId) {
    const bot = (await joinedBots()).find(bot => bot.shareId === shareId);
    const availability = botState(bot);
    if (availability) return reply(chatId, `${bot ? bot.label + '：' : ''}${availability}。请使用「切换 Bot」选择会话。`);
    if (text.length > MAX_TEXT) return reply(chatId, `文本超过 ${MAX_TEXT} 字，请分开发送。`, bot.label);
    const requestId = createHash('sha256').update(chatId).update('\0').update(eventId).digest('hex');
    const resource = `/${encodeURIComponent(shareId)}/messages`;
    const receipt = `${resource}/${requestId}`;
    let admitted;
    try {
      const result = await hub(resource, { requestId, text });
      admitted = result.data;
      if (!result.ok && !['sending', 'unconfirmed'].includes(admitted.status)) {
        return reply(chatId, admitted.message ?? 'Mais 拒绝了发送请求。', bot.label);
      }
    } catch {
      // A dropped HTTP response may have arrived after admission. Query the same ID.
    }
    if (admitted?.accepted) await reply(chatId, '已入队。', bot.label);
    const deadline = Date.now() + turnTimeoutMs;
    while (Date.now() < deadline && !lifecycle.signal.aborted) {
      await delay(config.remotePollMs ?? 5000, undefined, { signal: lifecycle.signal });
      const { ok, data } = await hub(receipt, undefined, 'reply=1');
      if (!ok || data.reply?.status === 'unavailable') {
        const message = admitted?.accepted || data.accepted
          ? '已入队，暂时无法取得本次回复。' : '入队状态未确认，请在 Mais 核对原会话。';
        return reply(chatId, message, bot.label);
      }
      if (data.reply?.status === 'completed') {
        const current = (await joinedBots()).find(bot => bot.shareId === shareId);
        if (!current) return reply(chatId, '原 Bot 已移除或授权已过期。');
        return reply(chatId, data.reply.text || '（本轮已结束，没有文本回复）', current.label);
      }
      if (data.accepted && !admitted?.accepted) await reply(chatId, '已入队。', bot.label);
      admitted = data;
    }
    const detail = admitted?.accepted ? '已入队，等待回复超时。' : '入队状态未确认，请在 Mais 核对原会话。';
    return reply(chatId, detail, bot.label);
  }

  let waiter;

  function extractText(blocks) {
    return (Array.isArray(blocks) ? blocks : [])
      .filter((b) => b?.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
      .trim();
  }

  function onSessionEvent(session, event) {
    if (!waiter || session?.id !== waiter.sessionId) return;
    if (!waiter.matchedRequest) {
      const source = event?.data?.source;
      if (event?.type !== 'user/message' || source?.kind !== 'user' || source.rpcId !== waiter.requestId) return;
      waiter.matchedRequest = true;
    }
    if (event.type === 'assistant/message') {
      const text = extractText(event.data?.message?.content);
      if (text) waiter.text = text;
    } else if (event.type === 'turn/end') {
      const reason = event.data?.reason?.kind;
      const answer = waiter.text || (reason && reason !== 'completed' ? `（本轮结束：${reason}）` : '（没有文本回复）');
      waiter.resolve(answer);
    }
  }

  async function runTurn(chatId, text) {
    const sessionId = activeMainSession();
    const requestId = randomUUID();
    const startedAt = Date.now();
    let timer;
    const pending = new Promise((resolve, reject) => {
      waiter = { sessionId, requestId, resolve, reject, matchedRequest: false, text: '' };
      timer = setTimeout(() => reject(fail('TURN_TIMEOUT', `等待回复已超过 ${humanMinutes(turnTimeoutMs)}，可用 /status 查看主会话状态。`)), turnTimeoutMs);
      timer.unref?.();
    });
    pending.catch(() => {});
    let answer;
    try {
      await ctx.sessionController.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] }, new AbortController().signal);
      answer = await pending;
    } finally {
      clearTimeout(timer);
      waiter = undefined;
    }
    await reply(chatId, answer, MAIN_LABEL);
    log('turn done', { ms: Date.now() - startedAt });
  }

  async function handleStatus(chatId, queue, selectedShareId) {
    if (selectedShareId) {
      const bot = (await joinedBots()).find(bot => bot.shareId === selectedShareId);
      const state = botState(bot);
      return reply(chatId, bot ? `当前对话：${bot.label}\n状态：${state || '在线'}` : `当前对话：${state}`);
    }
    const state = await ctx.sessionController.state({ sessionId: activeMainSession() }, AbortSignal.timeout(5000));
    const queued = (queue?.items.length ?? 0) + (state.queue?.filter(item => item.placement === 'queued').length ?? 0);
    const lines = [`当前对话：${MAIN_LABEL}`, `状态：${state.running ? '运行中' : queued || queue?.running ? '排队' : '空闲'}`];
    if (queued) lines.push(`排队：${queued} 条`);
    await reply(chatId, lines.join('\n'));
  }

  async function handle(data) {
    const message = data?.message;
    const sender = data?.sender;
    if (message?.chat_type !== 'p2p' || message.chat_id !== credentials.chatId || sender?.sender_type !== 'user') return;
    const userId = sender.sender_id?.open_id;
    const chatId = message.chat_id;
    const eventId = data.event?.event_id ?? message.message_id;
    const text = parseText(message);
    if (!userId || !eventId || !text) return;

    if (!store.data.users.includes(userId)) {
      if (!store.data.users.length && credentials.pairToken && text === `/pair ${credentials.pairToken}`) {
        store.data.users.push(userId);
        await store.save();
        await reply(chatId, '配对成功，这个账号已加入白名单。');
        log('paired user', userId);
      }
      return;
    }

    const entry = conversationFor(userId, chatId, eventId);
    if (!entry) return;
    const { key, conv } = entry;
    conv.chatId = chatId;
    const selectedShareId = conv.selectedShareId;
    await store.save();

    if (text === '/status') {
      await handleStatus(chatId, queues.get(key), selectedShareId);
      return;
    }
    if (text.startsWith('/')) {
      await reply(chatId, '直接发消息即可对话。发送 /status 查看状态，或使用底部「切换 Bot」。');
      return;
    }
    const asking = selectedShareId ? undefined : pendingAsks.get(chatId);
    if (asking) {
      if (!asking.answer(text)) await reply(chatId, '这条没看懂。请回复选项序号（多选用逗号，如 1,3），或直接打字作为答案。');
      return;
    }

    const destinationKey = selectedShareId ? `${key}\u0000${selectedShareId}` : key;
    const job = selectedShareId
      ? () => runRemoteTurn(chatId, selectedShareId, text, eventId)
      : () => runTurn(chatId, text);
    const queue = queues.get(destinationKey) ?? { running: false, items: [] };
    queues.set(destinationKey, queue);
    if (queue.running) {
      queue.items.push(job);
      await reply(chatId, `已加入队列（前面还有 ${queue.items.length} 条），跑完会继续回你。`);
      return;
    }

    queue.running = true;
    let current = job;
    try {
      while (current) {
        try {
          await current();
        } catch (error) {
          log('turn failed', error?.code ?? '', error?.message ?? error);
          await reply(chatId, `出错了：${error?.message ?? '未知错误'}`).catch(() => {});
        }
        current = queue.items.shift();
      }
    } finally {
      queue.running = false;
      queues.delete(destinationKey);
    }
  }

  async function start() {
    if (!mainSessionId || !credentialsFile || !stateDir) throw fail('CONFIG', '缺少主会话、凭据文件或状态目录配置');
    credentials = JSON.parse(await readFile(credentialsFile, 'utf8'));
    if (!credentials.appId || !credentials.appSecret || !/^oc_[A-Za-z0-9]+$/.test(credentials.chatId ?? '')) {
      throw fail('CONFIG', '缺少 appId、appSecret 或有效的私聊 chatId');
    }
    await store.load();
    if (!store.data.users.length && !credentials.pairToken) throw fail('CONFIG', '首次配对需要 pairToken');
    await store.save();
    const { appId, appSecret } = credentials;
    client = new lark.Client({ appId, appSecret });
    const background = handler => event => {
      setImmediate(() => {
        handler(event).catch(async error => {
          if (lifecycle.signal.aborted) return;
          log('handler error', error?.code ?? '', error?.message ?? error);
          await reply(credentials.chatId, error?.code === 'ROSTER' ? error.message : '飞书操作暂时无法完成。').catch(() => {});
        });
      });
    };
    const dispatcher = new lark.EventDispatcher({}).register({
      'im.message.receive_v1': background(handle),
      'application.bot.menu_v6': background(handleMenu),
      'card.action.trigger': background(event => {
        const next = switches.then(() => handleBotChoice(event));
        switches = next.catch(() => {});
        return next;
      }),
    });
    ws = new lark.WSClient({
      appId,
      appSecret,
      autoReconnect: true,
      handshakeTimeoutMs: 15000,
      logger: {
        error: (...m) => log('sdk', ...m),
        warn: (...m) => log('sdk', ...m),
        info: (...m) => log('sdk', ...m),
        debug: () => {},
        trace: () => {},
      },
      onReady: () => { log('ws ready'); status('connected'); },
      onError: (error) => { log('ws error', error?.message ?? error); status('failed', { error: error?.message ?? String(error) }); },
      onReconnecting: () => { log('ws reconnecting'); status('reconnecting'); },
      onReconnected: () => { log('ws reconnected'); status('connected'); },
    });
    status('starting');
    ws.start({ eventDispatcher: dispatcher }).catch((error) => log('ws stopped', error?.message ?? error));
    log('started');
  }

  // 飞书会话里的提问由网关接管；其它会话交回 Web 端。
  ctx.effect(() => {
    const handler = async (request, next) => {
      if (!waiter?.matchedRequest || request?.agent?.id !== waiter.sessionId) return next();
      const { chatId } = credentials;
      if (pendingAsks.has(chatId)) return next();
      try {
        log('ask bridge: sending to feishu', { questions: request?.questions?.length ?? 0 });
        return await askInFeishu(chatId, request);
      } catch (error) {
        log('ask bridge fallback', error?.code ?? '', error?.message ?? error);
        await reply(chatId, `这次提问在飞书里没等到答案（${error?.message ?? '超时'}），已转回网页端继续。`).catch(() => {});
        return next();
      }
    };
    const off = ctx.on('user-questions/request', handler);
    return () => off?.();
  }, 'feishu-gateway: ask bridge');

  ctx.effect(() => {
    const off = ctx.on('session/event', onSessionEvent);
    return () => {
      off?.();
      waiter?.reject(fail('GATEWAY_STOPPED', '飞书网关已停止'));
    };
  });

  ctx.effect(() => {
    const started = start().catch((error) => log('start failed', error?.message ?? error));
    return async () => {
      lifecycle.abort();
      await started.catch(() => {});
      try { ws?.close({ force: true }); } catch { /* ignore */ }
    };
  });
}
