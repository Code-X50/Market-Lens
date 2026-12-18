/**
 * MarketLens V7 — Frontend TypeScript Contracts (mirrors /api/v7/* responses).
 */

export type V7Status =
  | 'POSITION_EXIT_ALERT'
  | 'POSITION_HOLD'
  | 'EARLY_ENTRY'
  | 'PREPARING'
  | 'FRESH_BREAKOUT'
  | 'BREAKOUT_RETEST'
  | 'BREAKOUT_TIME_UNVERIFIED'
  | 'POST_BREAKOUT'
  | 'RESISTANCE_TESTED'
  | 'EXTENDED'
  | 'INVALIDATED'
  | 'EXPIRED'
  | 'CONFLICTING_PIVOTS'
  | 'DATA_BLOCKED'
  | 'BEARISH_TREND'
  | 'NEUTRAL';

export type V7DashboardGroup =
  | 'EARLY_ENTRIES'
  | 'PREPARING'
  | 'BREAKOUTS_AND_RETESTS'
  | 'POSITIONS_AND_EXITS'
  | 'OTHER';

export type V7FailureCategory =
  | 'OK'
  | 'NEWLY_LISTED'
  | 'MISSING_HISTORY'
  | 'MISSING_BENCHMARK'
  | 'DELAYED'
  | 'STALE'
  | 'PARTIAL_AGGREGATION'
  | 'RATE_LIMITED'
  | 'UNMAPPED'
  | 'PROVIDER_FAILURE';

export interface V7CoverageDiagnostic {
  symbol: string;
  instrumentId: string;
  timeframe: '1d' | '1w' | '2h' | '30m';
  barsAvailable: number;
  barsRequired: number;
  expectedTimestamp: string | null;
  receivedTimestamp: string | null;
  provider: string | null;
  failureCategory: V7FailureCategory;
  failureDetail: string | null;
  lagTradingSlots: number;
  lastSyncAttemptAt: string | null;
  lastSyncSuccessAt: string | null;
}

export interface V7IndicatorResult {
  indicatorId: string;
  moduleCode: 'DSP' | 'OAT' | 'SR' | 'MRS' | 'CE' | 'VCP';
  sourceVersion: string;
  timeframe: string;
  isValid: boolean;
  trendState: string;
  setupState: string | null;
  freshEvent: string | null;
  eventTimestamp: string | null;
  confirmationTimestamp: string | null;
  activeTradeState: string | null;
  lastHistoricalSignal: string | null;
  lastExitEvent: string | null;
  shortLabel: string;
  metrics: Record<string, number | string | boolean | null>;
  reasons: string[];
  blockingConditions: string[];
  knownLimitations: string[];
}

export interface V7SetupPlan {
  id: string;
  symbol: string;
  setupType: 'TIGHT_BASE' | 'PULLBACK';
  status: string;
  createdAt: string;
  createdSessionDate: string;
  expiresAfterSession: string;
  sessionsRemaining: number;
  nextTriggerLevel: number;
  mainPivot: number;
  pivotSource: string;
  invalidationLevel: number;
  supportReference: number | null;
  supportSource: string | null;
  roomToResistancePct: number | null;
  rewardToRisk: number | null;
  triggeredAt: string | null;
  triggeredPrice: number | null;
  triggerCandleStart: string | null;
  invalidationReason: string | null;
}

export interface V7TrackedPosition {
  id: string;
  symbol: string;
  instrumentId: string;
  strategySetup: string;
  engineVersion: string;
  status: string;
  assumedEntryPrice: number | null;
  initialStop: number | null;
  initialRisk: number | null;
  targetPrice: number | null;
  trailingStop: number | null;
  lastEvaluationTime: string;
  notes: string | null;
  isSimulation: boolean;
}

export interface V7ImmutableEvent {
  eventKey: string;
  symbol: string;
  eventType: string;
  eventTime: string;
  sessionDate: string;
  candleTimestamp: string | null;
  price: number | null;
  summary: string;
  details: Record<string, unknown>;
}

export interface V7SymbolEvaluation {
  symbol: string;
  instrumentId: string;
  companyName: string;
  exchange: 'NSE' | 'BSE';
  sector: string | null;
  engineVersion: string;
  configVersion: number;
  evaluatedAt: string;
  benchmarkSymbol: string;

  status: V7Status;
  dashboardGroup: V7DashboardGroup;
  setupType: 'TIGHT_BASE' | 'PULLBACK' | 'BREAKOUT' | 'RETEST' | 'NONE';
  setupLabel: string;
  triggerLabel: string | null;
  nextActionText: string;
  signalAgeLabel: string | null;
  signalTimestamp: string | null;

  eligibility: {
    watchEligible: boolean;
    triggerEligible: boolean;
    isCachedSnapshot: boolean;
    isDelayed: boolean;
    isStale: boolean;
    dataStatusLabel: 'FRESH' | 'CACHED' | 'DELAYED' | 'STALE' | 'INCOMPLETE';
    blockingReasons: string[];
    warnings: string[];
    timeframes: Record<'1d' | '1w' | '2h' | '30m', V7CoverageDiagnostic>;
  };

  price: {
    displayPrice: number | null;
    displayPriceSource: '30M_CLOSE' | '1D_CLOSE' | 'NONE';
    displayPriceTimestamp: string | null;
    dailyClose: number | null;
    dailySessionDate: string | null;
    dailyChangePct: number | null;
    intraday30mClose: number | null;
    intraday30mTimestamp: string | null;
    intraday30mSessionDate: string | null;
    discrepancyPct: number | null;
    hasDiscrepancyWarning: boolean;
    discrepancyNote: string | null;
  };

  pivotResolution: {
    mainPivot: number | null;
    pivotSource: string;
    pivotSourceDate: string | null;
    pivotConfirmationDate: string | null;
    nearestOverheadBarrier: number | null;
    nearestOverheadSource: string | null;
    nativeOatPivot: number | null;
    nativeVcpPivot: number | null;
    hasUnresolvedConflict: boolean;
    conflictDetail: string | null;
  };

  activePlan: V7SetupPlan | null;

  risk: {
    referenceEntry: number | null;
    nextTrigger: number | null;
    mainResistance: number | null;
    invalidationLevel: number | null;
    riskPerShare: number | null;
    riskPct: number | null;
    roomToResistancePct: number | null;
    rewardToRisk: number | null;
    riskValid: boolean;
    riskNotes: string[];
  };

  scores: {
    trendStrength: number;
    earlyOpportunityScore: number;
    trendComponents: Array<{ label: string; score: number; max: number; detail: string }>;
    opportunityComponents: Array<{ label: string; score: number; max: number; detail: string }>;
  };

  rawModules: {
    mrs: V7IndicatorResult;
    dsp: V7IndicatorResult;
    oat: V7IndicatorResult;
    vcp: V7IndicatorResult;
    sr2h: V7IndicatorResult;
    sr1d: V7IndicatorResult;
    sr1w: V7IndicatorResult;
    ce2h: V7IndicatorResult;
  };

  position: V7TrackedPosition | null;
  positionExitSignal: {
    shouldExit: boolean;
    reason: string | null;
    trailingStop: number | null;
  } | null;

  reasons: string[];
  blockers: string[];
  events: V7ImmutableEvent[];
}

export interface V7SyncProgress {
  jobId: string;
  mode: string;
  universeId: string;
  status: 'PENDING' | 'RUNNING' | 'COMPLETED' | 'PARTIAL' | 'FAILED';
  totalSymbols: number;
  processedSymbols: number;
  dailySynced: number;
  dailySkippedFresh: number;
  dailyFailed: number;
  intraday30mSynced: number;
  intraday30mFailed: number;
  watchEligibleCount: number;
  triggerEligibleCount: number;
  startedAt: string;
  updatedAt: string;
  completedAt: string | null;
  message: string;
}

export interface V7PersistedAlert {
  id: number;
  dedupeKey: string;
  symbol: string;
  alertType: string;
  title: string;
  message: string;
  eventTime: string;
  price: number | null;
  triggerPrice: number | null;
  resistancePrice: number | null;
  invalidationPrice: number | null;
  acknowledged: boolean;
  createdAt: string;
}

export interface V7DashboardResponse {
  engineVersion: string;
  universeId: string;
  lastDataTimestamp: string | null;
  syncRunning: boolean;
  syncProgress: V7SyncProgress | null;
  dataStatus: {
    isCached: boolean;
    isDelayed: boolean;
    isStale: boolean;
    warning: string | null;
  };
  coverage: {
    totalSymbols: number;
    watchEligible: number;
    triggerEligible: number;
    insufficient: number;
    delayed: number;
    stale: number;
    newlyListed: number;
    benchmarkStatus: {
      NIFTY500: { bars: number; latestDate: string | null; ok: boolean };
      NIFTY50: { bars: number; latestDate: string | null; ok: boolean };
    };
  };
  emptyEarlyEntriesReason: string | null;
  sections: {
    earlyEntries: V7SymbolEvaluation[];
    preparing: V7SymbolEvaluation[];
    breakoutsAndRetests: V7SymbolEvaluation[];
    positionsAndExits: V7SymbolEvaluation[];
  };
  openPositions: V7TrackedPosition[];
  alerts: V7PersistedAlert[];
  unacknowledgedAlertsCount: number;
  marketStatus: {
    isOpen: boolean;
    statusLabel?: string;
    istDate: string;
    istTime: string;
  };
  scheduler: {
    enabled: boolean;
    mode: string;
    nextScheduledSync: {
      istLabel?: string;
      nextRunIso?: string;
    } | null;
    lastSyncAt: string | null;
  };
}

export interface V7SetupParams {
  minOatTrendCount: number;
  requireWeeklyMrsPositive: boolean;
  maxEma50ExtensionPct: number;
  maxDailyAtrPct: number;
  tightBaseMaxDistanceToPivotPct: number;
  tightBaseMinRoomToPivotPct: number;
  tightBaseMaxRange10Pct: number;
  tightBaseMaxVolDryUpRatio: number;
  pullbackMaxAtrFromEma21: number;
  pullbackMaxDistanceBelowPivotPct: number;
  pullbackMinRoomToPivotPct: number;
  pullbackMinSupportProximityAtr: number;
  triggerMinClosePositionInBar: number;
  triggerMinVolMultiple: number;
  triggerMaxDistanceAboveTriggerPct: number;
  triggerMinRoomLeftPct: number;
  require2hCeBullishForTrigger: boolean;
  setupExpirySessions: number;
  minRewardToRisk: number;
  maxRiskPct: number;
  stopBufferAtrMultiple: number;
  pivotConflictThresholdPct: number;
  nseTickSize: number;
  priceDiscrepancyWarnPct: number;
}

export interface V7ParametersResponse {
  current: {
    version: number;
    label: string;
    params: V7SetupParams;
    createdAt: string;
  };
  defaults: V7SetupParams;
}

export interface V7CoverageResponse {
  totalSymbols: number;
  watchEligible: number;
  triggerEligible: number;
  insufficient: number;
  delayed: number;
  stale: number;
  newlyListed: number;
  failureCounts: Record<V7FailureCategory, number>;
  benchmarkStatus: {
    NIFTY500: { bars: number; latestDate: string | null; ok: boolean };
    NIFTY50: { bars: number; latestDate: string | null; ok: boolean };
  };
  diagnostics: V7CoverageDiagnostic[];
}

export function formatIstShort(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return (
    new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d) + ' IST'
  );
}

export function formatInr(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return `₹${val.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
