import type { AdjustmentMode, CorporateAction, DailyCandle } from '../types.ts';
import {
  fetchWithTimeoutAndBackoff,
  ProviderError,
  type MarketDataProvider,
  type ProviderCapabilities,
  type ProviderHealthStatus,
  type SnapshotSymbolRow,
} from './types.ts';

const TEJHQ_BASE_URL = 'https://api.tejhq.dev';

interface TejOhlcvRow {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  adj_close?: number;
  factor?: number;
}

interface TejSnapshotRow {
  symbol: string;
  series?: string;
  isin?: string;
  name?: string;
  open: number;
  high: number;
  low: number;
  close: number;
  prev_close?: number;
  volume: number;
  turnover?: number;
}

export class TejHqProvider implements MarketDataProvider {
  readonly id = 'TEJHQ';
  readonly name = 'TejHQ (NSE/BSE EOD & Corporate Actions)';
  readonly capabilities: ProviderCapabilities = {
    supportsHourlyOHLCV: false,
    supportsMinuteOHLCV: false,
    supportsDailyOHLCV: true,
    supportsIndexHistory: false,
    supportsBatchRequests: false,
    maxSymbolsPerRequest: 1,
    historicalLookbackDays: 3650,
    requestsPerSecond: 2,
    requestsPerMinute: 60,
    requestsPerDay: 1000,
    publicationDelayMinutes: null,

    supportsIntraday1h: false, // Verified from OpenAPI spec: EOD daily endpoints only
    supportedIntradayIntervals: [],
    maxIntradayLookbackDays: null,
    hourlyDelayMinutes: null,
    supportsBatchIntraday: false,
    maxBatchSymbols: 1,
    supportsIndexIntraday: false,
    requiresApiKey: false,
    supportsDailyEod: true,
    supportsSnapshots: true,
    supportsCorporateActions: true,
    tierNote: 'EOD Daily only (no 30M endpoints). Used strictly for corporate actions, snapshots & 1D reference.',
  };

  private readonly actionsCache = new Map<string, { at: number; actions: CorporateAction[] }>();
  private statusCache: { at: number; data: { trading_date: string; stage: string; prices_published_at?: string } } | null = null;
  private cooldownUntilMs = 0;
  private last429At: string | null = null;
  private readonly requestTimestamps: number[] = [];

  private getApiKey(): string | undefined {
    const k = process.env.TEJHQ_API_KEY?.trim();
    return k && k.length > 0 ? k : undefined;
  }

  private getHeaders(): Record<string, string> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    const key = this.getApiKey();
    if (key) {
      headers['Authorization'] = `Bearer ${key}`;
    }
    return headers;
  }

  isEnabled(): boolean {
    return true; // Keyless free tier works for EOD OHLCV, snapshots, corporate actions, status
  }

  getRequestsLastHour(): number {
    const cutoff = Date.now() - 3600_000;
    while (this.requestTimestamps.length > 0 && this.requestTimestamps[0] < cutoff) {
      this.requestTimestamps.shift();
    }
    return this.requestTimestamps.length;
  }

  private async trackedFetch(url: string, maxRetries = 1, timeoutMs = 10000): Promise<Response> {
    if (Date.now() < this.cooldownUntilMs) {
      const rem = Math.ceil((this.cooldownUntilMs - Date.now()) / 1000);
      throw new ProviderError(this.id, 'HTTP_429', `TejHQ cooldown active (${rem}s)`, {
        retryAfterSeconds: rem,
        statusCode: 429,
      });
    }
    this.requestTimestamps.push(Date.now());
    try {
      return await fetchWithTimeoutAndBackoff(url, { headers: this.getHeaders() }, this.id, maxRetries, timeoutMs, {
        retry429: false,
      });
    } catch (err) {
      if (err instanceof ProviderError && err.code === 'HTTP_429') {
        const sec = err.retryAfterSeconds ?? 60;
        this.cooldownUntilMs = Date.now() + sec * 1000;
        this.last429At = new Date().toISOString();
      }
      throw err;
    }
  }

  async getLatestTradingStatus(): Promise<{
    trading_date: string;
    stage: string;
    prices_published_at?: string;
  }> {
    // /v1/status is edge-cached ~60s by TejHQ; reuse locally for 60s
    if (this.statusCache && Date.now() - this.statusCache.at < 60_000) {
      return this.statusCache.data;
    }

    const res = await this.trackedFetch(`${TEJHQ_BASE_URL}/v1/status`);
    if (!res.ok) {
      throw new ProviderError(this.id, 'UNAVAILABLE', `TejHQ status HTTP ${res.status}`, { statusCode: res.status });
    }
    const json = (await res.json()) as {
      trading_date?: string;
      stage?: string;
      prices_published_at?: string;
    };
    if (!json.trading_date) {
      throw new ProviderError(this.id, 'INVALID_SCHEMA', 'TejHQ status missing trading_date');
    }
    const data = {
      trading_date: json.trading_date,
      stage: json.stage ?? 'unknown',
      prices_published_at: json.prices_published_at,
    };
    this.statusCache = { at: Date.now(), data };
    return data;
  }

  async fetchHistoricalDaily(params: {
    symbol: string;
    exchange: 'NSE' | 'BSE';
    from: string;
    to: string;
    adjustmentMode: AdjustmentMode;
  }): Promise<DailyCandle[]> {
    const ex = params.exchange.toLowerCase();
    const sym = encodeURIComponent(params.symbol.toUpperCase());
    const qs = `from=${encodeURIComponent(params.from)}&to=${encodeURIComponent(params.to)}`;
    const hasKey = Boolean(this.getApiKey());

    // Use /v1/adjusted when key is configured and adjusted mode requested; otherwise fetch raw + apply split/bonus actions consistently
    const useAdjustedEndpoint = hasKey && params.adjustmentMode === 'TRADINGVIEW_ADJUSTED';
    const url = useAdjustedEndpoint
      ? `${TEJHQ_BASE_URL}/v1/adjusted/${ex}/${sym}?${qs}`
      : `${TEJHQ_BASE_URL}/v1/ohlcv/${ex}/${sym}?${qs}`;

    const res = await this.trackedFetch(url, 1, 10000);

    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        throw new ProviderError(this.id, 'KEY_REQUIRED', 'TejHQ endpoint requires valid API key');
      }
      if (res.status === 404) return [];
      throw new ProviderError(this.id, 'UNAVAILABLE', `TejHQ HTTP ${res.status} for ${params.symbol}`);
    }

    const json = (await res.json()) as { data?: TejOhlcvRow[] };
    if (!Array.isArray(json.data)) {
      throw new ProviderError(this.id, 'INVALID_SCHEMA', `TejHQ invalid data array for ${params.symbol}`);
    }

    const now = new Date().toISOString();
    let candles: DailyCandle[] = json.data
      .filter(
        (r) =>
          typeof r.date === 'string' &&
          Number.isFinite(r.open) &&
          Number.isFinite(r.high) &&
          Number.isFinite(r.low) &&
          Number.isFinite(r.close) &&
          Number.isFinite(r.volume)
      )
      .map((r) => {
        // If /v1/adjusted returns adj_close or factor, scale O/H/L consistently if needed
        let o = r.open;
        let h = r.high;
        let l = r.low;
        let c = r.close;
        let v = r.volume;
        if (useAdjustedEndpoint && r.adj_close && r.close > 0 && Math.abs(r.adj_close - r.close) > 1e-6) {
          const factor = r.adj_close / r.close;
          o = r.open * factor;
          h = r.high * factor;
          l = r.low * factor;
          c = r.adj_close;
          v = factor > 0 ? r.volume / factor : r.volume;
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

    // When TRADINGVIEW_ADJUSTED is requested without TEJHQ_API_KEY, apply split/bonus actions from keyless /v1/actions consistently to O/H/L/C/V
    if (!useAdjustedEndpoint && params.adjustmentMode === 'TRADINGVIEW_ADJUSTED' && candles.length > 0) {
      try {
        const actions = await this.fetchCorporateActions({
          symbol: params.symbol,
          exchange: params.exchange,
        });
        candles = applySplitBonusAdjustments(candles, actions);
      } catch {
        // Keep raw if actions lookup temporarily fails
      }
    }

    return candles;
  }

  async fetchLatestDaily(params: {
    symbol: string;
    exchange: 'NSE' | 'BSE';
    adjustmentMode: AdjustmentMode;
  }): Promise<DailyCandle | null> {
    const status = await this.getLatestTradingStatus();
    const rows = await this.fetchHistoricalDaily({
      ...params,
      from: status.trading_date,
      to: status.trading_date,
    });
    return rows.length > 0 ? rows[rows.length - 1] : null;
  }

  async fetchFullMarketSnapshot(params: {
    exchange: 'NSE' | 'BSE';
    date?: string;
  }): Promise<{ sessionDate: string; rows: SnapshotSymbolRow[] }> {
    let sessionDate = params.date;
    if (!sessionDate) {
      const status = await this.getLatestTradingStatus();
      sessionDate = status.trading_date;
    }

    const ex = params.exchange.toLowerCase();
    const res = await this.trackedFetch(
      `${TEJHQ_BASE_URL}/v1/snapshot/${ex}?date=${encodeURIComponent(sessionDate)}`,
      1,
      15000
    );

    if (!res.ok) {
      throw new ProviderError(this.id, 'UNAVAILABLE', `TejHQ snapshot HTTP ${res.status}`);
    }

    const json = (await res.json()) as { data?: TejSnapshotRow[] };
    if (!Array.isArray(json.data)) {
      throw new ProviderError(this.id, 'INVALID_SCHEMA', 'TejHQ snapshot response missing data array');
    }

    const rows: SnapshotSymbolRow[] = json.data
      .filter((r) => r.symbol && Number.isFinite(r.close) && r.close > 0)
      .map((r) => ({
        symbol: r.symbol.toUpperCase(),
        companyName: (r.name || r.symbol).trim(),
        exchange: params.exchange,
        isin: r.isin ?? null,
        series: (r.series || 'EQ').toUpperCase(),
        sessionDate: sessionDate!,
        open: Number.isFinite(r.open) && r.open > 0 ? r.open : r.close,
        high: Number.isFinite(r.high) && r.high > 0 ? r.high : r.close,
        low: Number.isFinite(r.low) && r.low > 0 ? r.low : r.close,
        close: r.close,
        prevClose: Number.isFinite(r.prev_close) ? r.prev_close! : null,
        volume: Number.isFinite(r.volume) && r.volume >= 0 ? r.volume : 0,
        turnover: Number.isFinite(r.turnover) ? r.turnover! : null,
      }));

    return { sessionDate, rows };
  }

  async fetchAvailableSymbols(exchange: 'NSE' | 'BSE'): Promise<
    Array<{ symbol: string; companyName: string; isin: string | null; series: string }>
  > {
    const snap = await this.fetchFullMarketSnapshot({ exchange });
    return snap.rows.map((r) => ({
      symbol: r.symbol,
      companyName: r.companyName,
      isin: r.isin,
      series: r.series,
    }));
  }

  async fetchCorporateActions(params: {
    symbol: string;
    exchange: 'NSE' | 'BSE';
  }): Promise<CorporateAction[]> {
    const cacheKey = `${params.exchange}:${params.symbol.toUpperCase()}`;
    const cached = this.actionsCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 3600_000) {
      return cached.actions;
    }

    const sym = encodeURIComponent(params.symbol.toUpperCase());
    const res = await this.trackedFetch(`${TEJHQ_BASE_URL}/v1/actions/${sym}`, 1, 10000);
    if (!res.ok) {
      if (res.status === 404) return [];
      throw new ProviderError(this.id, 'UNAVAILABLE', `TejHQ actions HTTP ${res.status}`);
    }
    const json = (await res.json()) as {
      data?: Array<{
        exchange?: string;
        symbol?: string;
        isin?: string;
        ex_date?: string;
        type?: string;
        cash_amount?: number;
        raw_subject?: string;
        ratio_from?: number;
        ratio_to?: number;
      }>;
    };
    if (!Array.isArray(json.data)) return [];
    const actions = json.data
      .filter((a) => (!a.exchange || a.exchange.toUpperCase() === params.exchange) && a.ex_date)
      .map((a) => {
        const parsedRatio = parseSplitBonusRatio(a.type ?? '', a.raw_subject ?? '');
        return {
          symbol: (a.symbol ?? params.symbol).toUpperCase(),
          exchange: params.exchange,
          isin: a.isin ?? null,
          exDate: a.ex_date!,
          actionType: (a.type ?? 'other').toLowerCase(),
          ratioNumerator: a.ratio_to ?? parsedRatio?.num ?? null,
          ratioDenominator: a.ratio_from ?? parsedRatio?.den ?? null,
          cashAmount: a.cash_amount ?? null,
          rawSubject: a.raw_subject ?? null,
          source: this.id,
        };
      });
    this.actionsCache.set(cacheKey, { at: Date.now(), actions });
    return actions;
  }

  async checkHealthAndQuota(): Promise<ProviderHealthStatus> {
    const checkedAt = new Date().toISOString();
    const hasKey = Boolean(this.getApiKey());
    try {
      const status = await this.getLatestTradingStatus();
      let quotaLimit: number | null = null;
      let quotaRemaining: number | null = null;

      if (hasKey) {
        try {
          const meRes = await fetchWithTimeoutAndBackoff(
            `${TEJHQ_BASE_URL}/v1/me`,
            { headers: this.getHeaders() },
            this.id,
            1,
            5000
          );
          if (meRes.ok) {
            const me = (await meRes.json()) as { quota_limit?: number; quota_remaining?: number };
            quotaLimit = me.quota_limit ?? null;
            quotaRemaining = me.quota_remaining ?? null;
          }
        } catch {
          // Optional
        }
      }

      return {
        providerId: this.id,
        name: this.name,
        enabled: true,
        configured: hasKey,
        status: 'CONNECTION_VERIFIED',
        quotaLimit,
        quotaRemaining,
        latestAvailableSession: status.trading_date,
        cooldownUntil: this.cooldownUntilMs > Date.now() ? new Date(this.cooldownUntilMs).toISOString() : null,
        requestsLastHour: this.getRequestsLastHour(),
        last429At: this.last429At,
        capabilities: this.capabilities,
        message: hasKey
          ? `Connected (API key configured, 1D EOD only). Latest EOD session: ${status.trading_date}.`
          : `Connected (Keyless free tier, 1D EOD only). Latest EOD session: ${status.trading_date}.`,
        checkedAt,
      };
    } catch (err) {
      const is429 = err instanceof ProviderError && err.code === 'HTTP_429';
      return {
        providerId: this.id,
        name: this.name,
        enabled: true,
        configured: hasKey,
        status: is429 ? 'RATE_LIMITED' : 'ERROR',
        quotaLimit: null,
        quotaRemaining: null,
        latestAvailableSession: null,
        cooldownUntil: this.cooldownUntilMs > Date.now() ? new Date(this.cooldownUntilMs).toISOString() : null,
        requestsLastHour: this.getRequestsLastHour(),
        last429At: this.last429At,
        capabilities: this.capabilities,
        message: err instanceof Error ? err.message : 'TejHQ check failed',
        checkedAt,
      };
    }
  }
}

function parseSplitBonusRatio(
  type: string,
  subject: string
): { num: number; den: number } | null {
  const lower = `${type} ${subject}`.toLowerCase();
  if (lower.includes('bonus')) {
    const m = lower.match(/(\d+)\s*:\s*(\d+)/);
    if (m) {
      const bonusShares = Number(m[1]);
      const heldShares = Number(m[2]);
      if (heldShares > 0 && bonusShares > 0) {
        return { num: heldShares + bonusShares, den: heldShares };
      }
    }
  }
  if (lower.includes('split')) {
    const m = lower.match(/from\s*rs\.?\s*(\d+(?:\.\d+)?).*?to\s*rs\.?\s*(\d+(?:\.\d+)?)/i);
    if (m) {
      const oldFv = Number(m[1]);
      const newFv = Number(m[2]);
      if (oldFv > 0 && newFv > 0 && oldFv !== newFv) {
        return { num: oldFv, den: newFv };
      }
    }
  }
  return null;
}

export function applySplitBonusAdjustments(
  candles: DailyCandle[],
  actions: CorporateAction[]
): DailyCandle[] {
  const relevant = actions.filter(
    (a) =>
      (a.actionType === 'split' || a.actionType === 'bonus') &&
      a.ratioNumerator &&
      a.ratioDenominator &&
      a.ratioNumerator > 0 &&
      a.ratioDenominator > 0
  );
  if (relevant.length === 0) return candles;

  return candles.map((c) => {
    let factor = 1;
    for (const act of relevant) {
      if (c.sessionDate < act.exDate) {
        factor *= act.ratioDenominator! / act.ratioNumerator!;
      }
    }
    if (Math.abs(factor - 1) < 1e-9) return c;
    return {
      ...c,
      open: c.open * factor,
      high: c.high * factor,
      low: c.low * factor,
      close: c.close * factor,
      volume: factor > 0 ? c.volume / factor : c.volume,
    };
  });
}
