import test from 'node:test';
import assert from 'node:assert/strict';
import { rt } from './helpers/modules.mjs';
test('a confirmed search remains visible after rebuilding the panel', async () => {
  const p = rt;
  const prev = p.uiState.query;
  try {
    p.uiState.query = '검';
    const loaded = {
      character: { name: 'Test' },
      chat: { message: [], scriptstate: {} },
      snapshot: { registry: p.core.newRegistry() },
      codexSnapshot: p.codex.snapshot(),
      itemsEnabled: true,
      skillsEnabled: true,
      encountersEnabled: true
    };
    const html = p.rootInventoryHtml(loaded, true, 'inventory');
    assert.match(html, /itemx2-search-open itemx2-search-active/);
    assert.match(html, /itemx2-search-controls/);
    assert.match(html, /검색: 검</);
  } finally {
    p.uiState.query = prev;
  }
});
