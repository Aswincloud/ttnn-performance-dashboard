import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/index.js';
import { makeEnv, makeCtx, stubEmail, SITE } from './helpers.js';

const post = (path, body, headers = {}) =>
  new Request(`${SITE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const get = (path) => new Request(`${SITE}${path}`);
// What the button on a confirm / unsubscribe page does.
const press = (path) =>
  new Request(`${SITE}${path}`, {
    method: 'POST',
    headers: { Accept: 'text/html', 'Content-Type': 'application/x-www-form-urlencoded', Origin: SITE },
  });
const actionFrom = (html) => html.match(/<form method="post" action="([^"]*)"/)[1].replace(/&amp;/g, '&');


async function call(env, request) {
  const ctx = makeCtx();
  const res = await worker.fetch(request, env, ctx);
  await ctx.settle();
  return res;
}

const linkFrom = (email) => {
  const m = email.html.match(/href="([^"]*\/api\/confirm[^"]*)"/);
  return m[1].replace(/&amp;/g, '&').slice(SITE.length);
};

test('subscribe → confirm → unsubscribe round trip', async () => {
  const env = makeEnv();
  const mail = stubEmail();
  try {
    const res = await call(env, post('/api/subscribe', { email: ' Me@Example.com ', degrade_pct: 10 }));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    assert.equal(env.DB.subscribers.length, 1);
    assert.equal(env.DB.subscribers[0].email, 'me@example.com');
    assert.equal(env.DB.subscribers[0].confirmed, 0);

    // Opening the emailed link (as a mail scanner would) changes nothing…
    const landing = await call(env, get(linkFrom(mail.sent[0])));
    const landingHtml = await landing.text();
    assert.match(landingHtml, /Confirm your subscription/);
    assert.equal(landing.headers.get('Referrer-Policy'), 'no-referrer');
    assert.match(landing.headers.get('Content-Security-Policy'), /default-src 'none'/);
    assert.equal(env.DB.subscribers[0].confirmed, 0);

    // …pressing the button on that page does.
    const page = await call(env, press(actionFrom(landingHtml)));
    assert.match(await page.text(), /Subscription confirmed/);
    assert.equal(env.DB.subscribers[0].confirmed, 1);

    // The link is single-use.
    assert.match(await (await call(env, get(linkFrom(mail.sent[0])))).text(), /Link expired/);
    assert.match(await (await call(env, press(actionFrom(landingHtml)))).text(), /Link expired/);

    const token = env.DB.subscribers[0].unsub_token;
    const unsub = await (await call(env, get(`/api/unsubscribe?token=${token}`))).text();
    assert.match(unsub, /Unsubscribe from TTNN alerts\?/);
    assert.equal(env.DB.subscribers.length, 1);
    assert.match(await (await call(env, press(actionFrom(unsub)))).text(), /You have been removed/);
    assert.equal(env.DB.subscribers.length, 0);
    assert.match(await (await call(env, get(`/api/unsubscribe?token=${token}`))).text(), /Already unsubscribed/);
  } finally {
    mail.restore();
  }
});

test('re-subscribing a confirmed address changes nothing until the emailed link is used', async () => {
  const env = makeEnv();
  const mail = stubEmail();
  try {
    const first = await call(env, post('/api/subscribe', { email: 'me@example.com', degrade_pct: 10 }));
    await call(env, press(linkFrom(mail.sent[0])));

    const second = await call(env, post('/api/subscribe', { email: 'me@example.com', degrade_pct: 900 }));
    // Indistinguishable from a first-time signup…
    assert.deepEqual(await second.json(), await first.json());
    // …and the stored thresholds are untouched.
    const row = env.DB.subscribers[0];
    assert.equal(row.degrade_pct, 10);
    assert.equal(row.confirmed, 1);

    assert.equal(mail.sent.length, 2);
    assert.match(mail.sent[1].subject, /new TTNN alert thresholds/);
    const landing = await (await call(env, get(linkFrom(mail.sent[1])))).text();
    assert.match(landing, /degradations of 900% or more/);
    assert.equal(row.degrade_pct, 10);
    const page = await call(env, press(actionFrom(landing)));
    assert.match(await page.text(), /Alert preferences updated/);
    assert.equal(row.degrade_pct, 900);
    assert.equal(row.improve_pct, null);
    assert.equal(row.confirmed, 1);
    assert.equal(row.confirm_token, null);
  } finally {
    mail.restore();
  }
});

test('threshold-change link rejects out-of-range values', async () => {
  const env = makeEnv();
  const mail = stubEmail();
  try {
    await call(env, post('/api/subscribe', { email: 'me@example.com', degrade_pct: 10 }));
    await call(env, press(linkFrom(mail.sent[0])));
    await call(env, post('/api/subscribe', { email: 'me@example.com', degrade_pct: 20 }));
    const link = linkFrom(mail.sent[1]).replace('degrade_pct=20', 'degrade_pct=-5');
    assert.match(await (await call(env, get(link))).text(), /Link expired/);
    assert.match(await (await call(env, press(link))).text(), /Link expired/);
    assert.equal(env.DB.subscribers[0].degrade_pct, 10);
  } finally {
    mail.restore();
  }
});

test('POSTs from another origin are refused', async () => {
  const env = makeEnv();
  const mail = stubEmail();
  try {
    const body = { email: 'victim@example.com', degrade_pct: 10 };
    for (const headers of [{ Origin: 'https://evil.example' }, { 'Sec-Fetch-Site': 'cross-site' }, { Origin: 'null' }]) {
      const res = await call(env, post('/api/subscribe', body, headers));
      assert.equal(res.status, 403, JSON.stringify(headers));
    }
    for (const path of ['/api/admin/subscribers/delete', '/api/admin/subscribers/update']) {
      assert.equal((await call(env, post(path, body, { Origin: 'https://evil.example' }))).status, 403);
    }
    assert.equal(env.DB.subscribers.length, 0);
    assert.equal(mail.sent.length, 0);

    // Same origin (and no Origin at all, e.g. curl) still works.
    assert.equal((await call(env, post('/api/subscribe', body, { Origin: SITE }))).status, 200);
  } finally {
    mail.restore();
  }
});

test('body must be small JSON with a JSON content type', async () => {
  const env = makeEnv();
  const body = JSON.stringify({ email: 'a@example.com', degrade_pct: 10 });
  const res = (b, h) => call(env, post('/api/subscribe', b, h));
  assert.equal((await res(body, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await res('{not json')).status, 400);
  assert.equal((await res('[1,2]')).status, 400);
  assert.equal((await res('null')).status, 400);
  assert.equal((await res(JSON.stringify({ email: 'a@example.com', pad: 'x'.repeat(5000) }))).status, 413);
  assert.equal(env.DB.subscribers.length, 0);
});

test('malformed tokens never reach the database', async () => {
  const env = makeEnv({
    DB: { prepare() { throw new Error('DB must not be queried'); } },
  });
  for (const t of ['', 'abc', 'G'.repeat(32), 'a'.repeat(33), "' OR 1=1 --"]) {
    const q = `?token=${encodeURIComponent(t)}`;
    for (const req of [get, press]) {
      assert.match(await (await call(env, req(`/api/confirm${q}`))).text(), /Link expired/);
      assert.match(await (await call(env, req(`/api/unsubscribe${q}`))).text(), /Already unsubscribed/);
    }
  }
});

test('one-click unsubscribe (POST from a mail provider) works without a JSON body', async () => {
  const env = makeEnv();
  const mail = stubEmail();
  try {
    await call(env, post('/api/subscribe', { email: 'me@example.com', degrade_pct: 10 }));
    const token = env.DB.subscribers[0].unsub_token;
    const res = await call(env, new Request(`${SITE}/api/unsubscribe?token=${token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://mail.example' },
      body: 'List-Unsubscribe=One-Click',
    }));
    assert.equal(res.status, 200);
    assert.equal(env.DB.subscribers.length, 0);
  } finally {
    mail.restore();
  }
});

test('admin endpoints fail closed; unexpected errors become a generic 500', async () => {
  const env = makeEnv(); // no ADMIN_HOSTNAME → never "at home"
  assert.deepEqual(await (await call(env, get('/api/admin/context'))).json(), { atHome: false });
  assert.equal((await call(env, get('/api/admin/subscribers'))).status, 403);
  assert.equal((await call(env, post('/api/admin/subscribers/delete', { email: 'a@example.com', password: 'x' }))).status, 403);
  assert.equal((await call(env, get('/api/nope'))).status, 404);

  const broken = makeEnv({ DB: { prepare() { throw new Error('secret internal detail'); } } });
  const res = await call(broken, post('/api/subscribe', { email: 'a@example.com', degrade_pct: 10 }));
  assert.equal(res.status, 500);
  assert.doesNotMatch(await res.text(), /secret internal detail/);
});

test('non-API paths are served from static assets', async () => {
  const env = makeEnv({ ASSETS: { fetch: async () => new Response('spa') } });
  assert.equal(await (await call(env, get('/'))).text(), 'spa');
});

test('one confirmation email per address per ten minutes, whatever the caller', async () => {
  const env = makeEnv();
  const mail = stubEmail();
  try {
    const body = { email: 'victim@example.com', degrade_pct: 10 };
    const first = await (await call(env, post('/api/subscribe', body))).json();
    const token = env.DB.subscribers[0].confirm_token;

    // Repeats inside the window: same answer, no email, nothing changed.
    for (let i = 0; i < 5; i++) {
      const again = await call(env, post('/api/subscribe', { ...body, degrade_pct: 50 + i }));
      assert.equal(again.status, 200);
      assert.deepEqual(await again.json(), first);
    }
    assert.equal(mail.sent.length, 1);
    assert.equal(env.DB.subscribers[0].confirm_token, token);
    assert.equal(env.DB.subscribers[0].degrade_pct, 10);
    // The stamp does not contain the address.
    const stamps = [...env.DB.meta.keys()];
    assert.equal(stamps.length, 1);
    assert.ok(!stamps[0].includes('victim'));

    // Another address is unaffected.
    await call(env, post('/api/subscribe', { email: 'other@example.com', degrade_pct: 10 }));
    assert.equal(mail.sent.length, 2);

    // Nine minutes on: still quiet. Eleven minutes on: a new link is sent.
    const minutesAgo = (n) => new Date(Date.now() - n * 60_000).toISOString();
    env.DB.meta.set(stamps[0], minutesAgo(9));
    await call(env, post('/api/subscribe', body));
    assert.equal(mail.sent.length, 2);
    env.DB.meta.set(stamps[0], minutesAgo(11));
    await call(env, post('/api/subscribe', body));
    assert.equal(mail.sent.length, 3);
    assert.notEqual(env.DB.subscribers[0].confirm_token, token);
  } finally {
    mail.restore();
  }
});

test('a failed confirmation send does not start the ten-minute window', async () => {
  const env = makeEnv();
  let down = true;
  const mail = stubEmail({ fail: () => down });
  try {
    const body = { email: 'me@example.com', degrade_pct: 10 };
    assert.equal((await call(env, post('/api/subscribe', body))).status, 502);
    down = false;
    assert.equal((await call(env, post('/api/subscribe', body))).status, 200);
    assert.equal(mail.sent.length, 1);
  } finally {
    mail.restore();
  }
});

test('the daily run clears old confirmation stamps and keeps alert bookkeeping', async () => {
  const env = makeEnv({ ASSETS: { fetch: async () => new Response('{"combos":{}}') } });
  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  env.DB.meta.set('confirm_sent:aaaa', old);
  env.DB.meta.set('confirm_sent:bbbb', new Date().toISOString());
  env.DB.meta.set('last_alert_key:bf16_32x32', '2026-01-01T00:00:00|abc');
  env.DB.meta.set('alert_delivered', '{}');
  const ctx = makeCtx();
  await worker.scheduled({}, env, ctx);
  await ctx.settle();
  assert.deepEqual([...env.DB.meta.keys()].sort(), [
    'alert_delivered',
    'confirm_sent:bbbb',
    'last_alert_key:bf16_32x32',
  ]);
});

test('the body cap counts bytes actually received, not characters or the declared length', async () => {
  const env = makeEnv();
  const mail = stubEmail();
  try {
    // 2,500 two-byte characters: under the cap as characters, over it as bytes.
    const wide = JSON.stringify({ email: 'a@example.com', degrade_pct: 10, pad: 'é'.repeat(2500) });
    assert.equal((await call(env, post('/api/subscribe', wide))).status, 413);

    // A streamed body with no Content-Length is cut off once it passes the cap.
    let pulled = 0;
    const endless = new ReadableStream({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new TextEncoder().encode('x'.repeat(1024)));
      },
    });
    const streamed = new Request(`${SITE}/api/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: endless,
      duplex: 'half',
    });
    assert.equal((await call(env, streamed)).status, 413);
    assert.ok(pulled < 20, `read ${pulled} chunks of an endless body`);

    // A declared length that understates the body does not get it through.
    const lying = post('/api/subscribe', JSON.stringify({ email: 'a@example.com', pad: 'x'.repeat(5000) }), {
      'Content-Length': '10',
    });
    assert.equal((await call(env, lying)).status, 413);

    assert.equal(env.DB.subscribers.length, 0);
    assert.equal(mail.sent.length, 0);

    // A normal multi-byte body is still decoded correctly.
    const ok = await call(env, post('/api/subscribe', { email: 'a@example.com', degrade_pct: 10, note: 'naïve ✓' }));
    assert.equal(ok.status, 200);
  } finally {
    mail.restore();
  }
});

test('an unused confirmation link stops working after a week; asking again issues a new one', async () => {
  const env = makeEnv();
  const mail = stubEmail();
  const DAY = 24 * 60 * 60 * 1000;
  try {
    await call(env, post('/api/subscribe', { email: 'late@example.com', degrade_pct: 10 }));
    const row = env.DB.subscribers[0];
    const oldLink = linkFrom(mail.sent[0]);

    // Six days on, the link still opens its page.
    row.created_at = new Date(Date.now() - 6 * DAY).toISOString();
    const landingHtml = await (await call(env, get(oldLink))).text();
    assert.match(landingHtml, /Confirm your subscription/);

    // Eight days on, neither the page nor its button works, and nothing changed.
    row.created_at = new Date(Date.now() - 8 * DAY).toISOString();
    assert.match(await (await call(env, get(oldLink))).text(), /Link expired/);
    assert.match(await (await call(env, press(actionFrom(landingHtml)))).text(), /Link expired/);
    assert.equal(row.confirmed, 0);

    // Subscribing again sends a fresh link that does.
    env.DB.meta.clear(); // a week later, the ten-minute resend window is long over
    await call(env, post('/api/subscribe', { email: 'late@example.com', degrade_pct: 10 }));
    assert.equal(mail.sent.length, 2);
    const fresh = await (await call(env, get(linkFrom(mail.sent[1])))).text();
    assert.match(await (await call(env, press(actionFrom(fresh)))).text(), /Subscription confirmed/);
    assert.equal(row.confirmed, 1);

    // A long-standing subscriber's threshold-change link is not affected by
    // how long ago they first signed up.
    row.created_at = new Date(Date.now() - 400 * DAY).toISOString();
    env.DB.meta.clear(); // past the ten-minute resend window
    await call(env, post('/api/subscribe', { email: 'late@example.com', degrade_pct: 25 }));
    const change = await (await call(env, get(linkFrom(mail.sent.at(-1))))).text();
    assert.match(change, /Change your alert thresholds/);
    assert.match(await (await call(env, press(actionFrom(change)))).text(), /Alert preferences updated/);
    assert.equal(row.degrade_pct, 25);
  } finally {
    mail.restore();
  }
});
