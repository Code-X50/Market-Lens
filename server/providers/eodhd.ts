import type { AdjustmentMode, DailyCandle } from '../types.ts';
import {
  fetchWithTimeoutAndBackoff,
  ProviderError,
  type MarketDataProvider,
  type ProviderCapabilities,
  type ProviderHealthStatus,
} from './types.ts';

export class EodhdProvider implements MarketDataProvider {
  readonly id = 'EODHD';
  readonly name = 'EODHD (1D EOD Reference)';
  readonly capabilities: ProviderCapabilities = {
    supportsHourlyOHLCV: false,
    supportsMinuteOHLCV: false,
    supportsDailyOHLCV: true,
    supportsIndexHistory: false,
    supportsBatchRequests: false,
    maxSymbolsPerRequest: 1,
    historicalLookbackDays: 365,
    requestsPerSecond: 1,
    requestsPerMinute: 20,
    requestsPerDay: 20,
    publicationDelayMinutes: null,

    supportsIntraday1h: false,
    supportedIntradayIntervals: [],
    maxIntradayLookbackDays: null,
    hourlyDelayMinutes: null,
    supportsBatchIntraday: false,
    maxBatchSymbols: 1,
    supportsIndexIntraday: false,
    requiresApiKey: true,
    supportsDailyEod: true,
    supportsSnapshots: false,
    supportsCorporateActions: false,
    tierNote: 'Daily EOD only (free tier 20 calls/day). Never used for 30M scanning.',
  };
  private dailyCallsUsed = 0;
  private readonly dailyLimit = 20;

  private getApiKey(): string | undefined {
    const k = process.env.EODHD_API_KEY?.trim();
    return k && k.length > 0 ? k : undefined;
  }

  isEnabled(): boolean {
    return Boolean(this.getApiKey());
  }

  async fetchHistoricalDaily(params: {
    symbol: string;
    exchange: 'NSE' | 'BSE';
    from: string;
    to: string;
    adjustmentMode: AdjustmentMode;
  }): Promise<DailyCandle[]> {
    const key = this.getApiKey();
    if (!key) {
      throw new ProviderError(this.id, 'KEY_REQUIRED', 'EODHD_API_KEY not configured');
    }
    if (this.dailyCallsUsed >= this.dailyLimit) {
      throw new ProviderError(this.id, 'QUOTA_EXHAUSTED', 'EODHD free-tier daily quota exhausted');
    }

    const suffix = params.exchange === 'BSE' ? 'BSE' : 'NSE';
    const ticker = `${encodeURIComponent(params.symbol.toUpperCase())}.${suffix}`;
    const url = `https://eodhd.com/api/eod/${ticker}?from=${params.from}&to=${params.to}&api_token=${encodeURIComponent(
      key
    )}&fmt=json`;

    this.dailyCallsUsed++;
    const res = await fetchWithTimeoutAndBackoff(url, { headers: { Accept: 'application/json' } }, this.id, 1, 10000, {
      retry429: false,
    });
    if (!res.ok) {
      if (res.status === 402 || res.status === 403) {
        throw new ProviderError(this.id, 'QUOTA_EXHAUSTED', `EODHD quota/access HTTP ${res.status}`);
      }
      if (res.status === 404) return [];
      throw new ProviderError(this.id, 'UNAVAILABLE', `EODHD HTTP ${res.status}`);
    }

    const rows = (await res.json()) as Array<{
      date: string;
      open: number;
      high: number;
      low: number;
      close: number;
      adjusted_close?: number;
      volume: number;
    }>;

    if (!Array.isArray(rows)) {
      throw new ProviderError(this.id, 'INVALID_SCHEMA', 'EODHD response is not an array');
    }

    const now = new Date().toISOString();
    return rows
      .filter((r) => r.date && r.open > 0 && r.high > 0 && r.low > 0 && r.close > 0 &&
        (params.adjustmentMode === 'RAW' || (r.adjusted_close != null && r.adjusted_close > 0)))
      .map((r) => {
        let o = r.open;
        let h = r.high;
        let l = r.low;
        let c = r.close;
        let v = r.volume ?? 0;
        if (
          params.adjustmentMode === 'TRADINGVIEW_ADJUSTED' &&
          r.adjusted_close &&
          r.adjusted_close > 0 &&
          Math.abs(r.adjusted_close - r.close) > 1e-6
        ) {
          const factor = r.adjusted_close / r.close;
          o *= factor;
          h *= factor;
          l *= factor;
          c = r.adjusted_close;
          v = factor > 0 ? v / factor : v;
        }
        return {
          instrumentId: `${params.exchange}:${params.symbol.toUpperCase()}`,
          symbol: params.symbol.toUpperCase(),
          exchange: params.exchange,
          sessionDate: r.date,
          open: o,
          high: h,
          low: l,
          close: c,
          volume: v,
          source: this.id,
          adjustmentMode: params.adjustmentMode,
          isFinal: true,
          fetchedAt: now,
        };
      });
  }

  async fetchLatestDaily(params: {
    symbol: string;
    exchange: 'NSE' | 'BSE';
    adjustmentMode: AdjustmentMode;
  }): Promise<DailyCandle | null> {
    const to = new Date().toISOString().slice(0, 10);
    const from = new Date(Date.now() - 10 * 86400 * 1000).toISOString().slice(0, 10);
    const rows = await this.fetchHistoricalDaily({ ...params, from, to });
    return rows.length > 0 ? rows[rows.length - 1] : null;
  }

  async checkHealthAndQuota(): Promise<ProviderHealthStatus> {
    const checkedAt = new Date().toISOString();
    const key = this.getApiKey();
    if (!key) {
      return {
        providerId: this.id,
        name: this.name,
        enabled: false,
        configured: false,
        status: 'KEY_NOT_CONFIGURED',
        quotaLimit: this.dailyLimit,
        quotaRemaining: 0,
        latestAvailableSession: null,
        capabilities: this.capabilities,
        message: 'EODHD_API_KEY not set in server environment (1D reference only).',
        checkedAt,
      };
    }

    return {
      providerId: this.id,
      name: this.name,
      enabled: true,
      configured: true,
      status: this.dailyCallsUsed < this.dailyLimit ? 'CONFIGURED_UNVERIFIED' : 'QUOTA_EXHAUSTED',
      quotaLimit: this.dailyLimit,
      quotaRemaining: Math.max(0, this.dailyLimit - this.dailyCallsUsed),
      latestAvailableSession: null,
      capabilities: this.capabilities,
      message: `API key configured (unverified — 1D EOD only; session budget ${
        this.dailyLimit - this.dailyCallsUsed
      }/${this.dailyLimit}).`,
      checkedAt,
    };
  }
}
