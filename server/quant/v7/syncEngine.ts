/**
 * MarketLens V7 — Resumable Bounded-Concurrency Sync, Backfill & Scan Engine.
 *
 * Priorities:
 *  1. Open tracked/simulated positions
 *  2. Active / Preparing V7 setups
 *  3. Custom Watchlist symbols
 *  4. Remaining universe symbols
 *
 * Guarantees:
 *  - Resumable progress saved to `v7_sync_jobs`
 *  - Bounded concurrency (default 4) with exponential backoff retries on 429/5xx
 *  - Never fabricates OHLCV, fills gaps with zero, or relaxes history minimums
 *  - Separates live "Sync & Scan" from cached snapshot viewing (cached NEVER emits alerts)
 *  - Logs price reconciliation discrepancies (> 0.25%) transparently
 */

import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { providerManager } from '../../providers/manager.ts';
import type { AdjustmentMode, BenchmarkCandle, DailyCandle, MarketCandle } from '../../types.ts';
import { getUniverseInstrumentIds } from '../../universe/universes.ts';
import { getLatestExpectedCompletedSession } from '../../jobs/calendar.ts';
import { V7_CONFIG } from './config.ts';
import { logPriceDiscrepancyIfNeeded } from './coverage.ts';
import { evaluateV7Symbol, sortV7Evaluations } from './evaluator.ts';
import {
  getLatestV7Parameters,
  listOpenPositionsV7,
  loadActiveV7Setup,
  persistV7Evaluation,
  saveV7SyncJobProgress,
} from './persistence.ts';
import type { V7SymbolEvaluation, V7SyncProgress } from './types.ts';

let activeSyncPromise: Promise<V7SyncAndScanResult> | null = null;
let currentLiveProgress: V7SyncProgress | null = null;

export function getActiveV7SyncProgress(): V7SyncProgress | null {
  return currentLiveProgress;
}

export function isV7SyncRunning(): boolean {
  return activeSyncPromise !== null;
}

function getDateDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
}

async function withBackoffRetry<T>(
  fn: () => Promise<T>,
  maxRetries = V7_CONFIG.sync.maxRetries,
  baseDelayMs = V7_CONFIG.sync.baseBackoffMs
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const retryable = /429|rate limit|timeout|ECONNRESET|ETIMEDOUT|502|503|504|network/i.test(msg);
      if (!retryable || attempt === maxRetries) {
        throw err;
      }
      const jitter = Math.floor(Math.random() * 250);
      await new Promise((r) => setTimeout(r, baseDelayMs * Math.pow(2, attempt) + jitter));
    }
  }
  throw lastErr;
}

function loadBenchmarkDaily(db: DatabaseSync, symbol: string): BenchmarkCandle[] {
  const rows = db
    .prepare(
      `SELECT symbol, exchange, session_date, open, high, low, close, volume, source, is_final, fetched_at
       FROM benchmark_candles
       WHERE symbol = ?
       ORDER BY session_date ASC`
    )
    .all(symbol) as Array<{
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

  return rows.map((r) => ({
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

function getAdjustmentMode(db: DatabaseSync): AdjustmentMode {
  return (
    ((
      db.prepare(`SELECT value FROM app_settings WHERE key = 'adjustment_mode'`).get() as
        | { value: string }
        | undefined
    )?.value as AdjustmentMode | undefined) ?? 'TRADINGVIEW_ADJUSTED'
  );
}

export function resolvePrioritizedV7Universe(
  db: DatabaseSync,
  options?: { universeId?: string; symbols?: string[]; onlyMissing?: boolean }
): string[] {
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
    return clean.map((s) => `NSE:${s}`);
  }

  const ordered: string[] = [];
  const seen = new Set<string>();
  const add = (id: string) => {
    const norm = id.includes(':') ? id.toUpperCase() : `NSE:${id.toUpperCase()}`;
    if (!seen.has(norm)) {
      seen.add(norm);
      ordered.push(norm);
    }
  };

  for (const pos of listOpenPositionsV7(db)) {
    add(pos.instrumentId || `NSE:${pos.symbol}`);
  }

  const activeSetupRows = db
    .prepare(
      `SELECT symbol FROM v7_setups WHERE status IN ('ACTIVE', 'TRIGGERED') ORDER BY updated_at DESC`
    )
    .all() as Array<{ symbol: string }>;
  for (const r of activeSetupRows) add(`NSE:${r.symbol}`);

  for (const id of getUniverseInstrumentIds(db, 'CUSTOM_WATCHLIST')) add(id);

  const universeId = (options?.universeId ?? 'NIFTY_500').trim().toUpperCase();
  for (const id of getUniverseInstrumentIds(db, universeId)) add(id);

  if (!options?.onlyMissing) return ordered;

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

  return ordered.filter(
    (id) =>
      missingSet.has(id) ||
      (dailyCounts.get(id) ?? 0) < V7_CONFIG.requiredBars['1d'] ||
      (m30Counts.get(id) ?? 0) < V7_CONFIG.requiredBars['30m']
  );
}

export async function syncBenchmarksForV7(
  db: DatabaseSync
): Promise<Record<string, { bars: number; latestDate: string | null; error: string | null }>> {
  const todayStr = new Date().toISOString().slice(0, 10);
  const from3y = getDateDaysAgo(V7_CONFIG.sync.dailyLookbackCalendarDays);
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
      const candles = await withBackoffRetry(() =>
        providerManager.yahoo.fetchBenchmarkHistory({
          benchmarkSymbol: benchSym,
          from: from3y,
          to: todayStr,
        })
      );
      if (candles.length > 0) {
        db.exec('BEGIN');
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
        latestDate: candles.length > 0 ? candles[candles.length - 1].sessionDate : null,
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
    .prepare(`SELECT company_name, exchange, sector FROM instruments WHERE id = ? OR symbol = ? LIMIT 1`)
    .get(instrumentId, sym) as
    | { company_name: string; exchange: string; sector: string | null }
    | undefined;

  let benchDaily = loadBenchmarkDaily(db, V7_CONFIG.operationalBenchmark);
  let benchmarkSymbol: string = V7_CONFIG.operationalBenchmark;
  if (benchDaily.length < V7_CONFIG.requiredBars['1d']) {
    const fallback = loadBenchmarkDaily(db, V7_CONFIG.fallbackBenchmark);
    if (fallback.length >= V7_CONFIG.requiredBars['1d']) {
      benchDaily = fallback;
      benchmarkSymbol = V7_CONFIG.fallbackBenchmark;
    }
  }

  const candles1d = loadDailyCandles(db, instrumentId, adjustmentMode);
  const candles30m = load30mCandles(db, instrumentId, adjustmentMode);
  const existingPlan = loadActiveV7Setup(db, sym);
  const openPos = listOpenPositionsV7(db).find((p) => p.symbol === sym) ?? null;

  const evaluation = evaluateV7Symbol({
    symbol: sym,
    instrumentId,
    companyName: inst?.company_name ?? sym,
    exchange: (inst?.exchange as 'NSE' | 'BSE') ?? 'NSE',
    sector: inst?.sector ?? null,
    candles1d,
    candles30m,
    benchmarkDaily: benchDaily,
    benchmarkSymbol,
    existingPlan,
    existingPosition: openPos,
    now,
    isCachedSnapshot: isCached,
    isHistoricalHydration: options?.isHistoricalHydration ?? false,
    params: paramRow.params,
    configVersion: paramRow.version,
  });

  logPriceDiscrepancyIfNeeded(db, {
    instrumentId,
    symbol: sym,
    exchange: evaluation.exchange,
    adjustmentMode,
    snapshot: evaluation.price,
  });

  if (options?.persist) {
    persistV7Evaluation(db, evaluation, {
      scanId: options.scanId ?? `v7_eval_${Date.now()}`,
      emitAlerts: !isCached && !options?.isHistoricalHydration,
    });
  }

  return evaluation;
}

export interface V7SyncAndScanResult {
  jobId: string;
  progress: V7SyncProgress;
  evaluatedCount: number;
  alertsEmitted: number;
  watchEligibleCount: number;
  triggerEligibleCount: number;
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
  evaluations: V7SymbolEvaluation[];
  watchEligibleCount: number;
  triggerEligibleCount: number;
  alertsEmitted: number;
} {
  const scanId = options?.scanId ?? `v7_local_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
  const isCached = options?.isCachedSnapshot ?? true;
  const now = options?.now ?? new Date();
  const targetIds = resolvePrioritizedV7Universe(db, {
    universeId: options?.universeId,
    symbols: options?.symbols,
  });

  const adjustmentMode = getAdjustmentMode(db);
  const paramRow = getLatestV7Parameters(db);
  let benchDaily = loadBenchmarkDaily(db, V7_CONFIG.operationalBenchmark);
  let benchmarkSymbol: string = V7_CONFIG.operationalBenchmark;
  if (benchDaily.length < V7_CONFIG.requiredBars['1d']) {
    const fb = loadBenchmarkDaily(db, V7_CONFIG.fallbackBenchmark);
    if (fb.length >= V7_CONFIG.requiredBars['1d']) {
      benchDaily = fb;
      benchmarkSymbol = V7_CONFIG.fallbackBenchmark;
    }
  }
  const openPosBySym = new Map(listOpenPositionsV7(db).map((p) => [p.symbol, p]));
  const instMap = new Map<string, { company_name: string; exchange: string; sector: string | null }>();
  for (const r of db
    .prepare(`SELECT id, company_name, exchange, sector FROM instruments`)
    .all() as Array<{ id: string; company_name: string; exchange: string; sector: string | null }>) {
    instMap.set(r.id.toUpperCase(), r);
  }

  const evaluations: V7SymbolEvaluation[] = [];
  let watchEligibleCount = 0;
  let triggerEligibleCount = 0;
  let alertsEmitted = 0;

  for (const id of targetIds) {
    const sym = id.includes(':') ? id.split(':')[1] : id;
    const inst = instMap.get(id);
    const candles1d = loadDailyCandles(db, id, adjustmentMode);
    const candles30m = load30mCandles(db, id, adjustmentMode);
    const existingPlan = loadActiveV7Setup(db, sym);
    const openPos = openPosBySym.get(sym) ?? null;

    const ev = evaluateV7Symbol({
      symbol: sym,
      instrumentId: id,
      companyName: inst?.company_name ?? sym,
      exchange: (inst?.exchange as 'NSE' | 'BSE') ?? 'NSE',
      sector: inst?.sector ?? null,
      candles1d,
      candles30m,
      benchmarkDaily: benchDaily,
      benchmarkSymbol,
      existingPlan,
      existingPosition: openPos,
      now,
      isCachedSnapshot: isCached,
      isHistoricalHydration: options?.isHistoricalHydration ?? false,
      params: paramRow.params,
      configVersion: paramRow.version,
    });

    const persisted = persistV7Evaluation(db, ev, {
      scanId,
      emitAlerts: !isCached && !options?.isHistoricalHydration,
    });
    alertsEmitted += persisted.alertsInserted;
    if (ev.eligibility.watchEligible) watchEligibleCount++;
    if (ev.eligibility.triggerEligible) triggerEligibleCount++;
    evaluations.push(ev);
  }

  return {
    scanId,
    evaluations: sortV7Evaluations(evaluations),
    watchEligibleCount,
    triggerEligibleCount,
    alertsEmitted,
  };
}

export async function runV7SyncAndScan(
  db: DatabaseSync,
  options?: {
    mode?: 'SYNC_AND_SCAN' | 'RETRY_MISSING' | 'SCHEDULED_30M';
    universeId?: string;
    symbols?: string[];
    maxSymbols?: number;
    concurrency?: number;
    onlyMissing?: boolean;
    skipBenchmarks?: boolean;
    forceRefreshDaily?: boolean;
    isHistoricalHydration?: boolean;
  }
): Promise<V7SyncAndScanResult> {
  if (activeSyncPromise) {
    return activeSyncPromise;
  }

  const run = async (): Promise<V7SyncAndScanResult> => {
    const mode = options?.mode ?? 'SYNC_AND_SCAN';
    const universeId = (options?.universeId ?? 'NIFTY_500').trim().toUpperCase();
    const jobId = `v7_${mode.toLowerCase()}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
    const startedAt = new Date().toISOString();
    const adjustmentMode = getAdjustmentMode(db);
    const expectedDailyDate = getLatestExpectedCompletedSession();
    const todayStr = new Date().toISOString().slice(0, 10);
    const from3y = getDateDaysAgo(V7_CONFIG.sync.dailyLookbackCalendarDays);
    const concurrency = Math.max(
      1,
      Math.min(options?.concurrency ?? V7_CONFIG.sync.defaultConcurrency, V7_CONFIG.sync.maxConcurrency)
    );

    let targetIds = resolvePrioritizedV7Universe(db, {
      universeId,
      symbols: options?.symbols,
      onlyMissing: options?.onlyMissing ?? mode === 'RETRY_MISSING',
    });

    if (options?.maxSymbols && options.maxSymbols > 0 && targetIds.length > options.maxSymbols) {
      targetIds = targetIds.slice(0, options.maxSymbols);
    }

    const progress: V7SyncProgress = {
      jobId,
      mode,
      universeId,
      status: 'RUNNING',
      totalSymbols: targetIds.length,
      processedSymbols: 0,
      dailySynced: 0,
      dailySkippedFresh: 0,
      dailyFailed: 0,
      intraday30mSynced: 0,
      intraday30mFailed: 0,
      watchEligibleCount: 0,
      triggerEligibleCount: 0,
      startedAt,
      updatedAt: startedAt,
      completedAt: null,
      message: `Syncing benchmarks and ${targetIds.length} symbols (${universeId})...`,
    };
    currentLiveProgress = progress;
    saveV7SyncJobProgress(db, progress, targetIds);

    try {
      if (!options?.skipBenchmarks) {
        await syncBenchmarksForV7(db);
      }

      let benchDaily = loadBenchmarkDaily(db, V7_CONFIG.operationalBenchmark);
      let benchmarkSymbol: string = V7_CONFIG.operationalBenchmark;
      if (benchDaily.length < V7_CONFIG.requiredBars['1d']) {
        const fb = loadBenchmarkDaily(db, V7_CONFIG.fallbackBenchmark);
        if (fb.length >= V7_CONFIG.requiredBars['1d']) {
          benchDaily = fb;
          benchmarkSymbol = V7_CONFIG.fallbackBenchmark;
        }
      }

      if (benchDaily.length >= V7_CONFIG.requiredBars['1d']) {
        db.prepare(
          `UPDATE v7_coverage_diagnostics
           SET failure_category = 'MISSING_HISTORY',
               failure_detail = bars_available || '/' || bars_required || ' bars stored in local DB (benchmark synced).'
           WHERE failure_category = 'MISSING_BENCHMARK' AND bars_available < bars_required`
        ).run();
      }

      const paramRow = getLatestV7Parameters(db);
      const openPosBySym = new Map(listOpenPositionsV7(db).map((p) => [p.symbol, p]));
      const instMap = new Map<
        string,
        { company_name: string; exchange: string; sector: string | null }
      >();
      for (const r of db
        .prepare(`SELECT id, company_name, exchange, sector FROM instruments`)
        .all() as Array<{ id: string; company_name: string; exchange: string; sector: string | null }>) {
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
          source = excluded.source, is_final = excluded.is_final, fetched_at = excluded.fetched_at
      `);

      const checkDailyCov = db.prepare(
        `SELECT COUNT(*) as c, MAX(session_date) as latest FROM daily_candles WHERE instrument_id = ? AND adjustment_mode = ?`
      );

      let cursor = 0;
      let alertsEmitted = 0;

      const worker = async () => {
        while (cursor < targetIds.length) {
          const idx = cursor++;
          const instrumentId = targetIds[idx];
          const sym = instrumentId.includes(':') ? instrumentId.split(':')[1] : instrumentId;
          const attemptIso = new Date().toISOString();
          let dailySuccessAt: string | null = null;
          let dailyError: string | null = null;
          let m30SuccessAt: string | null = null;
          let m30Error: string | null = null;

          const cov = checkDailyCov.get(instrumentId, adjustmentMode) as {
            c: number;
            latest: string | null;
          };
          const needsFull = !cov || cov.c < V7_CONFIG.requiredBars['1d'];
          const dailyFresh =
            !options?.forceRefreshDaily &&
            cov &&
            cov.c >= V7_CONFIG.requiredBars['1d'] &&
            cov.latest !== null &&
            cov.latest >= expectedDailyDate;

          if (dailyFresh) {
            progress.dailySkippedFresh++;
            dailySuccessAt = attemptIso;
          } else {
            try {
              const fromDate = needsFull ? from3y : getDateDaysAgo(V7_CONFIG.sync.incrementalDailyDays);
              const fetched1d = await withBackoffRetry(() =>
                providerManager.yahoo.fetchHistoricalDaily({
                  symbol: sym,
                  exchange: 'NSE',
                  from: fromDate,
                  to: todayStr,
                  adjustmentMode,
                })
              );
              if (fetched1d.length > 0) {
                db.exec('BEGIN');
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
                  const last = fetched1d[fetched1d.length - 1];
                  const prev = fetched1d.length > 1 ? fetched1d[fetched1d.length - 2] : null;
                  db.prepare(
                    `UPDATE instruments
                     SET latest_session_date = ?, latest_close = ?, prev_close = COALESCE(?, prev_close),
                         data_coverage_days = (SELECT COUNT(*) FROM daily_candles WHERE instrument_id = ? AND adjustment_mode = ?),
                         primary_source = 'YAHOO', updated_at = ?
                     WHERE id = ?`
                  ).run(
                    last.sessionDate,
                    last.close,
                    prev?.close ?? null,
                    instrumentId,
                    adjustmentMode,
                    attemptIso,
                    instrumentId
                  );
                  db.exec('COMMIT');
                } catch (e) {
                  db.exec('ROLLBACK');
                  throw e;
                }
                progress.dailySynced++;
                dailySuccessAt = new Date().toISOString();
              } else {
                progress.dailyFailed++;
                dailyError = 'No daily OHLCV bars returned by provider.';
              }
            } catch (err) {
              progress.dailyFailed++;
              dailyError = err instanceof Error ? err.message : String(err);
            }
          }

          try {
            const toMs = Date.now();
            const fromMs = toMs - V7_CONFIG.sync.intradayLookbackCalendarDays * 86400_000;
            const fetched30m = await withBackoffRetry(() =>
              providerManager.yahoo.fetchHistorical30m({
                symbol: sym,
                exchange: 'NSE',
                fromMs,
                toMs,
                adjustmentMode,
              })
            );
            if (fetched30m.length > 0) {
              db.exec('BEGIN');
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
                db.exec('COMMIT');
              } catch (e) {
                db.exec('ROLLBACK');
                throw e;
              }
              progress.intraday30mSynced++;
              m30SuccessAt = new Date().toISOString();
            } else {
              progress.intraday30mFailed++;
              m30Error = 'No 30M OHLCV bars returned by provider.';
            }
          } catch (err) {
            progress.intraday30mFailed++;
            m30Error = err instanceof Error ? err.message : String(err);
          }

          const inst = instMap.get(instrumentId);
          const candles1d = loadDailyCandles(db, instrumentId, adjustmentMode);
          const candles30m = load30mCandles(db, instrumentId, adjustmentMode);
          const existingPlan = loadActiveV7Setup(db, sym);
          const openPos = openPosBySym.get(sym) ?? null;

          const ev = evaluateV7Symbol({
            symbol: sym,
            instrumentId,
            companyName: inst?.company_name ?? sym,
            exchange: (inst?.exchange as 'NSE' | 'BSE') ?? 'NSE',
            sector: inst?.sector ?? null,
            candles1d,
            candles30m,
            benchmarkDaily: benchDaily,
            benchmarkSymbol,
            existingPlan,
            existingPosition: openPos,
            now: new Date(),
            isCachedSnapshot: false,
            isHistoricalHydration: Boolean(options?.isHistoricalHydration),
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

          logPriceDiscrepancyIfNeeded(db, {
            instrumentId,
            symbol: sym,
            exchange: ev.exchange,
            adjustmentMode,
            snapshot: ev.price,
          });

          const persisted = persistV7Evaluation(db, ev, {
            scanId: jobId,
            emitAlerts: !options?.isHistoricalHydration,
          });
          alertsEmitted += persisted.alertsInserted;
          if (ev.eligibility.watchEligible) progress.watchEligibleCount++;
          if (ev.eligibility.triggerEligible) progress.triggerEligibleCount++;

          progress.processedSymbols++;
          progress.updatedAt = new Date().toISOString();
          progress.message = `Processed ${progress.processedSymbols}/${progress.totalSymbols} (${sym}) — Watch: ${progress.watchEligibleCount}, Trigger: ${progress.triggerEligibleCount}`;

          if (progress.processedSymbols % 10 === 0 || progress.processedSymbols === progress.totalSymbols) {
            saveV7SyncJobProgress(db, progress, targetIds.slice(progress.processedSymbols));
          }
        }
      };

      await Promise.all(Array.from({ length: concurrency }, () => worker()));

      progress.status =
        progress.dailyFailed > 0 || progress.intraday30mFailed > 0 ? 'PARTIAL' : 'COMPLETED';
      progress.completedAt = new Date().toISOString();
      progress.updatedAt = progress.completedAt;
      progress.message = `Sync & Scan finished: ${progress.processedSymbols} symbols (${progress.watchEligibleCount} watch-eligible, ${progress.triggerEligibleCount} trigger-eligible, ${alertsEmitted} new alert${alertsEmitted === 1 ? '' : 's'}).`;
      saveV7SyncJobProgress(db, progress, []);

      return {
        jobId,
        progress: { ...progress },
        evaluatedCount: progress.processedSymbols,
        alertsEmitted,
        watchEligibleCount: progress.watchEligibleCount,
        triggerEligibleCount: progress.triggerEligibleCount,
      };
    } catch (err) {
      progress.status = 'FAILED';
      progress.completedAt = new Date().toISOString();
      progress.updatedAt = progress.completedAt;
      progress.message = `Sync & Scan failed: ${err instanceof Error ? err.message : String(err)}`;
      saveV7SyncJobProgress(db, progress);
      throw err;
    } finally {
      activeSyncPromise = null;
      currentLiveProgress = { ...progress };
    }
  };

  activeSyncPromise = run();
  return activeSyncPromise;
}

export function startV7SyncAndScanAsync(
  db: DatabaseSync,
  options?: Parameters<typeof runV7SyncAndScan>[1]
): { started: boolean; progress: V7SyncProgress | null } {
  if (activeSyncPromise) {
    return { started: false, progress: currentLiveProgress };
  }
  void runV7SyncAndScan(db, options).catch((err) => {
    console.error('Background V7 Sync & Scan error:', err);
  });
  return { started: true, progress: currentLiveProgress };
}
