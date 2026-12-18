import React, { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, Download } from 'lucide-react';
import { V7EvaluationList } from '../components/V7EvaluationList';
import { apiFetch, getAuthToken } from '../lib/api';
import type { V7SymbolEvaluation } from '../v7Types';

interface MarketScannerProps {
  selectedUniverse: string;
  onUniverseChange: (u: string) => void;
  onSelectSymbol: (symbol: string) => void;
}

const ALPHA_GROUPS = ['ALL', 'A-E', 'F-J', 'K-O', 'P-T', 'U-Z'] as const;

export const MarketScanner: React.FC<MarketScannerProps> = ({
  selectedUniverse,
  onUniverseChange,
  onSelectSymbol,
}) => {
  const [group, setGroup] = useState<string>('ALL');
  const [eligibility, setEligibility] = useState<string>('ALL');
  const [setupType, setSetupType] = useState<string>('ALL');
  const [alphaGroup, setAlphaGroup] = useState<string>('ALL');
  const [sortBy, setSortBy] = useState<string>('SCORE');
  const [search, setSearch] = useState<string>('');
  const [minOpp, setMinOpp] = useState<string>('0');
  const [page, setPage] = useState<number>(1);
  const [pageSize, setPageSize] = useState<number>(50);
  const [exporting, setExporting] = useState<boolean>(false);
  const [exportErr, setExportErr] = useState<string | null>(null);

  useEffect(() => {
    setPage(1);
  }, [selectedUniverse, group, eligibility, setupType, alphaGroup, sortBy, search, minOpp, pageSize]);

  const buildQueryParams = (includePaging: boolean) => {
    const qs = new URLSearchParams({
      universeId: selectedUniverse,
      group,
      eligibility,
      setupType,
      alphaGroup,
      sortBy,
      search,
      minOpportunityScore: minOpp || '0',
    });
    if (includePaging) {
      qs.set('page', String(page));
      qs.set('pageSize', String(pageSize));
    }
    return qs;
  };

  const scannerQuery = useQuery({
    queryKey: [
      'v7-scanner',
      selectedUniverse,
      group,
      eligibility,
      setupType,
      alphaGroup,
      sortBy,
      search,
      minOpp,
      page,
      pageSize,
    ],
    queryFn: () => {
      const qs = buildQueryParams(true);
      return apiFetch<{
        universeId: string;
        runId: string | null;
        membershipSnapshotId: string | null;
        totalInUniverse: number;
        filteredCount: number;
        page: number;
        pageSize: number;
        totalPages: number;
        items: V7SymbolEvaluation[];
      }>(`/api/v7/scanner?${qs.toString()}`);
    },
  });

  const handleExportCsv = async () => {
    setExporting(true);
    setExportErr(null);
    try {
      const qs = buildQueryParams(false);
      if (scannerQuery.data?.runId) qs.set('runId', scannerQuery.data.runId);
      const token = getAuthToken();
      const headers = new Headers();
      if (token) headers.set('Authorization', `Bearer ${token}`);
      const res = await fetch(`/api/v7/scanner/export.csv?${qs.toString()}`, { headers });
      if (!res.ok) {
        throw new Error(`CSV export failed (HTTP ${res.status})`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `marketlens-${selectedUniverse.toLowerCase()}-scanner.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setExportErr(err instanceof Error ? err.message : 'Failed to export CSV.');
    } finally {
      setExporting(false);
    }
  };

  const data = scannerQuery.data;
  const totalPages = data?.totalPages ?? 1;
  const currentPage = data?.page ?? page;
  const startRow = data && data.filteredCount > 0 ? (currentPage - 1) * (data.pageSize ?? pageSize) + 1 : 0;
  const endRow = data && data.filteredCount > 0 ? Math.min(data.filteredCount, startRow + data.items.length - 1) : 0;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-semibold text-slate-100">Market Scanner</h1>
          <p className="text-xs text-slate-400">
            Full frozen universe scoped view with server pagination, A–Z range browsing, and full filtered CSV export.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <div className="text-xs font-mono text-slate-400">
            {data
              ? `Rows ${startRow}–${endRow} of ${data.filteredCount} matched (${data.totalInUniverse} in ${data.universeId})`
              : 'Loading...'}
          </div>
          <button
            type="button"
            disabled={exporting}
            onClick={handleExportCsv}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium border border-slate-700 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-100"
          >
            <Download className="w-3.5 h-3.5" />
            {exporting ? 'Exporting...' : 'Export CSV'}
          </button>
        </div>
      </div>

      {exportErr && (
        <div className="rounded border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
          {exportErr}
        </div>
      )}

      {/* Filters */}
      <div className="rounded-lg border border-slate-800 bg-[#0F1522] p-3.5 space-y-3 text-xs">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-7 gap-2.5">
          <div>
            <label className="block text-slate-400 mb-1">Universe</label>
            <select
              aria-label="Universe"
              value={selectedUniverse}
              onChange={(e) => onUniverseChange(e.target.value)}
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 text-slate-200"
            >
              <option value="NIFTY_500">Nifty 500</option>
              <option value="NIFTY_50">Nifty 50</option>
              <option value="NIFTY_100">Nifty 100</option>
              <option value="NIFTY_200">Nifty 200</option>
              <option value="CUSTOM_WATCHLIST">Custom Watchlist</option>
            </select>
          </div>

          <div>
            <label className="block text-slate-400 mb-1">Category</label>
            <select
              aria-label="Category"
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
              aria-label="Data Eligibility"
              value={eligibility}
              onChange={(e) => setEligibility(e.target.value)}
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 text-slate-200"
            >
              <option value="ALL">All Symbols (Default)</option>
              <option value="WATCH_ELIGIBLE">Watch-eligible</option>
              <option value="TRIGGER_ELIGIBLE">Live trigger-eligible</option>
              <option value="WATCH_ONLY">Watch-only (missing intraday)</option>
              <option value="DATA_BLOCKED">Data blocked / pending</option>
            </select>
          </div>

          <div>
            <label className="block text-slate-400 mb-1">Setup Type</label>
            <select
              aria-label="Setup Type"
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
            <label className="block text-slate-400 mb-1">Sort Order</label>
            <select
              aria-label="Sort Order"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value)}
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 text-slate-200"
            >
              <option value="SCORE">Opportunity Rank (0–100)</option>
              <option value="TREND">Trend Rank (0–100)</option>
              <option value="SYMBOL">Symbol (A–Z)</option>
            </select>
          </div>

          <div>
            <label className="block text-slate-400 mb-1">Min Opp. Rank</label>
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

        {/* Alphabetical Range Strip + Page Size */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800/80">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-slate-400 mr-1">Symbol Range:</span>
            {ALPHA_GROUPS.map((grp) => (
              <button
                key={grp}
                type="button"
                onClick={() => setAlphaGroup(grp)}
                className={`px-2.5 py-1 rounded text-xs font-mono border transition-colors ${
                  alphaGroup === grp
                    ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                    : 'bg-[#0B0F17] text-slate-400 border-slate-800 hover:text-slate-200'
                }`}
              >
                {grp === 'ALL' ? 'All A–Z' : grp}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2">
            <span className="text-slate-400">Rows/page</span>
            <select
              aria-label="Rows per page"
              value={pageSize}
              onChange={(e) => setPageSize(Number(e.target.value))}
              className="rounded border border-slate-700 bg-[#0B0F17] px-2 py-1 text-slate-200 font-mono"
            >
              <option value={25}>25</option>
              <option value={50}>50</option>
              <option value={100}>100</option>
            </select>
          </div>
        </div>
      </div>

      {scannerQuery.isLoading ? (
        <div className="rounded-lg border border-slate-800 bg-[#0F1522] p-8 text-center text-sm text-slate-400">
          Loading scanner results...
        </div>
      ) : (
        <>
          <V7EvaluationList
            items={data?.items ?? []}
            emptyMessage="No symbols match the current filters. Try clearing filters or running Sync & Scan."
            onSelectSymbol={onSelectSymbol}
          />

          {/* Server Pagination Footer */}
          {totalPages > 1 && (
            <div className="flex items-center justify-between rounded-lg border border-slate-800 bg-[#0F1522] px-4 py-2.5 text-xs">
              <div className="text-slate-400 font-mono">
                Page {currentPage} of {totalPages}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={currentPage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-700 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200"
                >
                  <ChevronLeft className="w-3.5 h-3.5" /> Previous
                </button>
                <button
                  type="button"
                  disabled={currentPage >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-700 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200"
                >
                  Next <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
};
