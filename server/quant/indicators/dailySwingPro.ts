/**
 * Swing Trader PRO — 30M Adaptation (adapted from Daily Swing Trader PRO v3.2)
 * Original Author: jcking48
 * License: Mozilla Public License 2.0 (MPL-2.0)
 * Note: This is a 30-minute adaptation of the original indicator setup for 1-3 trading-day
 * swing analysis; the original author designed it for daily charts and did not design or
 * validate it for 30-minute trading.
 * Canonical TypeScript port preserving exact trend, filter, setup, edge-detection,
 * and persistent simulated trade-state rules on completed 30M candles.
 */

import type { DailyCandle, DailySwingParams, IndicatorEvaluation, Timeframe } from '../../types.ts';
import { atr, ema, highest, isNa, lowest, rsi, sma, supertrend } from '../primitives/pine.ts';
import {
  getSharedAtr,
  getSharedEma,
  getSharedRsi,
  getSharedSma,
  getSharedSuperTrend,
  getSharedVolAvg,
  type SharedIndicatorSeries,
} from '../primitives/sharedCache.ts';

export const SWING_PRO_30M_ATTRIBUTION =
  'v3.2 30M Adaptation (jcking48, MPL-2.0; unvalidated for 30m by original author)';

export const SWING_PRO_1H_ATTRIBUTION =
  'v3.2 1H Adaptation (jcking48, MPL-2.0; unvalidated for 1h by original author)';

export interface DailySwingBarSeries {
  sessionDate: string;
  candleStart?: string;
  ema10: number | null;
  ema21: number | null;
  sma50: number | null;
  sma200: number | null;
  supertrend: number | null;
  supertrendDir: -1 | 1 | null;
  rsi: number | null;
  atr: number | null;
  atrPct: number | null;
  rvol: number | null;
  bullTrend: boolean;
  bearTrend: boolean;
  newStrongBuy: boolean;
  newBuy: boolean;
  newStrongSell: boolean;
  newSell: boolean;
  entryEvent: 'STRONG_BUY' | 'BUY' | 'STRONG_SELL' | 'SELL' | null;
  exitEvent: 'LONG_STOP' | 'LONG_TARGET' | 'SHORT_STOP' | 'SHORT_TARGET' | null;
  activeDirection: 1 | -1 | 0;
  entryPrice: number | null;
  stopLoss: number | null;
  targetPrice: number | null;
  setupType: string | null;
}

export interface DailySwingOutput {
  evaluation: IndicatorEvaluation;
  series: DailySwingBarSeries[];
  historicalMarkers: Array<{
    date: string;
    candleStart?: string;
    type: 'STRONG_BUY' | 'BUY' | 'STRONG_SELL' | 'SELL' | 'EXIT';
    price: number;
    label: string;
  }>;
}

function getAttributionForTimeframe(tf: Timeframe): string {
  if (tf === '30m') return SWING_PRO_30M_ATTRIBUTION;
  if (tf === '1h') return SWING_PRO_1H_ATTRIBUTION;
  return 'v3.2 Daily (jcking48, MPL-2.0)';
}

export function evaluateDailySwingPro(
  candles: DailyCandle[],
  params: DailySwingParams,
  options?: { shared?: SharedIndicatorSeries; expectedTimeframe?: Timeframe }
): DailySwingOutput {
  const n = candles.length;
  const expectedTf: Timeframe = options?.expectedTimeframe ?? (candles[0]?.timeframe ?? '30m');
  const sourceVersion = getAttributionForTimeframe(expectedTf);
  const tfLabel = expectedTf.toUpperCase();
  const lastCandle = n > 0 ? candles[n - 1] : null;
  const lastKey = lastCandle ? (lastCandle.candleStart ?? lastCandle.sessionDate) : '';

  // Equivalent to Pine Script: validTimeframe = timeframe.isminutes and timeframe.multiplier == 30 (for 30m mode)
  const hasIncompatibleTf =
    n > 0 &&
    candles.some((c) => Boolean(c.timeframe && c.timeframe !== expectedTf));

  if (hasIncompatibleTf) {
    return {
      evaluation: {
        indicatorId: 'DAILY_SWING_PRO',
        sourceVersion,
        timeframe: expectedTf,
        dataDate: lastKey,
        candleStart: lastCandle?.candleStart,
        direction: 'UNAVAILABLE',
        event: null,
        eventDate: null,
        signalAge: null,
        strength: 0,
        values: { observations: n, expectedTimeframe: expectedTf },
        passedConditions: [],
        failedConditions: [`Invalid dataset timeframe: Swing Trader PRO requires consistent ${tfLabel} candles.`],
        explanation: `Unavailable: dataset timeframe mismatch (expected ${tfLabel} candles only).`,
        isValid: false,
      },
      series: [],
      historicalMarkers: [],
    };
  }

  if (n < Math.max(params.majorTrendSmaLength + 2, 205)) {
    return {
      evaluation: {
        indicatorId: 'DAILY_SWING_PRO',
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
          observations: n,
          requiredMin: params.majorTrendSmaLength + 2,
        },
        passedConditions: [],
        failedConditions: [`Insufficient history (${n} < ${params.majorTrendSmaLength + 2} ${tfLabel} candles for SMA200)`],
        explanation: `Unavailable: requires at least ${params.majorTrendSmaLength + 2} completed ${tfLabel} candles (have ${n}).`,
        isValid: false,
      },
      series: [],
      historicalMarkers: [],
    };
  }

  const shared = options?.shared;
  const open = shared ? shared.open : candles.map((c) => c.open);
  const high = shared ? shared.high : candles.map((c) => c.high);
  const low = shared ? shared.low : candles.map((c) => c.low);
  const close = shared ? shared.close : candles.map((c) => c.close);
  const volume = shared ? shared.volume : candles.map((c) => c.volume);

  const ema10 = shared ? getSharedEma(shared, params.fastEmaLength) : ema(close, params.fastEmaLength);
  const ema21 = shared ? getSharedEma(shared, params.pullbackEmaLength) : ema(close, params.pullbackEmaLength);
  const sma50 = shared ? getSharedSma(shared, params.trendSmaLength) : sma(close, params.trendSmaLength);
  const sma200 = shared ? getSharedSma(shared, params.majorTrendSmaLength) : sma(close, params.majorTrendSmaLength);
  const st = shared
    ? getSharedSuperTrend(shared, params.supertrendFactor, params.supertrendAtrPeriod)
    : supertrend(high, low, close, params.supertrendFactor, params.supertrendAtrPeriod);
  const rsiSeries = shared ? getSharedRsi(shared, params.rsiLength) : rsi(close, params.rsiLength);
  const atrSeries = shared ? getSharedAtr(shared, params.atrLength) : atr(high, low, close, params.atrLength);
  const volAvg = shared ? getSharedVolAvg(shared, params.rvolLookback) : sma(volume, params.rvolLookback);
  const hhBreakout = highest(high, params.breakoutLookback);
  const llBreakdown = lowest(low, params.breakoutLookback);
  const swingLowStop = lowest(low, params.swingStopLookback);
  const swingHighStop = highest(high, params.swingStopLookback);

  let prevStrongBuyRaw = false;
  let prevBuyRaw = false;
  let prevStrongSellRaw = false;
  let prevSellRaw = false;

  // Persistent simulated trade state (`var` in Pine Script)
  let tradeDir: 1 | -1 | 0 = 0;
  let entryPrice: number | null = null;
  let stopLoss: number | null = null;
  let targetPrice: number | null = null;
  let entryBarIndex = -1;
  let lastSignal: string | null = null;
  let lastSignalDate: string | null = null;
  let lastSignalBarIndex = -1;
  let lastSetup: string | null = null;
  let lastExit: string | null = null;
  let lastExitDate: string | null = null;

  const series: DailySwingBarSeries[] = [];
  const historicalMarkers: DailySwingOutput['historicalMarkers'] = [];

  // Track latest bar detailed diagnostics
  let latestPassed: string[] = [];
  let latestFailed: string[] = [];
  let latestBullTrend = false;
  let latestBearTrend = false;
  let latestBullBase = false;
  let latestBearBase = false;
  let latestBullSetupRaw = false;
  let latestBearSetupRaw = false;
  let latestEntryEvent: DailySwingBarSeries['entryEvent'] = null;
  let latestExitEvent: DailySwingBarSeries['exitEvent'] = null;
  let latestSetupType: string | null = null;
  let latestBullExt: number | null = null;
  let latestBearExt: number | null = null;

  for (let i = 0; i < n; i++) {
    const c = close[i];
    const o = open[i];
    const h = high[i];
    const l = low[i];
    const v = volume[i];

    const e10 = ema10[i];
    const e21 = ema21[i];
    const prevE21 = i > 0 ? ema21[i - 1] : null;
    const s50 = sma50[i];
    const s200 = sma200[i];
    const stDir = st.direction[i];
    const curRsi = rsiSeries[i];
    const curAtr = atrSeries[i];
    const curVolAvg = volAvg[i];
    const prev10High = i > 0 ? hhBreakout[i - 1] : null;
    const prev10Low = i > 0 ? llBreakdown[i - 1] : null;
    const prevHigh = i > 0 ? high[i - 1] : null;
    const prevLow = i > 0 ? low[i - 1] : null;

    const rvol = !isNa(curVolAvg) && curVolAvg > 0 ? v / curVolAvg : null;
    const atrPct = !isNa(curAtr) && c > 0 ? (curAtr / c) * 100 : null;
    const bullExt = !isNa(curAtr) && !isNa(e21) && curAtr > 0 ? (c - e21) / curAtr : null;
    const bearExt = !isNa(curAtr) && !isNa(e21) && curAtr > 0 ? (e21 - c) / curAtr : null;

    const bullTrend =
      !isNa(s50) &&
      !isNa(s200) &&
      !isNa(e21) &&
      !isNa(e10) &&
      !isNa(prevE21) &&
      c > s50 &&
      c > s200 &&
      c > e21 &&
      e10 > e21 &&
      e21 > prevE21;

    const bearTrend =
      !isNa(s50) &&
      !isNa(s200) &&
      !isNa(e21) &&
      !isNa(e10) &&
      !isNa(prevE21) &&
      c < s50 &&
      c < s200 &&
      c < e21 &&
      e10 < e21 &&
      e21 < prevE21;

    const stBullish = stDir === -1;
    const stBearish = stDir === 1;

    const bullBase =
      bullTrend &&
      stBullish &&
      !isNa(curRsi) &&
      curRsi > 50 &&
      curRsi < 75 &&
      rvol !== null &&
      rvol >= params.minNormalRvol &&
      atrPct !== null &&
      atrPct >= params.minAtrPct &&
      bullExt !== null &&
      bullExt <= params.maxExtensionAtr;

    const bearBase =
      bearTrend &&
      stBearish &&
      !isNa(curRsi) &&
      curRsi < 50 &&
      curRsi > 25 &&
      rvol !== null &&
      rvol >= params.minNormalRvol &&
      atrPct !== null &&
      atrPct >= params.minAtrPct &&
      bearExt !== null &&
      bearExt <= params.maxExtensionAtr;

    const bullBreakout =
      !isNa(prev10High) && c > prev10High && c > o;

    const bullPullback =
      !isNa(e10) &&
      !isNa(e21) &&
      !isNa(curAtr) &&
      !isNa(prevHigh) &&
      l <= e10 &&
      l >= e21 - curAtr * params.pullbackAtrAllowance &&
      c > e10 &&
      c > e21 &&
      c > prevHigh &&
      c > o;

    const bearBreakdown =
      !isNa(prev10Low) && c < prev10Low && c < o;

    const bearFailedRally =
      !isNa(e10) &&
      !isNa(e21) &&
      !isNa(curAtr) &&
      !isNa(prevLow) &&
      h >= e10 &&
      h <= e21 + curAtr * params.pullbackAtrAllowance &&
      c < e10 &&
      c < e21 &&
      c < prevLow &&
      c < o;

    const candleRange = h - l;
    const closeInUpper25 = candleRange > 0 ? (c - l) / candleRange >= 0.75 : false;
    const closeInLower25 = candleRange > 0 ? (c - l) / candleRange <= 0.25 : false;

    const buyRaw = bullBase && (bullBreakout || bullPullback);
    const strongBuyRaw =
      buyRaw &&
      !isNa(curRsi) &&
      curRsi >= 55 &&
      curRsi <= 70 &&
      rvol !== null &&
      rvol >= params.minStrongRvol &&
      closeInUpper25;

    const sellRaw = bearBase && (bearBreakdown || bearFailedRally);
    const strongSellRaw =
      sellRaw &&
      !isNa(curRsi) &&
      curRsi >= 30 &&
      curRsi <= 45 &&
      rvol !== null &&
      rvol >= params.minStrongRvol &&
      closeInLower25;

    const newStrongBuy = strongBuyRaw && !prevStrongBuyRaw;
    const newBuy = buyRaw && !strongBuyRaw && !prevBuyRaw;
    const newStrongSell = strongSellRaw && !prevStrongSellRaw;
    const newSell = sellRaw && !strongSellRaw && !prevSellRaw;

    prevStrongBuyRaw = strongBuyRaw;
    prevBuyRaw = buyRaw;
    prevStrongSellRaw = strongSellRaw;
    prevSellRaw = sellRaw;

    // 1. Check exits on existing active simulated trade (never on entry bar; stop-loss priority)
    let exitEvent: DailySwingBarSeries['exitEvent'] = null;
    let exitedThisBar = false;

    const barKey = candles[i].candleStart ?? candles[i].sessionDate;

    if (tradeDir === 1 && i > entryBarIndex && stopLoss !== null && targetPrice !== null) {
      if (l <= stopLoss) {
        exitEvent = 'LONG_STOP';
        lastExit = 'LONG_STOP';
        lastExitDate = barKey;
        tradeDir = 0;
        exitedThisBar = true;
      } else if (h >= targetPrice) {
        exitEvent = 'LONG_TARGET';
        lastExit = 'LONG_TARGET';
        lastExitDate = barKey;
        tradeDir = 0;
        exitedThisBar = true;
      }
    } else if (tradeDir === -1 && i > entryBarIndex && stopLoss !== null && targetPrice !== null) {
      if (h >= stopLoss) {
        exitEvent = 'SHORT_STOP';
        lastExit = 'SHORT_STOP';
        lastExitDate = barKey;
        tradeDir = 0;
        exitedThisBar = true;
      } else if (l <= targetPrice) {
        exitEvent = 'SHORT_TARGET';
        lastExit = 'SHORT_TARGET';
        lastExitDate = barKey;
        tradeDir = 0;
        exitedThisBar = true;
      }
    }

    if (exitEvent) {
      historicalMarkers.push({
        date: barKey,
        candleStart: candles[i].candleStart,
        type: 'EXIT',
        price: c,
        label: exitEvent,
      });
    }

    // 2. Check new entries only when flat and no exit occurred on this candle
    let entryEvent: DailySwingBarSeries['entryEvent'] = null;
    const barSetupType = bullBreakout
      ? 'BREAKOUT'
      : bullPullback
        ? 'PULLBACK'
        : bearBreakdown
          ? 'BREAKDOWN'
          : bearFailedRally
            ? 'FAILED_RALLY'
            : null;

    if (tradeDir === 0 && !exitedThisBar && !isNa(curAtr)) {
      if (newStrongBuy || newBuy) {
        const low5 = swingLowStop[i];
        if (!isNa(low5)) {
          const sl = low5 - params.stopBufferAtr * curAtr;
          const risk = c - sl;
          if (risk > 0) {
            entryEvent = newStrongBuy ? 'STRONG_BUY' : 'BUY';
            entryPrice = c;
            stopLoss = sl;
            targetPrice = c + params.rewardRiskMultiple * risk;
            tradeDir = 1;
            entryBarIndex = i;
            lastSignal = entryEvent;
            lastSignalDate = barKey;
            lastSignalBarIndex = i;
            lastSetup = bullBreakout ? 'BREAKOUT' : 'PULLBACK';
            historicalMarkers.push({
              date: barKey,
              candleStart: candles[i].candleStart,
              type: entryEvent,
              price: c,
              label: `${entryEvent} (${lastSetup})`,
            });
          }
        }
      } else if (newStrongSell || newSell) {
        const high5 = swingHighStop[i];
        if (!isNa(high5)) {
          const sl = high5 + params.stopBufferAtr * curAtr;
          const risk = sl - c;
          if (risk > 0) {
            entryEvent = newStrongSell ? 'STRONG_SELL' : 'SELL';
            entryPrice = c;
            stopLoss = sl;
            targetPrice = c - params.rewardRiskMultiple * risk;
            tradeDir = -1;
            entryBarIndex = i;
            lastSignal = entryEvent;
            lastSignalDate = barKey;
            lastSignalBarIndex = i;
            lastSetup = bearBreakdown ? 'BREAKDOWN' : 'FAILED_RALLY';
            historicalMarkers.push({
              date: barKey,
              candleStart: candles[i].candleStart,
              type: entryEvent,
              price: c,
              label: `${entryEvent} (${lastSetup})`,
            });
          }
        }
      }
    }

    series.push({
      sessionDate: candles[i].sessionDate,
      candleStart: candles[i].candleStart,
      ema10: e10,
      ema21: e21,
      sma50: s50,
      sma200: s200,
      supertrend: st.supertrend[i],
      supertrendDir: stDir,
      rsi: curRsi,
      atr: curAtr,
      atrPct,
      rvol,
      bullTrend,
      bearTrend,
      newStrongBuy,
      newBuy,
      newStrongSell,
      newSell,
      entryEvent,
      exitEvent,
      activeDirection: tradeDir,
      entryPrice: tradeDir !== 0 ? entryPrice : null,
      stopLoss: tradeDir !== 0 ? stopLoss : null,
      targetPrice: tradeDir !== 0 ? targetPrice : null,
      setupType: barSetupType,
    });

    if (i === n - 1) {
      latestBullTrend = bullTrend;
      latestBearTrend = bearTrend;
      latestBullBase = bullBase;
      latestBearBase = bearBase;
      latestBullSetupRaw = buyRaw;
      latestBearSetupRaw = sellRaw;
      latestEntryEvent = entryEvent;
      latestExitEvent = exitEvent;
      latestSetupType = barSetupType ?? lastSetup;
      latestBullExt = bullExt;
      latestBearExt = bearExt;

      const passed: string[] = [];
      const failed: string[] = [];
      const check = (label: string, ok: boolean) => {
        if (ok) passed.push(label);
        else failed.push(label);
      };

      // Deterministic condition log
      check('Price > SMA50', !isNa(s50) && c > s50);
      check('Price > SMA200', !isNa(s200) && c > s200);
      check('Price > EMA21', !isNa(e21) && c > e21);
      check('EMA10 > EMA21', !isNa(e10) && !isNa(e21) && e10 > e21);
      check('EMA21 rising', !isNa(e21) && !isNa(prevE21) && e21 > prevE21);
      check('SuperTrend bullish', stBullish);
      check('Bullish RSI range (50..75)', !isNa(curRsi) && curRsi > 50 && curRsi < 75);
      check(`RVOL >= ${params.minNormalRvol}`, rvol !== null && rvol >= params.minNormalRvol);
      check(`ATR% >= ${params.minAtrPct}`, atrPct !== null && atrPct >= params.minAtrPct);
      check(`Long extension <= ${params.maxExtensionAtr} ATR`, bullExt !== null && bullExt <= params.maxExtensionAtr);
      check('Bullish setup (Breakout or Pullback)', bullBreakout || bullPullback);

      if (bearTrend || stBearish) {
        check('Price < SMA50', !isNa(s50) && c < s50);
        check('Price < SMA200', !isNa(s200) && c < s200);
        check('EMA10 < EMA21', !isNa(e10) && !isNa(e21) && e10 < e21);
        check('SuperTrend bearish', stBearish);
        check('Bearish RSI range (25..50)', !isNa(curRsi) && curRsi < 50 && curRsi > 25);
        check('Bearish setup (Breakdown or Failed Rally)', bearBreakdown || bearFailedRally);
      }

      latestPassed = passed;
      latestFailed = failed;
    }
  }

  const lastBar = series[series.length - 1];
  const signalAge = lastSignalBarIndex >= 0 ? n - 1 - lastSignalBarIndex : null;

  let direction: IndicatorEvaluation['direction'] = 'NEUTRAL';
  if (latestEntryEvent === 'STRONG_BUY' || latestEntryEvent === 'BUY' || latestBullTrend) {
    direction = 'BULLISH';
  } else if (latestEntryEvent === 'STRONG_SELL' || latestEntryEvent === 'SELL' || latestBearTrend) {
    direction = 'BEARISH';
  }

  // Directional strength is computed separately for bull/bear in ranking engine,
  // and `strength` here reflects the primary direction's strength.
  const bullStrength = computeDailySwingDirectionalStrength(
    'BULLISH',
    latestEntryEvent,
    latestExitEvent,
    lastBar.activeDirection,
    latestBullTrend,
    latestBullBase,
    latestBullSetupRaw
  );
  const bearStrength = computeDailySwingDirectionalStrength(
    'BEARISH',
    latestEntryEvent,
    latestExitEvent,
    lastBar.activeDirection,
    latestBearTrend,
    latestBearBase,
    latestBearSetupRaw
  );

  let explanation = `Neutral ${tfLabel} trend; no bullish or bearish alignment.`;
  if (latestEntryEvent) {
    explanation = `Fresh ${latestEntryEvent} event (${latestSetupType ?? 'SETUP'}) on ${lastKey}.`;
  } else if (latestExitEvent) {
    explanation = `Simulated trade exit event: ${latestExitEvent} on ${lastKey}.`;
  } else if (latestBullTrend) {
    explanation =
      lastBar.activeDirection === 1
        ? `Bullish ${tfLabel} trend with active simulated LONG trade (since ${lastSignalDate}, age ${signalAge}c).`
        : latestBullBase
          ? `Bullish ${tfLabel} trend and base filters pass; waiting for breakout or pullback entry candle.`
          : `Bullish ${tfLabel} trend intact; base filter(s) failed — no valid entry event.`;
  } else if (latestBearTrend) {
    explanation =
      lastBar.activeDirection === -1
        ? `Bearish ${tfLabel} trend with active simulated SHORT trade (since ${lastSignalDate}, age ${signalAge}c).`
        : latestBearBase
          ? `Bearish ${tfLabel} trend and base filters pass; waiting for breakdown or failed rally entry candle.`
          : `Bearish ${tfLabel} trend intact; base filter(s) failed — no valid entry event.`;
  }

  return {
    evaluation: {
      indicatorId: 'DAILY_SWING_PRO',
      sourceVersion,
      timeframe: expectedTf,
      dataDate: lastKey,
      candleStart: lastCandle?.candleStart,
      direction,
      event: latestEntryEvent ?? latestExitEvent,
      eventDate: latestEntryEvent || latestExitEvent ? lastKey : lastSignalDate,
      signalAge,
      strength: Math.max(bullStrength, bearStrength),
      values: {
        close: candles[n - 1].close,
        ema10: lastBar.ema10,
        ema21: lastBar.ema21,
        sma50: lastBar.sma50,
        sma200: lastBar.sma200,
        supertrend: lastBar.supertrend,
        supertrendDir: lastBar.supertrendDir,
        rsi: lastBar.rsi,
        rvol: lastBar.rvol,
        atr: lastBar.atr,
        atrPct: lastBar.atrPct,
        bullExtensionAtr: latestBullExt,
        bearExtensionAtr: latestBearExt,
        bullTrend: latestBullTrend,
        bearTrend: latestBearTrend,
        bullBase: latestBullBase,
        bearBase: latestBearBase,
        buyRaw: latestBullSetupRaw,
        sellRaw: latestBearSetupRaw,
        activeDirection: lastBar.activeDirection,
        activeTrade: lastBar.activeDirection !== 0,
        entryPrice: lastBar.entryPrice,
        stopLoss: lastBar.stopLoss,
        targetPrice: lastBar.targetPrice,
        lastHistoricalSignal: lastSignal,
        lastSignalDate,
        lastExit,
        lastExitDate,
        setupType: latestSetupType,
        bullDirectionalStrength: bullStrength,
        bearDirectionalStrength: bearStrength,
      },
      passedConditions: latestPassed,
      failedConditions: latestFailed,
      explanation,
      isValid: true,
    },
    series,
    historicalMarkers,
  };
}

export function computeDailySwingDirectionalStrength(
  target: 'BULLISH' | 'BEARISH',
  entryEvent: DailySwingBarSeries['entryEvent'],
  exitEvent: DailySwingBarSeries['exitEvent'],
  activeDirection: 1 | -1 | 0,
  alignedTrend: boolean,
  alignedBase: boolean,
  alignedRawSetup: boolean
): number {
  if (target === 'BULLISH') {
    if (entryEvent === 'STRONG_BUY') return 1.0;
    if (entryEvent === 'BUY') return 0.85;
    // An exit event invalidates the active-trade contribution
    const hasActiveAlignedTrade =
      activeDirection === 1 && exitEvent === null && alignedTrend;
    if (hasActiveAlignedTrade) return 0.7;
    if (alignedBase && alignedRawSetup) return 0.6;
    if (alignedTrend && alignedBase) return 0.45;
    if (alignedTrend) return 0.25;
    return 0.0;
  } else {
    if (entryEvent === 'STRONG_SELL') return 1.0;
    if (entryEvent === 'SELL') return 0.85;
    const hasActiveAlignedTrade =
      activeDirection === -1 && exitEvent === null && alignedTrend;
    if (hasActiveAlignedTrade) return 0.7;
    if (alignedBase && alignedRawSetup) return 0.6;
    if (alignedTrend && alignedBase) return 0.45;
    if (alignedTrend) return 0.25;
    return 0.0;
  }
}
