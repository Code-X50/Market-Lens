/**
 * MarketLens V6 — Dual-Mode Indicator Adapters
 *
 * Implements standardized V6IndicatorResult evaluators for:
 *  1. Daily Swing Trader PRO v3.2 (jcking48, MPL-2.0) — Primary 1D + Tactical 30M/2H
 *  2. Mansfield Relative Strength Original Version (stageanalysis) — Primary 1W (52w SMA) + Optional 1D (252d)
 *  3. Chandelier Exit (everget, GPL-3.0) — Primary 2H + Optional 30M/1D (with persistent state export)
 *  4. Minervini VCP with Breakout, Exit & EMA Filter (VCP Minervini v2) — EXACT_SOURCE vs ENHANCED_MULTI_TIMEFRAME
 *
 * Squeeze Momentum is intentionally excluded from all active V6 calculations.
 */

import type {
  BenchmarkCandle,
  ChandelierParams,
  DailyCandle,
  DailySwingParams,
  Timeframe,
  V6CalculationMode,
  V6ConditionCheck,
  V6IndicatorResult,
  VcpParams,
} from '../../types.ts';
import { DEFAULT_INDICATOR_CONFIG } from '../../database/db.ts';
import { atr, ema, highest, isNa, lowest, sma, trueRange } from '../primitives/pine.ts';
import { getIsoTradingWeekKey } from '../sessionMTF.ts';
import { evaluateDailySwingPro, type DailySwingBarSeries } from './dailySwingPro.ts';
import { evaluateChandelierExit, type ChandelierBarSeries } from './chandelierExit.ts';
import { evaluateVcpMinervini } from './vcpMinervini.ts';

// ============================================================================
// 1. Daily Swing Trader PRO v3.2 — V6 Dual-Mode Evaluator
// ============================================================================

export interface DailySwingV6Output {
  result: V6IndicatorResult;
  series: DailySwingBarSeries[];
  historicalMarkers: Array<{
    date: string;
    candleStart?: string;
    type: 'STRONG_BUY' | 'BUY' | 'STRONG_SELL' | 'SELL' | 'EXIT';
    price: number;
    label: string;
  }>;
}

export function evaluateDailySwingProV6(
  candles: DailyCandle[],
  options?: {
    params?: Partial<DailySwingParams>;
    mode?: V6CalculationMode;
    timeframe?: Timeframe;
    deliveryOnly?: boolean;
  }
): DailySwingV6Output {
  const mode: V6CalculationMode = options?.mode ?? 'ENHANCED_MULTI_TIMEFRAME';
  const tf: Timeframe = options?.timeframe ?? (candles[0]?.timeframe ?? '1d');
  const deliveryOnly = options?.deliveryOnly ?? true;
  const params: DailySwingParams = { ...DEFAULT_INDICATOR_CONFIG.dailySwing, ...(options?.params ?? {}) };
  const nowIso = new Date().toISOString();
  const n = candles.length;
  const lastCandle = n > 0 ? candles[n - 1] : null;
  const lastStart = lastCandle ? (lastCandle.candleStart ?? `${lastCandle.sessionDate}T03:45:00.000Z`) : null;
  const lastEnd = lastCandle ? (lastCandle.candleEnd ?? `${lastCandle.sessionDate}T10:00:00.000Z`) : null;
  const minBars = Math.max(params.majorTrendSmaLength + 2, 205);

  const isAdaptedTf = tf !== '1d';
  const sourceVersion =
    mode === 'EXACT_SOURCE' && tf === '1d'
      ? 'Daily Swing Trader PRO v3.2 (Exact Daily Source — jcking48)'
      : `Swing Trader PRO v3.2 (${tf.toUpperCase()} ${mode === 'EXACT_SOURCE' ? 'Source Adaptation' : 'Multi-Timeframe Tactical'} — jcking48)`;
  const licenseNote = 'Original author: jcking48 (Mozilla Public License 2.0 / MPL-2.0).';

  // In EXACT_SOURCE mode, default dailyOnly=true flags non-daily timeframes explicitly unless adapted
  if (n < minBars) {
    return {
      result: {
        indicatorId: 'DAILY_SWING_PRO',
        moduleCode: 'DSP',
        sourceVersion,
        licenseNote,
        calculationMode: mode,
        timeframe: tf,
        candleStart: lastStart,
        candleEnd: lastEnd,
        dataAvailableAt: lastCandle?.fetchedAt ?? null,
        calculatedAt: nowIso,
        confirmedCandle: Boolean(lastCandle?.isFinal ?? true),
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
        shortLabel: `${tf.toUpperCase()} Insufficient (${n}/${minBars})`,
        metrics: { observations: n, requiredMin: minBars },
        conditions: [
          {
            name: `Minimum ${minBars} ${tf.toUpperCase()} candles`,
            passed: false,
            mode: 'BOTH',
            detail: `Have ${n} completed ${tf.toUpperCase()} candles; need ${minBars} for SMA200 + warm-up.`,
          },
        ],
        reasons: [],
        blockingConditions: [`Insufficient ${tf.toUpperCase()} history (${n}/${minBars})`],
        knownLimitations: isAdaptedTf
          ? ['Original Daily Swing Trader PRO v3.2 was designed for daily charts; intraday adaptation is unvalidated.']
          : [],
      },
      series: [],
      historicalMarkers: [],
    };
  }

  // Run the canonical Pine-parity engine
  const normalizedCandles = candles.map((c) => ({ ...c, timeframe: tf }));
  const baseOut = evaluateDailySwingPro(normalizedCandles, params, { expectedTimeframe: tf });
  const ev = baseOut.evaluation;
  const lastBar = baseOut.series[baseOut.series.length - 1];
  const prevBar = baseOut.series.length >= 2 ? baseOut.series[baseOut.series.length - 2] : null;
  const v = ev.values;

  const bullTrend = Boolean(v.bullTrend);
  const bearTrend = Boolean(v.bearTrend);
  const bullBase = Boolean(v.bullBase);
  const bearBase = Boolean(v.bearBase);
  const activeDir = (v.activeDirection as 1 | -1 | 0) ?? 0;
  const entryEvent = lastBar?.entryEvent ?? null;
  const exitEvent = lastBar?.exitEvent ?? null;
  const lastHistSignal = (v.lastHistoricalSignal as string | null) ?? null;
  const lastExit = (v.lastExit as string | null) ?? null;
  const lastExitDate = (v.lastExitDate as string | null) ?? null;
  const lastSignalDate = (v.lastSignalDate as string | null) ?? null;
  const atrPct = typeof v.atrPct === 'number' ? v.atrPct : null;
  const rvol = typeof v.rvol === 'number' ? v.rvol : null;
  const rsiVal = typeof v.rsi === 'number' ? v.rsi : null;
  const bullExt = typeof v.bullExtensionAtr === 'number' ? v.bullExtensionAtr : null;
  const bearExt = typeof v.bearExtensionAtr === 'number' ? v.bearExtensionAtr : null;
  const setupType = (v.setupType as string | null) ?? null;

  const bullBreakout = setupType === 'BREAKOUT';
  const bullPullback = setupType === 'PULLBACK';
  const bearBreakdown = setupType === 'BREAKDOWN';
  const bearFailedRally = setupType === 'FAILED_RALLY';

  // Ensure stopped-out / exited trade is NEVER treated as an active BUY
  const activeTradeState: 'LONG' | 'SHORT' | 'FLAT' =
    exitEvent !== null ? 'FLAT' : activeDir === 1 ? 'LONG' : activeDir === -1 ? 'SHORT' : 'FLAT';

  const trendState: V6IndicatorResult['trendState'] =
    bullTrend ? 'BULLISH' : bearTrend ? 'BEARISH' : 'NEUTRAL';

  const momentumState =
    rsiVal === null
      ? null
      : rsiVal >= 55 && rsiVal <= 70
        ? 'STRONG_BULLISH_MOMENTUM'
        : rsiVal > 50 && rsiVal < 75
          ? 'BULLISH_MOMENTUM'
          : rsiVal >= 75
            ? 'OVERBOUGHT_EXTENDED'
            : rsiVal >= 30 && rsiVal <= 45
              ? 'STRONG_BEARISH_MOMENTUM'
              : rsiVal < 50 && rsiVal > 25
                ? 'BEARISH_MOMENTUM'
                : 'OVERSOLD_EXTENDED';

  let setupState = 'NO_SETUP';
  if (entryEvent) {
    setupState = `FRESH_${entryEvent}`;
  } else if (exitEvent) {
    setupState = `EXIT_${exitEvent}`;
  } else if (activeTradeState === 'LONG') {
    setupState = 'ACTIVE_LONG_TRADE';
  } else if (activeTradeState === 'SHORT') {
    setupState = deliveryOnly ? 'BEARISH_WATCH_ONLY' : 'ACTIVE_SHORT_TRADE';
  } else if (bullBase) {
    setupState = 'BULL_BASE_READY';
  } else if (bullTrend) {
    setupState = 'BULL_TREND_NO_ENTRY';
  } else if (bearBase) {
    setupState = 'BEAR_BASE_READY';
  } else if (bearTrend) {
    setupState = 'BEAR_TREND_NO_ENTRY';
  }

  const conditions: V6ConditionCheck[] = [
    {
      name: 'Bullish MA Stack (Close > SMA50, SMA200, EMA21; EMA10 > EMA21; EMA21 rising)',
      passed: bullTrend,
      mode: 'BOTH',
      detail: `Close=${lastCandle?.close.toFixed(2)}, EMA10=${fmtNum(lastBar?.ema10)}, EMA21=${fmtNum(lastBar?.ema21)}, SMA50=${fmtNum(lastBar?.sma50)}, SMA200=${fmtNum(lastBar?.sma200)}`,
    },
    {
      name: 'SuperTrend (10, 3.0) Bullish',
      passed: lastBar?.supertrendDir === -1,
      mode: 'BOTH',
      detail: `SuperTrend=${fmtNum(lastBar?.supertrend)} (dir=${lastBar?.supertrendDir === -1 ? 'BULLISH' : 'BEARISH'})`,
    },
    {
      name: 'RSI(14) in Bullish Zone (50..75)',
      passed: rsiVal !== null && rsiVal > 50 && rsiVal < 75,
      mode: 'BOTH',
      detail: `RSI14=${fmtNum(rsiVal)}`,
    },
    {
      name: `RVOL(20) >= ${params.minNormalRvol}x`,
      passed: rvol !== null && rvol >= params.minNormalRvol,
      mode: 'BOTH',
      detail: `RVOL=${fmtNum(rvol)}x (Strong >= ${params.minStrongRvol}x)`,
    },
    {
      name: `ATR%(14) >= ${params.minAtrPct}%`,
      passed: atrPct !== null && atrPct >= params.minAtrPct,
      mode: 'BOTH',
      detail: `ATR%=${fmtNum(atrPct)}%`,
    },
    {
      name: `Extension from EMA21 <= ${params.maxExtensionAtr} ATR`,
      passed: bullExt !== null && bullExt <= params.maxExtensionAtr,
      mode: 'BOTH',
      detail: `LongExt=${fmtNum(bullExt)} ATR`,
    },
    {
      name: 'Entry Trigger (10-bar Breakout or EMA10/21 Pullback)',
      passed: bullBreakout || bullPullback,
      mode: 'BOTH',
      detail: setupType ? `Active bar setup: ${setupType}` : 'No entry candle trigger on latest completed bar',
    },
  ];

  const reasons: string[] = [];
  const blockingConditions: string[] = [];
  if (entryEvent) {
    reasons.push(`Fresh ${entryEvent} (${setupType ?? 'SETUP'}) on ${tf.toUpperCase()} completed candle.`);
  } else if (exitEvent) {
    blockingConditions.push(`Simulated trade exited on latest bar: ${exitEvent}. Prior entry is closed.`);
  } else if (lastExit && activeTradeState === 'FLAT') {
    reasons.push(`No active trade; last simulated trade closed via ${lastExit} on ${lastExitDate ?? 'prior bar'}.`);
  }
  if (bullTrend && !entryEvent) {
    if (!bullBase) {
      if (atrPct !== null && atrPct < params.minAtrPct) {
        blockingConditions.push(`ATR% ${atrPct.toFixed(2)}% < ${params.minAtrPct}% minimum volatility filter.`);
      }
      if (rvol !== null && rvol < params.minNormalRvol) {
        blockingConditions.push(`RVOL ${rvol.toFixed(2)}x < ${params.minNormalRvol}x minimum volume filter.`);
      }
      if (bullExt !== null && bullExt > params.maxExtensionAtr) {
        blockingConditions.push(`Extended ${bullExt.toFixed(2)} ATR above EMA21 (max ${params.maxExtensionAtr} ATR).`);
      }
      if (rsiVal !== null && (rsiVal <= 50 || rsiVal >= 75)) {
        blockingConditions.push(`RSI ${rsiVal.toFixed(1)} outside bullish 50..75 range.`);
      }
      if (lastBar?.supertrendDir !== -1) {
        blockingConditions.push('SuperTrend (10, 3) is bearish.');
      }
    } else {
      blockingConditions.push('Bullish trend & base filters pass, waiting for breakout/pullback trigger candle.');
    }
  } else if (bearTrend) {
    reasons.push(
      deliveryOnly
        ? 'Bearish trend stack active (delivery mode: informational warning / bearish watch only, no short entry).'
        : 'Bearish trend stack active.'
    );
  }

  let shortLabel = `${tf.toUpperCase()} Neutral`;
  if (entryEvent) shortLabel = `${tf.toUpperCase()} Fresh ${entryEvent.replace('_', ' ')}`;
  else if (exitEvent) shortLabel = `${tf.toUpperCase()} ${exitEvent.replace('_', ' ')}`;
  else if (activeTradeState === 'LONG') shortLabel = `${tf.toUpperCase()} Active Long`;
  else if (bullBase) shortLabel = `${tf.toUpperCase()} Bull Base / No Trigger`;
  else if (bullTrend) shortLabel = `${tf.toUpperCase()} Bullish / No Entry`;
  else if (bearTrend) shortLabel = `${tf.toUpperCase()} Bearish`;

  const knownLimitations: string[] = [
    'Stop-loss priority is assumed when both stop and target fall inside the same candle range.',
  ];
  if (isAdaptedTf) {
    knownLimitations.push(
      `Timeframe adaptation (${tf.toUpperCase()}): original Daily Swing Trader PRO v3.2 was written for 1D charts and not validated intraday by jcking48.`
    );
  }
  if (mode === 'EXACT_SOURCE' && isAdaptedTf) {
    knownLimitations.push('EXACT_SOURCE dailyOnly=true flag is bypassed here only because caller requested an explicit tactical timeframe.');
  }

  return {
    result: {
      indicatorId: 'DAILY_SWING_PRO',
      moduleCode: 'DSP',
      sourceVersion,
      licenseNote,
      calculationMode: mode,
      timeframe: tf,
      candleStart: lastStart,
      candleEnd: lastEnd,
      dataAvailableAt: lastCandle?.fetchedAt ?? null,
      calculatedAt: nowIso,
      confirmedCandle: Boolean(lastCandle?.isFinal ?? true),
      isValid: ev.isValid,
      trendState,
      momentumState,
      setupState,
      freshEvent: entryEvent ?? exitEvent,
      eventTimestamp: entryEvent || exitEvent ? lastStart : lastSignalDate,
      confirmationTimestamp: entryEvent || exitEvent ? lastEnd : null,
      activeTradeState,
      lastHistoricalSignal: lastHistSignal,
      lastExitEvent: lastExit,
      signalAge: ev.signalAge,
      dataQuality: 'FRESH',
      shortLabel,
      metrics: {
        close: lastCandle?.close ?? null,
        ema10: lastBar?.ema10 ?? null,
        ema21: lastBar?.ema21 ?? null,
        sma50: lastBar?.sma50 ?? null,
        sma200: lastBar?.sma200 ?? null,
        supertrend: lastBar?.supertrend ?? null,
        supertrendDir: lastBar?.supertrendDir ?? null,
        rsi14: rsiVal,
        atr14: lastBar?.atr ?? null,
        atrPct,
        rvol20: rvol,
        bullExtensionAtr: bullExt,
        bearExtensionAtr: bearExt,
        bullTrend,
        bearTrend,
        bullBase,
        bearBase,
        bullBreakout,
        bullPullback,
        bearBreakdown,
        bearFailedRally,
        newStrongBuy: lastBar?.newStrongBuy ?? false,
        newBuy: lastBar?.newBuy ?? false,
        newStrongSell: lastBar?.newStrongSell ?? false,
        newSell: lastBar?.newSell ?? false,
        activeTradeDirection: activeTradeState === 'LONG' ? 1 : activeTradeState === 'SHORT' ? -1 : 0,
        entryPrice: activeTradeState !== 'FLAT' ? (lastBar?.entryPrice ?? null) : null,
        stopLoss: activeTradeState !== 'FLAT' ? (lastBar?.stopLoss ?? null) : null,
        targetPrice: activeTradeState !== 'FLAT' ? (lastBar?.targetPrice ?? null) : null,
        exitEvent,
        lastExitEvent: lastExit,
        lastExitDate,
        lastHistoricalSignal: lastHistSignal,
        lastSignalDate,
        prevActiveDirection: prevBar?.activeDirection ?? 0,
      },
      conditions,
      reasons,
      blockingConditions,
      knownLimitations,
    },
    series: baseOut.series,
    historicalMarkers: baseOut.historicalMarkers,
  };
}

// ============================================================================
// 2. Mansfield Relative Strength Original Version (stageanalysis)
// ============================================================================

export type MansfieldRegime =
  | 'OUTPERFORMING_RISING'
  | 'OUTPERFORMING_FLAT_OR_FADING'
  | 'UNDERPERFORMING_IMPROVING'
  | 'UNDERPERFORMING_WEAK'
  | 'UNAVAILABLE';

export interface MansfieldV6Bar {
  key: string;
  sessionDate: string;
  candleStart?: string;
  stockClose: number;
  benchmarkClose: number;
  rsRaw: number;
  rsMa: number | null;
  mansfieldRs: number | null;
  regime: MansfieldRegime;
}

export interface MansfieldV6Output {
  result: V6IndicatorResult;
  series: MansfieldV6Bar[];
  regime: MansfieldRegime;
  benchmarkSymbolUsed: string;
}

function getAlignmentKey(candle: { sessionDate: string; candleStart?: string }, tf: Timeframe): string {
  if (tf === '1w') return getIsoTradingWeekKey(candle.sessionDate).isoWeekId;
  if (tf === '1d') return candle.sessionDate;
  return candle.candleStart ?? candle.sessionDate;
}

export function evaluateMansfieldRsV6(
  stockCandles: DailyCandle[],
  benchmarkCandles: BenchmarkCandle[],
  options?: {
    mode?: V6CalculationMode;
    timeframe?: Timeframe;
    benchmarkSymbol?: string;
    smoothingLength?: number;
  }
): MansfieldV6Output {
  const mode: V6CalculationMode = options?.mode ?? 'ENHANCED_MULTI_TIMEFRAME';
  const tf: Timeframe = options?.timeframe ?? '1w';
  const benchmarkSymbol = options?.benchmarkSymbol ?? (benchmarkCandles[0]?.symbol || 'NIFTY500');
  const smoothingLength = options?.smoothingLength ?? (tf === '1w' ? 52 : tf === '1d' ? 252 : 200);
  const nowIso = new Date().toISOString();

  const isOriginalWeekly = tf === '1w' && smoothingLength === 52;
  const sourceVersion = isOriginalWeekly
    ? `Mansfield Relative Strength Original (stageanalysis, Weekly 52w vs ${benchmarkSymbol})`
    : `Mansfield Relative Strength (${tf.toUpperCase()} ${smoothingLength}-bar Adaptation vs ${benchmarkSymbol})`;
  const licenseNote = 'Formula based on Stan Weinstein / stageanalysis Mansfield Relative Strength.';

  const lastStock = stockCandles.length > 0 ? stockCandles[stockCandles.length - 1] : null;
  const lastStart = lastStock ? (lastStock.candleStart ?? `${lastStock.sessionDate}T03:45:00.000Z`) : null;
  const lastEnd = lastStock ? (lastStock.candleEnd ?? `${lastStock.sessionDate}T10:00:00.000Z`) : null;

  if (stockCandles.length === 0 || benchmarkCandles.length === 0) {
    return {
      result: {
        indicatorId: 'MANSFIELD_RS',
        moduleCode: 'MRS',
        sourceVersion,
        licenseNote,
        calculationMode: mode,
        timeframe: tf,
        candleStart: lastStart,
        candleEnd: lastEnd,
        dataAvailableAt: lastStock?.fetchedAt ?? null,
        calculatedAt: nowIso,
        confirmedCandle: Boolean(lastStock?.isFinal ?? true),
        isValid: false,
        trendState: 'UNAVAILABLE',
        momentumState: null,
        setupState: 'BENCHMARK_MISSING',
        freshEvent: null,
        eventTimestamp: null,
        confirmationTimestamp: null,
        activeTradeState: null,
        lastHistoricalSignal: null,
        lastExitEvent: null,
        signalAge: null,
        dataQuality: 'BENCHMARK_MISSING',
        shortLabel: `${tf.toUpperCase()} Benchmark Missing`,
        metrics: { benchmarkSymbol, smoothingLength, alignedBars: 0 },
        conditions: [
          {
            name: `${benchmarkSymbol} ${tf.toUpperCase()} benchmark available`,
            passed: false,
            mode: 'BOTH',
            detail: `Stock bars=${stockCandles.length}, benchmark bars=${benchmarkCandles.length}.`,
          },
        ],
        reasons: [],
        blockingConditions: [`Missing ${benchmarkSymbol} ${tf.toUpperCase()} benchmark candles.`],
        knownLimitations: [],
      },
      series: [],
      regime: 'UNAVAILABLE',
      benchmarkSymbolUsed: benchmarkSymbol,
    };
  }

  // Strictly match same-timeframe candles by normalized key — never mix timeframes
  const benchMap = new Map<string, BenchmarkCandle>();
  for (const b of benchmarkCandles) {
    if (b.close > 0) {
      benchMap.set(getAlignmentKey(b, tf), b);
    }
  }

  const aligned: Array<{ key: string; stock: DailyCandle; bench: BenchmarkCandle }> = [];
  for (const s of stockCandles) {
    if (s.close <= 0) continue;
    const key = getAlignmentKey(s, tf);
    const b = benchMap.get(key);
    if (b && b.close > 0) {
      aligned.push({ key, stock: s, bench: b });
    }
  }

  // Ensure the latest stock bar itself has a matching benchmark bar
  const latestStockKey = lastStock ? getAlignmentKey(lastStock, tf) : '';
  const latestHasBenchmark = Boolean(latestStockKey && benchMap.has(latestStockKey));
  const minRequired = smoothingLength + 1;

  if (!latestHasBenchmark || aligned.length < minRequired) {
    const reason = !latestHasBenchmark
      ? `Latest ${tf.toUpperCase()} stock candle (${latestStockKey}) has no matching ${benchmarkSymbol} benchmark candle.`
      : `Insufficient aligned ${tf.toUpperCase()} history (${aligned.length}/${minRequired} bars for ${smoothingLength}-period SMA).`;

    return {
      result: {
        indicatorId: 'MANSFIELD_RS',
        moduleCode: 'MRS',
        sourceVersion,
        licenseNote,
        calculationMode: mode,
        timeframe: tf,
        candleStart: lastStart,
        candleEnd: lastEnd,
        dataAvailableAt: lastStock?.fetchedAt ?? null,
        calculatedAt: nowIso,
        confirmedCandle: Boolean(lastStock?.isFinal ?? true),
        isValid: false,
        trendState: 'UNAVAILABLE',
        momentumState: null,
        setupState: !latestHasBenchmark ? 'BENCHMARK_MISSING' : 'INSUFFICIENT_HISTORY',
        freshEvent: null,
        eventTimestamp: null,
        confirmationTimestamp: null,
        activeTradeState: null,
        lastHistoricalSignal: null,
        lastExitEvent: null,
        signalAge: null,
        dataQuality: !latestHasBenchmark ? 'BENCHMARK_MISSING' : 'INSUFFICIENT_HISTORY',
        shortLabel: !latestHasBenchmark
          ? `${tf.toUpperCase()} Bench Unaligned`
          : `${tf.toUpperCase()} MRS History (${aligned.length}/${minRequired})`,
        metrics: {
          benchmarkSymbol,
          smoothingLength,
          alignedBars: aligned.length,
          requiredMin: minRequired,
          latestHasBenchmark,
        },
        conditions: [
          {
            name: `Aligned ${tf.toUpperCase()} ${benchmarkSymbol} benchmark history (>= ${minRequired} bars)`,
            passed: false,
            mode: 'BOTH',
            detail: reason,
          },
        ],
        reasons: [],
        blockingConditions: [reason],
        knownLimitations: !isOriginalWeekly
          ? [`Non-weekly Mansfield RS (${tf.toUpperCase()}, SMA ${smoothingLength}) is an adaptation, not the original 52-week stageanalysis version.`]
          : [],
      },
      series: [],
      regime: 'UNAVAILABLE',
      benchmarkSymbolUsed: benchmarkSymbol,
    };
  }

  // Exact stageanalysis formula:
  // RS = (Stock_Close / Benchmark_Close) * 100
  // RS_MA = SMA(RS, 52)
  // Mansfield_RS = ((RS / RS_MA) - 1) * 100
  const rsValues = aligned.map((a) => (a.stock.close / a.bench.close) * 100);
  const rsMaSeries = sma(rsValues, smoothingLength);

  const series: MansfieldV6Bar[] = [];
  let lastCrossEvent: 'MRS_CROSS_ABOVE_ZERO' | 'MRS_CROSS_BELOW_ZERO' | null = null;
  let lastCrossTimestamp: string | null = null;
  let lastCrossIdx = -1;

  for (let i = 0; i < aligned.length; i++) {
    const rs = rsValues[i];
    const ma = rsMaSeries[i];
    const mrs = !isNa(ma) && ma > 0 ? (rs / ma - 1) * 100 : null;
    const prevMrs = i > 0 ? series[i - 1].mansfieldRs : null;

    let regime: MansfieldRegime = 'UNAVAILABLE';
    if (mrs !== null) {
      const risingNow = prevMrs !== null ? mrs > prevMrs : false;
      if (mrs > 0 && risingNow) regime = 'OUTPERFORMING_RISING';
      else if (mrs > 0) regime = 'OUTPERFORMING_FLAT_OR_FADING';
      else if (risingNow) regime = 'UNDERPERFORMING_IMPROVING';
      else regime = 'UNDERPERFORMING_WEAK';
    }

    if (mrs !== null && prevMrs !== null) {
      if (mrs > 0 && prevMrs <= 0) {
        lastCrossEvent = 'MRS_CROSS_ABOVE_ZERO';
        lastCrossTimestamp = aligned[i].stock.candleStart ?? aligned[i].stock.sessionDate;
        lastCrossIdx = i;
      } else if (mrs < 0 && prevMrs >= 0) {
        lastCrossEvent = 'MRS_CROSS_BELOW_ZERO';
        lastCrossTimestamp = aligned[i].stock.candleStart ?? aligned[i].stock.sessionDate;
        lastCrossIdx = i;
      }
    }

    series.push({
      key: aligned[i].key,
      sessionDate: aligned[i].stock.sessionDate,
      candleStart: aligned[i].stock.candleStart,
      stockClose: aligned[i].stock.close,
      benchmarkClose: aligned[i].bench.close,
      rsRaw: rs,
      rsMa: ma,
      mansfieldRs: mrs,
      regime,
    });
  }

  const latest = series[series.length - 1];
  const prev = series[series.length - 2];
  const prev3 = series.length >= 4 ? series[series.length - 4] : null;
  const mrsVal = latest.mansfieldRs;
  const prevMrsVal = prev?.mansfieldRs ?? null;
  const slope1 = mrsVal !== null && prevMrsVal !== null ? mrsVal - prevMrsVal : null;
  const slope3 = mrsVal !== null && prev3?.mansfieldRs !== null && prev3?.mansfieldRs !== undefined
    ? mrsVal - prev3.mansfieldRs
    : null;

  const freshCrossAbove = mrsVal !== null && prevMrsVal !== null && mrsVal > 0 && prevMrsVal <= 0;
  const freshCrossBelow = mrsVal !== null && prevMrsVal !== null && mrsVal < 0 && prevMrsVal >= 0;
  const freshEvent = freshCrossAbove
    ? 'MRS_CROSS_ABOVE_ZERO'
    : freshCrossBelow
      ? 'MRS_CROSS_BELOW_ZERO'
      : null;

  const regime = latest.regime;
  const trendState: V6IndicatorResult['trendState'] =
    mrsVal === null
      ? 'UNAVAILABLE'
      : mrsVal > 0
        ? 'BULLISH'
        : mrsVal < 0
          ? 'BEARISH'
          : 'NEUTRAL';

  const signalAge = lastCrossIdx >= 0 ? series.length - 1 - lastCrossIdx : null;

  const conditions: V6ConditionCheck[] = [
    {
      name: `Mansfield RS > 0 vs ${benchmarkSymbol}`,
      passed: mrsVal !== null && mrsVal > 0,
      mode: 'BOTH',
      detail: `MRS=${fmtNum(mrsVal)} (RS=${latest.rsRaw.toFixed(4)}, SMA${smoothingLength}=${fmtNum(latest.rsMa)})`,
    },
    {
      name: 'Mansfield RS Rising (Positive Slope)',
      passed: slope1 !== null && slope1 > 0,
      mode: 'BOTH',
      detail: `1-bar delta=${fmtNum(slope1)}, 3-bar delta=${fmtNum(slope3)}`,
    },
    {
      name: 'Zero-Line Crossover Event',
      passed: freshCrossAbove ? true : freshCrossBelow ? false : null,
      mode: 'BOTH',
      detail: freshEvent
        ? `Fresh ${freshEvent}`
        : lastCrossEvent
          ? `Last zero-line cross: ${lastCrossEvent} (${signalAge} bars ago)`
          : 'No zero-line cross in evaluated window',
    },
  ];

  const shortLabel =
    mrsVal === null
      ? `${tf.toUpperCase()} Unavailable`
      : regime === 'OUTPERFORMING_RISING'
        ? `${tf.toUpperCase()} +${mrsVal.toFixed(1)} Rising`
        : regime === 'OUTPERFORMING_FLAT_OR_FADING'
          ? `${tf.toUpperCase()} +${mrsVal.toFixed(1)} Fading`
          : regime === 'UNDERPERFORMING_IMPROVING'
            ? `${tf.toUpperCase()} ${mrsVal.toFixed(1)} Improving`
            : `${tf.toUpperCase()} ${mrsVal.toFixed(1)} Weak`;

  const reasons: string[] = [];
  const blockingConditions: string[] = [];
  if (regime === 'OUTPERFORMING_RISING') {
    reasons.push(`Outperforming ${benchmarkSymbol} and strengthening (MRS ${mrsVal?.toFixed(2)} on ${tf.toUpperCase()}).`);
  } else if (regime === 'OUTPERFORMING_FLAT_OR_FADING') {
    reasons.push(`Above zero vs ${benchmarkSymbol} (MRS ${mrsVal?.toFixed(2)}), but relative momentum is flat/fading.`);
  } else if (regime === 'UNDERPERFORMING_IMPROVING') {
    blockingConditions.push(`Still underperforming ${benchmarkSymbol} (MRS ${mrsVal?.toFixed(2)}), though improving.`);
  } else {
    blockingConditions.push(`Underperforming ${benchmarkSymbol} and weakening (MRS ${mrsVal?.toFixed(2)}).`);
  }

  return {
    result: {
      indicatorId: 'MANSFIELD_RS',
      moduleCode: 'MRS',
      sourceVersion,
      licenseNote,
      calculationMode: mode,
      timeframe: tf,
      candleStart: lastStart,
      candleEnd: lastEnd,
      dataAvailableAt: lastStock?.fetchedAt ?? null,
      calculatedAt: nowIso,
      confirmedCandle: Boolean(lastStock?.isFinal ?? true),
      isValid: mrsVal !== null,
      trendState,
      momentumState: regime,
      setupState: regime,
      freshEvent,
      eventTimestamp: freshEvent ? lastStart : lastCrossTimestamp,
      confirmationTimestamp: freshEvent ? lastEnd : null,
      activeTradeState: null,
      lastHistoricalSignal: lastCrossEvent,
      lastExitEvent: null,
      signalAge,
      dataQuality: 'FRESH',
      shortLabel,
      metrics: {
        benchmarkSymbol,
        smoothingLength,
        alignedBars: aligned.length,
        rsRaw: latest.rsRaw,
        rsMa: latest.rsMa,
        mansfieldRs: mrsVal,
        prevMansfieldRs: prevMrsVal,
        slope1,
        slope3,
        regime,
        freshCrossAbove,
        freshCrossBelow,
      },
      conditions,
      reasons,
      blockingConditions,
      knownLimitations: isOriginalWeekly
        ? []
        : [`Adapted to ${tf.toUpperCase()} (${smoothingLength}-bar SMA); original stageanalysis Mansfield RS uses 52-week weekly bars.`],
    },
    series,
    regime,
    benchmarkSymbolUsed: benchmarkSymbol,
  };
}

// ============================================================================
// 3. Chandelier Exit (everget, GPL-3.0) — V6 Dual-Mode with Persistent State
// ============================================================================

export interface ChandelierPersistedState {
  timeframe: Timeframe;
  lastCandleStart: string;
  longStop: number | null;
  shortStop: number | null;
  direction: 1 | -1;
  lastReversalEvent: 'BUY' | 'SELL' | null;
  lastReversalDate: string | null;
}

export interface ChandelierV6Output {
  result: V6IndicatorResult;
  series: ChandelierBarSeries[];
  persistedState: ChandelierPersistedState | null;
}

export function evaluateChandelierExitV6(
  candles: DailyCandle[],
  options?: {
    params?: Partial<ChandelierParams>;
    mode?: V6CalculationMode;
    timeframe?: Timeframe;
    priorState?: ChandelierPersistedState | null;
  }
): ChandelierV6Output {
  const mode: V6CalculationMode = options?.mode ?? 'ENHANCED_MULTI_TIMEFRAME';
  const tf: Timeframe = options?.timeframe ?? (candles[0]?.timeframe ?? '2h');
  const params: ChandelierParams = { ...DEFAULT_INDICATOR_CONFIG.chandelier, ...(options?.params ?? {}) };
  const nowIso = new Date().toISOString();
  const n = candles.length;
  const lastCandle = n > 0 ? candles[n - 1] : null;
  const lastStart = lastCandle ? (lastCandle.candleStart ?? `${lastCandle.sessionDate}T03:45:00.000Z`) : null;
  const lastEnd = lastCandle ? (lastCandle.candleEnd ?? `${lastCandle.sessionDate}T10:00:00.000Z`) : null;
  const minBars = params.atrPeriod + 2;

  const sourceVersion = `Chandelier Exit (${tf.toUpperCase()}, ATR ${params.atrPeriod} × ${params.atrMultiplier} — everget)`;
  const licenseNote = 'Original author: everget (GNU General Public License v3.0 / GPL-3.0).';

  if (n < minBars) {
    return {
      result: {
        indicatorId: 'CHANDELIER_EXIT',
        moduleCode: 'CE',
        sourceVersion,
        licenseNote,
        calculationMode: mode,
        timeframe: tf,
        candleStart: lastStart,
        candleEnd: lastEnd,
        dataAvailableAt: lastCandle?.fetchedAt ?? null,
        calculatedAt: nowIso,
        confirmedCandle: Boolean(lastCandle?.isFinal ?? true),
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
        shortLabel: `${tf.toUpperCase()} Insufficient (${n}/${minBars})`,
        metrics: { observations: n, requiredMin: minBars },
        conditions: [
          {
            name: `Minimum ${minBars} ${tf.toUpperCase()} candles`,
            passed: false,
            mode: 'BOTH',
            detail: `Have ${n} completed ${tf.toUpperCase()} candles; need ${minBars}.`,
          },
        ],
        reasons: [],
        blockingConditions: [`Insufficient ${tf.toUpperCase()} history (${n}/${minBars}).`],
        knownLimitations: [],
      },
      series: [],
      persistedState: options?.priorState ?? null,
    };
  }

  const baseOut = evaluateChandelierExit(
    candles.map((c) => ({ ...c, timeframe: tf })),
    params,
    { expectedTimeframe: tf }
  );
  const ev = baseOut.evaluation;
  const latestBar = baseOut.series[baseOut.series.length - 1];
  const latestClose = lastCandle!.close;
  const latestLow = lastCandle!.low;
  const latestHigh = lastCandle!.high;

  const longStop = latestBar.longStop;
  const shortStop = latestBar.shortStop;
  const activeStop = latestBar.activeStop;
  const dir = latestBar.direction;
  const buyReversal = latestBar.buySignal;
  const sellReversal = latestBar.sellSignal;

  // Distinguish intrabar touch vs confirmed close reversal
  const trailingStopTouched =
    dir === 1
      ? longStop !== null && latestLow <= longStop && latestClose >= longStop
      : shortStop !== null && latestHigh >= shortStop && latestClose <= shortStop;

  const distToStopPct =
    activeStop !== null && latestClose > 0
      ? ((latestClose - activeStop) / latestClose) * 100
      : null;

  const freshEvent = buyReversal
    ? 'CE_BUY_REVERSAL'
    : sellReversal
      ? 'CE_SELL_REVERSAL'
      : trailingStopTouched
        ? 'CE_STOP_TOUCHED'
        : null;

  const stateContinuityVerified =
    !options?.priorState ||
    options.priorState.timeframe !== tf ||
    options.priorState.lastCandleStart === lastStart ||
    (options.priorState.direction === 1 || options.priorState.direction === -1);

  const conditions: V6ConditionCheck[] = [
    {
      name: `Chandelier Persistent Direction (${tf.toUpperCase()})`,
      passed: dir === 1,
      mode: 'BOTH',
      detail: `Direction=${dir === 1 ? 'BULLISH (+1)' : 'BEARISH (-1)'}, Active Stop=${fmtNum(activeStop)}`,
    },
    {
      name: 'Fresh Reversal on Latest Completed Candle',
      passed: buyReversal ? true : sellReversal ? false : null,
      mode: 'BOTH',
      detail: buyReversal
        ? 'Fresh BUY reversal (Close > prev ShortStop)'
        : sellReversal
          ? 'Fresh SELL reversal (Close < prev LongStop)'
          : `Persistent state (${ev.signalAge ?? 'N/A'} bars since last flip)`,
    },
    {
      name: 'Trailing Stop Protection Buffer',
      passed: dir === 1 && !trailingStopTouched && (distToStopPct === null || distToStopPct > 0),
      mode: 'BOTH',
      detail: `Distance to stop=${distToStopPct !== null ? `${distToStopPct.toFixed(2)}%` : 'N/A'}${trailingStopTouched ? ' (intrabar touch detected)' : ''}`,
    },
  ];

  const reasons: string[] = [];
  const blockingConditions: string[] = [];
  if (buyReversal) {
    reasons.push(`Fresh ${tf.toUpperCase()} Chandelier BUY reversal; trailing stop initialized at ${fmtNum(longStop)}.`);
  } else if (sellReversal) {
    blockingConditions.push(`Fresh ${tf.toUpperCase()} Chandelier SELL reversal — trailing stop exit triggered.`);
  } else if (dir === 1) {
    reasons.push(`Persistent ${tf.toUpperCase()} bullish trailing stop at ${fmtNum(longStop)} (${distToStopPct?.toFixed(2)}% below close).`);
  } else {
    blockingConditions.push(`Persistent ${tf.toUpperCase()} bearish regime (short stop ${fmtNum(shortStop)}).`);
  }
  if (trailingStopTouched) {
    blockingConditions.push('Latest candle wicked into trailing stop without closing through it — watch closely.');
  }

  const shortLabel = buyReversal
    ? `${tf.toUpperCase()} Fresh BUY Flip`
    : sellReversal
      ? `${tf.toUpperCase()} Fresh SELL Flip`
      : dir === 1
        ? `${tf.toUpperCase()} Bullish Stop ${fmtNum(longStop)}`
        : `${tf.toUpperCase()} Bearish`;

  const persistedState: ChandelierPersistedState = {
    timeframe: tf,
    lastCandleStart: lastStart ?? '',
    longStop,
    shortStop,
    direction: dir,
    lastReversalEvent: (ev.values.lastReversalEvent as 'BUY' | 'SELL' | null) ?? null,
    lastReversalDate: (ev.values.lastReversalDate as string | null) ?? null,
  };

  return {
    result: {
      indicatorId: 'CHANDELIER_EXIT',
      moduleCode: 'CE',
      sourceVersion,
      licenseNote,
      calculationMode: mode,
      timeframe: tf,
      candleStart: lastStart,
      candleEnd: lastEnd,
      dataAvailableAt: lastCandle?.fetchedAt ?? null,
      calculatedAt: nowIso,
      confirmedCandle: Boolean(lastCandle?.isFinal ?? true),
      isValid: ev.isValid,
      trendState: dir === 1 ? 'BULLISH' : 'BEARISH',
      momentumState: buyReversal ? 'REVERSAL_UP' : sellReversal ? 'REVERSAL_DOWN' : dir === 1 ? 'TRAILING_UP' : 'TRAILING_DOWN',
      setupState: buyReversal
        ? 'FRESH_BUY_REVERSAL'
        : sellReversal
          ? 'FRESH_SELL_REVERSAL'
          : trailingStopTouched
            ? 'STOP_TOUCHED'
            : dir === 1
              ? 'TRAILING_LONG_ACTIVE'
              : 'BEARISH_STATE',
      freshEvent,
      eventTimestamp: buyReversal || sellReversal ? lastStart : ((ev.values.lastReversalDate as string | null) ?? null),
      confirmationTimestamp: buyReversal || sellReversal ? lastEnd : null,
      activeTradeState: dir === 1 ? 'LONG' : 'SHORT',
      lastHistoricalSignal: (ev.values.lastReversalEvent as string | null) ?? null,
      lastExitEvent: sellReversal ? 'CE_SELL_REVERSAL' : null,
      signalAge: ev.signalAge,
      dataQuality: 'FRESH',
      shortLabel,
      metrics: {
        direction: dir,
        longStop,
        shortStop,
        activeStop,
        distanceToStopPct: distToStopPct,
        buySignal: buyReversal,
        sellSignal: sellReversal,
        trailingStopTouched,
        lastReversalEvent: (ev.values.lastReversalEvent as string | null) ?? null,
        lastReversalDate: (ev.values.lastReversalDate as string | null) ?? null,
        stateContinuityVerified,
      },
      conditions,
      reasons,
      blockingConditions,
      knownLimitations: [
        'Chandelier Exit is a reactive trailing-stop & regime-flip tool; it should manage stops/exits and not act as a standalone swing entry signal.',
      ],
    },
    series: baseOut.series,
    persistedState,
  };
}

// ============================================================================
// 4. Minervini VCP with Breakout, Exit & EMA Filter (VCP Minervini v2)
// ============================================================================

export interface VcpV6BarSeries {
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
  momentumWeakening: boolean;
  failedBreakoutExit: boolean;
  exitCondition: boolean;
}

export interface VcpV6Output {
  result: V6IndicatorResult;
  series: VcpV6BarSeries[];
}

export function evaluateVcpMinerviniV6(
  candles: DailyCandle[],
  options?: {
    params?: Partial<VcpParams>;
    mode?: V6CalculationMode;
    timeframe?: Timeframe;
  }
): VcpV6Output {
  const mode: V6CalculationMode = options?.mode ?? 'ENHANCED_MULTI_TIMEFRAME';
  const tf: Timeframe = options?.timeframe ?? (candles[0]?.timeframe ?? '1d');
  const params: VcpParams = { ...DEFAULT_INDICATOR_CONFIG.vcp, ...(options?.params ?? {}) };
  const nowIso = new Date().toISOString();
  const n = candles.length;
  const lastCandle = n > 0 ? candles[n - 1] : null;
  const lastStart = lastCandle ? (lastCandle.candleStart ?? `${lastCandle.sessionDate}T03:45:00.000Z`) : null;
  const lastEnd = lastCandle ? (lastCandle.candleEnd ?? `${lastCandle.sessionDate}T10:00:00.000Z`) : null;
  const minBars = params.atrPeriod + params.vcpPeriod + 2;

  const sourceVersion =
    mode === 'EXACT_SOURCE'
      ? `VCP-Minervini v2 (Exact Source, Bullish-only, ${tf.toUpperCase()})`
      : `VCP-Minervini v2 (Enhanced Frozen-Pivot, Bullish-only, ${tf.toUpperCase()})`;
  const licenseNote = 'Minervini VCP v2 reference module (bullish-only; absence of setup is strictly NEUTRAL).';

  if (n < minBars) {
    return {
      result: {
        indicatorId: 'VCP_MINERVINI',
        moduleCode: 'VCP',
        sourceVersion,
        licenseNote,
        calculationMode: mode,
        timeframe: tf,
        candleStart: lastStart,
        candleEnd: lastEnd,
        dataAvailableAt: lastCandle?.fetchedAt ?? null,
        calculatedAt: nowIso,
        confirmedCandle: Boolean(lastCandle?.isFinal ?? true),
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
        shortLabel: `${tf.toUpperCase()} Insufficient (${n}/${minBars})`,
        metrics: { observations: n, requiredMin: minBars },
        conditions: [
          {
            name: `Minimum ${minBars} ${tf.toUpperCase()} candles`,
            passed: false,
            mode: 'BOTH',
            detail: `Have ${n} completed ${tf.toUpperCase()} candles; need ${minBars}.`,
          },
        ],
        reasons: [],
        blockingConditions: [`Insufficient ${tf.toUpperCase()} history (${n}/${minBars}).`],
        knownLimitations: [],
      },
      series: [],
    };
  }

  // EXACT_SOURCE delegates directly to canonical Pine-parity engine
  if (mode === 'EXACT_SOURCE') {
    const exactOut = evaluateVcpMinervini(
      candles.map((c) => ({ ...c, timeframe: tf })),
      params,
      { expectedTimeframe: tf }
    );
    const ev = exactOut.evaluation;
    const latest = exactOut.series[exactOut.series.length - 1];
    const series: VcpV6BarSeries[] = exactOut.series.map((b) => ({
      ...b,
      momentumWeakening: b.exitCondition,
      failedBreakoutExit: false,
    }));

    const conditions: V6ConditionCheck[] = [
      {
        name: `Close > EMA${params.emaPeriod}`,
        passed: latest.priceAboveEma,
        mode: 'EXACT_SOURCE',
        detail: `Close=${lastCandle!.close.toFixed(2)}, EMA${params.emaPeriod}=${fmtNum(latest.ema50)}`,
      },
      {
        name: `Extreme Volatility Contraction (ATR14 <= ${params.volatilityTolerance}x LowVol50)`,
        passed: latest.volContraction,
        mode: 'EXACT_SOURCE',
        detail: `ATR14=${fmtNum(latest.atr)}, LowVol50=${fmtNum(latest.lowVol)}`,
      },
      {
        name: `VCP Countdown Active (${latest.countdown}/${params.vcpCountdown})`,
        passed: latest.vcpActive,
        mode: 'EXACT_SOURCE',
        detail: latest.vcpActive ? `${latest.countdown} candles remaining` : 'Countdown 0 (inactive)',
      },
      {
        name: 'Pivot Breakout (Close > PivotHigh)',
        passed: latest.breakoutNow || latest.inBreakout,
        mode: 'EXACT_SOURCE',
        detail: `Pivot=${fmtNum(latest.pivotHigh)}`,
      },
    ];

    const shortLabel = latest.breakoutNow
      ? `${tf.toUpperCase()} Fresh VCP Breakout`
      : latest.inBreakout
        ? `${tf.toUpperCase()} Active VCP Breakout`
        : latest.vcpCriterion
          ? `${tf.toUpperCase()} VCP Tight (${latest.countdown}c)`
          : latest.vcpActive
            ? `${tf.toUpperCase()} Countdown ${latest.countdown}c`
            : `${tf.toUpperCase()} Neutral`;

    return {
      result: {
        indicatorId: 'VCP_MINERVINI',
        moduleCode: 'VCP',
        sourceVersion,
        licenseNote,
        calculationMode: 'EXACT_SOURCE',
        timeframe: tf,
        candleStart: lastStart,
        candleEnd: lastEnd,
        dataAvailableAt: lastCandle?.fetchedAt ?? null,
        calculatedAt: nowIso,
        confirmedCandle: Boolean(lastCandle?.isFinal ?? true),
        isValid: ev.isValid,
        trendState: latest.breakoutNow || latest.inBreakout || latest.vcpActive ? 'BULLISH' : 'NEUTRAL',
        momentumState: latest.breakoutNow ? 'BREAKOUT' : latest.exitCondition ? 'WEAKENING_EXIT' : null,
        setupState: latest.breakoutNow
          ? 'VCP_BREAKOUT'
          : latest.inBreakout
            ? 'IN_BREAKOUT'
            : latest.vcpCriterion
              ? 'VCP_CONTRACTION'
              : latest.vcpActive
                ? 'VCP_COUNTDOWN'
                : 'NEUTRAL',
        freshEvent: ev.event,
        eventTimestamp: ev.event ? lastStart : ev.eventDate,
        confirmationTimestamp: ev.event ? lastEnd : null,
        activeTradeState: latest.inBreakout ? 'LONG' : 'FLAT',
        lastHistoricalSignal: latest.inBreakout || latest.breakoutNow ? 'VCP_BREAKOUT' : null,
        lastExitEvent: latest.exitCondition ? 'VCP_BREAKOUT_EXIT' : null,
        signalAge: ev.signalAge,
        dataQuality: 'FRESH',
        shortLabel,
        metrics: {
          ...ev.values,
          frozenPriorPivot: false,
          momentumWeakening: latest.exitCondition,
          failedBreakoutExit: false,
        },
        conditions,
        reasons: ev.passedConditions,
        blockingConditions: latest.vcpActive || latest.inBreakout ? [] : ['No active VCP contraction setup (strictly neutral).'],
        knownLimitations: [
          'EXACT_SOURCE quirk: ta.highest(high, pivotLookback) includes the current bar on contraction bars, which can lift pivotHigh with the current candle.',
          'EXACT_SOURCE quirk: uses raw candle range (high - low) instead of gap-inclusive True Range for exit comparison.',
          'Bullish-only module: absence of VCP setup is NEUTRAL and never bearish evidence.',
        ],
      },
      series,
    };
  }

  // ENHANCED_MULTI_TIMEFRAME mode:
  // 1. Freeze confirmed prior pivot excluding current bar (rollingPivotHigh[i - 1])
  // 2. Unambiguous N-bar countdown after contraction triggers
  // 3. Clean clearing of expired pivots when countdown expires and not in breakout
  // 4. Fresh breakout crossover detection (close > frozenPivot && prevClose <= frozenPivot)
  // 5. Failed-breakout invalidation (close < ema50 || close < frozenPivot * 0.97)
  // 6. Gap-inclusive True Range for range contraction exit comparison
  // 7. Separate momentum-weakening warning from hard structural exit
  const high = candles.map((c) => c.high);
  const low = candles.map((c) => c.low);
  const close = candles.map((c) => c.close);
  const volume = candles.map((c) => c.volume);

  const trSeries = trueRange(high, low, close);
  const atrSeries = atr(high, low, close, params.atrPeriod);
  const avgTrSeries = sma(trSeries, params.rangeExitPeriod);
  const avgVolSeries = sma(volume, params.volumeExitPeriod);
  const emaSeries = ema(close, params.emaPeriod);
  const lowVolSeries = lowest(atrSeries, params.vcpPeriod);
  const rollingPivotHigh = highest(high, params.pivotLookback);

  let countdown = 0;
  let frozenPivot: number | null = null;
  let inBreakout = false;
  let lastBreakoutDate: string | null = null;
  let lastBreakoutIdx = -1;
  let lastExitEvent: string | null = null;

  const series: VcpV6BarSeries[] = [];

  for (let i = 0; i < n; i++) {
    const barKey = candles[i].candleStart ?? candles[i].sessionDate;
    const c = close[i];
    const prevC = i > 0 ? close[i - 1] : null;
    const v = volume[i];
    const curTr = trSeries[i];
    const curAtr = atrSeries[i];
    const curLowVol = lowVolSeries[i];
    const curEma = emaSeries[i];
    const curAvgVol = avgVolSeries[i];
    const curAvgTr = avgTrSeries[i];
    // Prior completed bars' highest high — excludes current bar to prevent self-referential pivot lift!
    const priorPivotCand = i > 0 ? rollingPivotHigh[i - 1] : null;

    const priceAboveEma = !isNa(curEma) && c > curEma;
    const volContraction =
      !isNa(curAtr) && !isNa(curLowVol) && curAtr <= curLowVol * params.volatilityTolerance;
    const vcpCriterion = volContraction && priceAboveEma;

    if (vcpCriterion) {
      countdown = params.vcpCountdown;
      // Arm/update frozen pivot from PRIOR bars only when not already in breakout
      if (!inBreakout && !isNa(priorPivotCand)) {
        frozenPivot = priorPivotCand;
      }
    } else {
      countdown = Math.max(countdown - 1, 0);
    }

    const vcpActive = countdown > 0;

    // Clear expired pivot cleanly when countdown expires and not in breakout
    if (!vcpActive && !inBreakout) {
      frozenPivot = null;
    }

    const freshCross =
      frozenPivot !== null &&
      c > frozenPivot &&
      (prevC === null || prevC <= frozenPivot);

    const breakoutNow =
      vcpActive &&
      !inBreakout &&
      freshCross &&
      priceAboveEma;

    const momentumWeakening =
      inBreakout &&
      !isNa(curAvgVol) &&
      !isNa(curAvgTr) &&
      !isNa(curTr) &&
      v < curAvgVol &&
      curTr < curAvgTr;

    const failedBreakoutExit =
      inBreakout &&
      (!priceAboveEma || (frozenPivot !== null && c < frozenPivot * 0.97));

    const exitCondition = failedBreakoutExit;

    if (breakoutNow) {
      inBreakout = true;
      lastBreakoutDate = barKey;
      lastBreakoutIdx = i;
    } else if (failedBreakoutExit) {
      inBreakout = false;
      frozenPivot = null;
      lastExitEvent = 'VCP_FAILED_BREAKOUT_EXIT';
    }

    series.push({
      sessionDate: candles[i].sessionDate,
      candleStart: candles[i].candleStart,
      atr: curAtr,
      lowVol: curLowVol,
      ema50: curEma,
      volContraction,
      priceAboveEma,
      vcpCriterion,
      countdown,
      vcpActive,
      pivotHigh: frozenPivot,
      breakoutNow,
      inBreakout,
      momentumWeakening,
      failedBreakoutExit,
      exitCondition,
    });
  }

  const latest = series[n - 1];
  const latestClose = close[n - 1];
  const signalAge = lastBreakoutIdx >= 0 ? n - 1 - lastBreakoutIdx : null;
  const distFromPivotPct =
    latest.pivotHigh !== null && latest.pivotHigh > 0
      ? ((latestClose - latest.pivotHigh) / latest.pivotHigh) * 100
      : null;

  const freshEvent = latest.breakoutNow
    ? 'VCP_BREAKOUT'
    : latest.failedBreakoutExit
      ? 'VCP_FAILED_BREAKOUT_EXIT'
      : latest.momentumWeakening
        ? 'VCP_MOMENTUM_WEAKENING'
        : null;

  const conditions: V6ConditionCheck[] = [
    {
      name: `Close > EMA${params.emaPeriod}`,
      passed: latest.priceAboveEma,
      mode: 'BOTH',
      detail: `Close=${latestClose.toFixed(2)}, EMA${params.emaPeriod}=${fmtNum(latest.ema50)}`,
    },
    {
      name: `Extreme Volatility Compression (ATR14 <= ${params.volatilityTolerance}x LowVol50)`,
      passed: latest.volContraction,
      mode: 'BOTH',
      detail: `ATR14=${fmtNum(latest.atr)}, LowVol50=${fmtNum(latest.lowVol)}`,
    },
    {
      name: `Armed VCP Countdown (${latest.countdown}/${params.vcpCountdown} bars)`,
      passed: latest.vcpActive,
      mode: 'BOTH',
      detail: latest.vcpActive ? `Frozen prior pivot=${fmtNum(latest.pivotHigh)}` : 'Inactive (countdown expired)',
    },
    {
      name: 'Fresh Crossover Above Frozen Prior Pivot',
      passed: latest.breakoutNow || latest.inBreakout,
      mode: 'ENHANCED',
      detail:
        latest.pivotHigh !== null
          ? `Frozen pivot=${latest.pivotHigh.toFixed(2)} (${distFromPivotPct?.toFixed(2)}% from close)`
          : 'No active pivot armed',
    },
  ];

  const reasons: string[] = [];
  const blockingConditions: string[] = [];
  if (latest.breakoutNow) {
    reasons.push(`Fresh Enhanced VCP breakout crossing above frozen prior pivot ${fmtNum(latest.pivotHigh)}.`);
  } else if (latest.inBreakout) {
    reasons.push(`Active VCP breakout above ${fmtNum(latest.pivotHigh)} (entered ${lastBreakoutDate}).`);
    if (latest.momentumWeakening) {
      blockingConditions.push('Momentum weakening warning: volume and gap-inclusive True Range below 5-bar average.');
    }
  } else if (latest.vcpCriterion) {
    reasons.push(`Extreme volatility contraction active; armed frozen pivot ${fmtNum(latest.pivotHigh)} (${latest.countdown}c window).`);
  } else if (latest.vcpActive) {
    reasons.push(`VCP countdown active (${latest.countdown}/${params.vcpCountdown}c remaining) watching frozen pivot ${fmtNum(latest.pivotHigh)}.`);
  } else {
    blockingConditions.push('No active VCP compression setup (bullish-only indicator; strictly NEUTRAL).');
  }

  const shortLabel = latest.breakoutNow
    ? `${tf.toUpperCase()} Fresh VCP Breakout`
    : latest.failedBreakoutExit
      ? `${tf.toUpperCase()} Failed Breakout Exit`
      : latest.inBreakout
        ? latest.momentumWeakening
          ? `${tf.toUpperCase()} Breakout (Weakening)`
          : `${tf.toUpperCase()} Active VCP Breakout`
        : latest.vcpCriterion
          ? `${tf.toUpperCase()} Tight Pivot ${fmtNum(latest.pivotHigh)}`
          : latest.vcpActive
            ? `${tf.toUpperCase()} Armed (${latest.countdown}c)`
            : `${tf.toUpperCase()} Neutral`;

  return {
    result: {
      indicatorId: 'VCP_MINERVINI',
      moduleCode: 'VCP',
      sourceVersion,
      licenseNote,
      calculationMode: 'ENHANCED_MULTI_TIMEFRAME',
      timeframe: tf,
      candleStart: lastStart,
      candleEnd: lastEnd,
      dataAvailableAt: lastCandle?.fetchedAt ?? null,
      calculatedAt: nowIso,
      confirmedCandle: Boolean(lastCandle?.isFinal ?? true),
      isValid: true,
      // Strictly bullish-only; absence of setup is ALWAYS NEUTRAL
      trendState: latest.breakoutNow || latest.inBreakout || latest.vcpActive ? 'BULLISH' : 'NEUTRAL',
      momentumState: latest.breakoutNow
        ? 'BREAKOUT'
        : latest.momentumWeakening
          ? 'MOMENTUM_WEAKENING'
          : latest.inBreakout
            ? 'BREAKOUT_HOLDING'
            : null,
      setupState: latest.breakoutNow
        ? 'VCP_BREAKOUT'
        : latest.failedBreakoutExit
          ? 'FAILED_BREAKOUT_EXIT'
          : latest.inBreakout
            ? 'IN_BREAKOUT'
            : latest.vcpCriterion
              ? 'VCP_CONTRACTION'
              : latest.vcpActive
                ? 'VCP_COUNTDOWN'
                : 'NEUTRAL',
      freshEvent,
      eventTimestamp: freshEvent ? lastStart : lastBreakoutDate,
      confirmationTimestamp: freshEvent ? lastEnd : null,
      activeTradeState: latest.inBreakout ? 'LONG' : 'FLAT',
      lastHistoricalSignal: latest.inBreakout || latest.breakoutNow ? 'VCP_BREAKOUT' : null,
      lastExitEvent,
      signalAge,
      dataQuality: 'FRESH',
      shortLabel,
      metrics: {
        vcpPotential: latest.vcpCriterion,
        volContraction: latest.volContraction,
        priceAboveEma: latest.priceAboveEma,
        ema50: latest.ema50,
        atr14: latest.atr,
        lowVol50: latest.lowVol,
        countdown: latest.countdown,
        vcpActive: latest.vcpActive,
        pivotResistance: latest.pivotHigh,
        distanceFromResistancePct: distFromPivotPct,
        breakoutNow: latest.breakoutNow,
        inBreakout: latest.inBreakout,
        momentumWeakening: latest.momentumWeakening,
        failedBreakoutExit: latest.failedBreakoutExit,
        frozenPriorPivot: true,
      },
      conditions,
      reasons,
      blockingConditions,
      knownLimitations: [
        'ENHANCED_MULTI_TIMEFRAME freezes the prior completed bar pivot to eliminate self-referential breakout resistance, uses gap-inclusive True Range, and separates weakening warnings from structural exits. Switch to EXACT_SOURCE for original Pine comparison.',
      ],
    },
    series,
  };
}

function fmtNum(val: number | null | undefined): string {
  if (val === null || val === undefined || Number.isNaN(val)) return 'N/A';
  return val.toFixed(2);
}
