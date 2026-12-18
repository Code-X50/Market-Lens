import { z } from 'zod';
import { MARKET_CONFIG } from '../config/market.ts';
import {
  formatIstSessionDate,
  matchNse1hSlotFromStartMs,
  parseIntradayTimestampToMs,
  type SubHourlyBarInput,
} from '../quant/session1h.ts';
import { aggregateSub30mToNse30m } from '../quant/session30m.ts';
import type { AdjustmentMode, DailyCandle, MarketCandle } from '../types.ts';
import {
  fetchWithTimeoutAndBackoff,
  ProviderError,
  type MarketDataProvider,
  type ProviderCapabilities,
  type ProviderHealthStatus,
} from './types.ts';

const DATACEDAR_BASE_URL = 'https://api.datacedar.com/v3';

const numericFieldSchema = z.union([z.number(), z.string()]).transform((val, ctx) => {
  const n = typeof val === 'number' ? val : Number(val.trim());
  if (!Number.isFinite(n)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid finite number' });
    return z.NEVER;
  }
  return n;
});

const optionalVolumeSchema = z
  .union([z.number(), z.string(), z.null(), z.undefined()])
  .transform((val) => {
    if (val === null || val === undefined) return 0;
    const n = typeof val === 'number' ? val : Number(val.trim());
    return Number.isFinite(n) && n >= 0 ? n : 0;
  });

const dataCedarBarSchema = z
  .object({
    sid: z.string().optional(),
    symbol: z.string().optional(),
    timeframe: z.string().optional(),
    ts_ms: z.union([z.string(), z.number()]).optional(),
    t: z.union([z.string(), z.number()]).optional(),
    timestamp: z.union([z.string(), z.number()]).optional(),
    open: numericFieldSchema.optional(),
    high: numericFieldSchema.optional(),
    low: numericFieldSchema.optional(),
    close: numericFieldSchema.optional(),
    o: numericFieldSchema.optional(),
    h: numericFieldSchema.optional(),
    l: numericFieldSchema.optional(),
    c: numericFieldSchema.optional(),
    volume: optionalVolumeSchema.optional(),
    v: optionalVolumeSchema.optional(),
    vwap: z.union([z.number(), z.string(), z.null()]).optional(),
  })
  .passthrough();

const dataCedarEnvelopeSchema = z
  .object({
    data: z.union([z.array(z.unknown()), z.record(z.string(), z.array(z.unknown()))]).optional(),
    bars: z.union([z.array(z.unknown()), z.record(z.string(), z.array(z.unknown()))]).optional(),
    pagination: z
      .object({
        next_cursor: z.string().nullable().optional(),
      })
      .passthrough()
      .optional(),
    error: z
      .object({
        code: z.string().optional(),
        message: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export interface ParsedDataCedarBatchResult {
  candlesBySymbol: Map<string, MarketCandle[]>;
  rejectedRows: number;
  nextCursor: string | null;
}

function extractRawRowsBySymbol(
  rawContainer: unknown[] | Record<string, unknown[]>,
  cleanedSymbols: string[],
  exchange: 'NSE' | 'BSE'
): Map<string, unknown[]> {
  const rawRowsBySymbol = new Map<string, unknown[]>();
  if (Array.isArray(rawContainer)) {
    const fallbackSym = cleanedSymbols[0];
    for (const item of rawContainer) {
      let targetSym = fallbackSym;
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        if (typeof rec.symbol === 'string' && rec.symbol.trim()) {
          targetSym = rec.symbol.trim().toUpperCase();
        } else if (typeof rec.sid === 'string' && rec.sid.includes(':')) {
          targetSym = rec.sid.split(':')[1].trim().toUpperCase();
        }
      }
      // v3 may put the exchange prefix in symbol itself, e.g. NSE:RELIANCE.
      if (targetSym?.startsWith(`${exchange}:`)) targetSym = targetSym.slice(exchange.length + 1);
      if (!targetSym || !cleanedSymbols.includes(targetSym)) continue;
      if (!rawRowsBySymbol.has(targetSym)) rawRowsBySymbol.set(targetSym, []);
      rawRowsBySymbol.get(targetSym)!.push(item);
    }
  } else {
    const lowerMap = new Map<string, unknown[]>();
    for (const [k, rows] of Object.entries(rawContainer)) {
      if (Array.isArray(rows)) {
        lowerMap.set(k.trim().toLowerCase(), rows);
      }
    }
    const exLower = exchange.toLowerCase();
    for (const sym of cleanedSymbols) {
      const symLower = sym.toLowerCase();
      const rows = lowerMap.get(`${exLower}:${symLower}`) ?? lowerMap.get(symLower) ?? [];
      rawRowsBySymbol.set(sym, rows);
    }
  }
  return rawRowsBySymbol;
}

/**
 * Pure, schema-validated parser for DataCedar v3 sub-30m bars (15m / 5m / 1m) aggregated
 * locally into canonical NSE 09:15-aligned 30M bars via `aggregateSub30mToNse30m`.
 */
export function parseDataCedarSubBarsTo30m(
  rawJson: unknown,
  params: {
    symbols: string[];
    exchange: 'NSE' | 'BSE';
    sourceIntervalMinutes: 1 | 5 | 15;
    adjustmentMode: AdjustmentMode;
    includeShortenedClosingCandle?: boolean;
    nowMs?: number;
  }
): ParsedDataCedarBatchResult {
  const envelope = dataCedarEnvelopeSchema.safeParse(rawJson);
  if (!envelope.success) {
    throw new ProviderError('DATACEDAR', 'INVALID_RESPONSE', 'DataCedar returned malformed JSON envelope');
  }

  const payload = envelope.data;
  const rawContainer = payload.data ?? payload.bars;
  const includeShort = params.includeShortenedClosingCandle ?? MARKET_CONFIG.includeShortenedClosingCandle;
  const nowMs = params.nowMs ?? Date.now();
  const candlesBySymbol = new Map<string, MarketCandle[]>();
  const cleanedSymbols = params.symbols
    .filter((s): s is string => typeof s === 'string')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  for (const sym of cleanedSymbols) {
    candlesBySymbol.set(sym, []);
  }

  if (!rawContainer) {
    return {
      candlesBySymbol,
      rejectedRows: 0,
      nextCursor: payload.pagination?.next_cursor ?? null,
    };
  }

  const rawRowsBySymbol = extractRawRowsBySymbol(rawContainer, cleanedSymbols, params.exchange);
  let rejectedRows = 0;

  for (const sym of cleanedSymbols) {
    const rows = rawRowsBySymbol.get(sym) ?? [];
    const subBars: SubHourlyBarInput[] = [];
    for (const rawRow of rows) {
      const parsedBar = dataCedarBarSchema.safeParse(rawRow);
      if (!parsedBar.success) {
        rejectedRows++;
        continue;
      }
      const b = parsedBar.data;
      // A complete 30m bucket requires complete, correctly adjusted sub-bars.
      const adjustment = String(b.adjustment ?? '').toLowerCase();
      const interval = b.timeframe?.toLowerCase().replace(/min$/, 'm');
      const input = rawRow as Record<string, unknown>;
      const rawVolume = input.volume ?? input.v;
      if ((interval && interval !== `${params.sourceIntervalMinutes}m`) ||
          (adjustment && (adjustment === 'raw') !== (params.adjustmentMode === 'RAW')) ||
          (b.expected_minutes != null && Number(b.expected_minutes) !== params.sourceIntervalMinutes) ||
          (b.constituent_minutes != null && Number(b.constituent_minutes) !== params.sourceIntervalMinutes) ||
          rawVolume == null || String(rawVolume).trim() === '' || !Number.isFinite(Number(rawVolume)) ||
          Number(rawVolume) < 0) {
        rejectedRows++;
        continue;
      }
      const rawTs = b.ts_ms ?? b.t ?? b.timestamp;
      const startMs = parseIntradayTimestampToMs(rawTs);
      if (startMs === null) {
        rejectedRows++;
        continue;
      }

      const open = b.open ?? b.o;
      const high = b.high ?? b.h;
      const low = b.low ?? b.l;
      const close = b.close ?? b.c;
      const volume = b.volume ?? b.v ?? 0;

      if (
        typeof open !== 'number' ||
        typeof high !== 'number' ||
        typeof low !== 'number' ||
        typeof close !== 'number' ||
        open <= 0 ||
        high <= 0 ||
        low <= 0 ||
        close <= 0 ||
        high < Math.max(open, close, low) ||
        low > Math.min(open, close, high)
      ) {
        rejectedRows++;
        continue;
      }

      subBars.push({
        symbol: sym,
        exchange: params.exchange,
        timestampMs: startMs,
        open,
        high,
        low,
        close,
        volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
        source: 'DATACEDAR',
        adjustmentMode: params.adjustmentMode,
      });
    }

    const rolled = aggregateSub30mToNse30m(subBars, params.sourceIntervalMinutes, {
      includeShortenedClosingCandle: includeShort,
      nowMs,
    });
    candlesBySymbol.set(sym, rolled.candles);
  }

  return {
    candlesBySymbol,
    rejectedRows,
    nextCursor: payload.pagination?.next_cursor ?? null,
  };
}

/**
 * Pure, schema-validated parser for DataCedar v3 1H bars (retained for compatibility).
 */
export function parseDataCedarBarsPayload(
  rawJson: unknown,
  params: {
    symbols: string[];
    exchange: 'NSE' | 'BSE';
    adjustmentMode: AdjustmentMode;
    includeShortenedClosingCandle?: boolean;
    nowMs?: number;
  }
): ParsedDataCedarBatchResult {
  const envelope = dataCedarEnvelopeSchema.safeParse(rawJson);
  if (!envelope.success) {
    throw new ProviderError('DATACEDAR', 'INVALID_RESPONSE', 'DataCedar returned malformed JSON envelope');
  }

  const payload = envelope.data;
  const rawContainer = payload.data ?? payload.bars;
  const includeShort = params.includeShortenedClosingCandle ?? MARKET_CONFIG.includeShortenedClosingCandle;
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const candlesBySymbol = new Map<string, MarketCandle[]>();
  const cleanedSymbols = params.symbols
    .filter((s): s is string => typeof s === 'string')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  for (const sym of cleanedSymbols) {
    candlesBySymbol.set(sym, []);
  }

  if (!rawContainer) {
    return {
      candlesBySymbol,
      rejectedRows: 0,
      nextCursor: payload.pagination?.next_cursor ?? null,
    };
  }

  const rawRowsBySymbol = extractRawRowsBySymbol(rawContainer, cleanedSymbols, params.exchange);
  let rejectedRows = 0;

  for (const sym of cleanedSymbols) {
    const rows = rawRowsBySymbol.get(sym) ?? [];
    const dedup = new Map<string, MarketCandle>();
    for (const rawRow of rows) {
      const parsedBar = dataCedarBarSchema.safeParse(rawRow);
      if (!parsedBar.success) {
        rejectedRows++;
        continue;
      }
      const b = parsedBar.data;
      const rawTs = b.ts_ms ?? b.t ?? b.timestamp;
      const startMs = parseIntradayTimestampToMs(rawTs);
      if (startMs === null) {
        rejectedRows++;
        continue;
      }

      const open = b.open ?? b.o;
      const high = b.high ?? b.h;
      const low = b.low ?? b.l;
      const close = b.close ?? b.c;
      const volume = b.volume ?? b.v ?? 0;

      if (
        typeof open !== 'number' ||
        typeof high !== 'number' ||
        typeof low !== 'number' ||
        typeof close !== 'number' ||
        open <= 0 ||
        high <= 0 ||
        low <= 0 ||
        close <= 0 ||
        high < Math.max(open, close, low) ||
        low > Math.min(open, close, high)
      ) {
        rejectedRows++;
        continue;
      }

      const slot = matchNse1hSlotFromStartMs(startMs, includeShort);
      if (!slot || slot.endMs > nowMs) {
        continue;
      }

      dedup.set(slot.candleStart, {
        instrumentId: `${params.exchange}:${sym}`,
        symbol: sym,
        exchange: params.exchange,
        timeframe: '1h',
        candleStart: slot.candleStart,
        candleEnd: slot.candleEnd,
        durationMinutes: slot.durationMinutes,
        sessionDate: slot.sessionDate || formatIstSessionDate(startMs),
        open,
        high,
        low,
        close,
        volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
        source: 'DATACEDAR',
        sourceInterval: '1h',
        isSessionPartial: slot.isShortenedClosingCandle,
        dataQuality: 'VALID_SINGLE_SOURCE',
        adjustmentMode: params.adjustmentMode,
        isFinal: true,
        fetchedAt: nowIso,
      });
    }
    candlesBySymbol.set(
      sym,
      Array.from(dedup.values()).sort((a, b) => a.candleStart.localeCompare(b.candleStart))
    );
  }

  return {
    candlesBySymbol,
    rejectedRows,
    nextCursor: payload.pagination?.next_cursor ?? null,
  };
}

export class DataCedarProvider implements MarketDataProvider {
  readonly id = 'DATACEDAR';
  readonly name = 'DataCedar (NSE 15m/1m → 30M Rollup)';
  readonly capabilities: ProviderCapabilities = {
    supportsIntraday30m: true, // Supported via verified 15m/1m -> canonical NSE 30M local rollup
    supportsHourlyOHLCV: true,
    supportsMinuteOHLCV: true,
    supportsDailyOHLCV: true,
    supportsIndexHistory: false,
    supportsBatchRequests: true,
    maxSymbolsPerRequest: 3, // Documented Explorer free tier: 3 symbols/request
    historicalLookbackDays: 7, // Documented Explorer free tier: 7 days intraday
    requestsPerSecond: 1, // Documented Explorer free tier: 1 req/sec
    requestsPerMinute: null,
    requestsPerDay: null,
    publicationDelayMinutes: null,
    supportedExchanges: ['NSE'],
    freeTierAvailable: true,
    usageRestrictions:
      'Explorer Free Tier: 1 req/sec, max 3 symbols/batch, 7d lookback; 30m bars are aggregated locally from 15m (or 1m) bars.',

    supportsIntraday1h: true,
    supportedIntradayIntervals: ['1m', '5m', '15m', '30m', '1h'],
    maxIntradayLookbackDays: 7,
    hourlyDelayMinutes: null,
    supportsBatchIntraday: true,
    maxBatchSymbols: 3,
    supportsIndexIntraday: false,
    requiresApiKey: true,
    supportsDailyEod: true,
    supportsSnapshots: false,
    supportsCorporateActions: false,
    tierNote:
      'Explorer Free Tier: 1 req/sec admission, max 3 symbols/batch, 7d intraday lookback; fetches 15m/1m bars and aggregates locally into canonical NSE 30M bars.',
  };

  private lastRequestMs = 0;
  private cooldownUntilMs = 0;
  private last429At: string | null = null;
  private lastSuccessAt: string | null = null;
  private avgResponseMs = 0;
  private rateLimitRemainingPerSec: number | null = null;
  private emptyIntradayResponse = false;
  private readonly requestTimestamps: number[] = [];
  private readonly inFlight = new Map<string, Promise<Map<string, MarketCandle[]>>>();

  private getApiKey(): string | undefined {
    const k = process.env.DATACEDAR_API_KEY?.trim();
    return k && k.length > 0 ? k : undefined;
  }

  isEnabled(): boolean {
    return Boolean(this.getApiKey());
  }

  hydrateCooldown(
    cooldownUntilIso: string | null,
    last429At?: string | null,
    lastSuccessAt?: string | null,
    avgResponseMs?: number | null
  ): void {
    if (cooldownUntilIso) {
      const ms = Date.parse(cooldownUntilIso);
      if (Number.isFinite(ms) && ms > this.cooldownUntilMs) {
        this.cooldownUntilMs = ms;
      }
    }
    if (last429At) this.last429At = last429At;
    if (lastSuccessAt) this.lastSuccessAt = lastSuccessAt;
    if (typeof avgResponseMs === 'number' && Number.isFinite(avgResponseMs) && avgResponseMs > 0) {
      this.avgResponseMs = avgResponseMs;
    }
  }

  getCooldownUntil(): string | null {
    return this.cooldownUntilMs > Date.now() ? new Date(this.cooldownUntilMs).toISOString() : null;
  }

  getAvgResponseMs(): number | null {
    return this.avgResponseMs > 0 ? Math.round(this.avgResponseMs) : null;
  }

  getRequestsLastHour(): number {
    const cutoff = Date.now() - 3600_000;
    while (this.requestTimestamps.length > 0 && this.requestTimestamps[0] < cutoff) {
      this.requestTimestamps.shift();
    }
    return this.requestTimestamps.length;
  }

  private async throttle(): Promise<void> {
    if (Date.now() < this.cooldownUntilMs) {
      const waitSec = Math.ceil((this.cooldownUntilMs - Date.now()) / 1000);
      throw new ProviderError(this.id, 'HTTP_429', `DataCedar in 429 cooldown (${waitSec}s remaining)`, {
        retryAfterSeconds: waitSec,
        statusCode: 429,
      });
    }
    const elapsed = Date.now() - this.lastRequestMs;
    if (elapsed < 1080) {
      await new Promise((r) => setTimeout(r, 1080 - elapsed));
    }
    this.lastRequestMs = Date.now();
    this.requestTimestamps.push(this.lastRequestMs);
  }

  private updateRateLimitHeaders(res: Response): void {
    const rem = Number(res.headers.get('x-ratelimit-remaining'));
    if (Number.isFinite(rem)) this.rateLimitRemainingPerSec = rem;
  }

  private async executeRawBarsPages(params: {
    cleanedSymbols: string[];
    timeframeParam: '15m' | '1m' | '1h';
    startIso: string;
    endIso: string;
    key: string;
  }): Promise<unknown[]> {
    const pages: unknown[] = [];
    let cursor: string | null = null;
    let page = 0;

    while (page < 5) {
      page++;
      await this.throttle();

      const basePath =
        params.cleanedSymbols.length === 1
          ? `${DATACEDAR_BASE_URL}/stocks/${encodeURIComponent(
              `nse:${params.cleanedSymbols[0].toLowerCase()}`
            )}/bars?timeframe=${params.timeframeParam}&from=${encodeURIComponent(params.startIso)}&to=${encodeURIComponent(params.endIso)}&order=asc`
          : `${DATACEDAR_BASE_URL}/stocks/bars?symbols=${encodeURIComponent(
              params.cleanedSymbols.map((s) => `nse:${s.toLowerCase()}`).join(',')
            )}&timeframe=${params.timeframeParam}&start=${encodeURIComponent(params.startIso)}&end=${encodeURIComponent(params.endIso)}&order=asc`;

      const url = cursor ? `${basePath}&cursor=${encodeURIComponent(cursor)}` : basePath;
      const startedAt = Date.now();

      let res: Response;
      try {
        res = await fetchWithTimeoutAndBackoff(
          url,
          {
            headers: {
              Accept: 'application/json',
              Authorization: `Bearer ${params.key}`,
            },
          },
          this.id,
          1,
          10000,
          { retry429: false }
        );
      } catch (err) {
        if (err instanceof ProviderError && err.code === 'HTTP_429') {
          const sec = err.retryAfterSeconds ?? 60;
          this.cooldownUntilMs = Date.now() + sec * 1000;
          this.last429At = new Date().toISOString();
        }
        throw err;
      }

      const elapsed = Math.max(1, Date.now() - startedAt);
      this.avgResponseMs = this.avgResponseMs > 0 ? this.avgResponseMs * 0.8 + elapsed * 0.2 : elapsed;
      this.updateRateLimitHeaders(res);

      if (res.status === 401) {
        throw new ProviderError(this.id, 'AUTHENTICATION_FAILED', 'DataCedar API key rejected (HTTP 401)', {
          statusCode: 401,
        });
      }
      if (res.status === 403) {
        const text = await res.text();
        if (text.includes('HISTORY_LIMIT_EXCEEDED')) {
          throw new ProviderError(
            this.id,
            'HISTORY_LIMIT_EXCEEDED',
            'DataCedar Explorer free tier limits intraday lookback to 7 days',
            { statusCode: 403 }
          );
        }
        throw new ProviderError(this.id, 'DAILY_QUOTA_EXHAUSTED', `DataCedar HTTP 403: ${text.slice(0, 140)}`, {
          statusCode: 403,
        });
      }
      if (res.status === 404) {
        throw new ProviderError(this.id, 'DATA_NOT_AVAILABLE', 'DataCedar symbol or endpoint not found (HTTP 404)', {
          statusCode: 404,
        });
      }
      if (!res.ok) {
        throw new ProviderError(this.id, 'UNAVAILABLE', `DataCedar HTTP ${res.status}`, { statusCode: res.status });
      }

      let json: unknown;
      try {
        json = await res.json();
      } catch {
        throw new ProviderError(this.id, 'INVALID_RESPONSE', 'DataCedar returned invalid JSON');
      }

      pages.push(json);

      const env = dataCedarEnvelopeSchema.safeParse(json);
      const nextCursor = env.success ? env.data.pagination?.next_cursor ?? null : null;
      if (!nextCursor) break;
      cursor = nextCursor;
    }

    return pages;
  }

  /**
   * Fetches 15m (or 1m fallback) NSE bars from DataCedar v3 and aggregates them locally
   * into canonical NSE 09:15-aligned 30M bars. Never assumes native 30m support.
   */
  async fetchBatch30m(params: {
    symbols: string[];
    exchange: 'NSE' | 'BSE';
    fromMs: number;
    toMs: number;
    adjustmentMode: AdjustmentMode;
    includeShortenedClosingCandle?: boolean;
  }): Promise<Map<string, MarketCandle[]>> {
    const key = this.getApiKey();
    if (!key) {
      throw new ProviderError(this.id, 'AUTHENTICATION_FAILED', 'DATACEDAR_API_KEY not configured');
    }
    if (params.exchange !== 'NSE') {
      throw new ProviderError(this.id, 'UNSUPPORTED_TIMEFRAME', 'DataCedar intraday supports NSE equities');
    }

    const cleanedSymbols = (params.symbols ?? [])
      .filter((s): s is string => typeof s === 'string')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean)
      .slice(0, this.capabilities.maxBatchSymbols);

    const emptyMap = new Map<string, MarketCandle[]>();
    if (cleanedSymbols.length === 0) return emptyMap;

    const minFreeFromMs = params.toMs - 6 * 86400_000;
    const clampedFromMs = Math.max(params.fromMs, minFreeFromMs);
    const startIso = new Date(clampedFromMs).toISOString();
    const endIso = new Date(params.toMs).toISOString();

    const dedupeKey = `${this.id}:${params.exchange}:${cleanedSymbols.join(',')}:30m:${params.adjustmentMode}:${params.includeShortenedClosingCandle}:${Math.floor(
      clampedFromMs / 1800_000
    )}:${Math.floor(params.toMs / 300_000)}`;
    const existingFlight = this.inFlight.get(dedupeKey);
    if (existingFlight) {
      return await existingFlight;
    }

    const run = (async () => {
      let pages: unknown[];
      let intervalMinutes: 15 | 1 = 15;
      try {
        pages = await this.executeRawBarsPages({
          cleanedSymbols,
          timeframeParam: '15m',
          startIso,
          endIso,
          key,
        });
      } catch (err) {
        if (err instanceof ProviderError && err.code === 'UNAVAILABLE' && err.statusCode === 400) {
          intervalMinutes = 1;
          pages = await this.executeRawBarsPages({
            cleanedSymbols,
            timeframeParam: '1m',
            startIso,
            endIso,
            key,
          });
        } else {
          throw err;
        }
      }

      const merged = new Map<string, MarketCandle[]>();
      for (const s of cleanedSymbols) merged.set(s, []);

      for (const json of pages) {
        const parsed = parseDataCedarSubBarsTo30m(json, {
          symbols: cleanedSymbols,
          exchange: params.exchange,
          sourceIntervalMinutes: intervalMinutes,
          adjustmentMode: params.adjustmentMode,
          includeShortenedClosingCandle: params.includeShortenedClosingCandle,
        });
        for (const [sym, rows] of parsed.candlesBySymbol.entries()) {
          const existing = merged.get(sym) ?? [];
          existing.push(...rows);
          merged.set(sym, existing);
        }
      }

      for (const [sym, rows] of merged.entries()) {
        const dedup = new Map<string, MarketCandle>();
        for (const c of rows) dedup.set(c.candleStart, c);
        merged.set(
          sym,
          Array.from(dedup.values()).sort((a, b) => a.candleStart.localeCompare(b.candleStart))
        );
      }

      this.emptyIntradayResponse = !Array.from(merged.values()).some(rows => rows.length > 0);
      if (!this.emptyIntradayResponse) this.lastSuccessAt = new Date().toISOString();
      return merged;
    })();

    this.inFlight.set(dedupeKey, run);
    try {
      return await run;
    } finally {
      this.inFlight.delete(dedupeKey);
    }
  }

  async fetchHistorical30m(params: {
    symbol: string;
    exchange: 'NSE' | 'BSE';
    fromMs: number;
    toMs: number;
    adjustmentMode: AdjustmentMode;
    includeShortenedClosingCandle?: boolean;
  }): Promise<MarketCandle[]> {
    const clean = typeof params.symbol === 'string' ? params.symbol.trim().toUpperCase() : '';
    if (!clean) return [];
    const map = await this.fetchBatch30m({
      symbols: [clean],
      exchange: params.exchange,
      fromMs: params.fromMs,
      toMs: params.toMs,
      adjustmentMode: params.adjustmentMode,
      includeShortenedClosingCandle: params.includeShortenedClosingCandle,
    });
    return map.get(clean) ?? [];
  }

  async fetchBatch1h(params: {
    symbols: string[];
    exchange: 'NSE' | 'BSE';
    fromMs: number;
    toMs: number;
    adjustmentMode: AdjustmentMode;
    includeShortenedClosingCandle?: boolean;
  }): Promise<Map<string, MarketCandle[]>> {
    const key = this.getApiKey();
    if (!key) {
      throw new ProviderError(this.id, 'AUTHENTICATION_FAILED', 'DATACEDAR_API_KEY not configured');
    }
    if (params.exchange !== 'NSE') {
      throw new ProviderError(this.id, 'UNSUPPORTED_TIMEFRAME', 'DataCedar intraday supports NSE equities');
    }

    const cleanedSymbols = (params.symbols ?? [])
      .filter((s): s is string => typeof s === 'string')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean)
      .slice(0, this.capabilities.maxBatchSymbols);

    const emptyMap = new Map<string, MarketCandle[]>();
    if (cleanedSymbols.length === 0) return emptyMap;

    const minFreeFromMs = params.toMs - 6 * 86400_000;
    const clampedFromMs = Math.max(params.fromMs, minFreeFromMs);
    const startIso = new Date(clampedFromMs).toISOString();
    const endIso = new Date(params.toMs).toISOString();

    const dedupeKey = `${this.id}:${params.exchange}:${cleanedSymbols.join(',')}:1h:${Math.floor(
      clampedFromMs / 3600_000
    )}:${Math.floor(params.toMs / 300_000)}`;
    const existingFlight = this.inFlight.get(dedupeKey);
    if (existingFlight) {
      return await existingFlight;
    }

    const run = (async () => {
      const pages = await this.executeRawBarsPages({
        cleanedSymbols,
        timeframeParam: '1h',
        startIso,
        endIso,
        key,
      });

      const merged = new Map<string, MarketCandle[]>();
      for (const s of cleanedSymbols) merged.set(s, []);

      for (const json of pages) {
        const parsed = parseDataCedarBarsPayload(json, {
          symbols: cleanedSymbols,
          exchange: params.exchange,
          adjustmentMode: params.adjustmentMode,
          includeShortenedClosingCandle: params.includeShortenedClosingCandle,
        });
        for (const [sym, rows] of parsed.candlesBySymbol.entries()) {
          const existing = merged.get(sym) ?? [];
          existing.push(...rows);
          merged.set(sym, existing);
        }
      }

      for (const [sym, rows] of merged.entries()) {
        const dedup = new Map<string, MarketCandle>();
        for (const c of rows) dedup.set(c.candleStart, c);
        merged.set(
          sym,
          Array.from(dedup.values()).sort((a, b) => a.candleStart.localeCompare(b.candleStart))
        );
      }

      return merged;
    })();

    this.inFlight.set(dedupeKey, run);
    try {
      return await run;
    } finally {
      this.inFlight.delete(dedupeKey);
    }
  }

  async fetchHistorical1h(params: {
    symbol: string;
    exchange: 'NSE' | 'BSE';
    fromMs: number;
    toMs: number;
    adjustmentMode: AdjustmentMode;
    includeShortenedClosingCandle?: boolean;
  }): Promise<MarketCandle[]> {
    const clean = typeof params.symbol === 'string' ? params.symbol.trim().toUpperCase() : '';
    if (!clean) return [];
    const map = await this.fetchBatch1h({
      symbols: [clean],
      exchange: params.exchange,
      fromMs: params.fromMs,
      toMs: params.toMs,
      adjustmentMode: params.adjustmentMode,
      includeShortenedClosingCandle: params.includeShortenedClosingCandle,
    });
    return map.get(clean) ?? [];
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
        quotaLimit: null,
        quotaRemaining: null,
        latestAvailableSession: null,
        cooldownUntil: null,
        requestsLastHour: this.getRequestsLastHour(),
        avgResponseMs: this.getAvgResponseMs(),
        last429At: this.last429At,
        lastSuccessAt: this.lastSuccessAt,
        capabilities: this.capabilities,
        message: 'DATACEDAR_API_KEY not configured in server secrets. Optional 30M rollup recovery adapter disabled.',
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
        quotaLimit: null,
        quotaRemaining: null,
        latestAvailableSession: null,
        cooldownUntil: new Date(this.cooldownUntilMs).toISOString(),
        requestsLastHour: this.getRequestsLastHour(),
        avgResponseMs: this.getAvgResponseMs(),
        last429At: this.last429At,
        lastSuccessAt: this.lastSuccessAt,
        capabilities: this.capabilities,
        message: `Rate limit cooldown active until ${new Date(this.cooldownUntilMs).toISOString()}.`,
        checkedAt,
      };
    }

    const verified = Boolean(this.lastSuccessAt);
    return {
      providerId: this.id,
      name: this.name,
      enabled: true,
      configured: true,
      status: this.emptyIntradayResponse ? 'DEGRADED' : verified ? 'CONNECTION_VERIFIED' : 'CONFIGURED_UNVERIFIED',
      quotaLimit: null,
      quotaRemaining: null,
      latestAvailableSession: null,
      cooldownUntil: null,
      requestsLastHour: this.getRequestsLastHour(),
      avgResponseMs: this.getAvgResponseMs(),
      last429At: this.last429At,
      lastSuccessAt: this.lastSuccessAt,
      capabilities: this.capabilities,
      message: this.emptyIntradayResponse
        ? 'DataCedar responded without complete matching 30M candles.'
        : verified
          ? `Last successful data request at ${this.lastSuccessAt}. ${this.capabilities.tierNote}`
          : `Configured (unverified — no live probe succeeded yet). ${this.capabilities.tierNote}`,
      checkedAt,
    };
  }

  async checkHealthAndQuota(): Promise<ProviderHealthStatus> {
    const checkedAt = new Date().toISOString();
    const key = this.getApiKey();
    if (!key || Date.now() < this.cooldownUntilMs) {
      return this.getCachedStatus();
    }

    try {
      const toMs = Date.now();
      const fromMs = toMs - 5 * 86400_000;
      const sample = await this.fetchBatch30m({
        symbols: ['RELIANCE'],
        exchange: 'NSE',
        fromMs,
        toMs,
        adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      });
      const rows = sample.get('RELIANCE') ?? [];
      const latest = rows.length > 0 ? rows[rows.length - 1].candleStart : null;
      return {
        providerId: this.id,
        name: this.name,
        enabled: true,
        configured: true,
        status: latest ? 'CONNECTION_VERIFIED' : 'DEGRADED',
        quotaLimit: null,
        quotaRemaining: null,
        latestAvailableSession: latest,
        cooldownUntil: null,
        requestsLastHour: this.getRequestsLastHour(),
        avgResponseMs: this.getAvgResponseMs(),
        last429At: this.last429At,
        lastSuccessAt: this.lastSuccessAt,
        capabilities: this.capabilities,
        message: latest
          ? `Connection verified via /v3/stocks/nse:reliance/bars (15m→30M rollup). Latest 30M candle: ${latest}.`
          : 'DataCedar responded without complete matching RELIANCE 30M candles in the last five days.',
        checkedAt,
      };
    } catch (err) {
      const code = err instanceof ProviderError ? err.code : null;
      const status: ProviderHealthStatus['status'] =
        code === 'HTTP_429' || code === 'RATE_LIMITED'
          ? 'RATE_LIMITED'
          : code === 'AUTHENTICATION_FAILED' || code === 'KEY_REQUIRED'
            ? 'AUTHENTICATION_FAILED'
            : code === 'DAILY_QUOTA_EXHAUSTED' || code === 'QUOTA_EXHAUSTED'
              ? 'DAILY_QUOTA_EXHAUSTED'
              : 'ERROR';
      return {
        providerId: this.id,
        name: this.name,
        enabled: true,
        configured: true,
        status,
        quotaLimit: null,
        quotaRemaining: this.rateLimitRemainingPerSec,
        latestAvailableSession: null,
        cooldownUntil: this.getCooldownUntil(),
        requestsLastHour: this.getRequestsLastHour(),
        avgResponseMs: this.getAvgResponseMs(),
        last429At: this.last429At,
        lastSuccessAt: this.lastSuccessAt,
        capabilities: this.capabilities,
        message: err instanceof Error ? err.message : 'DataCedar health check failed',
        checkedAt,
      };
    }
  }
}
