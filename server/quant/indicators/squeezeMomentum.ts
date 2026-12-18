/**
 * Squeeze Momentum Indicator
 * Original Author: LazyBear (TradingView)
 * Supports:
 *   - EXACT_SOURCE: dev = kcMultiplier * stdev(close, bbLength) [LazyBear original quirk]
 *   - CORRECTED:    dev = bbMultiplier * stdev(close, bbLength)
 */

import type { DailyCandle, IndicatorEvaluation, SqueezeParams, Timeframe } from '../../types.ts';
import { atr, highest, isNa, linreg, lowest, nz, sma, stdev, trueRange } from '../primitives/pine.ts';
import { getSharedAtr, getSharedSma, type SharedIndicatorSeries } from '../primitives/sharedCache.ts';

export type SqueezeHistColor = 'LIME' | 'GREEN' | 'RED' | 'MAROON';
export type SqueezeZeroCrossColor = 'BLUE' | 'BLACK' | 'GRAY';

export interface SqueezeBarSeries {
  sessionDate: string;
  candleStart?: string;
  sqzOn: boolean;
  sqzOff: boolean;
  noSqz: boolean;
  momentum: number | null;
  histColor: SqueezeHistColor | null;
  zeroCrossColor: SqueezeZeroCrossColor;
  consecutiveSqueezeBars: number;
  freshRelease: boolean;
}

export interface SqueezeOutput {
  evaluation: IndicatorEvaluation;
  series: SqueezeBarSeries[];
}

export function evaluateSqueezeMomentum(
  candles: DailyCandle[],
  params: SqueezeParams,
  options?: { shared?: SharedIndicatorSeries; expectedTimeframe?: Timeframe }
): SqueezeOutput {
  const n = candles.length;
  const expectedTf: Timeframe = options?.expectedTimeframe ?? (candles[0]?.timeframe ?? '30m');
  const lastCandle = n > 0 ? candles[n - 1] : null;
  const lastKey = lastCandle ? (lastCandle.candleStart ?? lastCandle.sessionDate) : '';
  const minBars = Math.max(params.bbLength, params.kcLength) + 5;

  if (n < minBars) {
    return {
      evaluation: {
        indicatorId: 'SQUEEZE_MOMENTUM',
        sourceVersion: `LazyBear (${params.mode})`,
        timeframe: expectedTf,
        dataDate: lastKey,
        candleStart: lastCandle?.candleStart,
        direction: 'UNAVAILABLE',
        event: null,
        eventDate: null,
        signalAge: null,
        strength: 0,
        values: { observations: n, requiredMin: minBars, mode: params.mode },
        passedConditions: [],
        failedConditions: [`Insufficient history (${n} < ${minBars} candles)`],
        explanation: `Unavailable: need at least ${minBars} completed ${expectedTf} candles (have ${n}).`,
        isValid: false,
      },
      series: [],
    };
  }

  const shared = options?.shared;
  const high = shared ? shared.high : candles.map((c) => c.high);
  const low = shared ? shared.low : candles.map((c) => c.low);
  const close = shared ? shared.close : candles.map((c) => c.close);

  const basis = shared ? getSharedSma(shared, params.bbLength) : sma(close, params.bbLength);
  const sd = stdev(close, params.bbLength);
  const ma = shared ? getSharedSma(shared, params.kcLength) : sma(close, params.kcLength);

  const rangeSeries = params.useTrueRange
    ? (shared ? shared.trWithGap : trueRange(high, low, close, true))
    : (shared ? shared.trRaw : high.map((h, i) => h - low[i]));
  const rangeMa = sma(rangeSeries, params.kcLength);

  const hh = highest(high, params.kcLength);
  const ll = lowest(low, params.kcLength);
  const closeSmaKc = ma;

  const momInput: Array<number | null> = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const hVal = hh[i];
    const lVal = ll[i];
    const mVal = closeSmaKc[i];
    if (!isNa(hVal) && !isNa(lVal) && !isNa(mVal)) {
      const midpoint = (hVal + lVal) / 2;
      const reference = (midpoint + mVal) / 2;
      momInput[i] = close[i] - reference;
    }
  }

  const momentumSeries = linreg(momInput, params.kcLength, 0);
  const atr14 = shared ? getSharedAtr(shared, 14) : atr(high, low, close, 14);

  const series: SqueezeBarSeries[] = [];
  let consecutiveSqz = 0;
  let lastReleaseBarIndex = -1;
  let lastReleaseDate: string | null = null;
  let prevSqzOn = false;

  for (let i = 0; i < n; i++) {
    const barKey = candles[i].candleStart ?? candles[i].sessionDate;
    const b = basis[i];
    const s = sd[i];
    const m = ma[i];
    const r = rangeMa[i];
    const mom = momentumSeries[i];
    const prevMom = i > 0 ? momentumSeries[i - 1] : null;

    let sqzOn = false;
    let sqzOff = false;
    let noSqz = true;

    if (!isNa(b) && !isNa(s) && !isNa(m) && !isNa(r)) {
      const multForBb = params.mode === 'EXACT_SOURCE' ? params.kcMultiplier : params.bbMultiplier;
      const dev = multForBb * s;
      const upperBB = b + dev;
      const lowerBB = b - dev;
      const upperKC = m + r * params.kcMultiplier;
      const lowerKC = m - r * params.kcMultiplier;

      sqzOn = lowerBB > lowerKC && upperBB < upperKC;
      sqzOff = lowerBB < lowerKC && upperBB > upperKC;
      noSqz = !sqzOn && !sqzOff;
    }

    if (sqzOn) {
      consecutiveSqz += 1;
    }

    const freshRelease = prevSqzOn && sqzOff;
    if (freshRelease) {
      lastReleaseBarIndex = i;
      lastReleaseDate = barKey;
    }

    if (!sqzOn && !freshRelease) {
      consecutiveSqz = 0;
    }

    let histColor: SqueezeHistColor | null = null;
    if (!isNa(mom)) {
      const prevNz = nz(prevMom, 0);
      if (mom > 0) {
        histColor = mom > prevNz ? 'LIME' : 'GREEN';
      } else {
        histColor = mom < prevNz ? 'RED' : 'MAROON';
      }
    }

    const zeroCrossColor: SqueezeZeroCrossColor = noSqz
      ? 'BLUE'
      : sqzOn
        ? 'BLACK'
        : 'GRAY';

    series.push({
      sessionDate: barKey,
      candleStart: candles[i].candleStart,
      sqzOn,
      sqzOff,
      noSqz,
      momentum: mom,
      histColor,
      zeroCrossColor,
      consecutiveSqueezeBars: consecutiveSqz,
      freshRelease,
    });

    if (freshRelease) {
      consecutiveSqz = 0;
    }
    prevSqzOn = sqzOn;
  }

  const latest = series[n - 1];
  const prev = n >= 2 ? series[n - 2] : null;
  const mom = latest.momentum;

  if (isNa(mom) || latest.histColor === null) {
    return {
      evaluation: {
        indicatorId: 'SQUEEZE_MOMENTUM',
        sourceVersion: `LazyBear (${params.mode})`,
        timeframe: expectedTf,
        dataDate: lastKey,
        candleStart: lastCandle?.candleStart,
        direction: 'UNAVAILABLE',
        event: null,
        eventDate: null,
        signalAge: null,
        strength: 0,
        values: { mode: params.mode },
        passedConditions: [],
        failedConditions: ['Momentum linear regression not yet seeded'],
        explanation: 'Unavailable: insufficient completed candles to compute linear regression momentum.',
        isValid: false,
      },
      series,
    };
  }

  const releaseAge = lastReleaseBarIndex >= 0 ? n - 1 - lastReleaseBarIndex : null;
  const latestAtr = atr14[n - 1];
  const momNormAtr = !isNa(latestAtr) && latestAtr > 0 ? mom / latestAtr : null;
  const momAccel =
    prev && prev.momentum !== null ? mom - prev.momentum : null;

  const bullStrength = computeSqueezeDirectionalStrength(
    'BULLISH',
    mom,
    latest.histColor,
    latest.sqzOff,
    latest.freshRelease
  );
  const bearStrength = computeSqueezeDirectionalStrength(
    'BEARISH',
    mom,
    latest.histColor,
    latest.sqzOff,
    latest.freshRelease
  );

  // Squeeze ON alone must NOT be interpreted as bullish or bearish
  let direction: IndicatorEvaluation['direction'] = 'NEUTRAL';
  if (mom > 0) direction = 'BULLISH';
  else if (mom < 0) direction = 'BEARISH';

  const event = latest.freshRelease
    ? mom > 0
      ? 'SQUEEZE_RELEASE_BULL'
      : mom < 0
        ? 'SQUEEZE_RELEASE_BEAR'
        : 'SQUEEZE_RELEASE_NEUTRAL'
    : null;

  const passed: string[] = [];
  const failed: string[] = [];
  if (latest.sqzOff) passed.push('Squeeze OFF (volatility expanding)');
  else if (latest.sqzOn) failed.push(`Squeeze ON (${latest.consecutiveSqueezeBars} candles compression)`);

  if (latest.freshRelease) passed.push('Fresh squeeze release on latest completed candle');
  if (mom > 0) passed.push(`Positive momentum (${mom.toFixed(2)}, ${latest.histColor})`);
  else if (mom < 0) failed.push(`Negative momentum (${mom.toFixed(2)}, ${latest.histColor})`);
  else failed.push('Zero momentum (neutral)');

  const explanation = latest.freshRelease
    ? `Fresh squeeze release (${latest.histColor} momentum ${mom.toFixed(2)}).`
    : latest.sqzOn
      ? `In volatility squeeze (${latest.consecutiveSqueezeBars}c); momentum ${mom.toFixed(2)} (${latest.histColor}).`
      : `Squeeze ${latest.sqzOff ? 'OFF' : 'NONE'}; ${latest.histColor} momentum (${mom.toFixed(2)}).`;

  return {
    evaluation: {
      indicatorId: 'SQUEEZE_MOMENTUM',
      sourceVersion: `LazyBear (${params.mode})`,
      timeframe: expectedTf,
      dataDate: lastKey,
      candleStart: lastCandle?.candleStart,
      direction,
      event,
      eventDate: latest.freshRelease ? lastKey : lastReleaseDate,
      signalAge: releaseAge,
      strength: Math.max(bullStrength, bearStrength),
      values: {
        mode: params.mode,
        sqzOn: latest.sqzOn,
        sqzOff: latest.sqzOff,
        noSqz: latest.noSqz,
        momentum: mom,
        previousMomentum: prev?.momentum ?? null,
        histColor: latest.histColor,
        zeroCrossColor: latest.zeroCrossColor,
        consecutiveSqueezeBars: latest.consecutiveSqueezeBars,
        freshRelease: latest.freshRelease,
        releaseAge,
        momentumAcceleration: momAccel,
        momentumNormalizedByAtr: momNormAtr,
        bullDirectionalStrength: bullStrength,
        bearDirectionalStrength: bearStrength,
      },
      passedConditions: passed,
      failedConditions: failed,
      explanation,
      isValid: true,
    },
    series,
  };
}

export function computeSqueezeDirectionalStrength(
  target: 'BULLISH' | 'BEARISH',
  momentum: number,
  histColor: SqueezeHistColor,
  sqzOff: boolean,
  freshRelease: boolean
): number {
  if (momentum === 0) return 0;

  if (target === 'BULLISH') {
    if (momentum < 0) return 0;
    if (freshRelease && histColor === 'LIME') return 1.0;
    if (histColor === 'LIME' && sqzOff) return 0.85;
    if (histColor === 'LIME') return 0.65;
    if (histColor === 'GREEN') return 0.4;
    return 0;
  } else {
    if (momentum > 0) return 0;
    if (freshRelease && histColor === 'RED') return 1.0;
    if (histColor === 'RED' && sqzOff) return 0.85;
    if (histColor === 'RED') return 0.65;
    if (histColor === 'MAROON') return 0.4;
    return 0;
  }
}
