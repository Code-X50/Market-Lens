/**
 * Mansfield Relative Strength (RSM) vs Benchmark (Default: Nifty 50)
 * Formula:
 *   ratio = stockClose / benchmarkClose
 *   ratioMA = SMA(ratio, 200)
 *   rsm = (ratio / ratioMA - 1) * 100
 * On 1H mode, strictly matches stock and benchmark 1H candles by normalized candle timestamp.
 */

import type { BenchmarkCandle, DailyCandle, IndicatorEvaluation, MansfieldParams, Timeframe } from '../../types.ts';
import { isNa, sma } from '../primitives/pine.ts';

export interface MansfieldBarSeries {
  sessionDate: string;
  candleStart?: string;
  ratio: number | null;
  ratioMa: number | null;
  rsm: number | null;
  crossUp: boolean;
  crossDown: boolean;
  plotState: 'GREEN' | 'RED' | null;
}

export interface MansfieldOutput {
  evaluation: IndicatorEvaluation;
  series: MansfieldBarSeries[];
}

export function evaluateMansfieldRS(
  candles: DailyCandle[],
  benchmarkCandles: BenchmarkCandle[],
  params: MansfieldParams,
  options?: { expectedTimeframe?: Timeframe }
): MansfieldOutput {
  const n = candles.length;
  const expectedTf: Timeframe = options?.expectedTimeframe ?? (candles[0]?.timeframe ?? '30m');
  const tfLabel = expectedTf.toUpperCase();
  const sourceVersion = `Stan Weinstein / Pine SMA200 (${tfLabel})`;
  const lastCandle = n > 0 ? candles[n - 1] : null;
  const lastKey = lastCandle ? (lastCandle.candleStart ?? lastCandle.sessionDate) : '';

  if (n === 0 || benchmarkCandles.length === 0) {
    return {
      evaluation: {
        indicatorId: 'MANSFIELD_RS',
        sourceVersion,
        timeframe: expectedTf,
        dataDate: lastKey,
        candleStart: lastCandle?.candleStart,
        direction: 'UNAVAILABLE',
        event: null,
        eventDate: null,
        signalAge: null,
        strength: 0,
        values: { benchmark: params.benchmarkSymbol, reason: 'Benchmark candles unavailable' },
        passedConditions: [],
        failedConditions: [`Benchmark (${params.benchmarkSymbol}) ${tfLabel} data unavailable`],
        explanation: `Unavailable: benchmark ${params.benchmarkSymbol} (${tfLabel}) history missing.`,
        isValid: false,
      },
      series: [],
    };
  }

  // Strictly reject mixing benchmark candles of another timeframe (e.g. 1D or 1H with 30M stock candles)
  const hasBenchmarkTfMismatch = benchmarkCandles.some(
    (bc) => bc.timeframe && bc.timeframe !== expectedTf
  );
  if (hasBenchmarkTfMismatch) {
    return {
      evaluation: {
        indicatorId: 'MANSFIELD_RS',
        sourceVersion,
        timeframe: expectedTf,
        dataDate: lastKey,
        candleStart: lastCandle?.candleStart,
        direction: 'UNAVAILABLE',
        event: null,
        eventDate: null,
        signalAge: null,
        strength: 0,
        values: { benchmark: params.benchmarkSymbol, reason: 'Benchmark timeframe mismatch' },
        passedConditions: [],
        failedConditions: [`Benchmark (${params.benchmarkSymbol}) timeframe does not match ${tfLabel}`],
        explanation: `Unavailable: benchmark ${params.benchmarkSymbol} timeframe mismatch (strictly requires ${tfLabel}).`,
        isValid: false,
      },
      series: [],
    };
  }

  // Match stock and benchmark candles strictly by normalized candle timestamp (candleStart for 1H, sessionDate for legacy 1D)
  const benchMap = new Map<string, number>();
  for (const bc of benchmarkCandles) {
    if (Number.isFinite(bc.close) && bc.close > 0) {
      const key = bc.candleStart ?? bc.sessionDate;
      benchMap.set(key, bc.close);
    }
  }

  const ratioSeries: Array<number | null> = candles.map((c) => {
    const key = c.candleStart ?? c.sessionDate;
    const bClose = benchMap.get(key);
    if (bClose === undefined || bClose <= 0 || c.close <= 0) return null;
    return c.close / bClose;
  });

  const ratioMaSeries = sma(ratioSeries, params.smoothingLength);
  const rsmSeries: Array<number | null> = ratioSeries.map((ratio, idx) => {
    const ma = ratioMaSeries[idx];
    if (isNa(ratio) || isNa(ma) || ma === 0) return null;
    return (ratio / ma - 1) * 100;
  });

  const series: MansfieldBarSeries[] = [];
  let lastCrossEvent: 'CROSS_UP' | 'CROSS_DOWN' | null = null;
  let lastCrossDate: string | null = null;
  let lastCrossBarIndex = -1;

  for (let i = 0; i < n; i++) {
    const cur = rsmSeries[i];
    const prev = i > 0 ? rsmSeries[i - 1] : null;
    const crossUp = !isNa(cur) && !isNa(prev) && cur > 0 && prev <= 0;
    const crossDown = !isNa(cur) && !isNa(prev) && cur < 0 && prev >= 0;
    const barKey = candles[i].candleStart ?? candles[i].sessionDate;

    if (crossUp) {
      lastCrossEvent = 'CROSS_UP';
      lastCrossDate = barKey;
      lastCrossBarIndex = i;
    } else if (crossDown) {
      lastCrossEvent = 'CROSS_DOWN';
      lastCrossDate = barKey;
      lastCrossBarIndex = i;
    }

    series.push({
      sessionDate: barKey,
      candleStart: candles[i].candleStart,
      ratio: ratioSeries[i],
      ratioMa: ratioMaSeries[i],
      rsm: cur,
      crossUp,
      crossDown,
      plotState: cur === null ? null : cur >= 0 ? 'GREEN' : 'RED',
    });
  }

  const latest = series[n - 1];
  const prevRsm = n >= 2 ? series[n - 2].rsm : null;

  if (isNa(latest.rsm)) {
    const matchedCount = ratioSeries.filter((x) => x !== null).length;
    const latestBenchMissing = benchMap.get(lastKey) === undefined;
    const reasonText =
      latestBenchMissing && matchedCount >= params.smoothingLength
        ? `Benchmark (${params.benchmarkSymbol}) ${expectedTf} candle missing for ${lastKey} (matched ${matchedCount} prior candles)`
        : `Insufficient matched stock/benchmark ${expectedTf} candles (${matchedCount} < ${params.smoothingLength})`;
    const explanationText =
      latestBenchMissing && matchedCount >= params.smoothingLength
        ? `Unavailable: benchmark ${params.benchmarkSymbol} has no completed ${expectedTf} candle for ${lastKey}.`
        : `Unavailable: need ${params.smoothingLength} matched ${params.benchmarkSymbol} ${expectedTf} candles (matched ${matchedCount}).`;
    return {
      evaluation: {
        indicatorId: 'MANSFIELD_RS',
        sourceVersion,
        timeframe: expectedTf,
        dataDate: lastKey,
        candleStart: lastCandle?.candleStart,
        direction: 'UNAVAILABLE',
        event: null,
        eventDate: null,
        signalAge: null,
        strength: 0,
        values: {
          benchmark: params.benchmarkSymbol,
          matchedSessions: matchedCount,
          requiredSessions: params.smoothingLength,
          latestBenchMissing,
        },
        passedConditions: [],
        failedConditions: [reasonText],
        explanation: explanationText,
        isValid: false,
      },
      series,
    };
  }

  const curRsm = latest.rsm;
  const rsmChange1d = prevRsm !== null ? curRsm - prevRsm : null;
  const rsm5dAgo = n >= 6 ? series[n - 6].rsm : null;
  const rsm20dAgo = n >= 21 ? series[n - 21].rsm : null;
  const rsmChange5d = rsm5dAgo !== null ? curRsm - rsm5dAgo : null;
  const rsmChange20d = rsm20dAgo !== null ? curRsm - rsm20dAgo : null;

  const bullStrength = computeMansfieldDirectionalStrength('BULLISH', curRsm, prevRsm, latest.crossUp, latest.crossDown);
  const bearStrength = computeMansfieldDirectionalStrength('BEARISH', curRsm, prevRsm, latest.crossUp, latest.crossDown);

  let direction: IndicatorEvaluation['direction'] = 'NEUTRAL';
  if (curRsm > 0) direction = 'BULLISH';
  else if (curRsm < 0) direction = 'BEARISH';

  const event = latest.crossUp ? 'ZERO_CROSS_UP' : latest.crossDown ? 'ZERO_CROSS_DOWN' : null;
  const signalAge = lastCrossBarIndex >= 0 ? n - 1 - lastCrossBarIndex : null;

  const passed: string[] = [];
  const failed: string[] = [];
  if (curRsm > 0) passed.push(`RSM > 0 (${curRsm.toFixed(2)}%) vs ${params.benchmarkSymbol}`);
  else failed.push(`RSM <= 0 (${curRsm.toFixed(2)}%) vs ${params.benchmarkSymbol}`);

  if (rsmChange1d !== null && rsmChange1d > 0) passed.push(`RSM rising (+${rsmChange1d.toFixed(2)})`);
  else if (rsmChange1d !== null) failed.push(`RSM not rising (${rsmChange1d.toFixed(2)})`);

  if (latest.crossUp) passed.push('Fresh zero-line upward crossover');
  if (latest.crossDown) failed.push('Fresh zero-line downward crossunder');

  const explanation = event
    ? `Fresh Mansfield RS ${event} (${curRsm.toFixed(2)}%) vs ${params.benchmarkSymbol}.`
    : curRsm > 0
      ? `Outperforming ${params.benchmarkSymbol} (RSM ${curRsm.toFixed(2)}%, ${rsmChange1d !== null && rsmChange1d > 0 ? 'rising' : 'easing'}).`
      : curRsm < 0
        ? `Underperforming ${params.benchmarkSymbol} (RSM ${curRsm.toFixed(2)}%, ${rsmChange1d !== null && rsmChange1d < 0 ? 'falling' : 'stabilizing'}).`
        : `At zero line vs ${params.benchmarkSymbol} (neutral).`;

  return {
    evaluation: {
      indicatorId: 'MANSFIELD_RS',
      sourceVersion,
      timeframe: expectedTf,
      dataDate: lastKey,
      candleStart: lastCandle?.candleStart,
      direction,
      event,
      eventDate: event ? lastKey : lastCrossDate,
      signalAge,
      strength: Math.max(bullStrength, bearStrength),
      values: {
        benchmark: params.benchmarkSymbol,
        currentRsm: curRsm,
        previousRsm: prevRsm,
        rsmChange1d,
        rsmChange5d,
        rsmChange20d,
        crossUp: latest.crossUp,
        crossDown: latest.crossDown,
        plotState: latest.plotState,
        lastCrossEvent,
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

export function computeMansfieldDirectionalStrength(
  target: 'BULLISH' | 'BEARISH',
  curRsm: number,
  prevRsm: number | null,
  crossUp: boolean,
  crossDown: boolean
): number {
  if (curRsm === 0 && !crossUp && !crossDown) return 0;

  if (target === 'BULLISH') {
    if (crossUp) return 1.0;
    if (curRsm > 0) {
      return prevRsm !== null && curRsm > prevRsm ? 0.85 : 0.5;
    }
    return 0.0;
  } else {
    if (crossDown) return 1.0;
    if (curRsm < 0) {
      return prevRsm !== null && curRsm < prevRsm ? 0.85 : 0.5;
    }
    return 0.0;
  }
}
