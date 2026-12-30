import React, { useState } from 'react';
import { GitBranch, Zap, Activity, Cpu, Settings, Database, Info, Copy, Check, ExternalLink, AlertTriangle } from 'lucide-react';

// git_commit_id is the tt-metal commit that was benchmarked — perf_measurement_script.py
// runs `git rev-parse HEAD` from the tt-metal checkout (TT_METAL_HOME), not this repo.
// So the commit link must point at the tt-metal repo, where the SHA actually resolves.
const COMMIT_BASE_URL = 'https://github.com/tenstorrent/tt-metal/commit/';

// Show the measurement date as an unambiguous YYYY-MM-DD by slicing it straight
// from the ISO string (e.g. "2026-06-21T02:03:44.546584" -> "2026-06-21").
// Avoids locale-specific formats like 6/21/2026, and stays correct even if the
// field ever becomes date-only (where `new Date(...)` would parse as UTC
// midnight and could render a day earlier for western viewers).
function formatDateKey(isoString) {
  if (typeof isoString !== 'string') return '';
  return isoString.slice(0, 10);
}

// Board, dtype and shape are read from the combo key `<board?>_<dtype>_<shape>`
// — the same key the index and the data directories use. The LAST two segments
// are always dtype and shape; anything before them names the board, and no
// board segment means N150 (the original board, kept implicit so the four
// existing combos never had to move).
//
// NOTE: parse from the END, never by fixed position — an unknown key used to
// fall back silently to "N150 / [1,1,32,32]", so a key format change rendered
// a confidently WRONG banner with no error. Anything unrecognised now renders
// the raw segment, so a mistake is visible instead of plausible.
// Longest list of operation names spelled out per combo in the banner.
const MAX_FAILED_SHOWN = 12;

const DEVICE_LABEL = { n150: 'Wormhole N150', p100a: 'Blackhole P100a' };
const SHAPE_LABEL = { '32x32': '[1, 1, 32, 32]', '256x256': '[1, 1, 256, 256]' };
const DTYPE_LABEL = { bf16: 'BFLOAT16', fp32: 'FLOAT32' };

// `missing` (from utils/missingTimings.js): supported operations with no timing in
// the latest run, per compared combo. An op that stops producing a number is as
// noteworthy as one that got slower, and is otherwise just a dash in its row.
//
// `stale` (from utils/freshness.js): compared combos whose newest result is
// older than a nightly run should be — the night was missed, so what is on
// screen is not "last night".
const TestConfigBanner = ({ summaryStats, combo = 'bf16_32x32', comboCount = 1, missing = [], stale = [], comboLabels = {} }) => {
  const [copied, setCopied] = useState(false);
  const parts = String(combo).split('_');
  const shapeKey = parts[parts.length - 1];
  const dtypeKey = parts[parts.length - 2];
  const boardKey = parts.length > 2 ? parts.slice(0, -2).join('_') : 'n150';
  const deviceLabel = DEVICE_LABEL[boardKey] || boardKey;
  const shapeLabel = SHAPE_LABEL[shapeKey] || shapeKey;
  const dtypeLabel = DTYPE_LABEL[dtypeKey] || String(dtypeKey).toUpperCase();
  // In multi-combo mode the banner reflects the PRIMARY combo; a hint tells the
  // reader the table below is showing several combos side by side.
  const multi = comboCount > 1;

  const copyCommit = async (sha) => {
    try {
      await navigator.clipboard.writeText(sha);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard can be blocked (insecure context / permissions). Fail quietly —
      // the commit is still visible and the link still works.
    }
  };

  return (
    <div className="glass-card mb-8 border-l-4 border-blue-500">
      <div className="flex items-center justify-between flex-wrap gap-4">
        <div className="flex items-center gap-2">
          <div className="bg-blue-100 dark:bg-blue-900/40 p-2 rounded-lg">
            <Info className="h-5 w-5 text-blue-600" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-200">Test Configuration</h3>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              {multi
                ? `Primary combo · ${comboCount} combos compared in the table`
                : 'Hardware and test parameters'}
            </p>
          </div>
        </div>
        
        <div className="grid grid-cols-2 gap-x-3 gap-y-3 w-full md:w-auto md:flex md:items-center md:gap-6 md:flex-wrap">
          <div className="flex items-center gap-2 min-w-0">
            <Cpu className="h-4 w-4 text-gray-400 dark:text-gray-500 shrink-0" />
            <div className="min-w-0">
              <p className="text-xs text-gray-500 dark:text-gray-400">Device</p>
              <p className="text-sm font-semibold text-gray-900 dark:text-gray-100 truncate">{deviceLabel}</p>
            </div>
          </div>

          <div className="flex items-center gap-2 min-w-0">
            <Settings className="h-4 w-4 text-gray-400 dark:text-gray-500 shrink-0" />
            <div className="min-w-0">
              <p className="text-xs text-gray-500 dark:text-gray-400">Shape</p>
              <p className="text-sm font-semibold text-gray-900 dark:text-gray-100 font-mono truncate">{shapeLabel}</p>
            </div>
          </div>

          <div className="flex items-center gap-2 min-w-0">
            <Zap className="h-4 w-4 text-gray-400 dark:text-gray-500 shrink-0" />
            <div className="min-w-0">
              <p className="text-xs text-gray-500 dark:text-gray-400">Data Type</p>
              <p className="text-sm font-semibold text-gray-900 dark:text-gray-100 font-mono truncate">{dtypeLabel}</p>
            </div>
          </div>

          <div className="flex items-center gap-2 min-w-0">
            <Database className="h-4 w-4 text-gray-400 dark:text-gray-500 shrink-0" />
            <div className="min-w-0">
              <p className="text-xs text-gray-500 dark:text-gray-400">Memory Config</p>
              <p className="text-sm font-semibold text-gray-900 dark:text-gray-100 truncate">DRAM</p>
            </div>
          </div>

          {summaryStats && (
            <>
              <div className="hidden md:block h-8 w-px bg-gray-300 dark:bg-slate-600"></div>

              <div className="flex items-center gap-2 min-w-0">
                <Activity className="h-4 w-4 text-gray-400 dark:text-gray-500 shrink-0" />
                <div className="min-w-0">
                  <p className="text-xs text-gray-500 dark:text-gray-400">Total Operations</p>
                  <p className="text-sm font-semibold text-gray-900 dark:text-gray-100 truncate">{summaryStats.totalOperations}</p>
                </div>
              </div>

              <div className="flex items-center gap-2 min-w-0">
                <GitBranch className="h-4 w-4 text-gray-400 dark:text-gray-500 shrink-0" />
                <div className="min-w-0">
                  <p className="text-xs text-gray-500 dark:text-gray-400">Latest Commit</p>
                  <p className="text-sm font-semibold text-gray-900 dark:text-gray-100 font-mono flex flex-wrap items-center gap-x-1.5">
                    {summaryStats.gitCommitFull ? (
                      <>
                        <a
                          href={COMMIT_BASE_URL + summaryStats.gitCommitFull}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-blue-600 hover:text-blue-800 hover:underline"
                          title="View this commit on GitHub"
                        >
                          {summaryStats.gitCommit}
                          <ExternalLink className="h-3 w-3" aria-hidden="true" />
                        </a>
                        <button
                          type="button"
                          onClick={() => copyCommit(summaryStats.gitCommitFull)}
                          className="text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 transition-colors"
                          title="Copy full commit SHA"
                          aria-label={copied ? 'Commit SHA copied' : 'Copy full commit SHA'}
                        >
                          {copied ? (
                            <Check className="h-3.5 w-3.5 text-green-600" aria-hidden="true" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                          )}
                        </button>
                      </>
                    ) : (
                      <span className="text-gray-900 dark:text-gray-100">{summaryStats.gitCommit}</span>
                    )}
                    <span className="text-xs text-gray-500 dark:text-gray-400">
                      ({formatDateKey(summaryStats.lastUpdated)})
                    </span>
                  </p>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
      {missing.length + stale.length > 0 && (
        <div className="mt-4 pt-3 border-t border-gray-200 dark:border-slate-700 flex items-start gap-2 text-xs text-amber-800 dark:text-amber-200">
          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
          <ul className="space-y-1">
            {stale.map((s) => (
              <li key={`stale-${s.combo}`}>
                <span className="font-semibold">
                  No new result for {comboLabels[s.combo] || s.combo} since {s.date}
                </span>
                {` (${s.ageDays < 1 ? 'more than a day' : `${s.ageDays} day${s.ageDays !== 1 ? 's' : ''}`} ago). The nightly run may have failed; the numbers shown are from that date.`}
              </li>
            ))}
            {missing.map((m) => {
              const shown = m.operations.slice(0, MAX_FAILED_SHOWN);
              return (
                <li key={m.combo}>
                  <span className="font-semibold">
                    {m.count} supported operation{m.count !== 1 ? 's' : ''} produced no timing on {m.date} ({comboLabels[m.combo] || m.combo})
                  </span>
                  {shown.length > 0 && (
                    <>
                      {': '}
                      <span className="font-mono break-words">{shown.join(', ')}</span>
                      {m.count > shown.length && ` and ${m.count - shown.length} more`}
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
};

const OverviewCards = (props) => {
  return <TestConfigBanner {...props} />;
};

export default OverviewCards; 