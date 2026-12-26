import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeHost, settle } from './helpers/fake-host.mjs';
import { click as fireClick } from './helpers/fake-dom.mjs';
import { seedChat, itemExam } from './helpers/ledger.mjs';
import { Ledger, Panel, Session, Settings, Style, rt, uiState, setHost } from './helpers/modules.mjs';
import { gearKind, powerValue, swapCandidates } from '../src/engine/gear.js';
import { workQueue } from '../src/kernel.js';
import { configureHooks } from '../src/hooks.js';

configureHooks({});
const gear = (id, name, type, extra = {}) =>
  itemExam({ id, name, type, possession: 'owned', location: 'inventory', ...extra });
const KIT = [
  gear('blade', '낡은 검', '장검', { location: 'equipped', slot: 'main', power: '1,200' }),
  gear('spear', '빙뢰창', '장창', { power: '2,140' }),
  gear('knife', '단검', '단검', { power: '300' }),
  gear('mail', '사슬 갑옷', '갑옷'),
  gear('herb', '약초', '재료', { count: 4 })
];

async function open(t, events = KIT) {
  const fake = createFakeHost({ document: true });
  await Panel.removeRootDrawer();
  await Style.removeMainStyle();
  setHost(fake.api);
  await Style.installMainStyle();
  Session.resetSession('bot:chat');
  Object.assign(uiState, {
    query: '',
    panelOpen: false,
    itemFilter: 'all',
    itemSort: 'default',
    rootItemPage: 0,
    openEntity: null,
    detailMode: '',
    activeRootTab: 'inventory'
  });
  fake.state.chat = seedChat([{ events }], { extra: { id: 'chat' } });
  await Panel.openRootInventoryNow({ loaded: await Ledger.rebuildCurrent() });
  t.after(() => {
    for (const timer of ['remountTimerTrailing', 'remountTimer', 'feedbackTimer']) workQueue.clearTimer(timer);
    uiState.openEntity = null;
    uiState.detailMode = '';
  });
  const { dom } = fake;
  const find = (name) => dom.root.find(`.x-risu-${name}`);
  // Only the named controls have a box; everything else measures zero.
  const place = (boxes) => {
    dom.doc.layout = (node) => {
      const hit = Object.entries(boxes).find(([name]) => node.classes.includes(`x-risu-${name}`));
      if (!hit) return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
      const [left, top, width, height] = hit[1];
      return { left, top, width, height, right: left + width, bottom: top + height };
    };
  };
  const click = async (clientX, clientY) => {
    await fireClick(dom, { x: clientX, y: clientY });
    await settle(5);
  };
  const choose = (id) => {
    const at = rt.inventoryLayout(Session.freshLoaded()).page.findIndex((item) => item.id === id);
    for (const radio of find('itemx2-root-detail-choice')) delete radio.attrs.checked;
    if (at >= 0) find('itemx2-root-detail-choice')[at].attrs.checked = 'checked';
  };
  const items = () => Session.freshLoaded().snapshot.registry.items;
  return { ...fake, find, place, click, choose, items };
}

// ── layout ─────────────────────────────────────────────────────────────
test('the inventory arrangement defaults to the grid and is saved like the other screen settings', async () => {
  const fake = createFakeHost();
  setHost(fake.api);
  const bot = { chaId: 'view-a', name: 'A' },
    other = { chaId: 'view-b', name: 'B' };
  assert.equal((await Settings.settingsFor(bot)).inventoryView, 'grid');
  await Settings.changeDisplaySettings(bot, { inventoryView: 'list' });
  assert.equal((await Settings.settingsFor(other)).inventoryView, 'list', 'shared by every bot');
  assert.match([...fake.state.storage.values()].join(''), /"inventoryView":"list"/, 'written to the plugin storage');
  await Settings.setDisplayOverride(other, true);
  await Settings.changeDisplaySettings(other, { inventoryView: 'grid' });
  assert.equal((await Settings.settingsFor(bot)).inventoryView, 'list', 'a bot with its own settings stays apart');
  await Settings.changeDisplaySettings(bot, { inventoryView: 'spiral' });
  assert.equal((await Settings.settingsFor(bot)).inventoryView, 'grid', 'junk falls back to the default');
});

test('worn items lead in a block of their own in both arrangements and under every sort', async (t) => {
  await open(t);
  const loaded = Session.freshLoaded();
  for (const view of ['grid', 'list'])
    for (const sort of ['default', 'recent', 'rarity', 'name']) {
      uiState.itemSort = sort;
      const html = rt.rootInventoryHtml({ ...loaded, inventoryView: view }, true, 'inventory');
      assert.ok(html.includes(`itemx-body itemx2-view-${view}`));
      const wear = html.indexOf('<section class="itemx2-wear">'),
        bag = html.indexOf('<section class="itemx2-bag">');
      assert.ok(wear > 0 && bag > wear, `${view}/${sort}`);
      assert.ok(html.slice(wear, bag).includes('낡은 검'));
      assert.equal(html.slice(wear, bag).includes('빙뢰창'), false);
    }
});

test('the toolbar button switches and saves the arrangement', async (t) => {
  const { place, click, find } = await open(t);
  place({ 'itemx2-view-toggle': [300, 60, 44, 44] });
  await click(310, 70);
  assert.equal((await Settings.settingsFor(Session.freshLoaded().character)).inventoryView, 'list');
  assert.equal(find('itemx2-view-list').length, 1);
  await click(312, 71);
  assert.equal(find('itemx2-view-grid').length, 1);
});

// ── gear ───────────────────────────────────────────────────────────────
test('types in four languages fall into weapon, armour, accessory or nothing', () => {
  const kind = (itemType, name = '') => gearKind({ itemType, name });
  for (const type of ['장검', '마법 지팡이', 'Longsword', '刀', '权杖 剑']) assert.equal(kind(type), 'weapon', type);
  for (const type of ['방어구', '가죽 장갑', 'Shield', '鎧', '头盔']) assert.equal(kind(type), 'armour', type);
  for (const type of ['장신구', '반지', 'Amulet', '指輪', '项链']) assert.equal(kind(type), 'accessory', type);
  for (const type of ['소모품', '재료', '창고 열쇠', 'Potion', '화폐']) assert.equal(kind(type, '검'), '', type);
  assert.equal(kind('기타', '은빛 반지'), 'accessory', 'the name answers when the type does not');
  assert.equal(powerValue({ power: '7600-9400' }), 8500);
  assert.equal(powerValue({ power: '강함' }), null);
});

test('candidates are the same kind on the other side, the same type first, then the stronger', () => {
  const one = (id, itemType, location, power) => ({ id, itemType, location, power, name: id, possession: 'owned' });
  const items = [
    one('a', '장검', 'equipped', '10'),
    one('b', '단검', 'inventory', '90'),
    one('c', '장검', 'inventory', '20'),
    one('d', '장검', 'inventory', '30'),
    one('e', '갑옷', 'inventory', '99'),
    { ...one('f', '장검', 'inventory', '99'), possession: 'removed' }
  ];
  const ids = (item) => swapCandidates(items, item).map((candidate) => candidate.id);
  assert.deepEqual(ids(items[0]), ['d', 'c', 'b']);
  assert.deepEqual(ids(items[1]), ['a']);
  assert.deepEqual(ids(items[4]), []);
});

test('the detail bar offers a swap only when there is something to swap with', async (t) => {
  await open(t);
  const loaded = Session.freshLoaded(),
    { items } = loaded.snapshot.registry;
  assert.match(rt.detailBarHtml(loaded, 'item', items.spear), /itemx2-item-swap[^>]*>교체</);
  assert.doesNotMatch(rt.detailBarHtml(loaded, 'item', items.mail), /itemx2-item-swap/, 'no worn armour');
  assert.match(rt.detailBarHtml(loaded, 'item', items.mail), /itemx2-item-equip/);
  assert.doesNotMatch(rt.detailBarHtml(loaded, 'item', items.herb), /itemx2-item-(?:swap|equip)/);
  uiState.detailMode = 'swap';
  assert.match(rt.detailBarHtml(loaded, 'item', items.spear), /낡은 검[\s\S]*위력 \+940/);
  assert.match(rt.detailBarHtml(loaded, 'item', items.blade), /빙뢰창[\s\S]*위력 \+940[\s\S]*단검[\s\S]*위력 −900/);
});

const BAR = { 'itemx2-root-detail': [400, 50, 400, 600], 'itemx2-detail-bar': [400, 600, 400, 50] };
const SHEET = { 'itemx2-root-detail': [400, 50, 400, 600], 'itemx2-swap-sheet': [400, 300, 400, 350] };

for (const [from, first, name] of [
  ['spear', 'blade', 'a stored item takes the place of the worn one'],
  ['blade', 'spear', 'a worn item gives its place to a stored one']
])
  test(`${name}, slot included`, async (t) => {
    const { place, click, choose, items, find } = await open(t);
    place({});
    choose(from);
    await click(10, 10);
    assert.deepEqual(uiState.openEntity, { domain: 'item', id: from });
    place({ ...BAR, 'itemx2-item-swap': [400, 600, 90, 44] });
    await click(420, 620);
    assert.equal(uiState.detailMode, 'swap');
    assert.ok(find('itemx2-swap-0').length, `the list offers ${first}`);
    place({ ...SHEET, 'itemx2-swap-list': [400, 380, 400, 260], 'itemx2-swap-0': [400, 380, 400, 58] });
    await click(500, 400);
    assert.equal(items().spear.location, 'equipped');
    assert.equal(items().spear.slot, 'main', 'the slot moves with the place');
    assert.equal(items().blade.location, 'inventory');
    assert.equal(items().blade.slot, null);
    assert.deepEqual(uiState.openEntity, { domain: 'item', id: 'spear' }, 'the detail follows the item now worn');
    assert.equal(uiState.detailMode, '');
    const checked = find('itemx2-root-detail-choice').filter((radio) => 'checked' in radio.attrs);
    assert.equal(checked.length, 1);
    assert.match(find('itemx2-root-detail-body-0')[0].textOf(), /빙뢰창/);
  });

test('a swap row scrolled out of the list does not answer', async (t) => {
  const { place, click, choose, items } = await open(t);
  place({});
  choose('spear');
  await click(10, 10);
  uiState.detailMode = 'swap';
  place({ ...SHEET, 'itemx2-swap-list': [400, 380, 400, 100], 'itemx2-swap-0': [400, 310, 400, 58] });
  await click(500, 320);
  assert.equal(items().spear.location, 'inventory');
});

// ── the open detail and the click router ───────────────────────────────
test('the tap that opens or closes a detail never reaches a control the change uncovered', async (t) => {
  const { place, click, choose } = await open(t);
  // Opening: the sort button and the tile share the point under the finger.
  place({ 'itemx2-sort-next': [0, 0, 100, 100] });
  choose('spear');
  await click(20, 20);
  assert.equal(uiState.itemSort, 'default');
  assert.equal(uiState.openEntity.id, 'spear');
  // The label's second click of the same tap.
  await click(20, 20);
  assert.equal(uiState.itemSort, 'default');
  // Going back: a tab lies under the back label once the detail is gone.
  place({ 'itemx2-root-tab-skills': [0, 50, 100, 48] });
  choose('');
  await click(30, 60);
  assert.equal(uiState.openEntity, null);
  assert.equal(uiState.activeRootTab, 'inventory');
});

test('a click inside the open detail does not fall through to the list under it', async (t) => {
  const { place, click, choose } = await open(t);
  place({});
  choose('spear');
  await click(10, 10);
  place({ ...BAR, 'itemx2-sort-next': [400, 100, 100, 44], 'itemx2-view-toggle': [500, 100, 44, 44] });
  await click(420, 120);
  await click(520, 120);
  assert.equal(uiState.itemSort, 'default');
  assert.equal(uiState.openEntity.id, 'spear');
});

test('the open entry survives a change that moves it, and closes when it leaves the list', async (t) => {
  const { place, click, choose, state, find } = await open(t);
  place({});
  choose('mail');
  await click(10, 10);
  place({ ...BAR, 'itemx2-item-equip': [400, 600, 90, 44] });
  await click(420, 620);
  assert.equal(uiState.openEntity.id, 'mail');
  assert.match(find('itemx2-root-detail-body-1')[0].textOf(), /사슬 갑옷/, 'now second of the worn block');
  assert.match(find('itemx2-root-detail-body-1')[0].textOf(), /장착 해제/);
  state.chat = seedChat([{ events: KIT.filter((event) => event !== KIT[3]) }], { extra: { id: 'chat' } });
  Session.invalidateLoaded();
  await Panel.openRootInventoryNow({ loaded: await Ledger.rebuildCurrent() });
  assert.equal(uiState.openEntity, null);
});

test('more and close change the bar only, keeping the card and its scroll', async (t) => {
  const { place, click, choose, find } = await open(t);
  place({});
  choose('herb');
  await click(10, 10);
  const stack = find('itemx2-detail-stack')[0];
  place({ ...BAR, 'itemx2-detail-more': [600, 600, 90, 44] });
  await click(620, 620);
  assert.ok(find('itemx2-item-reroll').length);
  place({ ...BAR, 'itemx2-detail-less': [600, 600, 90, 44] });
  await click(621, 621);
  assert.equal(find('itemx2-item-reroll').length, 0);
  assert.equal(find('itemx2-detail-stack')[0], stack, 'the card was not written again');
});
