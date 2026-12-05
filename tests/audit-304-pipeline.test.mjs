import test from 'node:test';
import assert from 'node:assert/strict';
import * as WorkQueue from '../src/work-queue.js';
import { createFakeHost } from './helpers/fake-host.mjs';
import { setHost, Session, Aux } from './helpers/modules.mjs';
import { injectRequestProtocol, PROTOCOL_NAME } from '../src/pipeline.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('a stock fail answer from runLLMModel is a failure, not an empty reply', async () => {
  const fake = createFakeHost({
    chat: { id: 'chat', message: [], scriptstate: {} },
    character: { chaId: 'audit-fail', name: 'Test' },
    settings: { v: 1, global: {}, characters: {} }
  });
  fake.api.runLLMModel = async () => ({ type: 'fail', result: 'Error 429: quota' });
  setHost(fake.api);
  Session.resetSession('audit-fail:chat');
  const error = await Aux.runAuxModel('prompt').catch((caught) => caught);
  assert.ok(error instanceof Error);
  assert.equal(error.code, 'AUX_REQUEST_FAILED');
  assert.match(error.message, /429/);
  assert.equal(Aux.auxLast().state, 'failed');
});

test('a retried request carries the protocol turn once', () => {
  const history = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hi' }
  ];
  const first = injectRequestProtocol(history, 'P');
  assert.equal(first.filter((one) => one.name === PROTOCOL_NAME).length, 1);
  // What beforeRequest does with the array the previous pass returned.
  const again = injectRequestProtocol(
    first.filter((one) => one.name !== PROTOCOL_NAME),
    'P'
  );
  assert.equal(again.filter((one) => one.name === PROTOCOL_NAME).length, 1);
});

test('Korean recovery cues no longer fire on 목적이 / 흔적을 / 받아들이다 / 말을 건네다', () => {
  const on = { itemsEnabled: true, skillsEnabled: true, encountersEnabled: true };
  for (const text of [
    '그것이 목적이었다.',
    '흔적을 따라 걸었다.',
    '그 말을 받아들였다.',
    '그녀가 말을 건넸다.',
    '기적이 일어났다.'
  ])
    assert.equal(Aux.recoveryCue(text, on), false, text);
  for (const text of ['적이 나타났다.', '적을 베었다.', '그가 열쇠를 건네주었다.', '포션을 받아 들었다.'])
    assert.equal(Aux.recoveryCue(text, on), true, text);
});

test('a cancel that spares active work does not cancel a job waiting on the model', async () => {
  const queue = WorkQueue.create();
  let answer;
  const job = queue.enqueue({
    kind: 'committed-output',
    work: () => queue.external(() => new Promise((resolve) => (answer = resolve)))
  });
  await tick();
  queue.cancel((intent) => intent.kind === 'committed-output', false);
  answer('reply');
  assert.equal(await job, 'reply');
});

test('a full cancel still rejects a job waiting on the model at once', async () => {
  const queue = WorkQueue.create();
  const job = queue.enqueue({ kind: 'committed-output', work: () => queue.external(() => new Promise(() => {})) });
  await tick();
  queue.cancel();
  await assert.rejects(job, { name: 'AbortError' });
});

test('drawer clicks run while the commit lane waits on the model', async () => {
  const { workQueue, dispatch } = await import('../src/kernel.js');
  let answer;
  const pass = dispatch('aux-pass', () => workQueue.external(() => new Promise((resolve) => (answer = resolve))), true);
  await tick();
  let clicked = false;
  await Promise.race([
    dispatch('ui-action', () => (clicked = true), true),
    new Promise((resolve) => setTimeout(resolve, 200))
  ]);
  assert.equal(clicked, true);
  answer('done');
  assert.equal(await pass, 'done');
});
