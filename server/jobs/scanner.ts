import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { MARKET_CONFIG } from '../config/market.ts';
import { getLatestIndicatorConfig, getLatestRankingConfig } from '../database/db.ts';
import { evaluateAndScoreStock } from '../quant/ranking/scorer.ts';
import type {
  AdjustmentMode,
  BenchmarkCandle,
  Instrument,
  MarketCandle,
  ScanJob,
  StockRankingRecord,
} from '../types.ts';
import { getUniverseInstrumentIds, syncStaticIndexMemberships } from '../universe/universes.ts';
import { getLatestCompleted30mCandle } from './calendar.ts';

interface ActiveJobControl {
  paused: boolean;
  cancelled: boolean;
  shutdown?: boolean;
}

const activeControls = new Map<string, ActiveJobControl>();
const activeScanPromises = new Map<string, Promise<void>>();
let scanShutdownRequested = false;

export function isScanRunning(): boolean {
  return activeControls.size > 0;
}

export function requestScanShutdown(): void {
  scanShutdownRequested = true;
  for (const ctrl of activeControls.values()) {
    ctrl.shutdown = true;
    ctrl.paused = false;
  }
}

export async function waitForActiveScansToCheckpoint(maxMs = 4000): Promise<void> {
  if (activeScanPromises.size === 0) return;
  await Promise.race([
    Promise.allSettled(Array.from(activeScanPromises.values())),
    new Promise<void>((resolve) => setTimeout(resolve, maxMs)),
  ]);
}

export function getScanJob(db: DatabaseSync, jobId: string): ScanJob | null {
  const r = db.prepare('SELECT * FROM scan_jobs WHERE id = ?').get(jobId) as Record<string, unknown> | undefined;
  if (!r) return null;
  return {
    id: String(r.id),
    jobType: (r.job_type as ScanJob['jobType']) ?? 'SCAN',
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

export function pauseScanJob(db: DatabaseSync, jobId: string): boolean {
  const ctrl = activeControls.get(jobId);
  if (!ctrl) return false;
  ctrl.paused = true;
  db.prepare(`UPDATE scan_jobs SET status = 'PAUSED', message = 'Paused by user' WHERE id = ?`).run(jobId);
  return true;
}

export function resumeScanJob(db: DatabaseSync, jobId: string): boolean {
  const ctrl = activeControls.get(jobId);
  if (!ctrl) return false;
  ctrl.paused = false;
  db.prepare(`UPDATE scan_jobs SET status = 'RUNNING', message = 'Resumed scan' WHERE id = ?`).run(jobId);
  return true;
}

export function cancelScanJob(db: DatabaseSync, jobId: string): boolean {
  const ctrl = activeControls.get(jobId);
  if (ctrl) {
    ctrl.cancelled = true;
    ctrl.paused = false;
  }
  db.prepare(
    `UPDATE scan_jobs SET status = 'CANCELLED', completed_at = ?, message = 'Cancelled by user' WHERE id = ? AND status IN ('PENDING', 'RUNNING', 'PAUSED')`
  ).run(new Date().toISOString(), jobId);
  return true;
}

export interface StartScanOptions {
  universeId: string;
  onlyFailedFromJobId?: string;
  background?: boolean;
  idempotencyKey?: string;
}

/**
 * Process B — Run Stock Scan (ZERO EXTERNAL API REQUESTS).
 * Evaluates all cached 30M market_candles strictly against cached 30M benchmark_market_candles.
 */
export async function startMarketScanJob(
  db: DatabaseSync,
  options: StartScanOptions
): Promise<ScanJob> {
  syncStaticIndexMemberships(db);

  const jobId = `scan_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const now = new Date().toISOString();
  const includeShort =
    (
      db.prepare(`SELECT value FROM app_settings WHERE key = 'include_shortened_closing_candle'`).get() as
        | { value: string }
        | undefined
    )?.value !== 'false';

  const latestExpectedSlot = getLatestCompleted30mCandle(new Date(), includeShort);

  const benchMeta = db
    .prepare(
      `SELECT COUNT(*) as c, MAX(candle_start) as latest, MAX(session_date) as d
       FROM benchmark_market_candles WHERE symbol = 'NIFTY50' AND timeframe = '30m'`
    )
    .get() as { c: number; latest: string | null; d: string | null };

  const benchmarkStatus = benchMeta.latest
    ? `READY (${benchMeta.c} 30M bars @ ${benchMeta.latest})`
    : 'UNAVAILABLE (sync market data first)';

  let instrumentIds: string[];
  if (options.onlyFailedFromJobId) {
    const failedRows = db
      .prepare(
        `SELECT DISTINCT instrument_id FROM (
           SELECT instrument_id FROM scan_job_errors WHERE scan_job_id = ?
           UNION
           SELECT instrument_id FROM hourly_rankings WHERE scan_job_id = ? AND directional_classification = 'INCOMPLETE'
         )`
      )
      .all(options.onlyFailedFromJobId, options.onlyFailedFromJobId) as Array<{ instrument_id: string }>;
    instrumentIds = failedRows.map((r) => r.instrument_id);
  } else {
    instrumentIds = getUniverseInstrumentIds(db, options.universeId);
  }

  const effectiveCandleStart = benchMeta.latest ?? latestExpectedSlot.candleStart;
  const effectiveSessionDate = benchMeta.d ?? latestExpectedSlot.sessionDate;

  db.prepare(`
    INSERT INTO scan_jobs (
      id, job_type, timeframe, candle_start, universe_id, session_date, status,
      total_instruments, processed_instruments, succeeded_count, excluded_count,
      incomplete_count, failed_count, bullish_qualified_count, bearish_qualified_count,
      active_provider, benchmark_status, started_at, message, idempotency_key
    ) VALUES (?, 'SCAN', '30m', ?, ?, ?, 'RUNNING', ?, 0, 0, 0, 0, 0, 0, 0, 'LOCAL_DB_30M', ?, ?, ?, ?)
  `).run(
    jobId,
    effectiveCandleStart,
    options.universeId,
    effectiveSessionDate,
    instrumentIds.length,
    benchmarkStatus,
    now,
    'Evaluating local 30M database (zero external API requests)',
    options.idempotencyKey ?? null
  );

  const ctrl: ActiveJobControl = { paused: false, cancelled: false, shutdown: scanShutdownRequested };
  activeControls.set(jobId, ctrl);

  const runPromise = executeLocal30mScan(
    db,
    jobId,
    instrumentIds,
    effectiveCandleStart,
    effectiveSessionDate,
    includeShort,
    ctrl,
    Boolean(options.background)
  )
    .catch((err) => {
      console.error(`Background 30M scan job ${jobId} failed:`, err);
      try {
        db.prepare(`UPDATE scan_jobs SET status = 'FAILED', completed_at = ?, message = ? WHERE id = ?`).run(
          new Date().toISOString(),
          err instanceof Error ? err.message : '30M Scan failed',
          jobId
        );
      } catch {
        // ignore
      } finally {
        activeControls.delete(jobId);
      }
    })
    .finally(() => {
      activeScanPromises.delete(jobId);
    });

  activeScanPromises.set(jobId, runPromise);

  if (!options.background) {
    await runPromise;
  }

  return getScanJob(db, jobId)!;
}

export const CALC_ENGINE_VERSION = MARKET_CONFIG.engineVersion;
const MAX_SCAN_LOOKBACK_BARS = 1000;
const SCAN_CHUNK_SIZE = 20;

async function executeLocal30mScan(
  db: DatabaseSync,
  jobId: string,
  instrumentIds: string[],
  targetCandleStart: string,
  fallbackSessionDate: string,
  includeShortenedClosingCandle: boolean,
  ctrl: ActiveJobControl,
  yieldBetweenChunks: boolean
): Promise<void> {
  const startedMs = Date.now();
  const indConfig = getLatestIndicatorConfig(db);
  const rankConfig = getLatestRankingConfig(db);
  const adjSetting = db
    .prepare(`SELECT value FROM app_settings WHERE key = 'adjustment_mode'`)
    .get() as { value: string } | undefined;
  const adjustmentMode = (adjSetting?.value ?? 'TRADINGVIEW_ADJUSTED') as AdjustmentMode;

  const nowIso = new Date().toISOString();

  // Load bounded 30M benchmark once per scan (latest 1000 completed 30M bars)
  const durationClause = includeShortenedClosingCandle ? '' : 'AND duration_minutes >= 30';
  const benchRowsDesc = db
    .prepare(
      `SELECT symbol, exchange, timeframe, candle_start, candle_end, duration_minutes, session_date,
              open, high, low, close, volume, source, source_interval, is_session_partial, is_final, fetched_at
       FROM benchmark_market_candles
       WHERE symbol = ? AND timeframe = '30m' AND candle_end <= ? ${durationClause}
       ORDER BY candle_start DESC
       LIMIT ?`
    )
    .all(indConfig.mansfield.benchmarkSymbol, nowIso, MAX_SCAN_LOOKBACK_BARS) as Array<Record<string, unknown>>;
  const benchRows = benchRowsDesc.reverse();

  const benchmarkCandles: BenchmarkCandle[] = benchRows.map((b) => ({
    symbol: String(b.symbol),
    exchange: String(b.exchange),
    timeframe: '30m',
    candleStart: String(b.candle_start),
    candleEnd: String(b.candle_end),
    durationMinutes: Number(b.duration_minutes),
    sessionDate: String(b.session_date),
    open: Number(b.open),
    high: Number(b.high),
    low: Number(b.low),
    close: Number(b.close),
    volume: Number(b.volume),
    source: String(b.source),
    sourceInterval: b.source_interval ? String(b.source_interval) : '30m',
    isSessionPartial: Boolean(b.is_session_partial),
    isFinal: Boolean(b.is_final),
    fetchedAt: String(b.fetched_at),
  }));

  const latestBenchCandleStart =
    benchmarkCandles.length > 0 ? benchmarkCandles[benchmarkCandles.length - 1].candleStart! : null;
  const benchmarkRev = `${benchmarkCandles.length}:${latestBenchCandleStart ?? 'NONE'}:${
    benchmarkCandles.length > 0 ? benchmarkCandles[benchmarkCandles.length - 1].close : 0
  }`;

  const commonCandleStart = latestBenchCandleStart
    ? latestBenchCandleStart < targetCandleStart
      ? latestBenchCandleStart
      : targetCandleStart
    : targetCandleStart;

  // Batch load all requested instruments in ONE query (eliminates N+1)
  const instrumentMap = new Map<string, Instrument>();
  if (instrumentIds.length > 0) {
    const chunkSize = 400;
    for (let i = 0; i < instrumentIds.length; i += chunkSize) {
      const slice = instrumentIds.slice(i, i + chunkSize);
      const placeholders = slice.map(() => '?').join(',');
      const instRows = db
        .prepare(`SELECT * FROM instruments WHERE id IN (${placeholders})`)
        .all(...slice) as Array<Record<string, unknown>>;
      for (const instRow of instRows) {
        const id = String(instRow.id);
        instrumentMap.set(id, {
          id,
          symbol: String(instRow.symbol),
          companyName: String(instRow.company_name),
          exchange: (instRow.exchange as 'NSE' | 'BSE') ?? 'NSE',
          isin: instRow.isin ? String(instRow.isin) : null,
          series: String(instRow.series),
          sector: instRow.sector ? String(instRow.sector) : null,
          isNonEquity: Boolean(instRow.is_non_equity),
          listingStatus: (instRow.listing_status as Instrument['listingStatus']) ?? 'ACTIVE',
          dataCoverageDays: Number(instRow.data_coverage_days ?? 0),
          dataCoverage1h: Number(instRow.data_coverage_1h ?? 0),
          dataCoverage30m: Number(instRow.data_coverage_30m ?? 0),
          latestSessionDate: instRow.latest_session_date ? String(instRow.latest_session_date) : null,
          latest1hCandle: instRow.latest_1h_candle ? String(instRow.latest_1h_candle) : null,
          latest30mCandle: instRow.latest_30m_candle ? String(instRow.latest_30m_candle) : null,
          latestClose: instRow.latest_close !== null ? Number(instRow.latest_close) : null,
          prevClose: instRow.prev_close !== null ? Number(instRow.prev_close) : null,
          latest1hClose: instRow.latest_1h_close !== null ? Number(instRow.latest_1h_close) : null,
          prev1hClose: instRow.prev_1h_close !== null ? Number(instRow.prev_1h_close) : null,
          latest30mClose: instRow.latest_30m_close !== null ? Number(instRow.latest_30m_close) : null,
          prev30mClose: instRow.prev_30m_close !== null ? Number(instRow.prev_30m_close) : null,
          avgTradedValue20d: instRow.avg_traded_value_20d !== null ? Number(instRow.avg_traded_value_20d) : null,
          primarySource: instRow.primary_source ? String(instRow.primary_source) : null,
        });
      }
    }
  }

  const selectCachedRanking = db.prepare(`
    SELECT payload_json, data_rev, benchmark_rev, engine_version
    FROM hourly_rankings
    WHERE timeframe = '30m' AND candle_start = ? AND instrument_id = ?
      AND indicator_config_version = ? AND ranking_config_version = ?
    LIMIT 1
  `);

  const upsertRanking = db.prepare(`
    INSERT INTO hourly_rankings (
      scan_job_id, timeframe, candle_start, candle_end, session_date, instrument_id, symbol,
      directional_classification, category, bullish_score, bearish_score, opportunity_score,
      net_directional_score, bullish_agreement_count, bearish_agreement_count, classification,
      lifecycle, signal_freshness, latest_signal, signal_age, setup_type, has_fresh_entry,
      data_quality_status, data_quality_class, warmup_confidence, bars_evaluated,
      is_stale_candle, exclusion_reason, indicator_config_version, ranking_config_version,
      data_rev, benchmark_rev, engine_version, payload_json
    ) VALUES (?, '30m', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(timeframe, candle_start, instrument_id, indicator_config_version, ranking_config_version) DO UPDATE SET
      scan_job_id = excluded.scan_job_id,
      candle_end = excluded.candle_end,
      directional_classification = excluded.directional_classification,
      category = excluded.category,
      bullish_score = excluded.bullish_score,
      bearish_score = excluded.bearish_score,
      opportunity_score = excluded.opportunity_score,
      net_directional_score = excluded.net_directional_score,
      bullish_agreement_count = excluded.bullish_agreement_count,
      bearish_agreement_count = excluded.bearish_agreement_count,
      classification = excluded.classification,
      lifecycle = excluded.lifecycle,
      signal_freshness = excluded.signal_freshness,
      latest_signal = excluded.latest_signal,
      signal_age = excluded.signal_age,
      setup_type = excluded.setup_type,
      has_fresh_entry = excluded.has_fresh_entry,
      data_quality_status = excluded.data_quality_status,
      data_quality_class = excluded.data_quality_class,
      warmup_confidence = excluded.warmup_confidence,
      bars_evaluated = excluded.bars_evaluated,
      is_stale_candle = excluded.is_stale_candle,
      exclusion_reason = excluded.exclusion_reason,
      data_rev = excluded.data_rev,
      benchmark_rev = excluded.benchmark_rev,
      engine_version = excluded.engine_version,
      payload_json = excluded.payload_json
  `);

  const upsertIndResult = db.prepare(`
    INSERT INTO hourly_indicator_results (
      timeframe, candle_start, session_date, instrument_id, indicator_id, indicator_config_version,
      direction, event, event_date, signal_age, strength, is_valid, result_json
    ) VALUES ('30m', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(timeframe, candle_start, instrument_id, indicator_id, indicator_config_version) DO UPDATE SET
      direction = excluded.direction,
      event = excluded.event,
      event_date = excluded.event_date,
      signal_age = excluded.signal_age,
      strength = excluded.strength,
      is_valid = excluded.is_valid,
      result_json = excluded.result_json
  `);

  // Bounded lookback read (latest MAX_SCAN_LOOKBACK_BARS completed 30M bars)
  const selectCandlesPrimary = db.prepare(
    `SELECT * FROM market_candles
     WHERE instrument_id = ? AND timeframe = '30m' AND adjustment_mode = ?
       AND candle_start <= ? AND candle_end <= ? ${durationClause}
     ORDER BY candle_start DESC
     LIMIT ?`
  );
  const selectCandlesRaw = db.prepare(
    `SELECT * FROM market_candles
     WHERE instrument_id = ? AND timeframe = '30m' AND adjustment_mode = 'RAW'
       AND candle_start <= ? AND candle_end <= ? ${durationClause}
     ORDER BY candle_start DESC
     LIMIT ?`
  );

  let processed = 0;
  let succeeded = 0;
  let excluded = 0;
  let incomplete = 0;
  let failed = 0;
  let bullishCount = 0;
  let bearishCount = 0;
  let neutralCount = 0;
  let staleCount = 0;
  let cacheHits = 0;

  const updateChunkProgress = db.prepare(`
    UPDATE scan_jobs
    SET processed_instruments = ?, succeeded_count = ?, excluded_count = ?,
        incomplete_count = ?, failed_count = ?, bullish_qualified_count = ?, bearish_qualified_count = ?
    WHERE id = ?
  `);

  try {
    for (let offset = 0; offset < instrumentIds.length; offset += SCAN_CHUNK_SIZE) {
      if (ctrl.cancelled || ctrl.shutdown) break;
      while (ctrl.paused && !ctrl.cancelled && !ctrl.shutdown) {
        await new Promise((r) => setTimeout(r, 250));
      }
      if (ctrl.cancelled || ctrl.shutdown) break;

      const chunk = instrumentIds.slice(offset, offset + SCAN_CHUNK_SIZE);
      db.exec('BEGIN');
      try {
        for (const instrumentId of chunk) {
          if (ctrl.cancelled || ctrl.shutdown) break;

          const instrument = instrumentMap.get(instrumentId);
          if (!instrument) {
            failed++;
            processed++;
            continue;
          }

          let rowsDesc = selectCandlesPrimary.all(
            instrument.id,
            adjustmentMode,
            commonCandleStart,
            nowIso,
            MAX_SCAN_LOOKBACK_BARS
          ) as Array<Record<string, unknown>>;
          if (rowsDesc.length === 0 && adjustmentMode !== 'RAW') {
            rowsDesc = selectCandlesRaw.all(
              instrument.id,
              commonCandleStart,
              nowIso,
              MAX_SCAN_LOOKBACK_BARS
            ) as Array<Record<string, unknown>>;
          }
          const rows = rowsDesc.reverse();

          const evalCandles: MarketCandle[] = rows.map((r) => ({
            instrumentId: String(r.instrument_id),
            symbol: String(r.symbol),
            exchange: String(r.exchange),
            timeframe: '30m',
            candleStart: String(r.candle_start),
            candleEnd: String(r.candle_end),
            durationMinutes: Number(r.duration_minutes),
            sessionDate: String(r.session_date),
            open: Number(r.open),
            high: Number(r.high),
            low: Number(r.low),
            close: Number(r.close),
            volume: Number(r.volume),
            source: String(r.source),
            sourceInterval: r.source_interval ? String(r.source_interval) : '30m',
            isSessionPartial: Boolean(r.is_session_partial),
            dataQuality: r.data_quality ? String(r.data_quality) : 'VALID_SINGLE_SOURCE',
            adjustmentMode: String(r.adjustment_mode),
            isFinal: Boolean(r.is_final),
            fetchedAt: String(r.fetched_at),
          }));

          const stockLatest = evalCandles.length > 0 ? evalCandles[evalCandles.length - 1] : null;
          const stockLatestCandleStart = stockLatest?.candleStart ?? null;
          const isStaleCandle =
            Boolean(stockLatestCandleStart) && stockLatestCandleStart! < commonCandleStart;

          const storedCandleStart = stockLatestCandleStart ?? commonCandleStart;
          const storedCandleEnd = stockLatest?.candleEnd ?? commonCandleStart;
          const storedSessionDate = stockLatest?.sessionDate ?? fallbackSessionDate;
          const dataRev = `${evalCandles.length}:${stockLatestCandleStart ?? 'NONE'}:${stockLatest?.close ?? 0}:${
            stockLatest?.volume ?? 0
          }:${stockLatest?.fetchedAt ?? ''}:${isStaleCandle ? 1 : 0}`;

          try {
            let result: StockRankingRecord | null = null;
            let usedCache = false;

            // Deterministic cache lookup when inputs, benchmark, config versions, and engine version match
            if (evalCandles.length > 0) {
              const cached = selectCachedRanking.get(
                storedCandleStart,
                instrument.id,
                indConfig.version,
                rankConfig.version
              ) as
                | {
                    payload_json: string;
                    data_rev: string | null;
                    benchmark_rev: string | null;
                    engine_version: string | null;
                  }
                | undefined;

              if (
                cached &&
                cached.data_rev === dataRev &&
                cached.benchmark_rev === benchmarkRev &&
                cached.engine_version === CALC_ENGINE_VERSION
              ) {
                result = JSON.parse(cached.payload_json) as StockRankingRecord;
                result.isStaleCandle = isStaleCandle;
                usedCache = true;
                cacheHits++;
              }
            }

            if (!result) {
              result = evaluateAndScoreStock(
                instrument,
                evalCandles,
                benchmarkCandles,
                indConfig,
                rankConfig,
                false,
                { expectedTimeframe: '30m', isStaleCandle }
              );
            }

            const dirClass = result.directionalClassification ?? 'INCOMPLETE';

            upsertRanking.run(
              jobId,
              storedCandleStart,
              storedCandleEnd,
              storedSessionDate,
              instrument.id,
              instrument.symbol,
              dirClass,
              result.category,
              result.bullishScore,
              result.bearishScore,
              result.opportunityScore ?? null,
              result.netDirectionalScore ?? null,
              result.bullishAgreementCount,
              result.bearishAgreementCount,
              result.classification,
              result.lifecycle,
              result.signalFreshness ?? null,
              result.latestSignal,
              result.signalAge,
              result.setupType,
              result.hasFreshEntry ? 1 : 0,
              result.dataQualityStatus,
              result.dataQualityClass ?? null,
              result.warmupConfidence ?? 'INSUFFICIENT',
              result.barsEvaluated ?? evalCandles.length,
              isStaleCandle ? 1 : 0,
              result.exclusionReason,
              indConfig.version,
              rankConfig.version,
              dataRev,
              benchmarkRev,
              CALC_ENGINE_VERSION,
              JSON.stringify(result)
            );

            if (!usedCache) {
              for (const ev of Object.values(result.evaluations)) {
                upsertIndResult.run(
                  storedCandleStart,
                  storedSessionDate,
                  instrument.id,
                  ev.indicatorId,
                  indConfig.version,
                  ev.direction,
                  ev.event,
                  ev.eventDate,
                  ev.signalAge,
                  ev.strength,
                  ev.isValid ? 1 : 0,
                  JSON.stringify(ev)
                );
              }
            }

            if (isStaleCandle) staleCount++;
            if (dirClass === 'EXCLUDED') excluded++;
            else if (dirClass === 'INCOMPLETE') incomplete++;
            else {
              succeeded++;
              if (dirClass === 'BULLISH') bullishCount++;
              else if (dirClass === 'BEARISH') bearishCount++;
              else neutralCount++;
            }
          } catch (err) {
            failed++;
            db.prepare(
              `INSERT INTO scan_job_errors (scan_job_id, instrument_id, symbol, error_stage, error_message, retryable, created_at)
               VALUES (?, ?, ?, 'EVAL_30M', ?, 0, ?)`
            ).run(
              jobId,
              instrument.id,
              instrument.symbol,
              err instanceof Error ? err.message : '30M Evaluation error',
              new Date().toISOString()
            );
          }

          processed++;
        }
        db.exec('COMMIT');
      } catch (chunkErr) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw chunkErr;
      }

      updateChunkProgress.run(
        processed,
        succeeded,
        excluded,
        incomplete,
        failed,
        bullishCount,
        bearishCount,
        jobId
      );

      if (yieldBetweenChunks && offset + SCAN_CHUNK_SIZE < instrumentIds.length) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }

    const elapsedMs = Date.now() - startedMs;
    const finalStatus: ScanJob['status'] = ctrl.cancelled
      ? 'CANCELLED'
      : ctrl.shutdown || failed > 0
        ? 'INCOMPLETE'
        : 'COMPLETED';

    const msg = ctrl.cancelled
      ? 'Scan cancelled by user.'
      : ctrl.shutdown
        ? `Scan checkpointed cleanly during server shutdown (${processed}/${instrumentIds.length} evaluated).`
        : `30M DB Scan complete in ${elapsedMs}ms (${succeeded} ranked: ${bullishCount} bullish, ${bearishCount} bearish, ${neutralCount} neutral; ${incomplete} incomplete, ${excluded} excluded; ${cacheHits} cache hits${
            staleCount > 0 ? `, ${staleCount} lagging latest candle` : ''
          }). Zero external API calls.`;

    db.prepare(`
      UPDATE scan_jobs SET
        candle_start = ?, session_date = ?, status = ?, processed_instruments = ?,
        succeeded_count = ?, excluded_count = ?, incomplete_count = ?, failed_count = ?,
        bullish_qualified_count = ?, bearish_qualified_count = ?, completed_at = ?, message = ?
      WHERE id = ?
    `).run(
      commonCandleStart,
      fallbackSessionDate,
      finalStatus,
      processed,
      succeeded,
      excluded,
      incomplete,
      failed,
      bullishCount,
      bearishCount,
      new Date().toISOString(),
      msg,
      jobId
    );
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    db.prepare(
      `UPDATE scan_jobs SET status = 'FAILED', completed_at = ?, message = ? WHERE id = ?`
    ).run(new Date().toISOString(), err instanceof Error ? err.message : '30M Scan failed', jobId);
  } finally {
    activeControls.delete(jobId);
  }
}
