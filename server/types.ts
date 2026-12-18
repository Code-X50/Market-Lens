export type AdjustmentMode = 'RAW' | 'TRADINGVIEW_ADJUSTED';
export type Timeframe = '30m' | '1h' | '2h' | '1d' | '1w';

export type DataQualityClassification =
  | 'VERIFIED'
  | 'VALID_SINGLE_SOURCE'
  | 'STALE'
  | 'INCOMPLETE_HISTORY'
  | 'INSUFFICIENT_WARMUP'
  | 'MISSING_BENCHMARK'
  | 'PROVIDER_CONFLICT'
  | 'UNAVAILABLE';

export type SignalFreshnessState =
  | 'NEW_SIGNAL'
  | 'ACTIVE_SETUP'
  | 'CONTINUING_TREND'
  | 'EXTENDED_MOVE'
  | 'WEAKENING_SIGNAL';

export type StrategyProfile = 'SOURCE_PARITY_30M' | 'EXPERIMENTAL_SWING_30M';

export interface DailyCandle {
  instrumentId: string;
  symbol: string;
  exchange: string;
  timeframe?: Timeframe;
  candleStart?: string; // ISO-8601 UTC timestamp for 30M/1H bars; optional on legacy 1D
  candleEnd?: string;
  durationMinutes?: number;
  sessionDate: string; // YYYY-MM-DD (Asia/Kolkata session date)
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  source: string;
  sourceInterval?: string;
  isSessionPartial?: boolean;
  dataQuality?: DataQualityClassification | string;
  adjustmentMode: AdjustmentMode | string;
  isFinal: boolean;
  fetchedAt: string;
}

export interface MarketCandle extends DailyCandle {
  timeframe: Timeframe;
  candleStart: string;
  candleEnd: string;
  durationMinutes: number;
}

export interface BenchmarkCandle {
  symbol: string; // e.g., NIFTY50
  exchange: string;
  timeframe?: Timeframe;
  candleStart?: string;
  candleEnd?: string;
  durationMinutes?: number;
  sessionDate: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  source: string;
  sourceInterval?: string;
  isSessionPartial?: boolean;
  isFinal: boolean;
  fetchedAt: string;
}

export interface CorporateAction {
  id?: number;
  symbol: string;
  exchange: string;
  isin?: string | null;
  exDate: string;
  actionType: string; // split | bonus | dividend | rights | demerger | other
  ratioNumerator?: number | null;
  ratioDenominator?: number | null;
  cashAmount?: number | null;
  rawSubject?: string | null;
  source: string;
}

export interface Instrument {
  id: string; // e.g., NSE:RELIANCE
  symbol: string;
  companyName: string;
  exchange: 'NSE' | 'BSE';
  isin: string | null;
  series: string;
  sector: string | null;
  isNonEquity: boolean;
  listingStatus: 'ACTIVE' | 'DELISTED' | 'SUSPENDED';
  dataCoverageDays: number;
  dataCoverage1h?: number;
  dataCoverage30m?: number;
  latestSessionDate: string | null;
  latest1hCandle?: string | null;
  latest30mCandle?: string | null;
  latestClose: number | null;
  prevClose: number | null;
  latest1hClose?: number | null;
  prev1hClose?: number | null;
  latest30mClose?: number | null;
  prev30mClose?: number | null;
  avgTradedValue20d: number | null;
  primarySource: string | null;
}

export type IndicatorDirection = 'BULLISH' | 'BEARISH' | 'NEUTRAL' | 'UNAVAILABLE';

export interface IndicatorEvaluation {
  indicatorId: string;
  sourceVersion: string;
  timeframe?: Timeframe;
  dataDate: string;
  candleStart?: string;
  direction: IndicatorDirection;
  event: string | null;
  eventDate: string | null;
  signalAge: number | null;
  strength: number;
  values: Record<string, number | string | boolean | null>;
  passedConditions: string[];
  failedConditions: string[];
  explanation: string;
  isValid: boolean;
}

export interface DailySwingParams {
  fastEmaLength: number;        // 10
  pullbackEmaLength: number;    // 21
  trendSmaLength: number;       // 50
  majorTrendSmaLength: number;  // 200
  supertrendAtrPeriod: number;  // 10
  supertrendFactor: number;     // 3.0
  breakoutLookback: number;     // 10
  pullbackAtrAllowance: number; // 0.75
  maxExtensionAtr: number;      // 2.0
  rsiLength: number;            // 14
  rvolLookback: number;         // 20
  minNormalRvol: number;        // 1.0
  minStrongRvol: number;        // 1.2
  atrLength: number;            // 14
  minAtrPct: number;            // 0.75
  swingStopLookback: number;    // 5
  stopBufferAtr: number;        // 0.10
  rewardRiskMultiple: number;   // 2.0
}

export interface MansfieldParams {
  benchmarkSymbol: string; // NIFTY50
  smoothingLength: number; // 200
}

export type SqueezeCalculationMode = 'EXACT_SOURCE' | 'CORRECTED';

export interface SqueezeParams {
  bbLength: number;        // 20
  bbMultiplier: number;    // 2.0
  kcLength: number;        // 20
  kcMultiplier: number;    // 1.5
  useTrueRange: boolean;   // true
  mode: SqueezeCalculationMode;
}

export interface ChandelierParams {
  atrPeriod: number;       // 22
  atrMultiplier: number;   // 3.0
  useCloseExtremum: boolean; // true
  awaitConfirmation: boolean; // true
}

export interface VcpParams {
  vcpPeriod: number;           // 50
  pivotLookback: number;       // 20
  volatilityTolerance: number; // 1.1
  volumeExitPeriod: number;    // 5
  rangeExitPeriod: number;     // 5
  vcpCountdown: number;        // 5
  emaPeriod: number;           // 50
  atrPeriod: number;           // 14
  experimentalInverseEnabled: boolean; // false
}

export interface IndicatorConfigBundle {
  version: number;
  label: string;
  isDefaultMode: boolean;
  strategyProfile?: StrategyProfile;
  dailySwing: DailySwingParams;
  mansfield: MansfieldParams;
  squeeze: SqueezeParams;
  chandelier: ChandelierParams;
  vcp: VcpParams;
  updatedAt: string;
}

export interface OpportunityQualityWeights {
  strategyConfluence: number; // 60
  signalFreshness: number;    // 15
  liquidityQuality: number;   // 10
  setupQuality: number;       // 10
  dataConfidence: number;     // 5
}

export interface RankingConfig {
  version: number;
  strategyProfile?: StrategyProfile;
  weights: {
    dailySwing: number;  // 30
    mansfield: number;   // 20
    squeeze: number;     // 20
    chandelier: number;  // 15
    vcp: number;         // 15
  };
  opportunityWeights?: OpportunityQualityWeights;
  minConfluenceScore: number;      // 0 (disabled by default in V4)
  minAlignedBidirectional: number; // 0 (disabled by default in V4)
  minOpposingMargin: number;       // 0 (disabled by default in V4)
  liquidityFilters: {
    enabled: boolean;           // false by default in V4
    minPrice: number;           // 20
    minAvgTradedValue: number;  // 10_000_000 (1 crore INR)
    minObservations: number;    // 205 actual indicator min
    preferredWarmup: number;    // 750
    excludeNonEquity: boolean;  // true
  };
  staleSignalThresholdDays: number; // 10 bars
  updatedAt: string;
}

export type SignalClassification =
  | 'Very high confluence'
  | 'High confluence'
  | 'Moderate confluence'
  | 'Developing setup'
  | 'Low confluence';

export type OpportunityCategory =
  | 'BULLISH_QUALIFIED'
  | 'BEARISH_QUALIFIED'
  | 'MIXED'
  | 'NEUTRAL_WATCHLIST'
  | 'INCOMPLETE'
  | 'EXCLUDED';

export type DirectionalClassification = 'BULLISH' | 'BEARISH' | 'NEUTRAL' | 'INCOMPLETE' | 'EXCLUDED';

export type SetupLifecycle =
  | 'FRESH_OPPORTUNITY'
  | 'ACTIVE_SETUP'
  | 'DEVELOPING_SETUP'
  | 'STALE_HISTORICAL'
  | 'EXIT_OR_INVALIDATION'
  | 'NONE';

export interface OpportunityQualityBreakdown {
  strategyConfluenceScore: number; // 0-100
  signalFreshnessScore: number;    // 0-100
  liquidityQualityScore: number;   // 0-100
  setupQualityScore: number;       // 0-100
  dataConfidenceScore: number;     // 0-100
  weightsUsed: OpportunityQualityWeights;
  note: string;
}

export interface ResearchLevels {
  completedClose: number;
  breakoutLevel: number | null;
  breakdownLevel: number | null;
  recentSupport: number | null;
  recentResistance: number | null;
  chandelierExitLevel: number | null;
  atr14: number | null;
  atrPct14: number | null;
  invalidationLevel: number | null;
  targetReference: number | null;
  illustrativeRiskReward: number | null;
  signalAgeBars: number | null;
  horizonLabel: string;
  bearishCashEquityNote: string | null;
}

export interface StockRankingRecord {
  timeframe?: Timeframe;
  candleStart?: string;
  candleEnd?: string;
  durationMinutes?: number;
  sessionDate: string;
  instrumentId: string;
  symbol: string;
  companyName: string;
  exchange: string;
  sector: string | null;
  close: number;
  prevClose: number | null;
  changePct: number | null;
  avgTradedValue20d: number | null;
  bullishScore: number | null;
  bearishScore: number | null;
  opportunityScore?: number | null;
  opportunityBreakdown?: OpportunityQualityBreakdown | null;
  netDirectionalScore?: number | null;
  directionalClassification?: DirectionalClassification;
  bullishAgreementCount: number;
  bearishAgreementCount: number;
  availableStrategies?: number;
  missingStrategies?: string[];
  strategyCoverage?: string;
  category: OpportunityCategory;
  classification: SignalClassification | 'Incomplete';
  lifecycle: SetupLifecycle;
  signalFreshness?: SignalFreshnessState;
  latestSignal: string | null;
  signalAge: number | null;
  setupType: string | null;
  hasFreshEntry: boolean;
  dataQualityStatus: 'COMPLETE' | 'INCOMPLETE' | 'DISCREPANCY' | 'EXCLUDED';
  dataQualityClass?: DataQualityClassification;
  dataConfidence?: number; // 0-100
  warmupConfidence?: 'FULL' | 'REDUCED_WARMUP' | 'INSUFFICIENT';
  barsEvaluated?: number;
  isStaleCandle?: boolean;
  rvol20?: number | null;
  atrPct14?: number | null;
  mansfieldRsm?: number | null;
  researchLevels?: ResearchLevels | null;
  exclusionReason: string | null;
  scoreExplanation?: string;
  primarySource: string | null;
  evaluations: {
    dailySwing: IndicatorEvaluation;
    mansfield: IndicatorEvaluation;
    squeeze: IndicatorEvaluation;
    chandelier: IndicatorEvaluation;
    vcp: IndicatorEvaluation;
  };
  bullishContributions: Record<string, number>;
  bearishContributions: Record<string, number>;
  indicatorConfigVersion: number;
  rankingConfigVersion: number;
}

export interface ScanJob {
  id: string;
  jobType?: 'SYNC' | 'SCAN' | 'HIST_INIT';
  timeframe?: Timeframe;
  candleStart?: string | null;
  universeId: string;
  sessionDate: string;
  status: 'PENDING' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'INCOMPLETE' | 'FAILED' | 'CANCELLED';
  totalInstruments: number;
  processedInstruments: number;
  succeededCount: number;
  excludedCount: number;
  incompleteCount: number;
  failedCount: number;
  bullishQualifiedCount: number;
  bearishQualifiedCount: number;
  activeProvider: string;
  benchmarkStatus: string;
  startedAt: string;
  completedAt: string | null;
  message: string | null;
}

export interface ParityReportRow {
  indicator: string;
  referenceCandles: number;
  comparedOutputs: number;
  maxNumericalError: number | null;
  mismatchedEvents: number;
  status: 'PASS' | 'FAIL' | 'NOT_YET_VERIFIED';
  details: string;
}

// ============================================================================
// MarketLens V6 Multi-Timeframe Quantitative Engine Types
// ============================================================================

export type V6CalculationMode = 'EXACT_SOURCE' | 'ENHANCED_MULTI_TIMEFRAME';

export type V6IndicatorId =
  | 'DAILY_SWING_PRO'
  | 'OAT_MINERVINI'
  | 'LUXALGO_SR'
  | 'MANSFIELD_RS'
  | 'CHANDELIER_EXIT'
  | 'VCP_MINERVINI';

export type V6OpportunityClassification =
  | 'STRONG_BUY_CANDIDATE'
  | 'BUY_CANDIDATE'
  | 'WATCHLIST'
  | 'SETUP_FORMING'
  | 'BREAKOUT_READY'
  | 'ACTIVE_LONG'
  | 'HOLD'
  | 'REDUCE'
  | 'EXIT'
  | 'BEARISH_WATCH'
  | 'NEUTRAL'
  | 'AVOID'
  | 'STALE_DATA'
  | 'INSUFFICIENT_DATA';

export type V6PositionStatus =
  | 'NO_POSITION'
  | 'SETUP_ARMED'
  | 'ENTRY_SIGNAL'
  | 'ACTIVE_POSITION'
  | 'HOLD'
  | 'REDUCE'
  | 'EXIT'
  | 'CLOSED';

export interface V6ConditionCheck {
  name: string;
  passed: boolean | null; // null = unavailable
  mode: 'EXACT_SOURCE' | 'ENHANCED' | 'BOTH';
  detail: string;
}

export interface V6IndicatorResult {
  indicatorId: V6IndicatorId;
  moduleCode: 'DSP' | 'OAT' | 'SR' | 'MRS' | 'CE' | 'VCP';
  sourceVersion: string;
  licenseNote: string;
  calculationMode: V6CalculationMode;
  timeframe: Timeframe;
  candleStart: string | null;
  candleEnd: string | null;
  dataAvailableAt: string | null;
  calculatedAt: string;
  confirmedCandle: boolean;
  isValid: boolean;
  trendState: 'BULLISH' | 'BEARISH' | 'MIXED' | 'NEUTRAL' | 'UNAVAILABLE';
  momentumState: string | null;
  setupState: string | null;
  freshEvent: string | null;
  eventTimestamp: string | null;
  confirmationTimestamp: string | null;
  activeTradeState: 'LONG' | 'SHORT' | 'FLAT' | null;
  lastHistoricalSignal: string | null;
  lastExitEvent: string | null;
  signalAge: number | null;
  dataQuality: string;
  shortLabel: string; // Human-readable badge text (e.g. "Daily Bullish / 30M No Entry")
  metrics: Record<string, number | string | boolean | null>;
  conditions: V6ConditionCheck[];
  reasons: string[];
  blockingConditions: string[];
  knownLimitations: string[];
}

export interface V6ScoreComponent {
  key:
    | 'stockTrendQuality'
    | 'benchmarkRelativeStrength'
    | 'setupAndConsolidationQuality'
    | 'structuralSupportResistance'
    | 'momentumAndEntryConfirmation'
    | 'riskRewardAndEntryQuality';
  label: string;
  score: number;
  maxScore: number;
  explanation: string;
}

export interface V6RiskPlan {
  proposedEntry: number | null;
  initialStop: number | null;
  trailingStop: number | null;
  riskPerShare: number | null;
  riskPct: number | null;
  mechanicalTarget2R: number | null;
  nearestOverheadResistance: number | null;
  nearestUnderlyingSupport: number | null;
  availableUpsidePct: number | null;
  realisticRewardRisk: number | null;
  structuralInvalidationLevel: number | null;
  extensionFromEma21Atr: number | null;
  extensionFromPivotPct: number | null;
  isRiskValid: boolean;
  rejectionReasons: string[];
}

export interface V6ResearchPosition {
  id: string;
  symbol: string;
  instrumentId: string;
  strategySetup: string;
  engineVersion: string;
  status: V6PositionStatus;
  entrySignalTime: string | null;
  assumedExecutionTime: string | null;
  assumedEntryPrice: number | null;
  initialStop: number | null;
  initialRisk: number | null;
  targetPrice: number | null;
  trailingStop: number | null;
  lastEvaluationTime: string;
  exitReason: string | null;
  exitTime: string | null;
  exitPrice: number | null;
  realizedRMultiple: number | null;
  notes: string | null;
}

export interface V6StockDecisionRecord {
  engineVersion: string;
  calculationMode: V6CalculationMode;
  scanJobId: string;
  evaluatedAt: string;
  isHistoricalSnapshot: boolean;
  instrumentId: string;
  symbol: string;
  companyName: string;
  exchange: string;
  sector: string | null;
  latestPrice: number | null;
  changePct: number | null;
  classification: V6OpportunityClassification;
  setupCategory:
    | 'VCP_BREAKOUT'
    | 'EXTREME_VOLATILITY_COMPRESSION_BREAKOUT'
    | 'NORMAL_MOMENTUM_BREAKOUT'
    | 'EMA_PULLBACK'
    | 'STRUCTURAL_BREAKOUT'
    | 'CONFIRMED_BREAKOUT_RETEST'
    | 'NONE';
  opportunityScore: number; // 0-100 grouped score
  scoreComponents: V6ScoreComponent[];
  dataQualityState: string;
  setupQualityLabel: string;
  indicatorAgreementLabel: string;
  parityVerificationStatus: string;
  signalFreshnessLabel: string;
  historicalValidationStatus: 'UNVALIDATED_RESEARCH_HYPOTHESIS' | 'PARTIALLY_VALIDATED' | 'VALIDATED';
  timeframeFreshness: Record<string, {
    timeframe: Timeframe;
    status: string;
    expectedCandleStart: string;
    actualCandleStart: string | null;
    barCount: number;
    requiredMinBars: number;
    lagTradingSlots: number;
    provider: string | null;
  }>;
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
  riskPlan: V6RiskPlan;
  positionState: V6PositionStatus;
  position: V6ResearchPosition | null;
  decisionSummary: {
    qualifiedReasons: string[];
    failedConditions: string[];
    noBuyReasons: string[];
    watchlistReasons: string[];
    staleReasons: string[];
    invalidationReasons: string[];
  };
  hypotheticalShortNote: string | null;
}
