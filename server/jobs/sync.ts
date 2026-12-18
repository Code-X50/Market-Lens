import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { MARKET_CONFIG } from '../config/market.ts';
import { cleanupExpiredLocks, renewJobLock } from '../database/locks.ts';
import { getLatestCompleted30mCandle } from './calendar.ts';
import { providerManager } from '../providers/manager.ts';
import {
  fetchHuggingFaceDailyParquetYear,
  streamHuggingFaceMinuteShardsTo1h,
  streamHuggingFaceMinuteShardsTo30m,
} from '../providers/parquetImport.ts';
import { ProviderError } from '../providers/types.ts';
import type { AdjustmentMode, ScanJob } from '../types.ts';
import {
  detectNonEquity,
  ensureVerifiedNifty500Universe,
  getUniverseInstrumentIds,
  syncStaticIndexMemberships,
} from '../universe/universes.ts';

let activeSyncJobId: string | null = null;
let activeSyncPromise: Promise<void> | null = null;
let shutdownRequested = false;
const syncControls = new Map<string, { cancelled: boolean; shutdown?: boolean }>();

export function isSyncRunning(): boolean {
  return activeSyncJobId !== null;
}

export function getActiveSyncJobId(): string | null {
  return activeSyncJobId;
}

export function requestSyncShutdown(): void {
  shutdownRequested = true;
  for (const ctrl of syncControls.values()) {
    ctrl.shutdown = true;
  }
}

export async function waitForActiveSyncToCheckpoint(maxMs = 4000): Promise<void> {
  if (!activeSyncPromise) return;
  await Promise.race([
    activeSyncPromise.catch(() => {}),
    new Promise<void>((resolve) => setTimeout(resolve, maxMs)),
  ]);
}

/**
 * Called on server startup to cleanly recover any interrupted RUNNING/PENDING jobs
 * and clear expired job locks left behind by an abrupt crash or container restart.
 */
export function recoverInterruptedJobs(db: DatabaseSync): {
  recoveredScanJobs: number;
  recoveredImportJobs: number;
  expiredLocksRemoved: number;
} {
  const nowIso = new Date().toISOString();
  const scanRes = db
    .prepare(
      `UPDATE scan_jobs
       SET status = 'INCOMPLETE',
           completed_at = COALESCE(completed_at, ?),
           message = COALESCE(message, '') || ' [Recovered after server restart; watermarks preserved]'
       WHERE status IN ('RUNNING', 'PENDING')`
    )
    .run(nowIso);

  const importRes = db
    .prepare(
      `UPDATE historical_import_jobs
       SET status = 'INCOMPLETE',
           updated_at = ?,
           completed_at = COALESCE(completed_at, ?),
           message = COALESCE(message, '') || ' [Interrupted by server restart]'
       WHERE status IN ('RUNNING', 'PENDING')`
    )
    .run(nowIso, nowIso);

  const expiredLocksRemoved = cleanupExpiredLocks(db);
  return {
    recoveredScanJobs: Number(scanRes.changes ?? 0),
    recoveredImportJobs: Number(importRes.changes ?? 0),
    expiredLocksRemoved,
  };
}

export function cancelSyncJob(db: DatabaseSync, jobId: string): boolean {
  const ctrl = syncControls.get(jobId);
  if (ctrl) ctrl.cancelled = true;
  db.prepare(
    `UPDATE scan_jobs SET status = 'CANCELLED', completed_at = ?, message = 'Sync cancelled by user'
     WHERE id = ? AND status IN ('PENDING', 'RUNNING', 'PAUSED')`
  ).run(new Date().toISOString(), jobId);
  if (activeSyncJobId === jobId) activeSyncJobId = null;
  return true;
}

export function getSyncJob(db: DatabaseSync, jobId: string): ScanJob | null {
  const r = db.prepare(`SELECT * FROM scan_jobs WHERE id = ?`).get(jobId) as Record<string, unknown> | undefined;
  if (!r) return null;
  return {
    id: String(r.id),
    jobType: (r.job_type as ScanJob['jobType']) ?? 'SYNC',
    timeframe: (r.timeframe as ScanJob['timeframe']) ?? MARKET_CONFIG.timeframe,
    candleStart: r.candle_start ? String(r.candle_start) : null,
    universeId: String(r.universe_id),
    sessionDate: String(r.session_date),
    status: r.status as ScanJob['status'],
    totalInstruments: Number(r.total_instruments),
    processedInstruments: Number(r.processed_instruments),
    succeededCount: Number(r.succeeded_count),
    excludedCount: Number(r.excluded_count),
    incompleteCount: Number(r.incomplete_count),
    failedCount: Number(r.failed_count),
    bullishQualifiedCount: Number(r.bullish_qualified_count),
    bearishQualifiedCount: Number(r.bearish_qualified_count),
    activeProvider: String(r.active_provider),
    benchmarkStatus: String(r.benchmark_status),
    startedAt: String(r.started_at),
    completedAt: r.completed_at ? String(r.completed_at) : null,
    message: r.message ? String(r.message) : null,
  };
}

export interface StartSyncOptions {
  universeId: string;
  syncMode?: 'FULL_MARKET' | 'OPTIMIZED';
  fullRebuild?: boolean;
  symbols?: string[];
  concurrency?: number;
  idempotencyKey?: string;
  lockKey?: string;
  lockJobId?: string;
  targetCandleStart?: string;
}

export async function startMarketSyncJob(
  db: DatabaseSync,
  options: StartSyncOptions
): Promise<{ job: ScanJob; alreadyRunning: boolean }> {
  if (activeSyncJobId) {
    const existing = getSyncJob(db, activeSyncJobId);
    if (existing && existing.status === 'RUNNING') {
      return { job: existing, alreadyRunning: true };
    }
    activeSyncJobId = null;
  }

  syncStaticIndexMemberships(db);
  providerManager.hydrateTelemetryFromDb(db);
  if (options.universeId === 'NIFTY_500' && (!options.symbols || options.symbols.length === 0)) {
    const existingN500 = getUniverseInstrumentIds(db, 'NIFTY_500');
    if (existingN500.length === 0) {
      try {
        await ensureVerifiedNifty500Universe(db, { timeoutMs: 10_000 });
      } catch {
        // Non-fatal: proceed with whatever cached constituents exist
      }
    }
  }

  const syncMode = options.syncMode ?? 'OPTIMIZED';
  const includeShort =
    (
      db.prepare(`SELECT value FROM app_settings WHERE key = 'include_shortened_closing_candle'`).get() as
        | { value: string }
        | undefined
    )?.value !== 'false';

  const latestSlot = getLatestCompleted30mCandle(new Date(), includeShort);
  const targetCandleStart = options.targetCandleStart ?? latestSlot.candleStart;
  const now = new Date().toISOString();
  const jobId = `sync_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

  let initialCandidates: string[];
  if (options.symbols && options.symbols.length > 0) {
    initialCandidates = options.symbols.map((s) => `NSE:${s.trim().toUpperCase()}`);
    const upsertInst = db.prepare(
      `INSERT OR IGNORE INTO instruments (id, symbol, company_name, exchange, series, is_non_equity, listing_status, updated_at)
       VALUES (?, ?, ?, 'NSE', 'EQ', 0, 'ACTIVE', ?)`
    );
    for (const id of initialCandidates) {
      const sym = id.split(':')[1];
      upsertInst.run(id, sym, sym, now);
    }
  } else {
    initialCandidates = getUniverseInstrumentIds(db, options.universeId);
  }

  db.prepare(`
    INSERT INTO scan_jobs (
      id, job_type, timeframe, candle_start, universe_id, session_date, status,
      total_instruments, processed_instruments, succeeded_count, excluded_count,
      incomplete_count, failed_count, bullish_qualified_count, bearish_qualified_count,
      active_provider, benchmark_status, started_at, message, idempotency_key
    ) VALUES (?, 'SYNC', '30m', ?, ?, ?, 'RUNNING', ?, 0, 0, 0, 0, 0, 0, 0, ?, 'SYNCING...', ?, ?, ?)
  `).run(
    jobId,
    targetCandleStart,
    options.universeId,
    latestSlot.sessionDate,
    initialCandidates.length,
    'YAHOO_30M / DATACEDAR_30M / INDIANAPI_30M',
    now,
    '30M Sync queued: syncing Nifty 50 30M benchmark and prioritizing stale/high-ranked symbols...',
    options.idempotencyKey ?? null
  );

  activeSyncJobId = jobId;
  const ctrl: { cancelled: boolean; shutdown?: boolean } = { cancelled: false, shutdown: shutdownRequested };
  syncControls.set(jobId, ctrl);

  const loopPromise = runSyncLoop(
    db,
    jobId,
    initialCandidates,
    syncMode,
    targetCandleStart,
    includeShort,
    options,
    ctrl
  )
    .catch((err) => {
      console.error(`Background 30M sync job ${jobId} failed:`, err);
      try {
        db.prepare(
          `UPDATE scan_jobs SET status = 'FAILED', completed_at = ?, message = ? WHERE id = ?`
        ).run(new Date().toISOString(), err instanceof Error ? err.message : '30M Sync failed', jobId);
      } catch {
        // ignore
      } finally {
        syncControls.delete(jobId);
        if (activeSyncJobId === jobId) activeSyncJobId = null;
      }
    })
    .finally(() => {
      if (activeSyncPromise === loopPromise) activeSyncPromise = null;
    });

  activeSyncPromise = loopPromise;

  return { job: getSyncJob(db, jobId)!, alreadyRunning: false };
}

/**
 * Smart V4 sync ordering:
 * 1. Watchlist symbols & previously top-ranked opportunities missing latest 30m candle
 * 2. Symbols with coverage gaps (< 205 bars)
 * 3. Remaining universe symbols
 */
function prioritizeSyncCandidates(
  db: DatabaseSync,
  ids: string[],
  wmMap: Map<string, { id: string; last_candle: string | null; data_coverage_30m: number }>
): string[] {
  const watchlistSet = new Set<string>();
  try {
    const wlRows = db.prepare(`SELECT symbols_json FROM watchlists`).all() as Array<{ symbols_json: string }>;
    for (const row of wlRows) {
      const syms = JSON.parse(row.symbols_json) as string[];
      if (Array.isArray(syms)) {
        for (const s of syms) watchlistSet.add(`NSE:${String(s).toUpperCase()}`);
      }
    }
  } catch {
    // ignore
  }

  const recentScoreMap = new Map<string, number>();
  try {
    const recentRows = db
      .prepare(
        `SELECT instrument_id, MAX(COALESCE(opportunity_score, bullish_score, bearish_score, 0)) as max_score
         FROM hourly_rankings
         WHERE timeframe = '30m'
         GROUP BY instrument_id`
      )
      .all() as Array<{ instrument_id: string; max_score: number }>;
    for (const r of recentRows) {
      recentScoreMap.set(r.instrument_id, Number(r.max_score ?? 0));
    }
  } catch {
    // ignore
  }

  return [...ids].sort((a, b) => {
    const aWl = watchlistSet.has(a) ? 1 : 0;
    const bWl = watchlistSet.has(b) ? 1 : 0;
    if (aWl !== bWl) return bWl - aWl;

    const aScore = recentScoreMap.get(a) ?? 0;
    const bScore = recentScoreMap.get(b) ?? 0;
    if (Math.abs(aScore - bScore) > 1) return bScore - aScore;

    const aCov = wmMap.get(a)?.data_coverage_30m ?? 0;
    const bCov = wmMap.get(b)?.data_coverage_30m ?? 0;
    const aGap = aCov < MARKET_CONFIG.minimumWarmupBars ? 1 : 0;
    const bGap = bCov < MARKET_CONFIG.minimumWarmupBars ? 1 : 0;
    if (aGap !== bGap) return bGap - aGap;

    return a.localeCompare(b);
  });
}

async function runSyncLoop(
  db: DatabaseSync,
  jobId: string,
  initialCandidates: string[],
  syncMode: 'FULL_MARKET' | 'OPTIMIZED',
  targetCandleStart: string,
  includeShort: boolean,
  options: StartSyncOptions,
  ctrl: { cancelled: boolean; shutdown?: boolean }
): Promise<void> {
  let candidateIds = initialCandidates;
  const totalActiveNse = (
    db.prepare(`SELECT COUNT(*) as c FROM instruments WHERE exchange = 'NSE' AND is_non_equity = 0`).get() as {
      c: number;
    }
  ).c;
  if ((options.universeId === 'ALL_NSE_EQ' || syncMode === 'FULL_MARKET') && totalActiveNse < 100 && !ctrl.cancelled) {
    try {
      await providerManager.syncMarketSnapshot(db, 'NSE');
      if (!options.symbols || options.symbols.length === 0) {
        candidateIds = getUniverseInstrumentIds(db, options.universeId);
      }
    } catch {
      // Non-fatal: continue with cached instruments
    }
  }

  // Step 1: Sync Nifty 50 30M Benchmark once per cycle (shared across all evaluations)
  let benchmarkStatus = 'UNAVAILABLE';
  if (!ctrl.cancelled) {
    try {
      const benchRes = await providerManager.syncBenchmark30m(db, 'NIFTY50', {
        fullRebuild: Boolean(options.fullRebuild),
        targetCandleStart,
        includeShortenedClosingCandle: includeShort,
      });
      benchmarkStatus = benchRes.latestCandleStart
        ? `${benchRes.fromCache ? 'CACHED' : 'SYNCED'} (${benchRes.count} bars @ ${benchRes.latestCandleStart})`
        : 'UNAVAILABLE';
    } catch {
      const cachedBench = db
        .prepare(
          `SELECT COUNT(*) as c, MAX(candle_start) as latest FROM benchmark_market_candles WHERE symbol = 'NIFTY50' AND timeframe = '30m'`
        )
        .get() as { c: number; latest: string | null };
      benchmarkStatus = cachedBench.latest
        ? `CACHED (${cachedBench.c} bars @ ${cachedBench.latest})`
        : 'UNAVAILABLE';
    }
  }

  // Step 2: Determine symbols requiring 30M sync (watermark check prevents redundant API calls)
  const watermarkRows = db
    .prepare(
      `SELECT i.id, COALESCE(w.last_candle_start, i.latest_30m_candle) as last_candle, i.data_coverage_30m
       FROM instruments i
       LEFT JOIN sync_watermarks w ON w.instrument_id = i.id AND w.timeframe = '30m'`
    )
    .all() as Array<{ id: string; last_candle: string | null; data_coverage_30m: number }>;
  const wmMap = new Map(watermarkRows.map((r) => [r.id, r]));

  let toSyncIds = candidateIds;
  let alreadyFreshCount = 0;
  const totalUniverse = candidateIds.length;

  if (!options.fullRebuild && syncMode === 'OPTIMIZED') {
    toSyncIds = candidateIds.filter((id) => {
      const wm = wmMap.get(id);
      if (wm && wm.data_coverage_30m >= 210 && wm.last_candle && wm.last_candle >= targetCandleStart) {
        alreadyFreshCount++;
        return false;
      }
      return true;
    });
  }

  toSyncIds = prioritizeSyncCandidates(db, toSyncIds, wmMap);

  db.prepare(
    `UPDATE scan_jobs
     SET total_instruments = ?, processed_instruments = ?, succeeded_count = ?, benchmark_status = ?, message = ?
     WHERE id = ?`
  ).run(
    totalUniverse,
    alreadyFreshCount,
    alreadyFreshCount,
    benchmarkStatus,
    `30M Sync running (${toSyncIds.length} to fetch, ${alreadyFreshCount} already up-to-date via watermark)`,
    jobId
  );

  const adj =
    ((
      db.prepare(`SELECT value FROM app_settings WHERE key = 'adjustment_mode'`).get() as
        | { value: string }
        | undefined
    )?.value as AdjustmentMode) ?? 'TRADINGVIEW_ADJUSTED';

  let processed = alreadyFreshCount;
  let succeeded = alreadyFreshCount;
  let failed = 0;
  let skipped = 0;
  let rateLimitedStop = false;
  let consecutive429 = 0;
  let cursor = 0;

  const logError = db.prepare(`
    INSERT INTO scan_job_errors (scan_job_id, instrument_id, symbol, error_stage, error_message, retryable, created_at)
    VALUES (?, ?, ?, 'SYNC_30M', ?, 1, ?)
  `);

  const updateProgress = () => {
    db.prepare(
      `UPDATE scan_jobs SET processed_instruments = ?, succeeded_count = ?, failed_count = ?, incomplete_count = ? WHERE id = ?`
    ).run(processed, succeeded, failed, skipped, jobId);
    if (options.lockKey && options.lockJobId) {
      try {
        renewJobLock(db, options.lockKey, options.lockJobId);
      } catch {
        // non-fatal heartbeat
      }
    }
  };

  const concurrency = Math.max(1, Math.min(options.concurrency ?? 2, 3));

  async function worker(): Promise<void> {
    while (true) {
      if (ctrl.cancelled || ctrl.shutdown || rateLimitedStop) return;
      const idx = cursor++;
      if (idx >= toSyncIds.length) return;

      const instrumentId = toSyncIds[idx];
      const inst = db
        .prepare(`SELECT id, symbol, exchange, is_non_equity FROM instruments WHERE id = ?`)
        .get(instrumentId) as
        | { id: string; symbol: string; exchange: 'NSE' | 'BSE'; is_non_equity: number }
        | undefined;

      if (!inst || inst.is_non_equity) {
        skipped++;
        processed++;
        continue;
      }

      try {
        await providerManager.syncInstrument30m(db, {
          instrumentId: inst.id,
          symbol: inst.symbol,
          exchange: inst.exchange,
          adjustmentMode: adj,
          targetCandleStart,
          fullRebuild: options.fullRebuild,
          includeShortenedClosingCandle: includeShort,
        });
        succeeded++;
        consecutive429 = 0;
      } catch (err) {
        failed++;
        const msg = err instanceof Error ? err.message : '30M sync failed';
        logError.run(jobId, inst.id, inst.symbol, msg, new Date().toISOString());

        db.prepare(`
          INSERT INTO sync_watermarks (instrument_id, timeframe, status, last_error)
          VALUES (?, '30m', 'ERROR', ?)
          ON CONFLICT(instrument_id, timeframe) DO UPDATE SET
            status = 'ERROR', last_error = excluded.last_error
        `).run(inst.id, msg);

        if (err instanceof ProviderError && (err.code === 'HTTP_429' || err.code === 'RATE_LIMITED' || err.code === 'QUOTA_EXHAUSTED')) {
          consecutive429++;
          if (consecutive429 >= 3) {
            rateLimitedStop = true;
          }
        }
      }

      processed++;
      if (processed % 5 === 0) updateProgress();
      if (!ctrl.shutdown && !ctrl.cancelled) {
        await new Promise((r) => setTimeout(r, 120));
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    updateProgress();

    const status: ScanJob['status'] = ctrl.cancelled
      ? 'CANCELLED'
      : ctrl.shutdown || rateLimitedStop || failed > 0
        ? 'INCOMPLETE'
        : 'COMPLETED';

    const message = ctrl.cancelled
      ? 'Sync cancelled by user.'
      : ctrl.shutdown
        ? `Checkpointed cleanly during server shutdown (${succeeded}/${totalUniverse} 30M synced; resume will continue from watermarks).`
        : rateLimitedStop
          ? `Paused early due to provider rate-limit/429 cooldown (${succeeded}/${totalUniverse} 30M synced; existing cache preserved).`
          : `Completed 30M market sync: ${succeeded} up-to-date (${alreadyFreshCount} from watermark cache, ${
              succeeded - alreadyFreshCount
            } fetched), ${failed} failed.`;

    db.prepare(
      `UPDATE scan_jobs SET status = ?, completed_at = ?, message = ? WHERE id = ?`
    ).run(status, new Date().toISOString(), message, jobId);
  } catch (err) {
    db.prepare(
      `UPDATE scan_jobs SET status = 'FAILED', completed_at = ?, message = ? WHERE id = ?`
    ).run(new Date().toISOString(), err instanceof Error ? err.message : '30M Sync failed', jobId);
  } finally {
    syncControls.delete(jobId);
    if (activeSyncJobId === jobId) activeSyncJobId = null;
  }
}

/**
 * Initialize Historical Database:
 * - YAHOO_30M_WARMUP: fetches up to 58 days (~500 bars) of native NSE 30M data per symbol
 * - HF_MINUTE_30M: partition-aware HTTP Range streaming of `xxparthparekhxx/indian-stock-market-minute-data`
 *   aggregated into strict NSE 09:15-15:30 30M bars (enables 750+ bar full warmup + NIFTY50 30M benchmark)
 * - YAHOO_1H_WARMUP / HF_MINUTE_1H / HF_PARQUET_1D: retained isolated historical options
 */
export function startHistoricalInitJob(
  db: DatabaseSync,
  options: {
    mode: 'YAHOO_30M_WARMUP' | 'HF_MINUTE_30M' | 'YAHOO_1H_WARMUP' | 'HF_MINUTE_1H' | 'HF_PARQUET_1D';
    universeId?: string;
    years?: number[];
    lookbackDays?: number;
  }
): { id: string; mode: string; status: string } {
  const jobId = `hist_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const now = new Date().toISOString();
  const universeId = options.universeId ?? MARKET_CONFIG.defaultUniverse;
  const tf =
    options.mode === 'HF_PARQUET_1D'
      ? '1d'
      : options.mode === 'YAHOO_1H_WARMUP' || options.mode === 'HF_MINUTE_1H'
        ? '1h'
        : '30m';

  db.prepare(`
    INSERT INTO historical_import_jobs (id, source, timeframe, total_items, processed_items, candles_imported, status, started_at, updated_at, message)
    VALUES (?, ?, ?, 0, 0, 0, 'RUNNING', ?, ?, ?)
  `).run(jobId, options.mode, tf, now, now, 'Initializing historical download...');

  void (async () => {
    try {
      if (options.mode === 'HF_PARQUET_1D') {
        const years = options.years && options.years.length > 0 ? options.years : [2025, 2026];
        db.prepare(`UPDATE historical_import_jobs SET total_items = ?, updated_at = ? WHERE id = ?`).run(
          years.length,
          new Date().toISOString(),
          jobId
        );
        let processed = 0;
        let rowsTotal = 0;

        for (const yr of years) {
          const parsed = await fetchHuggingFaceDailyParquetYear(yr);
          const upsertInst = db.prepare(`
            INSERT OR IGNORE INTO instruments (id, symbol, company_name, exchange, series, is_non_equity, listing_status, updated_at)
            VALUES (?, ?, ?, 'NSE', 'EQ', 0, 'ACTIVE', ?)
          `);
          db.exec('BEGIN');
          try {
            for (const sym of parsed.symbols) {
              const nonEq = detectNonEquity(sym, 'EQ', sym);
              if (!nonEq) {
                upsertInst.run(`NSE:${sym}`, sym, sym, new Date().toISOString());
              }
            }
            db.exec('COMMIT');
          } catch (e) {
            db.exec('ROLLBACK');
            throw e;
          }

          for (let i = 0; i < parsed.candles.length; i += 5000) {
            providerManager.saveCandles(db, parsed.candles.slice(i, i + 5000));
          }
          rowsTotal += parsed.candles.length;
          processed++;
          const ts = new Date().toISOString();
          db.prepare(
            `UPDATE historical_import_jobs SET processed_items = ?, candles_imported = ?, updated_at = ?, message = ? WHERE id = ?`
          ).run(processed, rowsTotal, ts, `Imported ${yr} daily adjusted Parquet (${rowsTotal} 1D reference rows).`, jobId);
        }

        const doneTs = new Date().toISOString();
        db.prepare(
          `UPDATE historical_import_jobs SET status = 'COMPLETED', updated_at = ?, completed_at = ?, message = ? WHERE id = ?`
        ).run(
          doneTs,
          doneTs,
          `Completed 1D daily baseline import (${rowsTotal} daily reference rows; 30M scanner tables remain strictly isolated).`,
          jobId
        );
      } else if (options.mode === 'HF_MINUTE_30M' || options.mode === 'HF_MINUTE_1H') {
        const is30m = options.mode === 'HF_MINUTE_30M';
        syncStaticIndexMemberships(db);
        const ids = getUniverseInstrumentIds(db, universeId);
        const syms = ids.map((id) => id.split(':')[1]).filter(Boolean);
        const includeShort =
          (
            db.prepare(`SELECT value FROM app_settings WHERE key = 'include_shortened_closing_candle'`).get() as
              | { value: string }
              | undefined
          )?.value !== 'false';

        db.prepare(`UPDATE historical_import_jobs SET total_items = ?, updated_at = ? WHERE id = ?`).run(
          10,
          new Date().toISOString(),
          jobId
        );

        let totalImported = 0;
        const streamFn = is30m ? streamHuggingFaceMinuteShardsTo30m : streamHuggingFaceMinuteShardsTo1h;
        const summary = await streamFn({
          symbols: syms,
          includeNiftyBenchmark: true,
          lookbackDays: options.lookbackDays ?? (is30m ? 140 : 210),
          includeShortenedClosingCandle: includeShort,
          onBatch: ({ shardIndex, marketCandles, benchmarkCandles }) => {
            if (benchmarkCandles.length > 0) {
              providerManager.saveBenchmarkMarketCandles(db, benchmarkCandles);
              totalImported += benchmarkCandles.length;
            }
            if (marketCandles.length > 0) {
              providerManager.saveMarketCandles(db, marketCandles);
              totalImported += marketCandles.length;
            }
            db.prepare(
              `UPDATE historical_import_jobs SET processed_items = ?, candles_imported = ?, updated_at = ?, message = ? WHERE id = ?`
            ).run(
              shardIndex + 1,
              totalImported,
              new Date().toISOString(),
              `Streamed shard ${shardIndex + 1}/10 (${totalImported} NSE ${is30m ? '30M' : '1H'} candles rolled from Upstox minute archive).`,
              jobId
            );
          },
        });

        const doneTs = new Date().toISOString();
        db.prepare(
          `UPDATE historical_import_jobs SET status = 'COMPLETED', processed_items = ?, candles_imported = ?, updated_at = ?, completed_at = ?, message = ? WHERE id = ?`
        ).run(
          summary.shardsScanned,
          summary.marketCandlesCount + summary.benchmarkCandlesCount,
          doneTs,
          doneTs,
          `Completed bulk ${is30m ? '30M' : '1H'} rollup (${summary.marketCandlesCount} stock + ${summary.benchmarkCandlesCount} NIFTY50 bars from ${summary.rowGroupsRead} pruned row groups).`,
          jobId
        );
      } else {
        // YAHOO_30M_WARMUP (default) or YAHOO_1H_WARMUP
        const is30m = options.mode === 'YAHOO_30M_WARMUP';
        syncStaticIndexMemberships(db);
        const ids = getUniverseInstrumentIds(db, universeId);
        db.prepare(`UPDATE historical_import_jobs SET total_items = ?, updated_at = ? WHERE id = ?`).run(
          ids.length,
          new Date().toISOString(),
          jobId
        );

        try {
          if (is30m) {
            await providerManager.syncBenchmark30m(db, 'NIFTY50', { fullRebuild: true });
          } else {
            await providerManager.syncBenchmark1h(db, 'NIFTY50', { fullRebuild: true });
          }
        } catch {
          // Proceed even if benchmark hit cache
        }

        let processed = 0;
        let rowsTotal = 0;
        for (const id of ids) {
          const inst = db
            .prepare(`SELECT id, symbol, exchange, is_non_equity FROM instruments WHERE id = ?`)
            .get(id) as
            | { id: string; symbol: string; exchange: 'NSE' | 'BSE'; is_non_equity: number }
            | undefined;
          if (!inst || inst.is_non_equity) {
            processed++;
            continue;
          }
          try {
            const res = is30m
              ? await providerManager.syncInstrument30m(db, {
                  instrumentId: inst.id,
                  symbol: inst.symbol,
                  exchange: inst.exchange,
                  adjustmentMode: 'TRADINGVIEW_ADJUSTED',
                  fullRebuild: true,
                })
              : await providerManager.syncInstrument1h(db, {
                  instrumentId: inst.id,
                  symbol: inst.symbol,
                  exchange: inst.exchange,
                  adjustmentMode: 'TRADINGVIEW_ADJUSTED',
                  fullRebuild: true,
                });
            rowsTotal += res.candlesAdded;
          } catch (err) {
            if (err instanceof ProviderError && (err.code === 'HTTP_429' || err.code === 'RATE_LIMITED')) {
              const pauseTs = new Date().toISOString();
              db.prepare(
                `UPDATE historical_import_jobs SET status = 'INCOMPLETE', processed_items = ?, candles_imported = ?, updated_at = ?, completed_at = ?, message = ? WHERE id = ?`
              ).run(
                processed,
                rowsTotal,
                pauseTs,
                pauseTs,
                `Paused on Yahoo 429 cooldown after ${processed}/${ids.length} stocks (${rowsTotal} ${is30m ? '30M' : '1H'} bars saved).`,
                jobId
              );
              return;
            }
          }
          processed++;
          if (processed % 3 === 0 || processed === ids.length) {
            db.prepare(
              `UPDATE historical_import_jobs SET processed_items = ?, candles_imported = ?, updated_at = ?, message = ? WHERE id = ?`
            ).run(
              processed,
              rowsTotal,
              new Date().toISOString(),
              `Warmup ${is30m ? '30M' : '1H'} import: ${processed}/${ids.length} stocks (${rowsTotal} bars).`,
              jobId
            );
          }
          await new Promise((r) => setTimeout(r, 150));
        }

        const doneTs = new Date().toISOString();
        db.prepare(
          `UPDATE historical_import_jobs SET status = 'COMPLETED', processed_items = ?, candles_imported = ?, updated_at = ?, completed_at = ?, message = ? WHERE id = ?`
        ).run(
          processed,
          rowsTotal,
          doneTs,
          doneTs,
          `Completed ${is30m ? '30M' : '1H'} historical warmup for ${processed} instruments (${rowsTotal} candles cached).`,
          jobId
        );
      }
    } catch (err) {
      const errTs = new Date().toISOString();
      db.prepare(
        `UPDATE historical_import_jobs SET status = 'FAILED', updated_at = ?, completed_at = ?, message = ? WHERE id = ?`
      ).run(errTs, errTs, err instanceof Error ? err.message : 'Historical import failed', jobId);
    }
  })();

  return { id: jobId, mode: options.mode, status: 'RUNNING' };
}
