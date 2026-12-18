import React, { useState } from 'react';
import { ChevronDown, ChevronRight, ExternalLink, ShieldAlert, TrendingUp } from 'lucide-react';
import { formatInr, formatIstShort, type V7Status, type V7SymbolEvaluation } from '../v7Types';

interface V7EvaluationListProps {
  items: V7SymbolEvaluation[];
  emptyMessage: string;
  onSelectSymbol: (symbol: string) => void;
  onTrackPosition?: (item: V7SymbolEvaluation) => void;
  showTrackButton?: boolean;
}

function currentSignalAge(item: V7SymbolEvaluation): string {
  if (!item.signalTimestamp) return item.signalAgeLabel ?? '—';
  const elapsed = Date.now() - Date.parse(item.signalTimestamp);
  if (!Number.isFinite(elapsed) || elapsed < 0) return '—';
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}

function statusMeta(status: V7Status): { label: string; className: string } {
  switch (status) {
    case 'EARLY_ENTRY':
      return {
        label: 'Early entry',
        className: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
      };
    case 'PREPARING':
      return {
        label: 'Preparing',
        className: 'bg-sky-500/15 text-sky-300 border-sky-500/40',
      };
    case 'FRESH_BREAKOUT':
      return {
        label: 'Fresh breakout',
        className: 'bg-amber-500/15 text-amber-300 border-amber-500/40',
      };
    case 'BREAKOUT_RETEST':
      return {
        label: 'Breakout retest',
        className: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/40',
      };
    case 'BREAKOUT_TIME_UNVERIFIED':
      return {
        label: 'Breakout (unverified time)',
        className: 'bg-amber-500/10 text-amber-200 border-amber-500/30',
      };
    case 'POST_BREAKOUT':
      return {
        label: 'Post-breakout',
        className: 'bg-slate-700/60 text-slate-200 border-slate-600',
      };
    case 'RESISTANCE_TESTED':
      return {
        label: 'Resistance tested',
        className: 'bg-amber-500/10 text-amber-200 border-amber-500/30',
      };
    case 'FAILED_BREAKOUT':
      return {
        label: 'Failed breakout',
        className: 'bg-rose-500/15 text-rose-300 border-rose-500/40',
      };
    case 'POSITION_EXIT_ALERT':
      return {
        label: 'Exit alert',
        className: 'bg-rose-500/20 text-rose-300 border-rose-500/50',
      };
    case 'POSITION_HOLD':
      return {
        label: 'Open position',
        className: 'bg-emerald-500/10 text-emerald-200 border-emerald-500/30',
      };
    case 'EXTENDED':
      return {
        label: 'Extended',
        className: 'bg-orange-500/15 text-orange-300 border-orange-500/30',
      };
    case 'INVALIDATED':
      return {
        label: 'Invalidated',
        className: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
      };
    case 'DATA_BLOCKED':
      return {
        label: 'Data blocked',
        className: 'bg-slate-800 text-slate-400 border-slate-700',
      };
    default:
      return {
        label: status.replace(/_/g, ' ').toLowerCase(),
        className: 'bg-slate-800 text-slate-300 border-slate-700',
      };
  }
}

export const V7EvaluationList: React.FC<V7EvaluationListProps> = ({
  items,
  emptyMessage,
  onSelectSymbol,
  onTrackPosition,
  showTrackButton = false,
}) => {
  const [expandedSymbol, setExpandedSymbol] = useState<string | null>(null);

  if (items.length === 0) {
    return (
      <div className="rounded-lg border border-slate-800 bg-[#0F1522] px-4 py-6 text-sm text-slate-400">
        {emptyMessage}
      </div>
    );
  }

  const toggleExpand = (sym: string) => {
    setExpandedSymbol((prev) => (prev === sym ? null : sym));
  };

  return (
    <div className="space-y-2">
      {/* Desktop Table */}
      <div className="hidden lg:block overflow-x-auto rounded-lg border border-slate-800 bg-[#0F1522]">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-slate-800 text-[11px] uppercase tracking-wider text-slate-400 bg-[#121929]">
              <th className="py-2.5 px-3 w-8" aria-label="Expand" />
              <th className="py-2.5 px-3">Symbol</th>
              <th className="py-2.5 px-3 text-right">Price</th>
              <th className="py-2.5 px-3">Setup &amp; Status</th>
              <th className="py-2.5 px-3 text-right">Next Trigger</th>
              <th className="py-2.5 px-3 text-right">Resistance (Room)</th>
              <th className="py-2.5 px-3 text-right">Invalidation</th>
              <th
                className="py-2.5 px-3 text-right"
                title="Deterministic 0-100 ranking (not a win probability)"
              >
                Opp. Rank
              </th>
              <th className="py-2.5 px-3 text-right">Age</th>
              <th className="py-2.5 px-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/80 text-sm">
            {items.map((item) => {
              const isOpen = expandedSymbol === item.symbol;
              const badge = statusMeta(item.status);
              return (
                <React.Fragment key={item.symbol}>
                  <tr
                    className="hover:bg-slate-800/40 transition-colors cursor-pointer"
                    onClick={() => toggleExpand(item.symbol)}
                  >
                    <td className="py-3 px-3 text-slate-400">
                      {isOpen ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                    </td>
                    <td className="py-3 px-3">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-semibold text-slate-100">{item.symbol}</span>
                        {item.triggerLabel && (
                          <span
                            className={`text-[10px] font-medium px-1.5 py-0.5 rounded border ${
                              item.triggerLabel.toLowerCase().includes('earlier')
                                ? 'bg-amber-500/15 text-amber-300 border-amber-500/40'
                                : 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                            }`}
                          >
                            {item.triggerLabel}
                          </span>
                        )}
                        {item.eligibility.watchOnlyMissingIntraday && (
                          <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-sky-500/10 text-sky-300 border border-sky-500/30">
                            Watch-only
                          </span>
                        )}
                        {item.processingOutcome &&
                          item.processingOutcome !== 'ANALYZED' &&
                          item.processingOutcome !== 'COMPLETED' && (
                            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 border border-slate-700">
                              {item.processingOutcome}
                            </span>
                          )}
                        {item.position?.isSimulation && (
                          <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-violet-500/20 text-violet-300 border border-violet-500/40">
                            Simulation
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-slate-400 truncate max-w-[180px]">
                        {item.companyName}
                      </div>
                    </td>
                    <td className="py-3 px-3 text-right font-mono">
                      <div className="text-slate-100 font-medium">{formatInr(item.price.displayPrice)}</div>
                      <div className="text-[11px] text-slate-400">
                        {item.price.displayPriceSource === '30M_CLOSE'
                          ? '30M · '
                          : item.price.displayPriceSource === '1D_CLOSE'
                            ? '1D · '
                            : '— · '}
                        {formatIstShort(item.price.displayPriceTimestamp)}
                      </div>
                    </td>
                    <td className="py-3 px-3">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className={`inline-flex items-center px-2 py-0.5 text-xs font-medium rounded border ${badge.className}`}>
                          {badge.label}
                        </span>
                        <span className="text-xs text-slate-300">{item.setupLabel}</span>
                      </div>
                      <div className="text-xs text-slate-400 mt-0.5 line-clamp-1">
                        {item.nextActionText}
                      </div>
                    </td>
                    <td className="py-3 px-3 text-right font-mono text-sky-300">
                      {formatInr(item.risk.nextTrigger)}
                    </td>
                    <td className="py-3 px-3 text-right font-mono">
                      <div className="text-slate-200">{formatInr(item.risk.mainResistance)}</div>
                      {item.risk.roomToResistancePct !== null && (
                        <div className="text-[11px] text-emerald-400">
                          +{item.risk.roomToResistancePct.toFixed(1)}% room
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-3 text-right font-mono">
                      <div className="text-rose-300">{formatInr(item.risk.invalidationLevel)}</div>
                      {item.risk.riskPct !== null && (
                        <div className="text-[11px] text-slate-400">-{item.risk.riskPct.toFixed(1)}%</div>
                      )}
                    </td>
                    <td className="py-3 px-3 text-right font-mono">
                      <span className="font-semibold text-slate-100">
                        {item.scores.earlyOpportunityScore.toFixed(0)}
                      </span>
                      <div className="text-[11px] text-slate-400">
                        Trend {item.scores.trendStrength.toFixed(0)}
                      </div>
                    </td>
                    <td className="py-3 px-3 text-right text-xs text-slate-400">
                      <span title={item.signalTimestamp ? formatIstShort(item.signalTimestamp) : undefined}>
                        {currentSignalAge(item)}
                      </span>
                    </td>
                    <td
                      className="py-3 px-3 text-right"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div className="inline-flex items-center gap-1.5">
                        {showTrackButton && onTrackPosition && !item.position && (
                          <button
                            type="button"
                            onClick={() => onTrackPosition(item)}
                            className="px-2 py-1 text-xs rounded border border-slate-700 bg-slate-800/80 hover:bg-slate-700 text-slate-200"
                          >
                            Track
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onSelectSymbol(item.symbol)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700"
                        >
                          Details <ExternalLink className="w-3 h-3" />
                        </button>
                      </div>
                    </td>
                  </tr>
                  {isOpen && (
                    <tr className="bg-[#0B101B]">
                      <td colSpan={10} className="p-4 border-t border-slate-800/80">
                        <ExpandedEvaluationDetails item={item} onSelectSymbol={onSelectSymbol} />
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Responsive Mobile Cards */}
      <div className="lg:hidden space-y-2.5">
        {items.map((item) => {
          const isOpen = expandedSymbol === item.symbol;
          const badge = statusMeta(item.status);
          return (
            <div
              key={item.symbol}
              className="rounded-lg border border-slate-800 bg-[#0F1522] p-3.5 space-y-2.5"
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <button
                      type="button"
                      onClick={() => onSelectSymbol(item.symbol)}
                      className="text-base font-semibold text-slate-100 hover:text-emerald-400"
                    >
                      {item.symbol}
                    </button>
                    <span className={`px-2 py-0.5 text-[11px] font-medium rounded border ${badge.className}`}>
                      {badge.label}
                    </span>
                    {item.triggerLabel && (
                      <span className="px-1.5 py-0.5 text-[10px] font-medium rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">
                        {item.triggerLabel}
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-slate-400 mt-0.5">{item.setupLabel}</div>
                </div>
                <div className="text-right font-mono">
                  <div className="text-sm font-semibold text-slate-100">
                    {formatInr(item.price.displayPrice)}
                  </div>
                  <div className="text-[11px] text-slate-400">
                    Opp {item.scores.earlyOpportunityScore.toFixed(0)} · Tr {item.scores.trendStrength.toFixed(0)}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2 text-xs bg-[#121929] rounded p-2 font-mono">
                <div>
                  <div className="text-[10px] text-slate-400 font-sans">Trigger</div>
                  <div className="text-sky-300">{formatInr(item.risk.nextTrigger)}</div>
                </div>
                <div>
                  <div className="text-[10px] text-slate-400 font-sans">Resistance</div>
                  <div className="text-slate-200">{formatInr(item.risk.mainResistance)}</div>
                </div>
                <div>
                  <div className="text-[10px] text-slate-400 font-sans">Invalidation</div>
                  <div className="text-rose-300">{formatInr(item.risk.invalidationLevel)}</div>
                </div>
              </div>

              <p className="text-xs text-slate-300 leading-relaxed">{item.nextActionText}</p>

              <div className="flex items-center justify-between pt-1">
                <button
                  type="button"
                  onClick={() => toggleExpand(item.symbol)}
                  className="text-xs text-slate-400 hover:text-slate-200 inline-flex items-center gap-1"
                >
                  {isOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                  {isOpen ? 'Hide details' : 'Expand details'}
                </button>
                <button
                  type="button"
                  onClick={() => onSelectSymbol(item.symbol)}
                  className="text-xs text-emerald-400 hover:text-emerald-300 inline-flex items-center gap-1"
                >
                  Full chart &amp; modules <ExternalLink className="w-3 h-3" />
                </button>
              </div>

              {isOpen && (
                <div className="pt-2 border-t border-slate-800">
                  <ExpandedEvaluationDetails item={item} onSelectSymbol={onSelectSymbol} />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};

const ExpandedEvaluationDetails: React.FC<{
  item: V7SymbolEvaluation;
  onSelectSymbol: (symbol: string) => void;
}> = ({ item, onSelectSymbol }) => {
  const modules = [
    { name: 'Weekly Mansfield RS', mod: item.rawModules.mrs },
    { name: 'Daily Swing Trader PRO v3.2', mod: item.rawModules.dsp },
    { name: 'Daily OAT Minervini PRO v5', mod: item.rawModules.oat },
    { name: 'Daily VCP Minervini v2', mod: item.rawModules.vcp },
    { name: 'LuxAlgo S&R (2H / 1D)', mod: item.rawModules.sr2h },
    { name: 'Chandelier Exit (2H)', mod: item.rawModules.ce2h },
  ];

  return (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
      <div className="space-y-2">
        <div className="font-semibold text-slate-200 flex items-center gap-1.5">
          <TrendingUp className="w-3.5 h-3.5 text-emerald-400" />
          Exact Reasons &amp; Risk Plan
        </div>
        <ul className="space-y-1 text-slate-300 list-disc pl-4">
          {item.reasons.length > 0 ? (
            item.reasons.map((r, i) => <li key={i}>{r}</li>)
          ) : (
            <li>{item.nextActionText}</li>
          )}
        </ul>
        <div className="rounded bg-[#111827] border border-slate-800 p-2.5 font-mono space-y-1">
          <div className="flex justify-between">
            <span className="text-slate-400 font-sans">Trend Rank (not probability)</span>
            <span className="text-slate-100">{item.scores.trendStrength.toFixed(1)} / 100</span>
          </div>
          <div className="flex justify-between">
            <span className="text-slate-400 font-sans">Risk / Share</span>
            <span className="text-rose-300">
              {formatInr(item.risk.riskPerShare)} ({item.risk.riskPct !== null ? `${item.risk.riskPct.toFixed(1)}%` : '—'})
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-slate-400 font-sans">Reward : Risk to Pivot</span>
            <span className={item.risk.riskValid ? 'text-emerald-300' : 'text-amber-300'}>
              {item.risk.rewardToRisk !== null ? `${item.risk.rewardToRisk.toFixed(2)}R` : '—'}
            </span>
          </div>
          {item.risk.maxAllowedEntryPrice !== null && item.risk.maxAllowedEntryPrice !== undefined && (
            <div className="flex justify-between">
              <span className="text-slate-400 font-sans">Max Allowed Entry</span>
              <span className="text-sky-300">{formatInr(item.risk.maxAllowedEntryPrice)}</span>
            </div>
          )}
          <div className="flex justify-between">
            <span className="text-slate-400 font-sans">Pivot Source</span>
            <span className="text-slate-200">{item.pivotResolution.pivotSource}</span>
          </div>
        </div>
      </div>

      <div className="space-y-2">
        <div className="font-semibold text-slate-200">Six Preserved Source Indicators</div>
        <div className="grid grid-cols-1 gap-1.5">
          {modules.map((m) => (
            <div
              key={m.name}
              className="flex items-center justify-between gap-2 rounded bg-[#111827] border border-slate-800 px-2.5 py-1.5"
            >
              <span className="text-slate-400 truncate">{m.name}</span>
              <span className="font-mono text-[11px] text-slate-200 text-right">
                {m.mod.shortLabel}
              </span>
            </div>
          ))}
        </div>
      </div>

      <div className="space-y-2">
        <div className="font-semibold text-slate-200 flex items-center gap-1.5">
          <ShieldAlert className="w-3.5 h-3.5 text-sky-400" />
          Data Source, Eligibility &amp; Events
        </div>
        <div className="rounded bg-[#111827] border border-slate-800 p-2.5 space-y-1 font-mono text-[11px]">
          <div className="flex justify-between">
            <span className="text-slate-400 font-sans">Data Status</span>
            <span className="text-slate-200">{item.eligibility.dataStatusLabel}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-slate-400 font-sans">1D / 1W / 2H / 30M Bars</span>
            <span className="text-slate-200">
              {item.eligibility.timeframes['1d'].barsAvailable} / {item.eligibility.timeframes['1w'].barsAvailable} / {item.eligibility.timeframes['2h'].barsAvailable} / {item.eligibility.timeframes['30m'].barsAvailable}
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-slate-400 font-sans">Benchmark</span>
            <span className="text-slate-200">{item.benchmarkSymbol}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-slate-400 font-sans">1D Close ({item.price.dailySessionDate ?? '—'})</span>
            <span className="text-slate-200">{formatInr(item.price.dailyClose)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-slate-400 font-sans">30M Close</span>
            <span className="text-slate-200">{formatInr(item.price.intraday30mClose)}</span>
          </div>
        </div>
        <button
          type="button"
          onClick={() => onSelectSymbol(item.symbol)}
          className="w-full py-1.5 px-3 rounded bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/40 text-emerald-300 font-medium"
        >
          Open {item.symbol} Chart &amp; Full Diagnostics
        </button>
      </div>
    </div>
  );
};
