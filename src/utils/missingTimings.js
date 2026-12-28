// Which tests SHOULD have produced a timing in the latest run but did not.
// Pure, so it is unit-tested under `node --test`.

// Operations tt-metal itself refuses to run on some configurations. They have no
// timing there by design, so they are not worth a warning.
//   softcap  — TT_FATALs unless Blackhole, and unless bf16/bf8 (no fp32 path):
//              ttnn/cpp/ttnn/operations/eltwise/unary/device/unary_device_operation.cpp
//   situ_glu — composed from softcap, so it inherits both limits.
// Listed as the combos that DO work. If tt-metal adds support for another one,
// add it here: until then a failure on that combo is treated as expected.
const SUPPORTED_ONLY_ON = {
  softcap: ['p100a_bf16_32x32', 'p100a_bf16_256x256'],
  situ_glu: ['p100a_bf16_32x32', 'p100a_bf16_256x256'],
};

export function isSupported(operation, combo) {
  const only = SUPPORTED_ONLY_ON[operation];
  return !only || only.includes(combo);
}

// `byCombo`: { [combo]: { latest: <result file> | null } }.
// Returns one entry per combo that has a problem:
//   { combo, date: 'YYYY-MM-DD', count, operations: [names] }
// `count` can exceed `operations.length` for files that record how many tests
// failed but not which ones; those are reported rather than hidden.
export function missingTimings(byCombo) {
  const out = [];
  for (const [combo, info] of Object.entries(byCombo || {})) {
    const metadata = info?.latest?.metadata;
    if (!metadata) continue;
    const named = (Array.isArray(metadata.failed_test_names) ? metadata.failed_test_names : [])
      .filter((n) => typeof n === 'string')
      .map((n) => n.replace(/^test_/, ''));
    const operations = named.filter((op) => isSupported(op, combo));
    const unnamed = Math.max(0, (Number(metadata.failed_tests) || 0) - named.length);
    const count = operations.length + unnamed;
    if (count === 0) continue;
    out.push({ combo, date: String(metadata.measurement_date || '').slice(0, 10), count, operations });
  }
  return out;
}
