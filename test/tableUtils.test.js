// Unit tests for the dashboard's pure table helpers (src/utils/tableUtils.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mapLimit,
  toCsv,
  resolveSortConfig,
  buildChartRows,
  maxSeriesPoints,
} from '../src/utils/tableUtils.js';

test('mapLimit keeps order and never exceeds the concurrency limit', async () => {
  let inFlight = 0;
  let peak = 0;
  const items = Array.from({ length: 25 }, (_, i) => i);
  const out = await mapLimit(items, 4, async (n) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, (n % 3) + 1));
    inFlight -= 1;
    return n * 2;
  });
  assert.deepEqual(out, items.map((n) => n * 2));
  assert.equal(peak, 4);
});

test('mapLimit handles an empty list and a limit larger than the list', async () => {
  assert.deepEqual(await mapLimit([], 8, async (x) => x), []);
  assert.deepEqual(await mapLimit([1, 2], 8, async (x) => x + 1), [2, 3]);
});

test('toCsv quotes every field, doubles embedded quotes and starts with a BOM', () => {
  const csv = toCsv(['Operation', 'Config'], [
    ['add', 'N150 · bf16 · 32²'],
    ['say "hi", ok', '12.5μs'],
    ['empty', null],
  ]);
  assert.equal(csv.charCodeAt(0), 0xfeff);
  assert.deepEqual(csv.slice(1).split('\r\n'), [
    '"Operation","Config"',
    '"add","N150 · bf16 · 32²"',
    '"say ""hi"", ok","12.5μs"',
    '"empty",""',
    '',
  ]);
});

test('resolveSortConfig falls back to the operation name for a column that is gone', () => {
  const dates = ['2026-12-26', '2026-12-27'];
  assert.deepEqual(resolveSortConfig({ key: '2026-12-27', direction: 'desc' }, dates), {
    key: '2026-12-27',
    direction: 'desc',
  });
  // Persisted from an earlier visit; that day is no longer loaded.
  assert.deepEqual(resolveSortConfig({ key: '2026-11-01', direction: 'desc' }, dates), {
    key: 'operation_name',
    direction: 'asc',
  });
  assert.deepEqual(resolveSortConfig({ key: 'operation_name', direction: 'desc' }, dates), {
    key: 'operation_name',
    direction: 'desc',
  });
  // Corrupt localStorage values must not break sorting.
  for (const bad of [null, 'x', 42, {}, { key: 7 }]) {
    assert.deepEqual(resolveSortConfig(bad, dates), { key: 'operation_name', direction: 'asc' });
  }
});

test('buildChartRows gives one row per day with a value per series, null where missing', () => {
  const cols = [
    { date: '2026-12-25', commitId: 'aaaaaaaa' },
    { date: '2026-12-26', commitId: 'bbbbbbbb' },
    { date: '2026-12-27', commitId: 'cccccccc' },
  ];
  const series = [
    {
      key: 'bf16_32x32',
      dailyPerformance: {
        '2026-12-25': { duration_ns: 1000 },
        '2026-12-26': null, // the combo ran, this op did not
        '2026-12-27': { duration_ns: 3000 },
      },
    },
    { key: 'p100a_bf16_32x32', dailyPerformance: { '2026-12-27': { duration_ns: 500 } } },
  ];
  const rows = buildChartRows(cols, series, (ns) => ns / 1000);
  assert.deepEqual(rows, [
    { date: '2026-12-25', commitId: 'aaaaaaaa', bf16_32x32: 1, p100a_bf16_32x32: null },
    // 2026-12-26 has no value in any series, so it is not plotted at all
    { date: '2026-12-27', commitId: 'cccccccc', bf16_32x32: 3, p100a_bf16_32x32: 0.5 },
  ]);
  assert.equal(maxSeriesPoints(rows, series), 2);
  assert.equal(maxSeriesPoints(rows, [series[1]]), 1);
  assert.equal(maxSeriesPoints([], series), 0);
});

test('calculateSummaryStats exposes the tests that produced no timing', async () => {
  const { calculateSummaryStats } = await import('../src/utils/dataLoader.js');
  const latest = (metadata) => ({
    latest: {
      metadata: { total_tests: 3, successful_tests: 2, failed_tests: 1, ...metadata },
      results: [
        { operation_name: 'add', average_duration_ns: 10 },
        { operation_name: 'exp', average_duration_ns: 20 },
      ],
    },
  });
  assert.deepEqual(
    calculateSummaryStats(latest({ failed_test_names: ['test_softcap', 7] })).failedTestNames,
    ['test_softcap']
  );
  // Older result files have no failed_test_names at all.
  assert.deepEqual(calculateSummaryStats(latest({})).failedTestNames, []);
});
