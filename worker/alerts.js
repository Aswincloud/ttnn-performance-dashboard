// Daily alert engine. For every combo (board × dtype × shape) in the workflow
// index, read its two newest measurements, compute per-operation % change, then
// send each confirmed subscriber ONE tailored email containing only the ops
// that crossed their own improvement / degradation thresholds.

import { listConfirmed, getMeta, setMeta, deleteMeta, emailHash } from './db.js';
import { sendEmail, alertEmail } from './email.js';

// Written nightly by generate_workflow_index.py; the same file the dashboard
// reads. (The legacy data/index.json stopped being updated when the pipeline
// moved to data/workflow/, so reading it made every run a no-op.)
const INDEX_PATH = 'data/workflow/index.json';

// Idempotency is tracked per combo, so a combo whose data lands late (or is
// re-run) alerts on its own without re-sending the combos already processed.
const LAST_KEY_PREFIX = 'last_alert_key:';

// Who has already been sent the alert for a measurement that is not yet marked
// as processed (because another recipient's send failed). JSON object:
//   { "<combo>|<measurement key>": ["<recipient id>", ...] }
// Without it, the retry on the next run re-sent the same alert to everyone who
// had received it. Exists only between a partly failed run and its retry.
const DELIVERED_KEY = 'alert_delivered';

// A transient provider error (rate limit, 5xx, network) is retried a few times
// within the run before the send counts as failed.
const SEND_ATTEMPTS = 3;
const MAX_RETRY_WAIT_MS = 10_000;

const BOARD_LABEL = { n150: 'N150', p100a: 'P100a' };

// Human label for a combo key `[<board>_]<dtype>_<shape>`. Parsed from the END
// (the last two segments are always dtype and shape; no board segment means
// N150), mirroring the dashboard. Unknown segments are shown as-is.
export function comboLabel(combo) {
  const parts = String(combo).split('_');
  if (parts.length < 2) return String(combo);
  const shape = parts[parts.length - 1];
  const dtype = parts[parts.length - 2];
  const board = parts.length > 2 ? parts.slice(0, -2).join('_') : 'n150';
  return `${BOARD_LABEL[board] || board} · ${dtype} · ${shape}`;
}

// Read a JSON asset (e.g. data/workflow/index.json) through the ASSETS binding.
async function readAsset(env, path) {
  // Asset paths are resolved relative to the deployed site origin; the URL host
  // is irrelevant for env.ASSETS.fetch but must be well-formed.
  const res = await env.ASSETS.fetch(new Request(`https://assets.local/${path}`));
  if (!res.ok) throw new Error(`asset ${path} → ${res.status}`);
  return res.json();
}

// Map operation_name → average_duration_ns for one measurement file.
function durationMap(fileData) {
  const map = new Map();
  for (const r of fileData.results || []) {
    if (r.operation_name && Number.isFinite(r.average_duration_ns)) {
      map.set(r.operation_name, r.average_duration_ns);
    }
  }
  return map;
}

// Every operation present in both measurements, with its % change. Computed
// once per combo, then filtered per subscriber. change_percent < 0 means faster
// (improvement); > 0 means slower (regression).
export function computeChanges(latest, previous) {
  const latestMap = durationMap(latest);
  const prevMap = durationMap(previous);
  const changes = [];
  for (const [op, latestAvg] of latestMap) {
    const prevAvg = prevMap.get(op);
    if (prevAvg === undefined || prevAvg <= 0) continue;
    const pct = ((latestAvg - prevAvg) / prevAvg) * 100;
    changes.push({
      operation_name: op,
      previous_avg_ns: prevAvg,
      latest_avg_ns: latestAvg,
      change_percent: pct,
      change_type: pct < 0 ? 'improvement' : 'regression',
    });
  }
  return changes;
}

// Operations that had a timing in the previous measurement and have none in
// the latest one: the test failed or was dropped. That is worse news than a
// slowdown, and a percentage threshold can never catch it (there is no number
// to compare), so it is reported to everyone who watches degradations.
// Operations that never had a timing on this combo (unsupported ones) are not
// in `previous` either, so they are never listed.
export function computeLost(latest, previous) {
  const latestMap = durationMap(latest);
  const lost = [];
  for (const op of durationMap(previous).keys()) {
    if (!latestMap.has(op)) lost.push(op);
  }
  return lost.sort();
}

// An interrupted run (a shard that died part-way) records fewer results than
// tests: its counts do not add up. The index keeps such a file, and every
// operation it never reached would look like a lost timing, so lost timings
// are only reported for runs whose counts are consistent. An index entry
// without counts (older formats) is given the benefit of the doubt.
export function isInterruptedRun(meta) {
  const total = meta?.total_tests;
  const done = meta?.successful_tests + meta?.failed_tests;
  if (typeof total !== 'number' || !Number.isFinite(done)) return false;
  return total <= 0 || total !== done;
}

// Which of the precomputed changes cross THIS subscriber's thresholds.
export function opsForSubscriber(changes, sub) {
  const out = [];
  for (const c of changes) {
    if (c.change_type === 'improvement' && sub.improve_pct != null) {
      // improvement magnitude = how much faster, i.e. -change_percent
      if (-c.change_percent >= sub.improve_pct) out.push(c);
    } else if (c.change_type === 'regression' && sub.degrade_pct != null) {
      if (c.change_percent >= sub.degrade_pct) out.push(c);
    }
  }
  return out;
}

async function loadDelivered(db) {
  try {
    const parsed = JSON.parse((await getMeta(db, DELIVERED_KEY)) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {}; // unreadable record: worst case is one duplicate email
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Send one email, retrying transient failures. Returns the last result
// ({ ok, status, body }); a network error is reported as status 0.
async function sendWithRetry(env, message, sleep) {
  let result = { ok: false, status: 0, body: '' };
  for (let attempt = 1; attempt <= SEND_ATTEMPTS; attempt++) {
    try {
      result = await sendEmail(env, message);
    } catch (err) {
      result = { ok: false, status: 0, body: err && err.message ? err.message : String(err) };
    }
    const transient = result.status === 0 || result.status === 429 || result.status >= 500;
    if (result.ok || !transient || attempt === SEND_ATTEMPTS) break;
    const wait = result.retryAfter ? result.retryAfter * 1000 : 1000 * 2 ** (attempt - 1);
    await sleep(Math.min(wait, MAX_RETRY_WAIT_MS));
  }
  return result;
}

// Run the alert pass. Returns a small summary object for logging.
// `sleep` is injectable so tests don't wait out the retry back-off.
export async function runAlerts(env, { sleep = defaultSleep } = {}) {
  const index = await readAsset(env, INDEX_PATH);
  const combos = index && typeof index.combos === 'object' && index.combos ? index.combos : {};

  // 1. Find the combos with a new, not-yet-alerted measurement.
  const pending = [];
  for (const [combo, entry] of Object.entries(combos)) {
    const files = Array.isArray(entry?.files) ? entry.files : [];
    if (files.length < 2) continue; // nothing to compare against yet
    const [latestMeta, prevMeta] = files;
    const key = `${latestMeta.measurement_date}|${latestMeta.git_commit_id}`;
    if ((await getMeta(env.DB, LAST_KEY_PREFIX + combo)) === key) continue;
    pending.push({ combo, key, latestMeta, prevMeta });
  }

  if (pending.length === 0) {
    return { skipped: 'no new measurements', combos: Object.keys(combos).length };
  }

  // 2. Load each pending combo's two files and compute its changes. A combo
  //    whose files can't be read is left unmarked so the next run retries it;
  //    it must not block the alerts for the other combos.
  const groups = [];
  const unreadable = [];
  for (const p of pending) {
    try {
      const [latest, previous] = await Promise.all([
        readAsset(env, p.latestMeta.path),
        readAsset(env, p.prevMeta.path),
      ]);
      groups.push({
        combo: p.combo,
        key: p.key,
        label: comboLabel(p.combo),
        changes: computeChanges(latest, previous),
        lost: isInterruptedRun(p.latestMeta) ? [] : computeLost(latest, previous),
        meta: {
          measurement_date: p.latestMeta.measurement_date,
          previous_date: p.prevMeta.measurement_date,
          git_commit_id: p.latestMeta.git_commit_id,
        },
      });
    } catch (err) {
      unreadable.push(p.combo);
      console.error(`alerts: skipping ${p.combo}:`, err && err.message ? err.message : err);
    }
  }

  // 3. One email per subscriber, covering every combo that crossed their thresholds.
  const subscribers = groups.length ? await listConfirmed(env.DB) : [];
  let sent = 0;
  let failed = 0;
  let alreadySent = 0;

  // Keep only the delivered entries for measurements still pending in this run.
  const previous = groups.length ? await loadDelivered(env.DB) : {};
  const delivered = new Map();
  for (const g of groups) {
    const ids = previous[`${g.combo}|${g.key}`];
    delivered.set(g, new Set(Array.isArray(ids) ? ids : []));
  }

  for (const sub of subscribers) {
    const id = await emailHash(sub.email);
    const matching = groups
      .map((g) => ({
        group: g,
        combo: g.combo,
        label: g.label,
        meta: g.meta,
        ops: opsForSubscriber(g.changes, sub),
        lost: sub.degrade_pct != null ? g.lost : [],
      }))
      .filter((g) => g.ops.length > 0 || g.lost.length > 0);
    // Skip what this subscriber already received in an earlier, partly failed run.
    const subGroups = matching.filter((g) => !delivered.get(g.group).has(id));
    if (subGroups.length === 0) {
      if (matching.length > 0) alreadySent += 1;
      continue;
    }

    const unsubscribeUrl = `${env.SITE_URL}/api/unsubscribe?token=${sub.unsub_token}`;
    const { subject, html } = alertEmail({
      siteUrl: env.SITE_URL,
      unsubscribeUrl,
      subscriber: sub,
      groups: subGroups,
    });

    // A failure for one recipient (after retries) must not abort the rest.
    const res = await sendWithRetry(
      env,
      {
        to: sub.email,
        subject,
        html,
        // Lets mail clients show a native "Unsubscribe" button (RFC 8058);
        // the Worker accepts the one-click POST on the same URL.
        headers: {
          'List-Unsubscribe': `<${unsubscribeUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      },
      sleep
    );
    if (res.ok) {
      sent += 1;
      for (const g of subGroups) delivered.get(g.group).add(id);
    } else {
      failed += 1;
      console.error(`alert send failed: ${res.status} ${res.body}`);
    }
  }

  // Record the processed measurements only once every send has succeeded, so a
  // failure (e.g. Resend outage) lets the next cron retry the same data. Until
  // then, remember who already has the email so the retry reaches only the rest.
  if (failed === 0) {
    for (const g of groups) await setMeta(env.DB, LAST_KEY_PREFIX + g.combo, g.key);
    if (Object.keys(previous).length > 0) await deleteMeta(env.DB, DELIVERED_KEY);
  } else {
    const record = {};
    for (const g of groups) {
      if (delivered.get(g).size > 0) record[`${g.combo}|${g.key}`] = [...delivered.get(g)];
    }
    if (Object.keys(record).length > 0) await setMeta(env.DB, DELIVERED_KEY, JSON.stringify(record));
  }

  return {
    combos: groups.map((g) => g.combo),
    unreadable,
    subscribers: subscribers.length,
    changes: groups.reduce((n, g) => n + g.changes.length, 0),
    lost: groups.reduce((n, g) => n + g.lost.length, 0),
    sent,
    failed,
    alreadySent,
  };
}
