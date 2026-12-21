import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Content-hashed asset URLs with no build step.
 *
 * index.html, app.js and styles.css are read once, fingerprinted, and served from
 * memory: index.html points at `/app.js?v=<hash>`, and app.js imports
 * `/shared/scoreboard.js?v=<hash>`. A versioned URL never changes content, so it is
 * cached for a year (`immutable`); index.html itself is `no-cache`, so a deploy is
 * picked up on the next load. Files are re-read when their mtime changes, so
 * editing the client in dev needs no restart.
 */
export function createAssets({ publicDir, sharedScoreboard }) {
  const hash = (buf) => crypto.createHash('sha256').update(buf).digest('base64url').slice(0, 10);
  const files = {
    scoreboard: sharedScoreboard,
    app: path.join(publicDir, 'app.js'),
    css: path.join(publicDir, 'styles.css'),
    html: path.join(publicDir, 'index.html'),
  };
  let built = null;
  let stamp = '';

  function build() {
    const sb = fs.readFileSync(files.scoreboard);
    const sbV = hash(sb);
    const app = Buffer.from(fs.readFileSync(files.app, 'utf8').replaceAll("'/shared/scoreboard.js'", `'/shared/scoreboard.js?v=${sbV}'`));
    const appV = hash(app);
    const css = fs.readFileSync(files.css);
    const cssV = hash(css);
    const html = fs.readFileSync(files.html, 'utf8')
      .replace('href="/styles.css"', `href="/styles.css?v=${cssV}"`)
      .replace('src="/app.js"', `src="/app.js?v=${appV}"`)
      .replace('<!--modulepreload-->', `<link rel="modulepreload" href="/shared/scoreboard.js?v=${sbV}">`);
    // inline scripts (the no-flash theme snippet) are allowed by CSP via their exact hash
    const scriptHashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
      .map((m) => `'sha256-${crypto.createHash('sha256').update(m[1]).digest('base64')}'`);
    return {
      version: hash(`${sbV}${appV}${cssV}`),
      scriptHashes,
      html: { body: Buffer.from(html), etag: `"${hash(html)}"` },
      '/app.js': { body: app, v: appV, type: 'text/javascript; charset=utf-8' },
      '/styles.css': { body: css, v: cssV, type: 'text/css; charset=utf-8' },
      '/shared/scoreboard.js': { body: sb, v: sbV, type: 'text/javascript; charset=utf-8' },
    };
  }

  function current() {
    const s = Object.values(files).map((f) => fs.statSync(f).mtimeMs).join(':');
    if (s !== stamp) { built = build(); stamp = s; }
    return built;
  }

  const IMMUTABLE = 'public, max-age=31536000, immutable';

  /** Express middleware for the fingerprinted files and the HTML shell. */
  function serve(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const a = current();
    const asset = a[req.path];
    if (!asset) return next();
    const versioned = req.query.v === asset.v;
    res.set({
      'Content-Type': asset.type,
      // a stale ?v= (old page after a deploy) gets the new file but is not cached for long
      'Cache-Control': versioned ? IMMUTABLE : 'no-cache',
      ETag: `"${asset.v}"`,
    });
    if (req.fresh) return res.status(304).end();
    res.send(asset.body);
  }

  function sendIndex(req, res) {
    const { html } = current();
    res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ETag: html.etag });
    if (req.fresh) return res.status(304).end();
    res.send(html.body);
  }

  return { serve, sendIndex, current, IMMUTABLE };
}
