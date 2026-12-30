// Thin D1 helpers for the subscribers + meta tables (see migrations/0001_init.sql).
// env.DB is the D1 binding declared in wrangler.toml.

// 128-bit URL-safe random token for confirm / unsubscribe links.
export function newToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

// Create a pending (unconfirmed) subscriber, or start a threshold change for an
// existing one. Returns { confirmToken, alreadyConfirmed }.
//
// The caller of /api/subscribe is unauthenticated, so nothing about a CONFIRMED
// subscription may change on their say-so alone: for a confirmed address we only
// mint a fresh confirm token (stored in the otherwise-unused confirm_token
// column) and leave the thresholds untouched. The requested thresholds travel in
// the emailed link and are applied by confirmByToken once the owner clicks it.
// Re-subscribing an unconfirmed address refreshes its thresholds and rotates its
// confirm token.
export async function upsertSubscriber(db, { email, improve_pct, degrade_pct }) {
  const existing = await db
    .prepare('SELECT id, confirmed FROM subscribers WHERE email = ?')
    .bind(email)
    .first();

  const now = new Date().toISOString();
  const confirmToken = newToken();

  if (existing && existing.confirmed === 1) {
    await db
      .prepare('UPDATE subscribers SET confirm_token = ? WHERE id = ?')
      .bind(confirmToken, existing.id)
      .run();
    return { confirmToken, alreadyConfirmed: true };
  }

  if (existing) {
    // Unconfirmed row exists — refresh thresholds + token, keep unsub_token.
    await db
      .prepare(
        'UPDATE subscribers SET improve_pct = ?, degrade_pct = ?, confirm_token = ?, created_at = ? WHERE id = ?'
      )
      .bind(improve_pct, degrade_pct, confirmToken, now, existing.id)
      .run();
  } else {
    await db
      .prepare(
        `INSERT INTO subscribers (email, improve_pct, degrade_pct, confirmed, confirm_token, unsub_token, created_at)
         VALUES (?, ?, ?, 0, ?, ?, ?)`
      )
      .bind(email, improve_pct, degrade_pct, confirmToken, newToken(), now)
      .run();
  }

  return { confirmToken, alreadyConfirmed: false };
}

// How long the link in a "confirm your subscription" email stays usable. A
// link that is never clicked should not sit in a mailbox as a working
// credential forever; asking again (the form) issues a fresh one.
export const CONFIRM_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// Has a PENDING row's confirm link lapsed? `created_at` is refreshed every time
// a confirmation email is (re)issued for an unconfirmed address. An unreadable
// timestamp is treated as not expired rather than locking the address out.
function pendingLinkExpired(row, now = Date.now()) {
  if (row.confirmed === 1) return false;
  const issued = Date.parse(row.created_at);
  return Number.isFinite(issued) && now - issued > CONFIRM_LINK_TTL_MS;
}

// Redeem a confirm token. Two cases, told apart by the row's current state:
//   - pending row   → flip it to confirmed (thresholds are already on the row);
//   - confirmed row → the token authorises a threshold change; apply
//                     `newThresholds` ({ improve_pct, degrade_pct }) if given.
// Returns { email, improve_pct, degrade_pct, unsub_token, updated } on success
// (`updated` is true for the threshold-change case), or null if the token
// didn't match a row.
export async function confirmByToken(db, token, newThresholds = null) {
  if (!token) return null;
  const row = await db
    .prepare(
      'SELECT id, email, improve_pct, degrade_pct, unsub_token, confirmed, created_at FROM subscribers WHERE confirm_token = ?'
    )
    .bind(token)
    .first();
  if (!row || pendingLinkExpired(row)) return null;

  const { confirmed, created_at: _issuedAt, ...subscriber } = row;

  // Both updates are conditional on the token still being present, so a
  // double-clicked link can't be redeemed twice. Only the request whose UPDATE
  // actually changed a row "wins" — the loser sees changes === 0 and is treated
  // as already-used. This is what prevents duplicate admin notifications.
  if (confirmed === 1) {
    const improve = newThresholds ? newThresholds.improve_pct : row.improve_pct;
    const degrade = newThresholds ? newThresholds.degrade_pct : row.degrade_pct;
    const res = await db
      .prepare(
        'UPDATE subscribers SET improve_pct = ?, degrade_pct = ?, confirm_token = NULL WHERE confirm_token = ?'
      )
      .bind(improve, degrade, token)
      .run();
    if ((res.meta?.changes ?? 0) === 0) return null;
    return { ...subscriber, improve_pct: improve, degrade_pct: degrade, updated: true };
  }

  const res = await db
    .prepare(
      'UPDATE subscribers SET confirmed = 1, confirm_token = NULL, confirmed_at = ? WHERE confirm_token = ?'
    )
    .bind(new Date().toISOString(), token)
    .run();
  if ((res.meta?.changes ?? 0) === 0) return null;
  return { ...subscriber, updated: false };
}

// Read-only token checks for the confirm / unsubscribe landing pages, which must
// not change anything on a plain GET (mail scanners pre-open links).
export async function hasConfirmToken(db, token) {
  if (!token) return null;
  const row = await db
    .prepare('SELECT confirmed, created_at FROM subscribers WHERE confirm_token = ?')
    .bind(token)
    .first();
  if (!row || pendingLinkExpired(row)) return null;
  return { confirmed: row.confirmed === 1 };
}

export async function hasUnsubToken(db, token) {
  if (!token) return false;
  const row = await db.prepare('SELECT id FROM subscribers WHERE unsub_token = ?').bind(token).first();
  return !!row;
}

// Delete a subscriber by unsubscribe token. Returns the deleted row
// { email, improve_pct, degrade_pct, confirmed } if one matched, else null.
export async function deleteByUnsubToken(db, token) {
  if (!token) return null;
  const row = await db
    .prepare(
      'SELECT email, improve_pct, degrade_pct, confirmed FROM subscribers WHERE unsub_token = ?'
    )
    .bind(token)
    .first();
  if (!row) return null;

  // Only the request whose DELETE actually removed the row "wins"; a concurrent
  // second call sees changes === 0 and returns null, so the "unsubscribed"
  // admin notification fires at most once.
  const res = await db
    .prepare('DELETE FROM subscribers WHERE unsub_token = ?')
    .bind(token)
    .run();
  if ((res.meta?.changes ?? 0) === 0) return null;
  return row;
}

// Count of confirmed subscribers (for the admin heads-up).
export async function countConfirmed(db) {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM subscribers WHERE confirmed = 1')
    .first();
  return row ? row.n : 0;
}

// All subscribers (confirmed + pending) for the read-only admin view. Excludes
// tokens — the admin view never needs them and they shouldn't leave the DB.
export async function listAllSubscribers(db) {
  const res = await db
    .prepare(
      `SELECT email, improve_pct, degrade_pct, confirmed, created_at, confirmed_at
       FROM subscribers
       ORDER BY confirmed DESC, created_at DESC`
    )
    .all();
  return res.results ?? [];
}

// Admin: delete a subscriber by email. Returns true if a row was removed.
export async function deleteByEmail(db, email) {
  const res = await db.prepare('DELETE FROM subscribers WHERE email = ?').bind(email).run();
  return (res.meta?.changes ?? 0) > 0;
}

// Admin: update a subscriber's thresholds by email. NULL clears a direction.
// Returns true if a row was updated.
export async function updateThresholdsByEmail(db, email, improve_pct, degrade_pct) {
  const res = await db
    .prepare('UPDATE subscribers SET improve_pct = ?, degrade_pct = ? WHERE email = ?')
    .bind(improve_pct, degrade_pct, email)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

// All confirmed subscribers, for the daily alert run.
export async function listConfirmed(db) {
  const res = await db
    .prepare(
      'SELECT email, improve_pct, degrade_pct, unsub_token FROM subscribers WHERE confirmed = 1'
    )
    .all();
  return res.results ?? [];
}

export async function getMeta(db, key) {
  const row = await db.prepare('SELECT value FROM meta WHERE key = ?').bind(key).first();
  return row ? row.value : null;
}

// Stable, non-reversible id for an address, for bookkeeping rows in `meta`
// (so that table never holds a second copy of anyone's email).
export async function emailHash(email) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email));
  return [...new Uint8Array(digest)]
    .slice(0, 12)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// Delete the `meta` rows whose key starts with `prefix` and whose value (an ISO
// timestamp) is older than `beforeIso`. The prefix is matched as a key range
// rather than with LIKE, so `_` in a prefix is not treated as a wildcard.
export async function pruneMetaBefore(db, prefix, beforeIso) {
  const end = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
  await db
    .prepare('DELETE FROM meta WHERE key >= ? AND key < ? AND value < ?')
    .bind(prefix, end, beforeIso)
    .run();
}

export async function deleteMeta(db, key) {
  await db.prepare('DELETE FROM meta WHERE key = ?').bind(key).run();
}

export async function setMeta(db, key, value) {
  await db
    .prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    )
    .bind(key, value)
    .run();
}
