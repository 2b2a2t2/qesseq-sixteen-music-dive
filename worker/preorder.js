/* ==========================================================
   QESSEQ 16 — pre-order endpoint
   ----------------------------------------------------------
   POST /api/preorder   { name, email, country, qty, message }
   GET  /api/health     proves the D1 binding is attached
   everything else      served from the static assets binding

   Sign-ups live in the D1 database bound as DB, table `preorders`.
   The table is created on first use, so a fresh environment needs
   no separate migration step.

   Each accepted sign-up also sends two mails through Resend, one to the
   owner and one to the buyer (see the notifyOwner comment for the three
   optional variables). With no RESEND_API_KEY set, sign-ups are stored
   exactly as before.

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

const NOTIFY_ENDPOINT = 'https://api.resend.com/emails';
const DEFAULT_NOTIFY_TO = 'contact@wipidim.com';
const DEFAULT_NOTIFY_FROM = 'QESSEQ 16 <onboarding@resend.dev>';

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

/* ---- sign-up mail ------------------------------------------------
   Two plain-text mails per accepted sign-up — the owner's notification
   and the buyer's receipt — through Resend's HTTP API (plain fetch, no
   SDK, no Node built-ins). Deployment variables:

     RESEND_API_KEY   required; without it no mail is sent and sign-ups
                      are still stored.
     NOTIFY_EMAIL     the owner's address (contact@wipidim.com default);
                      the buyer's receipt sends replies here.
     NOTIFY_FROM      sender. onboarding@resend.dev only delivers to the
                      address on the Resend account, so verify wipidim.com
                      in Resend and set something@wipidim.com before the
                      buyer receipt can reach anyone but you.
   ------------------------------------------------------------------ */
async function sendMail(env, { label, from, to, subject, body, replyTo }) {
  const response = await fetch(NOTIFY_ENDPOINT, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.RESEND_API_KEY}`,
      'content-type': 'application/json',
      // Resend answers 403 to requests with no User-Agent, and Workers
      // does not add one for outbound fetches.
      'user-agent': 'qesseq16-preorder/1.0'
    },
    body: JSON.stringify({ from, to: [to], subject, text: body, reply_to: replyTo })
  });

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    console.error(`preorder ${label} failed: ${response.status} ${detail}`);
  }
}

async function sendSignupMails(env, { row, repeat, referer, at }) {
  if (!env.RESEND_API_KEY) return;

  const owner = env.NOTIFY_EMAIL || DEFAULT_NOTIFY_TO;
  const from = env.NOTIFY_FROM || DEFAULT_NOTIFY_FROM;

  const ownerBody = [
    `${row.name} <${row.email}> ${repeat
      ? 'updated their pre-order sign-up.'
      : 'joined the QESSEQ 16 pre-order list.'}`,
    '',
    `Qty:      ${row.qty}`,
    `Country:  ${row.country || '—'}`,
    `Message:  ${row.message || '—'}`,
    `When:     ${at}`,
    `Source:   ${referer || '—'}`,
    `Type:     ${repeat ? 'repeat sign-up (existing entry updated)' : 'new sign-up'}`,
    '',
    'Reply to this mail to write to them directly.'
  ].join('\n');

  /* Greet people by the first word they typed only, so a stray test entry
     ("Bat AVECUNBCOMMEBAT") is never echoed back in full. The signature is
     the fixed first name below, not whatever is in the form. */
  const firstName = (row.name.split(/\s+/)[0] || '').slice(0, 40) || 'there';

  const buyerBody = `${repeat
    ? `Hi ${firstName},\n\nYou’ve updated your QESSEQ 16 pre-order request — thanks for the update.`
    : `Hi ${firstName},\n\nThanks for reaching out — really appreciated, and thanks for being early.`}

I’m the one building QESSEQ16: a drummer with no real music-theory background,
tired of fighting to make loops that actually hold together. It’s the tool I
wanted for myself — four years of prototypes, failing buttons replaced by
capacitive ones that don’t care how hard you hit them, jumping encoders
replaced by magnetic ones, and the small screen replaced by a comfortable
3.5" touch display.

It’s still at prototype/demo stage, and the PCB is being finished. It will
support both ESP32-S3 and Teensy, and it will be sold as DIY kits or fully
assembled units. So what you’ve just done is register serious interest — not
place an order. Nothing has been charged, and no payment details were taken.

Two quick questions would really help me decide how many to build:

  - If QESSEQ16 launched in the €400 range — with DIY kit and fully assembled
    options priced separately — how likely would you be to buy one?
  - What’s the one feature you’d need most?

Here’s what we have from you${repeat ? ' (updated)' : ''}:

  Qty:      ${row.qty}
  Country:  ${row.country || '—'}
  Message:  ${row.message || '—'}

I’ll write to you first when pre-orders open, with price, timeline and refund
terms before you commit. If anything above is wrong, just reply to this email.

Bat — WipidiM · High Music Dive
${owner}`;

  /* Both go out together and each failure is logged on its own, so a
     rejected buyer receipt cannot hide the owner's notification. */
  await Promise.all([
    sendMail(env, {
      label: 'owner mail',
      from,
      to: owner,
      subject: repeat
        ? `QESSEQ 16 — ${row.name} updated their pre-order`
        : `QESSEQ 16 — ${row.name} joined the pre-order list`,
      body: ownerBody,
      replyTo: row.email
    }),
    sendMail(env, {
      label: 'buyer mail',
      from,
      to: row.email,
      subject: repeat
        ? 'QESSEQ 16 — your pre-order request was updated'
        : 'QESSEQ 16 — you are on the pre-order list',
      body: buyerBody,
      replyTo: owner
    })
  ]);
}

async function handlePreorder(request, env, ctx) {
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

  const existing = await env.DB
    .prepare('SELECT 1 AS seen FROM preorders WHERE email = ?1')
    .bind(row.email)
    .first();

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

  /* The row is the record of truth; the mail is a convenience on top,
     so it runs after the response and can never fail the sign-up. */
  ctx.waitUntil(
    sendSignupMails(env, { row, repeat: Boolean(existing), referer, at: now })
      .catch(err => console.error('preorder notify threw:', err && err.message ? err.message : err))
  );

  return json({ ok: true }, 201, corsHeaders(request));
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/api/preorder') {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders(request) });
      }
      if (request.method === 'POST') {
        return handlePreorder(request, env, ctx);
      }
      return json({ ok: false, error: 'Use POST.' }, 405, {
        ...corsHeaders(request),
        allow: 'POST, OPTIONS'
      });
    }

    if (url.pathname === '/api/health') {
      try {
        await env.DB.prepare('SELECT 1').first();
        return json({
          ok: true,
          db: true,
          notify: Boolean(env.RESEND_API_KEY),
          // The sender both mails use and where the owner's copy goes, so an
          // unverified sender domain is visible without reading Worker logs.
          notifyFrom: env.NOTIFY_FROM || DEFAULT_NOTIFY_FROM,
          notifyTo: env.NOTIFY_EMAIL || DEFAULT_NOTIFY_TO
        }, 200);
      } catch {
        return json({ ok: false, db: false }, 503);
      }
    }

    return env.ASSETS.fetch(request);
  }
};
