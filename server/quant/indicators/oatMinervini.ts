/**
 * MarketLens V6 — OAT Minervini PRO v5 (Dynamic VCP Pivot)
 *
 * Dual-Mode Implementation:
 * - EXACT_SOURCE: Preserves the 8-point Trend Template (252-bar lookback), 7-point Relative Strength
 *   score (Loose/Balanced/Strict modes), Base & Volatility Contraction (50d base <= 30%, 40/20/10d range
 *   contraction <= 8%, ATR14 5/20 ratio <= 0.85, 5d/50d volume dry-up <= 0.70, breakout vol >= 1.40),
 *   7-point Setup Score, VCP Ready condition, and Dynamic Pivot (left=3, right=3, maxAge=35, near=5%,
 *   idealExt=2%, maxChase=5%, ema50Ext=10%).
 * - ENHANCED_MULTI_TIMEFRAME: Adds successive confirmed swing contraction progression, pullback depth
 *   monotonicity check, armed-setup pivot freeze, stale/structural invalidation, dry-up-before-breakout
 *   + expansion-at-breakout separation, and anti-chase guard.
 *
 * Disclosure:
 * - Implemented from the MarketLens V6 detailed specification; original verbatim `.pine` script was not
 *   attached in this workspace and can be cross-checked line-by-line once supplied.
 * - Relative Strength score is a transparent multi-factor benchmark comparison and is NOT an official
 *   IBD Relative Strength Rating.
 * - VCP Ready is a setup/qualification state and must NEVER be classified as an executed BUY.
 */

import type {
  BenchmarkCandle,
  DailyCandle,
  Timeframe,
  V6CalculationMode,
  V6ConditionCheck,
  V6IndicatorResult,
} from '../../types.ts';
import { atr, ema, highest, isNa, lowest, pivotHigh, pivotLow, sma } from '../primitives/pine.ts';

export type OatRsMode = 'LOOSE' | 'BALANCED' | 'STRICT';

export type OatPhase =
  | 'NOT_READY'
  | 'TREND_ONLY'
  | 'BASE_FORMING'
  | 'CONTRACTING'
  | 'FINAL_CONTRACTION'
  | 'VCP_READY'
  | 'BREAKOUT'
  | 'EXTENDED';

export interface OatMinerviniParams {
  benchmarkSymbol: string;       // Default 'NIFTY500' (configurable for EXACT_SOURCE, e.g. 'SET' / 'NIFTY50')
  rsMode: OatRsMode;             // 'BALANCED' default
  lookback52w: number;           // 252
  baseLookback: number;          // 50
  maxBaseDepthPct: number;       // 30
  maxFinalRangePct: number;      // 8
  atrLength: number;             // 14
  atrShortAvg: number;           // 5
  atrLongAvg: number;            // 20
  atrContractionRatio: number;   // 0.85
  volShortAvg: number;           // 5
  volLongAvg: number;            // 50
  volDryUpRatio: number;         // 0.70
  breakoutVolRatio: number;      // 1.40
  pivotLeft: number;             // 3
  pivotRight: number;            // 3
  maxPivotAge: number;           // 35
  nearPivotPct: number;          // 5
  useHighestFallback: boolean;   // true in EXACT_SOURCE
  idealExtensionPct: number;     // 2
  maxChaseExtensionPct: number;  // 5
  maxEma50ExtensionPct: number;  // 10
}

export const DEFAULT_OAT_PARAMS: OatMinerviniParams = {
  benchmarkSymbol: 'NIFTY500',
  rsMode: 'BALANCED',
  lookback52w: 252,
  baseLookback: 50,
  maxBaseDepthPct: 30,
  maxFinalRangePct: 8,
  atrLength: 14,
  atrShortAvg: 5,
  atrLongAvg: 20,
  atrContractionRatio: 0.85,
  volShortAvg: 5,
  volLongAvg: 50,
  volDryUpRatio: 0.70,
  breakoutVolRatio: 1.40,
  pivotLeft: 3,
  pivotRight: 3,
  maxPivotAge: 35,
  nearPivotPct: 5,
  useHighestFallback: true,
  idealExtensionPct: 2,
  maxChaseExtensionPct: 5,
  maxEma50ExtensionPct: 10,
};

export interface OatBarSeries {
  sessionDate: string;
  candleStart?: string;
  ema50: number | null;
  ema150: number | null;
  ema200: number | null;
  high52w: number | null;
  low52w: number | null;
  rsRatio: number | null;
  rsScore: number; // 0-7
  rsQualified: boolean;
  trendScore: number; // 0-8
  baseDepthPct: number | null;
  range40Pct: number | null;
  range20Pct: number | null;
  range10Pct: number | null;
  atrPctRatio: number | null;
  volDryUpRatio: number | null;
  breakoutVolMultiple: number | null;
  setupScore: number; // 0-7
  pivotPrice: number | null;
  pivotOriginTimestamp: string | null;
  pivotConfirmationTimestamp: string | null;
  pivotAgeBars: number | null;
  entryExtensionPct: number | null;
  ema50ExtensionPct: number | null;
  vcpReady: boolean;
  breakoutEvent: boolean;
  phase: OatPhase;
  contractionDepthsPct: number[];
  invalidationReasons: string[];
}

export interface OatMinerviniOutput {
  result: V6IndicatorResult;
  series: OatBarSeries[];
  exactDiagnostic?: {
    trendScore: number;
    rsScore: number;
    setupScore: number;
    phase: OatPhase;
    vcpReady: boolean;
    breakoutEvent: boolean;
    pivotPrice: number | null;
  };
}

export function evaluateOatMinervini(
  candles: DailyCandle[],
  benchmarkCandles: BenchmarkCandle[],
  params: OatMinerviniParams = DEFAULT_OAT_PARAMS,
  options: {
    mode?: V6CalculationMode;
    expectedTimeframe?: Timeframe;
  } = {}
): OatMinerviniOutput {
  const mode: V6CalculationMode = options.mode ?? 'ENHANCED_MULTI_TIMEFRAME';
  const expectedTf: Timeframe = options.expectedTimeframe ?? (candles[0]?.timeframe ?? '1d');
  const n = candles.length;
  const nowIso = new Date().toISOString();
  const lastCandle = n > 0 ? candles[n - 1] : null;
  const sourceVersion = `OAT Minervini PRO v5 (${mode === 'EXACT_SOURCE' ? 'Spec-Faithful Source Mode' : 'Enhanced MTF'})`;
  const licenseNote =
    'OAT Minervini PRO v5 attribution retained; implemented from V6 specification (upload verbatim .pine for line-level audit). RS score is NOT an official IBD RS Rating.';

  if (n < params.lookback52w) {
    return {
      result: {
        indicatorId: 'OAT_MINERVINI',
        moduleCode: 'OAT',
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
        shortLabel: `OAT: ${n}/${params.lookback52w}d History`,
        metrics: { observations: n, requiredMin: params.lookback52w },
        conditions: [
          {
            name: '252-day 52-week history warm-up',
            passed: false,
            mode: 'BOTH',
            detail: `Have ${n} ${expectedTf.toUpperCase()} candles; require >= ${params.lookback52w}.`,
          },
        ],
        reasons: [],
        blockingConditions: [`Insufficient daily history (${n} < ${params.lookback52w} bars)`],
        knownLimitations: ['Requires at least 252 daily candles for 52-week high/low and EMA200 slope.'],
      },
      series: [],
    };
  }

  const high = candles.map((c) => c.high);
  const low = candles.map((c) => c.low);
  const close = candles.map((c) => c.close);
  const volume = candles.map((c) => c.volume);

  const ema50 = ema(close, 50);
  const ema150 = ema(close, 150);
  const ema200 = ema(close, 200);
  const high52w = highest(high, params.lookback52w);
  const low52w = lowest(low, params.lookback52w);

  const baseHigh50 = highest(high, params.baseLookback);
  const baseLow50 = lowest(low, params.baseLookback);
  const h40 = highest(high, 40);
  const l40 = lowest(low, 40);
  const h20 = highest(high, 20);
  const l20 = lowest(low, 20);
  const h10 = highest(high, 10);
  const l10 = lowest(low, 10);

  const atr14 = atr(high, low, close, params.atrLength);
  const atrPct = atr14.map((a, i) => (!isNa(a) && close[i] > 0 ? (a / close[i]) * 100 : null));
  const atrPct5 = sma(atrPct, params.atrShortAvg);
  const atrPct20 = sma(atrPct, params.atrLongAvg);

  const volAvg5 = sma(volume, params.volShortAvg);
  const volAvg50 = sma(volume, params.volLongAvg);

  // Align benchmark strictly by sessionDate (daily) or candleStart
  const benchMap = new Map<string, number>();
  for (const bc of benchmarkCandles) {
    if (Number.isFinite(bc.close) && bc.close > 0) {
      benchMap.set(bc.sessionDate, bc.close);
    }
  }
  const rsRatio: Array<number | null> = candles.map((c) => {
    const bc = benchMap.get(c.sessionDate);
    if (!bc || bc <= 0 || c.close <= 0) return null;
    return (c.close / bc) * 100;
  });
  const rsEma20 = ema(rsRatio, 20);
  const rsEma50 = ema(rsRatio, 50);
  const rsHigh252 = highest(rsRatio, Math.min(252, n));

  // Confirmed swing pivots (STRICTLY confirmed `pivotRight` bars AFTER pivot candle — zero lookahead)
  const confirmedPivotHighs = pivotHigh(high, params.pivotLeft, params.pivotRight);
  const confirmedPivotLows = pivotLow(low, params.pivotLeft, params.pivotRight);

  let activePivotPrice: number | null = null;
  let activePivotOriginIdx: number | null = null;
  let activePivotConfirmIdx: number | null = null;

  // Enhanced state: armed VCP setup with frozen pivot + swing contraction tracking
  let armedSetup = false;
  let armedBarIdx = -1;
  let frozenPivotPrice: number | null = null;
  let frozenPivotOriginIdx: number | null = null;
  let frozenPivotConfirmIdx: number | null = null;
  let hadDryUpBeforeBreakout = false;
  const recentSwings: Array<{ type: 'H' | 'L'; idx: number; price: number }> = [];

  let lastBreakoutIdx = -1;
  let lastBreakoutTs: string | null = null;
  const series: OatBarSeries[] = [];

  const rsMinRequired = params.rsMode === 'STRICT' ? 6 : params.rsMode === 'BALANCED' ? 5 : 4;

  for (let i = 0; i < n; i++) {
    const c = close[i];
    const barKey = candles[i].candleStart ?? candles[i].sessionDate;

    // Record confirmed pivots ONLY on their confirmation bar `i`
    const ph = confirmedPivotHighs[i];
    if (!isNa(ph)) {
      const originIdx = i - params.pivotRight;
      activePivotPrice = ph;
      activePivotOriginIdx = originIdx;
      activePivotConfirmIdx = i;
      recentSwings.push({ type: 'H', idx: originIdx, price: ph });
      if (recentSwings.length > 12) recentSwings.shift();
    }
    const pl = confirmedPivotLows[i];
    if (!isNa(pl)) {
      const originIdx = i - params.pivotRight;
      recentSwings.push({ type: 'L', idx: originIdx, price: pl });
      if (recentSwings.length > 12) recentSwings.shift();
    }

    // 7-point Relative Strength score
    const curRs = rsRatio[i];
    const rs30 = i >= 30 ? rsRatio[i - 30] : null;
    const rs65 = i >= 65 ? rsRatio[i - 65] : null;
    const rE20 = rsEma20[i];
    const rE20Prev5 = i >= 5 ? rsEma20[i - 5] : null;
    const rE50 = rsEma50[i];
    const rH = rsHigh252[i];
    const priceH = high52w[i];

    const rsCond1 = !isNa(curRs) && !isNa(rs30) && curRs > rs30; // 30-day RS trend
    const rsCond2 = !isNa(curRs) && !isNa(rs65) && curRs > rs65; // 65-day RS trend
    const rsCond3 = !isNa(curRs) && !isNa(rE20) && curRs > rE20; // RS > EMA20
    const rsCond4 = !isNa(rE20) && !isNa(rE50) && rE20 > rE50;   // RS EMA20 > EMA50
    const rsCond5 = !isNa(rE20) && !isNa(rE20Prev5) && rE20 > rE20Prev5; // RS EMA20 slope rising
    const rsCond6 = !isNa(curRs) && !isNa(rH) && rH > 0 && curRs >= rH * 0.92; // RS near historical high
    const rsCond7 =
      !isNa(curRs) &&
      !isNa(rH) &&
      rH > 0 &&
      !isNa(priceH) &&
      priceH > 0 &&
      curRs / rH > c / priceH; // RS leading stock price

    const rsScore = [rsCond1, rsCond2, rsCond3, rsCond4, rsCond5, rsCond6, rsCond7].filter(Boolean).length;
    const rsQualified = !isNa(curRs) && rsScore >= rsMinRequired;

    // 8-point Minervini Trend Template
    const e50 = ema50[i];
    const e150 = ema150[i];
    const e200 = ema200[i];
    const e200_22 = i >= 22 ? ema200[i - 22] : null;
    const h52 = high52w[i];
    const l52 = low52w[i];

    const tt1 = !isNa(e150) && !isNa(e200) && c > e150 && c > e200;
    const tt2 = !isNa(e150) && !isNa(e200) && e150 > e200;
    const tt3 = !isNa(e200) && !isNa(e200_22) && e200 > e200_22;
    const tt4 = !isNa(e50) && !isNa(e150) && !isNa(e200) && e50 > e150 && e50 > e200;
    const tt5 = !isNa(l52) && l52 > 0 && c >= l52 * 1.25;
    const tt6 = !isNa(h52) && h52 > 0 && c >= h52 * 0.75;
    const tt7 = rsQualified;
    const tt8 = !isNa(e50) && c > e50;

    const trendScore = [tt1, tt2, tt3, tt4, tt5, tt6, tt7, tt8].filter(Boolean).length;

    // Base & Volatility Contraction metrics
    const bH = baseHigh50[i];
    const bL = baseLow50[i];
    const baseDepthPct = !isNa(bH) && !isNa(bL) && bH > 0 ? ((bH - bL) / bH) * 100 : null;
    const range40Pct = !isNa(h40[i]) && !isNa(l40[i]) && (h40[i] as number) > 0 ? (((h40[i] as number) - (l40[i] as number)) / (h40[i] as number)) * 100 : null;
    const range20Pct = !isNa(h20[i]) && !isNa(l20[i]) && (h20[i] as number) > 0 ? (((h20[i] as number) - (l20[i] as number)) / (h20[i] as number)) * 100 : null;
    const range10Pct = !isNa(h10[i]) && !isNa(l10[i]) && (h10[i] as number) > 0 ? (((h10[i] as number) - (l10[i] as number)) / (h10[i] as number)) * 100 : null;
    const atrPctRatio =
      !isNa(atrPct5[i]) && !isNa(atrPct20[i]) && (atrPct20[i] as number) > 0
        ? (atrPct5[i] as number) / (atrPct20[i] as number)
        : null;
    const volDryUpRatio =
      !isNa(volAvg5[i]) && !isNa(volAvg50[i]) && (volAvg50[i] as number) > 0
        ? (volAvg5[i] as number) / (volAvg50[i] as number)
        : null;
    const breakoutVolMultiple =
      !isNa(volAvg50[i]) && (volAvg50[i] as number) > 0 ? volume[i] / (volAvg50[i] as number) : null;

    // Measure successive confirmed swing pullback depths (for Enhanced structural contraction)
    const contractionDepthsPct: number[] = [];
    for (let s = 0; s < recentSwings.length - 1; s++) {
      const a = recentSwings[s];
      const b = recentSwings[s + 1];
      if (a.type === 'H' && b.type === 'L' && a.price > 0 && a.idx >= i - params.baseLookback - 10) {
        const depth = ((a.price - b.price) / a.price) * 100;
        if (depth > 0) contractionDepthsPct.push(Number(depth.toFixed(2)));
      }
    }
    const hasProgressiveSwingContraction =
      contractionDepthsPct.length >= 2 &&
      contractionDepthsPct[contractionDepthsPct.length - 1] <
        contractionDepthsPct[contractionDepthsPct.length - 2] * 0.85;

    // Dynamic Pivot selection
    let pivotPrice = activePivotPrice;
    let pivotOriginIdx = activePivotOriginIdx;
    let pivotConfirmIdx = activePivotConfirmIdx;
    let pivotAgeBars = pivotOriginIdx !== null ? i - pivotOriginIdx : null;

    const pivotExpired = pivotAgeBars !== null && pivotAgeBars > params.maxPivotAge;
    if (pivotExpired) {
      pivotPrice = null;
      pivotOriginIdx = null;
      pivotConfirmIdx = null;
      pivotAgeBars = null;
    }

    // Optional highest-high fallback (strictly prior bars to avoid self-blocking)
    if (pivotPrice === null && params.useHighestFallback && i >= 20) {
      let maxH = -Infinity;
      let maxIdx = i - 1;
      for (let j = i - 20; j < i; j++) {
        if (high[j] > maxH) {
          maxH = high[j];
          maxIdx = j;
        }
      }
      if (Number.isFinite(maxH)) {
        pivotPrice = maxH;
        pivotOriginIdx = maxIdx;
        pivotConfirmIdx = maxIdx;
        pivotAgeBars = i - maxIdx;
      }
    }

    // 7-point Setup Score
    const sCond1 = baseDepthPct !== null && baseDepthPct <= params.maxBaseDepthPct;
    const sCond2 =
      range40Pct !== null && range20Pct !== null && range10Pct !== null && range40Pct > range20Pct && range20Pct > range10Pct;
    const sCond3 = range10Pct !== null && range10Pct <= params.maxFinalRangePct;
    const sCond4 = atrPctRatio !== null && atrPctRatio <= params.atrContractionRatio;
    const sCond5 = volDryUpRatio !== null && volDryUpRatio <= params.volDryUpRatio;
    const sCond6 =
      pivotPrice !== null && pivotPrice > 0 && c >= pivotPrice * (1 - params.nearPivotPct / 100) && c <= pivotPrice * (1 + params.maxChaseExtensionPct / 100);
    const ema50ExtPct = !isNa(e50) && e50 > 0 ? ((c - e50) / e50) * 100 : null;
    const sCond7 = ema50ExtPct !== null && ema50ExtPct >= 0 && ema50ExtPct <= params.maxEma50ExtensionPct;

    const setupScore = [sCond1, sCond2, sCond3, sCond4, sCond5, sCond6, sCond7].filter(Boolean).length;
    const rawVcpReady = trendScore >= 7 && setupScore >= 5 && pivotPrice !== null && c <= pivotPrice * (1 + params.idealExtensionPct / 100);

    const invalidationReasons: string[] = [];
    let effectivePivot = pivotPrice;
    let effectiveOriginIdx = pivotOriginIdx;
    let effectiveConfirmIdx = pivotConfirmIdx;
    let breakoutEvent = false;
    let vcpReady = rawVcpReady;

    if (mode === 'EXACT_SOURCE') {
      const prevClose = i > 0 ? close[i - 1] : c;
      breakoutEvent =
        pivotPrice !== null &&
        trendScore >= 7 &&
        setupScore >= 4 &&
        c > pivotPrice &&
        prevClose <= pivotPrice &&
        (breakoutVolMultiple ?? 0) >= params.breakoutVolRatio;
    } else {
      // ENHANCED_MULTI_TIMEFRAME: armed setup lifecycle + frozen pivot + dry-up before breakout + anti-chase
      if (armedSetup) {
        const ageSinceArm = i - armedBarIdx;
        if (ageSinceArm > params.maxPivotAge) {
          invalidationReasons.push(`Armed setup expired (${ageSinceArm} > ${params.maxPivotAge} bars)`);
          armedSetup = false;
          frozenPivotPrice = null;
        } else if (!isNa(e50) && c < e50 * 0.98) {
          invalidationReasons.push('Structural breakdown below EMA50 invalidated armed VCP setup');
          armedSetup = false;
          frozenPivotPrice = null;
        } else if (baseDepthPct !== null && baseDepthPct > params.maxBaseDepthPct * 1.15) {
          invalidationReasons.push(`Base depth expanded to ${baseDepthPct.toFixed(1)}% (> ${params.maxBaseDepthPct}%)`);
          armedSetup = false;
          frozenPivotPrice = null;
        }
      }

      // Arm setup when trend + base contraction + prior dry-up align (distinguishing genuine contraction)
      const structuralContractionOk = sCond2 && (contractionDepthsPct.length < 2 || hasProgressiveSwingContraction || sCond4);
      if (!armedSetup && rawVcpReady && structuralContractionOk && pivotPrice !== null) {
        armedSetup = true;
        armedBarIdx = i;
        frozenPivotPrice = pivotPrice;
        frozenPivotOriginIdx = pivotOriginIdx;
        frozenPivotConfirmIdx = pivotConfirmIdx;
        hadDryUpBeforeBreakout = sCond5 || (volDryUpRatio !== null && volDryUpRatio <= 0.85);
      }

      if (armedSetup && frozenPivotPrice !== null) {
        effectivePivot = frozenPivotPrice;
        effectiveOriginIdx = frozenPivotOriginIdx;
        effectiveConfirmIdx = frozenPivotConfirmIdx;
        if (sCond5) hadDryUpBeforeBreakout = true;

        const prevClose = i > 0 ? close[i - 1] : c;
        const extFromFrozenPct = ((c - frozenPivotPrice) / frozenPivotPrice) * 100;
        const volExpansionOk = (breakoutVolMultiple ?? 0) >= params.breakoutVolRatio;
        const notChased = extFromFrozenPct <= params.maxChaseExtensionPct;

        if (c > frozenPivotPrice && prevClose <= frozenPivotPrice) {
          if (volExpansionOk && notChased && trendScore >= 7) {
            breakoutEvent = true;
            armedSetup = false; // Consumed by breakout
          } else {
            if (!volExpansionOk) invalidationReasons.push(`Breakout volume ${(breakoutVolMultiple ?? 0).toFixed(2)}x < ${params.breakoutVolRatio}x`);
            if (!notChased) invalidationReasons.push(`Extended ${extFromFrozenPct.toFixed(1)}% above pivot (max ${params.maxChaseExtensionPct}%)`);
          }
        }
      }

      vcpReady = armedSetup || rawVcpReady;
    }

    if (breakoutEvent) {
      lastBreakoutIdx = i;
      lastBreakoutTs = barKey;
    }

    const entryExtensionPct =
      effectivePivot !== null && effectivePivot > 0 ? ((c - effectivePivot) / effectivePivot) * 100 : null;

    let phase: OatPhase = 'NOT_READY';
    if (breakoutEvent) {
      phase = 'BREAKOUT';
    } else if (
      (entryExtensionPct !== null && entryExtensionPct > params.maxChaseExtensionPct) ||
      (ema50ExtPct !== null && ema50ExtPct > params.maxEma50ExtensionPct)
    ) {
      phase = trendScore >= 6 ? 'EXTENDED' : 'NOT_READY';
    } else if (vcpReady) {
      phase = 'VCP_READY';
    } else if (trendScore >= 6 && sCond3 && sCond4) {
      phase = 'FINAL_CONTRACTION';
    } else if (trendScore >= 6 && (sCond2 || sCond4)) {
      phase = 'CONTRACTING';
    } else if (trendScore >= 6 && sCond1) {
      phase = 'BASE_FORMING';
    } else if (trendScore >= 6) {
      phase = 'TREND_ONLY';
    }

    const originCandle = effectiveOriginIdx !== null ? candles[effectiveOriginIdx] : null;
    const confirmCandle = effectiveConfirmIdx !== null ? candles[effectiveConfirmIdx] : null;

    series.push({
      sessionDate: candles[i].sessionDate,
      candleStart: candles[i].candleStart,
      ema50: e50,
      ema150: e150,
      ema200: e200,
      high52w: h52,
      low52w: l52,
      rsRatio: curRs,
      rsScore,
      rsQualified,
      trendScore,
      baseDepthPct,
      range40Pct,
      range20Pct,
      range10Pct,
      atrPctRatio,
      volDryUpRatio,
      breakoutVolMultiple,
      setupScore,
      pivotPrice: effectivePivot,
      pivotOriginTimestamp: originCandle ? (originCandle.candleStart ?? originCandle.sessionDate) : null,
      pivotConfirmationTimestamp: confirmCandle ? (confirmCandle.candleStart ?? confirmCandle.sessionDate) : null,
      pivotAgeBars: effectiveOriginIdx !== null ? i - effectiveOriginIdx : null,
      entryExtensionPct,
      ema50ExtensionPct: ema50ExtPct,
      vcpReady,
      breakoutEvent,
      phase,
      contractionDepthsPct,
      invalidationReasons,
    });
  }

  const latest = series[n - 1];
  const signalAge = lastBreakoutIdx >= 0 ? n - 1 - lastBreakoutIdx : null;

  // Also compute EXACT_SOURCE diagnostic on the same dataset when running in ENHANCED mode
  let exactDiagnostic: OatMinerviniOutput['exactDiagnostic'];
  if (mode === 'ENHANCED_MULTI_TIMEFRAME') {
    const ex = evaluateOatMinervini(candles, benchmarkCandles, params, {
      mode: 'EXACT_SOURCE',
      expectedTimeframe: expectedTf,
    });
    const exLast = ex.series[ex.series.length - 1];
    if (exLast) {
      exactDiagnostic = {
        trendScore: exLast.trendScore,
        rsScore: exLast.rsScore,
        setupScore: exLast.setupScore,
        phase: exLast.phase,
        vcpReady: exLast.vcpReady,
        breakoutEvent: exLast.breakoutEvent,
        pivotPrice: exLast.pivotPrice,
      };
    }
  }

  const conditions: V6ConditionCheck[] = [
    {
      name: 'Trend Template (8-point Minervini Stage 2)',
      passed: latest.trendScore >= 7,
      mode: 'BOTH',
      detail: `${latest.trendScore}/8 trend criteria passed`,
    },
    {
      name: `Relative Strength vs ${params.benchmarkSymbol} (${params.rsMode})`,
      passed: latest.rsRatio === null ? null : latest.rsQualified,
      mode: 'BOTH',
      detail:
        latest.rsRatio === null
          ? `Benchmark ${params.benchmarkSymbol} daily history missing`
          : `${latest.rsScore}/7 RS components (need >= ${rsMinRequired})`,
    },
    {
      name: `Base Depth <= ${params.maxBaseDepthPct}% (50d)`,
      passed: latest.baseDepthPct !== null ? latest.baseDepthPct <= params.maxBaseDepthPct : null,
      mode: 'BOTH',
      detail: latest.baseDepthPct !== null ? `Base depth ${latest.baseDepthPct.toFixed(1)}%` : 'Unavailable',
    },
    {
      name: '40/20/10-day Range Contraction',
      passed:
        latest.range40Pct !== null && latest.range20Pct !== null && latest.range10Pct !== null
          ? latest.range40Pct > latest.range20Pct && latest.range20Pct > latest.range10Pct
          : null,
      mode: 'BOTH',
      detail: `40d=${latest.range40Pct?.toFixed(1) ?? '—'}%, 20d=${latest.range20Pct?.toFixed(1) ?? '—'}%, 10d=${latest.range10Pct?.toFixed(1) ?? '—'}%`,
    },
    {
      name: `ATR14 Contraction (5d/20d <= ${params.atrContractionRatio})`,
      passed: latest.atrPctRatio !== null ? latest.atrPctRatio <= params.atrContractionRatio : null,
      mode: 'BOTH',
      detail: latest.atrPctRatio !== null ? `Ratio ${latest.atrPctRatio.toFixed(2)}` : 'Unavailable',
    },
    {
      name: `Volume Dry-Up (5d/50d <= ${params.volDryUpRatio})`,
      passed: latest.volDryUpRatio !== null ? latest.volDryUpRatio <= params.volDryUpRatio : null,
      mode: 'BOTH',
      detail: latest.volDryUpRatio !== null ? `Ratio ${latest.volDryUpRatio.toFixed(2)}` : 'Unavailable',
    },
    {
      name: 'Confirmed Dynamic Pivot (3L/3R)',
      passed: latest.pivotPrice !== null,
      mode: 'BOTH',
      detail:
        latest.pivotPrice !== null
          ? `Pivot ₹${latest.pivotPrice.toFixed(2)} (confirmed ${latest.pivotConfirmationTimestamp ?? '—'}, age ${latest.pivotAgeBars ?? 0}d)`
          : 'No valid pivot within max age',
    },
    {
      name: `Entry Extension <= ${params.maxChaseExtensionPct}%`,
      passed:
        latest.entryExtensionPct !== null ? latest.entryExtensionPct <= params.maxChaseExtensionPct : null,
      mode: mode === 'ENHANCED_MULTI_TIMEFRAME' ? 'ENHANCED' : 'BOTH',
      detail:
        latest.entryExtensionPct !== null
          ? `${latest.entryExtensionPct >= 0 ? '+' : ''}${latest.entryExtensionPct.toFixed(2)}% vs pivot`
          : 'No pivot',
    },
  ];

  const trendState: V6IndicatorResult['trendState'] =
    latest.trendScore >= 7 ? 'BULLISH' : latest.trendScore <= 2 ? 'BEARISH' : latest.trendScore >= 4 ? 'MIXED' : 'NEUTRAL';

  const phaseReadable: Record<OatPhase, string> = {
    NOT_READY: 'Not Ready',
    TREND_ONLY: 'Trend Only',
    BASE_FORMING: 'Base Forming',
    CONTRACTING: 'Contracting',
    FINAL_CONTRACTION: 'Final Contraction',
    VCP_READY: 'VCP Ready',
    BREAKOUT: 'VCP Breakout',
    EXTENDED: 'Extended',
  };

  const shortLabel = `OAT: ${phaseReadable[latest.phase]}, ${latest.trendScore}/8 Trend`;

  return {
    result: {
      indicatorId: 'OAT_MINERVINI',
      moduleCode: 'OAT',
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
      trendState,
      momentumState: latest.rsQualified ? `RS ${latest.rsScore}/7 Qualified` : `RS ${latest.rsScore}/7 Lagging`,
      setupState: latest.phase,
      freshEvent: latest.breakoutEvent ? 'VCP_BREAKOUT' : null,
      eventTimestamp: latest.breakoutEvent ? (lastCandle?.candleStart ?? lastCandle?.sessionDate ?? null) : lastBreakoutTs,
      confirmationTimestamp: latest.pivotConfirmationTimestamp,
      activeTradeState: null, // OAT is qualification & setup module, not a standalone executed trade
      lastHistoricalSignal: lastBreakoutTs ? 'VCP_BREAKOUT' : null,
      lastExitEvent: null,
      signalAge,
      dataQuality: latest.rsRatio === null ? 'BENCHMARK_MISSING' : 'FRESH',
      shortLabel,
      metrics: {
        trendScore: latest.trendScore,
        rsScore: latest.rsScore,
        rsQualified: latest.rsQualified,
        setupScore: latest.setupScore,
        phase: latest.phase,
        vcpReady: latest.vcpReady,
        breakoutEvent: latest.breakoutEvent,
        pivotPrice: latest.pivotPrice,
        pivotOriginTimestamp: latest.pivotOriginTimestamp,
        pivotConfirmationTimestamp: latest.pivotConfirmationTimestamp,
        pivotAgeBars: latest.pivotAgeBars,
        baseDepthPct: latest.baseDepthPct,
        range40Pct: latest.range40Pct,
        range20Pct: latest.range20Pct,
        range10Pct: latest.range10Pct,
        atrPctRatio: latest.atrPctRatio,
        volDryUpRatio: latest.volDryUpRatio,
        breakoutVolMultiple: latest.breakoutVolMultiple,
        entryExtensionPct: latest.entryExtensionPct,
        ema50ExtensionPct: latest.ema50ExtensionPct,
        hadDryUpBeforeBreakout,
        benchmarkSymbol: params.benchmarkSymbol,
      },
      conditions,
      reasons: [
        `Trend Template ${latest.trendScore}/8, RS ${latest.rsScore}/7 vs ${params.benchmarkSymbol}, Setup ${latest.setupScore}/7 (${phaseReadable[latest.phase]}).`,
      ],
      blockingConditions: latest.invalidationReasons,
      knownLimitations: [
        'RS score is an internal 7-factor benchmark metric, not an official IBD RS Rating.',
        'VCP Ready denotes setup qualification only, never an executed BUY.',
      ],
    },
    series,
    exactDiagnostic,
  };
}
