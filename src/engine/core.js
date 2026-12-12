/* ITEMX 2 core: deterministic transport parsing and per-chat state replay. */

const VERSION = 2;
const MARKER_RE = /<!--ITEMX2:([A-Za-z0-9_-]+)-->/g;
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
// Ids key plain objects. A name every object already carries (`__proto__`, `constructor`,
// `toString`, ...) is never an id: it would read or overwrite the prototype.
const reservedKey = (value) => value === 'prototype' || String(value) in Object.prototype;
const validId = (value) => typeof value === 'string' && ID_RE.test(value) && !reservedKey(value);
const own = (object, key) =>
  object != null && typeof key === 'string' && Object.prototype.hasOwnProperty.call(object, key)
    ? object[key]
    : undefined;
const RARITIES = new Set(['normal', 'magic', 'rare', 'unique', 'epic', 'legendary', 'mythical', 'empyrean']);
const THEMES = new Set(['arcane', 'forged', 'oriental', 'clockwork', 'synthetic', 'celestial', 'organic']);
const AFFINITIES = new Set(['fire', 'ice', 'lightning', 'wind', 'earth', 'light', 'dark', 'poison', 'blood', 'void']);
const CONDITIONS = new Set(['blessed', 'cursed', 'corrupted', 'glitched', 'sealed']);
// Descriptive fields a reader may edit by hand. An edited field is listed in the
// item's `locked`; model exams and patches keep their hands off it afterwards.
const LOCKABLE = [
  'name',
  'itemType',
  'emoji',
  'rarity',
  'displayRarity',
  'power',
  'required',
  'durability',
  'cost',
  'trivia',
  'theme',
  'affinity',
  'affinity2',
  'condition',
  'effects',
  'augments'
];
// Puts the locked fields of `before` back after a model change, then settles what
// normalization would have settled around them: a locked companion affinity wins over
// a model's new primary one, and an unlocked emoji follows the kept type.
function holdLocked(item, before, locked) {
  for (const key of locked) item[key] = clone(before[key]);
  if (item.affinity && item.affinity === item.affinity2) {
    if (locked.includes('affinity2') && !locked.includes('affinity')) item.affinity = clone(before.affinity);
    else item.affinity2 = null;
  }
  if (!locked.includes('emoji')) item.emoji = resolveItemEmoji(item);
}
// A model event as the engine may take it: `reader`, the lock list and the codex
// `manual` purge belong to manual rows only, so they are stripped from anything a
// transport, marker or store handed in.
function modelEvent(event) {
  if (!event || typeof event !== 'object') return event;
  const out = { ...event };
  delete out.reader;
  delete out.manual;
  if (out.patch && typeof out.patch === 'object') {
    out.patch = { ...out.patch };
    delete out.patch.lock;
    if (out.patch.fields && typeof out.patch.fields === 'object') {
      out.patch.fields = { ...out.patch.fields };
      delete out.patch.fields.locked;
    }
  }
  for (const key of ['item', 'entity'])
    if (out[key] && typeof out[key] === 'object') {
      out[key] = { ...out[key] };
      delete out[key].locked;
    }
  return out;
}
const lockList = (value) => (Array.isArray(value) ? LOCKABLE.filter((key) => value.includes(key)) : []);
const POSSESSIONS = new Set(['observed', 'owned', 'removed']);
const LOCATIONS = new Set(['inventory', 'equipped', 'storage', 'unknown']);
const ACTIONS = new Set([
  'acquire',
  'transfer',
  'consume',
  'equip',
  'unequip',
  'move',
  'transform',
  'destroy',
  'restore',
  'swap',
  'set'
]);
const OPS = new Set(['merge', 'remove', 'restore']);
// Money is one stack whose count is the balance. Spending it to zero keeps it
// held, so it never turns into a lost item the inventory stops listing.
// `currency` is stored on the item; items saved before it existed fall back to
// an exact type word, never a substring (통화 장치, money bag are not money).
const CURRENCY_TYPES = new Set('재화 화폐 통화 돈 currency money gold 골드 coin coins 코인 금화 은화 동전'.split(' '));
const normalWord = (value) =>
  String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
const currencyType = (type) =>
  String(type ?? '')
    .split(/[/·,|]/)
    .some((part) => CURRENCY_TYPES.has(normalWord(part)));
const isCurrency = (item) => (typeof item?.currency === 'boolean' ? item.currency : currencyType(item?.itemType));
const flag = (value) => /^(1|true|yes)$/i.test(String(value ?? '').trim());
// A whole amount as models write it: 1200, 1,200, 1 200 or 1,200 Gold.
function parseAmount(value) {
  const found = String(value ?? '')
    .trim()
    .match(/^(\d{1,3}(?:[,_ ]\d{3})+|\d+)(?:\s*[\p{L}₩$€¥]+\.?)?$/u);
  const amount = found ? Number(found[1].replace(/[,_ ]/g, '')) : null;
  return Number.isSafeInteger(amount) ? amount : null;
}
const validAmount = (value) => Number.isSafeInteger(value) && value >= 0;
// Identity of one currency, for joining a re-registered `gold` onto the held
// `money_gold`. Whole words only, plus a short alias table; 금화 and 은화 or
// gold and guild_gold_voucher stay apart.
const CURRENCY_ALIASES = { 골드: 'gold', 코인: 'coin', coins: 'coin' };
const currencyWord = (value) => {
  const word = normalWord(value);
  return word ? CURRENCY_ALIASES[word] || word : '';
};
const currencyStem = (id) =>
  currencyWord(
    String(id || '')
      .toLowerCase()
      .replace(/^money_/, '')
      .replace(/_(?:coins|pouch)$/, '')
  );
function currencyMatches(reg, keys) {
  return reg.order.filter((id) => {
    const item = reg.items[id];
    return item && isCurrency(item) && [currencyWord(item.name), currencyStem(id)].some((key) => key && keys.has(key));
  });
}
// Resolves money onto the one stack already holding it, before the event is
// stored: replay, markers and history then all see the real id. A held id
// always wins; ambiguity rejects the event rather than guessing.
function resolveCurrencyEvent(reg, event) {
  if (event.kind === 'exam') {
    const item = event.item;
    if (own(reg.items, item.id) || !isCurrency(item)) return event;
    const found = currencyMatches(reg, new Set([currencyWord(item.name), currencyStem(item.id)].filter(Boolean)));
    if (found.length > 1) return { error: 'currency_ambiguous' };
    if (!found.length) return event;
    return { kind: 'exam', item: { ...item, id: found[0], name: reg.items[found[0]].name } };
  }
  const patch = event.patch;
  const resolve = (id) => {
    if (!id || own(reg.items, id)) return id;
    const stem = currencyStem(id);
    const found = stem ? currencyMatches(reg, new Set([stem])) : [];
    return found.length === 1 ? found[0] : id;
  };
  const next = {
    ...patch,
    id: resolve(patch.id),
    equip: resolve(patch.equip),
    unequip: resolve(patch.unequip),
    inputs: patch.inputs && patch.inputs.map((row) => ({ ...row, id: resolve(row.id) })),
    outputs: patch.outputs && patch.outputs.map((row) => ({ ...row, id: resolve(row.id) }))
  };
  const changed =
    next.id !== patch.id ||
    next.equip !== patch.equip ||
    next.unequip !== patch.unequip ||
    (patch.inputs || []).some((row, i) => row.id !== next.inputs[i].id) ||
    (patch.outputs || []).some((row, i) => row.id !== next.outputs[i].id);
  return changed ? { kind: 'patch', patch: next } : event;
}
// Read-only WALLET line of the request anchor; stripInventoryEcho knows it.
const WALLET_PREFIX = '- WALLET (money; reuse these ids):';
function walletLine(reg) {
  const rows = reg.order
    .map((id) => reg.items[id])
    .filter((item) => item && item.possession === 'owned' && isCurrency(item))
    .map((item) => `${item.id}=${Number(item.count) || 0} ${item.name}`);
  return `${WALLET_PREFIX} ${rows.length ? rows.join(' | ') : 'none'}`;
}
const RARITY_LABELS = {
  normal: '일반',
  magic: '매직',
  rare: '레어',
  unique: '유니크',
  epic: '에픽',
  legendary: '전설',
  mythical: '신화',
  empyrean: '창천'
};
// ---------------------------------------------------------------------------
// One declaration of the item field surface. Five consumers derive from it:
// transport aliases, residual-tag cleanup, the request anchor, portable
// backups and recovery quality. Adding a field used to mean editing six
// places, where missing one failed silently (a leaked raw tag, or a field
// quietly dropped from every backup).
//   key       - property name on a stored item
//   transport - canonical name the model emits
//   aliases   - other accepted input names (attribute or tag)
//   tags      - regex alternatives contributed to residual-tag cleanup
//   anchor    - 'required' always injected, 'optional' injected when present
//   backup    - carried by portable backups
//   detail    - an appraisal detail recovery quality must verify
// ---------------------------------------------------------------------------
const ITEM_FIELDS = [
  { key: 'id', transport: 'id', tags: ['id'], anchor: 'required', backup: true },
  { key: 'name', transport: 'name', aliases: ['이름'], tags: ['name'], anchor: 'required', backup: true },
  { key: 'itemType', transport: 'type', aliases: ['분류', '종류'], tags: ['type'], anchor: 'required', backup: true },
  { key: 'emoji', transport: 'emoji', tags: ['emoji'], backup: true },
  {
    key: 'rarity',
    transport: 'internalrarity',
    aliases: ['rarity', 'grade', '등급'],
    tags: ['internalrarity'],
    anchor: 'required',
    backup: true
  },
  {
    key: 'displayRarity',
    transport: 'displayrarity',
    aliases: ['display', '표기'],
    tags: ['displayrarity'],
    backup: true
  },
  {
    key: 'power',
    transport: 'power',
    aliases: ['위력'],
    tags: ['power'],
    anchor: 'optional',
    backup: true,
    detail: true
  },
  { key: 'required', transport: 'required', aliases: ['요구'], tags: ['required'], backup: true, detail: true },
  {
    key: 'durability',
    transport: 'durability',
    aliases: ['내구', '내구도'],
    tags: ['durability'],
    anchor: 'optional',
    backup: true,
    detail: true
  },
  { key: 'cost', transport: 'cost', aliases: ['price', 'value', '가치'], tags: ['cost'], backup: true, detail: true },
  { key: 'possession', transport: 'possession', tags: ['possession'], anchor: 'required', backup: true },
  { key: 'location', transport: 'location', tags: ['location'], anchor: 'required', backup: true },
  { key: 'count', transport: 'count', tags: ['count'], anchor: 'required', backup: true },
  { key: 'slot', transport: 'slot', tags: ['slot'], anchor: 'optional', backup: true },
  { key: 'pin', transport: 'pin', tags: ['pin'], backup: true },
  { key: 'currency', transport: 'currency', tags: ['currency'], backup: true },
  {
    key: 'theme',
    transport: 'theme',
    aliases: ['craft'],
    tags: ['theme', 'craft'],
    anchor: 'optional',
    backup: true
  },
  { key: 'affinity', transport: 'affinity', tags: ['affinity2?'], anchor: 'optional', backup: true },
  { key: 'affinity2', transport: 'affinity2', anchor: 'optional', backup: true },
  { key: 'condition', transport: 'condition', tags: ['condition'], anchor: 'optional', backup: true },
  { key: 'trivia', transport: 'trivia', aliases: ['desc', 'description'], tags: ['trivia'], backup: true },
  {
    key: 'effects',
    transport: 'effects',
    aliases: ['effect'],
    tags: ['effects?', 'effectname', 'effectdesc'],
    backup: true,
    detail: true
  },
  {
    key: 'augments',
    transport: 'augments',
    aliases: ['augment'],
    tags: ['augments?', 'augmentname', 'augmentdesc'],
    backup: true,
    detail: true
  },
  { key: 'action', transport: 'action', tags: ['action'] },
  { key: 'op', transport: 'op', tags: ['op'] },
  { key: 'quantity', transport: 'quantity', tags: ['quantity'] },
  { key: 'destination', transport: 'destination', tags: ['destination'] },
  { key: 'reason', transport: 'reason', aliases: ['사유'], tags: ['reason'] },
  { key: 'inputs', transport: 'inputs', tags: ['inputs'] },
  { key: 'outputs', transport: 'outputs', tags: ['outputs'] },
  { key: 'equip', transport: 'equip', tags: ['equip'] },
  { key: 'unequip', transport: 'unequip', tags: ['unequip'] }
];
// No prototype: a model-written key such as `constructor` must not resolve to a field.
const FIELD_ALIASES = Object.assign(
  Object.create(null),
  Object.fromEntries(
    ITEM_FIELDS.flatMap((field) => [field.transport, ...(field.aliases || [])].map((name) => [name, field.transport]))
  )
);
const TRANSPORT_TAG_ALT = ITEM_FIELDS.flatMap((field) => field.tags || []).join('|');
// Membership comes from the schema; the orders below are presentation and are
// asserted to be exact permutations of it, so a new field cannot be added
// without deciding where it appears. ANCHOR_OPTIONAL_ORDER is prompt text and
// BACKUP_FIELD_ORDER is the key order of every exported backup.
const ANCHOR_OPTIONAL_ORDER = ['slot', 'power', 'durability', 'theme', 'affinity', 'affinity2', 'condition'];
const BACKUP_FIELD_ORDER =
  'id name itemType emoji rarity displayRarity power required durability cost possession location count slot pin currency trivia theme affinity affinity2 condition effects augments'.split(
    ' '
  );
const DETAIL_FIELD_ORDER = ['power', 'effects', 'augments', 'required', 'durability', 'cost'];
const ordered = (order, members, label) => {
  const set = new Set(members);
  if (order.length !== set.size || order.some((key) => !set.has(key)))
    throw new Error(`ITEM_FIELDS ${label} order is not a permutation of the schema`);
  return order;
};
const ANCHOR_OPTIONAL = ordered(
  ANCHOR_OPTIONAL_ORDER,
  ITEM_FIELDS.filter((f) => f.anchor === 'optional').map((f) => f.key),
  'anchor'
);
const BACKUP_FIELDS = ordered(
  BACKUP_FIELD_ORDER,
  ITEM_FIELDS.filter((f) => f.backup).map((f) => f.key),
  'backup'
);
const DETAIL_FIELDS = ordered(
  DETAIL_FIELD_ORDER,
  ITEM_FIELDS.filter((f) => f.detail).map((f) => f.key),
  'detail'
);

const clone = (value) => (value == null ? value : JSON.parse(JSON.stringify(value)));
const clean = (value, max = 800) => {
  if (value == null) return '';
  return String(value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
};
const decodeEntities = (value) =>
  clean(
    String(value ?? '')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&amp;/gi, '&')
  );
const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );
// Same bytes, same hash: stored fingerprints, checkpoint prefixes and
// generated ids all depend on the value, so only the work changes. Building a
// TextEncoder per call and walking the bytes through the iterator protocol
// adds avoidable allocations on every replay check.
const fnvEncoder = new TextEncoder();
const fnv1a = (value, seed = 0x811c9dc5) => {
  let h = seed;
  const bytes = fnvEncoder.encode(String(value));
  for (let i = 0; i < bytes.length; i += 1) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
};
const bytesToB64 = (bytes) => {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};
const b64ToBytes = (value) => {
  const bin = atob(value);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const encodePayload = (value) =>
  bytesToB64(new TextEncoder().encode(JSON.stringify(value)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
const decodePayload = (value) => {
  try {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4);
    return JSON.parse(new TextDecoder().decode(b64ToBytes(padded)));
  } catch {
    return null;
  }
};
const marker = (payload) => `<!--ITEMX2:${encodePayload(payload)}-->`;

function isUsableGlyph(value) {
  const glyph = clean(value, 24);
  if (!glyph || glyph === '❔' || /[\s<>\u0000-\u001f]/u.test(glyph) || /[\p{L}\p{N}]/u.test(glyph)) return false;
  try {
    const pictographs = glyph.match(/\p{Extended_Pictographic}/gu) || [];
    const regions = glyph.match(/\p{Regional_Indicator}/gu) || [];
    return (
      (pictographs.length === 1 || (glyph.includes('\u200d') && pictographs.length > 1) || regions.length === 2) &&
      pictographs.length + regions.length > 0
    );
  } catch {
    return /[\u{1F000}-\u{1FAFF}\u2600-\u27BF]/u.test(glyph);
  }
}

function itemEmojiFallback(item = {}) {
  const text = `${item.itemType || item.type || ''} ${item.name || ''}`.toLowerCase();
  const choices = [
    [/(?:검|도|blade|sword|katana)/, '🗡️'],
    [/(?:방패|갑옷|방어구|shield|armor)/, '🛡️'],
    [/(?:활|석궁|bow|crossbow)/, '🏹'],
    [/(?:지팡이|완드|staff|wand)/, '🪄'],
    [/(?:물약|포션|약품|potion|elixir)/, '🧪'],
    // 포 alone is a cannon only as a whole word or a word ending (대포, 마도포), not 포션 or 포대.
    [/(?:총|포(?![\p{L}\p{N}])|gun|rifle|cannon)/u, '🔫'],
    [/(?:반지|ring)/, '💍'],
    [/(?:목걸이|부적|necklace|amulet|talisman)/, '📿'],
    [/(?:장화|신발|boots?|shoes?)/, '👢'],
    [/(?:책|서|두루마리|book|tome|scroll)/, '📖'],
    [/(?:광석|금속|재료|원석|ore|ingot|material|stone)/, '🧱']
  ];
  return choices.find(([pattern]) => pattern.test(text))?.[1] || '📦';
}

const resolveItemEmoji = (item) => (isUsableGlyph(item?.emoji) ? clean(item.emoji, 24) : itemEmojiFallback(item));
const resolveSkillGlyph = (skill = {}) => {
  if (isUsableGlyph(skill.glyph || skill.emoji)) return clean(skill.glyph || skill.emoji, 24);
  const text = `${skill.affinity || ''} ${skill.type || skill.kind || ''} ${skill.name || ''}`.toLowerCase();
  return (
    [
      [/(?:fire|화염|불꽃)/, '🔥'],
      [/(?:ice|빙결|서리)/, '❄️'],
      [/(?:lightning|번개|뇌전)/, '⚡'],
      [/(?:heal|회복|치유)/, '💚'],
      [/(?:shield|방어|보호)/, '🛡️'],
      [/(?:stealth|은신|암영)/, '🌫️'],
      [/(?:slash|검|도법)/, '🗡️']
    ].find(([p]) => p.test(text))?.[1] || '✨'
  );
};
const resolveMonsterGlyph = (monster = {}) => {
  if (isUsableGlyph(monster.glyph || monster.emoji)) return clean(monster.glyph || monster.emoji, 24);
  const text = `${monster.kind || monster.type || ''} ${monster.name || ''}`.toLowerCase();
  return (
    [
      [/(?:dragon|용|룡)/, '🐉'],
      [/(?:wolf|늑대)/, '🐺'],
      [/(?:rabbit|토끼)/, '🐇'],
      [/(?:undead|망자|해골|좀비)/, '💀'],
      [/(?:slime|슬라임)/, '🫧'],
      [/(?:golem|골렘)/, '🗿'],
      [/(?:insect|벌레|곤충)/, '🐛']
    ].find(([p]) => p.test(text))?.[1] || '🐾'
  );
};

function field(xml, name) {
  const re = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}\\s*>`, 'i');
  const m = String(xml).match(re);
  return m ? decodeEntities(m[1].replace(/<[^>]*>/g, ' ')) : '';
}

function attrs(text) {
  const out = {};
  String(text || '').replace(
    /([A-Za-z_\u3131-\uD79D][\w\-\u3131-\uD79D]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g,
    (_, key, a, b, c) => {
      out[key.toLowerCase()] = decodeEntities(a ?? b ?? c ?? '');
      return '';
    }
  );
  return out;
}

function listPairs(value, max = 12) {
  if (!value) return [];
  return String(value)
    .split(';;')
    .slice(0, max)
    .map((part) => {
      const [name, ...rest] = part.split('::');
      return { name: clean(name, 160), desc: clean(rest.join('::'), 800) };
    })
    .filter((one) => one.name && (!placeholderValue(one.name) || (one.desc && !placeholderValue(one.desc))));
}

function nestedPairs(xml, singular, max = 12) {
  const out = [];
  const re = new RegExp(`<${singular}\\b[^>]*>([\\s\\S]*?)<\\/${singular}\\s*>`, 'gi');
  let m;
  while ((m = re.exec(String(xml))) && out.length < max) {
    const name = field(m[1], `${singular}name`) || field(m[1], 'name');
    const desc = field(m[1], `${singular}desc`) || field(m[1], 'desc') || field(m[1], 'description');
    if (name && (!placeholderValue(name) || (desc && !placeholderValue(desc))))
      out.push({ name: clean(name, 160), desc: clean(desc, 800) });
  }
  return out;
}

function canonicalFields(raw) {
  const out = {};
  for (const [key, value] of Object.entries(raw || {})) {
    const canonical = FIELD_ALIASES[String(key).toLowerCase()] || FIELD_ALIASES[key];
    if (canonical && value != null && clean(value) !== '')
      out[canonical] = clean(value, canonical === 'trivia' ? 1200 : 800);
  }
  return out;
}

function providedFields(raw) {
  const out = [];
  for (const [key, value] of Object.entries(raw || {})) {
    const canonical = FIELD_ALIASES[String(key).toLowerCase()] || FIELD_ALIASES[key];
    if (!canonical || value == null) continue;
    // A placeholder (`미상`, `...`) is not a value: it must not empty a field a
    // reappraisal leaves out.
    if (Array.isArray(value) ? value.length > 0 : clean(value) !== '' && !placeholderValue(value)) out.push(canonical);
  }
  return [...new Set(out)];
}

// The transport documentation uses `...` as a field placeholder, and a model
// that echoes the template instead of filling it in used to register a real
// item whose every field was an ellipsis. Names alone are not evidence:
// literal symbolic names or Unknown are valid when paired with a concrete ID.
const PLACEHOLDER_RE =
  /^(?:[.\u2026\-_?]+|none|null|nil|n\/a|unknown|tbd|example|placeholder|\uc5c6\uc74c|\ubbf8\uc0c1|\ubbf8\uc815)$/i;
const placeholderValue = (value) => PLACEHOLDER_RE.test(clean(value, 160));

function normalizeItem(raw, seed = '') {
  const f = canonicalFields(raw);
  const _provided = providedFields(raw);
  const name = clean(f.name, 160);
  if (!name) return { error: 'exam_no_name' };
  if (placeholderValue(name) && (!validId(f.id) || placeholderValue(f.id))) return { error: 'exam_placeholder_name' };
  const id = validId(f.id) ? f.id : `itmx_${fnv1a(seed || JSON.stringify(f))}`;
  const rarity = RARITIES.has((f.internalrarity || '').toLowerCase()) ? f.internalrarity.toLowerCase() : 'normal';
  const theme = THEMES.has((f.theme || '').toLowerCase()) ? f.theme.toLowerCase() : 'arcane';
  const affinity = AFFINITIES.has((f.affinity || '').toLowerCase()) ? f.affinity.toLowerCase() : null;
  let affinity2 = AFFINITIES.has((f.affinity2 || '').toLowerCase()) ? f.affinity2.toLowerCase() : null;
  if (affinity2 === affinity) affinity2 = null;
  const condition = CONDITIONS.has((f.condition || '').toLowerCase()) ? f.condition.toLowerCase() : null;
  let location = LOCATIONS.has((f.location || '').toLowerCase()) ? f.location.toLowerCase() : 'unknown';
  let possession = POSSESSIONS.has((f.possession || '').toLowerCase())
    ? f.possession.toLowerCase()
    : location === 'unknown'
      ? 'observed'
      : 'owned';
  if (possession === 'removed') location = 'unknown';
  const count = parseAmount(f.count) ?? 1;
  const item = {
    id,
    name,
    itemType: (placeholderValue(f.type) ? '' : clean(f.type, 160)) || '기타',
    emoji: clean(f.emoji, 24),
    rarity,
    displayRarity: (placeholderValue(f.displayrarity) ? '' : clean(f.displayrarity, 80)) || RARITY_LABELS[rarity],
    power: placeholderValue(f.power) ? '' : clean(f.power, 160),
    required: placeholderValue(f.required) ? '' : clean(f.required, 160),
    durability: placeholderValue(f.durability) ? '' : clean(f.durability, 160),
    cost: placeholderValue(f.cost) ? '' : clean(f.cost, 160),
    possession,
    location,
    count,
    slot: (placeholderValue(f.slot) ? '' : clean(f.slot, 80)) || null,
    pin: /^(1|true)$/i.test(f.pin || ''),
    ...(flag(f.currency) || currencyType(f.type) || /^money_/i.test(id) ? { currency: true } : {}),
    trivia: placeholderValue(f.trivia) ? '' : clean(f.trivia, 1200),
    theme,
    affinity,
    affinity2,
    condition,
    effects: Array.isArray(raw.effects)
      ? raw.effects
          .slice(0, 12)
          .map((x) => ({ name: clean(x.name, 160), desc: clean(x.desc, 800) }))
          .filter((x) => x.name && (!placeholderValue(x.name) || (x.desc && !placeholderValue(x.desc))))
      : listPairs(f.effects),
    augments: Array.isArray(raw.augments)
      ? raw.augments
          .slice(0, 12)
          .map((x) => ({ name: clean(x.name, 160), desc: clean(x.desc, 800) }))
          .filter((x) => x.name)
      : listPairs(f.augments),
    _provided
  };
  item.emoji = resolveItemEmoji(item);
  return { item };
}

function parseXml(tag, attrText, body, seed) {
  const a = attrs(attrText);
  const raw = { ...a };
  // Effect and augment blocks carry their own <name>/<desc>; scalar fields are read around them.
  const scalars = String(body).replace(/<(effects?|augments?)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  for (const key of Object.keys(FIELD_ALIASES)) {
    if (/^[A-Za-z]/.test(key)) {
      const value = field(/^(?:effects?|augments?)$/.test(key) ? body : scalars, key);
      if (value) raw[key] = value;
    }
  }
  const effects = nestedPairs(body, 'effect');
  const augments = nestedPairs(body, 'augment');
  // A block without nested entries may still hold the flat `name::desc ;; name::desc` text.
  if (effects.length || /<effects?\b/i.test(body))
    raw.effects = effects.length ? effects : listPairs(raw.effects || raw.effect);
  if (augments.length || /<augments?\b/i.test(body))
    raw.augments = augments.length ? augments : listPairs(raw.augments || raw.augment);
  const visual = field(scalars, 'visual')
    ? scalars.match(/<visual\b[^>]*>([\s\S]*?)<\/visual\s*>/i)?.[1] || ''
    : scalars;
  for (const key of ['theme', 'craft', 'affinity', 'affinity2', 'condition']) {
    const value = field(visual, key);
    if (value) raw[key] = value;
  }
  const lower = String(tag).toLowerCase();
  const isPatch = lower === 'itempatch' || (lower === 'itemx' && (raw.action || raw.op || !raw.name));
  return isPatch ? normalizePatch(raw) : normalizeItem(raw, seed);
}

function parseBracket(body, seed) {
  const raw = {};
  for (const part of String(body).split('|')) {
    const at = part.indexOf('=');
    if (at < 1) continue;
    const key = clean(part.slice(0, at), 80);
    const canonical = FIELD_ALIASES[key.toLowerCase()] || FIELD_ALIASES[key];
    if (canonical) raw[canonical] = clean(part.slice(at + 1), canonical === 'trivia' ? 1200 : 800);
  }
  if (raw.effects) raw.effects = listPairs(raw.effects);
  if (raw.augments) raw.augments = listPairs(raw.augments);
  return raw.action || raw.op || !raw.name ? normalizePatch(raw) : normalizeItem(raw, seed);
}

function parseQuantity(value) {
  if (value === 'all') return 'all';
  const amount = parseAmount(value);
  return amount > 0 ? amount : null;
}

function parseItemList(value) {
  if (!value) return null;
  const out = [];
  for (const part of String(value).split(',')) {
    const [id, amount] = part.trim().split(':');
    if (!validId(id) || !/^\d+$/.test(amount || '') || Number(amount) < 1) return null;
    out.push({ id, quantity: Number(amount) });
  }
  return out.length ? out : null;
}

function normalizePatch(raw) {
  const f = canonicalFields(raw);
  const id = validId(f.id) ? f.id : null;
  const action = ACTIONS.has((f.action || '').toLowerCase()) ? f.action.toLowerCase() : null;
  const op = OPS.has((f.op || '').toLowerCase()) ? f.op.toLowerCase() : null;
  if (f.action && !action) return { error: `patch_bad_action:${clean(f.action, 80)}` };
  if (f.op && !op) return { error: `patch_bad_op:${clean(f.op, 80)}` };
  if (action && op) return { error: 'patch_conflicting_operation' };
  if (!action && !op) return { error: 'patch_missing_operation' };
  if (!id && action !== 'transform' && action !== 'swap') return { error: 'patch_no_id' };
  const fields = {};
  const map = {
    name: 'name',
    type: 'itemType',
    emoji: 'emoji',
    internalrarity: 'rarity',
    displayrarity: 'displayRarity',
    power: 'power',
    required: 'required',
    durability: 'durability',
    cost: 'cost',
    trivia: 'trivia',
    theme: 'theme',
    affinity: 'affinity',
    affinity2: 'affinity2',
    condition: 'condition',
    location: 'location',
    possession: 'possession',
    count: 'count',
    slot: 'slot'
  };
  // `-` clears a field: text to '', an optional enum or state field to null. An item always
  // keeps a name, a type, a rarity and a theme, so clearing those is refused.
  for (const [from, to] of Object.entries(map)) {
    if (f[from] == null) continue;
    if (f[from] !== '-') fields[to] = f[from];
    else if (TEXT_FIELDS.has(to)) fields[to] = '';
    else if (!KEPT_FIELDS.has(to)) fields[to] = null;
  }
  if (f.currency != null) fields.currency = flag(f.currency);
  if (Array.isArray(raw.effects)) fields.effects = raw.effects;
  if (Array.isArray(raw.augments)) fields.augments = raw.augments;
  if (op === 'merge' && ['location', 'possession', 'count', 'slot'].some((key) => key in fields))
    return { error: 'patch_merge_state_field' };
  if (op === 'merge' && Object.keys(fields).length === 0) return { error: 'patch_empty_merge' };
  const quantity = f.quantity ? parseQuantity(f.quantity) : null;
  if (f.quantity && quantity == null) return { error: 'patch_bad_quantity' };
  const inputs = parseItemList(f.inputs),
    outputs = parseItemList(f.outputs);
  if (action === 'transform' && (!inputs || !outputs)) return { error: 'patch_transform_shape' };
  if (action === 'swap' && (!validId(f.equip) || !validId(f.unequip) || !f.slot)) return { error: 'patch_swap_shape' };
  if (action === 'set') {
    if (parseAmount(f.count) == null) return { error: 'patch_set_shape' };
    fields.count = parseAmount(f.count);
  }
  return {
    patch: {
      id,
      action,
      op,
      fields,
      quantity,
      destination: clean(f.destination, 160),
      reason: clean(f.reason, 160),
      slot: clean(f.slot, 80) || null,
      inputs,
      outputs,
      equip: f.equip || null,
      unequip: f.unequip || null
    }
  };
}

// Missing fields still open for an auxiliary repair: a field the reader locked is settled.
function openMissing(item, missing) {
  const locked = lockList(item?.locked);
  return (missing || []).filter((key) => !locked.includes(key));
}

function newRegistry() {
  return { order: [], items: {}, diagnostics: [] };
}
function insert(reg, item) {
  if (!own(reg.items, item.id)) reg.order.push(item.id);
  reg.items[item.id] = item;
}
function diagnostic(reg, code, detail = '') {
  reg.diagnostics.push({ code, detail });
  if (reg.diagnostics.length > 50) reg.diagnostics.shift();
}
function available(item) {
  if (!item || item.possession === 'removed') return 0;
  const value = item.count == null || String(item.count).trim() === '' ? 1 : Number(item.count);
  return Number.isFinite(value) ? Math.max(0, value) : 1;
}
function removeQuantity(item, quantity) {
  const have = available(item),
    take = quantity === 'all' ? have : quantity || 1;
  if (take < 1 || take > have) return false;
  item.count = have - take;
  if (item.count === 0 && isCurrency(item)) {
    item.possession = 'owned';
    item.location = 'inventory';
    item.slot = null;
    item.removedReason = null;
  } else if (item.count === 0) {
    item.possession = 'removed';
    item.location = 'unknown';
    item.slot = null;
  }
  return true;
}
function slotConflict(reg, id, slot) {
  return reg.order
    .map((key) => reg.items[key])
    .find(
      (other) =>
        other &&
        other.id !== id &&
        other.possession !== 'removed' &&
        other.location === 'equipped' &&
        (other.slot === slot ||
          (other.slot === 'two_hands' && ['main_hand', 'off_hand'].includes(slot)) ||
          (slot === 'two_hands' && ['main_hand', 'off_hand'].includes(other.slot)))
    );
}

function applyExam(reg, source, reader = false) {
  if (!source || reservedKey(source.id)) {
    diagnostic(reg, 'exam_invalid_id');
    return null;
  }
  const item = clone(source),
    prev = own(reg.items, item.id);
  const provided = new Set(item._provided || []);
  delete item._provided;
  delete item.locked;
  delete item.bare;
  if (prev) {
    // Omitted appraisal fields are not evidence that established details
    // became empty. Explicit patches remain the way to clear a field.
    const descriptive = {
      itemType: 'type',
      emoji: 'emoji',
      rarity: 'internalrarity',
      displayRarity: 'displayrarity',
      power: 'power',
      required: 'required',
      durability: 'durability',
      cost: 'cost',
      trivia: 'trivia',
      theme: 'theme',
      affinity: 'affinity',
      affinity2: 'affinity2',
      condition: 'condition',
      effects: 'effects',
      augments: 'augments'
    };
    // A bare entry a transform made before this exam has no details of its own.
    if (!prev.bare)
      for (const [property, provenance] of Object.entries(descriptive)) {
        if (provided.has(provenance)) continue;
        // A new rarity without its own label takes the label of that rarity.
        if (property === 'displayRarity' && provided.has('internalrarity')) continue;
        item[property] = clone(prev[property]);
      }
    // Fields the reader edited stay as written; a reader's own reappraisal may rewrite them.
    const locked = lockList(prev.locked);
    if (locked.length) {
      item.locked = locked;
      if (!reader) holdLocked(item, prev, locked);
    }
    // An exam describes/appraises an identity. Ownership transitions belong
    // to explicit patches so a reappraisal can never unequip, resurrect or
    // collapse an existing stack merely because optional fields defaulted.
    item.possession = prev.possession;
    item.location = prev.location;
    item.slot = prev.slot || null;
    item.count = Math.max(0, Number(prev.count) || 0);
    item.pin = prev.pin === true;
    // A reader who took an item out of the wallet keeps it out; only the
    // reader's own reappraisal may make it money again.
    if (prev.currency === false && !(reader && item.currency === true)) item.currency = false;
    else if (isCurrency(prev) || item.currency === true) item.currency = true;
    else delete item.currency;
    if (prev.removedReason) item.removedReason = prev.removedReason;
  }
  item.emoji = resolveItemEmoji(item);
  if (
    item.location === 'equipped' &&
    (item.possession !== 'owned' || (item.slot && slotConflict(reg, item.id, item.slot)))
  ) {
    diagnostic(reg, 'exam_invalid_equipped', item.id);
    // Something seen worn by someone else stays theirs: an observed item is
    // never promoted to the reader's inventory by an invalid equip.
    if (item.possession === 'observed') item.location = 'unknown';
    else {
      item.possession = 'owned';
      item.location = 'inventory';
    }
    item.slot = null;
  }
  insert(reg, item);
  return item;
}

// Text a patch may empty, fields it may never empty, and enum fields with their value sets.
const TEXT_FIELDS = new Set(['emoji', 'displayRarity', 'power', 'required', 'durability', 'cost', 'trivia']);
const KEPT_FIELDS = new Set(['name', 'itemType', 'rarity', 'theme']);
const ENUM_FIELDS = {
  rarity: RARITIES,
  theme: THEMES,
  affinity: AFFINITIES,
  affinity2: AFFINITIES,
  condition: CONDITIONS
};
function applyFields(item, fields) {
  for (const [key, value] of Object.entries(fields || {})) {
    if (reservedKey(key)) continue;
    const empty = value == null || value === '';
    if (Object.prototype.hasOwnProperty.call(ENUM_FIELDS, key)) {
      // Enums are stored lowercase. A value outside the enum keeps what the item had;
      // only an explicit clear empties an optional one.
      const word = typeof value === 'string' ? value.trim().toLowerCase() : value;
      if (ENUM_FIELDS[key].has(word)) item[key] = word;
      else if (empty && !KEPT_FIELDS.has(key)) item[key] = null;
    } else if (empty && KEPT_FIELDS.has(key)) continue;
    // Events stored before `-` cleared to '' carry null in text fields.
    else if (value == null && TEXT_FIELDS.has(key)) item[key] = '';
    else item[key] = clone(value);
  }
  if (!RARITIES.has(item.rarity)) item.rarity = 'normal';
  if (!item.displayRarity) item.displayRarity = RARITY_LABELS[item.rarity];
  if (!THEMES.has(item.theme)) item.theme = 'arcane';
  if (!AFFINITIES.has(item.affinity)) item.affinity = null;
  if (!AFFINITIES.has(item.affinity2) || item.affinity2 === item.affinity) item.affinity2 = null;
  if (!CONDITIONS.has(item.condition)) item.condition = null;
  if ('currency' in (fields || {})) item.currency = fields.currency === true;
  item.emoji = resolveItemEmoji(item);
}

// Drops the reader-locked fields from a model patch. Null when nothing is left to merge.
function unlockedFields(item, fields) {
  const locked = lockList(item.locked);
  if (!locked.length) return fields;
  const out = Object.fromEntries(Object.entries(fields || {}).filter(([key]) => !locked.includes(key)));
  return Object.keys(out).length || !Object.keys(fields || {}).length ? out : null;
}

function applyPatch(reg, patch, reader = false) {
  if (
    !patch ||
    (patch.action && patch.op) ||
    (patch.action && !ACTIONS.has(patch.action)) ||
    (patch.op && !OPS.has(patch.op)) ||
    (!patch.action && !patch.op)
  ) {
    diagnostic(reg, 'patch_bad_operation', patch?.id || '');
    return null;
  }
  if (patch.action === 'transform') {
    const aggregate = (rows) =>
      (rows || []).reduce((totals, row) => totals.set(row.id, (totals.get(row.id) || 0) + row.quantity), new Map());
    const inputs = aggregate(patch.inputs),
      outputs = aggregate(patch.outputs);
    // `fresh` lists outputs the same response appraises for the first time (see
    // extractResponse): the transform makes them, so their count is its amount.
    const fresh = new Set(Array.isArray(patch.fresh) ? patch.fresh.filter(validId) : []);
    if (
      !inputs.size ||
      !outputs.size ||
      // Only what the reader holds can be worked into something new.
      [...inputs].some(
        ([id, quantity]) => own(reg.items, id)?.possession !== 'owned' || available(own(reg.items, id)) < quantity
      )
    ) {
      diagnostic(reg, 'action_invalid_transform');
      return null;
    }
    const unknown = [...outputs.keys()].find((id) => !own(reg.items, id) && !fresh.has(id));
    if (unknown !== undefined) {
      diagnostic(reg, 'action_transform_unknown_output', String(unknown));
      return null;
    }
    const affected = new Map(
      [...new Set([...inputs.keys(), ...outputs.keys()])].map((id) => [id, clone(own(reg.items, id))])
    );
    // An output appraised later in the response starts as a bare entry; that exam fills it in.
    for (const id of outputs.keys()) {
      if (affected.get(id)) continue;
      const made = normalizeItem({ id, name: id, possession: 'owned', location: 'inventory' }).item;
      if (!made) {
        diagnostic(reg, 'action_transform_unknown_output', id);
        return null;
      }
      delete made._provided;
      made.bare = true;
      affected.set(id, made);
    }
    for (const [id, quantity] of inputs)
      if (!removeQuantity(affected.get(id), quantity)) {
        diagnostic(reg, 'action_invalid_transform');
        return null;
      }
    for (const [id, quantity] of outputs) {
      const item = affected.get(id),
        have = item.possession === 'owned' && !fresh.has(id) ? available(item) : 0;
      if (!validAmount(have + quantity)) {
        diagnostic(reg, 'action_invalid_transform');
        return null;
      }
      item.count = have + quantity;
      item.possession = 'owned';
      item.location = 'inventory';
      item.slot = null;
      item.removedReason = null;
    }
    for (const item of affected.values()) insert(reg, item);
    return own(reg.items, patch.outputs[0]?.id) || null;
  }
  if (patch.action === 'swap') {
    const oldItem = own(reg.items, patch.unequip),
      newItem = own(reg.items, patch.equip);
    if (
      !oldItem ||
      !newItem ||
      oldItem.location !== 'equipped' ||
      oldItem.possession !== 'owned' ||
      available(oldItem) < 1 ||
      newItem.possession !== 'owned' ||
      available(newItem) < 1 ||
      (oldItem.slot && oldItem.slot !== patch.slot)
    ) {
      diagnostic(reg, 'action_invalid_swap');
      return null;
    }
    const conflict = slotConflict(reg, newItem.id, patch.slot);
    if (conflict && conflict.id !== oldItem.id) {
      diagnostic(reg, 'action_slot_occupied', conflict.id);
      return null;
    }
    oldItem.location = 'inventory';
    oldItem.slot = null;
    newItem.possession = 'owned';
    newItem.location = 'equipped';
    newItem.slot = patch.slot;
    return newItem;
  }
  const item = own(reg.items, patch.id);
  if (!item) {
    diagnostic(reg, 'patch_unknown_id', patch.id || patch.action);
    return null;
  }
  if (patch.action) {
    if (['transfer', 'consume', 'destroy'].includes(patch.action)) {
      if (patch.quantity == null && available(item) > 1) {
        diagnostic(reg, 'action_quantity_required', item.id);
        return null;
      }
      if (!removeQuantity(item, patch.quantity)) {
        diagnostic(reg, 'action_insufficient_quantity', item.id);
        return null;
      }
      if (item.possession === 'removed') item.removedReason = patch.reason || patch.action;
    } else if (patch.action === 'acquire') {
      if (patch.quantity === 'all') {
        diagnostic(reg, 'action_bad_quantity', item.id);
        return null;
      }
      const held = item.possession === 'owned' && item.location !== 'unknown';
      const have = item.possession === 'owned' ? available(item) : 0;
      if (!validAmount(have + (patch.quantity || 1))) {
        diagnostic(reg, 'action_bad_quantity', item.id);
        return null;
      }
      item.count = have + (patch.quantity || 1);
      item.possession = 'owned';
      if (!held) {
        item.location = 'inventory';
        item.slot = null;
      }
      item.removedReason = null;
    } else if (patch.action === 'set') {
      // An absolute balance, for money whose narrative total (a status window)
      // drifted from the stack. Only money has a balance; zero keeps it held.
      if (!isCurrency(item)) {
        diagnostic(reg, 'action_set_not_currency', item.id);
        return null;
      }
      if (!validAmount(patch.fields.count)) {
        diagnostic(reg, 'action_bad_quantity', item.id);
        return null;
      }
      item.count = patch.fields.count;
      item.possession = 'owned';
      if (item.location === 'unknown' || item.location === 'equipped') item.location = 'inventory';
      item.slot = null;
      item.removedReason = null;
    } else if (patch.action === 'restore') {
      item.count = patch.quantity === 'all' ? 1 : patch.quantity || Math.max(available(item), 1);
      item.possession = 'owned';
      item.location = 'inventory';
      item.slot = null;
      item.removedReason = null;
    } else if (patch.action === 'equip') {
      const conflict = slotConflict(reg, item.id, patch.slot);
      const failure = !patch.slot
        ? 'action_slot_required'
        : item.possession !== 'owned'
          ? 'action_acquire_required'
          : available(item) < 1
            ? 'action_insufficient_quantity'
            : conflict
              ? 'action_slot_occupied'
              : null;
      if (failure) {
        diagnostic(reg, failure, conflict ? conflict.id : item.id);
        return null;
      }
      item.possession = 'owned';
      item.location = 'equipped';
      item.slot = patch.slot;
    } else if (patch.action === 'unequip') {
      if (item.location !== 'equipped') {
        diagnostic(reg, 'action_not_equipped', item.id);
        return null;
      }
      item.location = 'inventory';
      item.slot = null;
    } else if (patch.action === 'move') {
      const destination = patch.fields.location || patch.destination;
      if (!LOCATIONS.has(destination) || destination === 'equipped' || item.possession === 'removed') {
        diagnostic(reg, 'action_invalid_move', item.id);
        return null;
      }
      item.location = destination;
      item.slot = null;
    }
    return item;
  }
  // The lock list is never a field: only a reader patch's `lock` sets it.
  const given = Object.fromEntries(Object.entries(patch.fields || {}).filter(([key]) => key !== 'locked'));
  const fields = reader ? given : unlockedFields(item, given);
  if (fields === null || (fields && Object.keys(fields).length < Object.keys(given).length))
    diagnostic(reg, 'patch_locked_field', item.id);
  const held = reader ? [] : lockList(item.locked);
  const before = held.length ? clone(item) : null;
  if (reader && Array.isArray(patch.lock)) {
    const locked = lockList(patch.lock);
    if (locked.length) item.locked = locked;
    else delete item.locked;
  }
  if (patch.op === 'merge') {
    if (fields) applyFields(item, fields);
    if (before) holdLocked(item, before, held);
  } else if (patch.op === 'remove') {
    // Money never leaves the wallet: losing all of it is a held balance of 0.
    // The reader deleting it from the item list removes it for real.
    const money = isCurrency(item) && !reader && patch.reason !== 'manual_remove';
    item.possession = money ? 'owned' : 'removed';
    item.location = money ? 'inventory' : 'unknown';
    item.slot = null;
    item.count = 0;
    item.removedReason = money ? null : patch.reason;
  } else if (patch.op === 'restore') {
    applyFields(item, fields || {});
    if (before) holdLocked(item, before, held);
    if (!POSSESSIONS.has(item.possession) || item.possession === 'removed') item.possession = 'owned';
    if (!LOCATIONS.has(item.location) || item.location === 'unknown') item.location = 'inventory';
    if (item.location === 'equipped' && (!item.slot || slotConflict(reg, item.id, item.slot)))
      item.location = 'inventory';
    if (item.location !== 'equipped') item.slot = null;
    item.count = Math.max(1, Number(item.count) || 1);
    item.removedReason = null;
  }
  return item;
}

function applyEvent(reg, event) {
  if (!event || !event.kind) return null;
  // `reader` marks an edit or reappraisal the reader asked for; model transports never carry it.
  const reader = event.reader === true;
  return event.kind === 'exam' ? applyExam(reg, event.item, reader) : applyPatch(reg, event.patch, reader);
}

function collectTransports(text) {
  const matches = [];
  // The body may not contain another opener of the same tag. Otherwise a tag named in leaked
  // reasoning pairs with the real closer at the end and swallows the whole response.
  const xml = /<(itemExam|itemPatch|itemx)\b([^>]*)>((?:(?!<\1\b)[\s\S])*?)<\/\1\s*>/gi;
  const bracket = /\[(?:itemx|아이템)\s*:\s*([^\]\r\n]*)\]/gi;
  let m;
  while ((m = xml.exec(text)))
    matches.push({ start: m.index, end: xml.lastIndex, raw: m[0], kind: 'xml', tag: m[1], attrs: m[2], body: m[3] });
  while ((m = bracket.exec(text)))
    matches.push({ start: m.index, end: bracket.lastIndex, raw: m[0], kind: 'bracket', body: m[1] });
  return matches
    .sort((a, b) => a.start - b.start || b.end - a.end)
    .filter((one, index, all) => !all.slice(0, index).some((prev) => one.start < prev.end));
}

// An unclosed opener is a truncated transport only when fields follow it or the text ends
// there. A tag merely named in prose is dropped as a token; its paragraph stays.
function truncatedOpener(text, openerRe, fieldRe) {
  openerRe.lastIndex = 0;
  let m;
  while ((m = openerRe.exec(text))) {
    const rest = text.slice(m.index + m[0].length).trimStart();
    if (!m[0].endsWith('>') || !rest || fieldRe.test(rest)) return m;
  }
  return null;
}

function stripResidualTransport(text) {
  let out = String(text);
  const opener = truncatedOpener(
    out,
    /<(?:itemExam|itemPatch|itemx)\b[^>\n]*>?/gi,
    new RegExp(`^</?(?:${TRANSPORT_TAG_ALT}|itemExam|itemPatch|itemx)\\b`, 'i')
  );
  if (opener) {
    let boundary = out.indexOf('\n\n', opener.index);
    while (boundary >= 0) {
      const suffix = out.slice(boundary + 2).trimStart();
      if (!new RegExp(`^</?(?:${TRANSPORT_TAG_ALT})\\b`, 'i').test(suffix)) break;
      boundary = out.indexOf('\n\n', boundary + 2);
    }
    out = boundary < 0 ? out.slice(0, opener.index) : out.slice(0, opener.index) + out.slice(boundary + 2);
  }
  const bracket = /\[(?:itemx|아이템)\s*:/i.exec(out);
  if (bracket) out = out.slice(0, bracket.index) + out.slice(bracket.index).replace(/^[^\r\n]*/, '');
  out = out.replace(/<\/?(?:itemExam|itemPatch|itemx)\b[^>]*>?/gi, '');
  return out
    .replace(/^\s*```(?:xml)?\s*$/gim, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function comparisonView(item) {
  if (!item) return null;
  const keys = [
    'id',
    'name',
    'possession',
    'power',
    'durability',
    'rarity',
    'displayRarity',
    'count',
    'required',
    'cost',
    'status',
    'level',
    'mastery',
    'rank',
    'cooldown',
    'relation',
    'threat'
  ];
  const out = Object.fromEntries(keys.filter((key) => item[key] != null).map((key) => [key, item[key]]));
  if (Array.isArray(item.effects))
    out.effects = item.effects.map((one) => (typeof one === 'string' ? one : { name: one.name }));
  return out;
}

// A model may echo its read-only inventory context. This is NOT an event:
// never replay possession/count from these rows or synthesize item exams.
function stripInventoryEcho(content) {
  const source = String(content || '');
  if (!source.includes('[ITEMX')) return source;
  const lines = source.match(/[^\n]*\n|[^\n]+$/g) || [];
  const header = /^\s*\[ITEMX(?: v2| 2 · CURRENT INVENTORY · authoritative)\]\s*$/;
  const row = (line) => {
    if (line.trim().startsWith(WALLET_PREFIX) || OMITTED_RE.test(line.trim())) return true;
    const cells = line
      .trim()
      .replace(/^[-*]\s+/, '')
      .split('|')
      .map((x) => x.trim());
    if (
      cells.length >= 10 &&
      ID_RE.test(cells[0]) &&
      cells[1] &&
      RARITIES.has(cells[4]) &&
      THEMES.has(cells[6]) &&
      /^(observed|owned|removed)$/.test(cells[7]) &&
      /^(inventory|equipped|storage|unknown)$/.test(cells[8]) &&
      /^\d+$/.test(cells[9])
    )
      return true;
    const fields = Object.fromEntries(
      cells.map((cell) => {
        const i = cell.indexOf('=');
        return i < 0 ? ['', ''] : [cell.slice(0, i), cell.slice(i + 1)];
      })
    );
    return (
      ID_RE.test(fields.id || '') &&
      !!fields.name &&
      RARITIES.has(fields.rarity) &&
      /^(observed|owned|removed)$/.test(fields.possession || 'owned') &&
      /^(inventory|equipped|storage|unknown)$/.test(fields.location || 'inventory') &&
      /^\d+$/.test(fields.count || '')
    );
  };
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!header.test(lines[i])) {
      out.push(lines[i]);
      continue;
    }
    let end = i + 1,
      rows = 0;
    while (end < lines.length) {
      if (!lines[end].trim()) {
        end++;
        continue;
      }
      if (!row(lines[end])) break;
      rows++;
      end++;
    }
    if (!rows) {
      out.push(lines[i]);
      continue;
    }
    if (ANCHOR_RULES.includes(lines[end]?.trim())) end++;
    if (
      lines[end]?.trim() ===
      'Read-only context: never copy this inventory table or its header into the response. Output only settled event transports beside the narrative.'
    )
      end++;
    // Remove a fence only when this entire fenced block was the owned table.
    const fence = out[out.length - 1]?.trim().match(/^(`{3,}|~{3,})(?:text|plaintext)?$/);
    if (fence && lines[end]?.trim() === fence[1]) {
      out.pop();
      end++;
    }
    i = end - 1;
  }
  return out.join('');
}

// A transport tag written inside `inline code` is a mention (reasoning that leaked into the
// body, a model quoting its own protocol), never a transport.
const QUOTED_TRANSPORT_RE =
  /`[^`\n]*<\/?(?:itemExam|itemPatch|itemx|skillExam|skillPatch|monsterExam|monsterPatch)\b[^`\n]*`/gi;
function protectPlanning(content, extract) {
  // Planning text is not an instruction source. Fail closed on an unclosed block.
  const original = String(content || '');
  const planning = /<(?:Thoughts|Thought|think|thinking|DSThink|reasoning|analysis)\b[^>]*>/i.test(original);
  QUOTED_TRANSPORT_RE.lastIndex = 0;
  const quoted = QUOTED_TRANSPORT_RE.test(original);
  if (!planning && !quoted) return null;
  const blocks = [];
  let prefix = '__ITEMX_PROTECTED__';
  while (original.includes(prefix)) prefix += '_';
  const keep = (block) => {
    const key = prefix + blocks.length + '__';
    blocks.push([key, block]);
    return key;
  };
  let masked = planning
    ? original.replace(
        /<(Thoughts|Thought|think|thinking|DSThink|reasoning|analysis)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi,
        keep
      )
    : original;
  masked = masked.replace(QUOTED_TRANSPORT_RE, keep);
  const result = extract(masked);
  // Restore in reverse so a quoted span inside a planning block comes back inside it.
  for (const [key, block] of blocks.reverse()) result.content = result.content.replace(key, () => block);
  return result;
}

function extractResponse(content, baseRegistry = newRegistry(), options = {}) {
  const protectedResult = protectPlanning(content, (masked) => extractResponse(masked, baseRegistry, options));
  if (protectedResult) return protectedResult;
  const text = stripInventoryEcho(content);
  // Called on every streamed flush: text without a transport costs no registry copy.
  // The caller's registry comes back as it is; nothing here or downstream writes to it.
  if (!/(?:<\/?(?:itemExam|itemPatch|itemx)\b|\[(?:itemx|아이템)\s*:)/i.test(text))
    return { content: text, registry: baseRegistry || newRegistry(), events: [], errors: [] };
  const reg = clone(baseRegistry || newRegistry());
  const transports = collectTransports(text);
  const out = [];
  const events = [];
  const errors = [];
  let cursor = 0;
  const parsedParts = transports.map((part, index) =>
    part.kind === 'xml'
      ? parseXml(part.tag, part.attrs, part.body, `${part.raw}:${index}`)
      : parseBracket(part.body, `${part.raw}:${index}`)
  );
  // Ids this response appraises for the first time. A transform that makes one of them
  // may stand before or after its exam; the mark travels with the event so replay agrees.
  const appraisedHere = new Set(
    parsedParts.filter((one) => one.item && !own(reg.items, one.item.id)).map((one) => one.item.id)
  );
  transports.forEach((part, index) => {
    out.push(text.slice(cursor, part.start));
    const parsed = parsedParts[index];
    let event = parsed.item
      ? { kind: 'exam', item: parsed.item }
      : parsed.patch
        ? { kind: 'patch', patch: parsed.patch }
        : { error: parsed.error || 'invalid_transport' };
    if (!event.error) event = resolveCurrencyEvent(reg, event);
    if (!event.error && options.prepareEvent) {
      event = options.prepareEvent(event, reg);
      if (!event) {
        cursor = part.end;
        return;
      }
    }
    if (!event.error && event.kind === 'patch' && event.patch.action === 'transform') {
      const fresh = [...new Set((event.patch.outputs || []).map((row) => row.id))].filter((id) =>
        appraisedHere.has(id)
      );
      // Only the first transform makes it; a second one adds to what is then there.
      for (const id of fresh) appraisedHere.delete(id);
      if (fresh.length) event = { kind: 'patch', patch: { ...event.patch, fresh } };
    }
    const view = event.error
      ? null
      : (() => {
          const previous = comparisonView(own(reg.items, event.kind === 'exam' ? event.item.id : event.patch.id));
          const applied = clone(applyEvent(reg, event));
          return applied ? { applied, previous } : null;
        })();
    if (view) {
      events.push(event);
      out.push(marker({ v: VERSION, event, view: view.applied, previous: view.previous }));
    } else {
      const error = event.error || reg.diagnostics.at(-1)?.code || 'event_apply_failed';
      errors.push(error);
      out.push(marker({ v: VERSION, error }));
    }
    cursor = part.end;
  });
  out.push(text.slice(cursor));
  return { content: stripResidualTransport(out.join('')), registry: reg, events, errors };
}

function messageText(message) {
  return typeof message?.data === 'string' ? message.data : typeof message?.content === 'string' ? message.content : '';
}
function requestView(text) {
  return String(text || '').replace(MARKER_RE, (_, encoded) => {
    const payload = decodePayload(encoded);
    const item = payload?.event?.kind === 'exam' ? payload.event.item : null;
    return item ? `[${resolveItemEmoji(item)} ${item.name} | id=${item.id}]` : '';
  });
}
// Rows of the request anchor. A row prints possession and location only when they differ
// from the usual owned / inventory; ANCHOR_RULE says so. stripInventoryEcho knows every line.
const ANCHOR_RULE =
  'Rows without possession/location are owned, in inventory. Use existing ids. Emit events only for settled item creation or change.';
const ANCHOR_RULES = [ANCHOR_RULE, 'Use existing ids. Emit events only for settled item creation or change.'];
const OMITTED_RE = /^- \(\d+ older items? not listed\)$/;
function anchorRow(item) {
  const bits = [`id=${item.id}`, `name=${item.name}`, `type=${item.itemType}`, `rarity=${item.rarity}`];
  if (item.possession !== 'owned') bits.push(`possession=${item.possession}`);
  if (item.location !== 'inventory') bits.push(`location=${item.location}`);
  bits.push(`count=${item.count || 0}`);
  // Continuity only: the model patches by id and never re-appraises, so
  // effect descriptions and the visual theme stay in the ledger, not in
  // every request.
  for (const key of ANCHOR_OPTIONAL) if (key !== 'theme' && item[key]) bits.push(`${key}=${item[key]}`);
  if (item.effects?.length)
    bits.push(
      `effects=${item.effects
        .slice(0, 3)
        .map((one) => one.name)
        .join(' ;; ')}`
    );
  return `- ${bits.join(' | ')}`;
}
function anchor(snapshot, max = 12000) {
  const reg = snapshot?.registry || newRegistry();
  // Held money is the WALLET line; it is not listed a second time as a row.
  const rows = reg.order
    .map((id) => reg.items[id])
    .filter((item) => item && !(item.possession === 'owned' && isCurrency(item)))
    .map((item) => ({ equipped: item.location === 'equipped', line: anchorRow(item) }));
  const lines = ['[ITEMX 2 · CURRENT INVENTORY · authoritative]', walletLine(reg)];
  // Over budget, the oldest rows give way (worn gear last): the newest items are the ones
  // the model is about to patch. What stays keeps its order, worn gear first.
  let length = lines.join('\n').length + rows.reduce((sum, row) => sum + row.line.length + 1, 0);
  let omitted = 0;
  const note = () => (omitted ? `- (${omitted} older item${omitted > 1 ? 's' : ''} not listed)`.length + 1 : 0);
  for (const worn of [false, true])
    for (const row of rows) {
      if (length + note() <= max) break;
      if (row.equipped !== worn) continue;
      row.omitted = true;
      omitted += 1;
      length -= row.line.length + 1;
    }
  for (const worn of [true, false])
    for (const row of rows) if (row.equipped === worn && !row.omitted) lines.push(row.line);
  if (omitted) lines.push(`- (${omitted} older item${omitted > 1 ? 's' : ''} not listed)`);
  lines.push(ANCHOR_RULE);
  lines.push(
    'Read-only context: never copy this inventory table or its header into the response. Output only settled event transports beside the narrative.'
  );
  return lines.join('\n');
}

export {
  VERSION,
  MARKER_RE,
  RARITY_LABELS,
  LOCKABLE,
  modelEvent,
  openMissing,
  RARITIES,
  THEMES,
  AFFINITIES,
  CONDITIONS,
  esc,
  decodeEntities,
  fnv1a,
  marker,
  decodePayload,
  parseXml,
  parseBracket,
  normalizeItem,
  normalizePatch,
  isCurrency,
  parseAmount,
  resolveCurrencyEvent,
  walletLine,
  newRegistry,
  applyEvent,
  extractResponse,
  protectPlanning,
  truncatedOpener,
  stripInventoryEcho,
  comparisonView,
  requestView,
  anchor,
  ITEM_FIELDS,
  BACKUP_FIELDS,
  DETAIL_FIELDS,
  ANCHOR_OPTIONAL,
  TRANSPORT_TAG_ALT,
  messageText,
  clone,
  isUsableGlyph,
  itemEmojiFallback,
  resolveItemEmoji,
  resolveSkillGlyph,
  resolveMonsterGlyph
};
