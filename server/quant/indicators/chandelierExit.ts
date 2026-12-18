/**
 * Chandelier Exit
 * Original Author: everget (TradingView)
 * License: GNU General Public License v3.0 (GPL-3.0)
 * Preserves recursive trailing stop state and direction initialization semantics.
 */

import type { ChandelierParams, DailyCandle, IndicatorEvaluation, Timeframe } from '../../types.ts';
import { atr, highest, isNa, lowest, nz } from '../primitives/pine.ts';
import { getSharedAtr, type SharedIndicatorSeries } from '../primitives/sharedCache.ts';

export interface ChandelierBarSeries {
  sessionDate: string;
  candleStart?: string;
  longStop: number | null;
  shortStop: number | null;
  activeStop: number | null;
  direction: 1 | -1;
  buySignal: boolean;
  sellSignal: boolean;
}

export interface ChandelierOutput {
  evaluation: IndicatorEvaluation;
  series: ChandelierBarSeries[];
}

export function evaluateChandelierExit(
  candles: DailyCandle[],
  params: ChandelierParams,
  options?: { shared?: SharedIndicatorSeries; expectedTimeframe?: Timeframe }
): ChandelierOutput {
  const n = candles.length;
  const expectedTf: Timeframe = options?.expectedTimeframe ?? (candles[0]?.timeframe ?? '30m');
  const lastCandle = n > 0 ? candles[n - 1] : null;
  const lastKey = lastCandle ? (lastCandle.candleStart ?? lastCandle.sessionDate) : '';
  const minBars = params.atrPeriod + 2;

  if (n < minBars) {
    return {
      evaluation: {
        indicatorId: 'CHANDELIER_EXIT',
        sourceVersion: 'everget (GPL-3.0)',
        timeframe: expectedTf,
        dataDate: lastKey,
        candleStart: lastCandle?.candleStart,
        direction: 'UNAVAILABLE',
        event: null,
        eventDate: null,
        signalAge: null,
        strength: 0,
        values: { observations: n, requiredMin: minBars },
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

  const atrSeries = shared ? getSharedAtr(shared, params.atrPeriod) : atr(high, low, close, params.atrPeriod);
  const highSrc = params.useCloseExtremum ? close : high;
  const lowSrc = params.useCloseExtremum ? close : low;

  const hh = highest(highSrc, params.atrPeriod);
  const ll = lowest(lowSrc, params.atrPeriod);

  let prevLongStop: number | null = null;
  let prevShortStop: number | null = null;
  let dir: 1 | -1 = 1; // Persistent initial direction across sessions (`var int dir = 1`)

  let lastReversalDate: string | null = null;
  let lastReversalBarIndex = -1;
  let lastReversalEvent: 'BUY' | 'SELL' | null = null;

  const series: ChandelierBarSeries[] = [];

  for (let i = 0; i < n; i++) {
    const barKey = candles[i].candleStart ?? candles[i].sessionDate;
    const c = close[i];
    const prevClose = i > 0 ? close[i - 1] : c;
    const curAtr = atrSeries[i];
    const curHh = hh[i];
    const curLl = ll[i];

    if (isNa(curAtr) || isNa(curHh) || isNa(curLl)) {
      series.push({
        sessionDate: barKey,
        candleStart: candles[i].candleStart,
        longStop: null,
        shortStop: null,
        activeStop: null,
        direction: dir,
        buySignal: false,
        sellSignal: false,
      });
      continue;
    }

    const atrDist = params.atrMultiplier * curAtr;
    const longStopRaw = curHh - atrDist;
    const shortStopRaw = curLl + atrDist;

    const longStopPrev = nz(prevLongStop, longStopRaw);
    const longStop =
      prevClose > longStopPrev ? Math.max(longStopRaw, longStopPrev) : longStopRaw;

    const shortStopPrev = nz(prevShortStop, shortStopRaw);
    const shortStop =
      prevClose < shortStopPrev ? Math.min(shortStopRaw, shortStopPrev) : shortStopRaw;

    const prevDir: 1 | -1 = dir;
    if (c > shortStopPrev) {
      dir = 1;
    } else if (c < longStopPrev) {
      dir = -1;
    } else {
      dir = prevDir;
    }

    const buySignal = dir === 1 && prevDir === -1;
    const sellSignal = dir === -1 && prevDir === 1;

    if (buySignal) {
      lastReversalEvent = 'BUY';
      lastReversalDate = barKey;
      lastReversalBarIndex = i;
    } else if (sellSignal) {
      lastReversalEvent = 'SELL';
      lastReversalDate = barKey;
      lastReversalBarIndex = i;
    }

    prevLongStop = longStop;
    prevShortStop = shortStop;

    series.push({
      sessionDate: barKey,
      candleStart: candles[i].candleStart,
      longStop,
      shortStop,
      activeStop: dir === 1 ? longStop : shortStop,
      direction: dir,
      buySignal,
      sellSignal,
    });
  }

  const latest = series[n - 1];
  const prevBar = series[n - 2];
  const latestClose = close[n - 1];

  if (latest.activeStop === null) {
    return {
      evaluation: {
        indicatorId: 'CHANDELIER_EXIT',
        sourceVersion: 'everget (GPL-3.0)',
        timeframe: expectedTf,
        dataDate: lastKey,
        candleStart: lastCandle?.candleStart,
        direction: 'UNAVAILABLE',
        event: null,
        eventDate: null,
        signalAge: null,
        strength: 0,
        values: {},
        passedConditions: [],
        failedConditions: ['Chandelier Exit ATR warm-up incomplete'],
        explanation: 'Unavailable: Chandelier Exit ATR warm-up incomplete.',
        isValid: false,
      },
      series,
    };
  }

  const signalAge = lastReversalBarIndex >= 0 ? n - 1 - lastReversalBarIndex : null;
  const distToStopPct =
    latestClose > 0 ? ((latestClose - latest.activeStop) / latestClose) * 100 : null;

  const bullStrength = computeChandelierDirectionalStrength(
    'BULLISH',
    latest.direction,
    latest.buySignal,
    signalAge
  );
  const bearStrength = computeChandelierDirectionalStrength(
    'BEARISH',
    latest.direction,
    latest.sellSignal,
    signalAge
  );

  const event = latest.buySignal ? 'BUY' : latest.sellSignal ? 'SELL' : null;
  const passed: string[] = [];
  const failed: string[] = [];

  if (latest.direction === 1) {
    passed.push(`Bullish state (Close ${latestClose.toFixed(2)} above Long Stop ${latest.longStop?.toFixed(2)})`);
  } else {
    failed.push(`Bearish state (Close ${latestClose.toFixed(2)} below Short Stop ${latest.shortStop?.toFixed(2)})`);
  }
  if (latest.buySignal) passed.push('Fresh Chandelier BUY reversal');
  if (latest.sellSignal) failed.push('Fresh Chandelier SELL reversal');

  const explanation = latest.buySignal
    ? `Fresh Chandelier Exit BUY reversal at ${lastKey}; trailing long stop ${latest.longStop?.toFixed(2)}.`
    : latest.sellSignal
      ? `Fresh Chandelier Exit SELL reversal at ${lastKey}; trailing short stop ${latest.shortStop?.toFixed(2)}.`
      : latest.direction === 1
        ? `Persistent bullish state (long stop ${latest.longStop?.toFixed(2)}${signalAge !== null ? `, reversal ${signalAge}c ago` : ''}).`
        : `Persistent bearish state (short stop ${latest.shortStop?.toFixed(2)}${signalAge !== null ? `, reversal ${signalAge}c ago` : ''}).`;

  return {
    evaluation: {
      indicatorId: 'CHANDELIER_EXIT',
      sourceVersion: 'everget (GPL-3.0)',
      timeframe: expectedTf,
      dataDate: lastKey,
      candleStart: lastCandle?.candleStart,
      direction: latest.direction === 1 ? 'BULLISH' : 'BEARISH',
      event,
      eventDate: event ? lastKey : lastReversalDate,
      signalAge,
      strength: Math.max(bullStrength, bearStrength),
      values: {
        direction: latest.direction,
        previousDirection: prevBar.direction,
        longStop: latest.longStop,
        shortStop: latest.shortStop,
        activeStop: latest.activeStop,
        distanceToStopPct: distToStopPct,
        lastReversalEvent,
        lastReversalDate,
        buySignal: latest.buySignal,
        sellSignal: latest.sellSignal,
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

export function computeChandelierDirectionalStrength(
  target: 'BULLISH' | 'BEARISH',
  direction: 1 | -1,
  freshSignal: boolean,
  signalAge: number | null
): number {
  const aligned = (target === 'BULLISH' && direction === 1) || (target === 'BEARISH' && direction === -1);
  if (!aligned) return 0;
  if (freshSignal) return 1.0;
  if (signalAge !== null && signalAge <= 3) return 0.85;
  return 0.6;
}
