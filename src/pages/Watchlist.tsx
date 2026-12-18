import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { V7EvaluationList } from '../components/V7EvaluationList';
import { apiFetch } from '../lib/api';
import type { V7SymbolEvaluation } from '../v7Types';

interface WatchlistProps {
  onSelectSymbol: (symbol: string) => void;
}

export const Watchlist: React.FC<WatchlistProps> = ({ onSelectSymbol }) => {
  const qc = useQueryClient();
  const [newSymbol, setNewSymbol] = useState('');
  const [busy, setBusy] = useState(false);

  const uniQuery = useQuery({
    queryKey: ['universes-watchlist'],
    queryFn: () => apiFetch<{ watchlist: string[] }>('/api/universes'),
  });

  const evalQuery = useQuery({
    queryKey: ['v7-watchlist-evals'],
    queryFn: () =>
      apiFetch<{ items: V7SymbolEvaluation[] }>(
        '/api/v7/scanner?universeId=CUSTOM_WATCHLIST&limit=200'
      ),
  });

  const symbols = uniQuery.data?.watchlist ?? [];

  const updateWatchlist = async (next: string[]) => {
    setBusy(true);
    try {
      await apiFetch('/api/universes/watchlist', {
        method: 'PUT',
        body: JSON.stringify({ symbols: next }),
      });
      await qc.invalidateQueries({ queryKey: ['universes-watchlist'] });
      await qc.invalidateQueries({ queryKey: ['v7-watchlist-evals'] });
    } finally {
      setBusy(false);
    }
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const sym = newSymbol.trim().toUpperCase();
    if (!sym || symbols.includes(sym)) return;
    setNewSymbol('');
    await updateWatchlist([...symbols, sym]);
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-slate-100">Watchlist</h1>
          <p className="text-xs text-slate-400">
            Watchlist symbols are prioritized ahead of the broader Nifty 500 during Sync &amp; Scan.
          </p>
        </div>

        <form onSubmit={handleAdd} className="flex items-center gap-2">
          <input
            type="text"
            value={newSymbol}
            onChange={(e) => setNewSymbol(e.target.value.toUpperCase())}
            placeholder="Add NSE symbol (e.g. ANANDRATHI)"
            className="px-3 py-1.5 text-xs rounded-md border border-slate-700 bg-[#0F1522] text-slate-100 w-56"
          />
          <button
            type="submit"
            disabled={busy || !newSymbol.trim()}
            className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white"
          >
            <Plus className="w-3.5 h-3.5" /> Add
          </button>
        </form>
      </div>

      {symbols.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {symbols.map((sym) => (
            <div
              key={sym}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-slate-700 bg-[#0F1522] text-xs"
            >
              <button
                type="button"
                onClick={() => onSelectSymbol(sym)}
                className="font-semibold text-slate-200 hover:text-emerald-400"
              >
                {sym}
              </button>
              <button
                type="button"
                disabled={busy}
                aria-label={`Remove ${sym}`}
                onClick={() => updateWatchlist(symbols.filter((s) => s !== sym))}
                className="text-slate-500 hover:text-rose-400"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>
          ))}
        </div>
      )}

      <V7EvaluationList
        items={evalQuery.data?.items ?? []}
        emptyMessage="No watchlist symbols evaluated yet. Add NSE symbols above and run Sync & Scan."
        onSelectSymbol={onSelectSymbol}
      />
    </div>
  );
};
