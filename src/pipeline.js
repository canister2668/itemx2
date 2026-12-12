/* Model pipeline: request protocol injection, output anchoring and the commit
 * of a finished response into the ledger document. Emits `chat-synced` for
 * the UI to follow. */
import * as Codex from './engine/codex.js';
import * as Core from './engine/core.js';
import * as EntityHistory from './engine/history.js';
import { markOutputFlush, scrollActive } from './activity.js';
import {
  assistantMessageIndex,
  automaticAuxReady,
  automaticAuxSettled,
  auxActive,
  recoverAuxiliaryOutputNow
} from './aux.js';
import { context } from './chat-io.js';
import { ITEMX_AUX_AUTO_ATTEMPTS, ITEMX_AUX_SETTLE_MS } from './config.js';
import { hookState, isUnloading } from './connection.js';
import { emit } from './events.js';
import { t } from './i18n.js';
import { debugRecord, dispatch, fail, workQueue } from './kernel.js';
import {
  cachedOrRebuildCurrent,
  commitRecords,
  parseBaseline,
  rebuildCurrent,
  stampFrom,
  writeDocument
} from './ledger.js';
import { enrichLore, scanLorebookEncounters } from './lore-sync.js';
import { encounterEntities, modulePortraitAssets, prepareInlinePortraits } from './portraits.js';
import {
  activeContextKey,
  addPending,
  cachedLoaded,
  currentGeneration,
  currentLatestKeys,
  dropPending,
  freshLoaded,
  pendingEntries,
  pendingRecord,
  setPendingOwner,
  setLatestKeys
} from './session.js';
import { cachedSettings, isEnabled, settingsFor } from './settings.js';
import { setStatus } from './status.js';
import { anchorKeys, messageKeys, requestText, stripTransport } from './store/anchors.js';
import { readDocument } from './store/document.js';
import { forgetStoredPending, restoreStoredPending, storePending } from './pending-store.js';
import { fold, stampStart } from './store/replay.js';
import {
  anchorize,
  enabledCodexDomains,
  hasRawTransport,
  itemxDisabled,
  protocolForSettings,
  protocolParts,
  requestSafeText
} from './transport.js';

export function mainRequestType(type) {
  return !/(translate|emotion|memory|otherax|aux|submodel|image|tts)/i.test(String(type || ''));
}

export const PROTOCOL_NAME = 'ITEMX_2_PROTOCOL';

export function requestEndsWithModelTurn(messages) {
  if (!Array.isArray(messages) || !messages.length) return false;
  const last = messages[messages.length - 1] || {};
  const role = String(last.role || '').trim();
  // Risu's Google formatter handles multimodal messages before its normal
  // role switch and maps every non-user multimodal turn to Gemini `model`.
  if (Array.isArray(last.multimodals) && last.multimodals.length > 0) {
    return !/^(?:user|human)$/i.test(role);
  }
  return /^(?:assistant|model|char)$/i.test(role);
}

// `head` puts the protocol before the whole prompt, as before 2.6.8. Its
// inventory snapshot changes every turn, so a head block breaks the provider
// prompt cache for everything after it. `tail` puts a block right before the
// latest user turn: the history prefix stays byte-identical between turns and
// remains cacheable, while post-history instructions and the user turn keep
// their places at the end. The default layout (injectSplitProtocol) uses it
// for the per-turn state only.
export function injectRequestProtocol(messages, instruction, position = 'tail') {
  const protocol = { role: 'system', content: instruction, name: PROTOCOL_NAME };
  // Risu's Google formatter converts a non-leading system turn following a
  // model turn into a user turn. This preserves continuation semantics while
  // satisfying Gemini's requirement that requests never end with model.
  if (requestEndsWithModelTurn(messages)) return [...messages, protocol];
  if (position === 'head') return [protocol, ...messages];
  let index = messages.length - 1;
  while (index >= 0 && !/^(?:user|human)$/i.test(String(messages[index]?.role || ''))) index -= 1;
  if (index < 0) return [...messages, protocol];
  return [...messages.slice(0, index), protocol, ...messages.slice(index)];
}

// The default request layout. The rules depend only on the bot's settings and
// go first, so they join the provider's cached prefix instead of being billed
// in full every turn; the per-turn state (inventory, active context, the
// scene's portrait list) goes right before the latest user turn as in `tail`.
// A continuation (the request ends on a model turn) takes the state block at
// the end, as injectRequestProtocol does. The rules follow a leading system
// message instead of displacing it: Risu's Google formatter makes only the
// first message the system instruction.
export function injectSplitProtocol(messages, rules, state) {
  const placed = state ? injectRequestProtocol(messages, state, 'tail') : [...messages];
  if (!rules) return placed;
  const at = placed[0]?.role === 'system' && placed[0]?.name !== PROTOCOL_NAME ? 1 : 0;
  return [...placed.slice(0, at), { role: 'system', content: rules, name: PROTOCOL_NAME }, ...placed.slice(at)];
}

// Seed of the anchor keys of the response being generated in `loaded`'s chat:
// the triggering user message, stable for every flush and hook pass of one
// response, including a pass the host runs again after the commit. A reroll
// gets fresh keys because the committed ones no longer stand in any message.
function turnSeed(loaded) {
  const messages = loaded.chat?.message || [];
  let user = '';
  for (let index = messages.length - 1; index >= 0 && !user; index -= 1)
    if (/^(?:user|human)$/i.test(String(messages[index]?.role || ''))) user = messages[index].chatId || `u${index}`;
  return `${loaded.key}|${user}`;
}

function liveAnchorIn(chat) {
  return (key, row) => {
    const owner = (chat?.message || []).find((message) => message?.chatId && message.chatId === row.c);
    return Boolean(owner && messageKeys(owner).includes(key));
  };
}

export function scheduleLegacyCommitRecovery(confirm = false) {
  if (auxActive() > 0) return;
  workQueue.clearTimer('legacyCommitTimer');
  workQueue.schedule(
    'legacyCommitTimer',
    async () => {
      try {
        await catchUpLatestOutput({ syncUi: false });
        await syncAfterCommit();
        if (!confirm && auxActive() === 0) scheduleLegacyCommitRecovery(true);
      } catch (error) {
        fail('legacy commit recovery', error);
      }
    },
    1800,
    false
  );
}

// Card anchors this response was given but no longer carries, when it still
// carries others: proof it is the same response, edited after ITEMX anchored
// it (typically by another output-rewriting plugin). Without a surviving
// anchor identity is uncertain (reroll, deletion), so nothing is reported.
// Diagnostic only: no repair, no write, no model call.
const reportedAnchorLoss = new Set();
export function lostAnchors(chatKey, source, latest = currentLatestKeys()) {
  const ours = [...latest].filter((key) => pendingRecord(key)?.chatKey === chatKey);
  const present = new Set(anchorKeys(source));
  if (!ours.some((key) => present.has(key))) return [];
  return ours.filter((key) => !present.has(key));
}

// Pending records of earlier messages that never reached the document: their
// commit failed (in this session, or restored after a reload) or was skipped
// (an auxiliary call in flight, scrolling, the next reply already streaming)
// and a later reply committed first. A record is an orphan while its anchor
// still stands in one of the newest messages; only that short window is read,
// so a long chat is never scanned and an anchor further back is left alone.
const ORPHAN_WINDOW = 24;
function orphanPending(ctx, latestIndex, own = []) {
  const waiting = new Set(pendingEntries(ctx.key).map(([key]) => key));
  for (const key of own) waiting.delete(key);
  if (!waiting.size) return [];
  const messages = ctx.chat.message || [];
  const rows = [];
  for (
    let index = messages.length - 1;
    index >= Math.max(0, messages.length - ORPHAN_WINDOW) && waiting.size;
    index -= 1
  ) {
    if (index === latestIndex) continue;
    for (const key of messageKeys(messages[index])) if (waiting.delete(key)) rows.push({ key, index });
  }
  return rows;
}

// Consecutive failed commits per chat; the user is told once per chat until
// a commit lands again.
const commitFailures = new Map();

// Commits the latest response: its anchors whose parsed records are pending
// become document events owned by the message, and raw tags the output hook
// never saw are anchored now. One write, lore enrichment included.
export async function commitLatestOutput(ctx) {
  const index = assistantMessageIndex(ctx.chat);
  if (index < 0) return { ctx, index, changed: false };
  await restoreStoredPending(ctx.key);
  const source = Core.messageText(ctx.chat.message[index]);
  const pending = anchorKeys(source).filter((key) => pendingRecord(key)?.chatKey === ctx.key);
  const lost = lostAnchors(ctx.key, source);
  if (lost.length && !reportedAnchorLoss.has(lost.join())) {
    reportedAnchorLoss.add(lost.join());
    debugRecord('anchor changed', { lost: lost.length, kept: pending.length });
    setStatus(t('pipeline.anchor-changed', lost.length));
    void emit('notify', { message: t('pipeline.anchor-changed', lost.length), tone: 'error' });
  }
  const raw = hasRawTransport(source);
  const orphans = orphanPending(ctx, index, anchorKeys(source));
  // Without new cards the pass may still owe the chat its state entries: a
  // chat from before them, or entries a reroll or deletion left behind.
  const restamp = pending.length || raw || orphans.length ? -1 : stampStart(ctx.chat, readDocument(ctx.chat));
  if (!pending.length && !raw && !orphans.length && restamp < 0) return { ctx, index, changed: false };
  const settings = await settingsFor(ctx.character);
  let events = 0,
    errors = 0,
    landed = [],
    repaired = raw;
  let result;
  try {
    result = await writeDocument(ctx, async (doc, latest) => {
      const message = latest.message?.[index];
      if (Core.messageText(message) !== source) return false;
      if (restamp >= 0) return stampFrom(doc, latest, restamp) ? {} : false;
      // An orphan lands only while its anchor still stands in its message.
      const orphanRows = orphans.filter(
        (row) => !doc.events[row.key] && messageKeys(latest.message?.[row.index]).includes(row.key)
      );
      for (const row of orphanRows) {
        const owner = latest.message[row.index];
        commitRecords(
          doc,
          [{ key: row.key, ...pendingRecord(row.key) }],
          typeof owner?.chatId === 'string' ? owner.chatId : ''
        );
      }
      const chatId = typeof message?.chatId === 'string' ? message.chatId : '';
      const fresh = pending.filter((key) => !doc.events[key]);
      commitRecords(
        doc,
        fresh.map((key) => ({ key, ...pendingRecord(key) })),
        chatId
      );
      // Orphans another write already landed are done too.
      landed = [...orphans.map((row) => row.key), ...fresh];
      let text = source;
      if (raw) {
        const state = fold(latest, doc, { upTo: index });
        const anchored = anchorize(source, {
          state: { registry: state.item.registry, codex: state.codex },
          settings,
          seed: `${ctx.key}|${index}|repair|${doc.seq}`,
          doc
        });
        commitRecords(doc, anchored.records, chatId);
        text = anchored.content;
        events = anchored.events;
        errors = anchored.errors;
        // Raw-looking text the parsers left as it is, with nothing else to
        // commit: no write, apart from state entries the chat is still owed.
        if (text === source && !anchored.records.length && !pending.length && !orphans.length) {
          repaired = false;
          const start = stampStart(latest, doc);
          return start >= 0 && stampFrom(doc, latest, start) ? {} : false;
        }
      }
      const field = typeof message.data === 'string' ? 'data' : 'content';
      const chat =
        text === source
          ? latest
          : { ...latest, message: latest.message.map((one, at) => (at === index ? { ...one, [field]: text } : one)) };
      stampFrom(doc, chat, Math.min(index, ...orphanRows.map((row) => row.index)));
      await enrichLore(ctx, doc, chat);
      return { chat };
    });
  } catch (error) {
    // Keep what was parsed, with the message that owns it: memory alone does
    // not survive a reload.
    const owner = ctx.chat.message?.[index]?.chatId;
    if (typeof owner === 'string' && owner) setPendingOwner(pending, owner);
    const keys = [...pending, ...orphans.map((row) => row.key)];
    await storePending(ctx.key, keys).catch((storeError) => debugRecord('pending store write', storeError?.message));
    const failures = (commitFailures.get(ctx.key) || 0) + 1;
    commitFailures.set(ctx.key, failures);
    if (failures === 1 && keys.length) {
      const message = t('pipeline.commit-failed', keys.length);
      setStatus(message);
      void emit('notify', { message, tone: 'error' });
    }
    throw error;
  }
  if (!result) return { ctx, index, changed: false };
  commitFailures.delete(ctx.key);
  dropPending([...pending, ...landed]);
  await forgetStoredPending(ctx.key, [...pending, ...landed]).catch((error) =>
    debugRecord('pending store forget', error?.message)
  );
  const stillActive = activeContextKey() === ctx.key;
  if (stillActive) {
    workQueue.remember('host-settling', ctx.key);
    void emit('data-reset');
    if (repaired) setStatus(errors ? t('pipeline.010', errors) : t('pipeline.009', events));
  }
  debugRecord('commit output', {
    committed: pending.length,
    orphans: landed.length - pending.length,
    repaired,
    events,
    errors
  });
  return { ctx: { ...ctx, chat: result.chat }, index, changed: true };
}

// Every pass that reached the model counts toward the retry limit, whether it
// failed or lost its write; a race before any model call is tried again soon.
export const auxVerdict = (result) =>
  result.status === 'ok' || result.status === 'skip' ? true : result.called ? false : 'retry';

// The idle watchdog reads the whole chat and parses the whole ledger, so it
// runs only when something may have changed since the last pass that found
// nothing left to do: an output flush, the host's commit listener, another
// chat, a new projection (any rebuild or write), or changed settings. The
// first tick after load always runs.
let catchUpDirty = true;
let catchUpSeen = { key: null, generation: -1, loaded: null, character: null, settings: null };
export function markCatchUpDirty() {
  catchUpDirty = true;
}
export function catchUpPending() {
  if (catchUpDirty || catchUpSeen.key !== activeContextKey()) return true;
  if (catchUpSeen.generation !== currentGeneration() || catchUpSeen.loaded !== cachedLoaded()) return true;
  return Boolean(catchUpSeen.character) && cachedSettings(catchUpSeen.character) !== catchUpSeen.settings;
}

export async function catchUpLatestOutput(options) {
  catchUpDirty = false;
  const seen = { key: activeContextKey(), character: null };
  let settled = false;
  try {
    settled = (await catchUpPass(options || {}, seen)) === true;
  } finally {
    if (settled)
      catchUpSeen = {
        ...seen,
        generation: currentGeneration(),
        loaded: cachedLoaded(),
        settings: seen.character ? cachedSettings(seen.character) : null
      };
    else catchUpDirty = true;
  }
}

// Returns true when the pass left nothing for a later tick: no card of the
// latest response waiting, no raw tag standing, the auxiliary pass settled.
async function catchUpPass({ syncUi = true }, seen) {
  if (!activeContextKey()) return true;
  if (auxActive() > 0 || scrollActive()) return false;
  let ctx = await context();
  if (!ctx) return false;
  seen.character = ctx.character;
  if (!(await isEnabled(ctx.character))) return true;
  const index = assistantMessageIndex(ctx.chat);
  if (index < 0) return true;
  const source = Core.messageText(ctx.chat.message[index]);
  if (!automaticAuxReady(ctx.chat, index, source)) return false;
  // The finished response is committed at once; only the auxiliary pass waits
  // for the text to settle.
  const committed = await commitLatestOutput(ctx);
  ctx = committed.ctx;
  if (activeContextKey() !== ctx.key) return false;
  const text = Core.messageText(ctx.chat.message[index]);
  const owed = anchorKeys(text).some((key) => pendingRecord(key)?.chatKey === ctx.key) || hasRawTransport(text);
  if (!automaticAuxSettled(ctx, index, text)) {
    // The first sighting never counts as settled. Without this re-check the listener path
    // waits for the 45 s watchdog before the auxiliary pass runs.
    workQueue.schedule(
      'auxSettleTimer',
      () => catchUpLatestOutput({ syncUi }).catch((error) => fail('aux settle re-check', error)),
      ITEMX_AUX_SETTLE_MS + 150
    );
    if (committed.changed && syncUi) await syncAfterCommit();
    return false;
  }
  const messageId = ctx.chat.message?.[index]?.chatId || `idx-${index}`;
  const attempt = await workQueue.attempt(
    'catch-up',
    `${ctx.key}:${index}:msg-${messageId}`,
    () => recoverAuxiliaryOutputNow({ messageIndex: index }),
    auxVerdict,
    Infinity,
    ITEMX_AUX_AUTO_ATTEMPTS
  );
  // A failed or raced auxiliary pass is tried again by a later tick.
  const auxDone = attempt.skipped ? Boolean(attempt.exhausted || attempt.done) : auxVerdict(attempt.value) === true;
  if ((attempt.skipped || !attempt.value?.events.length) && !committed.changed) return auxDone && !owed;
  if (syncUi) await syncAfterCommit();
  return auxDone && !owed;
}

// After a commit: rebuild the projection, apply lorebook enrichment, and let the
// UI (event bursts, drawer) follow the new state.
export async function syncAfterCommit() {
  const loaded = await rebuildCurrent();
  if (loaded?.encountersEnabled && loaded?.lorebookEncounterEnabled) await scanLorebookEncounters({ silent: true });
  const current = freshLoaded();
  const synced = current?.key === loaded?.key ? current : loaded;
  await emit('chat-synced', synced);
  return synced;
}

export function scheduleCommittedOutputSync() {
  markCatchUpDirty();
  return dispatch(
    'committed-output',
    async () => {
      await catchUpLatestOutput({ syncUi: false });
      await syncAfterCommit();
    },
    false,
    { ready: () => !scrollActive() }
  ).catch((error) => fail('chat listener', error));
}

export function armCatchUpWatchdog() {
  if (isUnloading()) return;
  workQueue.clearTimer('catchUpTimer');
  const interval = hookState('listener') === true ? 45000 : 4500;
  workQueue.schedule('catchUpTimer', () => catchUpTick(), interval, true);
}

export function catchUpTick() {
  if (!catchUpPending()) return Promise.resolve();
  return catchUpLatestOutput().catch((error) => fail('latest output catch-up', error));
}

export const beforeRequest = async (messages, type) => {
  // Translation is a view of the original response, not a new world-state
  // request; its text is left as the host built it.
  if (/translate/i.test(String(type || ''))) return messages || [];
  const main = mainRequestType(type);
  let loaded = null,
    disabled = false,
    failure = null;
  try {
    if (main) loaded = await cachedOrRebuildCurrent();
    disabled = loaded ? !(await isEnabled(loaded.character)) : itemxDisabled();
  } catch (error) {
    failure = error;
  }
  // With ITEMX off for the bot only its own anchors leave the request: a
  // status line such as `[아이템: …]` is the bot's text, not transport.
  const clean = disabled ? requestText : requestSafeText;
  // Stock Risu runs every beforeRequest replacer again on its own retry loop,
  // over the array the previous pass returned: drop our earlier protocol turn
  // so a retried request carries it once.
  const safeMessages = (messages || [])
    .filter((message) => message?.name !== PROTOCOL_NAME)
    .map((message) =>
      typeof message?.content === 'string' ? { ...message, content: clean(message.content) } : message
    );
  if (!main) return safeMessages;
  if (failure) {
    fail('beforeRequest', failure);
    return safeMessages;
  }
  try {
    if (!loaded || disabled) return safeMessages;
    const settings = await settingsFor(loaded.character);
    if (!settings.mainOutput) return safeMessages;
    if (!settings.itemsEnabled && !settings.skillsEnabled && !settings.encountersEnabled) return safeMessages;
    const recent = safeMessages
      .slice(-4)
      .map((message) => message.content || '')
      .join('\n');
    const domains = enabledCodexDomains(settings);
    const moduleAssets = settings.encountersEnabled
      ? await modulePortraitAssets(settings, loaded.character, loaded.chat)
      : [];
    const protocolOptions = { narrative: recent, entities: encounterEntities(loaded.codexSnapshot) };
    const anchors = [
      settings.itemsEnabled ? Core.anchor(EntityHistory.requestSnapshot(loaded, recent)) : '',
      domains.length ? Codex.anchor(loaded.codexSnapshot, recent, 9000, { enabledDomains: domains }) : ''
    ].filter(Boolean);
    debugRecord('beforeRequest', {
      items: settings.itemsEnabled,
      skills: settings.skillsEnabled,
      encounters: settings.encountersEnabled,
      messages: safeMessages.length
    });
    if (settings.protocolPosition === 'head') {
      const whole = protocolForSettings(settings, loaded.character, moduleAssets, protocolOptions);
      return injectRequestProtocol(safeMessages, [whole, ...anchors].join('\n\n'), 'head');
    }
    const parts = protocolParts(settings, loaded.character, moduleAssets, protocolOptions);
    const state = [
      '[ITEMX · CURRENT STATE] Follow the ITEMX transport rules given at the start of this request.',
      parts.portraits,
      ...anchors
    ]
      .filter(Boolean)
      .join('\n\n');
    return injectSplitProtocol(safeMessages, parts.rules, state);
  } catch (error) {
    fail('beforeRequest', error);
    return safeMessages;
  }
};

export const processHandler = async (content) => requestSafeText(content);

// Anchors a model response. The parsed records wait in the session until the
// finished response is committed; the display hook renders them meanwhile.
// The tags are parsed against the state before the response: a projection
// rebuilt while it streams already holds the response's own pending cards.
export async function processOutput(content, type) {
  if (!mainRequestType(type)) return content;
  // With ITEMX off for the bot its replies are left exactly as they are.
  if (itemxDisabled()) return content;
  const original = content;
  content = Core.stripInventoryEcho(content);
  // Without a raw tag there is nothing to parse.
  if (!hasRawTransport(content)) return content;
  try {
    // Streaming calls this per flush. The projection beforeRequest just built
    // is still fresh, so a flush reads nothing from the host.
    const loaded = freshLoaded() || (await cachedOrRebuildCurrent());
    if (!loaded) return content;
    if (!(await isEnabled(loaded.character))) return original;
    if (!loaded.mainOutput) return stripTransport(content);
    const result = anchorize(content, {
      state: parseBaseline(loaded, content),
      settings: loaded,
      seed: turnSeed(loaded),
      doc: loaded.doc,
      liveAnchor: liveAnchorIn(loaded.chat)
    });
    // A key reused from the document is already committed; only new ones wait.
    for (const record of result.records)
      if (!loaded.doc.events[record.key]) addPending(record.key, { ...record, chatKey: loaded.key });
    prepareInlinePortraits(loaded, result.codexSnapshot, loaded);
    if (result.records.length || result.errors) {
      const keys = result.records.map((record) => record.key);
      setLatestKeys(keys);
      void emit('markers');
      void emit('markers-armed', keys);
      setStatus(result.errors ? t('pipeline.008', result.errors) : t('pipeline.007', result.events));
      debugRecord('processOutput', { events: result.events, errors: result.errors });
    }
    return result.content;
  } catch (error) {
    // The tags stay in the text: the display hook hides them and the commit
    // repair can still read them. Stripping here would lose the records.
    fail('processOutput', error);
    return original;
  }
}

export const afterRequest = async (content, type) => processOutput(content, type);

// The host runs the output script handler for every streaming flush and once
// for a non-streamed main response; each run keeps the output window open.
export const outputFallback = async (content) => {
  markOutputFlush();
  markCatchUpDirty();
  const processed = await processOutput(content, 'main');
  if (hookState('listener') === 'unsupported' && auxActive() === 0) scheduleLegacyCommitRecovery();
  return processed;
};
