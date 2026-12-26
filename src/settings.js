/* Settings store. One plugin-storage document: global preferences plus one
 * normalized record per character. Callers change settings only through the
 * commands below; each change is announced on the `settings` event. */
import { emit } from './events.js';
import { host } from './host.js';
import { setDebugEnabled } from './kernel.js';

export const KEY = 'itemx:settings';
export const BADGE_POSITION_KEYS = ['lb', 'lm', 'lt', 'rb', 'rm', 'rt'];
export const FX_MODES = ['full', 'lite', 'off'];
export const SKIN_MODES = ['dark', 'frost', 'hanji'];
export const AUX_MODES = ['off', 'missing', 'always'];
export const RARITY_MODES = ['world', 'itemx'];
export const FONT_SCALES = ['small', 'medium', 'large'];
export const CARD_FX_MODES = ['prism', 'classic'];
export const CURRENCY_DISPLAY_MODES = ['grid', 'both', 'wallet'];
export const INVENTORY_VIEWS = ['grid', 'list'];
export const PROTOCOL_POSITIONS = ['tail', 'head'];
// The reader's own guidance for ITEMX records (like an author's note): plain text,
// trimmed and capped so a pasted wall of text cannot swell every request.
export const AUTHOR_NOTE_MAX = 1500;
const TEXT = Object.freeze({ text: AUTHOR_NOTE_MAX });
export const DOMAIN_KEYS = { items: 'itemsEnabled', skills: 'skillsEnabled', encounters: 'encountersEnabled' };
export const DISPLAY_KEYS = [
  'skin',
  'fontScale',
  'effectsLevel',
  'cardFx',
  'cardOpenLatest',
  'currencyDisplay',
  'inventoryView'
];

export const schema = Object.freeze({
  enabled: true,
  mainOutput: true,
  auxOutput: AUX_MODES,
  rarityMode: RARITY_MODES,
  itemsEnabled: true,
  skillsEnabled: true,
  encountersEnabled: true,
  debugEnabled: false,
  effectsLevel: FX_MODES,
  fontScale: FONT_SCALES,
  moduleAssetsEnabled: true,
  lorebookEncounterEnabled: false,
  autoPruneEnabled: true,
  skin: SKIN_MODES,
  cardFx: CARD_FX_MODES,
  cardOpenLatest: true,
  currencyDisplay: CURRENCY_DISPLAY_MODES,
  inventoryView: INVENTORY_VIEWS,
  protocolPosition: PROTOCOL_POSITIONS,
  authorNote: TEXT
});

const textValue = (value, max) => (typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim().slice(0, max) : '');

const normalizeField = (key, value) => {
  const rule = schema[key];
  return rule?.text
    ? textValue(value, rule.text)
    : Array.isArray(rule)
      ? rule.includes(value)
        ? value
        : rule[0]
      : typeof value === 'boolean'
        ? value
        : rule;
};

export function normalize(value = {}) {
  return Object.fromEntries(Object.keys(schema).map((key) => [key, normalizeField(key, value[key])]));
}

const DEFAULTS = Object.freeze(normalize({}));

function normalizeDisplay(value = {}) {
  return Object.fromEntries(DISPLAY_KEYS.map((key) => [key, normalizeField(key, value[key])]));
}

function hasLegacyDisplayOverride(raw) {
  if (!raw || typeof raw !== 'object') return false;
  return DISPLAY_KEYS.some((key) => key in raw && normalizeField(key, raw[key]) !== DEFAULTS[key]);
}

function isDisplayOverridden(raw) {
  if (typeof raw?.displayOverride === 'boolean') return raw.displayOverride;
  return hasLegacyDisplayOverride(raw);
}

function resolveCharacterSettings(doc, id) {
  const raw = doc.characters[id];
  const base = normalize(raw);
  const globalDisplay = normalizeDisplay(doc.global);
  if (raw?.displayOverride === true) return base;
  if (raw?.displayOverride === false) {
    for (const key of DISPLAY_KEYS) base[key] = globalDisplay[key];
    return base;
  }
  // Legacy records keep any non-default display values the reader saved per bot,
  // while untouched default fields inherit the global display preferences.
  for (const key of DISPLAY_KEYS) {
    if (!(raw && key in raw && normalizeField(key, raw[key]) !== DEFAULTS[key])) base[key] = globalDisplay[key];
  }
  return base;
}

async function readDocument() {
  const raw = await host().pluginStorage.getItem(KEY);
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (value == null) return { v: 1, global: { badgePosition: 'rm' }, characters: {} };
  if (value.v !== 1 || !value.global || !value.characters) throw new Error('Invalid ITEMX settings document');
  return value;
}

async function writeDocument(id, patch, { displayOverride = null } = {}) {
  const doc = await readDocument();
  if (id == null) {
    Object.assign(doc.global, patch);
  } else {
    const prev = doc.characters[id];
    const next = normalize({ ...prev, ...patch });
    if (typeof displayOverride === 'boolean') next.displayOverride = displayOverride;
    else if (typeof prev?.displayOverride === 'boolean') next.displayOverride = prev.displayOverride;
    else if (DISPLAY_KEYS.some((key) => key in patch)) next.displayOverride = true;
    doc.characters[id] = next;
  }
  await host().pluginStorage.setItem(KEY, JSON.stringify(doc));
  return doc;
}

const cache = new Map();
const overrideCache = new Map();
let activeSettingsId = null;
let badgePosition = 'rm';

export const settingsId = (character) => character?.chaId || 'unknown';
export const cachedSettings = (character) => cache.get(settingsId(character));
export const hasDisplayOverride = (character) => Boolean(overrideCache.get(settingsId(character)));

// Settings for one character; read once, then served from memory.
// Switching to another cached bot still refreshes debug state and visual sync.
export async function settingsFor(character, { refresh = false } = {}) {
  const id = settingsId(character);
  if (!refresh && cache.has(id)) {
    const cached = cache.get(id);
    if (activeSettingsId !== id) {
      activeSettingsId = id;
      setDebugEnabled(cached.debugEnabled);
      await emit('settings', { character, settings: { ...cached }, patch: null });
    }
    return { ...cached };
  }
  const document = await readDocument();
  const settings = resolveCharacterSettings(document, id);
  cache.set(id, settings);
  overrideCache.set(id, isDisplayOverridden(document.characters[id]));
  activeSettingsId = id;
  setDebugEnabled(settings.debugEnabled);
  await emit('settings', { character, settings: { ...settings }, patch: null });
  return { ...settings };
}

export async function isEnabled(character) {
  return (cachedSettings(character) || (await settingsFor(character))).enabled;
}

// The one write path. Validation belongs to the schema: an unknown value falls
// back to the field's default instead of being stored.
export async function changeSettings(character, patch) {
  const id = settingsId(character);
  const doc = await writeDocument(id, patch);
  const settings = resolveCharacterSettings(doc, id);
  cache.set(id, settings);
  overrideCache.set(id, isDisplayOverridden(doc.characters[id]));
  activeSettingsId = id;
  if ('debugEnabled' in patch) setDebugEnabled(settings.debugEnabled);
  await emit('settings', { character, settings: { ...settings }, patch });
  return { ...settings };
}

// Display preferences write to global defaults unless this bot opted into a per-bot override.
export async function changeDisplaySettings(character, patch) {
  const id = settingsId(character);
  const displayPatch = Object.fromEntries(
    Object.entries(patch || {})
      .filter(([key]) => DISPLAY_KEYS.includes(key))
      .map(([key, value]) => [key, normalizeField(key, value)])
  );
  const currentDoc = await readDocument();
  if (isDisplayOverridden(currentDoc.characters[id])) {
    const doc = await writeDocument(id, displayPatch, { displayOverride: true });
    const settings = resolveCharacterSettings(doc, id);
    cache.set(id, settings);
    overrideCache.set(id, true);
    activeSettingsId = id;
    await emit('settings', { character, settings: { ...settings }, patch: displayPatch });
    return { ...settings };
  }
  const doc = await writeDocument(null, displayPatch);
  // Global defaults changed, so every other cached bot must re-resolve on next read.
  cache.clear();
  const settings = resolveCharacterSettings(doc, id);
  cache.set(id, settings);
  overrideCache.set(id, false);
  activeSettingsId = id;
  await emit('settings', { character, settings: { ...settings }, patch: displayPatch });
  return { ...settings };
}

// Toggle per-bot display override on or off. Turning it off returns the bot to global defaults.
export async function setDisplayOverride(character, enabled) {
  const id = settingsId(character);
  const on = Boolean(enabled);
  const before = cachedSettings(character) || (await settingsFor(character));
  const currentDoc = await readDocument();
  const displayValues = on
    ? Object.fromEntries(DISPLAY_KEYS.map((key) => [key, before[key]]))
    : normalizeDisplay(currentDoc.global);
  const doc = await writeDocument(id, displayValues, { displayOverride: on });
  const settings = resolveCharacterSettings(doc, id);
  cache.set(id, settings);
  overrideCache.set(id, on);
  activeSettingsId = id;
  const patch = { displayOverride: on };
  for (const key of DISPLAY_KEYS) if (settings[key] !== before[key]) patch[key] = settings[key];
  await emit('settings', { character, settings: { ...settings }, patch });
  return { ...settings };
}

export const badgePositionSetting = () => badgePosition;

export async function loadBadgePosition() {
  const saved = (await readDocument()).global.badgePosition;
  if (BADGE_POSITION_KEYS.includes(saved)) badgePosition = saved;
  return badgePosition;
}

export async function setBadgePosition(value) {
  if (!BADGE_POSITION_KEYS.includes(value)) throw new Error('Invalid ITEMX badge position');
  badgePosition = value;
  await writeDocument(null, { badgePosition: value });
}
