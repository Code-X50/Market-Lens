import React, { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, RotateCcw, Save, Upload } from 'lucide-react';
import { apiFetch } from '../lib/api';
import {
  formatIstShort,
  type V7CoverageResponse,
  type V7ParametersResponse,
  type V7SetupParams,
} from '../v7Types';

interface SettingsProps {
  selectedUniverse: string;
}

export const Settings: React.FC<SettingsProps> = ({ selectedUniverse }) => {
  const qc = useQueryClient();
  const [retrying, setRetrying] = useState(false);
  const [savingParams, setSavingParams] = useState(false);
  const [paramDraft, setParamDraft] = useState<V7SetupParams | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [csvFile, setCsvFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);

  const coverageQuery = useQuery({
    queryKey: ['v7-coverage'],
    queryFn: () => apiFetch<V7CoverageResponse>('/api/v7/coverage?limit=200'),
  });

  const paramsQuery = useQuery({
    queryKey: ['v7-parameters'],
    queryFn: () => apiFetch<V7ParametersResponse>('/api/v7/parameters'),
  });

  const providersQuery = useQuery({
    queryKey: ['providers-status'],
    queryFn: () =>
      apiFetch<{
        providers: Array<{
          id: string;
          name: string;
          enabled: boolean;
          status: string;
          notes?: string;
        }>;
      }>('/api/providers/status'),
  });

  const marketStatusQuery = useQuery({
    queryKey: ['market-status-settings'],
    queryFn: () =>
      apiFetch<{
        scheduler?: {
          enabled: boolean;
          mode: string;
          universe: string;
          lastSyncAt: string | null;
          nextScheduledSync?: { istLabel?: string };
        };
      }>('/api/market/status'),
  });

  useEffect(() => {
    if (paramsQuery.data?.current?.params && !paramDraft) {
      setParamDraft(paramsQuery.data.current.params);
    }
  }, [paramsQuery.data, paramDraft]);

  const handleRetryMissing = async () => {
    setRetrying(true);
    setStatusMsg(null);
    try {
      await apiFetch('/api/v7/retry-missing', {
        method: 'POST',
        body: JSON.stringify({ universeId: selectedUniverse, maxSymbols: 50 }),
      });
      setStatusMsg('Retry missing data started in background. Coverage will update automatically.');
      await qc.invalidateQueries({ queryKey: ['v7-coverage'] });
      await qc.invalidateQueries({ queryKey: ['v7-dashboard'] });
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Retry missing data failed.');
    } finally {
      setRetrying(false);
    }
  };

  const handleSaveParams = async (reset = false) => {
    setSavingParams(true);
    setStatusMsg(null);
    try {
      const res = await apiFetch<V7ParametersResponse>('/api/v7/parameters', {
        method: 'PUT',
        body: JSON.stringify(reset ? { resetToDefaults: true } : { params: paramDraft }),
      });
      setParamDraft(res.current.params);
      setStatusMsg(reset ? 'Reset V7 parameters to defaults.' : 'Saved V7 parameters.');
      await qc.invalidateQueries({ queryKey: ['v7-parameters'] });
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Failed to save parameters.');
    } finally {
      setSavingParams(false);
    }
  };

  const handleToggleAuto = async (enabled: boolean) => {
    await apiFetch('/api/automation/toggle', {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    });
    await qc.invalidateQueries({ queryKey: ['market-status-settings'] });
  };

  const handleCsvUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!csvFile) return;
    setUploading(true);
    setStatusMsg(null);
    try {
      const content = await csvFile.text();
      await apiFetch('/api/data/import', {
        method: 'POST',
        body: JSON.stringify({
          mode: 'OHLCV_30M',
          filename: csvFile.name,
          csvContent: content,
        }),
      });
      setStatusMsg(`Imported ${csvFile.name} into local SQLite.`);
      setCsvFile(null);
      await qc.invalidateQueries({ queryKey: ['v7-coverage'] });
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'CSV import failed.');
    } finally {
      setUploading(false);
    }
  };

  const cov = coverageQuery.data;
  const sched = marketStatusQuery.data?.scheduler;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-lg font-semibold text-slate-100">Settings, Data &amp; Diagnostics</h1>
        <p className="text-xs text-slate-400">
          Manage backfill coverage, data providers, scheduler status, and V7 setup parameters.
        </p>
      </div>

      {statusMsg && (
        <div className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3.5 py-2 text-xs text-emerald-200">
          {statusMsg}
        </div>
      )}

      {/* 1. Coverage & Backfill Diagnostics */}
      <section className="rounded-lg border border-slate-800 bg-[#0F1522] p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">Coverage &amp; Backfill Diagnostics</h2>
            <p className="text-xs text-slate-400">
              Exact available vs required bars per timeframe. Newly listed, delayed, stale, and missing history are separated explicitly.
            </p>
          </div>
          <button
            type="button"
            disabled={retrying}
            onClick={handleRetryMissing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${retrying ? 'animate-spin' : ''}`} />
            Retry missing data
          </button>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 text-xs font-mono">
          <div className="rounded border border-slate-800 bg-[#121929] p-2.5">
            <div className="text-[10px] text-slate-400 font-sans">Watch-Eligible</div>
            <div className="text-base text-emerald-300 font-semibold">{cov?.watchEligible ?? 0}</div>
          </div>
          <div className="rounded border border-slate-800 bg-[#121929] p-2.5">
            <div className="text-[10px] text-slate-400 font-sans">Trigger-Eligible</div>
            <div className="text-base text-sky-300 font-semibold">{cov?.triggerEligible ?? 0}</div>
          </div>
          <div className="rounded border border-slate-800 bg-[#121929] p-2.5">
            <div className="text-[10px] text-slate-400 font-sans">Insufficient</div>
            <div className="text-base text-slate-200 font-semibold">{cov?.insufficient ?? 0}</div>
          </div>
          <div className="rounded border border-slate-800 bg-[#121929] p-2.5">
            <div className="text-[10px] text-slate-400 font-sans">Delayed / Stale</div>
            <div className="text-base text-amber-300 font-semibold">
              {cov?.delayed ?? 0} / {cov?.stale ?? 0}
            </div>
          </div>
          <div className="rounded border border-slate-800 bg-[#121929] p-2.5">
            <div className="text-[10px] text-slate-400 font-sans">Newly Listed</div>
            <div className="text-base text-slate-300 font-semibold">{cov?.newlyListed ?? 0}</div>
          </div>
          <div className="rounded border border-slate-800 bg-[#121929] p-2.5">
            <div className="text-[10px] text-slate-400 font-sans">NIFTY500 Bench</div>
            <div className="text-sm text-slate-100 font-semibold">
              {cov?.benchmarkStatus.NIFTY500.bars ?? 0} bars
            </div>
          </div>
        </div>

        <div className="overflow-x-auto max-h-72 overflow-y-auto rounded border border-slate-800">
          <table className="w-full text-left text-xs border-collapse">
            <thead className="bg-[#121929] text-slate-400 sticky top-0">
              <tr>
                <th className="py-2 px-3">Symbol</th>
                <th className="py-2 px-3">TF</th>
                <th className="py-2 px-3 text-right">Bars (Avail / Req)</th>
                <th className="py-2 px-3">Received</th>
                <th className="py-2 px-3">Category</th>
                <th className="py-2 px-3">Detail</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80 font-mono">
              {(cov?.diagnostics ?? []).slice(0, 80).map((d) => (
                <tr key={`${d.instrumentId}-${d.timeframe}`}>
                  <td className="py-1.5 px-3 text-slate-200">{d.symbol}</td>
                  <td className="py-1.5 px-3 text-slate-400 uppercase">{d.timeframe}</td>
                  <td className="py-1.5 px-3 text-right text-slate-200">
                    {d.barsAvailable} / {d.barsRequired}
                  </td>
                  <td className="py-1.5 px-3 text-slate-400">{d.receivedTimestamp ?? '—'}</td>
                  <td className="py-1.5 px-3">
                    <span
                      className={
                        d.failureCategory === 'OK'
                          ? 'text-emerald-400'
                          : d.failureCategory === 'DELAYED'
                            ? 'text-amber-300'
                            : 'text-rose-300'
                      }
                    >
                      {d.failureCategory}
                    </span>
                  </td>
                  <td className="py-1.5 px-3 text-slate-400 font-sans truncate max-w-xs">
                    {d.failureDetail ?? '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* 2. Data & APIs / Provider Health + CSV Import */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <section className="rounded-lg border border-slate-800 bg-[#0F1522] p-4 space-y-3">
          <h2 className="text-sm font-semibold text-slate-100">Data &amp; APIs — Provider Health</h2>
          <div className="space-y-2 text-xs">
            {(providersQuery.data?.providers ?? []).map((p, idx) => (
              <div
                key={p.id ?? p.name ?? `provider-${idx}`}
                className="flex items-center justify-between gap-2 rounded border border-slate-800 bg-[#121929] px-3 py-2"
              >
                <div>
                  <div className="font-medium text-slate-200">{p.name}</div>
                  {p.notes && <div className="text-[11px] text-slate-400">{p.notes}</div>}
                </div>
                <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-slate-800 text-slate-300">
                  {p.status}
                </span>
              </div>
            ))}
          </div>
        </section>

        <section className="rounded-lg border border-slate-800 bg-[#0F1522] p-4 space-y-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">Scheduler &amp; Local CSV Import</h2>
            <p className="text-xs text-slate-400">
              Automated 30M NSE schedule runs server-side aligned to Asia/Kolkata session slots.
            </p>
          </div>
          <div className="rounded border border-slate-800 bg-[#121929] p-3 text-xs space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-slate-400">Automated 30M Sync &amp; Scan</span>
              <button
                type="button"
                onClick={() => handleToggleAuto(!sched?.enabled)}
                className={`px-2.5 py-0.5 rounded font-medium ${
                  sched?.enabled
                    ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                    : 'bg-slate-800 text-slate-400 border border-slate-700'
                }`}
              >
                {sched?.enabled ? 'Enabled' : 'Paused'}
              </button>
            </div>
            <div className="flex justify-between font-mono text-[11px]">
              <span className="text-slate-400 font-sans">Mode / Universe</span>
              <span className="text-slate-200">
                {sched?.mode ?? 'internal'} · {sched?.universe ?? 'NIFTY_500'}
              </span>
            </div>
            <div className="flex justify-between font-mono text-[11px]">
              <span className="text-slate-400 font-sans">Last Sync</span>
              <span className="text-slate-200">{formatIstShort(sched?.lastSyncAt)}</span>
            </div>
            <div className="flex justify-between font-mono text-[11px]">
              <span className="text-slate-400 font-sans">Next Slot</span>
              <span className="text-slate-200">{sched?.nextScheduledSync?.istLabel ?? '—'}</span>
            </div>
          </div>

          <form onSubmit={handleCsvUpload} className="space-y-2 text-xs">
            <label className="block text-slate-300 font-medium">Upload 30M OHLCV CSV (Optional)</label>
            <div className="flex items-center gap-2">
              <input
                type="file"
                accept=".csv"
                onChange={(e) => setCsvFile(e.target.files?.[0] ?? null)}
                className="text-xs text-slate-300 file:mr-2 file:px-2.5 file:py-1 file:rounded file:border-0 file:bg-slate-800 file:text-slate-200"
              />
              <button
                type="submit"
                disabled={!csvFile || uploading}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-100"
              >
                <Upload className="w-3.5 h-3.5" /> Import
              </button>
            </div>
          </form>
        </section>
      </div>

      {/* 3. V7 Setup Parameters */}
      {paramDraft && (
        <section className="rounded-lg border border-slate-800 bg-[#0F1522] p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">V7 Setup Parameters</h2>
              <p className="text-xs text-slate-400">
                Tune decision thresholds cleanly without altering the six preserved source indicators.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={savingParams}
                onClick={() => handleSaveParams(true)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded border border-slate-700 text-slate-300 hover:bg-slate-800"
              >
                <RotateCcw className="w-3.5 h-3.5" /> Defaults
              </button>
              <button
                type="button"
                disabled={savingParams}
                onClick={() => handleSaveParams(false)}
                className="inline-flex items-center gap-1 px-3 py-1.5 text-xs rounded bg-emerald-600 hover:bg-emerald-500 text-white font-medium"
              >
                <Save className="w-3.5 h-3.5" /> Save Parameters
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            {(
              [
                ['minOatTrendCount', 'Min OAT Trend (out of 8)', 1],
                ['maxEma50ExtensionPct', 'Max EMA50 Extension (%)', 0.5],
                ['tightBaseMaxDistanceToPivotPct', 'Tight Base Max Dist (%)', 0.5],
                ['pullbackMaxAtrFromEma21', 'Pullback Max ATR vs EMA21', 0.1],
                ['triggerMinRoomLeftPct', 'Min Room Left to Pivot (%)', 0.1],
                ['triggerMinVolMultiple', 'Min 30M Vol Multiple', 0.05],
                ['setupExpirySessions', 'Setup Expiry (NSE Sessions)', 1],
                ['maxRiskPct', 'Max Initial Risk (%)', 0.5],
              ] as Array<[keyof V7SetupParams, string, number]>
            ).map(([key, label, step]) => (
              <div key={key}>
                <label className="block text-slate-400 mb-1">{label}</label>
                <input
                  type="number"
                  step={step}
                  value={Number(paramDraft[key])}
                  onChange={(e) =>
                    setParamDraft({
                      ...paramDraft,
                      [key]: Number(e.target.value),
                    })
                  }
                  className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 text-slate-100 font-mono"
                />
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
};
