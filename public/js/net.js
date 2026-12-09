/**
 * net.js —— 浏览器端 P2P 网络层
 * ============================================================================
 * 拓扑：星型。房主 (host) 与每个玩家 (guest) 各建一条 RTCPeerConnection，
 *       玩家之间不直连。这样房主就是唯一的权威状态机，天然防作弊，
 *       而且 N 个玩家只需要 N 条连接，而不是 N² 条。
 *
 * 信令：只在「配对」时用到服务器（交换 SDP / ICE），配对完成后
 *       所有消息走 DataChannel，服务器挂了也不影响牌局。
 *
 * 用法：
 *   const net = new P2P({ signalUrl });
 *   net.on('status', s => ...);          // connecting|hosting|joining|online|reconnecting|closed
 *   net.on('roster', players => ...);    // [{id,name,host}]
 *   net.on('peeropen', peer => ...);     // 某条 DataChannel 就绪
 *   net.on('peerclose', peer => ...);
 *   net.on('data', (peer, data) => ...); // 收到业务消息
 *   await net.host({ name });            // -> { code, token }
 *   await net.join(code, { name });      // -> { selfId, hostId }
 *   net.send(obj); net.sendTo(id, obj);
 * ============================================================================
 */

const RECONNECT_DELAYS = [400, 800, 1500, 3000, 5000, 8000];

class Emitter {
  #h = new Map();
  on(evt, fn) {
    if (!this.#h.has(evt)) this.#h.set(evt, new Set());
    this.#h.get(evt).add(fn);
    return () => this.#h.get(evt)?.delete(fn);
  }
  emit(evt, ...args) {
    for (const fn of this.#h.get(evt) ?? []) {
      try { fn(...args); } catch (err) { console.error(`[p2p] handler ${evt}`, err); }
    }
  }
}

export class P2P extends Emitter {
  /** @param {{signalUrl?:string, rttIntervalMs?:number}} opts */
  constructor(opts = {}) {
    super();
    this.signalUrl = opts.signalUrl || defaultSignalUrl();
    this.rttIntervalMs = opts.rttIntervalMs ?? 5000;

    this.role = null;          // 'host' | 'guest'
    this.code = null;
    this.token = null;
    this.selfId = null;
    this.iceServers = null;
    this.players = [];         // 花名册
    this.status = 'idle';

    this.#ws = null;
    this.#intent = null;       // 断线重连时需要重发的 hello
    this.#pending = null;      // 等待 hosted/joined 的 Promise
    this.#reconnectAttempt = 0;
    this.#manualClose = false;
    this.#closed = false;
  }

  #ws;
  #intent;
  #pending;
  #reconnectAttempt;
  #reconnectTimer = null;
  #manualClose = false;
  #closed = false;
  /** @type {Map<string, any>} */
  #peers = new Map();

  get isHost() { return this.role === 'host'; }
  get online() { return this.status === 'online'; }

  /* ------------------------------ 公共 API ------------------------------ */

  async host({ name } = {}) {
    this.#manualClose = false;
    this.#closed = false;
    this.role = 'host';
    this.#setStatus('connecting');
    await this.#openSocket();
    const res = await this.#request({ t: 'hello', role: 'host', name: name || '房主' }, 'hosted', 12000);
    this.code = res.code;
    this.token = res.token;
    this.selfId = res.selfId || 'host';
    this.iceServers = res.iceServers;
    this.players = res.players ?? [];
    this.#intent = { role: 'host', name, code: this.code, token: this.token };
    this.#setStatus('online');
    this.emit('roster', this.players);
    return { code: this.code, token: this.token, players: this.players };
  }

  async join(code, { name } = {}) {
    this.#manualClose = false;
    this.#closed = false;
    this.role = 'guest';
    this.#setStatus('connecting');
    await this.#openSocket();
    const clean = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const res = await this.#request({ t: 'hello', role: 'guest', name: name || '玩家', code: clean }, 'joined', 12000);
    this.code = res.code;
    this.selfId = res.selfId;
    this.iceServers = res.iceServers;
    this.players = res.players ?? [];
    this.#intent = { role: 'guest', name, code: this.code };
    this.#setStatus('online');
    this.emit('roster', this.players);

    // 只和房主建连，由「新来的人」发 offer，避免 glare
    const hostName = res.hostName || '房主';
    const peer = this.#ensurePeer('host', hostName, true);
    await this.#sendOffer(peer);
    return { code: this.code, selfId: this.selfId, hostId: 'host', players: this.players };
  }

  /** 广播：房主发给所有人；玩家发给房主 */
  send(data) {
    if (this.isHost) {
      for (const p of this.#peers.values()) this.#sendOnChannel(p, data);
    } else {
      const host = this.#peers.get('host');
      if (host) this.#sendOnChannel(host, data);
    }
  }

  sendTo(peerId, data) {
    const p = this.#peers.get(peerId);
    if (p) this.#sendOnChannel(p, data);
  }

  /** 某条 P2P 通道是否已就绪 */
  peerOpen(peerId) {
    return Boolean(this.#peers.get(peerId)?.opened);
  }

  leave() {
    this.#manualClose = true;
    this.#stopReconnect();
    try { this.#wsSend({ t: 'leave' }); } catch { /* ignore */ }
    for (const p of this.#peers.values()) this.#destroyPeer(p);
    this.#peers.clear();
    try { this.#ws?.close(1000, 'bye'); } catch { /* ignore */ }
    this.#ws = null;
    this.#intent = null;
    this.role = null;
    this.code = null;
    this.players = [];
    this.#setStatus('closed');
  }

  /* ------------------------------ 信令连接 ------------------------------ */

  async #openSocket() {
    if (this.#ws && this.#ws.readyState === WebSocket.OPEN) return;
    const url = this.signalUrl;
    await new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error(`连接信令服务器超时：${url}`));
      }, 10000);

      ws.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#ws = ws;
        this.#reconnectAttempt = 0;
        resolve();
      };
      ws.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        this.#onServerMessage(msg);
      };
      ws.onclose = () => {
        clearTimeout(timer);
        if (this.#ws === ws) this.#ws = null;
        if (settled) this.#onSocketClosed();
        else { settled = true; reject(new Error(`无法连接信令服务器：${url}`)); }
      };
      ws.onerror = () => { /* onclose 会接手 */ };
    });
  }

  #onSocketClosed() {
    if (this.#manualClose || this.#closed) return;
    if (!this.#intent) { this.#setStatus('closed'); return; }
    this.#setStatus('reconnecting');
    this.#scheduleReconnect();
  }

  #scheduleReconnect() {
    if (this.#reconnectTimer) return;
    const delay = RECONNECT_DELAYS[Math.min(this.#reconnectAttempt, RECONNECT_DELAYS.length - 1)];
    this.#reconnectAttempt++;
    this.#reconnectTimer = setTimeout(async () => {
      this.#reconnectTimer = null;
      if (this.#manualClose || this.#closed) return;
      try {
        await this.#openSocket();
        this.#wsSend({ t: 'hello', ...this.#intent });
      } catch {
        this.#scheduleReconnect();
      }
    }, delay);
  }

  #stopReconnect() {
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = null;
  }

  #wsSend(obj) {
    if (!this.#ws || this.#ws.readyState !== WebSocket.OPEN) return false;
    this.#ws.send(JSON.stringify(obj));
    return true;
  }

  #request(payload, expect, timeoutMs = 10000) {
    if (this.#pending) return Promise.reject(new Error('上一个请求还没完成'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending = null;
        reject(new Error(`等待服务器响应超时（${expect}）`));
      }, timeoutMs);
      this.#pending = { expect, resolve, reject, timer };
      if (!this.#wsSend(payload)) {
        clearTimeout(timer);
        this.#pending = null;
        reject(new Error('信令连接已断开'));
      }
    });
  }

  #settlePending(ok, value) {
    const p = this.#pending;
    if (!p) return false;
    this.#pending = null;
    clearTimeout(p.timer);
    ok ? p.resolve(value) : p.reject(value);
    return true;
  }

  /* ------------------------------ 信令消息 ------------------------------ */

  #onServerMessage(msg) {
    switch (msg.t) {
      case 'welcome':
        this.serverTime = msg.serverTime;
        return;

      case 'hosted':
      case 'joined': {
        if (this.#settlePending(true, msg)) return;
        // 重连成功：服务器把房间原样还给我们
        this.code = msg.code;
        this.selfId = msg.selfId;
        this.iceServers = msg.iceServers || this.iceServers;
        this.players = msg.players ?? this.players;
        if (this.role === 'host' && msg.token) this.token = msg.token;
        this.emit('roster', this.players);
        this.#setStatus('online');
        this.emit('resumed');
        return;
      }

      case 'room':
        this.players = msg.players ?? [];
        this.emit('roster', this.players);
        return;

      case 'peer-joined': {
        if (this.players.some((p) => p.id === msg.id)) return;
        this.players = [...this.players, { id: msg.id, name: msg.name, host: false }];
        this.emit('roster', this.players);
        if (this.isHost) this.#ensurePeer(msg.id, msg.name, false); // 等对方 offer
        return;
      }

      case 'peer-left': {
        this.players = this.players.filter((p) => p.id !== msg.id);
        this.emit('roster', this.players);
        const peer = this.#peers.get(msg.id);
        if (peer) { this.#destroyPeer(peer); this.#peers.delete(msg.id); }
        return;
      }

      case 'host-offline':
        this.#setStatus('host-offline');
        this.emit('hostoffline', msg.graceMs);
        return;

      case 'host-online':
        this.#setStatus('online');
        this.emit('hostonline');
        return;

      case 'room-closed':
        this.#closed = true;
        this.#stopReconnect();
        for (const p of this.#peers.values()) this.#destroyPeer(p);
        this.#peers.clear();
        this.#setStatus('closed');
        this.emit('roomclosed', msg.reason || '房间已关闭');
        return;

      case 'signal':
        this.#onSignal(msg.from, msg.data);
        return;

      case 'error': {
        const err = new Error(msg.message || '服务器错误');
        err.code = msg.code;
        if (!this.#settlePending(false, err)) this.emit('error', err);
        return;
      }

      case 'pong':
        return;
      default:
        return;
    }
  }

  /* ------------------------------ WebRTC ------------------------------ */

  /** @returns {{id:string,name:string,pc:RTCPeerConnection,dc:RTCDataChannel|null,opened:boolean,rtt:number|null,pending:any[]}} */
  #ensurePeer(id, name, initiator) {
    let peer = this.#peers.get(id);
    if (peer) {
      if (peer.pc.connectionState === 'failed' || peer.pc.connectionState === 'closed') {
        this.#destroyPeer(peer);
        this.#peers.delete(id);
        peer = null;
      } else {
        if (name) peer.name = name;
        return peer;
      }
    }

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers || [{ urls: 'stun:stun.l.google.com:19302' }],
      iceCandidatePoolSize: 2,
    });
    peer = { id, name, pc, dc: null, opened: false, rtt: null, pending: [], restartTried: false };
    this.#peers.set(id, peer);

    pc.onicecandidate = (ev) => {
      if (ev.candidate) this.#wsSend({ t: 'signal', to: id, data: { kind: 'candidate', candidate: ev.candidate.toJSON() } });
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' && !peer.restartTried) {
        peer.restartTried = true;
        try { pc.restartIce(); } catch { /* ignore */ }
      }
    };

    if (initiator) {
      // 发起方创建 DataChannel，随 offer 一起协商
      this.#bindChannel(peer, pc.createDataChannel('game', { ordered: true }));
    } else {
      pc.ondatachannel = (ev) => this.#bindChannel(peer, ev.channel);
    }
    return peer;
  }

  #bindChannel(peer, dc) {
    peer.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.onopen = () => {
      peer.opened = true;
      this.#startRtt(peer);
      this.emit('peeropen', this.#pub(peer));
    };
    dc.onclose = () => {
      peer.opened = false;
      clearInterval(peer.rttTimer);
      this.emit('peerclose', this.#pub(peer));
    };
    dc.onerror = () => { /* close 会跟着来 */ };
    dc.onmessage = (ev) => this.#onChannelData(peer, ev.data);
  }

  async #sendOffer(peer) {
    try {
      const offer = await peer.pc.createOffer();
      await peer.pc.setLocalDescription(offer);
      this.#wsSend({ t: 'signal', to: peer.id, data: { kind: 'offer', sdp: peer.pc.localDescription } });
    } catch (err) {
      this.emit('error', new Error(`创建 offer 失败：${err.message}`));
    }
  }

  async #onSignal(from, data) {
    if (!data || typeof data !== 'object') return;
    const known = this.players.find((p) => p.id === from);
    const peer = this.#ensurePeer(from, known?.name || (from === 'host' ? '房主' : '玩家'), false);

    try {
      if (data.kind === 'offer') {
        await peer.pc.setRemoteDescription(data.sdp);
        await this.#flushCandidates(peer);
        const answer = await peer.pc.createAnswer();
        await peer.pc.setLocalDescription(answer);
        this.#wsSend({ t: 'signal', to: from, data: { kind: 'answer', sdp: peer.pc.localDescription } });
      } else if (data.kind === 'answer') {
        await peer.pc.setRemoteDescription(data.sdp);
        await this.#flushCandidates(peer);
      } else if (data.kind === 'candidate') {
        if (peer.pc.remoteDescription) await peer.pc.addIceCandidate(data.candidate);
        else peer.pending.push(data.candidate); // 远端描述还没到，先缓存
      }
    } catch (err) {
      console.warn('[p2p] signal error', from, data.kind, err.message);
    }
  }

  async #flushCandidates(peer) {
    const list = peer.pending.splice(0);
    for (const c of list) {
      try { await peer.pc.addIceCandidate(c); } catch { /* ignore stale */ }
    }
  }

  #destroyPeer(peer) {
    clearInterval(peer.rttTimer);
    try { peer.dc?.close(); } catch { /* ignore */ }
    try { peer.pc.close(); } catch { /* ignore */ }
    peer.opened = false;
  }

  #pub(peer) {
    return {
      id: peer.id,
      name: peer.name,
      rtt: peer.rtt,
      send: (data) => this.#sendOnChannel(peer, data),
    };
  }

  #sendOnChannel(peer, data) {
    if (!peer.dc || peer.dc.readyState !== 'open') return false;
    try {
      peer.dc.send(JSON.stringify(data));
      return true;
    } catch {
      return false;
    }
  }

  #onChannelData(peer, raw) {
    let msg;
    try { msg = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)); } catch { return; }

    if (msg && msg.t === '__rtc.ping') {
      this.#sendOnChannel(peer, { t: '__rtc.pong', ts: msg.ts });
      return;
    }
    if (msg && msg.t === '__rtc.pong') {
      peer.rtt = Math.max(0, Math.round(performance.now() - msg.ts));
      return;
    }
    this.emit('data', this.#pub(peer), msg);
  }

  #startRtt(peer) {
    clearInterval(peer.rttTimer);
    const tick = () => {
      if (!peer.opened) return;
      this.#sendOnChannel(peer, { t: '__rtc.ping', ts: performance.now() });
    };
    tick();
    peer.rttTimer = setInterval(tick, this.rttIntervalMs);
  }

  #setStatus(s) {
    if (this.status === s) return;
    this.status = s;
    this.emit('status', s);
  }

  /** 平均往返延迟（毫秒），没有连接时返回 null */
  latency() {
    const vals = [...this.#peers.values()].filter((p) => p.opened && p.rtt != null).map((p) => p.rtt);
    if (!vals.length) return null;
    return Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
  }
}

/** 信令地址解析：?signal= > <meta name="signal-url"> > 同源 /ws */
export function defaultSignalUrl() {
  const override = new URLSearchParams(location.search).get('signal');
  if (override) return override;
  const meta = document.querySelector('meta[name="signal-url"]')?.content;
  if (meta) return meta;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws`;
}
