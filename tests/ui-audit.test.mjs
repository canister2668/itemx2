import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { rt, uiState, setHost, Session, Settings, Style, Core, Codex, Renderer } from './helpers/modules.mjs';
import { on } from '../src/events.js';
import { createFakeHost } from './helpers/fake-host.mjs';
import { findAppraisalLines } from '../src/ui/appraisal-line.js';
import { renderSkillCard, renderEncounterCard, threatDisplay } from '../src/render/codex-cards.js';

function makeLoaded(overrides = {}) {
  const reg = Core.newRegistry();
  const codex = Codex.snapshot();
  return {
    key: 'c0:ch0',
    enabled: true,
    mainOutput: true,
    auxOutput: 'off',
    rarityMode: 'world',
    itemsEnabled: true,
    skillsEnabled: true,
    encountersEnabled: true,
    lorebookEncounterEnabled: false,
    moduleAssetsEnabled: true,
    effectsLevel: 'full',
    cardFx: 'prism',
    cardOpenLatest: true,
    currencyDisplay: 'grid',
    debugEnabled: false,
    fontScale: 'small',
    skin: 'dark',
    displayOverride: false,
    character: { name: 'AuditBot', chaId: 'bot-audit' },
    chat: { message: [], scriptstate: {} },
    snapshot: { registry: reg, history: {}, fingerprint: 's1' },
    codexSnapshot: codex,
    ...overrides
  };
}

// ── A1 + B4: global display defaults, per-bot override, live sync, cache-hit bot switch ──
test('A1/B4: display settings apply globally by default and isolate only when per-bot override is enabled', async () => {
  const fake = createFakeHost({ document: true });
  setHost(fake.api);
  const botA = { chaId: 'audit-bot-a', name: 'A' };
  const botB = { chaId: 'audit-bot-b', name: 'B' };

  await Settings.changeDisplaySettings(botA, { skin: 'frost', fontScale: 'large' });
  const a1 = await Settings.settingsFor(botA);
  const b1 = await Settings.settingsFor(botB);
  assert.equal(a1.skin, 'frost');
  assert.equal(b1.skin, 'frost');
  assert.equal(b1.fontScale, 'large');
  assert.equal(Settings.hasDisplayOverride(botA), false);

  await Settings.setDisplayOverride(botA, true);
  await Settings.changeDisplaySettings(botA, { skin: 'hanji' });
  const a2 = await Settings.settingsFor(botA);
  const b2 = await Settings.settingsFor(botB);
  assert.equal(a2.skin, 'hanji');
  assert.equal(b2.skin, 'frost', 'bot B keeps global frost skin');
  assert.equal(Settings.hasDisplayOverride(botA), true);

  await Settings.setDisplayOverride(botA, false);
  const a3 = await Settings.settingsFor(botA);
  assert.equal(a3.skin, 'frost', 'disabling override restores global default');
  assert.equal(Settings.hasDisplayOverride(botA), false);
});

test('A1: switching between two cached bots emits a settings event while repeated reads of the same bot do not', async () => {
  const fake = createFakeHost({ document: true });
  setHost(fake.api);
  const botA = { chaId: 'audit-cache-a', name: 'A' };
  const botB = { chaId: 'audit-cache-b', name: 'B' };
  await Settings.settingsFor(botA);
  await Settings.settingsFor(botB);

  const events = [];
  const off = on('settings', (detail) => events.push(detail));
  try {
    await Settings.settingsFor(botB);
    assert.equal(events.length, 0, 'same active bot does not re-emit');
    await Settings.settingsFor(botA);
    assert.equal(events.length, 1, 'switching to another cached bot emits once');
    assert.equal(events[0].patch, null);
    await Settings.settingsFor(botA);
    assert.equal(events.length, 1, 'second read on same bot stays silent');
  } finally {
    off();
  }
});

test('A1: effects-off CSS stops Prism animations and body classes stay free of "itemx"', () => {
  const main = Style.mainStyleText();
  const rule = main.split('}').find((one) => /ixb-effects-off/.test(one) && /ixp-swarm/.test(one));
  assert.ok(rule, 'the effects-off rule is gone');
  for (const layer of ['swarm', 'sheen', 'sig', 'burst', 'cfx'])
    assert.ok(rule.includes(`.x-risu-ixp-${layer}`), layer);
  assert.match(rule, /display:\s*none\s*!important/);
  assert.equal(Style.BODY_CLASS.font('large').includes('itemx'), false);
  assert.match(main, new RegExp(Style.BODY_CLASS.font('large')));
});

// ── A2 + A4 + A5: modal theming, mobile drawer position selectors, real hit targets ──
test('A2/A5: modalThemeCss skins all three palettes and restores scrollable iframe height', () => {
  for (const skin of ['dark', 'frost', 'hanji']) {
    const css = Style.modalThemeCss(skin);
    assert.match(css, /overflow:auto!important/);
    assert.match(css, /--ixm-bg:/);
    assert.match(css, /--ixm-danger-fg:/);
  }
  assert.notEqual(Style.modalThemeCss('dark'), Style.modalThemeCss('frost'));
  assert.notEqual(Style.modalThemeCss('frost'), Style.modalThemeCss('hanji'));
});

test('A4: the drawer sheet targets the real position classes and has a phone layout', async () => {
  const css = await readFile(new URL('../src/styles/drawer.css', import.meta.url), 'utf8');
  assert.equal(css.includes('itemx2-root-pos-'), false, 'dead .itemx2-root-pos-* selector must not return');
  for (const position of ['lt', 'lm', 'lb', 'rt', 'rm', 'rb'])
    assert.ok(css.includes(`.itemx2-pos-${position}`), position);
  assert.match(css, /@media \(max-width: 820px\)/);
  assert.match(
    css,
    /@media \(max-width: 340px\) \{\s*\.itemx2-view-grid \.itemx-grid \{\s*grid-template-columns: repeat\(3,/
  );
});

// ── A7: localized changes, threatDisplay, hidden internal IDs, clean header/manager ──
test('A7: Renderer.changes translates skill and encounter enum values into Korean', () => {
  const skillChanges = Renderer.changes({ status: 'learned' }, { status: 'sealed' }, 'skill');
  assert.equal(skillChanges[0].before, '습득');
  assert.equal(skillChanges[0].after, '봉인됨');

  const encChanges = Renderer.changes(
    { status: 'active', relation: 'hostile' },
    { status: 'defeated', relation: 'allied' },
    'monster'
  );
  assert.deepEqual(
    encChanges.map((r) => [r.before, r.after]),
    [
      ['교전 중', '격파'],
      ['적대', '우호']
    ]
  );
});

test('A7: threatDisplay prevents duplicate "위협 위험" wording and full codex cards omit raw ID by default', () => {
  assert.equal(threatDisplay('위험'), '위험');
  assert.equal(threatDisplay('고위험'), '고위험');
  assert.equal(threatDisplay('높음'), '위협 높음');
  assert.equal(threatDisplay(''), '위협 미상');

  const skillHtml = renderSkillCard({ id: 'sk_01', name: '화염구', rank: '희귀', level: 3 }, { full: true });
  assert.equal(skillHtml.includes('ID · sk_01'), false);
  const encHtml = renderEncounterCard(
    { id: 'en_01', name: '오크', threat: '위험', relation: 'hostile' },
    { full: true }
  );
  assert.equal(encHtml.includes('ID · en_01'), false);
  assert.equal(encHtml.includes('위협 위험'), false);
  assert.ok(encHtml.includes('>위험<'));
});

test('A7: header hides idle "준비됨" text and manager rows localize possession/location', () => {
  const { item } = Core.normalizeItem({
    id: 'sword',
    name: '철검',
    rarity: 'rare',
    possession: 'owned',
    location: 'inventory'
  });
  const reg = Core.newRegistry();
  reg.order.push(item.id);
  reg.items[item.id] = item;
  const loaded = makeLoaded({ snapshot: { registry: reg, history: {}, fingerprint: 'x' } });

  const header = rt.headerStatusHtml(loaded);
  assert.equal(header.includes('UI 준비'), false);
  assert.equal(header.includes('준비됨'), false);

  const settingsHtml = rt.rootInventoryHtml(loaded, true, 'settings');
  assert.equal(settingsHtml.includes('owned / inventory'), false);
  assert.ok(settingsHtml.includes('보유 / 소지품'));
  // Connection status chips now belong inside the debug fold, not the Record section.
  const recordEnd = settingsHtml.indexOf('itemx2-set-sec-screen');
  const recordSection = settingsHtml.slice(0, recordEnd);
  assert.equal(recordSection.includes('itemx2-connection-hook'), false);
  assert.ok(settingsHtml.includes('itemx2-debug-body'));
  assert.ok(settingsHtml.includes('itemx2-connection-hook'));
});

// ── A8: appraisal line multi-item, 1-char names, nested brackets, compact under-card header ──
test('A8: findAppraisalLines handles consecutive items, 1-char names, nested brackets, and compact under-card headers', () => {
  const src = [
    '<!--A1-->',
    '<!--A2-->',
    '[창 (희귀) - 공격력 15 | 효과: [불꽃] 화상]',
    '[강철 방패 (일반) - 내구도 40/40]'
  ].join('\n');
  const a1Start = src.indexOf('<!--A1-->');
  const a2Start = src.indexOf('<!--A2-->');
  const rows = [
    { start: a1Start, end: a1Start + 9, key: 'k1', name: '창' },
    { start: a2Start, end: a2Start + 9, key: 'k2', name: '강철 방패' }
  ];
  const found = findAppraisalLines(src, rows, (r) => r.name);
  assert.equal(found.length, 2, 'both consecutive appraisal lines match');
  assert.ok(found[0].html.includes('[불꽃] 화상'));
  assert.ok(found[0].html.includes('ixs-h-compact'), 'under-card appraisal uses compact header');
  assert.ok(found[1].html.includes('40/40'));

  // 1-char name must not falsely match a longer word starting with that char.
  const falseSrc = '<!--A1-->\n[창고 열쇠 (일반) - 내구도 5/5]';
  const falseFound = findAppraisalLines(falseSrc, [{ start: 0, end: 9, key: 'k1' }], () => '창');
  assert.equal(falseFound.length, 0);

  // Two separate bracketed spans on one line must be rejected.
  const splitSrc = '<!--A1-->\n[창] 그리고 [방패]';
  const splitFound = findAppraisalLines(splitSrc, [{ start: 0, end: 9, key: 'k1' }], () => '창');
  assert.equal(splitFound.length, 0);
});

// ── B1 + B2 + B3 + B5 + B6: filters, sort, clickable wallet, search, paging >60, quick actions, static drawer card, host toast ──
test('B1/B2/B3/B5: inventory filters, sorting, expanded Korean search, clickable wallet, pagination >60, static detail card', () => {
  const reg = Core.newRegistry();
  const make = (i, extra = {}) => {
    const { item } = Core.normalizeItem({
      id: `item_${i}`,
      name: extra.name || `아이템 ${String(i).padStart(2, '0')}`,
      rarity: extra.rarity || 'normal',
      possession: 'owned',
      location: extra.location || 'inventory',
      count: extra.count ?? 1,
      ...extra
    });
    reg.order.push(item.id);
    reg.items[item.id] = item;
  };
  for (let i = 1; i <= 65; i++) make(i);
  make(66, {
    name: '성검',
    rarity: 'legendary',
    affinity: 'fire',
    location: 'equipped',
    effects: [{ name: '태양 베기', desc: '적에게 광휘 피해' }]
  });
  make(67, { name: '금화', currency: true, count: 1200 });

  const loaded = makeLoaded({
    currencyDisplay: 'wallet',
    snapshot: { registry: reg, history: {}, fingerprint: 'big' }
  });

  const prevFilter = uiState.itemFilter;
  const prevSort = uiState.itemSort;
  const prevQuery = uiState.query;
  try {
    uiState.query = '';
    uiState.itemFilter = 'all';
    uiState.itemSort = 'default';
    const allLayout = rt.inventoryLayout(loaded);
    assert.equal(allLayout.base.length, 66, 'no 60-item cap');
    assert.equal(allLayout.walletOnly.length, 1);

    uiState.itemFilter = 'equipped';
    assert.equal(rt.inventoryLayout(loaded).items.length, 1);
    uiState.itemFilter = 'stored';
    assert.equal(rt.inventoryLayout(loaded).items.length, 65);

    uiState.itemFilter = 'all';
    uiState.itemSort = 'rarity';
    assert.equal(rt.inventoryLayout(loaded).items[0].id, 'item_66', 'the worn item leads');
    assert.equal(rt.inventoryLayout(loaded).items[1].id, 'item_1', 'then the bag in its own order');
    uiState.itemSort = 'recent';
    assert.equal(rt.inventoryLayout(loaded).items[0].id, 'item_66', 'worn items stay in front');
    assert.equal(rt.inventoryLayout(loaded).items[1].id, 'item_65', 'newest of the bag next');

    // Expanded search matches Korean affinity and effect descriptions.
    uiState.itemSort = 'default';
    uiState.query = '화염';
    assert.deepEqual(
      rt.inventoryLayout(loaded).items.map((x) => x.id),
      ['item_66']
    );
    uiState.query = '태양 베기';
    assert.deepEqual(
      rt.inventoryLayout(loaded).items.map((x) => x.id),
      ['item_66']
    );

    // Clickable wallet in wallet-only mode & no fake toolbar.
    uiState.query = '';
    const invHtml = rt.rootInventoryHtml(loaded, true, 'inventory');
    assert.equal(invHtml.includes('itemx2-root-tools'), false, 'fake toolbar removed');
    assert.match(invHtml, /<label class="itemx2-wallet-coin" for="itemx2-detail-w-0"/);
    assert.match(invHtml, /itemx2-root-item-wallet-only/);

    // Non-collapsible drawer detail card + quick actions + folded qty/level/expand hints.
    assert.match(
      rt.itemDetailHtml(reg.items.item_66),
      /^<div class="itemx2-detail-stack"><article class="ixp [^"]*ixp-static[^"]*"/
    );
    const bar = rt.detailBarHtml(loaded, 'item', reg.items.item_1);
    for (const hook of ['itemx2-item-count', 'itemx2-entity-edit', 'itemx2-detail-more'])
      assert.ok(bar.includes(hook), hook);
    uiState.detailMode = 'more';
    const more = rt.detailBarHtml(loaded, 'item', reg.items.item_1);
    for (const hook of ['item-equip', 'item-money', 'item-reroll', 'entity-lock', 'entity-delete', 'detail-less'])
      assert.ok(more.includes(`itemx2-${hook}`), hook);
    uiState.detailMode = '';

    const stacked = Renderer.renderCard({ ...reg.items.item_1, count: 5 }, { fold: true });
    assert.ok(stacked.includes('<b class="ixp-qty">×5</b>'));
    const foldedSkill = renderSkillCard({ id: 'sk', name: '베기', level: 4 }, { open: false });
    assert.ok(foldedSkill.includes('<b class="ixp-qty">Lv.4</b>'));
    assert.ok(foldedSkill.includes('<span class="ixp-more">펼치기</span>'));
  } finally {
    uiState.itemFilter = prevFilter;
    uiState.itemSort = prevSort;
    uiState.query = prevQuery;
  }
});

test('B6: showRootFeedback displays a host-level toast even when the drawer is closed', async () => {
  const fake = createFakeHost({ document: true });
  setHost(fake.api);
  await Style.removeMainStyle();
  await Style.installMainStyle();
  Session.resetSession('toast');
  uiState.panelOpen = false;
  uiState.rootOpen = false;
  uiState.rootDrawer = null;

  const shown = await rt.showRootFeedback('저장 실패 테스트', 'error', 0);
  assert.equal(shown, true);
  const hostToast = await Style.mainDoc().querySelector('.x-risu-itemx2-host-feedback');
  assert.ok(hostToast);
  assert.equal(await hostToast.textContent(), '저장 실패 테스트');
});

test('CSS cleanup: classic pack is lazy-injected only when requested and encounter list has no infinite breathe animation', () => {
  const main = Style.mainStyleText();
  assert.equal(main.includes('itemx2-codex-breathe'), false, 'encounter breathe animation removed');
  assert.equal(
    main.includes('.x-risu-ixp-cfx .x-risu-body-dark'),
    false,
    'classic CSS excluded from default prism bundle'
  );
  assert.ok(Style.classicMainStyleText().includes('.x-risu-ixp-cfx .x-risu-body-dark'));
  assert.equal(Style.fallbackDocumentHead({ classic: false }).includes('.ixp-cfx .body-dark'), false);
  assert.ok(Style.fallbackDocumentHead({ classic: true }).includes('.ixp-cfx .body-dark'));
});
