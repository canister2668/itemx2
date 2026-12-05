/* The in-world appraisal line. The protocol asks the narrative to show a newly
 * appraised item in one short line (item window, tooltip, shop label) before
 * the event copies it. Models write it as a bracketed line, often wrapped in
 * `inline code`, and with the event's own `::` / `;;` separators leaking in.
 * The display hook turns that line into a small system window: display only,
 * the stored text and what the model is shown stay as written. A line counts
 * only when it sits next to an item anchor (blank lines and other anchors in
 * between) and names that item, so story text in brackets is left alone. */
import * as Core from '../engine/core.js';
import { t } from '../i18n.js';

// `[ … ]`, optionally wrapped in backticks or bold markers, alone on its line.
// Nested balanced brackets (e.g. `[검 (희귀) - 효과: [불꽃] 화상]`) are allowed;
// two separate bracketed spans on one line (`[a] text [b]`) are rejected.
const LINE_RE = /^[ \t]*(`{1,2}|\*\*)?[ \t]*\[([^\n`]{1,600})\][ \t]*(`{1,2}|\*\*)?[ \t]*$/;
const ANCHOR_LINE_RE = /^[ \t]*(?:<!--[^\n]*?-->[ \t]*)+$/;
const RAW_TAG_RE = /^\s*(?:itemx|아이템|ITEMX)\s*:/i;

function balancedBrackets(inner) {
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function appraisalInner(text) {
  const match = String(text || '').match(LINE_RE);
  if (!match) return null;
  const inner = match[2];
  if (!balancedBrackets(inner) || RAW_TAG_RE.test(inner)) return null;
  return inner;
}

const squash = (text) =>
  String(text || '')
    .replace(/\s+/g, '')
    .toLowerCase();

function lineSpans(source) {
  const spans = [];
  let start = 0;
  while (start <= source.length) {
    const nl = source.indexOf('\n', start);
    const end = nl < 0 ? source.length : nl;
    spans.push({ start, end, text: source.slice(start, end).replace(/\r$/, '') });
    if (nl < 0) break;
    start = nl + 1;
  }
  return spans;
}

const tidy = (text) =>
  String(text || '')
    .replace(/\s*::\s*/g, ' — ')
    .replace(/\s*;;\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();

// One `key: value` / `key 12/34` row, or a bare value.
function row(segment) {
  const text = tidy(segment);
  if (!text) return null;
  const colon = text.match(/^([^:：]{1,12})[:：]\s*(.+)$/);
  if (colon) return { key: colon[1].trim(), value: colon[2].trim() };
  const numeric = text.match(/^([^\s\d][^\s]{0,7})\s+([+\-−]?\d.*)$/);
  if (numeric) return { key: numeric[1], value: numeric[2] };
  return { key: '', value: text };
}

// "이름 (등급) - 첫 칸 | 칸 | 칸" → header + rows. Never throws; an odd shape
// keeps its words as plain rows.
export function parseAppraisal(inner, name) {
  const segments = String(inner || '')
    .split('|')
    .map((part) => part.trim())
    .filter(Boolean);
  let title = '',
    grade = '',
    first = segments.shift() || '';
  const head = first.match(/^(.+?)\s*[(（]([^()（）]{1,16})[)）]\s*(?:[-–—:：·]\s*(.*))?$/);
  if (head) {
    title = head[1].trim();
    grade = head[2].trim();
    first = head[3] || '';
  } else {
    const dash = first.match(/^(.+?)\s+[-–—]\s+(.+)$/);
    if (dash && squash(dash[1]).includes(squash(name))) {
      title = dash[1].trim();
      first = dash[2];
    } else if (squash(first) === squash(name)) {
      title = first;
      first = '';
    }
  }
  const rows = [first, ...segments].map(row).filter(Boolean);
  return { title: tidy(title) || String(name || ''), grade: tidy(grade), rows };
}

export function appraisalHtml(parsed, options = {}) {
  const esc = Core.esc;
  const rows = parsed.rows
    .map((one) =>
      one.key
        ? `<div class="ixs-row"><span>${esc(one.key)}</span><b>${esc(one.value)}</b></div>`
        : `<div class="ixs-row ixs-row-wide"><b>${esc(one.value)}</b></div>`
    )
    .join('');
  // When placed right under its folded card, avoid repeating the same name and grade.
  if (options.compact && parsed.rows.length > 0)
    return `<div class="ixs"><div class="ixs-h ixs-h-compact"><span class="ixs-k">${esc(t('presentation.appraisal'))}</span></div>${rows}</div>`;
  const grade = parsed.grade ? `<span class="ixs-r">${esc(parsed.grade)}</span>` : '';
  return `<div class="ixs"><div class="ixs-h"><span class="ixs-k">${esc(t('presentation.appraisal'))}</span><b>${esc(parsed.title)}</b>${grade}</div>${rows}</div>`;
}

function namesItem(inner, name) {
  const needle = squash(name);
  if (!needle) return false;
  if (needle.length >= 2) return squash(inner).includes(needle);
  // 1-character item name (e.g. "검", "창"): require it as the leading title token.
  const lead = String(inner || '').trim();
  if (!lead) return false;
  const parsed = parseAppraisal(lead, name);
  if (squash(parsed.title) === needle && lead.startsWith(String(name).trim())) return true;
  const token = lead.match(/^([^\s(|（:：·\-–—]+)/);
  return Boolean(token && squash(token[1]) === needle);
}

// Appraisal lines next to item anchors: [{ start, end, key, html }], in text
// order, never overlapping an anchor. `rows` are the display hook's anchor
// rows; `nameOf(row)` gives the item name or ''.
export function findAppraisalLines(source, rows, nameOf) {
  if (!rows.length || !source.includes('[')) return [];
  const spans = lineSpans(source);
  const lineAt = (offset) => {
    let lo = 0,
      hi = spans.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (spans[mid].start <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const used = new Set();
  const found = [];
  for (const anchor of rows) {
    const name = nameOf(anchor);
    if (!name || !squash(name)) continue;
    const at = lineAt(anchor.start);
    let hit = -1,
      inner = '';
    for (const step of [-1, 1]) {
      // Scan across blank lines, anchor lines, and sibling appraisal lines; stop at prose.
      for (let i = at + step; i >= 0 && i < spans.length; i += step) {
        const text = spans[i].text;
        if (!text.trim() || ANCHOR_LINE_RE.test(text)) continue;
        const candidateInner = appraisalInner(text);
        if (candidateInner === null) break;
        if (!used.has(i) && namesItem(candidateInner, name)) {
          hit = i;
          inner = candidateInner;
          break;
        }
      }
      if (hit >= 0) break;
    }
    if (hit < 0) continue;
    used.add(hit);
    found.push({
      start: spans[hit].start,
      end: spans[hit].end,
      key: anchor.key,
      html: appraisalHtml(parseAppraisal(inner, name), { compact: hit > at })
    });
  }
  return found.sort((a, b) => a.start - b.start);
}
