/* Stylesheets and main-document style ownership. */
import shellCss from '../styles/shell.css';
import classicCss from '../styles/classic.css';
import drawerCss from '../styles/drawer.css';
import presentationCss from '../styles/presentation.css';
import prismCss from '../styles/prism.css';
import tokensCss from '../styles/tokens.css';
import { setLastError, setPermission } from '../connection.js';
import { emit } from '../events.js';
import { host } from '../host.js';
import { t } from '../i18n.js';
import { fail } from '../kernel.js';

// `tokens.css` holds the skins' colours, `drawer.css` the panel, `presentation.css` the
// one-shot event sweeps and `prism.css` the chat card. `shell.css` is the iframe-fallback
// shell (.stage) plus mockup chrome and stays in the plugin's own document.
// `classic.css` (2.5 effect pack) is loaded on demand only when cardFx === 'classic'.
const SURFACE_STYLE = [tokensCss, drawerCss, presentationCss, prismCss].map((css) => css.trim()).join('\n');
export const ITEMX_STYLE = `${shellCss}${SURFACE_STYLE}`;
export const ITEMX_CLASSIC_STYLE = classicCss;

export const ITEMX_CHAT_STYLE = SURFACE_STYLE.replace(/\.stage\b/g, '.itemx2-never-stage')
  .replace(/\.risu-topbar\b/g, '.itemx2-never-topbar')
  .replace(/\.demo-note\b/g, '.itemx2-never-note')
  .replace(/\.lab\b/g, '.itemx2-never-lab');

// Top-level rules of a stylesheet, each with its prelude and block.
function topLevelRules(source) {
  const rules = [];
  let cursor = 0;
  while (cursor < source.length) {
    const open = source.indexOf('{', cursor);
    if (open < 0) break;
    let depth = 1,
      end = open + 1;
    while (end < source.length && depth > 0) {
      if (source[end] === '{') depth += 1;
      else if (source[end] === '}') depth -= 1;
      end += 1;
    }
    rules.push({ prelude: source.slice(cursor, open).trim(), block: source.slice(open, end) });
    cursor = end;
  }
  return rules;
}

// Drops the earlier of two identical rules, and earlier definitions of a
// keyframes name: the later copy decides the cascade either way, so the
// computed styles are unchanged.
export function dedupeCss(source) {
  const rules = topLevelRules(source.replace(/\/\*[\s\S]*?\*\//g, ''));
  const key = (rule) => (rule.prelude.startsWith('@keyframes') ? rule.prelude : rule.prelude + rule.block);
  const last = new Map(rules.map((rule, index) => [key(rule), index]));
  return rules
    .filter((rule, index) => last.get(key(rule)) === index)
    .map((rule) => `${rule.prelude}${rule.block}`)
    .join('\n');
}

// Also written inline by hosts that never get the main sheet, hence the fallbacks.
export const ITEMX_CHIP_STYLE =
  '.itemx-event-chip{display:inline-flex;align-items:center;max-width:100%;margin:4px 3px;padding:4px 10px;border:1px solid var(--ix-line,#34363b);border-radius:8px;background:var(--ix-bg,#17181a);color:var(--ix-ink,#f1f0ec);font-size:13px;font-weight:700;line-height:1.4;vertical-align:middle}';

export const BADGE_POSITIONS = [
  ['lb', t('style.011')],
  ['lm', t('style.010')],
  ['lt', t('style.009')],
  ['rb', t('style.008')],
  ['rm', t('style.007')],
  ['rt', t('style.006')]
];

export function prefixRisuClasses(css) {
  return String(css || '').replace(/\.([a-zA-Z][\w-]*)/g, (_, name) =>
    name.startsWith('x-risu-') ? `.${name}` : `.x-risu-${name}`
  );
}

// Only animation-play-state is safe to toggle while scrolling. Pausing an
// animation changes no geometry, no paint and no layer, so motion just stops.
export const bodyScrollStyle = `body.x-risu-itemx-body-scrolling .chattext .x-risu-itemx-inline-card,body.x-risu-itemx-body-scrolling .chattext .x-risu-itemx-inline-card::before,body.x-risu-itemx-body-scrolling .chattext .x-risu-itemx-inline-card::after,body.x-risu-itemx-body-scrolling .chattext .x-risu-itemx-inline-card *,body.x-risu-itemx-body-scrolling .chattext .x-risu-itemx-inline-card *::before,body.x-risu-itemx-body-scrolling .chattext .x-risu-itemx-inline-card *::after{animation-play-state:paused!important}`;

// While a response streams in, the host repaints the whole message on every
// flush; the same pause keeps freshly inserted cards from restarting motion.
export const bodyStreamingStyle = bodyScrollStyle.replaceAll(
  'x-risu-itemx-body-scrolling',
  'x-risu-itemx-body-streaming'
);

export const SKIN_NAMES = ['frost', 'hanji'];

export const SKIN_LABELS = { dark: t('style.005'), frost: t('style.004'), hanji: t('style.003') };

// The colours of one skin, read from tokens.css so the modals cannot drift from the drawer.
export function skinTokens(skin = 'dark') {
  const blocks = tokensCss.split('}');
  const block = (SKIN_NAMES.includes(skin) && blocks.find((text) => text.includes(`skin-${skin}`))) || blocks[0];
  return Object.fromEntries([...block.matchAll(/--ix-([a-z0-9]+):\s*(#[0-9a-f]+)/g)].map((m) => [m[1], m[2]]));
}

// Shared theme variables for the three fullscreen modals (text-prompt, item-editor, backup).
export function modalThemeCss(skin = 'dark') {
  const c = skinTokens(skin);
  const vars = {
    bg: c.bg,
    fg: c.ink,
    card: c.s1,
    line: c.line,
    input: c.bg,
    'input-line': c.ink3,
    btn: c.s2,
    'btn-line': c.line,
    'btn-fg': c.ink,
    accent: c.ink,
    'accent-bg': c.s2,
    'accent-fg': c.ink,
    muted: c.ink2,
    dim: c.ink3,
    status: c.s1,
    'lk-bg': c.s1,
    'lk-line': c.line,
    'danger-line': c.bad,
    'danger-bg': c.bg,
    'danger-fg': c.bad
  };
  const rules = Object.entries(vars).map(([name, value]) => `--ixm-${name}:${value}`);
  return `html,body{height:auto!important;min-height:100%!important;overflow:auto!important}:root{${rules.join(';')}}`;
}

// The host-document sheet: one prefixed copy serves the chat body and the
// drawer alike.
let mainStyle = null;
export const mainStyleText = () => (mainStyle ??= dedupeCss(buildMainStyle()));
const buildMainStyle = () =>
  bodyClassCss(
    `${prefixRisuClasses(`${ITEMX_CHAT_STYLE}\n${ITEMX_CHIP_STYLE}`)}\n${bodyScrollStyle}\n${bodyStreamingStyle}`
  );

let classicMainStyle = null;
export const classicMainStyleText = () => (classicMainStyle ??= bodyClassCss(prefixRisuClasses(ITEMX_CLASSIC_STYLE)));

// Classes ITEMX puts on the host <body>. They must not contain "itemx": chat
// themes commonly skip module UI with `:not(:where([class*="itemx"] *))`, and a
// body class matching that test turns off every quote/bold rule of the theme.
export const BODY_CLASS = {
  scrolling: 'x-risu-ixb-scrolling',
  streaming: 'x-risu-ixb-streaming',
  effectsOff: 'x-risu-ixb-effects-off',
  skin: (name) => `x-risu-ixb-skin-${name}`,
  font: (scale) => `x-risu-ixb-font-${scale}`
};
export function bodyClassCss(css) {
  return css
    .replaceAll('x-risu-itemx-body-scrolling', BODY_CLASS.scrolling)
    .replaceAll('x-risu-itemx-body-streaming', BODY_CLASS.streaming)
    .replaceAll('body.x-risu-itemx2-effects-off', `body.${BODY_CLASS.effectsOff}`)
    .replace(/\.x-risu-itemx2-effects-off(?![\w-])/g, `:is(.x-risu-itemx2-effects-off,.${BODY_CLASS.effectsOff})`)
    .replace(
      /\.x-risu-itemx2-skin-([a-z0-9]+)(?![\w-])/g,
      (_, name) => `:is(.x-risu-itemx2-skin-${name},.${BODY_CLASS.skin(name)})`
    )
    .replace(
      /\.x-risu-itemx2-font-(medium|large)(?![\w-])/g,
      (_, scale) => `:is(.x-risu-itemx2-font-${scale},.${BODY_CLASS.font(scale)})`
    );
}

// The main document connection. Private: other modules ask through mainDoc()
// and are told about a (re)connection by the `main-document` event.
let doc = null;
let styleOwner = null;
let classicOwner = null;

export const mainDoc = () => doc;
export const mainStyleInstalled = () => Boolean(styleOwner);

function forgetMainDocument() {
  doc = null;
  styleOwner = null;
  classicOwner = null;
}

async function connected() {
  setPermission('mainDom', true);
  setLastError('dom', '');
  await emit('main-document', doc);
  return true;
}

// Whether our <style> is still in the host document; re-adopt a surviving copy
// after the host rebuilt its head, or install it again.
export async function ensureMainStyleAttached() {
  if (!doc) return installMainStyle();
  if (styleOwner) {
    try {
      if (await styleOwner.getParent()) return true;
    } catch {}
    styleOwner = null;
  }
  const existing = await doc.querySelector('style[x-itemx2-style="owner"]');
  if (existing) {
    styleOwner = existing;
    return true;
  }
  return installMainStyle();
}

async function ownedStyle(root, name) {
  const existing = await root.querySelector(`style[x-itemx2-style="${name}"]`);
  if (existing) return { style: existing, created: false };
  const style = await root.createElement('style');
  await style.setAttribute('x-itemx2-style', name);
  return { style, created: true };
}
async function attach(root, style) {
  const head = await root.querySelector('head');
  if (head) await head.appendChild(style);
  else await root.appendChild(style);
}

// Load the 2.5 classic effect stylesheet only when classic pack is selected.
export async function syncClassicStyle(needed) {
  if (typeof document !== 'undefined') {
    const local = document.getElementById('itemx2-classic-style');
    if (needed && !local && document.head) {
      const style = document.createElement('style');
      style.id = 'itemx2-classic-style';
      style.textContent = ITEMX_CLASSIC_STYLE;
      document.head.appendChild(style);
    } else if (!needed && local) {
      local.remove();
    }
  }
  if (!doc) return;
  try {
    if (needed) {
      if (classicOwner) {
        try {
          if (await classicOwner.getParent()) return;
        } catch {}
        classicOwner = null;
      }
      const classic = await ownedStyle(doc, 'classic');
      if (classic.created) {
        await classic.style.setTextContent(classicMainStyleText());
        await attach(doc, classic.style);
      }
      classicOwner = classic.style;
    } else if (classicOwner) {
      const owner = classicOwner;
      classicOwner = null;
      await owner.remove().catch(() => {});
    } else {
      const existing = await doc.querySelector('style[x-itemx2-style="classic"]');
      if (existing) await existing.remove().catch(() => {});
    }
  } catch (error) {
    fail('classic style sync', error);
  }
}

export async function installMainStyle() {
  try {
    if (styleOwner) {
      try {
        if (!(await styleOwner.getParent())) throw new Error('detached style owner');
        return await connected();
      } catch {
        forgetMainDocument();
        await emit('main-document', null);
      }
    }
    const root = await host().getRootDocument();
    if (!root) {
      setPermission('mainDom', false);
      setLastError('dom', t('style.002'));
      return false;
    }
    doc = root;
    setPermission('mainDom', true);
    const main = await ownedStyle(root, 'owner');
    if (main.created) {
      await main.style.setTextContent(mainStyleText());
      await attach(root, main.style);
    }
    styleOwner = main.style;
    return await connected();
  } catch (error) {
    setPermission('mainDom', false);
    forgetMainDocument();
    setLastError('dom', String(error?.message || error || t('style.001')));
    fail('main style connection', error);
    return false;
  }
}

export async function removeMainStyle() {
  const styles = [styleOwner, classicOwner];
  forgetMainDocument();
  await Promise.all(
    styles.map((style) =>
      Promise.resolve()
        .then(() => style?.remove())
        .catch(() => {})
    )
  );
}

export function fallbackDocumentHead({ classic = false } = {}) {
  return `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>${ITEMX_STYLE}${classic ? `\n${ITEMX_CLASSIC_STYLE}` : ''}\n${ITEMX_FRAME_STYLE}\nhtml,body{height:100%;min-height:0!important;overflow:hidden;background:transparent!important}.risu-shell{height:100%;min-height:0;background:transparent}.itemx-plugin-panel-in{animation:itemx-plugin-panel-in 190ms cubic-bezier(.2,.78,.2,1) both}.itemx-plugin-panel-out{pointer-events:none;animation:itemx-plugin-panel-out 160ms cubic-bezier(.4,0,1,1) both}@keyframes itemx-plugin-panel-in{from{opacity:0;transform:translate3d(0,7px,0) scale(.982)}to{opacity:1;transform:none}}@keyframes itemx-plugin-panel-out{from{opacity:1;transform:none}to{opacity:0;transform:translate3d(0,5px,0) scale(.988)}}@media(prefers-reduced-motion:reduce){.itemx-plugin-panel-in,.itemx-plugin-panel-out{animation:none!important}}</style>`;
}

export const ITEMX_FRAME_STYLE = `.itemx2-frame{position:relative;inset:auto;width:100%;height:100dvh;pointer-events:auto}.itemx2-frame .itemx2-root-layer{position:relative;inset:auto;height:100%}.itemx2-frame .itemx2-root-panel{position:relative;inset:auto!important;transform:none!important;width:100%;height:100%;max-height:100dvh;border-radius:12px}.itemx2-frame .itemx2-native-badge{display:none}`;
