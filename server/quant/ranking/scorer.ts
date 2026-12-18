import { MARKET_CONFIG } from '../../config/market.ts';
import { DEFAULT_OPPORTUNITY_WEIGHTS } from '../../database/db.ts';
import type {
  BenchmarkCandle,
  DailyCandle,
  DataQualityClassification,
  DirectionalClassification,
  IndicatorConfigBundle,
  Instrument,
  OpportunityCategory,
  OpportunityQualityBreakdown,
  OpportunityQualityWeights,
  RankingConfig,
  ResearchLevels,
  SetupLifecycle,
  SignalClassification,
  SignalFreshnessState,
  StockRankingRecord,
  Timeframe,
} from '../../types.ts';
import { evaluateChandelierExit } from '../indicators/chandelierExit.ts';
import { evaluateDailySwingPro } from '../indicators/dailySwingPro.ts';
import { evaluateMansfieldRS } from '../indicators/mansfieldRS.ts';
import { evaluateSqueezeMomentum } from '../indicators/squeezeMomentum.ts';
import { evaluateVcpMinervini } from '../indicators/vcpMinervini.ts';
import { buildSharedIndicatorSeries } from '../primitives/sharedCache.ts';
import { getSessionSlotDurationFactor } from '../session30m.ts';

export function classifyScore(score: number): SignalClassification {
  if (score >= 90) return 'Very high confluence';
  if (score >= 80) return 'High confluence';
  if (score >= 65) return 'Moderate confluence';
  if (score >= 50) return 'Developing setup';
  return 'Low confluence';
}

export function classifyDirectionalOutcome(
  bullishScore: number,
  bearishScore: number,
  rankConfig: RankingConfig,
  bullishAgreementCount: number,
  bearishAgreementCount: number
): DirectionalClassification {
  // Optional threshold overrides when explicitly configured > 0
  if (
    rankConfig.minConfluenceScore > 0 ||
    rankConfig.minAlignedBidirectional > 0 ||
    rankConfig.minOpposingMargin > 0
  ) {
    const bullOk =
      bullishScore >= rankConfig.minConfluenceScore &&
      bullishAgreementCount >= rankConfig.minAlignedBidirectional &&
      bullishScore - bearishScore >= rankConfig.minOpposingMargin;
    const bearOk =
      bearishScore >= rankConfig.minConfluenceScore &&
      bearishAgreementCount >= rankConfig.minAlignedBidirectional &&
      bearishScore - bullishScore >= rankConfig.minOpposingMargin;
    if (bullOk && !bearOk && bullishScore > bearishScore) return 'BULLISH';
    if (bearOk && !bullOk && bearishScore > bullishScore) return 'BEARISH';
    if (bullOk && bearOk) {
      if (bullishScore > bearishScore) return 'BULLISH';
      if (bearishScore > bullishScore) return 'BEARISH';
    }
    return 'NEUTRAL';
  }

  // Default V4 unrestricted full-precision comparison:
  // bullishScore > bearishScore => BULLISH
  // bearishScore > bullishScore => BEARISH
  // equal => NEUTRAL
  if (bullishScore > bearishScore) return 'BULLISH';
  if (bearishScore > bullishScore) return 'BEARISH';
  return 'NEUTRAL';
}

function classifySignalFreshness(params: {
  hasFreshEntry: boolean;
  isExitEvent: boolean;
  signalAge: number | null;
  activeTradeOrBreakout: boolean;
  dominantExtensionAtr: number | null;
  histColor: string | null;
  dominantDirection: DirectionalClassification;
}): { state: SignalFreshnessState; score: number } {
  if (params.isExitEvent) {
    return { state: 'WEAKENING_SIGNAL', score: 20 };
  }
  if (params.hasFreshEntry || (params.signalAge !== null && params.signalAge <= 2)) {
    return { state: 'NEW_SIGNAL', score: 100 };
  }
  if (
    (params.dominantExtensionAtr !== null && params.dominantExtensionAtr > 1.8) ||
    (params.signalAge !== null && params.signalAge > 26)
  ) {
    return { state: 'EXTENDED_MOVE', score: 35 };
  }
  if (
    (params.dominantDirection === 'BULLISH' && params.histColor === 'GREEN') ||
    (params.dominantDirection === 'BEARISH' && params.histColor === 'MAROON')
  ) {
    if (!params.activeTradeOrBreakout) {
      return { state: 'WEAKENING_SIGNAL', score: 30 };
    }
  }
  if (params.activeTradeOrBreakout || (params.signalAge !== null && params.signalAge <= 13)) {
    return { state: 'ACTIVE_SETUP', score: 80 };
  }
  return { state: 'CONTINUING_TREND', score: 60 };
}

function computeLiquidityQualityScore(
  avgTradedValue20Bar: number | null,
  rvol20: number | null,
  timeframe: Timeframe
): number {
  // Estimate daily INR traded value from 20-bar average (13 bars/day on 30m, 7 on 1h, 1 on 1d)
  const barsPerDay = timeframe === '30m' ? 13 : timeframe === '1h' ? 7 : 1;
  const estDailyTurnover = avgTradedValue20Bar !== null ? avgTradedValue20Bar * barsPerDay : null;

  let turnoverScore = 40;
  if (estDailyTurnover !== null) {
    if (estDailyTurnover >= 250_000_000) turnoverScore = 100; // >= 25 Cr/day
    else if (estDailyTurnover >= 100_000_000) turnoverScore = 90; // >= 10 Cr/day
    else if (estDailyTurnover >= 50_000_000) turnoverScore = 78; // >= 5 Cr/day
    else if (estDailyTurnover >= 10_000_000) turnoverScore = 62; // >= 1 Cr/day
    else if (estDailyTurnover >= 2_500_000) turnoverScore = 40; // >= 25L/day
    else turnoverScore = 20;
  }

  let rvolBonus = 0;
  if (rvol20 !== null && Number.isFinite(rvol20)) {
    if (rvol20 >= 1.5) rvolBonus = 10;
    else if (rvol20 >= 1.0) rvolBonus = 5;
    else if (rvol20 < 0.5) rvolBonus = -12;
  }

  return Math.max(0, Math.min(100, turnoverScore + rvolBonus));
}

function computeSetupQualityScore(params: {
  dominantDirection: DirectionalClassification;
  alignedCount: number;
  validBidirectionalCount: number;
  dominantExtensionAtr: number | null;
  atrPct14: number | null;
  hasVcpOrSqueezeReadiness: boolean;
}): number {
  const alignRatio =
    params.validBidirectionalCount > 0 ? params.alignedCount / params.validBidirectionalCount : 0;
  let score = alignRatio * 60;

  if (params.dominantExtensionAtr !== null) {
    if (params.dominantExtensionAtr <= 1.2) score += 20;
    else if (params.dominantExtensionAtr <= 1.8) score += 10;
    else score -= 10;
  } else {
    score += 10;
  }

  if (params.atrPct14 !== null) {
    // Healthy 30m volatility band (0.20%..2.50% per 30m bar)
    if (params.atrPct14 >= 0.2 && params.atrPct14 <= 2.5) score += 10;
    else if (params.atrPct14 > 0.1) score += 5;
  }

  if (params.hasVcpOrSqueezeReadiness) score += 10;

  return Math.max(0, Math.min(100, Number(score.toFixed(2))));
}

function computeOpportunityQuality(params: {
  strategyConfluenceScore: number;
  signalFreshnessScore: number;
  liquidityQualityScore: number;
  setupQualityScore: number;
  dataConfidenceScore: number;
  availableStrategies: number;
  weights?: OpportunityQualityWeights;
}): { score: number; breakdown: OpportunityQualityBreakdown } {
  const w = params.weights ?? DEFAULT_OPPORTUNITY_WEIGHTS;
  const totalW =
    w.strategyConfluence +
    w.signalFreshness +
    w.liquidityQuality +
    w.setupQuality +
    w.dataConfidence;
  const denom = totalW > 0 ? totalW : 100;

  const rawComposite =
    (params.strategyConfluenceScore * w.strategyConfluence +
      params.signalFreshnessScore * w.signalFreshness +
      params.liquidityQualityScore * w.liquidityQuality +
      params.setupQualityScore * w.setupQuality +
      params.dataConfidenceScore * w.dataConfidence) /
    denom;

  // Coverage scaling ensures a stock with 1/5 valid indicators can never outrank an equally strong 5/5 stock
  const coverageMultiplier = 0.55 + 0.45 * (params.availableStrategies / 5);
  const score = Number(Math.max(0, Math.min(100, rawComposite * coverageMultiplier)).toFixed(2));

  return {
    score,
    breakdown: {
      strategyConfluenceScore: Number(params.strategyConfluenceScore.toFixed(2)),
      signalFreshnessScore: Number(params.signalFreshnessScore.toFixed(2)),
      liquidityQualityScore: Number(params.liquidityQualityScore.toFixed(2)),
      setupQualityScore: Number(params.setupQualityScore.toFixed(2)),
      dataConfidenceScore: Number(params.dataConfidenceScore.toFixed(2)),
      weightsUsed: w,
      note: 'Engineering composite ranking score (not a trade win probability or expected return).',
    },
  };
}

function buildResearchLevels(params: {
  candles: DailyCandle[];
  close: number;
  directionalClassification: DirectionalClassification;
  evaluations: StockRankingRecord['evaluations'];
  signalAge: number | null;
}): ResearchLevels {
  const n = params.candles.length;
  const lookback20 = params.candles.slice(Math.max(0, n - 20));
  const lookback10 = params.candles.slice(Math.max(0, n - 10));

  const recentSupport =
    lookback20.length > 0 ? Math.min(...lookback20.map((c) => c.low)) : null;
  const recentResistance =
    lookback20.length > 0 ? Math.max(...lookback20.map((c) => c.high)) : null;

  const vcpPivot =
    typeof params.evaluations.vcp.values.pivotResistance === 'number'
      ? params.evaluations.vcp.values.pivotResistance
      : null;
  const high10 = lookback10.length > 0 ? Math.max(...lookback10.map((c) => c.high)) : null;
  const low10 = lookback10.length > 0 ? Math.min(...lookback10.map((c) => c.low)) : null;

  const breakoutLevel = vcpPivot ?? high10;
  const breakdownLevel = low10;

  const ceStop =
    typeof params.evaluations.chandelier.values.activeStop === 'number'
      ? params.evaluations.chandelier.values.activeStop
      : null;
  const dsAtr =
    typeof params.evaluations.dailySwing.values.atr === 'number'
      ? params.evaluations.dailySwing.values.atr
      : typeof params.evaluations.vcp.values.atr14 === 'number'
        ? params.evaluations.vcp.values.atr14
        : null;
  const dsAtrPct =
    typeof params.evaluations.dailySwing.values.atrPct === 'number'
      ? params.evaluations.dailySwing.values.atrPct
      : dsAtr !== null && params.close > 0
        ? (dsAtr / params.close) * 100
        : null;

  const dsStop =
    typeof params.evaluations.dailySwing.values.stopLoss === 'number'
      ? params.evaluations.dailySwing.values.stopLoss
      : null;
  const dsTarget =
    typeof params.evaluations.dailySwing.values.targetPrice === 'number'
      ? params.evaluations.dailySwing.values.targetPrice
      : null;

  let invalidationLevel: number | null = dsStop;
  if (invalidationLevel === null) {
    if (params.directionalClassification === 'BULLISH') {
      invalidationLevel = ceStop !== null && ceStop < params.close ? ceStop : recentSupport;
    } else if (params.directionalClassification === 'BEARISH') {
      invalidationLevel = ceStop !== null && ceStop > params.close ? ceStop : recentResistance;
    } else {
      invalidationLevel = ceStop;
    }
  }

  let targetReference: number | null = dsTarget;
  if (targetReference === null && invalidationLevel !== null) {
    const risk = Math.abs(params.close - invalidationLevel);
    if (risk > 0) {
      targetReference =
        params.directionalClassification === 'BEARISH'
          ? Math.max(0.05, params.close - 2 * risk)
          : params.close + 2 * risk;
    }
  }

  let illustrativeRiskReward: number | null = null;
  if (invalidationLevel !== null && targetReference !== null) {
    const risk = Math.abs(params.close - invalidationLevel);
    const reward = Math.abs(targetReference - params.close);
    if (risk > 0 && reward > 0) {
      illustrativeRiskReward = Number((reward / risk).toFixed(2));
    }
  }

  return {
    completedClose: params.close,
    breakoutLevel,
    breakdownLevel,
    recentSupport,
    recentResistance,
    chandelierExitLevel: ceStop,
    atr14: dsAtr,
    atrPct14: dsAtrPct,
    invalidationLevel,
    targetReference,
    illustrativeRiskReward,
    signalAgeBars: params.signalAge,
    horizonLabel: `${MARKET_CONFIG.holdingPeriodMinDays}–${MARKET_CONFIG.holdingPeriodMaxDays} Trading Days (30M)`,
    bearishCashEquityNote:
      params.directionalClassification === 'BEARISH'
        ? 'NSE cash equities cannot be held short overnight; bearish rankings represent breakdown risk, long-avoidance, or F&O research reference only.'
        : null,
  };
}

export function evaluateAndScoreStock(
  instrument: Instrument,
  candles: DailyCandle[],
  benchmarkCandles: BenchmarkCandle[],
  indConfig: IndicatorConfigBundle,
  rankConfig: RankingConfig,
  hasUnresolvedDiscrepancy = false,
  options?: { expectedTimeframe?: Timeframe; isStaleCandle?: boolean }
): StockRankingRecord {
  const expectedTf: Timeframe = options?.expectedTimeframe ?? MARKET_CONFIG.timeframe;
  const tfLabel = expectedTf.toUpperCase();
  const isStaleCandle = Boolean(options?.isStaleCandle);
  const n = candles.length;
  const latestCandle = n > 0 ? candles[n - 1] : null;
  const prevCandle = n > 1 ? candles[n - 2] : null;
  const sessionDate = latestCandle?.sessionDate ?? new Date().toISOString().slice(0, 10);
  const candleStart = latestCandle?.candleStart;
  const candleEnd = latestCandle?.candleEnd;
  const durationMinutes = latestCandle?.durationMinutes;
  const close =
    latestCandle?.close ??
    (expectedTf === '30m' ? instrument.latest30mClose : instrument.latest1hClose) ??
    instrument.latestClose ??
    0;
  const prevClose =
    prevCandle?.close ??
    (expectedTf === '30m' ? instrument.prev30mClose : instrument.prev1hClose) ??
    instrument.prevClose ??
    null;
  const changePct =
    prevClose !== null && prevClose > 0 && latestCandle
      ? ((close - prevClose) / prevClose) * 100
      : null;

  // Enforce consistent timeframe (never mix 1d, 1h, and 30m)
  const hasTimeframeMismatch =
    candles.some((c) => c.timeframe && c.timeframe !== expectedTf) ||
    benchmarkCandles.some((b) => b.timeframe && b.timeframe !== expectedTf);

  // Compute 20-bar average traded value (INR)
  let avgTradedValue20d: number | null = instrument.avgTradedValue20d;
  if (n >= 20) {
    let sumTv = 0;
    for (let i = n - 20; i < n; i++) {
      sumTv += candles[i].close * candles[i].volume;
    }
    avgTradedValue20d = sumTv / 20;
  }

  // Warmup confidence based on completed bars evaluated
  const preferredWarmup = rankConfig.liquidityFilters.preferredWarmup ?? MARKET_CONFIG.preferredWarmupBars;
  const minActualObs = Math.max(MARKET_CONFIG.minimumWarmupBars, rankConfig.liquidityFilters.minObservations || 205);
  const warmupConfidence: StockRankingRecord['warmupConfidence'] =
    n >= preferredWarmup ? 'FULL' : n >= minActualObs ? 'REDUCED_WARMUP' : 'INSUFFICIENT';

  // Exclusions: non-equity always excluded if flag set; other filters ONLY apply if explicitly enabled
  let exclusionReason: string | null = null;
  const lf = rankConfig.liquidityFilters;
  if (lf.excludeNonEquity && instrument.isNonEquity) {
    exclusionReason = `Non-equity instrument (${instrument.series})`;
  } else if (lf.enabled) {
    if (n < lf.minObservations) {
      exclusionReason = `Insufficient history (${n} < ${lf.minObservations} completed ${tfLabel} candles)`;
    } else if (close < lf.minPrice) {
      exclusionReason = `Price ₹${close.toFixed(2)} below minimum ₹${lf.minPrice}`;
    } else if (avgTradedValue20d !== null && avgTradedValue20d < lf.minAvgTradedValue) {
      const cr = (avgTradedValue20d / 1e7).toFixed(2);
      const minCr = (lf.minAvgTradedValue / 1e7).toFixed(2);
      exclusionReason = `20-bar avg traded value ₹${cr} Cr below ₹${minCr} Cr`;
    }
  }

  const shared = buildSharedIndicatorSeries(candles, indConfig);
  const dsOut = evaluateDailySwingPro(candles, indConfig.dailySwing, { shared, expectedTimeframe: expectedTf });
  const mrsOut = evaluateMansfieldRS(candles, benchmarkCandles, indConfig.mansfield, { expectedTimeframe: expectedTf });
  const sqzOut = evaluateSqueezeMomentum(candles, indConfig.squeeze, { shared, expectedTimeframe: expectedTf });
  const ceOut = evaluateChandelierExit(candles, indConfig.chandelier, { shared, expectedTimeframe: expectedTf });
  const vcpOut = evaluateVcpMinervini(candles, indConfig.vcp, { shared, expectedTimeframe: expectedTf });

  const evaluations = {
    dailySwing: dsOut.evaluation,
    mansfield: mrsOut.evaluation,
    squeeze: sqzOut.evaluation,
    chandelier: ceOut.evaluation,
    vcp: vcpOut.evaluation,
  };

  const strategyMeta = [
    { key: 'dailySwing', label: 'Swing Trader PRO', eval: evaluations.dailySwing, bidirectional: true },
    { key: 'mansfield', label: 'Mansfield RS', eval: evaluations.mansfield, bidirectional: true },
    { key: 'squeeze', label: 'Squeeze Momentum', eval: evaluations.squeeze, bidirectional: true },
    { key: 'chandelier', label: 'Chandelier Exit', eval: evaluations.chandelier, bidirectional: true },
    { key: 'vcp', label: 'VCP-Minervini', eval: evaluations.vcp, bidirectional: false },
  ] as const;

  const validStrategies = strategyMeta.filter((s) => s.eval.isValid);
  const missingStrategies = strategyMeta.filter((s) => !s.eval.isValid).map((s) => s.label);
  const availableStrategies = validStrategies.length;
  const strategyCoverage = `${availableStrategies}/5`;

  if (exclusionReason) {
    return {
      timeframe: expectedTf,
      candleStart,
      candleEnd,
      durationMinutes,
      sessionDate,
      instrumentId: instrument.id,
      symbol: instrument.symbol,
      companyName: instrument.companyName,
      exchange: instrument.exchange,
      sector: instrument.sector,
      close,
      prevClose,
      changePct,
      avgTradedValue20d,
      bullishScore: null,
      bearishScore: null,
      opportunityScore: null,
      opportunityBreakdown: null,
      netDirectionalScore: null,
      directionalClassification: 'EXCLUDED',
      bullishAgreementCount: 0,
      bearishAgreementCount: 0,
      availableStrategies,
      missingStrategies,
      strategyCoverage,
      category: 'EXCLUDED',
      classification: 'Incomplete',
      lifecycle: 'NONE',
      latestSignal: null,
      signalAge: null,
      setupType: null,
      hasFreshEntry: false,
      dataQualityStatus: 'EXCLUDED',
      dataQualityClass: 'UNAVAILABLE',
      dataConfidence: 0,
      warmupConfidence,
      barsEvaluated: n,
      isStaleCandle,
      exclusionReason,
      scoreExplanation: exclusionReason,
      primarySource: latestCandle?.source ?? instrument.primarySource,
      evaluations,
      bullishContributions: {},
      bearishContributions: {},
      indicatorConfigVersion: indConfig.version,
      rankingConfigVersion: rankConfig.version,
    };
  }

  // Only mark wholly INCOMPLETE if timeframe mismatch, quarantined discrepancy, or ZERO valid indicators
  if (hasTimeframeMismatch || hasUnresolvedDiscrepancy || availableStrategies === 0) {
    const dataQualityClass: DataQualityClassification = hasUnresolvedDiscrepancy
      ? 'PROVIDER_CONFLICT'
      : n === 0
        ? 'UNAVAILABLE'
        : 'INSUFFICIENT_WARMUP';

    const reasonText = hasUnresolvedDiscrepancy
      ? 'Quarantined cross-provider data discrepancy'
      : hasTimeframeMismatch
        ? `Timeframe mismatch (requires ${tfLabel} candles only)`
        : n === 0
          ? `No completed ${tfLabel} candles stored for this instrument`
          : `Insufficient ${tfLabel} history for indicator warmup (${n} bars available)`;

    return {
      timeframe: expectedTf,
      candleStart,
      candleEnd,
      durationMinutes,
      sessionDate,
      instrumentId: instrument.id,
      symbol: instrument.symbol,
      companyName: instrument.companyName,
      exchange: instrument.exchange,
      sector: instrument.sector,
      close,
      prevClose,
      changePct,
      avgTradedValue20d,
      bullishScore: null,
      bearishScore: null,
      opportunityScore: null,
      opportunityBreakdown: null,
      netDirectionalScore: null,
      directionalClassification: 'INCOMPLETE',
      bullishAgreementCount: 0,
      bearishAgreementCount: 0,
      availableStrategies: 0,
      missingStrategies,
      strategyCoverage: '0/5',
      category: 'INCOMPLETE',
      classification: 'Incomplete',
      lifecycle: 'NONE',
      latestSignal: null,
      signalAge: null,
      setupType: null,
      hasFreshEntry: false,
      dataQualityStatus: hasUnresolvedDiscrepancy ? 'DISCREPANCY' : 'INCOMPLETE',
      dataQualityClass,
      dataConfidence: 0,
      warmupConfidence,
      barsEvaluated: n,
      isStaleCandle,
      exclusionReason: reasonText,
      scoreExplanation: reasonText,
      primarySource: latestCandle?.source ?? instrument.primarySource,
      evaluations,
      bullishContributions: {},
      bearishContributions: {},
      indicatorConfigVersion: indConfig.version,
      rankingConfigVersion: rankConfig.version,
    };
  }

  // V4 Partial-Indicator Normalization:
  // Normalize bullish weights across valid bullish-applicable strategies,
  // and normalize bearish weights across valid bidirectional strategies (VCP is bullish-only).
  const w = rankConfig.weights;
  const dsValid = evaluations.dailySwing.isValid;
  const mrsValid = evaluations.mansfield.isValid;
  const sqzValid = evaluations.squeeze.isValid;
  const ceValid = evaluations.chandelier.isValid;
  const vcpValid = evaluations.vcp.isValid;

  const bullDenom =
    (dsValid ? w.dailySwing : 0) +
    (mrsValid ? w.mansfield : 0) +
    (sqzValid ? w.squeeze : 0) +
    (ceValid ? w.chandelier : 0) +
    (vcpValid ? w.vcp : 0);

  const bearDenom =
    (dsValid ? w.dailySwing : 0) +
    (mrsValid ? w.mansfield : 0) +
    (sqzValid ? w.squeeze : 0) +
    (ceValid ? w.chandelier : 0);

  const dsBull = dsValid ? Number(evaluations.dailySwing.values.bullDirectionalStrength ?? 0) : 0;
  const dsBear = dsValid ? Number(evaluations.dailySwing.values.bearDirectionalStrength ?? 0) : 0;
  const mrsBull = mrsValid ? Number(evaluations.mansfield.values.bullDirectionalStrength ?? 0) : 0;
  const mrsBear = mrsValid ? Number(evaluations.mansfield.values.bearDirectionalStrength ?? 0) : 0;
  const sqzBull = sqzValid ? Number(evaluations.squeeze.values.bullDirectionalStrength ?? 0) : 0;
  const sqzBear = sqzValid ? Number(evaluations.squeeze.values.bearDirectionalStrength ?? 0) : 0;
  const ceBull = ceValid ? Number(evaluations.chandelier.values.bullDirectionalStrength ?? 0) : 0;
  const ceBear = ceValid ? Number(evaluations.chandelier.values.bearDirectionalStrength ?? 0) : 0;
  const vcpBull = vcpValid ? Number(evaluations.vcp.values.bullDirectionalStrength ?? 0) : 0;

  const bullishContributions: Record<string, number> = {
    dailySwing: dsValid && bullDenom > 0 ? (100 * w.dailySwing * dsBull) / bullDenom : 0,
    mansfield: mrsValid && bullDenom > 0 ? (100 * w.mansfield * mrsBull) / bullDenom : 0,
    squeeze: sqzValid && bullDenom > 0 ? (100 * w.squeeze * sqzBull) / bullDenom : 0,
    chandelier: ceValid && bullDenom > 0 ? (100 * w.chandelier * ceBull) / bullDenom : 0,
    vcp: vcpValid && bullDenom > 0 ? (100 * w.vcp * vcpBull) / bullDenom : 0,
  };

  const bearishContributions: Record<string, number> = {
    dailySwing: dsValid && bearDenom > 0 ? (100 * w.dailySwing * dsBear) / bearDenom : 0,
    mansfield: mrsValid && bearDenom > 0 ? (100 * w.mansfield * mrsBear) / bearDenom : 0,
    squeeze: sqzValid && bearDenom > 0 ? (100 * w.squeeze * sqzBear) / bearDenom : 0,
    chandelier: ceValid && bearDenom > 0 ? (100 * w.chandelier * ceBear) / bearDenom : 0,
  };

  const bullishScore = Object.values(bullishContributions).reduce((a, b) => a + b, 0);
  const bearishScore = Object.values(bearishContributions).reduce((a, b) => a + b, 0);
  const netDirectionalScore = bullishScore - bearishScore;

  // Bidirectional agreement counted separately from VCP
  const bidirectional = [
    evaluations.dailySwing,
    evaluations.mansfield,
    evaluations.squeeze,
    evaluations.chandelier,
  ].filter((e) => e.isValid);

  const bullishAgreementCount = bidirectional.filter((e) => e.direction === 'BULLISH').length;
  const bearishAgreementCount = bidirectional.filter((e) => e.direction === 'BEARISH').length;

  const directionalClassification = classifyDirectionalOutcome(
    bullishScore,
    bearishScore,
    rankConfig,
    bullishAgreementCount,
    bearishAgreementCount
  );

  let category: OpportunityCategory = 'NEUTRAL_WATCHLIST';
  if (directionalClassification === 'BULLISH') {
    category = 'BULLISH_QUALIFIED';
  } else if (directionalClassification === 'BEARISH') {
    category = 'BEARISH_QUALIFIED';
  } else if (bullishAgreementCount >= 2 && bearishAgreementCount >= 2) {
    category = 'MIXED';
  }

  const dominantScore =
    directionalClassification === 'BEARISH'
      ? bearishScore
      : directionalClassification === 'BULLISH'
        ? bullishScore
        : Math.max(bullishScore, bearishScore);

  const dsEvent = evaluations.dailySwing.event;
  const vcpEvent = evaluations.vcp.event;
  const ceEvent = evaluations.chandelier.event;
  const sqzEvent = evaluations.squeeze.event;
  const mrsEvent = evaluations.mansfield.event;

  const hasFreshEntry =
    dsEvent === 'STRONG_BUY' ||
    dsEvent === 'BUY' ||
    dsEvent === 'STRONG_SELL' ||
    dsEvent === 'SELL' ||
    vcpEvent === 'VCP_BREAKOUT' ||
    ceEvent === 'BUY' ||
    ceEvent === 'SELL' ||
    sqzEvent === 'SQUEEZE_RELEASE_BULL' ||
    sqzEvent === 'SQUEEZE_RELEASE_BEAR' ||
    mrsEvent === 'ZERO_CROSS_UP' ||
    mrsEvent === 'ZERO_CROSS_DOWN';

  const isExitEvent =
    dsEvent === 'LONG_STOP' ||
    dsEvent === 'LONG_TARGET' ||
    dsEvent === 'SHORT_STOP' ||
    dsEvent === 'SHORT_TARGET' ||
    vcpEvent === 'VCP_BREAKOUT_EXIT';

  const signalAge = evaluations.dailySwing.signalAge ?? evaluations.chandelier.signalAge ?? evaluations.squeeze.signalAge ?? null;

  let lifecycle: SetupLifecycle = 'NONE';
  if (isExitEvent) {
    lifecycle = 'EXIT_OR_INVALIDATION';
  } else if (hasFreshEntry) {
    lifecycle = 'FRESH_OPPORTUNITY';
  } else if (
    Boolean(evaluations.dailySwing.values.activeTrade) ||
    Boolean(evaluations.vcp.values.inBreakout)
  ) {
    lifecycle = 'ACTIVE_SETUP';
  } else if (
    signalAge !== null &&
    signalAge > rankConfig.staleSignalThresholdDays &&
    dominantScore < 50
  ) {
    lifecycle = 'STALE_HISTORICAL';
  } else if (dominantScore >= 50) {
    lifecycle = 'DEVELOPING_SETUP';
  }

  // Data Quality Classification & Data Confidence (0-100)
  let dataQualityClass: DataQualityClassification;
  if (isStaleCandle) {
    dataQualityClass = 'STALE';
  } else if (!mrsValid) {
    dataQualityClass = 'MISSING_BENCHMARK';
  } else if (n < minActualObs) {
    dataQualityClass = 'INSUFFICIENT_WARMUP';
  } else if (availableStrategies < 5) {
    dataQualityClass = 'INCOMPLETE_HISTORY';
  } else {
    dataQualityClass =
      latestCandle?.dataQuality === 'VERIFIED' ? 'VERIFIED' : 'VALID_SINGLE_SOURCE';
  }

  const warmupFactor = warmupConfidence === 'FULL' ? 1.0 : warmupConfidence === 'REDUCED_WARMUP' ? 0.85 : 0.6;
  const staleFactor = isStaleCandle ? 0.7 : 1.0;
  let dataConfidence = Math.round((availableStrategies / 5) * 100 * warmupFactor * staleFactor);
  if (!mrsValid) dataConfidence = Math.min(dataConfidence, 82);
  dataConfidence = Math.max(10, Math.min(100, dataConfidence));

  // Duration-adjusted RVOL for display & liquidity quality (2.0x on 15:15-15:30 15m closing bar)
  const rawRvol =
    typeof evaluations.dailySwing.values.rvol === 'number'
      ? evaluations.dailySwing.values.rvol
      : null;
  const durationFactor = expectedTf === '30m' ? getSessionSlotDurationFactor(durationMinutes) : 1.0;
  const rvol20 = rawRvol !== null ? Number((rawRvol * durationFactor).toFixed(2)) : null;

  const atrPct14 =
    typeof evaluations.dailySwing.values.atrPct === 'number'
      ? Number(evaluations.dailySwing.values.atrPct.toFixed(3))
      : null;
  const mansfieldRsm =
    typeof evaluations.mansfield.values.currentRsm === 'number'
      ? Number(evaluations.mansfield.values.currentRsm.toFixed(2))
      : null;

  const dominantExtensionAtr =
    directionalClassification === 'BEARISH'
      ? (typeof evaluations.dailySwing.values.bearExtensionAtr === 'number'
          ? evaluations.dailySwing.values.bearExtensionAtr
          : null)
      : (typeof evaluations.dailySwing.values.bullExtensionAtr === 'number'
          ? evaluations.dailySwing.values.bullExtensionAtr
          : null);

  const freshness = classifySignalFreshness({
    hasFreshEntry,
    isExitEvent,
    signalAge,
    activeTradeOrBreakout:
      Boolean(evaluations.dailySwing.values.activeTrade) || Boolean(evaluations.vcp.values.inBreakout),
    dominantExtensionAtr,
    histColor:
      typeof evaluations.squeeze.values.histColor === 'string'
        ? evaluations.squeeze.values.histColor
        : null,
    dominantDirection: directionalClassification,
  });

  const liquidityQualityScore = computeLiquidityQualityScore(avgTradedValue20d, rvol20, expectedTf);
  const setupQualityScore = computeSetupQualityScore({
    dominantDirection: directionalClassification,
    alignedCount:
      directionalClassification === 'BEARISH' ? bearishAgreementCount : bullishAgreementCount,
    validBidirectionalCount: bidirectional.length,
    dominantExtensionAtr,
    atrPct14,
    hasVcpOrSqueezeReadiness:
      Boolean(evaluations.vcp.values.vcpActive) ||
      Boolean(evaluations.squeeze.values.freshRelease) ||
      Boolean(evaluations.squeeze.values.sqzOn),
  });

  const opportunity = computeOpportunityQuality({
    strategyConfluenceScore: dominantScore,
    signalFreshnessScore: freshness.score,
    liquidityQualityScore,
    setupQualityScore,
    dataConfidenceScore: dataConfidence,
    availableStrategies,
    weights: rankConfig.opportunityWeights,
  });

  const researchLevels = buildResearchLevels({
    candles,
    close,
    directionalClassification,
    evaluations,
    signalAge,
  });

  const latestSignal =
    dsEvent ??
    (evaluations.dailySwing.values.lastHistoricalSignal as string | null) ??
    ceEvent ??
    vcpEvent ??
    sqzEvent ??
    mrsEvent ??
    null;

  const setupType =
    (evaluations.dailySwing.values.setupType as string | null) ??
    (evaluations.vcp.values.breakoutNow
      ? 'VCP_BREAKOUT'
      : evaluations.vcp.values.vcpPotential
        ? 'VCP_CONTRACTION'
        : evaluations.squeeze.values.freshRelease
          ? 'SQUEEZE_RELEASE'
          : null);

  const partialSuffix =
    availableStrategies < 5
      ? ` Evaluated ${strategyCoverage} strategies (missing: ${missingStrategies.join(', ')}; confidence ${dataConfidence}%).`
      : ` ${n} ${tfLabel} bars (${warmupConfidence === 'FULL' ? 'Full 750+ bar warmup' : 'Reduced warmup'}).`;

  const scoreExplanation =
    directionalClassification === 'BULLISH'
      ? `Bullish Opportunity ${opportunity.score.toFixed(1)} · Confluence ${bullishScore.toFixed(1)} vs Bearish ${bearishScore.toFixed(1)} (Net +${netDirectionalScore.toFixed(1)}).${partialSuffix}`
      : directionalClassification === 'BEARISH'
        ? `Bearish Opportunity ${opportunity.score.toFixed(1)} · Confluence ${bearishScore.toFixed(1)} vs Bullish ${bullishScore.toFixed(1)} (Net ${netDirectionalScore.toFixed(1)}).${partialSuffix}`
        : `Neutral tie (Bullish ${bullishScore.toFixed(1)} = Bearish ${bearishScore.toFixed(1)}).${partialSuffix}`;

  return {
    timeframe: expectedTf,
    candleStart,
    candleEnd,
    durationMinutes,
    sessionDate,
    instrumentId: instrument.id,
    symbol: instrument.symbol,
    companyName: instrument.companyName,
    exchange: instrument.exchange,
    sector: instrument.sector,
    close,
    prevClose,
    changePct,
    avgTradedValue20d,
    bullishScore,
    bearishScore,
    opportunityScore: opportunity.score,
    opportunityBreakdown: opportunity.breakdown,
    netDirectionalScore,
    directionalClassification,
    bullishAgreementCount,
    bearishAgreementCount,
    availableStrategies,
    missingStrategies,
    strategyCoverage,
    category,
    classification: classifyScore(dominantScore),
    lifecycle,
    signalFreshness: freshness.state,
    latestSignal,
    signalAge,
    setupType,
    hasFreshEntry,
    dataQualityStatus: availableStrategies === 5 ? 'COMPLETE' : 'INCOMPLETE',
    dataQualityClass,
    dataConfidence,
    warmupConfidence,
    barsEvaluated: n,
    isStaleCandle,
    rvol20,
    atrPct14,
    mansfieldRsm,
    researchLevels,
    exclusionReason: null,
    scoreExplanation,
    primarySource: latestCandle?.source ?? instrument.primarySource,
    evaluations,
    bullishContributions,
    bearishContributions,
    indicatorConfigVersion: indConfig.version,
    rankingConfigVersion: rankConfig.version,
  };
}

/**
 * Deterministic V4 directional sort:
 * 1. Opportunity Quality Score desc (falls back to directional strategy confluence)
 * 2. Primary directional confluence score desc
 * 3. Available strategies count desc (full 5/5 beats partial)
 * 4. Directional agreement count desc
 * 5. Fresh entry event priority
 * 6. Signal recency (smaller age in completed 30M candles first)
 * 7. Average traded value desc
 * 8. Symbol asc
 */
export function sortDirectionalRankings(
  rows: StockRankingRecord[],
  side: 'BULLISH' | 'BEARISH'
): StockRankingRecord[] {
  return [...rows].sort((a, b) => {
    const oppA = a.opportunityScore ?? (side === 'BULLISH' ? a.bullishScore : a.bearishScore) ?? -1;
    const oppB = b.opportunityScore ?? (side === 'BULLISH' ? b.bullishScore : b.bearishScore) ?? -1;
    if (oppB !== oppA) return oppB - oppA;

    const scoreA = (side === 'BULLISH' ? a.bullishScore : a.bearishScore) ?? -1;
    const scoreB = (side === 'BULLISH' ? b.bullishScore : b.bearishScore) ?? -1;
    if (scoreB !== scoreA) return scoreB - scoreA;

    const covA = a.availableStrategies ?? 5;
    const covB = b.availableStrategies ?? 5;
    if (covB !== covA) return covB - covA;

    const agrA = side === 'BULLISH' ? a.bullishAgreementCount : a.bearishAgreementCount;
    const agrB = side === 'BULLISH' ? b.bullishAgreementCount : b.bearishAgreementCount;
    if (agrB !== agrA) return agrB - agrA;

    if (a.hasFreshEntry !== b.hasFreshEntry) return a.hasFreshEntry ? -1 : 1;

    const ageA = a.signalAge ?? 99999;
    const ageB = b.signalAge ?? 99999;
    if (ageA !== ageB) return ageA - ageB;

    const tvA = a.avgTradedValue20d ?? 0;
    const tvB = b.avgTradedValue20d ?? 0;
    if (tvB !== tvA) return tvB - tvA;

    return a.symbol.localeCompare(b.symbol);
  });
}
