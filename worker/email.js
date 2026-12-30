// Resend transactional email + HTML builders. Mirrors the look of the old
// check_perf_changes.py format_email_body, adapted for per-subscriber alerts
// with double opt-in confirmation and unsubscribe links.

const RESEND_URL = 'https://api.resend.com/emails';

// Low-level send. Returns { ok, status, body, retryAfter } — retryAfter is the
// provider's Retry-After in seconds (null when absent or not a number).
// `headers` is optional extra SMTP headers (e.g. List-Unsubscribe).
export async function sendEmail(env, { to, subject, html, headers }) {
  const from = env.FROM_EMAIL || 'TTNN Alerts <onboarding@resend.dev>';
  const res = await fetch(RESEND_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from, to: [to], subject, html, ...(headers ? { headers } : {}) }),
  });
  const body = await res.text();
  const retryAfter = Number(res.headers.get('Retry-After'));
  return {
    ok: res.ok,
    status: res.status,
    body,
    retryAfter: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null,
  };
}

const esc = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const SHELL_STYLE = `
  body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
  .header { background-color: #e7f1ff; padding: 20px; border-radius: 5px; margin-bottom: 20px; }
  .summary { background-color: #f8f9fa; padding: 15px; border-radius: 5px; margin-bottom: 20px; }
  .operation { border-left: 4px solid #dc3545; padding: 10px; margin: 10px 0; background-color: #fff; }
  .operation.improvement { border-left-color: #28a745; }
  .regression { color: #dc3545; font-weight: bold; }
  .improvement { color: #28a745; font-weight: bold; }
  .metric { font-family: monospace; background-color: #f8f9fa; padding: 2px 6px; border-radius: 3px; }
  table { border-collapse: collapse; width: 100%; margin: 10px 0; }
  th, td { border: 1px solid #ddd; padding: 8px; text-align: left; }
  th { background-color: #f8f9fa; }
  .btn { display: inline-block; background: #2563eb; color: #fff; text-decoration: none; padding: 10px 18px; border-radius: 6px; font-weight: bold; }
  .muted { color: #6c757d; font-size: 12px; }
  a.unsub { color: #6c757d; }
`;

function page(inner) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${SHELL_STYLE}</style></head><body>${inner}</body></html>`;
}

// "Confirm your subscription" email (double opt-in). With `update: true` the
// address is already subscribed and the link applies new thresholds instead.
export function confirmationEmail({ siteUrl, confirmUrl, improve_pct, degrade_pct, update = false }) {
  const watching = [];
  if (improve_pct != null) watching.push(`improvements ≥ <strong>${esc(improve_pct)}%</strong>`);
  if (degrade_pct != null) watching.push(`degradations ≥ <strong>${esc(degrade_pct)}%</strong>`);

  const heading = update
    ? 'Confirm your new TTNN alert thresholds'
    : 'Confirm your TTNN performance alerts';
  const intro = update
    ? `You (or someone using this address) asked to change the thresholds of your TTNN
       eltwise performance alerts.`
    : `You (or someone using this address) asked to be alerted about TTNN eltwise
       performance changes.`;
  const ignore = update
    ? `If you didn't request this, just ignore this email — your current alert
       settings stay as they are.`
    : `If you didn't request this, just ignore this email — no alerts are sent
       until you confirm.`;

  const html = page(`
    <div class="header">
      <h2>${heading}</h2>
      <p>${intro}</p>
    </div>
    <p>${update ? 'After you confirm, you' : 'You'}'ll be notified about: ${watching.join(' and ')}.</p>
    <p style="margin: 24px 0;">
      <a href="${esc(confirmUrl)}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:6px;font-weight:bold;font-family:Arial,sans-serif;">${update ? 'Apply new thresholds' : 'Confirm subscription'}</a>
    </p>
    <p class="muted">${ignore} Or paste this link into your browser:<br>
       <a href="${esc(confirmUrl)}">${esc(confirmUrl)}</a></p>
    <hr>
    <p class="muted">TTNN Performance Dashboard · <a href="${esc(siteUrl)}">${esc(siteUrl)}</a></p>
  `);

  return { subject: heading, html };
}

// Internal heads-up to the admin on a subscriber lifecycle event.
// event is 'pending' | 'confirmed' | 'unsubscribed':
//   pending     — someone submitted the form but hasn't confirmed yet. Rate
//                 limited per IP upstream, so this can't be infinitely spammed.
//   confirmed   — clicked the confirmation link (token-backed).
//   unsubscribed— clicked the unsubscribe link (token-backed).
const EVENT_META = {
  pending: { heading: '✉️ Signup started (unconfirmed)', verb: 'entered their email but has not confirmed yet', bg: '#fff8e1' },
  confirmed: { heading: '🔔 New alert subscriber', verb: 'confirmed their subscription', bg: '' },
  unsubscribed: { heading: '👋 Subscriber unsubscribed', verb: 'unsubscribed', bg: '#fdecea' },
};

export function adminNotificationEmail({ siteUrl, event, subscriber, totalConfirmed }) {
  const m = EVENT_META[event] || EVENT_META.pending;
  const watching = [];
  if (subscriber.improve_pct != null) watching.push(`improvement ≥ ${esc(subscriber.improve_pct)}%`);
  if (subscriber.degrade_pct != null) watching.push(`degradation ≥ ${esc(subscriber.degrade_pct)}%`);

  const html = page(`
    <div class="header" ${m.bg ? `style="background-color:${m.bg};"` : ''}>
      <h2>${m.heading}</h2>
      <p><strong>${esc(subscriber.email)}</strong> ${m.verb}.</p>
    </div>
    <table>
      <tr><th>Email</th><td>${esc(subscriber.email)}</td></tr>
      ${watching.length ? `<tr><th>Thresholds</th><td>${watching.join(', ')}</td></tr>` : ''}
      <tr><th>Confirmed subscribers now</th><td>${esc(totalConfirmed)}</td></tr>
    </table>
    <hr>
    <p class="muted">Automated notice from the
       <a href="${esc(siteUrl)}">TTNN Performance Dashboard</a>.</p>
  `);

  const subjects = {
    pending: `TTNN signup started (unconfirmed): ${subscriber.email}`,
    confirmed: `New TTNN alert subscriber: ${subscriber.email}`,
    unsubscribed: `TTNN alert unsubscribe: ${subscriber.email}`,
  };
  return { subject: subjects[event] || subjects.pending, html };
}

// "2026-12-23T01:14:02.309076+05:30" → "2026-12-23" (the dataset's own
// calendar day, as shown on the dashboard).
const day = (iso) => (typeof iso === 'string' && iso ? iso.slice(0, 10) : 'unknown');

// Dashboard link for one combo, optionally opening one operation's trend chart.
// Same query format the dashboard reads (src/utils/deepLink.js). Returns null
// when the combo is unknown, so callers fall back to plain text.
function dashboardLink(siteUrl, combo, op = null) {
  if (!siteUrl || !combo) return null;
  const params = new URLSearchParams({ combos: String(combo) });
  if (op) params.set('op', String(op));
  return `${String(siteUrl).replace(/\/$/, '')}/?${params}`;
}

function opBlock(op, link = null) {
  const improvement = op.change_type === 'improvement';
  const sign = op.change_percent > 0 ? '+' : '';
  const diffNs = op.latest_avg_ns - op.previous_avg_ns;
  return `
    <div class="operation ${improvement ? 'improvement' : ''}">
      <p style="margin:0;font-weight:bold;">${
        link
          ? `<a href="${esc(link)}" style="color:#1d4ed8;" title="Open the trend chart">${esc(op.operation_name)}</a>`
          : esc(op.operation_name)
      }</p>
      <p class="${improvement ? 'improvement' : 'regression'}">
        Change: ${sign}${op.change_percent.toFixed(2)}% ${improvement ? '(faster)' : '(slower)'}
      </p>
      <table>
        <tr><th>Metric</th><th>Previous</th><th>Latest</th><th>Difference</th></tr>
        <tr>
          <td>Average Duration (ns)</td>
          <td class="metric">${op.previous_avg_ns.toFixed(2)}</td>
          <td class="metric">${op.latest_avg_ns.toFixed(2)}</td>
          <td class="metric">${diffNs.toFixed(2)}</td>
        </tr>
      </table>
    </div>`;
}

// Keep alert emails a sane size (mail clients clip very large messages): list at
// most this many operations in total, biggest changes first, and say how many
// were left out.
export const MAX_OPS_PER_EMAIL = 60;

// Longest list of "no timing" operation names spelled out per combo.
export const MAX_LOST_PER_GROUP = 30;

// Tailored alert email for one subscriber: only the ops that crossed THEIR
// thresholds, grouped by combo (board · dtype · shape) and split into
// degradations and improvements, with an unsubscribe link.
//
// groups: [{ label, combo?, meta: { measurement_date, previous_date, git_commit_id }, ops, lost? }]
// `lost` lists operations that had a timing in the previous run and none in the
// latest (names only: there is no number to show).
// With `combo` (the combo key, e.g. "p100a_bf16_32x32") each operation name and
// the group heading link to that view on the dashboard.
export function alertEmail({ siteUrl, unsubscribeUrl, subscriber, groups }) {
  const byMagnitude = (a, b) => Math.abs(b.change_percent) - Math.abs(a.change_percent);
  const all = groups.flatMap((g) => g.ops);
  const total = all.length;
  const regressionCount = all.filter((o) => o.change_type === 'regression').length;
  const improvementCount = total - regressionCount;
  const lostCount = groups.reduce((n, g) => n + (g.lost ? g.lost.length : 0), 0);

  // Global cut-off: the smallest |change| that still makes the list.
  const shown = new Set([...all].sort(byMagnitude).slice(0, MAX_OPS_PER_EMAIL));
  const omitted = total - shown.size;

  const watchParts = [];
  if (subscriber.improve_pct != null) watchParts.push(`improvements ≥ ${subscriber.improve_pct}%`);
  if (subscriber.degrade_pct != null) watchParts.push(`degradations ≥ ${subscriber.degrade_pct}%`);

  let body = `
    <div class="header">
      <h2>TTNN Performance Alert</h2>
      <p>${total} operation(s) crossed your thresholds (${esc(watchParts.join(', '))}).${
        lostCount ? ` ${lostCount} operation(s) that had a timing in the previous run produced none in the latest.` : ''
      }</p>
    </div>
    <div class="summary">
      <table>
        <tr><th>Metric</th><th>Count</th></tr>
        <tr style="background-color:#f8d7da;"><td>Degradations (slower)</td><td><strong>${regressionCount}</strong></td></tr>
        <tr style="background-color:#d4edda;"><td>Improvements (faster)</td><td><strong>${improvementCount}</strong></td></tr>${
          lostCount
            ? `
        <tr style="background-color:#fff3cd;"><td>No timing in the latest run</td><td><strong>${lostCount}</strong></td></tr>`
            : ''
        }
      </table>
    </div>`;

  for (const g of groups) {
    const ops = g.ops.filter((o) => shown.has(o)).sort(byMagnitude);
    const lost = g.lost || [];
    if (ops.length === 0 && lost.length === 0) continue;
    const regressions = ops.filter((o) => o.change_type === 'regression');
    const improvements = ops.filter((o) => o.change_type === 'improvement');
    const commit = String(g.meta.git_commit_id || 'unknown').slice(0, 8);
    const comboLink = dashboardLink(siteUrl, g.combo);
    const block = (op) => opBlock(op, dashboardLink(siteUrl, g.combo, op.operation_name));

    body += `
    <h3 style="border-bottom:2px solid #e7f1ff;padding-bottom:4px;">${esc(g.label)}</h3>
    <p class="muted">
      <strong>Latest:</strong> ${esc(day(g.meta.measurement_date))} ·
      <strong>Previous:</strong> ${esc(day(g.meta.previous_date))} ·
      <strong>tt-metal commit:</strong> <code>${esc(commit)}</code>${
        comboLink ? ` · <a href="${esc(comboLink)}">Open on the dashboard</a>` : ''
      }
    </p>`;
    if (regressions.length) {
      body += `<h4 style="color:#dc3545;">⬇️ Degradations (slower)</h4>${regressions.map(block).join('')}`;
    }
    if (improvements.length) {
      body += `<h4 style="color:#28a745;">⬆️ Improvements (faster)</h4>${improvements.map(block).join('')}`;
    }
    if (lost.length) {
      const names = lost.slice(0, MAX_LOST_PER_GROUP).map((name) => {
        const link = dashboardLink(siteUrl, g.combo, name);
        return link ? `<a href="${esc(link)}" style="color:#1d4ed8;">${esc(name)}</a>` : esc(name);
      });
      const more = lost.length - names.length;
      body += `<h4 style="color:#856404;">⚠️ No timing in the latest run</h4>
      <p>These ran in the previous measurement and produced no timing in the latest one (the test failed or was removed):</p>
      <p class="metric">${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}</p>`;
    }
  }

  if (omitted > 0) {
    body += `<p><em>…and ${omitted} smaller change(s) not listed. See the
      <a href="${esc(siteUrl)}">dashboard</a> for the full picture.</em></p>`;
  }

  body += `
    <hr>
    <p class="muted">
      Automated alert from the <a href="${esc(siteUrl)}">TTNN Performance Dashboard</a>.<br>
      <a class="unsub" href="${esc(unsubscribeUrl)}">Unsubscribe</a> from these alerts.
    </p>`;

  // The subject leads with whichever kind of news there is.
  const subjectParts = [];
  if (total > 0 || lostCount === 0) subjectParts.push(`${total} operation(s) crossed your thresholds`);
  if (lostCount > 0) subjectParts.push(`${lostCount} produced no timing`);
  const subject = `TTNN Performance Alert: ${subjectParts.join(', ')}`;
  return { subject, html: page(body) };
}
