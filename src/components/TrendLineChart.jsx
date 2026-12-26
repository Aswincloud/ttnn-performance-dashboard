import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';

// Isolated so recharts can be code-split out of the initial bundle. Imported
// only via React.lazy in PerformanceTable — keep it the sole consumer of
// recharts so the dynamic chunk stays clean.

const DEFAULT_SERIES = [{ key: 'value', label: 'Performance', color: 'var(--series-1)' }];

// Tooltip body: one row per series — colour swatch, name, value. Text stays in
// the normal text colour (the swatch carries identity), so it is readable for
// every series colour in both themes.
const TrendTooltip = ({ active, payload, label, unit, series }) => {
  if (!active || !payload || payload.length === 0) return null;
  const row = payload[0]?.payload;
  const byKey = new Map(payload.map((p) => [p.dataKey, p.value]));
  return (
    <div className="rounded-lg border border-gray-200 dark:border-slate-600 bg-white dark:bg-slate-800 px-3 py-2 text-xs shadow-lg">
      <div className="mb-1 font-semibold text-gray-900 dark:text-gray-100">
        {label} <span className="font-mono font-normal text-gray-500 dark:text-gray-400">({row?.commitId || 'N/A'})</span>
      </div>
      {series.map((s) => {
        const value = byKey.get(s.key);
        if (value == null) return null;
        return (
          <div key={s.key} className="flex items-center gap-2 text-gray-700 dark:text-gray-200">
            <span className="inline-block h-0.5 w-3 shrink-0 rounded" style={{ backgroundColor: s.color }} aria-hidden="true" />
            <span className="flex-1">{s.label}</span>
            <span className="font-mono">{value.toFixed(3)} {unit}</span>
          </div>
        );
      })}
    </div>
  );
};

// `data` rows are { date, commitId, [series.key]: number|null }. With no
// `series` prop it draws the single `value` line it always has. `emphasis`
// (a series key) draws that line heavier — the sub-row the reader clicked.
const TrendLineChart = ({ data, unit, height = 200, series = DEFAULT_SERIES, emphasis = null, animate = true }) => {
  const multi = series.length > 1;
  return (
    <ResponsiveContainer width="100%" height={height}>
      <LineChart data={data}>
        <CartesianGrid strokeDasharray="3 3" />
        <XAxis dataKey="date" tick={{ fontSize: 12 }} />
        <YAxis tick={{ fontSize: 12 }} label={{ value: unit, angle: -90, position: 'insideLeft' }} />
        <Tooltip content={<TrendTooltip unit={unit} series={series} />} />
        {series.map((s) => (
          <Line
            key={s.key}
            type="monotone"
            dataKey={s.key}
            name={s.label}
            stroke={s.color}
            strokeWidth={multi && emphasis === s.key ? 3 : 2}
            dot={multi ? false : { r: 3 }}
            activeDot={{ r: 4 }}
            // Combos do not all have a run on every day; bridge the gap rather
            // than break the line.
            connectNulls
            isAnimationActive={animate}
          />
        ))}
      </LineChart>
    </ResponsiveContainer>
  );
};

export default TrendLineChart;
