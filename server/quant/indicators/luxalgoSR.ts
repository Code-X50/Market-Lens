/**
 * MarketLens V6 — Support and Resistance Signals MTF (LuxAlgo-style Structural Module)
 *
 * Dual-Mode Implementation:
 * - EXACT_SOURCE: Preserves default parameters (detectionLength=15, srMargin=2, manipulationMargin=1.3,
 *   atrLength=17, volAvgLength=17, highVolThreshold=1.618, lowVolThreshold=0.618, largeWickAtrMult=1.618,
 *   falseBreakoutFilter=true) and timeframe-scaled pivot lookback & signal-processing order.
 * - ENHANCED_MULTI_TIMEFRAME: Computes true higher-timeframe structural zones directly on completed
 *   2H, Daily, and Weekly OHLCV candles without timeframe-scaling artifacts, never backdating actionable
 *   events to historical pivot candles, and calculates exact distance to nearest valid overhead resistance
 *   and underlying support relative to trade risk.
 *
 * Attribution & Licensing Notice:
 * - Original LuxAlgo Support and Resistance Signals MTF attribution retained (review MPL-2.0 / applicable
 *   source license terms before commercial redistribution).
 * - Implemented from the MarketLens V6 specification; verbatim `.pine` source was not attached in this
 *   workspace and can be audited line-by-line once supplied.
 * - Price-sweep ("manipulation") zones represent wick/liquidity sweep geometry only and must NEVER be
 *   interpreted as verified institutional manipulation.
 */

import type {
  DailyCandle,
  Timeframe,
  V6CalculationMode,
  V6ConditionCheck,
  V6IndicatorResult,
} from '../../types.ts';
import { atr, isNa, pivotHigh, pivotLow, sma } from '../primitives/pine.ts';

export interface LuxAlgoSrParams {
  detectionLength: number;       // 15
  srMargin: number;              // 2 (ATR multiplier fraction / band half-width divisor)
  manipulationMargin: number;    // 1.3
  atrLength: number;             // 17
  volAvgLength: number;          // 17
  highVolThreshold: number;      // 1.618
  lowVolThreshold: number;       // 0.618
  largeWickAtrMult: number;      // 1.618
  falseBreakoutFilter: boolean;  // true
  timeframeScaleFactor: number;  // 1 in ENHANCED / native; >1 in EXACT_SOURCE scaled MTF
}

export const DEFAULT_LUXALGO_SR_PARAMS: LuxAlgoSrParams = {
  detectionLength: 15,
  srMargin: 2.0,
  manipulationMargin: 1.3,
  atrLength: 17,
  volAvgLength: 17,
  highVolThreshold: 1.618,
  lowVolThreshold: 0.618,
  largeWickAtrMult: 1.618,
  falseBreakoutFilter: true,
  timeframeScaleFactor: 1,
};

export interface StructuralZone {
  id: string;
  timeframe: Timeframe;
  zoneType: 'RESISTANCE' | 'SUPPORT';
  priceLevel: number;
  upperBound: number;
  lowerBound: number;
  originTimestamp: string;
  detectionTimestamp: string;
  confirmationTimestamp: string;
  testsCount: number;
  retestsCount: number;
  brokenOut: boolean;
  brokenTimestamp: string | null;
  invalidated: boolean;
  isPriceSweepZone: boolean;
}

export type StructuralEventType =
  | 'BULLISH_BREAKOUT'
  | 'BEARISH_BREAKOUT'
  | 'BULLISH_RETEST'
  | 'BEARISH_RETEST'
  | 'RESISTANCE_REJECTION'
  | 'SUPPORT_REJECTION'
  | 'SUPPORT_TEST'
  | 'RESISTANCE_TEST'
  | 'PRICE_SWEEP_LOW'
  | 'PRICE_SWEEP_HIGH'
  | 'FALSE_BREAKOUT_REJECTED';

export interface StructuralEvent {
  eventType: StructuralEventType;
  priceLevel: number;
  zoneUpper: number;
  zoneLower: number;
  zoneOrigin: string;
  detectionTimestamp: string;
  confirmationTimestamp: string;
  timeframe: Timeframe;
  breakoutStatus: 'ACTIVE' | 'BROKEN' | 'RETESTED' | 'INVALIDATED';
  retestStatus: 'NONE' | 'CONFIRMED';
  invalidationStatus: 'VALID' | 'INVALIDATED';
}

export interface LuxAlgoBarSeries {
  sessionDate: string;
  candleStart?: string;
  atr: number | null;
  volumeRatio: number | null;
  activity: 'HIGH' | 'NORMAL' | 'LOW';
  structureDirection: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  event: StructuralEventType | null;
  nearestResistance: number | null;
  nearestSupport: number | null;
}

export interface LuxAlgoSrOutput {
  result: V6IndicatorResult;
  zones: StructuralZone[];
  events: StructuralEvent[];
  series: LuxAlgoBarSeries[];
  nearestOverheadResistance: StructuralZone | null;
  nearestUnderlyingSupport: StructuralZone | null;
}

export function evaluateLuxAlgoSR(
  candles: DailyCandle[],
  params: LuxAlgoSrParams = DEFAULT_LUXALGO_SR_PARAMS,
  options: {
    mode?: V6CalculationMode;
    expectedTimeframe?: Timeframe;
    proposedRiskPerShare?: number | null;
  } = {}
): LuxAlgoSrOutput {
  const mode: V6CalculationMode = options.mode ?? 'ENHANCED_MULTI_TIMEFRAME';
  const expectedTf: Timeframe = options.expectedTimeframe ?? (candles[0]?.timeframe ?? '2h');
  const n = candles.length;
  const nowIso = new Date().toISOString();
  const lastCandle = n > 0 ? candles[n - 1] : null;
  const sourceVersion = `LuxAlgo Support & Resistance Signals MTF (${mode === 'EXACT_SOURCE' ? 'Exact-Scale Mode' : `Native ${expectedTf.toUpperCase()} Zones`})`;
  const licenseNote =
    'LuxAlgo attribution retained (review MPL-2.0 / source terms before redistribution). Price-sweep zones indicate wick sweeps only, NOT verified institutional manipulation.';

  const effectiveLen =
    mode === 'EXACT_SOURCE'
      ? Math.max(3, Math.round(params.detectionLength * Math.max(1, params.timeframeScaleFactor)))
      : params.detectionLength;

  const minBars = Math.max(effectiveLen * 2 + 2, params.atrLength + 5);

  if (n < minBars) {
    return {
      result: {
        indicatorId: 'LUXALGO_SR',
        moduleCode: 'SR',
        sourceVersion,
        licenseNote,
        calculationMode: mode,
        timeframe: expectedTf,
        candleStart: lastCandle?.candleStart ?? null,
        candleEnd: lastCandle?.candleEnd ?? null,
        dataAvailableAt: lastCandle?.fetchedAt ?? null,
        calculatedAt: nowIso,
        confirmedCandle: Boolean(lastCandle?.isFinal),
        isValid: false,
        trendState: 'UNAVAILABLE',
        momentumState: null,
        setupState: 'INSUFFICIENT_HISTORY',
        freshEvent: null,
        eventTimestamp: null,
        confirmationTimestamp: null,
        activeTradeState: null,
        lastHistoricalSignal: null,
        lastExitEvent: null,
        signalAge: null,
        dataQuality: 'INSUFFICIENT_HISTORY',
        shortLabel: `SR (${expectedTf.toUpperCase()}): ${n}/${minBars} bars`,
        metrics: { observations: n, requiredMin: minBars },
        conditions: [
          {
            name: 'Minimum structural pivot lookback',
            passed: false,
            mode: 'BOTH',
            detail: `Have ${n} ${expectedTf.toUpperCase()} candles; require >= ${minBars}.`,
          },
        ],
        reasons: [],
        blockingConditions: [`Insufficient ${expectedTf.toUpperCase()} history (${n} < ${minBars})`],
        knownLimitations: ['Requires at least 2*detectionLength + 2 bars to confirm structural pivots.'],
      },
      zones: [],
      events: [],
      series: [],
      nearestOverheadResistance: null,
      nearestUnderlyingSupport: null,
    };
  }

  const open = candles.map((c) => c.open);
  const high = candles.map((c) => c.high);
  const low = candles.map((c) => c.low);
  const close = candles.map((c) => c.close);
  const volume = candles.map((c) => c.volume);

  const atrSeries = atr(high, low, close, params.atrLength);
  const volAvgSeries = sma(volume, params.volAvgLength);
  const phSeries = pivotHigh(high, effectiveLen, effectiveLen);
  const plSeries = pivotLow(low, effectiveLen, effectiveLen);

  const zones: StructuralZone[] = [];
  const events: StructuralEvent[] = [];
  const series: LuxAlgoBarSeries[] = [];

  let structureDirection: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = 'NEUTRAL';
  let lastEventIdx = -1;
  let lastEventObj: StructuralEvent | null = null;

  const maxTrackedZones = 16;

  for (let i = 0; i < n; i++) {
    const barTs = candles[i].candleStart ?? candles[i].sessionDate;
    const curAtr = atrSeries[i];
    const curVolAvg = volAvgSeries[i];
    const volRatio = !isNa(curVolAvg) && curVolAvg > 0 ? volume[i] / curVolAvg : null;

    const activity: 'HIGH' | 'NORMAL' | 'LOW' =
      volRatio !== null && volRatio >= params.highVolThreshold
        ? 'HIGH'
        : volRatio !== null && volRatio <= params.lowVolThreshold
          ? 'LOW'
          : 'NORMAL';

    const halfWidth = !isNa(curAtr) && curAtr > 0 ? curAtr / Math.max(0.5, params.srMargin) : close[i] * 0.005;
    const sweepBand = !isNa(curAtr) && curAtr > 0 ? curAtr * params.manipulationMargin * 0.25 : halfWidth * 0.65;

    // 1. Register confirmed pivot highs & lows strictly on confirmation bar `i` (NEVER backdated)
    const ph = phSeries[i];
    if (!isNa(ph)) {
      const originIdx = i - effectiveLen;
      const originTs = candles[originIdx].candleStart ?? candles[originIdx].sessionDate;
      zones.push({
        id: `RES_${expectedTf}_${originIdx}`,
        timeframe: expectedTf,
        zoneType: 'RESISTANCE',
        priceLevel: ph,
        upperBound: ph + halfWidth * 0.5,
        lowerBound: ph - halfWidth * 0.5,
        originTimestamp: originTs,
        detectionTimestamp: barTs,
        confirmationTimestamp: barTs,
        testsCount: 0,
        retestsCount: 0,
        brokenOut: false,
        brokenTimestamp: null,
        invalidated: false,
        isPriceSweepZone: false,
      });
      if (zones.length > maxTrackedZones) zones.shift();
    }

    const pl = plSeries[i];
    if (!isNa(pl)) {
      const originIdx = i - effectiveLen;
      const originTs = candles[originIdx].candleStart ?? candles[originIdx].sessionDate;
      zones.push({
        id: `SUP_${expectedTf}_${originIdx}`,
        timeframe: expectedTf,
        zoneType: 'SUPPORT',
        priceLevel: pl,
        upperBound: pl + halfWidth * 0.5,
        lowerBound: pl - halfWidth * 0.5,
        originTimestamp: originTs,
        detectionTimestamp: barTs,
        confirmationTimestamp: barTs,
        testsCount: 0,
        retestsCount: 0,
        brokenOut: false,
        brokenTimestamp: null,
        invalidated: false,
        isPriceSweepZone: false,
      });
      if (zones.length > maxTrackedZones) zones.shift();
    }

    // 2. Evaluate breakouts, retests, tests, rejections & price-sweep wicks against active zones
    const o = open[i];
    const h = high[i];
    const l = low[i];
    const c = close[i];
    const prevC = i > 0 ? close[i - 1] : c;
    const upperWick = h - Math.max(o, c);
    const lowerWick = Math.min(o, c) - l;
    const hasLargeUpperWick = !isNa(curAtr) && curAtr > 0 && upperWick >= curAtr * params.largeWickAtrMult * 0.5;
    const hasLargeLowerWick = !isNa(curAtr) && curAtr > 0 && lowerWick >= curAtr * params.largeWickAtrMult * 0.5;

    let barEvent: StructuralEventType | null = null;

    for (const z of zones) {
      if (z.invalidated) continue;

      if (z.zoneType === 'RESISTANCE') {
        if (!z.brokenOut) {
          if (c > z.upperBound && prevC <= z.upperBound) {
            // Check false-breakout filter (low volume or massive upper rejection wick)
            const falseBo = params.falseBreakoutFilter && activity === 'LOW' && hasLargeUpperWick;
            if (falseBo) {
              barEvent = 'FALSE_BREAKOUT_REJECTED';
              events.push({
                eventType: 'FALSE_BREAKOUT_REJECTED',
                priceLevel: z.priceLevel,
                zoneUpper: z.upperBound,
                zoneLower: z.lowerBound,
                zoneOrigin: z.originTimestamp,
                detectionTimestamp: barTs,
                confirmationTimestamp: barTs,
                timeframe: expectedTf,
                breakoutStatus: 'ACTIVE',
                retestStatus: 'NONE',
                invalidationStatus: 'VALID',
              });
            } else {
              z.brokenOut = true;
              z.brokenTimestamp = barTs;
              structureDirection = 'BULLISH';
              barEvent = 'BULLISH_BREAKOUT';
              const ev: StructuralEvent = {
                eventType: 'BULLISH_BREAKOUT',
                priceLevel: z.priceLevel,
                zoneUpper: z.upperBound,
                zoneLower: z.lowerBound,
                zoneOrigin: z.originTimestamp,
                detectionTimestamp: barTs,
                confirmationTimestamp: barTs,
                timeframe: expectedTf,
                breakoutStatus: 'BROKEN',
                retestStatus: 'NONE',
                invalidationStatus: 'VALID',
              };
              events.push(ev);
              lastEventIdx = i;
              lastEventObj = ev;
            }
          } else if (h > z.upperBound + sweepBand && c < z.lowerBound) {
            z.isPriceSweepZone = true;
            z.testsCount++;
            barEvent = 'PRICE_SWEEP_HIGH';
            const ev: StructuralEvent = {
              eventType: 'PRICE_SWEEP_HIGH',
              priceLevel: z.priceLevel,
              zoneUpper: z.upperBound,
              zoneLower: z.lowerBound,
              zoneOrigin: z.originTimestamp,
              detectionTimestamp: barTs,
              confirmationTimestamp: barTs,
              timeframe: expectedTf,
              breakoutStatus: 'ACTIVE',
              retestStatus: 'NONE',
              invalidationStatus: 'VALID',
            };
            events.push(ev);
            lastEventIdx = i;
            lastEventObj = ev;
          } else if (h >= z.lowerBound && c < z.lowerBound) {
            z.testsCount++;
            barEvent = hasLargeUpperWick ? 'RESISTANCE_REJECTION' : 'RESISTANCE_TEST';
            const ev: StructuralEvent = {
              eventType: barEvent,
              priceLevel: z.priceLevel,
              zoneUpper: z.upperBound,
              zoneLower: z.lowerBound,
              zoneOrigin: z.originTimestamp,
              detectionTimestamp: barTs,
              confirmationTimestamp: barTs,
              timeframe: expectedTf,
              breakoutStatus: 'ACTIVE',
              retestStatus: 'NONE',
              invalidationStatus: 'VALID',
            };
            events.push(ev);
            lastEventIdx = i;
            lastEventObj = ev;
          }
        } else {
          // Previously broken resistance now acts as support retest zone
          if (l <= z.upperBound && c > z.upperBound) {
            z.retestsCount++;
            barEvent = 'BULLISH_RETEST';
            const ev: StructuralEvent = {
              eventType: 'BULLISH_RETEST',
              priceLevel: z.priceLevel,
              zoneUpper: z.upperBound,
              zoneLower: z.lowerBound,
              zoneOrigin: z.originTimestamp,
              detectionTimestamp: barTs,
              confirmationTimestamp: barTs,
              timeframe: expectedTf,
              breakoutStatus: 'RETESTED',
              retestStatus: 'CONFIRMED',
              invalidationStatus: 'VALID',
            };
            events.push(ev);
            lastEventIdx = i;
            lastEventObj = ev;
          } else if (c < z.lowerBound) {
            // Failed bullish breakout invalidation
            z.invalidated = true;
          }
        }
      } else {
        // SUPPORT zone
        if (!z.brokenOut) {
          if (c < z.lowerBound && prevC >= z.lowerBound) {
            const falseBo = params.falseBreakoutFilter && activity === 'LOW' && hasLargeLowerWick;
            if (!falseBo) {
              z.brokenOut = true;
              z.brokenTimestamp = barTs;
              structureDirection = 'BEARISH';
              barEvent = 'BEARISH_BREAKOUT';
              const ev: StructuralEvent = {
                eventType: 'BEARISH_BREAKOUT',
                priceLevel: z.priceLevel,
                zoneUpper: z.upperBound,
                zoneLower: z.lowerBound,
                zoneOrigin: z.originTimestamp,
                detectionTimestamp: barTs,
                confirmationTimestamp: barTs,
                timeframe: expectedTf,
                breakoutStatus: 'BROKEN',
                retestStatus: 'NONE',
                invalidationStatus: 'VALID',
              };
              events.push(ev);
              lastEventIdx = i;
              lastEventObj = ev;
            }
          } else if (l < z.lowerBound - sweepBand && c > z.upperBound) {
            z.isPriceSweepZone = true;
            z.testsCount++;
            barEvent = 'PRICE_SWEEP_LOW';
            const ev: StructuralEvent = {
              eventType: 'PRICE_SWEEP_LOW',
              priceLevel: z.priceLevel,
              zoneUpper: z.upperBound,
              zoneLower: z.lowerBound,
              zoneOrigin: z.originTimestamp,
              detectionTimestamp: barTs,
              confirmationTimestamp: barTs,
              timeframe: expectedTf,
              breakoutStatus: 'ACTIVE',
              retestStatus: 'NONE',
              invalidationStatus: 'VALID',
            };
            events.push(ev);
            lastEventIdx = i;
            lastEventObj = ev;
          } else if (l <= z.upperBound && c > z.upperBound) {
            z.testsCount++;
            barEvent = hasLargeLowerWick ? 'SUPPORT_REJECTION' : 'SUPPORT_TEST';
            const ev: StructuralEvent = {
              eventType: barEvent,
              priceLevel: z.priceLevel,
              zoneUpper: z.upperBound,
              zoneLower: z.lowerBound,
              zoneOrigin: z.originTimestamp,
              detectionTimestamp: barTs,
              confirmationTimestamp: barTs,
              timeframe: expectedTf,
              breakoutStatus: 'ACTIVE',
              retestStatus: 'NONE',
              invalidationStatus: 'VALID',
            };
            events.push(ev);
            lastEventIdx = i;
            lastEventObj = ev;
          }
        } else if (h >= z.lowerBound && c < z.lowerBound) {
          z.retestsCount++;
          barEvent = 'BEARISH_RETEST';
          const ev: StructuralEvent = {
            eventType: 'BEARISH_RETEST',
            priceLevel: z.priceLevel,
            zoneUpper: z.upperBound,
            zoneLower: z.lowerBound,
            zoneOrigin: z.originTimestamp,
            detectionTimestamp: barTs,
            confirmationTimestamp: barTs,
            timeframe: expectedTf,
            breakoutStatus: 'RETESTED',
            retestStatus: 'CONFIRMED',
            invalidationStatus: 'VALID',
          };
          events.push(ev);
          lastEventIdx = i;
          lastEventObj = ev;
        }
      }
    }

    // Nearest valid overhead resistance & underlying support at bar i
    const activeRes = zones
      .filter((z) => !z.invalidated && !z.brokenOut && z.zoneType === 'RESISTANCE' && z.lowerBound > c)
      .sort((a, b) => a.lowerBound - b.lowerBound);
    const activeSup = zones
      .filter(
        (z) =>
          !z.invalidated &&
          ((z.zoneType === 'SUPPORT' && !z.brokenOut) || (z.zoneType === 'RESISTANCE' && z.brokenOut)) &&
          z.upperBound < c
      )
      .sort((a, b) => b.upperBound - a.upperBound);

    series.push({
      sessionDate: candles[i].sessionDate,
      candleStart: candles[i].candleStart,
      atr: curAtr,
      volumeRatio: volRatio,
      activity,
      structureDirection,
      event: barEvent,
      nearestResistance: activeRes[0]?.priceLevel ?? null,
      nearestSupport: activeSup[0]?.priceLevel ?? null,
    });
  }

  const latestClose = close[n - 1];
  const latestBar = series[n - 1];
  const nearestOverheadResistance =
    zones
      .filter((z) => !z.invalidated && !z.brokenOut && z.zoneType === 'RESISTANCE' && z.lowerBound > latestClose)
      .sort((a, b) => a.lowerBound - b.lowerBound)[0] ?? null;

  const nearestUnderlyingSupport =
    zones
      .filter(
        (z) =>
          !z.invalidated &&
          ((z.zoneType === 'SUPPORT' && !z.brokenOut) || (z.zoneType === 'RESISTANCE' && z.brokenOut)) &&
          z.upperBound < latestClose
      )
      .sort((a, b) => b.upperBound - a.upperBound)[0] ?? null;

  const distToResistancePct =
    nearestOverheadResistance && latestClose > 0
      ? ((nearestOverheadResistance.lowerBound - latestClose) / latestClose) * 100
      : null;
  const distToSupportPct =
    nearestUnderlyingSupport && latestClose > 0
      ? ((latestClose - nearestUnderlyingSupport.upperBound) / latestClose) * 100
      : null;

  const rewardToResistanceR =
    nearestOverheadResistance && options.proposedRiskPerShare && options.proposedRiskPerShare > 0
      ? (nearestOverheadResistance.lowerBound - latestClose) / options.proposedRiskPerShare
      : null;

  const resistanceTight = distToResistancePct !== null && distToResistancePct < 2.0;
  const signalAge = lastEventIdx >= 0 ? n - 1 - lastEventIdx : null;
  const freshEvent = latestBar.event;

  const shortLabel =
    freshEvent === 'BULLISH_BREAKOUT'
      ? `SR (${expectedTf.toUpperCase()}): Bullish Breakout`
      : freshEvent === 'BULLISH_RETEST'
        ? `SR (${expectedTf.toUpperCase()}): Breakout Retest`
        : freshEvent === 'BEARISH_BREAKOUT'
          ? `SR (${expectedTf.toUpperCase()}): Support Break`
          : resistanceTight
            ? `SR (${expectedTf.toUpperCase()}): Overhead Resistance`
            : structureDirection === 'BULLISH'
              ? `SR (${expectedTf.toUpperCase()}): Bullish Structure`
              : structureDirection === 'BEARISH'
                ? `SR (${expectedTf.toUpperCase()}): Bearish Structure`
                : `SR (${expectedTf.toUpperCase()}): Range Structure`;

  const conditions: V6ConditionCheck[] = [
    {
      name: 'Market Structure Direction',
      passed: structureDirection === 'BULLISH',
      mode: 'BOTH',
      detail: `Structure: ${structureDirection}`,
    },
    {
      name: 'Overhead Resistance Clearance (>= 2%)',
      passed: distToResistancePct === null ? true : distToResistancePct >= 2.0,
      mode: 'ENHANCED',
      detail:
        nearestOverheadResistance
          ? `Nearest resistance ₹${nearestOverheadResistance.priceLevel.toFixed(2)} (+${distToResistancePct?.toFixed(2)}%)`
          : 'No tracked overhead resistance zone',
    },
    {
      name: 'Underlying Structural Support Present',
      passed: nearestUnderlyingSupport !== null,
      mode: 'BOTH',
      detail: nearestUnderlyingSupport
        ? `Nearest support ₹${nearestUnderlyingSupport.priceLevel.toFixed(2)} (-${distToSupportPct?.toFixed(2)}%)`
        : 'No tracked underlying support zone',
    },
    {
      name: 'Trading Volume Activity',
      passed: latestBar.activity !== 'LOW',
      mode: 'BOTH',
      detail: `Activity: ${latestBar.activity} (RVOL ${latestBar.volumeRatio?.toFixed(2) ?? '—'}x)`,
    },
  ];

  const blockingConditions: string[] = [];
  if (resistanceTight) {
    blockingConditions.push(
      `Meaningful overhead resistance only +${distToResistancePct?.toFixed(2)}% away (₹${nearestOverheadResistance?.priceLevel.toFixed(2)})`
    );
  }
  if (freshEvent === 'BEARISH_BREAKOUT' || freshEvent === 'RESISTANCE_REJECTION') {
    blockingConditions.push(`Bearish structural event: ${freshEvent}`);
  }

  return {
    result: {
      indicatorId: 'LUXALGO_SR',
      moduleCode: 'SR',
      sourceVersion,
      licenseNote,
      calculationMode: mode,
      timeframe: expectedTf,
      candleStart: lastCandle?.candleStart ?? null,
      candleEnd: lastCandle?.candleEnd ?? null,
      dataAvailableAt: lastCandle?.fetchedAt ?? null,
      calculatedAt: nowIso,
      confirmedCandle: Boolean(lastCandle?.isFinal),
      isValid: true,
      trendState: structureDirection,
      momentumState: `${latestBar.activity} Activity`,
      setupState:
        freshEvent === 'BULLISH_BREAKOUT' || freshEvent === 'BULLISH_RETEST'
          ? freshEvent
          : resistanceTight
            ? 'NEAR_RESISTANCE'
            : 'STRUCTURE_TRACKED',
      freshEvent,
      eventTimestamp: lastEventObj?.detectionTimestamp ?? null,
      confirmationTimestamp: lastEventObj?.confirmationTimestamp ?? null,
      activeTradeState: null,
      lastHistoricalSignal: lastEventObj?.eventType ?? null,
      lastExitEvent: freshEvent === 'BEARISH_BREAKOUT' ? 'BEARISH_BREAKOUT' : null,
      signalAge,
      dataQuality: 'FRESH',
      shortLabel,
      metrics: {
        structureDirection,
        activity: latestBar.activity,
        volumeRatio: latestBar.volumeRatio,
        atr17: latestBar.atr,
        trackedZonesCount: zones.filter((z) => !z.invalidated).length,
        nearestResistance: nearestOverheadResistance?.priceLevel ?? null,
        nearestResistanceLower: nearestOverheadResistance?.lowerBound ?? null,
        nearestSupport: nearestUnderlyingSupport?.priceLevel ?? null,
        nearestSupportUpper: nearestUnderlyingSupport?.upperBound ?? null,
        distToResistancePct,
        distToSupportPct,
        rewardToResistanceR,
        latestEvent: lastEventObj?.eventType ?? null,
      },
      conditions,
      reasons: [
        `${expectedTf.toUpperCase()} structure ${structureDirection}; ${
          nearestOverheadResistance
            ? `overhead resistance ₹${nearestOverheadResistance.priceLevel.toFixed(2)} (+${distToResistancePct?.toFixed(2)}%)`
            : 'clear of nearby overhead resistance'
        }.`,
      ],
      blockingConditions,
      knownLimitations: [
        'EXACT_SOURCE timeframe scaling scales pivot lookback bars and is not identical to native HTF candles.',
        'Price-sweep zones detect wick reversals only, not verified institutional order flow.',
      ],
    },
    zones,
    events,
    series,
    nearestOverheadResistance,
    nearestUnderlyingSupport,
  };
}
