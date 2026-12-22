// A tiny in-process Redis: just the commands RedisBus uses, over the real wire protocol (RESP),
// so the scale-out tests exercise the real ioredis client without needing a Redis install.
import net from 'node:net';

const simple = (s) => `+${s}\r\n`;
const int = (n) => `:${n}\r\n`;
const bulk = (s) => (s == null ? '$-1\r\n' : `$${Buffer.byteLength(String(s))}\r\n${s}\r\n`);
const array = (parts) => `*${parts.length}\r\n${parts.join('')}`;

/** Returns [args, bytesUsed] for one complete command, or null if more data is needed. */
function parse(buf) {
  let at = 0;
  const line = () => {
    const end = buf.indexOf('\r\n', at);
    if (end < 0) return null;
    const s = buf.toString('utf8', at, end);
    at = end + 2;
    return s;
  };
  const head = line();
  if (head == null) return null;
  const args = [];
  for (let i = 0; i < Number(head.slice(1)); i++) {
    const h = line();
    if (h == null) return null;
    const len = Number(h.slice(1));
    if (buf.length < at + len + 2) return null;
    args.push(buf.toString('utf8', at, at + len));
    at += len + 2;
  }
  return [args, at];
}

export async function startFakeRedis() {
  const strings = new Map(); // key -> { value, expiresAt }
  const zsets = new Map(); // key -> Map(member -> score)
  const sockets = new Set();
  const live = (k) => {
    const e = strings.get(k);
    if (e && e.expiresAt <= Date.now()) { strings.delete(k); return null; }
    return e || null;
  };
  const z = (k) => zsets.get(k) || zsets.set(k, new Map()).get(k);

  function run(socket, [name, ...a]) {
    switch (name.toLowerCase()) {
      case 'info': return bulk('redis_version:7.2.0\r\nloading:0\r\n');
      case 'ping': return simple('PONG');
      case 'client': case 'select': return simple('OK');
      case 'quit': setImmediate(() => socket.end()); return simple('OK');
      case 'get': return bulk(live(a[0])?.value);
      case 'set': { // SET key value PX ttl NX
        if (a.some((x) => x.toUpperCase() === 'NX') && live(a[0])) return bulk(null);
        const px = a.findIndex((x) => x.toUpperCase() === 'PX');
        strings.set(a[0], { value: a[1], expiresAt: px > 0 ? Date.now() + Number(a[px + 1]) : Infinity });
        return simple('OK');
      }
      case 'del': return int(strings.delete(a[0]) ? 1 : 0);
      case 'pexpire': { const e = live(a[0]); if (e) e.expiresAt = Date.now() + Number(a[1]); return int(e ? 1 : 0); }
      case 'zremrangebyscore': {
        let n = 0;
        for (const [m, s] of z(a[0])) if (s >= Number(a[1]) && s <= Number(a[2])) { z(a[0]).delete(m); n++; }
        return int(n);
      }
      case 'zadd': z(a[0]).set(a[2], Number(a[1])); return int(1);
      case 'zrem': return int(z(a[0]).delete(a[1]) ? 1 : 0);
      case 'zcard': return int(z(a[0]).size);
      case 'zrange': {
        const first = [...z(a[0])].sort((x, y) => x[1] - y[1])[0];
        return array(first ? [bulk(first[0]), bulk(first[1])] : []);
      }
      case 'psubscribe': socket.pattern = a[0]; return array([bulk('psubscribe'), bulk(a[0]), int(1)]);
      case 'publish': {
        let n = 0;
        for (const s of sockets) {
          if (!s.pattern || !a[0].startsWith(s.pattern.replace('*', ''))) continue;
          s.write(array([bulk('pmessage'), bulk(s.pattern), bulk(a[0]), bulk(a[1])]));
          n++;
        }
        return int(n);
      }
      default: return `-ERR unknown command '${name}'\r\n`;
    }
  }

  const server = net.createServer((socket) => {
    sockets.add(socket);
    let buf = Buffer.alloc(0);
    let queued = null; // commands between MULTI and EXEC
    socket.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (let p = parse(buf); p; p = parse(buf)) {
        const [args, used] = p;
        buf = buf.subarray(used);
        const name = args[0].toLowerCase();
        if (name === 'multi') { queued = []; socket.write(simple('OK')); }
        else if (name === 'exec') { const q = queued; queued = null; socket.write(array(q.map((c) => run(socket, c)))); }
        else if (queued) { queued.push(args); socket.write(simple('QUEUED')); }
        else socket.write(run(socket, args));
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `redis://127.0.0.1:${server.address().port}`,
    leader: () => live('krikbuzz:simulator-leader')?.value,
    close: () => { for (const s of sockets) s.destroy(); return new Promise((r) => server.close(r)); },
  };
}
