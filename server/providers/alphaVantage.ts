import type { AdjustmentMode, DailyCandle } from '../types.ts';
import {
  fetchWithTimeoutAndBackoff,
  ProviderError,
  type MarketDataProvider,
  type ProviderCapabilities,
  type ProviderHealthStatus,
} from './types.ts';

export class AlphaVantageProvider implements MarketDataProvider {
  readonly id = 'ALPHA_VANTAGE';
  readonly name = 'Alpha Vantage (1D Validation)';
  readonly capabilities: ProviderCapabilities = {
    supportsHourlyOHLCV: false,
    supportsMinuteOHLCV: false,
    supportsDailyOHLCV: true,
    supportsIndexHistory: false,
    supportsBatchRequests: false,
    maxSymbolsPerRequest: 1,
    historicalLookbackDays: 100,
    requestsPerSecond: 1,
    requestsPerMinute: 5,
    requestsPerDay: 25,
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
    tierNote: 'Daily EOD spot validation only (25 calls/day free cap). Never used for 30M scanning.',
  };
  private dailyCallsUsed = 0;
  private readonly dailyLimit = 25;

  private getApiKey(): string | undefined {
    const k = process.env.ALPHA_VANTAGE_API_KEY?.trim();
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
      throw new ProviderError(this.id, 'KEY_REQUIRED', 'ALPHA_VANTAGE_API_KEY not configured');
    }
    if (this.dailyCallsUsed >= this.dailyLimit) {
      throw new ProviderError(this.id, 'QUOTA_EXHAUSTED', 'Alpha Vantage daily limit (25) exhausted');
    }

    // Do not assume BSE coverage implies NSE coverage
    const avSymbol =
      params.exchange === 'BSE'
        ? `${params.symbol.toUpperCase()}.BSE`
        : `${params.symbol.toUpperCase()}.NSE`;
    const url = `https://www.alphavantage.co/query?function=TIME_SERIES_DAILY&symbol=${encodeURIComponent(
      avSymbol
    )}&outputsize=compact&apikey=${encodeURIComponent(key)}`;

    this.dailyCallsUsed++;
    const res = await fetchWithTimeoutAndBackoff(url, { headers: { Accept: 'application/json' } }, this.id, 1, 10000, {
      retry429: false,
    });
    if (!res.ok) {
      throw new ProviderError(this.id, 'UNAVAILABLE', `Alpha Vantage HTTP ${res.status}`);
    }

    const json = (await res.json()) as {
      Note?: string;
      Information?: string;
      'Error Message'?: string;
      'Time Series (Daily)'?: Record<
        string,
        {
          '1. open': string;
          '2. high': string;
          '3. low': string;
          '4. close': string;
          '5. volume': string;
        }
      >;
    };

    if (json.Note || json.Information) {
      throw new ProviderError(this.id, 'QUOTA_EXHAUSTED', json.Note ?? json.Information ?? 'Rate limit');
    }
    if (json['Error Message'] || !json['Time Series (Daily)']) {
      return [];
    }

    const now = new Date().toISOString();
    const out: DailyCandle[] = [];
    for (const [date, bar] of Object.entries(json['Time Series (Daily)'])) {
      if (date < params.from || date > params.to) continue;
      const o = Number(bar['1. open']);
      const h = Number(bar['2. high']);
      const l = Number(bar['3. low']);
      const c = Number(bar['4. close']);
      const v = Number(bar['5. volume']);
      if (o > 0 && h > 0 && l > 0 && c > 0) {
        out.push({
          instrumentId: `${params.exchange}:${params.symbol.toUpperCase()}`,
          symbol: params.symbol.toUpperCase(),
          exchange: params.exchange,
          sessionDate: date,
          open: o,
          high: h,
          low: l,
          close: c,
          volume: Number.isFinite(v) ? v : 0,
          source: this.id,
          adjustmentMode: params.adjustmentMode,
          isFinal: true,
          fetchedAt: now,
        });
      }
    }
    return out.sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));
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
        message: 'ALPHA_VANTAGE_API_KEY not set (1D spot validation only; never used for 30M scans).',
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
      message: `API key configured (unverified — 1D spot validation only; ${
        this.dailyLimit - this.dailyCallsUsed
      }/${this.dailyLimit} calls remaining).`,
      checkedAt,
    };
  }
}
