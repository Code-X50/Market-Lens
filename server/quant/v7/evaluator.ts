/**
 * MarketLens V7 — Shared Deterministic Early-Entry & Swing Evaluator.
 *
 * Used identically across scheduled 30M runs, manual "Sync & Scan", stock detail views,
 * and chronological replay / unit tests. The UI renders this output directly without
 * independently inferring signals from badge colors or scores.
 *
 * Strict separation:
 *   1. Six preserved source indicators computed unaltered on their native timeframes:
 *      - Weekly Mansfield RS (52w vs NIFTY500/NIFTY50)
 *      - Daily Swing Trader PRO v3.2 (historical lastSignal separate from active trade)
 *      - Daily OAT Minervini PRO v5 (trend count, base quality, contraction, breakout, extension)
 *      - Daily VCP Minervini v2 (vcpKriterium vs one-bar breakoutNow vs persistent inBreakout)
 *      - LuxAlgo S&R MTF (2H, 1D, 1W with right-side confirmation timestamps)
 *      - Chandelier Exit 2H (bullish state vs fresh reversal; exit logic independent of entries)
 *   2. V7 Decision Engine layered cleanly on top:
 *      - Strict causal filtering (`candleEnd <= now` / completed daily sessions)
 *      - Common leadership & structure filter
 *      - Overhead Pivot Resolution + Conflict Detection
 *      - Path A (Tight Base) & Path B (Pullback Watch) frozen setup plans (3-session NSE expiry)
 *      - Chronological 30M early reversal trigger strictly BELOW main resistance ("MarketLens early entry")
 *      - Never treats an active breakout (OAT breakout or persistent VCP inBreakout) as Preparing/Ready
 *      - Independent tracked/simulated position exit evaluation
 *      - 17-level deterministic status precedence + Trend Strength & Early Opportunity scoring
 */

import type {
  BenchmarkCandle,
  DailyCandle,
  MarketCandle,
  V6ResearchPosition,
} from '../../types.ts';
import { addNseTradingDays, getIstNowAt } from '../../jobs/calendar.ts';
import { atr, ema } from '../primitives/pine.ts';
import {
  aggregate30mToNse2h,
  aggregateBenchmarkDailyToWeekly,
  aggregateDailyToWeekly,
} from '../sessionMTF.ts';
import { DEFAULT_OAT_PARAMS, evaluateOatMinervini } from '../indicators/oatMinervini.ts';
import {
  DEFAULT_LUXALGO_SR_PARAMS,
  evaluateLuxAlgoSR,
  type StructuralZone,
} from '../indicators/luxalgoSR.ts';
import {
  evaluateChandelierExitV6,
  evaluateDailySwingProV6,
  evaluateMansfieldRsV6,
  evaluateVcpMinerviniV6,
} from '../indicators/v6Adapters.ts';
import {
  getDefaultV7SetupParams,
  roundDownToTick,
  roundUpToTick,
  V7_CONFIG,
  type V7SetupParams,
} from './config.ts';
import { buildSeparatedPriceSnapshot, evaluateV7Eligibility } from './coverage.ts';
import type {
  V7AlertCandidate,
  V7DashboardGroup,
  V7ImmutableEvent,
  V7PivotResolution,
  V7RiskCalculation,
  V7ScoreBreakdown,
  V7SetupPlan,
  V7SetupType,
  V7Status,
  V7SymbolEvaluation,
} from './types.ts';

export interface EvaluateV7SymbolInput {
  symbol: string;
  instrumentId: string;
  companyName?: string;
  exchange?: 'NSE' | 'BSE';
  sector?: string | null;
  candles1d: DailyCandle[];
  candles30m: MarketCandle[];
  benchmarkDaily: BenchmarkCandle[];
  benchmarkSymbol?: string;
  existingPlan?: V7SetupPlan | null;
  existingPosition?: (V6ResearchPosition & { isSimulation?: boolean }) | null;
  now?: Date;
  isCachedSnapshot?: boolean;
  isHistoricalHydration?: boolean;
  isReplayMode?: boolean;
  params?: Partial<V7SetupParams>;
  configVersion?: number;
  syncMeta?: {
    lastDailyAttemptAt?: string | null;
    lastDailySuccessAt?: string | null;
    lastDailyError?: string | null;
    last30mAttemptAt?: string | null;
    last30mSuccessAt?: string | null;
    last30mError?: string | null;
  };
}

const STATUS_PRECEDENCE: Record<V7Status, number> = {
  POSITION_EXIT_ALERT: 1,
  EARLY_ENTRY: 2,
  PREPARING: 3,
  FRESH_BREAKOUT: 4,
  BREAKOUT_RETEST: 5,
  BREAKOUT_TIME_UNVERIFIED: 6,
  POST_BREAKOUT: 7,
  RESISTANCE_TESTED: 8,
  POSITION_HOLD: 9,
  EXTENDED: 10,
  CONFLICTING_PIVOTS: 11,
  INVALIDATED: 12,
  EXPIRED: 13,
  DATA_BLOCKED: 14,
  BEARISH_TREND: 15,
  NEUTRAL: 16,
};

function mapStatusToGroup(status: V7Status): V7DashboardGroup {
  switch (status) {
    case 'EARLY_ENTRY':
      return 'EARLY_ENTRIES';
    case 'PREPARING':
      return 'PREPARING';
    case 'FRESH_BREAKOUT':
    case 'BREAKOUT_RETEST':
    case 'BREAKOUT_TIME_UNVERIFIED':
    case 'POST_BREAKOUT':
    case 'RESISTANCE_TESTED':
      return 'BREAKOUTS_AND_RETESTS';
    case 'POSITION_EXIT_ALERT':
    case 'POSITION_HOLD':
      return 'POSITIONS_AND_EXITS';
    default:
      return 'OTHER';
  }
}

function filterCausalCandles(args: {
  candles1d: DailyCandle[];
  candles30m: MarketCandle[];
  benchmarkDaily: BenchmarkCandle[];
  now: Date;
}): {
  daily: DailyCandle[];
  intraday30m: MarketCandle[];
  benchmark: BenchmarkCandle[];
} {
  const nowMs = args.now.getTime();
  const ist = getIstNowAt(args.now);
  const currentSessionDate = ist.date;
  const [istH, istM] = ist.timeHHMM.split(':').map(Number);
  const sessionCompleted = istH * 60 + istM >= 15 * 60 + 30;

  const daily = args.candles1d.filter((c) => {
    if (c.sessionDate < currentSessionDate) return true;
    if (c.sessionDate === currentSessionDate) return sessionCompleted;
    return false;
  });

  const benchmark = args.benchmarkDaily.filter((c) => {
    if (c.sessionDate < currentSessionDate) return true;
    if (c.sessionDate === currentSessionDate) return sessionCompleted;
    return false;
  });

  const intraday30m = args.candles30m.filter((c) => {
    const endMs = c.candleEnd
      ? new Date(c.candleEnd).getTime()
      : new Date(c.candleStart).getTime() + (c.durationMinutes ?? 30) * 60_000;
    return endMs <= nowMs;
  });

  return { daily, intraday30m, benchmark };
}

function resolveMainPivot(args: {
  currentPrice: number;
  oatPivot: number | null;
  oatPivotOrigin: string | null;
  oatPivotConf: string | null;
  vcpPivot: number | null;
  zones2h: StructuralZone[];
  zones1d: StructuralZone[];
  zones1w: StructuralZone[];
  nowIso: string;
  params: V7SetupParams;
}): V7PivotResolution {
  const {
    currentPrice,
    oatPivot,
    oatPivotOrigin,
    oatPivotConf,
    vcpPivot,
    zones2h,
    zones1d,
    zones1w,
    nowIso,
    params,
  } = args;

  const confirmedResistance = (zones: StructuralZone[], source: V7PivotResolution['pivotSource']) =>
    zones
      .filter(
        (z) =>
          z.zoneType === 'RESISTANCE' &&
          !z.invalidated &&
          !z.brokenOut &&
          z.priceLevel > currentPrice * 1.001 &&
          z.confirmationTimestamp <= nowIso
      )
      .sort((a, b) => a.priceLevel - b.priceLevel)
      .map((z) => ({
        price: z.priceLevel,
        source,
        originDate: z.originTimestamp,
        confDate: z.confirmationTimestamp,
      }));

  const candidates: Array<{
    price: number;
    source: V7PivotResolution['pivotSource'];
    originDate: string | null;
    confDate: string | null;
  }> = [];

  if (oatPivot && oatPivot > currentPrice * 1.001) {
    candidates.push({
      price: oatPivot,
      source: 'OAT_BASE_HIGH',
      originDate: oatPivotOrigin,
      confDate: oatPivotConf,
    });
  }
  if (vcpPivot && vcpPivot > currentPrice * 1.001) {
    candidates.push({
      price: vcpPivot,
      source: 'VCP_PIVOT',
      originDate: null,
      confDate: null,
    });
  }

  const r2h = confirmedResistance(zones2h, 'LUXALGO_2H')[0];
  const r1d = confirmedResistance(zones1d, 'LUXALGO_1D')[0];
  const r1w = confirmedResistance(zones1w, 'LUXALGO_1W')[0];
  if (r2h) candidates.push(r2h);
  if (r1d) candidates.push(r1d);
  if (r1w) candidates.push(r1w);

  if (candidates.length === 0) {
    return {
      mainPivot: null,
      pivotSource: 'NONE',
      pivotSourceDate: null,
      pivotConfirmationDate: null,
      nearestOverheadBarrier: null,
      nearestOverheadSource: null,
      nativeOatPivot: oatPivot,
      nativeVcpPivot: vcpPivot,
      hasUnresolvedConflict: false,
      conflictDetail: null,
    };
  }

  // Nearest structural overhead barrier (for room-left check)
  const sortedByPrice = [...candidates].sort((a, b) => a.price - b.price);
  const nearest = sortedByPrice[0];

  // Primary pivot prefers confirmed 2H/1D LuxAlgo or OAT base high depending on proximity
  let chosen = r2h ?? r1d ?? candidates.find((c) => c.source === 'OAT_BASE_HIGH') ?? nearest;
  if (r1d && r2h && r1d.price < r2h.price) {
    chosen = r1d;
  }

  // Check material conflict between native OAT pivot and VCP pivot when both are overhead
  let hasUnresolvedConflict = false;
  let conflictDetail: string | null = null;
  if (
    oatPivot &&
    vcpPivot &&
    oatPivot > currentPrice &&
    vcpPivot > currentPrice
  ) {
    const spreadPct = (Math.abs(oatPivot - vcpPivot) / Math.min(oatPivot, vcpPivot)) * 100;
    if (spreadPct > params.pivotConflictThresholdPct * 2.5) {
      hasUnresolvedConflict = true;
      conflictDetail = `OAT pivot (₹${oatPivot.toFixed(2)}) and VCP pivot (₹${vcpPivot.toFixed(2)}) diverge by ${spreadPct.toFixed(1)}%.`;
    }
  }

  return {
    mainPivot: roundUpToTick(chosen.price, params.nseTickSize),
    pivotSource: chosen.source,
    pivotSourceDate: chosen.originDate,
    pivotConfirmationDate: chosen.confDate,
    nearestOverheadBarrier: roundUpToTick(nearest.price, params.nseTickSize),
    nearestOverheadSource: nearest.source,
    nativeOatPivot: oatPivot,
    nativeVcpPivot: vcpPivot,
    hasUnresolvedConflict,
    conflictDetail,
  };
}

function findUnderlyingSupport(args: {
  currentPrice: number;
  zones2h: StructuralZone[];
  zones1d: StructuralZone[];
  ema21: number | null;
  sma50: number | null;
  nowIso: string;
}): { level: number | null; source: string | null } {
  const confirmed = [...args.zones2h, ...args.zones1d]
    .filter(
      (z) =>
        z.zoneType === 'SUPPORT' &&
        !z.invalidated &&
        z.priceLevel < args.currentPrice * 0.999 &&
        z.confirmationTimestamp <= args.nowIso
    )
    .sort((a, b) => b.priceLevel - a.priceLevel);

  if (confirmed.length > 0) {
    return {
      level: confirmed[0].priceLevel,
      source: `LUXALGO_${confirmed[0].timeframe.toUpperCase()}_SUPPORT`,
    };
  }
  if (args.ema21 && args.ema21 < args.currentPrice) {
    return { level: args.ema21, source: 'DAILY_EMA21' };
  }
  if (args.sma50 && args.sma50 < args.currentPrice) {
    return { level: args.sma50, source: 'DAILY_SMA50' };
  }
  return { level: null, source: null };
}

function computeSignalAgeLabel(signalTime: string | null, now: Date): string | null {
  if (!signalTime) return null;
  const ms = now.getTime() - new Date(signalTime).getTime();
  if (!Number.isFinite(ms) || ms < 0) return 'Just now';
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${Math.max(1, mins)}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

export function evaluateV7Symbol(input: EvaluateV7SymbolInput): V7SymbolEvaluation {
  const params: V7SetupParams = {
    ...getDefaultV7SetupParams(),
    ...(input.params ?? {}),
  };
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const ist = getIstNowAt(now);
  const symbol = input.symbol.trim().toUpperCase();
  const instrumentId = input.instrumentId || `NSE:${symbol}`;
  const benchmarkSymbol = input.benchmarkSymbol ?? V7_CONFIG.operationalBenchmark;
  const isCached = Boolean(input.isCachedSnapshot);
  const configVersion = input.configVersion ?? 1;

  // 1. Strict causal candle filtering (no lookahead!)
  const { daily, intraday30m, benchmark } = filterCausalCandles({
    candles1d: input.candles1d,
    candles30m: input.candles30m,
    benchmarkDaily: input.benchmarkDaily,
    now,
  });

  // 2. Canonical MTF aggregation (2H from NSE 09:15 30M buckets; 1W from 1D)
  const weekly = aggregateDailyToWeekly(daily);
  const benchWeekly = aggregateBenchmarkDailyToWeekly(benchmark);
  const candles2h = aggregate30mToNse2h(intraday30m).candles;

  // 3. Per-timeframe coverage diagnostics & eligibility
  const eligibility = evaluateV7Eligibility({
    symbol,
    instrumentId,
    candles1d: daily,
    candles1w: weekly,
    candles2h,
    candles30m: intraday30m,
    benchmarkDaily: benchmark,
    benchmarkWeekly: benchWeekly,
    now,
    isCachedSnapshot: isCached,
    isReplayMode: input.isReplayMode,
    syncMeta: input.syncMeta,
  });

  // 4. Separated daily vs intraday 30M price snapshot
  const price = buildSeparatedPriceSnapshot({
    candles1d: daily,
    candles30m: intraday30m,
    params,
  });

  // 5. Evaluate the 6 preserved source indicators on their native timeframes
  const mrsOut = evaluateMansfieldRsV6(weekly, benchWeekly, {
    benchmarkSymbol,
    smoothingLength: 52,
    timeframe: '1w',
    mode: 'EXACT_SOURCE',
  });
  const dspOut = evaluateDailySwingProV6(daily, {
    timeframe: '1d',
    mode: 'EXACT_SOURCE',
    deliveryOnly: true,
  });
  const oatOut = evaluateOatMinervini(
    daily,
    benchmark,
    { ...DEFAULT_OAT_PARAMS, benchmarkSymbol },
    { mode: 'EXACT_SOURCE', expectedTimeframe: '1d' }
  );
  const vcpOut = evaluateVcpMinerviniV6(daily, {
    timeframe: '1d',
    mode: 'EXACT_SOURCE',
  });
  const sr2hOut = evaluateLuxAlgoSR(candles2h, DEFAULT_LUXALGO_SR_PARAMS, {
    mode: 'ENHANCED_MULTI_TIMEFRAME',
    expectedTimeframe: '2h',
  });
  const sr1dOut = evaluateLuxAlgoSR(daily, DEFAULT_LUXALGO_SR_PARAMS, {
    mode: 'ENHANCED_MULTI_TIMEFRAME',
    expectedTimeframe: '1d',
  });
  const sr1wOut = evaluateLuxAlgoSR(weekly, DEFAULT_LUXALGO_SR_PARAMS, {
    mode: 'ENHANCED_MULTI_TIMEFRAME',
    expectedTimeframe: '1w',
  });
  const ce2hOut = evaluateChandelierExitV6(candles2h, {
    timeframe: '2h',
    mode: 'EXACT_SOURCE',
  });

  const rawModules = {
    mrs: mrsOut.result,
    dsp: dspOut.result,
    oat: oatOut.result,
    vcp: vcpOut.result,
    sr2h: sr2hOut.result,
    sr1d: sr1dOut.result,
    sr1w: sr1wOut.result,
    ce2h: ce2hOut.result,
  };

  const structuralZones: StructuralZone[] = [
    ...sr2hOut.zones,
    ...sr1dOut.zones,
    ...sr1wOut.zones,
  ];

  // Key indicator metrics extracted cleanly
  const currentPrice = price.displayPrice ?? 0;
  const oatTrendCount = Number(rawModules.oat.metrics.trendScore ?? 0);
  const oatPhase = String(rawModules.oat.metrics.phase ?? rawModules.oat.setupState ?? '');
  const oatBreakoutEvent = Boolean(rawModules.oat.metrics.breakoutEvent);
  const oatEma50ExtPct = Number(rawModules.oat.metrics.ema50ExtensionPct ?? 0);
  const oatRange10Pct = Number(rawModules.oat.metrics.range10Pct ?? 99);
  const oatVolDryUp = Number(rawModules.oat.metrics.volDryUpRatio ?? 99);
  const oatPivotRaw =
    typeof rawModules.oat.metrics.pivotPrice === 'number'
      ? Number(rawModules.oat.metrics.pivotPrice)
      : null;

  const vcpBreakoutNow = Boolean(rawModules.vcp.metrics.breakoutNow);
  const vcpInBreakout = Boolean(rawModules.vcp.metrics.inBreakout);
  const vcpPivotRaw =
    typeof rawModules.vcp.metrics.pivotResistance === 'number'
      ? Number(rawModules.vcp.metrics.pivotResistance)
      : null;
  const vcpActive = Boolean(rawModules.vcp.metrics.vcpActive || rawModules.vcp.metrics.vcpPotential);

  const mrsVal =
    typeof rawModules.mrs.metrics.mansfieldRs === 'number'
      ? Number(rawModules.mrs.metrics.mansfieldRs)
      : null;
  const mrsSlope =
    typeof rawModules.mrs.metrics.slope1 === 'number' ? Number(rawModules.mrs.metrics.slope1) : 0;

  const dspBullTrend = Boolean(rawModules.dsp.metrics.bullTrend);
  const dspBearTrend = Boolean(rawModules.dsp.metrics.bearTrend);
  const dspBullBase = Boolean(rawModules.dsp.metrics.bullBase);
  const dspBullPullback = Boolean(rawModules.dsp.metrics.bullPullback);
  const dspEma21 =
    typeof rawModules.dsp.metrics.ema21 === 'number' ? Number(rawModules.dsp.metrics.ema21) : null;
  const dspSma50 =
    typeof rawModules.dsp.metrics.sma50 === 'number' ? Number(rawModules.dsp.metrics.sma50) : null;
  const dspAtr14 =
    typeof rawModules.dsp.metrics.atr14 === 'number' ? Number(rawModules.dsp.metrics.atr14) : null;
  const dspAtrPct =
    typeof rawModules.dsp.metrics.atrPct === 'number' ? Number(rawModules.dsp.metrics.atrPct) : null;

  const ce2hBullish = rawModules.ce2h.trendState === 'BULLISH';
  const ce2hFreshBull =
    rawModules.ce2h.freshEvent === 'BUY' ||
    rawModules.ce2h.freshEvent === 'BULLISH_REVERSAL' ||
    rawModules.ce2h.setupState === 'FRESH_BULLISH_FLIP';
  const ce2hBearish = rawModules.ce2h.trendState === 'BEARISH';
  const ce2hLongStop =
    typeof rawModules.ce2h.metrics.longStop === 'number'
      ? Number(rawModules.ce2h.metrics.longStop)
      : null;

  // 6. Independent Position Exit Evaluation (decoupled from new-entry filters!)
  const position = input.existingPosition
    ? { ...input.existingPosition, isSimulation: Boolean(input.existingPosition.isSimulation) }
    : null;

  let positionExitSignal: V7SymbolEvaluation['positionExitSignal'] = null;
  if (
    position &&
    (position.status === 'ACTIVE_POSITION' ||
      position.status === 'HOLD' ||
      position.status === 'REDUCE')
  ) {
    const activeStop = position.trailingStop ?? position.initialStop ?? ce2hLongStop;
    let shouldExit = false;
    let exitReason: string | null = null;
    if (activeStop !== null && currentPrice > 0 && currentPrice <= activeStop) {
      shouldExit = true;
      exitReason = `Price (₹${currentPrice.toFixed(2)}) breached position stop (₹${activeStop.toFixed(2)}).`;
    } else if (ce2hBearish && rawModules.ce2h.isValid) {
      shouldExit = true;
      exitReason = `2H Chandelier Exit turned bearish while tracking open position.`;
    }
    positionExitSignal = {
      shouldExit,
      reason: exitReason,
      trailingStop: ce2hLongStop ?? position.trailingStop ?? position.initialStop ?? null,
    };
  }

  const reasons: string[] = [];
  const blockers: string[] = [...eligibility.blockingReasons];
  const events: V7ImmutableEvent[] = [];
  const alertCandidates: V7AlertCandidate[] = [];

  // 7. Pivot Resolution
  const pivotResolution =
    currentPrice > 0
      ? resolveMainPivot({
          currentPrice,
          oatPivot: oatPivotRaw,
          oatPivotOrigin:
            typeof rawModules.oat.metrics.pivotOriginTimestamp === 'string'
              ? String(rawModules.oat.metrics.pivotOriginTimestamp)
              : null,
          oatPivotConf:
            typeof rawModules.oat.metrics.pivotConfirmationTimestamp === 'string'
              ? String(rawModules.oat.metrics.pivotConfirmationTimestamp)
              : null,
          vcpPivot: vcpPivotRaw,
          zones2h: sr2hOut.zones,
          zones1d: sr1dOut.zones,
          zones1w: sr1wOut.zones,
          nowIso,
          params,
        })
      : {
          mainPivot: null,
          pivotSource: 'NONE' as const,
          pivotSourceDate: null,
          pivotConfirmationDate: null,
          nearestOverheadBarrier: null,
          nearestOverheadSource: null,
          nativeOatPivot: oatPivotRaw,
          nativeVcpPivot: vcpPivotRaw,
          hasUnresolvedConflict: false,
          conflictDetail: null,
        };

  // 8. Trend Strength Score (0-100)
  const trendComponents: V7ScoreBreakdown['trendComponents'] = [
    {
      label: 'OAT Trend Template',
      score: Math.round((Math.min(8, Math.max(0, oatTrendCount)) / 8) * 35),
      max: 35,
      detail: `${oatTrendCount}/8 OAT Minervini v5 trend rules`,
    },
    {
      label: 'Weekly Mansfield RS',
      score: mrsVal !== null && mrsVal > 0 ? (mrsSlope >= 0 ? 25 : 18) : 0,
      max: 25,
      detail:
        mrsVal !== null
          ? `MRS ${mrsVal >= 0 ? '+' : ''}${mrsVal.toFixed(2)} vs ${benchmarkSymbol}`
          : 'Unavailable',
    },
    {
      label: 'Daily Swing Trend',
      score: dspBullTrend ? 25 : 0,
      max: 25,
      detail: dspBullTrend ? 'Price > EMA21 > SMA50 > SMA200' : rawModules.dsp.shortLabel,
    },
    {
      label: '2H Chandelier Alignment',
      score: ce2hBullish ? 15 : 0,
      max: 15,
      detail: rawModules.ce2h.shortLabel,
    },
  ];
  const trendStrength = Number(
    Math.min(100, trendComponents.reduce((a, b) => a + b.score, 0)).toFixed(1)
  );

  // Short-circuit if DATA_BLOCKED (still emit position exit if open position & price available)
  if (!eligibility.watchEligible || currentPrice <= 0) {
    const status: V7Status = positionExitSignal?.shouldExit
      ? 'POSITION_EXIT_ALERT'
      : position
        ? 'POSITION_HOLD'
        : 'DATA_BLOCKED';

    if (positionExitSignal?.shouldExit && !isCached && !input.isHistoricalHydration) {
      alertCandidates.push({
        dedupeKey: `EXIT:${symbol}:${ist.date}`,
        symbol,
        alertType: 'POSITION_EXIT',
        title: `${symbol} — Position Exit Alert`,
        message: positionExitSignal.reason ?? 'Tracked position exit condition triggered.',
        eventTime: nowIso,
        price: currentPrice > 0 ? currentPrice : null,
        triggerPrice: null,
        resistancePrice: null,
        invalidationPrice: positionExitSignal.trailingStop,
      });
    }

    return {
      symbol,
      instrumentId,
      companyName: input.companyName ?? symbol,
      exchange: input.exchange ?? 'NSE',
      sector: input.sector ?? null,
      engineVersion: V7_CONFIG.engineVersion,
      configVersion,
      evaluatedAt: nowIso,
      benchmarkSymbol,
      status,
      dashboardGroup: mapStatusToGroup(status),
      setupType: 'NONE',
      setupLabel: status === 'DATA_BLOCKED' ? 'Data blocked' : 'Position active',
      triggerLabel: null,
      nextActionText:
        status === 'DATA_BLOCKED'
          ? blockers[0] ?? 'Backfill missing history in Settings'
          : positionExitSignal?.reason ?? 'Monitor open position',
      signalAgeLabel: null,
      signalTimestamp: null,
      eligibility,
      price,
      pivotResolution,
      activePlan: input.existingPlan ?? null,
      risk: {
        referenceEntry: null,
        nextTrigger: null,
        mainResistance: pivotResolution.mainPivot,
        invalidationLevel: null,
        riskPerShare: null,
        riskPct: null,
        roomToResistancePct: null,
        rewardToRisk: null,
        riskValid: false,
        riskNotes: blockers,
      },
      scores: {
        trendStrength,
        earlyOpportunityScore: 0,
        trendComponents,
        opportunityComponents: [],
      },
      rawModules,
      structuralZones,
      position,
      positionExitSignal,
      reasons,
      blockers,
      events,
      alertCandidates,
    };
  }

  // 9. Detect active/recent breakouts & retests BEFORE early-entry qualification
  // Never treat an active breakout (OAT breakout or persistent VCP inBreakout) as Preparing/Ready!
  const recent2hBreakout = sr2hOut.events.find(
    (e) => e.eventType === 'BULLISH_BREAKOUT' && e.confirmationTimestamp <= nowIso
  );
  const recent2hRetest = sr2hOut.events.find(
    (e) => e.eventType === 'BULLISH_RETEST' && e.confirmationTimestamp <= nowIso
  );
  const last1dDate = daily[daily.length - 1]?.sessionDate ?? ist.date;

  const isFreshBreakoutToday =
    oatBreakoutEvent ||
    vcpBreakoutNow ||
    (recent2hBreakout !== undefined && recent2hBreakout.confirmationTimestamp.slice(0, 10) === last1dDate);

  const isActivePersistentBreakout = oatPhase === 'BREAKOUT' || vcpInBreakout;

  // Check if a daily breakout occurred on a session where we lack 30M intraday confirmation
  const breakoutTimeUnverified =
    isFreshBreakoutToday &&
    (!eligibility.triggerEligible || intraday30m.every((c) => c.sessionDate !== last1dDate));

  // 10. Manage existing frozen V7 Setup Plan (expiry, invalidation, 30M early trigger)
  let activePlan: V7SetupPlan | null = input.existingPlan ? { ...input.existingPlan } : null;
  let status: V7Status = 'NEUTRAL';
  let setupType: V7SetupType = 'NONE';
  let setupLabel = 'No active setup';
  let triggerLabel: string | null = null;
  let nextActionText = 'Waiting for base contraction or pullback to support';
  let signalTimestamp: string | null = null;

  // Compute daily ATR & EMA21 locally for fallback / Path B checkLevel consistency
  const dCloses = daily.map((c) => c.close);
  const dHighs = daily.map((c) => c.high);
  const dLows = daily.map((c) => c.low);
  const dAtr14 = atr(dHighs, dLows, dCloses, 14);
  const dEma21 = ema(dCloses, 21);
  const lastDIdx = daily.length - 1;
  const rawAtrVal = dAtr14[lastDIdx];
  const rawEmaVal = dEma21[lastDIdx];
  const refAtr14: number =
    dspAtr14 ?? (typeof rawAtrVal === 'number' && Number.isFinite(rawAtrVal) ? rawAtrVal : currentPrice * 0.02);
  const refEma21: number =
    dspEma21 ?? (typeof rawEmaVal === 'number' && Number.isFinite(rawEmaVal) ? rawEmaVal : currentPrice);

  // Check existing plan lifecycle first
  if (activePlan && activePlan.status === 'ACTIVE') {
    if (ist.date > activePlan.expiresAfterSession) {
      activePlan.status = 'EXPIRED';
      status = 'EXPIRED';
      setupLabel = 'Setup expired';
      nextActionText = `Frozen setup expired after ${params.setupExpirySessions} NSE sessions.`;
      reasons.push(nextActionText);
      events.push({
        eventKey: `EXPIRED:${symbol}:${activePlan.id}`,
        symbol,
        eventType: 'SETUP_EXPIRED',
        eventTime: nowIso,
        sessionDate: ist.date,
        candleTimestamp: price.displayPriceTimestamp,
        price: currentPrice,
        summary: nextActionText,
        details: { planId: activePlan.id },
      });
    } else if (currentPrice <= activePlan.invalidationLevel) {
      activePlan.status = 'INVALIDATED';
      activePlan.invalidationReason = `Price (₹${currentPrice.toFixed(2)}) closed at or below invalidation ₹${activePlan.invalidationLevel.toFixed(2)}.`;
      status = 'INVALIDATED';
      setupLabel = 'Setup invalidated';
      nextActionText = activePlan.invalidationReason;
      reasons.push(activePlan.invalidationReason);
      events.push({
        eventKey: `INV:${symbol}:${activePlan.id}`,
        symbol,
        eventType: 'SETUP_INVALIDATED',
        eventTime: nowIso,
        sessionDate: ist.date,
        candleTimestamp: price.displayPriceTimestamp,
        price: currentPrice,
        summary: activePlan.invalidationReason,
        details: { planId: activePlan.id, invalidation: activePlan.invalidationLevel },
      });
    } else if (currentPrice >= activePlan.mainPivot) {
      activePlan.status = 'SUPERSEDED';
      status = 'RESISTANCE_TESTED';
      setupLabel = 'Resistance reached';
      nextActionText = `Price (₹${currentPrice.toFixed(2)}) already reached main resistance ₹${activePlan.mainPivot.toFixed(2)}.`;
      reasons.push(nextActionText);
    }
  }

  // Evaluate 30M early reversal trigger on ACTIVE frozen plan
  const latest30m = intraday30m.length > 0 ? intraday30m[intraday30m.length - 1] : null;
  if (activePlan && activePlan.status === 'ACTIVE' && latest30m && eligibility.triggerEligible) {
    const barRange = Math.max(1e-6, latest30m.high - latest30m.low);
    const closePos = (latest30m.close - latest30m.low) / barRange;
    const recentVols = intraday30m.slice(-21, -1).map((c) => c.volume).filter((v) => v > 0);
    const avgVol20 =
      recentVols.length > 0 ? recentVols.reduce((a, b) => a + b, 0) / recentVols.length : 0;
    const volMultiple = avgVol20 > 0 ? latest30m.volume / avgVol20 : 1;

    const crossedTrigger = latest30m.close >= activePlan.nextTriggerLevel;
    const notChased =
      ((latest30m.close - activePlan.nextTriggerLevel) / activePlan.nextTriggerLevel) * 100 <=
      params.triggerMaxDistanceAboveTriggerPct;
    const roomLeftPct =
      ((activePlan.mainPivot - latest30m.close) / latest30m.close) * 100;
    const stillBelowResistance = roomLeftPct >= params.triggerMinRoomLeftPct;
    const ceOk = !params.require2hCeBullishForTrigger || ce2hBullish;
    const strongClose = closePos >= params.triggerMinClosePositionInBar;
    const volOk = volMultiple >= params.triggerMinVolMultiple;

    if (
      crossedTrigger &&
      notChased &&
      stillBelowResistance &&
      ceOk &&
      strongClose &&
      volOk &&
      !isActivePersistentBreakout &&
      !isFreshBreakoutToday
    ) {
      activePlan.status = 'TRIGGERED';
      activePlan.triggeredAt = latest30m.candleEnd ?? latest30m.candleStart;
      activePlan.triggeredPrice = latest30m.close;
      activePlan.triggerCandleStart = latest30m.candleStart;
      status = 'EARLY_ENTRY';
      setupType = activePlan.setupType;
      setupLabel = activePlan.setupType === 'TIGHT_BASE' ? 'Tight base early reversal' : 'Pullback early reversal';
      triggerLabel = 'MarketLens early entry';
      signalTimestamp = activePlan.triggeredAt;
      nextActionText = `30M close ₹${latest30m.close.toFixed(2)} cleared trigger ₹${activePlan.nextTriggerLevel.toFixed(2)} with ${roomLeftPct.toFixed(1)}% room to ₹${activePlan.mainPivot.toFixed(2)}.`;
      reasons.push(
        `MarketLens early entry triggered on completed 30M bar (${latest30m.candleStart}).`,
        `Close position ${(closePos * 100).toFixed(0)}% of bar range, volume ${volMultiple.toFixed(2)}x 20-bar 30M avg.`,
        `Main resistance ₹${activePlan.mainPivot.toFixed(2)} (${roomLeftPct.toFixed(1)}% room), invalidation ₹${activePlan.invalidationLevel.toFixed(2)}.`
      );
      events.push({
        eventKey: `EARLY_ENTRY:${symbol}:${activePlan.id}:${latest30m.candleStart}`,
        symbol,
        eventType: 'EARLY_ENTRY_TRIGGERED',
        eventTime: activePlan.triggeredAt,
        sessionDate: latest30m.sessionDate,
        candleTimestamp: latest30m.candleStart,
        price: latest30m.close,
        summary: nextActionText,
        details: {
          planId: activePlan.id,
          setupType: activePlan.setupType,
          triggerLevel: activePlan.nextTriggerLevel,
          mainPivot: activePlan.mainPivot,
          invalidation: activePlan.invalidationLevel,
          roomLeftPct: Number(roomLeftPct.toFixed(2)),
        },
      });
      if (!isCached && !input.isHistoricalHydration) {
        alertCandidates.push({
          dedupeKey: `EARLY:${symbol}:${activePlan.id}`,
          symbol,
          alertType: 'MARKETLENS_EARLY_ENTRY',
          title: `${symbol} — MarketLens early entry`,
          message: nextActionText,
          eventTime: activePlan.triggeredAt,
          price: latest30m.close,
          triggerPrice: activePlan.nextTriggerLevel,
          resistancePrice: activePlan.mainPivot,
          invalidationPrice: activePlan.invalidationLevel,
        });
      }
    }
  }

  // 11. If not already triggered/invalidated/expired, classify current state
  if (status === 'NEUTRAL') {
    if (isFreshBreakoutToday) {
      status = breakoutTimeUnverified ? 'BREAKOUT_TIME_UNVERIFIED' : 'FRESH_BREAKOUT';
      setupType = 'BREAKOUT';
      setupLabel = breakoutTimeUnverified ? 'Breakout (intraday time unverified)' : 'Fresh breakout';
      signalTimestamp = price.displayPriceTimestamp;
      nextActionText = breakoutTimeUnverified
        ? 'Daily breakout detected; 30M session bars unavailable to verify exact trigger slot.'
        : 'Breakout already occurred; watch for low-volume retest of broken pivot.';
      reasons.push(nextActionText);
    } else if (recent2hRetest && recent2hRetest.confirmationTimestamp.slice(0, 10) >= last1dDate) {
      status = 'BREAKOUT_RETEST';
      setupType = 'RETEST';
      setupLabel = 'Breakout retest';
      signalTimestamp = recent2hRetest.confirmationTimestamp;
      nextActionText = `Retesting prior broken resistance near ₹${recent2hRetest.priceLevel.toFixed(2)}.`;
      reasons.push(nextActionText);
    } else if (oatEma50ExtPct > params.maxEma50ExtensionPct || oatPhase === 'EXTENDED') {
      status = 'EXTENDED';
      setupLabel = 'Extended above EMA50';
      nextActionText = `Extended ${oatEma50ExtPct.toFixed(1)}% above EMA50 (limit ${params.maxEma50ExtensionPct}%).`;
      reasons.push(nextActionText);
    } else if (isActivePersistentBreakout) {
      status = 'POST_BREAKOUT';
      setupType = 'NONE';
      setupLabel = 'Post-breakout (already active)';
      nextActionText = vcpInBreakout
        ? `VCP v2 breakout already active from ₹${vcpPivotRaw?.toFixed(2) ?? 'prior pivot'} — not an early entry.`
        : 'OAT breakout already active — do not chase as a fresh early entry.';
      reasons.push(nextActionText);
    } else if (pivotResolution.hasUnresolvedConflict) {
      status = 'CONFLICTING_PIVOTS';
      setupLabel = 'Conflicting pivots';
      nextActionText = pivotResolution.conflictDetail ?? 'Conflicting overhead resistance pivots.';
      reasons.push(nextActionText);
    } else if (dspBearTrend && oatTrendCount < 4) {
      status = 'BEARISH_TREND';
      setupLabel = 'Bearish daily trend';
      nextActionText = 'Daily trend bearish; excluded from long early-entry candidates.';
    } else {
      // Common Leadership & Trend Filter for Preparing (Path A or Path B)
      const commonTrendOk = oatTrendCount >= params.minOatTrendCount && dspBullTrend;
      const commonMrsOk = !params.requireWeeklyMrsPositive || (mrsVal !== null && mrsVal > 0);
      const commonVolOk = dspAtrPct === null || dspAtrPct <= params.maxDailyAtrPct;
      const mainPivot = pivotResolution.mainPivot;

      if (commonTrendOk && commonMrsOk && commonVolOk && mainPivot && mainPivot > currentPrice) {
        const distToPivotPct = ((mainPivot - currentPrice) / currentPrice) * 100;
        const support = findUnderlyingSupport({
          currentPrice,
          zones2h: sr2hOut.zones,
          zones1d: sr1dOut.zones,
          ema21: refEma21,
          sma50: dspSma50,
          nowIso,
        });

        // Path A: Tight Base below main resistance
        const pathAOk =
          distToPivotPct <= params.tightBaseMaxDistanceToPivotPct &&
          distToPivotPct >= params.tightBaseMinRoomToPivotPct &&
          (oatRange10Pct <= params.tightBaseMaxRange10Pct || vcpActive || dspBullBase) &&
          oatVolDryUp <= params.tightBaseMaxVolDryUpRatio;

        // Path B: Pullback Watch to EMA21 or confirmed support (using latestLevel & refAtr14 on lastDIdx)
        const latestLevel = currentPrice;
        const distFromEma21Atr =
          refAtr14 > 0 ? Math.abs(latestLevel - refEma21) / refAtr14 : 99;
        const distFromSupportAtr =
          support.level && refAtr14 > 0
            ? Math.abs(latestLevel - support.level) / refAtr14
            : 99;
        const pathBOk =
          distToPivotPct <= params.pullbackMaxDistanceBelowPivotPct &&
          distToPivotPct >= params.pullbackMinRoomToPivotPct &&
          (dspBullPullback ||
            distFromEma21Atr <= params.pullbackMaxAtrFromEma21 ||
            distFromSupportAtr <= params.pullbackMinSupportProximityAtr);

        if (pathAOk || pathBOk) {
          const chosenType: 'TIGHT_BASE' | 'PULLBACK' = pathAOk ? 'TIGHT_BASE' : 'PULLBACK';
          const recentLow3 = Math.min(...daily.slice(-3).map((c) => c.low));
          const rawInvalidation = Math.min(
            support.level ?? recentLow3,
            recentLow3
          ) - refAtr14 * params.stopBufferAtrMultiple;
          const invalidationLevel = roundDownToTick(
            Math.max(currentPrice * (1 - params.maxRiskPct / 100), rawInvalidation),
            params.nseTickSize
          );

          // Next trigger: above recent 30M swing high (or 2-bar high) while remaining strictly below mainPivot
          const recent30mHigh =
            intraday30m.length >= 3
              ? Math.max(...intraday30m.slice(-4).map((c) => c.high))
              : daily[lastDIdx].high;
          const rawTrigger = Math.min(
            Math.max(currentPrice * 1.0025, recent30mHigh),
            mainPivot * 0.992
          );
          const nextTriggerLevel = roundUpToTick(rawTrigger, params.nseTickSize);

          const riskPerShare = Math.max(0.05, nextTriggerLevel - invalidationLevel);
          const riskPct = (riskPerShare / nextTriggerLevel) * 100;
          const roomPct = ((mainPivot - nextTriggerLevel) / nextTriggerLevel) * 100;
          const rr = (mainPivot - nextTriggerLevel) / riskPerShare;

          if (riskPct <= params.maxRiskPct && roomPct >= params.triggerMinRoomLeftPct) {
            if (!activePlan || activePlan.status !== 'ACTIVE') {
              const expiresAfter = addNseTradingDays(ist.date, params.setupExpirySessions);
              activePlan = {
                id: `${symbol}:${chosenType}:${ist.date}`,
                symbol,
                setupType: chosenType,
                status: 'ACTIVE',
                createdAt: nowIso,
                createdSessionDate: ist.date,
                expiresAfterSession: expiresAfter,
                sessionsRemaining: params.setupExpirySessions,
                nextTriggerLevel,
                mainPivot,
                pivotSource: pivotResolution.pivotSource,
                invalidationLevel,
                supportReference: support.level ? roundDownToTick(support.level, params.nseTickSize) : null,
                supportSource: support.source,
                roomToResistancePct: Number(roomPct.toFixed(2)),
                rewardToRisk: Number(rr.toFixed(2)),
                triggeredAt: null,
                triggeredPrice: null,
                triggerCandleStart: null,
                invalidationReason: null,
              };
              events.push({
                eventKey: `WATCH:${activePlan.id}`,
                symbol,
                eventType: 'WATCH_CREATED',
                eventTime: nowIso,
                sessionDate: ist.date,
                candleTimestamp: price.displayPriceTimestamp,
                price: currentPrice,
                summary: `${chosenType === 'TIGHT_BASE' ? 'Tight base' : 'Pullback'} watch created below ₹${mainPivot.toFixed(2)} (trigger ₹${nextTriggerLevel.toFixed(2)}, invalidation ₹${invalidationLevel.toFixed(2)}).`,
                details: {
                  setupType: chosenType,
                  nextTriggerLevel,
                  mainPivot,
                  invalidationLevel,
                  roomPct: Number(roomPct.toFixed(2)),
                },
              });
            }

            status = 'PREPARING';
            setupType = activePlan.setupType;
            setupLabel = activePlan.setupType === 'TIGHT_BASE' ? 'Tight base' : 'Pullback watch';
            signalTimestamp = activePlan.createdAt;
            nextActionText = `30M close >= ₹${activePlan.nextTriggerLevel.toFixed(2)} (below ₹${activePlan.mainPivot.toFixed(2)} resistance)${!ce2hBullish && params.require2hCeBullishForTrigger ? ' + 2H CE bullish' : ''}`;
            reasons.push(
              `${setupLabel}: OAT ${oatTrendCount}/8 trend, Weekly MRS +${mrsVal?.toFixed(1) ?? '—'} vs ${benchmarkSymbol}.`,
              `Trigger ₹${activePlan.nextTriggerLevel.toFixed(2)} with ${activePlan.roomToResistancePct?.toFixed(1) ?? roomPct.toFixed(1)}% room to ₹${activePlan.mainPivot.toFixed(2)} (${activePlan.pivotSource}).`,
              `Invalidation ₹${activePlan.invalidationLevel.toFixed(2)} (risk ${riskPct.toFixed(1)}%, R:R ${rr.toFixed(2)}x).`
            );
          } else {
            reasons.push(
              `Candidate below ₹${mainPivot.toFixed(2)} skipped: risk ${riskPct.toFixed(1)}% or room ${roomPct.toFixed(1)}% outside limits.`
            );
          }
        }
      }
    }
  }

  // Override with Position Exit Alert or Position Hold if tracking an open position
  if (positionExitSignal?.shouldExit) {
    status = 'POSITION_EXIT_ALERT';
    setupLabel = 'Position exit alert';
    nextActionText = positionExitSignal.reason ?? 'Exit condition met for tracked position.';
    if (!isCached && !input.isHistoricalHydration) {
      alertCandidates.push({
        dedupeKey: `EXIT:${symbol}:${ist.date}`,
        symbol,
        alertType: 'POSITION_EXIT',
        title: `${symbol} — Position Exit Alert`,
        message: nextActionText,
        eventTime: nowIso,
        price: currentPrice,
        triggerPrice: null,
        resistancePrice: pivotResolution.mainPivot,
        invalidationPrice: positionExitSignal.trailingStop,
      });
    }
  } else if (position && status === 'NEUTRAL') {
    status = 'POSITION_HOLD';
    setupLabel = position.isSimulation ? 'Simulated position' : 'Open position';
    nextActionText = positionExitSignal?.trailingStop
      ? `Hold above trailing stop ₹${positionExitSignal.trailingStop.toFixed(2)}`
      : 'Hold tracked position';
  }

  // 12. Build Risk Calculation & Early Opportunity Score (0-100)
  const refEntry = activePlan?.triggeredPrice ?? activePlan?.nextTriggerLevel ?? currentPrice;
  const mainResistance = activePlan?.mainPivot ?? pivotResolution.mainPivot;
  const invalidationLevel = activePlan?.invalidationLevel ?? positionExitSignal?.trailingStop ?? null;
  const riskPerShare =
    refEntry && invalidationLevel && refEntry > invalidationLevel
      ? Number((refEntry - invalidationLevel).toFixed(2))
      : null;
  const riskPct =
    riskPerShare && refEntry ? Number(((riskPerShare / refEntry) * 100).toFixed(2)) : null;
  const roomToResistancePct =
    mainResistance && refEntry && mainResistance > refEntry
      ? Number((((mainResistance - refEntry) / refEntry) * 100).toFixed(2))
      : null;
  const rewardToRisk =
    mainResistance && refEntry && riskPerShare && riskPerShare > 0
      ? Number(((mainResistance - refEntry) / riskPerShare).toFixed(2))
      : null;

  const riskValid =
    riskPct !== null &&
    riskPct <= params.maxRiskPct &&
    (rewardToRisk === null || rewardToRisk >= params.minRewardToRisk);

  const risk: V7RiskCalculation = {
    referenceEntry: refEntry ? Number(refEntry.toFixed(2)) : null,
    nextTrigger: activePlan?.nextTriggerLevel ?? null,
    mainResistance,
    invalidationLevel,
    riskPerShare,
    riskPct,
    roomToResistancePct,
    rewardToRisk,
    riskValid,
    riskNotes: [],
  };

  const opportunityComponents: V7ScoreBreakdown['opportunityComponents'] = [
    {
      label: 'Trend & Leadership',
      score: Math.round((trendStrength / 100) * 35),
      max: 35,
      detail: `Trend Strength ${trendStrength}/100`,
    },
    {
      label: 'Base / Pullback Geometry',
      score:
        status === 'EARLY_ENTRY' || status === 'PREPARING'
          ? Math.min(25, Math.round((oatRange10Pct <= 6 ? 15 : 10) + (oatVolDryUp <= 0.9 ? 10 : 6)))
          : 0,
      max: 25,
      detail: `10d range ${Number.isFinite(oatRange10Pct) ? oatRange10Pct.toFixed(1) : '—'}%, vol dry-up ${Number.isFinite(oatVolDryUp) ? oatVolDryUp.toFixed(2) : '—'}`,
    },
    {
      label: 'Room to Resistance & R:R',
      score:
        roomToResistancePct !== null && rewardToRisk !== null
          ? Math.min(25, Math.round(Math.min(15, roomToResistancePct * 3) + Math.min(10, rewardToRisk * 4)))
          : 0,
      max: 25,
      detail:
        roomToResistancePct !== null
          ? `${roomToResistancePct.toFixed(1)}% room, R:R ${rewardToRisk?.toFixed(2) ?? '—'}x`
          : 'No overhead pivot room',
    },
    {
      label: 'Intraday 2H/30M Timing',
      score:
        status === 'EARLY_ENTRY'
          ? 15
          : ce2hFreshBull
            ? 12
            : ce2hBullish
              ? 8
              : 0,
      max: 15,
      detail: rawModules.ce2h.shortLabel,
    },
  ];

  const earlyOpportunityScore =
    status === 'EARLY_ENTRY' || status === 'PREPARING'
      ? Number(
          Math.min(100, opportunityComponents.reduce((a, b) => a + b.score, 0)).toFixed(1)
        )
      : Number(Math.min(45, (trendStrength / 100) * 35).toFixed(1));

  return {
    symbol,
    instrumentId,
    companyName: input.companyName ?? symbol,
    exchange: input.exchange ?? 'NSE',
    sector: input.sector ?? null,
    engineVersion: V7_CONFIG.engineVersion,
    configVersion,
    evaluatedAt: nowIso,
    benchmarkSymbol,
    status,
    dashboardGroup: mapStatusToGroup(status),
    setupType,
    setupLabel,
    triggerLabel,
    nextActionText,
    signalAgeLabel: computeSignalAgeLabel(signalTimestamp, now),
    signalTimestamp,
    eligibility,
    price,
    pivotResolution,
    activePlan,
    risk,
    scores: {
      trendStrength,
      earlyOpportunityScore,
      trendComponents,
      opportunityComponents,
    },
    rawModules,
    structuralZones,
    position,
    positionExitSignal,
    reasons,
    blockers,
    events,
    alertCandidates,
  };
}

export function sortV7Evaluations(items: V7SymbolEvaluation[]): V7SymbolEvaluation[] {
  return [...items].sort((a, b) => {
    const pDiff = (STATUS_PRECEDENCE[a.status] ?? 99) - (STATUS_PRECEDENCE[b.status] ?? 99);
    if (pDiff !== 0) return pDiff;
    const scoreDiff = b.scores.earlyOpportunityScore - a.scores.earlyOpportunityScore;
    if (Math.abs(scoreDiff) > 0.01) return scoreDiff;
    const trendDiff = b.scores.trendStrength - a.scores.trendStrength;
    if (Math.abs(trendDiff) > 0.01) return trendDiff;
    return a.symbol.localeCompare(b.symbol);
  });
}
