import React, { useState, useMemo, useRef, useEffect, useCallback, useDeferredValue, Suspense, lazy } from 'react';
import { Search, ChevronUp, ChevronDown, Filter, BarChart3, TrendingUp, TrendingDown, Minus, Eye, EyeOff, Loader2, Download, X, Link2, Check } from 'lucide-react';
import { getOperationCategory } from '../utils/operationCategory.js';
import { toCsv, resolveSortConfig, buildChartRows, maxSeriesPoints, latestDayChanges, compareDurations, parseStored } from '../utils/tableUtils.js';
import { deepLinkQuery } from '../utils/deepLink.js';
import { useDialogFocus } from '../utils/useDialogFocus.js';

// Recharts is heavy (~110KB gzipped) and only needed when the user opens the
// trend modal or switches to chart view. Lazy-load so it stays out of the
// initial bundle.
const TrendLineChart = lazy(() => import('./TrendLineChart.jsx'));

const ChartFallback = ({ height }) => (
  <div className="flex items-center justify-center text-sm text-gray-400" style={{ height }}>
    <Loader2 className="h-4 w-4 animate-spin mr-2" />
    Loading chart…
  </div>
);

// Color legend for the cell background gradient. The swatch classes here MUST
// mirror the thresholds in getPerformanceColor — they're the key that makes the
// 13-shade gradient readable as data. Module-level so it isn't recreated on each
// render (react-hooks/static-components).
const LEGEND_IMPROVE = [
  { cls: 'bg-green-300', label: '>25%' },
  { cls: 'bg-green-200', label: '20' },
  { cls: 'bg-green-150', label: '15' },
  { cls: 'bg-green-100', label: '10' },
  { cls: 'bg-green-50', label: '5' },
  { cls: 'bg-green-25', label: '2%' },
];
const LEGEND_DEGRADE = [
  { cls: 'bg-red-25', label: '2%' },
  { cls: 'bg-red-50', label: '5' },
  { cls: 'bg-red-100', label: '10' },
  { cls: 'bg-red-150', label: '15' },
  { cls: 'bg-red-200', label: '20' },
  { cls: 'bg-red-300', label: '>25%' },
];

const PerformanceLegend = () => (
  <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-gray-500 dark:text-gray-400 px-1 pb-3">
    <span className="font-medium text-green-700 dark:text-green-400">Faster</span>
    <div className="flex items-center">
      {LEGEND_IMPROVE.map((s) => (
        <span
          key={s.cls}
          className={`${s.cls} inline-flex items-center justify-center h-4 min-w-[1.75rem] px-1 text-[10px] text-gray-700 border border-black/5 first:rounded-l last:rounded-r`}
          title={`Improvement around ${s.label}`}
        >
          {s.label}
        </span>
      ))}
    </div>
    <span className="inline-flex items-center justify-center h-4 min-w-[2.5rem] px-1 text-[10px] text-gray-500 bg-white dark:bg-slate-700 dark:text-slate-300 border border-gray-200 dark:border-slate-600 rounded">
      ±2%
    </span>
    <div className="flex items-center">
      {LEGEND_DEGRADE.map((s) => (
        <span
          key={s.cls}
          className={`${s.cls} inline-flex items-center justify-center h-4 min-w-[1.75rem] px-1 text-[10px] text-gray-700 border border-black/5 first:rounded-l last:rounded-r`}
          title={`Degradation around ${s.label}`}
        >
          {s.label}
        </span>
      ))}
    </div>
    <span className="font-medium text-red-700 dark:text-red-400">Slower</span>
    <span className="text-gray-500 dark:text-gray-400">· vs previous day</span>
  </div>
);

// Versioned key so we can invalidate persisted prefs if the schema ever changes
// (e.g. category names rename, sort keys change). Bump suffix to force-reset.
const PREFS_PREFIX = 'ttnn-dash:v1:';

// `isValid` guards what comes back out of storage: a value of the wrong shape
// (written by an older version, or edited by hand) falls back to the default
// instead of crashing the render — e.g. `selectedCategories.includes` on a
// string, or a unit the formatter does not know.
const usePersistedState = (key, initialValue, isValid) => {
  const storageKey = `${PREFS_PREFIX}${key}`;
  const [value, setValue] = useState(() => {
    try {
      return parseStored(localStorage.getItem(storageKey), initialValue, isValid);
    } catch {
      return initialValue;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(value));
    } catch {
      // Ignore quota / private-mode failures; in-memory state still works.
    }
  }, [storageKey, value]);
  return [value, setValue];
};

const RowSparkline = ({ values, width = 80, height = 22, maxPoints = 30 }) => {
  if (!values || values.length < 2) {
    return <span className="text-xs text-gray-500 dark:text-gray-400">—</span>;
  }

  // Cap to most recent N points so the line stays readable when the user
  // has loaded hundreds of days. The full chart is one click away in the modal.
  const trimmed = values.length > maxPoints ? values.slice(-maxPoints) : values;

  const min = Math.min(...trimmed);
  const max = Math.max(...trimmed);
  const range = max - min || 1;
  const step = trimmed.length > 1 ? width / (trimmed.length - 1) : 0;

  const points = trimmed.map((v, i) => {
    const x = i * step;
    const y = height - ((v - min) / range) * height;
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  });

  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  const pct = ((last - first) / first) * 100;
  const trend = pct <= -2 ? 'better' : pct >= 2 ? 'worse' : 'flat';
  const stroke = trend === 'better' ? '#16a34a' : trend === 'worse' ? '#dc2626' : '#94a3b8';
  const fill = trend === 'better' ? 'rgba(22, 163, 74, 0.10)' : trend === 'worse' ? 'rgba(220, 38, 38, 0.10)' : 'rgba(148, 163, 184, 0.10)';

  const areaPoints = `0,${height} ${points.join(' ')} ${width},${height}`;
  const lastY = height - ((last - min) / range) * height;

  return (
    <svg width={width} height={height} className="block" aria-hidden="true">
      <polygon points={areaPoints} fill={fill} />
      <polyline points={points.join(' ')} fill="none" stroke={stroke} strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={width} cy={lastY} r="1.75" fill={stroke} />
    </svg>
  );
};

const UNITS = ['ns', 'μs', 'ms', 's'];
const isBoolean = (v) => typeof v === 'boolean';
const isStringArray = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');

// Number of categorical series colours defined as --series-N in index.css.
const SERIES_COLOR_COUNT = 8;

// Legend for charts that draw one line per compared combo. Names sit next to a
// swatch in the normal text colour, so identity never relies on colour alone.
const ChartLegend = ({ series, emphasis = null, className = '' }) => (
  <ul className={`flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-700 dark:text-gray-200 ${className}`} aria-label="Chart legend">
    {series.map((s) => (
      <li key={s.key} className={`inline-flex items-center gap-1.5 ${emphasis === s.key ? 'font-semibold' : ''}`}>
        <span className={`inline-block w-4 rounded ${emphasis === s.key ? 'h-1' : 'h-0.5'}`} style={{ backgroundColor: s.color }} aria-hidden="true" />
        {s.label}
      </li>
    ))}
  </ul>
);

// Renders its children only once the placeholder has come near the viewport,
// and keeps them mounted afterwards. The Charts view has one chart per
// operation (~190 by default, ~290 with every category on); mounting them all
// at once froze the page for seconds, more with several combos per chart.
const LazyMount = ({ height, children }) => {
  const ref = useRef(null);
  const [shown, setShown] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (shown || !ref.current) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setShown(true);
      },
      { rootMargin: '400px 0px' }
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [shown]);
  return (
    <div ref={ref} style={{ minHeight: height }}>
      {shown ? children : null}
    </div>
  );
};

// Enlarged trend chart for one operation. With several combos compared it draws
// one line per combo (the clicked sub-row's line heavier) plus a legend.
const ChartModal = ({ operationName, category, categoryClass, series, emphasis, rows, unit, onClose }) => {
  const dialogRef = useDialogFocus(true);
  const [copied, setCopied] = useState(false);
  // A link that reopens this chart with the same combos compared.
  const copyLink = async () => {
    const query = deepLinkQuery({ combos: series.filter((s) => s.named).map((s) => s.key), op: operationName });
    try {
      await navigator.clipboard.writeText(`${window.location.origin}${window.location.pathname}${query}`);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard blocked (permissions / insecure context): nothing to copy to.
    }
  };
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const multi = series.length > 1;

  return (
    <div
      className="fixed inset-0 z-[100] bg-black/50 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={`${operationName} performance trend`}
        className="bg-white dark:bg-slate-800 rounded-2xl shadow-2xl max-w-4xl w-full max-h-[85vh] overflow-hidden flex flex-col outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200 dark:border-slate-700">
          <div className="flex items-center gap-3 min-w-0">
            <h3 className="text-lg font-semibold text-gray-900 dark:text-gray-100 truncate">{operationName}</h3>
            <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium shrink-0 ${categoryClass}`}>
              {category}
            </span>
            {!multi && series[0]?.named && (
              <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold shrink-0 bg-blue-100 text-blue-700 dark:bg-blue-500/20 dark:text-blue-300">
                {series[0].label}
              </span>
            )}
          </div>
          <div className="flex items-center gap-3 shrink-0 ml-3">
            <button
              type="button"
              onClick={copyLink}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-gray-600 hover:text-gray-900 dark:text-gray-300 dark:hover:text-white transition-colors"
              title="Copy a link that opens this chart"
            >
              {copied ? <Check className="h-4 w-4 text-green-600" aria-hidden="true" /> : <Link2 className="h-4 w-4" aria-hidden="true" />}
              <span aria-live="polite">{copied ? 'Link copied' : 'Copy link'}</span>
            </button>
            <button
              onClick={onClose}
              className="text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200 transition-colors"
              aria-label="Close chart"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>
        <div className="p-6 flex-1 overflow-auto">
          {multi && <ChartLegend series={series} emphasis={emphasis} className="mb-3" />}
          {maxSeriesPoints(rows, series) >= 2 ? (
            <Suspense fallback={<ChartFallback height={400} />}>
              <TrendLineChart data={rows} unit={unit} height={400} series={series} emphasis={emphasis} />
            </Suspense>
          ) : (
            <div className="h-[400px] flex items-center justify-center text-sm text-gray-500 dark:text-gray-400">
              Not enough data points to chart this operation.
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

// Module-level on purpose: defined inside PerformanceTable it was a NEW component
// type on every render, so React remounted every header cell each time — which
// dropped keyboard focus from the header the user had just sorted by.
const SortableHeader = ({ children, sortKey, className = "", sortConfig, performanceSort, onSort }) => (
  <th
    className={`table-header cursor-pointer hover:bg-gray-100 dark:hover:bg-slate-700 focus-visible:outline-2 focus-visible:outline-blue-500 focus-visible:-outline-offset-2 ${className}`}
    onClick={() => onSort(sortKey)}
    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSort(sortKey); } }}
    tabIndex={0}
    scope="col"
    title="Sort by this column"
    aria-sort={
      performanceSort === 'none' && sortConfig.key === sortKey
        ? (sortConfig.direction === 'desc' ? 'descending' : 'ascending')
        : 'none'
    }
  >
    <div className="flex items-center justify-center relative">
      <span>{children}</span>
      {performanceSort === 'none' && sortConfig.key === sortKey && (
        <div className="absolute right-0" aria-hidden="true">
          {sortConfig.direction === 'desc' ? <ChevronDown className="h-4 w-4" /> : <ChevronUp className="h-4 w-4" />}
        </div>
      )}
    </div>
  </th>
);

// Pure formatting helpers, at module level so the memoised rows below can use
// them without depending on anything created per render.
const convertFromNanoseconds = (nanoseconds, unit) => {
  switch (unit) {
    case 'ns':
      return { value: nanoseconds, decimals: 0 };
    case 'μs':
      return { value: nanoseconds / 1000, decimals: 1 };
    case 'ms':
      return { value: nanoseconds / 1000000, decimals: 3 };
    case 's':
      return { value: nanoseconds / 1000000000, decimals: 6 };
    default:
      return { value: nanoseconds / 1000000, decimals: 3 };
  }
};

const formatValue = (nanoseconds, unit) => {
  const converted = convertFromNanoseconds(nanoseconds, unit);
  return converted.value.toFixed(converted.decimals);
};

const getPerformanceColor = (currentValue, previousValue, isFirstColumn) => {
  // First column (baseline) has no color
  if (isFirstColumn) return 'bg-white';
  
  if (!previousValue || !currentValue) return 'bg-white';
  
  // Calculate percentage change from previous day
  const changePercent = ((currentValue - previousValue) / previousValue) * 100;
  
  // More granular color gradients based on change from previous day
  // Performance improved (faster = negative change)
  if (changePercent <= -25) return 'bg-green-300 text-green-900';      // >25% improvement
  if (changePercent <= -20) return 'bg-green-200 text-green-900';      // 20-25% improvement
  if (changePercent <= -15) return 'bg-green-150 text-green-800';      // 15-20% improvement  
  if (changePercent <= -10) return 'bg-green-100 text-green-800';      // 10-15% improvement
  if (changePercent <= -5) return 'bg-green-50 text-green-700';        // 5-10% improvement
  if (changePercent <= -2) return 'bg-green-25 text-green-700';        // 2-5% improvement (700 for AA contrast on the lightest tint)
  
  // Performance stable (within ±2%)
  if (changePercent >= -2 && changePercent <= 2) return 'bg-white';
  
  // Performance degraded (slower = positive change)
  if (changePercent <= 5) return 'bg-red-25 text-red-700';             // 2-5% degradation (700 for AA contrast on the lightest tint)
  if (changePercent <= 10) return 'bg-red-50 text-red-700';            // 5-10% degradation
  if (changePercent <= 15) return 'bg-red-100 text-red-800';           // 10-15% degradation
  if (changePercent <= 20) return 'bg-red-150 text-red-800';           // 15-20% degradation
  if (changePercent <= 25) return 'bg-red-200 text-red-900';           // 20-25% degradation
  return 'bg-red-300 text-red-900';                                    // >25% degradation
 };

const getCategoryColor = (category) => {
  const colors = {
    'Unary': 'bg-blue-100 text-blue-800',
    'Unary Inplace': 'bg-blue-200 text-blue-900',
    'Binary Arithmetic': 'bg-green-100 text-green-800',
    'Binary Comparison': 'bg-green-200 text-green-900',
    'Binary Logical': 'bg-green-300 text-green-900',
    'Binary Inplace': 'bg-green-400 text-green-900',
    'Ternary': 'bg-purple-100 text-purple-800',
    'Reduction': 'bg-orange-100 text-orange-800',
    'Unary Backward': 'bg-gray-100 text-gray-800',
    'Binary Backward': 'bg-gray-200 text-gray-800',
    'Ternary Backward': 'bg-gray-300 text-gray-800',
    'Reduction Backward': 'bg-gray-400 text-gray-800',
    'Complex': 'bg-pink-100 text-pink-800'
  };
  return colors[category] || 'bg-gray-100 text-gray-800';
};

const getPerformanceChange = (current, previous) => {
  if (!current || !previous) return null;
  
  const currentVal = current.duration_ns;
  const previousVal = previous.duration_ns;
  const change = ((currentVal - previousVal) / previousVal * 100);
  
  return {
    percentage: change.toFixed(1),
    trend: change > 5 ? 'worse' : change < -5 ? 'better' : 'stable'
  };
};

// Render the per-date value/trend cells for ONE combo's series. Identical logic
// to the original single-row cells — just fed a specific `dailyPerformance`.
const renderDateCells = (dailyPerformance, displayedDateColumns, selectedUnit) =>
  displayedDateColumns.map((dateObj, dateIndex) => {
    const dayData = dailyPerformance[dateObj.date];
    const previousDateObj = dateIndex > 0 ? displayedDateColumns[dateIndex - 1] : null;
    const previousData = previousDateObj ? dailyPerformance[previousDateObj.date] : null;
    const change = getPerformanceChange(dayData, previousData);
    const previousValue = previousData?.duration_ns;
    const isFirstColumn = dateIndex === 0;
    const colorClass = dayData ? getPerformanceColor(dayData.duration_ns, previousValue, isFirstColumn) : '';
    return (
      <td key={dateObj.date} className="table-cell text-center relative py-1">
        {dayData ? (
          <div className="flex flex-col items-center">
            <span className={`performance-cell ${colorClass}`}>
              {formatValue(dayData.duration_ns, selectedUnit)}{selectedUnit}
            </span>
            {change && change.trend !== 'stable' && (
              <div className={`flex items-center text-xs ${
                change.trend === 'better' ? 'text-green-700 dark:text-green-400' : 'text-red-600 dark:text-red-400'
              }`}>
                {change.trend === 'better' ? <TrendingUp className="h-3 w-3 mr-1" /> : <TrendingDown className="h-3 w-3 mr-1" />}
                {Math.abs(parseFloat(change.percentage))}%
              </div>
            )}
            {change && change.trend === 'stable' && (
              <div className="flex items-center text-xs text-gray-400"><Minus className="h-3 w-3" /></div>
            )}
          </div>
        ) : (
          <span className="text-gray-400 text-sm">—</span>
        )}
      </td>
    );
  });

// Render one operation as a BLOCK of N sub-rows (one per selected combo). The
// op-name cell is rendered once with rowSpan across the block; every sub-row
// carries its own combo badge + sparkline + date cells. Striping is by block
// index so the whole op reads as one striped unit; a heavier top border marks
// the block boundary. When there's a single (unnamed) combo this collapses to
// exactly the original one-row-per-op layout (badge hidden, no rowSpan seam).
//
// A memoised component, not a render helper: with the full history loaded the
// table is tens of thousands of cells, and as an inline helper every one of
// them was re-rendered by ANY state change in the table — opening a menu or a
// chart took one to two seconds. Rows now re-render only when their own inputs
// change (the operation, the shown days, the unit).
const OpBlock = React.memo(function OpBlock({ operation, blockIdx, displayedDateColumns, selectedUnit, comboLabels, onOpenChart }) {
  const stripe = blockIdx % 2 === 0 ? 'bg-white dark:bg-slate-800' : 'bg-slate-50 dark:bg-slate-800/60';
  // The frozen (sticky) Operation + Trend columns MUST stay fully opaque — the
  // odd-row `dark:bg-slate-800/60` is translucent, so scrolled date values would
  // otherwise bleed through them. Use a solid bg for those two cells only; the
  // <tr>/date cells keep the striped tint.
  const stickyBg = blockIdx % 2 === 0 ? 'bg-white dark:bg-slate-800' : 'bg-slate-50 dark:bg-slate-900';
  const series = operation.series || [{ combo: null, dailyPerformance: operation.dailyPerformance }];
  const multi = series.length > 1;
  return series.map((s, subIdx) => {
    const first = subIdx === 0;
    const openChart = () => onOpenChart(operation, s.combo);
    return (
      <tr
        key={`${operation.operation_name}__${s.combo ?? 'only'}`}
        className={`${stripe} hover:bg-blue-50 dark:hover:bg-slate-700/50 transition-colors duration-150 group ${
          multi ? 'h-12' : 'h-14'
        } ${first && multi ? 'border-t-2 border-gray-200 dark:border-slate-700' : ''}`}
      >
        {first && (
          <td
            rowSpan={series.length}
            className={`table-cell-sticky table-sticky-left-0 ${stickyBg} group-hover:bg-blue-50 dark:group-hover:bg-slate-700 border-r border-gray-200 dark:border-slate-700 transition-colors duration-150 py-1 px-3 align-middle`}
          >
            <div className="flex flex-col items-center gap-1">
              <span className="font-medium text-gray-900 dark:text-gray-100 text-sm truncate max-w-full">{operation.operation_name}</span>
              <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-medium ${getCategoryColor(getOperationCategory(operation.operation_name))}`}>
                {getOperationCategory(operation.operation_name)}
              </span>
            </div>
          </td>
        )}
        {/* Trend column. On phones it is hidden for a single combo (no room
            for a sparkline), but when combos are compared it stays as a narrow
            frozen column carrying the combo name — otherwise the sub-rows of
            an operation cannot be told apart. */}
        {/* A real <button> inside the cell: `role="button"` on the <td> itself
            replaced its cell role, so screen readers lost the column. */}
        <td
          className={`${multi ? '' : 'hidden md:table-cell'} table-cell-sticky table-sticky-left-180 ${stickyBg} group-hover:bg-blue-50 dark:group-hover:bg-slate-700 border-r border-gray-200 dark:border-slate-700 transition-colors duration-150 p-0`}
        >
          <button
            type="button"
            onClick={openChart}
            className="flex w-full flex-col items-center justify-center gap-0.5 py-1 px-1 md:px-2 min-h-10 cursor-zoom-in rounded focus-visible:outline-2 focus-visible:outline-blue-500 focus-visible:-outline-offset-2"
            title={multi ? `${comboLabels[s.combo] || s.combo} — click to enlarge trend` : 'Click to enlarge trend'}
            aria-label={`${operation.operation_name}${multi ? `, ${comboLabels[s.combo] || s.combo}` : ''}: open trend chart`}
          >
            {multi && (
              <span className="text-[9px] font-semibold uppercase tracking-wide text-blue-700 dark:text-blue-300 text-center leading-tight md:whitespace-nowrap">
                {comboLabels[s.combo] || s.combo}
              </span>
            )}
            <span className={multi ? 'hidden md:block' : 'block'}>
              <RowSparkline values={displayedDateColumns.map(d => s.dailyPerformance[d.date]?.duration_ns).filter(v => v != null)} />
            </span>
          </button>
        </td>
        {renderDateCells(s.dailyPerformance, displayedDateColumns, selectedUnit)}
      </tr>
    );
  });
});

const PerformanceTable = ({ dailyData, combos = [], comboLabels = {}, loadingAll, onLoadAllData, hasMoreDays, totalAvailable, currentlyLoaded, initialSearch = '', initialOp = null }) => {
  const [searchTerm, setSearchTerm] = useState(initialSearch);
  // The table can be tens of thousands of cells once the full history is
  // loaded; filtering it on a deferred copy keeps typing responsive.
  const deferredSearchTerm = useDeferredValue(searchTerm);
  const [storedSortConfig, setSortConfig] = usePersistedState('sortConfig', { key: 'operation_name', direction: 'asc' });
  const [selectedUnit, setSelectedUnit] = usePersistedState('selectedUnit', 'ns', (v) => UNITS.includes(v));
  const [performanceSort, setPerformanceSort] = usePersistedState('performanceSort', 'none', (v) => ['none', 'most-improved', 'most-degraded'].includes(v));
  const [selectedCategories, setSelectedCategories] = usePersistedState('selectedCategories', [
    'Unary', 'Binary Arithmetic', 'Binary Comparison', 'Binary Logical',
    'Ternary', 'Reduction', 'Complex'
  ], isStringArray);
  const [showFilters, setShowFilters] = useState(false);
  const [showAllColumns, setShowAllColumns] = usePersistedState('showAllColumns', true, isBoolean);
  const [groupByCategory, setGroupByCategory] = usePersistedState('groupByCategory', false, isBoolean);
  const [viewMode, setViewMode] = usePersistedState('viewMode', 'table', (v) => v === 'table' || v === 'chart');
  const [isTransitioning, setIsTransitioning] = useState(false);
  const [dateRange, setDateRange] = useState({ start: '', end: '' });
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [chartModalOp, setChartModalOp] = useState(null);
  // Operation named by a link (?op=…): its chart is open from the first render
  // and forgotten once closed. A name that is not in the data the link loaded
  // is dropped straight away, so it cannot pop a chart open later when another
  // combo is ticked.
  const [linkedOp, setLinkedOp] = useState(() =>
    initialOp && (dailyData || []).some((day) => day.results?.some((r) => r?.operation_name === initialOp))
      ? initialOp
      : null
  );
  const [showMobileFilters, setShowMobileFilters] = useState(false);
  const filterRef = useRef(null);
  const tableScrollRef = useRef(null);
  const exportRef = useRef(null);

  // Stable across renders, so it does not defeat the row memoisation.
  const openChartFor = useCallback(
    (operation, combo) => setChartModalOp({ ...operation, activeCombo: combo }),
    []
  );
  const closeChartModal = useCallback(() => {
    setChartModalOp(null);
    setLinkedOp(null);
  }, []);

  // Close dropdowns when clicking outside, or on Escape
  useEffect(() => {
    function handleEscape(event) {
      if (event.key !== 'Escape') return;
      // Give focus back to the button of a menu that had it, so the keyboard
      // user is not dropped at the top of the page.
      for (const ref of [filterRef, exportRef]) {
        if (ref.current && ref.current.contains(document.activeElement)) {
          ref.current.querySelector('button[aria-expanded]')?.focus();
        }
      }
      setShowFilters(false);
      setShowExportMenu(false);
    }
    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, []);

  useEffect(() => {
    function handleClickOutside(event) {
      if (filterRef.current && !filterRef.current.contains(event.target)) {
        setShowFilters(false);
      }
      if (exportRef.current && !exportRef.current.contains(event.target)) {
        setShowExportMenu(false);
      }
    }
    
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, []);

  // Handle view mode change with transition
  const handleViewModeChange = (newMode) => {
    if (newMode === viewMode) return;
    setIsTransitioning(true);
    setTimeout(() => {
      setViewMode(newMode);
      setTimeout(() => setIsTransitioning(false), 50);
    }, 150);
  };





  // Build a compact "Mon D" label from a YYYY-MM-DD string without going
  // through Date parsing, which would shift the day in non-UTC zones.
  const formatCompactDate = (isoDate) => {
    if (!isoDate || isoDate.length < 10) return isoDate;
    const [y, m, d] = isoDate.slice(0, 10).split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleString('en-US', { month: 'short', day: 'numeric' });
  };





  const calculatePerformanceChange = (operation, dateColumns) => {
    if (!dateColumns || dateColumns.length < 2) return 0;
    
    // Compare the last two days (yesterday vs today)
    const previousValue = operation.dailyPerformance[dateColumns[dateColumns.length - 2].date]?.duration_ns;
    const currentValue = operation.dailyPerformance[dateColumns[dateColumns.length - 1].date]?.duration_ns;
    
    if (!previousValue || !currentValue) return 0;
    
    // Negative means improvement (faster), positive means degradation (slower)
    return ((currentValue - previousValue) / previousValue) * 100;
  };

  // Which combos to split each op into (sub-rows), in the caller's fixed order.
  // When empty (single-combo mode / legacy), fall back to a single unnamed series
  // so the whole component behaves exactly as before.
  const activeCombos = useMemo(
    () => (combos && combos.length ? combos : [null]),
    [combos]
  );

  // Chart series for one operation: one line per compared combo. The colour
  // slot comes from the combo's position in the full, fixed combo list (the
  // key order of `comboLabels`), not from the current selection — so a combo
  // keeps its colour when other combos are ticked or unticked.
  const comboOrder = useMemo(() => Object.keys(comboLabels), [comboLabels]);
  const chartSeriesFor = (operation) => {
    const list = operation.series || [{ combo: null, dailyPerformance: operation.dailyPerformance }];
    return list.map((s, i) => {
      const slot = s.combo != null && comboOrder.includes(s.combo) ? comboOrder.indexOf(s.combo) : i;
      return {
        key: s.combo ?? 'value',
        label: comboLabels[s.combo] || s.combo || 'Performance',
        named: s.combo != null,
        color: `var(--series-${(slot % SERIES_COLOR_COUNT) + 1})`,
        dailyPerformance: s.dailyPerformance,
      };
    });
  };
  const toUnit = (ns) => convertFromNanoseconds(ns, selectedUnit).value;
  const isMulti = activeCombos.length > 1;
  const primaryLabel = comboLabels[activeCombos[0]] || activeCombos[0];

  // Op-blocks: one entry per operation, each carrying a `series` array with one
  // entry per selected combo ({ combo, dailyPerformance }). `dailyPerformance` on
  // the block itself mirrors the PRIMARY (first) combo's series, so all existing
  // op-level consumers (sort, CSV, callout, chart modal) keep working unchanged.
  //
  // Built in one O(days * results) pass per combo — each day's results are read
  // straight into the target per-op maps, so we never scan `day.results` per op
  // (which multiplied to O(ops * days * results) and got worse with each combo).
  const processedData = useMemo(() => {
    if (!dailyData || dailyData.length === 0) return [];

    // Sort by date, then bucket days by their combo tag (null when untagged).
    const sortedDailyData = [...dailyData].sort((a, b) =>
      new Date(a.metadata.measurement_date) - new Date(b.metadata.measurement_date)
    );
    const comboIdx = new Map(activeCombos.map((c, i) => [c, i]));

    // Per operation, an array of `dailyPerformance` maps — one slot per combo,
    // in activeCombos order. Filled directly from each day's results below.
    const opMaps = new Map(); // operation_name -> [ {date: cell|null}, ... per combo ]
    const dateKeysByCombo = activeCombos.map(() => new Set()); // dates each combo has data for

    sortedDailyData.forEach(day => {
      const ci = comboIdx.get(day.__combo ?? null);
      if (ci === undefined) return; // a day outside the active set (shouldn't happen)
      // measurement_date is timezone-naive ISO (e.g. "2026-05-24T02:06:53").
      // Slicing the raw string keeps the key on the dataset's intended calendar
      // day; routing through new Date()/toISOString() would shift it by the
      // viewer's UTC offset.
      const dateKey = day.metadata.measurement_date.slice(0, 10);
      dateKeysByCombo[ci].add(dateKey);
      day.results.forEach(result => {
        const op = result.operation_name;
        if (op === 'argmax') return; // removed op
        let slots = opMaps.get(op);
        if (!slots) {
          slots = activeCombos.map(() => ({}));
          opMaps.set(op, slots);
        }
        slots[ci][dateKey] = {
          duration_ns: result.average_duration_ns,
          successful_runs: result.successful_runs,
          test_name: result.test_name,
        };
      });
    });

    // Finalize: for each op, ensure every combo's map has an explicit entry (null)
    // for a date that combo ran but where THIS op had no result — matching the
    // previous per-day/per-op semantics ("ran that day, but not this op" => null).
    return Array.from(opMaps.keys()).map(operationName => {
      const slots = opMaps.get(operationName);
      const series = activeCombos.map((combo, ci) => {
        const dp = slots[ci];
        dateKeysByCombo[ci].forEach(dk => { if (!(dk in dp)) dp[dk] = null; });
        return { combo, dailyPerformance: dp };
      });
      return {
        operation_name: operationName,
        series,
        // primary-combo mirror for op-level consumers
        dailyPerformance: series[0].dailyPerformance,
      };
    });
  }, [dailyData, activeCombos]);

  // All date columns without any filtering (for "All Available Days" export)
  const allDateColumns = useMemo(() => {
    if (!dailyData || dailyData.length === 0) return [];
    
    // Use a Map to deduplicate by date, keeping the latest entry for each date
    const dateMap = new Map();
    
    [...dailyData]
      .sort((a, b) => new Date(a.metadata.measurement_date) - new Date(b.metadata.measurement_date))
      .forEach(day => {
        const dateStr = day.metadata.measurement_date.slice(0, 10);
        // Keep the latest entry for each date (overwrite if duplicate)
        dateMap.set(dateStr, {
          date: dateStr,
          rawDate: new Date(day.metadata.measurement_date),
          commitId: day.metadata.git_commit_id?.substring(0, 8) || 'N/A'
        });
      });
    
    return Array.from(dateMap.values());
  }, [dailyData]);

  // Latest-day callout: top regressions and improvements vs the day before,
  // based on ALL loaded data (not user filters). Returns null if there is no
  // prior day to compare against. With no change over the 5% threshold the
  // strip still renders and says so — "nothing moved" is an answer too.
  const latestDayDelta = useMemo(() => {
    if (allDateColumns.length < 2 || processedData.length === 0) return null;

    const latestDate = allDateColumns[allDateColumns.length - 1].date;
    const prevDate = allDateColumns[allDateColumns.length - 2].date;
    const THRESHOLD = 5;
    const top = activeCombos.length > 1 ? 5 : 3; // a few more names when several combos share the strip

    // Every compared combo, not just the first: a regression on the second
    // board is as much "last night's news" as one on the first.
    const { regressions, improvements } = latestDayChanges(processedData, latestDate, prevDate, THRESHOLD);

    return {
      latestDate,
      threshold: THRESHOLD,
      regressionCount: regressions.length,
      improvementCount: improvements.length,
      topRegressions: regressions.slice(0, top),
      topImprovements: improvements.slice(0, top),
    };
  }, [processedData, allDateColumns, activeCombos]);

  // Filtered date columns (respects date range filter)
  const dateColumns = useMemo(() => {
    if (!allDateColumns || allDateColumns.length === 0) return [];
    
    // Filter by date range if specified
    if (dateRange.start || dateRange.end) {
      return allDateColumns.filter(col => {
        // Compare the dataset's own calendar day (the YYYY-MM-DD the column is
        // labelled with). Going through Date#getDate() used the VIEWER's time
        // zone, so e.g. a US visitor filtering "Dec 23" lost the Dec 23 column.
        const colDateString = col.date;

        const include = !(
          (dateRange.start && colDateString < dateRange.start) ||
          (dateRange.end && colDateString > dateRange.end)
        );
        
        return include;
      });
    }
    
    return allDateColumns;
  }, [allDateColumns, dateRange]);

  // Determine which columns have significant performance changes (after date range filtering)
  const significantColumns = useMemo(() => {
    if (!processedData || dateColumns.length < 2) return dateColumns;
    
    const significantDates = new Set();
    
    // Always include the first column (baseline)
    if (dateColumns.length > 0) {
      significantDates.add(dateColumns[0].date);
    }
    
    // Check each subsequent column for significant changes
    for (let i = 1; i < dateColumns.length; i++) {
      const currentDate = dateColumns[i].date;
      const previousDate = dateColumns[i - 1].date;
      
      let significantOperations = 0;
      let totalOperations = 0;
      
      processedData.forEach(operation => {
        const currentPerf = operation.dailyPerformance[currentDate];
        const previousPerf = operation.dailyPerformance[previousDate];
        
        if (currentPerf && previousPerf) {
          const changePercent = ((currentPerf.duration_ns - previousPerf.duration_ns) / previousPerf.duration_ns) * 100;
          totalOperations++;
          
          // Consider significant if >5% improvement or >10% degradation
          if (changePercent <= -5 || changePercent >= 10) {
            significantOperations++;
          }
        }
      });
      
      // Include column if at least 10% of operations have significant changes
      const significanceThreshold = Math.max(1, Math.floor(totalOperations * 0.1));
      if (significantOperations >= significanceThreshold) {
        significantDates.add(currentDate);
      }
    }
    
    // Always include the last column (latest results)
    if (dateColumns.length > 0) {
      significantDates.add(dateColumns[dateColumns.length - 1].date);
    }
    
    return dateColumns.filter(col => significantDates.has(col.date));
  }, [processedData, dateColumns]);

  // Use filtered or all columns based on toggle
  const displayedDateColumns = useMemo(() => {
    return showAllColumns ? dateColumns : significantColumns;
  }, [showAllColumns, dateColumns, significantColumns]);

  // The persisted sort key may name a day that is no longer loaded or shown;
  // sort (and mark the header) by what is actually on screen.
  const sortConfig = useMemo(
    () => resolveSortConfig(storedSortConfig, displayedDateColumns.map((d) => d.date)),
    [storedSortConfig, displayedDateColumns]
  );

  const filteredAndSortedData = useMemo(() => {
    let filtered = processedData.filter(op => {
      const matchesSearch = op.operation_name.toLowerCase().includes(deferredSearchTerm.trim().toLowerCase());
      const matchesCategory = selectedCategories.length === 0 || selectedCategories.includes(getOperationCategory(op.operation_name));
      return matchesSearch && matchesCategory;
    });

    // Handle performance-based sorting
    if (performanceSort !== 'none') {
      filtered = filtered.sort((a, b) => {
        const aChange = calculatePerformanceChange(a, dateColumns);
        const bChange = calculatePerformanceChange(b, dateColumns);
        
        if (performanceSort === 'most-improved') {
          return aChange - bChange; // Most negative (improved) first
        } else if (performanceSort === 'most-degraded') {
          return bChange - aChange; // Most positive (degraded) first
        }
        return 0;
      });
    } else {
      // Handle regular column sorting
      filtered = filtered.sort((a, b) => {
        if (sortConfig.key === 'operation_name') {
          const aValue = a.operation_name;
          const bValue = b.operation_name;
          if (sortConfig.direction === 'asc') {
            return aValue < bValue ? -1 : aValue > bValue ? 1 : 0;
          } else {
            return aValue > bValue ? -1 : aValue < bValue ? 1 : 0;
          }
        } else {
          // Sorting by a date column; operations with no timing that day go last.
          return compareDurations(
            a.dailyPerformance[sortConfig.key]?.duration_ns,
            b.dailyPerformance[sortConfig.key]?.duration_ns,
            sortConfig.direction
          );
        }
      });
    }

    return filtered;
  }, [processedData, deferredSearchTerm, sortConfig, performanceSort, dateColumns, selectedCategories]);

  // Auto-scroll to rightmost column (latest results) on data load
  useEffect(() => {
    if (tableScrollRef.current && displayedDateColumns.length > 0) {
      // Small delay to ensure table is rendered
      setTimeout(() => {
        tableScrollRef.current.scrollLeft = tableScrollRef.current.scrollWidth;
      }, 100);
    }
  }, [displayedDateColumns.length, filteredAndSortedData.length]);

  const handleSort = (key) => {
    setPerformanceSort('none'); // Reset performance sort when clicking column headers
    setSortConfig({
      key,
      direction: sortConfig.key === key && sortConfig.direction === 'desc' ? 'asc' : 'desc'
    });
  };

  const handlePerformanceSort = (sortType) => {
    setPerformanceSort(sortType);
    setSortConfig({ key: 'operation_name', direction: 'asc' }); // Reset column sort
  };

  const handleCategoryToggle = (category) => {
    setSelectedCategories(prev => 
      prev.includes(category) 
        ? prev.filter(c => c !== category)
        : [...prev, category]
    );
  };


  // Group data by category. Declared before any early return so the hook order
  // stays identical on every render (react-hooks/rules-of-hooks).
  const groupedData = useMemo(() => {
    if (!groupByCategory) return null;

    const grouped = {};
    filteredAndSortedData.forEach(op => {
      const category = getOperationCategory(op.operation_name);
      if (!grouped[category]) {
        grouped[category] = [];
      }
      grouped[category].push(op);
    });

    return grouped;
  }, [groupByCategory, filteredAndSortedData]);

  if (!dailyData || dailyData.length === 0) {
    return (
      <div className="card">
        <div className="text-center py-12">
          <BarChart3 className="h-12 w-12 text-gray-400 mx-auto mb-4" />
          <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100 mb-2">No Performance Data</h3>
          <p className="text-gray-500 dark:text-gray-400">Performance data will appear here once measurements are available.</p>
        </div>
      </div>
    );
  }

  // Export function
  const exportAsCSV = (exportType = 'current') => {
    let columnsToExport = displayedDateColumns;
    
    // Determine which columns to export based on type
    if (exportType === 'latest') {
      columnsToExport = allDateColumns.length > 0 ? [allDateColumns[allDateColumns.length - 1]] : [];
    } else if (exportType === 'all') {
      columnsToExport = allDateColumns; // Use ALL date columns, ignoring filters
    } else if (exportType === 'dateRange') {
      // Use current date range filtered columns
      columnsToExport = displayedDateColumns;
    }
    // 'current' uses displayedDateColumns as is
    
    // A `Config` column names the combo per row; each op fans out to one row per
    // selected combo (single-combo mode → one row, config label blank).
    const headers = ['Operation', 'Category', 'Config', ...columnsToExport.map(d => `${d.date} (${d.commitId})`)];
    const rows = filteredAndSortedData.flatMap(op => {
      const series = op.series || [{ combo: null, dailyPerformance: op.dailyPerformance }];
      return series.map(s => [
        op.operation_name,
        getOperationCategory(op.operation_name),
        comboLabels[s.combo] || s.combo || '',
        ...columnsToExport.map(d => {
          const data = s.dailyPerformance[d.date];
          return data ? `${formatValue(data.duration_ns, selectedUnit)}${selectedUnit}` : 'N/A';
        }),
      ]);
    });
    
    const blob = new Blob([toCsv(headers, rows)], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const typeLabel = exportType === 'latest' ? 'latest' : exportType === 'all' ? 'all' : 'filtered';
    a.download = `ttnn-performance-${typeLabel}-${new Date().toISOString().split('T')[0]}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    setShowExportMenu(false);
  };


  return (
    <div className="card">
      {latestDayDelta && (
        <div className="mb-5 border border-gray-200 dark:border-slate-700 rounded-lg overflow-hidden">
          <div className="px-4 py-2 bg-gray-50 dark:bg-slate-900/60 border-b border-gray-200 dark:border-slate-700 flex items-center justify-between gap-2">
            <div className="text-xs font-semibold text-gray-700 dark:text-gray-300 uppercase tracking-wide">
              Latest day · {formatCompactDate(latestDayDelta.latestDate)}
              {isMulti && <span className="normal-case font-medium text-gray-500 dark:text-gray-400"> · {activeCombos.length} combos</span>}
            </div>
            <div className="text-xs text-gray-500 dark:text-gray-400">vs. previous day · ≥{latestDayDelta.threshold}% change</div>
          </div>
          {latestDayDelta.regressionCount + latestDayDelta.improvementCount === 0 && (
            <p className="px-4 py-3 text-sm text-gray-600 dark:text-gray-300">
              No operation changed by {latestDayDelta.threshold}% or more.
            </p>
          )}
          <div className="flex flex-col sm:flex-row">
            {latestDayDelta.topRegressions.length > 0 && (
              <div className={`flex-1 px-4 py-3 bg-red-50/40 dark:bg-red-950/30 ${latestDayDelta.topImprovements.length > 0 ? 'border-b sm:border-b-0 sm:border-r border-red-100 dark:border-slate-700' : ''}`}>
                <div className="flex items-center gap-1.5 text-xs font-medium text-red-700 dark:text-red-400 mb-1.5">
                  <TrendingDown className="h-3.5 w-3.5" />
                  {latestDayDelta.regressionCount} regression{latestDayDelta.regressionCount !== 1 ? 's' : ''}
                </div>
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
                  {latestDayDelta.topRegressions.map(r => (
                    <button
                      key={`${r.name}|${r.combo}`}
                      onClick={() => {
                        const op = processedData.find(o => o.operation_name === r.name);
                        if (op) setChartModalOp({ ...op, activeCombo: r.combo });
                      }}
                      className="font-mono text-red-700 dark:text-red-300 hover:text-red-900 dark:hover:text-red-200 hover:underline cursor-pointer"
                      title="Open trend chart"
                    >
                      {r.name} <span className="text-red-600 dark:text-red-400">+{r.pct.toFixed(1)}%</span>
                      {isMulti && <span className="ml-1 font-sans text-xs text-gray-600 dark:text-gray-300">{comboLabels[r.combo] || r.combo}</span>}
                    </button>
                  ))}
                  {latestDayDelta.regressionCount > latestDayDelta.topRegressions.length && (
                    <span className="text-xs text-red-700 dark:text-red-400">
                      +{latestDayDelta.regressionCount - latestDayDelta.topRegressions.length} more
                    </span>
                  )}
                </div>
              </div>
            )}
            {latestDayDelta.topImprovements.length > 0 && (
              <div className="flex-1 px-4 py-3 bg-green-50/40 dark:bg-green-950/30">
                <div className="flex items-center gap-1.5 text-xs font-medium text-green-700 dark:text-green-400 mb-1.5">
                  <TrendingUp className="h-3.5 w-3.5" />
                  {latestDayDelta.improvementCount} improvement{latestDayDelta.improvementCount !== 1 ? 's' : ''}
                </div>
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
                  {latestDayDelta.topImprovements.map(i => (
                    <button
                      key={`${i.name}|${i.combo}`}
                      onClick={() => {
                        const op = processedData.find(o => o.operation_name === i.name);
                        if (op) setChartModalOp({ ...op, activeCombo: i.combo });
                      }}
                      className="font-mono text-green-700 dark:text-green-300 hover:text-green-900 dark:hover:text-green-200 hover:underline cursor-pointer"
                      title="Open trend chart"
                    >
                      {i.name} <span className="text-green-700 dark:text-green-400">{i.pct.toFixed(1)}%</span>
                      {isMulti && <span className="ml-1 font-sans text-xs text-gray-600 dark:text-gray-300">{comboLabels[i.combo] || i.combo}</span>}
                    </button>
                  ))}
                  {latestDayDelta.improvementCount > latestDayDelta.topImprovements.length && (
                    <span className="text-xs text-green-700 dark:text-green-400">
                      +{latestDayDelta.improvementCount - latestDayDelta.topImprovements.length} more
                    </span>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      <div className="mb-6 space-y-4">
        {/* Row 1 — Title + meta + view mode toggle */}
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100 mb-1">Daily Eltwise Performance Comparison</h2>
            <p className="text-sm text-gray-500 dark:text-gray-400">
              {filteredAndSortedData.length} operations
              {selectedCategories.length > 0 && ` (${selectedCategories.join(', ')} categories)`} • {displayedDateColumns.length}{!showAllColumns && displayedDateColumns.length < dateColumns.length ? ` of ${dateColumns.length}` : ''} days shown
              {hasMoreDays && (
                <>
                  <span className="ml-2 text-gray-700 dark:text-gray-300 font-medium">
                    ({currentlyLoaded} of {totalAvailable} runs loaded)
                  </span>
                  {loadingAll ? (
                    <span className="ml-2 inline-flex items-center gap-1 text-blue-600 dark:text-blue-400">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      Loading...
                    </span>
                  ) : (
                    <button
                      onClick={onLoadAllData}
                      className="ml-2 text-blue-600 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300 underline cursor-pointer font-normal"
                    >
                      Load {totalAvailable - currentlyLoaded} older run{totalAvailable - currentlyLoaded !== 1 ? 's' : ''}
                    </button>
                  )}
                </>
              )}
            </p>
          </div>

          <div className={`${showMobileFilters ? 'inline-flex' : 'hidden'} md:inline-flex border border-gray-300 dark:border-slate-600 rounded-lg overflow-hidden h-10 shrink-0 self-start`}>
            <button
              onClick={() => handleViewModeChange('table')}
              aria-pressed={viewMode === 'table'}
              className={`px-4 py-2 text-sm font-medium transition-all duration-300 ease-in-out border-r border-gray-300 dark:border-slate-600 ${
                viewMode === 'table'
                  ? 'bg-blue-600 text-white border-blue-600'
                  : 'bg-white dark:bg-slate-700 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-slate-600'
              }`}
            >
              Table
            </button>
            <button
              onClick={() => handleViewModeChange('chart')}
              aria-pressed={viewMode === 'chart'}
              className={`px-4 py-2 text-sm font-medium transition-all duration-300 ease-in-out ${
                viewMode === 'chart'
                  ? 'bg-blue-600 text-white'
                  : 'bg-white dark:bg-slate-700 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-slate-600'
              }`}
            >
              Charts
            </button>
          </div>
        </div>

        {/* Rows 2 & 3 — 4-column grid: Filter / Display / Actions / Sort */}
        {/* Two columns until there is room for four. The four-column tracks are
            minmax(0, …) so a track can never grow past its share: with plain
            `fr` the nowrap controls set a minimum width, and between 1024 and
            1280 px the grid overflowed the card (and, below ~1100 px, made the
            whole page scroll sideways). Four columns need ~1360 px to show
            the date range uncut. */}
        <div className="grid grid-cols-1 md:max-[1359px]:grid-cols-2 min-[1360px]:grid-cols-[minmax(0,1.4fr)_minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1fr)] gap-3">
          {/* Col 1 — Filter */}
          <div className="flex flex-col gap-2">
            <div className="hidden md:block text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wide">Filter</div>
            <div className="flex items-center gap-2">
              <div className="relative flex items-center flex-1">
                <Search className="absolute left-3 h-4 w-4 text-gray-400 pointer-events-none z-10" />
                <input
                  type="search"
                  aria-label="Search operations"
                  placeholder="Search operations..."
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  className="pl-10 pr-4 py-2 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-700 text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent w-full h-10"
                />
              </div>
              <button
                type="button"
                onClick={() => setShowMobileFilters((v) => !v)}
                className="md:hidden inline-flex items-center gap-1 px-3 h-10 border border-gray-300 dark:border-slate-600 rounded-lg bg-white dark:bg-slate-700 text-sm font-medium text-gray-700 dark:text-gray-200 shrink-0"
                aria-expanded={showMobileFilters}
                aria-label="Toggle more options"
              >
                <Filter className="h-4 w-4" />
                <ChevronDown className={`h-4 w-4 transition-transform duration-200 ${showMobileFilters ? 'rotate-180' : ''}`} />
              </button>
            </div>

            <div className={`${showMobileFilters ? 'flex' : 'hidden'} md:flex items-center gap-2 border border-gray-300 dark:border-slate-600 rounded-lg px-3 py-2 bg-white dark:bg-slate-700 h-10`}>
              <span className="text-xs font-medium text-gray-700 dark:text-gray-300 whitespace-nowrap">Date Range:</span>
              <input
                type="date"
                value={dateRange.start}
                onChange={(e) => setDateRange(prev => ({ ...prev, start: e.target.value }))}
                className="text-xs border-0 focus:ring-0 p-0 h-6 flex-1 min-w-0 bg-transparent text-gray-900 dark:text-gray-200 dark:[color-scheme:dark]"
                aria-label="Date range start"
              />
              <span className="text-gray-500 dark:text-gray-400">—</span>
              <input
                type="date"
                value={dateRange.end}
                onChange={(e) => setDateRange(prev => ({ ...prev, end: e.target.value }))}
                className="text-xs border-0 focus:ring-0 p-0 h-6 flex-1 min-w-0 bg-transparent text-gray-900 dark:text-gray-200 dark:[color-scheme:dark]"
                aria-label="Date range end"
              />
              {(dateRange.start || dateRange.end) && (
                <button
                  onClick={() => setDateRange({ start: '', end: '' })}
                  className="text-xs text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 shrink-0"
                  title="Clear date range"
                  aria-label="Clear date range"
                >
                  ✕
                </button>
              )}
            </div>
          </div>

          {/* Col 2 — Display */}
          <div className={`${showMobileFilters ? 'flex' : 'hidden'} md:flex flex-col gap-2`}>
            <div className="hidden md:block text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wide">Display</div>
            <div className="flex border border-gray-300 dark:border-slate-600 rounded-lg overflow-hidden h-10">
              {UNITS.map((unit) => (
                <button
                  key={unit}
                  onClick={() => setSelectedUnit(unit)}
                  aria-pressed={selectedUnit === unit}
                  className={`flex-1 px-3 py-2 text-sm font-medium transition-all duration-300 ease-in-out ${
                    selectedUnit === unit
                      ? 'bg-blue-600 text-white'
                      : 'bg-white dark:bg-slate-700 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-slate-600'
                  }`}
                >
                  {unit}
                </button>
              ))}
            </div>

            <div className="flex border border-gray-300 dark:border-slate-600 rounded-lg overflow-hidden bg-white dark:bg-slate-700 h-10">
              <label htmlFor="showAllColumns" className="flex-1 flex items-center gap-2 px-3 hover:bg-gray-50 dark:hover:bg-slate-600 cursor-pointer">
                <input
                  type="checkbox"
                  id="showAllColumns"
                  checked={showAllColumns}
                  onChange={(e) => setShowAllColumns(e.target.checked)}
                  className="rounded border-gray-300 text-blue-600 focus:ring-blue-500 shrink-0"
                />
                <span className="flex items-center text-sm font-medium text-gray-700 dark:text-gray-300 whitespace-nowrap">
                  {showAllColumns ? <Eye className="h-4 w-4 mr-1" /> : <EyeOff className="h-4 w-4 mr-1" />}
                  Show All Days
                </span>
                {!showAllColumns && significantColumns.length < dateColumns.length && (
                  <span className="text-xs text-gray-500 dark:text-gray-400 whitespace-nowrap">
                    ({dateColumns.length - significantColumns.length} hidden)
                  </span>
                )}
              </label>
              <label htmlFor="groupByCategory" className="flex-1 flex items-center gap-2 px-3 hover:bg-gray-50 dark:hover:bg-slate-600 cursor-pointer border-l border-gray-300 dark:border-slate-600 min-w-0">
                <input
                  type="checkbox"
                  id="groupByCategory"
                  checked={groupByCategory}
                  onChange={(e) => setGroupByCategory(e.target.checked)}
                  className="rounded border-gray-300 text-blue-600 focus:ring-blue-500 shrink-0"
                />
                <span className="text-sm font-medium text-gray-700 dark:text-gray-300 whitespace-nowrap">
                  Group by Category
                </span>
              </label>
            </div>
          </div>

          {/* Col 3 — Actions */}
          <div className={`${showMobileFilters ? 'flex' : 'hidden'} md:flex flex-col gap-2`}>
            <div className="hidden md:block text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wide">Actions</div>
            <div className="relative" ref={filterRef}>
              <button
                onClick={() => setShowFilters(!showFilters)}
                aria-expanded={showFilters}
                className="flex items-center justify-between w-full px-4 py-2 border border-gray-300 dark:border-slate-600 rounded-lg bg-white dark:bg-slate-700 hover:bg-gray-50 dark:hover:bg-slate-600 text-sm font-medium text-gray-700 dark:text-gray-200 h-10"
              >
                <span className="inline-flex items-center">
                  <Filter className="h-4 w-4 mr-2" />
                  Filter Categories
                  {selectedCategories.length > 0 && (
                    <span className="ml-2 px-2 py-0.5 bg-blue-100 text-blue-800 rounded-full text-xs">
                      {selectedCategories.length}
                    </span>
                  )}
                </span>
                <ChevronDown className={`h-4 w-4 transition-transform duration-200 ${showFilters ? 'rotate-180' : ''}`} />
              </button>

              {showFilters && (
                <div className="absolute top-full mt-2 right-0 z-50 bg-white dark:bg-slate-800 border border-gray-300 dark:border-slate-600 rounded-lg shadow-lg p-4 w-96 max-w-[calc(100vw-3rem)]">
                  <div className="text-sm font-medium text-gray-700 dark:text-gray-300 mb-3">Select Operation Categories:</div>

                  <div className="space-y-4">
                    {/* Forward Operations */}
                    <div>
                      <div className="text-xs font-medium text-gray-500 dark:text-gray-400 mb-2 uppercase tracking-wide">Forward Operations</div>
                      <div className="grid grid-cols-2 gap-2">
                        {['Unary', 'Unary Inplace', 'Binary Arithmetic', 'Binary Comparison', 'Binary Logical', 'Binary Inplace', 'Ternary', 'Reduction', 'Complex'].map((category) => (
                          <label key={category} className="flex items-center space-x-2 text-sm">
                            <input
                              type="checkbox"
                              checked={selectedCategories.includes(category)}
                              onChange={() => handleCategoryToggle(category)}
                              className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                            />
                            <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${getCategoryColor(category)}`}>
                              {category}
                            </span>
                          </label>
                        ))}
                      </div>
                    </div>

                    {/* Backward Operations */}
                    <div>
                      <div className="text-xs font-medium text-gray-500 dark:text-gray-400 mb-2 uppercase tracking-wide">Backward Operations</div>
                      <div className="grid grid-cols-2 gap-2">
                        {['Unary Backward', 'Binary Backward', 'Ternary Backward', 'Reduction Backward'].map((category) => (
                          <label key={category} className="flex items-center space-x-2 text-sm">
                            <input
                              type="checkbox"
                              checked={selectedCategories.includes(category)}
                              onChange={() => handleCategoryToggle(category)}
                              className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                            />
                            <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${getCategoryColor(category)}`}>
                              {category}
                            </span>
                          </label>
                        ))}
                      </div>
                    </div>
                  </div>

                  {selectedCategories.length > 0 && (
                    <div className="mt-4 pt-3 border-t border-gray-200 dark:border-slate-700 flex items-center justify-between">
                      <span className="text-sm text-gray-600 dark:text-gray-300">{selectedCategories.length} categories selected</span>
                      <button
                        onClick={() => setSelectedCategories([])}
                        className="text-sm text-blue-600 hover:text-blue-700 font-medium"
                      >
                        Clear all
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="relative" ref={exportRef}>
              <button
                onClick={() => setShowExportMenu(!showExportMenu)}
                aria-expanded={showExportMenu}
                className="flex items-center justify-between w-full px-4 py-2 border border-gray-300 dark:border-slate-600 rounded-lg bg-white dark:bg-slate-700 hover:bg-gray-50 dark:hover:bg-slate-600 text-sm font-medium text-gray-700 dark:text-gray-200 h-10"
                title="Export as CSV"
              >
                <span className="inline-flex items-center">
                  <Download className="h-4 w-4 mr-2" />
                  Export CSV
                </span>
                <ChevronDown className={`h-4 w-4 transition-transform duration-200 ${showExportMenu ? 'rotate-180' : ''}`} />
              </button>

              {showExportMenu && (
                <div className="absolute top-full mt-2 right-0 z-50 bg-white dark:bg-slate-800 border border-gray-300 dark:border-slate-600 rounded-lg shadow-lg py-2 min-w-64">
                  <div className="px-4 py-2 text-xs text-gray-500 dark:text-gray-400 border-b border-gray-200 dark:border-slate-600">
                    Export Options
                  </div>
                  <button
                    onClick={() => exportAsCSV('current')}
                    className="w-full text-left px-4 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-slate-700 flex items-center justify-between"
                  >
                    <span>Current View</span>
                    <span className="text-xs text-gray-500 dark:text-gray-400">
                      {displayedDateColumns.length} day{displayedDateColumns.length !== 1 ? 's' : ''}
                    </span>
                  </button>
                  <button
                    onClick={() => exportAsCSV('latest')}
                    className="w-full text-left px-4 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-slate-700"
                  >
                    Latest Day Only
                  </button>
                  <button
                    onClick={() => exportAsCSV('all')}
                    className="w-full text-left px-4 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-slate-700"
                  >
                    <div className="flex items-center justify-between">
                      <span>All Loaded Days</span>
                      <span className="text-xs text-gray-500 dark:text-gray-400">
                        {allDateColumns.length} day{allDateColumns.length !== 1 ? 's' : ''}
                      </span>
                    </div>
                    <div className="text-xs text-gray-400 mt-0.5">
                      Ignores filters & view settings
                    </div>
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Col 4 — Sort */}
          <div className={`${showMobileFilters ? 'flex' : 'hidden'} md:flex flex-col gap-2`}>
            <div className="hidden md:block text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wide">Sort</div>
            <div className="flex border border-gray-300 dark:border-slate-600 rounded-lg overflow-hidden h-10">
              <button
                onClick={() => handlePerformanceSort('none')}
                aria-pressed={performanceSort === 'none'}
                className={`flex-1 px-2 py-2 text-sm font-medium transition-all duration-300 ease-in-out flex items-center justify-center whitespace-nowrap ${
                  performanceSort === 'none'
                    ? 'bg-blue-600 text-white'
                    : 'bg-white dark:bg-slate-700 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-slate-600'
                }`}
              >
                None
              </button>
              <button
                onClick={() => handlePerformanceSort('most-improved')}
                aria-pressed={performanceSort === 'most-improved'}
                className={`flex-1 px-2 py-2 text-sm font-medium transition-all duration-300 ease-in-out flex items-center justify-center whitespace-nowrap border-l border-gray-300 dark:border-slate-600 ${
                  performanceSort === 'most-improved'
                    ? 'bg-green-600 text-white'
                    : 'bg-white dark:bg-slate-700 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-slate-600'
                }`}
              >
                Improved
              </button>
              <button
                onClick={() => handlePerformanceSort('most-degraded')}
                aria-pressed={performanceSort === 'most-degraded'}
                className={`flex-1 px-2 py-2 text-sm font-medium transition-all duration-300 ease-in-out flex items-center justify-center whitespace-nowrap border-l border-gray-300 dark:border-slate-600 ${
                  performanceSort === 'most-degraded'
                    ? 'bg-red-600 text-white'
                    : 'bg-white dark:bg-slate-700 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-slate-600'
                }`}
              >
                Degraded
              </button>
            </div>
            <span className="text-xs text-gray-500 dark:text-gray-400">
              Based on latest column{isMulti ? ` of ${primaryLabel}` : ''}
            </span>
          </div>
        </div>
      </div>

      {/* Lower is better indicator - right above table */}
      <div className="flex justify-end mb-2">
        <span className="inline-flex items-center gap-1 text-xs font-medium text-gray-600 dark:text-gray-300 bg-gray-50 dark:bg-slate-700 px-3 py-1 rounded border border-gray-200 dark:border-slate-600">
          <TrendingUp className="h-3.5 w-3.5 text-green-600" />
          Lower is better
        </span>
      </div>

      {viewMode === 'chart' ? (
        <div className={`space-y-6 mt-4 transition-opacity duration-150 ${isTransitioning ? 'opacity-0' : 'opacity-100'}`}>
          {isMulti && filteredAndSortedData.length > 0 && (
            <ChartLegend series={chartSeriesFor(filteredAndSortedData[0])} className="px-1" />
          )}
          {filteredAndSortedData.map((operation) => {
            const series = chartSeriesFor(operation);
            return (
              <div key={operation.operation_name} className="bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-lg p-4">
                <div className="flex items-center justify-between mb-4">
                  <h3 className="font-semibold text-gray-900 dark:text-gray-100">{operation.operation_name}</h3>
                  <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${getCategoryColor(getOperationCategory(operation.operation_name))}`}>
                    {getOperationCategory(operation.operation_name)}
                  </span>
                </div>
                <LazyMount height={200}>
                  <Suspense fallback={<ChartFallback height={200} />}>
                    <TrendLineChart
                      data={buildChartRows(displayedDateColumns, series, toUnit)}
                      unit={selectedUnit}
                      height={200}
                      series={series}
                      animate={false}
                    />
                  </Suspense>
                </LazyMount>
              </div>
            );
          })}
          {filteredAndSortedData.length === 0 && (
            <p className="text-center py-8 text-gray-500 dark:text-gray-400">No operations match your search criteria.</p>
          )}
        </div>
      ) : (
        <>
        <PerformanceLegend />
        <div className={`overflow-x-auto relative transition-opacity duration-150 ${isTransitioning ? 'opacity-0' : 'opacity-100'}`} ref={tableScrollRef} style={{ maxHeight: '70vh' }}>
          <table className="min-w-full relative" style={{ borderCollapse: 'separate', borderSpacing: 0 }}>
          <thead className="table-thead-sticky">
            <tr>
              <SortableHeader sortConfig={sortConfig} performanceSort={performanceSort} onSort={handleSort} sortKey="operation_name" className="table-sticky-left-0 bg-gray-50 dark:bg-slate-800 text-center border-r border-gray-200 dark:border-slate-700 px-4 z-50">
                Operation
              </SortableHeader>
              <th scope="col" className={`${isMulti ? '' : 'hidden md:table-cell'} table-header text-center table-sticky-left-180 bg-gray-50 dark:bg-slate-800 border-r border-gray-200 dark:border-slate-700 px-1 md:px-3 z-50 whitespace-nowrap`}>
                {isMulti && <span className="md:hidden">Config</span>}
                <span className={isMulti ? 'hidden md:inline' : ''}>Trend</span>
              </th>
              {displayedDateColumns.map((dateObj, index) => (
                <SortableHeader sortConfig={sortConfig} performanceSort={performanceSort} onSort={handleSort} key={dateObj.date} sortKey={dateObj.date} className="min-w-24 text-center">
                  <div className="flex flex-col items-center leading-tight">
                    <span title={dateObj.date}>{formatCompactDate(dateObj.date)}</span>
                    <span className="text-xs text-blue-600 dark:text-blue-400 font-mono">{dateObj.commitId}</span>
                    {index === displayedDateColumns.length - 1 && (
                      <span className="text-[10px] text-green-700 font-semibold">Latest</span>
                    )}
                  </div>
                </SortableHeader>
              ))}
            </tr>
          </thead>
          <tbody>
            {groupByCategory ? (
              Object.entries(groupedData).map(([category, operations]) => (
                <React.Fragment key={category}>
                  <tr className="bg-gray-100 dark:bg-slate-900/70 border-t-2 border-gray-300 dark:border-slate-600">
                    <td colSpan={2 + displayedDateColumns.length} className="py-2 px-4 font-semibold text-gray-700 dark:text-gray-200 text-left">
                      <span className={`inline-flex items-center px-3 py-1 rounded-full text-sm font-medium ${getCategoryColor(category)}`}>
                        {category} ({operations.length})
                      </span>
                    </td>
                  </tr>
                  {operations.map((operation, rowIdx) => (
                    <OpBlock key={operation.operation_name} operation={operation} blockIdx={rowIdx} displayedDateColumns={displayedDateColumns} selectedUnit={selectedUnit} comboLabels={comboLabels} onOpenChart={openChartFor} />
                  ))}
                </React.Fragment>
              ))
            ) : (
              filteredAndSortedData.map((operation, index) => (
                <OpBlock key={operation.operation_name} operation={operation} blockIdx={index} displayedDateColumns={displayedDateColumns} selectedUnit={selectedUnit} comboLabels={comboLabels} onOpenChart={openChartFor} />
              ))
            )}
          </tbody>
        </table>
        </div>
        </>
      )}

      {filteredAndSortedData.length === 0 && viewMode === 'table' && (
        <div className="text-center py-8">
          <Search className="h-8 w-8 text-gray-400 mx-auto mb-2" />
          <p className="text-gray-500 dark:text-gray-400">No operations match your search criteria.</p>
        </div>
      )}

       <div className="mt-4 border-t border-gray-200 dark:border-slate-700 pt-4 space-y-3">
         <div className="flex flex-wrap items-center justify-between gap-y-2 text-xs text-gray-500 dark:text-gray-400">
           <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
             <div className="flex items-center">
               <TrendingUp className="h-3 w-3 text-green-600 mr-1" />
               <span>Performance improved ({'>'}5% faster)</span>
             </div>
             <div className="flex items-center">
               <TrendingDown className="h-3 w-3 text-red-600 mr-1" />
               <span>Performance degraded ({'>'}5% slower)</span>
             </div>
             <div className="flex items-center">
               <Minus className="h-3 w-3 text-gray-400 mr-1" />
               <span>Stable (±5%)</span>
             </div>
           </div>
           <div>
             All times shown in {selectedUnit === 'μs' ? 'microseconds' : selectedUnit === 'ns' ? 'nanoseconds' : selectedUnit === 'ms' ? 'milliseconds' : 'seconds'} • Click column headers to sort by values • Use Performance Sort for trend analysis • Filter by category
           </div>
         </div>
         
         <div className="space-y-2 text-xs text-gray-500 dark:text-gray-400">
           <div className="flex items-center">
             <span className="mr-3 font-medium">Forward Operations:</span>
             <div className="flex flex-wrap items-center gap-2">
               <div className="flex items-center">
                 <div className="w-3 h-3 bg-blue-100 rounded mr-1"></div>
                 <span>Unary</span>
               </div>
               <div className="flex items-center">
                 <div className="w-3 h-3 bg-green-100 rounded mr-1"></div>
                 <span>Binary Arith</span>
               </div>
               <div className="flex items-center">
                 <div className="w-3 h-3 bg-green-200 rounded mr-1"></div>
                 <span>Binary Comp</span>
               </div>
               <div className="flex items-center">
                 <div className="w-3 h-3 bg-green-300 rounded mr-1"></div>
                 <span>Binary Logic</span>
               </div>
               <div className="flex items-center">
                 <div className="w-3 h-3 bg-purple-100 rounded mr-1"></div>
                 <span>Ternary</span>
               </div>
               <div className="flex items-center">
                 <div className="w-3 h-3 bg-orange-100 rounded mr-1"></div>
                 <span>Reduction</span>
               </div>
               <div className="flex items-center">
                 <div className="w-3 h-3 bg-pink-100 rounded mr-1"></div>
                 <span>Complex</span>
               </div>
             </div>
           </div>
           <div className="flex items-center">
             <span className="mr-3 font-medium">Backward Operations:</span>
             <div className="flex flex-wrap items-center gap-2">
               <div className="flex items-center">
                 <div className="w-3 h-3 bg-gray-100 dark:bg-slate-500 rounded mr-1"></div>
                 <span>Unary BW</span>
               </div>
               <div className="flex items-center">
                 <div className="w-3 h-3 bg-gray-200 dark:bg-slate-400 rounded mr-1"></div>
                 <span>Binary BW</span>
               </div>
               <div className="flex items-center">
                 <div className="w-3 h-3 bg-gray-300 rounded mr-1"></div>
                 <span>Ternary BW</span>
               </div>
               <div className="flex items-center">
                 <div className="w-3 h-3 bg-gray-400 rounded mr-1"></div>
                 <span>Reduction BW</span>
               </div>
             </div>
           </div>
         </div>
       </div>

       {(() => {
         // What the dialog shows: the row / strip entry the reader clicked, or
         // else the operation a link asked for.
         const modalOp = chartModalOp
           || (linkedOp && processedData.find((o) => o.operation_name === linkedOp))
           || null;
         if (!modalOp) return null;
         // One line per compared combo; the clicked sub-row's combo (or the
         // primary one, when opened from the latest-day strip) is emphasised.
         const series = chartSeriesFor(modalOp);
         const category = getOperationCategory(modalOp.operation_name);
         return (
           <ChartModal
             operationName={modalOp.operation_name}
             category={category}
             categoryClass={getCategoryColor(category)}
             series={series}
             emphasis={modalOp.activeCombo ?? null}
             rows={buildChartRows(displayedDateColumns, series, toUnit)}
             unit={selectedUnit}
             onClose={closeChartModal}
           />
         );
       })()}
     </div>
   );
 };

 export default PerformanceTable;