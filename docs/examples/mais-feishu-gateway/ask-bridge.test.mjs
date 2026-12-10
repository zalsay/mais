import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatQuestion, parseAnswer, buildAnswer } from './ask-bridge.js';

const single = {
  id: 'q1',
  header: '选择版本',
  question: '用哪个版本？',
  options: [{ label: 'v009', description: '稳定' }, { label: 'v010', description: '换音轨' }],
};
const multi = {
  id: 'q2',
  question: '要发布到哪些平台？',
  multiSelect: true,
  options: [{ label: '视频号' }, { label: '小红书' }],
};
const freeform = { id: 'q3', question: '标题是什么？' };

test('格式化包含标题与编号选项', () => {
  const text = formatQuestion(single, 0, 1);
  assert.match(text, /选择版本/);
  assert.match(text, /1\. v009 — 稳定/);
  assert.match(text, /2\. v010 — 换音轨/);
});

test('数字回复按序号选择', () => {
  assert.deepEqual(parseAnswer('2', single), { selected: ['v010'] });
  assert.deepEqual(parseAnswer(' v009 ', single), { selected: ['v009'] });
});

test('多选支持逗号与顿号，单选拒绝多值', () => {
  assert.deepEqual(parseAnswer('1,2', multi), { selected: ['视频号', '小红书'] });
  assert.deepEqual(parseAnswer('1、1', multi), { selected: ['视频号'] });
  assert.equal(parseAnswer('1,2', single), null);
});

test('越界与空回复判为无效', () => {
  assert.equal(parseAnswer('9', single), null);
  assert.equal(parseAnswer('0', single), null);
  assert.equal(parseAnswer('   ', single), null);
});

test('无选项或非数字文本走自由回答', () => {
  assert.deepEqual(parseAnswer('EP24 真机数据', freeform), { selected: [], custom: 'EP24 真机数据' });
  assert.deepEqual(parseAnswer('都行，你定', single), { selected: [], custom: '都行，你定' });
});

test('答案批次按问题顺序组装', () => {
  const built = buildAnswer([single, freeform], [{ selected: ['v010'] }, { selected: [], custom: '标题 A' }]);
  assert.deepEqual(built.answers, [
    { id: 'q1', selected: ['v010'] },
    { id: 'q3', selected: [], custom: '标题 A' },
  ]);
});
