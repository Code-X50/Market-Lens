import type {
  AdjustmentMode,
  BenchmarkCandle,
  CorporateAction,
  DailyCandle,
  MarketCandle,
  Timeframe,
} from '../types.ts';

export interface ProviderCapabilities {
  // Standardized V3/V4 capability descriptors
  supportsIntraday30m?: boolean;
  supportsHourlyOHLCV: boolean;
  supportsMinuteOHLCV: boolean;
  supportsDailyOHLCV: boolean;
  supportsIndexHistory: boolean;
  supportsBatchRequests: boolean;
  maxSymbolsPerRequest: number | null;
  historicalLookbackDays: number | null;
  requestsPerSecond: number | null;
  requestsPerMinute: number | null;
  requestsPerDay: number | null;
  publicationDelayMinutes: number | null;
  supportedExchanges?: string[];
  freeTierAvailable?: boolean;
  usageRestrictions?: string;

  // Retained compatibility aliases used by existing routes & UI
  supportsIntraday1h: boolean;
  supportedIntradayIntervals: string[];
  maxIntradayLookbackDays: number | null;
  hourlyDelayMinutes: number | null;
  supportsBatchIntraday: boolean;
  maxBatchSymbols: number;
  supportsIndexIntraday: boolean;
  requiresApiKey: boolean;
  supportsDailyEod: boolean;
  supportsSnapshots: boolean;
  supportsCorporateActions: boolean;
  tierNote: string;
}

export interface ProviderHealthStatus {
  providerId: string;
  name: string;
  enabled: boolean;
  configured: boolean;
  status:
    | 'CONNECTION_VERIFIED'
    | 'CONFIGURED_UNVERIFIED'
    | 'UNCONNECTED'
    | 'READY'
    | 'DEGRADED'
    | 'RATE_LIMITED'
    | 'QUOTA_EXHAUSTED'
    | 'DAILY_QUOTA_EXHAUSTED'
    | 'AUTHENTICATION_FAILED'
    | 'KEY_NOT_CONFIGURED'
    | 'DISABLED'
    | 'STALE_DATA'
    | 'ERROR';
  quotaLimit: number | null;
  quotaRemaining: number | null;
  latestAvailableSession: string | null;
  cooldownUntil?: string | null;
  requestsLastHour?: number;
  avgResponseMs?: number | null;
  last429At?: string | null;
  lastSuccessAt?: string | null;
  authDisabled?: boolean;
  authDisabledReason?: string | null;
  capabilities?: ProviderCapabilities;
  message: string;
  checkedAt: string;
}

export interface SnapshotSymbolRow {
  symbol: string;
  companyName: string;
  exchange: 'NSE' | 'BSE';
  isin: string | null;
  series: string;
  sessionDate: string;
  open: number;
  high: number;
  low: number;
  close: number;
  prevClose: number | null;
  volume: number;
  turnover: number | null;
}

export interface MarketDataProvider {
  readonly id: string;
  readonly name: string;
  readonly capabilities: ProviderCapabilities;

  isEnabled(): boolean;

  fetchHistoricalDaily(params: {
    symbol: string;
    exchange: 'NSE' | 'BSE';
    from: string;
    to: string;
    adjustmentMode: AdjustmentMode;
  }): Promise<DailyCandle[]>;

  fetchLatestDaily(params: {
    symbol: string;
    exchange: 'NSE' | 'BSE';
    adjustmentMode: AdjustmentMode;
  }): Promise<DailyCandle | null>;

  fetchHistorical30m?(params: {
    symbol: string;
    exchange: 'NSE' | 'BSE';
    fromMs: number;
    toMs: number;
    adjustmentMode: AdjustmentMode;
    includeShortenedClosingCandle?: boolean;
  }): Promise<MarketCandle[]>;

  fetchBatch30m?(params: {
    symbols: string[];
    exchange: 'NSE' | 'BSE';
    fromMs: number;
    toMs: number;
    adjustmentMode: AdjustmentMode;
    includeShortenedClosingCandle?: boolean;
  }): Promise<Map<string, MarketCandle[]>>;

  fetchBenchmarkHistory30m?(params: {
    benchmarkSymbol: string;
    fromMs: number;
    toMs: number;
    includeShortenedClosingCandle?: boolean;
  }): Promise<BenchmarkCandle[]>;

  fetchHistorical1h?(params: {
    symbol: string;
    exchange: 'NSE' | 'BSE';
    fromMs: number;
    toMs: number;
    adjustmentMode: AdjustmentMode;
    includeShortenedClosingCandle?: boolean;
  }): Promise<MarketCandle[]>;

  fetchBatch1h?(params: {
    symbols: string[];
    exchange: 'NSE' | 'BSE';
    fromMs: number;
    toMs: number;
    adjustmentMode: AdjustmentMode;
    includeShortenedClosingCandle?: boolean;
  }): Promise<Map<string, MarketCandle[]>>;

  fetchBenchmarkHistory1h?(params: {
    benchmarkSymbol: string;
    fromMs: number;
    toMs: number;
    includeShortenedClosingCandle?: boolean;
  }): Promise<BenchmarkCandle[]>;

  fetchFullMarketSnapshot?(params: {
    exchange: 'NSE' | 'BSE';
    date?: string;
  }): Promise<{ sessionDate: string; rows: SnapshotSymbolRow[] }>;

  fetchAvailableSymbols?(exchange: 'NSE' | 'BSE'): Promise<
    Array<{ symbol: string; companyName: string; isin: string | null; series: string }>
  >;

  fetchBenchmarkHistory?(params: {
    benchmarkSymbol: string;
    from: string;
    to: string;
  }): Promise<BenchmarkCandle[]>;

  fetchCorporateActions?(params: {
    symbol: string;
    exchange: 'NSE' | 'BSE';
  }): Promise<CorporateAction[]>;

  checkHealthAndQuota(): Promise<ProviderHealthStatus>;
}

export type ProviderErrorCode =
  | 'HTTP_429'
  | 'RATE_LIMITED'
  | 'TIMEOUT'
  | 'NETWORK_TIMEOUT'
  | 'QUOTA_EXHAUSTED'
  | 'DAILY_QUOTA_EXHAUSTED'
  | 'MONTHLY_QUOTA_EXHAUSTED'
  | 'AUTHENTICATION_FAILED'
  | 'UNSUPPORTED_SYMBOL'
  | 'UNSUPPORTED_ENDPOINT'
  | 'DATA_NOT_AVAILABLE'
  | 'PROVIDER_DATA_DELAYED'
  | 'MISSING_CANDLE'
  | 'NETWORK_ERROR'
  | 'INVALID_RESPONSE'
  | 'UNAVAILABLE'
  | 'INVALID_SCHEMA'
  | 'KEY_REQUIRED'
  | 'UNSUPPORTED_TIMEFRAME'
  | 'HISTORY_LIMIT_EXCEEDED';

export class ProviderError extends Error {
  readonly providerId: string;
  readonly code: ProviderErrorCode;
  readonly retryAfterSeconds?: number;
  readonly statusCode?: number;

  constructor(
    providerId: string,
    code: ProviderErrorCode,
    message: string,
    opts?: { retryAfterSeconds?: number; statusCode?: number }
  ) {
    super(message);
    this.name = 'ProviderError';
    this.providerId = providerId;
    this.code = code;
    this.retryAfterSeconds = opts?.retryAfterSeconds;
    this.statusCode = opts?.statusCode;
  }
}

export function assertTimeframeSupported(provider: MarketDataProvider, timeframe: Timeframe): void {
  if (
    timeframe === '30m' &&
    !(provider.capabilities.supportsIntraday30m || provider.capabilities.supportedIntradayIntervals.includes('30m'))
  ) {
    throw new ProviderError(
      provider.id,
      'UNSUPPORTED_TIMEFRAME',
      `${provider.name} does not support 30M intraday OHLCV data`
    );
  }
  if (timeframe === '1h' && !provider.capabilities.supportsIntraday1h) {
    throw new ProviderError(
      provider.id,
      'UNSUPPORTED_TIMEFRAME',
      `${provider.name} does not support 1H intraday OHLCV data`
    );
  }
}

export async function fetchWithTimeoutAndBackoff(
  url: string,
  init: RequestInit,
  providerId: string,
  maxRetries = 2,
  timeoutMs = 10000,
  options?: { retry429?: boolean }
): Promise<Response> {
  let attempt = 0;
  while (true) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...init, signal: controller.signal });
      clearTimeout(timer);

      if (res.status === 429) {
        const retryHdr = Number(res.headers.get('retry-after'));
        const retryAfterSeconds = Number.isFinite(retryHdr) && retryHdr > 0 ? retryHdr : 60;
        if (options?.retry429 && attempt < maxRetries) {
          const waitMs = Math.min(retryAfterSeconds * 1000, 4000) + Math.floor(Math.random() * 250);
          await new Promise((r) => setTimeout(r, waitMs));
          attempt++;
          continue;
        }
        throw new ProviderError(
          providerId,
          'HTTP_429',
          `${providerId} rate limited (HTTP 429, retry after ${retryAfterSeconds}s)`,
          { retryAfterSeconds, statusCode: 429 }
        );
      }

      if (res.status >= 500 && attempt < maxRetries) {
        const delay = 500 * Math.pow(2, attempt);
        await new Promise((r) => setTimeout(r, delay));
        attempt++;
        continue;
      }

      return res;
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof ProviderError) throw err;
      const isAbort = err instanceof Error && err.name === 'AbortError';
      if (attempt < maxRetries) {
        const delay = 500 * Math.pow(2, attempt);
        await new Promise((r) => setTimeout(r, delay));
        attempt++;
        continue;
      }
      throw new ProviderError(
        providerId,
        isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
        isAbort ? `${providerId} request timed out` : `${providerId} network error`
      );
    }
  }
}
