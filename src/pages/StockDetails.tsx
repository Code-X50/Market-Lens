import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowLeft, RefreshCw } from 'lucide-react';
import { StockCharts, type SimpleCandleRow } from '../components/StockCharts';
import { apiFetch } from '../lib/api';
import {
  formatInr,
  formatIstShort,
  type V7ImmutableEvent,
  type V7SymbolEvaluation,
} from '../v7Types';

interface StockDetailsProps {
  symbol: string;
  onBack: () => void;
}

export const StockDetails: React.FC<StockDetailsProps> = ({ symbol, onBack }) => {
  const qc = useQueryClient();
  const [chartTf, setChartTf] = useState<'1d' | '30m'>('1d');
  const [syncingOne, setSyncingOne] = useState(false);

  const detailQuery = useQuery({
    queryKey: ['v7-symbol', symbol],
    queryFn: () =>
      apiFetch<{
        symbol: string;
        evaluation: V7SymbolEvaluation;
        eventHistory: V7ImmutableEvent[];
      }>(`/api/v7/symbols/${encodeURIComponent(symbol)}`),
  });

  const candlesQuery = useQuery({
    queryKey: ['v7-candles', symbol, chartTf],
    queryFn: () =>
      apiFetch<{ candles: SimpleCandleRow[] }>(
        `/api/stocks/${encodeURIComponent(symbol)}/candles?timeframe=${chartTf}`
      ),
  });

  const handleSyncSymbol = async () => {
    setSyncingOne(true);
    try {
      await apiFetch('/api/v7/sync-and-scan', {
        method: 'POST',
        body: JSON.stringify({ symbols: [symbol], forceRefreshDaily: true }),
      });
      await new Promise((r) => setTimeout(r, 2000));
      await qc.invalidateQueries({ queryKey: ['v7-symbol', symbol] });
      await qc.invalidateQueries({ queryKey: ['v7-candles', symbol] });
    } finally {
      setSyncingOne(false);
    }
  };

  const ev = detailQuery.data?.evaluation;
  const events = detailQuery.data?.eventHistory ?? [];

  if (detailQuery.isLoading || !ev) {
    return (
      <div className="space-y-4">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-slate-200"
        >
          <ArrowLeft className="w-3.5 h-3.5" /> Back to Dashboard
        </button>
        <div className="rounded-lg border border-slate-800 bg-[#0F1522] p-8 text-center text-sm text-slate-400">
          Loading {symbol} evaluation...
        </div>
      </div>
    );
  }

  const mrsVal =
    typeof ev.rawModules.mrs.metrics.mansfieldRs === 'number'
      ? ev.rawModules.mrs.metrics.mansfieldRs
      : typeof ev.rawModules.mrs.metrics.rsm === 'number'
        ? ev.rawModules.mrs.metrics.rsm
        : null;
  const oatTrend =
    ev.rawModules.oat.metrics.trendScore ?? ev.rawModules.oat.metrics.trendPassedCount ?? '—';

  const sixModules = [
    {
      title: '1. Weekly Mansfield RS (52W)',
      mod: ev.rawModules.mrs,
      facts: [
        `Benchmark: ${ev.benchmarkSymbol} (52w SMA)`,
        `Value: ${mrsVal !== null ? Number(mrsVal).toFixed(2) : '—'} · Slope: ${typeof ev.rawModules.mrs.metrics.slope1 === 'number' ? Number(ev.rawModules.mrs.metrics.slope1).toFixed(2) : '—'}`,
      ],
    },
    {
      title: '2. Daily Swing Trader PRO v3.2',
      mod: ev.rawModules.dsp,
      facts: [
        `Active trade: ${ev.rawModules.dsp.activeTradeState ?? 'FLAT'}`,
        `Last historical signal: ${ev.rawModules.dsp.lastHistoricalSignal ?? 'None'} (${String(ev.rawModules.dsp.metrics.lastSignalDate ?? '—')})`,
      ],
    },
    {
      title: '3. Daily OAT Minervini PRO v5',
      mod: ev.rawModules.oat,
      facts: [
        `Trend count: ${String(oatTrend)}/8 · Phase: ${String(ev.rawModules.oat.metrics.phase ?? ev.rawModules.oat.setupState ?? '—')}`,
        `10D Range: ${typeof ev.rawModules.oat.metrics.range10Pct === 'number' ? `${Number(ev.rawModules.oat.metrics.range10Pct).toFixed(1)}%` : '—'} · EMA50 Ext: ${typeof ev.rawModules.oat.metrics.ema50ExtensionPct === 'number' ? `${Number(ev.rawModules.oat.metrics.ema50ExtensionPct).toFixed(1)}%` : '—'}`,
      ],
    },
    {
      title: '4. Daily VCP Minervini v2',
      mod: ev.rawModules.vcp,
      facts: [
        `vcpActive: ${String(Boolean(ev.rawModules.vcp.metrics.vcpActive))} · breakoutNow: ${String(Boolean(ev.rawModules.vcp.metrics.breakoutNow))} · inBreakout: ${String(Boolean(ev.rawModules.vcp.metrics.inBreakout))}`,
        `VCP Pivot: ${typeof ev.rawModules.vcp.metrics.pivotResistance === 'number' ? formatInr(Number(ev.rawModules.vcp.metrics.pivotResistance)) : '—'}`,
      ],
    },
    {
      title: '5. LuxAlgo S&R (2H / 1D / 1W)',
      mod: ev.rawModules.sr2h,
      facts: [
        `Main Resistance: ${formatInr(ev.pivotResolution.mainPivot)} (${ev.pivotResolution.pivotSource})`,
        `Confirmed: ${formatIstShort(ev.pivotResolution.pivotConfirmationDate)}`,
      ],
    },
    {
      title: '6. Chandelier Exit (2H)',
      mod: ev.rawModules.ce2h,
      facts: [
        `Direction: ${ev.rawModules.ce2h.trendState} · Fresh Event: ${ev.rawModules.ce2h.freshEvent ?? 'None'}`,
        `Trailing Stop: ${typeof ev.rawModules.ce2h.metrics.longStop === 'number' ? formatInr(Number(ev.rawModules.ce2h.metrics.longStop)) : '—'}`,
      ],
    },
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1 text-xs text-slate-400 hover:text-slate-200"
          >
            <ArrowLeft className="w-3.5 h-3.5" /> Back to Dashboard
          </button>
          <div className="flex items-center gap-2.5 flex-wrap">
            <h1 className="text-xl font-bold text-slate-100">{ev.symbol}</h1>
            <span className="text-sm text-slate-400">{ev.companyName}</span>
            <span className="px-2 py-0.5 text-xs font-medium rounded border border-slate-700 bg-slate-800 text-slate-200">
              {ev.status.replace(/_/g, ' ')}
            </span>
            {ev.triggerLabel && (
              <span className="px-2 py-0.5 text-xs font-medium rounded border border-emerald-500/40 bg-emerald-500/15 text-emerald-300">
                {ev.triggerLabel}
              </span>
            )}
          </div>
        </div>

        <button
          type="button"
          disabled={syncingOne}
          onClick={handleSyncSymbol}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-100"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${syncingOne ? 'animate-spin' : ''}`} />
          Refresh {ev.symbol}
        </button>
      </div>

      {/* Separated Price Reconciliation & Key Levels */}
      <div className="grid grid-cols-2 lg:grid-cols-6 gap-2.5">
        <div className="rounded-lg border border-slate-800 bg-[#0F1522] p-3">
          <div className="text-[11px] text-slate-400">Latest Price</div>
          <div className="text-base font-mono font-semibold text-slate-100 mt-0.5">
            {formatInr(ev.price.displayPrice)}
          </div>
          <div className="text-[10px] text-slate-400 mt-0.5">
            {ev.price.displayPriceSource} · {formatIstShort(ev.price.displayPriceTimestamp)}
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#0F1522] p-3">
          <div className="text-[11px] text-slate-400">1D vs 30M Close</div>
          <div className="text-xs font-mono text-slate-200 mt-1">
            1D: {formatInr(ev.price.dailyClose)} ({ev.price.dailySessionDate ?? '—'})
          </div>
          <div className="text-xs font-mono text-slate-300">
            30M: {formatInr(ev.price.intraday30mClose)}
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#0F1522] p-3">
          <div className="text-[11px] text-slate-400">Next Trigger</div>
          <div className="text-base font-mono font-semibold text-sky-300 mt-0.5">
            {formatInr(ev.risk.nextTrigger)}
          </div>
          <div className="text-[10px] text-slate-400 mt-0.5">{ev.setupLabel}</div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#0F1522] p-3">
          <div className="text-[11px] text-slate-400">Main Resistance</div>
          <div className="text-base font-mono font-semibold text-amber-300 mt-0.5">
            {formatInr(ev.risk.mainResistance)}
          </div>
          <div className="text-[10px] text-emerald-400 mt-0.5">
            {ev.risk.roomToResistancePct !== null
              ? `+${ev.risk.roomToResistancePct.toFixed(1)}% room`
              : ev.pivotResolution.pivotSource}
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#0F1522] p-3">
          <div className="text-[11px] text-slate-400">Invalidation</div>
          <div className="text-base font-mono font-semibold text-rose-300 mt-0.5">
            {formatInr(ev.risk.invalidationLevel)}
          </div>
          <div className="text-[10px] text-slate-400 mt-0.5">
            {ev.risk.riskPct !== null ? `Risk ${ev.risk.riskPct.toFixed(1)}%` : '—'}
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#0F1522] p-3">
          <div className="text-[11px] text-slate-400">Opportunity / Trend</div>
          <div className="text-base font-mono font-semibold text-slate-100 mt-0.5">
            {ev.scores.earlyOpportunityScore.toFixed(0)} / {ev.scores.trendStrength.toFixed(0)}
          </div>
          <div className="text-[10px] text-slate-400 mt-0.5">
            Data: {ev.eligibility.dataStatusLabel}
          </div>
        </div>
      </div>

      {ev.price.hasDiscrepancyWarning && ev.price.discrepancyNote && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
          <span>{ev.price.discrepancyNote}</span>
        </div>
      )}

      {/* Chart */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-200">Price Action &amp; V7 Levels</h2>
          <div className="inline-flex rounded-md border border-slate-700 overflow-hidden text-xs">
            <button
              type="button"
              onClick={() => setChartTf('1d')}
              className={`px-3 py-1 ${chartTf === '1d' ? 'bg-slate-700 text-white' : 'bg-[#0F1522] text-slate-400'}`}
            >
              1D
            </button>
            <button
              type="button"
              onClick={() => setChartTf('30m')}
              className={`px-3 py-1 ${chartTf === '30m' ? 'bg-slate-700 text-white' : 'bg-[#0F1522] text-slate-400'}`}
            >
              30M
            </button>
          </div>
        </div>
        <StockCharts
          candles={candlesQuery.data?.candles ?? []}
          timeframe={chartTf}
          triggerLevel={ev.risk.nextTrigger}
          mainResistance={ev.risk.mainResistance}
          invalidationLevel={ev.risk.invalidationLevel}
        />
      </div>

      {/* Six Preserved Source Indicators */}
      <section className="space-y-2.5">
        <h2 className="text-sm font-semibold text-slate-200">
          Six Preserved Source Indicators (Separate from V7 Decision Rules)
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {sixModules.map((m) => (
            <div
              key={m.title}
              className="rounded-lg border border-slate-800 bg-[#0F1522] p-3.5 space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-100">{m.title}</span>
                <span className="text-[11px] font-mono text-emerald-300">{m.mod.trendState}</span>
              </div>
              <div className="text-xs text-slate-300 font-medium">{m.mod.shortLabel}</div>
              {m.facts.map((f, i) => (
                <div key={i} className="text-[11px] text-slate-400 font-mono">
                  {f}
                </div>
              ))}
            </div>
          ))}
        </div>
      </section>

      {/* Decision Reasons & Event History */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="rounded-lg border border-slate-800 bg-[#0F1522] p-4 space-y-2">
          <h2 className="text-sm font-semibold text-slate-200">V7 Decision Explanation</h2>
          <p className="text-xs text-slate-300">{ev.nextActionText}</p>
          {ev.reasons.length > 0 && (
            <ul className="list-disc pl-4 text-xs text-slate-400 space-y-1">
              {ev.reasons.map((r, i) => (
                <li key={i}>{r}</li>
              ))}
            </ul>
          )}
          {ev.blockers.length > 0 && (
            <div className="pt-2 border-t border-slate-800 space-y-1">
              <div className="text-xs font-medium text-rose-300">Data / Eligibility Blockers</div>
              {ev.blockers.map((b, i) => (
                <div key={i} className="text-xs text-rose-200/80">
                  {b}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#0F1522] p-4 space-y-2">
          <h2 className="text-sm font-semibold text-slate-200">Event History ({events.length})</h2>
          {events.length === 0 ? (
            <p className="text-xs text-slate-400">No immutable V7 state transition events recorded yet.</p>
          ) : (
            <div className="space-y-2 max-h-60 overflow-y-auto">
              {events.map((e) => (
                <div
                  key={e.eventKey}
                  className="rounded border border-slate-800 bg-[#121929] p-2.5 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-200">{e.eventType}</span>
                    <span className="font-mono text-[10px] text-slate-400">
                      {formatIstShort(e.eventTime)}
                    </span>
                  </div>
                  <p className="text-slate-300 mt-0.5">{e.summary}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
