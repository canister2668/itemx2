import test from 'node:test';
import assert from 'node:assert/strict';
import * as Core from '../src/engine/core.js';
import * as Codex from '../src/engine/codex.js';
import * as lore from '../src/engine/lorebook.js';

const exam = (fields) => ({ kind: 'exam', item: Core.normalizeItem(fields).item });

test('an observed item seen equipped stays the other character’s', () => {
  const reg = Core.newRegistry();
  Core.applyEvent(
    reg,
    exam({ id: 'orc_axe', name: '오크 도끼', possession: 'observed', location: 'equipped', count: 1 })
  );
  assert.equal(reg.items.orc_axe.possession, 'observed');
  assert.equal(reg.items.orc_axe.location, 'unknown');
});

test('a transform cannot use an item the reader only observed', () => {
  const reg = Core.newRegistry();
  Core.applyEvent(reg, exam({ id: 'ore', name: '광석', possession: 'observed', location: 'unknown', count: 3 }));
  Core.applyEvent(reg, exam({ id: 'ingot', name: '주괴', possession: 'owned', location: 'inventory', count: 0 }));
  const before = reg.items.ore.count;
  Core.applyEvent(reg, {
    kind: 'patch',
    patch: { action: 'transform', inputs: [{ id: 'ore', quantity: 1 }], outputs: [{ id: 'ingot', quantity: 1 }] }
  });
  assert.equal(reg.items.ore.count, before);
  assert.equal(reg.items.ore.possession, 'observed');
});

test('a placeholder in a reappraisal keeps the established value', () => {
  const reg = Core.newRegistry();
  Core.applyEvent(
    reg,
    exam({ id: 'sword', name: '검', power: '공격력 12', required: '힘 10', possession: 'owned', location: 'inventory' })
  );
  Core.applyEvent(
    reg,
    exam({ id: 'sword', name: '검', power: '미상', required: '...', possession: 'owned', location: 'inventory' })
  );
  assert.equal(reg.items.sword.power, '공격력 12');
  assert.equal(reg.items.sword.required, '힘 10');
});

test('an exam after a transform output fills the bare entry in', () => {
  const reg = Core.newRegistry();
  Core.applyEvent(reg, exam({ id: 'ore', name: '광석', possession: 'owned', location: 'inventory', count: 2 }));
  Core.applyEvent(reg, {
    kind: 'patch',
    patch: {
      action: 'transform',
      inputs: [{ id: 'ore', quantity: 2 }],
      outputs: [{ id: 'blade', quantity: 1 }],
      fresh: ['blade']
    }
  });
  assert.equal(reg.items.blade.bare, true);
  Core.applyEvent(
    reg,
    exam({
      id: 'blade',
      name: '용의 칼날',
      internalrarity: 'epic',
      emoji: '🗡️',
      possession: 'owned',
      location: 'inventory'
    })
  );
  assert.equal(reg.items.blade.rarity, 'epic');
  assert.equal(reg.items.blade.displayRarity, Core.RARITY_LABELS.epic);
  assert.equal(reg.items.blade.emoji, '🗡️');
  assert.equal(reg.items.blade.count, 1);
  assert.equal('bare' in reg.items.blade, false);
});

test('the reader can delete money; the model only empties it', () => {
  const reg = Core.newRegistry();
  Core.applyEvent(
    reg,
    exam({ id: 'money_gold', name: '금화', type: '재화', possession: 'owned', location: 'inventory', count: 10 })
  );
  Core.applyEvent(reg, { kind: 'patch', patch: { id: 'money_gold', op: 'remove', fields: {}, reason: 'lost' } });
  assert.equal(reg.items.money_gold.possession, 'owned');
  assert.equal(reg.items.money_gold.count, 0);
  Core.applyEvent(reg, {
    kind: 'patch',
    patch: { id: 'money_gold', op: 'remove', fields: {}, reason: 'manual_remove' }
  });
  assert.equal(reg.items.money_gold.possession, 'removed');
});

test('an item the reader took out of the wallet stays out on a model reappraisal', () => {
  const reg = Core.newRegistry();
  Core.applyEvent(
    reg,
    exam({ id: 'money_token', name: '기념 주화', possession: 'owned', location: 'inventory', count: 1 })
  );
  assert.equal(Core.isCurrency(reg.items.money_token), true);
  Core.applyEvent(reg, {
    kind: 'patch',
    reader: true,
    patch: { id: 'money_token', op: 'merge', fields: { currency: false } }
  });
  assert.equal(Core.isCurrency(reg.items.money_token), false);
  Core.applyEvent(
    reg,
    exam({ id: 'money_token', name: '기념 주화', possession: 'owned', location: 'inventory', count: 1 })
  );
  assert.equal(Core.isCurrency(reg.items.money_token), false);
});

test('two-syllable CJK names find their portraits', () => {
  const rows = Codex.assetCatalog(
    {
      additionalAssets: [
        ['리나_smile', 'assets/a.png', 'png'],
        ['리나_standing', 'assets/b.png', 'png'],
        ['other', 'assets/c.png', 'png']
      ]
    },
    100,
    false
  );
  const hit = Codex.assetForEntity(rows, { id: 'rina', name: '리나', aliases: [], portrait: 'NONE' }, '');
  assert.ok(hit, 'found');
  assert.match(hit.name, /^리나_/);
  assert.equal(Codex.indexableToken('hp'), false);
  assert.equal(Codex.indexableToken('유키'), true);
});

test('the global persona is read by stock index', () => {
  const database = {
    modules: [],
    enabledModules: [],
    personas: [
      { id: 'p0', embeddedModule: { assets: [['p0_face', 'assets/p0.png', 'png']] } },
      { id: 'p1', embeddedModule: { assets: [['p1_face', 'assets/p1.png', 'png']] } }
    ],
    selectedPersona: 1
  };
  const rows = Codex.activeModuleAssetCatalog(database, { modules: [] }, {}, 100);
  assert.deepEqual(
    rows.map((one) => one.name),
    ['p1_face']
  );
});

test('a private lore title that reads like a spoiler is not shown as an alias', () => {
  const snapshot = {
    fingerprint: 'base',
    monsters: {
      order: ['butler'],
      entries: {
        butler: { id: 'butler', name: '집사', aliases: [], kind: '미분류', portrait: 'NONE', description: '' }
      }
    }
  };
  const entries = [{ id: 'x', key: '집사', comment: '[3막 흑막] 집사 = 마왕', content: '비밀' }];
  const scanned = lore.scan(snapshot, entries, lore.emptyLedger());
  const monster = lore.apply(snapshot, scanned.ledger).monsters.entries.butler;
  assert.equal(JSON.stringify(monster).includes('마왕'), false);
});

test('two lore entries with the same title stay ambiguous', () => {
  const snapshot = {
    fingerprint: 'base',
    monsters: {
      order: ['reimu'],
      entries: {
        reimu: { id: 'reimu', name: '레이무', aliases: [], kind: '미분류', portrait: 'NONE', description: '' }
      }
    }
  };
  const entries = [
    { key: '레이무', comment: 'Reimu', content: '[ITEMX-PUBLIC]\n종류: 무녀' },
    { key: '레이무', comment: 'Reimu', content: '[ITEMX-PUBLIC]\n종류: 요괴' }
  ];
  const scanned = lore.scan(snapshot, entries, lore.emptyLedger());
  assert.equal(scanned.result.enriched, 0);
});

test('codex fields decode entities and keep a reader-typed cooldown', () => {
  const reg = Codex.snapshot();
  const parsed = Codex.extractResponse(
    '<skillExam><id>fire_bolt</id><name>불꽃 &amp; 번개</name><type>active</type><status>learned</status><cost>마나 10</cost><cooldown>짧은 휴식</cooldown></skillExam>',
    reg
  );
  const event = parsed.events.find((one) => one.domain === 'skill');
  assert.equal(event.entity.name, '불꽃 & 번개');
  Codex.applyEvent(reg, event);
  Codex.applyEvent(reg, {
    domain: 'skill',
    kind: 'patch',
    reader: true,
    patch: { id: 'fire_bolt', op: 'merge', fields: { cooldown: '3턴' } }
  });
  assert.equal(reg.skills.entries.fire_bolt.cooldown, '3턴');
});
