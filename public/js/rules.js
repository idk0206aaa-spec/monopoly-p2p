/**
 * rules.js —— 大富翁的「规则引擎」
 * ---------------------------------------------------------------------------
 * 纯函数，不碰 DOM、不碰网络、不碰时间：
 *   const g0 = createGame([{ id: 'host', name: '阿强' }, …])
 *   const { ok, game, events } = reduce(g0, 'p1', { type: 'roll' })
 *
 * 房主是唯一执行者：玩家只发 action，房主 reduce 后广播 game。
 * 因为规则是纯函数，测试里可以用固定随机数完整复现一整局。
 */

export const SETTINGS = {
  startMoney: 15000,   // 初始资金
  salary: 2000,        // 经过起点
  jailFine: 500,       // 保释金
  jailTurns: 3,        // 入狱回合数
  taxIncome: 2000,     // 所得税
  taxLuxury: 1000,     // 奢侈税
  railRent: 500,       // 车站过路费
  utilRent: 300,       // 公用事业过路费
};

export const GROUP = {
  brown: '#9c6b4a', lightblue: '#7cc3e8', pink: '#e28bb0', orange: '#e8a33c',
  red: '#d9534f', yellow: '#e5cf4a', green: '#4fae6d', blue: '#4a7fd9',
  rail: '#4c5a68', util: '#8a9a76',
};

export const COLORS = ['#ff6b6b', '#4dabf7', '#51cf66', '#ffd43b', '#cc5de8', '#ff922b', '#20c997', '#f1f3f5'];

/** 40 格棋盘。kind: start/jail/parking/goto-jail/tax/chance/prop/rail/util */
export const TILES = [
  { name: '起点', icon: '🚩', kind: 'start' },
  { name: '桂林', group: 'brown', kind: 'prop', price: 600, rent: 60 },
  { name: '命运', kind: 'chance' },
  { name: '丽江', group: 'brown', kind: 'prop', price: 800, rent: 80 },
  { name: '所得税', kind: 'tax', tax: 'income' },
  { name: '京广线', group: 'rail', icon: '🚄', kind: 'rail', price: 2000 },
  { name: '昆明', group: 'lightblue', kind: 'prop', price: 1000, rent: 100 },
  { name: '机会', kind: 'chance' },
  { name: '贵阳', group: 'lightblue', kind: 'prop', price: 1100, rent: 110 },
  { name: '南宁', group: 'lightblue', kind: 'prop', price: 1200, rent: 120 },
  { name: '监狱', icon: '🚔', kind: 'jail' },
  { name: '长沙', group: 'pink', kind: 'prop', price: 1400, rent: 140 },
  { name: '电力公司', group: 'util', icon: '💡', kind: 'util', price: 1500 },
  { name: '南昌', group: 'pink', kind: 'prop', price: 1500, rent: 150 },
  { name: '合肥', group: 'pink', kind: 'prop', price: 1600, rent: 160 },
  { name: '京沪线', group: 'rail', icon: '🚄', kind: 'rail', price: 2000 },
  { name: '郑州', group: 'orange', kind: 'prop', price: 1800, rent: 180 },
  { name: '命运', kind: 'chance' },
  { name: '太原', group: 'orange', kind: 'prop', price: 1900, rent: 190 },
  { name: '石家庄', group: 'orange', kind: 'prop', price: 2000, rent: 200 },
  { name: '免费停车', icon: '🅿️', kind: 'parking' },
  { name: '西安', group: 'red', kind: 'prop', price: 2200, rent: 220 },
  { name: '机会', kind: 'chance' },
  { name: '兰州', group: 'red', kind: 'prop', price: 2300, rent: 230 },
  { name: '银川', group: 'red', kind: 'prop', price: 2400, rent: 240 },
  { name: '陇海线', group: 'rail', icon: '🚄', kind: 'rail', price: 2000 },
  { name: '沈阳', group: 'yellow', kind: 'prop', price: 2600, rent: 260 },
  { name: '长春', group: 'yellow', kind: 'prop', price: 2700, rent: 270 },
  { name: '自来水厂', group: 'util', icon: '🚰', kind: 'util', price: 1500 },
  { name: '哈尔滨', group: 'yellow', kind: 'prop', price: 2800, rent: 280 },
  { name: '入狱', icon: '⛓️', kind: 'goto-jail' },
  { name: '天津', group: 'green', kind: 'prop', price: 3000, rent: 300 },
  { name: '命运', kind: 'chance' },
  { name: '青岛', group: 'green', kind: 'prop', price: 3100, rent: 310 },
  { name: '大连', group: 'green', kind: 'prop', price: 3200, rent: 320 },
  { name: '京哈线', group: 'rail', icon: '🚄', kind: 'rail', price: 2000 },
  { name: '机会', kind: 'chance' },
  { name: '上海', group: 'blue', kind: 'prop', price: 3500, rent: 350 },
  { name: '奢侈税', kind: 'tax', tax: 'luxury' },
  { name: '北京', group: 'blue', kind: 'prop', price: 4000, rent: 400 },
];

/** 机会 / 命运牌堆（简化为一副，方向由卡片自己决定） */
export const CARDS = [
  { text: '银行分红，收入 ¥2000', money: 2000 },
  { text: '房屋维修，支出 ¥500', money: -500 },
  { text: '彩票中奖，收入 ¥5000', money: 5000 },
  { text: '交通罚单，支出 ¥1500', money: -1500 },
  { text: '回到起点，领取工资', goto: 0 },
  { text: '向前走三格', step: 3 },
  { text: '后退三格', step: -3 },
  { text: '被请去监狱喝茶', toJail: true },
  { text: '每位玩家给你 ¥500', each: 500 },
  { text: '你请每位玩家喝奶茶，每人 ¥500', each: -500 },
];

/* --------------------------------- 工具 --------------------------------- */
const clone = (x) => (typeof structuredClone === 'function' ? structuredClone(x) : JSON.parse(JSON.stringify(x)));
const d6 = (rng) => 1 + Math.floor(rng() * 6);
const money = (n) => `¥${n.toLocaleString('zh-CN')}`;

export const groupSize = (group) => TILES.filter((t) => t.group === group).length;

export function isBuyable(tile) {
  return tile.kind === 'prop' || tile.kind === 'rail' || tile.kind === 'util';
}

/** 过路费：同色地块越多越贵（1 块 ×1，2 块 ×2，整组 ×4） */
export function rentOf(game, idx) {
  const tile = TILES[idx];
  if (tile.kind === 'rail') return SETTINGS.railRent;
  if (tile.kind === 'util') return SETTINGS.utilRent;
  const owner = game.owner[idx];
  if (!owner) return 0;
  const owned = TILES.filter((t, i) => t.group === tile.group && game.owner[i] === owner).length;
  const mult = owned >= groupSize(tile.group) ? 4 : owned >= 2 ? 2 : 1;
  return tile.rent * mult;
}

/* -------------------------------- 建局 --------------------------------- */
export function createGame(players) {
  return {
    v: 1,
    players: players.map((p, i) => ({
      id: p.id,
      name: p.name || `玩家${i + 1}`,
      color: p.color || COLORS[i % COLORS.length],
      pos: 0,
      money: SETTINGS.startMoney,
      jail: 0,
      bankrupt: false,
    })),
    turn: 0,
    dice: [0, 0],
    phase: 'idle',          // idle | await-buy | over
    pending: null,          // { idx, price }
    owner: {},              // { "5": "p1" }
    winner: null,
    seq: 0,
    round: 1,
  };
}

export function current(game) {
  return game.players[game.turn % game.players.length];
}

const alive = (game) => game.players.filter((p) => !p.bankrupt);

function nextTurn(game) {
  const n = game.players.length;
  for (let i = 1; i <= n; i++) {
    const idx = (game.turn + i) % n;
    if (!game.players[idx].bankrupt) {
      if (idx <= game.turn) game.round++;
      game.turn = idx;
      return;
    }
  }
  game.phase = 'over';
}

function maybeOver(game, events) {
  const remain = alive(game);
  if (remain.length <= 1) {
    game.phase = 'over';
    game.winner = remain[0]?.id ?? null;
    game.pending = null;
    events.push({ text: remain[0] ? `🏆 ${remain[0].name} 是最后的赢家！` : '游戏结束' });
    return true;
  }
  return false;
}

function pay(game, player, amount, toId, events) {
  const actual = Math.min(amount, player.money);
  player.money -= actual;
  if (toId) {
    const to = game.players.find((p) => p.id === toId);
    if (to) to.money += actual;
  }
  if (actual < amount) {
    player.bankrupt = true;
    for (const [i, id] of Object.entries(game.owner)) if (id === player.id) delete game.owner[i];
    events.push({ text: `💥 ${player.name} 付不出 ${money(amount)}，破产出局` });
  }
  return actual;
}

function moveTo(game, player, target, events, salary = false) {
  const size = TILES.length;
  if (salary && target >= size) {
    player.money += SETTINGS.salary;
    events.push({ text: `经过起点，${player.name} 领工资 ${money(SETTINGS.salary)}` });
  }
  player.pos = ((target % size) + size) % size;
}

function landOn(game, player, rng, events, depth = 0) {
  const idx = player.pos;
  const tile = TILES[idx];

  if (tile.kind === 'tax') {
    const amount = tile.tax === 'income' ? SETTINGS.taxIncome : SETTINGS.taxLuxury;
    pay(game, player, amount, null, events);
    events.push({ text: `${player.name} 缴${tile.name} ${money(amount)}` });
    return;
  }

  if (tile.kind === 'goto-jail') {
    player.jail = SETTINGS.jailTurns;
    player.pos = 10;
    events.push({ text: `🚔 ${player.name} 被送进监狱，${SETTINGS.jailTurns} 回合不能动` });
    return;
  }

  if (tile.kind === 'chance' && depth < 3) {
    const card = CARDS[Math.floor(rng() * CARDS.length) % CARDS.length];
    events.push({ text: `🎴 ${player.name} 抽到：${card.text}` });
    if (card.money) {
      if (card.money > 0) player.money += card.money;
      else pay(game, player, -card.money, null, events);
    }
    if (card.goto !== undefined) {
      moveTo(game, player, card.goto, events, false);
      landOn(game, player, rng, events, depth + 1);
    }
    if (card.step) {
      moveTo(game, player, player.pos + card.step, events, card.step > 0);
      landOn(game, player, rng, events, depth + 1);
    }
    if (card.toJail) {
      player.jail = SETTINGS.jailTurns;
      player.pos = 10;
    }
    if (card.each) {
      for (const other of game.players) {
        if (other.id === player.id || other.bankrupt) continue;
        if (card.each > 0) {
          const give = Math.min(card.each, other.money);
          other.money -= give;
          player.money += give;
        } else {
          pay(game, player, -card.each, other.id, events);
        }
      }
    }
    return;
  }

  if (isBuyable(tile)) {
    const ownerId = game.owner[idx];
    if (!ownerId) {
      game.phase = 'await-buy';
      game.pending = { idx, price: tile.price };
      events.push({ text: `${player.name} 走到「${tile.name}」，可以花 ${money(tile.price)} 买下` });
      return;
    }
    if (ownerId === player.id) {
      events.push({ text: `${player.name} 回到自己的「${tile.name}」` });
      return;
    }
    const owner = game.players.find((p) => p.id === ownerId);
    const rent = rentOf(game, idx);
    pay(game, player, rent, ownerId, events);
    events.push({ text: `${player.name} 走到「${tile.name}」，付给 ${owner?.name} 过路费 ${money(rent)}` });
    return;
  }

  if (idx === 0) {
    player.money += SETTINGS.salary;
    events.push({ text: `${player.name} 停在起点，领工资 ${money(SETTINGS.salary)}` });
  } else if (tile.kind === 'parking') {
    events.push({ text: `${player.name} 在免费停车场休息` });
  } else if (tile.kind === 'jail') {
    events.push({ text: `${player.name} 只是路过监狱` });
  }
}

/* -------------------------------- 主入口 -------------------------------- */
/**
 * @param game 当前状态（不会被修改）
 * @param playerId 发起动作的玩家
 * @param action { type: 'roll' | 'buy' | 'pass' | 'jail-pay' }
 * @param rng 随机数源，测试可注入
 * @returns {{ ok: boolean, error?: string, game: object, events: {text:string}[] }}
 */
export function reduce(gameIn, playerId, action, rng = Math.random) {
  const game = clone(gameIn);
  const events = [];
  const player = game.players.find((p) => p.id === playerId);

  if (!player) return { ok: false, error: '你不是这局玩家', game: gameIn, events };
  if (game.phase === 'over') return { ok: false, error: '游戏已经结束', game: gameIn, events };
  if (player.bankrupt) return { ok: false, error: '你已经破产了', game: gameIn, events };
  if (current(game).id !== player.id) return { ok: false, error: '还没轮到你', game: gameIn, events };

  const type = action?.type;

  if (type === 'jail-pay') {
    if (player.jail <= 0) return { ok: false, error: '你不在监狱里', game: gameIn, events };
    if (player.money < SETTINGS.jailFine) return { ok: false, error: '钱不够交保释金', game: gameIn, events };
    player.money -= SETTINGS.jailFine;
    player.jail = 0;
    events.push({ text: `${player.name} 交了 ${money(SETTINGS.jailFine)} 保释金，重获自由` });
    game.seq++;
    return { ok: true, game, events };
  }

  if (type === 'buy' || type === 'pass') {
    if (game.phase !== 'await-buy' || !game.pending) return { ok: false, error: '现在没有要买的地', game: gameIn, events };
    const idx = game.pending.idx;
    const tile = TILES[idx];
    if (type === 'buy') {
      if (player.money < tile.price) return { ok: false, error: '钱不够', game: gameIn, events };
      player.money -= tile.price;
      game.owner[idx] = player.id;
      events.push({ text: `🏠 ${player.name} 买下「${tile.name}」，花费 ${money(tile.price)}` });
    } else {
      events.push({ text: `${player.name} 放弃购买「${tile.name}」` });
    }
    game.pending = null;
    game.phase = 'idle';
    game.seq++;
    if (!maybeOver(game, events)) nextTurn(game);
    return { ok: true, game, events };
  }

  if (type !== 'roll') return { ok: false, error: '未知操作', game: gameIn, events };
  if (game.phase === 'await-buy') return { ok: false, error: '先决定买不买', game: gameIn, events };

  const a = d6(rng);
  const b = d6(rng);
  game.dice = [a, b];
  events.push({ text: `${player.name} 掷出 ${a} + ${b}` });

  if (player.jail > 0) {
    if (a === b) {
      player.jail = 0;
      events.push({ text: `${player.name} 掷出对子，走出监狱` });
    } else {
      player.jail--;
      events.push({ text: `${player.name} 还在监狱，剩余 ${player.jail} 回合` });
      game.seq++;
      if (!maybeOver(game, events)) nextTurn(game);
      return { ok: true, game, events };
    }
  }

  moveTo(game, player, player.pos + a + b, events, true);
  landOn(game, player, rng, events);
  game.seq++;

  if (maybeOver(game, events)) return { ok: true, game, events };
  if (game.phase === 'await-buy') return { ok: true, game, events };
  nextTurn(game);
  return { ok: true, game, events };
}

export function statusText(game, meId) {
  if (!game) return '等待房主同步…';
  if (game.phase === 'over') {
    const w = game.players.find((p) => p.id === game.winner);
    return w ? `🏆 ${w.name} 获胜` : '游戏结束';
  }
  const cur = current(game);
  const mine = cur.id === meId;
  if (game.phase === 'await-buy' && game.pending) {
    const t = TILES[game.pending.idx];
    return mine ? `要买「${t.name}」吗？` : `${cur.name} 正在决定买不买「${t.name}」`;
  }
  if (cur.jail > 0) return mine ? `你在监狱（${cur.jail} 回合）` : `${cur.name} 在监狱`;
  return mine ? '轮到你了，掷吧！' : `等待 ${cur.name} 行动…`;
}
