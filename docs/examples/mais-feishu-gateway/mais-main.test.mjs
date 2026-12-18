import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const source = await readFile(new URL('./index.js', import.meta.url), 'utf8');

test('configured private chat pairs one account and replies only to its prompt in the existing session', async t => {
  const folder = await mkdtemp(path.join(tmpdir(), 'mais-feishu-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeFile(path.join(folder, 'credentials.json'), JSON.stringify({appId:'cli_example',appSecret:'dummy',chatId:'oc_private',pairToken:'test-only'}));
  const original = path.dirname(new URL(import.meta.url).pathname);
  for (const file of ['turn-watchdog.js','ask-bridge.js']) await writeFile(path.join(folder,file.replace('.js','.mjs')), await readFile(path.join(original,file)));
  const isolated = source.replace("import * as lark from '@larksuiteoapi/node-sdk';", 'const lark = globalThis.fakeLark;').replaceAll("./turn-watchdog.js", "./turn-watchdog.mjs").replaceAll("./ask-bridge.js", "./ask-bridge.mjs");
  const module = path.join(folder,'gateway.mjs');
  await writeFile(module, isolated);
  const main = 'session-7dd5e9eb-bc2d-4b2b-8ea4-f5f9f823546a';
  const rotated = 'session-7dd5e9eb-bc2d-4b2b-8ea4-f5f9f823546b';
  const currentSessionFile = path.join(folder, 'current-session');
  let handlers, eventListener;
  const effects = [];
  let askHandler;
  const replies = [];
  const cards = [];
  const deliveries = [];
  let completed = false;
  let bots = [
    {shareId:'bot-one',label:'同名',online:true,canSend:true},
    {shareId:'bot-two',label:'同名',online:true,canSend:true},
    {shareId:'offline',label:'离线节点',online:false,canSend:true},
    {shareId:'reader',label:'观察者',online:true,canSend:false},
  ];
  const realFetch = globalThis.fetch;
  const tokenFile = path.join(folder, 'tools-token');
  await writeFile(tokenFile, 'fake token\n');
  t.after(() => { globalThis.fetch = realFetch; delete globalThis.fakeLark; });
  globalThis.fetch = async (url, options) => {
    assert.equal(options.headers.authorization, 'Bearer fake token');
    const pathname = new URL(url).pathname;
    const base = '/api/native-tools/bots';
    if (pathname === base) return Response.json({bots});
    if (options.method === 'POST') {
      deliveries.push({pathname, ...JSON.parse(options.body)});
      return Response.json({status:'accepted',accepted:true}, {status:202});
    }
    assert.equal(pathname, base + '/bot-two/messages/' + deliveries[0].requestId);
    assert.equal(new URL(url).search, '?reply=1');
    return Response.json({status:'accepted',accepted:true,reply:completed
      ? {status:'completed',text:'late reply'} : {status:'pending'}});
  };
  const prompts = [];
  globalThis.fakeLark = {
    Client: class { im = { message: {create: async req => { const body = JSON.parse(req.data.content); (req.data.msg_type === 'interactive' ? cards : replies).push(body.text ?? body); }} }; },
    EventDispatcher: class { register(value) { handlers = value; return this; } },
    WSClient: class { async start() {} },
  };
  const {apply} = await import(module);
  const ctx = {
    get: () => undefined,
    on: (name, fn) => { if (name === 'session/event') eventListener = fn; if (name === 'user-questions/request') askHandler = fn; },
    effect: fn => effects.push(fn()),
    tools: {register() {}},
    permissionPresets: {current() { throw Error('must preserve preset'); }},
    sessionController: {
      async state() { return {running:false,queue:[]}; },
      create() { throw Error('must reuse main session'); },
      async prompt(request) {
        prompts.push(request);
        const emit = event => eventListener({id:request.sessionId},event);
        emit({type:'user/message', data:{source:{kind:'user',rpcId:'unrelated'}}});
        emit({type:'assistant/message', data:{message:{content:[{type:'text',text:'private web answer'}]}}});
        emit({type:'turn/end',data:{reason:{kind:'completed'}}});
        emit({type:'user/message', data:{source:{kind:'user',rpcId:request.requestId}}});
        const answer = await askHandler({agent:{id:request.sessionId},questions:[{question:'继续吗？',options:[{label:'继续'},{label:'暂停'}]}]},()=>assert.fail('should ask in Feishu'));
        assert.equal(answer.answers.length,1);
        emit({type:'assistant/message', data:{message:{content:[{type:'text',text:'feishu reply'}]}}});
        emit({type:'turn/end',data:{reason:{kind:'completed'}}});
      },
    },
  };
  apply(ctx,{credentialsFile:path.join(folder,'credentials.json'),stateDir:path.join(folder,'state'),mainSessionId:main,currentSessionFile,hubUrl:'https://mais.example',tokenFile,remotePollMs:20});
  await until(() => handlers);
  assert.deepEqual(Object.keys(handlers), ['im.message.receive_v1','application.bot.menu_v6','card.action.trigger']);
  const menu = (eventId, key = 'switch_bot', user = 'ou_owner') => handlers['application.bot.menu_v6']({
    event_id:eventId, event_key:key, operator:{operator_id:{open_id:user}},
  });
  const choose = (eventId, shareId, user = 'ou_owner', chat = 'oc_private') => handlers['card.action.trigger']({
    event_id:eventId, operator:{open_id:user}, context:{open_chat_id:chat}, action:{value:{action:'switch_bot',shareId}},
  });
  assert.equal(await askHandler({agent:{id:main}}, ()=>'Web'), 'Web');
  const send = (id,text,chat='oc_private',sender='ou_owner') => handlers['im.message.receive_v1']({sender:{sender_type:'user',sender_id:{open_id:sender}},message:{chat_type:'p2p',chat_id:chat,message_id:id,message_type:'text',content:JSON.stringify({text})}});
  send('1','/pair test-only','oc_wrong','ou_wrong');
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.deepEqual(replies,[]);
  send('2','/pair test-only');
  await until(() => replies.some(t => t.includes('配对成功')));
  send('3','/pair test-only','oc_private','ou_other');
  send('4','hello','oc_private','ou_other');
  send('5','/reset');
  await until(() => replies.some(t => t.includes('直接发消息')));
  send('6','/status');
  await until(() => replies.some(text => text.includes('当前对话：Mais 主 Bot') && text.includes('状态：空闲')));
  send('7','hello');
  await until(() => replies.some(t=>t.includes('继续吗')));
  send('8','1');
  await until(() => replies.includes('【Mais 主 Bot】\nfeishu reply'));
  send('7','hello');
  await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(prompts.length,1);
  assert.equal(prompts[0].sessionId,main);
  assert(!replies.includes('private web answer'));
  await writeFile(currentSessionFile, `${rotated}\n`);
  send('rotated-prompt', 'continue after rotation');
  await until(() => replies.filter(text => text.includes('继续吗')).length === 2);
  send('rotated-answer', '1');
  await until(() => replies.filter(text => text === '【Mais 主 Bot】\nfeishu reply').length === 2);
  assert.equal(prompts[1].sessionId, rotated);
  menu('m1', 'switch_bot', 'ou_other');
  menu('m2', 'workspace');
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal(cards.length, 0);
  menu('m3');
  menu('m3');
  await until(() => cards.length === 1);
  const buttons = cards[0].body.elements;
  assert.deepEqual(buttons.filter(button => button.text.content.includes('同名')).map(button => button.text.content), ['同名 #1', '同名 #2']);
  assert(buttons.find(button => button.text.content.includes('观察者')).disabled);
  assert(buttons.find(button => button.text.content.includes('离线节点')).disabled);
  choose('c0', 'bot-one', 'ou_other');
  choose('c1', 'bot-one', 'ou_owner', 'oc_wrong');
  choose('c2', 'offline');
  await until(() => replies.some(text => text.includes('离线') && text.includes('无法切换')));
  choose('c3', 'reader');
  await until(() => replies.some(text => text.includes('只读') && text.includes('无法切换')));
  assert(!replies.includes('当前对话：同名'));
  choose('c4', 'bot-two');
  await until(() => replies.includes('当前对话：同名'));
  bots[1].label = '新名称';
  send('9', '/status');
  await until(() => replies.some(text => text.includes('当前对话：新名称')));
  send('10', 'remote text');
  await until(() => deliveries.length === 1);
  assert.equal(deliveries[0].pathname, '/api/native-tools/bots/bot-two/messages');
  assert.equal(deliveries[0].text, 'remote text');
  choose('c5', '');
  await until(() => replies.includes('当前对话：Mais 主 Bot'));
  bots[1].label = '回复时名称';
  completed = true;
  await until(() => replies.includes('【回复时名称】\nlate reply'));
  choose('c6', 'bot-two');
  await until(() => replies.includes('当前对话：回复时名称'));
  bots = bots.filter(bot => bot.shareId !== 'bot-two');
  send('11', 'revoked');
  await until(() => replies.some(text => text.includes('已移除')));
  assert.equal(deliveries.length, 1);
  assert.equal(prompts.length, 2);
  const persisted = JSON.parse(await readFile(path.join(folder,'state','state.json'),'utf8'));
  assert.deepEqual(persisted.users,['ou_owner']);
  assert.equal(Object.values(persisted.conversations)[0].selectedShareId, 'bot-two');
  for(const stop of effects) await stop?.();
});

async function until(predicate) {
  for(let i=0;i<75;i++) {
    if(predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw Error('Expected gateway event did not happen');
}
