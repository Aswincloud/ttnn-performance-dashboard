import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runAlerts, computeChanges, computeLost, isInterruptedRun, opsForSubscriber, comboLabel } from '../worker/alerts.js';
import { alertEmail, MAX_OPS_PER_EMAIL, MAX_LOST_PER_GROUP } from '../worker/email.js';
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

const noSleep = async () => {};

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
    const first = await runAlerts(env, { sleep: noSleep });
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

test('runAlerts: retries a transient send failure within the run', async () => {
  const env = makeEnv({ ASSETS: fakeAssets(fixture()) });
  await addConfirmed(env.DB, 'a@example.com', 20, 20);
  let calls = 0;
  const waits = [];
  const mail = stubEmail({ fail: () => (++calls < 3 ? 429 : false) });
  try {
    const summary = await runAlerts(env, { sleep: async (ms) => waits.push(ms) });
    assert.equal(calls, 3);
    assert.deepEqual(waits, [1000, 2000]);
    assert.equal(summary.sent, 1);
    assert.equal(summary.failed, 0);
    assert.equal(mail.sent.length, 1);
  } finally {
    mail.restore();
  }
});

test('runAlerts: a permanent rejection is not retried', async () => {
  const env = makeEnv({ ASSETS: fakeAssets(fixture()) });
  await addConfirmed(env.DB, 'a@example.com', 20, 20);
  let calls = 0;
  const mail = stubEmail({ fail: () => ((calls += 1), 422) });
  try {
    const summary = await runAlerts(env, { sleep: noSleep });
    assert.equal(calls, 1);
    assert.equal(summary.failed, 1);
  } finally {
    mail.restore();
  }
});

test('runAlerts: after a partly failed run, the retry only emails those who got nothing', async () => {
  const env = makeEnv({ ASSETS: fakeAssets(fixture()) });
  await addConfirmed(env.DB, 'ok@example.com', 20, 20);
  await addConfirmed(env.DB, 'down@example.com', 20, 20);
  let outage = true;
  const mail = stubEmail({ fail: (email) => outage && email.to[0] === 'down@example.com' });
  try {
    const first = await runAlerts(env, { sleep: noSleep });
    assert.equal(first.sent, 1);
    assert.equal(first.failed, 1);
    // Nothing is marked as processed, but the delivery is remembered — without
    // storing the address itself.
    assert.deepEqual([...env.DB.meta.keys()], ['alert_delivered']);
    const ids = Object.values(JSON.parse(env.DB.meta.get('alert_delivered'))).flat();
    assert.ok(ids.length > 0);
    for (const id of ids) assert.match(id, /^[0-9a-f]{24}$/);

    outage = false;
    const second = await runAlerts(env, { sleep: noSleep });
    assert.equal(second.sent, 1);
    assert.equal(second.alreadySent, 1);
    assert.deepEqual(mail.sent.map((m) => m.to[0]), ['ok@example.com', 'down@example.com']);
    // Both combos are now marked and the delivery record is gone.
    assert.deepEqual([...env.DB.meta.keys()].sort(), [
      'last_alert_key:bf16_32x32',
      'last_alert_key:p100a_fp32_256x256',
    ]);

    const third = await runAlerts(env, { sleep: noSleep });
    assert.equal(third.skipped, 'no new measurements');
    assert.equal(mail.sent.length, 2);
  } finally {
    mail.restore();
  }
});

test('runAlerts: a newer measurement is alerted in full even if the old one was partly delivered', async () => {
  const files = fixture();
  const env = makeEnv({ ASSETS: fakeAssets(files) });
  await addConfirmed(env.DB, 'ok@example.com', 20, 20);
  await addConfirmed(env.DB, 'down@example.com', 20, 20);
  let outage = true;
  const mail = stubEmail({ fail: (email) => outage && email.to[0] === 'down@example.com' });
  try {
    await runAlerts(env, { sleep: noSleep });
    outage = false;
    // Next night's data arrives before any retry.
    const combo = files['data/workflow/index.json'].combos.bf16_32x32;
    combo.files.unshift({ path: 'data/workflow/bf16/32x32/2026-01-03.json', measurement_date: '2026-01-03T01:00:00', git_commit_id: 'commit-2026-01-03' });
    files['data/workflow/bf16/32x32/2026-01-03.json'] = file({ add: 2000, exp: 1010, relu: 700 });
    const next = await runAlerts(env, { sleep: noSleep });
    assert.equal(next.failed, 0);
    // ok@ gets the new bf16 data (already has the P100a alert); down@ gets both.
    const toOk = mail.sent.filter((m) => m.to[0] === 'ok@example.com');
    assert.equal(toOk.length, 2);
    assert.ok(!toOk[1].html.includes('P100a'));
    const toDown = mail.sent.filter((m) => m.to[0] === 'down@example.com');
    assert.equal(toDown.length, 1);
    assert.ok(toDown[0].html.includes('P100a') && toDown[0].html.includes('N150'));
    assert.ok(!env.DB.meta.has('alert_delivered'));
  } finally {
    mail.restore();
  }
});

test('alertEmail links each operation and combo to its view on the dashboard', async () => {
  const op = { operation_name: 'gelu_bw', previous_avg_ns: 100, latest_avg_ns: 150, change_percent: 50, change_type: 'regression' };
  const { html } = alertEmail({
    siteUrl: 'https://dash.example/', unsubscribeUrl: 'https://dash.example/u',
    subscriber: { improve_pct: null, degrade_pct: 5 },
    groups: [{ label: 'P100a · bf16 · 32x32', combo: 'p100a_bf16_32x32', meta: {}, ops: [op] }],
  });
  assert.match(html, /href="https:\/\/dash\.example\/\?combos=p100a_bf16_32x32&amp;op=gelu_bw"/);
  assert.match(html, /href="https:\/\/dash\.example\/\?combos=p100a_bf16_32x32">Open on the dashboard/);

  // A combo key or operation name with markup in it cannot break out of the link.
  const hostile = alertEmail({
    siteUrl: 'https://dash.example', unsubscribeUrl: 'u', subscriber: { improve_pct: null, degrade_pct: 5 },
    groups: [{ label: 'x', combo: '"><b>', meta: {}, ops: [{ ...op, operation_name: '"><i>' }] }],
  });
  assert.doesNotMatch(hostile.html, /<b>|<i>/);

  // The daily run passes the combo key through.
  const env = makeEnv({ ASSETS: fakeAssets(fixture()) });
  await addConfirmed(env.DB, 'a@example.com', 20, 20);
  const mail = stubEmail();
  try {
    await runAlerts(env, { sleep: noSleep });
    assert.equal(mail.sent.length, 1);
    assert.match(mail.sent[0].html, /\?combos=bf16_32x32&amp;op=add"/);
    assert.match(mail.sent[0].html, /\?combos=p100a_fp32_256x256&amp;op=gelu"/);
  } finally {
    mail.restore();
  }
});

test('computeLost lists operations whose timing disappeared, not ones that never had one', () => {
  const previous = file({ add: 100, exp: 100, relu: 100 });
  const latest = { results: [
    { operation_name: 'add', average_duration_ns: 100 },
    { operation_name: 'relu', average_duration_ns: null }, // present, but no number
    { operation_name: 'softcap' },                          // never had a timing
    { operation_name: 'brand_new', average_duration_ns: 5 },
  ] };
  assert.deepEqual(computeLost(latest, previous), ['exp', 'relu']);
  assert.deepEqual(computeLost(previous, previous), []);
  assert.deepEqual(computeLost({}, {}), []);
});

test('runAlerts: a lost timing is reported to subscribers who watch degradations', async () => {
  const files = fixture();
  // relu stops producing a timing on N150; nothing crosses a 50% threshold.
  files['data/workflow/bf16/32x32/2026-01-02.json'] = file({ add: 1300, exp: 1010 });
  const env = makeEnv({ ASSETS: fakeAssets(files) });
  await addConfirmed(env.DB, 'degrade@example.com', null, 50);
  await addConfirmed(env.DB, 'improve@example.com', 50, null);
  const mail = stubEmail();
  try {
    const summary = await runAlerts(env, { sleep: noSleep });
    assert.equal(summary.lost, 1);
    assert.equal(summary.sent, 1);
    assert.deepEqual(mail.sent.map((m) => m.to), [['degrade@example.com']]);
    const [email] = mail.sent;
    assert.equal(email.subject, 'TTNN Performance Alert: 1 produced no timing');
    assert.match(email.html, /No timing in the latest run/);
    assert.match(email.html, /\?combos=bf16_32x32&amp;op=relu"[^>]*>relu<\/a>/);
    // The other combo lost nothing and crossed nothing: it is not in the email.
    assert.doesNotMatch(email.html, /P100a/);
    // Processed once: the next run does not repeat it.
    assert.equal((await runAlerts(env, { sleep: noSleep })).skipped, 'no new measurements');
  } finally {
    mail.restore();
  }
});

test('alertEmail: lost timings sit beside threshold crossings, capped and escaped', () => {
  const op = { operation_name: 'add', previous_avg_ns: 100, latest_avg_ns: 150, change_percent: 50, change_type: 'regression' };
  const lost = ['<b>x</b>', ...Array.from({ length: MAX_LOST_PER_GROUP + 4 }, (_, i) => `op${String(i).padStart(2, '0')}`)];
  const { subject, html } = alertEmail({
    siteUrl: 'https://dash.example', unsubscribeUrl: 'u', subscriber: { improve_pct: null, degrade_pct: 5 },
    groups: [{ label: 'N150 · bf16 · 32x32', combo: 'bf16_32x32', meta: {}, ops: [op], lost }],
  });
  assert.equal(subject, `TTNN Performance Alert: 1 operation(s) crossed your thresholds, ${lost.length} produced no timing`);
  assert.match(html, /and 5 more/);
  assert.doesNotMatch(html, /<b>x/);
  assert.match(html, /&lt;b&gt;x/);
  // Without lost timings the subject is what it always was.
  const plain = alertEmail({
    siteUrl: 's', unsubscribeUrl: 'u', subscriber: { improve_pct: null, degrade_pct: 5 },
    groups: [{ label: 'x', meta: {}, ops: [op] }],
  });
  assert.equal(plain.subject, 'TTNN Performance Alert: 1 operation(s) crossed your thresholds');
  assert.doesNotMatch(plain.html, /No timing in the latest run/);
});

test('runAlerts: an interrupted run does not report the operations it never reached as lost', async () => {
  const counts = (total_tests, successful_tests, failed_tests) => ({ total_tests, successful_tests, failed_tests });
  assert.equal(isInterruptedRun(counts(296, 294, 2)), false);
  assert.equal(isInterruptedRun(counts(296, 120, 1)), true);
  assert.equal(isInterruptedRun(counts(0, 0, 0)), true);
  assert.equal(isInterruptedRun({}), false); // no counts recorded: not known to be interrupted
  assert.equal(isInterruptedRun(undefined), false);

  const run = async (latestCounts) => {
    const files = fixture();
    files['data/workflow/bf16/32x32/2026-01-02.json'] = file({ add: 1000 }); // exp and relu missing
    Object.assign(files['data/workflow/index.json'].combos.bf16_32x32.files[0], latestCounts);
    const env = makeEnv({ ASSETS: fakeAssets(files) });
    await addConfirmed(env.DB, 'a@example.com', null, 50);
    const mail = stubEmail();
    try {
      const summary = await runAlerts(env, { sleep: noSleep });
      return { summary, sent: mail.sent };
    } finally {
      mail.restore();
    }
  };

  // The shard died after one test: nothing is "lost", nobody is emailed.
  const interrupted = await run(counts(3, 1, 0));
  assert.equal(interrupted.summary.lost, 0);
  assert.equal(interrupted.sent.length, 0);

  // The run finished and two tests failed: that is news.
  const finished = await run(counts(3, 1, 2));
  assert.equal(finished.summary.lost, 2);
  assert.equal(finished.sent.length, 1);
  assert.match(finished.sent[0].subject, /2 produced no timing/);
});
