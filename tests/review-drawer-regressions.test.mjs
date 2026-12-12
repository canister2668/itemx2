import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeHost } from './helpers/fake-host.mjs';
import { createIframeDocument } from './helpers/fake-dom.mjs';
import { seedChat, itemExam, eventsFrom } from './helpers/ledger.mjs';
import { Ledger, Panel, Session, Style, Settings, SettingsUi, uiState, setHost, Anchors } from './helpers/modules.mjs';
import { configureHooks } from '../src/hooks.js';
import { workQueue } from '../src/kernel.js';

configureHooks({});
async function setup(t) {
  const fake = createFakeHost({ document: true });
  await Panel.removeRootDrawer();
  await Style.removeMainStyle();
  setHost(fake.api);
  await Style.installMainStyle();
  Session.resetSession('bot:chat');
  uiState.query = '';
  uiState.panelOpen = false;
  t.after(() => {
    workQueue.clearTimer('remountTimerTrailing');
    workQueue.clearTimer('remountTimer');
    uiState.panelOpen = false;
    uiState.query = '';
    delete globalThis.document;
  });
  return fake;
}
async function load(state, events) {
  state.chat = seedChat([{ events }], { extra: { id: 'chat' } });
  return Ledger.rebuildCurrent();
}
const item = (description, count = 1, currency = false) =>
  itemExam({ id: 'a', name: currency ? 'Gold' : 'Apple', count, description, currency, possession: 'owned' });
for (const [domain, tab] of [
  ['skill', 'skills'],
  ['monster', 'bestiary']
]) {
  test(domain + ' detail refreshes when only the description changes', async (t) => {
    const { state, dom } = await setup(t);
    const make = (description) =>
      load(
        state,
        eventsFrom(
          `<${domain}Exam><id>abc</id><name>Test</name><description>${description}</description></${domain}Exam>`
        )
      );
    await Panel.openRootInventoryNow({ loaded: await make('beforeDesc'), tab });
    const choice = dom.root.find(`.x-risu-itemx2-${domain}-entry-choice`)[0];
    choice.attrs.checked = 'checked';
    assert.ok(await Panel.hydrateCheckedCodexDetail(domain, Session.freshLoaded()));
    const body = dom.root.find(`.x-risu-itemx2-root-${domain}-detail-body-0`)[0];
    assert.match(body.textOf(), /beforeDesc/);
    await Panel.ensureRootInventory(await make('afterDesc'));
    assert.match(body.textOf(), /afterDesc/);
    assert.doesNotMatch(body.textOf(), /beforeDesc/);
  });
}
for (const wallet of [true, false])
  test('open item detail follows commits even without a hydration cache, wallet=' + wallet, async (t) => {
    const { state, dom } = await setup(t);
    const make = async (text, n) => {
      const loaded = await load(state, [item(text, n, wallet)]);
      loaded.currencyDisplay = wallet ? 'wallet' : 'grid';
      return loaded;
    };
    const first = await make('oldItem', 1);
    await Settings.changeDisplaySettings(first.character, { currencyDisplay: wallet ? 'wallet' : 'grid' });
    await Panel.openRootInventoryNow({ loaded: first });
    if (wallet) {
      assert.ok(dom.root.find('#itemx2-detail-w-0').length);
    }
    dom.root.find('.x-risu-itemx2-root-detail-choice')[0].attrs.checked = 'checked';
    assert.ok(await Panel.hydrateCheckedItemDetail(first));
    assert.match(dom.body().textOf(), /oldItem/);
    Panel.forgetDetailBodies();
    await Panel.ensureRootInventory(await make('newItem', wallet ? 1 : 2));
    assert.match(dom.body().textOf(), /newItem/);
  });
for (const [key, hook] of [
  ['cleanupArmed', 'cleanup'],
  ['storageCleanupArmed', 'storage-cleanup']
])
  test('close cancels ' + key + ' in state and DOM', async (t) => {
    const { dom } = await setup(t);
    const loaded = await Ledger.rebuildCurrent();
    await Panel.openRootInventoryNow({ loaded, tab: 'settings' });
    uiState[key] = 1;
    await SettingsUi.patchSettingsCard('itemx2-setting-' + hook);
    assert.equal(dom.root.find('.x-risu-itemx2-confirm-row').length, 1);
    await Panel.setRootOpen(false);
    await Panel.openRootInventoryNow({ loaded, tab: 'settings' });
    assert.equal(uiState[key], false);
    assert.equal(dom.root.find('.x-risu-itemx2-confirm-row').length, 0);
  });
test('iframe menu tracks power and search state', async (t) => {
  const { state } = await setup(t);
  const loaded = await load(state, [item('apple')]);
  const frame = createIframeDocument();
  globalThis.document = frame.document;
  uiState.panelOpen = true;
  frame.document.body.innerHTML = '<div id="itemx2-root"></div>';
  loaded.enabled = true;
  await Panel.drawInventory(loaded, 'inventory');
  loaded.enabled = false;
  uiState.query = 'apple';
  await Panel.drawInventory(loaded, 'inventory');
  assert.equal(frame.root.find('.itemx2-sw-power')[0].attrs['aria-checked'], 'false');
  assert.ok(frame.root.find('.itemx2-search-open')[0].classes.includes('itemx2-search-active'));
});
test('restored pending item updates the count and is seen on an open drawer', async (t) => {
  const { dom, state } = await setup(t);
  state.chat.message = [{ role: 'char', chatId: 'm', data: '<!--ix:p1234-->' }];
  const first = await Ledger.rebuildCurrent();
  await Panel.openRootInventoryNow({ loaded: first });
  Session.addPending('p1234', { domain: 'item', chatKey: 'bot:chat', event: item('pending') });
  const second = await Ledger.rebuildCurrent();
  assert.equal(first.replayFingerprint, second.replayFingerprint);
  await Panel.syncBadgeDelta();
  await Panel.ensureRootInventory(second);
  assert.equal(dom.root.find('.x-risu-itemx2-root-tile-label').length, 1);
  assert.equal(dom.root.find('.x-risu-itemx2-badge-foot b')[0].textOf(), '1');
  await Panel.setRootOpen(false);
  assert.equal(dom.root.find('.x-risu-itemx2-badge-gain').length, 0);
});
test('a same-index replacement is verified even without observer events', async (t) => {
  const { state } = await setup(t);
  const first = await load(state, [item('first')]);
  await Panel.openRootInventoryNow({ loaded: first });
  state.chat = { id: 'next', message: [], scriptstate: {} };
  await Panel.ensureRootInventory(first);
  await new Promise((resolve) => setTimeout(resolve, 220));
  assert.equal(Session.activeContextKey(), 'bot:next');
  assert.equal(Session.freshLoaded()?.key, 'bot:next');
});
test('invalidation during host read retries without another notification', async (t) => {
  const { state, dom } = await setup(t);
  await Panel.openRootInventoryNow({ loaded: await load(state, []) });
  state.chat = seedChat([{ events: [item('changed')] }], { extra: { id: 'chat' } });
  state.onRead = () => {
    state.onRead = null;
    Session.invalidateLoaded();
  };
  await Panel.ensureRootInventory();
  assert.ok(workQueue.hasTimer('remountTimerTrailing'));
  await new Promise((resolve) => setTimeout(resolve, 220));
  assert.equal(dom.root.find('.x-risu-itemx2-root-tile-label').length, 1);
});
test('replay cache reset drops object and bridge tiers', () => {
  const message = { chatId: 'm', data: '<!--ix:p1234-->' };
  const a = Anchors.messageKeys(message);
  Ledger.clearReplayCaches();
  assert.notEqual(Anchors.messageKeys({ ...message }), a);
  assert.notEqual(Anchors.messageKeys(message), a);
});
test('iframe bestiary loads the newly committed portrait without an attached host drawer', async (t) => {
  const { state, api } = await setup(t);
  state.character.additionalAssets = [['Mayuri', 'assets/Mayuri.png', 'png']];
  api.readImage = async () => [137, 80, 78, 71, 13, 10, 26, 10];
  const frame = createIframeDocument();
  globalThis.document = frame.document;
  uiState.panelOpen = true;
  frame.document.body.innerHTML = '<div id="itemx2-root"></div>';
  const first = await load(state, []);
  await Panel.drawInventory(first, 'bestiary');
  const next = await load(
    state,
    eventsFrom(
      '<monsterExam><id>mayuri</id><name>Mayuri</name><portrait>Mayuri</portrait><relation>hostile</relation><status>active</status></monsterExam>'
    )
  );
  next.encountersEnabled = true;
  await Panel.ensureRootInventory(next);
  assert.match(next.portraitThumbs.mayuri, /^data:image\/png/);
  assert.ok(frame.root.find('.itemx2-root-bestiary img').length);
});
test('reopening after data reset retains the grid and marks the new gain as seen', async (t) => {
  const { state, dom } = await setup(t);
  const loaded = await load(state, [item('before', 1)]);
  await Panel.openRootInventoryNow({ loaded });
  const grid = dom.root.find('.x-risu-itemx-grid')[0];
  assert.ok(grid);
  await Panel.setRootOpen(false);
  const next = await load(state, [item('after', 3)]);
  workQueue.remember('render', '');
  await Panel.syncBadgeDelta();
  await Panel.openRootInventoryNow({ loaded: next });
  assert.equal(dom.root.find('.x-risu-itemx-grid')[0], grid);
  assert.match(grid.textOf(), /×3/);
  assert.equal(dom.root.find('.x-risu-itemx2-badge-gain').length, 0);
});
test('dropping a pending record updates the existing chat without an explicit rebuild', async (t) => {
  const { state, dom } = await setup(t);
  state.chat.message = [{ role: 'char', chatId: 'm', data: '<!--ix:p4321-->' }];
  Session.addPending('p4321', { domain: 'item', chatKey: 'bot:chat', event: item('pending') });
  await Panel.openRootInventoryNow({ loaded: await Ledger.rebuildCurrent() });
  assert.equal(dom.root.find('.x-risu-itemx2-root-tile-label').length, 1);
  Session.dropPending(['p4321']);
  await Panel.ensureRootInventory();
  assert.equal(dom.root.find('.x-risu-itemx2-root-tile-label').length, 0);
  assert.equal(dom.root.find('.x-risu-itemx2-badge-foot b')[0].textOf(), '0');
});
