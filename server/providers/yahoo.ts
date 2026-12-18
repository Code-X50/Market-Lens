import { MARKET_CONFIG, type Nse30mSlot } from '../config/market.ts';
import { getSession30mSlotsForDate, isDailyCandleFinalAt } from '../jobs/calendar.ts';
import {
  formatIstSessionDate,
  matchNse1hSlotFromStartMs,
  type Nse1hSlot,
} from '../quant/session1h.ts';
import type { AdjustmentMode, BenchmarkCandle, DailyCandle, MarketCandle } from '../types.ts';
import {
  fetchWithTimeoutAndBackoff,
  ProviderError,
  type MarketDataProvider,
  type ProviderCapabilities,
  type ProviderHealthStatus,
} from './types.ts';

function toYahooSymbol(symbol: string, exchange: 'NSE' | 'BSE'): string {
  const upper = symbol.toUpperCase();
  if (upper === 'NIFTY50' || upper === 'NIFTY 50' || upper === '^NSEI') return '^NSEI';
  if (upper === 'NIFTY500' || upper === 'NIFTY 500' || upper === '^CRSLDX') return '^CRSLDX';
  if (upper === 'SENSEX' || upper === '^BSESN') return '^BSESN';
  if (upper.endsWith('.NS') || upper.endsWith('.BO')) return upper;
  return exchange === 'BSE' ? `${upper}.BO` : `${upper}.NS`;
}

function toIstDateString(unixSec: number): string {
  return formatIstSessionDate(unixSec * 1000);
}

interface YahooChartResponse {
  chart?: {
    result?: Array<{
      meta?: {
        symbol?: string;
        regularMarketTime?: number;
        timezone?: string;
      };
      timestamp?: number[];
      indicators?: {
        quote?: Array<{
          open?: Array<number | null>;
          high?: Array<number | null>;
          low?: Array<number | null>;
          close?: Array<number | null>;
          volume?: Array<number | null>;
        }>;
      };
    }>;
    error?: { code?: string; description?: string };
  };
}

export class YahooFinanceProvider implements MarketDataProvider {
  readonly id = 'YAHOO';
  readonly name = 'Yahoo Finance (30M Primary & Benchmark)';
  readonly capabilities: ProviderCapabilities = {
    supportsIntraday30m: true,
    supportsHourlyOHLCV: true,
    supportsMinuteOHLCV: false,
    supportsDailyOHLCV: true,
    supportsIndexHistory: true,
    supportsBatchRequests: false,
    maxSymbolsPerRequest: 1,
    historicalLookbackDays: 58, // Empirically verified: Yahoo 30m supports up to ~58 calendar days (~500 bars)
    requestsPerSecond: 2,
    requestsPerMinute: 60,
    requestsPerDay: null,
    publicationDelayMinutes: 2,
    supportedExchanges: ['NSE', 'BSE'],
    freeTierAvailable: true,
    usageRestrictions:
      'Unofficial personal-research endpoint; 30m lookback capped at 58 days (~500 bars); trailing 15:30 IST closing tick automatically filtered.',

    supportsIntraday1h: true,
    supportedIntradayIntervals: ['30m', '1h'],
    maxIntradayLookbackDays: 58,
    hourlyDelayMinutes: 2,
    supportsBatchIntraday: false,
    maxBatchSymbols: 1,
    supportsIndexIntraday: true, // ^NSEI verified 30M & 1H NSE-aligned bars
    requiresApiKey: false,
    supportsDailyEod: true,
    supportsSnapshots: false,
    supportsCorporateActions: false,
    tierNote:
      'Free unofficial personal-research endpoint: native 09:15-aligned NSE 30M & ^NSEI candles up to ~58 days (~500 bars; >205-bar minimum warmup).',
  };

  private enabledOverride: boolean | null = null;
  private cooldownUntilMs = 0;
  private nextRequestMs = 0;
  private last429At: string | null = null;
  private lastSuccessAt: string | null = null;
  private lastVerifiedCandle: string | null = null;
  private avgResponseMs = 0;
  private readonly requestTimestamps: number[] = [];
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly cache = new Map<string, { at: number; data: unknown }>();

  setEnabled(enabled: boolean): void {
    this.enabledOverride = enabled;
  }

  isEnabled(): boolean {
    if (this.enabledOverride !== null) return this.enabledOverride;
    return process.env.ENABLE_YAHOO_FINANCE !== 'false';
  }

  hydrateCooldown(
    cooldownUntilIso: string | null,
    last429At?: string | null,
    lastSuccessAt?: string | null,
    lastCandle?: string | null,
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
    if (lastCandle) this.lastVerifiedCandle = lastCandle;
    if (typeof avgResponseMs === 'number' && Number.isFinite(avgResponseMs) && avgResponseMs > 0) {
      this.avgResponseMs = avgResponseMs;
    }
  }

  getRequestsLastHour(): number {
    const cutoff = Date.now() - 3600_000;
    while (this.requestTimestamps.length > 0 && this.requestTimestamps[0] < cutoff) {
      this.requestTimestamps.shift();
    }
    return this.requestTimestamps.length;
  }

  getCooldownUntil(): string | null {
    return this.cooldownUntilMs > Date.now() ? new Date(this.cooldownUntilMs).toISOString() : null;
  }

  getAvgResponseMs(): number | null {
    return this.avgResponseMs > 0 ? Math.round(this.avgResponseMs) : null;
  }

  private assertReady(): void {
    if (!this.isEnabled()) {
      throw new ProviderError(this.id, 'UNAVAILABLE', 'Yahoo Finance adapter is disabled');
    }
    if (Date.now() < this.cooldownUntilMs) {
      const rem = Math.ceil((this.cooldownUntilMs - Date.now()) / 1000);
      throw new ProviderError(this.id, 'HTTP_429', `Yahoo Finance rate-limit cooldown (${rem}s remaining)`, {
        retryAfterSeconds: rem,
        statusCode: 429,
      });
    }
  }

  private async fetchRawChart(url: string, cacheKey: string): Promise<{ data: YahooChartResponse; elapsedMs: number }> {
    this.assertReady();

    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.at < 45_000) {
      return { data: cached.data as YahooChartResponse, elapsedMs: 0 };
    }

    const existingFlight = this.inFlight.get(cacheKey);
    if (existingFlight) {
      return { data: (await existingFlight) as YahooChartResponse, elapsedMs: 0 };
    }

    // Reserve a start time before yielding so concurrent workers share the same budget.
    const now = Date.now();
    const startAt = Math.max(now, this.nextRequestMs);
    this.nextRequestMs = startAt + Math.ceil(60_000 / this.capabilities.requestsPerMinute!);
    const run = (async () => {
      if (startAt > now) await new Promise(resolve => setTimeout(resolve, startAt - now));
      this.assertReady();
      const startedAt = Date.now();
      this.requestTimestamps.push(startedAt);
      let res: Response;
      try {
        res = await fetchWithTimeoutAndBackoff(
          url,
          {
            headers: {
              'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
              Accept: 'application/json',
            },
          },
          this.id,
          2,
          10000,
          { retry429: false }
        );
      } catch (err) {
        if (err instanceof ProviderError && err.code === 'HTTP_429') {
          const sec = err.retryAfterSeconds ?? 120;
          this.cooldownUntilMs = Date.now() + sec * 1000;
          this.last429At = new Date().toISOString();
        }
        throw err;
      }

      if (!res.ok) {
        if (res.status === 404) return {} as YahooChartResponse;
        if (res.status === 401 || res.status === 403) {
          throw new ProviderError(this.id, 'AUTHENTICATION_FAILED', `Yahoo HTTP ${res.status}`, {
            statusCode: res.status,
          });
        }
        throw new ProviderError(this.id, 'UNAVAILABLE', `Yahoo HTTP ${res.status}`, { statusCode: res.status });
      }

      let json: YahooChartResponse;
      try {
        json = (await res.json()) as YahooChartResponse;
      } catch {
        throw new ProviderError(this.id, 'INVALID_RESPONSE', 'Yahoo returned invalid JSON payload');
      }
      if (json.chart?.error) {
        throw new ProviderError(
          this.id,
          'DATA_NOT_AVAILABLE',
          json.chart.error.description ?? 'Yahoo chart error'
        );
      }

      const elapsed = Math.max(1, Date.now() - startedAt);
      this.avgResponseMs = this.avgResponseMs > 0 ? this.avgResponseMs * 0.8 + elapsed * 0.2 : elapsed;
      this.lastSuccessAt = new Date().toISOString();
      this.cache.set(cacheKey, { at: Date.now(), data: json });
      if (this.cache.size > 250) {
        const firstKey = this.cache.keys().next().value;
        if (firstKey) this.cache.delete(firstKey);
      }
      return json;
    })();

    this.inFlight.set(cacheKey, run);
    try {
      const data = await run;
      return { data, elapsedMs: Math.max(0, Date.now() - startAt) };
    } finally {
      this.inFlight.delete(cacheKey);
    }
  }

  /**
   * Native NSE 30M fetcher.
   * Clamps safely to 58 days (Yahoo 30m limit = 60d) and strictly matches against canonical NSE 30M slots
   * so Yahoo's trailing 15:30:00 IST closing tick and any still-forming bars are rejected.
   */
  private async fetchChart30m(
    yahooSymbol: string,
    fromMs: number,
    toMs: number,
    includeShortenedClosingCandle: boolean
  ): Promise<
    Array<{
      slot: Nse30mSlot;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
    }>
  > {
    const minAllowedFromMs = toMs - 58 * 86400_000;
    const clampedFromMs = Math.max(fromMs, minAllowedFromMs);
    const period1 = Math.floor(clampedFromMs / 1000);
    const period2 = Math.floor(toMs / 1000);

    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
      yahooSymbol
    )}?period1=${period1}&period2=${period2}&interval=30m&includePrePost=false`;

    const cacheKey = `30m:${yahooSymbol}:${Math.floor(period1 / 1800)}:${Math.floor(period2 / 300)}:${
      includeShortenedClosingCandle ? 1 : 0
    }`;
    const { data: json } = await this.fetchRawChart(url, cacheKey);

    const result = json.chart?.result?.[0];
    if (!result || !Array.isArray(result.timestamp)) return [];
    const quote = result.indicators?.quote?.[0];
    if (!quote) return [];

    const nowMs = Math.min(Date.now(), toMs);
    const sessions = new Map<string, Nse30mSlot[]>();
    const dedup = new Map<
      string,
      { slot: Nse30mSlot; open: number; high: number; low: number; close: number; volume: number }
    >();

    for (let i = 0; i < result.timestamp.length; i++) {
      const tsSec = result.timestamp[i];
      const o = quote.open?.[i];
      const h = quote.high?.[i];
      const l = quote.low?.[i];
      const c = quote.close?.[i];
      const v = quote.volume?.[i] ?? 0;

      if (
        typeof o !== 'number' ||
        typeof h !== 'number' ||
        typeof l !== 'number' ||
        typeof c !== 'number' ||
        !Number.isFinite(o) ||
        !Number.isFinite(h) ||
        !Number.isFinite(l) ||
        !Number.isFinite(c) ||
        o <= 0 ||
        h <= 0 ||
        l <= 0 ||
        c <= 0
      ) {
        continue;
      }

      const startMs = tsSec * 1000;
      const session = formatIstSessionDate(startMs);
      if (!sessions.has(session)) {
        sessions.set(session, getSession30mSlotsForDate(session, includeShortenedClosingCandle));
      }
      const slot = sessions.get(session)!.find(s => Math.abs(s.startMs - startMs) <= 60_000);
      // Strictly reject Yahoo's trailing 15:30 tick, non-session points, and open/in-progress candles
      if (!slot || slot.endMs > nowMs) continue;

      dedup.set(slot.candleStart, {
        slot,
        open: o,
        high: h,
        low: l,
        close: c,
        volume: typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0,
      });
    }

    return Array.from(dedup.values()).sort((a, b) => a.slot.startMs - b.slot.startMs);
  }

  async fetchHistorical30m(params: {
    symbol: string;
    exchange: 'NSE' | 'BSE';
    fromMs: number;
    toMs: number;
    adjustmentMode: AdjustmentMode;
    includeShortenedClosingCandle?: boolean;
  }): Promise<MarketCandle[]> {
    const ySym = toYahooSymbol(params.symbol, params.exchange);
    const includeShort = params.includeShortenedClosingCandle ?? MARKET_CONFIG.includeShortenedClosingCandle;
    const rows = await this.fetchChart30m(ySym, params.fromMs, params.toMs, includeShort);
    const now = new Date().toISOString();
    return rows.map((r) => ({
      instrumentId: `${params.exchange}:${params.symbol.toUpperCase()}`,
      symbol: params.symbol.toUpperCase(),
      exchange: params.exchange,
      timeframe: '30m',
      candleStart: r.slot.candleStart,
      candleEnd: r.slot.candleEnd,
      durationMinutes: r.slot.durationMinutes,
      sessionDate: r.slot.sessionDate,
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume,
      source: this.id,
      sourceInterval: '30m',
      isSessionPartial: r.slot.isSessionPartial,
      dataQuality: 'VALID_SINGLE_SOURCE',
      adjustmentMode: params.adjustmentMode,
      isFinal: true,
      fetchedAt: now,
    }));
  }

  async fetchBenchmarkHistory30m(params: {
    benchmarkSymbol: string;
    fromMs: number;
    toMs: number;
    includeShortenedClosingCandle?: boolean;
  }): Promise<BenchmarkCandle[]> {
    const ySym = toYahooSymbol(params.benchmarkSymbol, 'NSE');
    const includeShort = params.includeShortenedClosingCandle ?? MARKET_CONFIG.includeShortenedClosingCandle;
    const rows = await this.fetchChart30m(ySym, params.fromMs, params.toMs, includeShort);
    const now = new Date().toISOString();
    return rows.map((r) => ({
      symbol: params.benchmarkSymbol.toUpperCase(),
      exchange: 'NSE',
      timeframe: '30m',
      candleStart: r.slot.candleStart,
      candleEnd: r.slot.candleEnd,
      durationMinutes: r.slot.durationMinutes,
      sessionDate: r.slot.sessionDate,
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume,
      source: this.id,
      sourceInterval: '30m',
      isSessionPartial: r.slot.isSessionPartial,
      isFinal: true,
      fetchedAt: now,
    }));
  }

  private async fetchChart1h(
    yahooSymbol: string,
    fromMs: number,
    toMs: number,
    includeShortenedClosingCandle: boolean
  ): Promise<
    Array<{
      slot: Nse1hSlot;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
    }>
  > {
    // Yahoo 1H endpoint allows up to 730 days max; safely clamp to 725 days
    const minAllowedFromMs = toMs - 725 * 86400_000;
    const clampedFromMs = Math.max(fromMs, minAllowedFromMs);
    const period1 = Math.floor(clampedFromMs / 1000);
    const period2 = Math.floor(toMs / 1000);

    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
      yahooSymbol
    )}?period1=${period1}&period2=${period2}&interval=1h&includePrePost=false`;

    const cacheKey = `1h:${yahooSymbol}:${Math.floor(period1 / 3600)}:${Math.floor(period2 / 300)}:${
      includeShortenedClosingCandle ? 1 : 0
    }`;
    const { data: json } = await this.fetchRawChart(url, cacheKey);

    const result = json.chart?.result?.[0];
    if (!result || !Array.isArray(result.timestamp)) return [];
    const quote = result.indicators?.quote?.[0];
    if (!quote) return [];

    const nowMs = Date.now();
    const dedup = new Map<
      string,
      { slot: Nse1hSlot; open: number; high: number; low: number; close: number; volume: number }
    >();

    for (let i = 0; i < result.timestamp.length; i++) {
      const tsSec = result.timestamp[i];
      const o = quote.open?.[i];
      const h = quote.high?.[i];
      const l = quote.low?.[i];
      const c = quote.close?.[i];
      const v = quote.volume?.[i] ?? 0;

      if (
        typeof o !== 'number' ||
        typeof h !== 'number' ||
        typeof l !== 'number' ||
        typeof c !== 'number' ||
        !Number.isFinite(o) ||
        !Number.isFinite(h) ||
        !Number.isFinite(l) ||
        !Number.isFinite(c) ||
        o <= 0 ||
        h <= 0 ||
        l <= 0 ||
        c <= 0
      ) {
        continue;
      }

      const startMs = tsSec * 1000;
      const slot = matchNse1hSlotFromStartMs(startMs, includeShortenedClosingCandle);
      if (!slot || slot.endMs > nowMs) continue;

      dedup.set(slot.candleStart, {
        slot,
        open: o,
        high: h,
        low: l,
        close: c,
        volume: typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0,
      });
    }

    return Array.from(dedup.values()).sort((a, b) => a.slot.startMs - b.slot.startMs);
  }

  async fetchHistorical1h(params: {
    symbol: string;
    exchange: 'NSE' | 'BSE';
    fromMs: number;
    toMs: number;
    adjustmentMode: AdjustmentMode;
    includeShortenedClosingCandle?: boolean;
  }): Promise<MarketCandle[]> {
    const ySym = toYahooSymbol(params.symbol, params.exchange);
    const includeShort = params.includeShortenedClosingCandle ?? MARKET_CONFIG.includeShortenedClosingCandle;
    const rows = await this.fetchChart1h(ySym, params.fromMs, params.toMs, includeShort);
    const now = new Date().toISOString();
    return rows.map((r) => ({
      instrumentId: `${params.exchange}:${params.symbol.toUpperCase()}`,
      symbol: params.symbol.toUpperCase(),
      exchange: params.exchange,
      timeframe: '1h',
      candleStart: r.slot.candleStart,
      candleEnd: r.slot.candleEnd,
      durationMinutes: r.slot.durationMinutes,
      sessionDate: r.slot.sessionDate,
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume,
      source: this.id,
      sourceInterval: '1h',
      isSessionPartial: r.slot.isShortenedClosingCandle,
      dataQuality: 'VALID_SINGLE_SOURCE',
      adjustmentMode: params.adjustmentMode,
      isFinal: true,
      fetchedAt: now,
    }));
  }

  async fetchBenchmarkHistory1h(params: {
    benchmarkSymbol: string;
    fromMs: number;
    toMs: number;
    includeShortenedClosingCandle?: boolean;
  }): Promise<BenchmarkCandle[]> {
    const ySym = toYahooSymbol(params.benchmarkSymbol, 'NSE');
    const includeShort = params.includeShortenedClosingCandle ?? MARKET_CONFIG.includeShortenedClosingCandle;
    const rows = await this.fetchChart1h(ySym, params.fromMs, params.toMs, includeShort);
    const now = new Date().toISOString();
    return rows.map((r) => ({
      symbol: params.benchmarkSymbol.toUpperCase(),
      exchange: 'NSE',
      timeframe: '1h',
      candleStart: r.slot.candleStart,
      candleEnd: r.slot.candleEnd,
      durationMinutes: r.slot.durationMinutes,
      sessionDate: r.slot.sessionDate,
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume,
      source: this.id,
      sourceInterval: '1h',
      isSessionPartial: r.slot.isShortenedClosingCandle,
      isFinal: true,
      fetchedAt: now,
    }));
  }

  private async fetchChartDaily(
    yahooSymbol: string,
    from: string,
    to: string
  ): Promise<
    Array<{
      date: string;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
    }>
  > {
    const period1 = Math.floor(new Date(`${from}T00:00:00+05:30`).getTime() / 1000);
    const period2 = Math.floor(new Date(`${to}T23:59:59+05:30`).getTime() / 1000);
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
      yahooSymbol
    )}?period1=${period1}&period2=${period2}&interval=1d&events=div,splits`;

    const { data: json } = await this.fetchRawChart(url, `1d:${yahooSymbol}:${from}:${to}`);
    const result = json.chart?.result?.[0];
    if (!result || !Array.isArray(result.timestamp)) return [];
    const quote = result.indicators?.quote?.[0];
    if (!quote) return [];

    const nowDate = new Date();
    const out: Array<{
      date: string;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
    }> = [];

    for (let i = 0; i < result.timestamp.length; i++) {
      const ts = result.timestamp[i];
      const o = quote.open?.[i];
      const h = quote.high?.[i];
      const l = quote.low?.[i];
      const c = quote.close?.[i];
      const v = quote.volume?.[i] ?? 0;

      if (
        typeof o !== 'number' ||
        typeof h !== 'number' ||
        typeof l !== 'number' ||
        typeof c !== 'number' ||
        !Number.isFinite(o) ||
        !Number.isFinite(h) ||
        !Number.isFinite(l) ||
        !Number.isFinite(c) ||
        o <= 0 ||
        h <= 0 ||
        l <= 0 ||
        c <= 0
      ) {
        continue;
      }

      const sessionDate = toIstDateString(ts);
      if (!isDailyCandleFinalAt(sessionDate, nowDate)) {
        continue;
      }

      out.push({
        date: sessionDate,
        open: o,
        high: h,
        low: l,
        close: c,
        volume: typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0,
      });
    }

    return out;
  }

  async fetchHistoricalDaily(params: {
    symbol: string;
    exchange: 'NSE' | 'BSE';
    from: string;
    to: string;
    adjustmentMode: AdjustmentMode;
  }): Promise<DailyCandle[]> {
    const ySym = toYahooSymbol(params.symbol, params.exchange);
    const rows = await this.fetchChartDaily(ySym, params.from, params.to);
    const now = new Date().toISOString();
    return rows.map((r) => ({
      instrumentId: `${params.exchange}:${params.symbol.toUpperCase()}`,
      symbol: params.symbol.toUpperCase(),
      exchange: params.exchange,
      timeframe: '1d',
      sessionDate: r.date,
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume,
      source: this.id,
      adjustmentMode: params.adjustmentMode,
      isFinal: true,
      fetchedAt: now,
    }));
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

  async fetchBenchmarkHistory(params: {
    benchmarkSymbol: string;
    from: string;
    to: string;
  }): Promise<BenchmarkCandle[]> {
    const ySym = toYahooSymbol(params.benchmarkSymbol, 'NSE');
    const rows = await this.fetchChartDaily(ySym, params.from, params.to);
    const now = new Date().toISOString();
    return rows.map((r) => ({
      symbol: params.benchmarkSymbol.toUpperCase(),
      exchange: 'NSE',
      timeframe: '1d',
      sessionDate: r.date,
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume,
      source: this.id,
      isFinal: true,
      fetchedAt: now,
    }));
  }

  getCachedStatus(): ProviderHealthStatus {
    const checkedAt = new Date().toISOString();
    if (!this.isEnabled()) {
      return {
        providerId: this.id,
        name: this.name,
        enabled: false,
        configured: false,
        status: 'DISABLED',
        quotaLimit: null,
        quotaRemaining: null,
        latestAvailableSession: this.lastVerifiedCandle,
        cooldownUntil: null,
        requestsLastHour: this.getRequestsLastHour(),
        avgResponseMs: this.getAvgResponseMs(),
        last429At: this.last429At,
        lastSuccessAt: this.lastSuccessAt,
        capabilities: this.capabilities,
        message: 'Disabled by user configuration (ENABLE_YAHOO_FINANCE=false).',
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
        latestAvailableSession: this.lastVerifiedCandle,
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

    const verified = Boolean(this.lastVerifiedCandle || this.lastSuccessAt);
    return {
      providerId: this.id,
      name: this.name,
      enabled: true,
      configured: true,
      status: verified ? 'CONNECTION_VERIFIED' : 'CONFIGURED_UNVERIFIED',
      quotaLimit: null,
      quotaRemaining: null,
      latestAvailableSession: this.lastVerifiedCandle,
      cooldownUntil: null,
      requestsLastHour: this.getRequestsLastHour(),
      avgResponseMs: this.getAvgResponseMs(),
      last429At: this.last429At,
      lastSuccessAt: this.lastSuccessAt,
      capabilities: this.capabilities,
      message: verified
        ? `Live telemetry verified (^NSEI / 30M). Latest verified 30M candle: ${this.lastVerifiedCandle ?? this.lastSuccessAt}.`
        : 'Configured, unverified — no live request or probe has succeeded yet.',
      checkedAt,
    };
  }

  async checkHealthAndQuota(): Promise<ProviderHealthStatus> {
    const checkedAt = new Date().toISOString();
    if (!this.isEnabled() || Date.now() < this.cooldownUntilMs) {
      return this.getCachedStatus();
    }

    try {
      const toMs = Date.now();
      const fromMs = toMs - 7 * 86400_000;
      const bench = await this.fetchBenchmarkHistory30m({
        benchmarkSymbol: 'NIFTY50',
        fromMs,
        toMs,
      });
      const latest = bench.length > 0 ? bench[bench.length - 1].candleStart ?? bench[bench.length - 1].sessionDate : null;
      if (latest) this.lastVerifiedCandle = latest;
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
          ? `Connection verified (^NSEI 30M). Latest completed 30M candle: ${latest}.`
          : 'No recent Nifty 50 30M candles returned.',
        checkedAt,
      };
    } catch (err) {
      const is429 = err instanceof ProviderError && err.code === 'HTTP_429';
      return {
        providerId: this.id,
        name: this.name,
        enabled: true,
        configured: true,
        status: is429 ? 'RATE_LIMITED' : 'ERROR',
        quotaLimit: null,
        quotaRemaining: null,
        latestAvailableSession: null,
        cooldownUntil: this.getCooldownUntil(),
        requestsLastHour: this.getRequestsLastHour(),
        avgResponseMs: this.getAvgResponseMs(),
        last429At: this.last429At,
        lastSuccessAt: this.lastSuccessAt,
        capabilities: this.capabilities,
        message: err instanceof Error ? err.message : 'Yahoo check failed',
        checkedAt,
      };
    }
  }
}
