// The office's HTTP surface. Token-gated like the rest of the gateway: no route answers without the
// token, and the token is never logged. Request lines are logged as method + path only, so a token in a
// query string and a prompt in a body cannot reach a log file.
import http from 'node:http';
import { timingSafeEqual, randomBytes } from 'node:crypto';
import { officePage } from './office.js';

const COOKIE = 'gw_token';
const MAX_BODY = 8 * 1024;

const safeEqual = (a, b) => {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
};

function tokenFrom(req) {
  const header = String(req.headers.authorization || '');
  if (header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim();
  const cookie = String(req.headers.cookie || '');
  for (const part of cookie.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === COOKIE) return decodeURIComponent(rest.join('='));
  }
  return null;
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(payload);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error('body is not JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/**
 * @param {{gateway: import('./gateway.js').Gateway, token: string, log?: (line: string) => void}} opts
 */
export function createOfficeServer({ gateway, token, log = () => {} }) {
  if (!token) throw new Error('createOfficeServer needs a token');

  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    // Path only: a query string may hold the token.
    log(`[office] ${req.method} ${url.pathname}`);

    if (url.pathname === '/health') return json(res, 200, { ok: true });

    // First visit: the page is opened with the token once, exchanged for an HttpOnly cookie, and the
    // token is dropped from the address bar. Nothing else accepts a token in the URL.
    if (req.method === 'GET' && url.pathname === '/office' && url.searchParams.get('token')) {
      if (!safeEqual(url.searchParams.get('token'), token)) return json(res, 401, { code: 'UNAUTHORIZED' });
      const open = url.searchParams.get('open');
      res.writeHead(302, {
        'set-cookie': `${COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`,
        // `open` carries a request id so a link can land on one approval; it is an id, never a token.
        location: open ? `/office#${encodeURIComponent(open)}` : '/office',
        'cache-control': 'no-store',
      });
      return res.end();
    }

    if (!safeEqual(tokenFrom(req) || '', token)) {
      return json(res, 401, { code: 'UNAUTHORIZED', message: 'Missing or wrong gateway token.' });
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/office')) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-frame-options': 'DENY',
      });
      return res.end(officePage());
    }

    if (req.method === 'GET' && url.pathname === '/state') {
      return json(res, 200, gateway.state());
    }

    if (req.method === 'POST') {
      // Same-origin only: a local tool should not be reachable from a page on another site.
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}`) {
        return json(res, 403, { code: 'BAD_ORIGIN' });
      }
      if (!String(req.headers['content-type'] || '').includes('application/json')) {
        return json(res, 415, { code: 'JSON_REQUIRED' });
      }
      let body;
      try {
        body = await readJson(req);
      } catch (err) {
        return json(res, err.status || 400, { code: 'BAD_BODY', message: err.message });
      }
      const id = typeof body.id === 'string' ? body.id : '';

      if (url.pathname === '/actions/approval/resume') {
        if (!id) return json(res, 400, { code: 'ID_REQUIRED' });
        const out = await gateway.resume(id);
        return json(res, out.kind === 'error' ? 400 : 200, out);
      }
      if (url.pathname === '/actions/approval/decline') {
        if (!id) return json(res, 400, { code: 'ID_REQUIRED' });
        const out = await gateway.decline(id);
        return json(res, out.kind === 'error' ? 400 : 200, out);
      }
      // Everything else is refused. There is deliberately no approve route: approval happens in Muse.
      return json(res, 404, { code: 'NO_SUCH_ACTION' });
    }

    return json(res, 404, { code: 'NOT_FOUND' });
  });
}

// --- entry point ---------------------------------------------------------------------------------
if (import.meta.url === `file://${process.argv[1]}`) {
  const token = process.env.GATEWAY_TOKEN || '';
  if (!token || token.length < 16) {
    console.error('GATEWAY_TOKEN is missing or shorter than 16 characters; refusing to start.');
    console.error('Generate one with: node -e "console.log(require(\'node:crypto\').randomBytes(24).toString(\'hex\'))"');
    process.exit(1);
  }
  const { Gateway } = await import('./gateway.js');
  const { createLiveMuse } = await import('./providers/muse/index.js');
  const muse = await createLiveMuse({ mcpDir: process.env.MUSE_MCP_DIR });
  const gateway = new Gateway({
    muse,
    stateDir: process.env.GATEWAY_STATE_DIR || new URL('./.gateway-state/', import.meta.url).pathname,
    log: (line) => console.error(line),
  });
  const port = Number(process.env.PORT || 4319);
  const server = createOfficeServer({ gateway, token, log: (line) => console.error(line) });
  server.listen(port, '127.0.0.1', () => {
    console.error(`[office] listening on http://127.0.0.1:${port}/office (open it with ?token=<GATEWAY_TOKEN>)`);
  });
}

export { randomBytes };
