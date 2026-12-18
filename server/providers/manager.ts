import type { DatabaseSync } from 'node:sqlite';
import { getLatestCompleted30mCandle, getLatestExpectedCompletedSession, getSession30mSlotsForDate, isDailyCandleFinalAt } from '../jobs/calendar.ts';
import { MARKET_CONFIG } from '../config/market.ts';
import { detectNonEquity } from '../universe/universes.ts';
import type { AdjustmentMode, BenchmarkCandle, CorporateAction, DailyCandle, MarketCandle } from '../types.ts';
import { compareProviderCandles, validateCandles } from '../validation/candleValidator.ts';
import { AlphaVantageProvider } from './alphaVantage.ts';
import { DataCedarProvider } from './datacedar.ts';
import { EodhdProvider } from './eodhd.ts';
import { IndianApiProvider } from './indianApi.ts';
import { TejHqProvider } from './tejhq.ts';
import { ProviderError, type MarketDataProvider, type ProviderHealthStatus } from './types.ts';
import { YahooFinanceProvider } from './yahoo.ts';

export class ProviderManager {
  readonly yahoo = new YahooFinanceProvider();
  readonly datacedar = new DataCedarProvider();
  readonly indianApi = new IndianApiProvider();
  readonly tejhq = new TejHqProvider();
  readonly eodhd = new EodhdProvider();
  readonly alphaVantage = new AlphaVantageProvider();

  private readonly inFlightBenchmark30m = new Map<
    string,
    Promise<{ fetched: number; latestCandleStart: string | null; count: number; fromCache: boolean }>
  >();
  private readonly inFlightInstrument30m = new Map<
    string,
    Promise<{ candlesAdded: number; sourceUsed: string | null; fromCache: boolean }>
  >();

  getProviders(): MarketDataProvider[] {
    return [this.yahoo, this.datacedar, this.indianApi, this.tejhq, this.eodhd, this.alphaVantage];
  }

  get30mProviders(): MarketDataProvider[] {
    return [this.yahoo, this.datacedar, this.indianApi].filter((p) =>
      Boolean(p.capabilities.supportsIntraday30m)
    );
  }

  getHourlyProviders(): MarketDataProvider[] {
    return [this.yahoo, this.datacedar].filter((p) => p.capabilities.supportsIntraday1h);
  }

  hydrateTelemetryFromDb(db: DatabaseSync): void {
    try {
      const rows = db.prepare(`SELECT * FROM provider_telemetry`).all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        const id = String(r.provider_id);
        const cooldown = r.cooldown_until ? String(r.cooldown_until) : null;
        const last429 = r.last_429_at ? String(r.last_429_at) : null;
        const lastOk = r.last_success_at ? String(r.last_success_at) : null;
        const lastCandle = r.last_verified_candle ? String(r.last_verified_candle) : null;
        const avgMs = r.avg_response_ms !== null && r.avg_response_ms !== undefined ? Number(r.avg_response_ms) : null;
        const authDisabled = Boolean(r.auth_disabled);
        const authDisabledReason = r.auth_disabled_reason ? String(r.auth_disabled_reason) : null;
        if (id === 'YAHOO') {
          this.yahoo.hydrateCooldown(cooldown, last429, lastOk, lastCandle, avgMs);
        } else if (id === 'DATACEDAR') {
          this.datacedar.hydrateCooldown(cooldown, last429, lastOk, avgMs);
        } else if (id === 'INDIANAPI') {
          this.indianApi.hydrateCooldown(
            cooldown,
            last429,
            lastOk,
            lastCandle,
            avgMs,
            authDisabled,
            authDisabledReason
          );
        }
      }
    } catch {
      // ignore if table not initialized
    }
  }

  estimateSyncBudget(missingInstrumentsCount: number): {
    estimatedRequests: number;
    activeIntradayProviders: string[];
    yahooAvailable: boolean;
    dataCedarAvailable: boolean;
    indianApiAvailable: boolean;
    estimatedDurationSeconds: number;
  } {
    const yahooAvailable = this.yahoo.isEnabled() && !this.yahoo.getCooldownUntil();
    const dataCedarAvailable = this.datacedar.isEnabled() && !this.datacedar.getCooldownUntil();
    const indianApiAvailable = this.indianApi.isEnabled() && !this.indianApi.getCooldownUntil();
    const activeIntradayProviders: string[] = [];
    if (yahooAvailable) activeIntradayProviders.push('YAHOO');
    if (dataCedarAvailable) activeIntradayProviders.push('DATACEDAR');
    if (indianApiAvailable) activeIntradayProviders.push('INDIANAPI');

    // +1 for shared Nifty 50 benchmark fetch
    const estimatedRequests = missingInstrumentsCount > 0 ? missingInstrumentsCount + 1 : 0;
    const perReqSec = yahooAvailable ? 1 : dataCedarAvailable ? 1 : 3.1;
    return {
      estimatedRequests,
      activeIntradayProviders,
      yahooAvailable,
      dataCedarAvailable,
      indianApiAvailable,
      estimatedDurationSeconds: Math.ceil(estimatedRequests * perReqSec),
    };
  }

  async checkAllHealth(
    db?: DatabaseSync,
    options?: { liveProbe?: boolean }
  ): Promise<ProviderHealthStatus[]> {
    if (db) {
      this.hydrateTelemetryFromDb(db);
    }
    if (!options?.liveProbe) {
      const checkedAt = new Date().toISOString();
      const dbTelem = new Map<string, Record<string, unknown>>();
      if (db) {
        try {
          const rows = db.prepare(`SELECT * FROM provider_telemetry`).all() as Array<Record<string, unknown>>;
          for (const r of rows) dbTelem.set(String(r.provider_id), r);
        } catch {
          // ignore
        }
      }
      const makeDailyCached = (
        p: MarketDataProvider,
        quotaLimit: number | null,
        requiresKey: boolean
      ): ProviderHealthStatus => {
        const t = dbTelem.get(p.id);
        const enabled = p.isEnabled();
        const verified = Boolean(t?.last_success_at || t?.last_verified_candle);
        return {
          providerId: p.id,
          name: p.name,
          enabled,
          configured: enabled,
          status: !enabled
            ? requiresKey
              ? 'KEY_NOT_CONFIGURED'
              : 'DISABLED'
            : verified
              ? 'CONNECTION_VERIFIED'
              : 'CONFIGURED_UNVERIFIED',
          quotaLimit,
          quotaRemaining: quotaLimit !== null ? Math.max(0, quotaLimit - Number(t?.requests_count ?? 0)) : null,
          latestAvailableSession: t?.last_verified_candle ? String(t.last_verified_candle) : null,
          cooldownUntil: t?.cooldown_until ? String(t.cooldown_until) : null,
          requestsLastHour: p.id === 'TEJHQ' ? this.tejhq.getRequestsLastHour() : 0,
          avgResponseMs: t?.avg_response_ms ? Math.round(Number(t.avg_response_ms)) : null,
          last429At: t?.last_429_at ? String(t.last_429_at) : null,
          lastSuccessAt: t?.last_success_at ? String(t.last_success_at) : null,
          capabilities: p.capabilities,
          message: !enabled
            ? `Not configured. ${p.capabilities.tierNote}`
            : verified
              ? `Verified via live request (${String(t?.last_success_at ?? t?.last_verified_candle)}). ${p.capabilities.tierNote}`
              : `Configured (unverified — no live request succeeded yet). ${p.capabilities.tierNote}`,
          checkedAt,
        };
      };

      const bharatStockStatus = this.getBharatStockHonestStatus(checkedAt);

      const yStatus = this.yahoo.getCachedStatus();
      const dcStatus = this.datacedar.getCachedStatus();
      const iaStatus = this.indianApi.getCachedStatus();
      const yDb = dbTelem.get('YAHOO');
      if (yDb?.last_verified_candle && !yStatus.latestAvailableSession) {
        yStatus.latestAvailableSession = String(yDb.last_verified_candle);
      }
      const dcDb = dbTelem.get('DATACEDAR');
      if (dcDb?.last_verified_candle && !dcStatus.latestAvailableSession) {
        dcStatus.latestAvailableSession = String(dcDb.last_verified_candle);
      }
      const iaDb = dbTelem.get('INDIANAPI');
      if (iaDb?.last_verified_candle && !iaStatus.latestAvailableSession) {
        iaStatus.latestAvailableSession = String(iaDb.last_verified_candle);
      }

      return [
        yStatus,
        dcStatus,
        iaStatus,
        makeDailyCached(this.tejhq, 1000, false),
        makeDailyCached(this.eodhd, 20, true),
        makeDailyCached(this.alphaVantage, 25, true),
        bharatStockStatus,
      ];
    }

    const results = await Promise.all([
      this.yahoo.checkHealthAndQuota(),
      this.datacedar.checkHealthAndQuota(),
      this.indianApi.checkHealthAndQuota(),
      this.tejhq.checkHealthAndQuota(),
      this.eodhd.checkHealthAndQuota(),
      this.alphaVantage.checkHealthAndQuota(),
    ]);
    results.push(this.getBharatStockHonestStatus(new Date().toISOString()));
    if (db) {
      for (const r of results) {
        if (r.status === 'CONNECTION_VERIFIED') {
          this.recordProviderTelemetry(db, r.providerId, {
            successDelta: 1,
            lastVerifiedCandle: r.latestAvailableSession ?? undefined,
            responseMs: r.avgResponseMs ?? undefined,
            authDisabled: false,
            authDisabledReason: null,
          });
        } else if (r.status === 'AUTHENTICATION_FAILED') {
          this.recordProviderTelemetry(db, r.providerId, {
            failedDelta: 1,
            authDisabled: true,
            authDisabledReason: r.message,
            lastError: r.message,
          });
        }
      }
    }
    return results;
  }

  getBharatStockHonestStatus(checkedAt = new Date().toISOString()): ProviderHealthStatus {
    const hasKey = Boolean(process.env.BHARATSTOCK_API_KEY?.trim());
    return {
      providerId: 'BHARATSTOCK',
      name: 'BharatStock (Unconnected Adapter)',
      enabled: false,
      configured: hasKey,
      status: 'UNCONNECTED',
      quotaLimit: null,
      quotaRemaining: null,
      latestAvailableSession: null,
      cooldownUntil: null,
      requestsLastHour: 0,
      avgResponseMs: null,
      last429At: null,
      lastSuccessAt: null,
      message: hasKey
        ? 'BHARATSTOCK_API_KEY is present, but no live BharatStock adapter is connected; excluded from sync routing.'
        : 'Adapter not connected; excluded from sync routing.',
      checkedAt,
    };
  }

  getHourlyRequestSummary(): {
    totalLastHour: number;
    totalRequestsLastHour: number;
    byProvider: Record<string, { requestsLastHour: number; cooldownUntil?: string | null; avgResponseMs?: number | null }>;
  } {
    const byProvider: Record<
      string,
      { requestsLastHour: number; cooldownUntil?: string | null; avgResponseMs?: number | null }
    > = {
      YAHOO: {
        requestsLastHour: this.yahoo.getRequestsLastHour(),
        cooldownUntil: this.yahoo.getCooldownUntil(),
        avgResponseMs: this.yahoo.getAvgResponseMs(),
      },
      DATACEDAR: {
        requestsLastHour: this.datacedar.getRequestsLastHour(),
        cooldownUntil: this.datacedar.getCooldownUntil(),
        avgResponseMs: this.datacedar.getAvgResponseMs(),
      },
      INDIANAPI: {
        requestsLastHour: this.indianApi.getRequestsLastHour(),
        cooldownUntil: this.indianApi.getCooldownUntil(),
        avgResponseMs: this.indianApi.getAvgResponseMs(),
      },
      TEJHQ: {
        requestsLastHour: this.tejhq.getRequestsLastHour(),
      },
    };
    const totalRequestsLastHour =
      byProvider.YAHOO.requestsLastHour +
      byProvider.DATACEDAR.requestsLastHour +
      byProvider.INDIANAPI.requestsLastHour +
      byProvider.TEJHQ.requestsLastHour;
    return { totalLastHour: totalRequestsLastHour, totalRequestsLastHour, byProvider };
  }

  recordProviderTelemetry(
    db: DatabaseSync,
    providerId: string,
    stats: {
      requestsDelta?: number;
      successDelta?: number;
      failedDelta?: number;
      rateLimitDelta?: number;
      responseMs?: number;
      cooldownUntil?: string | null;
      lastVerifiedCandle?: string | null;
      lastError?: string | null;
      authDisabled?: boolean;
      authDisabledReason?: string | null;
    }
  ): void {
    const now = new Date().toISOString();
    const succeededNow = stats.successDelta && stats.successDelta > 0 ? now : null;
    const hit429Now = stats.rateLimitDelta && stats.rateLimitDelta > 0 ? now : null;
    const respMs = typeof stats.responseMs === 'number' && Number.isFinite(stats.responseMs) && stats.responseMs > 0
      ? stats.responseMs
      : 0;
    const authFlag = stats.authDisabled === undefined ? null : stats.authDisabled ? 1 : 0;
    db.prepare(`
      INSERT INTO provider_telemetry (
        provider_id, requests_count, success_count, failed_count, rate_limit_count, avg_response_ms,
        cooldown_until, last_429_at, last_success_at, last_verified_candle, last_error,
        auth_disabled, auth_disabled_reason, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 0), ?, ?)
      ON CONFLICT(provider_id) DO UPDATE SET
        requests_count = provider_telemetry.requests_count + excluded.requests_count,
        success_count = provider_telemetry.success_count + excluded.success_count,
        failed_count = provider_telemetry.failed_count + excluded.failed_count,
        rate_limit_count = provider_telemetry.rate_limit_count + excluded.rate_limit_count,
        avg_response_ms = CASE
          WHEN excluded.avg_response_ms > 0 AND provider_telemetry.avg_response_ms > 0
            THEN (provider_telemetry.avg_response_ms * 0.8 + excluded.avg_response_ms * 0.2)
          WHEN excluded.avg_response_ms > 0
            THEN excluded.avg_response_ms
          ELSE provider_telemetry.avg_response_ms
        END,
        cooldown_until = COALESCE(excluded.cooldown_until, provider_telemetry.cooldown_until),
        last_429_at = COALESCE(excluded.last_429_at, provider_telemetry.last_429_at),
        last_success_at = COALESCE(excluded.last_success_at, provider_telemetry.last_success_at),
        last_verified_candle = COALESCE(excluded.last_verified_candle, provider_telemetry.last_verified_candle),
        last_error = excluded.last_error,
        auth_disabled = CASE WHEN ? IS NOT NULL THEN ? ELSE provider_telemetry.auth_disabled END,
        auth_disabled_reason = CASE WHEN ? IS NOT NULL THEN ? ELSE provider_telemetry.auth_disabled_reason END,
        updated_at = excluded.updated_at
    `).run(
      providerId,
      stats.requestsDelta ?? 0,
      stats.successDelta ?? 0,
      stats.failedDelta ?? 0,
      stats.rateLimitDelta ?? 0,
      respMs,
      stats.cooldownUntil ?? null,
      hit429Now,
      succeededNow,
      stats.lastVerifiedCandle ?? null,
      stats.lastError ?? null,
      authFlag,
      stats.authDisabledReason ?? null,
      now,
      authFlag,
      authFlag,
      authFlag,
      stats.authDisabledReason ?? null
    );

    // Keep data_sources status honestly synchronized with live telemetry
    try {
      let dsStatus: string | null = null;
      if (stats.authDisabled === true) dsStatus = 'AUTHENTICATION_FAILED';
      else if ((stats.rateLimitDelta ?? 0) > 0) dsStatus = 'RATE_LIMITED';
      else if ((stats.successDelta ?? 0) > 0) dsStatus = 'VERIFIED';
      else if ((stats.failedDelta ?? 0) > 0) dsStatus = 'DEGRADED';

      if (dsStatus) {
        db.prepare(`
          UPDATE data_sources
          SET status = ?,
              last_checked_at = ?,
              last_error = ?
          WHERE id = ?
        `).run(dsStatus, now, stats.lastError ?? null, providerId);
      }
    } catch {
      // ignore if data_sources row does not exist
    }
  }

  /**
   * Sync complete NSE equity universe metadata + latest 1D reference snapshot from TejHQ.
   * Strictly 1D reference & symbol discovery; never populates 30M or 1H market_candles.
   */
  async syncMarketSnapshot(
    db: DatabaseSync,
    exchange: 'NSE' | 'BSE' = 'NSE',
    date?: string
  ): Promise<{ sessionDate: string; syncedCount: number }> {
    const snap = await this.tejhq.fetchFullMarketSnapshot({ exchange, date });
    const now = new Date().toISOString();

    const upsertInst = db.prepare(`
      INSERT INTO instruments (
        id, symbol, company_name, exchange, isin, series, is_non_equity,
        listing_status, latest_session_date, latest_close, prev_close, primary_source, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, 'TEJHQ', ?)
      ON CONFLICT(id) DO UPDATE SET
        company_name = COALESCE(NULLIF(excluded.company_name, excluded.symbol), instruments.company_name),
        isin = COALESCE(excluded.isin, instruments.isin),
        series = excluded.series,
        is_non_equity = excluded.is_non_equity,
        latest_session_date = excluded.latest_session_date,
        latest_close = excluded.latest_close,
        prev_close = COALESCE(excluded.prev_close, instruments.prev_close),
        primary_source = COALESCE(instruments.primary_source, 'TEJHQ'),
        updated_at = excluded.updated_at
    `);

    const insertMem = db.prepare(`
      INSERT OR IGNORE INTO universe_memberships (universe_id, instrument_id, added_at)
      VALUES ('ALL_NSE_EQ', ?, ?)
    `);

    const insertCandle = db.prepare(`
      INSERT OR IGNORE INTO daily_candles (
        instrument_id, symbol, exchange, session_date, open, high, low, close, volume,
        source, adjustment_mode, is_final, fetched_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'TEJHQ', 'RAW', 1, ?)
    `);

    db.exec('BEGIN');
    try {
      for (const row of snap.rows) {
        const id = `${exchange}:${row.symbol}`;
        const nonEq = detectNonEquity(row.symbol, row.series, row.companyName);
        upsertInst.run(
          id,
          row.symbol,
          row.companyName,
          exchange,
          row.isin,
          row.series,
          nonEq ? 1 : 0,
          row.sessionDate,
          row.close,
          row.prevClose,
          now
        );
        if (exchange === 'NSE' && !nonEq) {
          insertMem.run(id, now);
        }
        if (
          row.open > 0 &&
          row.high >= Math.max(row.open, row.close, row.low) &&
          row.low <= Math.min(row.open, row.close, row.high)
        ) {
          insertCandle.run(
            id,
            row.symbol,
            exchange,
            row.sessionDate,
            row.open,
            row.high,
            row.low,
            row.close,
            row.volume,
            now
          );
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    return { sessionDate: snap.sessionDate, syncedCount: snap.rows.length };
  }

  /**
   * Sync 30M Nifty 50 benchmark history once per cycle & cache across all stocks.
   */
  async syncBenchmark30m(
    db: DatabaseSync,
    benchmarkSymbol = 'NIFTY50',
    options?: {
      fullRebuild?: boolean;
      targetCandleStart?: string;
      includeShortenedClosingCandle?: boolean;
    }
  ): Promise<{ fetched: number; latestCandleStart: string | null; count: number; fromCache: boolean }> {
    const dedupeKey = `${benchmarkSymbol}:${options?.targetCandleStart ?? 'latest'}:${options?.fullRebuild ? 'full' : 'inc'}`;
    const existingFlight = this.inFlightBenchmark30m.get(dedupeKey);
    if (existingFlight) {
      return await existingFlight;
    }

    const run = this.executeSyncBenchmark30m(db, benchmarkSymbol, options);
    this.inFlightBenchmark30m.set(dedupeKey, run);
    try {
      return await run;
    } finally {
      this.inFlightBenchmark30m.delete(dedupeKey);
    }
  }

  private async executeSyncBenchmark30m(
    db: DatabaseSync,
    benchmarkSymbol = 'NIFTY50',
    options?: {
      fullRebuild?: boolean;
      targetCandleStart?: string;
      includeShortenedClosingCandle?: boolean;
    }
  ): Promise<{ fetched: number; latestCandleStart: string | null; count: number; fromCache: boolean }> {
    const existing = db
      .prepare(
        `SELECT COUNT(*) as c, MAX(candle_start) as latest
         FROM benchmark_market_candles WHERE symbol = ? AND timeframe = '30m'`
      )
      .get(benchmarkSymbol) as { c: number; latest: string | null };

    if (
      !options?.fullRebuild &&
      options?.targetCandleStart &&
      existing.c >= 205 &&
      existing.latest &&
      existing.latest >= options.targetCandleStart
    ) {
      return {
        fetched: 0,
        latestCandleStart: existing.latest,
        count: existing.c,
        fromCache: true,
      };
    }

    if (!this.yahoo.isEnabled()) {
      return {
        fetched: 0,
        latestCandleStart: existing.latest,
        count: existing.c,
        fromCache: true,
      };
    }

    const toMs = Date.now();
    const isIncremental = !options?.fullRebuild && existing.c >= 210 && existing.latest !== null;
    const fromMs = isIncremental
      ? Math.max(toMs - 14 * 86400_000, Date.parse(existing.latest!) - 2 * 86400_000)
      : toMs - 58 * 86400_000;

    const startedAt = Date.now();
    try {
      const candles = await this.yahoo.fetchBenchmarkHistory30m({
        benchmarkSymbol,
        fromMs,
        toMs,
        includeShortenedClosingCandle:
          options?.includeShortenedClosingCandle ?? MARKET_CONFIG.includeShortenedClosingCandle,
      });
      const latestVerified = candles.length > 0 ? candles[candles.length - 1].candleStart ?? null : null;
      this.recordProviderTelemetry(db, 'YAHOO', {
        requestsDelta: 1,
        successDelta: 1,
        responseMs: Date.now() - startedAt,
        lastVerifiedCandle: latestVerified,
        lastError: null,
      });
      this.saveBenchmarkMarketCandles(db, candles);
      const after = db
        .prepare(
          `SELECT COUNT(*) as c, MAX(candle_start) as latest
           FROM benchmark_market_candles WHERE symbol = ? AND timeframe = '30m'`
        )
        .get(benchmarkSymbol) as { c: number; latest: string | null };
      return {
        fetched: candles.length,
        latestCandleStart: after.latest,
        count: after.c,
        fromCache: false,
      };
    } catch (err) {
      if (err instanceof ProviderError && (err.code === 'HTTP_429' || err.code === 'RATE_LIMITED')) {
        const retrySec = err.retryAfterSeconds ?? 120;
        this.recordProviderTelemetry(db, 'YAHOO', {
          requestsDelta: 1,
          failedDelta: 1,
          rateLimitDelta: 1,
          cooldownUntil: new Date(Date.now() + retrySec * 1000).toISOString(),
          lastError: err.message,
        });
      } else {
        this.recordProviderTelemetry(db, 'YAHOO', {
          requestsDelta: 1,
          failedDelta: 1,
          lastError: err instanceof Error ? err.message : 'Benchmark 30M sync error',
        });
      }
      throw err;
    }
  }

  /**
   * Sync 30M candles for an individual instrument.
   * Uses Yahoo Finance native 30M primary (up to 58d / ~500 bars) -> DataCedar 15m/1m->30M rollup fallback (recent 7d).
   * NEVER mixes 1H or 1D bars into 30M storage.
   */
  async syncInstrument30m(
    db: DatabaseSync,
    params: {
      instrumentId: string;
      symbol: string;
      exchange: 'NSE' | 'BSE';
      adjustmentMode: AdjustmentMode;
      targetCandleStart?: string;
      fullRebuild?: boolean;
      includeShortenedClosingCandle?: boolean;
    }
  ): Promise<{ candlesAdded: number; sourceUsed: string | null; fromCache: boolean }> {
    const dedupeKey = `${params.instrumentId}:${params.adjustmentMode}:${params.targetCandleStart ?? 'latest'}:${params.fullRebuild ? 'full' : 'inc'}`;
    const existingFlight = this.inFlightInstrument30m.get(dedupeKey);
    if (existingFlight) {
      return await existingFlight;
    }

    const run = this.executeSyncInstrument30m(db, params);
    this.inFlightInstrument30m.set(dedupeKey, run);
    try {
      return await run;
    } finally {
      this.inFlightInstrument30m.delete(dedupeKey);
    }
  }

  private async executeSyncInstrument30m(
    db: DatabaseSync,
    params: {
      instrumentId: string;
      symbol: string;
      exchange: 'NSE' | 'BSE';
      adjustmentMode: AdjustmentMode;
      targetCandleStart?: string;
      fullRebuild?: boolean;
      includeShortenedClosingCandle?: boolean;
    }
  ): Promise<{ candlesAdded: number; sourceUsed: string | null; fromCache: boolean }> {
    const existing = db
      .prepare(
        `SELECT MAX(candle_start) as latest, COUNT(*) as c
         FROM market_candles
         WHERE instrument_id = ? AND timeframe = '30m' AND adjustment_mode = ?`
      )
      .get(params.instrumentId, params.adjustmentMode) as { latest: string | null; c: number };

    if (
      !params.fullRebuild &&
      params.targetCandleStart &&
      existing.c >= 210 &&
      existing.latest &&
      existing.latest >= params.targetCandleStart
    ) {
      return { candlesAdded: 0, sourceUsed: 'CACHE', fromCache: true };
    }

    const toMs = Date.now();
    const hasWarmup = existing.c >= 210 && existing.latest !== null;
    const fromMs =
      !params.fullRebuild && hasWarmup
        ? Math.max(toMs - 14 * 86400_000, Date.parse(existing.latest!) - 2 * 86400_000)
        : toMs - 58 * 86400_000;

    let fetched: MarketCandle[] = [];
    let sourceUsed: string | null = null;
    let lastError: unknown = null;

    // 1. Primary: Yahoo Finance native 30m (skip if in active 429 cooldown)
    if (this.yahoo.isEnabled() && !this.yahoo.getCooldownUntil()) {
      const startedAt = Date.now();
      try {
        const res = await this.yahoo.fetchHistorical30m({
          symbol: params.symbol,
          exchange: params.exchange,
          fromMs,
          toMs,
          adjustmentMode: params.adjustmentMode,
          includeShortenedClosingCandle: params.includeShortenedClosingCandle,
        });
        const latestVerified = res.length > 0 ? res[res.length - 1].candleStart : null;
        this.recordProviderTelemetry(db, 'YAHOO', {
          requestsDelta: 1,
          successDelta: 1,
          responseMs: Date.now() - startedAt,
          lastVerifiedCandle: latestVerified,
          lastError: null,
        });
        if (res.length > 0) {
          fetched = res;
          sourceUsed = 'YAHOO';
        }
      } catch (err) {
        lastError = err;
        if (err instanceof ProviderError && (err.code === 'HTTP_429' || err.code === 'RATE_LIMITED')) {
          this.recordProviderTelemetry(db, 'YAHOO', {
            requestsDelta: 1,
            failedDelta: 1,
            rateLimitDelta: 1,
            cooldownUntil: new Date(Date.now() + (err.retryAfterSeconds ?? 120) * 1000).toISOString(),
            lastError: err.message,
          });
        } else {
          this.recordProviderTelemetry(db, 'YAHOO', {
            requestsDelta: 1,
            failedDelta: 1,
            lastError: err instanceof Error ? err.message : 'Yahoo 30M fetch error',
          });
        }
      }
    }

    // 2. Fallback 1: DataCedar 15m/1m -> 30M rollup (skip if disabled or in cooldown)
    if (
      fetched.length === 0 &&
      this.datacedar.isEnabled() &&
      !this.datacedar.getCooldownUntil() &&
      params.exchange === 'NSE'
    ) {
      const startedAt = Date.now();
      try {
        const res = await this.datacedar.fetchHistorical30m({
          symbol: params.symbol,
          exchange: 'NSE',
          fromMs: Math.max(fromMs, toMs - 6 * 86400_000),
          toMs,
          adjustmentMode: params.adjustmentMode,
          includeShortenedClosingCandle: params.includeShortenedClosingCandle,
        });
        const latestVerified = res.length > 0 ? res[res.length - 1].candleStart : null;
        this.recordProviderTelemetry(db, 'DATACEDAR', {
          requestsDelta: 1,
          successDelta: 1,
          responseMs: Date.now() - startedAt,
          lastVerifiedCandle: latestVerified,
          lastError: null,
        });
        if (res.length > 0) {
          fetched = res;
          sourceUsed = 'DATACEDAR';
        }
      } catch (err) {
        lastError = err;
        if (err instanceof ProviderError && (err.code === 'HTTP_429' || err.code === 'RATE_LIMITED')) {
          this.recordProviderTelemetry(db, 'DATACEDAR', {
            requestsDelta: 1,
            failedDelta: 1,
            rateLimitDelta: 1,
            cooldownUntil: new Date(Date.now() + (err.retryAfterSeconds ?? 60) * 1000).toISOString(),
            lastError: err.message,
          });
        } else if (err instanceof ProviderError && err.code === 'AUTHENTICATION_FAILED') {
          this.recordProviderTelemetry(db, 'DATACEDAR', {
            requestsDelta: 1,
            failedDelta: 1,
            authDisabled: true,
            authDisabledReason: err.message,
            lastError: err.message,
          });
        } else {
          this.recordProviderTelemetry(db, 'DATACEDAR', {
            requestsDelta: 1,
            failedDelta: 1,
            lastError: err instanceof Error ? err.message : 'DataCedar 30M rollup fetch error',
          });
        }
      }
    }

    // 3. Fallback 2: IndianAPI 5m/1m OHLCV -> 30M rollup (skip if disabled, auth-disabled, or in cooldown)
    if (
      fetched.length === 0 &&
      this.indianApi.isEnabled() &&
      !this.indianApi.getCooldownUntil() &&
      params.exchange === 'NSE'
    ) {
      const startedAt = Date.now();
      try {
        const res = await this.indianApi.fetchHistorical30m({
          symbol: params.symbol,
          exchange: 'NSE',
          fromMs: Math.max(fromMs, toMs - 5 * 86400_000),
          toMs,
          adjustmentMode: params.adjustmentMode,
          includeShortenedClosingCandle: params.includeShortenedClosingCandle,
        });
        const latestVerified = res.length > 0 ? res[res.length - 1].candleStart : null;
        this.recordProviderTelemetry(db, 'INDIANAPI', {
          requestsDelta: 1,
          successDelta: 1,
          responseMs: Date.now() - startedAt,
          lastVerifiedCandle: latestVerified,
          lastError: null,
        });
        if (res.length > 0) {
          fetched = res;
          sourceUsed = 'INDIANAPI';
        }
      } catch (err) {
        lastError = err;
        if (err instanceof ProviderError && (err.code === 'HTTP_429' || err.code === 'RATE_LIMITED')) {
          this.recordProviderTelemetry(db, 'INDIANAPI', {
            requestsDelta: 1,
            failedDelta: 1,
            rateLimitDelta: 1,
            cooldownUntil: new Date(Date.now() + (err.retryAfterSeconds ?? 90) * 1000).toISOString(),
            lastError: err.message,
          });
        } else if (err instanceof ProviderError && err.code === 'AUTHENTICATION_FAILED') {
          this.recordProviderTelemetry(db, 'INDIANAPI', {
            requestsDelta: 1,
            failedDelta: 1,
            authDisabled: true,
            authDisabledReason: err.message,
            lastError: err.message,
          });
        } else {
          this.recordProviderTelemetry(db, 'INDIANAPI', {
            requestsDelta: 1,
            failedDelta: 1,
            lastError: err instanceof Error ? err.message : 'IndianAPI 30M rollup fetch error',
          });
        }
      }
    }

    if (fetched.length === 0) {
      if (lastError instanceof Error) throw lastError;
      return { candlesAdded: 0, sourceUsed: null, fromCache: false };
    }

    const validation = validateCandles(fetched);
    const validMarket = validation.validCandles.filter(
      (c): c is MarketCandle => Boolean(c.candleStart && c.candleEnd && c.timeframe === '30m')
    );

    if (validMarket.length > 0) {
      this.saveMarketCandles(db, validMarket);
      const lastStart = validMarket[validMarket.length - 1].candleStart;
      const nowIso = new Date().toISOString();
      db.prepare(`
        INSERT INTO sync_watermarks (
          instrument_id, timeframe, last_candle_start, last_validated_candle, missing_intervals_count,
          last_synced_at, provider_id, status, last_error
        ) VALUES (?, '30m', ?, ?, 0, ?, ?, 'SYNCED', NULL)
        ON CONFLICT(instrument_id, timeframe) DO UPDATE SET
          last_candle_start = excluded.last_candle_start,
          last_validated_candle = excluded.last_validated_candle,
          missing_intervals_count = 0,
          last_synced_at = excluded.last_synced_at,
          provider_id = excluded.provider_id,
          status = 'SYNCED',
          last_error = NULL
      `).run(params.instrumentId, lastStart, lastStart, nowIso, sourceUsed ?? 'UNKNOWN');
    }

    return {
      candlesAdded: validMarket.length,
      sourceUsed,
      fromCache: false,
    };
  }

  /**
   * Sync 1H Nifty 50 benchmark history (retained for compatibility).
   */
  async syncBenchmark1h(
    db: DatabaseSync,
    benchmarkSymbol = 'NIFTY50',
    options?: {
      fullRebuild?: boolean;
      targetCandleStart?: string;
      includeShortenedClosingCandle?: boolean;
    }
  ): Promise<{ fetched: number; latestCandleStart: string | null; count: number; fromCache: boolean }> {
    const existing = db
      .prepare(
        `SELECT COUNT(*) as c, MAX(candle_start) as latest
         FROM benchmark_market_candles WHERE symbol = ? AND timeframe = '1h'`
      )
      .get(benchmarkSymbol) as { c: number; latest: string | null };

    if (
      !options?.fullRebuild &&
      options?.targetCandleStart &&
      existing.c >= 205 &&
      existing.latest &&
      existing.latest >= options.targetCandleStart
    ) {
      return {
        fetched: 0,
        latestCandleStart: existing.latest,
        count: existing.c,
        fromCache: true,
      };
    }

    if (!this.yahoo.isEnabled()) {
      return {
        fetched: 0,
        latestCandleStart: existing.latest,
        count: existing.c,
        fromCache: true,
      };
    }

    const toMs = Date.now();
    const isIncremental = !options?.fullRebuild && existing.c >= 210 && existing.latest !== null;
    const fromMs = isIncremental
      ? Math.max(toMs - 30 * 86400_000, Date.parse(existing.latest!) - 2 * 86400_000)
      : toMs - (options?.fullRebuild ? 720 : 365) * 86400_000;

    try {
      const candles = await this.yahoo.fetchBenchmarkHistory1h({
        benchmarkSymbol,
        fromMs,
        toMs,
        includeShortenedClosingCandle:
          options?.includeShortenedClosingCandle ?? MARKET_CONFIG.includeShortenedClosingCandle,
      });
      const latestVerified = candles.length > 0 ? candles[candles.length - 1].candleStart ?? null : null;
      this.recordProviderTelemetry(db, 'YAHOO', {
        requestsDelta: 1,
        successDelta: 1,
        lastVerifiedCandle: latestVerified,
        lastError: null,
      });
      this.saveBenchmarkMarketCandles(db, candles);
      const after = db
        .prepare(
          `SELECT COUNT(*) as c, MAX(candle_start) as latest
           FROM benchmark_market_candles WHERE symbol = ? AND timeframe = '1h'`
        )
        .get(benchmarkSymbol) as { c: number; latest: string | null };
      return {
        fetched: candles.length,
        latestCandleStart: after.latest,
        count: after.c,
        fromCache: false,
      };
    } catch (err) {
      if (err instanceof ProviderError && (err.code === 'HTTP_429' || err.code === 'RATE_LIMITED')) {
        const retrySec = err.retryAfterSeconds ?? 120;
        this.recordProviderTelemetry(db, 'YAHOO', {
          requestsDelta: 1,
          failedDelta: 1,
          rateLimitDelta: 1,
          cooldownUntil: new Date(Date.now() + retrySec * 1000).toISOString(),
          lastError: err.message,
        });
      } else {
        this.recordProviderTelemetry(db, 'YAHOO', {
          requestsDelta: 1,
          failedDelta: 1,
          lastError: err instanceof Error ? err.message : 'Benchmark 1H sync error',
        });
      }
      throw err;
    }
  }

  /**
   * Sync 1H candles for an individual instrument (retained for compatibility).
   */
  async syncInstrument1h(
    db: DatabaseSync,
    params: {
      instrumentId: string;
      symbol: string;
      exchange: 'NSE' | 'BSE';
      adjustmentMode: AdjustmentMode;
      targetCandleStart?: string;
      fullRebuild?: boolean;
      includeShortenedClosingCandle?: boolean;
    }
  ): Promise<{ candlesAdded: number; sourceUsed: string | null; fromCache: boolean }> {
    const existing = db
      .prepare(
        `SELECT MAX(candle_start) as latest, COUNT(*) as c
         FROM market_candles
         WHERE instrument_id = ? AND timeframe = '1h' AND adjustment_mode = ?`
      )
      .get(params.instrumentId, params.adjustmentMode) as { latest: string | null; c: number };

    if (
      !params.fullRebuild &&
      params.targetCandleStart &&
      existing.c >= 210 &&
      existing.latest &&
      existing.latest >= params.targetCandleStart
    ) {
      return { candlesAdded: 0, sourceUsed: 'CACHE', fromCache: true };
    }

    const toMs = Date.now();
    const hasWarmup = existing.c >= 210 && existing.latest !== null;
    const fromMs =
      !params.fullRebuild && hasWarmup
        ? Math.max(toMs - 30 * 86400_000, Date.parse(existing.latest!) - 2 * 86400_000)
        : toMs - (params.fullRebuild ? 720 : 365) * 86400_000;

    let fetched: MarketCandle[] = [];
    let sourceUsed: string | null = null;
    let lastError: unknown = null;

    if (this.yahoo.isEnabled()) {
      try {
        const res = await this.yahoo.fetchHistorical1h({
          symbol: params.symbol,
          exchange: params.exchange,
          fromMs,
          toMs,
          adjustmentMode: params.adjustmentMode,
          includeShortenedClosingCandle: params.includeShortenedClosingCandle,
        });
        const latestVerified = res.length > 0 ? res[res.length - 1].candleStart : null;
        this.recordProviderTelemetry(db, 'YAHOO', {
          requestsDelta: 1,
          successDelta: 1,
          lastVerifiedCandle: latestVerified,
          lastError: null,
        });
        if (res.length > 0) {
          fetched = res;
          sourceUsed = 'YAHOO';
        }
      } catch (err) {
        lastError = err;
        if (err instanceof ProviderError && (err.code === 'HTTP_429' || err.code === 'RATE_LIMITED')) {
          this.recordProviderTelemetry(db, 'YAHOO', {
            requestsDelta: 1,
            failedDelta: 1,
            rateLimitDelta: 1,
            cooldownUntil: new Date(Date.now() + (err.retryAfterSeconds ?? 120) * 1000).toISOString(),
            lastError: err.message,
          });
        } else {
          this.recordProviderTelemetry(db, 'YAHOO', {
            requestsDelta: 1,
            failedDelta: 1,
            lastError: err instanceof Error ? err.message : 'Yahoo 1H fetch error',
          });
        }
      }
    }

    if (fetched.length === 0 && this.datacedar.isEnabled() && params.exchange === 'NSE') {
      try {
        const res = await this.datacedar.fetchHistorical1h({
          symbol: params.symbol,
          exchange: 'NSE',
          fromMs: Math.max(fromMs, toMs - 6 * 86400_000),
          toMs,
          adjustmentMode: params.adjustmentMode,
          includeShortenedClosingCandle: params.includeShortenedClosingCandle,
        });
        const latestVerified = res.length > 0 ? res[res.length - 1].candleStart : null;
        this.recordProviderTelemetry(db, 'DATACEDAR', {
          requestsDelta: 1,
          successDelta: 1,
          lastVerifiedCandle: latestVerified,
          lastError: null,
        });
        if (res.length > 0) {
          fetched = res;
          sourceUsed = 'DATACEDAR';
        }
      } catch (err) {
        lastError = err;
        if (err instanceof ProviderError && (err.code === 'HTTP_429' || err.code === 'RATE_LIMITED')) {
          this.recordProviderTelemetry(db, 'DATACEDAR', {
            requestsDelta: 1,
            failedDelta: 1,
            rateLimitDelta: 1,
            cooldownUntil: new Date(Date.now() + (err.retryAfterSeconds ?? 60) * 1000).toISOString(),
            lastError: err.message,
          });
        } else {
          this.recordProviderTelemetry(db, 'DATACEDAR', {
            requestsDelta: 1,
            failedDelta: 1,
            lastError: err instanceof Error ? err.message : 'DataCedar 1H fetch error',
          });
        }
      }
    }

    if (fetched.length === 0) {
      if (lastError instanceof Error) throw lastError;
      return { candlesAdded: 0, sourceUsed: null, fromCache: false };
    }

    const validation = validateCandles(fetched);
    const validMarket = validation.validCandles.filter(
      (c): c is MarketCandle => Boolean(c.candleStart && c.candleEnd && c.timeframe === '1h')
    );

    if (validMarket.length > 0) {
      this.saveMarketCandles(db, validMarket);
      db.prepare(`
        INSERT INTO sync_watermarks (
          instrument_id, timeframe, last_candle_start, last_synced_at, provider_id, status, last_error
        ) VALUES (?, '1h', ?, ?, ?, 'SYNCED', NULL)
        ON CONFLICT(instrument_id, timeframe) DO UPDATE SET
          last_candle_start = excluded.last_candle_start,
          last_synced_at = excluded.last_synced_at,
          provider_id = excluded.provider_id,
          status = 'SYNCED',
          last_error = NULL
      `).run(
        params.instrumentId,
        validMarket[validMarket.length - 1].candleStart,
        new Date().toISOString(),
        sourceUsed ?? 'UNKNOWN'
      );
    }

    return {
      candlesAdded: validMarket.length,
      sourceUsed,
      fromCache: false,
    };
  }

  saveMarketCandles(db: DatabaseSync, candles: MarketCandle[]): void {
    if (candles.length === 0) return;

    const upsert = db.prepare(`
      INSERT INTO market_candles (
        instrument_id, symbol, exchange, timeframe, candle_start, candle_end,
        duration_minutes, session_date, open, high, low, close, volume,
        source, source_interval, is_session_partial, data_quality, adjustment_mode, is_final, fetched_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(instrument_id, timeframe, candle_start, adjustment_mode) DO UPDATE SET
        candle_end = excluded.candle_end,
        duration_minutes = excluded.duration_minutes,
        session_date = excluded.session_date,
        open = excluded.open,
        high = excluded.high,
        low = excluded.low,
        close = excluded.close,
        volume = excluded.volume,
        source = excluded.source,
        source_interval = COALESCE(excluded.source_interval, market_candles.source_interval),
        is_session_partial = excluded.is_session_partial,
        data_quality = excluded.data_quality,
        is_final = excluded.is_final,
        fetched_at = excluded.fetched_at
      WHERE
        market_candles.open <> excluded.open OR
        market_candles.high <> excluded.high OR
        market_candles.low <> excluded.low OR
        market_candles.close <> excluded.close OR
        market_candles.volume <> excluded.volume OR
        market_candles.is_final <> excluded.is_final
    `);

    const touched30m = new Set<string>();
    const touched1h = new Set<string>();
    db.exec('BEGIN');
    try {
      for (const c of candles) {
        upsert.run(
          c.instrumentId,
          c.symbol,
          c.exchange,
          c.timeframe,
          c.candleStart,
          c.candleEnd,
          c.durationMinutes,
          c.sessionDate,
          c.open,
          c.high,
          c.low,
          c.close,
          c.volume,
          c.source,
          c.sourceInterval ?? c.timeframe,
          c.isSessionPartial ? 1 : 0,
          c.dataQuality ?? 'VALID_SINGLE_SOURCE',
          c.adjustmentMode,
          c.isFinal ? 1 : 0,
          c.fetchedAt
        );
        if (c.timeframe === '30m') touched30m.add(c.instrumentId);
        else if (c.timeframe === '1h') touched1h.add(c.instrumentId);
      }

      const mode = candles[0].adjustmentMode;
      const src = candles[0].source;

      if (touched30m.size > 0) {
        const updateInst30m = db.prepare(`
          UPDATE instruments SET
            data_coverage_30m = (SELECT COUNT(*) FROM market_candles WHERE instrument_id = ? AND timeframe = '30m' AND adjustment_mode = ?),
            latest_30m_candle = (SELECT MAX(candle_start) FROM market_candles WHERE instrument_id = ? AND timeframe = '30m' AND adjustment_mode = ?),
            latest_30m_close = (SELECT close FROM market_candles WHERE instrument_id = ? AND timeframe = '30m' AND adjustment_mode = ? ORDER BY candle_start DESC LIMIT 1),
            prev_30m_close = (SELECT close FROM market_candles WHERE instrument_id = ? AND timeframe = '30m' AND adjustment_mode = ? ORDER BY candle_start DESC LIMIT 1 OFFSET 1),
            avg_traded_value_20bar = COALESCE(
              (SELECT AVG(close * volume) FROM (
                SELECT close, volume FROM market_candles WHERE instrument_id = ? AND timeframe = '30m' AND adjustment_mode = ? ORDER BY candle_start DESC LIMIT 20
              )),
              avg_traded_value_20bar
            ),
            avg_traded_value_20d = COALESCE(
              avg_traded_value_20d,
              (SELECT AVG(close * volume) * 13 FROM (
                SELECT close, volume FROM market_candles WHERE instrument_id = ? AND timeframe = '30m' AND adjustment_mode = ? ORDER BY candle_start DESC LIMIT 20
              ))
            ),
            primary_source = COALESCE(?, primary_source)
          WHERE id = ?
        `);
        for (const id of touched30m) {
          updateInst30m.run(id, mode, id, mode, id, mode, id, mode, id, mode, id, mode, src, id);
        }
      }

      if (touched1h.size > 0) {
        const updateInst1h = db.prepare(`
          UPDATE instruments SET
            data_coverage_1h = (SELECT COUNT(*) FROM market_candles WHERE instrument_id = ? AND timeframe = '1h' AND adjustment_mode = ?),
            latest_1h_candle = (SELECT MAX(candle_start) FROM market_candles WHERE instrument_id = ? AND timeframe = '1h' AND adjustment_mode = ?),
            latest_1h_close = (SELECT close FROM market_candles WHERE instrument_id = ? AND timeframe = '1h' AND adjustment_mode = ? ORDER BY candle_start DESC LIMIT 1),
            prev_1h_close = (SELECT close FROM market_candles WHERE instrument_id = ? AND timeframe = '1h' AND adjustment_mode = ? ORDER BY candle_start DESC LIMIT 1 OFFSET 1),
            avg_traded_value_20bar = COALESCE(
              (SELECT AVG(close * volume) FROM (
                SELECT close, volume FROM market_candles WHERE instrument_id = ? AND timeframe = '1h' AND adjustment_mode = ? ORDER BY candle_start DESC LIMIT 20
              )),
              avg_traded_value_20bar
            ),
            primary_source = COALESCE(?, primary_source)
          WHERE id = ?
        `);
        for (const id of touched1h) {
          updateInst1h.run(id, mode, id, mode, id, mode, id, mode, id, mode, src, id);
        }
      }

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  saveBenchmarkMarketCandles(db: DatabaseSync, candles: BenchmarkCandle[]): void {
    if (candles.length === 0) return;

    const upsert = db.prepare(`
      INSERT INTO benchmark_market_candles (
        symbol, exchange, timeframe, candle_start, candle_end, duration_minutes,
        session_date, open, high, low, close, volume, source, source_interval, is_session_partial, is_final, fetched_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol, timeframe, candle_start) DO UPDATE SET
        candle_end = excluded.candle_end,
        duration_minutes = excluded.duration_minutes,
        session_date = excluded.session_date,
        open = excluded.open,
        high = excluded.high,
        low = excluded.low,
        close = excluded.close,
        volume = excluded.volume,
        source = excluded.source,
        source_interval = COALESCE(excluded.source_interval, benchmark_market_candles.source_interval),
        is_session_partial = excluded.is_session_partial,
        is_final = excluded.is_final,
        fetched_at = excluded.fetched_at
    `);

    db.exec('BEGIN');
    try {
      for (const c of candles) {
        if (!c.candleStart || !c.candleEnd) continue;
        const tf = c.timeframe ?? '30m';
        upsert.run(
          c.symbol,
          c.exchange,
          tf,
          c.candleStart,
          c.candleEnd,
          c.durationMinutes ?? (tf === '30m' ? 30 : 60),
          c.sessionDate,
          c.open,
          c.high,
          c.low,
          c.close,
          c.volume,
          c.source,
          c.sourceInterval ?? tf,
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

  /**
   * Legacy 1D benchmark sync (used solely for 1D reference comparisons).
   */
  async syncBenchmarkHistory(
    db: DatabaseSync,
    benchmarkSymbol = 'NIFTY50',
    fullRebuild = false
  ): Promise<{ fetched: number; latestSession: string | null }> {
    const latestRow = db
      .prepare('SELECT MAX(session_date) as d FROM benchmark_candles WHERE symbol = ?')
      .get(benchmarkSymbol) as { d: string | null };

    const to = new Date().toISOString().slice(0, 10);
    const defaultFrom = new Date(Date.now() - 1250 * 86400 * 1000).toISOString().slice(0, 10);
    const from =
      !fullRebuild && latestRow?.d
        ? new Date(new Date(latestRow.d).getTime() - 7 * 86400 * 1000).toISOString().slice(0, 10)
        : defaultFrom;

    if (!this.yahoo.isEnabled()) {
      const countRow = db
        .prepare('SELECT COUNT(*) as c, MAX(session_date) as d FROM benchmark_candles WHERE symbol = ?')
        .get(benchmarkSymbol) as { c: number; d: string | null };
      return { fetched: 0, latestSession: countRow.d };
    }

    const candles = await this.yahoo.fetchBenchmarkHistory({ benchmarkSymbol, from, to });
    this.saveBenchmarkCandles(db, candles);
    const latest = candles.length > 0 ? candles[candles.length - 1].sessionDate : latestRow?.d ?? null;
    return { fetched: candles.length, latestSession: latest };
  }

  saveBenchmarkCandles(db: DatabaseSync, candles: BenchmarkCandle[]): void {
    const stmt = db.prepare(`
      INSERT INTO benchmark_candles (symbol, exchange, session_date, open, high, low, close, volume, source, is_final, fetched_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol, session_date) DO UPDATE SET
        open = excluded.open,
        high = excluded.high,
        low = excluded.low,
        close = excluded.close,
        volume = excluded.volume,
        source = excluded.source,
        fetched_at = excluded.fetched_at
    `);

    db.exec('BEGIN');
    try {
      for (const c of candles) {
        stmt.run(
          c.symbol,
          c.exchange,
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

  /**
   * 1D reference sync (kept isolated in daily_candles; never touches 30m/1h market_candles).
   */
  async syncInstrumentCandles(
    db: DatabaseSync,
    params: {
      instrumentId: string;
      symbol: string;
      exchange: 'NSE' | 'BSE';
      adjustmentMode: AdjustmentMode;
      fullRebuild?: boolean;
      targetDate?: string;
      skipCrossCheck?: boolean;
    }
  ): Promise<{ candlesAdded: number; sourceUsed: string | null; quarantined: boolean }> {
    const latestRow = db
      .prepare(
        `SELECT MAX(session_date) as d, COUNT(*) as c FROM daily_candles
         WHERE instrument_id = ? AND adjustment_mode = ?`
      )
      .get(params.instrumentId, params.adjustmentMode) as { d: string | null; c: number };

    const to = params.targetDate ?? new Date().toISOString().slice(0, 10);
    const warmupFrom = new Date(Date.now() - 1250 * 86400 * 1000).toISOString().slice(0, 10);

    const isIncremental = !params.fullRebuild && latestRow.c >= 260 && latestRow.d !== null;
    if (isIncremental && latestRow.d! >= to) {
      return { candlesAdded: 0, sourceUsed: 'CACHE', quarantined: false };
    }

    const from = isIncremental
      ? new Date(new Date(latestRow.d!).getTime() - 10 * 86400 * 1000).toISOString().slice(0, 10)
      : warmupFrom;

    const chain: MarketDataProvider[] = [this.tejhq];
    if (this.yahoo.isEnabled()) chain.push(this.yahoo);
    if (this.eodhd.isEnabled()) chain.push(this.eodhd);

    let fetched: DailyCandle[] = [];
    let sourceUsed: string | null = null;
    let lastError: unknown = null;

    for (const provider of chain) {
      try {
        const res = await provider.fetchHistoricalDaily({
          symbol: params.symbol,
          exchange: params.exchange,
          from,
          to,
          adjustmentMode: params.adjustmentMode,
        });
        if (res.length > 0) {
          fetched = res;
          sourceUsed = provider.id;
          break;
        }
      } catch (err) {
        lastError = err;
        if (
          err instanceof ProviderError &&
          (err.code === 'HTTP_429' ||
            err.code === 'TIMEOUT' ||
            err.code === 'UNAVAILABLE' ||
            err.code === 'INVALID_SCHEMA' ||
            err.code === 'QUOTA_EXHAUSTED')
        ) {
          continue;
        }
      }
    }

    if (fetched.length === 0) {
      if (lastError instanceof Error) throw lastError;
      return { candlesAdded: 0, sourceUsed: null, quarantined: false };
    }

    if (sourceUsed === 'TEJHQ') {
      try {
        const actions = await this.tejhq.fetchCorporateActions({
          symbol: params.symbol,
          exchange: params.exchange,
        });
        this.saveCorporateActions(db, actions);
      } catch {
        // Non-fatal
      }
    }

    const validation = validateCandles(fetched);
    const now = new Date().toISOString();
    const logStmt = db.prepare(`
      INSERT INTO data_validation_logs (instrument_id, symbol, session_date, severity, check_name, message, source_a, quarantined, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
    `);
    for (const issue of validation.issues.slice(0, 20)) {
      logStmt.run(
        params.instrumentId,
        params.symbol,
        issue.sessionDate,
        issue.severity,
        issue.checkName,
        issue.message,
        sourceUsed,
        now
      );
    }

    let quarantined = false;
    if (
      !params.skipCrossCheck &&
      sourceUsed === 'TEJHQ' &&
      this.yahoo.isEnabled() &&
      validation.validCandles.length >= 20
    ) {
      try {
        const recentFrom = validation.validCandles[Math.max(0, validation.validCandles.length - 10)].sessionDate;
        const yahooRef = await this.yahoo.fetchHistoricalDaily({
          symbol: params.symbol,
          exchange: params.exchange,
          from: recentFrom,
          to,
          adjustmentMode: params.adjustmentMode,
        });
        if (yahooRef.length > 0) {
          const discrepancies = compareProviderCandles(
            validation.validCandles.slice(-10),
            yahooRef,
            0.5,
            5.0
          );
          for (const d of discrepancies) {
            if (d.quarantined) quarantined = true;
            db.prepare(
              `INSERT INTO data_validation_logs (instrument_id, symbol, session_date, severity, check_name, message, source_a, source_b, quarantined, created_at)
               VALUES (?, ?, ?, ?, 'CROSS_PROVIDER_DISCREPANCY', ?, 'TEJHQ', 'YAHOO', ?, ?)`
            ).run(
              params.instrumentId,
              params.symbol,
              d.sessionDate,
              d.quarantined ? 'ERROR' : 'WARNING',
              d.reason,
              d.quarantined ? 1 : 0,
              now
            );
          }
        }
      } catch {
        // Secondary validation check should not break primary ingestion
      }
    }

    this.saveCandles(db, validation.validCandles);
    return {
      candlesAdded: validation.validCandles.length,
      sourceUsed,
      quarantined,
    };
  }

  saveCandles(db: DatabaseSync, candles: DailyCandle[]): void {
    if (candles.length === 0) return;

    const upsertCandle = db.prepare(`
      INSERT INTO daily_candles (
        instrument_id, symbol, exchange, session_date, open, high, low, close, volume,
        source, adjustment_mode, is_final, fetched_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(instrument_id, session_date, adjustment_mode) DO UPDATE SET
        open = excluded.open,
        high = excluded.high,
        low = excluded.low,
        close = excluded.close,
        volume = excluded.volume,
        source = excluded.source,
        is_final = excluded.is_final,
        fetched_at = excluded.fetched_at
    `);

    const touchedInstruments = new Set<string>();
    db.exec('BEGIN');
    try {
      for (const c of candles) {
        upsertCandle.run(
          c.instrumentId,
          c.symbol,
          c.exchange,
          c.sessionDate,
          c.open,
          c.high,
          c.low,
          c.close,
          c.volume,
          c.source,
          c.adjustmentMode,
          c.isFinal ? 1 : 0,
          c.fetchedAt
        );
        touchedInstruments.add(c.instrumentId);
      }

      const updateInst = db.prepare(`
        UPDATE instruments SET
          data_coverage_days = (SELECT COUNT(*) FROM daily_candles WHERE instrument_id = ? AND adjustment_mode = ?),
          latest_session_date = (SELECT MAX(session_date) FROM daily_candles WHERE instrument_id = ? AND adjustment_mode = ?),
          latest_close = (SELECT close FROM daily_candles WHERE instrument_id = ? AND adjustment_mode = ? ORDER BY session_date DESC LIMIT 1),
          prev_close = (SELECT close FROM daily_candles WHERE instrument_id = ? AND adjustment_mode = ? ORDER BY session_date DESC LIMIT 1 OFFSET 1),
          primary_source = COALESCE(primary_source, ?)
        WHERE id = ?
      `);

      const mode = candles[0].adjustmentMode;
      const src = candles[0].source;
      for (const id of touchedInstruments) {
        updateInst.run(id, mode, id, mode, id, mode, id, mode, src, id);
      }

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  saveCorporateActions(db: DatabaseSync, actions: CorporateAction[]): void {
    if (actions.length === 0) return;
    const stmt = db.prepare(`
      INSERT OR IGNORE INTO corporate_actions (
        symbol, exchange, isin, ex_date, action_type, ratio_numerator, ratio_denominator, cash_amount, raw_subject, source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    db.exec('BEGIN');
    try {
      for (const a of actions) {
        stmt.run(
          a.symbol,
          a.exchange,
          a.isin ?? null,
          a.exDate,
          a.actionType,
          a.ratioNumerator ?? null,
          a.ratioDenominator ?? null,
          a.cashAmount ?? null,
          a.rawSubject ?? null,
          a.source
        );
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // Keep the history from one provider. Prefer a complete response, retaining the
  // newest valid partial response only when none can supply the requested slot.
  private async fetchV7Series<T extends DailyCandle>(
    db: DatabaseSync,
    providers: MarketDataProvider[],
    fetchSeries: (provider: MarketDataProvider) => Promise<T[]>,
    expected: string
  ): Promise<T[]> {
    let best: T[] = [];
    let latest = '';
    let lastError: unknown;
    let paused: ProviderError | undefined;
    for (const provider of providers) {
      if (!provider.isEnabled()) continue;
      if ('getCooldownUntil' in provider && typeof provider.getCooldownUntil === 'function') {
        const until = provider.getCooldownUntil();
        if (until) {
          const seconds = Math.ceil((Date.parse(until) - Date.now()) / 1000);
          if (seconds > 0) {
            // A skipped request can't tell us that the symbol has no history.
            if (seconds < (paused?.retryAfterSeconds ?? Infinity)) {
              paused = new ProviderError(provider.id, 'RATE_LIMITED', `${provider.id} cooling down for ${seconds}s`, {
                retryAfterSeconds: seconds,
              });
            }
            continue;
          }
        }
      }

      const start = Date.now();
      let bars: T[];
      try {
        bars = await fetchSeries(provider);
      } catch (err) {
        lastError = err;
        this.recordV7ErrorTelemetry(db, provider.id, err, 'V7 fetch failed');
        continue;
      }
      const last = bars.at(-1);
      const received = last?.candleStart ?? last?.sessionDate;
      this.recordProviderTelemetry(db, provider.id, {
        requestsDelta: 1,
        successDelta: last ? 1 : 0,
        failedDelta: last ? 0 : 1,
        responseMs: Date.now() - start,
        lastVerifiedCandle: received,
        lastError: last ? null : 'No valid finalized bars in response.',
      });
      if (!received) continue;
      if (received >= expected) return bars;
      if (received > latest) {
        best = bars;
        latest = received;
      }
    }
    if (!best.length && paused) throw paused;
    if (!best.length && lastError) throw lastError;
    return best;
  }

  async fetchV7DailyCandles(
    db: DatabaseSync,
    params: Parameters<MarketDataProvider['fetchHistoricalDaily']>[0] & { now?: Date }
  ): Promise<DailyCandle[]> {
    const now = params.now ?? new Date();
    const expected = getLatestExpectedCompletedSession(now);
    const providers: MarketDataProvider[] = [this.yahoo, this.eodhd];
    // Only the keyed TejHQ endpoint provides native adjusted daily prices.
    if (process.env.TEJHQ_API_KEY?.trim() || params.adjustmentMode === 'RAW') providers.push(this.tejhq);
    if (params.adjustmentMode === 'RAW') providers.push(this.alphaVantage);
    return this.fetchV7Series(db, providers, async provider => {
      const raw = await provider.fetchHistoricalDaily(params);
      const matching = raw.filter(c =>
        c.isFinal && (!c.timeframe || c.timeframe === '1d') &&
        c.symbol === params.symbol.toUpperCase() && c.exchange === params.exchange &&
        c.adjustmentMode === params.adjustmentMode && c.sessionDate >= params.from &&
        c.sessionDate <= params.to && isDailyCandleFinalAt(c.sessionDate, now)
      );
      return validateCandles(matching).validCandles;
    }, expected < params.to ? expected : params.to);
  }

  async fetchV7Intraday30mCandles(
    db: DatabaseSync,
    params: Parameters<NonNullable<MarketDataProvider['fetchHistorical30m']>>[0]
  ): Promise<MarketCandle[]> {
    const expected = getLatestCompleted30mCandle(new Date(params.toMs), params.includeShortenedClosingCandle);
    const slots = new Map<string, ReturnType<typeof getSession30mSlotsForDate>>();
    return this.fetchV7Series(db, this.get30mProviders(), async provider => {
      if (!provider.fetchHistorical30m) return [];
      const raw = await provider.fetchHistorical30m(params);
      const matching = raw.filter(c => {
        if (c.timeframe !== '30m' || !c.isFinal || c.symbol !== params.symbol.toUpperCase() ||
            c.exchange !== params.exchange || c.adjustmentMode !== params.adjustmentMode ||
            !c.candleStart || !c.candleEnd || !c.sessionDate) return false;
        if (!slots.has(c.sessionDate)) {
          slots.set(c.sessionDate, getSession30mSlotsForDate(c.sessionDate, params.includeShortenedClosingCandle));
        }
        const slot = slots.get(c.sessionDate)?.find(s => s.candleStart === c.candleStart);
        return slot && slot.startMs >= params.fromMs && slot.endMs <= params.toMs &&
          slot.candleEnd === c.candleEnd && slot.durationMinutes === c.durationMinutes;
      });
      return validateCandles(matching).validCandles as MarketCandle[];
    }, expected.candleStart);
  }

  /**
   * Managed V7 benchmark daily candle fetcher routed through ProviderManager.
   */
  async fetchV7BenchmarkDaily(
    db: DatabaseSync,
    params: { benchmarkSymbol: string; from: string; to: string; now?: Date }
  ): Promise<BenchmarkCandle[]> {
    const startedAt = Date.now();
    try {
      const raw = await this.yahoo.fetchBenchmarkHistory(params);
      const valid = raw.filter(
        (c) =>
          c.isFinal && c.symbol === params.benchmarkSymbol && (!c.timeframe || c.timeframe === '1d') &&
          c.sessionDate >= params.from && c.sessionDate <= params.to &&
          isDailyCandleFinalAt(c.sessionDate, params.now) &&
          Number.isFinite(c.volume) && c.volume >= 0 && c.low > 0 &&
          Number.isFinite(c.open) &&
          Number.isFinite(c.high) &&
          Number.isFinite(c.low) &&
          Number.isFinite(c.close) &&
          c.open > 0 &&
          c.high >= Math.max(c.open, c.close, c.low) &&
          c.low <= Math.min(c.open, c.close, c.high)
      );
      this.recordProviderTelemetry(db, 'YAHOO', {
        requestsDelta: 1,
        successDelta: valid.length > 0 ? 1 : 0,
        responseMs: Date.now() - startedAt,
        lastVerifiedCandle: valid.length > 0 ? valid[valid.length - 1].sessionDate : undefined,
        lastError: null,
      });
      return valid;
    } catch (err) {
      this.recordV7ErrorTelemetry(db, 'YAHOO', err, 'V7 benchmark fetch error');
      throw err;
    }
  }

  private recordV7ErrorTelemetry(db: DatabaseSync, providerId: string, err: unknown, fallbackMsg: string): void {
    const msg = err instanceof Error ? err.message : fallbackMsg;
    if (err instanceof ProviderError && (err.code === 'HTTP_429' || err.code === 'RATE_LIMITED')) {
      const retrySec = err.retryAfterSeconds ?? 120;
      this.recordProviderTelemetry(db, providerId, {
        requestsDelta: 1,
        failedDelta: 1,
        rateLimitDelta: 1,
        cooldownUntil: new Date(Date.now() + retrySec * 1000).toISOString(),
        lastError: msg,
      });
    } else if (err instanceof ProviderError && err.code === 'AUTHENTICATION_FAILED') {
      this.recordProviderTelemetry(db, providerId, {
        requestsDelta: 1,
        failedDelta: 1,
        authDisabled: true,
        authDisabledReason: msg,
        lastError: msg,
      });
    } else {
      this.recordProviderTelemetry(db, providerId, {
        requestsDelta: 1,
        failedDelta: 1,
        lastError: msg,
      });
    }
  }
}

export const providerManager = new ProviderManager();
