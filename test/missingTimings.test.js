import { test } from 'node:test';
import assert from 'node:assert/strict';
import { missingTimings, isSupported } from '../src/utils/missingTimings.js';

const run = (failed, extra = {}) => ({
  latest: {
    metadata: {
      measurement_date: '2026-12-28T09:40:00+05:30',
      failed_test_names: failed,
      failed_tests: failed.length,
      ...extra,
    },
  },
});

test('operations a combo does not support never raise a warning', () => {
  const known = ['test_situ_glu', 'test_softcap'];
  for (const combo of ['bf16_32x32', 'bf16_256x256', 'fp32_32x32', 'fp32_256x256', 'p100a_fp32_32x32', 'p100a_fp32_256x256']) {
    assert.deepEqual(missingTimings({ [combo]: run(known) }), [], combo);
  }
});

test('the same operations DO raise one where they are supported', () => {
  assert.equal(isSupported('softcap', 'p100a_bf16_32x32'), true);
  assert.deepEqual(missingTimings({ p100a_bf16_32x32: run(['test_softcap']) }), [
    { combo: 'p100a_bf16_32x32', date: '2026-12-28', count: 1, operations: ['softcap'] },
  ]);
});

test('a supported operation is reported, without the unsupported ones around it', () => {
  assert.deepEqual(
    missingTimings({
      bf16_32x32: run(['test_situ_glu', 'test_softcap', 'test_exp']),
      fp32_32x32: run(['test_situ_glu', 'test_softcap']),
    }),
    [{ combo: 'bf16_32x32', date: '2026-12-28', count: 1, operations: ['exp'] }]
  );
});

test('failures recorded without names are counted, not hidden; bad input is ignored', () => {
  assert.deepEqual(missingTimings({ bf16_32x32: run([], { failed_test_names: undefined, failed_tests: 3 }) }), [
    { combo: 'bf16_32x32', date: '2026-12-28', count: 3, operations: [] },
  ]);
  assert.deepEqual(missingTimings({ bf16_32x32: { latest: null }, fp32_32x32: run([]) }), []);
  assert.deepEqual(missingTimings(undefined), []);
});
