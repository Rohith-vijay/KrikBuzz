import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const int = (v, d) => (v === undefined || v === '' ? d : Number.parseInt(v, 10));

/**
 * All configuration comes from environment variables so the same build runs
 * locally, in tests (fast simulator, temp DB) and behind a load balancer.
 */
export function loadConfig(overrides = {}) {
  const env = { ...process.env, ...overrides };
  const dataDir = path.resolve(env.DATA_DIR || './data');
  fs.mkdirSync(dataDir, { recursive: true });

  // A JWT secret must survive restarts, otherwise every token dies on deploy.
  let jwtSecret = env.JWT_SECRET;
  if (!jwtSecret) {
    const f = path.join(dataDir, '.jwt-secret');
    if (fs.existsSync(f)) jwtSecret = fs.readFileSync(f, 'utf8').trim();
    else {
      jwtSecret = crypto.randomBytes(48).toString('hex');
      fs.writeFileSync(f, jwtSecret, { mode: 0o600 });
    }
  }

  // The default admin password is printed in the README, so production never uses it:
  // without ADMIN_PASSWORD a random one is generated once and kept next to the database.
  let adminPassword = env.ADMIN_PASSWORD;
  const production = env.NODE_ENV === 'production';
  if (!adminPassword && production) {
    const f = path.join(dataDir, '.admin-password');
    if (fs.existsSync(f)) adminPassword = fs.readFileSync(f, 'utf8').trim();
    else {
      adminPassword = crypto.randomBytes(18).toString('base64url');
      fs.writeFileSync(f, adminPassword, { mode: 0o600 });
      console.warn(`ADMIN_PASSWORD is not set: generated one, saved in ${f}`);
    }
  }

  return {
    port: int(env.PORT, 3000),
    dataDir,
    dbPath: env.DB_PATH || path.join(dataDir, 'krikbuzz.db'),
    jwtSecret,
    jwtTtl: env.JWT_TTL || '7d',
    adminEmail: (env.ADMIN_EMAIL || 'admin@krikbuzz.dev').toLowerCase(),
    adminPassword: adminPassword || 'admin12345',
    adminPasswordManaged: !!adminPassword, // set by the operator: keep the stored hash in step with it
    ballIntervalMs: int(env.BALL_INTERVAL_MS, 2500),
    matchOvers: int(env.MATCH_OVERS, 10),
    autoStartDemo: env.AUTO_START_DEMO !== 'false',
    replayMax: int(env.REPLAY_MAX_BALLS, 5000),
    redisUrl: env.REDIS_URL || '',
    instanceId: env.INSTANCE_ID || `${process.pid}-${crypto.randomBytes(3).toString('hex')}`,
    authLimitPerMin: int(env.AUTH_LIMIT_PER_MIN, 100),
    chatLimit: int(env.CHAT_LIMIT, 5),
    chatWindowMs: int(env.CHAT_WINDOW_MS, 10_000),
    llm: {
      provider: (env.LLM_PROVIDER || '').toLowerCase(),
      groqKey: env.GROQ_API_KEY || '',
      geminiKey: env.GEMINI_API_KEY || '',
      openrouterKey: env.OPENROUTER_API_KEY || '',
      model: env.LLM_MODEL || '',
      timeoutMs: int(env.LLM_TIMEOUT_MS, 4000),
      commentaryGapMs: int(env.LLM_COMMENTARY_GAP_MS, 5000),
      disabled: env.LLM_DISABLED === 'true',
    },
    vapid: {
      publicKey: env.VAPID_PUBLIC_KEY || '',
      privateKey: env.VAPID_PRIVATE_KEY || '',
      subject: env.VAPID_SUBJECT || 'mailto:admin@krikbuzz.dev',
    },
    logLevel: env.LOG_LEVEL || 'info',
  };
}
