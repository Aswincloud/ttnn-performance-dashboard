// Daily alert engine. For every combo (board × dtype × shape) in the workflow
// index, read its two newest measurements, compute per-operation % change, then
// send each confirmed subscriber ONE tailored email containing only the ops
// that crossed their own improvement / degradation thresholds.

import { listConfirmed, getMeta, setMeta } from './db.js';
import { sendEmail, alertEmail } from './email.js';

// Written nightly by generate_workflow_index.py; the same file the dashboard
// reads. (The legacy data/index.json stopped being updated when the pipeline
// moved to data/workflow/, so reading it made every run a no-op.)
const INDEX_PATH = 'data/workflow/index.json';

// Idempotency is tracked per combo, so a combo whose data lands late (or is
// re-run) alerts on its own without re-sending the combos already processed.
const LAST_KEY_PREFIX = 'last_alert_key:';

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

// Run the alert pass. Returns a small summary object for logging.
export async function runAlerts(env) {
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

  for (const sub of subscribers) {
    const subGroups = groups
      .map((g) => ({ label: g.label, meta: g.meta, ops: opsForSubscriber(g.changes, sub) }))
      .filter((g) => g.ops.length > 0);
    if (subGroups.length === 0) continue;

    const unsubscribeUrl = `${env.SITE_URL}/api/unsubscribe?token=${sub.unsub_token}`;
    const { subject, html } = alertEmail({
      siteUrl: env.SITE_URL,
      unsubscribeUrl,
      subscriber: sub,
      groups: subGroups,
    });

    try {
      const res = await sendEmail(env, {
        to: sub.email,
        subject,
        html,
        // Lets mail clients show a native "Unsubscribe" button (RFC 8058);
        // the Worker accepts the one-click POST on the same URL.
        headers: {
          'List-Unsubscribe': `<${unsubscribeUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      });
      if (res.ok) sent += 1;
      else {
        failed += 1;
        console.error(`alert send failed: ${res.status} ${res.body}`);
      }
    } catch (err) {
      // A network error for one recipient must not abort the rest of the run.
      failed += 1;
      console.error('alert send error:', err && err.message ? err.message : err);
    }
  }

  // Record the processed measurements only after attempting sends, so a failure
  // (e.g. Resend outage) lets the next cron retry the same data.
  if (failed === 0) {
    for (const g of groups) await setMeta(env.DB, LAST_KEY_PREFIX + g.combo, g.key);
  }

  return {
    combos: groups.map((g) => g.combo),
    unreadable,
    subscribers: subscribers.length,
    changes: groups.reduce((n, g) => n + g.changes.length, 0),
    sent,
    failed,
  };
}
