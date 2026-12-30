// Unit tests for the dashboard's pure table helpers (src/utils/tableUtils.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mapLimit,
  toCsv,
  resolveSortConfig,
  buildChartRows,
  maxSeriesPoints,
  compareDurations,
  parseStored,
  slimDay,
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

test('latestDayChanges reports every compared combo, biggest change first', async () => {
  const { latestDayChanges } = await import('../src/utils/tableUtils.js');
  const day = (prev, latest) => ({
    '2026-12-26': prev == null ? null : { duration_ns: prev },
    '2026-12-27': latest == null ? null : { duration_ns: latest },
  });
  const ops = [
    {
      operation_name: 'add',
      series: [
        { combo: 'bf16_32x32', dailyPerformance: day(1000, 1020) }, // +2%: below threshold
        { combo: 'p100a_bf16_32x32', dailyPerformance: day(1000, 1300) }, // +30% on the second combo only
      ],
    },
    {
      operation_name: 'exp',
      series: [
        { combo: 'bf16_32x32', dailyPerformance: day(1000, 900) }, // -10%
        { combo: 'p100a_bf16_32x32', dailyPerformance: day(1000, 1050) }, // +5%: inclusive
      ],
    },
    {
      operation_name: 'gone',
      series: [
        { combo: 'bf16_32x32', dailyPerformance: day(1000, null) }, // no timing today
        { combo: 'p100a_bf16_32x32', dailyPerformance: day(0, 500) }, // zero baseline
      ],
    },
  ];
  const { regressions, improvements } = latestDayChanges(ops, '2026-12-27', '2026-12-26', 5);
  assert.deepEqual(
    regressions.map((c) => [c.name, c.combo, Math.round(c.pct)]),
    [
      ['add', 'p100a_bf16_32x32', 30],
      ['exp', 'p100a_bf16_32x32', 5],
    ]
  );
  assert.deepEqual(improvements.map((c) => [c.name, c.combo, Math.round(c.pct)]), [['exp', 'bf16_32x32', -10]]);
  assert.deepEqual(latestDayChanges(ops, '2026-12-27', '2026-12-26', 50), { regressions: [], improvements: [] });
});

test('compareDurations puts missing timings last in both directions', () => {
  const sort = (values, direction) => [...values].sort((a, b) => compareDurations(a, b, direction));
  const values = [300, undefined, 100, null, 200, 0, NaN];
  assert.deepEqual(sort(values, 'asc').slice(0, 3), [100, 200, 300]);
  assert.deepEqual(sort(values, 'desc').slice(0, 3), [300, 200, 100]);
  for (const direction of ['asc', 'desc']) {
    for (const v of sort(values, direction).slice(3)) assert.ok(!(v > 0), `${v} should sort last`);
  }
  assert.equal(compareDurations(undefined, null, 'desc'), 0);
});

test('parseStored falls back on missing, unparseable or invalid values', () => {
  const isUnit = (v) => ['ns', 'ms'].includes(v);
  assert.equal(parseStored(null, 'ns', isUnit), 'ns');
  assert.equal(parseStored('"ms"', 'ns', isUnit), 'ms');
  assert.equal(parseStored('"parsecs"', 'ns', isUnit), 'ns');
  assert.equal(parseStored('{not json', 'ns', isUnit), 'ns');
  assert.deepEqual(parseStored('"Unary"', ['Unary'], Array.isArray), ['Unary']);
  assert.deepEqual(parseStored('{"a":1}', null), { a: 1 }); // no validator: any JSON
});

test('slimDay keeps what the table reads and rejects files of the wrong shape', () => {
  const metadata = { measurement_date: '2026-12-31T01:11:55+05:30', git_commit_id: 'abc' };
  const row = {
    test_name: 'test_abs', operation_name: 'abs', runs: [1, 2, 3], successful_runs: 3,
    average_duration_ns: 2, std_deviation_ns: 1, min_duration_ns: 1, max_duration_ns: 3, timestamp: 'x',
  };
  const slim = slimDay({ metadata, results: [row, null, 'junk', { average_duration_ns: 5 }] });
  assert.equal(slim.metadata, metadata);
  // The unreadable rows are dropped, the good one loses its bulk.
  assert.deepEqual(slim.results, [
    { operation_name: 'abs', average_duration_ns: 2, successful_runs: 3, test_name: 'test_abs' },
  ]);
  for (const bad of [null, undefined, {}, [], { metadata }, { results: [] }, { metadata: {}, results: [] },
    { metadata: { measurement_date: 20261231 }, results: [] }, { metadata, results: 'nope' }]) {
    assert.equal(slimDay(bad), null);
  }
});
