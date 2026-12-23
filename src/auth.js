import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

/**
 * Bearer-token auth. Passwords: bcrypt (cost 10). Tokens: HS256 JWT carrying
 * only the user id; the role is re-read from the database on every request,
 * so demoting an admin takes effect immediately and a forged role claim in a
 * token is meaningless.
 */
export function makeAuth({ store, cfg }) {
  const sign = (user) => jwt.sign({ sub: String(user.id) }, cfg.jwtSecret, { expiresIn: cfg.jwtTtl, algorithm: 'HS256' });

  const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role });

  function resolve(req) {
    const h = req.headers.authorization || '';
    const m = /^Bearer\s+(.+)$/i.exec(h);
    if (!m) return null;
    try {
      const payload = jwt.verify(m[1], cfg.jwtSecret, { algorithms: ['HS256'] });
      return store.userById(Number(payload.sub)) || null;
    } catch {
      return null;
    }
  }

  const optional = (req, _res, next) => { req.user = resolve(req); next(); };

  const required = (req, res, next) => {
    req.user = resolve(req);
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    next();
  };

  const role = (r) => (req, res, next) =>
    required(req, res, () => (req.user.role === r ? next() : res.status(403).json({ error: `Requires ${r} role` })));

  async function seedAdmin() {
    const email = cfg.adminEmail;
    const existing = store.userByEmail(email);
    if (existing && cfg.adminPasswordManaged && !(await bcrypt.compare(cfg.adminPassword, existing.password_hash))) {
      // the operator changed ADMIN_PASSWORD on a database that already has the account
      store.q.setPassword.run(await bcrypt.hash(cfg.adminPassword, 10), existing.id);
    }
    if (!existing) {
      const passwordHash = await bcrypt.hash(cfg.adminPassword, 10);
      try { store.createUser({ email, passwordHash, name: 'Match Admin', role: 'admin' }); } catch (e) {
        if (!store.userByEmail(email)) throw e; // otherwise another instance starting now was first
      }
    } else if (existing.role !== 'admin') {
      store.q.setRole.run('admin', existing.id);
    }
  }

  /** The reviewers' fan login. Never touches an account that already exists. */
  async function seedDemoFan() {
    const email = cfg.demoFanEmail;
    if (!cfg.demoFanPassword || email === cfg.adminEmail || store.userByEmail(email)) return;
    const passwordHash = await bcrypt.hash(cfg.demoFanPassword, 10);
    try { store.createUser({ email, passwordHash, name: 'Demo Fan', role: 'fan' }); } catch (e) {
      if (!store.userByEmail(email)) throw e; // otherwise another instance starting now was first
    }
  }

  const dummyHash = bcrypt.hashSync('not-a-real-password', 10);
  return { sign, publicUser, optional, required, role, seedAdmin, seedDemoFan, dummyHash, hash: (p) => bcrypt.hash(p, 10), compare: bcrypt.compare };
}

/**
 * In-memory sliding-window limiter (per instance). Refused hits are not counted, so
 * waiting for Retry-After always works, even for a fan who kept tapping Send.
 */
export class MemoryLimiter {
  constructor() { this.hits = new Map(); }
  async hit(key, limit, windowMs) {
    const now = Date.now();
    const arr = (this.hits.get(key) || []).filter((t) => t > now - windowMs);
    const allowed = arr.length < limit;
    if (allowed) arr.push(now);
    this.hits.set(key, arr);
    if (this.hits.size > 50_000) this.sweep(windowMs);
    return { allowed, count: arr.length, retryAfterMs: allowed ? 0 : arr[0] + windowMs - now };
  }
  sweep(windowMs) {
    const cutoff = Date.now() - windowMs;
    for (const [k, v] of this.hits) if (!v.length || v[v.length - 1] < cutoff) this.hits.delete(k);
  }
}
