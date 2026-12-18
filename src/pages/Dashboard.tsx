import React, { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Clock,
  Play,
  Plus,
  ShieldCheck,
  Square,
  X,
} from 'lucide-react';
import { V7EvaluationList } from '../components/V7EvaluationList';
import { apiFetch } from '../lib/api';
import {
  formatInr,
  formatIstShort,
  type V7DashboardResponse,
  type V7SymbolEvaluation,
} from '../v7Types';

interface DashboardProps {
  data: V7DashboardResponse | undefined;
  isLoading: boolean;
  selectedUniverse: string;
  onUniverseChange: (u: string) => void;
  onSelectSymbol: (symbol: string) => void;
}

export const Dashboard: React.FC<DashboardProps> = ({
  data,
  isLoading,
  selectedUniverse,
  onUniverseChange,
  onSelectSymbol,
}) => {
  const qc = useQueryClient();
  const [trackModal, setTrackModal] = useState<{
    symbol: string;
    entry: string;
    stop: string;
    target: string;
    isSimulation: boolean;
    notes: string;
  } | null>(null);
  const [posBusy, setPosBusy] = useState(false);
  const [runActionBusy, setRunActionBusy] = useState(false);

  const openTrackForItem = (item: V7SymbolEvaluation) => {
    const px = item.price.displayPrice ?? item.risk.nextTrigger ?? 0;
    const stop = item.risk.invalidationLevel ?? (px > 0 ? Number((px * 0.96).toFixed(2)) : 0);
    const target = item.risk.mainResistance ?? (px > 0 ? Number((px * 1.05).toFixed(2)) : 0);
    setTrackModal({
      symbol: item.symbol,
      entry: px ? String(px.toFixed(2)) : '',
      stop: stop ? String(stop.toFixed(2)) : '',
      target: target ? String(target.toFixed(2)) : '',
      isSimulation: true,
      notes: `${item.setupLabel}`,
    });
  };

  const handleSavePosition = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trackModal) return;
    setPosBusy(true);
    try {
      await apiFetch('/api/v7/positions', {
        method: 'POST',
        body: JSON.stringify({
          symbol: trackModal.symbol.trim().toUpperCase(),
          assumedEntryPrice: Number(trackModal.entry),
          initialStop: Number(trackModal.stop),
          targetPrice: trackModal.target ? Number(trackModal.target) : null,
          isSimulation: trackModal.isSimulation,
          notes: trackModal.notes.trim() || null,
        }),
      });
      setTrackModal(null);
      await qc.invalidateQueries({ queryKey: ['v7-dashboard'] });
    } finally {
      setPosBusy(false);
    }
  };

  const handleClosePosition = async (positionId: string, currentPrice?: number | null) => {
    setPosBusy(true);
    try {
      await apiFetch(`/api/v7/positions/${encodeURIComponent(positionId)}/close`, {
        method: 'POST',
        body: JSON.stringify({
          exitPrice: currentPrice ?? null,
          exitReason: 'Closed from Dashboard',
        }),
      });
      await qc.invalidateQueries({ queryKey: ['v7-dashboard'] });
    } finally {
      setPosBusy(false);
    }
  };

  const handleRunAction = async (action: 'cancel' | 'resume', runId: string) => {
    setRunActionBusy(true);
    try {
      await apiFetch(`/api/v7/runs/${encodeURIComponent(runId)}/${action}`, {
        method: 'POST',
      });
      await qc.invalidateQueries({ queryKey: ['v7-dashboard'] });
      await qc.invalidateQueries({ queryKey: ['v7-runs'] });
    } finally {
      setRunActionBusy(false);
    }
  };

  if (isLoading && !data) {
    return (
      <div className="rounded-lg border border-slate-800 bg-[#0F1522] p-8 text-center text-sm text-slate-400">
        Loading NSE setups...
      </div>
    );
  }

  const earlyEntries = data?.sections.earlyEntries ?? [];
  const preparing = data?.sections.preparing ?? [];
  const breakouts = data?.sections.breakoutsAndRetests ?? [];
  const openPositions = data?.openPositions ?? [];
  const cov = data?.coverage;
  const part = cov?.partitionCounts;
  const activeRun = data?.activeRun;
  const lastComplete = data?.lastCompleteSnapshot;
  const breadth = data?.breadth;

  return (
    <div className="space-y-6">
      {/* Compact Snapshot, Partition Coverage & Universe Selector Strip */}
      <div className="rounded-lg border border-slate-800 bg-[#0F1522] px-4 py-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs">
            <div className="flex items-center gap-1.5 text-slate-300">
              <Clock className="w-3.5 h-3.5 text-emerald-400" />
              <span>Last data:</span>
              <span className="font-mono text-slate-100">
                {formatIstShort(data?.lastDataTimestamp)}
              </span>
            </div>

            <div className="flex items-center gap-1.5 text-slate-300">
              <CheckCircle2 className="w-3.5 h-3.5 text-sky-400" />
              <span>Eligibility (independent):</span>
              <span className="font-mono text-slate-100">
                {cov?.watchEligible ?? 0} watch · {cov?.triggerEligible ?? 0} live-trigger / {cov?.totalSymbols ?? 0}
              </span>
            </div>

            <div className="flex items-center gap-1.5 text-slate-300">
              <ShieldCheck className="w-3.5 h-3.5 text-slate-400" />
              <span>Snapshot:</span>
              <span className="font-mono text-slate-200">
                {lastComplete
                  ? `Complete (${formatIstShort(lastComplete.completedAt)})`
                  : 'No complete snapshot yet'}
              </span>
            </div>

            {data?.liveEntryDeliveryEnabled === false && (
              <span className="px-2 py-0.5 text-[11px] rounded border border-amber-500/30 bg-amber-500/10 text-amber-200">
                Entry delivery suppressed (dev) · Exit monitoring active
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <label htmlFor="dash-universe" className="text-xs text-slate-400">
              Universe
            </label>
            <select
              id="dash-universe"
              value={selectedUniverse}
              onChange={(e) => onUniverseChange(e.target.value)}
              className="text-xs rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1 text-slate-200 focus:outline-none focus:ring-1 focus:ring-emerald-500"
            >
              <option value="NIFTY_500">Nifty 500</option>
              <option value="NIFTY_50">Nifty 50</option>
              <option value="NIFTY_100">Nifty 100</option>
              <option value="NIFTY_200">Nifty 200</option>
              <option value="CUSTOM_WATCHLIST">Custom Watchlist</option>
            </select>
          </div>
        </div>

        {/* Exact Scoped Partition Counts (disjoint buckets summing strictly to frozen membership) */}
        {part && (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800/80 text-[11px]">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-slate-400">
              <span className="font-sans text-slate-500">Universe partition:</span>
              <span>
                Analyzed <strong className="text-emerald-300">{part.analyzed}</strong>
              </span>
              <span>
                Blocked <strong className="text-slate-200">{part.terminalBlocked}</strong>
              </span>
              <span>
                Pending <strong className="text-sky-300">{part.pending}</strong>
              </span>
              <span>
                Running <strong className="text-amber-300">{part.running}</strong>
              </span>
              <span>
                Retry Due <strong className="text-amber-300">{part.retryDue}</strong>
              </span>
              <span className="text-slate-500">
                (Total {part.analyzed + part.terminalBlocked + part.pending + part.running + part.retryDue} / {cov?.totalSymbols ?? 0})
              </span>
            </div>

            {activeRun && (
              <div className="flex items-center gap-2">
                <span className="inline-flex items-center gap-1 font-mono text-emerald-300">
                  <Activity className="w-3 h-3" />
                  Run {activeRun.status}:{' '}
                  {activeRun.processedSymbols ??
                    (activeRun.analyzedCount ?? 0) +
                      (activeRun.blockedCount ?? 0) +
                      (activeRun.terminalErrorCount ?? 0)}
                  /{activeRun.totalSymbols}
                </span>
                {(activeRun.status === 'RUNNING' || activeRun.status === 'PENDING') && (
                  <button
                    type="button"
                    disabled={runActionBusy}
                    onClick={() => handleRunAction('cancel', activeRun.runId)}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-rose-500/40 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20"
                  >
                    <Square className="w-2.5 h-2.5" /> Cancel
                  </button>
                )}
                {activeRun.status === 'PARTIAL' && (
                  <button
                    type="button"
                    disabled={runActionBusy}
                    onClick={() => handleRunAction('resume', activeRun.runId)}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-sky-500/40 bg-sky-500/10 text-sky-300 hover:bg-sky-500/20"
                  >
                    <Play className="w-2.5 h-2.5" /> Resume
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {data?.dataStatus.warning && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
          <span>{data.dataStatus.warning}</span>
        </div>
      )}

      {/* Market Breadth & Sector Leadership Summary (Scoped with Explicit Coverage Denominator) */}
      {breadth && breadth.membershipCount > 0 && (
        <section
          aria-labelledby="sec-breadth"
          className="rounded-lg border border-slate-800 bg-[#0F1522] p-4 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <BarChart3 className="w-4 h-4 text-sky-400" />
              <h2 id="sec-breadth" className="text-sm font-semibold text-slate-100">
                Universe Breadth &amp; Sector Ranking ({selectedUniverse})
              </h2>
            </div>
            <span className="text-xs font-mono text-slate-400">
              Valid coverage: {breadth.validCoverageCount} / {breadth.membershipCount} (
              {typeof breadth.coveragePct === 'number' ? `${breadth.coveragePct.toFixed(1)}%` : '—'})
            </span>
          </div>

          {breadth.coverageNotice && (
            <div className="rounded border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-200 flex items-center gap-2">
              <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              <span>{breadth.coverageNotice}</span>
            </div>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
            <div className="rounded border border-slate-800 bg-[#121929] p-2.5">
              <div className="text-[10px] text-slate-400">Advances / Declines / Unchanged</div>
              <div className="font-mono text-sm font-semibold mt-0.5">
                <span className="text-emerald-300">{breadth.advances}</span>
                <span className="text-slate-500 mx-1">/</span>
                <span className="text-rose-300">{breadth.declines}</span>
                <span className="text-slate-500 mx-1">/</span>
                <span className="text-slate-300">{breadth.unchanged ?? 0}</span>
              </div>
              <div className="text-[10px] text-slate-500 mt-0.5">
                Above EMA21:{' '}
                {typeof breadth.pctAboveEma21 === 'number' ? `${breadth.pctAboveEma21.toFixed(0)}%` : '—'}
                {breadth.metricDenominators ? ` (n=${breadth.metricDenominators.ema21})` : ''}
                {(breadth.missingPriceCount ?? 0) > 0 ? ` · ${breadth.missingPriceCount} no px` : ''}
              </div>
            </div>
            <div className="rounded border border-slate-800 bg-[#121929] p-2.5">
              <div className="text-[10px] text-slate-400">Above Daily SMA50 / 200</div>
              <div className="font-mono text-sm font-semibold text-sky-300 mt-0.5">
                {typeof breadth.pctAboveSma50 === 'number' ? `${breadth.pctAboveSma50.toFixed(0)}%` : '—'}
                <span className="text-slate-500 mx-1">/</span>
                {typeof breadth.pctAboveSma200 === 'number' ? `${breadth.pctAboveSma200.toFixed(0)}%` : '—'}
              </div>
              <div className="text-[10px] text-slate-500 mt-0.5">
                {breadth.metricDenominators
                  ? `Valid n: ${breadth.metricDenominators.sma50} / ${breadth.metricDenominators.sma200}`
                  : `Valid base: ${breadth.validCoverageCount} stocks`}
              </div>
            </div>
            <div className="rounded border border-slate-800 bg-[#121929] p-2.5 sm:col-span-2">
              <div className="text-[10px] text-slate-400 mb-1">
                Top Sectors (Watch-Eligible Avg Trend Rank &amp; Valid Breadth)
              </div>
              {!Array.isArray(breadth.sectorRanking) || breadth.sectorRanking.length === 0 ? (
                <div className="text-[11px] text-slate-500">No sector classifications with valid coverage yet.</div>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {breadth.sectorRanking.slice(0, 4).map((s) => (
                    <span
                      key={s.sector}
                      className="text-[11px] font-mono px-2 py-0.5 rounded bg-slate-800/80 border border-slate-700 text-slate-200"
                    >
                      {s.sector} · Tr {typeof s.avgTrendStrength === 'number' ? s.avgTrendStrength.toFixed(0) : '—'} ({s.watchEligible}/{s.symbolsInUniverse})
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>
      )}

      {/* 1. Early entries */}
      <section aria-labelledby="sec-early-entries" className="space-y-2.5">
        <div className="flex items-baseline justify-between gap-2">
          <div>
            <h1 id="sec-early-entries" className="text-base font-semibold text-slate-100">
              Early entries ({earlyEntries.length})
            </h1>
            <p className="text-xs text-slate-400">
              Qualifying 30M early reversals triggered while price is still below main resistance with validated pre-decision R:R.
            </p>
          </div>
        </div>
        <V7EvaluationList
          items={earlyEntries}
          emptyMessage={
            data?.emptyEarlyEntriesReason ??
            'No early-entry reversals qualify right now. Already-risen breakouts are kept separate below.'
          }
          onSelectSymbol={onSelectSymbol}
          onTrackPosition={openTrackForItem}
          showTrackButton
        />
      </section>

      {/* 2. Preparing */}
      <section aria-labelledby="sec-preparing" className="space-y-2.5">
        <div>
          <h2 id="sec-preparing" className="text-base font-semibold text-slate-100">
            Preparing ({preparing.length})
          </h2>
          <p className="text-xs text-slate-400">
            Strong leaders pulling back to support or tightening below resistance with clear trigger, invalidation, and max entry price.
          </p>
        </div>
        <V7EvaluationList
          items={preparing}
          emptyMessage="No symbols currently meet tight-base or pullback preparation criteria."
          onSelectSymbol={onSelectSymbol}
          onTrackPosition={openTrackForItem}
          showTrackButton
        />
      </section>

      {/* 3. Breakouts & retests */}
      <section aria-labelledby="sec-breakouts" className="space-y-2.5">
        <div>
          <h2 id="sec-breakouts" className="text-base font-semibold text-slate-100">
            Breakouts &amp; retests ({breakouts.length})
          </h2>
          <p className="text-xs text-slate-400">
            Moves that have already broken out, tested resistance, or are retesting prior pivots.
          </p>
        </div>
        <V7EvaluationList
          items={breakouts}
          emptyMessage="No active breakouts or retests in the current eligible set."
          onSelectSymbol={onSelectSymbol}
        />
      </section>

      {/* 4. Positions & exits */}
      <section aria-labelledby="sec-positions" className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 id="sec-positions" className="text-base font-semibold text-slate-100">
              Positions &amp; exits ({openPositions.length})
            </h2>
            <p className="text-xs text-slate-400">
              Tracked positions and explicitly labeled simulations monitored independently for monotonic trailing-stop or 2H Chandelier exits.
            </p>
          </div>
          <button
            type="button"
            onClick={() =>
              setTrackModal({
                symbol: '',
                entry: '',
                stop: '',
                target: '',
                isSimulation: true,
                notes: '',
              })
            }
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-medium border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-100"
          >
            <Plus className="w-3.5 h-3.5" /> Track position
          </button>
        </div>

        {openPositions.length === 0 ? (
          <div className="rounded-lg border border-slate-800 bg-[#0F1522] px-4 py-5 text-xs text-slate-400">
            No open tracked or simulated positions. Add one manually or click &ldquo;Track&rdquo; on any qualifying setup.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {openPositions.map((pos) => {
              const matchedEval = data?.sections.positionsAndExits.find((e) => e.symbol === pos.symbol);
              const exitAlert = matchedEval?.positionExitSignal?.shouldExit;
              const exitWarning = matchedEval?.positionExitSignal?.exitMonitoringWarning;
              return (
                <div
                  key={pos.id}
                  className={`rounded-lg border p-3.5 bg-[#0F1522] space-y-2 ${
                    exitAlert ? 'border-rose-500/60' : 'border-slate-800'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => onSelectSymbol(pos.symbol)}
                        className="font-semibold text-slate-100 hover:text-emerald-400"
                      >
                        {pos.symbol}
                      </button>
                      <span
                        className={`text-[10px] font-medium px-1.5 py-0.5 rounded border ${
                          pos.isSimulation
                            ? 'bg-violet-500/15 text-violet-300 border-violet-500/40'
                            : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                        }`}
                      >
                        {pos.isSimulation ? 'Simulation' : 'Tracked position'}
                      </span>
                      {exitAlert && (
                        <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/40">
                          Exit Alert
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      disabled={posBusy}
                      onClick={() => handleClosePosition(pos.id, matchedEval?.price.displayPrice)}
                      className="text-xs px-2 py-1 rounded border border-slate-700 hover:bg-slate-800 text-slate-300"
                    >
                      Close
                    </button>
                  </div>

                  <div className="grid grid-cols-3 gap-2 text-xs font-mono bg-[#121929] rounded p-2">
                    <div>
                      <div className="text-[10px] text-slate-400 font-sans">Entry</div>
                      <div className="text-slate-100">{formatInr(pos.assumedEntryPrice)}</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-400 font-sans">Stop / Trail</div>
                      <div className="text-rose-300">
                        {formatInr(matchedEval?.positionExitSignal?.trailingStop ?? pos.trailingStop ?? pos.initialStop)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-400 font-sans">Current</div>
                      <div className="text-emerald-300">
                        {formatInr(matchedEval?.price.displayPrice)}
                      </div>
                    </div>
                  </div>

                  {matchedEval?.positionExitSignal?.reason && (
                    <p className="text-xs text-rose-300">{matchedEval.positionExitSignal.reason}</p>
                  )}
                  {exitWarning && (
                    <p className="text-xs text-amber-300 flex items-center gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      {exitWarning}
                    </p>
                  )}
                  {pos.notes && <p className="text-xs text-slate-400">{pos.notes}</p>}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Track / Simulate Position Modal */}
      {trackModal && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-lg border border-slate-700 bg-[#111827] p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-100">Track Position / Simulation</h3>
              <button
                type="button"
                onClick={() => setTrackModal(null)}
                aria-label="Close modal"
                className="text-slate-400 hover:text-slate-200"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSavePosition} className="space-y-3 text-xs">
              <div>
                <label className="block text-slate-400 mb-1">NSE Symbol</label>
                <input
                  type="text"
                  required
                  value={trackModal.symbol}
                  onChange={(e) => setTrackModal({ ...trackModal, symbol: e.target.value.toUpperCase() })}
                  placeholder="e.g. HDFCBANK"
                  className="w-full px-3 py-2 rounded border border-slate-700 bg-[#0B0F17] text-slate-100"
                />
              </div>
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="block text-slate-400 mb-1">Entry (₹)</label>
                  <input
                    type="number"
                    step="0.05"
                    required
                    value={trackModal.entry}
                    onChange={(e) => setTrackModal({ ...trackModal, entry: e.target.value })}
                    className="w-full px-2.5 py-2 rounded border border-slate-700 bg-[#0B0F17] text-slate-100 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Stop (₹)</label>
                  <input
                    type="number"
                    step="0.05"
                    required
                    value={trackModal.stop}
                    onChange={(e) => setTrackModal({ ...trackModal, stop: e.target.value })}
                    className="w-full px-2.5 py-2 rounded border border-slate-700 bg-[#0B0F17] text-slate-100 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Target (₹)</label>
                  <input
                    type="number"
                    step="0.05"
                    value={trackModal.target}
                    onChange={(e) => setTrackModal({ ...trackModal, target: e.target.value })}
                    className="w-full px-2.5 py-2 rounded border border-slate-700 bg-[#0B0F17] text-slate-100 font-mono"
                  />
                </div>
              </div>
              <label className="flex items-center gap-2 text-slate-300">
                <input
                  type="checkbox"
                  checked={trackModal.isSimulation}
                  onChange={(e) => setTrackModal({ ...trackModal, isSimulation: e.target.checked })}
                />
                Label as Simulation (no brokerage order is ever placed)
              </label>
              <div>
                <label className="block text-slate-400 mb-1">Notes</label>
                <input
                  type="text"
                  value={trackModal.notes}
                  onChange={(e) => setTrackModal({ ...trackModal, notes: e.target.value })}
                  className="w-full px-3 py-2 rounded border border-slate-700 bg-[#0B0F17] text-slate-100"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setTrackModal(null)}
                  className="px-3 py-1.5 rounded border border-slate-700 text-slate-300"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={posBusy}
                  className="px-4 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-medium"
                >
                  Save Position
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
