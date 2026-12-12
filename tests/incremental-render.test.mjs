import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeHost } from './helpers/fake-host.mjs';
import { createIframeDocument } from './helpers/fake-dom.mjs';
import { seedChat, itemExam } from './helpers/ledger.mjs';
import { Anchors, Core, Document, Ledger, Panel, Session, Style, setHost, uiState } from './helpers/modules.mjs';
import { configureHooks } from '../src/hooks.js';

test('anchor keys survive repeated bridge snapshots and in-place edits', () => {
  for (const n of [4096, 4097, 10000]) {
    const messages = Array.from({ length: n }, (_, i) => ({ chatId: 'm' + i, data: 'text <!--ix:abcd-->' }));
    const keys = messages.map(Anchors.messageKeys);
    const hits = structuredClone(messages).filter((m, i) => Anchors.messageKeys(m) === keys[i]).length;
    assert.equal(hits, n);
    messages[7].data = '<!--ix:efgh-->';
    assert.deepEqual(Anchors.messageKeys(messages[7]), ['efgh']);
  }
});
test('checkpointed hashes match the original across edits, rerolls, deletes, reorder and document changes', () => {
  const chat = seedChat(
    Array.from({ length: 10000 }, (_, i) => ({ chatId: '글' + i, data: i % 5 ? 'hello' : '<!--ix:abcd-->' }))
  );
  const verify = () => {
    const rows = chat.message.map((m) =>
      [m.chatId, ...(m.data.includes('<!--ix:') ? [Anchors.anchorKeys(m.data).join(',')] : [])].join(':')
    );
    const expected = Core.fnv1a([Core.fnv1a(chat.scriptstate[Document.DOCUMENT_KEY]), ...rows].join('|'));
    assert.equal(Ledger.replayFingerprint(chat), expected);
  };
  verify();
  verify();
  chat.message[128].data = '<!--ix:xyzw-->';
  verify();
  chat.message.at(-1).chatId = 'new';
  verify();
  chat.message.splice(127, 3);
  verify();
  chat.message.reverse();
  verify();
  chat.scriptstate[Document.DOCUMENT_KEY] = '{}';
  verify();
  chat.message.length = 0;
  verify();
});
configureHooks({});
const setup = async () => {
  const fake = createFakeHost({ document: true });
  await Panel.removeRootDrawer();
  await Style.removeMainStyle();
  setHost(fake.api);
  await Style.installMainStyle();
  Session.resetSession('bot:chat');
  return fake;
};
const snapshot = (count) =>
  seedChat(
    [
      {
        events: ['a', 'b'].map((id) =>
          itemExam({ id, name: 'Item' + id, count: id === 'a' ? count : 1, possession: 'owned' })
        )
      }
    ],
    { extra: { id: 'chat' } }
  );
test('commit uses the current projection and keeps the unchanged tile and grid mounted', async () => {
  const { state, dom } = await setup();
  state.chat = snapshot(1);
  const first = await Ledger.rebuildCurrent();
  await Panel.openRootInventoryNow({ loaded: first });
  const grid = () => dom.root.find('.x-risu-itemx-grid')[0];
  const old = grid();
  assert.ok(old);
  const labels = old.find('.x-risu-itemx2-root-tile-label');
  assert.equal(labels.length, 2);
  const previous = old.html();
  state.chat = snapshot(12);
  const next = await Ledger.rebuildCurrent();
  const before = state.reads;
  await Panel.ensureRootInventory(next);
  assert.equal(state.reads, before);
  assert.equal(grid(), old);
  assert.ok(grid().html() !== previous);
  assert.ok(labels.every((x) => grid().descendants().includes(x)));
  Session.invalidateLoaded();
  await Panel.ensureRootInventory(next);
  assert.ok(state.reads > before);
});
test('iframe navigation retains the panel shell, repeated rendering preserves the active body', async (t) => {
  const { state } = await setup();
  state.chat = snapshot(1);
  const loaded = await Ledger.rebuildCurrent();
  const frame = createIframeDocument();
  globalThis.document = frame.document;
  uiState.panelOpen = true;
  t.after(() => {
    delete globalThis.document;
    uiState.panelOpen = false;
  });
  frame.document.body.innerHTML = '<div id="itemx2-root"></div>';
  await Panel.drawInventory(loaded, 'inventory');
  const panel = frame.root.find('.itemx2-root-panel')[0];
  assert.ok(panel);
  await Panel.drawInventory(loaded, 'skills');
  assert.equal(frame.root.find('.itemx2-root-panel')[0], panel);
  const skills = frame.root.find('.itemx2-root-skills')[0];
  assert.ok(skills);
  await Panel.drawInventory(loaded, 'skills');
  assert.equal(frame.root.find('.itemx2-root-skills')[0], skills);
});

test('manager patches skip duplicate writes and keep the confirmation state current', async () => {
  const { state, dom } = await setup();
  state.chat = snapshot(1);
  const loaded = await Ledger.rebuildCurrent();
  await Panel.openRootInventoryNow({ loaded, tab: 'settings' });
  const manager = () => dom.root.find('.x-risu-itemx2-manager-body')[0];
  assert.ok(manager());
  uiState.managerDeleteArmed = 'a';
  await Panel.patchManagerBody(loaded);
  assert.match(manager().html(), /itemx2-confirm-row/);
  dom.doc.calls.length = 0;
  await Panel.patchManagerBody(loaded);
  assert.ok(!dom.doc.calls.includes('setInnerHTML'));
  uiState.managerDeleteArmed = '';
  await Panel.patchManagerBody(loaded);
  assert.doesNotMatch(manager().html(), /itemx2-confirm-row/);
});
