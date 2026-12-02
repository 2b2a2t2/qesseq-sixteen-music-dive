/* ==========================================================
   QESSEQ 16 — pre-order endpoint
   ----------------------------------------------------------
   POST /api/preorder   { name, email, country, qty, message }
   GET  /api/health     proves the D1 binding is attached
   everything else      served from the static assets binding

   Sign-ups live in the D1 database bound as DB, table `preorders`.
   The table is created on first use, so a fresh environment needs
   no separate migration step.

   Deploy: `dist/deploy.json` (see README) with this module as the
   entrypoint and `dist/public` as the assets directory.
   ========================================================== */

const ALLOWED_ORIGINS = new Set([
  'https://wipidim.com',
  'https://www.wipidim.com',
  'https://site-4eabf2e31b5741a488e7310730ddc61e.freebuff.page',
  'https://site-a0bde5d115ae45beb4d27d8c4901e5a3.freebuff.page',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:8080',
  'http://127.0.0.1:8080',
  'http://127.0.0.1:8787'
]);

const MAX_BODY_BYTES = 8 * 1024;
const MAX_PER_IP = 5;                 // sign-ups accepted per address…
const WINDOW_MS = 10 * 60 * 1000;     // …in this many milliseconds
const MIN_FILL_MS = 1500;             // faster than this is a bot
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const json = (body, status, extra = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...extra
    }
  });

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const headers = { vary: 'Origin' };
  if (ALLOWED_ORIGINS.has(origin)) {
    headers['access-control-allow-origin'] = origin;
    headers['access-control-allow-methods'] = 'POST, OPTIONS';
    headers['access-control-allow-headers'] = 'content-type';
    headers['access-control-max-age'] = '86400';
  }
  return headers;
}

/* One CREATE/INDEX pass per isolate; reset on failure so the next
   request can try again instead of failing forever. */
let schemaReady = null;
function ensureSchema(db) {
  if (!schemaReady) {
    schemaReady = db.batch([
      db.prepare(`CREATE TABLE IF NOT EXISTS preorders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        country TEXT NOT NULL DEFAULT '',
        qty INTEGER NOT NULL DEFAULT 1,
        message TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        ip_hash TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT ''
      )`),
      db.prepare('CREATE INDEX IF NOT EXISTS preorders_created ON preorders (created_at)'),
      db.prepare('CREATE INDEX IF NOT EXISTS preorders_ip ON preorders (ip_hash, created_at)')
    ]).catch(err => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

async function hashIp(env, request) {
  const ip = request.headers.get('CF-Connecting-IP') ||
    (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim();
  if (!ip) return '';
  const salt = env.IP_SALT || 'qesseq-preorder-v1';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${salt}|${ip}`));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function readFields(data) {
  const errors = {};
  const name = text(data.name, 80);
  const email = text(data.email, 160).toLowerCase();
  const country = text(data.country, 80);
  const message = text(data.message, 1200);
  const qty = Math.min(99, Math.max(1, parseInt(data.qty, 10) || 1));

  if (name.length < 2) errors.name = 'Please tell us your name.';
  if (!EMAIL_RE.test(email)) errors.email = 'That email address does not look right.';

  return { errors, row: { name, email, country, qty, message } };
}

async function handlePreorder(request, env) {
  const origin = request.headers.get('Origin');
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return json({ ok: false, error: 'Origin not allowed.' }, 403, corsHeaders(request));
  }

  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > MAX_BODY_BYTES) {
    return json({ ok: false, error: 'That submission is too large.' }, 413, corsHeaders(request));
  }

  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) {
    return json({ ok: false, error: 'That submission is too large.' }, 413, corsHeaders(request));
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return json({ ok: false, error: 'Malformed request.' }, 400, corsHeaders(request));
  }
  if (!data || typeof data !== 'object') {
    return json({ ok: false, error: 'Malformed request.' }, 400, corsHeaders(request));
  }

  /* --- spam guard 1: honeypot + how fast the form was filled --- */
  if (text(data.company, 100) || (Number.isFinite(data.elapsed) && data.elapsed < MIN_FILL_MS)) {
    // Answer exactly like a success so a bot learns nothing.
    return json({ ok: true }, 201, corsHeaders(request));
  }

  const { errors, row } = readFields(data);
  if (Object.keys(errors).length) {
    return json({ ok: false, errors }, 400, corsHeaders(request));
  }

  /* --- spam guard 2: per-address rate limit --- */
  await ensureSchema(env.DB);
  const ipHash = await hashIp(env, request);
  if (ipHash) {
    const since = new Date(Date.now() - WINDOW_MS).toISOString();
    const hit = await env.DB
      .prepare('SELECT COUNT(*) AS n FROM preorders WHERE ip_hash = ?1 AND created_at > ?2')
      .bind(ipHash, since)
      .first();
    if ((hit && hit.n) >= MAX_PER_IP) {
      return json(
        { ok: false, error: 'Too many sign-ups from this connection. Try again in a few minutes.' },
        429,
        { ...corsHeaders(request), 'retry-after': String(Math.ceil(WINDOW_MS / 1000)) }
      );
    }
  }

  const now = new Date().toISOString();
  const referer = text(request.headers.get('Referer') || '', 200);
  const result = await env.DB
    .prepare(`INSERT INTO preorders
      (name, email, country, qty, message, created_at, updated_at, ip_hash, source)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?8)
      ON CONFLICT(email) DO UPDATE SET
        name = excluded.name,
        country = excluded.country,
        qty = excluded.qty,
        message = excluded.message,
        updated_at = excluded.updated_at,
        ip_hash = excluded.ip_hash`)
    .bind(row.name, row.email, row.country, row.qty, row.message, now, ipHash, referer)
    .run();

  if (!result.success) {
    return json({ ok: false, error: 'Could not save that just now.' }, 500, corsHeaders(request));
  }
  return json({ ok: true }, 201, corsHeaders(request));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/preorder') {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders(request) });
      }
      if (request.method === 'POST') {
        return handlePreorder(request, env);
      }
      return json({ ok: false, error: 'Use POST.' }, 405, {
        ...corsHeaders(request),
        allow: 'POST, OPTIONS'
      });
    }

    if (url.pathname === '/api/health') {
      try {
        await env.DB.prepare('SELECT 1').first();
        return json({ ok: true, db: true }, 200);
      } catch {
        return json({ ok: false, db: false }, 503);
      }
    }

    return env.ASSETS.fetch(request);
  }
};
