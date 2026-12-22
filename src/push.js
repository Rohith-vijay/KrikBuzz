import fs from 'node:fs';
import path from 'node:path';
import * as webpush from 'web-push';

// The push services browsers actually use. Subscribing is open to guests, so without this list
// anyone could register an arbitrary URL and have this server call it on every wicket.
const PUSH_HOSTS = /(^|\.)(googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com|push\.apple\.com)$/;
const isPushEndpoint = (u) => typeof u === 'string' && URL.canParse(u) && new URL(u).protocol === 'https:' && PUSH_HOSTS.test(new URL(u).hostname);

/**
 * Web Push for wickets (bonus). VAPID keys come from env, or are generated
 * once and kept in the data directory. Sending is fire-and-forget from the
 * simulator's after-ball work; dead subscriptions (404/410) are pruned.
 */
export class Push {
  constructor({ cfg, store, logger = console }) {
    this.store = store;
    this.log = logger;
    let { publicKey, privateKey } = cfg.vapid;
    if (!publicKey || !privateKey) {
      const f = path.join(cfg.dataDir, 'vapid.json');
      if (fs.existsSync(f)) ({ publicKey, privateKey } = JSON.parse(fs.readFileSync(f, 'utf8')));
      else {
        ({ publicKey, privateKey } = webpush.generateVAPIDKeys());
        fs.writeFileSync(f, JSON.stringify({ publicKey, privateKey }), { mode: 0o600 });
      }
    }
    this.publicKey = publicKey;
    webpush.setVapidDetails(cfg.vapid.subject, publicKey, privateKey);
    this.sent = 0;
  }

  subscribe(matchId, sub) {
    if (!isPushEndpoint(sub?.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) {
      throw Object.assign(new Error('invalid push subscription'), { status: 400 });
    }
    this.store.savePush(matchId, { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } });
  }

  unsubscribe(endpoint) { this.store.deletePush(endpoint); }

  async notifyWicket(matchId, ball, line) {
    const subs = this.store.pushSubs(matchId);
    if (!subs.length) return;
    const s = ball.score;
    const payload = JSON.stringify({
      title: `WICKET! ${ball.playerOut} is out`,
      body: `${line}${s ? ` ${s.battingTeam} ${s.runs}/${s.wickets} (${s.overs})` : ''}`,
      tag: `wicket-${matchId}`,
      url: `/?match=${encodeURIComponent(matchId)}`,
    });
    await Promise.allSettled(subs.map(async (sub) => {
      try {
        await webpush.sendNotification(sub, payload, { TTL: 60, urgency: 'high' });
        this.sent++;
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) this.unsubscribe(sub.endpoint);
        else this.log.warn?.(`push failed: ${e.statusCode || ''} ${String(e.body || e.message).slice(0, 200)}`);
      }
    }));
  }
}
