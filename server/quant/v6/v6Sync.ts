/**
 * MarketLens V6 — Multi-Timeframe Data Synchronization Service (Process A)
 *
 * Syncs:
 *  - Benchmark daily history (3+ years for 52-week Mansfield RS & OAT Minervini): NIFTY500 (^CRSLDX) + NIFTY50 (^NSEI)
 *  - Equity daily history (3+ years, ~740 trading days -> ~150 weekly bars) for universe/selected symbols
 *  - Equity 30M intraday history (which deterministically builds canonical 2H candles via aggregate30mToNse2h)
 *
 * Respects provider rate limits, never fabricates candles, and records authoritative per-timeframe watermarks.
 */

import type { DatabaseSync } from 'node:sqlite';
import { providerManager } from '../../providers/manager.ts';
import type { AdjustmentMode } from '../../types.ts';
import { getUniverseInstrumentIds } from '../../universe/universes.ts';

export interface MultiTimeframeSyncResult {
  syncedAt: string;
  benchmarks: Record<string, { bars: number; latestDate: string | null; error: string | null }>;
  dailySynced: number;
  dailySkippedFresh: number;
  dailyFailed: number;
  intraday30mSynced: number;
  intraday30mFailed: number;
  errors: Array<{ symbol: string; stage: string; message: string }>;
}

function getDateDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86400 * 1000).toISOString().slice(0, 10);
}

export async function syncV6MultiTimeframeData(
  db: DatabaseSync,
  options?: {
    universeId?: string;
    symbols?: string[];
    includeDaily?: boolean;
    include30m?: boolean;
    maxSymbols?: number;
    concurrency?: number;
    forceRefreshDaily?: boolean;
  }
): Promise<MultiTimeframeSyncResult> {
  const syncedAt = new Date().toISOString();
  const includeDaily = options?.includeDaily ?? true;
  const include30m = options?.include30m ?? true;
  const concurrency = Math.max(1, Math.min(options?.concurrency ?? 3, 5));
  const adjustmentMode =
    ((
      db.prepare(`SELECT value FROM app_settings WHERE key = 'adjustment_mode'`).get() as
        | { value: string }
        | undefined
    )?.value as AdjustmentMode | undefined) ?? 'TRADINGVIEW_ADJUSTED';

  const todayStr = new Date().toISOString().slice(0, 10);
  const from3y = getDateDaysAgo(1120); // ~3 years for >740 daily bars / >150 weekly bars

  const result: MultiTimeframeSyncResult = {
    syncedAt,
    benchmarks: {},
    dailySynced: 0,
    dailySkippedFresh: 0,
    dailyFailed: 0,
    intraday30mSynced: 0,
    intraday30mFailed: 0,
    errors: [],
  };

  // 1. Sync NIFTY500 (^CRSLDX) and NIFTY50 (^NSEI) daily benchmarks (fetched once and shared!)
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
      const candles = await providerManager.yahoo.fetchBenchmarkHistory({
        benchmarkSymbol: benchSym,
        from: from3y,
        to: todayStr,
      });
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
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      }
      result.benchmarks[benchSym] = {
        bars: candles.length,
        latestDate: candles.length > 0 ? candles[candles.length - 1].sessionDate : null,
        error: null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      result.benchmarks[benchSym] = { bars: 0, latestDate: null, error: msg };
      result.errors.push({ symbol: benchSym, stage: 'BENCHMARK_DAILY', message: msg });
    }
  }

  // Also refresh NIFTY50 30m benchmark
  if (include30m) {
    try {
      const toMs = Date.now();
      const fromMs = toMs - 58 * 86400 * 1000;
      const bench30m = await providerManager.yahoo.fetchBenchmarkHistory30m({
        benchmarkSymbol: 'NIFTY50',
        fromMs,
        toMs,
      });
      if (bench30m.length > 0) {
        const upsertBench30m = db.prepare(`
          INSERT INTO benchmark_market_candles (
            symbol, exchange, timeframe, candle_start, candle_end, session_date,
            duration_minutes, open, high, low, close, volume, source, source_interval,
            is_session_partial, is_final, fetched_at
          ) VALUES (?, ?, '30m', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(symbol, timeframe, candle_start) DO UPDATE SET
            open = excluded.open, high = excluded.high, low = excluded.low,
            close = excluded.close, volume = excluded.volume, fetched_at = excluded.fetched_at
        `);
        db.exec('BEGIN');
        try {
          for (const c of bench30m) {
            upsertBench30m.run(
              'NIFTY50',
              'NSE',
              c.candleStart ?? `${c.sessionDate}T03:45:00.000Z`,
              c.candleEnd ?? `${c.sessionDate}T04:15:00.000Z`,
              c.sessionDate,
              c.durationMinutes ?? 30,
              c.open,
              c.high,
              c.low,
              c.close,
              c.volume,
              c.source,
              c.sourceInterval ?? '30m',
              c.isSessionPartial ? 1 : 0,
              c.isFinal ? 1 : 0,
              c.fetchedAt
            );
          }
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      }
    } catch (err) {
      result.errors.push({
        symbol: 'NIFTY50',
        stage: 'BENCHMARK_30M',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 2. Resolve target instruments
  let targetIds: string[];
  if (options?.symbols && options.symbols.length > 0) {
    targetIds = options.symbols.map((s) => `NSE:${s.trim().toUpperCase()}`);
    const upsertInst = db.prepare(
      `INSERT OR IGNORE INTO instruments (id, symbol, company_name, exchange, series, is_non_equity, listing_status, updated_at)
       VALUES (?, ?, ?, 'NSE', 'EQ', 0, 'ACTIVE', ?)`
    );
    for (const id of targetIds) {
      const sym = id.split(':')[1];
      upsertInst.run(id, sym, sym, syncedAt);
    }
  } else {
    targetIds = getUniverseInstrumentIds(db, (options?.universeId ?? 'NIFTY_500').trim().toUpperCase());
  }

  if (options?.maxSymbols && options.maxSymbols > 0 && targetIds.length > options.maxSymbols) {
    targetIds = targetIds.slice(0, options.maxSymbols);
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

  const checkDailyCoverage = db.prepare(
    `SELECT COUNT(*) as c, MAX(session_date) as latest FROM daily_candles WHERE instrument_id = ? AND adjustment_mode = ?`
  );

  // Process in bounded concurrency chunks
  let cursor = 0;
  const worker = async () => {
    while (cursor < targetIds.length) {
      const idx = cursor++;
      const instrumentId = targetIds[idx];
      const symbol = instrumentId.includes(':') ? instrumentId.split(':')[1] : instrumentId;

      if (includeDaily) {
        const cov = checkDailyCoverage.get(instrumentId, adjustmentMode) as {
          c: number;
          latest: string | null;
        };
        const needsFull = !cov || cov.c < 260;
        const alreadyFresh = !options?.forceRefreshDaily && cov && cov.c >= 260 && cov.latest && cov.latest >= todayStr;

        if (alreadyFresh) {
          result.dailySkippedFresh++;
        } else {
          try {
            const fromDate = needsFull ? from3y : getDateDaysAgo(20);
            const candles = await providerManager.yahoo.fetchHistoricalDaily({
              symbol,
              exchange: 'NSE',
              from: fromDate,
              to: todayStr,
              adjustmentMode,
            });
            if (candles.length > 0) {
              db.exec('BEGIN');
              try {
                for (const c of candles) {
                  upsertDaily.run(
                    instrumentId,
                    symbol,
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
                const last = candles[candles.length - 1];
                const prev = candles.length > 1 ? candles[candles.length - 2] : null;
                db.prepare(
                  `UPDATE instruments
                   SET latest_session_date = ?, latest_close = ?, prev_close = COALESCE(?, prev_close),
                       data_coverage_days = (SELECT COUNT(*) FROM daily_candles WHERE instrument_id = ? AND adjustment_mode = ?),
                       primary_source = 'YAHOO', updated_at = ?
                   WHERE id = ?`
                ).run(last.sessionDate, last.close, prev?.close ?? null, instrumentId, adjustmentMode, syncedAt, instrumentId);
                db.exec('COMMIT');
              } catch (err) {
                db.exec('ROLLBACK');
                throw err;
              }
              result.dailySynced++;
            } else {
              result.dailyFailed++;
            }
          } catch (err) {
            result.dailyFailed++;
            result.errors.push({
              symbol,
              stage: 'DAILY',
              message: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }

      if (include30m) {
        try {
          const toMs = Date.now();
          const fromMs = toMs - 58 * 86400 * 1000;
          const candles = await providerManager.yahoo.fetchHistorical30m({
            symbol,
            exchange: 'NSE',
            fromMs,
            toMs,
            adjustmentMode,
          });
          if (candles.length > 0) {
            db.exec('BEGIN');
            try {
              for (const c of candles) {
                upsert30m.run(
                  instrumentId,
                  symbol,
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
              const last = candles[candles.length - 1];
              const prev = candles.length > 1 ? candles[candles.length - 2] : null;
              db.prepare(
                `UPDATE instruments
                 SET latest_30m_candle = ?, latest_30m_close = ?, prev_30m_close = COALESCE(?, prev_30m_close),
                     data_coverage_30m = (SELECT COUNT(*) FROM market_candles WHERE instrument_id = ? AND timeframe = '30m' AND adjustment_mode = ?),
                     updated_at = ?
                 WHERE id = ?`
              ).run(last.candleStart, last.close, prev?.close ?? null, instrumentId, adjustmentMode, syncedAt, instrumentId);
              db.exec('COMMIT');
            } catch (err) {
              db.exec('ROLLBACK');
              throw err;
            }
            result.intraday30mSynced++;
          } else {
            result.intraday30mFailed++;
          }
        } catch (err) {
          result.intraday30mFailed++;
          result.errors.push({
            symbol,
            stage: '30M',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return result;
}
