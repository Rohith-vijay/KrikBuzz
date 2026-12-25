import { WebSocketServer } from 'ws';

const MAX_BUFFERED = 2 * 1024 * 1024; // a fan this far behind is dropped and replays on reconnect
const REPLAY_PAGE = 500;
const REPLAY_HIGH_WATER = 256 * 1024; // pause a replay until the client has drained below this
const REPLAY_STALL_MS = 30_000; // a client that drains nothing for this long is gone
const INTERNAL = new Set(['control']);
const RECENT_MAX = 1500; // last N balls per match kept in memory for cheap reconnect replay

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
 *
 * Reconnect storms: the last RECENT_MAX balls of each match are kept in memory
 * (a contiguous window, filled from the bus), so most replays never touch the
 * database. Older `since` values fall back to paged DB reads.
 */
export class Hub {
  constructor({ server, store, bus, logger = console, replayMax = 5000 }) {
    this.replayMax = replayMax;
    this.store = store;
    this.bus = bus;
    this.log = logger;
    this.rooms = new Map(); // matchId -> Set<ws>
    this.recent = new Map(); // matchId -> ball messages, contiguous by seq
    this.stats = { connections: 0, peak: 0, sent: 0, dropped: 0, replayMemory: 0, replayDb: 0 };
    this.wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 4096 });

    server.on('upgrade', (req, socket, head) => {
      // anyone can send any request line ("GET //"): a parse error here must not take the process down
      const url = URL.canParse(req.url, 'http://x') ? new URL(req.url, 'http://x') : null;
      if (url?.pathname !== '/ws') { socket.destroy(); return; }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.onConnect(ws, url).catch((e) => { this.log.error?.('ws connect failed', e); ws.terminate(); });
      });
    });

    bus.on('message', (matchId, msg) => this.broadcast(matchId, msg));

    this.heartbeat = setInterval(() => {
      for (const ws of this.wss.clients) {
        if (ws.isAlive === false) { ws.terminate(); continue; }
        ws.isAlive = false;
        ws.ping();
      }
    }, 25_000);

    // app-level heartbeat: lets clients tell "quiet match" (paused, innings break) from "dead socket"
    this.beat = setInterval(() => {
      const str = JSON.stringify({ type: 'heartbeat', ts: Date.now() });
      for (const room of this.rooms.values()) for (const ws of room) if (!ws.syncing) this.send(ws, str);
    }, 10_000);
  }

  async onConnect(ws, url) {
    ws.on('error', () => {}); // 'close' always follows and does the clean-up
    const matchId = url.searchParams.get('matchId') || 'demo';
    const sinceRaw = url.searchParams.get('since');
    const match = this.store.match(matchId);
    if (!match) {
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

    const lastSeq = this.store.maxSeq(matchId);
    const replay = sinceRaw !== null && sinceRaw !== '';
    let since = replay ? Math.max(0, Number.parseInt(sinceRaw, 10) || 0) : lastSeq;
    // The demo match never ends (~35,000 balls a day). A client more than replayMax balls behind
    // gets the most recent replayMax, contiguous, and is told so; GET /balls?since= pages all of it.
    const truncated = replay && lastSeq - since > this.replayMax;
    if (truncated) since = lastSeq - this.replayMax;
    ws.lastSent = Math.min(since, lastSeq); // the client already has everything up to here
    this.send(ws, JSON.stringify({
      type: 'hello', matchId, history: match.createdAt, lastSeq, since, replaying: replay && since < lastSeq, ...(truncated ? { truncated } : {}),
      score: this.store.score(matchId), ts: Date.now(),
    }));

    try {
      // 2a. replay from memory when the window covers `since`
      const ring = this.recent.get(matchId);
      if (replay && ring?.length && since >= ring[0].seq - 1) {
        const missed = ring.filter((b) => b.seq > since); // a copy: the ring moves on while we wait for a slow client
        for (let i = 0; i < missed.length; i++) {
          if (i && i % REPLAY_PAGE === 0) await this.drained(ws);
          this.send(ws, JSON.stringify({ ...missed[i], replay: true }));
          ws.lastSent = missed[i].seq;
        }
        this.stats.replayMemory++;
      } else if (replay) this.stats.replayDb++;
      // 2b. otherwise (or for anything newer committed but not yet published) page through the database
      if (replay) since = Math.max(since, ws.lastSent);
      while (replay && ws.readyState === ws.OPEN) {
        const page = this.store.ballsSince(matchId, since, REPLAY_PAGE);
        for (const b of page) this.send(ws, JSON.stringify({ type: 'ball', ...b, replay: true }));
        if (page.length) { since = page[page.length - 1].seq; ws.lastSent = since; }
        if (page.length < REPLAY_PAGE) break;
        await this.drained(ws); // let live traffic flow, and never outrun a slow phone
      }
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

  /** Backpressure for replays: resolve once the client has taken most of what we already sent. */
  async drained(ws) {
    await new Promise((r) => setImmediate(r));
    let left = ws.bufferedAmount;
    let progressAt = Date.now();
    while (ws.readyState === ws.OPEN && ws.bufferedAmount > REPLAY_HIGH_WATER) {
      await new Promise((r) => setTimeout(r, 20));
      if (ws.bufferedAmount < left) { left = ws.bufferedAmount; progressAt = Date.now(); }
      else if (Date.now() - progressAt > REPLAY_STALL_MS) ws.terminate();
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

  remember(matchId, msg) {
    let ring = this.recent.get(matchId);
    if (!ring) this.recent.set(matchId, (ring = []));
    if (msg.type === 'ball') {
      // keep the window contiguous; a gap (e.g. a Redis blip) restarts it
      if (ring.length && msg.seq !== ring[ring.length - 1].seq + 1) ring.length = 0;
      ring.push(msg);
      if (ring.length > RECENT_MAX) ring.splice(0, ring.length - RECENT_MAX);
    } else if (msg.type === 'commentary' && ring.length) {
      const b = ring[msg.seq - ring[0].seq];
      if (b && b.seq === msg.seq) ring[msg.seq - ring[0].seq] = { ...b, commentary: msg.text };
    }
  }

  broadcast(matchId, msg) {
    if (INTERNAL.has(msg.type)) return;
    if (msg.type === 'ball' || msg.type === 'commentary') this.remember(matchId, msg);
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
    clearInterval(this.beat);
    for (const ws of this.wss.clients) ws.terminate();
    this.wss.close();
  }
}
