// Unit tests for the stale-data notice (src/utils/freshness.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { staleCombos, STALE_AFTER_HOURS } from '../src/utils/freshness.js';

const latest = (measurement_date) => ({ latest: { metadata: { measurement_date } } });
const HOUR = 3_600_000;

test('staleCombos reports only combos whose newest result is too old', () => {
  const measured = '2026-12-28T01:11:55.724491+05:30';
  const at = Date.parse(measured);
  const byCombo = {
    bf16_32x32: latest('2026-12-31T01:11:55.724491+05:30'),
    p100a_bf16_32x32: latest(measured),
  };
  const now = Date.parse('2026-12-31T09:00:00+05:30');
  assert.deepEqual(staleCombos(byCombo, now), [{ combo: 'p100a_bf16_32x32', date: '2026-12-28', ageDays: 3 }]);

  // Right at the limit is still fresh; just past it is stale.
  const one = { x: latest(measured) };
  assert.deepEqual(staleCombos(one, at + STALE_AFTER_HOURS * HOUR), []);
  assert.equal(staleCombos(one, at + STALE_AFTER_HOURS * HOUR + 1).length, 1);
  assert.equal(staleCombos(one, at + STALE_AFTER_HOURS * HOUR + 1)[0].ageDays, 1);
});

test('staleCombos keeps the dataset calendar day and skips what it cannot date', () => {
  const now = Date.parse('2027-01-10T00:00:00Z');
  const byCombo = {
    empty: { latest: null },
    noDate: { latest: { metadata: {} } },
    garbage: latest('not a date'),
    numeric: latest(20261231),
    // 20:00 UTC on the 30th, but the 31st on the dataset's own calendar.
    ist: latest('2026-12-31T01:30:00+05:30'),
  };
  assert.deepEqual(staleCombos(byCombo, now), [{ combo: 'ist', date: '2026-12-31', ageDays: 10 }]);
  assert.deepEqual(staleCombos(null, now), []);
  assert.deepEqual(staleCombos(undefined, now), []);
});
