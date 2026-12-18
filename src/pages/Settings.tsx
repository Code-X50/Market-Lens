import React, { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  AlertTriangle,
  Database,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Square,
  Upload,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import {
  formatIstShort,
  type V7CoverageResponse,
  type V7MembershipAuditSummary,
  type V7ParametersResponse,
  type V7RunSummary,
  type V7SchedulerHeartbeat,
  type V7SetupParams,
  type V7StorageHealth,
} from '../v7Types';

interface SettingsProps {
  selectedUniverse: string;
}

function providerStatusBadge(status: string): string {
  switch (status) {
    case 'CONNECTION_VERIFIED':
      return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40';
    case 'CONFIGURED_UNVERIFIED':
      return 'bg-sky-500/15 text-sky-300 border-sky-500/30';
    case 'RATE_LIMITED':
    case 'DEGRADED':
      return 'bg-amber-500/15 text-amber-300 border-amber-500/40';
    case 'AUTHENTICATION_FAILED':
    case 'ERROR':
      return 'bg-rose-500/15 text-rose-300 border-rose-500/40';
    case 'UNCONNECTED':
    case 'KEY_NOT_CONFIGURED':
    case 'DISABLED':
    default:
      return 'bg-slate-800 text-slate-400 border-slate-700';
  }
}

export const Settings: React.FC<SettingsProps> = ({ selectedUniverse }) => {
  const qc = useQueryClient();
  const [retrying, setRetrying] = useState(false);
  const [probingProviders, setProbingProviders] = useState(false);
  const [savingParams, setSavingParams] = useState(false);
  const [runActionBusy, setRunActionBusy] = useState<string | null>(null);
  const [paramDraft, setParamDraft] = useState<V7SetupParams | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [csvFile, setCsvFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);

  const coverageQuery = useQuery({
    queryKey: ['v7-coverage', selectedUniverse],
    queryFn: () =>
      apiFetch<V7CoverageResponse>(
        `/api/v7/coverage?universeId=${encodeURIComponent(selectedUniverse)}&limit=200`
      ),
  });

  const storageHealthQuery = useQuery({
    queryKey: ['v7-storage-health'],
    queryFn: () => apiFetch<V7StorageHealth>('/api/v7/storage-health'),
  });

  const membershipAuditQuery = useQuery({
    queryKey: ['v7-membership-audit', selectedUniverse],
    queryFn: () =>
      apiFetch<V7MembershipAuditSummary>(
        `/api/v7/membership-audit?universeId=${encodeURIComponent(selectedUniverse)}`
      ),
  });

  const runsQuery = useQuery({
    queryKey: ['v7-runs', selectedUniverse],
    queryFn: () =>
      apiFetch<{
        syncRunning: boolean;
        runs: V7RunSummary[];
        scheduler?: {
          enabled: boolean;
          mode: string;
          universe: string;
          lastSyncAt: string | null;
          lastHeartbeatAt?: string | null;
          backlogCount?: number;
          heartbeat?: V7SchedulerHeartbeat | null;
          nextScheduledSync?: { istLabel?: string };
        };
      }>(`/api/v7/runs?universeId=${encodeURIComponent(selectedUniverse)}&limit=10`),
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
          providerId?: string;
          id?: string;
          name: string;
          enabled: boolean;
          status: string;
          message?: string;
          lastSuccessAt?: string | null;
        }>;
      }>('/api/providers/status'),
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
      const result = await apiFetch<{ started: boolean }>('/api/v7/retry-missing', {
        method: 'POST',
        body: JSON.stringify({ universeId: selectedUniverse }),
      });
      setStatusMsg(result.started ? 'Retrying missing data.' : 'A scan is already running.');
      await qc.invalidateQueries({ queryKey: ['v7-coverage'] });
      await qc.invalidateQueries({ queryKey: ['v7-runs'] });
      await qc.invalidateQueries({ queryKey: ['v7-dashboard'] });
      await qc.invalidateQueries({ queryKey: ['v7-scanner'] });
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Retry missing data failed.');
    } finally {
      setRetrying(false);
    }
  };

  const handleLiveProviderProbe = async () => {
    setProbingProviders(true);
    setStatusMsg(null);
    try {
      await apiFetch('/api/providers/status?probe=1');
      setStatusMsg('Live provider connectivity probe completed.');
      await qc.invalidateQueries({ queryKey: ['providers-status'] });
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Live provider probe failed.');
    } finally {
      setProbingProviders(false);
    }
  };

  const handleRunAction = async (runId: string, action: 'resume' | 'cancel') => {
    setRunActionBusy(runId);
    setStatusMsg(null);
    try {
      await apiFetch(`/api/v7/runs/${encodeURIComponent(runId)}/${action}`, {
        method: 'POST',
      });
      setStatusMsg(action === 'resume' ? `Resumed durable run ${runId}.` : `Cancellation requested for ${runId}.`);
      await qc.invalidateQueries({ queryKey: ['v7-runs'] });
      await qc.invalidateQueries({ queryKey: ['v7-dashboard'] });
      await qc.invalidateQueries({ queryKey: ['v7-scanner'] });
      await qc.invalidateQueries({ queryKey: ['v7-coverage'] });
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : `Failed to ${action} run.`);
    } finally {
      setRunActionBusy(null);
    }
  };

  const handleLoadDefaultsDraft = () => {
    if (!paramsQuery.data?.defaults) return;
    setParamDraft({ ...paramsQuery.data.defaults });
    setStatusMsg('Loaded V7.2 research defaults into draft — click Save Parameters to persist.');
  };

  const handleSaveParams = async () => {
    if (!paramDraft) return;
    setSavingParams(true);
    setStatusMsg(null);
    try {
      const res = await apiFetch<V7ParametersResponse>('/api/v7/parameters', {
        method: 'PUT',
        body: JSON.stringify({ params: paramDraft }),
      });
      setParamDraft(res.current.params);
      setStatusMsg('Saved V7.2 setup parameters.');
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
    await qc.invalidateQueries({ queryKey: ['v7-runs'] });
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
          datasetType: '30M_CSV',
          content,
        }),
      });
      setStatusMsg(`Imported ${csvFile.name} into local database.`);
      setCsvFile(null);
      await qc.invalidateQueries({ queryKey: ['v7-coverage'] });
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'CSV import failed.');
    } finally {
      setUploading(false);
    }
  };

  const cov = coverageQuery.data;
  const storage = storageHealthQuery.data;
  const audit = membershipAuditQuery.data;
  const runs = runsQuery.data?.runs ?? [];
  const sched = runsQuery.data?.scheduler;
  const defaults = paramsQuery.data?.defaults;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-lg font-semibold text-slate-100">Settings, Storage &amp; Diagnostics</h1>
        <p className="text-xs text-slate-400">
          Inspect storage health, official membership audit, durable scan runs, provider verification, and V7.2 setup parameters.
        </p>
      </div>

      {statusMsg && (
        <div className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3.5 py-2 text-xs text-emerald-200">
          {statusMsg}
        </div>
      )}

      {/* 1. Storage Health & Official Membership Audit */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <section className="rounded-lg border border-slate-800 bg-[#0F1522] p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Database className="w-4 h-4 text-sky-400" />
              <h2 className="text-sm font-semibold text-slate-100">Storage Health &amp; Safety Flags</h2>
            </div>
            {storage && (
              <span
                className={`text-[11px] font-mono px-2 py-0.5 rounded border ${
                  storage.status === 'HEALTHY'
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                    : 'bg-amber-500/15 text-amber-300 border-amber-500/40'
                }`}
              >
                {storage.status}
              </span>
            )}
          </div>

          <div className="rounded border border-slate-800 bg-[#121929] p-3 text-xs space-y-1.5 font-mono">
            <div className="flex justify-between">
              <span className="font-sans text-slate-400">Active Backend</span>
              <span className="text-slate-100 uppercase">{storage?.backend ?? '—'}</span>
            </div>
            <div className="flex justify-between">
              <span className="font-sans text-slate-400">Schema Version</span>
              <span className="text-slate-200">v{storage?.schemaVersion ?? '—'}</span>
            </div>
            <div className="flex justify-between">
              <span className="font-sans text-slate-400">Connected</span>
              <span className={storage?.connected ? 'text-emerald-300' : 'text-rose-300'}>
                {storage?.connected ? 'CONNECTED' : 'DISCONNECTED'}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="font-sans text-slate-400">Restart Tested</span>
              <span className={storage?.restartTested ? 'text-emerald-300' : 'text-amber-300'}>
                {storage?.restartTested ? 'RESTART VERIFIED' : 'NOT YET TESTED'}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="font-sans text-slate-400">Durable Storage</span>
              <span
                className={
                  storage?.durableStorageVerified ? 'text-emerald-300' : 'text-amber-300'
                }
              >
                {storage?.durableStorageVerified ? 'DURABLE VERIFIED' : 'UNVERIFIED'}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="font-sans text-slate-400">Live Entry Delivery</span>
              <span className={storage?.liveEntryDeliveryEnabled ? 'text-emerald-300' : 'text-amber-300'}>
                {storage?.liveEntryDeliveryEnabled ? 'ENABLED' : 'SUPPRESSED (DEV)'}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="font-sans text-slate-400">PostgreSQL Target</span>
              <span className="text-slate-300 truncate max-w-[240px]">
                {storage?.postgresUrlRedacted
                  ? `${storage.postgresUrlRedacted} (SQLite active)`
                  : 'Not configured (SQLite active · PG runtime fail-closed)'}
              </span>
            </div>
          </div>

          {(storage?.warnings ?? []).length > 0 && (
            <div className="space-y-1">
              {storage!.warnings.map((w, idx) => (
                <div
                  key={idx}
                  className="rounded border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200 flex items-start gap-1.5"
                >
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="rounded-lg border border-slate-800 bg-[#0F1522] p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-emerald-400" />
              <h2 className="text-sm font-semibold text-slate-100">
                Official Membership Audit ({selectedUniverse})
              </h2>
            </div>
            <span className="text-[11px] font-mono text-slate-300">
              {audit?.activeMembershipCount ?? 0} active
              {audit?.expectedBounds
                ? ` (bounds ${audit.expectedBounds.min}–${audit.expectedBounds.max})`
                : ''}
            </span>
          </div>

          {audit?.lastSnapshot ? (
            <div className="rounded border border-slate-800 bg-[#121929] p-3 text-xs font-mono space-y-1.5">
              <div className="flex justify-between items-center gap-2">
                <span className="font-sans text-slate-400">Verification Status</span>
                <span
                  className={`px-2 py-0.5 rounded border text-[10px] ${
                    audit.isVerifiedOfficialImport
                      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                      : audit.snapshotKind === 'FROZEN_RUNTIME'
                        ? 'bg-amber-500/15 text-amber-300 border-amber-500/40'
                        : 'bg-rose-500/15 text-rose-300 border-rose-500/40'
                  }`}
                >
                  {audit.isVerifiedOfficialImport
                    ? 'OFFICIAL VERIFIED (PROMOTED)'
                    : audit.snapshotKind === 'FROZEN_RUNTIME'
                      ? 'UNVERIFIED RUNTIME COPY (FROZEN_RUNTIME)'
                      : audit.lastSnapshot.validationStatus}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="font-sans text-slate-400">Latest Snapshot Source</span>
                <span className="text-slate-100">
                  {audit.lastSnapshot.source} ({audit.lastSnapshot.effectiveDate ?? '—'})
                </span>
              </div>
              <div className="flex justify-between">
                <span className="font-sans text-slate-400">Raw → Accepted</span>
                <span className="text-emerald-300">
                  {audit.lastSnapshot.rawRowCount} → {audit.lastSnapshot.acceptedCount}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="font-sans text-slate-400">Excluded / Dup / Renamed / Suspended</span>
                <span className="text-slate-300">
                  {audit.lastSnapshot.excludedCount} / {audit.lastSnapshot.duplicateCount} /{' '}
                  {audit.lastSnapshot.renamedCount} / {audit.lastSnapshot.suspendedCount}
                </span>
              </div>
              {(audit.verificationNotice || audit.lastSnapshot.validationNotes) && (
                <div className="text-[11px] text-amber-300 font-sans pt-1">
                  {audit.verificationNotice ?? audit.lastSnapshot.validationNotes}
                </div>
              )}
            </div>
          ) : (
            <div className="rounded border border-slate-800 bg-[#121929] p-3 text-xs text-slate-300 space-y-1">
              <div>
                Active members: <span className="font-mono text-emerald-300">{audit?.activeMembershipCount ?? 0}</span>
                {audit?.meta?.source ? ` · Source: ${audit.meta.source}` : ''}
              </div>
              {audit?.verificationNotice && (
                <div className="text-[11px] text-amber-300">{audit.verificationNotice}</div>
              )}
              {audit?.meta?.lastVerifiedAt && (
                <div className="text-[11px] text-slate-400">
                  Last verified: {formatIstShort(audit.meta.lastVerifiedAt)}
                  {audit.meta.isOfficialVerified ? ' (Verified)' : ' (Unverified)'}
                </div>
              )}
            </div>
          )}

          {(audit?.nonAcceptedSample ?? []).length > 0 && (
            <div className="max-h-28 overflow-y-auto rounded border border-slate-800 text-[11px] font-mono">
              <table className="w-full text-left border-collapse">
                <thead className="bg-[#121929] text-slate-400">
                  <tr>
                    <th className="py-1 px-2">Symbol</th>
                    <th className="py-1 px-2">Disposition</th>
                    <th className="py-1 px-2">Reason</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {audit!.nonAcceptedSample.slice(0, 12).map((row, idx) => (
                    <tr key={`${row.rawSymbol}-${idx}`}>
                      <td className="py-1 px-2 text-slate-200">{row.rawSymbol}</td>
                      <td className="py-1 px-2 text-amber-300">{row.disposition}</td>
                      <td className="py-1 px-2 text-slate-400 font-sans">{row.reason ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      {/* 2. Durable Scan Runs & Scheduler Heartbeat */}
      <section className="rounded-lg border border-slate-800 bg-[#0F1522] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Activity className="w-4 h-4 text-emerald-400" />
            <h2 className="text-sm font-semibold text-slate-100">
              Durable Scan Runs &amp; Scheduler Heartbeat ({selectedUniverse})
            </h2>
          </div>
          <div className="flex items-center gap-3 text-xs">
            <span className="font-mono text-slate-400">
              Heartbeat: {formatIstShort(sched?.heartbeat?.lastHeartbeatAt ?? sched?.lastHeartbeatAt)} · Backlog:{' '}
              {sched?.backlogCount ?? 0}
            </span>
            <button
              type="button"
              onClick={() => handleToggleAuto(!sched?.enabled)}
              className={`px-2.5 py-0.5 rounded font-medium border ${
                sched?.enabled
                  ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                  : 'bg-slate-800 text-slate-400 border-slate-700'
              }`}
            >
              Auto 30M: {sched?.enabled ? 'Enabled' : 'Paused'}
            </button>
          </div>
        </div>

        <div className="overflow-x-auto rounded border border-slate-800">
          <table className="w-full text-left text-xs border-collapse">
            <thead className="bg-[#121929] text-slate-400">
              <tr>
                <th className="py-2 px-3">Run ID</th>
                <th className="py-2 px-3">Mode</th>
                <th className="py-2 px-3">Status</th>
                <th className="py-2 px-3 text-right">Analyzed / Blocked / Pend</th>
                <th className="py-2 px-3">Started</th>
                <th className="py-2 px-3 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80 font-mono">
              {runs.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-4 px-3 text-center text-slate-400 font-sans">
                    No durable V7 scan runs recorded for {selectedUniverse} yet.
                  </td>
                </tr>
              ) : (
                runs.map((r) => (
                  <tr key={r.runId}>
                    <td className="py-1.5 px-3 text-slate-200">{r.runId}</td>
                    <td className="py-1.5 px-3 text-slate-400">{r.mode}</td>
                    <td className="py-1.5 px-3">
                      <span
                        className={
                          r.status === 'COMPLETED' && r.isCompleteSnapshot
                            ? 'text-emerald-300'
                            : r.status === 'RUNNING'
                              ? 'text-sky-300'
                              : 'text-amber-300'
                        }
                      >
                        {r.status}
                        {r.isCompleteSnapshot ? ' ✓' : ''}
                      </span>
                    </td>
                    <td className="py-1.5 px-3 text-right text-slate-300">
                      {r.partitionCounts?.analyzed ?? r.analyzedCount ?? 0} /{' '}
                      {r.partitionCounts?.terminalBlocked ??
                        (r.blockedCount ?? 0) + (r.terminalErrorCount ?? 0)}{' '}
                      /{' '}
                      {(r.partitionCounts?.pending ?? r.pendingCount ?? 0) +
                        (r.partitionCounts?.retryDue ?? r.retryDueCount ?? 0)}
                    </td>
                    <td className="py-1.5 px-3 text-slate-400">{formatIstShort(r.startedAt)}</td>
                    <td className="py-1.5 px-3 text-right">
                      {(r.status === 'RUNNING' || r.status === 'PENDING') && (
                        <button
                          type="button"
                          disabled={runActionBusy === r.runId}
                          onClick={() => handleRunAction(r.runId, 'cancel')}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-rose-500/40 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20"
                        >
                          <Square className="w-2.5 h-2.5" /> Cancel
                        </button>
                      )}
                      {(r.status === 'PARTIAL' || r.status === 'CANCELLED' || r.status === 'FAILED') && (
                        <button
                          type="button"
                          disabled={runActionBusy === r.runId}
                          onClick={() => handleRunAction(r.runId, 'resume')}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-sky-500/40 bg-sky-500/10 text-sky-300 hover:bg-sky-500/20"
                        >
                          <Play className="w-2.5 h-2.5" /> Resume
                        </button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* 3. Coverage & Backfill Diagnostics */}
      <section className="rounded-lg border border-slate-800 bg-[#0F1522] p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">
              Coverage &amp; Backfill Diagnostics ({selectedUniverse})
            </h2>
            <p className="text-xs text-slate-400">
              Exact available vs required bars per timeframe. Newly listed, delayed, stale, internal gaps, and missing history are separated explicitly.
            </p>
          </div>
          <button
            type="button"
            disabled={retrying || runsQuery.data?.syncRunning}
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

        <div className="overflow-x-auto max-h-64 overflow-y-auto rounded border border-slate-800">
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

      {/* 4. Data & APIs / Provider Health + CSV Import */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <section className="rounded-lg border border-slate-800 bg-[#0F1522] p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-100">Data &amp; APIs — Provider Health</h2>
            <button
              type="button"
              disabled={probingProviders}
              onClick={handleLiveProviderProbe}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded border border-slate-700 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200"
            >
              <RefreshCw className={`w-3 h-3 ${probingProviders ? 'animate-spin' : ''}`} />
              Live Probe
            </button>
          </div>
          <div className="space-y-2 text-xs">
            {(providersQuery.data?.providers ?? []).map((p, idx) => (
              <div
                key={p.providerId ?? p.id ?? p.name ?? `provider-${idx}`}
                className="flex items-start justify-between gap-2 rounded border border-slate-800 bg-[#121929] px-3 py-2"
              >
                <div className="min-w-0">
                  <div className="font-medium text-slate-200">{p.name}</div>
                  {p.message && <div className="text-[11px] text-slate-400 mt-0.5">{p.message}</div>}
                </div>
                <span
                  className={`font-mono text-[10px] px-2 py-0.5 rounded border shrink-0 ${providerStatusBadge(p.status)}`}
                >
                  {p.status}
                </span>
              </div>
            ))}
          </div>
        </section>

        <section className="rounded-lg border border-slate-800 bg-[#0F1522] p-4 space-y-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">Local 30M OHLCV CSV Import</h2>
            <p className="text-xs text-slate-400">
              Import verified completed NSE 30M bars (09:15–15:30 IST). Incomplete or out-of-session ticks are strictly rejected.
            </p>
          </div>

          <div className="rounded border border-slate-800 bg-[#121929] p-3 text-xs space-y-1.5 font-mono">
            <div className="flex justify-between">
              <span className="font-sans text-slate-400">Scheduler Mode / Universe</span>
              <span className="text-slate-200">
                {sched?.mode ?? 'internal'} · {sched?.universe ?? 'NIFTY_500'}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="font-sans text-slate-400">Next Scheduled Slot</span>
              <span className="text-slate-200">{sched?.nextScheduledSync?.istLabel ?? '—'}</span>
            </div>
            <div className="flex justify-between">
              <span className="font-sans text-slate-400">Last Heartbeat Status</span>
              <span className="text-slate-200">{sched?.heartbeat?.lastStatus ?? '—'}</span>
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

      {/* 5. V7.2 Setup Parameters (Active Controls Only; Defaults loads draft until Save) */}
      {paramDraft && (
        <section className="rounded-lg border border-slate-800 bg-[#0F1522] p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">V7.2 Setup &amp; Risk Parameters</h2>
              <p className="text-xs text-slate-400">
                Every control directly governs V7 decision rules without altering the six preserved source indicators. Highlighted fields differ from research defaults.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={savingParams || !defaults}
                onClick={handleLoadDefaultsDraft}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded border border-slate-700 text-slate-300 hover:bg-slate-800"
              >
                <RotateCcw className="w-3.5 h-3.5" /> Defaults
              </button>
              <button
                type="button"
                disabled={savingParams}
                onClick={handleSaveParams}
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
                ['minRewardToRisk', 'Min Reward : Risk (R)', 0.1],
                ['maxRiskPct', 'Max Initial Risk (%)', 0.5],
                ['stopBufferAtrMultiple', 'Stop Buffer (ATR)', 0.05],
                ['maxEma50ExtensionPct', 'Max EMA50 Extension (%)', 0.5],
                ['tightBaseMaxDistanceAtr', 'Tight Base Max Dist (ATR)', 0.1],
                ['pullbackTouchAtr', 'Pullback Touch Dist (ATR)', 0.05],
                ['triggerMinRoomLeftPct', 'Min Room Left to Pivot (%)', 0.1],
                ['triggerMaxAtrAboveTrigger', 'Max Entry Above Trigger (ATR)', 0.05],
                ['setupExpirySessions', 'Setup Expiry (NSE Sessions)', 1],
                ['nseTickSize', 'NSE Tick Size (₹)', 0.05],
                ['priceDiscrepancyWarnPct', 'Price Discrepancy Warn (%)', 0.05],
              ] as Array<[keyof V7SetupParams, string, number]>
            ).map(([key, label, step]) => {
              const val = Number(paramDraft[key] ?? 0);
              const defVal = defaults ? Number(defaults[key] ?? 0) : val;
              const isOverridden = Math.abs(val - defVal) > 1e-6;
              return (
                <div key={key}>
                  <label className="flex items-center justify-between text-slate-400 mb-1">
                    <span>{label}</span>
                    {isOverridden && (
                      <span className="text-[10px] font-mono text-amber-300">def {defVal}</span>
                    )}
                  </label>
                  <input
                    type="number"
                    step={step}
                    value={Number.isFinite(val) ? val : ''}
                    onChange={(e) =>
                      setParamDraft({
                        ...paramDraft,
                        [key]: e.target.value === '' ? Number.NaN : Number(e.target.value),
                      })
                    }
                    className={`w-full rounded border px-2.5 py-1.5 text-slate-100 font-mono bg-[#0B0F17] ${
                      isOverridden ? 'border-amber-500/60' : 'border-slate-700'
                    }`}
                  />
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
};
