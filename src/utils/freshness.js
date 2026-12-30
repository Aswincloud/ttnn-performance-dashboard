// Is the newest result of each compared combo actually recent? Pure, so it is
// unit-tested under `node --test`.
//
// The pipeline runs nightly, so a healthy combo is never much more than a day
// old. When a night is missed (runner down, tt-metal build broken) the
// dashboard keeps showing the last good run, and without a notice it reads as
// "nothing changed last night".

// A run lands about once every 24 h; allow half a day of slack on top before
// calling a combo stale.
export const STALE_AFTER_HOURS = 36;

// `byCombo`: { [combo]: { latest: <result file> | null } }, `now`: ms epoch.
// Returns one entry per combo whose newest result is older than the limit:
//   { combo, date: 'YYYY-MM-DD', ageDays }
// Combos with no result at all, or an unreadable date, are skipped: they have
// their own empty state.
export function staleCombos(byCombo, now, maxAgeHours = STALE_AFTER_HOURS) {
  const out = [];
  for (const [combo, info] of Object.entries(byCombo || {})) {
    const measured = info?.latest?.metadata?.measurement_date;
    if (typeof measured !== 'string') continue;
    const at = Date.parse(measured);
    if (!Number.isFinite(at)) continue;
    const ageHours = (now - at) / 3_600_000;
    if (ageHours <= maxAgeHours) continue;
    out.push({ combo, date: measured.slice(0, 10), ageDays: Math.floor(ageHours / 24) });
  }
  return out;
}
