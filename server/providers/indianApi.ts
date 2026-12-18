/**
 * IndianAPI (https://indianapi.in) Verified Free-Tier NSE Equity Adapter.
 *
 * Verified documented capabilities & free-tier constraints:
 * - Auth: `X-Api-Key: <INDIANAPI_API_KEY>` (server-side env var only).
 * - Free-tier rate limits: 20 calls/min, max 2 concurrent requests, credit pooling.
 * - Intraday endpoint (`POST https://analyst.indianapi.in/intraday` or stock intraday feed):
 *   5m intervals during market hours / 1m post-close, IST timestamps.
 * - Strict OHLCV validation: Only constructs canonical NSE 30M candles when full OHLCV
 *   (`open, high, low, close, volume`) and valid IST timestamps are returned. Price-only
 *   payloads (missing OHLC or volume) are strictly rejected without fabricating data.
 */
import { z } from 'zod';
import { MARKET_CONFIG } from '../config/market.ts';
import { parseIntradayTimestampToMs, type SubHourlyBarInput } from '../quant/session1h.ts';
import { aggregateSub30mToNse30m } from '../quant/session30m.ts';
import type { AdjustmentMode, DailyCandle, MarketCandle } from '../types.ts';
import {
  fetchWithTimeoutAndBackoff,
  ProviderError,
  type MarketDataProvider,
  type ProviderCapabilities,
  type ProviderHealthStatus,
} from './types.ts';

const INDIANAPI_ANALYST_BASE = 'https://analyst.indianapi.in';
const INDIANAPI_STOCK_BASE = 'https://stock.indianapi.in';

const finiteNumSchema = z.union([z.number(), z.string()]).transform((val, ctx) => {
  const n = typeof val === 'number' ? val : Number(val.trim());
  if (!Number.isFinite(n)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Expected finite number' });
    return z.NEVER;
  }
  return n;
});

const indianApiBarSchema = z
  .object({
    timestamp: z.union([z.string(), z.number()]).optional(),
    datetime: z.union([z.string(), z.number()]).optional(),
    time: z.union([z.string(), z.number()]).optional(),
    date: z.union([z.string(), z.number()]).optional(),
    open: finiteNumSchema.optional(),
    high: finiteNumSchema.optional(),
    low: finiteNumSchema.optional(),
    close: finiteNumSchema.optional(),
    volume: finiteNumSchema.optional(),
    o: finiteNumSchema.optional(),
    h: finiteNumSchema.optional(),
    l: finiteNumSchema.optional(),
    c: finiteNumSchema.optional(),
    v: finiteNumSchema.optional(),
  })
  .passthrough();

const indianApiEnvelopeSchema = z.union([
  z.array(z.unknown()),
  z
    .object({
      data: z.unknown().optional(),
      candles: z.array(z.unknown()).optional(),
      bars: z.array(z.unknown()).optional(),
      intraday: z.array(z.unknown()).optional(),
      datasets: z.array(z.unknown()).optional(),
      interval: z.string().optional(),
      error: z.unknown().optional(),
      message: z.string().optional(),
    })
    .passthrough(),
]);

export interface ParsedIndianApi30mResult {
  candles: MarketCandle[];
  rejectedRows: number;
  priceOnlyRejected: boolean;
  sourceIntervalMinutes: 1 | 5 | 15;
}

/**
 * Pure Zod-validated parser for IndianAPI intraday OHLCV payloads.
 * Strictly validates that complete OHLC + non-negative volume exist before rolling into NSE 30M bars.
 */
export function parseIndianApiIntradayTo30m(
  rawJson: unknown,
  params: {
    symbol: string;
    exchange: 'NSE' | 'BSE';
    adjustmentMode: AdjustmentMode;
    sourceIntervalMinutes?: 1 | 5 | 15;
    includeShortenedClosingCandle?: boolean;
    nowMs?: number;
  }
): ParsedIndianApi30mResult {
  const envelope = indianApiEnvelopeSchema.safeParse(rawJson);
  if (!envelope.success) {
    throw new ProviderError('INDIANAPI', 'INVALID_RESPONSE', 'IndianAPI returned malformed JSON envelope');
  }

  let rows: unknown[] = [];
  let inferredInterval: 1 | 5 | 15 = params.sourceIntervalMinutes ?? 5;

  if (Array.isArray(envelope.data)) {
    rows = envelope.data;
  } else {
    const obj = envelope.data;
    if (typeof obj.interval === 'string') {
      if (obj.interval.includes('15')) inferredInterval = 15;
      else if (obj.interval === '1m' || obj.interval === '1min') inferredInterval = 1;
      else inferredInterval = 5;
    }
    if (Array.isArray(obj.candles)) rows = obj.candles;
    else if (Array.isArray(obj.bars)) rows = obj.bars;
    else if (Array.isArray(obj.intraday)) rows = obj.intraday;
    else if (Array.isArray(obj.data)) rows = obj.data;
    else if (obj.data && typeof obj.data === 'object') {
      const inner = obj.data as Record<string, unknown>;
      if (Array.isArray(inner.candles)) rows = inner.candles;
      else if (Array.isArray(inner.bars)) rows = inner.bars;
      else if (Array.isArray(inner.intraday)) rows = inner.intraday;
      else if (Array.isArray(inner.values)) rows = inner.values;
    } else if (Array.isArray(obj.datasets)) {
      // Stock historical datasets often only contain Price/DMA without full OHLCV
      return {
        candles: [],
        rejectedRows: obj.datasets.length,
        priceOnlyRejected: true,
        sourceIntervalMinutes: inferredInterval,
      };
    }
  }

  if (rows.length === 0) {
    return {
      candles: [],
      rejectedRows: 0,
      priceOnlyRejected: false,
      sourceIntervalMinutes: inferredInterval,
    };
  }

  const cleanSymbol = params.symbol.trim().toUpperCase();
  const subBars: SubHourlyBarInput[] = [];
  let rejectedRows = 0;
  let sawPriceWithoutOhlc = 0;

  for (const rawRow of rows) {
    // Support standard OHLCV array tuple [ts, open, high, low, close, volume]
    if (Array.isArray(rawRow)) {
      if (rawRow.length < 5) {
        sawPriceWithoutOhlc++;
        rejectedRows++;
        continue;
      }
      const tsMs = parseIntradayTimestampToMs(rawRow[0]);
      const open = Number(rawRow[1]);
      const high = Number(rawRow[2]);
      const low = Number(rawRow[3]);
      const close = Number(rawRow[4]);
      const volume = rawRow.length >= 6 ? Number(rawRow[5]) : NaN;
      if (
        tsMs === null ||
        !(open > 0 && high > 0 && low > 0 && close > 0) ||
        high < Math.max(open, close, low) ||
        low > Math.min(open, close, high) ||
        !Number.isFinite(volume) ||
        volume < 0
      ) {
        rejectedRows++;
        continue;
      }
      subBars.push({
        symbol: cleanSymbol,
        exchange: params.exchange,
        timestampMs: tsMs,
        open,
        high,
        low,
        close,
        volume,
        source: 'INDIANAPI',
        adjustmentMode: params.adjustmentMode,
      });
      continue;
    }

    const parsed = indianApiBarSchema.safeParse(rawRow);
    if (!parsed.success) {
      rejectedRows++;
      continue;
    }
    const b = parsed.data;
    const rawTs = b.timestamp ?? b.datetime ?? b.time ?? b.date;
    const tsMs = parseIntradayTimestampToMs(rawTs);
    const open = b.open ?? b.o;
    const high = b.high ?? b.h;
    const low = b.low ?? b.l;
    const close = b.close ?? b.c;
    const volume = b.volume ?? b.v;

    if (
      typeof open !== 'number' ||
      typeof high !== 'number' ||
      typeof low !== 'number' ||
      typeof close !== 'number' ||
      typeof volume !== 'number'
    ) {
      if (typeof (b as Record<string, unknown>).price === 'number' || typeof close === 'number') {
        sawPriceWithoutOhlc++;
      }
      rejectedRows++;
      continue;
    }

    if (
      tsMs === null ||
      !(open > 0 && high > 0 && low > 0 && close > 0 && volume >= 0) ||
      high < Math.max(open, close, low) ||
      low > Math.min(open, close, high)
    ) {
      rejectedRows++;
      continue;
    }

    subBars.push({
      symbol: cleanSymbol,
      exchange: params.exchange,
      timestampMs: tsMs,
      open,
      high,
      low,
      close,
      volume,
      source: 'INDIANAPI',
      adjustmentMode: params.adjustmentMode,
    });
  }

  if (subBars.length === 0) {
    return {
      candles: [],
      rejectedRows,
      priceOnlyRejected: sawPriceWithoutOhlc > 0,
      sourceIntervalMinutes: inferredInterval,
    };
  }

  // Infer spacing when possible (1m vs 5m vs 15m) if caller didn't override
  if (!params.sourceIntervalMinutes && subBars.length >= 2) {
    const sortedTs = subBars.map((s) => s.timestampMs).sort((a, b) => a - b);
    let minGapMs = Infinity;
    for (let i = 1; i < sortedTs.length; i++) {
      const gap = sortedTs[i] - sortedTs[i - 1];
      if (gap >= 55_000 && gap < minGapMs) minGapMs = gap;
    }
    if (minGapMs <= 90_000) inferredInterval = 1;
    else if (minGapMs >= 14 * 60_000 && minGapMs <= 16 * 60_000) inferredInterval = 15;
    else inferredInterval = 5;
  }

  const aggregated = aggregateSub30mToNse30m(subBars, inferredInterval, {
    includeShortenedClosingCandle:
      params.includeShortenedClosingCandle ?? MARKET_CONFIG.includeShortenedClosingCandle,
    nowMs: params.nowMs ?? Date.now(),
  });

  return {
    candles: aggregated.candles,
    rejectedRows: rejectedRows + aggregated.rejectedOutOfSessionBars,
    priceOnlyRejected: false,
    sourceIntervalMinutes: inferredInterval,
  };
}

export class IndianApiProvider implements MarketDataProvider {
  readonly id = 'INDIANAPI';
  readonly name = 'IndianAPI (NSE Intraday 5m/1m → 30M Rollup)';
  readonly capabilities: ProviderCapabilities = {
    supportsIntraday30m: true, // Supported via verified 5m/1m OHLCV -> canonical NSE 30M rollup
    supportsHourlyOHLCV: false,
    supportsMinuteOHLCV: true,
    supportsDailyOHLCV: true,
    supportsIndexHistory: false,
    supportsBatchRequests: false,
    maxSymbolsPerRequest: 1,
    historicalLookbackDays: 5,
    requestsPerSecond: null,
    requestsPerMinute: 20, // Documented free-tier limit: 20 calls/min
    requestsPerDay: null,
    publicationDelayMinutes: 1,
    supportedExchanges: ['NSE', 'BSE'],
    freeTierAvailable: true,
    usageRestrictions:
      'Free tier requires INDIANAPI_API_KEY (X-Api-Key header): 20 req/min, max 2 concurrent requests. Only complete OHLCV intraday bars are rolled into canonical 30M candles.',

    supportsIntraday1h: false,
    supportedIntradayIntervals: ['1m', '5m', '30m'],
    maxIntradayLookbackDays: 5,
    hourlyDelayMinutes: null,
    supportsBatchIntraday: false,
    maxBatchSymbols: 1,
    supportsIndexIntraday: false,
    requiresApiKey: true,
    supportsDailyEod: true,
    supportsSnapshots: false,
    supportsCorporateActions: false,
    tierNote:
      'Verified free tier (indianapi.in): requires INDIANAPI_API_KEY, 20 calls/min, max 2 concurrent requests; rolls 5m/1m OHLCV into canonical NSE 30M bars.',
  };

  private cooldownUntilMs = 0;
  private authDisabled = false;
  private authDisabledReason: string | null = null;
  private last429At: string | null = null;
  private lastSuccessAt: string | null = null;
  private lastVerifiedCandle: string | null = null;
  private avgResponseMs = 0;
  private activeConcurrent = 0;
  private readonly maxConcurrent = 2;
  private readonly requestTimestamps: number[] = [];
  private readonly minuteTimestamps: number[] = [];
  private readonly inFlight = new Map<string, Promise<MarketCandle[]>>();

  private getApiKey(): string | undefined {
    const k = process.env.INDIANAPI_API_KEY?.trim();
    return k && k.length > 0 ? k : undefined;
  }

  isEnabled(): boolean {
    return Boolean(this.getApiKey()) && !this.authDisabled;
  }

  isAuthDisabled(): boolean {
    return this.authDisabled;
  }

  getAuthDisabledReason(): string | null {
    return this.authDisabledReason;
  }

  markAuthDisabled(reason: string): void {
    this.authDisabled = true;
    this.authDisabledReason = reason;
  }

  clearAuthDisabled(): void {
    this.authDisabled = false;
    this.authDisabledReason = null;
  }

  hydrateCooldown(
    cooldownUntilIso: string | null,
    last429At?: string | null,
    lastSuccessAt?: string | null,
    lastVerifiedCandle?: string | null,
    avgResponseMs?: number | null,
    authDisabled?: boolean,
    authDisabledReason?: string | null
  ): void {
    if (cooldownUntilIso) {
      const ms = Date.parse(cooldownUntilIso);
      if (Number.isFinite(ms) && ms > this.cooldownUntilMs) {
        this.cooldownUntilMs = ms;
      }
    }
    if (last429At) this.last429At = last429At;
    if (lastSuccessAt) this.lastSuccessAt = lastSuccessAt;
    if (lastVerifiedCandle) this.lastVerifiedCandle = lastVerifiedCandle;
    if (typeof avgResponseMs === 'number' && Number.isFinite(avgResponseMs) && avgResponseMs > 0) {
      this.avgResponseMs = avgResponseMs;
    }
    if (authDisabled) {
      this.authDisabled = true;
      this.authDisabledReason = authDisabledReason ?? 'API key rejected (HTTP 401/403)';
    }
  }

  getCooldownUntil(): string | null {
    return this.cooldownUntilMs > Date.now() ? new Date(this.cooldownUntilMs).toISOString() : null;
  }

  getAvgResponseMs(): number | null {
    return this.avgResponseMs > 0 ? Math.round(this.avgResponseMs) : null;
  }

  getRequestsLastHour(): number {
    const cutoff = Date.now() - 3_600_000;
    while (this.requestTimestamps.length > 0 && this.requestTimestamps[0] < cutoff) {
      this.requestTimestamps.shift();
    }
    return this.requestTimestamps.length;
  }

  private async acquireSlot(): Promise<void> {
    if (this.authDisabled) {
      throw new ProviderError(
        this.id,
        'AUTHENTICATION_FAILED',
        this.authDisabledReason ?? 'IndianAPI disabled after authentication failure'
      );
    }
    if (Date.now() < this.cooldownUntilMs) {
      const waitSec = Math.ceil((this.cooldownUntilMs - Date.now()) / 1000);
      throw new ProviderError(this.id, 'RATE_LIMITED', `IndianAPI in cooldown (${waitSec}s remaining)`, {
        retryAfterSeconds: waitSec,
        statusCode: 429,
      });
    }

    // Enforce free-tier max 2 concurrent requests
    let waited = 0;
    while (this.activeConcurrent >= this.maxConcurrent && waited < 15_000) {
      await new Promise((r) => setTimeout(r, 100));
      waited += 100;
    }

    // Enforce 20 requests/minute sliding window (safe margin: 18/min)
    const now = Date.now();
    const minCutoff = now - 60_000;
    while (this.minuteTimestamps.length > 0 && this.minuteTimestamps[0] < minCutoff) {
      this.minuteTimestamps.shift();
    }
    if (this.minuteTimestamps.length >= 18) {
      const waitMs = Math.max(250, this.minuteTimestamps[0] + 60_000 - now + 150);
      if (waitMs > 10_000) {
        this.cooldownUntilMs = Date.now() + waitMs;
        throw new ProviderError(
          this.id,
          'RATE_LIMITED',
          `IndianAPI free-tier 20 req/min budget reached; pausing ${Math.ceil(waitMs / 1000)}s`,
          { retryAfterSeconds: Math.ceil(waitMs / 1000), statusCode: 429 }
        );
      }
      await new Promise((r) => setTimeout(r, waitMs));
    }

    this.activeConcurrent++;
    const ts = Date.now();
    this.minuteTimestamps.push(ts);
    this.requestTimestamps.push(ts);
  }

  private releaseSlot(): void {
    this.activeConcurrent = Math.max(0, this.activeConcurrent - 1);
  }

  async fetchHistorical30m(params: {
    symbol: string;
    exchange: 'NSE' | 'BSE';
    fromMs: number;
    toMs: number;
    adjustmentMode: AdjustmentMode;
    includeShortenedClosingCandle?: boolean;
  }): Promise<MarketCandle[]> {
    const key = this.getApiKey();
    if (!key) {
      throw new ProviderError(this.id, 'KEY_REQUIRED', 'INDIANAPI_API_KEY not configured');
    }
    const cleanSymbol = params.symbol.trim().toUpperCase();
    if (!cleanSymbol) return [];

    const dedupeKey = `${this.id}:${params.exchange}:${cleanSymbol}:30m:${Math.floor(params.toMs / 300_000)}`;
    const existing = this.inFlight.get(dedupeKey);
    if (existing) return await existing;

    const run = (async () => {
      await this.acquireSlot();
      const startedAt = Date.now();
      try {
        const res = await fetchWithTimeoutAndBackoff(
          `${INDIANAPI_ANALYST_BASE}/intraday`,
          {
            method: 'POST',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
              'X-Api-Key': key,
            },
            body: JSON.stringify({
              symbol: cleanSymbol,
              exchange: params.exchange,
            }),
          },
          this.id,
          1,
          10_000,
          { retry429: false }
        );

        const elapsed = Math.max(1, Date.now() - startedAt);
        this.avgResponseMs = this.avgResponseMs > 0 ? this.avgResponseMs * 0.8 + elapsed * 0.2 : elapsed;

        if (res.status === 401 || res.status === 403) {
          const reason = `IndianAPI rejected INDIANAPI_API_KEY (HTTP ${res.status})`;
          this.markAuthDisabled(reason);
          throw new ProviderError(this.id, 'AUTHENTICATION_FAILED', reason, { statusCode: res.status });
        }
        if (res.status === 404) {
          throw new ProviderError(
            this.id,
            'UNSUPPORTED_SYMBOL',
            `IndianAPI intraday endpoint returned 404 for ${cleanSymbol}`,
            { statusCode: 404 }
          );
        }
        if (!res.ok) {
          throw new ProviderError(this.id, 'UNAVAILABLE', `IndianAPI HTTP ${res.status}`, {
            statusCode: res.status,
          });
        }

        let json: unknown;
        try {
          json = await res.json();
        } catch {
          throw new ProviderError(this.id, 'INVALID_RESPONSE', 'IndianAPI returned invalid JSON');
        }

        const parsed = parseIndianApiIntradayTo30m(json, {
          symbol: cleanSymbol,
          exchange: params.exchange,
          adjustmentMode: params.adjustmentMode,
          includeShortenedClosingCandle: params.includeShortenedClosingCandle,
        });

        if (parsed.priceOnlyRejected) {
          throw new ProviderError(
            this.id,
            'INVALID_RESPONSE',
            'IndianAPI returned price-only points without complete OHLCV; rejected without fabricating candles'
          );
        }

        this.lastSuccessAt = new Date().toISOString();
        if (parsed.candles.length > 0) {
          this.lastVerifiedCandle = parsed.candles[parsed.candles.length - 1].candleStart;
        }
        return parsed.candles.filter((c) => Date.parse(c.candleStart) >= params.fromMs - 86400_000);
      } catch (err) {
        if (err instanceof ProviderError && (err.code === 'HTTP_429' || err.code === 'RATE_LIMITED')) {
          const sec = err.retryAfterSeconds ?? 90;
          this.cooldownUntilMs = Date.now() + sec * 1000;
          this.last429At = new Date().toISOString();
        }
        throw err;
      } finally {
        this.releaseSlot();
      }
    })();

    this.inFlight.set(dedupeKey, run);
    try {
      return await run;
    } finally {
      this.inFlight.delete(dedupeKey);
    }
  }

  async fetchHistoricalDaily(): Promise<DailyCandle[]> {
    return [];
  }

  async fetchLatestDaily(): Promise<DailyCandle | null> {
    return null;
  }

  getCachedStatus(): ProviderHealthStatus {
    const checkedAt = new Date().toISOString();
    const key = this.getApiKey();
    if (!key) {
      return {
        providerId: this.id,
        name: this.name,
        enabled: false,
        configured: false,
        status: 'KEY_NOT_CONFIGURED',
        quotaLimit: 20,
        quotaRemaining: null,
        latestAvailableSession: this.lastVerifiedCandle,
        cooldownUntil: null,
        requestsLastHour: this.getRequestsLastHour(),
        avgResponseMs: this.getAvgResponseMs(),
        last429At: this.last429At,
        lastSuccessAt: this.lastSuccessAt,
        authDisabled: false,
        authDisabledReason: null,
        capabilities: this.capabilities,
        message: 'INDIANAPI_API_KEY not configured in server secrets. Add key to enable free-tier NSE intraday 30M rollup fallback.',
        checkedAt,
      };
    }

    if (this.authDisabled) {
      return {
        providerId: this.id,
        name: this.name,
        enabled: false,
        configured: true,
        status: 'AUTHENTICATION_FAILED',
        quotaLimit: 20,
        quotaRemaining: 0,
        latestAvailableSession: this.lastVerifiedCandle,
        cooldownUntil: null,
        requestsLastHour: this.getRequestsLastHour(),
        avgResponseMs: this.getAvgResponseMs(),
        last429At: this.last429At,
        lastSuccessAt: this.lastSuccessAt,
        authDisabled: true,
        authDisabledReason: this.authDisabledReason,
        capabilities: this.capabilities,
        message: this.authDisabledReason ?? 'Disabled due to API key rejection (HTTP 401/403). Update INDIANAPI_API_KEY and re-probe.',
        checkedAt,
      };
    }

    if (Date.now() < this.cooldownUntilMs) {
      return {
        providerId: this.id,
        name: this.name,
        enabled: true,
        configured: true,
        status: 'RATE_LIMITED',
        quotaLimit: 20,
        quotaRemaining: 0,
        latestAvailableSession: this.lastVerifiedCandle,
        cooldownUntil: new Date(this.cooldownUntilMs).toISOString(),
        requestsLastHour: this.getRequestsLastHour(),
        avgResponseMs: this.getAvgResponseMs(),
        last429At: this.last429At,
        lastSuccessAt: this.lastSuccessAt,
        authDisabled: false,
        authDisabledReason: null,
        capabilities: this.capabilities,
        message: `Rate limit cooldown active until ${new Date(this.cooldownUntilMs).toISOString()}.`,
        checkedAt,
      };
    }

    return {
      providerId: this.id,
      name: this.name,
      enabled: true,
      configured: true,
      status: this.lastSuccessAt ? 'CONNECTION_VERIFIED' : 'CONFIGURED_UNVERIFIED',
      quotaLimit: 20,
      quotaRemaining: Math.max(0, 20 - this.minuteTimestamps.length),
      latestAvailableSession: this.lastVerifiedCandle,
      cooldownUntil: null,
      requestsLastHour: this.getRequestsLastHour(),
      avgResponseMs: this.getAvgResponseMs(),
      last429At: this.last429At,
      lastSuccessAt: this.lastSuccessAt,
      authDisabled: false,
      authDisabledReason: null,
      capabilities: this.capabilities,
      message: this.lastSuccessAt
        ? `Connected (${this.lastSuccessAt}). ${this.capabilities.tierNote}`
        : `Configured (unverified — no live probe succeeded yet). ${this.capabilities.tierNote}`,
      checkedAt,
    };
  }

  async checkHealthAndQuota(): Promise<ProviderHealthStatus> {
    const checkedAt = new Date().toISOString();
    const key = this.getApiKey();
    if (!key) return this.getCachedStatus();

    // Allow manual live probe to re-test key if previously auth-disabled
    this.clearAuthDisabled();
    if (Date.now() < this.cooldownUntilMs) return this.getCachedStatus();

    const startedAt = Date.now();
    try {
      await this.acquireSlot();
      try {
        const res = await fetchWithTimeoutAndBackoff(
          `${INDIANAPI_STOCK_BASE}/stock?name=RELIANCE`,
          {
            headers: {
              Accept: 'application/json',
              'X-Api-Key': key,
            },
          },
          this.id,
          1,
          10_000,
          { retry429: false }
        );
        const elapsed = Math.max(1, Date.now() - startedAt);
        this.avgResponseMs = this.avgResponseMs > 0 ? this.avgResponseMs * 0.8 + elapsed * 0.2 : elapsed;

        if (res.status === 401 || res.status === 403) {
          const reason = `IndianAPI key rejected (HTTP ${res.status})`;
          this.markAuthDisabled(reason);
          return this.getCachedStatus();
        }
        if (!res.ok) {
          throw new ProviderError(this.id, 'UNAVAILABLE', `IndianAPI HTTP ${res.status}`, {
            statusCode: res.status,
          });
        }
        this.lastSuccessAt = new Date().toISOString();
        return {
          ...this.getCachedStatus(),
          status: 'CONNECTION_VERIFIED',
          message: `Connection verified via stock.indianapi.in (${elapsed}ms). ${this.capabilities.tierNote}`,
          checkedAt,
        };
      } finally {
        this.releaseSlot();
      }
    } catch (err) {
      const code = err instanceof ProviderError ? err.code : null;
      if (code === 'HTTP_429' || code === 'RATE_LIMITED') {
        const sec = err instanceof ProviderError ? err.retryAfterSeconds ?? 90 : 90;
        this.cooldownUntilMs = Date.now() + sec * 1000;
        this.last429At = new Date().toISOString();
      }
      return {
        ...this.getCachedStatus(),
        status:
          code === 'HTTP_429' || code === 'RATE_LIMITED'
            ? 'RATE_LIMITED'
            : code === 'AUTHENTICATION_FAILED'
              ? 'AUTHENTICATION_FAILED'
              : 'ERROR',
        message: err instanceof Error ? err.message : 'IndianAPI health probe failed',
        checkedAt,
      };
    }
  }
}
