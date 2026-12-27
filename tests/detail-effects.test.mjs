import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as Renderer from '../src/render/renderer.js';
import { renderEncounterCard, renderSkillCard } from '../src/render/codex-cards.js';

const sword = { id: 'blade', name: '치양의 양검', itemType: '무기', rarity: 'legendary', affinity: 'fire' };
const skill = { id: 'moon', name: '월영참', rank: '전설', status: 'learned', affinity: 'ice' };
const troll = { id: 'troll', name: '트롤', threat: '고위험', relation: 'hostile', status: 'active', active: true };
const swarms = (html) => html.split('class="ixp-swarm"').length - 1;

test('the drawer detail replays the effects of the card, at the strength the reader chose', () => {
  for (const draw of [
    (motion) => Renderer.renderCard(sword, { motion, static: true }),
    (motion) => renderSkillCard(skill, { motion, static: true, full: true }),
    (motion) => renderEncounterCard(troll, { motion, static: true, full: true })
  ]) {
    const full = draw('full');
    assert.match(full, /^<article class="ixp [^"]*ixp-hi[^"]*ixp-static/);
    assert.equal(swarms(full), 4);
    assert.ok(full.includes('ixp-burst'), 'the opening flash');
    assert.equal(swarms(draw('lite')), 1);
    const off = draw('off');
    assert.equal(swarms(off), 0);
    assert.match(off, /motion-off/);
  }
  assert.match(Renderer.renderCard(sword, { motion: 'full', fx: 'classic', static: true }), /ixp-cfx/);
});

test('rare and unique get a calmer stage in the drawer and none in the chat', () => {
  for (const rarity of ['rare', 'unique']) {
    const detail = Renderer.renderCard({ ...sword, rarity }, { static: true });
    assert.match(detail, /ixp-hi/);
    assert.equal(swarms(detail), 2);
    assert.doesNotMatch(detail, /ixp-sheen|ixp-sig/);
    assert.doesNotMatch(Renderer.renderCard({ ...sword, rarity }), /ixp-hi|ixp-swarm/);
  }
});

test('ordinary records stay plain, and so does a fight that is over', () => {
  assert.doesNotMatch(Renderer.renderCard({ ...sword, rarity: 'magic' }, { static: true }), /ixp-hi|ixp-swarm/);
  assert.doesNotMatch(renderEncounterCard({ ...troll, threat: '낮음' }, { static: true }), /ixp-hi|ixp-swarm/);
  for (const options of [{ past: true }, {}]) {
    const monster = options.past ? troll : { ...troll, status: 'dead', active: false };
    assert.doesNotMatch(renderEncounterCard(monster, options), /ixp-hi|ixp-swarm/);
  }
});

test('the detail pane style does not switch the effects off', async () => {
  const css = await readFile(new URL('../src/styles/drawer.css', import.meta.url), 'utf8');
  const rules = css.match(/[^{}]*\.ixp-static[^{}]*\{[^}]*\}/g).join('\n');
  assert.doesNotMatch(rules, /animation:\s*none|(?:swarm|sheen|sig|burst)[^{]*\{[^}]*display:\s*none/);
});
