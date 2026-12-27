/* ITEMX 2 shared renderer. The chat body and plugin inventory call this file. */
import * as Core from '../engine/core.js';
import { t } from '../i18n.js';
const esc = Core.esc;
// Table lookups by a model-supplied key: own entries only, so `constructor`
// or `__proto__` never resolves to something from Object.prototype.
const own = (table, key) => (typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : undefined);
const plain = (value) => (value == null ? '' : String(value).trim());
// Counts come from the model: clamp to a finite, exactly representable number.
const COUNT_LIMIT = Number.MAX_SAFE_INTEGER;
function countNumber(value) {
  const number = typeof value === 'number' ? value : Number(String(value ?? '').replace(/[,_\s]/g, ''));
  return Number.isNaN(number) ? 0 : Math.max(-COUNT_LIMIT, Math.min(COUNT_LIMIT, number));
}
const grouped = (number) => number.toLocaleString('en-US', { maximumFractionDigits: 2 });
const countFull = (value) => grouped(countNumber(value));
// 1,520 stays as written; from `limit` up it is cut (never rounded up) to 12.3억.
const COUNT_UNITS = [
  [1e12, t('render.unit-trillion')],
  [1e8, t('render.unit-hundred-million')],
  [1e4, t('render.unit-ten-thousand')]
];
function countShort(value, limit = 1e7) {
  const number = countNumber(value),
    size = Math.abs(number);
  if (size < limit) return grouped(number);
  const [unit, suffix] = COUNT_UNITS.find(([floor]) => size >= floor) || [1, ''];
  return `${number < 0 ? '-' : ''}${grouped(Math.floor((size / unit) * 10) / 10)}${suffix}`;
}
const affinities = {
  fire: { name: t('render.001'), icon: '🔥', c: '#ff7a3d', g: 'rgba(255,122,61,.42)' },
  ice: { name: t('render.002'), icon: '❄️', c: '#58cbf5', g: 'rgba(88,203,245,.40)' },
  lightning: { name: t('render.003'), icon: '⚡', c: '#f5d13c', g: 'rgba(245,209,60,.38)' },
  wind: { name: t('render.004'), icon: '🌪️', c: '#86e5c4', g: 'rgba(134,229,196,.34)' },
  earth: { name: t('render.005'), icon: '🪨', c: '#c69a5c', g: 'rgba(198,154,92,.34)' },
  light: { name: t('render.006'), icon: '☀️', c: '#ffe6a8', g: 'rgba(255,230,168,.40)' },
  dark: { name: t('render.007'), icon: '🌑', c: '#9a6bff', g: 'rgba(154,107,255,.42)' },
  arcane: { name: t('render.008'), icon: '✦', c: '#7f9cff', g: 'rgba(127,156,255,.40)' },
  poison: { name: t('render.009'), icon: '☠️', c: '#a6e34a', g: 'rgba(166,227,74,.36)' },
  blood: { name: t('render.010'), icon: '🩸', c: '#d1354f', g: 'rgba(209,53,79,.42)' },
  void: { name: t('render.011'), icon: '🕳️', c: '#ff5ec2', g: 'rgba(255,94,194,.42)' }
};
const crafts = {
  arcane: {
    name: t('render.012'),
    eyebrow: 'ITEMX · APPRAISAL',
    shapes: ['shard', 'shard', 'shard', 'diamond'],
    paths: ['rise', 'drift', 'pulse'],
    colors: [
      ['#d8b25c', '#f6e6bd'],
      ['#b8873a', '#ffe9b5']
    ],
    accent: '#d8b25c',
    glow: 'rgba(216,178,92,.30)',
    ambient: { rays: 4, veil: 5 }
  },
  forged: {
    name: t('render.013'),
    eyebrow: 'FORGE · ASSAY',
    shapes: ['ash', 'ash', 'ash', 'shard'],
    paths: ['rise', 'drift'],
    colors: [
      ['#e07a3a', '#ffd0a0'],
      ['#8a6440', '#e8b184']
    ],
    accent: '#e07a3a',
    glow: 'rgba(224,122,58,.30)',
    ambient: { fog: 3, rays: 4, veil: 5 }
  },
  oriental: {
    name: t('render.014'),
    eyebrow: '兵器鑑定',
    shapes: ['ash', 'ash', 'ash', 'petal'],
    paths: ['sway', 'sway', 'drift'],
    colors: [
      ['#b9aa91', '#756957'],
      ['#d0b67f', '#8b7045'],
      ['#a33a40', '#e08a83']
    ],
    accent: '#b82f36',
    glow: 'rgba(184,47,54,.22)',
    ambient: { fog: 3, rays: 4, veil: 5 }
  },
  clockwork: {
    name: t('render.015'),
    eyebrow: 'ATELIER · No.',
    shapes: ['gear', 'gear', 'gear', 'block'],
    paths: ['turn', 'rise'],
    colors: [
      ['#c98a2e', '#f3dfae'],
      ['#a9803c', '#ffe4b0']
    ],
    accent: '#c98a2e',
    glow: 'rgba(201,138,46,.32)',
    ambient: { scan: 4, veil: 5 }
  },
  synthetic: {
    name: t('render.016'),
    eyebrow: 'GEAR SCAN',
    shapes: ['block', 'block', 'block', 'streak'],
    paths: ['jitter', 'rise'],
    colors: [
      ['#4ef2ff', '#0a3a44'],
      ['#ff3d6e', '#3a0d1c']
    ],
    accent: '#4ef2ff',
    glow: 'rgba(78,242,255,.35)',
    ambient: { scan: 1, veil: 3 }
  },
  celestial: {
    name: t('render.017'),
    eyebrow: 'ASTRA · AUGURY',
    shapes: ['cross', 'cross', 'cross', 'diamond'],
    paths: ['pulse', 'rise', 'drift'],
    colors: [
      ['#ffd98a', '#fff6e0'],
      ['#9fb4ff', '#e6ecff']
    ],
    accent: '#ffd98a',
    glow: 'rgba(255,217,138,.30)',
    ambient: { rays: 2, veil: 3 }
  },
  organic: {
    name: t('render.018'),
    eyebrow: 'SYLVAN · READING',
    shapes: ['petal', 'petal', 'petal', 'ash'],
    paths: ['sway', 'drift'],
    colors: [
      ['#7fe0a1', '#eafbe6'],
      ['#4a9c62', '#bff0cd']
    ],
    accent: '#7fe0a1',
    glow: 'rgba(127,224,161,.28)',
    ambient: { fog: 2, rays: 4, veil: 5 }
  }
};
const reactions = {
  'fire+wind': [t('render.019'), t('render.020')],
  'fire+ice': [t('render.021'), t('render.022')],
  'ice+lightning': [t('render.023'), t('render.024')],
  'fire+light': [t('render.025'), t('render.026')],
  'dark+void': [t('render.027'), t('render.028')],
  'blood+poison': [t('render.029'), t('render.030')],
  'earth+wind': [t('render.031'), t('render.032')]
};
const rarityLabels = {
  normal: t('render.033'),
  magic: t('render.034'),
  rare: t('render.035'),
  unique: t('render.036'),
  epic: t('render.037'),
  legendary: t('render.038'),
  mythical: t('render.039'),
  empyrean: t('render.040')
};
const particleBudget = {
  normal: 4,
  magic: 6,
  rare: 8,
  unique: 16,
  epic: 16,
  legendary: 16,
  mythical: 16,
  empyrean: 16
};
const ambientLevel = { normal: 1, magic: 2, rare: 3, unique: 3, epic: 4, legendary: 4, mythical: 5, empyrean: 5 };
const locationLabels = {
  inventory: t('render.041'),
  equipped: t('presentation.046'),
  storage: t('render.043'),
  unknown: t('render.044')
};
const possessionLabels = { observed: t('ui-panel.049'), owned: t('ui-panel.051'), removed: t('ui-panel.badge-loss') };
// How a removed item left: the action of the event that removed it.
const removedLabels = {
  transfer: t('render.removed-transfer'),
  consume: t('render.removed-consume'),
  destroy: t('render.removed-destroy')
};
// The sub line of a removed item: how it left and why, never a location.
function removedLine(item, action) {
  const label = own(removedLabels, action) || possessionLabels.removed;
  const reason = String(item.removedReason || '').trim();
  return reason && !/^[a-z_]+$/.test(reason) ? `${label} · ${reason}` : label;
}
const rarityColors = {
  normal: '#5c6577',
  magic: '#6fa8e8',
  rare: '#45c8c0',
  unique: '#a888f0',
  epic: '#dd7be0',
  legendary: '#f0a640',
  mythical: '#ff7a7a',
  empyrean: '#ffe9a8'
};

const keyFor = (a, b) => [a, b].sort().join('+');
const reactionFor = (a, b) =>
  own(reactions, keyFor(a, b)) || [
    t('render.048'),
    t('render.dual-resonance-desc', own(affinities, a)?.name || a, own(affinities, b)?.name || b)
  ];
const itemVars = (item) => {
  const craft = own(crafts, item.theme) || crafts.arcane,
    primary = own(affinities, item.affinity) || { c: craft.accent, g: craft.glow },
    secondary = own(affinities, item.affinity2) || primary;
  return `--p:${primary.c};--pg:${primary.g};--s:${secondary.c};--sg:${secondary.g};--rk:${own(rarityColors, item.rarity) || rarityColors.normal}`;
};

function currentEffects(item, motion = 'full') {
  if (motion === 'off') return '';
  const craft = own(crafts, item.theme) || crafts.arcane,
    rarity = own(rarityLabels, item.rarity) ? item.rarity : 'normal';
  const level = ambientLevel[rarity] || 1,
    count = motion === 'lite' ? Math.min(3, particleBudget[rarity] || 4) : particleBudget[rarity] || 4;
  let rays = '';
  if (craft.ambient.rays && level >= craft.ambient.rays)
    [4, 44, 77, 119, 158, 196, 233, 271, 306, 339].forEach((r, i) => {
      rays += `<i style="--r:${r}deg;--w:${[9.81, 5.38, 14.23, 6.35, 11.54, 8.08, 15.58, 5.77, 10.77, 4.81][i]}%"></i>`;
    });
  let motes = '';
  const seed = parseInt(Core.fnv1a(item.id || item.name || '?'), 16) || 1;
  for (let i = 0; i < count; i++) {
    const n = seed + i * 43,
      z = 2 + (n % 5) * 0.75,
      shape = craft.shapes[n % craft.shapes.length],
      path = craft.paths[(n * 3 + 1) % craft.paths.length],
      pair = craft.colors[n % craft.colors.length];
    motes += `<i class="craft-mote shape-${shape} path-${path} ${shape === 'diamond' ? 'diamond' : ''}" style="--x:${n % 101}%;--z:${z}px;--mh:${z * 2.8}px;--ca:${pair[0]};--cb:${pair[1]};--o:${0.22 + (n % 4) * 0.1};--d:${7 + (n % 8)}s;--delay:-${(n % 9) * 0.75}s;--drift:${-34 + (n % 69)}px;--drift2:${(34 - (n % 69)) * 0.7}px"></i>`;
  }
  const fog =
    craft.ambient.fog && level >= craft.ambient.fog
      ? '<div class="current-fog"><span class="current-fog-visual"></span></div>'
      : '';
  const scan = craft.ambient.scan && level >= craft.ambient.scan ? '<div class="current-scan"></div>' : '';
  const veil =
    craft.ambient.veil && level >= craft.ambient.veil
      ? '<div class="current-veil"><span class="current-veil-visual"></span></div>'
      : '';
  return `<div class="current-fx">${rays ? `<div class="current-rays">${rays}</div>` : ''}${fog}${scan}${veil}${motes}</div>`;
}

// Affinities whose signature is a field rather than particles get one body layer.
const bodyLayers = { wind: 'wind', earth: 'earth', dark: 'dark', arcane: 'arcane', blood: 'blood', void: 'void' };

function affinityEffects(kind, role, rarity, motion = 'full') {
  if (!kind || !own(affinities, kind) || motion === 'off') return '';
  const a = affinities[kind],
    tag = kind === 'lightning' ? 'b' : 'i',
    budgetScale = Math.max(0.28, (own(particleBudget, rarity) || 4) / 16);
  let count =
    kind === 'lightning'
      ? 10
      : kind === 'ice'
        ? 12
        : kind === 'wind'
          ? 8
          : kind === 'fire'
            ? 14
            : kind === 'poison'
              ? 12
              : 10;
  count = Math.max(
    motion === 'lite' ? 1 : 3,
    Math.ceil(count * budgetScale * (role === 'secondary' ? 0.68 : 1) * (motion === 'lite' ? 0.2 : 1))
  );
  let bits = '';
  for (let i = 0; i < count; i++) {
    const style = `--x:${(i * 37 + 11) % 98}%;--y:${(i * 29 + 7) % 91}%;--z:${4 + (i % 5) * 2.3}px;--h:${24 + (i % 6) * 9}px;--iw:${2.5 + (i % 5) * 1.4}px;--ih:${10 + (i % 5) * 3.5}px;--ph:${7 + (i % 5) * 2.4}px;--d:${2.5 + (i % 7) * 0.76}s;--delay:-${(i % 8) * 0.63}s;--drift:${-42 + ((i * 23) % 85)}px;--sk:${-18 + ((i * 11) % 37)}deg;--r:${-38 + ((i * 31) % 77)}deg;--ac:${a.c}`;
    bits += `<${tag} style="${style}"></${tag}>`;
  }
  const secondary = role === 'secondary' ? ' secondary' : '';
  // Body layers per affinity: flame sheets, strike flash, cauldron haze, descending light.
  // Their opacity scales with the card's rarity intensity (--int), so low tiers stay quiet.
  const extra =
    kind === 'lightning'
      ? `<div class="lightning-field${secondary}" style="--ac:${a.c}"></div><div class="lightning-flash${secondary}" style="--ac:${a.c}"></div>`
      : kind === 'ice'
        ? `<div class="ice-cracks${secondary}" style="--ac:${a.c}"></div>`
        : kind === 'fire'
          ? `<div class="affinity-flames${secondary}" style="--ac:${a.c}"><b class="af-f2"></b><b class="af-f1"></b><b class="af-f3"></b></div>`
          : kind === 'poison'
            ? `<div class="poison-miasma${secondary}" style="--ac:${a.c}"></div>`
            : kind === 'light'
              ? `<div class="light-veilfall${secondary}" style="--ac:${a.c}"></div><div class="light-ground${secondary}" style="--ac:${a.c}"></div>`
              : own(bodyLayers, kind)
                ? `<div class="affinity-body body-${bodyLayers[kind]}${secondary}" style="--ac:${a.c}"></div>`
                : '';
  const movingSignature = ['fire', 'wind', 'earth', 'light', 'dark', 'poison', 'blood', 'void'].includes(kind);
  const signature =
    kind === 'ice'
      ? ''
      : `<div class="affinity-signature sig-${kind}${secondary}" style="--ac:${a.c}">${movingSignature ? '<span class="affinity-signature-visual"></span>' : ''}</div>`;
  return `${signature}${extra}<div class="afx afx-${kind}${role === 'secondary' ? ' afx-secondary' : ''}" style="--ac:${a.c}">${bits}</div>`;
}

const reviewLabels = {
  power: t('render.050'),
  required: t('render.051'),
  durability: t('render.052'),
  cost: t('render.053'),
  effects: t('render.054'),
  augments: t('render.055'),
  level: t('render.056'),
  mastery: t('render.057'),
  cooldown: t('presentation.031')
};
const known = (value) =>
  value != null && String(value).trim() !== '' && !/^(?:미상|미분류|unknown|none)$/i.test(String(value));
const skillStatusLabels = {
  learned: t('codex.status-learned'),
  equipped: t('codex.status-equipped'),
  sealed: t('codex.status-sealed'),
  lost: t('codex.status-lost')
};
const relationLabels = {
  hostile: t('codex.rel-hostile'),
  sparring: t('codex.rel-sparring'),
  neutral: t('codex.rel-neutral'),
  allied: t('codex.rel-allied'),
  unknown: t('codex.rel-unknown')
};
const encounterStatusLabels = {
  active: t('presentation.018'),
  ended: t('presentation.023'),
  escaped: t('presentation.022'),
  defeated: t('presentation.021'),
  dead: t('presentation.020'),
  unknown: t('presentation.009')
};
// A count reads with thousands separators; domain enums read in the user's locale.
function changeValue(key, value, domain = 'item') {
  const raw = String(value);
  if (key === 'count' && /^\d+$/.test(raw)) return Number(raw).toLocaleString('en-US');
  const lowered = raw.trim().toLowerCase();
  if (domain === 'skill' && key === 'status') return own(skillStatusLabels, lowered) || raw;
  if (domain === 'monster' && key === 'status') return own(encounterStatusLabels, lowered) || raw;
  if (domain === 'monster' && key === 'relation') return own(relationLabels, lowered) || raw;
  if (domain === 'item' && key === 'displayRarity') return own(rarityLabels, lowered) || raw;
  return raw;
}
function changes(previous, current, domain = 'item') {
  if (!previous || !current) return [];
  const keys =
    domain === 'item'
      ? [
          ['power', t('render.050')],
          ['durability', t('render.052')],
          ['displayRarity', t('render.059')],
          ['count', t('render.060')],
          ['required', t('render.051')],
          ['cost', t('render.061')]
        ]
      : domain === 'skill'
        ? [
            ['level', t('render.056')],
            ['mastery', t('render.057')],
            ['rank', t('render.059')],
            ['cost', t('presentation.033')],
            ['cooldown', t('presentation.031')],
            ['status', t('presentation.007')]
          ]
        : [
            ['status', t('render.064')],
            ['relation', t('presentation.008')],
            ['threat', t('presentation.010')]
          ];
  const out = keys
    .filter(([key]) => known(previous[key]) && known(current[key]) && String(previous[key]) !== String(current[key]))
    .map(([key, label]) => ({
      key,
      label,
      before: changeValue(key, previous[key], domain),
      after: changeValue(key, current[key], domain)
    }));
  const effects = (entity) =>
    (Array.isArray(entity.effects) ? entity.effects : [])
      .map((one) => (typeof one === 'string' ? one : one?.name))
      .filter(Boolean);
  if (Array.isArray(previous.effects) && Array.isArray(current.effects)) {
    const before = effects(previous),
      after = effects(current);
    for (const name of after.filter((name) => !before.includes(name)))
      out.push({ key: 'effects', label: t('render.067'), before: '', after: name });
    for (const name of before.filter((name) => !after.includes(name)))
      out.push({ key: 'effects', label: t('render.068'), before: name, after: '' });
  }
  return out.slice(0, 6);
}
function changesHtml(previous, current, domain = 'item') {
  const rows = changes(previous, current, domain);
  if (!rows.length) return '';
  return `<section class="itemx2-change-note" aria-label="${t('render.changes')}"><strong>${t('render.changes')}</strong>${rows.map((row) => `<span><small>${esc(row.label)}</small>${row.before ? `<del>${esc(row.before)}</del>` : ''}${row.before && row.after ? '<b aria-hidden="true">→</b>' : ''}${row.after ? `<em>${esc(row.after)}</em>` : ''}</span>`).join('')}</section>`;
}
function reviewHtml(review, entity) {
  const source = { main: t('render.069'), auxiliary: t('render.070'), manual: t('render.071') }[review?.source] || '';
  const missing = (Array.isArray(review?.missing) ? review.missing : []).filter((key) =>
    Object.prototype.hasOwnProperty.call(reviewLabels, key)
  );
  const inferred = (Array.isArray(entity?._inferred) ? entity._inferred : []).filter((key) =>
    Object.prototype.hasOwnProperty.call(reviewLabels, key)
  );
  if (!source && !review?.checked && !missing.length && !inferred.length) return '';
  return `<section class="itemx2-review-note ${missing.length ? 'itemx2-review-partial' : ''}">${source ? `<small>${esc(source)}</small>` : ''}${review?.checked ? `<small>${t('render.review-checked')}</small>` : ''}${inferred.length ? `<span>${t('render.review-inferred')} · ${esc(inferred.map((key) => reviewLabels[key]).join(', '))}</span>` : ''}${missing.length ? `<strong>${t('render.review-partial')}</strong><span>${t('render.review-unresolved')} · ${esc(missing.map((key) => reviewLabels[key]).join(', '))}</span><small>${t('render.review-preserved')}</small>` : ''}</section>`;
}
function eventKind(payload, domain = 'item') {
  const current = payload?.view,
    previous = payload?.previous;
  if (!current) return '';
  if (domain === 'monster')
    return previous &&
      !['defeated', 'dead', 'ended', 'escaped'].includes(previous.status) &&
      ['defeated', 'dead', 'ended', 'escaped'].includes(current.status)
      ? 'resolved'
      : '';
  if (domain === 'skill') return !previous && payload.event?.kind === 'exam' ? 'learned' : '';
  if (!previous) return 'acquired';
  const numerator = (value) => {
    const found = String(value || '').match(/^\s*(\d+(?:\.\d+)?)\s*\//);
    return found ? Number(found[1]) : null;
  };
  const before = numerator(previous?.durability),
    after = numerator(current.durability);
  if (before != null && after != null && after < before) return 'damage';
  const power = (value) => {
    const match = String(value || '')
      .replace(/,/g, '')
      .match(/^\s*(\d+(?:\.\d+)?)/);
    return match ? Number(match[1]) : null;
  };
  const from = power(previous?.power),
    to = power(current.power);
  const ranks = Object.keys(rarityLabels);
  const upgraded =
    previous &&
    ((from != null && to != null && to > from) ||
      (ranks.includes(previous.rarity) && ranks.indexOf(current.rarity) > ranks.indexOf(previous.rarity)));
  // A generic stat change is not necessarily a successful enhancement.
  return upgraded && /강화|제련|enhanc|upgrad/i.test(`${payload.event?.patch?.reason || ''} ${current.name || ''}`)
    ? 'enhanced'
    : '';
}

// Choice labels of the reader's item editor.
function editorLabels() {
  const names = (table) => Object.fromEntries(Object.entries(table).map(([key, one]) => [key, one.name]));
  return { affinity: names(affinities), theme: names(crafts), condition: { ...conditionLabels } };
}

// ── 2.6 card ──────────────────────────────────────────────────────────
// One layout for chat and drawer; the effect layer is a pack: 'prism' (light,
// grouped particles) or 'classic' (the 2.5 layer). Every class is ixp- prefixed.
const conditionLabels = {
  blessed: t('render.cond-blessed'),
  cursed: t('render.cond-cursed'),
  corrupted: t('render.cond-corrupted'),
  glitched: t('render.cond-glitched'),
  sealed: t('render.cond-sealed')
};
// Which way an affinity's sparks travel; the colour is the affinity's own.
const prismMotion = {
  fire: 'rise',
  ice: 'fall',
  lightning: 'fall',
  wind: 'drift',
  earth: 'rise',
  light: 'fall',
  dark: 'fall',
  arcane: 'rise',
  poison: 'rise',
  blood: 'fall',
  void: 'drift'
};
// One still-shaped layer behind the sparks, for the affinities that have a body.
const prismSignature = { fire: 'fire', ice: 'ice', light: 'ray' };
const RANKS = Object.keys(rarityLabels);
// From epic up a card is a dark stage with effects, whatever the skin.
const STAGE_RANK = RANKS.indexOf('epic');
// The drawer's one open card starts lower, with a calmer stage up to epic.
const DRAWER_STAGE_RANK = RANKS.indexOf('rare');
const SHEEN_RANK = RANKS.indexOf('legendary');
// Deterministic per item, so a re-render never reshuffles the particles.
function seeded(text) {
  let h = parseInt(Core.fnv1a(String(text || '?')), 16) >>> 0 || 1;
  return () => {
    h = (h + 0x6d2b79f5) >>> 0;
    let x = Math.imul(h ^ (h >>> 15), 1 | h);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

// A swarm is one 2px dot whose box-shadow draws the sparks; the whole group
// moves with a single transform+opacity animation.
const SWARM_DOTS = 38;
function prismSwarm(item, index) {
  const names = [item.affinity, item.affinity2].filter((one) => own(prismMotion, one)),
    name = names[index % (names.length || 1)],
    color = affinities[name]?.c || '#ffe9c4',
    r = seeded(`${item.id || item.name}#${index}`),
    dots = [];
  for (let i = 0; i < SWARM_DOTS; i++) {
    const glow = i % 6 === 0,
      x = Math.floor(r() * 620),
      y = Math.floor(r() * 330);
    dots.push(
      glow
        ? `${x}px ${y}px ${8 + Math.floor(r() * 9)}px 5px ${color}88`
        : `${x}px ${y}px ${Math.floor(r() * 3)}px ${(0.3 + r() * 1.6).toFixed(1)}px ${i % 3 ? color : '#fff4d8'}`
    );
  }
  return `<i class="ixp-swarm" style="box-shadow:${dots.join(',')};--k:ixp-${own(prismMotion, name) || 'rise'};--d:${(5 + r() * 3).toFixed(1)}s;--w:-${(r() * 6).toFixed(1)}s;--dx:${Math.round(r() * 60 - 30)}px"></i>`;
}

// At most four moving layers in the chat: two swarms, a sheen from legendary up, one
// signature. The drawer shows one card at a time and larger, so its stage gets four
// swarms. `fresh` is the one-shot burst: a first registration, or a detail opening.
function prismLayers(item, rank, motion, stage = false) {
  if (motion === 'off' || rank < (stage ? DRAWER_STAGE_RANK : STAGE_RANK)) return { back: '', fresh: '' };
  const lite = motion === 'lite',
    high = rank >= STAGE_RANK,
    swarms = lite ? 1 : stage && high ? 4 : 2,
    signature = [item.affinity, item.affinity2].map((one) => own(prismSignature, one)).find(Boolean);
  return {
    back: `${Array.from({ length: swarms }, (_, index) => prismSwarm(item, index)).join('')}${rank >= SHEEN_RANK ? '<i class="ixp-sheen"></i>' : ''}${signature && high && !lite ? `<i class="ixp-sig ixp-sig-${signature}"></i>` : ''}`,
    fresh: '<i class="ixp-burst"></i>'
  };
}
const stageRank = (rarity, drawer = false) => RANKS.indexOf(rarity) >= (drawer ? DRAWER_STAGE_RANK : STAGE_RANK);

// The prism layers of a card that is not an item: `seed` carries id/name/affinity.
function prismLayersFor(seed, rarity, motion, stage = false) {
  return prismLayers(seed, Math.max(0, RANKS.indexOf(rarity)), motion, stage);
}

function classicLayer(item, theme, rarity, motion) {
  if (motion === 'off') return '';
  const strong = ['legendary', 'mythical', 'empyrean'].includes(rarity);
  const classes = [
    'ixp-cfx',
    `craft-${theme}`,
    `rarity-${rarity}`,
    strong ? 'itemx2-strong' : '',
    own(conditionLabels, item.condition) ? `condition-${item.condition}` : '',
    motion === 'lite' ? 'motion-lite' : '',
    own(affinities, item.affinity) && own(affinities, item.affinity2) && item.affinity !== item.affinity2
      ? `itemx2-blend-${keyFor(item.affinity, item.affinity2).replace('+', '-')}`
      : ''
  ]
    .filter(Boolean)
    .join(' ');
  return `<div class="${classes}" style="${itemVars(item)}"><div class="itemx-fx">${currentEffects(item, motion)}<div class="affinity-fx">${affinityEffects(item.affinity, 'primary', rarity, motion)}${affinityEffects(item.affinity2, 'secondary', rarity, motion)}</div></div><div class="itemx-cond"></div>${strong ? '<div class="itemx-edge" aria-hidden="true"></div>' : ''}</div>`;
}

// A labelled value. Values longer than a short token take the whole row so prose
// never folds into a narrow cell. All markup is div/span so the host's prose styles
// for dl/dd/p cannot indent or pad it. `meter` (0-100) draws a bar under the value.
const WIDE_STAT = 14;
const meterHtml = (percent, low = false) =>
  `<span class="ixp-meter${low ? ' low' : ''}"><i style="--v:${Math.max(0, Math.min(100, Math.round(Number(percent) || 0)))}%"></i></span>`;
function statRow(label, value, options = {}) {
  if (value == null || String(value).trim() === '') return '';
  const text = String(value).trim(),
    from = options.from == null ? '' : String(options.from).trim();
  const changed = from !== '' && from !== text;
  const wide = options.wide || [...text].length + (changed ? [...from].length + 2 : 0) > WIDE_STAT;
  return `<div class="ixp-stat${wide ? ' ixp-wide' : ''}${changed ? ' ixp-up' : ''}"><small>${esc(label)}</small><b>${changed ? `<s>${esc(from)}</s>` : ''}${esc(text)}</b>${options.meter == null ? '' : meterHtml(options.meter, options.low)}</div>`;
}
function statRows(rows) {
  const html = rows.join('');
  return html ? `<div class="ixp-stats">${html}</div>` : '';
}

// "42/100" durability as a percentage; any other wording has none.
function durabilityPercent(value) {
  const gauge = String(value || '').match(/^\s*(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\s*$/);
  return gauge && Number(gauge[2]) > 0 ? Math.min(100, (Number(gauge[1]) / Number(gauge[2])) * 100) : null;
}
const LOW_DURABILITY = 25;

// "화염 · 바람 (화염폭풍)"
function affinityLine(item) {
  const names = [...new Set([item.affinity, item.affinity2])].filter((one) => own(affinities, one));
  const line = names.map((one) => affinities[one].name).join(' · ');
  return names.length === 2 ? `${line} (${reactionFor(names[0], names[1])[0]})` : line;
}

function prismStats(item) {
  const percent = durabilityPercent(item.durability),
    amount = countNumber(item.count);
  return statRows([
    statRow(t('render.050'), item.power),
    statRow(t('render.073'), String(item.durability ?? '').replace(/\s*\/\s*/, ' / '), {
      meter: percent,
      low: percent != null && percent < LOW_DURABILITY
    }),
    Core.isCurrency(item) || amount > 1 ? statRow(t('render.060'), countFull(amount)) : '',
    statRow(t('render.affinity'), affinityLine(item)),
    statRow(t('render.072'), item.required),
    statRow(t('render.061'), item.cost)
  ]);
}

// The one figure of a tile, a folded card and a swap row.
const powerText = (item) => {
  const found = plain(item.power).match(/^[\d,.]+(?:\s*[-~–]\s*[\d,.]+)?(?=$|\s|\()/);
  return found && found[0].length <= 14 ? found[0].replace(/\s+/g, '') : '';
};

// Effects and augments as the model wrote them: objects, bare strings, or junk.
function listEntries(values) {
  return (Array.isArray(values) ? values : [])
    .map((one) =>
      typeof one === 'string'
        ? { name: one.trim(), desc: '' }
        : one && typeof one === 'object'
          ? { name: plain(one.name), desc: plain(one.desc ?? one.description) }
          : null
    )
    .filter((one) => one && (one.name || one.desc));
}

function prismList(item) {
  const rows = [
    ...listEntries(item.effects).map((one) => `<li>${one.name ? `<b>${esc(one.name)}</b>` : ''}${esc(one.desc)}</li>`),
    ...listEntries(item.augments).map(
      (one) => `<li class="aug"><b>${esc(one.name)}<small>${t('render.055')}</small></b>${esc(one.desc)}</li>`
    )
  ];
  return rows.length
    ? `<div class="ixp-sec">${t('codex.effects')}</div><ul class="ixp-list">${rows.join('')}</ul>`
    : '';
}

// The small chip beside the grade: what this record did to the item. A folded
// card is otherwise only "grade + name" whether it was gained, changed or lost.
function itemEventChip(payload) {
  const view = payload?.view;
  if (!view || !payload.event) return null;
  if (view.possession === 'removed')
    return { label: own(removedLabels, payload.event.patch?.action) || possessionLabels.removed, tone: 'loss' };
  const owned = view.possession === 'owned';
  if (!payload.previous || (owned && payload.previous.possession !== 'owned'))
    return owned
      ? { label: t('ui-panel.badge-gain'), tone: 'gain' }
      : { label: possessionLabels.observed, tone: 'seen' };
  return { label: t('render.changed'), tone: 'change' };
}

// The figure at the end of a card's first line: what this record moved, else the
// balance, the stack or the power.
function endValue(item, previous) {
  const moved = changes(previous, item).find((row) => ['durability', 'power', 'count'].includes(row.key));
  if (moved) {
    const [, from, whole] = moved.before.match(/^\s*([\d.]+)\s*(\/\s*[\d.]+)\s*$/) || [];
    const to = whole && moved.after.match(/^\s*([\d.]+)\s*(\/\s*[\d.]+)\s*$/);
    const same = to && to[2].replace(/\s/g, '') === whole.replace(/\s/g, '');
    const text = same ? `${from} → ${to[1]}` : `${moved.before} → ${moved.after}`;
    if ([...text].length <= 18) return `<b class="ixp-moved">${esc(text)}</b><small>${esc(moved.label)}</small>`;
  }
  const amount = countNumber(item.count);
  if (Core.isCurrency(item)) {
    const shown = countShort(amount, 1e9),
      exact = countFull(amount);
    // A shortened balance keeps its exact figure as the tooltip.
    return `<b class="ixp-bal"${shown === exact ? '' : ` title="${exact}"`}>${shown}</b>`;
  }
  if (amount > 1) return `<b class="ixp-qty">×${countShort(amount, 1e4)}</b>`;
  return powerText(item) ? `<b class="ixp-pow">${esc(powerText(item))}</b><small>${t('render.050')}</small>` : '';
}

// options: motion 'full'|'lite'|'off', fx 'prism'|'classic', fold (inline: start
// closed), previous (the item before this event, for the change note), chip
// ({label, tone} event chip), fresh (first registration: the one-shot burst),
// static (the drawer's detail: never folds, and replays the item's effects).
function renderCard(item, options = {}) {
  if (!item) return '';
  const theme = own(crafts, item.theme) ? item.theme : 'arcane',
    rarity = own(rarityLabels, item.rarity) ? item.rarity : 'normal',
    condition = own(conditionLabels, item.condition) ? item.condition : '',
    isStatic = options.static === true,
    motion = options.motion || 'full',
    pack = options.fx === 'classic' ? 'classic' : 'prism';
  const layers =
    pack === 'prism'
      ? prismLayers(item, RANKS.indexOf(rarity), motion, isStatic)
      : { back: classicLayer(item, theme, rarity, motion), fresh: '' };
  const classes = [
    'ixp',
    `ixp-${pack}`,
    `ixp-r-${rarity}`,
    stageRank(rarity, isStatic) ? 'ixp-hi' : '',
    condition ? `ixp-c-${condition}` : '',
    options.fresh ? 'ixp-fresh' : '',
    isStatic ? 'ixp-static' : '',
    motion === 'off' ? 'motion-off' : motion === 'lite' ? 'motion-lite' : '',
    options.inline ? 'itemx-inline-card' : ''
  ]
    .filter(Boolean)
    .join(' ');
  const primary = own(affinities, item.affinity),
    secondary = own(affinities, item.affinity2) || primary,
    vars = primary ? `--p:${primary.c};--s:${secondary.c}` : '--p:var(--c);--s:var(--c)';
  const possession = own(possessionLabels, item.possession) || plain(item.possession) || t('ui-panel.049'),
    location = own(locationLabels, item.location) || plain(item.location) || t('render.044'),
    place =
      item.possession === 'removed'
        ? removedLine(item, options.removedAs)
        : item.possession === 'owned'
          ? location
          : `${possession} · ${location}`,
    state = condition ? `<span class="ixp-state">${conditionLabels[condition]}</span>` : '';
  const chip =
    options.chip && options.chip.label
      ? `<span class="ixp-ev${['gain', 'change', 'loss', 'seen'].includes(options.chip.tone) ? ` ixp-ev-${options.chip.tone}` : ''}">${esc(options.chip.label)}</span>`
      : '';
  const value = isStatic ? '' : endValue(item, options.previous);
  const end = isStatic ? '' : `<span class="ixp-end">${value}${chip}</span>${moreHtml()}`;
  // The acquisition burst lives in the summary so a folded card still plays it.
  const heroTag = isStatic ? 'div' : 'summary';
  const hero = `<${heroTag} class="ixp-hero">${options.fresh || isStatic ? layers.fresh : ''}<span class="ixp-icon">${esc(Core.resolveItemEmoji(item))}</span><span class="ixp-title"><span class="ixp-rank">${esc(item.displayRarity || rarityLabels[rarity])}</span><span class="ixp-name">${esc(item.name || '???')}</span><span class="ixp-sub"><span>${esc(item.itemType || t('render.item-type-other'))}</span><span>${esc(place)}</span>${state}</span></span>${end}</${heroTag}>`;
  const body = `<div class="ixp-body">${prismStats(item)}${prismList(item)}${options.previous ? changesHtml(options.previous, item) : ''}${item.trivia ? `<p class="ixp-lore">${esc(item.trivia)}</p>` : ''}</div>`;
  const tag = isStatic ? 'article' : 'details';
  return `<${tag} class="${classes}" style="${vars}" data-itemx-id="${esc(item.id)}"${isStatic || options.fold ? '' : ' open'}>${hero}${layers.back}${body}</${tag}>`;
}
const moreHtml = () => `<span class="ixp-more">${t('render.expand')}</span>`;

// The drawer tile: one markup for the grid cell, the list row and the swap row, laid
// out by the wrapper's class. The outer element must stay one <button ...>...</button>:
// the drawer rewrites exactly that pair into a <span> inside its own label.
function renderTile(item) {
  const rarity = own(rarityLabels, item.rarity) ? item.rarity : 'normal',
    currency = Core.isCurrency(item),
    amount = countNumber(item.count),
    stack = !currency && amount > 1 ? `×${countShort(amount, 1e4)}` : '',
    power = currency ? '' : powerText(item),
    value = currency ? countShort(amount, 1e9) : power || stack,
    percent = durabilityPercent(item.durability);
  const quantity = stack ? `<span class="itemx-tile-qty">${stack}</span>` : '';
  const icons = [...new Set([own(affinities, item.affinity)?.icon, own(affinities, item.affinity2)?.icon])].filter(
    Boolean
  );
  const affinity = icons.length ? `<span class="itemx-tile-aff" aria-hidden="true">${icons.join('')}</span>` : '';
  const bar =
    percent == null
      ? ''
      : `<span class="itemx-tile-bar${percent < LOW_DURABILITY ? ' itemx-tile-low' : ''}"><i style="--v:${Math.round(percent)}%"></i></span>`;
  const lock =
    Array.isArray(item.locked) && item.locked.length
      ? `<span class="itemx-tile-lock">${t('render.locked')}</span>`
      : '';
  return `<button class="itemx-tile rarity-${rarity}${power ? ' itemx-tile-power' : ''}" type="button"><span class="itemx-tile-em">${esc(Core.resolveItemEmoji(item))}${affinity}${quantity}</span>${bar}<span class="itemx-tile-nm">${esc(item.name || '???')}</span><span class="itemx-tile-meta"><span class="itemx-tile-rk">${esc(item.displayRarity || rarityLabels[rarity])}</span> <span class="itemx-tile-lc">${esc(item.itemType || t('render.item-type-other'))}</span>${lock}</span>${value ? `<span class="itemx-tile-val">${esc(value)}</span>` : ''}</button>`;
}

function renderMarkerPayload(payload, options = {}) {
  if (!payload || payload.error) return '';
  if (payload.view)
    return renderCard(payload.view, {
      ...options,
      previous: payload.previous,
      removedAs: payload.event?.patch?.action || '',
      chip: itemEventChip(payload),
      fresh: eventKind(payload, 'item') === 'acquired' && payload.view.possession !== 'removed'
    });
  const id = payload.event?.patch?.id;
  return id ? `<span class="itemx-event-chip">ITEMX · ${esc(id)} ${t('render.changed')}</span>` : '';
}

export {
  affinities,
  own,
  countShort,
  crafts,
  rarityLabels,
  possessionLabels,
  locationLabels,
  conditionLabels,
  reactions,
  particleBudget,
  renderCard,
  prismLayersFor,
  statRow,
  statRows,
  stageRank,
  powerText,
  moreHtml,
  renderTile,
  renderMarkerPayload,
  changes,
  changesHtml,
  reviewHtml,
  eventKind,
  itemVars,
  editorLabels
};
