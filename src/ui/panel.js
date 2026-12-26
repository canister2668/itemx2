/* The drawer: badge, inventory, codex and settings tabs, history pane and the
 * click router. */
import * as Core from '../engine/core.js';
import { gearKind, powerValue, swapCandidates } from '../engine/gear.js';
import * as EntityHistory from '../engine/history.js';
import * as Renderer from '../render/renderer.js';
import { endOutputWindow, outputActive, scrollActive } from '../activity.js';
import { auxActive, auxRunning, cancelAux, repairOneItem, runItemModel } from '../aux.js';
import { context } from '../chat-io.js';
import { ITEMX_ROOT_PAGE_SIZES } from '../config.js';
import { hookState, isUnloading, lastError, updateState } from '../connection.js';
import { installPipelineHooks } from '../hooks.js';
import { host } from '../host.js';
import { t } from '../i18n.js';
import { debugRecord, delay, dispatch, entry, fail, log, phaseReport, workQueue } from '../kernel.js';
import {
  anchorPayload,
  cachedOrRebuildCurrent,
  clearReplayCaches,
  commitManualEvents,
  presentationRecord,
  rebuildCurrent,
  replayFingerprint,
  saveHistoryPreference
} from '../ledger.js';
import { createLru } from '../lru.js';
import { loadCodexPortraits, resetPortraitContext } from '../portraits.js';
import {
  encounterEmoji,
  encounterEnded,
  encounterStatusLabel,
  relationLabel,
  renderEncounterCard,
  renderSkillCard,
  skillEmoji,
  skillStatusLabel,
  skillTypeLabel,
  threatDisplay
} from '../render/codex-cards.js';
import {
  activeContextKey,
  cachedLoaded,
  currentGeneration,
  currentLatestKeys,
  freshLoaded,
  invalidateLoaded,
  pendingRevision,
  setActiveContextKey,
  setLatestKeys
} from '../session.js';
import {
  CURRENCY_DISPLAY_MODES,
  FONT_SCALES,
  INVENTORY_VIEWS,
  badgePositionSetting,
  changeDisplaySettings,
  hasDisplayOverride,
  isEnabled,
  settingsFor
} from '../settings.js';
import { setStatus, status } from '../status.js';
import { auxWorkingLabel, connectionSummary } from './controls.js';
import {
  applyVisualSettings,
  clearEventBursts,
  clearMarkerHtmlCache,
  effectsMotion,
  effectsPack,
  flushEventBursts,
  forgetBodyEffectOwner,
  installBodyEffectGovernor,
  resetScrollEffects
} from './presentation.js';
import {
  SETTINGS_SKINS,
  openBackupPanel,
  rootSettingActions,
  SETTINGS_SECTIONS,
  settingsDebugLog,
  settingsDomainControls,
  settingsFontChoices,
  settingsPanelHtml,
  settingsPositionChoices,
  settingsStorageParts,
  syncPowerUi
} from './settings.js';
import {
  BODY_CLASS,
  SKIN_NAMES,
  ensureMainStyleAttached,
  fallbackDocumentHead,
  installMainStyle,
  mainDoc,
  prefixRisuClasses
} from './style.js';
import { isLocked, lockAllEvent, lockedNames, openEntityEditor } from './item-editor.js';
import { nativeElement, panelDocument } from './surface.js';
import { openTextPrompt } from './text-prompt.js';
import { uiState } from './view-state.js';
import { checkForUpdate } from '../update-check.js';

// Rendered item / codex detail bodies, keyed by content.
const detailHtmlCache = createLru(60);
const tileCache = createLru(64);
let hostObserver = null;
// The projection can advance before the drawer receives its commit notification.
let drawn = null;
let historyMarkup = null;
let frameDrawn = null;
let managerMarkup = null;
const historyCache = new WeakMap();
const managerCache = new WeakMap();
let hostSettingsCache = { at: 0, visible: false };

export const detailHtmlCacheSize = () => detailHtmlCache.size;

export function clearDetailHtmlCache() {
  detailHtmlCache.clear();
  tileCache.clear();
}

export async function disconnectHostObserver() {
  const observer = hostObserver;
  hostObserver = null;
  try {
    if (observer?.disconnect) await observer.disconnect();
  } catch {}
}

export function itemsOf(snapshot) {
  const reg = snapshot?.registry || Core.newRegistry();
  return reg.order.map((id) => reg.items[id]).filter(Boolean);
}

const CODEX_PAGE_SIZE = 16;
const MANAGER_PAGE_SIZE = 20;
const RARITY_ORDER = Object.keys(Renderer.rarityLabels);
// One button walks through these; `default` is the order things were obtained in.
const ITEM_SORTS = ['default', 'recent', 'rarity', 'name'];
const SORT_LABELS = {
  default: t('ui-panel.sort-default'),
  recent: t('ui-panel.sort-recent'),
  rarity: t('ui-panel.sort-rarity'),
  name: t('ui-panel.sort-name')
};
const inventoryView = (loaded) =>
  INVENTORY_VIEWS.includes(loaded?.inventoryView) ? loaded.inventoryView : INVENTORY_VIEWS[0];

function sortItems(list) {
  if (uiState.itemSort === 'recent') return [...list].reverse();
  if (uiState.itemSort === 'rarity')
    return [...list].sort((a, b) => RARITY_ORDER.indexOf(b.rarity) - RARITY_ORDER.indexOf(a.rarity));
  if (uiState.itemSort === 'name')
    return [...list].sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'ko'));
  return list;
}

// The one inventory layout for render, paging, details and counts. Worn items always come
// first and stay their own block, whatever the sort. Held money leaves search and filters:
// the wallet bar shows it (`wallet`, `both`) and/or it heads every page (`both`, `grid`).
export function inventoryLayout(loaded) {
  // An observed item is something the player saw (an NPC's weapon), not
  // something carried: it stays on its message card, out of the inventory.
  const listed = itemsOf(loaded?.snapshot).filter(
    (item) => !EntityHistory.terminal('item', item) && item.possession !== 'observed'
  );
  const held = (item) => item.possession === 'owned' && Core.isCurrency(item);
  const money = listed.filter(held);
  // The filter is applied before paging: hiding tiles of the drawn page in CSS left
  // an empty grid whenever the matches sat on another page.
  const base = listed.filter((item) => !held(item) && matches(item));
  const worn = base.filter((item) => item.location === 'equipped');
  const stored = base.filter((item) => item.location !== 'equipped');
  const items = [
    ...(uiState.itemFilter === 'stored' ? [] : sortItems(worn)),
    ...(uiState.itemFilter === 'equipped' ? [] : sortItems(stored))
  ];
  const mode = CURRENCY_DISPLAY_MODES.includes(loaded?.currencyDisplay) ? loaded.currencyDisplay : 'grid';
  const view = inventoryView(loaded),
    size = ITEMX_ROOT_PAGE_SIZES[view];
  const pageCount = Math.max(1, Math.ceil(items.length / size));
  uiState.rootItemPage = Math.max(0, Math.min(pageCount - 1, uiState.rootItemPage));
  const start = uiState.rootItemPage * size;
  const pinned = mode === 'wallet' ? [] : money;
  return {
    mode,
    view,
    size,
    money,
    base,
    items,
    worn: worn.length,
    stored: stored.length,
    pageCount,
    start,
    pinned: pinned.length,
    wallet: mode === 'grid' ? [] : money,
    walletOnly: mode === 'wallet' ? money : [],
    page: [...pinned, ...items.slice(start, start + size)]
  };
}

export function rootPageItems(loaded) {
  return inventoryLayout(loaded).page;
}

function itemDetailSlots(loaded) {
  const layout = inventoryLayout(loaded);
  const slot = (item, key) => ({
    item,
    key,
    inputId: `itemx2-detail-${key}`,
    bodyClass: `itemx2-root-detail-body-${key}`
  });
  return [
    ...layout.page.map((item, index) => slot(item, String(index))),
    ...layout.walletOnly.map((item, index) => slot(item, `w-${index}`))
  ];
}

function walletBarHtml(money, mode = 'wallet') {
  if (!money.length) return '';
  const targetFor = (index) => (mode === 'wallet' ? `itemx2-detail-w-${index}` : `itemx2-detail-${index}`);
  return `<div class="itemx2-wallet">${money
    .map(
      (item, index) =>
        `<label class="itemx2-wallet-coin" for="${targetFor(index)}" role="button"><i>${Core.esc(Core.resolveItemEmoji(item))}</i><b>${(Number(item.count) || 0).toLocaleString('en-US')}</b><small>${Core.esc(item.name)}</small></label>`
    )
    .join('')}</div>`;
}

const svg = (path) => `<svg viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`;
const ICONS = {
  search: svg('<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>'),
  history: svg('<path d="M4 5v4h4M4.5 9a8 8 0 1 1-.4 4M12 8v4.5l3 1.8"/>'),
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
  prev: svg('<path d="M15 5l-7 7 7 7"/>'),
  next: svg('<path d="M9 5l7 7-7 7"/>'),
  list: svg('<path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/>'),
  grid: svg(
    '<rect x="4" y="4" width="6.5" height="6.5" rx="1"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1"/>'
  )
};

function toolbarHtml(layout, filters, counts) {
  const other = layout.view === 'grid' ? 'list' : 'grid';
  const viewLabel = other === 'list' ? t('ui-panel.view-as-list') : t('ui-panel.view-as-grid');
  const sort = ITEM_SORTS.includes(uiState.itemSort) ? uiState.itemSort : 'default';
  return `<div class="itemx2-root-toolbar"><nav class="itemx-seg itemx2-root-filters">${filters.map(([key, label]) => `<label class="itemx-seg-i itemx2-filter-chip-${key}" for="itemx2-filter-${key}">${label} <span class="itemx-seg-n">${counts[key]}</span></label>`).join('')}</nav><span class="itemx2-toolbar-end"><button class="itemx2-sort-next" type="button" aria-label="${t('ui-panel.sort-change')}">${SORT_LABELS[sort]} ⇅</button><button class="itemx2-icon-button itemx2-view-toggle" type="button" aria-label="${viewLabel}" title="${viewLabel}">${ICONS[other]}</button></span></div>`;
}

function pagerHtml(prefix, page, pageCount) {
  if (pageCount < 2) return '';
  return `<span class="itemx2-root-pager"><button class="${prefix}-prev" type="button" aria-label="${t('ui-panel.page-prev')}" ${page === 0 ? 'disabled' : ''}>${ICONS.prev}</button><b>${page + 1} / ${pageCount}</b><button class="${prefix}-next" type="button" aria-label="${t('ui-panel.page-next')}" ${page >= pageCount - 1 ? 'disabled' : ''}>${ICONS.next}</button></span>`;
}

export function detailAnnotations(domain, entity) {
  const record = presentationRecord(domain, entity.id);
  const changes = Renderer.changesHtml(record.previous, entity, domain);
  const review = Renderer.reviewHtml(record.review, entity);
  const repair =
    domain === 'item' && Core.openMissing(entity, record.review?.missing).length
      ? `<button class="itemx2-repair-one">${t('ui-panel.repair-one')}</button>`
      : '';
  return `${changes}${review}${repair}`;
}

export function itemDetailHtml(item) {
  const motion = effectsMotion(),
    fx = effectsPack();
  const record = presentationRecord('item', item.id);
  const key = `${item.id}:${Core.fnv1a(JSON.stringify([item, record.previous, record.review]))}:${motion}:${fx}:static`;
  const cached = detailHtmlCache.get(key);
  if (cached !== undefined) return cached;
  const html = `<div class="itemx2-detail-stack">${Renderer.renderCard(item, { motion, fx, static: true })}${detailAnnotations('item', item)}</div>`;
  detailHtmlCache.set(key, html);
  return html;
}

const TAB_DOMAIN = { inventory: 'item', skills: 'skill', bestiary: 'monster' };
const queryPrefixed = async (selector) => (await panelDocument()?.querySelector(prefixRisuClasses(selector))) || null;

// The radios are the reader's native selection; the hidden index inside the open detail says
// which entry of the drawn page that is.
async function checkedItemSlot(loaded) {
  const marker = await queryPrefixed('.itemx2-root-detail-choice:checked ~ .itemx2-root-detail .itemx2-detail-index');
  if (!marker) return null;
  const key = String(await marker.textContent()).trim();
  return itemDetailSlots(loaded).find((slot) => slot.key === key) || null;
}

export async function hydrateCheckedItemDetail(loaded) {
  if (!panelDocument() || !loaded) return false;
  const slot = await checkedItemSlot(loaded);
  if (!slot) return false;
  const main = itemDetailHtml(slot.item);
  return fillDetail(slot.bodyClass, Core.fnv1a(main), () => main, detailBarHtml(loaded, 'item', slot.item));
}

export function clearOpenEntity() {
  uiState.openEntity = null;
  uiState.detailMode = '';
  deleteArmed = '';
}

// The open entry survives a redraw: its page is shown again, or it closes when the entry
// has left the list. Controls that leave the entry on purpose clear it first.
function followOpenEntity(loaded, tab) {
  const open = uiState.openEntity;
  if (!open) return;
  if (open.domain !== TAB_DOMAIN[tab]) return clearOpenEntity();
  if (open.domain === 'item') {
    const layout = inventoryLayout(loaded);
    if (layout.money.some((item) => item.id === open.id)) return;
    const at = layout.items.findIndex((item) => item.id === open.id);
    if (at < 0) return clearOpenEntity();
    uiState.rootItemPage = Math.floor(at / layout.size);
    return;
  }
  const at = codexEntries(loaded, open.domain).findIndex((entity) => entity.id === open.id);
  if (at < 0) return clearOpenEntity();
  uiState[open.domain === 'skill' ? 'rootSkillPage' : 'rootMonsterPage'] = Math.floor(at / CODEX_PAGE_SIZE);
}

// Markup about to be written, with the open entry's radio checked. The comparison copy
// keeps no selection, so opening an entry never counts as a change of the list.
function withOpenChecked(markup, loaded) {
  const open = uiState.openEntity;
  if (!open) return markup;
  const inputId =
    open.domain === 'item'
      ? itemDetailSlots(loaded).find((slot) => slot.item.id === open.id)?.inputId
      : `itemx2-${open.domain}-${codexEntries(loaded, open.domain).findIndex((entity) => entity.id === open.id)}`;
  return inputId ? markup.replace(`id="${inputId}"`, () => `id="${inputId}" checked`) : markup;
}

async function hydrateOpenDetail(loaded, tab) {
  const domain = TAB_DOMAIN[tab];
  if (!domain || !loaded) return false;
  return domain === 'item' ? hydrateCheckedItemDetail(loaded) : hydrateCheckedCodexDetail(domain, loaded);
}

const skillWorn = (skill) => String(skill.status || '').toLowerCase() === 'equipped';
export function codexEntries(loaded, domain) {
  // Skills in use and fights still on come first, each list under its own heading.
  const leads = domain === 'skill' ? skillWorn : (monster) => !encounterEnded(monster);
  const all = EntityHistory.currentEntities(loaded, domain).filter(matches);
  return [...all.filter(leads), ...all.filter((entity) => !leads(entity))];
}

export function codexPage(loaded, domain) {
  const all = codexEntries(loaded, domain);
  const pageKey = domain === 'skill' ? 'rootSkillPage' : 'rootMonsterPage';
  const pageCount = Math.max(1, Math.ceil(all.length / CODEX_PAGE_SIZE));
  uiState[pageKey] = Math.max(0, Math.min(pageCount - 1, uiState[pageKey]));
  const start = uiState[pageKey] * CODEX_PAGE_SIZE;
  return { all, pageCount, start, page: all.slice(start, start + CODEX_PAGE_SIZE) };
}

export function managerLayout(loaded) {
  const cached = managerCache.get(loaded);
  const all =
    cached && cached.snapshot === loaded.snapshot && cached.replay === loaded.replayFingerprint
      ? cached.all
      : itemsOf(loaded?.snapshot);
  if (loaded?.replayFingerprint && cached?.all !== all)
    managerCache.set(loaded, { snapshot: loaded.snapshot, replay: loaded.replayFingerprint, all });
  const pageCount = Math.max(1, Math.ceil(all.length / MANAGER_PAGE_SIZE));
  uiState.managerPage = Math.max(0, Math.min(pageCount - 1, uiState.managerPage));
  const start = uiState.managerPage * MANAGER_PAGE_SIZE;
  return { all, pageCount, start, page: all.slice(start, start + MANAGER_PAGE_SIZE) };
}

// Manual deletion for items, skills and encounters. Models sometimes record one thing under
// several ids; merging guesses wrong, so the reader removes the extra entries. The removal is
// a manual ledger row replayed after the markers that keep re-reading those entries.
// `${domain}:${id}` of the entry awaiting its yes / no answer.
export let deleteArmed = '';
// Literal keys: the catalog test checks every t() key statically.
const DELETE_QUESTION = {
  item: t('ui-panel.item-delete-confirm'),
  skill: t('ui-panel.skill-delete-confirm'),
  monster: t('ui-panel.monster-delete-confirm')
};
const barButton = (hook, label, extra = '') =>
  `<button class="itemx2-root-setting-button ${hook}${extra}" type="button">${label}</button>`;
const PRIMARY = ' itemx2-root-setting-button-primary';
export function deleteConfirmHtml(domain) {
  return `<span class="itemx2-confirm-row"><small>${DELETE_QUESTION[domain]}</small><span class="itemx2-manager-actions">${barButton('itemx2-entity-delete-yes', t('ui-settings.confirm-yes-cleanup'), ' itemx2-setting-danger')}${barButton('itemx2-entity-delete-no', t('ui-settings.confirm-no'))}</span></span>`;
}
// Lock persistence is supported by the engine for items and skills.
export const LOCKABLE_DOMAINS = new Set(['item', 'skill']);
const lockButton = (entity) =>
  barButton('itemx2-entity-lock', isLocked(entity) ? t('ui-editor.item-unlock') : t('ui-editor.item-lock'));
const lockedNote = (domain, entity) => {
  const locked = LOCKABLE_DOMAINS.has(domain) ? lockedNames(entity, domain) : '';
  return locked ? `<small class="itemx2-item-locked">${Core.esc(t('ui-editor.locked', locked))}</small>` : '';
};

// What this item can trade places with, over the whole inventory rather than the page.
const swapsFor = (loaded, item) => swapCandidates(itemsOf(loaded?.snapshot), item);
const signed = (value) => `${value > 0 ? '+' : value < 0 ? '−' : '±'}${Math.abs(value).toLocaleString('en-US')}`;
function swapSheetHtml(item, candidates) {
  const wearing = item.location === 'equipped';
  const rows = candidates.map((one, index) => {
    const [next, old] = wearing ? [one, item] : [item, one];
    const after = powerValue(next),
      before = powerValue(old);
    const diff =
      after == null || before == null
        ? ''
        : `<span class="itemx2-swap-diff">${t('ui-panel.swap-power', signed(after - before))}</span>`;
    const tile = Renderer.renderTile(one)
      .replace(/^<button\b/, '<span')
      .replace(' type="button"', '')
      .replace(/<\/button>$/, () => `${diff}</span>`);
    return `<button class="itemx2-swap-row itemx2-swap-${index}" type="button">${tile}</button>`;
  });
  return `<div class="itemx2-swap-sheet" role="group" aria-label="${t('ui-panel.swap')}"><div class="itemx2-swap-head"><b>${wearing ? t('ui-panel.swap-ask-worn') : t('ui-panel.swap-ask-stored')}</b><button class="itemx2-icon-button itemx2-swap-close" type="button" aria-label="${t('ui-panel.swap-close')}">${ICONS.close}</button></div><small>${wearing ? t('ui-panel.swap-note-worn') : t('ui-panel.swap-note-stored')}</small><div class="itemx2-swap-list">${rows.join('')}</div></div>`;
}

// The controls under an open detail: three at most, the rest behind "more", and a question
// or the swap list in their place while one is pending.
export function detailBarHtml(loaded, domain, entity) {
  const bar = (...parts) => `<div class="itemx2-detail-bar">${parts.join('')}</div>`;
  const edit = barButton('itemx2-entity-edit', t('ui-panel.bar-edit'));
  const remove = barButton('itemx2-entity-delete', t('ui-panel.bar-delete'));
  if (deleteArmed === `${domain}:${entity.id}`) return bar(deleteConfirmHtml(domain));
  if (domain !== 'item')
    return bar(lockedNote(domain, entity), edit, LOCKABLE_DOMAINS.has(domain) ? lockButton(entity) : '', remove);
  if (entity.possession === 'removed') return bar(edit, remove);
  const worn = entity.location === 'equipped',
    currency = Core.isCurrency(entity),
    gear = !currency && Boolean(gearKind(entity)),
    candidates = gear ? swapsFor(loaded, entity) : [];
  const equip = (extra = '') =>
    barButton('itemx2-item-equip', worn ? t('ui-panel.quick-unequip') : t('ui-panel.quick-equip'), extra);
  const count = barButton('itemx2-item-count', t('ui-panel.bar-count'));
  if (uiState.detailMode === 'swap' && candidates.length) return swapSheetHtml(entity, candidates);
  if (uiState.detailMode === 'more')
    return bar(
      lockedNote('item', entity),
      gear ? count : currency ? '' : equip(),
      barButton('itemx2-item-money', currency ? t('ui-panel.money-unmark') : t('ui-panel.money-mark')),
      barButton('itemx2-item-reroll', t('ui-panel.014')),
      lockButton(entity),
      remove,
      barButton('itemx2-detail-less', t('ui-panel.bar-less'))
    );
  const more = barButton('itemx2-detail-more', t('ui-panel.bar-more'));
  if (!gear) return bar(count, edit, more);
  return candidates.length
    ? bar(barButton('itemx2-item-swap', t('ui-panel.swap'), PRIMARY), equip(), edit, more)
    : bar(equip(PRIMARY), edit, more);
}
export async function selectedCodexEntity(domain, loaded) {
  const marker = await queryPrefixed(
    `.itemx2-${domain}-entry-choice:checked ~ .itemx2-${domain}-detail .itemx2-codex-detail-index`
  );
  if (!marker) return null;
  return codexEntries(loaded, domain)[Number(await marker.textContent())] || null;
}
const selectedEntity = async (domain, loaded) =>
  domain === 'item' ? (await checkedItemSlot(loaded))?.item || null : selectedCodexEntity(domain, loaded);
const manualItemPatch = (id, fields = {}, extra = {}) => ({
  kind: 'patch',
  patch: {
    id,
    action: null,
    op: null,
    fields,
    quantity: null,
    destination: '',
    reason: 'manual_edit',
    slot: null,
    inputs: null,
    outputs: null,
    equip: null,
    unequip: null,
    ...extra
  }
});
async function toggleItemCurrency(loaded, target, tab) {
  const marking = !Core.isCurrency(target);
  const events = [manualItemPatch(target.id, { currency: marking }, { op: 'merge', reason: 'manual_currency' })];
  if (marking && target.possession !== 'owned')
    events.push(manualItemPatch(target.id, { count: 0 }, { action: 'set', reason: 'manual_currency' }));
  try {
    await commitManualEvents(loaded, events, marking ? t('ui-panel.money-mark') : t('ui-panel.money-unmark'));
  } catch (error) {
    setStatus(t('ui-panel.010'));
    await notifyUser(`ITEMX: ${error.message || error}`, 'error');
  }
  await openRootInventory({ open: true, tab });
}
async function promptItemReroll(loaded, target, tab) {
  await openTextPrompt({
    title: `${t('ui-panel.014')} · ${target.name}`,
    note: t('ui-panel.040.3'),
    placeholder: t('ui-panel.040.4'),
    max: 1000,
    submitLabel: t('ui-panel.014'),
    tab,
    onSubmit: async (note) => {
      setStatus(note ? t('ui-panel.017') : t('aux.019'));
      try {
        const itemEvent = await runItemModel('reroll', loaded, target, note);
        await commitManualEvents(loaded, [itemEvent], note ? t('ui-panel.015') : t('ui-panel.014'));
      } catch (error) {
        setStatus(t('ui-panel.013'));
        await notifyUser(`ITEMX: ${error.message || error}`, 'error');
      }
      await openRootInventory({ open: true, tab });
    }
  });
}
export function deleteEvent(domain, id) {
  if (domain === 'skill') return { domain, kind: 'patch', patch: { id, action: null, op: 'remove', fields: {} } };
  // An ended encounter still lists in the bestiary, so encounters are purged outright.
  if (domain === 'monster')
    return { domain, kind: 'patch', manual: true, patch: { id, action: null, op: 'purge', fields: {} } };
  return manualItemPatch(id, {}, { op: 'remove', reason: 'manual_remove' });
}
// Every detail opened before stays in the DOM (hidden) with its own controls, so a control
// is measured inside the open detail only: the first match in the document may be a
// hidden one and never take the click.
const detailScope = (domain) =>
  domain === 'item'
    ? '.itemx2-root-detail-choice:checked ~ .itemx2-root-detail'
    : `.itemx2-${domain}-entry-choice:checked ~ .itemx2-${domain}-detail`;
async function hitInDetail(event, domain, className = '') {
  const element = await queryPrefixed(`${detailScope(domain)}${className ? ` .${className}` : ''}`);
  return element ? inside(await element.getBoundingClientRect(), event) : false;
}

// The control of the open detail under a click: only those its bar shows now, then the
// one button that lives in the scrolled card.
async function detailControlAt(event, loaded, domain, entity) {
  const bar = detailBarHtml(loaded, domain, entity);
  const sheet = bar.includes('itemx2-swap-list');
  if (await hitInDetail(event, domain, sheet ? 'itemx2-swap-sheet' : 'itemx2-detail-bar')) {
    let names = [...bar.matchAll(/<button class="([^"]*)"/g)].flatMap((match) =>
      match[1].split(' ').filter((name) => /^itemx2-(?:item|entity|detail)-|^itemx2-swap-(?:close|\d+)$/.test(name))
    );
    // A row scrolled out of the list keeps its rectangle.
    if (sheet && !(await hitInDetail(event, domain, 'itemx2-swap-list'))) names = ['itemx2-swap-close'];
    const hits = await Promise.all(names.map((name) => hitInDetail(event, domain, name)));
    return names[hits.indexOf(true)] || '';
  }
  return domain === 'item' && (await hitInDetail(event, domain, 'itemx2-repair-one')) ? 'itemx2-repair-one' : '';
}

const redrawTab = () => openRootInventory({ open: true, tab: uiState.activeRootTab });

// Commits one manual change of the open entry, says what happened and redraws.
async function commitFromDetail(loaded, events, label, done) {
  let ok = false;
  try {
    await commitManualEvents(loaded, events, label);
    ok = true;
  } catch (error) {
    await notifyUser(t('ui-editor.failed', error.message || error), 'error');
  }
  if (ok) await showRootFeedback(done, 'success', 2800);
  await redrawTab();
  return ok;
}

async function toggleEquip(loaded, item) {
  const equipping = item.location !== 'equipped';
  if (!equipping)
    return commitFromDetail(
      loaded,
      [manualItemPatch(item.id, {}, { action: 'unequip', reason: 'manual_unequip' })],
      t('ui-panel.quick-unequip'),
      t('ui-panel.quick-unequip-done', item.name || item.id)
    );
  const usedSlots = new Set(
    itemsOf(loaded.snapshot)
      .filter((one) => one.id !== item.id && one.location === 'equipped' && one.slot)
      .map((one) => String(one.slot).trim().toLowerCase())
  );
  const preferred = String(item.slot || '').trim();
  const slot = preferred && !usedSlots.has(preferred.toLowerCase()) ? preferred : `equip_${item.id}`;
  return commitFromDetail(
    loaded,
    [manualItemPatch(item.id, {}, { action: 'equip', slot, reason: 'manual_equip' })],
    t('ui-panel.quick-equip'),
    t('ui-panel.quick-equip-done', item.name || item.id)
  );
}

// The two trade places in one event: the new one takes the worn one's slot, and the
// detail moves on to the item now worn.
export async function swapItems(loaded, item, other) {
  const [next, old] = item.location === 'equipped' ? [other, item] : [item, other];
  const before = uiState.openEntity;
  uiState.openEntity = { domain: 'item', id: next.id };
  const patch = { action: 'swap', equip: next.id, unequip: old.id, reason: 'manual_swap' };
  const ok = await commitFromDetail(
    loaded,
    [manualItemPatch(next.id, {}, { ...patch, slot: old.slot || `equip_${next.id}` })],
    t('ui-panel.swap'),
    t('ui-panel.swap-done', next.name || next.id, old.name || old.id)
  );
  if (!ok) {
    uiState.openEntity = before;
    await redrawTab();
  }
  return ok;
}

async function promptItemCount(loaded, item) {
  await openTextPrompt({
    title: t('ui-panel.quick-count-title', item.name || item.id),
    note: t('ui-panel.quick-count-note'),
    value: String(Math.max(0, Math.floor(Number(item.count) || 0))),
    max: 24,
    submitOnEnter: true,
    submitLabel: t('ui-editor.save'),
    tab: 'inventory',
    onSubmit: async (raw) => {
      const parsed = Number(String(raw || '').replace(/[,\s_]/g, ''));
      if (!Number.isFinite(parsed) || parsed < 0 || !Number.isInteger(parsed)) {
        await openRootInventory({ open: true, tab: 'inventory' });
        await notifyUser(t('ui-panel.quick-count-invalid'), 'error');
        return;
      }
      const have = Math.max(0, Math.floor(Number(item.count) || 0));
      if (parsed !== have) {
        const events = Core.isCurrency(item)
          ? [manualItemPatch(item.id, { count: parsed }, { action: 'set', reason: 'manual_count' })]
          : parsed > have
            ? [manualItemPatch(item.id, {}, { action: 'acquire', quantity: parsed - have, reason: 'manual_count' })]
            : [
                manualItemPatch(
                  item.id,
                  {},
                  { action: 'consume', quantity: parsed === 0 ? 'all' : have - parsed, reason: 'manual_count' }
                )
              ];
        try {
          await commitManualEvents(loaded, events, t('ui-panel.quick-count'));
          await openRootInventory({ open: true, tab: 'inventory' });
          await showRootFeedback(
            t('ui-panel.quick-count-done', item.name || item.id, parsed.toLocaleString('en-US')),
            'success',
            2800
          );
        } catch (error) {
          await openRootInventory({ open: true, tab: 'inventory' });
          await notifyUser(t('ui-editor.failed', error.message || error), 'error');
        }
        return;
      }
      await openRootInventory({ open: true, tab: 'inventory' });
    }
  });
}

async function repairFromDetail(loaded, item) {
  try {
    const refreshed = await repairOneItem(loaded, item.id);
    if (activeContextKey() === loaded.key && refreshed?.snapshot) await hydrateCheckedItemDetail(refreshed);
  } catch (error) {
    await notifyUser(error.message || String(error), 'error');
  }
}

// Runs the open detail's own controls. True when the click was inside it: whatever lies
// under it on a narrow screen must not answer.
export async function routeDetail(event, loaded, domain) {
  if (!panelDocument() || !(await hitInDetail(event, domain))) return false;
  const entity = await selectedEntity(domain, loaded);
  if (!entity) return false;
  const control = await detailControlAt(event, loaded, domain, entity);
  if (!control) return true;
  const show = async (mode) => {
    uiState.detailMode = mode;
    deleteArmed = '';
    await hydrateOpenDetail(loaded, uiState.activeRootTab);
  };
  if (control === 'itemx2-item-swap') await show('swap');
  else if (control === 'itemx2-detail-more') await show('more');
  else if (control === 'itemx2-swap-close' || control === 'itemx2-detail-less') await show('');
  else if (control === 'itemx2-entity-delete' || control === 'itemx2-entity-delete-no') {
    deleteArmed = control === 'itemx2-entity-delete' ? `${domain}:${entity.id}` : '';
    uiState.detailMode = '';
    if (domain === 'item') await hydrateCheckedItemDetail(loaded);
    else await hydrateCheckedCodexDetail(domain, loaded);
  } else {
    const other = /^itemx2-swap-(\d+)$/.exec(control);
    const target = other ? swapsFor(loaded, entity)[Number(other[1])] : null;
    uiState.detailMode = '';
    deleteArmed = '';
    if (target) await swapItems(loaded, entity, target);
    else if (control === 'itemx2-repair-one') await repairFromDetail(loaded, entity);
    else if (control === 'itemx2-item-equip') await toggleEquip(loaded, entity);
    else if (control === 'itemx2-item-count') await promptItemCount(loaded, entity);
    else if (control === 'itemx2-item-money') await toggleItemCurrency(loaded, entity, 'inventory');
    else if (control === 'itemx2-item-reroll') await promptItemReroll(loaded, entity, 'inventory');
    else if (control === 'itemx2-entity-edit') {
      try {
        await openEntityEditor(loaded, entity, domain);
      } catch (error) {
        await notifyUser(t('ui-editor.failed', error.message || error), 'error');
      }
    } else if (control === 'itemx2-entity-lock') {
      const locking = !isLocked(entity),
        name = entity.name || entity.id;
      await commitFromDetail(
        loaded,
        [lockAllEvent(entity, locking, domain)],
        locking ? t('ui-editor.lock-label') : t('ui-editor.unlock-label'),
        locking ? t('ui-editor.locked-done', name) : t('ui-editor.unlocked', name)
      );
    } else if (control === 'itemx2-entity-delete-yes') {
      try {
        await commitManualEvents(loaded, [deleteEvent(domain, entity.id)], t('ui-panel.delete-label'));
        await showRootFeedback(t('ui-panel.delete-done', entity.name || entity.id), 'success', 3200);
      } catch (error) {
        await notifyUser(t('ui-panel.delete-failed', error.message || error), 'error');
      }
      await redrawTab();
    }
  }
  return true;
}

export async function hydrateCheckedCodexDetail(domain, loaded) {
  if (!panelDocument() || !loaded || !['skill', 'monster'].includes(domain)) return false;
  const marker = await queryPrefixed(`${detailScope(domain)} .itemx2-codex-detail-index`);
  if (!marker) return false;
  const index = Number(await marker.textContent());
  const entity = codexEntries(loaded, domain)[index];
  if (!entity) return false;
  // The list may have been rendered from a shallow copy of cachedLoaded.
  // Resolve the selected portrait independently instead of trusting that copy.
  let portrait = domain === 'monster' ? loaded.portraits?.[entity.id] || '' : '';
  if (domain === 'monster' && !portrait) {
    const portraits = await loadCodexPortraits(
      loaded.character,
      loaded.chat,
      { monsters: { order: [entity.id], entries: { [entity.id]: entity } } },
      loaded
    );
    portrait = portraits[entity.id] || '';
  }
  if (loaded.key !== activeContextKey()) return false;
  return fillDetail(
    `itemx2-root-${domain}-detail-body-${index}`,
    codexDetailCacheKey(domain, entity, portrait, loaded.rarityMode),
    () =>
      `<span class="itemx2-codex-detail-index">${index}</span>${rootCodexDetailHtml(domain, entity, portrait, loaded.rarityMode)}`,
    detailBarHtml(loaded, domain, entity)
  );
}

// What each detail body of the current drawer render holds. Every tap inside
// the drawer re-enters the hydrators; re-injecting the same card would restart
// its effects and scroll. Keyed by body, so a card is never assumed to be in a
// body it was not written to. A drawer render clears it.
const filledBodies = new Map();
export function forgetDetailBodies() {
  filledBodies.clear();
}
// The card and the bar under it are written apart: changing the bar keeps the card's scroll.
async function fillDetail(className, key, main, bar) {
  const filled = filledBodies.get(className);
  if (filled?.key === key) {
    if (filled.bar === bar) return true;
    const slot = await queryPrefixed(`.${className} .itemx2-bar-slot`);
    if (slot) {
      await slot.setInnerHTML(bar);
      filled.bar = bar;
      return true;
    }
  }
  const detail = await queryMainClass(className);
  if (!detail) return false;
  await detail.setInnerHTML(`${main()}<div class="itemx2-bar-slot">${bar}</div>`);
  filledBodies.set(className, { key, bar });
  return true;
}

export async function queryMainClass(className) {
  if (!panelDocument()) return null;
  // Host DOM is prefixed; the plugin's own iframe fallback (itemx2-frame) is not.
  return (
    (await panelDocument().querySelector(`.x-risu-${className}`)) ||
    (await panelDocument().querySelector(`.${className}`))
  );
}

export async function removeRootClickRouter() {
  const owner = uiState.rootClickBindings[0]?.owner;
  const bindings = uiState.rootClickBindings.slice();
  if (owner)
    for (const binding of bindings) {
      try {
        await owner.removeEventListener(binding.type, binding.id, binding.capture);
      } catch (error) {
        debugRecord('root click remove', error?.message || String(error));
      }
    }
  uiState.rootClickBindings = [];
}

export async function removeRootDrawer() {
  uiState.historyView.open = false;
  workQueue.clearTimer('feedbackTimer');
  await removeRootClickRouter();
  try {
    if (uiState.rootDrawer) await uiState.rootDrawer.remove();
  } catch {}
  if (mainDoc()) {
    try {
      const safeRoots = await mainDoc().querySelectorAll('[x-itemx2-drawer="owner"]');
      const roots = await host().unwarpSafeArray(safeRoots);
      for (const root of roots) {
        try {
          await root.remove();
        } catch {}
      }
    } catch (error) {
      fail('remove duplicate root drawers', error);
    }
  }
  drawn = null;
  badgeCountDrawn = null;
  historyMarkup = managerMarkup = null;
  badgeDeltaDrawn = null;
  uiState.rootDrawer = null;
  uiState.rootOpen = false;
  workQueue.remember('render', '');
}

export async function mountRootLoading(label = t('runtime.007')) {
  if (!mainDoc()) return false;
  await removeRootDrawer();
  const root = await mainDoc().createElement('div');
  await root.setAttribute('x-itemx2-drawer', 'owner');
  await root.setClassName('x-risu-itemx2-root-drawer x-risu-itemx2-booting');
  await root.setInnerHTML(
    `<div class="itemx2-boot-card" role="status" aria-live="polite"><i></i><span><strong>${Core.esc(label)}</strong><small>${t('ui-panel.137.1')}</small></span></div>`
  );
  const body = await mainDoc().querySelector('body');
  if (!body) return false;
  await body.appendChild(root);
  uiState.rootDrawer = root;
  workQueue.forget('render');
  return true;
}

export async function updateRootLoading(label) {
  if (!mainDoc() || !uiState.rootDrawer) return;
  try {
    const target = await mainDoc().querySelector('.x-risu-itemx2-boot-card strong');
    if (target) await target.setTextContent(label);
  } catch (error) {
    fail('loading label', error);
  }
}

export async function showRootFeedback(message, tone = 'success', timeoutMs = 2600) {
  const panelVisible = Boolean(uiState.panelOpen || (uiState.rootDrawer && uiState.rootOpen));
  const doc = panelVisible ? panelDocument() : mainDoc();
  if (!doc) return false;
  try {
    let toast = null;
    if (panelVisible) {
      toast =
        (await doc.querySelector('.x-risu-itemx2-root-panel > .x-risu-itemx2-feedback')) ||
        (await doc.querySelector('.itemx2-root-panel > .itemx2-feedback')) ||
        (await doc.querySelector('.x-risu-itemx2-feedback')) ||
        (await doc.querySelector('.itemx2-feedback'));
    } else {
      toast = await doc.querySelector('.x-risu-itemx2-host-feedback');
      if (!toast && typeof doc.createElement === 'function') {
        const hostParent = uiState.rootDrawer || (await doc.querySelector('body'));
        if (hostParent) {
          toast = await doc.createElement('div');
          await toast.setAttribute('x-itemx2-toast', 'host');
          await toast.setClassName('x-risu-itemx2-feedback x-risu-itemx2-host-feedback');
          await hostParent.appendChild(toast);
        }
      }
    }
    if (!toast) return false;
    workQueue.clearTimer('feedbackTimer');
    await toast.setTextContent(message);
    for (const value of ['success', 'error', 'working']) {
      await toast.removeClass(`x-risu-itemx2-feedback-${value}`);
      await toast.removeClass(`itemx2-feedback-${value}`);
    }
    const prefix = uiState.panelOpen ? '' : 'x-risu-';
    await toast.addClass(`${prefix}itemx2-feedback-${tone}`);
    await toast.addClass(`${prefix}itemx2-feedback-on`);
    if (timeoutMs > 0) {
      workQueue.schedule(
        'feedbackTimer',
        () => {
          void toast.removeClass(`${prefix}itemx2-feedback-on`).catch(() => {});
        },
        timeoutMs,
        false
      );
    }
    return true;
  } catch (error) {
    fail('root feedback', error);
    return false;
  }
}

export async function notifyUser(message, tone = 'error') {
  if (await showRootFeedback(message, tone, tone === 'error' ? 4200 : 2600)) return true;
  log(message);
  return false;
}

export async function confirmUser(message) {
  try {
    if (typeof globalThis.confirm === 'function') return globalThis.confirm(message) === true;
  } catch (error) {
    fail('browser confirmation', error);
  }
  return false;
}

// Scroll completion may skip a closed drawer. It must not coalesce away a
// full refresh scheduled by a host mutation while scrolling was active.
export function scheduleHostDomSync(delayMs = 320, { light = false } = {}) {
  workQueue.schedule(
    light ? 'hostLightSyncTimer' : 'hostSyncTimer',
    async () => {
      try {
        if (await deferForOutput()) return;
        await installBodyEffectGovernor();
        if (!light || uiState.rootOpen) await checkHostInventory();
        await syncHostSettingsVisibility();
        await flushEventBursts();
      } catch (error) {
        debugRecord('host DOM sync', error?.message || String(error));
      }
    },
    delayMs,
    false,
    () => !scrollActive()
  );
}

// Releases host objects (SafeElement, SafeMutationRecord) we are done with.
// Plain values and stubs without `release` are skipped; a failed release only
// means the host already dropped it.
function releaseHeld(values) {
  for (const value of values) {
    try {
      if (value && typeof value.release === 'function') void Promise.resolve(value.release()).catch(() => {});
    } catch {}
  }
}

export async function installHostObserver() {
  if (!mainDoc() || hostObserver || typeof host().createMutationObserver !== 'function') return;
  try {
    const body = await mainDoc().querySelector('body');
    if (!body) return;
    // Streaming and every chat repaint fire this. It never queues work and
    // classifies at most two records: mutations confined to our own drawer are
    // ignored, anything else schedules one debounced host sync.
    hostObserver = await host().createMutationObserver(async (recordsSafe) => {
      // The host keeps every object it hands us (records, targets) until we
      // release it; an unreleased batch pins its removed DOM nodes for the
      // whole session. Each one is released as soon as it has been read.
      const held = [recordsSafe];
      try {
        if (isUnloading()) return;
        // A streaming flush repaints the message: classifying its records would
        // cost bridge round trips per flush. The debounced sync decides instead.
        if (scrollActive() || outputActive()) return scheduleHostDomSync();
        const records = await host().unwarpSafeArray(recordsSafe);
        held.push(...records);
        const sample = records.length > 1 ? [records[0], records.at(-1)] : records;
        for (const record of sample) {
          const target = await record.getTarget();
          held.push(target);
          if (!target || !(await target.matches('[x-itemx2-drawer="owner"], [x-itemx2-drawer="owner"] *')))
            return scheduleHostDomSync();
        }
        if (!sample.length) scheduleHostDomSync();
      } catch (error) {
        debugRecord('host observer classify', error?.message || String(error));
        scheduleHostDomSync();
      } finally {
        releaseHeld(held);
      }
    });
    if (!hostObserver?.observe) throw new Error('Mutation observer unavailable');
    await hostObserver.observe(body, { childList: true, subtree: true });
    armRemountWatchdog();
  } catch (error) {
    try {
      await hostObserver?.disconnect();
    } catch {}
    hostObserver = null;
    armRemountWatchdog();
    debugRecord('host observer install', error?.message || String(error));
  }
}

export function invalidateHostSettingsVisibility() {
  hostSettingsCache.at = 0;
}

export async function hostPluginSettingsVisible() {
  if (!mainDoc() || uiState.allowDrawerOverSettings) return false;
  const now = Date.now();
  if (now - hostSettingsCache.at < 750) return hostSettingsCache.visible;
  try {
    // RisuAI and its forks draw the settings screen inside .rs-setting-cont. One
    // query answers "not open" for every repaint; only an open settings screen
    // has its own buttons read, instead of every button of the page.
    const settingsRoot = await mainDoc().querySelector('.rs-setting-cont');
    if (!settingsRoot) {
      hostSettingsCache = { at: now, visible: false };
      return false;
    }
    const safeTargets = await settingsRoot.querySelectorAll('button,[role="button"]');
    const targets = await host().unwarpSafeArray(safeTargets);
    for (const target of targets.slice(0, 96)) {
      const text = String((await target.textContent()) || '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!text.includes(t('runtime.009'))) continue;
      const rect = await target.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        hostSettingsCache = { at: now, visible: true };
        return true;
      }
    }
  } catch (error) {
    fail('host settings visibility', error);
  }
  hostSettingsCache = { at: now, visible: false };
  return false;
}

export async function syncHostSettingsVisibility() {
  if (!uiState.rootDrawer) return;
  const visible = await hostPluginSettingsVisible();
  if (Boolean(workQueue.revision('host-settings')) === visible) return;
  workQueue.remember('host-settings', visible);
  try {
    if (visible) await uiState.rootDrawer.addClass('x-risu-itemx2-host-settings');
    else await uiState.rootDrawer.removeClass('x-risu-itemx2-host-settings');
  } catch (error) {
    fail('host settings badge visibility', error);
  }
}

// In-place edits change the DOM without recomputing its original markup.
export function invalidatePanelBody() {
  const current = uiState.panelOpen ? frameDrawn : drawn;
  if (current) {
    current.body = null;
    current.menu = null;
  }
  if (!uiState.panelOpen) workQueue.forget('render');
}
function disarmPanel() {
  if (
    uiState.cleanupArmed ||
    uiState.storageCleanupArmed ||
    uiState.managerDeleteArmed ||
    uiState.detailMode ||
    deleteArmed
  ) {
    invalidatePanelBody();
    managerMarkup = null;
    forgetDetailBodies();
  }
  uiState.cleanupArmed = false;
  uiState.storageCleanupArmed = false;
  uiState.managerDeleteArmed = '';
  uiState.detailMode = '';
  deleteArmed = '';
}

export async function setRootOpen(open) {
  if (uiState.panelOpen) {
    if (!open) {
      uiState.rootOpen = false;
      await closeInventory();
    }
    return;
  }
  if (!uiState.rootDrawer) return false;
  try {
    if (!(await uiState.rootDrawer.getParent())) {
      uiState.rootOpen = false;
      return false;
    }
    if (open) {
      await uiState.rootDrawer.addClass('x-risu-itemx2-is-open');
      await syncBadgeDelta({ seen: true });
    } else {
      await uiState.rootDrawer.removeClass('x-risu-itemx2-is-open');
      uiState.rootOpen = false;
      // A pending yes / no question does not survive closing the drawer.
      disarmPanel();
      uiState.allowDrawerOverSettings = false;
      invalidateHostSettingsVisibility();
      await syncHostSettingsVisibility();
    }
    uiState.rootOpen = Boolean(open);
    return true;
  } catch {
    return false;
  }
}

export async function resetRuntimeForContext(active) {
  const nextKey = active?.key || '';
  if (activeContextKey() === nextKey) return false;
  disarmPanel();
  clearOpenEntity();
  const closeFrame = uiState.panelOpen;
  uiState.panelOpen = false;
  clearReplayCaches();
  uiState.badgeDeltaSeen = '';
  uiState.historyRows = [];
  frameDrawn = null;
  setActiveContextKey(nextKey);
  resetPortraitContext();
  uiState.historyView = { open: false, key: nextKey, domain: 'item', filter: 'recent', selected: null, page: 0 };
  clearEventBursts();
  armRemountWatchdog();
  uiState.rootItemPage = 0;
  uiState.rootSkillPage = 0;
  uiState.rootMonsterPage = 0;
  uiState.managerPage = 0;
  uiState.managerDeleteArmed = '';
  forgetDetailBodies();
  invalidateHostSettingsVisibility();
  invalidateLoaded();
  clearMarkerHtmlCache();
  clearDetailHtmlCache();
  workQueue.forget('catch-up');
  workQueue.forget('aux-settle');
  workQueue.remember('lorebook', '');
  uiState.cleanupArmed = false;

  workQueue.clearTimer('legacyCommitTimer');
  endOutputWindow();
  outputDeferred = false;
  if (closeFrame) {
    try {
      await host().hideContainer();
    } catch {}
  }
  await resetScrollEffects();
  forgetBodyEffectOwner();
  setLatestKeys([]);
  await removeRootDrawer();
  return true;
}

// Host sync deferred by the output window runs once when the window closes.
let outputDeferred = false;

// Indexes only: two scalar bridge reads instead of a character and chat
// snapshot. Any doubt counts as a move so the full sync runs as before.
async function contextMoved() {
  const loaded = cachedLoaded();
  if (!loaded || loaded.key !== activeContextKey()) return true;
  try {
    const [characterIndex, chatIndex] = await Promise.all([
      host().getCurrentCharacterIndex(),
      host().getCurrentChatIndex()
    ]);
    return characterIndex !== loaded.characterIndex || chatIndex !== loaded.chatIndex;
  } catch {
    return true;
  }
}

// While a response streams into the active chat, drawer and host sync wait
// for the output window to close. A chat switch is never deferred.
async function deferForOutput() {
  if (!outputActive()) return false;
  if (await contextMoved()) {
    endOutputWindow();
    return false;
  }
  outputDeferred = true;
  return true;
}

export function flushDeferredOutputSync() {
  if (!outputDeferred || isUnloading()) return;
  outputDeferred = false;
  scheduleHostDomSync(180);
}

// Passive checks share a bounded trailing read. A user action, commit or
// change of indexes bypasses this limit. Same-slot edits still get a full read.
function scheduleRecheck(ms) {
  if (!isUnloading())
    workQueue.schedule(
      'remountTimerTrailing',
      () => ensureRootInventory(),
      ms,
      false,
      () => !scrollActive()
    );
}

export async function checkHostInventory() {
  const remaining = (uiState.rootOpen ? 1500 : 4000) - workQueue.age('remount');
  if (remaining > 0 && uiState.rootDrawer && freshLoaded() && !(await contextMoved())) {
    if (!workQueue.hasTimer('remountTimerTrailing')) scheduleRecheck(remaining);
    return;
  }
  return ensureRootInventory();
}

export async function ensureRootInventory(projection = null) {
  if (isUnloading() || scrollActive()) return;
  if (await deferForOutput()) return;
  return ensureRootInventoryNow(projection);
}

export async function ensureRootInventoryNow(projection = null) {
  if (uiState.backupOpen) return;
  if (scrollActive()) return;
  workQueue.clearTimer('remountTimerTrailing');
  workQueue.remember('remount', 'checked');
  const generation = currentGeneration();
  // Commit notifications own a just-built snapshot. Reuse only while the
  // projection and both host indexes still refer to this chat.
  const reuse =
    projection &&
    projection === freshLoaded() &&
    !(await contextMoved()) &&
    projection === freshLoaded() &&
    projection.pendingRevision === pendingRevision();
  const active = reuse ? projection : await context();
  // A deleted chat can be replaced under identical indexes. Verify the ID
  // independently of observer traffic, coalescing bursts of notifications.
  if (reuse) scheduleRecheck(80);
  if (generation !== currentGeneration()) return scheduleRecheck(80);
  const contextChanged = await resetRuntimeForContext(active);
  const expected = generation + Number(contextChanged);
  const stale = () => active?.key !== activeContextKey() || expected !== currentGeneration();
  if (!active) {
    setStatus(t('runtime.004'));
    return;
  }
  if (!contextChanged && (auxActive() > 0 || (!reuse && workQueue.recent('host-settling', 1200) === active.key))) {
    if (uiState.rootDrawer && !auxActive()) scheduleRecheck(1200);
    return;
  }

  try {
    if (!hookState('output') || !hookState('display') || !hookState('before') || !hookState('after'))
      await installPipelineHooks();
    if (contextChanged) {
      if (!mainDoc() && !(await installMainStyle())) return;
      if (stale()) return scheduleRecheck(80);
      const loaded = await rebuildCurrent(active);
      if (stale() || !loaded || loaded !== freshLoaded()) return scheduleRecheck(80);
      await openRootInventory({ open: false, loaded });
      void dispatch('update', checkForUpdate);
      return;
    }
    if (!uiState.panelOpen) {
      if (!mainDoc() && !(await installMainStyle())) return;
      let drawerAttached = false;
      if (uiState.rootDrawer) {
        try {
          drawerAttached = Boolean(await uiState.rootDrawer.getParent());
        } catch {
          uiState.rootDrawer = null;
        }
      }
      if (!drawerAttached) {
        const safeMounted = await mainDoc().querySelectorAll('[x-itemx2-drawer="owner"]');
        const mounted = await host().unwarpSafeArray(safeMounted);
        if (mounted.length === 1) {
          uiState.rootDrawer = mounted[0];
          uiState.rootOpen = Boolean(await uiState.rootDrawer.matches('.x-risu-itemx2-is-open'));
          await installRootClickRouter(uiState.rootDrawer);
        } else {
          await removeRootClickRouter();
          uiState.rootDrawer = null;
          await openRootInventory({ open: false });
          return;
        }
      }
      await ensureMainStyleAttached();
    }
    if (stale()) return scheduleRecheck(80);
    const cached = freshLoaded();
    const loaded =
      cached?.key === active.key &&
      cached.pendingRevision === pendingRevision() &&
      (cached === active || cached.replayFingerprint === replayFingerprint(active.chat))
        ? cached
        : await rebuildCurrent(active);
    if (!loaded || loaded !== freshLoaded()) return scheduleRecheck(80);
    if (mainDoc() && uiState.rootDrawer) await syncBadgeCount(loaded);
    // A closed drawer keeps its existing panel until the next explicit open.
    // refreshLatest already notifies the badge independently.
    if (!uiState.rootOpen || uiState.backupOpen) return;
    const inFrame = uiState.panelOpen;
    const last = inFrame ? frameDrawn : drawn;
    if (inFrame && (typeof document === 'undefined' || !document.querySelector('#itemx2-root'))) return;
    loaded.displayOverride = hasDisplayOverride(loaded.character);
    if (
      last &&
      (inFrame || last.owner === uiState.rootDrawer) &&
      last.key === loaded.key &&
      last.replay === viewRevision(loaded)
    )
      return;
    const tab = uiState.activeRootTab;
    if (tab === 'bestiary' && loaded.encountersEnabled)
      loaded.portraitThumbs = await loadCodexPortraits(
        loaded.character,
        loaded.chat,
        loaded.codexSnapshot,
        loaded,
        true
      );
    if (stale() || loaded !== freshLoaded()) return scheduleRecheck(80);
    if (tab !== uiState.activeRootTab || !uiState.rootOpen || inFrame !== uiState.panelOpen) return;
    if (inFrame) {
      await drawInventory(loaded, tab);
      await syncBadgeDelta({ seen: true });
      return;
    }
    const parts = rootInventoryParts(loaded, true, tab);
    if (!(await updateRootRegions(parts, loaded))) {
      await openRootInventory({ open: true, loaded, tab });
      return;
    }
    if (stale() || loaded !== freshLoaded()) return scheduleRecheck(80);
    rememberDrawer(loaded, parts);
    await syncBadgeDelta({ seen: true });
    await drawRootHistory(loaded);
  } catch (error) {
    fail('root remount', error);
  }
}

const subLine = (parts) => `<small>${parts.filter(Boolean).map(Core.esc).join(' · ')}</small>`;
export function skillSummaryHtml(skill) {
  const mastery =
    skill.mastery != null && Number.isFinite(Number(skill.mastery))
      ? Math.max(0, Math.min(100, Number(skill.mastery)))
      : null;
  const level = skill.level == null ? '' : `Lv.${Number(skill.level)}`;
  const resting = ['sealed', 'lost'].includes(String(skill.status || '').toLowerCase());
  return `<span class="itemx2-codex-glyph">${Core.esc(skillEmoji(skill))}</span><span class="itemx2-codex-copy"><strong>${Core.esc(skill.name)}</strong>${subLine([skill.rank, skillTypeLabel(skill.type), resting ? skillStatusLabel(skill.status) : ''])}</span><span class="itemx2-codex-end">${level}${mastery == null ? '' : `<span class="itemx2-mastery"><i style="--v:${mastery}%"></i></span>`}</span>`;
}

// Drawer pages use the chat card, non-collapsible, plus the change and review notes.
export function skillPageHtml(skill, back, rarityMode = 'world') {
  const card = renderSkillCard(skill, { motion: effectsMotion(), rarityMode, full: true, static: true });
  return `<div class="itemx-codex-page itemx2-codex-page">${back}<div class="itemx2-detail-stack">${card}${detailAnnotations('skill', skill)}</div></div>`;
}

export function monsterSummaryHtml(monster, portrait = '') {
  const visual = portrait
    ? `<img src="${Core.esc(portrait)}" alt="">`
    : `<span class="itemx2-codex-glyph">${Core.esc(encounterEmoji(monster))}</span>`;
  return `${visual}<span class="itemx2-codex-copy"><strong>${Core.esc(monster.name)}</strong>${subLine([threatDisplay(monster.threat), monster.kind, relationLabel(monster.relation)])}</span><span class="itemx2-codex-end">${Core.esc(encounterStatusLabel(monster.status))}</span>`;
}

export function monsterPageHtml(monster, portrait, back) {
  const card = renderEncounterCard(monster, { motion: effectsMotion(), portrait, full: true, static: true });
  return `<div class="itemx-codex-page itemx2-codex-page">${back}<div class="itemx2-detail-stack">${card}${detailAnnotations('monster', monster)}</div></div>`;
}

export const unwrapCodexPage = (html) =>
  String(html || '')
    .replace(/^<div class="itemx-codex-page itemx2-codex-page">/, '')
    .replace(/<\/div>$/, '');

export const portraitRevision = (portrait) => {
  const source = String(portrait || '');
  if (!source) return 'none';
  const sample = source.length <= 4096 ? source : `${source.slice(0, 2048)}${source.slice(-2048)}`;
  return `${source.length}:${Core.fnv1a(sample)}`;
};

export function codexDetailCacheKey(domain, entity, portrait = '', rarityMode = 'world') {
  const record = presentationRecord(domain, entity?.id);
  const fingerprint = Core.fnv1a(JSON.stringify([entity || {}, record.previous, record.review, effectsMotion()]));
  return domain === 'skill'
    ? `skill:${entity?.id || ''}:${fingerprint}:${rarityMode}`
    : `monster:${entity?.id || ''}:${fingerprint}:${portraitRevision(portrait)}`;
}

export function rootCodexDetailHtml(domain, entity, portrait = '', rarityMode = 'world') {
  const key = codexDetailCacheKey(domain, entity, portrait, rarityMode);
  const cached = detailHtmlCache.get(key);
  if (cached !== undefined) return cached;
  const back =
    domain === 'skill'
      ? `<label class="itemx-codex-back" for="itemx2-skill-none">${t('ui-panel.083.1')}</label>`
      : `<label class="itemx-codex-back" for="itemx2-monster-none">${t('ui-panel.082.1')}</label>`;
  const html = unwrapCodexPage(
    domain === 'skill' ? skillPageHtml(entity, back, rarityMode) : monsterPageHtml(entity, portrait, back)
  );
  detailHtmlCache.set(key, html);
  return html;
}

// Owned-item gains and losses in the latest response, shown on the side badge
// until the drawer is opened.
export function latestItemDelta() {
  const items = new Map();
  for (const key of currentLatestKeys()) {
    const payload = anchorPayload(key);
    if (!payload || payload.domain !== 'item') continue;
    const view = payload?.view;
    if (!view?.id || payload.error) continue;
    const seen = items.get(view.id);
    const previous = payload.previous;
    // Older records carry no possession in `previous`; an existing entry then counts as already held.
    const was = !previous ? false : previous.possession != null ? previous.possession === 'owned' : true;
    items.set(view.id, { was: seen ? seen.was : was, now: view.possession === 'owned' });
  }
  let gained = 0,
    lost = 0;
  for (const { was, now } of items.values()) {
    if (now && !was) gained += 1;
    else if (was && !now) lost += 1;
  }
  return { gained, lost, signature: [...currentLatestKeys()].sort().join('|') };
}

export let badgeDeltaDrawn = null;
let badgeCountDrawn = null;
// Pending records can change either fold without changing stored anchors.
const viewRevision = (loaded) =>
  [loaded.replayFingerprint, loaded.snapshot?.fingerprint, loaded.codexSnapshot?.fingerprint].join(':');
const ownedCount = (loaded) => itemsOf(loaded.snapshot).filter((item) => item.possession === 'owned').length;

async function syncBadgeCount(loaded) {
  if (badgeCountDrawn?.owner === uiState.rootDrawer && badgeCountDrawn.replay === viewRevision(loaded)) return;
  const count = ownedCount(loaded);
  if (badgeCountDrawn?.owner !== uiState.rootDrawer || count !== badgeCountDrawn.count) {
    const number = await mainDoc().querySelector('.x-risu-itemx2-badge-foot b');
    if (!number) return;
    await number.setTextContent(String(count));
  }
  badgeCountDrawn = { owner: uiState.rootDrawer, replay: viewRevision(loaded), count };
}

export function badgeDeltaHtml() {
  const { gained, lost, signature } = latestItemDelta();
  if ((!gained && !lost) || uiState.badgeDeltaSeen === signature) return '';
  return `${gained ? `<b class="itemx2-badge-gain"><small>${t('ui-panel.badge-gain')}</small>+${gained}</b>` : ''}${lost ? `<b class="itemx2-badge-loss"><small>${t('ui-panel.badge-loss')}</small>−${lost}</b>` : ''}`;
}

export async function syncBadgeDelta({ seen = false } = {}) {
  if (seen) uiState.badgeDeltaSeen = latestItemDelta().signature;
  if (!mainDoc() || !uiState.rootDrawer) return;
  const html = badgeDeltaHtml();
  if (html === badgeDeltaDrawn) return;
  try {
    const mid = await mainDoc().querySelector('.x-risu-itemx2-badge-mid');
    if (!mid) return;
    await mid.setInnerHTML(html);
    badgeDeltaDrawn = html;
  } catch (error) {
    debugRecord('badge delta', error?.message || String(error));
  }
}

export function rootBadgeHtml(loaded = null) {
  const owned = loaded?.snapshot ? ownedCount(loaded) : null;
  const update = updateState().available
    ? `<span class="itemx2-update-indicator" x-itemx2-update="${Core.esc(updateState().latest)}" aria-label="${t('ui-panel.update-available')}">↑</span>`
    : '';
  return `<div class="itemx2-native-badge" x-itemx2-badge="launcher" aria-label="ITEMX"><span class="itemx2-badge-seal"><span class="itemx2-badge-emoji" aria-hidden="true">📦</span></span><span class="itemx2-badge-mid">${badgeDeltaHtml()}</span><span class="itemx2-badge-foot">${owned == null ? '' : `<b>${owned}</b><small>${t('ui-panel.051')}</small>`}</span>${update}</div><div class="itemx2-aux-status ${auxRunning() ? 'itemx2-aux-status-on itemx2-aux-status-running' : ''}" aria-live="polite"><i></i><span class="itemx2-aux-status-label">${Core.esc(auxWorkingLabel())}</span><button class="itemx2-aux-cancel" type="button" aria-label="${t('aux.cancel-label')}">${t('aux.cancel')}</button></div>`;
}

export const updateLabelHtml = () =>
  updateState().available
    ? `<span class="itemx2-update-label" x-itemx2-update="${Core.esc(updateState().latest)}">UPDATE</span>`
    : '';

// The power toggle lives here rather than in settings: it is per bot, and a
// bot that does not want an item codex wants it off from the first message.
// Leaving it on costs about 2,900 tokens of protocol on every request.
export function panelMenuHtml(native = true, enabled = true) {
  return `<div class="itemx2-panel-actions">${panelActions(native, enabled)}</div>`;
}
function panelActions(native, enabled) {
  return `<button class="itemx-ph-btn itemx2-sw-power itemx2-setting-toggle${enabled ? ' itemx2-power-on' : ''}" type="button" role="switch" aria-checked="${enabled ? 'true' : 'false'}" aria-label="${t('ui-panel.power')}" title="${t('ui-panel.power')}"></button><button class="itemx-ph-btn itemx2-search-open${uiState.query ? ' itemx2-search-active' : ''}" type="button" aria-label="${t('ui-panel.054.3')}" title="${t('ui-panel.054.3')}">${ICONS.search}</button><button class="itemx-ph-btn itemx2-history-open" type="button" aria-label="${t('ui-panel.history-open')}" title="${t('ui-panel.history-open')}">${ICONS.history}</button><button class="itemx-ph-btn ${native ? 'itemx2-root-close' : ''}" type="button" aria-label="${t('ui-settings.138.2')}" title="${t('ui-settings.138.2')}">${ICONS.close}</button>`;
}

export function historyDomain(tab) {
  return tab === 'skills' ? 'skill' : tab === 'bestiary' ? 'monster' : 'item';
}

export function selectHistoryRows(loaded) {
  const view = uiState.historyView;
  const cached = historyCache.get(loaded);
  const rows =
    cached &&
    cached.snapshot === loaded.snapshot &&
    cached.codex === loaded.codexSnapshot &&
    cached.prefs === loaded.prefs &&
    cached.turn === loaded.turn &&
    cached.domain === view.domain &&
    cached.replay === loaded.replayFingerprint
      ? cached.rows
      : EntityHistory.entries(loaded, view.domain).filter((row) => row.closed);
  if (loaded.replayFingerprint && rows !== cached?.rows)
    historyCache.set(loaded, {
      snapshot: loaded.snapshot,
      codex: loaded.codexSnapshot,
      prefs: loaded.prefs,
      turn: loaded.turn,
      domain: view.domain,
      replay: loaded.replayFingerprint,
      rows
    });
  const selected = rows.find((row) => row.entity.id === view.selected);
  const visible = rows.filter((row) =>
    view.filter === 'kept'
      ? row.kept
      : view.filter === 'archived'
        ? row.archived
        : !row.kept &&
          !row.archived &&
          (view.filter === 'consume' ? row.automatic : view.filter === 'loss' ? !row.automatic : true)
  );
  const pages = Math.max(1, Math.ceil(visible.length / 16));
  view.page = Math.max(0, Math.min(pages - 1, view.page));
  uiState.historyRows = selected ? [selected] : visible.slice(view.page * 16, view.page * 16 + 16);
  return { pages, selected, rows: uiState.historyRows };
}

export async function prepareHistoryPortraits(loaded) {
  const view = uiState.historyView;
  if (!view.open || view.key !== loaded.key || view.domain !== 'monster') return;
  const { rows, selected } = selectHistoryRows(loaded);
  if (!rows.length) return;
  const signature = `${view.key}:${view.domain}:${view.selected || ''}:${view.filter}:${view.page}`;
  const monsters = {
    order: rows.map((row) => row.entity.id),
    entries: Object.fromEntries(rows.map((row) => [row.entity.id, row.entity]))
  };
  const portraits = await loadCodexPortraits(loaded.character, loaded.chat, { monsters }, loaded, !selected);
  const now = uiState.historyView;
  if (!now.open || `${now.key}:${now.domain}:${now.selected || ''}:${now.filter}:${now.page}` !== signature) return;
  if (selected) loaded.portraits = { ...loaded.portraits, ...portraits };
  else loaded.historyThumbnails = portraits;
}

export function historyHtml(loaded) {
  const view = uiState.historyView;
  const { pages, selected } = selectHistoryRows(loaded);
  const prefs = EntityHistory.preferences(loaded.prefs);
  const filters = [
    ['recent', t('ui-panel.079')],
    ...(view.domain === 'item'
      ? [
          ['consume', t('presentation.033')],
          ['loss', t('ui-panel.077')]
        ]
      : []),
    ['kept', t('ui-panel.073')],
    ['archived', t('ui-panel.075')]
  ];
  const buttons = (row, index) =>
    `<div class="itemx2-history-actions"><button class="itemx2-history-keep-${index}" type="button">${row.kept ? t('ui-panel.074') : t('ui-panel.073')}</button>${!row.kept && !row.archived && row.cycle ? `<button class="itemx2-history-archive-${index}" type="button">${t('ui-panel.archive-now')}</button>` : ''}</div>`;
  const label = (row) =>
    row.kept
      ? t('ui-panel.071')
      : row.archived
        ? t('ui-panel.070')
        : row.automatic && row.remaining !== null
          ? t('ui-panel.069', row.remaining)
          : row.domain === 'item'
            ? t('ui-panel.068')
            : row.domain === 'skill'
              ? t('ui-panel.067')
              : t('ui-panel.066');
  const cards = uiState.historyRows
    .map(
      (row, index) =>
        `<section class="itemx2-history-row itemx2-history-row-${index}"><button class="itemx2-history-detail-${index}" type="button"><strong>${row.domain === 'monster' && loaded.historyThumbnails?.[row.entity.id] ? `<img src="${Core.esc(loaded.historyThumbnails[row.entity.id])}" alt="" style="width:36px;height:36px;object-fit:cover;border-radius:6px;vertical-align:middle">` : Core.esc(row.domain === 'item' ? Core.resolveItemEmoji(row.entity) : row.entity.glyph || '📖')} ${Core.esc(row.entity.name)}</strong><small>${label(row)}</small></button>${buttons(row, index)}</section>`
    )
    .join('');
  const detail = selected
    ? `${buttons(selected, 0)}${
        selected.domain === 'item'
          ? itemDetailHtml(selected.entity)
          : unwrapCodexPage(
              selected.domain === 'skill'
                ? skillPageHtml(selected.entity, '', loaded.rarityMode)
                : monsterPageHtml(selected.entity, loaded.portraits?.[selected.entity.id] || '', '')
            )
      }`
    : '';
  return `<header class="itemx2-history-heading"><button class="itemx2-history-back" type="button">‹ ${selected ? t('ui-panel.060') : t('ui-panel.059')}</button><strong>${{ item: t('ui-panel.063'), skill: t('ui-settings.045'), monster: t('ui-panel.061') }[view.domain]} ${t('ui-panel.058.1')}</strong></header><nav class="itemx2-history-filters">${filters.map(([key, label]) => `<button class="itemx2-history-filter-${key} ${view.filter === key ? 'itemx2-history-filter-on' : ''}" type="button">${label}</button>`).join('')}</nav><div class="itemx2-history-policy"><span>${t('ui-panel.058.2')}</span><button class="itemx2-history-retention" type="button">${prefs.after ? t('ui-panel.064', prefs.after) : 'OFF'}</button><small>${t('ui-panel.058.3')}</small></div><div class="itemx2-history-list">${selected ? detail : cards || `<p>${t('ui-panel.065.1')}</p>`}</div>${!selected && pages > 1 ? `<footer class="itemx2-history-actions"><button class="itemx2-history-prev" type="button">‹</button><span>${view.page + 1} / ${pages}</span><button class="itemx2-history-next" type="button">›</button></footer>` : ''}`;
}

export async function historyAction(action, loaded) {
  const view = uiState.historyView;
  if (view.key !== loaded.key) return;
  if (action === 'back') {
    if (view.selected) view.selected = null;
    else view.open = false;
  } else if (action.startsWith('filter-')) {
    view.filter = action.slice(7);
    view.page = 0;
    view.selected = null;
  } else if (action === 'prev' || action === 'next') view.page += action === 'prev' ? -1 : 1;
  else if (action === 'retention')
    await saveHistoryPreference(loaded, (prefs) => {
      prefs.after = EntityHistory.LIMITS[(EntityHistory.LIMITS.indexOf(prefs.after) + 1) % EntityHistory.LIMITS.length];
    });
  else {
    const [operation, rawIndex] = action.split('-');
    const row = uiState.historyRows?.[Number(rawIndex)];
    if (!row) return;
    if (operation === 'detail') view.selected = row.entity.id;
    else if (operation === 'keep')
      await saveHistoryPreference(loaded, (prefs) => {
        if (prefs.keep[row.key] === true) delete prefs.keep[row.key];
        else {
          prefs.keep[row.key] = true;
          delete prefs.archived[row.key];
        }
      });
    else if (operation === 'archive' && row.cycle)
      await saveHistoryPreference(loaded, (prefs) => {
        if (!prefs.keep[row.key]) prefs.archived[row.key] = row.cycle;
      });
  }
  await drawRootHistory(loaded);
}

// Every drawer render calls this; skip the host round trips while no pane was ever mounted.
export let historyPaneMounted = false;
export async function drawRootHistory(loaded) {
  const wanted = uiState.historyView.open && uiState.historyView.key === loaded?.key;
  if (!wanted && !historyPaneMounted) return;
  await prepareHistoryPortraits(loaded);
  const body = await queryMainClass('itemx2-root-tab-body');
  if (!body) return;
  let pane = await queryMainClass('itemx2-history-pane');
  if (!uiState.historyView.open || uiState.historyView.key !== loaded.key) {
    await pane?.remove();
    await body.removeClass('x-risu-itemx2-history-opened');
    historyPaneMounted = false;
    return;
  }
  if (!pane) {
    historyMarkup = null;
    pane = await panelDocument().createElement('section');
    await pane.addClass('x-risu-itemx2-history-pane');
    await body.appendChild(pane);
  }
  historyPaneMounted = true;
  const markup = historyHtml(loaded);
  if (markup !== historyMarkup) {
    await pane.setInnerHTML(markup);
    historyMarkup = markup;
  }
  await body.addClass('x-risu-itemx2-history-opened');
}

export async function routeHistoryControls(event) {
  const link = uiState.activeRootTab === 'bestiary' && !uiState.historyView.open ? 'itemx2-history-link' : '';
  if ((await eventHitsMainClass(event, 'itemx2-history-open')) || (link && (await eventHitsMainClass(event, link)))) {
    const loaded = await cachedOrRebuildCurrent();
    if (!loaded) return true;
    uiState.historyView = {
      open: true,
      key: loaded.key,
      domain: historyDomain(uiState.activeRootTab),
      filter: 'recent',
      selected: null,
      page: 0
    };
    await drawRootHistory(loaded);
    return true;
  }
  if (!uiState.historyView.open) return false;
  const loaded = await cachedOrRebuildCurrent();
  if (!loaded) return true;
  const actions = [
    'back',
    'retention',
    'prev',
    'next',
    ...['recent', 'consume', 'loss', 'kept', 'archived'].map((key) => `filter-${key}`)
  ];
  for (const action of actions)
    if (await eventHitsMainClass(event, `itemx2-history-${action}`)) {
      await historyAction(action, loaded);
      return true;
    }
  if (uiState.historyView.selected) {
    for (const action of ['keep-0', 'archive-0'])
      if (await eventHitsMainClass(event, `itemx2-history-${action}`)) {
        await historyAction(action, loaded);
        return true;
      }
  } else
    for (let index = 0; index < (uiState.historyRows?.length || 0); index++) {
      if (!(await eventHitsMainClass(event, `itemx2-history-row-${index}`))) continue;
      for (const operation of ['keep', 'archive', 'detail'])
        if (await eventHitsMainClass(event, `itemx2-history-${operation}-${index}`)) {
          await historyAction(`${operation}-${index}`, loaded);
          return true;
        }
      break;
    }
  return true;
}

export function searchControlsHtml() {
  if (!uiState.query) return '';
  return `<!--ITEMX2-SEARCH-START--><div class="itemx2-search-controls"><button class="itemx2-search-query" type="button" aria-label="${t('ui-panel.054.1')}">${t('ui-panel.054.3')}: ${Core.esc(uiState.query)}</button><button class="itemx2-search-clear" type="button" aria-label="${t('ui-panel.054.4')}" title="${t('ui-panel.054.4')}">✕</button></div><!--ITEMX2-SEARCH-END-->`;
}

function managerBodyInner(loaded) {
  const layout = managerLayout(loaded);
  const cached = managerCache.get(loaded);
  const key = JSON.stringify([uiState.managerPage, uiState.managerDeleteArmed]);
  if (cached?.markupKey === key) return cached.markup;
  const rows =
    layout.page
      .map((item, index) => {
        const rarityText = item.displayRarity || Renderer.own(Renderer.rarityLabels, item.rarity) || item.rarity || '';
        const possText = Renderer.own(Renderer.possessionLabels, item.possession) || item.possession || '';
        const locText = Renderer.own(Renderer.locationLabels, item.location) || item.location || '';
        const confirmRow =
          uiState.managerDeleteArmed === item.id
            ? `<span class="itemx2-confirm-row"><small>${Core.esc(t('ui-panel.012', item.name))}</small><span class="itemx2-manager-actions"><button class="itemx2-root-setting-button itemx2-setting-danger itemx2-manager-remove-yes-${index}" type="button">${t('ui-settings.confirm-yes-cleanup')}</button><button class="itemx2-root-setting-button itemx2-manager-remove-no-${index}" type="button">${t('ui-settings.confirm-no')}</button></span></span>`
            : '';
        return `<div class="itemx2-manager-row itemx2-manager-row-${index}"><span class="itemx2-manager-name"><strong>${Core.esc(Core.resolveItemEmoji(item))} ${Core.esc(item.name)}</strong><small>${Core.esc(rarityText)} · ${Core.esc(possText)} / ${Core.esc(locText)}</small></span><span class="itemx2-manager-actions"><button class="itemx2-manager-reroll-${index}" type="button">${t('ui-panel.014')}</button><button class="itemx2-manager-money-${index}" type="button">${Core.isCurrency(item) ? t('ui-panel.money-unmark') : t('ui-panel.money-mark')}</button><button class="itemx2-manager-remove itemx2-manager-remove-${index}" type="button" ${item.possession === 'removed' ? 'disabled' : ''}>${t('ui-panel.remove')}</button></span>${confirmRow}</div>`;
      })
      .join('') || `<div class="itemx2-root-empty">${t('ui-panel.041.1')}</div>`;
  const pager =
    layout.pageCount > 1
      ? `<div class="itemx2-manager-pager">${pagerHtml('itemx2-manager-page', uiState.managerPage, layout.pageCount)}</div>`
      : '';
  const markup = `<p class="itemx2-manager-label">${t('ui-panel.040.3')}</p><div class="itemx2-manager-list">${rows}</div>${pager}<div class="itemx2-manager-create"><button class="itemx2-root-setting-button itemx2-manager-create-button" type="button">${t('ui-panel.040.7')}</button></div>`;
  if (cached) Object.assign(cached, { markupKey: key, markup });
  return markup;
}

export async function patchManagerBody(loaded) {
  const body = await queryMainClass('itemx2-manager-body');
  if (!body) return false;
  const next = managerBodyInner(loaded);
  if (managerMarkup !== next) {
    await body.setInnerHTML(next);
    managerMarkup = next;
    invalidatePanelBody();
  }
  return true;
}

const groupHtml = (kind, label, count, inner) =>
  `<section class="itemx2-${kind}"><h4 class="itemx2-group-head"><span>${label}</span><em>${count}</em></h4>${inner}</section>`;

const itemTile = (item) => {
  const source = JSON.stringify(item);
  return (
    tileCache.get(source) ??
    tileCache.set(
      source,
      Renderer.renderTile(item)
        .replace(/^<button\b/, '<span')
        .replace(' type="button"', '')
        .replace(/<\/button>$/, '</span>')
    )
  );
};
const itemDetailShell = (key) =>
  `<div class="itemx2-root-detail"><span class="itemx2-detail-index">${key}</span><label class="itemx-back itemx2-root-back" for="itemx2-detail-none">${t('ui-panel.044.1')}</label><div class="itemx-detail itemx2-root-detail-body-${key}"><span class="itemx2-detail-loading">${t('ui-panel.048.1')}</span></div></div>`;
const pickHint = (text) => `<div class="itemx2-pick">${text}</div>`;

// Held money first, then what is worn in its own block, then the bag. `shell` is the same
// markup with empty tiles: equal shells mean only tile contents changed.
function inventoryContentHtml(loaded, layout, filters, counts, tiles) {
  const cells = layout.page.map((item, index) => {
    const classes = [
      index < layout.pinned && 'itemx2-root-money',
      item.possession === 'owned' && 'itemx2-match-owned',
      item.location === 'equipped' ? 'itemx2-match-equipped' : 'itemx2-match-stored',
      item.possession === 'removed' && 'itemx2-match-removed'
    ]
      .filter(Boolean)
      .join(' ');
    tiles.push({ id: item.id, classes, tile: itemTile(item) });
    return (tile) =>
      `<div class="itemx2-root-item ${classes}"><input class="itemx2-root-control itemx2-root-detail-choice" id="itemx2-detail-${index}" name="itemx2-detail" type="radio"><label class="itemx2-root-tile-label itemx2-root-tile-${index}" for="itemx2-detail-${index}">${tile}</label>${itemDetailShell(index)}</div>`;
  });
  const total = layout.items.length;
  const empty = uiState.query && !total ? t('ui-panel.no-match') : t('ui-panel.043.1');
  const render = (tileOf) => {
    const html = cells.map((cell, index) => cell(tileOf(index)));
    const grid = (part) => `<div class="itemx-grid">${part.join('')}</div>`;
    const pick = (worn) =>
      html.filter((_, index) => index >= layout.pinned && (layout.page[index].location === 'equipped') === worn);
    const purse = html.slice(0, layout.pinned),
      worn = pick(true),
      stored = pick(false);
    const walletDetails = layout.walletOnly
      .map(
        (_, index) =>
          `<div class="itemx2-root-item itemx2-root-item-wallet-only"><input class="itemx2-root-control itemx2-root-detail-choice" id="itemx2-detail-w-${index}" name="itemx2-detail" type="radio">${itemDetailShell(`w-${index}`)}</div>`
      )
      .join('');
    return `<div class="itemx-body itemx2-view-${layout.view}">${purse.length ? `<div class="itemx2-purse">${purse.join('')}</div>` : ''}${worn.length ? groupHtml('wear', t('presentation.046'), layout.worn, grid(worn)) : ''}${stored.length ? groupHtml('bag', t('render.043'), layout.stored, grid(stored)) : ''}${total ? '' : `<div class="itemx2-root-empty">${empty}</div>`}${walletDetails}</div>`;
  };
  const shownEnd = Math.min(total, layout.start + layout.page.length - layout.pinned);
  const wrap = (list) =>
    `<div class="itemx2-root-inventory"><div class="itemx2-pane-list">${toolbarHtml(layout, filters, counts)}${walletBarHtml(layout.wallet, layout.mode)}${list}<footer class="itemx-pf"><span>${total ? `${layout.start + 1}-${shownEnd}` : '0'} / ${total}${t('ui-panel.033.2')}${layout.money.length ? t('ui-panel.money-count', layout.money.length) : ''}</span>${pagerHtml('itemx2-root-page', uiState.rootItemPage, layout.pageCount)}</footer></div>${pickHint(t('ui-panel.pick-item'))}</div>`;
  return { html: wrap(render((index) => tiles[index].tile)), shell: wrap(render(() => '')) };
}

// Skills and encounters: one list, the ones in use now under the first heading.
function codexContentHtml(loaded, domain) {
  const skill = domain === 'skill';
  const { all, page, start, pageCount } = codexPage(loaded, domain);
  const leads = skill ? skillWorn : (monster) => !encounterEnded(monster);
  const rows = page.map((entity, localIndex) => {
    const index = start + localIndex;
    const summary = skill
      ? skillSummaryHtml(entity)
      : monsterSummaryHtml(entity, loaded.portraitThumbs?.[entity.id] || loaded.portraits?.[entity.id] || '');
    return `<div class="itemx2-codex-entry"><input class="itemx2-root-control itemx2-codex-entry-choice itemx2-${domain}-entry-choice" id="itemx2-${domain}-${index}" name="itemx2-${domain}-detail" type="radio"><label class="itemx2-codex-card itemx2-codex-summary itemx2-${skill ? 'skill' : 'bestiary'}-card${entity.active ? ' active' : ''}" for="itemx2-${domain}-${index}">${summary}</label><div class="itemx-codex-page itemx2-codex-page itemx2-${domain}-detail itemx2-root-${domain}-detail-body-${index}"><span class="itemx2-codex-detail-index">${index}</span><span class="itemx2-detail-loading">${t('ui-panel.048.1')}</span></div></div>`;
  });
  const group = (first, label) => {
    const part = rows.filter((_, index) => leads(page[index]) === first);
    return part.length
      ? groupHtml('bag', label, all.filter((entity) => leads(entity) === first).length, part.join(''))
      : '';
  };
  const none = uiState.query ? t('ui-panel.no-match') : skill ? t('ui-panel.047.1') : t('ui-panel.045.1');
  const list = rows.length
    ? skill
      ? group(true, t('presentation.046')) + group(false, t('presentation.047'))
      : group(true, t('ui-panel.group-now')) + group(false, t('ui-panel.group-past'))
    : `<div class="itemx2-codex-empty">${none}</div>`;
  const past = skill ? 0 : EntityHistory.entries(loaded, 'monster').filter((row) => row.closed).length;
  const link = past
    ? `<button class="itemx2-history-link" type="button"><span>${t('ui-panel.history-link')}</span><small>${t('ui-panel.history-link-note', past)}</small></button>`
    : '';
  const pager = pagerHtml(`itemx2-${domain}-page`, skill ? uiState.rootSkillPage : uiState.rootMonsterPage, pageCount);
  return `<div class="itemx2-root-${skill ? 'skills' : 'bestiary'} itemx2-root-tab-active"><input class="itemx2-root-control" id="itemx2-${domain}-none" name="itemx2-${domain}-detail" type="radio" checked><div class="itemx2-pane-list"><div class="itemx-body">${list}${link}<p class="itemx2-codex-note">${skill ? t('ui-panel.032.1') : t('ui-panel.031.1')}</p></div>${pager ? `<footer class="itemx2-codex-pager">${pager}</footer>` : ''}</div>${pickHint(skill ? t('ui-panel.pick-skill') : t('ui-panel.pick-encounter'))}</div>`;
}

export function rootInventoryParts(loaded, open = true, tab = 'inventory') {
  if (!open)
    return {
      html: `${rootBadgeHtml(loaded)}<div class="itemx2-root-layer"><section class="itemx-panel itemx2-root-panel" aria-label="ITEMX"><div class="itemx2-tab-loading itemx2-open-loading" role="status" aria-live="polite"><i></i><strong>${t('ui-panel.053.1')}</strong><small>${t('ui-panel.053.2')}</small></div></section></div><div class="itemx2-feedback itemx2-host-feedback" role="status" aria-live="polite"></div>`
    };
  followOpenEntity(loaded, tab);
  const layout = inventoryLayout(loaded);
  const counted = layout.base;
  const equippedCount = counted.filter((item) => item.location === 'equipped').length;
  const counts = {
    all: counted.length,
    owned: counted.filter((item) => item.possession === 'owned').length,
    equipped: equippedCount,
    stored: counted.length - equippedCount
  };
  const filters = [
    ['all', t('ui-panel.052')],
    ['equipped', t('presentation.046')],
    ['stored', t('render.043')]
  ];
  const controls = filters
    .map(
      ([key]) =>
        `<input class="itemx2-root-control itemx2-root-filter-${key}" id="itemx2-filter-${key}" name="itemx2-filter" type="radio" ${key === ITEM_FILTERS.find((name) => name === uiState.itemFilter || name === 'all') ? 'checked' : ''}>`
    )
    .join('');
  const tiles = [];
  const inventory = tab === 'inventory' ? inventoryContentHtml(loaded, layout, filters, counts, tiles) : null;
  const enabled = loaded.enabled === true;
  const skin = SETTINGS_SKINS.native;
  const positionChoices = tab === 'settings' ? settingsPositionChoices(skin) : '';
  const fontChoices = tab === 'settings' ? settingsFontChoices(loaded, skin) : '';
  // Only the settings tab shows this; building it on every tab scanned the whole chat for storage size.
  const settings =
    tab !== 'settings'
      ? ''
      : (() => {
          const domainControls = settingsDomainControls(loaded, skin);
          const storageParts = settingsStorageParts(loaded);
          const manager = `<details class="itemx2-manager-fold"><summary>${t('ui-panel.040.1')} <small>${t('ui-panel.040.2')}</small></summary><div class="itemx2-manager-body">${managerBodyInner(loaded)}</div></details>`;
          const connection = connectionSummary();
          const debugPanel = `<details class="itemx2-manager-fold itemx2-debug-fold">${debugFoldInner(loaded)}</details>`;
          return settingsPanelHtml(loaded, skin, {
            connection,
            domainControls,
            fontChoices,
            positionChoices,
            manager,
            debugPanel,
            ...storageParts
          });
        })();
  const activeContent =
    tab === 'settings'
      ? settings
      : inventory
        ? inventory.html
        : codexContentHtml(loaded, tab === 'skills' ? 'skill' : 'monster');
  const tabs = [
    ['inventory', t('ui-panel.030')],
    ['skills', t('ui-panel.029')],
    ['bestiary', t('ui-panel.028')],
    ['settings', t('ui-panel.027')]
  ]
    .map(
      ([key, label]) =>
        `<button class="itemx-main-tab itemx2-root-tab-${key} ${tab === key ? 'itemx-main-tab-on' : ''}" type="button">${label}</button>`
    )
    .join('');
  const header = headerStatusHtml(loaded, counts);
  const search = tab === 'settings' ? '' : searchControlsHtml();
  const body = `${search}${activeContent}`;
  const live = withOpenChecked(body, loaded);
  return {
    header,
    nav: tabs,
    menu: panelActions(true, enabled),
    tab,
    body,
    live,
    tiles,
    shell: tiles.length ? `${search}${inventory.shell}` : null,
    html: `${controls}${rootBadgeHtml(loaded)}<div class="itemx2-root-layer"><section class="itemx-panel itemx2-root-panel" aria-label="ITEMX"><input class="itemx2-root-control" id="itemx2-detail-none" name="itemx2-detail" type="radio" checked><header class="itemx-ph"><span class="itemx-ph-text"><span class="itemx-ph-eyebrow">${updateLabelHtml()}</span><span class="itemx-ph-title">${Core.esc(loaded.character.name || t('ui-panel.023'))}</span><span class="itemx-ph-sub">${header}</span></span><nav class="itemx-main-tabs">${tabs}</nav>${panelMenuHtml(true, enabled)}</header><p class="itemx2-off-note">${t('ui-panel.off-note')}</p><div class="itemx2-root-tab-body">${live}</div><div class="itemx2-feedback" role="status" aria-live="polite"></div></section></div><div class="itemx2-feedback itemx2-host-feedback" role="status" aria-live="polite"></div>`
  };
}

export const rootInventoryHtml = (loaded, open = true, tab = 'inventory') => rootInventoryParts(loaded, open, tab).html;

// Owned and equipped counts of the listed items, shown in the header.
function listedItemCounts(loaded) {
  const listed = inventoryLayout(loaded).base;
  return {
    owned: listed.filter((item) => item.possession === 'owned').length,
    equipped: listed.filter((item) => item.location === 'equipped').length
  };
}

export function headerStatusHtml(loaded, counts = listedItemCounts(loaded)) {
  const base = loaded.enabled === true ? t('ui-panel.026', counts.owned, counts.equipped) : t('ui-panel.025');
  const currentStatus = status();
  return currentStatus && currentStatus !== t('status.ready') ? `${base} · ${Core.esc(currentStatus)}` : base;
}

// The debug fold's content; the <details> element itself stays in place so an
// open fold stays open when this is patched.
export function debugFoldInner(loaded) {
  // Phase timings go above the log: they are what a stutter report needs. Only
  // with debug on, so the panel a reader normally sees is unchanged.
  const debugLog = loaded.debugEnabled
    ? `-- phase cost --\n${phaseReport()}\n\n${settingsDebugLog()}`
    : settingsDebugLog();
  const items = itemsOf(loaded.snapshot).length;
  const skills = codexEntries(loaded, 'skill').length;
  const monsters = codexEntries(loaded, 'monster').length;
  const connection = connectionSummary();
  const chips = [
    ['hook', connection.hook],
    ['dom', connection.dom],
    ['listener', connection.listener]
  ]
    .map(
      ([key, [label, tone]]) =>
        `<i class="itemx2-status-chip itemx2-status-chip-${tone} itemx2-connection-${key}">${label}</i>`
    )
    .join('');
  return `<summary>${t('ui-panel.037.1')} <small>${loaded.debugEnabled ? t('ui-panel.038') : 'OFF'}</small></summary><div class="itemx2-debug-body"><span class="itemx2-status-row">${chips}</span><button class="itemx2-root-setting-button itemx2-setting-debug ${loaded.debugEnabled ? 'itemx2-setting-on' : ''}" type="button">${t('ui-panel.log')} ${loaded.debugEnabled ? 'ON' : 'OFF'}</button><div class="itemx2-debug-grid"><b>${t('ui-panel.037.3')}</b><span>${Core.esc(loaded.key)}</span><b>${t('ui-panel.037.4')}</b><span>${currentGeneration()}</span><b>${t('ui-panel.037.5')}</b><span>${Core.esc(loaded.snapshot.fingerprint || '-')} / ${Core.esc(loaded.codexSnapshot.fingerprint || '-')}</span><b>${t('ui-panel.037.6')}</b><span>${items} / ${skills} / ${monsters}</span><b>${t('ui-panel.037.7')}</b><span>${Core.esc(lastError('hook') || lastError('dom') || t('ui-settings.150'))}</span></div><pre class="itemx2-debug-log">${Core.esc(debugLog)}</pre><button class="itemx2-root-setting-button itemx2-setting-debug-clear" type="button">${t('ui-panel.037.8')}</button></div>`;
}

export async function hostSettingsCard(hook) {
  let element = await queryMainClass(hook);
  for (let depth = 0; element && depth < 6; depth += 1) {
    if (await element.matches('.x-risu-itemx2-root-setting-card,.itemx2-root-setting-card')) return element;
    element = await element.getParent();
  }
  return null;
}
export async function settingsLoaded() {
  const loaded = cachedLoaded() || (await cachedOrRebuildCurrent());
  if (loaded) Object.assign(loaded, await settingsFor(loaded.character));
  return loaded;
}
export async function patchRootHeader(loaded) {
  const element = await queryMainClass('itemx-ph-sub');
  if (element) {
    const header = headerStatusHtml(loaded);
    const current = uiState.panelOpen ? frameDrawn : drawn;
    if (current?.header === header) return;
    await element.setInnerHTML(header);
    if (current) current.header = header;
  }
}
export async function patchDebugPanel() {
  const loaded = await settingsLoaded();
  if (!loaded) return false;
  const fold = await queryMainClass('itemx2-debug-fold');
  if (!fold) return openRootInventory({ open: true, tab: 'settings', loaded });
  // The <details> element stays, so an open fold stays open.
  invalidatePanelBody();
  await fold.setInnerHTML(debugFoldInner(loaded));
  await patchRootHeader(loaded);
  return true;
}

function renderedRegions(owner, loaded, { header, nav, menu, body, tiles, shell }) {
  return { owner, key: loaded.key, replay: viewRevision(loaded), header, nav, menu, body, tiles, shell };
}
function rememberDrawer(loaded, parts) {
  drawn = renderedRegions(uiState.rootDrawer, loaded, parts);
  workQueue.remember('render', rootStateFingerprint(loaded));
}

// Preserve the radio selection, detail nodes and scroll when only tile
// contents changed. A reorder, filter, wallet or page change needs the grid.
async function patchTiles(doc, previous, next) {
  if (!next.shell || previous?.shell !== next.shell || previous.tiles.length !== next.tiles.length) return false;
  const changes = [];
  for (const [index, tile] of next.tiles.entries()) {
    const old = previous.tiles[index];
    if (tile.id !== old.id || tile.classes !== old.classes) return false;
    if (tile.tile !== old.tile) changes.push(index);
  }
  if (!changes.length || changes.length > 4) return false;
  for (const index of changes) {
    const label = await doc.querySelector(`.x-risu-itemx2-root-tile-${index}`);
    if (!label) return false;
    await label.setInnerHTML(next.tiles[index].tile);
  }
  return true;
}

export async function updateRootRegions(regions, loaded, frame = null) {
  const doc = frame || mainDoc();
  const owner = frame || uiState.rootDrawer;
  if (!doc || !owner || regions.body == null) return false;
  const last = frame ? frameDrawn : drawn;
  const previous = last?.owner === owner && last.key === loaded?.key ? last : null;
  try {
    let replaced = false;
    for (const [key, selector] of [
      ['header', '.x-risu-itemx-ph-sub'],
      ['menu', '.x-risu-itemx2-panel-actions'],
      ['nav', '.x-risu-itemx-main-tabs'],
      ['body', '.x-risu-itemx2-root-tab-body']
    ]) {
      if (previous?.[key] === regions[key]) continue;
      if (key === 'body' && previous?.body && (await patchTiles(doc, previous, regions))) continue;
      const element = await doc.querySelector(selector);
      if (!element) return false;
      await element.setInnerHTML(key === 'body' ? regions.live : regions[key]);
      if (key === 'body') {
        replaced = true;
        forgetDetailBodies();
        historyMarkup = null;
        managerMarkup = null;
      }
    }
    if (loaded && (!replaced || uiState.openEntity)) await hydrateOpenDetail(loaded, regions.tab);
    return true;
  } catch (error) {
    debugRecord('root region fallback', error?.message || String(error));
    return false;
  }
}

export const rootStateFingerprint = (loaded) =>
  [
    loaded.replayFingerprint,
    loaded.snapshot?.fingerprint,
    loaded.codexSnapshot?.fingerprint,
    Number(loaded.enabled),
    Number(loaded.itemsEnabled),
    Number(loaded.skillsEnabled),
    Number(loaded.encountersEnabled),
    Number(loaded.mainOutput),
    loaded.auxOutput,
    loaded.rarityMode,
    Number(loaded.moduleAssetsEnabled),
    Number(loaded.lorebookEncounterEnabled),
    Number(loaded.autoPruneEnabled),
    Number(loaded.debugEnabled),
    Number(loaded.displayOverride),
    loaded.skin || 'dark',
    loaded.fontScale || 'small',
    loaded.effectsLevel || 'full',
    loaded.cardFx || 'prism',
    loaded.currencyDisplay || 'grid',
    inventoryView(loaded),
    Number(loaded.cardOpenLatest),
    loaded.authorNote || '',
    JSON.stringify(EntityHistory.preferences(loaded.prefs)),
    loaded.turn || 0
  ].join(':');

export async function managerRowIndexAtY(count, clientY) {
  let low = 0,
    high = count - 1;
  while (low <= high) {
    const index = (low + high) >> 1;
    const row = await queryMainClass(`itemx2-manager-row-${index}`);
    if (!row) return -1;
    const rect = await row.getBoundingClientRect();
    if (clientY < rect.top) high = index - 1;
    else if (clientY > rect.bottom) low = index + 1;
    else return index;
  }
  return -1;
}

const inside = (rect, event) =>
  Boolean(rect) &&
  rect.width > 0 &&
  rect.height > 0 &&
  event.clientX >= rect.left &&
  event.clientX <= rect.right &&
  event.clientY >= rect.top &&
  event.clientY <= rect.bottom;

// Rectangles of the controls one click may hit, fetched together when the
// click arrives: one concurrent round of bridge calls instead of one sequential
// pair per control. Valid for that click only (the click itself can move
// things); classes outside the table are queried live.
let hitTable = null;
async function rectOf(className) {
  const element = await queryMainClass(className);
  return element ? element.getBoundingClientRect() : null;
}
export async function buildHitTable(classNames) {
  const unique = [...new Set(classNames)];
  const rects = await Promise.all(unique.map((name) => rectOf(name).catch(() => null)));
  return new Map(unique.map((name, index) => [name, rects[index]]));
}
const ROOT_TABS = ['inventory', 'skills', 'bestiary', 'settings'];
// 'all' is last so an unknown stored value falls back to it.
const ITEM_FILTERS = ['equipped', 'stored', 'all'];
// The controls a click on the drawer can reach, given the open tab: the table
// is filtered by tab so the settings rows are measured only on that tab.
export function hitCandidates(tab = uiState.activeRootTab) {
  const actions = rootSettingActions();
  return [
    'itemx2-root-close',
    'itemx2-panel-actions',
    'itemx2-search-open',
    'itemx2-search-query',
    'itemx2-search-clear',
    'itemx2-history-open',
    'itemx2-setting-backup',
    ...ROOT_TABS.map((name) => `itemx2-root-tab-${name}`),
    ...actions.filter((action) => action.header).map((action) => action.hook),
    ...(tab === 'inventory'
      ? [
          'itemx2-root-page-prev',
          'itemx2-root-page-next',
          ...ITEM_FILTERS.map((key) => `itemx2-filter-chip-${key}`),
          'itemx2-sort-next',
          'itemx2-view-toggle'
        ]
      : []),
    ...(tab === 'skills' ? ['itemx2-skill-page-prev', 'itemx2-skill-page-next'] : []),
    ...(tab === 'bestiary' ? ['itemx2-monster-page-prev', 'itemx2-monster-page-next', 'itemx2-history-link'] : []),
    ...(tab === 'settings'
      ? [
          'itemx2-manager-fold',
          'itemx2-manager-create-button',
          'itemx2-manager-page-prev',
          'itemx2-manager-page-next',
          ...SETTINGS_SECTIONS.map((key) => `itemx2-set-chip-${key}`),
          ...actions.map((action) => action.hook)
        ]
      : [])
  ];
}

export async function eventHitsMainClass(event, className) {
  if (hitTable?.has(className)) return inside(hitTable.get(className), event);
  return inside(await rectOf(className), event);
}

const AUX_CANCEL_HOOKS = ['itemx2-aux-cancel', 'itemx2-setting-aux-run'];
export async function routeAuxCancel(event) {
  if (!auxRunning() || !panelDocument()) return false;
  for (const hook of AUX_CANCEL_HOOKS) {
    const node = await panelDocument().querySelector(`.x-risu-${hook}`);
    if (!node) continue;
    const rect = await node.getBoundingClientRect();
    if (
      rect.width > 0 &&
      rect.height > 0 &&
      event.clientX >= rect.left &&
      event.clientX <= rect.right &&
      event.clientY >= rect.top &&
      event.clientY <= rect.bottom
    ) {
      await cancelAux();
      return true;
    }
  }
  return false;
}

// Leave the current page intact during fast navigation.
async function navigateDrawer(options, label) {
  const timer = globalThis.setTimeout(() => void showRootFeedback(label, 'working', 900), 180);
  try {
    await openRootInventory(options);
  } finally {
    globalThis.clearTimeout(timer);
  }
}

// Switches the inventory between grid and list, keeping the first entry of the page in view.
async function toggleInventoryView() {
  const loaded = await cachedOrRebuildCurrent();
  if (!loaded) return;
  Object.assign(loaded, await settingsFor(loaded.character));
  const { view, start } = inventoryLayout(loaded);
  const next = view === 'grid' ? 'list' : 'grid';
  await changeDisplaySettings(loaded.character, { inventoryView: next });
  loaded.inventoryView = next;
  uiState.rootItemPage = Math.floor(start / ITEMX_ROOT_PAGE_SIZES[next]);
  await openRootInventory({ open: true, tab: 'inventory', loaded });
}

export async function installRootClickRouter(owner) {
  if (!owner || (uiState.rootClickBindings[0]?.owner === owner && uiState.rootClickBindings.length)) return;
  await removeRootClickRouter();
  const routeBadge = async (event) => {
    try {
      const badge = panelDocument() && (await panelDocument().querySelector('.x-risu-itemx2-native-badge'));
      if (!badge) return false;
      const rect = await badge.getBoundingClientRect();
      if (
        rect.width <= 0 ||
        rect.height <= 0 ||
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      )
        return false;
      await setRootOpen(true);
      const loaded = await cachedOrRebuildCurrent();
      if (!loaded) return true;
      const cacheReady = freshLoaded() === loaded;
      if (
        Boolean(workQueue.revision('render')) &&
        cacheReady &&
        workQueue.revision('render') === rootStateFingerprint(loaded)
      )
        return true;
      await openRootInventory({ open: true, loaded, tab: uiState.activeRootTab });
      return true;
    } catch (error) {
      fail('native badge click', error);
      return true;
    }
  };
  // Opening an entry or going back is a native radio change that has already happened when
  // the click is routed, so the coordinates may now lie on something the change revealed.
  // Such a click is finished here. A label also clicks its radio: the same tap arrives twice.
  let lastSwitch = null;
  const routeEntitySwitch = async (event, arrived) => {
    const domain = TAB_DOMAIN[uiState.activeRootTab];
    if (!domain || uiState.historyView.open) return false;
    if (lastSwitch && lastSwitch.x === event.clientX && lastSwitch.y === event.clientY && arrived - lastSwitch.at < 350)
      return true;
    // Yield once so the label's own radio action has settled.
    await delay(0);
    const loaded = freshLoaded() || (await cachedOrRebuildCurrent());
    if (!loaded || loaded.key !== activeContextKey()) return false;
    const entity = await selectedEntity(domain, loaded);
    const open = uiState.openEntity;
    if (entity ? open?.id === entity.id && open.domain === domain : !open) return false;
    lastSwitch = { x: event.clientX, y: event.clientY, at: arrived };
    clearOpenEntity();
    if (entity) {
      uiState.openEntity = { domain, id: entity.id };
      await hydrateOpenDetail(loaded, uiState.activeRootTab);
    }
    return true;
  };
  const routeControls = async (event, arrived) => {
    if (!uiState.rootOpen) return;
    hitTable = await buildHitTable(hitCandidates());
    try {
      await routeControlsNow(event, arrived);
    } finally {
      hitTable = null;
    }
  };
  const routeControlsNow = async (event, arrived) => {
    try {
      {
        if (await eventHitsMainClass(event, 'itemx2-root-close')) {
          if (uiState.historyView.open && cachedLoaded()) {
            uiState.historyView.open = false;
            await drawRootHistory(cachedLoaded());
          }
          await setRootOpen(false);
          return;
        }
      }
      if (!(await eventHitsMainClass(event, 'itemx2-panel-actions')) && (await routeEntitySwitch(event, arrived)))
        return;
      if (await eventHitsMainClass(event, 'itemx2-search-clear')) {
        uiState.query = '';
        uiState.rootItemPage = 0;
        uiState.rootSkillPage = 0;
        uiState.rootMonsterPage = 0;
        await openRootInventory({ open: true, tab: uiState.activeRootTab });
        return;
      }
      if (
        (await eventHitsMainClass(event, 'itemx2-search-open')) ||
        (await eventHitsMainClass(event, 'itemx2-search-query'))
      ) {
        const tab = uiState.activeRootTab === 'settings' ? 'inventory' : uiState.activeRootTab;
        await openTextPrompt({
          title: t('ui-panel.054.1'),
          note: t('ui-panel.054.2'),
          value: uiState.query,
          max: 200,
          submitOnEnter: true,
          submitLabel: t('ui-panel.054.3'),
          tab,
          onSubmit: async (text) => {
            uiState.query = text;
            clearOpenEntity();
            uiState.rootItemPage = 0;
            uiState.rootSkillPage = 0;
            uiState.rootMonsterPage = 0;
            await openRootInventory({ open: true, tab });
          }
        });
        return;
      }
      if (uiState.activeRootTab === 'settings' && !uiState.historyView.open) {
        for (const key of SETTINGS_SECTIONS) {
          if (!(await eventHitsMainClass(event, `itemx2-set-chip-${key}`))) continue;
          uiState.settingsSection = key;
          return;
        }
      }
      // Header actions are handled before tab and body controls.
      for (const action of rootSettingActions()) {
        if (!action.header) continue;
        if (!(await eventHitsMainClass(event, action.hook))) continue;
        await action.run();
        return;
      }
      if (await eventHitsMainClass(event, 'itemx2-history-open')) {
        await routeHistoryControls(event);
        return;
      }
      for (const [tab, label] of [
        ['inventory', t('ui-panel.023')],
        ['skills', t('ui-settings.045')],
        ['bestiary', t('ui-panel.021')],
        ['settings', t('ui-panel.020')]
      ]) {
        if (!(await eventHitsMainClass(event, `itemx2-root-tab-${tab}`))) continue;
        if (uiState.activeRootTab === tab && !uiState.historyView.open) return;
        uiState.historyView.open = false;

        if (tab === 'inventory') uiState.rootItemPage = 0;
        await navigateDrawer({ open: true, tab }, `${label} ${t('ui-panel.019.1')} · ${t('ui-panel.019.2')}`);
        return;
      }
      if (await routeHistoryControls(event)) return;
      if (await eventHitsMainClass(event, 'itemx2-setting-backup')) {
        try {
          await openBackupPanel();
        } catch (error) {
          await notifyUser(error.message, 'error');
        }
        return;
      }
      if (TAB_DOMAIN[uiState.activeRootTab] && uiState.openEntity) {
        const loaded = freshLoaded() || (await cachedOrRebuildCurrent());
        if (loaded?.key === activeContextKey() && (await routeDetail(event, loaded, uiState.openEntity.domain))) return;
      }
      if (uiState.activeRootTab === 'inventory') {
        for (const key of ITEM_FILTERS) {
          if (!(await eventHitsMainClass(event, `itemx2-filter-chip-${key}`))) continue;
          if (uiState.itemFilter === key) return;
          uiState.itemFilter = key;
          uiState.rootItemPage = 0;
          await redrawTab();
          return;
        }
        if (await eventHitsMainClass(event, 'itemx2-sort-next')) {
          uiState.itemSort = ITEM_SORTS[(ITEM_SORTS.indexOf(uiState.itemSort) + 1) % ITEM_SORTS.length];
          uiState.rootItemPage = 0;
          await redrawTab();
          return;
        }
        if (await eventHitsMainClass(event, 'itemx2-view-toggle')) {
          await toggleInventoryView();
          return;
        }
        for (const [direction, className] of [
          [-1, 'itemx2-root-page-prev'],
          [1, 'itemx2-root-page-next']
        ]) {
          if (!(await eventHitsMainClass(event, className))) continue;
          const loaded = await cachedOrRebuildCurrent();
          if (!loaded) return;
          const { pageCount } = inventoryLayout(loaded);
          const nextPage = Math.max(0, Math.min(pageCount - 1, uiState.rootItemPage + direction));
          if (nextPage === uiState.rootItemPage) return;
          clearOpenEntity();
          uiState.rootItemPage = nextPage;
          await navigateDrawer({ open: true, tab: 'inventory', loaded }, t('ui-panel.018.1'));
          return;
        }
        return;
      }
      if (uiState.activeRootTab === 'skills' || uiState.activeRootTab === 'bestiary') {
        const domain = uiState.activeRootTab === 'skills' ? 'skill' : 'monster';
        const pageKey = domain === 'skill' ? 'rootSkillPage' : 'rootMonsterPage';
        for (const [direction, className] of [
          [-1, `itemx2-${domain}-page-prev`],
          [1, `itemx2-${domain}-page-next`]
        ]) {
          if (!(await eventHitsMainClass(event, className))) continue;
          const loaded = await cachedOrRebuildCurrent();
          if (!loaded) return;
          const { pageCount } = codexPage(loaded, domain);
          const nextPage = Math.max(0, Math.min(pageCount - 1, uiState[pageKey] + direction));
          if (nextPage === uiState[pageKey]) return;
          clearOpenEntity();
          uiState[pageKey] = nextPage;
          await openRootInventory({ open: true, tab: uiState.activeRootTab, loaded });
          return;
        }
        return;
      }
      if (uiState.activeRootTab !== 'settings') return;
      {
        if (await eventHitsMainClass(event, 'itemx2-manager-fold')) {
          const loaded = await cachedOrRebuildCurrent();
          if (loaded) {
            for (const [direction, className] of [
              [-1, 'itemx2-manager-page-prev'],
              [1, 'itemx2-manager-page-next']
            ]) {
              if (!(await eventHitsMainClass(event, className))) continue;
              const { pageCount } = managerLayout(loaded);
              const nextPage = Math.max(0, Math.min(pageCount - 1, uiState.managerPage + direction));
              if (nextPage === uiState.managerPage) return;
              uiState.managerPage = nextPage;
              uiState.managerDeleteArmed = '';
              await patchManagerBody(loaded);
              return;
            }
            const managedItems = managerLayout(loaded).page;
            const index = await managerRowIndexAtY(managedItems.length, event.clientY);
            if (index >= 0) {
              const target = managedItems[index];
              if (await eventHitsMainClass(event, `itemx2-manager-reroll-${index}`)) {
                uiState.managerDeleteArmed = '';
                await promptItemReroll(loaded, target, 'settings');
                return;
              }
              if (await eventHitsMainClass(event, `itemx2-manager-money-${index}`)) {
                uiState.managerDeleteArmed = '';
                await toggleItemCurrency(loaded, target, 'settings');
                return;
              }
              if (await eventHitsMainClass(event, `itemx2-manager-remove-yes-${index}`)) {
                uiState.managerDeleteArmed = '';
                if (target.possession === 'removed') return;
                const itemEvent = manualItemPatch(target.id, {}, { op: 'remove', reason: 'manual_remove' });
                try {
                  await commitManualEvents(loaded, [itemEvent], t('ui-panel.011'));
                  await showRootFeedback(t('ui-panel.delete-done', target.name || target.id), 'success', 3000);
                } catch (error) {
                  setStatus(t('ui-panel.010'));
                  await notifyUser(`ITEMX: ${error.message || error}`, 'error');
                }
                await openRootInventory({ open: true, tab: 'settings' });
                return;
              }
              if (await eventHitsMainClass(event, `itemx2-manager-remove-no-${index}`)) {
                uiState.managerDeleteArmed = '';
                await patchManagerBody(loaded);
                return;
              }
              if (await eventHitsMainClass(event, `itemx2-manager-remove-${index}`)) {
                if (target.possession === 'removed') return;
                uiState.managerDeleteArmed = uiState.managerDeleteArmed === target.id ? '' : target.id;
                await patchManagerBody(loaded);
                return;
              }
            }
            if (await eventHitsMainClass(event, 'itemx2-manager-create-button')) {
              await openTextPrompt({
                title: t('ui-panel.040.7'),
                note: t('ui-panel.040.5'),
                placeholder: t('ui-panel.040.6'),
                max: 1000,
                required: t('ui-panel.009'),
                submitLabel: t('ui-panel.040.7'),
                tab: 'settings',
                onSubmit: async (createNote) => {
                  setStatus(t('aux.020'));
                  try {
                    const itemEvent = await runItemModel('create', loaded, null, createNote);
                    await commitManualEvents(loaded, [itemEvent], t('ui-panel.007'));
                  } catch (error) {
                    setStatus(t('ui-panel.006'));
                    await notifyUser(`ITEMX: ${error.message || error}`, 'error');
                  }
                  await openRootInventory({ open: true, tab: 'settings' });
                }
              });
              return;
            }
          }
        }
      }
      for (const action of rootSettingActions()) {
        if (!(await eventHitsMainClass(event, action.hook))) continue;
        await action.run();
        return;
      }
    } catch (error) {
      fail('native setting click', error);
    }
  };
  const queued = entry(
    'ui-action',
    async (event, arrived) => {
      try {
        if (await routeBadge(event)) return;
        await routeControls(event, arrived);
      } catch (error) {
        fail('root click router', error);
      }
    },
    true
  );
  // Cancelling the auxiliary pass must not queue behind it: the pass holds the
  // commit lane for the whole model call. It is checked first, outside the queue.
  const id = await owner.addEventListener(
    'click',
    async (event) => {
      const arrived = Date.now();
      try {
        if (await routeAuxCancel(event)) return;
      } catch (error) {
        fail('aux cancel click', error);
      }
      return queued(event, arrived);
    },
    true
  );
  uiState.rootClickBindings = [{ owner, type: 'click', id, capture: true }];
}

export async function reopenDrawerAfterModal(tab = uiState.activeRootTab) {
  if (uiState.panelOpen) {
    if (typeof document !== 'undefined') {
      document.head.innerHTML = fallbackDocumentHead({ classic: effectsPack() === 'classic' });
      document.body.innerHTML = '<div id="itemx2-root"></div>';
    }
    const loaded = await cachedOrRebuildCurrent();
    if (loaded) {
      loaded.enabled = await isEnabled(loaded.character);
      Object.assign(loaded, await settingsFor(loaded.character));
      loaded.displayOverride = hasDisplayOverride(loaded.character);
      applyVisualSettings(loaded);
      await drawInventory(loaded, tab);
    }
    await host().showContainer('fullscreen');
    return;
  }
  try {
    await host().hideContainer();
  } catch {}
  await openRootInventory({ open: true, tab });
}

export async function openRootInventory(options = {}) {
  if (uiState.panelOpen) {
    if (typeof document !== 'undefined' && !document.querySelector('#itemx2-root')) {
      document.head.innerHTML = fallbackDocumentHead({ classic: effectsPack() === 'classic' });
      document.body.innerHTML = '<div id="itemx2-root"></div>';
    }
    const loaded = options.loaded || (await cachedOrRebuildCurrent());
    if (loaded) {
      loaded.enabled = await isEnabled(loaded.character);
      Object.assign(loaded, await settingsFor(loaded.character));
      loaded.displayOverride = hasDisplayOverride(loaded.character);
      applyVisualSettings(loaded);
      await drawInventory(loaded, options.tab || uiState.activeRootTab);
    }
    try {
      await host().showContainer('fullscreen');
    } catch {}
    return;
  }
  return openRootInventoryNow(options);
}

export async function openRootInventoryNow({ open = true, tab = 'inventory', loaded: suppliedLoaded = null } = {}) {
  if (uiState.backupOpen) return;
  try {
    if (uiState.activeRootTab !== tab) uiState.historyView.open = false;
    uiState.panelOpen = false;
    try {
      await host().hideContainer();
    } catch {}
    const loaded = suppliedLoaded || (await cachedOrRebuildCurrent());
    if (!loaded) throw new Error('No active chat context');
    if (activeContextKey() && activeContextKey() !== loaded.key) return;
    loaded.enabled = await isEnabled(loaded.character);
    Object.assign(loaded, await settingsFor(loaded.character));
    loaded.displayOverride = hasDisplayOverride(loaded.character);
    applyVisualSettings(loaded);

    // The list only needs 96px thumbnails; the detail view loads the full portrait on open.
    loaded.portraits = {};
    loaded.portraitThumbs =
      tab === 'bestiary' && loaded.encountersEnabled
        ? await loadCodexPortraits(loaded.character, loaded.chat, loaded.codexSnapshot, loaded, true)
        : {};
    const styled = await ensureMainStyleAttached();
    if (!styled || !mainDoc()) {
      setStatus(t('ui-panel.005'));
      await notifyUser(t('ui-panel.004'), 'error');
      return;
    }
    let root = uiState.rootDrawer,
      attached = false;
    if (root) {
      try {
        attached = Boolean(await root.getParent());
      } catch {
        root = null;
      }
    }
    if (!attached) {
      await removeRootDrawer();
      root = await mainDoc().createElement('div');
    }
    await root.setAttribute('x-itemx2-drawer', 'owner');
    await root.setClassName(
      `x-risu-itemx2-root-drawer x-risu-itemx2-pos-${badgePositionSetting()} x-risu-itemx2-font-${loaded.fontScale || 'small'}${open ? ' x-risu-itemx2-is-open' : ''}${loaded.effectsLevel !== 'off' ? '' : ' x-risu-itemx2-effects-off'}${SKIN_NAMES.includes(loaded.skin) ? ` x-risu-itemx2-skin-${loaded.skin}` : ''}${loaded.enabled ? '' : ' x-risu-itemx2-bot-off'}`
    );
    void syncPowerUi(loaded.enabled);
    if (open) uiState.badgeDeltaSeen = latestItemDelta().signature;
    const parts = rootInventoryParts(loaded, open, tab);
    const html = parts.html;
    const regionUpdated =
      attached && open && drawn?.owner === root && drawn.key === loaded.key && (await updateRootRegions(parts, loaded));
    if (!regionUpdated) {
      historyMarkup = managerMarkup = null;
      await root.setInnerHTML(html);
      // Only a full drawer write repaints the badge; string-only renders must not claim it.
      badgeDeltaDrawn = badgeDeltaHtml();
      badgeCountDrawn = { owner: root, replay: viewRevision(loaded), count: ownedCount(loaded) };
      forgetDetailBodies();
    }
    if (!attached) {
      const body = await mainDoc().querySelector('body');
      if (!body) throw new Error('Main document body unavailable');
      if (activeContextKey() !== loaded.key) return;
      await body.appendChild(root);
      if (activeContextKey() !== loaded.key) {
        await root.remove();
        return;
      }
    }
    uiState.rootDrawer = root;
    uiState.rootOpen = Boolean(open);
    if (open && !regionUpdated && uiState.openEntity) await hydrateOpenDetail(loaded, tab);
    if (regionUpdated) {
      await syncBadgeCount(loaded);
      await syncBadgeDelta({ seen: true });
    }
    if (open) rememberDrawer(loaded, parts);
    else {
      drawn = null;
      workQueue.remember('render', '');
    }
    uiState.activeRootTab = tab;
    // Region updates retain the body element, including its classes. Reconcile
    // the closed state too, or a former history overlay hides the new tab.
    await drawRootHistory(loaded);
    await installRootClickRouter(root);
  } catch (error) {
    setStatus(t('ui-panel.001'));
    await removeRootDrawer();
    fail('openRootInventory', error);
  }
}

export function matches(item) {
  const q = uiState.query.trim().toLocaleLowerCase();
  if (!q) return true;
  const hay = [
    item.name,
    item.id,
    item.itemType,
    item.displayRarity,
    item.rarity,
    Renderer.own(Renderer.rarityLabels, item.rarity),
    item.affinity,
    Renderer.own(Renderer.affinities, item.affinity)?.name,
    item.affinity2,
    Renderer.own(Renderer.affinities, item.affinity2)?.name,
    item.theme,
    Renderer.own(Renderer.crafts, item.theme)?.name,
    item.condition,
    Renderer.own(Renderer.conditionLabels, item.condition),
    item.school,
    item.kind,
    item.rank,
    item.threat,
    item.relation,
    item.relation ? relationLabel(item.relation) : '',
    item.status,
    item.trivia,
    item.description,
    item.outcome,
    item.growth
  ];
  for (const list of [item.effects, item.augments, item.moves, item.aliases, item.weaknesses, item.resistances]) {
    if (!Array.isArray(list)) continue;
    for (const one of list) {
      if (typeof one === 'string') hay.push(one);
      else if (one && typeof one === 'object') {
        hay.push(one.name, one.desc, one.description);
      }
    }
  }
  return hay.some((value) =>
    String(value || '')
      .toLocaleLowerCase()
      .includes(q)
  );
}

export async function drawInventory(loaded, tab = uiState.activeRootTab) {
  const root = document.querySelector('#itemx2-root');
  if (!root) return;
  uiState.activeRootTab = tab;
  uiState.rootOpen = true;
  root.className = `itemx2-root-drawer itemx2-frame itemx2-is-open itemx2-font-${loaded.fontScale || 'small'}${loaded.effectsLevel !== 'off' ? '' : ' itemx2-effects-off'}${SKIN_NAMES.includes(loaded.skin) ? ` itemx2-skin-${loaded.skin}` : ''}`;
  const frame = nativeElement(root);
  if (tab === 'bestiary' && loaded.encountersEnabled && !loaded.portraitThumbs) {
    loaded.portraitThumbs = await loadCodexPortraits(loaded.character, loaded.chat, loaded.codexSnapshot, loaded, true);
    if (uiState.activeRootTab !== tab || document.querySelector('#itemx2-root') !== root) return;
  }
  const parts = rootInventoryParts(loaded, true, tab);
  if (
    frameDrawn?.owner !== frame ||
    frameDrawn.key !== loaded.key ||
    !(await updateRootRegions(parts, loaded, frame))
  ) {
    root.innerHTML = parts.html;
    forgetDetailBodies();
    if (uiState.openEntity) await hydrateOpenDetail(loaded, tab);
    historyMarkup = managerMarkup = null;
  }
  frameDrawn = renderedRegions(frame, loaded, parts);
  await drawRootHistory(loaded);
  await installRootClickRouter(nativeElement(root));
}

export function reducedMotion() {
  return (
    typeof globalThis.matchMedia === 'function' && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export async function closeInventory({ immediate = false } = {}) {
  disarmPanel();
  uiState.panelOpen = false;
  frameDrawn = null;
  const panel = typeof document === 'undefined' ? null : document.querySelector('.itemx-panel');
  if (panel && !immediate && !reducedMotion()) {
    panel.classList.remove('itemx-plugin-panel-in');
    panel.classList.add('itemx-plugin-panel-out');
    await Promise.race([
      new Promise((resolve) => panel.addEventListener('animationend', resolve, { once: true })),
      delay(210)
    ]);
  }
  if (uiState.panelOpen) return;
  await host().hideContainer();
  uiState.allowDrawerOverSettings = false;
  invalidateHostSettingsVisibility();
  await syncHostSettingsVisibility();
}

export async function openInventory(tab = 'inventory') {
  if (tab === 'inventory') return openRootInventory();
  uiState.panelOpen = true;
  uiState.activeRootTab = tab;
  try {
    const loaded = await rebuildCurrent();
    if (!loaded) throw new Error('No active chat context');
    loaded.enabled = await isEnabled(loaded.character);
    Object.assign(loaded, await settingsFor(loaded.character));
    loaded.displayOverride = hasDisplayOverride(loaded.character);
    applyVisualSettings(loaded);
    // The stock API has one container mode. The fallback panel is bounded by
    // its own stylesheet inside that fullscreen iframe.
    document.head.innerHTML = fallbackDocumentHead({ classic: effectsPack() === 'classic' });
    document.body.innerHTML = '<div id="itemx2-root"></div>';
    await drawInventory(loaded, tab);
    await host().showContainer('fullscreen');
    const panel = document.querySelector('.itemx-panel');
    if (panel && uiState.panelOpen && !reducedMotion()) panel.classList.add('itemx-plugin-panel-in');
  } catch (error) {
    uiState.panelOpen = false;
    setStatus(t('ui-panel.001'));
    try {
      await host().hideContainer();
    } catch {}
    fail('openInventory', error);
  }
}

export async function syncRootFontScale(value) {
  const scale = FONT_SCALES.includes(value) ? value : 'small';
  const root = uiState.rootDrawer;
  if (root) {
    for (const one of FONT_SCALES) {
      try {
        await root.removeClass(`x-risu-itemx2-font-${one}`);
      } catch {}
    }
    try {
      await root.addClass(`x-risu-itemx2-font-${scale}`);
    } catch {}
  }
  if (mainDoc()) {
    try {
      const body = await mainDoc().querySelector('body');
      if (body) {
        for (const one of FONT_SCALES) await body.removeClass(BODY_CLASS.font(one));
        if (scale !== 'small') await body.addClass(BODY_CLASS.font(scale));
      }
    } catch {}
  }
  if (uiState.panelOpen && typeof document !== 'undefined') {
    const frame = document.querySelector('#itemx2-root');
    if (frame) {
      for (const one of FONT_SCALES) frame.classList.remove(`itemx2-font-${one}`);
      frame.classList.add(`itemx2-font-${scale}`);
    }
  }
}

// The host can rebuild its body and drop our drawer. With a mutation observer
// this is a slow safety net; without one it is how the drawer comes back.
export function armRemountWatchdog() {
  if (isUnloading()) return;
  const interval = hostObserver || !activeContextKey() ? 10000 : 1200;
  workQueue.clearTimer('remountTimer');
  workQueue.schedule(
    'remountTimer',
    () => {
      if (scrollActive()) return;
      if (!activeContextKey() || !hostObserver || workQueue.age('remount') >= 10000) return checkHostInventory();
    },
    interval,
    true
  );
}
