import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { rt, Style } from './helpers/modules.mjs';

const LOADED = {
  key: 'c0:ch0',
  enabled: true,
  mainOutput: true,
  auxOutput: 'off',
  rarityMode: 'itemx',
  itemsEnabled: true,
  skillsEnabled: true,
  encountersEnabled: false,
  lorebookEncounterEnabled: false,
  moduleAssetsEnabled: true,
  effectsLevel: 'full',
  debugEnabled: false,
  fontScale: 'small',
  skin: 'dark',
  character: { name: '테스트' },
  chat: { message: [], scriptstate: {} },
  snapshot: { registry: { order: [], items: {} }, history: {}, fingerprint: 'a' },
  codexSnapshot: {
    skills: { order: [], entries: {} },
    monsters: { order: [], entries: {} },
    history: { skill: {}, monster: {} },
    fingerprint: 'b'
  }
};

function renderSettings(rt) {
  const skin = rt.SETTINGS_SKINS.native;
  return rt.settingsPanelHtml(LOADED, skin, {
    connection: { ready: false, hook: ['훅', 'warn'], dom: ['화면', 'warn'], listener: ['커밋', 'warn'] },
    chips: '',
    domainControls: rt.settingsDomainControls(LOADED, skin),
    fontChoices: rt.settingsFontChoices(LOADED, skin),
    positionChoices: rt.settingsPositionChoices(skin),
    manager: '',
    debugPanel: '',
    ...rt.settingsStorageParts(LOADED)
  });
}

const cardTitles = (html) =>
  [...html.matchAll(/<section class="itemx2-root-setting-card"><span><strong>([^<]+)<\/strong>/g)].map((m) => m[1]);

test('the drawer routes every settings control by class, never by attribute', async () => {
  const drawer = renderSettings(rt);
  assert.deepEqual(drawer.match(/data-(?:action|seg)="/g) || [], []);
  assert.deepEqual(cardTitles(drawer).slice(0, 1), ['Risu 연결']);
  // The router looks these up by class, including its three aliases.
  for (const hook of ['main', 'lorebook', 'cleanup', 'rebuild', 'storage-cleanup', 'backup'])
    assert.ok(drawer.includes(`itemx2-setting-${hook}`), `drawer lost itemx2-setting-${hook}`);
  for (const level of ['full', 'lite', 'off'])
    assert.ok(drawer.includes(`itemx2-seg-fx-${level}`), `drawer lost itemx2-seg-fx-${level}`);
});

test('every control is a real button with an explicit type', async () => {
  const buttons = renderSettings(rt).match(/<button[^>]*>/g) || [];
  assert.ok(buttons.length > 15, 'too few controls');
  for (const button of buttons) assert.match(button, /type="button"/, button.slice(0, 80));
});

test('one drawer sheet styles both documents', async () => {
  const drawerCss = await readFile(new URL('../src/styles/drawer.css', import.meta.url), 'utf8');
  assert.ok(Style.fallbackDocumentHead().includes(drawerCss.trim()), 'the iframe must include the drawer sheet');
  const main = Style.mainStyleText();
  for (const name of [
    'itemx2-root-settings',
    'itemx2-seg-btn',
    'itemx2-detail-bar',
    'itemx2-swap-sheet',
    'itemx2-wear'
  ])
    assert.ok(main.includes(`.x-risu-${name}`), name);
});

test('the settings carry one irreversible-actions zone', async () => {
  assert.equal((renderSettings(rt).match(/itemx2-danger-zone/g) || []).length, 1);
});

test('the iframe shell layer never reaches the shipped chat scope', async () => {
  const shell = await readFile(new URL('../src/styles/shell.css', import.meta.url), 'utf8');
  assert.ok(shell.includes('.stage '), 'shell.css must own the iframe stage layout');
  assert.equal(Style.mainStyleText().includes('lab-title'), false, 'preview chrome leaked into the shipped surface');
  assert.equal(/\.stage\b|\.demo-note\b|\.lab\b/.test(Style.mainStyleText()), false);
});

// Search costs panel height, and the panel is short. Clicking 🔍 opens the
// search prompt directly; the active-query chip bar appears only while a query is active.
test('search is a header button and shows a chip bar only while a query is active', async () => {
  const prev = rt.uiState.query;
  try {
    rt.uiState.query = '';
    const empty = rt.rootInventoryHtml(LOADED, true, 'inventory');
    assert.match(empty, /<button class="itemx-ph-btn itemx2-search-open"/);
    assert.equal(/itemx2-search-controls/.test(empty), false, 'no empty bar when query is empty');
    rt.uiState.query = '불꽃';
    const active = rt.rootInventoryHtml(LOADED, true, 'inventory');
    assert.match(active, /itemx2-search-open itemx2-search-active/);
    assert.match(active, /itemx2-search-controls/);
    assert.match(active, /검색: 불꽃</);
  } finally {
    rt.uiState.query = prev;
  }
});

test('the power control is not duplicated in settings', async () => {
  const skin = rt.SETTINGS_SKINS.native;
  const body = rt.settingsPanelHtml(LOADED, skin, {
    connection: { ready: false },
    chips: '',
    permissionLabel: '',
    styleLabel: '',
    domainControls: '',
    fontChoices: '',
    positionChoices: '',
    manager: '',
    debugPanel: '',
    ...rt.settingsStorageParts(LOADED)
  });
  assert.equal(/itemx2-setting-toggle/.test(body), false, 'two elements would leave one dead');
});

test('the settings tab has no search affordance', async () => {
  const html = rt.rootInventoryHtml(LOADED, true, 'settings');
  assert.equal(/itemx2-search-controls/.test(html), false);
});

test('the active search chip bar styles exist in both main and fallback sheets', async () => {
  const main = Style.mainStyleText();
  assert.match(main, /\.x-risu-itemx2-search-controls\{\s*display:\s*flex/);
  assert.match(rt.style, /\.itemx2-search-controls\s*\{\s*display:\s*flex/);
});

// The header actions row was sized for exactly two buttons. Adding a third
// pushed the close button outside the panel's rounded frame, and the search
// control - a label, not a button - missed the border-box rule its neighbours
// had, so it measured wider than them.
test('the header actions row is sized by its contents, not a button count', async () => {
  const css = await readFile(new URL('../src/styles/drawer.css', import.meta.url), 'utf8');
  const box = css.slice(
    css.indexOf('.itemx2-panel-actions {'),
    css.indexOf('}', css.indexOf('.itemx2-panel-actions {'))
  );
  assert.match(box, /flex:\s*0 0 auto/);
  assert.equal(/width:\s*\d+px/.test(box), false, 'a fixed width cannot survive another header button');
});

test('every header control gets the same box', async () => {
  const css = await readFile(new URL('../src/styles/drawer.css', import.meta.url), 'utf8');
  const start = css.indexOf('.itemx2-panel-actions > button');
  const rule = css.slice(start, css.indexOf('}', start));
  assert.match(css.slice(start, start + 120), /\.itemx2-panel-actions > label/);
  assert.match(rule, /box-sizing:\s*border-box/);
  assert.match(rule, /flex:\s*0 0 44px/);
  assert.match(rule, /height:\s*44px/);
});

test('the header renders exactly the three controls, all with one class', async () => {
  const html = rt.rootInventoryHtml(LOADED, true, 'inventory');
  const actions = html.slice(html.indexOf('itemx2-panel-actions'), html.indexOf('</header>'));
  const controls = actions.match(/<(button|label)[^>]*class="itemx-ph-btn/g) || [];
  assert.equal(controls.length, 4, 'power, search, history and close');
  // Power decides whether the plugin runs at all and is toggled per bot, so it
  // sits in the header rather than behind a scroll in settings.
  assert.match(actions, /itemx2-sw-power itemx2-setting-toggle/);
  assert.equal(
    actions.indexOf('itemx2-sw-power') < actions.indexOf('itemx2-root-close'),
    true,
    'power must not sit beside close, where a mistap stops recording'
  );
  // The drawer and the iframe fallback share one router, which goes by class.
  assert.doesNotMatch(actions, /data-action=/);
});

// One narrow-screen block owns the panel box: a second one with the same weight would
// silently win over it.
test('a narrow screen gives the whole screen to one panel, declared once', async () => {
  const css = await readFile(new URL('../src/styles/drawer.css', import.meta.url), 'utf8');
  const blocks = css
    .split(/@media/)
    .filter((part) => /^\s*\(max-width/.test(part) && part.includes('.itemx2-root-panel {'));
  assert.equal(blocks.length, 1, 'two narrow-screen panel rules will shadow each other');
  const box = blocks[0].match(/\.itemx2-root-panel \{([^}]*)\}/)[1];
  for (const side of ['top: 0', 'right: 0', 'bottom: 0', 'left: 0', 'height: auto'])
    assert.ok(box.includes(side), side);
  assert.equal(/dvh/.test(css), false, 'dvh resizes the panel every time the URL bar animates');
  assert.match(box, /env\(safe-area-inset-bottom/);
});
