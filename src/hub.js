import { WebSocketServer } from 'ws';

const MAX_BUFFERED = 2 * 1024 * 1024; // a fan this far behind is dropped and replays on reconnect
const REPLAY_PAGE = 500;
const INTERNAL = new Set(['control']);

/**
 * WebSocket hub: /ws?matchId=<id>&since=<seq>
 *
 * Gap-free reconnect, in order, without locks:
 *  1. the socket joins the match room in "syncing" mode: live events are
 *     buffered, not sent;
 *  2. balls with seq > since are read from the DB (balls are committed before
 *     they are published, so the DB is always at least as new as the bus) and
 *     sent page by page;
 *  3. the buffer is flushed, dropping balls already sent (seq <= lastSent);
 *  4. the socket goes live. Every ball reaches the client exactly once, in order.
 *
 * Each live event is JSON-serialised once and the same string is written to
 * every socket in the room.
 */
export class Hub {
  constructor({ server, store, bus, logger = console }) {
    this.store = store;
    this.bus = bus;
    this.log = logger;
    this.rooms = new Map(); // matchId -> Set<ws>
    this.stats = { connections: 0, peak: 0, sent: 0, dropped: 0 };
    this.wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 4096 });

    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url, 'http://x');
      if (url.pathname !== '/ws') { socket.destroy(); return; }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnect(ws, url));
    });

    bus.on('message', (matchId, msg) => this.broadcast(matchId, msg));

    this.heartbeat = setInterval(() => {
      for (const ws of this.wss.clients) {
        if (ws.isAlive === false) { ws.terminate(); continue; }
        ws.isAlive = false;
        ws.ping();
      }
    }, 25_000);
  }

  async onConnect(ws, url) {
    const matchId = url.searchParams.get('matchId') || 'demo';
    const sinceRaw = url.searchParams.get('since');
    if (!this.store.match(matchId)) {
      ws.send(JSON.stringify({ type: 'error', error: `unknown match ${matchId}` }));
      ws.close(4404, 'unknown match');
      return;
    }
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', (raw) => {
      // tiny client protocol: {"type":"ping"} -> pong (for app-level latency checks)
      try {
        const m = JSON.parse(raw);
        if (m.type === 'ping') ws.send(JSON.stringify({ type: 'pong', t: m.t, ts: Date.now() }));
      } catch { /* ignore */ }
    });

    ws.matchId = matchId;
    ws.syncing = true;
    ws.buffer = [];
    ws.lastSent = 0;
    this.join(matchId, ws);
    ws.on('close', () => this.leave(matchId, ws));
    ws.on('error', () => this.leave(matchId, ws));

    const lastSeq = this.store.maxSeq(matchId);
    const replay = sinceRaw !== null && sinceRaw !== '';
    let since = replay ? Math.max(0, Number.parseInt(sinceRaw, 10) || 0) : lastSeq;
    this.send(ws, JSON.stringify({ type: 'hello', matchId, lastSeq, since, replaying: replay && since < lastSeq, score: this.store.score(matchId), ts: Date.now() }));

    try {
      // 2. replay from the database, page by page
      while (replay && ws.readyState === ws.OPEN) {
        const page = this.store.ballsSince(matchId, since, REPLAY_PAGE);
        for (const b of page) this.send(ws, JSON.stringify({ type: 'ball', ...b, replay: true }));
        if (page.length) { since = page[page.length - 1].seq; ws.lastSent = since; }
        if (page.length < REPLAY_PAGE) break;
        await new Promise((r) => setImmediate(r)); // let live traffic flow between pages
      }
      if (!replay) ws.lastSent = lastSeq;
      // 3. flush what arrived meanwhile, skipping duplicates
      for (const { msg, str } of ws.buffer) this.deliver(ws, msg, str);
      ws.buffer = null;
      ws.syncing = false;
      this.send(ws, JSON.stringify({ type: 'replay_done', lastSeq: ws.lastSent, ts: Date.now() }));
    } catch (e) {
      this.log.error?.('replay failed', e);
      ws.close(1011, 'replay failed');
    }
  }

  join(matchId, ws) {
    if (!this.rooms.has(matchId)) this.rooms.set(matchId, new Set());
    this.rooms.get(matchId).add(ws);
    this.stats.connections++;
    this.stats.peak = Math.max(this.stats.peak, this.stats.connections);
  }

  leave(matchId, ws) {
    const room = this.rooms.get(matchId);
    if (room?.delete(ws)) this.stats.connections--;
  }

  broadcast(matchId, msg) {
    if (INTERNAL.has(msg.type)) return;
    const room = this.rooms.get(matchId);
    if (!room || !room.size) return;
    const str = JSON.stringify(msg);
    for (const ws of room) {
      if (ws.syncing) ws.buffer.push({ msg, str });
      else this.deliver(ws, msg, str);
    }
  }

  deliver(ws, msg, str) {
    if (msg.type === 'ball') {
      if (msg.seq <= ws.lastSent) return; // already delivered by the replay
      ws.lastSent = msg.seq;
    }
    this.send(ws, str);
  }

  send(ws, str) {
    if (ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > MAX_BUFFERED) {
      this.stats.dropped++;
      ws.terminate();
      return;
    }
    ws.send(str);
    this.stats.sent++;
  }

  close() {
    clearInterval(this.heartbeat);
    for (const ws of this.wss.clients) ws.terminate();
    this.wss.close();
  }
}
