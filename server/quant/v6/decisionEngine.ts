/**
 * MarketLens V6 — Staged Multi-Timeframe Decision Engine & Explainable 6-Group Scoring
 *
 * Implements Stages A through G strictly without Squeeze Momentum and without indicator double-counting:
 *   Stage A: Authoritative Data & Freshness Gate
 *   Stage B: Primary Trend & Market Leadership Filter (DSP 1D + OAT 1D + Weekly Mansfield RS)
 *   Stage C: Setup & Consolidation Quality Filter (OAT VCP + VCP v2 + LuxAlgo S&R)
 *   Stage D: Structural Overhead Resistance & Clearance Check (LuxAlgo 2H/1D/1W)
 *   Stage E: Entry Trigger & Confirmation (6 explicit setup categories)
 *   Stage F: Trade Risk Plan & Extension Validation
 *   Stage G: Explainable 6-Group Scoring (100 pts total, zero double-counting)
 *
 * Delivery-First Default:
 *   NSE cash equities default to delivery swing research (long-focused); bearish setups are
 *   classified as BEARISH_WATCH / AVOID with an explicit note rather than automated short entries.
 */

import type {
  DailyCandle,
  Timeframe,
  V6CalculationMode,
  V6IndicatorResult,
  V6OpportunityClassification,
  V6ResearchPosition,
  V6RiskPlan,
  V6ScoreComponent,
  V6StockDecisionRecord,
} from '../../types.ts';
import { V6_CONFIG } from '../../config/market.ts';
import {
  type TimeframeFreshnessReport,
} from '../../validation/freshness.ts';
import type { StructuralZone } from '../indicators/luxalgoSR.ts';
import { evaluatePositionLifecycle, type LifecycleTransitionOutput } from './lifecycle.ts';

export interface V6DecisionEngineInput {
  scanJobId: string;
  evaluatedAt: string;
  calculationMode: V6CalculationMode;
  isHistoricalSnapshot: boolean;
  instrument: {
    id: string;
    symbol: string;
    companyName: string;
    exchange: string;
    sector: string | null;
  };
  latestDailyCandle: DailyCandle | null;
  prevDailyCandle: DailyCandle | null;
  latestIntradayCandle: DailyCandle | null;
  timeframeFreshness: Record<string, TimeframeFreshnessReport>;
  modules: {
    dsp: V6IndicatorResult;
    dspTactical30m?: V6IndicatorResult | null;
    dspTactical2h?: V6IndicatorResult | null;
    oat: V6IndicatorResult;
    sr: V6IndicatorResult;
    srDaily?: V6IndicatorResult | null;
    srWeekly?: V6IndicatorResult | null;
    mrs: V6IndicatorResult;
    ce: V6IndicatorResult;
    vcp: V6IndicatorResult;
  };
  structuralZones: {
    nearestOverhead2h: StructuralZone | null;
    nearestSupport2h: StructuralZone | null;
    nearestOverheadDaily: StructuralZone | null;
    nearestSupportDaily: StructuralZone | null;
    nearestOverheadWeekly: StructuralZone | null;
  };
  existingPosition: V6ResearchPosition | null;
  parityVerificationStatus?: string;
}

export interface V6DecisionEngineOutput {
  record: V6StockDecisionRecord;
  lifecycle: LifecycleTransitionOutput;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

function pickNearestOverhead(
  price: number,
  zones: Array<StructuralZone | null>
): StructuralZone | null {
  let best: StructuralZone | null = null;
  for (const z of zones) {
    if (!z || z.invalidated || z.priceLevel <= price) continue;
    if (!best || z.priceLevel < best.priceLevel) {
      best = z;
    }
  }
  return best;
}

function pickNearestSupport(
  price: number,
  zones: Array<StructuralZone | null>
): StructuralZone | null {
  let best: StructuralZone | null = null;
  for (const z of zones) {
    if (!z || z.invalidated || z.priceLevel >= price) continue;
    if (!best || z.priceLevel > best.priceLevel) {
      best = z;
    }
  }
  return best;
}

export function evaluateV6StockDecision(input: V6DecisionEngineInput): V6DecisionEngineOutput {
  const {
    scanJobId,
    evaluatedAt,
    calculationMode,
    isHistoricalSnapshot,
    instrument,
    latestDailyCandle,
    prevDailyCandle,
    latestIntradayCandle,
    timeframeFreshness,
    modules,
    structuralZones,
    existingPosition,
    parityVerificationStatus = 'NOT_YET_VERIFIED',
  } = input;

  const latestPrice = latestIntradayCandle?.close ?? latestDailyCandle?.close ?? null;
  const latestLow = latestIntradayCandle?.low ?? latestDailyCandle?.low ?? latestPrice;
  const latestHigh = latestIntradayCandle?.high ?? latestDailyCandle?.high ?? latestPrice;
  const latestCandleStart =
    latestIntradayCandle?.candleStart ??
    latestDailyCandle?.candleStart ??
    (latestDailyCandle ? `${latestDailyCandle.sessionDate}T03:45:00.000Z` : null);
  const prevClose = prevDailyCandle?.close ?? null;
  const changePct =
    latestPrice !== null && prevClose !== null && prevClose > 0
      ? round2(((latestPrice - prevClose) / prevClose) * 100)
      : null;

  const qualifiedReasons: string[] = [];
  const failedConditions: string[] = [];
  const noBuyReasons: string[] = [];
  const watchlistReasons: string[] = [];
  const staleReasons: string[] = [];
  const invalidationReasons: string[] = [];

  // ============================================================================
  // STAGE A — Authoritative Data & Freshness Gate
  // ============================================================================
  const freshnessMapSummary: V6StockDecisionRecord['timeframeFreshness'] = {};
  const requiredTfs: Timeframe[] = ['1d', '1w', '2h'];
  let hasStaleRequired = false;
  let hasInsufficientRequired = false;
  let hasDelayedRequired = false;
  let hasBenchmarkMissing = false;

  for (const [tfKey, f] of Object.entries(timeframeFreshness)) {
    freshnessMapSummary[tfKey] = {
      timeframe: f.timeframe,
      status: f.status,
      expectedCandleStart: f.expectedCandleStart,
      actualCandleStart: f.actualCandleStart,
      barCount: f.barCount,
      requiredMinBars: f.requiredMinBars,
      lagTradingSlots: f.lagTradingSlots,
      provider: f.provider,
    };

    const isRequired = requiredTfs.includes(f.timeframe);
    if (!isRequired) continue;

    const detail = f.failureReason
      ?? `expected ${f.expectedCandleStart}, actual ${f.actualCandleStart ?? 'none'} (${f.barCount}/${f.requiredMinBars} bars, lag ${f.lagTradingSlots})`;

    if (f.status === 'STALE' || f.status === 'PROVIDER_ERROR' || f.status === 'DATA_CONFLICT') {
      hasStaleRequired = true;
      staleReasons.push(`${f.timeframe.toUpperCase()} is ${f.status}: ${detail}`);
    } else if (f.status === 'DELAYED' || f.status === 'WAITING_FOR_PUBLICATION') {
      hasDelayedRequired = true;
      if (f.status === 'DELAYED') {
        staleReasons.push(`${f.timeframe.toUpperCase()} is DELAYED (${f.lagTradingSlots} slot(s) behind): ${detail}`);
      }
    } else if (f.status === 'INSUFFICIENT_HISTORY' || f.status === 'INCOMPLETE') {
      hasInsufficientRequired = true;
      failedConditions.push(`${f.timeframe.toUpperCase()} ${f.status}: ${detail}`);
    } else if (f.status === 'BENCHMARK_MISSING') {
      hasBenchmarkMissing = true;
      failedConditions.push(`${f.timeframe.toUpperCase()} benchmark missing: ${detail}`);
    }
  }

  // Also check if Mansfield RS flagged BENCHMARK_MISSING
  if (modules.mrs.dataQuality === 'BENCHMARK_MISSING') {
    hasBenchmarkMissing = true;
    failedConditions.push('Weekly Mansfield RS benchmark candle missing or unaligned.');
  }

  const dataQualityState = hasStaleRequired
    ? 'STALE'
    : hasInsufficientRequired
      ? 'INSUFFICIENT_HISTORY'
      : hasBenchmarkMissing
        ? 'BENCHMARK_MISSING'
        : hasDelayedRequired
          ? 'DELAYED'
          : 'FRESH';

  // In live mode (non-historical), STALE or DELAYED blocks all fresh BUY recommendations!
  const isDataFreshForLiveBuy =
    !isHistoricalSnapshot &&
    dataQualityState === 'FRESH';

  // ============================================================================
  // STAGE B — Primary Trend & Market Leadership Filter
  // ============================================================================
  const dspDailyBull = modules.dsp.isValid && modules.dsp.trendState === 'BULLISH';
  const dspDailyBear = modules.dsp.isValid && modules.dsp.trendState === 'BEARISH';
  const oatTrendScore = typeof modules.oat.metrics.trendScore === 'number' ? modules.oat.metrics.trendScore : 0;
  const oatPhase = (modules.oat.metrics.phase as string | null) ?? 'NOT_READY';
  const mrsVal = typeof modules.mrs.metrics.mansfieldRs === 'number' ? modules.mrs.metrics.mansfieldRs : null;
  const mrsRegime = (modules.mrs.metrics.regime as string | null) ?? 'UNAVAILABLE';
  const mrsOutperforming = mrsVal !== null && mrsVal > 0;
  const mrsImproving = mrsRegime === 'UNDERPERFORMING_IMPROVING';

  const primaryTrendHealthy = dspDailyBull || oatTrendScore >= 6;
  const leadershipHealthy = mrsOutperforming || mrsImproving;

  if (primaryTrendHealthy) {
    qualifiedReasons.push(
      `Primary daily trend healthy (DSP 1D: ${modules.dsp.shortLabel}; OAT Trend ${oatTrendScore}/8).`
    );
  } else if (dspDailyBear) {
    failedConditions.push('Primary Daily Swing Trader PRO trend is BEARISH.');
  } else {
    failedConditions.push(`Primary daily trend not aligned (OAT Trend ${oatTrendScore}/8, DSP ${modules.dsp.trendState}).`);
  }

  if (mrsOutperforming) {
    qualifiedReasons.push(`Weekly Mansfield RS outperforming (${modules.mrs.shortLabel}).`);
  } else if (mrsImproving) {
    watchlistReasons.push(`Weekly Mansfield RS still negative (${mrsVal?.toFixed(2)}) but improving.`);
  } else if (modules.mrs.isValid) {
    failedConditions.push(`Weekly Mansfield RS lagging benchmark (${modules.mrs.shortLabel}).`);
  }

  // ============================================================================
  // STAGE C — Setup & Consolidation Quality Filter
  // ============================================================================
  const oatSetupScore = typeof modules.oat.metrics.setupScore === 'number' ? modules.oat.metrics.setupScore : 0;
  const oatVcpReady = Boolean(modules.oat.metrics.vcpReady);
  const oatBreakout = modules.oat.freshEvent === 'OAT_VCP_BREAKOUT' || oatPhase === 'BREAKOUT';
  const vcp2Active = Boolean(modules.vcp.metrics.vcpActive);
  const vcp2Breakout = modules.vcp.freshEvent === 'VCP_BREAKOUT';
  const dspFreshLong = modules.dsp.freshEvent === 'STRONG_BUY' || modules.dsp.freshEvent === 'BUY';
  const dspTacticalFreshLong =
    modules.dspTactical2h?.freshEvent === 'STRONG_BUY' ||
    modules.dspTactical2h?.freshEvent === 'BUY' ||
    modules.dspTactical30m?.freshEvent === 'STRONG_BUY' ||
    modules.dspTactical30m?.freshEvent === 'BUY';
  const srFreshBullBreakout =
    modules.sr.freshEvent === 'BULLISH_BREAKOUT' ||
    modules.srDaily?.freshEvent === 'BULLISH_BREAKOUT';
  const srFreshBullRetest =
    modules.sr.freshEvent === 'BULLISH_RETEST' ||
    modules.srDaily?.freshEvent === 'BULLISH_RETEST';

  const isSetupArmed =
    primaryTrendHealthy &&
    (oatVcpReady ||
      oatPhase === 'FINAL_CONTRACTION' ||
      oatPhase === 'CONTRACTING' ||
      vcp2Active ||
      Boolean(modules.dsp.metrics.bullBase));

  // ============================================================================
  // STAGE D & F — Structural Overhead Resistance & Risk Plan
  // ============================================================================
  const riskPlan = buildRiskPlan({
    latestPrice,
    dspDaily: modules.dsp,
    oat: modules.oat,
    ce2h: modules.ce,
    vcp: modules.vcp,
    structuralZones,
  });

  if (!riskPlan.isRiskValid && latestPrice !== null) {
    for (const r of riskPlan.rejectionReasons) {
      noBuyReasons.push(r);
    }
  }

  // ============================================================================
  // STAGE E — Entry Trigger & Confirmation (6 Explicit Setup Categories)
  // ============================================================================
  let setupCategory: V6StockDecisionRecord['setupCategory'] = 'NONE';
  let hasFreshTrigger = false;

  if (oatBreakout && primaryTrendHealthy) {
    setupCategory = 'VCP_BREAKOUT';
    hasFreshTrigger = true;
    qualifiedReasons.push('Fresh OAT Minervini VCP breakout above confirmed dynamic pivot with volume confirmation.');
  } else if (vcp2Breakout && primaryTrendHealthy) {
    setupCategory = 'EXTREME_VOLATILITY_COMPRESSION_BREAKOUT';
    hasFreshTrigger = true;
    qualifiedReasons.push('Fresh VCP-Minervini v2 breakout above frozen prior pivot after extreme volatility compression.');
  } else if (dspFreshLong) {
    setupCategory = modules.dsp.metrics.bullPullback ? 'EMA_PULLBACK' : 'NORMAL_MOMENTUM_BREAKOUT';
    hasFreshTrigger = true;
    qualifiedReasons.push(`Fresh Daily Swing Trader PRO ${modules.dsp.freshEvent} (${setupCategory}).`);
  } else if (srFreshBullRetest && primaryTrendHealthy) {
    setupCategory = 'CONFIRMED_BREAKOUT_RETEST';
    hasFreshTrigger = true;
    qualifiedReasons.push('Confirmed LuxAlgo S&R bullish breakout retest holding above former resistance.');
  } else if (srFreshBullBreakout && primaryTrendHealthy) {
    setupCategory = 'STRUCTURAL_BREAKOUT';
    hasFreshTrigger = true;
    qualifiedReasons.push('Fresh LuxAlgo S&R structural resistance breakout.');
  } else if (dspTacticalFreshLong && primaryTrendHealthy && leadershipHealthy) {
    setupCategory =
      modules.dspTactical2h?.metrics.bullPullback || modules.dspTactical30m?.metrics.bullPullback
        ? 'EMA_PULLBACK'
        : 'NORMAL_MOMENTUM_BREAKOUT';
    hasFreshTrigger = true;
    qualifiedReasons.push('Fresh tactical 2H/30M Swing Trader PRO entry aligned with healthy Daily trend.');
  }

  // Check hard invalidations / stopped-out states that block any BUY
  const hasStopExitNow =
    modules.dsp.freshEvent === 'LONG_STOP' ||
    modules.dspTactical2h?.freshEvent === 'LONG_STOP' ||
    modules.ce.freshEvent === 'CE_SELL_REVERSAL' ||
    modules.vcp.freshEvent === 'VCP_FAILED_BREAKOUT_EXIT';

  if (hasStopExitNow) {
    hasFreshTrigger = false;
    invalidationReasons.push('Latest bar triggered a stop-loss or bearish reversal exit; new BUY blocked.');
  }
  if (!primaryTrendHealthy && hasFreshTrigger) {
    hasFreshTrigger = false;
    noBuyReasons.push('Blocked: primary daily trend is not aligned.');
  }
  if (!riskPlan.isRiskValid && hasFreshTrigger) {
    noBuyReasons.push('Blocked: trade risk plan failed overhead resistance clearance or extension/stop-risk limits.');
  }
  if (!hasFreshTrigger && primaryTrendHealthy) {
    if (isSetupArmed) {
      watchlistReasons.push('Setup is armed/forming; awaiting fresh breakout or pullback trigger candle.');
    } else {
      noBuyReasons.push('No fresh entry trigger candle on completed bars.');
    }
  }

  // ============================================================================
  // STAGE G — Explainable 6-Group Scoring (100 Points Total, Zero Double-Counting)
  // ============================================================================
  const scoreComponents = computeGroupedScore({
    dsp: modules.dsp,
    oat: modules.oat,
    sr: modules.sr,
    mrs: modules.mrs,
    ce: modules.ce,
    vcp: modules.vcp,
    riskPlan,
    hasFreshTrigger,
  });

  const opportunityScore = round1(
    scoreComponents.reduce((acc, c) => acc + c.score, 0)
  );

  // ============================================================================
  // Lifecycle State Machine Transition
  // ============================================================================
  const hasFreshValidEntry = hasFreshTrigger && riskPlan.isRiskValid && isDataFreshForLiveBuy;
  const lifecycle = evaluatePositionLifecycle({
    symbol: instrument.symbol,
    instrumentId: instrument.id,
    evaluatedAt,
    latestPrice,
    latestLow,
    latestHigh,
    latestCandleStart,
    setupCategory,
    isDataFresh: isDataFreshForLiveBuy,
    isSetupArmed,
    hasFreshValidEntry,
    riskPlan,
    dspDaily: modules.dsp,
    dspTactical: modules.dspTactical2h ?? modules.dspTactical30m ?? null,
    ce2h: modules.ce,
    vcpDaily: modules.vcp,
    sr2h: modules.sr,
    existingPosition,
  });

  // ============================================================================
  // Final Classification (All 14 Explicit V6 States — Never Force Neutral Into Bull/Bear)
  // ============================================================================
  let classification: V6OpportunityClassification = 'NEUTRAL';

  if (dataQualityState === 'STALE' || dataQualityState === 'DELAYED') {
    classification = 'STALE_DATA';
    noBuyReasons.push(`Data freshness is ${dataQualityState}; quarantined from live BUY candidates.`);
  } else if (dataQualityState === 'INSUFFICIENT_HISTORY' || dataQualityState === 'BENCHMARK_MISSING') {
    classification = 'INSUFFICIENT_DATA';
    noBuyReasons.push(`Data quality is ${dataQualityState}; minimum indicator history/benchmark not met.`);
  } else if (lifecycle.positionState === 'EXIT') {
    classification = 'EXIT';
    invalidationReasons.push(...lifecycle.exitReasons);
  } else if (lifecycle.positionState === 'REDUCE') {
    classification = 'REDUCE';
    watchlistReasons.push(...lifecycle.reduceReasons);
  } else if (lifecycle.positionState === 'ACTIVE_POSITION') {
    classification = 'ACTIVE_LONG';
  } else if (lifecycle.positionState === 'HOLD') {
    classification = 'HOLD';
  } else if (hasFreshTrigger && riskPlan.isRiskValid && isDataFreshForLiveBuy) {
    classification =
      opportunityScore >= 75 && mrsOutperforming && modules.ce.trendState === 'BULLISH'
        ? 'STRONG_BUY_CANDIDATE'
        : 'BUY_CANDIDATE';
  } else if (
    primaryTrendHealthy &&
    (oatVcpReady || (vcp2Active && riskPlan.isRiskValid)) &&
    !hasStopExitNow
  ) {
    classification = 'BREAKOUT_READY';
    watchlistReasons.push('VCP Ready / Pivot armed — monitor for confirmed breakout trigger (NOT an active BUY).');
  } else if (primaryTrendHealthy && isSetupArmed && !hasStopExitNow) {
    classification = 'SETUP_FORMING';
  } else if (primaryTrendHealthy && (mrsOutperforming || oatTrendScore >= 6) && !hasStopExitNow) {
    classification = 'WATCHLIST';
  } else if (dspDailyBear && (!mrsOutperforming || mrsVal === null)) {
    classification = 'BEARISH_WATCH';
  } else if (hasStopExitNow || (oatPhase === 'EXTENDED' && !primaryTrendHealthy)) {
    classification = 'AVOID';
  } else {
    classification = 'NEUTRAL';
  }

  // Agreement summary (explicitly separates agreement from data quality)
  const moduleList = [modules.dsp, modules.oat, modules.sr, modules.mrs, modules.ce, modules.vcp];
  const validModules = moduleList.filter((m) => m.isValid);
  const bullishModules = validModules.filter((m) => m.trendState === 'BULLISH');
  const bearishModules = validModules.filter((m) => m.trendState === 'BEARISH');
  const indicatorAgreementLabel = `${bullishModules.length} Bullish / ${bearishModules.length} Bearish / ${validModules.length - bullishModules.length - bearishModules.length} Neutral (${validModules.length}/6 valid)`;

  const setupQualityLabel =
    oatVcpReady || vcp2Breakout
      ? 'High-Tight VCP Structure'
      : oatSetupScore >= 4 || vcp2Active
        ? 'Constructive Consolidation'
        : primaryTrendHealthy
          ? 'Trend Intact / No Tight Base'
          : 'No Constructive Setup';

  const signalFreshnessLabel = hasFreshTrigger
    ? `Fresh Trigger (${setupCategory.replace(/_/g, ' ')})`
    : lifecycle.positionState === 'EXIT'
      ? 'Fresh Exit Event'
      : isSetupArmed
        ? 'Armed Setup / Awaiting Trigger'
        : modules.dsp.signalAge !== null
          ? `Last DSP Event ${modules.dsp.signalAge} bars ago`
          : 'No Recent Signal';

  const hypotheticalShortNote =
    classification === 'BEARISH_WATCH' && V6_CONFIG.deliveryModeDefault
      ? 'Delivery-focused research profile: bearish alignment is tracked for exit protection / avoidance only (no automated cash-equity short signal).'
      : null;

  const record: V6StockDecisionRecord = {
    engineVersion: V6_CONFIG.engineVersion,
    calculationMode,
    scanJobId,
    evaluatedAt,
    isHistoricalSnapshot,
    instrumentId: instrument.id,
    symbol: instrument.symbol,
    companyName: instrument.companyName,
    exchange: instrument.exchange,
    sector: instrument.sector,
    latestPrice,
    changePct,
    classification,
    setupCategory,
    opportunityScore,
    scoreComponents,
    dataQualityState,
    setupQualityLabel,
    indicatorAgreementLabel,
    parityVerificationStatus,
    signalFreshnessLabel,
    historicalValidationStatus: 'UNVALIDATED_RESEARCH_HYPOTHESIS',
    timeframeFreshness: freshnessMapSummary,
    modules,
    riskPlan,
    positionState: lifecycle.positionState,
    position: lifecycle.position,
    decisionSummary: {
      qualifiedReasons,
      failedConditions,
      noBuyReasons,
      watchlistReasons,
      staleReasons,
      invalidationReasons,
    },
    hypotheticalShortNote,
  };

  return { record, lifecycle };
}

function buildRiskPlan(params: {
  latestPrice: number | null;
  dspDaily: V6IndicatorResult;
  oat: V6IndicatorResult;
  ce2h: V6IndicatorResult;
  vcp: V6IndicatorResult;
  structuralZones: V6DecisionEngineInput['structuralZones'];
}): V6RiskPlan {
  const { latestPrice, dspDaily, oat, ce2h, vcp, structuralZones } = params;
  const rejectionReasons: string[] = [];

  if (latestPrice === null || latestPrice <= 0) {
    return {
      proposedEntry: null,
      initialStop: null,
      trailingStop: null,
      riskPerShare: null,
      riskPct: null,
      mechanicalTarget2R: null,
      nearestOverheadResistance: null,
      nearestUnderlyingSupport: null,
      availableUpsidePct: null,
      realisticRewardRisk: null,
      structuralInvalidationLevel: null,
      extensionFromEma21Atr: null,
      extensionFromPivotPct: null,
      isRiskValid: false,
      rejectionReasons: ['Missing latest completed price.'],
    };
  }

  const overheadZone = pickNearestOverhead(latestPrice, [
    structuralZones.nearestOverhead2h,
    structuralZones.nearestOverheadDaily,
    structuralZones.nearestOverheadWeekly,
  ]);
  const supportZone = pickNearestSupport(latestPrice, [
    structuralZones.nearestSupport2h,
    structuralZones.nearestSupportDaily,
  ]);

  const dspStop = typeof dspDaily.metrics.stopLoss === 'number' ? dspDaily.metrics.stopLoss : null;
  const atr14 = typeof dspDaily.metrics.atr14 === 'number' ? dspDaily.metrics.atr14 : null;
  const ceLongStop =
    ce2h.isValid && ce2h.trendState === 'BULLISH' && typeof ce2h.metrics.longStop === 'number'
      ? ce2h.metrics.longStop
      : null;

  // Determine structural initial stop below latest price
  const stopCandidates: number[] = [];
  if (dspStop !== null && dspStop < latestPrice) stopCandidates.push(dspStop);
  if (supportZone && supportZone.lowerBound < latestPrice) {
    stopCandidates.push(supportZone.lowerBound - (atr14 ? atr14 * 0.1 : 0));
  }
  if (ceLongStop !== null && ceLongStop < latestPrice) stopCandidates.push(ceLongStop);
  if (atr14 !== null && atr14 > 0) {
    stopCandidates.push(latestPrice - atr14 * 1.5);
  }

  // Choose highest valid stop that gives at least 0.5% breathing room and at most 8% risk
  const viableStops = stopCandidates.filter((s) => s > 0 && s < latestPrice * 0.995);
  const initialStop =
    viableStops.length > 0
      ? round2(Math.max(...viableStops))
      : round2(latestPrice * 0.95);

  const riskPerShare = round2(Math.max(latestPrice - initialStop, 0));
  const riskPct = round2((riskPerShare / latestPrice) * 100);
  const mechanicalTarget2R = round2(latestPrice + 2 * riskPerShare);

  const nearestOverheadResistance = overheadZone ? round2(overheadZone.priceLevel) : null;
  const nearestUnderlyingSupport = supportZone ? round2(supportZone.priceLevel) : null;
  const availableUpsidePct =
    nearestOverheadResistance !== null
      ? round2(((nearestOverheadResistance - latestPrice) / latestPrice) * 100)
      : null;

  const realisticRewardRisk =
    nearestOverheadResistance !== null && riskPerShare > 0
      ? round2((nearestOverheadResistance - latestPrice) / riskPerShare)
      : 2.0; // Clear sky above (no nearby resistance zone)

  const extensionFromEma21Atr =
    typeof dspDaily.metrics.bullExtensionAtr === 'number'
      ? round2(dspDaily.metrics.bullExtensionAtr)
      : null;

  const pivotRef =
    typeof oat.metrics.pivotPrice === 'number'
      ? oat.metrics.pivotPrice
      : typeof vcp.metrics.pivotResistance === 'number'
        ? vcp.metrics.pivotResistance
        : null;
  const extensionFromPivotPct =
    pivotRef !== null && pivotRef > 0
      ? round2(((latestPrice - pivotRef) / pivotRef) * 100)
      : null;

  // Risk & Structural Clearance Validations (Stages D & F)
  if (riskPct > 8.0) {
    rejectionReasons.push(`Initial stop distance ${riskPct.toFixed(2)}% exceeds 8.0% max swing risk cap.`);
  }
  if (riskPct < 0.4) {
    rejectionReasons.push(`Stop distance ${riskPct.toFixed(2)}% is unrealistically tight (< 0.4%).`);
  }
  if (nearestOverheadResistance !== null && realisticRewardRisk < 1.2) {
    rejectionReasons.push(
      `Blocked by overhead resistance at ₹${nearestOverheadResistance.toFixed(2)} (${availableUpsidePct?.toFixed(2)}% room = ${realisticRewardRisk.toFixed(2)}R < 1.2R minimum).`
    );
  }
  if (extensionFromEma21Atr !== null && extensionFromEma21Atr > 2.2) {
    rejectionReasons.push(
      `Price extended ${extensionFromEma21Atr.toFixed(2)} ATR above EMA21 (max 2.2 ATR).`
    );
  }
  if (extensionFromPivotPct !== null && extensionFromPivotPct > 5.0) {
    rejectionReasons.push(
      `Chased ${extensionFromPivotPct.toFixed(2)}% above pivot ₹${pivotRef?.toFixed(2)} (max 5.0% anti-chase rule).`
    );
  }

  return {
    proposedEntry: round2(latestPrice),
    initialStop,
    trailingStop: ceLongStop !== null ? round2(ceLongStop) : null,
    riskPerShare,
    riskPct,
    mechanicalTarget2R,
    nearestOverheadResistance,
    nearestUnderlyingSupport,
    availableUpsidePct,
    realisticRewardRisk,
    structuralInvalidationLevel: nearestUnderlyingSupport ?? initialStop,
    extensionFromEma21Atr,
    extensionFromPivotPct,
    isRiskValid: rejectionReasons.length === 0,
    rejectionReasons,
  };
}

function computeGroupedScore(params: {
  dsp: V6IndicatorResult;
  oat: V6IndicatorResult;
  sr: V6IndicatorResult;
  mrs: V6IndicatorResult;
  ce: V6IndicatorResult;
  vcp: V6IndicatorResult;
  riskPlan: V6RiskPlan;
  hasFreshTrigger: boolean;
}): V6ScoreComponent[] {
  const { dsp, oat, sr, mrs, ce, vcp, riskPlan, hasFreshTrigger } = params;
  const w = V6_CONFIG.groupedScoreWeights;

  // Group 1: Stock Trend Quality (20 pts) — unified from DSP 1D & OAT Trend Template (no double-counting)
  let trendPts = 0;
  const oatTrendScore = typeof oat.metrics.trendScore === 'number' ? oat.metrics.trendScore : 0;
  const dspBullTrend = Boolean(dsp.metrics.bullTrend);
  const stBull = dsp.metrics.supertrendDir === -1;
  if (oat.isValid) {
    trendPts = (oatTrendScore / 8) * 14;
  } else if (dspBullTrend) {
    trendPts = 12;
  }
  if (dspBullTrend) trendPts += 4;
  if (stBull) trendPts += 2;
  trendPts = round1(clamp(trendPts, 0, w.stockTrendQuality));

  // Group 2: Benchmark Relative Strength (15 pts) — Weekly Mansfield RS primary; OAT RS used only if MRS unavailable
  let rsPts = 0;
  const mrsRegime = mrs.metrics.regime as string | undefined;
  const mrsVal = typeof mrs.metrics.mansfieldRs === 'number' ? mrs.metrics.mansfieldRs : null;
  if (mrs.isValid && mrsVal !== null) {
    if (mrsRegime === 'OUTPERFORMING_RISING') rsPts = 13 + clamp(mrsVal / 10, 0, 2);
    else if (mrsRegime === 'OUTPERFORMING_FLAT_OR_FADING') rsPts = 9 + clamp(mrsVal / 15, 0, 2);
    else if (mrsRegime === 'UNDERPERFORMING_IMPROVING') rsPts = 5;
    else rsPts = 1;
  } else if (oat.isValid && typeof oat.metrics.rsScore === 'number') {
    rsPts = (oat.metrics.rsScore / 7) * 10; // Reduced cap when weekly Mansfield RS is unavailable
  }
  rsPts = round1(clamp(rsPts, 0, w.benchmarkRelativeStrength));

  // Group 3: Setup & Consolidation Quality (20 pts) — MAX(OAT, VCP2) + small convergence bonus (no double-counting!)
  const oatSetupScore = typeof oat.metrics.setupScore === 'number' ? oat.metrics.setupScore : 0;
  const oatVcpReady = Boolean(oat.metrics.vcpReady);
  const oatSetupPts = oat.isValid
    ? (oatSetupScore / 7) * 15 + (oatVcpReady ? 3 : 0)
    : 0;
  const vcp2Pts = vcp.isValid
    ? vcp.freshEvent === 'VCP_BREAKOUT'
      ? 18
      : vcp.metrics.vcpPotential
        ? 14
        : vcp.metrics.vcpActive
          ? 10
          : 0
    : 0;
  const bothConfirm = oatVcpReady && (Boolean(vcp.metrics.vcpActive) || Boolean(vcp.metrics.breakoutNow));
  const setupPts = round1(
    clamp(Math.max(oatSetupPts, vcp2Pts) + (bothConfirm ? 2 : 0), 0, w.setupAndConsolidationQuality)
  );

  // Group 4: Structural Support & Resistance (15 pts) — LuxAlgo MTF
  let srPts = 0;
  if (sr.isValid) {
    if (sr.freshEvent === 'BULLISH_BREAKOUT' || sr.freshEvent === 'BULLISH_RETEST') srPts += 9;
    else if (sr.trendState === 'BULLISH') srPts += 6;
    else if (sr.trendState === 'NEUTRAL') srPts += 3;

    if (riskPlan.nearestOverheadResistance === null) srPts += 6;
    else if ((riskPlan.realisticRewardRisk ?? 0) >= 2.0) srPts += 5;
    else if ((riskPlan.realisticRewardRisk ?? 0) >= 1.2) srPts += 3;
    else srPts -= 2;

    if (sr.freshEvent === 'RESISTANCE_REJECTION' || sr.freshEvent === 'FALSE_BREAKOUT_REJECTED') {
      srPts -= 4;
    }
  }
  srPts = round1(clamp(srPts, 0, w.structuralSupportResistance));

  // Group 5: Momentum & Entry Confirmation (15 pts) — DSP trigger + RVOL + Chandelier 2H alignment
  let momPts = 0;
  if (hasFreshTrigger) momPts += 7;
  else if (Boolean(dsp.metrics.bullBase)) momPts += 4;
  if (ce.isValid && ce.trendState === 'BULLISH') {
    momPts += ce.freshEvent === 'CE_BUY_REVERSAL' ? 5 : 4;
  }
  const rvol = typeof dsp.metrics.rvol20 === 'number' ? dsp.metrics.rvol20 : null;
  if (rvol !== null && rvol >= 1.4) momPts += 3;
  else if (rvol !== null && rvol >= 1.0) momPts += 1.5;
  momPts = round1(clamp(momPts, 0, w.momentumAndEntryConfirmation));

  // Group 6: Risk-Reward & Entry Quality (15 pts)
  let rrPts = 0;
  if (riskPlan.isRiskValid) {
    rrPts += 6;
    if ((riskPlan.realisticRewardRisk ?? 0) >= 2.0) rrPts += 4;
    else if ((riskPlan.realisticRewardRisk ?? 0) >= 1.5) rrPts += 2.5;
    if (riskPlan.riskPct !== null && riskPlan.riskPct <= 4.5) rrPts += 3;
    else if (riskPlan.riskPct !== null && riskPlan.riskPct <= 6.5) rrPts += 1.5;
    if (riskPlan.extensionFromPivotPct !== null && riskPlan.extensionFromPivotPct <= 2.0 && riskPlan.extensionFromPivotPct >= -3.0) {
      rrPts += 2;
    } else if (riskPlan.extensionFromEma21Atr !== null && riskPlan.extensionFromEma21Atr <= 1.2) {
      rrPts += 2;
    }
  } else if (riskPlan.riskPct !== null && riskPlan.riskPct <= 8.0) {
    rrPts = 3;
  }
  rrPts = round1(clamp(rrPts, 0, w.riskRewardAndEntryQuality));

  return [
    {
      key: 'stockTrendQuality',
      label: 'Stock Trend Quality',
      score: trendPts,
      maxScore: w.stockTrendQuality,
      explanation: `Unified from OAT Trend Template (${oatTrendScore}/8) & DSP 1D MA stack/SuperTrend (no duplicate MA weighting).`,
    },
    {
      key: 'benchmarkRelativeStrength',
      label: 'Benchmark Relative Strength',
      score: rsPts,
      maxScore: w.benchmarkRelativeStrength,
      explanation: mrs.isValid
        ? `Weekly Mansfield RS primary (${mrs.shortLabel}); OAT RS not double-counted.`
        : `Weekly Mansfield RS unavailable; capped OAT RS fallback (${oat.metrics.rsScore ?? 0}/7).`,
    },
    {
      key: 'setupAndConsolidationQuality',
      label: 'Setup & Consolidation Quality',
      score: setupPts,
      maxScore: w.setupAndConsolidationQuality,
      explanation: `Uses max(OAT setup ${oatSetupScore}/7, VCP v2 ${vcp.setupState ?? 'NEUTRAL'})${bothConfirm ? ' + 2pt convergence bonus' : ''} to prevent VCP double-counting.`,
    },
    {
      key: 'structuralSupportResistance',
      label: 'Structural Support & Resistance',
      score: srPts,
      maxScore: w.structuralSupportResistance,
      explanation: sr.isValid
        ? `LuxAlgo MTF (${sr.shortLabel}); overhead R:R=${riskPlan.realisticRewardRisk?.toFixed(2) ?? 'Clear'}.`
        : 'Structural S&R unavailable.',
    },
    {
      key: 'momentumAndEntryConfirmation',
      label: 'Momentum & Entry Confirmation',
      score: momPts,
      maxScore: w.momentumAndEntryConfirmation,
      explanation: `Trigger=${hasFreshTrigger ? 'YES' : 'NO'}, Chandelier 2H=${ce.trendState}, RVOL=${rvol !== null ? rvol.toFixed(2) + 'x' : 'N/A'}.`,
    },
    {
      key: 'riskRewardAndEntryQuality',
      label: 'Risk-Reward & Entry Quality',
      score: rrPts,
      maxScore: w.riskRewardAndEntryQuality,
      explanation: riskPlan.isRiskValid
        ? `Stop risk ${riskPlan.riskPct?.toFixed(1)}%, realistic upside ${riskPlan.realisticRewardRisk?.toFixed(2)}R.`
        : `Risk plan blocked: ${riskPlan.rejectionReasons[0] ?? 'invalid'}.`,
    },
  ];
}
