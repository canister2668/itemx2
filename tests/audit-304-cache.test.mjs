import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeHost } from './helpers/fake-host.mjs';
import { setHost, Ledger, Pipeline, Session, Settings } from './helpers/modules.mjs';
import { resetPendingRestore } from '../src/pending-store.js';
import { PROTOCOL_NAME } from '../src/pipeline.js';

function setup(id, extra = {}) {
  const fake = createFakeHost({
    chat: { id: 'chat', message: [], scriptstate: {} },
    character: { chaId: id, name: 'Test' },
    settings: {
      v: 1,
      global: { badgePosition: 'rm' },
      characters: {
        [id]: {
          enabled: true,
          mainOutput: true,
          auxOutput: 'off',
          itemsEnabled: true,
          skillsEnabled: true,
          encountersEnabled: true,
          ...extra
        }
      }
    }
  });
  setHost(fake.api);
  Session.resetSession(`${id}:chat`);
  resetPendingRestore();
  Pipeline.markCatchUpDirty();
  return fake;
}

const exam = (id, name, count) =>
  `[itemx: id=${id} | name=${name} | type=소모품 | emoji=🧪 | rarity=normal | display=커먼 | possession=owned | location=inventory | count=${count}]`;

test('the protocol rules lead the request unchanged from turn to turn; the state sits before the user turn', async () => {
  const fake = setup('cache1');
  await Settings.settingsFor(fake.state.character, { refresh: true });
  await Ledger.rebuildCurrent();
  const history = [
    { role: 'system', content: 'main prompt' },
    { role: 'user', content: '상점에 들어간다.' }
  ];
  const first = await Pipeline.beforeRequest(history, 'model');
  // Google's formatter takes only the first message as the system instruction:
  // the preset keeps that place and the rules follow it.
  assert.equal(first[0].content, 'main prompt');
  assert.equal(first[1].name, PROTOCOL_NAME, 'rules right after the leading system message');
  assert.match(first[1].content, /ITEMX/);
  assert.doesNotMatch(first[1].content, /AVAILABLE PORTRAIT ASSET NAMES/, 'scene portrait list is per-turn');
  const stateIndex = first.findIndex((one, index) => index > 1 && one.name === PROTOCOL_NAME);
  assert.equal(first[stateIndex + 1].role, 'user', 'state right before the latest user turn');
  assert.match(first[stateIndex].content, /AVAILABLE PORTRAIT ASSET NAMES/);

  // A turn later the inventory changed; the rules block did not.
  fake.state.chat.message.push({ chatId: 'u1', role: 'user', data: '상점에 들어간다.' });
  const output = await Pipeline.processOutput(`포션을 샀다.\n\n${exam('potion', '회복약', 2)}`, 'main');
  fake.state.chat.message.push({ chatId: 'r1', role: 'char', data: output });
  await Ledger.rebuildCurrent();
  const second = await Pipeline.beforeRequest(
    [...history, { role: 'assistant', content: output }, { role: 'user', content: '마신다.' }],
    'model'
  );
  assert.equal(second[1].content, first[1].content, 'byte-identical rules');
  const state2 = second.find((one, index) => index > 1 && one.name === PROTOCOL_NAME);
  assert.notEqual(state2.content, first[stateIndex].content);
  assert.match(state2.content, /potion|회복약/);
  // A retried request still carries each block once.
  const retried = await Pipeline.beforeRequest(second, 'model');
  assert.equal(retried.filter((one) => one.name === PROTOCOL_NAME).length, 2);
  assert.equal(retried[0].content, 'main prompt');
});

test('the head position keeps one combined block at the start', async () => {
  const fake = setup('cache2', { protocolPosition: 'head' });
  await Settings.settingsFor(fake.state.character, { refresh: true });
  await Ledger.rebuildCurrent();
  const request = await Pipeline.beforeRequest([{ role: 'user', content: '안녕' }], 'model');
  assert.equal(request.filter((one) => one.name === PROTOCOL_NAME).length, 1);
  assert.equal(request[0].name, PROTOCOL_NAME);
});
