/**
 * VCP-Minervini v2
 * Bullish-only Volatility Contraction Pattern & pivot breakout module.
 * Preserves exact Pine Script execution order (including current bar in pivotHigh).
 */

import type { DailyCandle, IndicatorEvaluation, Timeframe, VcpParams } from '../../types.ts';
import { atr, ema, highest, isNa, lowest, sma } from '../primitives/pine.ts';
import { getSharedAtr, getSharedEma, getSharedVolAvg, type SharedIndicatorSeries } from '../primitives/sharedCache.ts';

export interface VcpBarSeries {
  sessionDate: string;
  candleStart?: string;
  atr: number | null;
  lowVol: number | null;
  ema50: number | null;
  volContraction: boolean;
  priceAboveEma: boolean;
  vcpCriterion: boolean;
  countdown: number;
  vcpActive: boolean;
  pivotHigh: number | null;
  breakoutNow: boolean;
  inBreakout: boolean;
  exitCondition: boolean;
}

export interface VcpOutput {
  evaluation: IndicatorEvaluation;
  series: VcpBarSeries[];
}

export function evaluateVcpMinervini(
  candles: DailyCandle[],
  params: VcpParams,
  options?: { shared?: SharedIndicatorSeries; expectedTimeframe?: Timeframe }
): VcpOutput {
  const n = candles.length;
  const expectedTf: Timeframe = options?.expectedTimeframe ?? (candles[0]?.timeframe ?? '30m');
  const tfLabel = expectedTf.toUpperCase();
  const sourceVersion = `VCP-Minervini v2 (Bullish-only, ${tfLabel})`;
  const lastCandle = n > 0 ? candles[n - 1] : null;
  const lastKey = lastCandle ? (lastCandle.candleStart ?? lastCandle.sessionDate) : '';
  const minBars = params.atrPeriod + params.vcpPeriod + 2;

  if (n < minBars) {
    return {
      evaluation: {
        indicatorId: 'VCP_MINERVINI',
        sourceVersion,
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
        explanation: `Unavailable: need at least ${minBars} completed ${tfLabel} candles (have ${n}).`,
        isValid: false,
      },
      series: [],
    };
  }

  const shared = options?.shared;
  const high = shared ? shared.high : candles.map((c) => c.high);
  const low = shared ? shared.low : candles.map((c) => c.low);
  const close = shared ? shared.close : candles.map((c) => c.close);
  const volume = shared ? shared.volume : candles.map((c) => c.volume);
  const trRaw = shared ? shared.trRaw : high.map((h, i) => h - low[i]);

  const atrSeries = shared ? getSharedAtr(shared, params.atrPeriod) : atr(high, low, close, params.atrPeriod);
  const avgTrSeries = sma(trRaw, params.rangeExitPeriod);
  const avgVolSeries = shared ? getSharedVolAvg(shared, params.volumeExitPeriod) : sma(volume, params.volumeExitPeriod);
  const emaSeries = shared ? getSharedEma(shared, params.emaPeriod) : ema(close, params.emaPeriod);
  const lowVolSeries = lowest(atrSeries, params.vcpPeriod);
  const rollingPivotHigh = highest(high, params.pivotLookback);

  // Persistent `var` state
  let countdown = 0;
  let pivotHigh: number | null = null;
  let inBreakout = false;
  let lastBreakoutDate: string | null = null;
  let lastBreakoutBarIndex = -1;

  const series: VcpBarSeries[] = [];

  for (let i = 0; i < n; i++) {
    const barKey = candles[i].candleStart ?? candles[i].sessionDate;
    const c = close[i];
    const v = volume[i];
    const tr = trRaw[i];

    const curAtr = atrSeries[i];
    const curLowVol = lowVolSeries[i];
    const curEma = emaSeries[i];
    const curAvgVol = avgVolSeries[i];
    const curAvgTr = avgTrSeries[i];
    const curPivotCand = rollingPivotHigh[i];

    const priceAboveEma = !isNa(curEma) && c > curEma;
    const volContraction =
      !isNa(curAtr) && !isNa(curLowVol) && curAtr <= curLowVol * params.volatilityTolerance;
    const vcpCriterion = volContraction && priceAboveEma;

    if (vcpCriterion) {
      countdown = params.vcpCountdown;
    } else {
      countdown = Math.max(countdown - 1, 0);
    }
    const vcpActive = countdown > 0;

    if (vcpCriterion || (pivotHigh === null && vcpActive)) {
      if (!isNa(curPivotCand)) {
        pivotHigh = curPivotCand;
      }
    }

    const breakoutNow =
      vcpActive &&
      !inBreakout &&
      pivotHigh !== null &&
      c > pivotHigh &&
      priceAboveEma;

    const exitCondition =
      inBreakout &&
      !isNa(curAvgVol) &&
      !isNa(curAvgTr) &&
      v < curAvgVol &&
      tr < curAvgTr;

    if (breakoutNow) {
      inBreakout = true;
      lastBreakoutDate = barKey;
      lastBreakoutBarIndex = i;
    } else if (exitCondition) {
      inBreakout = false;
    }

    series.push({
      sessionDate: barKey,
      candleStart: candles[i].candleStart,
      atr: curAtr,
      lowVol: curLowVol,
      ema50: curEma,
      volContraction,
      priceAboveEma,
      vcpCriterion,
      countdown,
      vcpActive,
      pivotHigh,
      breakoutNow,
      inBreakout,
      exitCondition,
    });
  }

  const latest = series[n - 1];
  const latestClose = close[n - 1];
  const signalAge = lastBreakoutBarIndex >= 0 ? n - 1 - lastBreakoutBarIndex : null;

  const distFromResistancePct =
    latest.pivotHigh !== null && latest.pivotHigh > 0
      ? ((latestClose - latest.pivotHigh) / latest.pivotHigh) * 100
      : null;

  const bullStrength = computeVcpDirectionalStrength(
    latest.breakoutNow,
    latest.inBreakout,
    latest.vcpCriterion,
    latest.vcpActive
  );

  // VCP-Minervini has NO native bearish entry signal.
  const direction: IndicatorEvaluation['direction'] =
    latest.breakoutNow || latest.inBreakout || latest.vcpActive ? 'BULLISH' : 'NEUTRAL';

  const event = latest.breakoutNow
    ? 'VCP_BREAKOUT'
    : latest.exitCondition
      ? 'VCP_BREAKOUT_EXIT'
      : null;

  const passed: string[] = [];
  const failed: string[] = [];
  if (latest.priceAboveEma) passed.push(`Close > EMA${params.emaPeriod}`);
  else failed.push(`Close <= EMA${params.emaPeriod}`);

  if (latest.volContraction) passed.push(`Volatility contraction (ATR <= ${params.volatilityTolerance}x LowVol)`);
  else failed.push(`No volatility contraction (ATR > ${params.volatilityTolerance}x LowVol)`);

  if (latest.vcpActive) passed.push(`VCP countdown active (${latest.countdown}/${params.vcpCountdown} candles)`);
  else failed.push('VCP countdown expired (0 candles)');

  if (latest.breakoutNow) passed.push(`Fresh pivot breakout above ${latest.pivotHigh?.toFixed(2)}`);
  else if (latest.inBreakout) passed.push(`Active breakout above pivot ${latest.pivotHigh?.toFixed(2)}`);

  const explanation = latest.breakoutNow
    ? `Fresh VCP breakout above pivot resistance ${latest.pivotHigh?.toFixed(2)}.`
    : latest.inBreakout
      ? `Active VCP breakout state (pivot ${latest.pivotHigh?.toFixed(2)}, entered ${lastBreakoutDate}).`
      : latest.vcpCriterion
        ? `Valid VCP contraction potential near pivot ${latest.pivotHigh?.toFixed(2)}.`
        : latest.vcpActive
          ? `Active VCP countdown (${latest.countdown} candles remaining; pivot ${latest.pivotHigh?.toFixed(2)}).`
          : 'No active VCP setup (bullish-only indicator; not bearish evidence).';

  return {
    evaluation: {
      indicatorId: 'VCP_MINERVINI',
      sourceVersion,
      timeframe: expectedTf,
      dataDate: lastKey,
      candleStart: lastCandle?.candleStart,
      direction,
      event,
      eventDate: latest.breakoutNow ? lastKey : latest.exitCondition ? lastKey : lastBreakoutDate,
      signalAge,
      strength: bullStrength,
      values: {
        vcpPotential: latest.vcpCriterion,
        volContraction: latest.volContraction,
        priceAboveEma: latest.priceAboveEma,
        ema50: latest.ema50,
        atr14: latest.atr,
        lowVol50: latest.lowVol,
        countdown: latest.countdown,
        vcpActive: latest.vcpActive,
        pivotResistance: latest.pivotHigh,
        distanceFromResistancePct: distFromResistancePct,
        breakoutNow: latest.breakoutNow,
        inBreakout: latest.inBreakout,
        exitEvent: latest.exitCondition,
        bullDirectionalStrength: bullStrength,
        bearDirectionalStrength: 0,
      },
      passedConditions: passed,
      failedConditions: failed,
      explanation,
      isValid: true,
    },
    series,
  };
}

export function computeVcpDirectionalStrength(
  breakoutNow: boolean,
  inBreakout: boolean,
  vcpPotential: boolean,
  vcpActive: boolean
): number {
  if (breakoutNow) return 1.0;
  if (inBreakout) return 0.8;
  if (vcpPotential) return 0.45;
  if (vcpActive) return 0.3;
  return 0.0;
}
