import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runAlerts, computeChanges, opsForSubscriber, comboLabel } from '../worker/alerts.js';
import { alertEmail, MAX_OPS_PER_EMAIL } from '../worker/email.js';
import { makeEnv, fakeAssets, stubEmail } from './helpers.js';

const file = (results) => ({ results: Object.entries(results).map(([operation_name, average_duration_ns]) => ({ operation_name, average_duration_ns })) });

function fixture() {
  const idx = (dir, dates) => ({
    files: dates.map((d) => ({ path: `data/workflow/${dir}/${d}.json`, measurement_date: `${d}T01:00:00`, git_commit_id: `commit-${d}` })),
  });
  return {
    'data/workflow/index.json': {
      combos: {
        bf16_32x32: idx('bf16/32x32', ['2026-01-02', '2026-01-01']),
        p100a_fp32_256x256: idx('p100a/fp32/256x256', ['2026-01-02', '2026-01-01']),
        fp32_32x32: idx('fp32/32x32', ['2026-01-02']), // only one day: nothing to compare
      },
    },
    'data/workflow/bf16/32x32/2026-01-01.json': file({ add: 1000, exp: 1000, relu: 1000 }),
    'data/workflow/bf16/32x32/2026-01-02.json': file({ add: 1300, exp: 1010, relu: 700 }),
    'data/workflow/p100a/fp32/256x256/2026-01-01.json': file({ add: 2000, gelu: 500 }),
    'data/workflow/p100a/fp32/256x256/2026-01-02.json': file({ add: 2020, gelu: 600 }),
  };
}

async function addConfirmed(db, email, improve_pct, degrade_pct) {
  db.subscribers.push({ id: db.nextId++, email, improve_pct, degrade_pct, confirmed: 1, confirm_token: null, unsub_token: `unsub-${email}`, created_at: 'x', confirmed_at: 'x' });
}

test('computeChanges: sign, magnitude, and skipped ops', () => {
  const changes = computeChanges(
    file({ a: 110, b: 90, onlyLatest: 5, zeroPrev: 5 }),
    { results: [{ operation_name: 'a', average_duration_ns: 100 }, { operation_name: 'b', average_duration_ns: 100 }, { operation_name: 'zeroPrev', average_duration_ns: 0 }, { operation_name: 'bad', average_duration_ns: 'x' }] }
  );
  assert.deepEqual(changes.map((c) => [c.operation_name, Math.round(c.change_percent), c.change_type]), [
    ['a', 10, 'regression'],
    ['b', -10, 'improvement'],
  ]);
});

test('opsForSubscriber: thresholds are per direction and inclusive', () => {
  const changes = computeChanges(file({ a: 110, b: 90, c: 104 }), file({ a: 100, b: 100, c: 100 }));
  const names = (sub) => opsForSubscriber(changes, sub).map((c) => c.operation_name);
  assert.deepEqual(names({ improve_pct: 10, degrade_pct: 10 }), ['a', 'b']);
  assert.deepEqual(names({ improve_pct: null, degrade_pct: 4 }), ['a', 'c']);
  assert.deepEqual(names({ improve_pct: 5, degrade_pct: null }), ['b']);
  assert.deepEqual(names({ improve_pct: 50, degrade_pct: 50 }), []);
});

test('comboLabel: board is implicit N150, parsed from the end', () => {
  assert.equal(comboLabel('bf16_32x32'), 'N150 · bf16 · 32x32');
  assert.equal(comboLabel('p100a_fp32_256x256'), 'P100a · fp32 · 256x256');
  assert.equal(comboLabel('new_board_bf16_64x64'), 'new_board · bf16 · 64x64');
});

test('runAlerts reads the per-combo workflow index and emails once per subscriber', async () => {
  const env = makeEnv({ ASSETS: fakeAssets(fixture()) });
  await addConfirmed(env.DB, 'both@example.com', 20, 20);
  await addConfirmed(env.DB, 'quiet@example.com', 90, 90);
  const mail = stubEmail();
  try {
    const summary = await runAlerts(env);
    assert.deepEqual(summary.combos, ['bf16_32x32', 'p100a_fp32_256x256']);
    assert.equal(summary.sent, 1);
    assert.equal(summary.failed, 0);

    assert.equal(mail.sent.length, 1);
    const [email] = mail.sent;
    assert.deepEqual(email.to, ['both@example.com']);
    // add +30% and relu -30% on N150, gelu +20% on P100a; exp/+1% and add/+1% are below threshold.
    assert.match(email.subject, /3 operation/);
    assert.match(email.html, /N150 · bf16 · 32x32/);
    assert.match(email.html, /P100a · fp32 · 256x256/);
    assert.match(email.html, /gelu/);
    assert.doesNotMatch(email.html, />exp</);
    assert.equal(email.headers['List-Unsubscribe'], '<https://dash.example/api/unsubscribe?token=unsub-both@example.com>');

    // Second run on the same data is a no-op.
    const again = await runAlerts(env);
    assert.equal(again.skipped, 'no new measurements');
    assert.equal(mail.sent.length, 1);
  } finally {
    mail.restore();
  }
});

test('runAlerts: a combo with new data alerts on its own; others are not re-sent', async () => {
  const files = fixture();
  const env = makeEnv({ ASSETS: fakeAssets(files) });
  await addConfirmed(env.DB, 'a@example.com', 20, 20);
  const mail = stubEmail();
  try {
    await runAlerts(env);
    files['data/workflow/index.json'].combos.bf16_32x32.files.unshift({
      path: 'data/workflow/bf16/32x32/2026-01-03.json', measurement_date: '2026-01-03T01:00:00', git_commit_id: 'c3',
    });
    files['data/workflow/bf16/32x32/2026-01-03.json'] = file({ add: 650, exp: 1010, relu: 700 });
    const summary = await runAlerts(env);
    assert.deepEqual(summary.combos, ['bf16_32x32']);
    assert.equal(mail.sent.length, 2);
    assert.match(mail.sent[1].subject, /1 operation/);
    assert.doesNotMatch(mail.sent[1].html, /P100a/);
  } finally {
    mail.restore();
  }
});

test('runAlerts: a failed send leaves the measurement unmarked so the next run retries', async () => {
  const env = makeEnv({ ASSETS: fakeAssets(fixture()) });
  await addConfirmed(env.DB, 'a@example.com', 20, 20);
  let failing = true;
  const mail = stubEmail({ fail: () => failing });
  try {
    const first = await runAlerts(env);
    assert.equal(first.failed, 1);
    assert.equal(env.DB.meta.size, 0);
    failing = false;
    const second = await runAlerts(env);
    assert.equal(second.sent, 1);
    assert.equal(env.DB.meta.size, 2);
  } finally {
    mail.restore();
  }
});

test('runAlerts: an unreadable combo is skipped and retried, without blocking the rest', async () => {
  const files = fixture();
  delete files['data/workflow/p100a/fp32/256x256/2026-01-02.json'];
  const env = makeEnv({ ASSETS: fakeAssets(files) });
  await addConfirmed(env.DB, 'a@example.com', 20, 20);
  const mail = stubEmail();
  try {
    const summary = await runAlerts(env);
    assert.deepEqual(summary.combos, ['bf16_32x32']);
    assert.deepEqual(summary.unreadable, ['p100a_fp32_256x256']);
    assert.equal(mail.sent.length, 1);
    assert.ok(env.DB.meta.has('last_alert_key:bf16_32x32'));
    assert.ok(!env.DB.meta.has('last_alert_key:p100a_fp32_256x256'));
  } finally {
    mail.restore();
  }
});

test('runAlerts: empty or missing combos map is a clean no-op', async () => {
  const env = makeEnv({ ASSETS: fakeAssets({ 'data/workflow/index.json': {} }) });
  assert.equal((await runAlerts(env)).skipped, 'no new measurements');
});

test('alertEmail escapes operation names and caps the list', () => {
  const ops = Array.from({ length: MAX_OPS_PER_EMAIL + 5 }, (_, i) => ({
    operation_name: i === 0 ? '<img src=x>' : `op${i}`,
    previous_avg_ns: 100, latest_avg_ns: 200 + i, change_percent: 100 + i, change_type: 'regression',
  }));
  const { subject, html } = alertEmail({
    siteUrl: 'https://dash.example', unsubscribeUrl: 'https://dash.example/u',
    subscriber: { improve_pct: null, degrade_pct: 5 },
    groups: [{ label: 'N150 · bf16 · 32x32', meta: {}, ops }],
  });
  assert.match(subject, new RegExp(`${MAX_OPS_PER_EMAIL + 5} operation`));
  assert.match(html, /5 smaller change/);
  // The smallest change (index 0, with the markup in its name) is among those cut…
  assert.doesNotMatch(html, /<img/);
  // …and the largest is shown.
  assert.match(html, new RegExp(`op${MAX_OPS_PER_EMAIL + 4}<`));
  const small = alertEmail({
    siteUrl: 's', unsubscribeUrl: 'u', subscriber: { improve_pct: null, degrade_pct: 5 },
    groups: [{ label: 'x', meta: {}, ops: ops.slice(0, 1) }],
  });
  assert.match(small.html, /&lt;img src=x&gt;/);
  assert.doesNotMatch(small.html, /<img/);
});
