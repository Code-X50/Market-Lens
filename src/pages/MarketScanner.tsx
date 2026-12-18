import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { V7EvaluationList } from '../components/V7EvaluationList';
import { apiFetch } from '../lib/api';
import type { V7SymbolEvaluation } from '../v7Types';

interface MarketScannerProps {
  selectedUniverse: string;
  onUniverseChange: (u: string) => void;
  onSelectSymbol: (symbol: string) => void;
}

export const MarketScanner: React.FC<MarketScannerProps> = ({
  selectedUniverse,
  onUniverseChange,
  onSelectSymbol,
}) => {
  const [group, setGroup] = useState<string>('ALL');
  const [eligibility, setEligibility] = useState<string>('WATCH_ELIGIBLE');
  const [setupType, setSetupType] = useState<string>('ALL');
  const [search, setSearch] = useState<string>('');
  const [minOpp, setMinOpp] = useState<string>('0');

  const scannerQuery = useQuery({
    queryKey: ['v7-scanner', selectedUniverse, group, eligibility, setupType, search, minOpp],
    queryFn: () => {
      const qs = new URLSearchParams({
        universeId: selectedUniverse,
        group,
        eligibility,
        setupType,
        search,
        minOpportunityScore: minOpp || '0',
        limit: '500',
      });
      return apiFetch<{
        totalInUniverse: number;
        filteredCount: number;
        items: V7SymbolEvaluation[];
      }>(`/api/v7/scanner?${qs.toString()}`);
    },
  });

  const data = scannerQuery.data;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h1 className="text-lg font-semibold text-slate-100">Market Scanner</h1>
          <p className="text-xs text-slate-400">
            All evaluated symbols rendered directly from the shared deterministic V7 evaluator.
          </p>
        </div>
        <div className="text-xs font-mono text-slate-400">
          Showing {data?.items.length ?? 0} of {data?.totalInUniverse ?? 0} symbols
        </div>
      </div>

      {/* Filters */}
      <div className="rounded-lg border border-slate-800 bg-[#0F1522] p-3.5 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5 text-xs">
        <div>
          <label className="block text-slate-400 mb-1">Universe</label>
          <select
            value={selectedUniverse}
            onChange={(e) => onUniverseChange(e.target.value)}
            className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 text-slate-200"
          >
            <option value="NIFTY_500">Nifty 500</option>
            <option value="NIFTY_50">Nifty 50</option>
            <option value="NIFTY_100">Nifty 100</option>
            <option value="CUSTOM_WATCHLIST">Custom Watchlist</option>
          </select>
        </div>

        <div>
          <label className="block text-slate-400 mb-1">Category</label>
          <select
            value={group}
            onChange={(e) => setGroup(e.target.value)}
            className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 text-slate-200"
          >
            <option value="ALL">All Groups</option>
            <option value="EARLY_ENTRIES">Early entries</option>
            <option value="PREPARING">Preparing</option>
            <option value="BREAKOUTS_AND_RETESTS">Breakouts &amp; retests</option>
            <option value="POSITIONS_AND_EXITS">Positions &amp; exits</option>
            <option value="OTHER">Other / Neutral / Blocked</option>
          </select>
        </div>

        <div>
          <label className="block text-slate-400 mb-1">Data Eligibility</label>
          <select
            value={eligibility}
            onChange={(e) => setEligibility(e.target.value)}
            className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 text-slate-200"
          >
            <option value="ALL">All Symbols</option>
            <option value="WATCH_ELIGIBLE">Watch-eligible only</option>
            <option value="TRIGGER_ELIGIBLE">Live trigger-eligible</option>
            <option value="DATA_BLOCKED">Data blocked / insufficient</option>
          </select>
        </div>

        <div>
          <label className="block text-slate-400 mb-1">Setup Type</label>
          <select
            value={setupType}
            onChange={(e) => setSetupType(e.target.value)}
            className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 text-slate-200"
          >
            <option value="ALL">All Setups</option>
            <option value="TIGHT_BASE">Tight base</option>
            <option value="PULLBACK">Pullback</option>
            <option value="BREAKOUT">Breakout</option>
            <option value="RETEST">Retest</option>
          </select>
        </div>

        <div>
          <label className="block text-slate-400 mb-1">Min Opp. Score</label>
          <input
            type="number"
            min={0}
            max={100}
            value={minOpp}
            onChange={(e) => setMinOpp(e.target.value)}
            className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 text-slate-200 font-mono"
          />
        </div>

        <div>
          <label className="block text-slate-400 mb-1">Filter Symbol</label>
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="e.g. HDFCBANK"
            className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 text-slate-200"
          />
        </div>
      </div>

      {scannerQuery.isLoading ? (
        <div className="rounded-lg border border-slate-800 bg-[#0F1522] p-8 text-center text-sm text-slate-400">
          Loading scanner results...
        </div>
      ) : (
        <V7EvaluationList
          items={data?.items ?? []}
          emptyMessage="No symbols match the current filters. Try switching Data Eligibility to All Symbols or running Sync & Scan."
          onSelectSymbol={onSelectSymbol}
        />
      )}
    </div>
  );
};
