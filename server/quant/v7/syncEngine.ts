/**
 * MarketLens V7.1 — Durable, Resumable, Full-Universe Sync & Scan Engine.
 *
 * Architectural Guarantees:
 *  - ZERO 50-symbol truncation: full-universe `SYNC_AND_SCAN`, `RETRY_MISSING`, and `SCHEDULED_30M`
 *    ignore any legacy `maxSymbols` cap and enqueue EVERY frozen universe member.
 *  - External priority instruments (open positions / active setups / watchlist outside the selected
 *    universe) run with `scope_type = 'PRIORITY_EXTERNAL'` without mutating universe membership.
 *  - Durable `v7_scan_runs` + `v7_scan_work_items` lifecycle:
 *      * Inserts all `PENDING` work rows before workers start
 *      * Claims work atomically as workers become free, with lease + expiry
 *      * Tracks out-of-order completion individually by `(run_id, instrument_id)`
 *      * Resumes crash/interrupted runs cleanly via `resumeV7ScanRun` / `RETRY_MISSING`
 *      * Reuses active equivalent runs (`reusedActiveJob: true`) via DB-backed coordination
 *      * Marks `is_complete_snapshot = 1` ONLY when zero pending/running/retry items remain
 *  - Incremental watermark-based sync (no repeated 58-day intraday dumps on every cycle)
 *  - Never fabricates OHLCV, fills gaps with zero, or emits live alerts from cached/replay runs
 */

import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { getIstNowAt, getLatestCompleted30mCandle, getLatestExpectedCompletedSession, getLatestFinalDailySession, isDailyCandleFinalAt } from '../../jobs/calendar.ts';
import { providerManager } from '../../providers/manager.ts';
import { ProviderError } from '../../providers/types.ts';
import { fetchNseBhavcopy } from '../../providers/nseBhavcopy.ts';
import type { AdjustmentMode, BenchmarkCandle, DailyCandle, MarketCandle } from '../../types.ts';
import {
  freezeUniverseMembershipSnapshot,
  getUniverseInstrumentIds,
} from '../../universe/universes.ts';
import { V7_CONFIG } from './config.ts';
import { logPriceDiscrepancyIfNeeded } from './coverage.ts';
import { evaluateV7Symbol, sortV7Evaluations } from './evaluator.ts';
import {
  getLatestV7Parameters,
  listOpenPositionsV7,
  loadActiveV7Setup,
  loadPublishedV7Snapshot,
  loadRecentV7SetupsForSymbol,
  loadV7EventsForSymbol,
  persistV7Evaluation,
  publishFullV7Snapshot,
  publishMergedRetryV7Snapshot,
  saveV7SyncJobProgress,
} from './persistence.ts';
import type {
  V7MarketContextInput,
  V7ProcessingOutcome,
  V7RunStatus,
  V7SymbolEvaluation,
  V7SyncProgress,
} from './types.ts';

let activeSyncPromise: Promise<V7SyncAndScanResult> | null = null;
let activeSyncKey: string | null = null;
let currentLiveProgress: V7SyncProgress | null = null;
let cancelRequestedRunId: string | null = null;

export const DEFAULT_WORK_LEASE_MS = 60_000; // 60s work item lease for bounded crash recovery
const DEFAULT_LEASE_MS = DEFAULT_WORK_LEASE_MS;
const RETRY_BASE_DELAY_MS = 15_000;

export function getActiveV7SyncProgress(): V7SyncProgress | null {
  return currentLiveProgress;
}

export function isV7SyncRunning(): boolean {
  return activeSyncPromise !== null;
}

// Only requests that have already seen the current progress wait for a change.
const progressListeners = new Set<() => void>();

function notifySyncProgress(): void {
  for (const notify of progressListeners) notify();
}

export function waitForV7Progress(runId: string, after: number, signal: AbortSignal): Promise<void> {
  const changed = () => !activeSyncPromise || currentLiveProgress?.runId !== runId ||
    currentLiveProgress.processedSymbols !== after;
  if (signal.aborted || changed()) return Promise.resolve();
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      progressListeners.delete(onChange);
      resolve();
    };
    const onChange = () => { if (changed()) finish(); };
    const timer = setTimeout(finish, 12_000);
    signal.addEventListener('abort', finish, { once: true });
    progressListeners.add(onChange);
  });
}

export function requestCancelV7Run(db: DatabaseSync, runId?: string): boolean {
  const targetId = runId ?? currentLiveProgress?.jobId ?? null;
  if (!targetId) return false;
  const now = new Date().toISOString();
  const result = db.prepare(
    `UPDATE v7_scan_runs
     SET status = 'CANCELLED', updated_at = ?, completed_at = COALESCE(completed_at, ?),
         message = 'Cancellation requested by operator; pending items preserved.'
     WHERE run_id = ? AND status IN ('PENDING', 'RUNNING')`
  ).run(now, now, targetId);
  if (!result.changes) return false;
  if (currentLiveProgress?.runId === targetId) cancelRequestedRunId = targetId;
  return true;
}

function getDateDaysAgo(days: number, fromDate = new Date()): string {
  return new Date(fromDate.getTime() - days * 86400_000).toISOString().slice(0, 10);
}

function classifyProviderError(error: unknown): {
  category: 'RATE_LIMITED' | 'PROVIDER_FAILURE';
  retryable: boolean;
  retryAfterMs: number | null;
} {
  const msg = error instanceof Error ? error.message : String(error);
  const providerError = error instanceof ProviderError ? error : null;
  const isRateLimit = providerError?.code === 'RATE_LIMITED' || providerError?.code === 'HTTP_429' ||
    /429|rate limit|too many requests|quota/i.test(msg);
  const retryMatch = msg.match(/retry[- ]after[:=\s]+(\d+)/i);
  const seconds = providerError?.retryAfterSeconds ?? Number(retryMatch?.[1]);
  const retryAfterMs = Number.isFinite(seconds) && seconds > 0 ? Math.min(86_400, seconds) * 1000 : null;
  const retryable =
    isRateLimit || (providerError && ['NETWORK_ERROR', 'NETWORK_TIMEOUT', 'TIMEOUT'].includes(providerError.code)) ||
    /timeout|timed out|ECONNRESET|ETIMEDOUT|502|503|504|network|abort/i.test(msg);
  return {
    category: isRateLimit ? 'RATE_LIMITED' : 'PROVIDER_FAILURE',
    retryable,
    retryAfterMs,
  };
}

function loadBenchmarkDaily(db: DatabaseSync, symbol: string, now: Date): BenchmarkCandle[] {
  const rows = db
    .prepare(
      `SELECT symbol, exchange, session_date, open, high, low, close, volume, source, is_final, fetched_at
       FROM benchmark_candles
       WHERE symbol = ? AND is_final = 1 AND session_date <= ?
       ORDER BY session_date ASC`
    )
    .all(symbol, getIstNowAt(now).date) as Array<{
      symbol: string;
      exchange: string;
      session_date: string;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
      source: string;
      is_final: number;
      fetched_at: string;
    }>;

  return rows.filter(r => isDailyCandleFinalAt(r.session_date, now)).map((r) => ({
    symbol: r.symbol,
    exchange: r.exchange as 'NSE' | 'BSE',
    timeframe: '1d',
    sessionDate: r.session_date,
    open: r.open,
    high: r.high,
    low: r.low,
    close: r.close,
    volume: r.volume,
    source: r.source,
    isFinal: Boolean(r.is_final),
    fetchedAt: r.fetched_at,
  }));
}

function loadDailyCandles(
  db: DatabaseSync,
  instrumentId: string,
  adjustmentMode: AdjustmentMode
): DailyCandle[] {
  const rows = db
    .prepare(
      `SELECT instrument_id, symbol, exchange, session_date, open, high, low, close, volume,
              source, adjustment_mode, is_final, fetched_at
       FROM daily_candles
       WHERE instrument_id = ? AND adjustment_mode = ?
       ORDER BY session_date ASC`
    )
    .all(instrumentId, adjustmentMode) as Array<{
      instrument_id: string;
      symbol: string;
      exchange: string;
      session_date: string;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
      source: string;
      adjustment_mode: string;
      is_final: number;
      fetched_at: string;
    }>;

  return rows.map((r) => ({
    instrumentId: r.instrument_id,
    symbol: r.symbol,
    exchange: r.exchange as 'NSE' | 'BSE',
    timeframe: '1d',
    sessionDate: r.session_date,
    open: r.open,
    high: r.high,
    low: r.low,
    close: r.close,
    volume: r.volume,
    source: r.source,
    adjustmentMode: r.adjustment_mode as AdjustmentMode,
    isFinal: Boolean(r.is_final),
    fetchedAt: r.fetched_at,
  }));
}

function load30mCandles(
  db: DatabaseSync,
  instrumentId: string,
  adjustmentMode: AdjustmentMode
): MarketCandle[] {
  const rows = db
    .prepare(
      `SELECT instrument_id, symbol, exchange, timeframe, candle_start, candle_end, session_date,
              duration_minutes, open, high, low, close, volume, source, source_interval,
              is_session_partial, data_quality, adjustment_mode, is_final, fetched_at
       FROM market_candles
       WHERE instrument_id = ? AND timeframe = '30m' AND adjustment_mode = ?
       ORDER BY candle_start ASC`
    )
    .all(instrumentId, adjustmentMode) as Array<{
      instrument_id: string;
      symbol: string;
      exchange: string;
      timeframe: string;
      candle_start: string;
      candle_end: string;
      session_date: string;
      duration_minutes: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
      source: string;
      source_interval: string | null;
      is_session_partial: number;
      data_quality: string | null;
      adjustment_mode: string;
      is_final: number;
      fetched_at: string;
    }>;

  return rows.map((r) => ({
    instrumentId: r.instrument_id,
    symbol: r.symbol,
    exchange: r.exchange as 'NSE' | 'BSE',
    timeframe: '30m',
    candleStart: r.candle_start,
    candleEnd: r.candle_end,
    durationMinutes: r.duration_minutes,
    sessionDate: r.session_date,
    open: r.open,
    high: r.high,
    low: r.low,
    close: r.close,
    volume: r.volume,
    source: r.source,
    sourceInterval: r.source_interval ?? '30m',
    isSessionPartial: Boolean(r.is_session_partial),
    dataQuality: (r.data_quality as MarketCandle['dataQuality']) ?? 'VALID_SINGLE_SOURCE',
    adjustmentMode: r.adjustment_mode as AdjustmentMode,
    isFinal: Boolean(r.is_final),
    fetchedAt: r.fetched_at,
  }));
}

export function getAdjustmentMode(db: DatabaseSync): AdjustmentMode {
  return (
    ((
      db.prepare(`SELECT value FROM app_settings WHERE key = 'adjustment_mode'`).get() as
        | { value: string }
        | undefined
    )?.value as AdjustmentMode | undefined) ?? 'TRADINGVIEW_ADJUSTED'
  );
}

/**
 * Computes real NIFTY500 > rising SMA50 market context directly from benchmark candles (zero heuristics).
 */
export function computeMarketContextFromBenchmark(
  benchmarkDaily: BenchmarkCandle[],
  benchmarkSymbol: string
): V7MarketContextInput {
  const valid = benchmarkDaily.filter((b) => b.isFinal !== false);
  if (valid.length < 55) {
    return {
      benchmarkAboveRisingSma50: null,
      benchmarkAsOf: valid.length > 0 ? valid[valid.length - 1].sessionDate : null,
      detail: `${benchmarkSymbol} history insufficient (${valid.length}/55 daily bars).`,
    };
  }
  const n = valid.length;
  const sma50Now = valid.slice(n - 50, n).reduce((a, b) => a + b.close, 0) / 50;
  const sma50Prev5 = valid.slice(n - 55, n - 5).reduce((a, b) => a + b.close, 0) / 50;
  const close = valid[n - 1].close;
  const rising = sma50Now > sma50Prev5;
  const aboveRising = close > sma50Now && rising;
  return {
    benchmarkAboveRisingSma50: aboveRising,
    benchmarkAsOf: valid[n - 1].sessionDate,
    detail: `${benchmarkSymbol} close ${close.toFixed(1)} vs SMA50 ${sma50Now.toFixed(1)} (${rising ? 'rising' : 'flat/falling'})`,
  };
}

/**
 * Resolves prioritized universe members plus separate external priority instruments (open positions,
 * active setups, watchlist symbols outside the selected universe) without polluting universe membership.
 */
export function resolveScopedV7Targets(
  db: DatabaseSync,
  options?: { universeId?: string; symbols?: string[]; onlyMissing?: boolean }
): {
  universeId: string;
  membershipSnapshotId: string | null;
  universeIds: string[];
  priorityExternalIds: string[];
  orderedAll: Array<{ instrumentId: string; symbol: string; scopeType: 'UNIVERSE' | 'PRIORITY_EXTERNAL' }>;
} {
  const universeId = (options?.universeId ?? 'NIFTY_500').trim().toUpperCase();

  if (options?.symbols && options.symbols.length > 0) {
    const clean = Array.from(
      new Set(options.symbols.map((s) => s.trim().toUpperCase()).filter(Boolean))
    );
    const now = new Date().toISOString();
    const upsertInst = db.prepare(
      `INSERT OR IGNORE INTO instruments (id, symbol, company_name, exchange, series, is_non_equity, listing_status, updated_at)
       VALUES (?, ?, ?, 'NSE', 'EQ', 0, 'ACTIVE', ?)`
    );
    for (const sym of clean) {
      upsertInst.run(`NSE:${sym}`, sym, sym, now);
    }
    const items = clean.map((sym) => ({
      instrumentId: `NSE:${sym}`,
      symbol: sym,
      scopeType: 'UNIVERSE' as const,
    }));
    return {
      universeId: 'SINGLE_SYMBOL',
      membershipSnapshotId: null,
      universeIds: items.map((i) => i.instrumentId),
      priorityExternalIds: [],
      orderedAll: items,
    };
  }

  const frozen = freezeUniverseMembershipSnapshot(db, universeId);
  const universeSet = new Set(frozen.memberIds.map((id) => id.toUpperCase()));

  const priorityOrder: string[] = [];
  const seenPriority = new Set<string>();
  const addPriority = (rawId: string) => {
    const norm = rawId.includes(':') ? rawId.toUpperCase() : `NSE:${rawId.toUpperCase()}`;
    if (!seenPriority.has(norm)) {
      seenPriority.add(norm);
      priorityOrder.push(norm);
    }
  };

  for (const pos of listOpenPositionsV7(db)) {
    addPriority(pos.instrumentId || `NSE:${pos.symbol}`);
  }
  const activeSetupRows = db
    .prepare(`SELECT symbol FROM v7_setups WHERE status IN ('ACTIVE', 'TRIGGERED') ORDER BY updated_at DESC`)
    .all() as Array<{ symbol: string }>;
  for (const r of activeSetupRows) addPriority(`NSE:${r.symbol}`);
  for (const id of getUniverseInstrumentIds(db, 'CUSTOM_WATCHLIST')) addPriority(id);

  // Order: priority items inside universe first, then external priority items, then remaining universe items
  const ordered: Array<{ instrumentId: string; symbol: string; scopeType: 'UNIVERSE' | 'PRIORITY_EXTERNAL' }> = [];
  const added = new Set<string>();
  const priorityExternalIds: string[] = [];

  for (const id of priorityOrder) {
    if (added.has(id)) continue;
    added.add(id);
    const sym = id.includes(':') ? id.split(':')[1] : id;
    if (universeSet.has(id)) {
      ordered.push({ instrumentId: id, symbol: sym, scopeType: 'UNIVERSE' });
    } else {
      priorityExternalIds.push(id);
      ordered.push({ instrumentId: id, symbol: sym, scopeType: 'PRIORITY_EXTERNAL' });
    }
  }

  for (const id of frozen.memberIds) {
    const norm = id.toUpperCase();
    if (added.has(norm)) continue;
    added.add(norm);
    const sym = norm.includes(':') ? norm.split(':')[1] : norm;
    ordered.push({ instrumentId: norm, symbol: sym, scopeType: 'UNIVERSE' });
  }

  if (!options?.onlyMissing) {
    return {
      universeId,
      membershipSnapshotId: frozen.snapshotId,
      universeIds: frozen.memberIds.map((id) => id.toUpperCase()),
      priorityExternalIds,
      orderedAll: ordered,
    };
  }

  const published = loadPublishedV7Snapshot(db, universeId);
  const publishedAnalyzedSet = new Set<string>();
  const publishedBlockedSet = new Set<string>();
  if (published) {
    for (const r of db
      .prepare(
        `SELECT UPPER(instrument_id) as inst_id, processing_outcome,
                json_extract(payload_json, '$.eligibility.watchOnlyMissingIntraday') AS needs_intraday
         FROM v7_run_evaluations WHERE run_id = ?`
      )
      .all(published.publishedRunId) as Array<{ inst_id: string; processing_outcome: string; needs_intraday: number }>) {
      if (r.processing_outcome === 'ANALYZED' && !r.needs_intraday) publishedAnalyzedSet.add(r.inst_id);
      else publishedBlockedSet.add(r.inst_id);
    }
  }

  const failedRows = db
    .prepare(
      `SELECT DISTINCT instrument_id FROM v7_coverage_diagnostics
       WHERE failure_category NOT IN ('OK', 'NEWLY_LISTED')`
    )
    .all() as Array<{ instrument_id: string }>;
  const missingSet = new Set(failedRows.map((r) => r.instrument_id.toUpperCase()));

  const adjustmentMode = getAdjustmentMode(db);
  const dailyCounts = new Map<string, number>();
  for (const r of db
    .prepare(
      `SELECT instrument_id, COUNT(*) as c FROM daily_candles WHERE adjustment_mode = ? GROUP BY instrument_id`
    )
    .all(adjustmentMode) as Array<{ instrument_id: string; c: number }>) {
    dailyCounts.set(r.instrument_id.toUpperCase(), r.c);
  }
  const m30Counts = new Map<string, number>();
  for (const r of db
    .prepare(
      `SELECT instrument_id, COUNT(*) as c FROM market_candles WHERE timeframe = '30m' AND adjustment_mode = ? GROUP BY instrument_id`
    )
    .all(adjustmentMode) as Array<{ instrument_id: string; c: number }>) {
    m30Counts.set(r.instrument_id.toUpperCase(), r.c);
  }

  const filtered = ordered.filter((item) => {
    const hasEnoughBars =
      (dailyCounts.get(item.instrumentId) ?? 0) >= V7_CONFIG.requiredBars['1d'] &&
      (m30Counts.get(item.instrumentId) ?? 0) >= V7_CONFIG.requiredBars['30m'];
    if (published) {
      if (publishedBlockedSet.has(item.instrumentId)) return true;
      if (publishedAnalyzedSet.has(item.instrumentId) && hasEnoughBars) return false;
    }
    return missingSet.has(item.instrumentId) || !hasEnoughBars;
  });

  return {
    universeId,
    membershipSnapshotId: frozen.snapshotId,
    universeIds: filtered.filter((i) => i.scopeType === 'UNIVERSE').map((i) => i.instrumentId),
    priorityExternalIds: filtered
      .filter((i) => i.scopeType === 'PRIORITY_EXTERNAL')
      .map((i) => i.instrumentId),
    orderedAll: filtered,
  };
}

export function resolvePrioritizedV7Universe(
  db: DatabaseSync,
  options?: { universeId?: string; symbols?: string[]; onlyMissing?: boolean }
): string[] {
  return resolveScopedV7Targets(db, options).orderedAll.map((i) => i.instrumentId);
}

export async function syncBenchmarksForV7(
  db: DatabaseSync,
  now = new Date()
): Promise<Record<string, { bars: number; latestDate: string | null; error: string | null }>> {
  const todayStr = getIstNowAt(now).date;
  const expected = getLatestFinalDailySession(now);
  const from3y = getDateDaysAgo(V7_CONFIG.sync.dailyLookbackCalendarDays, now);
  const out: Record<string, { bars: number; latestDate: string | null; error: string | null }> = {};

  const upsertBenchDaily = db.prepare(`
    INSERT INTO benchmark_candles (
      symbol, exchange, session_date, open, high, low, close, volume, source, is_final, fetched_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(symbol, session_date) DO UPDATE SET
      open = excluded.open, high = excluded.high, low = excluded.low,
      close = excluded.close, volume = excluded.volume,
      source = excluded.source, is_final = excluded.is_final, fetched_at = excluded.fetched_at
  `);

  for (const benchSym of ['NIFTY500', 'NIFTY50'] as const) {
    try {
      const existing = db
        .prepare(`SELECT COUNT(*) as c, MAX(session_date) as latest FROM benchmark_candles WHERE symbol = ? AND is_final = 1 AND session_date <= ?`)
        .get(benchSym, todayStr) as { c: number; latest: string | null };
      const needsFull = !existing || existing.c < V7_CONFIG.requiredBars['1d'];
      if (!needsFull && existing.latest && existing.latest >= expected) {
        out[benchSym] = { bars: existing.c, latestDate: existing.latest, error: null };
        continue;
      }
      const fromDate = needsFull ? from3y : getDateDaysAgo(V7_CONFIG.sync.incrementalDailyDays, now);

      const candles = await providerManager.fetchV7BenchmarkDaily(db, {
        benchmarkSymbol: benchSym,
        now,
        from: fromDate,
        to: todayStr,
      });
      if (candles.length > 0) {
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const c of candles) {
            upsertBenchDaily.run(
              benchSym,
              'NSE',
              c.sessionDate,
              c.open,
              c.high,
              c.low,
              c.close,
              c.volume,
              c.source,
              c.isFinal ? 1 : 0,
              c.fetchedAt
            );
          }
          db.exec('COMMIT');
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
      }
      out[benchSym] = {
        bars: candles.length,
        latestDate: candles.length > 0 ? candles[candles.length - 1].sessionDate : existing?.latest ?? null,
        error: null,
      };
    } catch (err) {
      out[benchSym] = {
        bars: 0,
        latestDate: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return out;
}

export function evaluateSingleSymbolFromDbV7(
  db: DatabaseSync,
  symbol: string,
  options?: {
    now?: Date;
    isCachedSnapshot?: boolean;
    isHistoricalHydration?: boolean;
    persist?: boolean;
    scanId?: string;
  }
): V7SymbolEvaluation {
  const sym = symbol.trim().toUpperCase();
  const instrumentId = `NSE:${sym}`;
  const adjustmentMode = getAdjustmentMode(db);
  const now = options?.now ?? new Date();
  const isCached = options?.isCachedSnapshot ?? false;
  const paramRow = getLatestV7Parameters(db);

  const inst = db
    .prepare(
      `SELECT company_name, exchange, sector, listing_date FROM instruments WHERE id = ? OR symbol = ? LIMIT 1`
    )
    .get(instrumentId, sym) as
    | { company_name: string; exchange: string; sector: string | null; listing_date: string | null }
    | undefined;

  let benchDaily = loadBenchmarkDaily(db, V7_CONFIG.operationalBenchmark, now);
  let benchmarkSymbol: string = V7_CONFIG.operationalBenchmark;
  if (benchDaily.length < V7_CONFIG.requiredBars['1d']) {
    const fallback = loadBenchmarkDaily(db, V7_CONFIG.fallbackBenchmark, now);
    if (fallback.length >= V7_CONFIG.requiredBars['1d']) {
      benchDaily = fallback;
      benchmarkSymbol = V7_CONFIG.fallbackBenchmark;
    }
  }

  const candles1d = loadDailyCandles(db, instrumentId, adjustmentMode);
  const candles30m = load30mCandles(db, instrumentId, adjustmentMode);
  const existingPlan = loadActiveV7Setup(db, sym);
  const priorPlans = loadRecentV7SetupsForSymbol(db, sym, 15);
  const existingEvents = loadV7EventsForSymbol(db, sym, 40);
  const openPos = listOpenPositionsV7(db).find((p) => p.symbol === sym) ?? null;
  const marketContext = computeMarketContextFromBenchmark(benchDaily, benchmarkSymbol);

  const evaluation = evaluateV7Symbol({
    symbol: sym,
    instrumentId,
    companyName: inst?.company_name ?? sym,
    exchange: (inst?.exchange as 'NSE' | 'BSE') ?? 'NSE',
    sector: inst?.sector ?? null,
    listingDate: inst?.listing_date ?? null,
    candles1d,
    candles30m,
    benchmarkDaily: benchDaily,
    benchmarkSymbol,
    existingPlan,
    existingPlansHistory: priorPlans,
    existingEvents,
    existingPosition: openPos,
    marketContext,
    now,
    isCachedSnapshot: isCached,
    isHistoricalHydration: options?.isHistoricalHydration ?? false,
    includeShortenedClosingCandle: includeShortClosingCandle(db),
    params: paramRow.params,
    configVersion: paramRow.version,
  });

  if (options?.persist) {
    logPriceDiscrepancyIfNeeded(db, {
      instrumentId,
      symbol: sym,
      exchange: evaluation.exchange,
      adjustmentMode,
      snapshot: evaluation.price,
    });
    persistV7Evaluation(db, evaluation, {
      scanId: options.scanId ?? `v7_eval_${Date.now()}`,
      emitAlerts: !isCached && !options?.isHistoricalHydration,
    });
  }

  return evaluation;
}

export interface V7SyncAndScanResult {
  jobId: string;
  runId: string;
  reusedActiveJob: boolean;
  membershipSnapshotId: string | null;
  progress: V7SyncProgress;
  evaluatedCount: number;
  alertsEmitted: number;
  watchEligibleCount: number;
  triggerEligibleCount: number;
  isCompleteSnapshot: boolean;
}

export function runV7LocalScan(
  db: DatabaseSync,
  options?: {
    universeId?: string;
    symbols?: string[];
    now?: Date;
    isCachedSnapshot?: boolean;
    isHistoricalHydration?: boolean;
    scanId?: string;
  }
): {
  scanId: string;
  membershipSnapshotId: string | null;
  evaluations: V7SymbolEvaluation[];
  watchEligibleCount: number;
  triggerEligibleCount: number;
  alertsEmitted: number;
} {
  const scanId = options?.scanId ?? `v7_local_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
  const isCached = options?.isCachedSnapshot ?? true;
  const now = options?.now ?? new Date();
  const scoped = resolveScopedV7Targets(db, {
    universeId: options?.universeId,
    symbols: options?.symbols,
  });

  const adjustmentMode = getAdjustmentMode(db);
  const paramRow = getLatestV7Parameters(db);
  let benchDaily = loadBenchmarkDaily(db, V7_CONFIG.operationalBenchmark, now);
  let benchmarkSymbol: string = V7_CONFIG.operationalBenchmark;
  if (benchDaily.length < V7_CONFIG.requiredBars['1d']) {
    const fb = loadBenchmarkDaily(db, V7_CONFIG.fallbackBenchmark, now);
    if (fb.length >= V7_CONFIG.requiredBars['1d']) {
      benchDaily = fb;
      benchmarkSymbol = V7_CONFIG.fallbackBenchmark;
    }
  }
  const marketContext = computeMarketContextFromBenchmark(benchDaily, benchmarkSymbol);
  const openPosBySym = new Map(listOpenPositionsV7(db).map((p) => [p.symbol, p]));
  const instMap = new Map<
    string,
    { company_name: string; exchange: string; sector: string | null; listing_date: string | null }
  >();
  for (const r of db
    .prepare(`SELECT id, company_name, exchange, sector, listing_date FROM instruments`)
    .all() as Array<{
    id: string;
    company_name: string;
    exchange: string;
    sector: string | null;
    listing_date: string | null;
  }>) {
    instMap.set(r.id.toUpperCase(), r);
  }

  const evaluations: V7SymbolEvaluation[] = [];
  let watchEligibleCount = 0;
  let triggerEligibleCount = 0;
  let alertsEmitted = 0;

  for (const item of scoped.orderedAll) {
    const id = item.instrumentId;
    const sym = item.symbol;
    const inst = instMap.get(id);
    const candles1d = loadDailyCandles(db, id, adjustmentMode);
    const candles30m = load30mCandles(db, id, adjustmentMode);
    const existingPlan = loadActiveV7Setup(db, sym);
    const priorPlans = loadRecentV7SetupsForSymbol(db, sym, 15);
    const existingEvents = loadV7EventsForSymbol(db, sym, 40);
    const openPos = openPosBySym.get(sym) ?? null;

    const ev = evaluateV7Symbol({
      symbol: sym,
      instrumentId: id,
      companyName: inst?.company_name ?? sym,
      exchange: (inst?.exchange as 'NSE' | 'BSE') ?? 'NSE',
      sector: inst?.sector ?? null,
      listingDate: inst?.listing_date ?? null,
      candles1d,
      candles30m,
      benchmarkDaily: benchDaily,
      benchmarkSymbol,
      existingPlan,
      existingPlansHistory: priorPlans,
      existingEvents,
      existingPosition: openPos,
      marketContext,
      now,
      isCachedSnapshot: isCached,
      isHistoricalHydration: options?.isHistoricalHydration ?? false,
      includeShortenedClosingCandle: includeShortClosingCandle(db),
      params: paramRow.params,
      configVersion: paramRow.version,
    });

    const persisted = persistV7Evaluation(db, ev, {
      scanId,
      universeId: scoped.universeId,
      membershipSnapshotId: scoped.membershipSnapshotId,
      emitAlerts: !isCached && !options?.isHistoricalHydration,
    });
    alertsEmitted += persisted.alertsInserted;
    if (ev.eligibility.watchEligible) watchEligibleCount++;
    if (ev.eligibility.triggerEligible) triggerEligibleCount++;
    evaluations.push(ev);
  }

  return {
    scanId,
    membershipSnapshotId: scoped.membershipSnapshotId,
    evaluations: sortV7Evaluations(evaluations),
    watchEligibleCount,
    triggerEligibleCount,
    alertsEmitted,
  };
}

/**
 * Atomically claims the next bounded batch of due work items from `v7_scan_work_items` in SQLite.
 * Ensures out-of-order completion and crash recovery (expired leases re-claimed cleanly).
 */
export function claimNextSqliteWorkBatch(
  db: DatabaseSync,
  options: {
    runId: string;
    workerId: string;
    batchSize?: number;
    leaseMs?: number;
    nowIso?: string;
  }
): Array<{
  run_id: string;
  instrument_id: string;
  symbol: string;
  scope_type: 'UNIVERSE' | 'PRIORITY_EXTERNAL';
  attempt_count: number;
}> {
  const batchSize = Math.max(1, Math.min(100, options.batchSize ?? V7_CONFIG.sync.batchSize));
  const nowMs = options.nowIso ? Date.parse(options.nowIso) : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const leaseExpiresIso = new Date(nowMs + (options.leaseMs ?? DEFAULT_LEASE_MS)).toISOString();

  db.exec('BEGIN IMMEDIATE');
  try {
    const candidates = db
      .prepare(
        `SELECT run_id, instrument_id, symbol, scope_type, attempt_count
         FROM v7_scan_work_items
         WHERE run_id = ?
           AND (
             state IN ('PENDING', 'AWAITING_DATA')
             OR (state = 'RETRY_SCHEDULED' AND (next_retry_at IS NULL OR next_retry_at <= ?))
             OR (state = 'IN_PROGRESS' AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
                 AND (worker_id IS NULL OR worker_id <> ?))
           )
         -- Rows were inserted in position, setup, watchlist and universe order.
         ORDER BY attempt_count, rowid
         LIMIT ?`
      )
      .all(options.runId, nowIso, nowIso, options.workerId, batchSize) as Array<{
      run_id: string;
      instrument_id: string;
      symbol: string;
      scope_type: 'UNIVERSE' | 'PRIORITY_EXTERNAL';
      attempt_count: number;
    }>;

    if (candidates.length === 0) {
      db.exec('COMMIT');
      return [];
    }

    const updateStmt = db.prepare(
      `UPDATE v7_scan_work_items
       SET state = 'IN_PROGRESS',
           worker_id = ?,
           lease_expires_at = ?,
           attempt_count = attempt_count + 1,
           last_attempt_at = ?,
           updated_at = ?
       WHERE run_id = ? AND instrument_id = ?`
    );

    for (const c of candidates) {
      updateStmt.run(options.workerId, leaseExpiresIso, nowIso, nowIso, c.run_id, c.instrument_id);
      c.attempt_count += 1;
    }

    db.exec('COMMIT');
    return candidates;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Owner-fenced work item commit: updates the item ONLY if this worker still holds the
 * active `IN_PROGRESS` lease (`worker_id = ? AND state = 'IN_PROGRESS'`).
 * Returns `false` when a replaced/stale worker attempts a late commit.
 */
export function commitFencedV7WorkItem(
  db: DatabaseSync,
  args: {
    runId: string;
    instrumentId: string;
    workerId: string;
    nextState: V7ProcessingOutcome;
    processedTimeframesJson: string;
    lastSuccessAt: string | null;
    nextRetryAt: string | null;
    provider: string | null;
    failureCategory: string | null;
    failureDetail: string | null;
    evaluatedStatus: string;
    watchEligible: boolean;
    triggerEligible: boolean;
    updatedAt: string;
  }
): boolean {
  const info = db
    .prepare(
      `UPDATE v7_scan_work_items
       SET state = ?,
           processed_timeframes_json = ?,
           lease_expires_at = NULL,
           last_success_at = COALESCE(?, last_success_at),
           next_retry_at = ?,
           provider = COALESCE(?, provider),
           failure_category = ?,
           failure_detail = ?,
           evaluated_status = ?,
           watch_eligible = ?,
           trigger_eligible = ?,
           updated_at = ?
       WHERE run_id = ? AND instrument_id = ? AND worker_id = ? AND state = 'IN_PROGRESS'`
    )
    .run(
      args.nextState,
      args.processedTimeframesJson,
      args.lastSuccessAt,
      args.nextRetryAt,
      args.provider,
      args.failureCategory,
      args.failureDetail,
      args.evaluatedStatus,
      args.watchEligible ? 1 : 0,
      args.triggerEligible ? 1 : 0,
      args.updatedAt,
      args.runId,
      args.instrumentId,
      args.workerId
    );
  return Number(info.changes ?? 0) === 1;
}

export interface DurableRunCounts {
  totalUniverse: number;
  totalAll: number;
  pending: number;
  running: number;
  retryScheduled: number;
  analyzed: number;
  blocked: number;
  terminalError: number;
  watchEligible: number;
  triggerEligible: number;
  remainingPendingIds: string[];
}

export function computeDurableRunCounts(db: DatabaseSync, runId: string): DurableRunCounts {
  const rows = db
    .prepare(
      `SELECT instrument_id, scope_type, state, watch_eligible, trigger_eligible
       FROM v7_scan_work_items
       WHERE run_id = ?`
    )
    .all(runId) as Array<{
    instrument_id: string;
    scope_type: string;
    state: string;
    watch_eligible: number;
    trigger_eligible: number;
  }>;

  let totalUniverse = 0;
  let pending = 0;
  let running = 0;
  let retryScheduled = 0;
  let analyzed = 0;
  let blocked = 0;
  let terminalError = 0;
  let watchEligible = 0;
  let triggerEligible = 0;
  const remainingPendingIds: string[] = [];

  for (const r of rows) {
    const isUniverse = r.scope_type === 'UNIVERSE';
    if (isUniverse) totalUniverse++;

    if (r.state === 'PENDING' || r.state === 'AWAITING_DATA') {
      if (isUniverse) pending++;
      remainingPendingIds.push(r.instrument_id);
    } else if (r.state === 'IN_PROGRESS') {
      if (isUniverse) running++;
      remainingPendingIds.push(r.instrument_id);
    } else if (r.state === 'RETRY_SCHEDULED') {
      if (isUniverse) retryScheduled++;
      remainingPendingIds.push(r.instrument_id);
    } else if (r.state === 'ANALYZED') {
      if (isUniverse) analyzed++;
    } else if (r.state === 'BLOCKED') {
      if (isUniverse) blocked++;
    } else {
      if (isUniverse) terminalError++;
    }

    if (isUniverse && r.watch_eligible) watchEligible++;
    if (isUniverse && r.trigger_eligible) triggerEligible++;
  }

  return {
    totalUniverse,
    totalAll: rows.length,
    pending,
    running,
    retryScheduled,
    analyzed,
    blocked,
    terminalError,
    watchEligible,
    triggerEligible,
    remainingPendingIds,
  };
}

function findReusableActiveRun(
  db: DatabaseSync,
  universeId: string,
  mode: string
): { runId: string; membershipSnapshotId: string | null; startedAt: string; totalSymbols: number } | null {
  const leaseCutoffIso = new Date(Date.now() - DEFAULT_LEASE_MS * 2).toISOString();
  const row = db
    .prepare(
      `SELECT run_id, membership_snapshot_id, started_at, total_symbols
       FROM v7_scan_runs
       WHERE universe_id = ? AND mode = ? AND status IN ('PENDING', 'RUNNING')
         AND updated_at >= ?
       ORDER BY started_at DESC LIMIT 1`
    )
    .get(universeId, mode, leaseCutoffIso) as
    | {
        run_id: string;
        membership_snapshot_id: string | null;
        started_at: string;
        total_symbols: number;
      }
    | undefined;
  if (!row) return null;
  return {
    runId: row.run_id,
    membershipSnapshotId: row.membership_snapshot_id,
    startedAt: row.started_at,
    totalSymbols: row.total_symbols,
  };
}

function syncRunTableRow(
  db: DatabaseSync,
  runId: string,
  progress: V7SyncProgress,
  counts: DurableRunCounts,
  isCompleteSnapshot: boolean,
  errorSummary: string | null
): void {
  db.prepare(
    `UPDATE v7_scan_runs
     SET status = ?,
         total_symbols = ?,
         pending_count = ?,
         running_count = ?,
         retry_due_count = ?,
         analyzed_count = ?,
         blocked_count = ?,
         terminal_error_count = ?,
         daily_synced = ?,
         daily_skipped_fresh = ?,
         daily_failed = ?,
         intraday_30m_synced = ?,
         intraday_30m_failed = ?,
         watch_eligible_count = ?,
         trigger_eligible_count = ?,
         is_complete_snapshot = ?,
         updated_at = ?,
         completed_at = ?,
         message = ?,
         error_summary = ?
     WHERE run_id = ?`
  ).run(
    progress.status,
    counts.totalUniverse || progress.totalSymbols,
    counts.pending,
    counts.running,
    counts.retryScheduled,
    counts.analyzed,
    counts.blocked,
    counts.terminalError,
    progress.dailySynced,
    progress.dailySkippedFresh,
    progress.dailyFailed,
    progress.intraday30mSynced,
    progress.intraday30mFailed,
    counts.watchEligible,
    counts.triggerEligible,
    isCompleteSnapshot ? 1 : 0,
    progress.updatedAt,
    progress.completedAt,
    progress.message,
    errorSummary,
    runId
  );
  saveV7SyncJobProgress(db, progress, counts.remainingPendingIds);
}

function requireResumableRun(
  db: DatabaseSync, runId: string, mode: string, universeId: string,
  version: number, adjustmentMode: string, targetCandle: string
) {
  const existing = db
    .prepare(
      `SELECT run_id, mode, status, universe_id, config_version, adjustment_mode, membership_snapshot_id, target_candle, started_at, total_symbols
       FROM v7_scan_runs WHERE run_id = ?`
    )
    .get(runId) as
    | {
        run_id: string;
        universe_id: string;
        mode: string;
        status: string;
        config_version: number;
        adjustment_mode: string;
        membership_snapshot_id: string | null;
        target_candle: string | null;
        started_at: string | null;
        total_symbols: number;
      }
    | undefined;
  if (!existing) {
    throw Object.assign(new Error('Scan run not found.'), { status: 404 });
  }
  if (!['PARTIAL', 'CANCELLED', 'FAILED'].includes(existing.status) ||
      existing.mode !== mode || existing.universe_id !== universeId ||
      existing.config_version !== version || existing.adjustment_mode !== adjustmentMode ||
      existing.target_candle !== targetCandle) {
    throw Object.assign(new Error('Run cannot resume with changed slot, scope, settings or status. Start a fresh scan.'), { status: 409 });
  }
  return existing;
}

function includeShortClosingCandle(db: DatabaseSync): boolean {
  return db.prepare("SELECT value FROM app_settings WHERE key = 'include_shortened_closing_candle'")
    .get()?.value !== 'false';
}

/**
 * Durable full-universe Sync & Scan / Retry Missing / Scheduled 30M / Resumable Run executor.
 *
 * NOTE: `maxSymbols` is intentionally IGNORED for full-universe modes (`SYNC_AND_SCAN`,
 * `RETRY_MISSING`, `SCHEDULED_30M`) so no caller or stale frontend bundle can silently truncate
 * a 500-symbol scan to 50 symbols.
 */
export async function runV7SyncAndScan(
  db: DatabaseSync,
  options?: {
    mode?: 'SYNC_AND_SCAN' | 'RETRY_MISSING' | 'SCHEDULED_30M' | 'EOD_UPDATE' | 'SINGLE_SYMBOL';
    universeId?: string;
    symbols?: string[];
    /** @deprecated Ignored for full-universe modes to prevent silent universe truncation. */
    maxSymbols?: number;
    concurrency?: number;
    batchSize?: number;
    onlyMissing?: boolean;
    skipBenchmarks?: boolean;
    forceRefreshDaily?: boolean;
    isHistoricalHydration?: boolean;
    resumeRunId?: string;
    /** Optional explicit target candle / slot identifier for snapshot publication & slot coordination. */
    targetCandle?: string;
    /** Optional injected as-of clock for deterministic testing and scheduled-slot evaluation. */
    now?: Date;
    /** Optional test hook to stop after processing N work items (simulates crash/restart recovery). */
    stopAfterItems?: number;
    /** Optional max retries per work item inside this invocation before marking RETRY_SCHEDULED. */
    maxItemAttempts?: number;
  }
): Promise<V7SyncAndScanResult> {
  const mode =
    options?.symbols && options.symbols.length > 0
      ? 'SINGLE_SYMBOL'
      : (options?.mode ?? 'SYNC_AND_SCAN');
  const universeId = mode === 'SINGLE_SYMBOL'
    ? 'SINGLE_SYMBOL'
    : (options?.universeId ?? 'NIFTY_500').trim().toUpperCase();
  const dedupeKey = JSON.stringify([mode, universeId, options?.resumeRunId, options?.symbols,
    options?.targetCandle, Boolean(options?.isHistoricalHydration), Boolean(options?.forceRefreshDaily)]);

  // In-process active run reuse
  if (activeSyncPromise && activeSyncKey === dedupeKey) {
    const res = await activeSyncPromise;
    return { ...res, reusedActiveJob: true };
  }

  if (activeSyncPromise) throw new Error('Another V7 scan is already running.');

  // Cross-request / DB-backed active run coordination (skip when explicitly resuming a run)
  if (!options?.resumeRunId && !activeSyncPromise) {
    const existingActive = findReusableActiveRun(db, universeId, mode);
    if (existingActive) {
      const counts = computeDurableRunCounts(db, existingActive.runId);
      const progress: V7SyncProgress = {
        jobId: existingActive.runId,
        runId: existingActive.runId,
        mode,
        universeId,
        membershipSnapshotId: existingActive.membershipSnapshotId,
        status: 'RUNNING',
        totalSymbols: existingActive.totalSymbols,
        processedSymbols: counts.analyzed + counts.blocked + counts.terminalError,
        pendingCount: counts.pending,
        runningCount: counts.running,
        retryDueCount: counts.retryScheduled,
        analyzedCount: counts.analyzed,
        blockedCount: counts.blocked,
        terminalErrorCount: counts.terminalError,
        dailySynced: 0,
        dailySkippedFresh: 0,
        dailyFailed: 0,
        intraday30mSynced: 0,
        intraday30mFailed: 0,
        watchEligibleCount: counts.watchEligible,
        triggerEligibleCount: counts.triggerEligible,
        reusedActiveJob: true,
        isCompleteSnapshot: false,
        startedAt: existingActive.startedAt,
        updatedAt: new Date().toISOString(),
        completedAt: null,
        message: `Reusing active ${mode} run ${existingActive.runId} (${counts.pending + counts.running} remaining).`,
      };
      return {
        jobId: existingActive.runId,
        runId: existingActive.runId,
        reusedActiveJob: true,
        membershipSnapshotId: existingActive.membershipSnapshotId,
        progress,
        evaluatedCount: progress.processedSymbols,
        alertsEmitted: 0,
        watchEligibleCount: counts.watchEligible,
        triggerEligibleCount: counts.triggerEligible,
        isCompleteSnapshot: false,
      };
    }
  }

  const run = async (): Promise<V7SyncAndScanResult> => {
    const evalNow = options?.now ?? new Date();
    const hydration = mode === 'RETRY_MISSING' || Boolean(options?.isHistoricalHydration);
    let startedAt = evalNow.toISOString();
    const adjustmentMode = getAdjustmentMode(db);
    const expectedDailyDate = getLatestExpectedCompletedSession(evalNow);
    const dailyTarget = getLatestFinalDailySession(evalNow);
    const todayStr = getIstNowAt(evalNow).date;
    const from3y = getDateDaysAgo(V7_CONFIG.sync.dailyLookbackCalendarDays, evalNow);
    const paramRow = getLatestV7Parameters(db);
    const concurrency = Math.max(
      1,
      Math.min(options?.concurrency ?? V7_CONFIG.sync.defaultConcurrency, V7_CONFIG.sync.maxConcurrency)
    );
    const batchSize = Math.max(1, Math.min(100, options?.batchSize ?? V7_CONFIG.sync.batchSize));
    const maxItemAttempts = Math.max(1, options?.maxItemAttempts ?? 2);
    const workerPrefix = `w_${process.pid}_${crypto.randomBytes(2).toString('hex')}`;
    const includeShort = includeShortClosingCandle(db);
    // Manual, retry and scheduled runs must share a canonical intraday identity.
    const expectedSlot = getLatestCompleted30mCandle(evalNow, includeShort);
    const targetCandle = options?.targetCandle ?? expectedSlot.candleStart;

    let runId: string;
    let membershipSnapshotId: string | null = null;
    let totalUniverseSymbols = 0;

    if (options?.resumeRunId) {
      const existing = requireResumableRun(db, options.resumeRunId, mode, universeId,
        paramRow.version, adjustmentMode, targetCandle);
      runId = existing.run_id;
      membershipSnapshotId = existing.membership_snapshot_id;
      totalUniverseSymbols = existing.total_symbols;
      if (existing.started_at) startedAt = existing.started_at;
      const resumeNowIso = evalNow.toISOString();
      // Make due retry items immediately claimable on explicit resume / retry-missing
      db.prepare(
        `UPDATE v7_scan_work_items
         SET next_retry_at = ?
         WHERE run_id = ? AND state = 'RETRY_SCHEDULED'`
      ).run(resumeNowIso, runId);
      db.prepare(
        `UPDATE v7_scan_runs SET status = 'RUNNING', updated_at = ?, completed_at = NULL WHERE run_id = ?`
      ).run(resumeNowIso, runId);
    } else {
      const scoped = resolveScopedV7Targets(db, {
        universeId,
        symbols: options?.symbols,
        onlyMissing: options?.onlyMissing ?? mode === 'RETRY_MISSING',
      });
      membershipSnapshotId = scoped.membershipSnapshotId;
      runId = `v7_${mode.toLowerCase()}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      totalUniverseSymbols = scoped.universeIds.length;

      // Insert parent run + ALL pending work rows atomically BEFORE any worker starts!
      const requestedTfJson = JSON.stringify(['1d', '1w', '2h', '30m']);
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(
          `INSERT INTO v7_scan_runs (
            run_id, mode, universe_id, membership_snapshot_id, target_candle, adjustment_mode,
            config_version, status, requested_timeframes_json, total_symbols, pending_count,
            running_count, retry_due_count, analyzed_count, blocked_count, terminal_error_count,
            is_complete_snapshot, started_at, updated_at, message
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, 0, 0, 0, 0, 0, 0, ?, ?, ?)`
        ).run(
          runId,
          mode,
          scoped.universeId,
          membershipSnapshotId,
          targetCandle,
          adjustmentMode,
          paramRow.version,
          requestedTfJson,
          totalUniverseSymbols,
          totalUniverseSymbols,
          startedAt,
          startedAt,
          `Queued ${totalUniverseSymbols} universe symbols (+${scoped.priorityExternalIds.length} external priority).`
        );

        const insWork = db.prepare(
          `INSERT OR IGNORE INTO v7_scan_work_items (
            run_id, instrument_id, symbol, scope_type, state,
            requested_timeframes_json, processed_timeframes_json, attempt_count, updated_at
          ) VALUES (?, ?, ?, ?, 'PENDING', ?, '[]', 0, ?)`
        );
        for (const item of scoped.orderedAll) {
          insWork.run(runId, item.instrumentId, item.symbol, item.scopeType, requestedTfJson, startedAt);
        }

        db.prepare(`UPDATE v7_scan_runs SET status = 'RUNNING', updated_at = ? WHERE run_id = ?`).run(
          startedAt,
          runId
        );
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
    }

    const initCounts = computeDurableRunCounts(db, runId);
    const progress: V7SyncProgress = {
      jobId: runId,
      runId,
      mode,
      universeId,
      membershipSnapshotId,
      status: 'RUNNING',
      totalSymbols: initCounts.totalUniverse || totalUniverseSymbols,
      processedSymbols: initCounts.analyzed + initCounts.blocked + initCounts.terminalError,
      pendingCount: initCounts.pending,
      runningCount: initCounts.running,
      retryDueCount: initCounts.retryScheduled,
      analyzedCount: initCounts.analyzed,
      blockedCount: initCounts.blocked,
      terminalErrorCount: initCounts.terminalError,
      dailySynced: 0,
      dailySkippedFresh: 0,
      dailyFailed: 0,
      intraday30mSynced: 0,
      intraday30mFailed: 0,
      watchEligibleCount: initCounts.watchEligible,
      triggerEligibleCount: initCounts.triggerEligible,
      reusedActiveJob: false,
      isCompleteSnapshot: false,
      startedAt,
      updatedAt: startedAt,
      completedAt: null,
      message: `Syncing benchmarks and ${initCounts.totalUniverse} universe symbols (${universeId})...`,
    };
    currentLiveProgress = progress;
    syncRunTableRow(db, runId, progress, initCounts, false, null);

    try {
      if (!options?.skipBenchmarks && initCounts.totalAll > 0) {
        await syncBenchmarksForV7(db, evalNow);
      }

      let benchDaily = loadBenchmarkDaily(db, V7_CONFIG.operationalBenchmark, evalNow);
      let benchmarkSymbol: string = V7_CONFIG.operationalBenchmark;
      if (benchDaily.length < V7_CONFIG.requiredBars['1d']) {
        const fb = loadBenchmarkDaily(db, V7_CONFIG.fallbackBenchmark, evalNow);
        if (fb.length >= V7_CONFIG.requiredBars['1d']) {
          benchDaily = fb;
          benchmarkSymbol = V7_CONFIG.fallbackBenchmark;
        }
      }
      const marketContext = computeMarketContextFromBenchmark(benchDaily, benchmarkSymbol);

      const openPosBySym = new Map(listOpenPositionsV7(db).map((p) => [p.symbol, p]));
      const instMap = new Map<
        string,
        { company_name: string; exchange: string; sector: string | null; listing_date: string | null }
      >();
      for (const r of db
        .prepare(`SELECT id, company_name, exchange, sector, listing_date FROM instruments`)
        .all() as Array<{
        id: string;
        company_name: string;
        exchange: string;
        sector: string | null;
        listing_date: string | null;
      }>) {
        instMap.set(r.id.toUpperCase(), r);
      }

      const upsertDaily = db.prepare(`
        INSERT INTO daily_candles (
          instrument_id, symbol, exchange, session_date, open, high, low, close, volume,
          source, adjustment_mode, is_final, fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(instrument_id, session_date, adjustment_mode) DO UPDATE SET
          open = excluded.open, high = excluded.high, low = excluded.low,
          close = excluded.close, volume = excluded.volume,
          source = excluded.source, is_final = excluded.is_final, fetched_at = excluded.fetched_at
      `);

      const upsert30m = db.prepare(`
        INSERT INTO market_candles (
          instrument_id, symbol, exchange, timeframe, candle_start, candle_end, session_date,
          duration_minutes, open, high, low, close, volume, source, source_interval,
          is_session_partial, data_quality, adjustment_mode, is_final, fetched_at
        ) VALUES (?, ?, ?, '30m', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(instrument_id, timeframe, candle_start, adjustment_mode) DO UPDATE SET
          open = excluded.open, high = excluded.high, low = excluded.low,
          close = excluded.close, volume = excluded.volume,
          source_interval = excluded.source_interval, data_quality = excluded.data_quality,
          source = excluded.source, is_final = excluded.is_final, fetched_at = excluded.fetched_at
      `);

      const upsertWatermark = db.prepare(`
        INSERT INTO sync_watermarks (
          instrument_id, timeframe, last_synced_at, last_candle_start, last_validated_candle,
          provider_id, status, last_error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(instrument_id, timeframe) DO UPDATE SET
          last_synced_at = excluded.last_synced_at,
          last_candle_start = COALESCE(excluded.last_candle_start, sync_watermarks.last_candle_start),
          last_validated_candle = COALESCE(excluded.last_validated_candle, sync_watermarks.last_validated_candle),
          provider_id = COALESCE(excluded.provider_id, sync_watermarks.provider_id),
          status = excluded.status,
          last_error = excluded.last_error
      `);

      const isFullUniverseMode =
        mode === 'SYNC_AND_SCAN' || mode === 'SCHEDULED_30M' || mode === 'EOD_UPDATE';
      // One shared report per scan, only for a single finalized RAW session.
      // History, adjustments, forced refreshes and gaps still use the normal providers.
      const reportEligible = isFullUniverseMode && adjustmentMode === 'RAW' &&
        !options?.forceRefreshDaily && dailyTarget === expectedDailyDate;
      const previousSession = reportEligible
        ? getLatestExpectedCompletedSession(new Date(dailyTarget + 'T00:00:00+05:30')) : null;
      let report: ReturnType<typeof fetchNseBhavcopy> | undefined;
      const previousPrice = db.prepare(
        `SELECT close FROM daily_candles WHERE instrument_id = ? AND adjustment_mode = 'RAW'
         AND session_date = ? AND is_final = 1`
      );
      const checkDailyCov = db.prepare(
        `SELECT COUNT(*) as c, MAX(session_date) as latest FROM daily_candles WHERE instrument_id = ? AND adjustment_mode = ? AND is_final = 1 AND session_date <= ?`
      );
      const successfulDailySync = db.prepare(
        `SELECT 1 FROM sync_watermarks WHERE instrument_id = ? AND timeframe = '1d'
         AND status = 'SYNCED' AND last_validated_candle = ?`
      );
      const check30mCov = db.prepare(
        `SELECT COUNT(*) as c, MAX(candle_start) as latest FROM market_candles WHERE instrument_id = ? AND timeframe = '30m' AND adjustment_mode = ? AND is_final = 1 AND candle_start <= ?`
      );
      let alertsEmitted = 0;
      const dailyFailures = new Set<string>();
      const intradayFailures = new Set<string>();
      const stopLimit = options?.stopAfterItems ?? Infinity;

      const processOneWorkItem = async (work: {
        run_id: string;
        instrument_id: string;
        symbol: string;
        scope_type: 'UNIVERSE' | 'PRIORITY_EXTERNAL';
        attempt_count: number;
      }) => {
        const instrumentId = work.instrument_id;
        const sym = work.symbol;
        const attemptIso = new Date().toISOString();
        let dailySuccessAt: string | null = null;
        let dailyError: string | null = null;
        let m30SuccessAt: string | null = null;
        let m30Error: string | null = null;
        let retryableFailure = false;
        let retryDelay = 0;
        let providerUsed: string | null = null;
        let failureCategory: string | null = null;

        // 1. Daily sync (watermark-incremental vs full backfill)
        const cov1d = checkDailyCov.get(instrumentId, adjustmentMode, todayStr) as {
          c: number;
          latest: string | null;
        };
        const needsFull1d = !cov1d || cov1d.c < V7_CONFIG.requiredBars['1d'];
        const dailyFresh =
          !options?.forceRefreshDaily &&
          cov1d &&
          cov1d.latest !== null && cov1d.latest >= dailyTarget &&
          // Avoid downloading three years for every slot of a short-history stock.
          // A new daily bar, forced refresh or explicit retry still requests history.
          (!needsFull1d || (mode !== 'RETRY_MISSING' && mode !== 'SINGLE_SYMBOL' &&
            Boolean(successfulDailySync.get(instrumentId, cov1d.latest))));

        if (dailyFresh) {
          progress.dailySkippedFresh++;
          dailySuccessAt = attemptIso;
        } else {
          try {
            const fromDate = needsFull1d
              ? from3y
              : getDateDaysAgo(V7_CONFIG.sync.incrementalDailyDays, evalNow);
            let reportBar: DailyCandle | undefined;
            let previousClose: number | undefined;
            if (previousSession && !needsFull1d && cov1d.latest === previousSession) {
              report ??= fetchNseBhavcopy(dailyTarget).catch(() => new Map());
              const row = (await report).get(sym);
              const cached = previousPrice.get(instrumentId, previousSession) as { close: number } | undefined;
              if (row && cached && Math.abs(cached.close - row.previousClose) <= 0.010001) {
                reportBar = row.bar;
                previousClose = cached.close;
              }
            }
            const fetched1d = reportBar ? [reportBar] : await providerManager.fetchV7DailyCandles(db, {
              symbol: sym,
              exchange: 'NSE',
              from: fromDate,
              to: todayStr,
              now: evalNow,
              adjustmentMode,
            });
            if (fetched1d.length > 0) {
              const last = fetched1d[fetched1d.length - 1];
              providerUsed = last.source ?? 'YAHOO';
              if (last.sessionDate < expectedDailyDate) {
                dailyError = `Latest daily candle is ${last.sessionDate}, expected ${expectedDailyDate}.`;
              }
              db.exec('BEGIN IMMEDIATE');
              try {
                for (const c of fetched1d) {
                  upsertDaily.run(
                    instrumentId,
                    sym,
                    'NSE',
                    c.sessionDate,
                    c.open,
                    c.high,
                    c.low,
                    c.close,
                    c.volume,
                    c.source,
                    adjustmentMode,
                    c.isFinal ? 1 : 0,
                    c.fetchedAt
                  );
                }
                const prev = fetched1d.length > 1 ? fetched1d[fetched1d.length - 2] : null;
                db.prepare(
                  `UPDATE instruments
                   SET latest_session_date = ?, latest_close = ?, prev_close = COALESCE(?, prev_close),
                       data_coverage_days = (SELECT COUNT(*) FROM daily_candles WHERE instrument_id = ? AND adjustment_mode = ?),
                       primary_source = ?, updated_at = ?
                   WHERE id = ?`
                ).run(
                  last.sessionDate,
                  last.close,
                  prev?.close ?? previousClose ?? null,
                  instrumentId,
                  adjustmentMode,
                  providerUsed,
                  attemptIso,
                  instrumentId
                );
                upsertWatermark.run(
                  instrumentId,
                  '1d',
                  attemptIso,
                  last.sessionDate,
                  last.sessionDate,
                  providerUsed,
                  dailyError ? 'STALE' : 'SYNCED',
                  dailyError
                );
                db.exec('COMMIT');
              } catch (e) {
                db.exec('ROLLBACK');
                throw e;
              }
              if (!dailyError) {
                progress.dailySynced++;
                dailySuccessAt = new Date().toISOString();
              }
            } else {
              dailyError = 'No daily OHLCV bars returned by provider.';
              upsertWatermark.run(instrumentId, '1d', attemptIso, null, null, 'YAHOO', 'EMPTY', dailyError);
            }
          } catch (err) {
            dailyError = err instanceof Error ? err.message : String(err);
            const cls = classifyProviderError(err);
            failureCategory = cls.category;
            if (cls.retryable) {
              retryableFailure = true;
              retryDelay = Math.max(retryDelay, cls.retryAfterMs ?? 0);
            }
            upsertWatermark.run(instrumentId, '1d', attemptIso, null, null, 'YAHOO', 'FAILED', dailyError);
          }
        }

        // 2. 30M intraday sync (incremental since last validated 30M candle vs initial backfill)
        try {
          const cov30m = check30mCov.get(instrumentId, adjustmentMode, expectedSlot.candleStart) as {
            c: number;
            latest: string | null;
          };
          const toMs = evalNow.getTime();
          // Full 2h buckets consume four 30m bars, plus a short bucket at the close.
          const minHistory = Math.max(V7_CONFIG.requiredBars['30m'],
            includeShort ? Math.ceil(V7_CONFIG.requiredBars['2h'] / 4) * 13 : V7_CONFIG.requiredBars['2h'] * 4);
          const needsFull30m = !cov30m || cov30m.c < minHistory || !cov30m.latest;
          let fromMs = toMs - V7_CONFIG.sync.intradayLookbackCalendarDays * 86400_000;
          if (!needsFull30m && cov30m.latest) {
            const latestMs = Date.parse(cov30m.latest);
            if (Number.isFinite(latestMs)) {
              // Incremental delta with 2-calendar-day overlap for corrections (no 58-day dump!)
              fromMs = Math.max(fromMs, latestMs - 2 * 86400_000);
            }
          }

          const cached = !needsFull30m && cov30m.latest === expectedSlot.candleStart &&
            mode !== 'RETRY_MISSING' && mode !== 'SINGLE_SYMBOL';
          const fetched30m = cached ? [] : await providerManager.fetchV7Intraday30mCandles(db, {
            symbol: sym,
            exchange: 'NSE',
            fromMs,
            toMs,
            includeShortenedClosingCandle: includeShort,
            adjustmentMode,
          });
          if (cached) {
            m30SuccessAt = attemptIso;
          } else if (fetched30m.length > 0) {
            providerUsed = fetched30m[fetched30m.length - 1].source ?? 'YAHOO';
            db.exec('BEGIN IMMEDIATE');
            try {
              for (const c of fetched30m) {
                upsert30m.run(
                  instrumentId,
                  sym,
                  'NSE',
                  c.candleStart,
                  c.candleEnd,
                  c.sessionDate,
                  c.durationMinutes,
                  c.open,
                  c.high,
                  c.low,
                  c.close,
                  c.volume,
                  c.source,
                  c.sourceInterval ?? '30m',
                  c.isSessionPartial ? 1 : 0,
                  c.dataQuality ?? 'VALID_SINGLE_SOURCE',
                  adjustmentMode,
                  c.isFinal ? 1 : 0,
                  c.fetchedAt
                );
              }
              const last = fetched30m[fetched30m.length - 1];
              const prev = fetched30m.length > 1 ? fetched30m[fetched30m.length - 2] : null;
              db.prepare(
                `UPDATE instruments
                 SET latest_30m_candle = ?, latest_30m_close = ?, prev_30m_close = COALESCE(?, prev_30m_close),
                     data_coverage_30m = (SELECT COUNT(*) FROM market_candles WHERE instrument_id = ? AND timeframe = '30m' AND adjustment_mode = ?),
                     updated_at = ?
                 WHERE id = ?`
              ).run(
                last.candleStart,
                last.close,
                prev?.close ?? null,
                instrumentId,
                adjustmentMode,
                attemptIso,
                instrumentId
              );
              upsertWatermark.run(
                instrumentId,
                '30m',
                attemptIso,
                last.candleStart,
                last.candleEnd,
                last.source ?? 'YAHOO',
                'SYNCED',
                null
              );
              db.exec('COMMIT');
            } catch (e) {
              db.exec('ROLLBACK');
              throw e;
            }
            if (fetched30m.at(-1)?.candleStart === expectedSlot.candleStart) {
              progress.intraday30mSynced++;
              m30SuccessAt = new Date().toISOString();
            } else {
              failureCategory = 'DELAYED';
              m30Error = `Provider has not published the expected 30M slot ${expectedSlot.candleStart}.`;
              upsertWatermark.run(instrumentId, '30m', attemptIso, null, null, providerUsed, 'DELAYED', m30Error);
            }
          } else {
            m30Error = 'No 30M OHLCV bars returned by provider.';
            upsertWatermark.run(instrumentId, '30m', attemptIso, null, null, 'YAHOO', 'EMPTY', m30Error);
          }
        } catch (err) {
          m30Error = err instanceof Error ? err.message : String(err);
          const cls = classifyProviderError(err);
          failureCategory = failureCategory ?? cls.category;
          if (cls.retryable) {
            retryableFailure = true;
            retryDelay = Math.max(retryDelay, cls.retryAfterMs ?? 0);
          }
          upsertWatermark.run(instrumentId, '30m', attemptIso, null, null, 'YAHOO', 'FAILED', m30Error);
        }

        // 3. Evaluate & persist atomically
        const inst = instMap.get(instrumentId);
        const candles1d = loadDailyCandles(db, instrumentId, adjustmentMode);
        const candles30m = load30mCandles(db, instrumentId, adjustmentMode);
        const existingPlan = loadActiveV7Setup(db, sym);
        const priorPlans = loadRecentV7SetupsForSymbol(db, sym, 15);
        const existingEvents = loadV7EventsForSymbol(db, sym, 40);
        const openPos = openPosBySym.get(sym) ?? null;

        const ev = evaluateV7Symbol({
          symbol: sym,
          instrumentId,
          companyName: inst?.company_name ?? sym,
          exchange: (inst?.exchange as 'NSE' | 'BSE') ?? 'NSE',
          sector: inst?.sector ?? null,
          listingDate: inst?.listing_date ?? null,
          candles1d,
          candles30m,
          benchmarkDaily: benchDaily,
          benchmarkSymbol,
          existingPlan,
          existingPlansHistory: priorPlans,
          existingEvents,
          existingPosition: openPos,
          marketContext,
          now: evalNow,
          isCachedSnapshot: false,
          isHistoricalHydration: hydration,
          includeShortenedClosingCandle: includeShort,
          params: paramRow.params,
          configVersion: paramRow.version,
          syncMeta: {
            lastDailyAttemptAt: attemptIso,
            lastDailySuccessAt: dailySuccessAt,
            lastDailyError: dailyError,
            last30mAttemptAt: attemptIso,
            last30mSuccessAt: m30SuccessAt,
            last30mError: m30Error,
          },
        });

        // 4. Determine work item terminal/retry state & commit ONLY under active owner fence!
        const doneIso = new Date().toISOString();
        let nextState: V7ProcessingOutcome;
        let nextRetryAt: string | null = null;
        if (retryableFailure && work.attempt_count < maxItemAttempts) {
          nextState = 'RETRY_SCHEDULED';
          const delayMs = Math.max(retryDelay, RETRY_BASE_DELAY_MS * Math.pow(2, work.attempt_count - 1));
          nextRetryAt = new Date(Date.now() + delayMs).toISOString();
        } else if (retryableFailure && work.attempt_count >= maxItemAttempts && !ev.eligibility.watchEligible) {
          nextState = 'TERMINAL_ERROR';
        } else if (ev.status === 'DATA_BLOCKED') {
          nextState = 'BLOCKED';
        } else {
          nextState = 'ANALYZED';
        }

        const processedTfs: string[] = [];
        if (ev.eligibility.timeframes['1d'].barsAvailable > 0) processedTfs.push('1d');
        if (ev.eligibility.timeframes['1w'].barsAvailable > 0) processedTfs.push('1w');
        if (ev.eligibility.timeframes['2h'].barsAvailable > 0) processedTfs.push('2h');
        if (ev.eligibility.timeframes['30m'].barsAvailable > 0) processedTfs.push('30m');

        // A crash or SQL failure must never leave a terminal work item without its evaluation.
        db.exec('BEGIN IMMEDIATE');
        try {
          const fenced = commitFencedV7WorkItem(db, {
            runId, instrumentId, workerId: workerPrefix, nextState,
            processedTimeframesJson: JSON.stringify(processedTfs),
            lastSuccessAt: dailySuccessAt || m30SuccessAt || null,
            nextRetryAt, provider: providerUsed,
            failureCategory: failureCategory ?? ev.eligibility.timeframes['30m'].failureCategory,
            failureDetail: dailyError || m30Error || ev.eligibility.timeframes['30m'].failureDetail || null,
            evaluatedStatus: ev.status,
            watchEligible: ev.eligibility.watchEligible,
            triggerEligible: ev.eligibility.triggerEligible,
            updatedAt: doneIso,
          });
          if (fenced) {
            // A later successful retry clears the earlier failure for this instrument.
            if (dailyError) dailyFailures.add(instrumentId);
            else dailyFailures.delete(instrumentId);
            if (m30Error) intradayFailures.add(instrumentId);
            else intradayFailures.delete(instrumentId);
            progress.dailyFailed = dailyFailures.size;
            progress.intraday30mFailed = intradayFailures.size;
            logPriceDiscrepancyIfNeeded(db, {
              instrumentId, symbol: sym, exchange: ev.exchange, adjustmentMode, snapshot: ev.price,
            });
            ev.processingOutcome = nextState;
            const persisted = persistV7Evaluation(db, ev, {
              scanId: runId, universeId, membershipSnapshotId, targetCandle,
              inExistingTransaction: true,
              emitAlerts: !hydration && nextState === 'ANALYZED',
            });
            alertsEmitted += persisted.alertsInserted;
          }
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      };

      // Claim just in time. A slow provider must not stall the other workers,
      // and every claimed item must be owned by a worker that is ready to start.
      let claimedCount = 0;
      let stopClaiming = false;
      let lastCheckpoint = 0;
      let lastYield = performance.now();
      const checkpoint = () => {
        const now = Date.now();
        if (now - lastCheckpoint < 500) return;
        lastCheckpoint = now;
        const counts = computeDurableRunCounts(db, runId);
        progress.processedSymbols = counts.analyzed + counts.blocked + counts.terminalError;
        progress.pendingCount = counts.pending;
        progress.runningCount = counts.running;
        progress.retryDueCount = counts.retryScheduled;
        progress.analyzedCount = counts.analyzed;
        progress.blockedCount = counts.blocked;
        progress.terminalErrorCount = counts.terminalError;
        progress.watchEligibleCount = counts.watchEligible;
        progress.triggerEligibleCount = counts.triggerEligible;
        progress.updatedAt = new Date().toISOString();
        progress.message = `Processed ${progress.processedSymbols}/${progress.totalSymbols} (${universeId}) — Watch: ${counts.watchEligible}, Trigger: ${counts.triggerEligible}, Pending: ${counts.pending + counts.retryScheduled}`;
        syncRunTableRow(db, runId, progress, counts, false, null);
        notifySyncProgress();
      };
      const worker = async () => {
        try {
          while (!stopClaiming && cancelRequestedRunId !== runId && claimedCount < stopLimit) {
            // Cached scans otherwise monopolize the event loop for the whole universe.
            if (performance.now() - lastYield >= 50) {
              await new Promise<void>(resolve => setImmediate(resolve));
              lastYield = performance.now();
              continue;
            }
            const [work] = claimNextSqliteWorkBatch(db, {
              runId, workerId: workerPrefix, batchSize: 1,
            });
            if (!work) return;
            claimedCount++;
            await processOneWorkItem(work);
            checkpoint();
          }
        } catch (error) {
          stopClaiming = true;
          throw error;
        }
      };
      const workers = await Promise.allSettled(Array.from({ length: Math.min(batchSize, concurrency) }, worker));
      const failure = workers.find(worker => worker.status === 'rejected');
      if (failure) throw failure.reason;

      const finalCounts = computeDurableRunCounts(db, runId);
      const incompleteCount = finalCounts.pending + finalCounts.running + finalCounts.retryScheduled;
      const isCancelled = cancelRequestedRunId === runId;
      const completedAllWork = !isCancelled && incompleteCount === 0 && !finalCounts.remainingPendingIds.length;
      // SINGLE_SYMBOL and RETRY_MISSING runs never masquerade as full-universe complete snapshots!
      const isCompleteSnapshot = isFullUniverseMode && completedAllWork && finalCounts.totalUniverse > 0;

      let finalStatus: V7RunStatus;
      if (isCancelled) {
        finalStatus = 'CANCELLED';
      } else if (!completedAllWork) {
        finalStatus = 'PARTIAL';
      } else if (finalCounts.terminalError > 0 || progress.dailyFailed > 0 || progress.intraday30mFailed > 0) {
        finalStatus = 'COMPLETED_WITH_ERRORS';
      } else {
        finalStatus = 'COMPLETED';
      }

      progress.status = finalStatus;
      progress.processedSymbols =
        finalCounts.analyzed + finalCounts.blocked + finalCounts.terminalError;
      progress.pendingCount = finalCounts.pending;
      progress.runningCount = finalCounts.running;
      progress.retryDueCount = finalCounts.retryScheduled;
      progress.analyzedCount = finalCounts.analyzed;
      progress.blockedCount = finalCounts.blocked;
      progress.terminalErrorCount = finalCounts.terminalError;
      progress.watchEligibleCount = finalCounts.watchEligible;
      progress.triggerEligibleCount = finalCounts.triggerEligible;
      progress.isCompleteSnapshot = isCompleteSnapshot;
      progress.completedAt = new Date().toISOString();
      progress.updatedAt = progress.completedAt;
      progress.message = `${finalStatus}: ${progress.processedSymbols}/${progress.totalSymbols} evaluated (Watch: ${finalCounts.watchEligible}, Trigger: ${finalCounts.triggerEligible}, Blocked: ${finalCounts.blocked}, Pending/Retry: ${incompleteCount}).`;

      const errSummary =
        finalCounts.terminalError > 0 || progress.dailyFailed > 0 || progress.intraday30mFailed > 0
          ? `dailyFailed=${progress.dailyFailed}, intraday30mFailed=${progress.intraday30mFailed}, terminalErrors=${finalCounts.terminalError}, retryDue=${finalCounts.retryScheduled}`
          : null;

      syncRunTableRow(db, runId, progress, finalCounts, isCompleteSnapshot, errSummary);

      // Atomic snapshot publication:
      // - Full-universe runs publish directly (rejecting older workers / older targetCandles).
      // - RETRY_MISSING runs atomically merge ONLY recovered rows into an identical-scope base snapshot.
      // - SINGLE_SYMBOL runs never displace the published full-universe snapshot.
      if (isCompleteSnapshot) {
        publishFullV7Snapshot(db, {
          universeId,
          runId,
          membershipSnapshotId,
          targetCandle,
          adjustmentMode,
          configVersion: paramRow.version,
          sourceStartedAt: startedAt,
          totalSymbols: finalCounts.totalUniverse || progress.totalSymbols,
          analyzedCount: finalCounts.analyzed,
          blockedCount: finalCounts.blocked + finalCounts.terminalError,
          watchEligibleCount: finalCounts.watchEligible,
          triggerEligibleCount: finalCounts.triggerEligible,
          publishedAt: progress.completedAt,
        });
      } else if (mode === 'RETRY_MISSING' && completedAllWork) {
        const mergeRes = publishMergedRetryV7Snapshot(db, {
          universeId,
          retryRunId: runId,
          membershipSnapshotId,
          targetCandle,
          adjustmentMode,
          configVersion: paramRow.version,
          publishedAt: progress.completedAt,
        });
        progress.message += mergeRes.merged
          ? ` Merged +${mergeRes.recoveredCount} into published snapshot ${mergeRes.publishedRunId}.`
          : ` ${mergeRes.reason}`;
        syncRunTableRow(db, runId, progress, finalCounts, false, errSummary);
      }

      return {
        jobId: runId,
        runId,
        reusedActiveJob: false,
        membershipSnapshotId,
        progress: { ...progress },
        evaluatedCount: progress.processedSymbols,
        alertsEmitted,
        watchEligibleCount: finalCounts.watchEligible,
        triggerEligibleCount: finalCounts.triggerEligible,
        isCompleteSnapshot,
      };
    } catch (err) {
      // All workers have settled. Release only our own claims for immediate recovery.
      const failedAt = new Date().toISOString();
      db.prepare(`UPDATE v7_scan_work_items SET state = 'RETRY_SCHEDULED', worker_id = NULL,
        lease_expires_at = NULL, next_retry_at = ?, updated_at = ?
        WHERE run_id = ? AND state = 'IN_PROGRESS' AND worker_id = ?`)
        .run(failedAt, failedAt, runId, workerPrefix);
      const failCounts = computeDurableRunCounts(db, runId);
      const errMsg = err instanceof Error ? err.message : String(err);
      progress.status = 'FAILED';
      progress.pendingCount = failCounts.pending;
      progress.runningCount = failCounts.running;
      progress.retryDueCount = failCounts.retryScheduled;
      progress.isCompleteSnapshot = false;
      progress.completedAt = new Date().toISOString();
      progress.updatedAt = progress.completedAt;
      progress.message = `Sync & Scan failed: ${errMsg}`;
      syncRunTableRow(db, runId, progress, failCounts, false, errMsg);
      throw err;
    } finally {
      if (cancelRequestedRunId === runId) cancelRequestedRunId = null;
      currentLiveProgress = { ...progress };
    }
  };

  activeSyncKey = dedupeKey;
  // Also release the single-flight guard when initialization rejects or a retry has zero items.
  activeSyncPromise = run().finally(() => {
    activeSyncPromise = null;
    activeSyncKey = null;
    notifySyncProgress();
  });
  return activeSyncPromise;
}

/**
 * Resumes an incomplete or interrupted durable scan run without re-fetching already completed items.
 */
export async function resumeV7ScanRun(
  db: DatabaseSync,
  runId: string,
  options?: {
    concurrency?: number;
    batchSize?: number;
    skipBenchmarks?: boolean;
    stopAfterItems?: number;
  }
): Promise<V7SyncAndScanResult> {
  const row = db
    .prepare(`SELECT mode, universe_id FROM v7_scan_runs WHERE run_id = ?`)
    .get(runId) as { mode: 'SYNC_AND_SCAN' | 'RETRY_MISSING' | 'SCHEDULED_30M'; universe_id: string } | undefined;
  if (!row) {
    throw new Error(`Scan run ${runId} not found.`);
  }
  return runV7SyncAndScan(db, {
    mode: row.mode,
    universeId: row.universe_id,
    resumeRunId: runId,
    concurrency: options?.concurrency,
    batchSize: options?.batchSize,
    skipBenchmarks: options?.skipBenchmarks,
    stopAfterItems: options?.stopAfterItems,
  });
}

/**
 * Startup & lease-expiry crash recovery for durable V7 scan runs:
 * Resets orphaned `IN_PROGRESS` (and legacy `RUNNING`) work items to canonical `RETRY_SCHEDULED`
 * (leaving `ANALYZED` / `BLOCKED` untouched) and checkpoints interrupted runs to `PARTIAL`.
 * When `onlyExpiredLeases: true`, active concurrent workers holding unexpired 60s leases are NEVER reset!
 */
export function recoverInterruptedV7Runs(
  db: DatabaseSync,
  options?: { nowIso?: string; onlyExpiredLeases?: boolean }
): {
  recoveredRuns: number;
  resetWorkItems: number;
} {
  const nowIso = options?.nowIso ?? new Date().toISOString();
  const onlyExpired = Boolean(options?.onlyExpiredLeases);
  const orphanedRuns = db
    .prepare(`SELECT run_id, mode FROM v7_scan_runs WHERE status IN ('RUNNING', 'PENDING')`)
    .all() as Array<{ run_id: string; mode: string }>;

  if (orphanedRuns.length === 0) {
    return { recoveredRuns: 0, resetWorkItems: 0 };
  }

  let resetWorkItems = 0;
  let recoveredRuns = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const r of orphanedRuns) {
      const info = onlyExpired
        ? db
            .prepare(
              `UPDATE v7_scan_work_items
               SET state = 'RETRY_SCHEDULED',
                   worker_id = NULL,
                   lease_expires_at = NULL,
                   next_retry_at = ?,
                   updated_at = ?
               WHERE run_id = ?
                 AND state IN ('IN_PROGRESS', 'RUNNING')
                 AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`
            )
            .run(nowIso, nowIso, r.run_id, nowIso)
        : db
            .prepare(
              `UPDATE v7_scan_work_items
               SET state = 'RETRY_SCHEDULED',
                   worker_id = NULL,
                   lease_expires_at = NULL,
                   next_retry_at = ?,
                   updated_at = ?
               WHERE run_id = ?
                 AND state IN ('IN_PROGRESS', 'RUNNING')`
            )
            .run(nowIso, nowIso, r.run_id);
      resetWorkItems += Number(info.changes ?? 0);

      const counts = computeDurableRunCounts(db, r.run_id);
      // If unexpired concurrent workers are still running this run, keep run RUNNING!
      if (onlyExpired && counts.running > 0) {
        db.prepare(
          `UPDATE v7_scan_runs
           SET pending_count = ?, running_count = ?, retry_due_count = ?,
               analyzed_count = ?, blocked_count = ?, terminal_error_count = ?,
               updated_at = ?
           WHERE run_id = ?`
        ).run(
          counts.pending,
          counts.running,
          counts.retryScheduled,
          counts.analyzed,
          counts.blocked,
          counts.terminalError,
          nowIso,
          r.run_id
        );
        continue;
      }

      recoveredRuns++;
      const hasRemaining = counts.pending + counts.running + counts.retryScheduled > 0;
      const nextStatus = hasRemaining ? 'PARTIAL' : 'COMPLETED';
      const isFullUniverseMode =
        r.mode === 'SYNC_AND_SCAN' || r.mode === 'SCHEDULED_30M' || r.mode === 'EOD_UPDATE';
      db.prepare(
        `UPDATE v7_scan_runs
         SET status = ?,
             is_complete_snapshot = ?,
             pending_count = ?,
             running_count = 0,
             retry_due_count = ?,
             analyzed_count = ?,
             blocked_count = ?,
             terminal_error_count = ?,
             watch_eligible_count = ?,
             trigger_eligible_count = ?,
             completed_at = COALESCE(completed_at, ?),
             message = ?,
             updated_at = ?
         WHERE run_id = ?`
      ).run(
        nextStatus,
        !hasRemaining && isFullUniverseMode ? 1 : 0,
        counts.pending,
        counts.retryScheduled,
        counts.analyzed,
        counts.blocked,
        counts.terminalError,
        counts.watchEligible,
        counts.triggerEligible,
        nowIso,
        hasRemaining
          ? `Recovered after restart (${counts.pending + counts.retryScheduled} remaining items ready to resume).`
          : 'Recovered completed snapshot after restart.',
        nowIso,
        r.run_id
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }

  return { recoveredRuns, resetWorkItems };
}

export function startV7SyncAndScanAsync(
  db: DatabaseSync,
  options?: Parameters<typeof runV7SyncAndScan>[1]
): { started: boolean; reusedActiveJob: boolean; runId: string | null; progress: V7SyncProgress | null } {
  const mode =
    options?.symbols && options.symbols.length > 0
      ? 'SINGLE_SYMBOL'
      : (options?.mode ?? 'SYNC_AND_SCAN');
  const universeId = mode === 'SINGLE_SYMBOL'
    ? 'SINGLE_SYMBOL'
    : (options?.universeId ?? 'NIFTY_500').trim().toUpperCase();

  if (activeSyncPromise) {
    return {
      started: false,
      reusedActiveJob: true,
      runId: currentLiveProgress?.jobId ?? null,
      progress: currentLiveProgress ? { ...currentLiveProgress, reusedActiveJob: true } : null,
    };
  }

  // Validate synchronously before the HTTP handler acknowledges a background resume.
  if (options?.resumeRunId) {
    const slot = getLatestCompleted30mCandle(options.now ?? new Date(), includeShortClosingCandle(db));
    requireResumableRun(db, options.resumeRunId, mode, universeId, getLatestV7Parameters(db).version,
      getAdjustmentMode(db), options.targetCandle ?? slot.candleStart);
  }
  const existingActive = findReusableActiveRun(db, universeId, mode);
  if (existingActive && !options?.resumeRunId) {
    const counts = computeDurableRunCounts(db, existingActive.runId);
    const prog: V7SyncProgress = {
      jobId: existingActive.runId,
      runId: existingActive.runId,
      mode,
      universeId,
      membershipSnapshotId: existingActive.membershipSnapshotId,
      status: 'RUNNING',
      totalSymbols: existingActive.totalSymbols,
      processedSymbols: counts.analyzed + counts.blocked + counts.terminalError,
      pendingCount: counts.pending,
      runningCount: counts.running,
      retryDueCount: counts.retryScheduled,
      analyzedCount: counts.analyzed,
      blockedCount: counts.blocked,
      terminalErrorCount: counts.terminalError,
      dailySynced: 0,
      dailySkippedFresh: 0,
      dailyFailed: 0,
      intraday30mSynced: 0,
      intraday30mFailed: 0,
      watchEligibleCount: counts.watchEligible,
      triggerEligibleCount: counts.triggerEligible,
      reusedActiveJob: true,
      isCompleteSnapshot: false,
      startedAt: existingActive.startedAt,
      updatedAt: new Date().toISOString(),
      completedAt: null,
      message: `Reusing active ${mode} run ${existingActive.runId}.`,
    };
    return { started: false, reusedActiveJob: true, runId: existingActive.runId, progress: prog };
  }

  void runV7SyncAndScan(db, options).catch((err) => {
    console.error('Background V7 Sync & Scan error:', err);
  });

  return {
    started: true,
    reusedActiveJob: false,
    runId: currentLiveProgress?.jobId ?? null,
    progress: currentLiveProgress,
  };
}
