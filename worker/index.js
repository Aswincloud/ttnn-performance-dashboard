// Worker entry. Serves the static dashboard for everything except /api/*,
// which it handles itself. Also runs the daily alert cron via `scheduled`.

import { validateSubscription, validateThresholds } from './validate.js';
import {
  upsertSubscriber,
  confirmByToken,
  hasConfirmToken,
  deleteByUnsubToken,
  hasUnsubToken,
  countConfirmed,
  listAllSubscribers,
  deleteByEmail,
  updateThresholdsByEmail,
  getMeta,
  setMeta,
  deleteMeta,
  emailHash,
  pruneMetaBefore,
} from './db.js';
import { sendEmail, confirmationEmail, adminNotificationEmail } from './email.js';
import { runAlerts } from './alerts.js';
import { isAtHome, verifyPassword } from './adminAccess.js';

// Fire-and-forget admin heads-up for a confirm / unsubscribe. Best-effort: a
// failure here must never break the user-facing confirm/unsubscribe response,
// so we swallow errors (logged) rather than propagate them.
async function notifyAdmin(env, event, subscriber) {
  const to = env.ADMIN_EMAIL;
  if (!to) return; // not configured — skip silently
  try {
    const totalConfirmed = await countConfirmed(env.DB);
    const { subject, html } = adminNotificationEmail({
      siteUrl: env.SITE_URL,
      event,
      subscriber,
      totalConfirmed,
    });
    const res = await sendEmail(env, { to, subject, html });
    if (!res.ok) console.error(`admin notify (${event}) failed: ${res.status} ${res.body}`);
  } catch (err) {
    console.error(`admin notify (${event}) error:`, err && err.stack ? err.stack : err);
  }
}

// API responses are per-request and may carry subscriber data: never cache
// them, never let a browser sniff them into another type.
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });

const escapeHtml = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

// Confirm / unsubscribe tokens are 32 lowercase hex chars (see newToken in
// db.js). Anything else can't match a row, so reject it without a DB query.
const isToken = (t) => typeof t === 'string' && t.length === 32 && !/[^0-9a-f]/.test(t);

// Largest JSON body any endpoint legitimately needs (an email, two numbers and
// a password) is a few hundred bytes.
const MAX_BODY_BYTES = 4096;

// CSRF guard for state-changing requests. Browsers always send `Origin` on
// cross-origin POSTs, so when it is present it must be this deployment's own
// origin (the request's origin — which also covers preview URLs and local dev —
// or the configured SITE_URL). Non-browser clients (curl, scripts) send no
// Origin and are unaffected. Returns a Response to send, or null to proceed.
function rejectCrossOrigin(request, env) {
  if (request.headers.get('Sec-Fetch-Site') === 'cross-site') {
    return json({ error: 'Cross-origin requests are not allowed' }, 403);
  }
  const origin = request.headers.get('Origin');
  if (!origin) return null;
  const allowed = new Set([new URL(request.url).origin]);
  try {
    if (env.SITE_URL) allowed.add(new URL(env.SITE_URL).origin);
  } catch {
    // Malformed SITE_URL: fall back to the request origin only.
  }
  return allowed.has(origin) ? null : json({ error: 'Cross-origin requests are not allowed' }, 403);
}

// The request body as text, or null once it exceeds `limit` bytes (the rest is
// discarded unread).
async function readTextCapped(request, limit) {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

// Read a small JSON object body. Requires a JSON content type (which a
// cross-site HTML form cannot send) and caps the size so a caller can't make
// the Worker buffer an arbitrarily large payload.
// Returns { body } on success or { error: Response }.
async function readJsonBody(request) {
  const type = (request.headers.get('Content-Type') || '').toLowerCase();
  if (!type.startsWith('application/json')) {
    return { error: json({ error: 'Content-Type must be application/json' }, 415) };
  }
  const declared = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return { error: json({ error: 'Request body too large' }, 413) };
  }
  // Content-Length is optional (chunked bodies have none) and is only what the
  // caller claims, so the cap is enforced on the bytes actually received: stop
  // reading as soon as the limit is passed instead of buffering the whole body.
  let text;
  try {
    text = await readTextCapped(request, MAX_BODY_BYTES);
  } catch {
    return { error: json({ error: 'Invalid request body' }, 400) };
  }
  if (text === null) {
    return { error: json({ error: 'Request body too large' }, 413) };
  }
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { error: json({ error: 'Invalid JSON' }, 400) };
    }
    return { body };
  } catch {
    return { error: json({ error: 'Invalid JSON' }, 400) };
  }
}

// Minimal HTML page for the confirm / unsubscribe link landings. With `action`
// ({ url, label }) the page shows a button that POSTs to `url`: the emailed
// links only ever *show* this page on GET, and nothing changes until the button
// is pressed. That keeps mail-security scanners and link previewers, which
// pre-open every URL in a message, from confirming or unsubscribing on the
// recipient's behalf.
const htmlPage = (title, message, siteUrl, action = null) =>
  new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
     <meta name="robots" content="noindex">
     <title>${escapeHtml(title)}</title>
     <style>body{font-family:system-ui,Arial,sans-serif;background:#f1f5f9;color:#0f172a;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
     .card{background:#fff;padding:32px 40px;border-radius:16px;box-shadow:0 8px 32px rgba(0,0,0,.1);max-width:420px;text-align:center}
     a{color:#2563eb}
     button{font:inherit;font-weight:600;color:#fff;background:#2563eb;border:0;border-radius:8px;padding:12px 24px;cursor:pointer}
     button:hover,button:focus-visible{background:#1d4ed8}</style></head>
     <body><div class="card"><h1 style="font-size:1.5em">${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>
     ${action ? `<form method="post" action="${escapeHtml(action.url)}"><button type="submit">${escapeHtml(action.label)}</button></form>` : ''}
     <p><a href="${escapeHtml(siteUrl || '/')}">← Back to the dashboard</a></p></div></body></html>`,
    {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        // These URLs carry a one-time token in the query string: don't cache
        // the page and don't leak the URL to the dashboard via Referer.
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy':
          "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      },
    }
  );

const SUBSCRIBE_OK_MESSAGE =
  'Check your email: click the link we sent to confirm your alert settings. ' +
  'If nothing arrives, wait ten minutes before asking again.';

// At most one confirmation email per address per window. The per-IP limit
// alone lets anyone who rotates (or just keeps using) an IP make this Worker
// mail a third party's inbox over and over. The stamp is cleared when the link
// is used, so the owner of an address can change thresholds again right away.
const CONFIRM_COOLDOWN_MS = 10 * 60 * 1000;
const CONFIRM_SENT_PREFIX = 'confirm_sent:';
const confirmSentKey = async (email) => CONFIRM_SENT_PREFIX + (await emailHash(email));

async function handleSubscribe(request, env, ctx) {
  // Per-IP rate limit (5 / 60s). CF-Connecting-IP is set at the edge and is not
  // spoofable. Applied before any DB work so a flood can't write rows either.
  if (env.SUBSCRIBE_LIMITER) {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const { success } = await env.SUBSCRIBE_LIMITER.limit({ key: ip });
    if (!success) {
      return json({ error: 'Too many requests. Please try again in a minute.' }, 429);
    }
  }

  const parsed = await readJsonBody(request);
  if (parsed.error) return parsed.error;
  const { body } = parsed;

  const v = validateSubscription(body);
  if (!v.ok) return json({ error: v.error }, 400);

  // Recently mailed this address: change nothing and send nothing, with the
  // same response as always (it must not reveal anything about the address).
  const sentKey = await confirmSentKey(v.value.email);
  const lastSent = Date.parse((await getMeta(env.DB, sentKey)) || '');
  if (Number.isFinite(lastSent) && Date.now() - lastSent < CONFIRM_COOLDOWN_MS) {
    return json({ ok: true, message: SUBSCRIBE_OK_MESSAGE });
  }

  const { confirmToken, alreadyConfirmed } = await upsertSubscriber(env.DB, v.value);

  // For an address that is already confirmed, nothing has changed yet: the
  // requested thresholds ride along in the emailed link and only apply once the
  // owner of the address clicks it (see confirmByToken).
  const params = new URLSearchParams({ token: confirmToken });
  if (alreadyConfirmed) {
    if (v.value.improve_pct != null) params.set('improve_pct', String(v.value.improve_pct));
    if (v.value.degrade_pct != null) params.set('degrade_pct', String(v.value.degrade_pct));
  }
  const confirmUrl = `${env.SITE_URL}/api/confirm?${params}`;
  const { subject, html } = confirmationEmail({
    siteUrl: env.SITE_URL,
    confirmUrl,
    improve_pct: v.value.improve_pct,
    degrade_pct: v.value.degrade_pct,
    update: alreadyConfirmed,
  });

  const res = await sendEmail(env, { to: v.value.email, subject, html });
  if (!res.ok) {
    console.error(`confirmation send failed: ${res.status} ${res.body}`);
    return json({ error: 'Could not send confirmation email. Try again later.' }, 502);
  }
  // Stamped only after a successful send, so a failed attempt can be retried.
  await setMeta(env.DB, sentKey, new Date().toISOString());

  // Heads-up to the admin that a signup was started but not yet confirmed.
  // Gated behind the rate limit above, so a single IP can trigger at most
  // 5 of these per minute. Best-effort, non-blocking.
  if (!alreadyConfirmed) ctx.waitUntil(notifyAdmin(env, 'pending', v.value));

  // Same response whether or not the address is already subscribed, so the
  // endpoint can't be used to test who is on the list.
  return json({ ok: true, message: SUBSCRIBE_OK_MESSAGE });
}

// Does this request come from a person's browser (form post / navigation)
// rather than a mail provider's one-click unsubscribe call?
const wantsHtml = (request) => (request.headers.get('Accept') || '').includes('text/html');

// GET shows a page with a button; POST (the button) does the work.
async function handleConfirm(request, url, env, ctx) {
  const token = url.searchParams.get('token');
  const expired = () =>
    htmlPage(
      'Link expired',
      'This confirmation link is invalid or already used. Try subscribing again.',
      env.SITE_URL
    );
  if (!isToken(token)) return expired();

  // A threshold-change link carries the requested values; validate them exactly
  // like the subscribe form. (Ignored for a first-time confirmation, where the
  // thresholds are already stored on the pending row.)
  let newThresholds = null;
  if (url.searchParams.has('improve_pct') || url.searchParams.has('degrade_pct')) {
    const v = validateThresholds({
      improve_pct: url.searchParams.get('improve_pct'),
      degrade_pct: url.searchParams.get('degrade_pct'),
    });
    if (!v.ok) return expired();
    newThresholds = v.value;
  }

  if (request.method === 'GET') {
    const pending = await hasConfirmToken(env.DB, token);
    if (!pending) return expired();
    // Rebuild the target from validated values only — never echo the raw query.
    const params = new URLSearchParams({ token });
    const parts = [];
    if (pending.confirmed && newThresholds) {
      const { improve_pct, degrade_pct } = newThresholds;
      if (improve_pct != null) {
        params.set('improve_pct', String(improve_pct));
        parts.push(`improvements of ${improve_pct}% or more`);
      }
      if (degrade_pct != null) {
        params.set('degrade_pct', String(degrade_pct));
        parts.push(`degradations of ${degrade_pct}% or more`);
      }
    }
    const action = { url: `/api/confirm?${params}`, label: pending.confirmed ? 'Apply new thresholds' : 'Confirm subscription' };
    return pending.confirmed
      ? htmlPage(
          'Change your alert thresholds?',
          parts.length
            ? `You will be alerted about ${parts.join(' and ')}.`
            : 'Press the button to finish.',
          env.SITE_URL,
          action
        )
      : htmlPage(
          'Confirm your subscription',
          'Press the button to start receiving TTNN performance alerts.',
          env.SITE_URL,
          action
        );
  }

  const subscriber = await confirmByToken(env.DB, token, newThresholds);
  if (!subscriber) return expired();
  // The owner has the mailbox: let them request another change straight away.
  await deleteMeta(env.DB, await confirmSentKey(subscriber.email));

  if (subscriber.updated) {
    return htmlPage(
      'Alert preferences updated ✅',
      'Your new thresholds apply from the next daily run.',
      env.SITE_URL
    );
  }
  // Heads-up to the admin — only on a real confirmation (token-backed).
  ctx.waitUntil(notifyAdmin(env, 'confirmed', subscriber));
  return htmlPage(
    'Subscription confirmed ✅',
    'You will now receive TTNN performance alerts when an operation crosses your thresholds.',
    env.SITE_URL
  );
}

// GET shows a page with an "Unsubscribe" button; POST removes the subscriber.
// POST is also what mail providers send for RFC 8058 one-click unsubscribe
// (the List-Unsubscribe header), which only needs a 2xx, not a page.
async function handleUnsubscribe(request, url, env, ctx) {
  const token = url.searchParams.get('token');
  const gone = () =>
    htmlPage(
      'Already unsubscribed',
      'This link is invalid or you were already unsubscribed.',
      env.SITE_URL
    );

  if (request.method === 'GET') {
    if (!isToken(token) || !(await hasUnsubToken(env.DB, token))) return gone();
    return htmlPage(
      'Unsubscribe from TTNN alerts?',
      'Press the button to stop receiving performance alert emails.',
      env.SITE_URL,
      { url: `/api/unsubscribe?${new URLSearchParams({ token })}`, label: 'Unsubscribe' }
    );
  }

  const removed = isToken(token) ? await deleteByUnsubToken(env.DB, token) : null;
  if (removed) {
    ctx.waitUntil(notifyAdmin(env, 'unsubscribed', removed));
  }
  if (!wantsHtml(request)) return json({ ok: true });
  return removed
    ? htmlPage('Unsubscribed', 'You have been removed and will no longer receive alerts.', env.SITE_URL)
    : gone();
}

// Cheap "should the admin UI show?" probe. Leaks only a boolean — no PII, no
// auth needed. The data endpoint below is what's actually protected.
async function handleAdminContext(request, env) {
  const atHome = await isAtHome(env, request);
  return json({ atHome });
}

// Read-only subscriber list. Gated by the home-IP check (the operator's home
// network, tracked by ADMIN_HOSTNAME's DDNS). Fails closed on any resolve error.
async function handleAdminSubscribers(request, env) {
  if (!(await isAtHome(env, request))) {
    return json({ error: 'Forbidden' }, 403);
  }

  const subscribers = await listAllSubscribers(env.DB);
  const confirmed = subscribers.filter((s) => s.confirmed === 1).length;
  return json({
    subscribers,
    total: subscribers.length,
    confirmed,
    pending: subscribers.length - confirmed,
  });
}

// Shared gate for mutating admin actions: home IP (403) AND correct password
// (401). Reads are IP-only; writes additionally require the password so that
// merely being on the home network can't delete/edit other people's records.
// Returns a Response on failure, or null to proceed.
async function adminWriteGate(request, env, body) {
  if (!(await isAtHome(env, request))) return json({ error: 'Forbidden' }, 403);
  if (!(await verifyPassword(env, body && body.password))) {
    return json({ error: 'Incorrect password' }, 401);
  }
  return null;
}

// Admin: delete a subscriber by email. Body: { email, password }.
async function handleAdminDelete(request, env) {
  const parsed = await readJsonBody(request);
  if (parsed.error) return parsed.error;
  const { body } = parsed;
  const blocked = await adminWriteGate(request, env, body);
  if (blocked) return blocked;

  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!email) return json({ error: 'email required' }, 400);

  const removed = await deleteByEmail(env.DB, email);
  return json({ ok: removed, removed });
}

// Admin: update a subscriber's thresholds. Body: { email, improve_pct, degrade_pct, password }.
async function handleAdminUpdate(request, env) {
  const parsed = await readJsonBody(request);
  if (parsed.error) return parsed.error;
  const { body } = parsed;
  const blocked = await adminWriteGate(request, env, body);
  if (blocked) return blocked;

  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!email) return json({ error: 'email required' }, 400);

  const v = validateThresholds(body);
  if (!v.ok) return json({ error: v.error }, 400);

  const updated = await updateThresholdsByEmail(
    env.DB,
    email,
    v.value.improve_pct,
    v.value.degrade_pct
  );
  return json({ ok: updated, updated });
}

async function handleApi(request, env, ctx, url) {
  const { pathname } = url;
  const { method } = request;

  // Confirm / unsubscribe: GET renders a page with a button, POST acts. These
  // POSTs are authorised by the unguessable token in the URL alone (one-click
  // unsubscribe is sent by mail providers, cross-site by nature), so they are
  // exempt from the same-origin check below.
  if (method === 'GET' || method === 'POST') {
    if (pathname === '/api/unsubscribe') return handleUnsubscribe(request, url, env, ctx);
    if (pathname === '/api/confirm') return handleConfirm(request, url, env, ctx);
  }

  if (method === 'POST') {
    const blocked = rejectCrossOrigin(request, env);
    if (blocked) return blocked;
    if (pathname === '/api/subscribe') return handleSubscribe(request, env, ctx);
    if (pathname === '/api/admin/subscribers/delete') return handleAdminDelete(request, env);
    if (pathname === '/api/admin/subscribers/update') return handleAdminUpdate(request, env);
  }
  if (method === 'GET') {
    if (pathname === '/api/admin/context') return handleAdminContext(request, env);
    if (pathname === '/api/admin/subscribers') return handleAdminSubscribers(request, env);
  }
  return json({ error: 'Not found' }, 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/api/')) {
      try {
        return await handleApi(request, env, ctx, url);
      } catch (err) {
        // Never surface internals (stack traces, SQL) to the caller.
        console.error('api error:', err && err.stack ? err.stack : err);
        return json({ error: 'Internal error. Please try again later.' }, 500);
      }
    }

    // Everything else: serve the static dashboard (SPA + data files).
    return env.ASSETS.fetch(request);
  },

  async scheduled(event, env, ctx) {
    // Housekeeping: confirmation-email stamps only matter for ten minutes.
    ctx.waitUntil(
      pruneMetaBefore(
        env.DB,
        CONFIRM_SENT_PREFIX,
        new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
      ).catch((err) => console.error('stamp cleanup failed:', err && err.message ? err.message : err))
    );
    ctx.waitUntil(
      runAlerts(env)
        .then((summary) => console.log('alert run:', JSON.stringify(summary)))
        .catch((err) => console.error('alert run failed:', err && err.stack ? err.stack : err))
    );
  },
};
