#!/usr/bin/env node
/**
 * 大富翁联机 —— 信令服务器 (signaling server)
 * ---------------------------------------------------------------------------
 * 这个进程只做三件事：
 *   1. 用房间码把「房主」和「玩家」配对；
 *   2. 在配对过程中转发 SDP / ICE（WebRTC 握手必须有人中转，几 KB 而已）；
 *   3. 顺带托管 public/ 下的静态前端，方便单进程部署。
 *
 * 游戏数据本身【不经过服务器】：配对成功后，所有牌局消息走浏览器之间的
 * WebRTC DataChannel。所以这台机器挂了也不会影响已经连上的牌局。
 *
 * 运行:  node server/signal-server.mjs        (默认 http://127.0.0.1:8787)
 * 环境变量: PORT / HOSTNAME / PUBLIC_DIR / STUN_URLS / TURN_URL / TURN_USER / TURN_PASS
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(HERE, '..', 'public'));
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';

/* ----------------------------- 可调参数 ----------------------------- */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉 I/O/0/1，口头传码不歧义
const CODE_LEN = 4;
const MAX_PLAYERS = 8;          // 单房玩家上限（不含房主）
const MAX_ROOMS = 5000;         // 防内存打爆
const MAX_MSG_BYTES = 96 * 1024; // SDP 一般 2~6KB，96KB 足够宽松
const HOST_GRACE_MS = Number(process.env.HOST_GRACE_MS || 90_000); // 房主信令掉线后的保留时间（期间老玩家照常游戏）
const ROOM_IDLE_MS = 12 * 3600_000; // 空置/超时房间清理
const HEARTBEAT_MS = 25_000;
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX || 40); // 每个 IP 每分钟建/进房次数
const MAX_CONNS_PER_IP = Number(process.env.MAX_CONNS_PER_IP || 12);

/* ----------------------------- 运行时状态 ----------------------------- */
/** @type {Map<string, Room>} */
const rooms = new Map();
/** @type {Map<string, Conn>} */
const conns = new Map();
const ipHits = new Map();
const startedAt = Date.now();
let seq = 0;

const STATS = { roomsCreated: 0, joins: 0, signals: 0, rejected: 0 };

const ICE_SERVERS = buildIceServers();

function buildIceServers() {
  const stun = (process.env.STUN_URLS
    || 'stun:stun.l.google.com:19302,stun:stun.miwifi.com:3478,stun:stun.chat.bilibili.com:3478')
    .split(',').map((s) => s.trim()).filter(Boolean);
  const list = [{ urls: stun }];
  if (process.env.TURN_URL) {
    list.push({
      urls: process.env.TURN_URL.split(',').map((s) => s.trim()),
      username: process.env.TURN_USER || '',
      credential: process.env.TURN_PASS || '',
    });
  }
  return list;
}

/* ----------------------------- 小工具 ----------------------------- */
const now = () => Date.now();
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

function newCode() {
  for (let attempt = 0; attempt < 64; attempt++) {
    let code = '';
    for (let i = 0; i < CODE_LEN; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    if (!rooms.has(code)) return code;
  }
  return null;
}

function send(conn, obj) {
  if (!conn || conn.ws.readyState !== WebSocket.OPEN) return false;
  conn.ws.send(JSON.stringify(obj));
  return true;
}

function fail(conn, code, message) {
  STATS.rejected++;
  send(conn, { t: 'error', code, message });
}

function roster(room) {
  return [
    { id: 'host', name: room.hostName, host: true },
    ...[...room.players.values()].map((p) => ({ id: p.id, name: p.name, host: false })),
  ];
}

function roomInfo(room) {
  return {
    t: 'room',
    code: room.code,
    players: roster(room),
    maxPlayers: MAX_PLAYERS,
    hostOnline: Boolean(room.hostSocket),
  };
}

function peerById(room, id) {
  if (id === 'host') return { conn: conns.get(room.hostSocket), isHost: true };
  for (const [, p] of room.players) if (p.id === id) return { conn: conns.get(p.socketId), isHost: false };
  return null;
}

/* 每 IP 固定窗口限流：防脚本扫房间码 */
function rateLimited(ip) {
  const t = now();
  let rec = ipHits.get(ip);
  if (!rec || t > rec.resetAt) {
    rec = { count: 0, resetAt: t + 60_000 };
    ipHits.set(ip, rec);
  }
  rec.count++;
  return rec.count > RATE_LIMIT_MAX;
}

setInterval(() => {
  const t = now();
  for (const [ip, rec] of ipHits) if (t > rec.resetAt) ipHits.delete(ip);
}, 60_000).unref();

/* ----------------------------- 房间生命周期 ----------------------------- */
function closeRoom(room, reason) {
  if (room.closed) return;
  room.closed = true;
  if (room.graceTimer) clearTimeout(room.graceTimer);
  for (const p of room.players.values()) {
    const c = conns.get(p.socketId);
    if (c) {
      c.room = null;
      send(c, { t: 'room-closed', reason });
      c.ws.close(4000, 'room closed');
    }
  }
  room.players.clear();
  rooms.delete(room.code);
  log(`room ${room.code} closed (${reason})`);
}

function findKey(room, peerId) {
  for (const [k, p] of room.players) if (p.id === peerId) return k;
  return null;
}

/* ----------------------------- 消息处理 ----------------------------- */
function handleMessage(conn, raw) {
  let msg;
  try {
    msg = JSON.parse(raw.toString());
  } catch {
    return fail(conn, 'BAD_JSON', '消息不是合法 JSON');
  }
  if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') {
    return fail(conn, 'BAD_MESSAGE', '消息格式错误');
  }

  switch (msg.t) {
    case 'hello':
      return handleHello(conn, msg);
    case 'signal':
      return handleSignal(conn, msg);
    case 'leave':
      return handleDisconnect(conn, '主动离开', true);
    case 'ping':
      return send(conn, { t: 'pong', ts: msg.ts, server: now() });
    case 'pong':
      return;
    default:
      return fail(conn, 'BAD_MESSAGE', `未知消息类型 ${msg.t}`);
  }
}

function handleHello(conn, msg) {
  if (conn.room) return fail(conn, 'ALREADY_IN_ROOM', '已经在房间里了');
  if (rateLimited(conn.ip)) return fail(conn, 'RATE_LIMITED', '操作太频繁，请稍后再试');

  const name = String(msg.name ?? '').slice(0, 24).trim() || '匿名玩家';
  const role = msg.role === 'host' ? 'host' : 'guest';

  if (role === 'host') {
    // 1) 断线重连：带着 code + token 回来，原房间保留
    if (msg.code && msg.token) {
      const room = rooms.get(String(msg.code).toUpperCase());
      if (room && !room.closed && room.hostToken === msg.token && !room.hostSocket) {
        room.hostSocket = conn.id;
        room.hostName = room.hostName || name;
        if (room.graceTimer) { clearTimeout(room.graceTimer); room.graceTimer = null; }
        conn.room = room.code; conn.role = 'host'; conn.peerId = 'host'; conn.name = name;
        send(conn, {
          t: 'hosted', code: room.code, token: room.hostToken, selfId: 'host',
          resumed: true, iceServers: ICE_SERVERS,
          players: roster(room), maxPlayers: MAX_PLAYERS,
        });
        for (const p of room.players.values()) send(conns.get(p.socketId), { t: 'host-online' });
        return log(`host resumed ${room.code}`);
      }
      return fail(conn, 'ROOM_NOT_FOUND', '房间已关闭，无法恢复');
    }

    // 2) 新建房间
    if (rooms.size >= MAX_ROOMS) return fail(conn, 'SERVER_FULL', '服务器房间已满');
    const code = newCode();
    if (!code) return fail(conn, 'SERVER_FULL', '房间码分配失败');
    const room = {
      code, hostToken: crypto.randomBytes(18).toString('base64url'),
      hostName: name, hostSocket: conn.id, players: new Map(),
      peerSeq: 0, createdAt: now(), lastActive: now(), graceTimer: null, closed: false,
    };
    rooms.set(code, room);
    conn.room = code; conn.role = 'host'; conn.peerId = 'host'; conn.name = name;
    STATS.roomsCreated++;
    send(conn, {
      t: 'hosted', code, token: room.hostToken, selfId: 'host', resumed: false,
      iceServers: ICE_SERVERS, players: roster(room), maxPlayers: MAX_PLAYERS,
    });
    return log(`room ${code} created by ${name} (${conn.ip})`);
  }

  // 3) 加入房间
  const code = String(msg.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, CODE_LEN);
  const room = rooms.get(code);
  if (!room || room.closed) return fail(conn, 'ROOM_NOT_FOUND', '房间不存在，检查一下房间码');
  if (!room.hostSocket) return fail(conn, 'HOST_OFFLINE', '房主正在重连，稍等几秒再试');
  if (room.players.size >= MAX_PLAYERS) return fail(conn, 'ROOM_FULL', `房间满了（最多 ${MAX_PLAYERS + 1} 人）`);

  const peerId = `p${++room.peerSeq}`;
  room.players.set(conn.id, { id: peerId, name, socketId: conn.id, joinedAt: now() });
  room.lastActive = now();
  conn.room = code; conn.role = 'guest'; conn.peerId = peerId; conn.name = name;
  STATS.joins++;

  send(conn, {
    t: 'joined', code, selfId: peerId, hostId: 'host',
    hostName: room.hostName, players: roster(room),
    iceServers: ICE_SERVERS, maxPlayers: MAX_PLAYERS,
  });
  for (const p of room.players.values()) {
    if (p.id === peerId) continue;
    send(conns.get(p.socketId), { t: 'peer-joined', id: peerId, name });
  }
  send(conns.get(room.hostSocket), { t: 'peer-joined', id: peerId, name });
  log(`room ${code} + ${name} as ${peerId}`);
}

function handleSignal(conn, msg) {
  const room = conn.room && rooms.get(conn.room);
  if (!room) return fail(conn, 'NOT_IN_ROOM', '不在房间里');
  const to = String(msg.to || '');
  const target = peerById(room, to);
  if (!target) return fail(conn, 'NO_PEER', '目标玩家不在线');
  // 星形拓扑：只允许 房主<->玩家，玩家之间不直连
  if (conn.role === 'guest' && to !== 'host') return fail(conn, 'NO_PEER', '目标玩家不在线');
  if (conn.role === 'host' && to === 'host') return fail(conn, 'NO_PEER', '目标玩家不在线');
  STATS.signals++;
  send(target.conn, { t: 'signal', from: conn.peerId, data: msg.data });
}

/* ----------------------------- 连接生命周期 ----------------------------- */
function handleDisconnect(conn, reason, graceful = false) {
  const room = conn.room && rooms.get(conn.room);
  conn.room = null;
  if (!room || room.closed) return;

  if (conn.role === 'host') {
    if (room.hostSocket !== conn.id) return;
    room.hostSocket = null;
    // 主动退出：立刻解散；信令闪断：给 90 秒宽限，老玩家照常打
    if (graceful) return closeRoom(room, '房主离开');
    for (const p of room.players.values()) {
      send(conns.get(p.socketId), { t: 'host-offline', graceMs: HOST_GRACE_MS });
    }
    room.graceTimer = setTimeout(() => {
      if (!room.hostSocket) closeRoom(room, '房主离开');
    }, HOST_GRACE_MS);
    return log(`host left ${room.code}, grace ${HOST_GRACE_MS}ms`);
  }

  const key = findKey(room, conn.peerId);
  if (!key) return;
  const p = room.players.get(key);
  room.players.delete(key);
  room.lastActive = now();
  for (const other of room.players.values()) {
    send(conns.get(other.socketId), { t: 'peer-left', id: p.id, name: p.name });
  }
  send(conns.get(room.hostSocket), { t: 'peer-left', id: p.id, name: p.name });
  if (room.players.size === 0 && !room.hostSocket) closeRoom(room, '房间空置');
}

/* ----------------------------- HTTP 静态站点 ----------------------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy':
    "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; base-uri 'none'; form-action 'none'",
};

function serveStatic(req, res) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    res.writeHead(400).end('bad request');
    return;
  }
  if (pathname === '/' || pathname === '') pathname = '/index.html';

  const file = path.resolve(PUBLIC_DIR, '.' + pathname);
  if (!file.startsWith(PUBLIC_DIR + path.sep) && file !== path.join(PUBLIC_DIR, 'index.html')) {
    res.writeHead(403).end('forbidden');
    return;
  }

  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('404 not found');
      return;
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/healthz' || url.pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
    res.end(JSON.stringify({
      ok: true,
      uptimeSec: Math.round((now() - startedAt) / 1000),
      rooms: rooms.size,
      connections: conns.size,
      ...STATS,
    }));
    return;
  }

  if (url.pathname === '/api/room' && req.method === 'GET') {
    const code = String(url.searchParams.get('code') || '').toUpperCase();
    const room = rooms.get(code);
    res.writeHead(room ? 200 : 404, { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
    res.end(JSON.stringify(room && !room.closed
      ? { exists: true, players: room.players.size + 1, hostOnline: Boolean(room.hostSocket) }
      : { exists: false }));
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end('method not allowed');
    return;
  }
  serveStatic(req, res);
});

/* ----------------------------- WebSocket 升级 ----------------------------- */
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MSG_BYTES });
const WS_PATH = process.env.WS_PATH || '/ws';

server.on('upgrade', (req, socket, head) => {
  let pathname = '';
  try { pathname = new URL(req.url, 'http://x').pathname; } catch { /* ignore */ }
  if (pathname !== WS_PATH) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws, req) => {
  const ip = (process.env.TRUST_PROXY === '1' ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '')
    || req.socket.remoteAddress || 'unknown';
  // 连接数保护：单 IP 最多 12 条信令连接
  let sameIp = 0;
  for (const c of conns.values()) if (c.ip === ip) sameIp++;
  if (sameIp >= MAX_CONNS_PER_IP) {
    ws.close(4029, 'too many connections');
    return;
  }

  /** @type {Conn} */
  const conn = {
    id: `c${++seq}`, ws, ip, room: null, role: null, peerId: null, name: '',
    alive: true, connectedAt: now(),
  };
  conns.set(conn.id, conn);
  send(conn, { t: 'welcome', clientId: conn.id, serverTime: now(), heartbeatMs: HEARTBEAT_MS });

  ws.on('pong', () => { conn.alive = true; });
  ws.on('message', (data, isBinary) => {
    if (isBinary) return fail(conn, 'BAD_MESSAGE', '不支持二进制信令');
    if (data.length > MAX_MSG_BYTES) return fail(conn, 'TOO_LARGE', '消息过大');
    handleMessage(conn, data);
  });
  ws.on('close', () => {
    conns.delete(conn.id);
    handleDisconnect(conn, '连接断开');
  });
  ws.on('error', (err) => log('ws error', conn.id, err.message));
});

/* 心跳：浏览器会自动回 pong 帧 */
setInterval(() => {
  for (const c of conns.values()) {
    if (!c.alive) {
      c.ws.terminate();
      continue;
    }
    c.alive = false;
    try { c.ws.ping(); } catch { /* ignore */ }
  }
}, HEARTBEAT_MS).unref();

/* 兜底清理：超过 12 小时没动静的房间 */
setInterval(() => {
  const t = now();
  for (const room of rooms.values()) {
    if (t - room.lastActive > ROOM_IDLE_MS) closeRoom(room, '超时回收');
  }
}, 5 * 60_000).unref();

/* ----------------------------- 启动 / 退出 ----------------------------- */
export function start({ port = PORT, host = HOST } = {}) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      const actual = server.address().port;
      log(`signaling server  http://127.0.0.1:${actual}  (ws ${WS_PATH})`);
      log(`static root       ${PUBLIC_DIR}`);
      log(`stun              ${ICE_SERVERS[0].urls.join(', ')}`);
      resolve({ port: actual, url: `http://127.0.0.1:${actual}` });
    });
  });
}

function shutdown(sig) {
  log(`received ${sig}, shutting down`);
  for (const c of conns.values()) c.ws.close(1001, 'server shutting down');
  wss.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  start().catch((err) => {
    console.error('启动失败:', err.message);
    process.exit(1);
  });
}

export { server, wss, rooms, conns };
