/**
 * app.js —— 联机大厅 + 棋盘
 * ---------------------------------------------------------------------------
 * 房主是唯一权威：玩家只发「意图」（掷骰/买地），房主用 rules.js 的 reduce 结算，
 * 再把完整状态广播给所有人。玩家侧永远只渲染收到的状态，所以不可能作弊。
 */
import { P2P } from './net.js';
import {
  TILES as BOARD, COLORS, GROUP, SETTINGS,
  createGame, reduce, current, statusText,
} from './rules.js';

/* ------------------------------- 元素引用 ------------------------------- */
const $ = (id) => document.getElementById(id);
const el = {
  screenLobby: $('screenLobby'), screenRoom: $('screenRoom'),
  dot: $('dot'), statusText: $('statusText'), latency: $('latency'),
  hostName: $('hostName'), btnHost: $('btnHost'),
  joinName: $('joinName'), joinCode: $('joinCode'), btnJoin: $('btnJoin'), joinHint: $('joinHint'),
  factServer: $('factServer'),
  board: $('board'), roomCode: $('roomCode'), btnCopy: $('btnCopy'), shareHint: $('shareHint'),
  playerList: $('playerList'), die1: $('die1'), die2: $('die2'), btnRoll: $('btnRoll'),
  myMoney: $('myMoney'), buyActions: $('buyActions'), btnBuy: $('btnBuy'), btnPass: $('btnPass'),
  btnJailPay: $('btnJailPay'),
  turnHint: $('turnHint'), log: $('log'), chatForm: $('chatForm'), chatInput: $('chatInput'),
  btnLeave: $('btnLeave'), toast: $('toast'),
};

const state = {
  net: null,
  me: { id: null, name: '' },
  isHost: false,
  game: null,        // 房主权威状态；玩家侧是服务端广播来的副本
  roomCode: '',
  busy: false,
};

window.__mp = state; // 方便自动化测试/调试

/* ------------------------------- 棋盘渲染 ------------------------------- */
function gridPos(i) {
  if (i <= 10) return { col: 11 - i, row: 11 };
  if (i <= 20) return { col: 1, row: 11 - (i - 10) };
  if (i <= 30) return { col: 1 + (i - 20), row: 1 };
  return { col: 11, row: 1 + (i - 30) };
}

function buildBoard() {
  for (let i = 0; i < BOARD.length; i++) {
    const t = BOARD[i];
    const corner = t.kind === 'start' || t.kind === 'jail' || t.kind === 'parking' || t.kind === 'goto-jail';
    const special = t.kind === 'chance' || t.kind === 'tax';
    const cell = document.createElement('div');
    cell.className = 'tile' + (corner ? ' corner' : '') + (special ? ' special' : '');
    cell.dataset.idx = String(i);
    cell.dataset.kind = t.kind;
    const { col, row } = gridPos(i);
    cell.style.gridColumn = String(col);
    cell.style.gridRow = String(row);

    if (t.group) {
      const bar = document.createElement('div');
      bar.className = 'bar';
      bar.style.setProperty('--group', GROUP[t.group]);
      cell.appendChild(bar);
    }
    if (t.icon) {
      const ic = document.createElement('div');
      ic.className = 'icon';
      ic.textContent = t.icon;
      cell.appendChild(ic);
    }
    const nm = document.createElement('div');
    nm.className = 'name';
    nm.textContent = t.name;
    if (t.price) nm.title = `${t.name} · 价格 ¥${t.price}`;
    cell.appendChild(nm);

    const tokens = document.createElement('div');
    tokens.className = 'tokens';
    cell.appendChild(tokens);

    const owner = document.createElement('div');
    owner.className = 'owner';
    cell.appendChild(owner);

    el.board.appendChild(cell);
  }

  const center = document.createElement('div');
  center.className = 'board-center';
  const title = document.createElement('div');
  title.className = 'title';
  title.textContent = 'MONOPOLY';
  const sub = document.createElement('div');
  sub.className = 'sub';
  sub.textContent = 'P2P · WEBRTC';
  const turn = document.createElement('div');
  turn.className = 'turn';
  turn.id = 'centerTurn';
  turn.textContent = '等待玩家…';
  center.append(title, sub, turn);
  el.board.appendChild(center);
}

/* ------------------------------- 状态渲染 ------------------------------- */
function gamePlayers() { return state.game?.players ?? []; }

function colorOf(peerId) {
  const p = gamePlayers().find((x) => x.id === peerId);
  if (p) return p.color;
  const roster = state.net?.players ?? [];
  const idx = roster.findIndex((x) => x.id === peerId);
  return idx < 0 ? '#8a94a6' : COLORS[idx % COLORS.length];
}

function renderPlayers() {
  const roster = state.net?.players ?? [];
  const net = state.net;
  el.playerList.replaceChildren();
  roster.forEach((p) => {
    const isSelf = p.id === state.me.id;
    const gp = gamePlayers().find((x) => x.id === p.id);
    const li = document.createElement('li');
    if (state.game && gp && current(state.game).id === p.id) li.classList.add('turn');
    if (gp?.bankrupt) li.classList.add('out');

    const sw = document.createElement('span');
    sw.className = 'swatch';
    sw.style.background = colorOf(p.id);

    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = p.name + (isSelf ? '（你）' : '');

    li.append(sw, who);
    if (p.host) {
      const flag = document.createElement('span');
      flag.className = 'flag';
      flag.textContent = '房主';
      li.appendChild(flag);
    }
    if (gp) {
      const cash = document.createElement('span');
      cash.className = 'money';
      cash.textContent = gp.bankrupt ? '出局' : `¥${gp.money.toLocaleString('zh-CN')}`;
      li.appendChild(cash);
    }
    const dot = document.createElement('span');
    dot.className = isSelf || net?.peerOpen(p.id) ? 'online' : 'offline';
    dot.title = dot.className === 'online' ? 'P2P 已直连' : '尚未直连';
    li.appendChild(dot);
    el.playerList.appendChild(li);
  });
}

function renderOwners() {
  const g = state.game;
  if (!g) return;
  for (const cell of el.board.querySelectorAll('.tile')) {
    const idx = Number(cell.dataset.idx);
    const ownerId = g.owner?.[idx];
    const badge = cell.querySelector('.owner');
    if (!badge) continue;
    if (ownerId) {
      cell.classList.add('owned');
      badge.style.background = colorOf(ownerId);
      badge.title = `${BOARD[idx].name} · ${g.players.find((p) => p.id === ownerId)?.name ?? ''}`;
    } else {
      cell.classList.remove('owned');
      badge.style.background = '';
      badge.removeAttribute('title');
    }
  }
}

function renderTokens() {
  const g = state.game;
  if (!g) return;
  for (const cell of el.board.querySelectorAll('.tile')) {
    cell.classList.remove('current');
    cell.querySelector('.tokens')?.replaceChildren();
  }
  const cur = g.players.length ? current(g) : null;
  for (const p of g.players) {
    const tile = el.board.querySelector(`.tile[data-idx="${p.pos}"]`);
    const slot = tile?.querySelector('.tokens');
    if (!slot) continue;
    if (cur && p.id === cur.id) tile.classList.add('current');
    const dot = document.createElement('span');
    dot.className = 'token' + (p.id === state.me.id ? ' me' : '');
    dot.style.background = p.color;
    dot.textContent = (p.name || '?').slice(0, 1);
    dot.title = p.name;
    slot.appendChild(dot);
  }
}

function renderDice(g) {
  const [a, b] = g?.dice ?? [0, 0];
  el.die1.textContent = a ? String(a) : '·';
  el.die2.textContent = b ? String(b) : '·';
}

function renderControls() {
  const g = state.game;
  const online = !!state.net?.online;
  const me = g?.players.find((p) => p.id === state.me.id);
  const myTurn = !!g && current(g).id === state.me.id;
  const pending = g?.phase === 'await-buy' && g.pending && myTurn ? g.pending : null;

  el.btnRoll.disabled = !(g && online && myTurn && g.phase === 'idle');

  if (me) {
    el.myMoney.textContent = me.bankrupt ? '已破产' : `¥${me.money.toLocaleString('zh-CN')}`;
  } else {
    el.myMoney.textContent = '—';
  }

  el.buyActions.classList.toggle('hidden', !pending);
  if (pending) {
    const t = BOARD[pending.idx];
    el.btnBuy.textContent = `买下 ${t.name} ¥${pending.price}`;
    el.btnBuy.classList.toggle('gold', me.money >= pending.price);
    el.btnBuy.disabled = me.money < pending.price;
    el.btnPass.disabled = false;
  }

  el.btnJailPay.classList.toggle('hidden', !(g && online && myTurn && me?.jail > 0 && g.phase === 'idle'));
}

function renderTurn() {
  const g = state.game;
  const centerTurn = $('centerTurn');
  if (!g || g.players.length === 0) {
    if (centerTurn) centerTurn.textContent = '等待玩家…';
    el.turnHint.textContent = '建房后把房间码发给朋友';
    renderControls();
    return;
  }
  const cur = current(g);
  if (centerTurn) {
    centerTurn.textContent = g.phase === 'over'
      ? `🏆 ${g.players.find((p) => p.id === g.winner)?.name ?? ''} 获胜`
      : `轮到 ${cur.name}`;
  }
  el.turnHint.textContent = statusText(g, state.me.id);
  renderControls();
}

function render() {
  renderPlayers();
  renderTokens();
  renderOwners();
  renderDice(state.game);
  renderTurn();
}

/* ------------------------------- 日志 / 提示 ------------------------------- */
function stamp() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function pushLog(node, cls) {
  const row = document.createElement('div');
  row.className = 'row' + (cls ? ` ${cls}` : '');
  row.appendChild(node);
  el.log.appendChild(row);
  el.log.scrollTop = el.log.scrollHeight;
}

function sysLog(text) {
  const s = document.createElement('div');
  s.textContent = text;
  pushLog(s, 'sys');
}

function addChat(name, text) {
  const t = document.createElement('span');
  t.className = 'time';
  t.textContent = stamp();
  const n = document.createElement('span');
  n.className = 'name';
  n.textContent = `${name}：`;
  const body = document.createElement('span');
  body.textContent = text;
  const wrap = document.createElement('span');
  wrap.append(t, n, body);
  pushLog(wrap);
}

let toastTimer = null;
function toast(text, isError = false) {
  el.toast.textContent = text;
  el.toast.classList.toggle('err', isError);
  el.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove('show'), 2600);
}

/* ------------------------------- 连接状态 ------------------------------- */
const STATUS_TEXT = {
  idle: '未连接', connecting: '连接信令…', online: '已连接', reconnecting: '重连中…',
  'host-offline': '房主网络波动', closed: '已断开',
};

function setStatus(kind) {
  const map = {
    online: 'on', connecting: 'warn', reconnecting: 'warn',
    'host-offline': 'warn', closed: 'err', idle: '',
  };
  el.dot.className = `dot ${map[kind] ?? ''}`;
  el.statusText.textContent = STATUS_TEXT[kind] ?? kind;
}

/* ------------------------------- 房间逻辑 ------------------------------- */
function enterRoom(code) {
  state.roomCode = code;
  el.screenLobby.classList.add('hidden');
  el.screenRoom.classList.remove('hidden');
  el.roomCode.textContent = code;
  const link = `${location.origin}${location.pathname}?room=${code}`;
  el.shareHint.textContent = location.protocol === 'file:'
    ? '把房间码发给朋友'
    : `分享链接：${link}`;
  render();
}

function backToLobby() {
  state.net = null;
  state.game = null;
  state.isHost = false;
  state.me = { id: null, name: '' };
  state.roomCode = '';
  el.screenRoom.classList.add('hidden');
  el.screenLobby.classList.remove('hidden');
  el.log.replaceChildren();
  el.die1.textContent = '·';
  el.die2.textContent = '·';
  el.btnRoll.disabled = true;
  el.btnJailPay.classList.add('hidden');
  el.buyActions.classList.add('hidden');
  el.myMoney.textContent = '—';
  el.playerList.replaceChildren();
  $('centerTurn')?.replaceChildren(document.createTextNode('等待玩家…'));
  setStatus('idle');
  el.latency.textContent = '';
}

function leaveRoom() {
  const net = state.net;
  state.net = null;
  net?.leave();
  backToLobby();
}

function wire(net) {
  net.on('status', (s) => {
    if (state.net !== net) return;
    setStatus(s);
    if (s === 'online') render();
  });

  net.on('roster', () => {
    if (state.net !== net) return;
    if (state.isHost) syncGameRoster();
    render();
  });

  net.on('peeropen', (peer) => {
    if (state.net !== net) return;
    if (state.isHost) {
      if (state.game) net.sendTo(peer.id, { k: 'state', g: state.game });
      sysLog(`${peer.name} 已接入 P2P（直连）`);
    } else {
      sysLog('已与房主建立 P2P 直连');
    }
    render();
  });

  net.on('peerclose', (peer) => {
    if (state.net !== net) return;
    sysLog(`${peer.name} 的连接断开了`);
  });

  net.on('data', (peer, msg) => {
    if (state.net !== net || !msg || typeof msg !== 'object') return;
    if (msg.k === 'state') {
      const diceChanged = JSON.stringify(state.game?.dice) !== JSON.stringify(msg.g?.dice);
      const seqChanged = state.game?.seq !== msg.g?.seq;
      state.game = msg.g;
      render();
      if (diceChanged && seqChanged) playDiceAnim();
    } else if (msg.k === 'chat') {
      addChat(String(msg.name ?? peer.name), String(msg.text ?? '').slice(0, 200));
    } else if (msg.k === 'sys') {
      sysLog(String(msg.text ?? ''));
    } else if (msg.k === 'err') {
      toast(String(msg.text ?? '操作被拒绝'), true);
    } else if (msg.k === 'act' && state.isHost) {
      applyAction(peer.id, msg.action ?? {});
    } else if (msg.k === 'chat-in' && state.isHost) {
      broadcastChat(peer.name, String(msg.text ?? '').slice(0, 200));
    }
  });

  net.on('roomclosed', (reason) => {
    if (state.net !== net) return;
    toast(reason || '房间已关闭', true);
    leaveRoom();
  });

  net.on('error', (err) => {
    if (state.net !== net) return;
    toast(err.message || '网络错误', true);
  });

  net.on('hostoffline', () => {
    if (state.net !== net) return;
    sysLog('房主信令断开，已连上的牌局仍可继续');
  });

  net.on('hostonline', () => {
    if (state.net !== net) return;
    sysLog('房主回来了');
    render();
  });

  net.on('resumed', () => {
    if (state.net !== net) return;
    toast('已重连');
  });
}

/* ------------------------------- 权威状态（房主） ------------------------------- */
function syncGameRoster() {
  const roster = state.net?.players ?? [];
  const g = state.game;
  if (!g) return;
  const ids = new Set(roster.map((p) => p.id));
  const before = g.players.map((p) => p.id);
  g.players = g.players.filter((p) => ids.has(p.id));

  // 离开的人：他的地产收归银行，重新可买
  const gone = new Set(before.filter((id) => !ids.has(id)));
  if (gone.size) {
    for (const idx of Object.keys(g.owner ?? {})) {
      if (gone.has(g.owner[idx])) delete g.owner[idx];
    }
  }

  for (const p of roster) {
    if (!g.players.some((x) => x.id === p.id)) {
      g.players.push({
        id: p.id, name: p.name, color: COLORS[g.players.length % COLORS.length],
        pos: 0, money: SETTINGS.startMoney, jail: 0, bankrupt: false,
      });
    }
  }
  if (g.turn >= g.players.length) g.turn = 0;
  if (g.phase === 'await-buy') { g.phase = 'idle'; g.pending = null; }
  if (g.players.length !== before.length) {
    g.seq++;
    state.net?.send({ k: 'state', g });
  }
}

function playDiceAnim() {
  el.die1.classList.add('rolling');
  el.die2.classList.add('rolling');
  setTimeout(() => {
    el.die1.classList.remove('rolling');
    el.die2.classList.remove('rolling');
  }, 420);
}

/** 房主执行一次动作并广播；玩家侧只是把意图发过来。 */
function applyAction(playerId, action) {
  const res = reduce(state.game, playerId, action);
  if (!res.ok) {
    if (playerId === 'host' || !state.net) toast(res.error, true);
    else state.net.sendTo(playerId, { k: 'err', text: res.error });
    return;
  }
  state.game = res.game;
  for (const e of res.events) {
    sysLog(e.text);
    state.net?.send({ k: 'sys', text: e.text });
  }
  state.net?.send({ k: 'state', g: state.game });
  render();
  if (action.type === 'roll') playDiceAnim();
}

/** 统一入口：本地点击 → 房主直接结算，玩家发给房主。 */
function act(action) {
  if (!state.net) return;
  if (!state.net.online) return toast('连接已断开', true);
  if (state.isHost) applyAction('host', action);
  else state.net.send({ k: 'act', action });
}

function broadcastChat(name, text) {
  if (!text) return;
  state.net?.send({ k: 'chat', name, text });
  addChat(name, text);
}

/* ------------------------------- 事件绑定 ------------------------------- */
async function createRoom() {
  if (state.busy) return;
  const name = (el.hostName.value.trim() || '房主').slice(0, 12);
  const net = new P2P();
  state.net = net;
  state.me = { id: 'host', name };
  state.isHost = true;
  state.busy = true;
  el.btnHost.disabled = true;
  el.btnHost.textContent = '创建中…';
  wire(net);
  try {
    const res = await net.host({ name });
    state.game = createGame([{ id: 'host', name }]);
    enterRoom(res.code);
    sysLog(`房间 ${res.code} 已创建，把房间码发给朋友`);
    render();
  } catch (err) {
    toast(err.message || '创建房间失败', true);
    state.net = null;
    state.isHost = false;
    net.leave();
    backToLobby();
  } finally {
    state.busy = false;
    el.btnHost.disabled = false;
    el.btnHost.textContent = '创建房间';
  }
}

async function joinRoom() {
  if (state.busy) return;
  const code = el.joinCode.value.trim().toUpperCase();
  if (code.length !== 4) {
    el.joinHint.textContent = '房间码是 4 位字母/数字';
    el.joinHint.classList.add('error');
    el.joinCode.focus();
    return;
  }
  const name = (el.joinName.value.trim() || '玩家').slice(0, 12);
  const net = new P2P();
  state.net = net;
  state.me = { id: null, name };
  state.isHost = false;
  state.busy = true;
  el.btnJoin.disabled = true;
  el.btnJoin.textContent = '加入中…';
  wire(net);
  try {
    const res = await net.join(code, { name });
    state.me.id = res.selfId;
    enterRoom(res.code);
    sysLog('已进入房间，正在与房主建立直连…');
    render();
  } catch (err) {
    toast(err.message || '加入房间失败', true);
    state.net = null;
    net.leave();
    backToLobby();
    el.joinHint.textContent = err.code === 'ROOM_NOT_FOUND'
      ? '房间不存在，检查一下房间码'
      : (err.message || '加入失败');
    el.joinHint.classList.add('error');
  } finally {
    state.busy = false;
    el.btnJoin.disabled = false;
    el.btnJoin.textContent = '加入房间';
  }
}

el.btnHost.addEventListener('click', createRoom);
el.btnJoin.addEventListener('click', joinRoom);
el.joinCode.addEventListener('input', () => {
  el.joinCode.value = el.joinCode.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  el.joinHint.classList.remove('error');
});
el.joinCode.addEventListener('keydown', (e) => { if (e.key === 'Enter') joinRoom(); });
el.hostName.addEventListener('keydown', (e) => { if (e.key === 'Enter') createRoom(); });

el.btnCopy.addEventListener('click', async () => {
  const text = state.roomCode;
  try {
    await navigator.clipboard.writeText(text);
    toast(`房间码 ${text} 已复制`);
  } catch {
    toast(`房间码：${text}`);
  }
});

el.btnRoll.addEventListener('click', () => act({ type: 'roll' }));
el.btnBuy.addEventListener('click', () => act({ type: 'buy' }));
el.btnPass.addEventListener('click', () => act({ type: 'pass' }));
el.btnJailPay.addEventListener('click', () => act({ type: 'jail-pay' }));

el.chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = el.chatInput.value.trim().slice(0, 200);
  if (!text || !state.net) return;
  el.chatInput.value = '';
  if (state.isHost) broadcastChat(state.me.name, text);
  else state.net.send({ k: 'chat-in', text }); // 由房主回显，避免重复
});

el.btnLeave.addEventListener('click', () => {
  if (state.net) leaveRoom();
  else backToLobby();
});

/* 延迟显示 */
setInterval(() => {
  const net = state.net;
  if (!net || !state.isHost && !state.me.id) return;
  const rtt = net.latency();
  el.latency.textContent = rtt == null ? '' : `${rtt} ms`;
  if (rtt != null) renderPlayers();
}, 2000);

/* ------------------------------- 启动 ------------------------------- */
function boot() {
  buildBoard();
  setStatus('idle');

  const params = new URLSearchParams(location.search);
  const signal = params.get('signal');
  const room = params.get('room');
  if (room) {
    el.joinCode.value = room.toUpperCase().slice(0, 4);
    el.joinHint.textContent = `已填入房间码 ${el.joinCode.value}，填个昵称就能进`;
  }
  if (params.get('name')) {
    el.hostName.value = params.get('name').slice(0, 12);
    el.joinName.value = params.get('name').slice(0, 12);
  }
  el.factServer.textContent = signal || new URL(defaultWs()).host;

  if (params.get('host') === '1' && params.get('name')) createRoom();
}

function defaultWs() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws`;
}

boot();
