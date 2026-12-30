// Pure helpers for the performance table: no React, no DOM, no Vite globals, so
// they are unit-tested under plain `node --test` (see test/tableUtils.test.js).

// Run `fn` over `items` with at most `limit` calls in flight, preserving order.
// "Load all older runs" can mean 1,000+ JSON files; firing them all at once
// stalls the tab and the connection, so they go through this pool instead.
export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  const workers = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}

// One CSV field, quoted, with embedded quotes doubled (RFC 4180).
const csvField = (value) => `"${String(value ?? '').replaceAll('"', '""')}"`;

// Build a CSV document. Every field is quoted, so commas, quotes and line breaks
// in a value cannot shift columns. Starts with a UTF-8 byte-order mark: without
// it Excel reads the file as Latin-1 and shows the "μs" unit as "Î¼s".
export function toCsv(headers, rows) {
  const lines = [headers, ...rows].map((row) => row.map(csvField).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

// The column the table is really sorted by. The sort key is persisted across
// visits, and a date column that was sorted on last week may no longer be among
// the loaded days (or may be filtered out). Sorting on a column that is not
// there silently leaves the rows in arbitrary order with no header marked, so
// fall back to the operation name.
export function resolveSortConfig(sortConfig, availableDates) {
  const fallback = { key: 'operation_name', direction: 'asc' };
  if (!sortConfig || typeof sortConfig !== 'object' || typeof sortConfig.key !== 'string') {
    return fallback;
  }
  const direction = sortConfig.direction === 'desc' ? 'desc' : 'asc';
  if (sortConfig.key === 'operation_name') return { key: 'operation_name', direction };
  return availableDates.includes(sortConfig.key) ? { key: sortConfig.key, direction } : fallback;
}

// Rows for a trend chart with one line per series (= one per compared combo).
//   dateColumns: [{ date, commitId }]
//   series:      [{ key, dailyPerformance: { [date]: { duration_ns } | null } }]
//   convert:     (ns) => number in the display unit
// Returns [{ date, commitId, [series.key]: number|null }], skipping days on which
// no series has a value. A series missing on a day gets null (the chart bridges
// the gap) rather than 0, which would draw a false drop to the axis.
export function buildChartRows(dateColumns, series, convert) {
  const rows = [];
  for (const col of dateColumns) {
    const row = { date: col.date, commitId: col.commitId };
    let any = false;
    for (const s of series) {
      const ns = s.dailyPerformance?.[col.date]?.duration_ns;
      if (typeof ns === 'number' && Number.isFinite(ns) && ns > 0) {
        row[s.key] = convert(ns);
        any = true;
      } else {
        row[s.key] = null;
      }
    }
    if (any) rows.push(row);
  }
  return rows;
}

// Most data points any single series has in `rows` (a line needs two).
export function maxSeriesPoints(rows, series) {
  let max = 0;
  for (const s of series) {
    let n = 0;
    for (const row of rows) if (row[s.key] != null) n += 1;
    if (n > max) max = n;
  }
  return max;
}

// Day-over-day changes of at least `threshold` percent between two dates, for
// EVERY compared combo — "did anything get slower last night?" must not depend
// on which combo happens to be listed first.
//   operations: [{ operation_name, series: [{ combo, dailyPerformance }] }]
// Returns { regressions, improvements }, each [{ name, combo, pct }] sorted
// biggest change first. Pairs with a missing or zero timing are skipped.
export function latestDayChanges(operations, latestDate, prevDate, threshold) {
  const regressions = [];
  const improvements = [];
  for (const op of operations) {
    for (const s of op.series || []) {
      const latest = s.dailyPerformance?.[latestDate]?.duration_ns;
      const prev = s.dailyPerformance?.[prevDate]?.duration_ns;
      if (!latest || !prev) continue;
      const pct = ((latest - prev) / prev) * 100;
      if (Math.abs(pct) < threshold) continue;
      (pct > 0 ? regressions : improvements).push({ name: op.operation_name, combo: s.combo, pct });
    }
  }
  regressions.sort((a, b) => b.pct - a.pct);
  improvements.sort((a, b) => a.pct - b.pct);
  return { regressions, improvements };
}

// Order two timings for a date-column sort. A missing timing (the op produced
// no number that day) goes LAST in both directions: someone sorting "slowest
// first" wants the slowest operations, not a screenful of dashes.
export function compareDurations(a, b, direction) {
  const aOk = typeof a === 'number' && Number.isFinite(a) && a > 0;
  const bOk = typeof b === 'number' && Number.isFinite(b) && b > 0;
  if (!aOk || !bOk) return aOk ? -1 : bOk ? 1 : 0;
  return direction === 'desc' ? b - a : a - b;
}

// A value read back from localStorage, or `fallback` when it is missing,
// unparseable or fails `isValid`. Stored preferences outlive the code that
// wrote them (and can be edited by hand); an unexpected shape must fall back to
// the default instead of reaching the render and crashing it.
export function parseStored(raw, fallback, isValid) {
  if (raw === null || raw === undefined) return fallback;
  try {
    const value = JSON.parse(raw);
    return !isValid || isValid(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

// One day's result file reduced to what the table and charts read, or null when
// it does not have the expected shape (a truncated or foreign file is skipped
// instead of crashing the render). Each raw row also carries every individual
// run, min / max / deviation and a timestamp that nothing here uses; with the
// full history loaded (hundreds of files x ~300 rows) dropping them frees
// roughly a tenth of the page's memory. Rows that are not objects, or have no
// operation name, are dropped rather than passed on to the table.
export function slimDay(fileData) {
  if (!fileData?.metadata?.measurement_date || typeof fileData.metadata.measurement_date !== 'string') return null;
  if (!Array.isArray(fileData.results)) return null;
  const results = [];
  for (const r of fileData.results) {
    if (!r || typeof r !== 'object' || typeof r.operation_name !== 'string') continue;
    results.push({
      operation_name: r.operation_name,
      average_duration_ns: r.average_duration_ns,
      successful_runs: r.successful_runs,
      test_name: r.test_name,
    });
  }
  return { metadata: fileData.metadata, results };
}
