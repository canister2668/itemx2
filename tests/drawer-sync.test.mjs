import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeHost } from './helpers/fake-host.mjs';
import { seedChat, itemExam } from './helpers/ledger.mjs';
import { Ledger, Panel, Session, Style, setHost } from './helpers/modules.mjs';
import { configureHooks } from '../src/hooks.js';
import { workQueue } from '../src/kernel.js';

configureHooks({});
const { api, state, dom } = createFakeHost({ document: true });
setHost(api);
await Style.installMainStyle();
Session.resetSession('bot:chat');
const empty = () => seedChat([{ chatId: 'start' }], { extra: { id: 'chat' } });
const writes = () => dom.doc.calls.filter((call) => call === 'setInnerHTML').length;
const body = async () => (await dom.document.querySelector('.x-risu-itemx2-root-tab-body')).textContent();

test('ID-only replays read once and preserve the badge and all four tabs', async () => {
  state.chat = empty();
  await Ledger.rebuildCurrent();
  for (const tab of [null, 'inventory', 'skills', 'bestiary', 'settings']) {
    await Panel.openRootInventoryNow({ open: !!tab, tab: tab || 'inventory' });
    dom.doc.calls.length = 0;
    const reads = state.reads;
    state.chat.message[0].chatId += 'x';
    await Panel.ensureRootInventoryNow();
    assert.equal(state.reads - reads, 1);
    assert.equal(writes(), 0);
    assert.ok(!dom.doc.calls.some((call) => ['removeClass', 'addClass', 'setClassName'].includes(call)));
  }
});

test('a commit already in the projection reaches the open drawer once, then a deletion clears it', async () => {
  await Panel.openRootInventoryNow({ open: true, tab: 'inventory' });
  state.chat = seedChat([{ events: [itemExam({ id: 'audit', name: 'auditToken', count: 1, possession: 'owned' })] }], {
    extra: { id: 'chat' }
  });
  await Ledger.rebuildCurrent();
  dom.doc.calls.length = 0;
  await Panel.ensureRootInventory();
  assert.match(await body(), /auditToken/);
  assert.equal(writes(), 2);
  await Panel.ensureRootInventory();
  assert.equal(writes(), 2);
  state.chat = empty();
  await Panel.ensureRootInventory();
  assert.doesNotMatch(await body(), /auditToken/);
  assert.equal(state.writes, 0);
});

test('a closed drawer patches only the owned count after the projection advances', async () => {
  await Panel.setRootOpen(false);
  state.chat = seedChat([{ events: [itemExam({ id: 'gem', name: 'Gem', count: 1, possession: 'owned' })] }], {
    extra: { id: 'chat' }
  });
  await Ledger.rebuildCurrent();
  dom.doc.calls.length = 0;
  await Panel.ensureRootInventory();
  const number = await dom.document.querySelector('.x-risu-itemx2-badge-foot b');
  assert.equal(await number.textContent(), '1');
  assert.equal(writes(), 0);
  await Panel.ensureRootInventory();
  assert.equal(dom.doc.calls.filter((call) => call === 'setTextContent').length, 1);
});

test('passive checks coalesce without delaying a chat index change', async () => {
  await Panel.ensureRootInventory();
  const reads = state.reads;
  for (let i = 0; i < 10; i++) await Panel.checkHostInventory();
  assert.equal(state.reads, reads);
  assert.ok(workQueue.hasTimer('remountTimerTrailing'));
  state.chatIndex++;
  state.chat.id = 'next';
  await Panel.checkHostInventory();
  assert.equal(Session.activeContextKey(), 'bot:next');
  assert.equal(workQueue.hasTimer('remountTimerTrailing'), false);
});
