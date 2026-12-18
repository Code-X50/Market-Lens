import type { DailyCandle, IndicatorConfigBundle } from '../../types.ts';
import { atr, ema, rsi, sma, supertrend, trueRange, type Series, type SuperTrendResult } from './pine.ts';

export interface SharedIndicatorSeries {
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  volume: number[];
  trRaw: number[];
  trWithGap: Series;
  emaByLen: Map<number, Series>;
  smaByLen: Map<number, Series>;
  atrByLen: Map<number, Series>;
  volAvgByLen: Map<number, Series>;
  rsiByLen: Map<number, Series>;
  supertrendByKey: Map<string, SuperTrendResult>;
}

/**
 * Computes reusable OHLCV arrays and technical primitives once per stock evaluation.
 * Identical parameter primitives (e.g., EMA50, ATR14) are computed once and shared across indicators.
 */
export function buildSharedIndicatorSeries(
  candles: DailyCandle[],
  config?: IndicatorConfigBundle
): SharedIndicatorSeries {
  const open = candles.map((c) => c.open);
  const high = candles.map((c) => c.high);
  const low = candles.map((c) => c.low);
  const close = candles.map((c) => c.close);
  const volume = candles.map((c) => c.volume);
  const trRaw = high.map((h, i) => h - low[i]);
  const trWithGap = trueRange(high, low, close, true);

  const cache: SharedIndicatorSeries = {
    open,
    high,
    low,
    close,
    volume,
    trRaw,
    trWithGap,
    emaByLen: new Map(),
    smaByLen: new Map(),
    atrByLen: new Map(),
    volAvgByLen: new Map(),
    rsiByLen: new Map(),
    supertrendByKey: new Map(),
  };

  if (config) {
    getSharedEma(cache, config.dailySwing.fastEmaLength);
    getSharedEma(cache, config.dailySwing.pullbackEmaLength);
    getSharedEma(cache, config.vcp.emaPeriod);
    getSharedSma(cache, config.dailySwing.trendSmaLength);
    getSharedSma(cache, config.dailySwing.majorTrendSmaLength);
    getSharedSma(cache, config.squeeze.bbLength);
    getSharedSma(cache, config.squeeze.kcLength);
    getSharedAtr(cache, config.dailySwing.atrLength);
    getSharedAtr(cache, config.vcp.atrPeriod);
    getSharedAtr(cache, config.chandelier.atrPeriod);
    getSharedRsi(cache, config.dailySwing.rsiLength);
    getSharedVolAvg(cache, config.dailySwing.rvolLookback);
    getSharedVolAvg(cache, config.vcp.volumeExitPeriod);
    getSharedSuperTrend(cache, config.dailySwing.supertrendFactor, config.dailySwing.supertrendAtrPeriod);
  }

  return cache;
}

export function getSharedEma(cache: SharedIndicatorSeries, length: number): Series {
  let s = cache.emaByLen.get(length);
  if (!s) {
    s = ema(cache.close, length);
    cache.emaByLen.set(length, s);
  }
  return s;
}

export function getSharedSma(cache: SharedIndicatorSeries, length: number): Series {
  let s = cache.smaByLen.get(length);
  if (!s) {
    s = sma(cache.close, length);
    cache.smaByLen.set(length, s);
  }
  return s;
}

export function getSharedAtr(cache: SharedIndicatorSeries, length: number): Series {
  let s = cache.atrByLen.get(length);
  if (!s) {
    s = atr(cache.high, cache.low, cache.close, length);
    cache.atrByLen.set(length, s);
  }
  return s;
}

export function getSharedRsi(cache: SharedIndicatorSeries, length: number): Series {
  let s = cache.rsiByLen.get(length);
  if (!s) {
    s = rsi(cache.close, length);
    cache.rsiByLen.set(length, s);
  }
  return s;
}

export function getSharedVolAvg(cache: SharedIndicatorSeries, length: number): Series {
  let s = cache.volAvgByLen.get(length);
  if (!s) {
    s = sma(cache.volume, length);
    cache.volAvgByLen.set(length, s);
  }
  return s;
}

export function getSharedSuperTrend(
  cache: SharedIndicatorSeries,
  factor: number,
  atrPeriod: number
): SuperTrendResult {
  const key = `${factor}:${atrPeriod}`;
  let s = cache.supertrendByKey.get(key);
  if (!s) {
    s = supertrend(cache.high, cache.low, cache.close, factor, atrPeriod);
    cache.supertrendByKey.set(key, s);
  }
  return s;
}
