/* One text box over the plugin container, for anything the reader types: the search
 * query, reappraisal and creation instructions, the author note. The drawer itself is
 * drawn through the v3 SafeElement API, whose sanitizer drops `contenteditable` and
 * which cannot read an <input>'s value, so typing happens here in a real input/textarea. */
import { host } from '../host.js';
import { t } from '../i18n.js';
import { entry } from '../kernel.js';
import { reopenDrawerAfterModal } from './panel.js';
import { effectsSkin } from './presentation.js';
import { modalThemeCss } from './style.js';
import { uiState } from './view-state.js';

export const TEXT_PROMPT_STYLE =
  'body{margin:0;background:var(--ixm-bg);color:var(--ixm-fg);font:15px/1.6 system-ui}#itemx-prompt{max-width:680px;margin:auto;padding:20px;box-sizing:border-box}#itemx-prompt header{display:flex;align-items:center;justify-content:space-between;gap:12px}#itemx-prompt h2{margin:0;font-size:1.15rem}#itemx-prompt section{padding:16px;margin:16px 0;border:1px solid var(--ixm-line);border-radius:12px;background:var(--ixm-card)}#itemx-prompt p{margin:0 0 10px;color:var(--ixm-muted);font-size:.85rem;overflow-wrap:anywhere;white-space:pre-line}#itemx-prompt textarea,#itemx-prompt input{display:block;box-sizing:border-box;width:100%;padding:10px;background:var(--ixm-input);color:var(--ixm-fg);border:1px solid var(--ixm-input-line);border-radius:8px;font:inherit;line-height:1.55}#itemx-prompt textarea{resize:vertical}#itemx-prompt textarea:focus,#itemx-prompt input:focus{outline:none;border-color:var(--ixm-accent)}#itemx-prompt .count{margin-top:6px;color:var(--ixm-dim);font-size:.75rem;text-align:right}#itemx-prompt .actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}#itemx-prompt button{min-height:44px;padding:10px 14px;border:1px solid var(--ixm-btn-line);border-radius:8px;background:var(--ixm-btn);color:var(--ixm-btn-fg);font:inherit;cursor:pointer}#itemx-prompt #ix-p-ok{border-color:var(--ixm-accent);background:var(--ixm-accent-bg);color:var(--ixm-accent-fg);font-weight:700}#itemx-prompt .unsaved{display:grid;gap:8px;margin-top:12px;padding:12px;border:1px solid var(--ixm-danger-line);border-radius:10px;background:var(--ixm-danger-bg);color:var(--ixm-danger-fg)}#itemx-prompt .unsaved[hidden]{display:none}#itemx-prompt .unsaved p{margin:0;color:inherit;font-weight:700}#itemx-prompt #ix-p-discard{border-color:var(--ixm-danger-line);background:var(--ixm-danger-bg);color:var(--ixm-danger-fg);font-weight:800}#ix-p-status{padding:10px;border-radius:8px;background:var(--ixm-status);color:var(--ixm-fg);overflow-wrap:anywhere}#ix-p-status:empty{display:none}';

const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );

export const textPromptHtml = (options) => {
  const max = options.max || 1000;
  const field = options.submitOnEnter
    ? `<input id="ix-p-text" type="text"${options.inputMode ? ` inputmode="${esc(options.inputMode)}"` : ''} maxlength="${max}" placeholder="${esc(options.placeholder || '')}" value="${esc(options.value || '')}">`
    : `<textarea id="ix-p-text" rows="${options.rows || 6}" maxlength="${max}" placeholder="${esc(options.placeholder || '')}">${esc(options.value || '')}</textarea>`;
  return `<main id="itemx-prompt"><header><h2>${esc(options.title)}</h2><button id="ix-p-close" type="button">${t('ui-editor.close')}</button></header><section>${options.note ? `<p>${esc(options.note)}</p>` : ''}${field}<div class="count" id="ix-p-count"></div><div class="actions"><button id="ix-p-ok" type="button">${esc(options.submitLabel || t('ui-prompt.ok'))}</button>${options.clearLabel ? `<button id="ix-p-clear" type="button">${esc(options.clearLabel)}</button>` : ''}</div><div class="unsaved" id="ix-p-unsaved" hidden><p>${t('ui-editor.unsaved-ask')}</p><div class="actions"><button id="ix-p-discard" type="button">${t('ui-editor.unsaved-discard')}</button><button id="ix-p-stay" type="button">${t('ui-editor.unsaved-stay')}</button></div></div></section><p id="ix-p-status" role="status" aria-live="polite"></p></main>`;
};

/* options: title, note, value, placeholder, max, rows, submitLabel, required, clearLabel,
 * submitOnEnter, inputMode, warnUnsaved, tab (drawer tab to reopen), onSubmit(text).
 * onSubmit runs after the window has closed, so a long model call shows its progress
 * in the drawer as before. */
export async function openTextPrompt(options) {
  if (uiState.backupOpen) return;
  uiState.backupOpen = true;
  const max = options.max || 1000;
  const initialValue = String(options.value || '')
    .replace(/\r\n?/g, '\n')
    .trim();
  document.body.innerHTML = textPromptHtml(options);
  const style = document.getElementById('itemx-prompt-style') || document.createElement('style');
  style.id = 'itemx-prompt-style';
  style.textContent = `${modalThemeCss(effectsSkin())}\n${TEXT_PROMPT_STYLE}`;
  if (!style.isConnected) document.head.appendChild(style);
  const get = (id) => document.getElementById(id);
  const box = get('ix-p-text');
  const unsaved = get('ix-p-unsaved');
  const count = () => {
    get('ix-p-count').textContent = `${box.value.length} / ${max}`;
  };
  box.addEventListener('input', () => {
    count();
    if (unsaved) unsaved.hidden = true;
  });
  count();
  let done = false;
  const onKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      void requestClose();
    } else if (
      event.key === 'Enter' &&
      !event.isComposing &&
      ((options.submitOnEnter && !event.shiftKey) || event.ctrlKey || event.metaKey)
    ) {
      event.preventDefault();
      get('ix-p-ok')?.click();
    }
  };
  document.addEventListener('keydown', onKeyDown);
  const close = async (text) => {
    if (done) return;
    done = true;
    document.removeEventListener('keydown', onKeyDown);
    style.remove();
    uiState.backupOpen = false;
    if (text == null) {
      await reopenDrawerAfterModal(options.tab);
      return;
    }
    if (!uiState.panelOpen) await host().hideContainer();
    await options.onSubmit(text);
  };
  const requestClose = () => {
    const current = box.value.replace(/\r\n?/g, '\n').trim();
    if (options.warnUnsaved && current !== initialValue && unsaved?.hidden) {
      unsaved.hidden = false;
      return;
    }
    return close(null);
  };
  get('ix-p-close').onclick = entry('ui-action', requestClose, true);
  get('ix-p-discard').onclick = entry('ui-action', () => close(null), true);
  get('ix-p-stay').onclick = () => {
    if (unsaved) unsaved.hidden = true;
    box.focus();
  };
  get('ix-p-ok').onclick = entry(
    'ui-action',
    async () => {
      const text = box.value.replace(/\r\n?/g, '\n').trim().slice(0, max);
      if (options.required && !text) {
        get('ix-p-status').textContent = options.required;
        box.focus();
        return;
      }
      await close(text);
    },
    true
  );
  if (options.clearLabel) {
    get('ix-p-clear').onclick = () => {
      box.value = '';
      count();
      box.focus();
    };
  }
  try {
    await host().showContainer('fullscreen');
  } catch (error) {
    document.removeEventListener('keydown', onKeyDown);
    uiState.backupOpen = false;
    style.remove();
    throw error;
  }
  try {
    box.focus();
  } catch {
    /* focus may be refused before the container is shown */
  }
}
