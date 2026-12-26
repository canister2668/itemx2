/* Which worn thing can take another's place: weapon, armour or accessory, read from the
 * type the model wrote (Korean, English, Japanese, Chinese). The type decides; the name is
 * only asked when the type says nothing. */
const NOT_GEAR =
  /소모|소비|물약|포션|음식|식량|음료|재료|소재|열쇠|지도|문서|서적|편지|단서|증표|재화|화폐|탄약|탄환|화살|도구|퀘스트|consum|potion|elixir|food|drink|material|ingredient|\bkeys?\b|\bmaps?\b|document|\bbooks?\b|letter|\bclue|currency|\bcoins?\b|ammo|\barrows?\b|\btools?\b|quest|消耗|薬|药|食|素材|材料|鍵|钥匙|地図|地图|書|书|手紙|信件|道具|弾|弹药|通貨|货币/i;
const KINDS = [
  [
    'accessory',
    /장신구|액세서리|악세|반지|목걸이|귀걸이|귀고리|팔찌|발찌|부적|펜던트|왕관|티아라|머리띠|허리띠|벨트|브로치|accessor|jewel|\brings?\b|necklace|earring|bracelet|amulet|talisman|pendant|crown|tiara|\bbelt|brooch|\bcharms?\b|アクセ|装飾|指輪|首飾|耳飾|腕輪|お守り|冠|饰品|首饰|戒指|项链|耳环|手镯|护符|腰带/i
  ],
  [
    'armour',
    /방어구|방어복|갑옷|갑주|흉갑|사슬갑|로브|망토|투구|모자|장갑|건틀릿|각반|부츠|신발|장화|바지|치마|의복|의상|의류|전투복|복장|외투|코트|재킷|자켓|드레스|제복|교복|셔츠|방패|armou?r|shield|helm|\brobes?\b|cloak|\bcapes?\b|glove|gauntlet|\bboots?\b|\bshoes?\b|cloth|outfit|\bcoats?\b|jacket|garment|\bdress|uniform|\bhats?\b|防具|鎧|盾|兜|服|靴|手袋|外套|帽|护甲|盔|铠|长袍|披风|手套/i
  ],
  [
    'weapon',
    /무기|병기|검|도끼|태도|단도|비수|창(?!고)|활|석궁|쇠뇌|궁|철퇴|둔기|망치|메이스|지팡이|스태프|완드|총|라이플|채찍|낫|너클|표창|암기|weapon|sword|blade|dagger|knife|spear|lance|\bbows?\b|crossbow|\baxes?\b|\bmace|hammer|\bstaff|\bwands?\b|\bguns?\b|rifle|pistol|\bwhip|scythe|katana|武器|剣|剑|刀|槍|枪|弓|斧|杖|銃|鎌|锤|匕/i
  ]
];
const kindOf = (text) => (NOT_GEAR.test(text) ? null : (KINDS.find(([, pattern]) => pattern.test(text)) || [''])[0]);

export function gearKind(item) {
  if (!item) return '';
  const byType = kindOf(String(item.itemType || ''));
  return byType === null ? '' : byType || kindOf(String(item.name || '')) || '';
}

// "7600-9400" reads as its middle, "2,140" as itself; anything else has no number.
export function powerValue(item) {
  const found = String(item?.power ?? '')
    .replace(/,/g, '')
    .match(/^\s*(\d+(?:\.\d+)?)(?:\s*[-~–]\s*(\d+(?:\.\d+)?))?\s*$/);
  if (!found) return null;
  return found[2] === undefined ? Number(found[1]) : (Number(found[1]) + Number(found[2])) / 2;
}

// What `item` can trade places with: worn gear of its kind for a stored item, stored gear
// for a worn one. The same type comes first, then the stronger piece.
export function swapCandidates(items, item) {
  const kind = gearKind(item);
  if (!kind || item.possession !== 'owned') return [];
  const worn = item.location === 'equipped';
  const type = String(item.itemType || '').trim();
  const same = (one) => Number(String(one.itemType || '').trim() === type);
  return items
    .filter(
      (one) =>
        one.id !== item.id &&
        one.possession === 'owned' &&
        (one.location === 'equipped') !== worn &&
        gearKind(one) === kind
    )
    .sort((a, b) => same(b) - same(a) || (powerValue(b) ?? -1) - (powerValue(a) ?? -1));
}
