/* Chat-body presentation: the display hook's card rendering, one-shot event
 * bursts, and the scroll governor that pauses card effects while the reader
 * scrolls. All state here is private to this module. */
import * as Core from '../engine/core.js';
import * as Renderer from '../render/renderer.js';
import { scrollActive, setScrollActive } from '../activity.js';
import { assistantMessageIndex, eventValueKey } from '../aux.js';
import { isUnloading } from '../connection.js';
import { emit } from '../events.js';
import { debugRecord, workQueue } from '../kernel.js';
import { anchorPayload, displayProjection } from '../ledger.js';
import { createLru } from '../lru.js';
import { inlinePortraitImages } from '../portraits.js';
import { codexInlineEventHtml } from '../render/codex-cards.js';
import { activeContextKey, currentLatestKeys } from '../session.js';
import { CARD_FX_MODES, FONT_SCALES, FX_MODES, SKIN_MODES } from '../settings.js';
import { ANCHOR_RE, anchorKeys, hasAnchor, messageKeys, stripTransport } from '../store/anchors.js';
import { hasRawTransport } from '../transport.js';
import { findAppraisalLines } from './appraisal-line.js';
import { BODY_CLASS, ITEMX_CHIP_STYLE, SKIN_NAMES, mainDoc, mainStyleInstalled, syncClassicStyle } from './style.js';
import { uiState } from './view-state.js';

const bursts = new Map();
const burstSeen = new Set();
const burstOwners = new Set();
// Rendered card HTML by anchor key and motion level.
const markerHtmlCache = createLru(64);
let bodyFxClassOwner = null;
let bodyFxEventIds = [];
let bodyFxSawScroll = false;
let fxMotion = 'full';
let visualEffectsEnabled = true;
let visualSkin = 'dark';
let visualFontScale = 'small';
let cardFx = 'prism';
let cardOpenLatest = false;

export const effectsMotion = () => fxMotion;
export const effectsSkin = () => visualSkin;
export const effectsEnabled = () => visualEffectsEnabled;
export const effectsPack = () => cardFx;
export const effectsFontScale = () => visualFontScale;

// Settings of the active bot decide the effect level and skin of chat cards.
export function applyVisualSettings(settings, patch = null) {
  const prevFx = visualEffectsEnabled;
  const prevSkin = visualSkin;
  const prevFont = visualFontScale;
  const prevPack = cardFx;
  fxMotion = FX_MODES.includes(settings.effectsLevel) ? settings.effectsLevel : 'full';
  visualEffectsEnabled = fxMotion !== 'off';
  visualSkin = SKIN_MODES.includes(settings.skin) ? settings.skin : 'dark';
  visualFontScale = FONT_SCALES.includes(settings.fontScale) ? settings.fontScale : 'small';
  cardFx = CARD_FX_MODES.includes(settings.cardFx) ? settings.cardFx : 'prism';
  cardOpenLatest = settings.cardOpenLatest === true;
  if (patch && ['effectsLevel', 'cardFx', 'cardOpenLatest'].some((key) => key in patch)) markerHtmlCache.clear();
  if (cardFx !== prevPack) void syncClassicStyle(cardFx === 'classic');
  if (!patch && (prevFx !== visualEffectsEnabled || prevSkin !== visualSkin || prevFont !== visualFontScale)) {
    markerHtmlCache.clear();
    void syncMainEffectsState();
  }
}

// Armed or committed bursts not yet played.
export const pendingBurstCount = () => bursts.size;
export const markerHtmlCacheSize = () => markerHtmlCache.size;

export function clearMarkerHtmlCache() {
  markerHtmlCache.clear();
}

const payloadDomain = (payload) =>
  payload.domain === 'item' || !payload.event?.domain ? 'item' : payload.event.domain;

export function decorateInlineEvent(html, payload, domain, key) {
  const kind = Renderer.eventKind(payload, domain);
  if (!kind || !html) return html;
  const burst = `<span class="itemx2-event-burst itemx2-burst-${kind}" aria-hidden="true"></span>`;
  // A <details> card hides everything but its summary while folded, so the
  // burst goes inside the summary there.
  if (html.startsWith('<details'))
    return html
      .replace(/^<details([^>]*)>/, (opening) => opening.replace(/>$/, ` x-itemx2-event="${key}">`))
      .replace(/<summary class="ixp-hero">/, (summary) => summary + burst);
  return html.replace(/^<(article|section)([^>]*)>/, (opening) =>
    opening.replace(/>$/, ` x-itemx2-event="${key}">${burst}`)
  );
}

// Anchors of a response being generated: their cards may play a one-shot
// burst once the response is committed.
export function armEventBursts(keys) {
  if (!visualEffectsEnabled || isUnloading()) return;
  for (const [key, candidate] of bursts) if (candidate.expires < Date.now()) bursts.delete(key);
  for (const key of keys || []) {
    const payload = anchorPayload(key);
    if (!payload || !Renderer.eventKind(payload, payloadDomain(payload))) continue;
    if (burstSeen.has(key) || bursts.has(key)) continue;
    if (bursts.size >= 8) break;
    bursts.set(key, { expires: Date.now() + 30000, committed: false });
  }
}

export function burstTimer(fn, ms) {
  return workQueue.later('burst', fn, ms);
}

export function commitEventBursts(chat) {
  if (!bursts.size || chat?.isStreaming) return;
  const message = chat?.message?.[assistantMessageIndex(chat)];
  if (!message || message.isStreaming || message.bgContinue) return;
  let activated = false;
  for (const key of messageKeys(message)) {
    const candidate = bursts.get(key);
    if (!candidate || candidate.committed || candidate.expires < Date.now()) continue;
    candidate.committed = true;
    candidate.expires = Date.now() + 3000;
    activated = true;
  }
  if (activated) for (const delayMs of [0, 350, 1000]) burstTimer(flushEventBursts, delayMs);
}

export async function flushEventBursts() {
  if (isUnloading() || !mainDoc() || scrollActive() || !bursts.size) return;

  const key = activeContextKey();
  try {
    let played = 0;
    for (const [id, candidate] of bursts) {
      if (candidate.expires < Date.now() || !visualEffectsEnabled) {
        bursts.delete(id);
        continue;
      }
      if (!candidate.committed || played >= 2) continue;
      const element = await mainDoc().querySelector(`[x-itemx2-event="${id}"]`);
      if (isUnloading() || key !== activeContextKey()) return;
      if (!element) continue;
      // Consume before mutating DOM. Re-rendered markup never contains this class.
      bursts.delete(id);
      burstSeen.add(id);
      while (burstSeen.size > 256) burstSeen.delete(burstSeen.values().next().value);
      burstOwners.add(element);
      await element.addClass('x-risu-itemx2-burst-active');
      if (isUnloading() || key !== activeContextKey()) {
        await element.removeClass('x-risu-itemx2-burst-active');
        burstOwners.delete(element);
        return;
      }
      played++;
      burstTimer(async () => {
        try {
          await element.removeClass('x-risu-itemx2-burst-active');
        } catch {}
        burstOwners.delete(element);
      }, 1350);
    }
  } catch (error) {
    debugRecord('event burst', error?.message || String(error));
  }
}

export function clearEventBursts() {
  workQueue.clearGroup('burst');
  bursts.clear();
  for (const element of burstOwners) void element.removeClass('x-risu-itemx2-burst-active').catch(() => {});
  burstOwners.clear();
}

// The anchors of one message with their payloads, minus the display-only
// repeats: a card identical to the previous card of the same entity, and an
// item card directly followed by a newer card of the same item. Never deletes
// ledger events: A -> B -> A remains three states.
function visibleAnchors(source, loaded) {
  const rows = [...source.matchAll(ANCHOR_RE)].map((match) => ({
    key: match[1],
    start: match.index,
    end: match.index + match[0].length,
    payload: anchorPayload(match[1], loaded)
  }));
  const last = new Map();
  for (const row of rows) {
    const view = row.payload?.view;
    if (!view?.id) continue;
    const entity = `${payloadDomain(row.payload)}:${view.id}`;
    const signature = eventValueKey(view);
    row.hidden = last.get(entity) === signature;
    last.set(entity, signature);
  }
  const shown = rows.filter((row) => !row.hidden);
  for (let index = 0; index < shown.length - 1; index += 1) {
    const current = shown[index],
      next = shown[index + 1];
    if (payloadDomain(current.payload || {}) !== 'item' || payloadDomain(next.payload || {}) !== 'item') continue;
    if (
      current.payload?.view?.id &&
      current.payload.view.id === next.payload?.view?.id &&
      !source.slice(current.end, next.start).trim()
    )
      current.hidden = true;
  }
  return rows;
}

// Item cards start folded; the newest response's cards open when the bot's
// "open latest" switch is on.
function renderItemCard(key, payload, motion, open) {
  const cacheKey = `${key}:${motion}:${cardFx}:${open ? 1 : 0}`;
  const cached = markerHtmlCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const html = decorateInlineEvent(
    Renderer.renderMarkerPayload(payload, { inline: true, motion, fx: cardFx, fold: !open }),
    payload,
    'item',
    key
  );
  markerHtmlCache.set(cacheKey, html);
  return html;
}

// Skill and encounter cards are pure functions of their payload, motion, fold
// and portrait; the key carries all of them in full, so a hit is always the same HTML.
function renderCodexCard(key, payload, motion, open, portrait) {
  const cacheKey = `c:${key}:${motion}:${open ? 1 : 0}:${portrait}:${JSON.stringify(payload)}`;
  const cached = markerHtmlCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const html = decorateInlineEvent(
    codexInlineEventHtml(payload, { motion, open, portrait }),
    payload,
    payload.event?.domain,
    key
  );
  markerHtmlCache.set(cacheKey, html);
  return html;
}

// A stored message can still hold raw model tags: another script's setChat
// (an Aux image pass, a module's onOutput rewrite) may write back the text it
// read before ITEMX anchored it, until the catch-up anchors it again. The
// reader never sees transport; the cards appear once the anchors are back.
function hideRawTransport(source) {
  if (!hasRawTransport(source)) return source;
  return stripTransport(source).replace(/\[(?:itemx|아이템)\s*:[^\]\r\n]{0,2048}\]/gi, '');
}

// The display hook. Anchors become cards from the
// loaded ledger, which is awaited once per chat. An anchor nothing resolves
// renders as nothing.
export async function displayHandler(content) {
  const source = hideRawTransport(Core.stripInventoryEcho(content));
  if (!hasAnchor(source)) return source;
  const loaded = await displayProjection(anchorKeys(source));
  const rows = visibleAnchors(source, loaded);
  const latest = currentLatestKeys();
  const isLatest = (key) => !latest.size || latest.has(key);
  const motion = (key) => (fxMotion === 'off' ? 'off' : isLatest(key) ? 'lite' : 'off');
  const monsters = rows
    .map((row) => row.payload)
    .filter((payload) => payload?.event?.domain === 'monster')
    .map((payload) => payload.view || payload.event.entity)
    .filter((entity) => entity?.id);
  // Display hooks must never call back into the host for portraits: a host
  // render may be waiting for this callback.
  const portraits = monsters.length ? inlinePortraitImages(monsters, activeContextKey()) : {};
  // Without our stylesheet in the host document (no main-document access) a
  // full card would need its ~80 KB stylesheet inline in every message; a
  // compact chip with a few hundred bytes of style stands in instead.
  const full = mainStyleInstalled();
  // The narrative's appraisal line of an item becomes a system window; its card
  // then stays folded, the window already shows what the card would.
  const appraisals = full
    ? findAppraisalLines(
        source,
        rows.filter((row) => !row.hidden && row.payload && payloadDomain(row.payload) === 'item'),
        (row) => row.payload.view?.name || row.payload.event?.item?.name || ''
      )
    : [];
  const appraised = new Set(appraisals.map((one) => one.key));
  const pieces = [...rows, ...appraisals.map((one) => ({ ...one, appraisal: true }))].sort((a, b) => a.start - b.start);
  let chips = false,
    cursor = 0,
    rendered = '';
  for (const row of pieces) {
    rendered += source.slice(cursor, row.start);
    cursor = row.end;
    if (row.appraisal) {
      rendered += row.html;
      continue;
    }
    const payload = row.payload;
    if (row.hidden || !payload) continue;
    const item = payloadDomain(payload) === 'item';
    // Encounter and skill cards stay with the newest response only.
    if (!item && latest.size && !latest.has(row.key)) continue;
    const html = !full
      ? ''
      : item
        ? renderItemCard(
            row.key,
            payload,
            motion(row.key),
            cardOpenLatest && isLatest(row.key) && !appraised.has(row.key)
          )
        : renderCodexCard(
            row.key,
            payload,
            motion(row.key),
            cardOpenLatest && isLatest(row.key),
            portraits[payload.view?.id || payload.event?.entity?.id] || ''
          );
    if (html) {
      rendered += html;
      continue;
    }
    const entity = payload.view || payload.event?.item || payload.event?.entity;
    if (!entity || (full && !item)) continue;
    const glyph = item
      ? Core.resolveItemEmoji(entity)
      : entity.glyph || (payload.event?.domain === 'skill' ? '✨' : '⚔️');
    rendered += `<span class="itemx-event-chip">${Core.esc(glyph)} ${Core.esc(entity.name || entity.id)}</span>`;
    chips = true;
  }
  rendered += source.slice(cursor);
  return chips && !full ? `<style>${ITEMX_CHIP_STYLE}</style>${rendered}` : rendered;
}

// FX timers must run even while a queued host/model operation is suspended.
// Their callbacks only change presentation; heavy work stays in the queue.
let scrollStartTimer = null,
  scrollStopTimer = null,
  scrollArmedAt = 0;
export function clearScrollTimers() {
  if (scrollStartTimer) globalThis.clearTimeout(scrollStartTimer);
  if (scrollStopTimer) globalThis.clearTimeout(scrollStopTimer);
  scrollStartTimer = scrollStopTimer = null;
}

// Drops an active scroll pause at once: context switch, resume and unload.
export async function resetScrollEffects() {
  clearScrollTimers();
  const wasActive = scrollActive();
  setScrollActive(false);
  bodyFxSawScroll = false;
  if (wasActive && bodyFxClassOwner) {
    try {
      await bodyFxClassOwner.removeClass(BODY_CLASS.scrolling);
    } catch {}
  }
}

// The output window opened or closed. Cards stay as rendered; only their
// motion pauses while the host repaints the streaming message.
export function outputWindowChanged(active) {
  if (isUnloading() && active) return;
  if (bodyFxClassOwner) {
    const owner = bodyFxClassOwner;
    void (active ? owner.addClass(BODY_CLASS.streaming) : owner.removeClass(BODY_CLASS.streaming)).catch(() => {});
  }
  if (!active) void emit('output-idle');
}

export function forgetBodyEffectOwner() {
  bodyFxClassOwner = null;
}

export function beginBodyScrollEffects() {
  if (isUnloading()) return;
  bodyFxSawScroll = false;
  if (scrollStartTimer) globalThis.clearTimeout(scrollStartTimer);
  scrollStartTimer = globalThis.setTimeout(() => {
    scrollStartTimer = null;
    activateBodyScrollEffects();
  }, 80);
}

export function activateBodyScrollEffects() {
  if (isUnloading()) return;
  if (scrollActive() || !bodyFxClassOwner) return;
  setScrollActive(true);
  void bodyFxClassOwner.addClass(BODY_CLASS.scrolling).catch(() => {});
}

export function continueBodyScrollEffects() {
  if (isUnloading()) return;
  bodyFxSawScroll = true;
  // Scroll fires continuously. Re-arming the stop timer on every event is the
  // only work this path may do, and even that is throttled: once armed, a
  // further event within the window changes nothing.
  const now = Date.now();
  if (now - scrollArmedAt < 60 && scrollStopTimer) return;
  scrollArmedAt = now;
  // A real scroll event confirms movement. Waiting another 80 ms can miss
  // short wheel/programmatic increments whose scrollend arrives immediately.
  if (scrollStartTimer) globalThis.clearTimeout(scrollStartTimer);
  scrollStartTimer = null;
  activateBodyScrollEffects();
  endBodyScrollEffects(220, true);
}

export function endBodyScrollEffects(delayMs = 0, continuing = false) {
  if (isUnloading()) return;
  // Continued scrolling must retain the initial debounce; release cancels it.
  if (!continuing && scrollStartTimer) {
    globalThis.clearTimeout(scrollStartTimer);
    scrollStartTimer = null;
  }
  if (scrollStopTimer) globalThis.clearTimeout(scrollStopTimer);
  scrollStopTimer = globalThis.setTimeout(() => {
    scrollStopTimer = null;
    if (!scrollActive()) return;
    setScrollActive(false);
    if (bodyFxClassOwner) void bodyFxClassOwner.removeClass(BODY_CLASS.scrolling).catch(() => {});
    void emit('scroll-idle');
    workQueue.wake();
  }, delayMs);
}

export async function removeBodyEffectGovernor() {
  const owner = bodyFxEventIds[0]?.owner;
  if (owner)
    for (const binding of bodyFxEventIds) {
      try {
        await owner.removeEventListener(binding.type, binding.id, true);
      } catch (error) {
        debugRecord('body effect listener remove', error?.message || String(error));
      }
    }
  bodyFxEventIds = [];
}

export async function installBodyEffectGovernor() {
  if (!mainDoc()) return;
  try {
    const body = await mainDoc().querySelector('body');
    if (!body) return;
    // RisuAI renders one .chattext per message, so querySelector would only
    // ever reach the first one and leave every later card animating. The class
    // goes on body and the rules descend into .chattext from there. That is
    // only safe because suppression now pauses animation and nothing else; the
    // compositing properties that made this scope blink are gone.
    bodyFxClassOwner = body;
    if (bodyFxEventIds[0]?.owner) {
      try {
        if (await bodyFxEventIds[0]?.owner.getParent()) return;
      } catch {}
      await removeBodyEffectGovernor();
    }
    const bindings = [
      ['pointerdown', beginBodyScrollEffects],
      ['scroll', continueBodyScrollEffects],
      ['pointerup', () => endBodyScrollEffects(bodyFxSawScroll ? 220 : 40)],
      ['pointercancel', () => endBodyScrollEffects(bodyFxSawScroll ? 220 : 40)],
      ['scrollend', () => endBodyScrollEffects(40)]
    ];
    for (const [type, handler] of bindings) {
      // Bound directly: entry() would push every scroll event through the
      // work queue, which is the cost this governor exists to avoid.
      const id = await body.addEventListener(type, handler, true);
      bodyFxEventIds.push({ owner: body, type, id });
    }
  } catch (error) {
    debugRecord('body effect governor install', error?.message || String(error));
  }
}

// Effect level, skin and font classes on both the host body (chat cards) and
// the open drawer / iframe fallback so live setting switches update both at once.
export async function syncMainEffectsState() {
  try {
    if (uiState.panelOpen && typeof document !== 'undefined') {
      const frameRoot = document.querySelector('#itemx2-root');
      if (frameRoot) {
        frameRoot.classList.toggle('itemx2-effects-off', !visualEffectsEnabled);
        for (const name of SKIN_NAMES) frameRoot.classList.toggle(`itemx2-skin-${name}`, visualSkin === name);
        for (const scale of FONT_SCALES) frameRoot.classList.toggle(`itemx2-font-${scale}`, visualFontScale === scale);
      }
    }
    const drawer = uiState.rootDrawer;
    if (drawer) {
      if (visualEffectsEnabled) await drawer.removeClass('x-risu-itemx2-effects-off');
      else await drawer.addClass('x-risu-itemx2-effects-off');
      for (const name of SKIN_NAMES) {
        if (visualSkin === name) await drawer.addClass(`x-risu-itemx2-skin-${name}`);
        else await drawer.removeClass(`x-risu-itemx2-skin-${name}`);
      }
      for (const scale of FONT_SCALES) {
        if (visualFontScale === scale) await drawer.addClass(`x-risu-itemx2-font-${scale}`);
        else await drawer.removeClass(`x-risu-itemx2-font-${scale}`);
      }
    }
    const root = mainDoc();
    if (!root) return;
    const body = await root.querySelector('body');
    if (body) {
      if (visualEffectsEnabled) await body.removeClass(BODY_CLASS.effectsOff);
      else await body.addClass(BODY_CLASS.effectsOff);
      for (const name of SKIN_NAMES) {
        if (visualSkin === name) await body.addClass(BODY_CLASS.skin(name));
        else await body.removeClass(BODY_CLASS.skin(name));
      }
      for (const scale of FONT_SCALES) {
        if (visualFontScale === scale && scale !== 'small') await body.addClass(BODY_CLASS.font(scale));
        else await body.removeClass(BODY_CLASS.font(scale));
      }
    }
    await syncClassicStyle(cardFx === 'classic');
  } catch (error) {
    debugRecord('effect setting sync', error?.message || String(error));
  }
}
