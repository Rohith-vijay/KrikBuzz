import { EventEmitter } from 'node:events';

/**
 * The bus carries every match event (ball, commentary, chat, leaderboard...)
 * to every WebSocket hub instance.
 *  - LocalBus: single process, in-memory.
 *  - RedisBus: N instances; one Redis channel per match, plus a leader lock so
 *    exactly one instance runs the simulator.
 * Events are published only AFTER they are committed to the database, which
 * is what makes the reconnect replay gap-free (see hub.js).
 */
export class LocalBus extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(0);
    this.kind = 'local';
  }
  async start() {}
  async publish(matchId, msg) {
    this.emit('message', matchId, msg);
  }
  async acquireLeadership() { return true; }
  async releaseLeadership() {}
  async close() {}
}

export class RedisBus extends EventEmitter {
  constructor(url, instanceId, logger = console) {
    super();
    this.setMaxListeners(0);
    this.kind = 'redis';
    this.url = url;
    this.instanceId = instanceId;
    this.log = logger;
  }

  async start() {
    const { default: Redis } = await import('ioredis');
    this.pub = new Redis(this.url, { maxRetriesPerRequest: 2 });
    this.sub = new Redis(this.url, { maxRetriesPerRequest: 2 });
    await this.sub.psubscribe('krikbuzz:match:*');
    this.sub.on('pmessage', (_p, channel, raw) => {
      try {
        this.emit('message', channel.slice('krikbuzz:match:'.length), JSON.parse(raw));
      } catch (e) {
        this.log.error('bad bus message', e);
      }
    });
  }

  async publish(matchId, msg) {
    await this.pub.publish(`krikbuzz:match:${matchId}`, JSON.stringify(msg));
  }

  /** Leader lock with a TTL; the holder renews it, others retry. */
  async acquireLeadership(key = 'krikbuzz:simulator-leader', ttlMs = 10_000) {
    const ok = await this.pub.set(key, this.instanceId, 'PX', ttlMs, 'NX');
    if (ok) return true;
    const holder = await this.pub.get(key);
    if (holder === this.instanceId) {
      await this.pub.pexpire(key, ttlMs);
      return true;
    }
    return false;
  }

  /** On graceful shutdown hand the simulator over immediately instead of after the TTL. */
  async releaseLeadership(key = 'krikbuzz:simulator-leader') {
    const holder = await this.pub.get(key);
    if (holder === this.instanceId) await this.pub.del(key);
  }

  /** Sliding-window rate limit shared across instances. */
  async hit(key, limit, windowMs) {
    const now = Date.now();
    const k = `krikbuzz:rl:${key}`;
    const res = await this.pub
      .multi()
      .zremrangebyscore(k, 0, now - windowMs)
      .zcard(k)
      .zadd(k, now, `${now}-${Math.random()}`)
      .pexpire(k, windowMs)
      .exec();
    const count = res[1][1];
    return { allowed: count < limit, count: count + 1, retryAfterMs: count < limit ? 0 : windowMs };
  }

  async close() {
    await Promise.allSettled([this.pub?.quit(), this.sub?.quit()]);
  }
}
