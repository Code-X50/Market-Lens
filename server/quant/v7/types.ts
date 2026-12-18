/**
 * MarketLens V7.1 — Shared Deterministic Contracts & Domain Types.
 */

import type {
  Timeframe,
  V6IndicatorResult,
  V6ResearchPosition,
} from '../../types.ts';
import type { StructuralZone } from '../indicators/luxalgoSR.ts';

export type V7Status =
  | 'POSITION_EXIT_ALERT'
  | 'POSITION_HOLD'
  | 'EARLY_ENTRY'
  | 'PREPARING'
  | 'FRESH_BREAKOUT'
  | 'BREAKOUT_RETEST'
  | 'BREAKOUT_TIME_UNVERIFIED'
  | 'POST_BREAKOUT'
  | 'FAILED_BREAKOUT'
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

export type V7SetupType = 'TIGHT_BASE' | 'PULLBACK' | 'BREAKOUT' | 'RETEST' | 'NONE';

export type V7FailureCategory =
  | 'OK'
  | 'NEWLY_LISTED'
  | 'MISSING_HISTORY'
  | 'MISSING_BENCHMARK'
  | 'DELAYED'
  | 'STALE'
  | 'PARTIAL_AGGREGATION'
  | 'INTERNAL_GAP'
  | 'NONFINAL_BAR'
  | 'FUTURE_UNAVAILABLE'
  | 'RATE_LIMITED'
  | 'UNMAPPED'
  | 'PROVIDER_FAILURE';

export type V7ProcessingOutcome =
  | 'PENDING'
  | 'AWAITING_DATA'
  | 'IN_PROGRESS'
  | 'RETRY_SCHEDULED'
  | 'ANALYZED'
  | 'BLOCKED'
  | 'TERMINAL_ERROR';

export interface V7CoverageDiagnostic {
  symbol: string;
  instrumentId: string;
  timeframe: '1d' | '1w' | '2h' | '30m';
  barsAvailable: number;
  barsRequired: number;
  barsPreferred?: number;
  expectedTimestamp: string | null;
  receivedTimestamp: string | null;
  provider: string | null;
  failureCategory: V7FailureCategory;
  failureDetail: string | null;
  lagTradingSlots: number;
  internalGapsCount?: number;
  alignedBenchmarkWeeks?: number;
  lastSyncAttemptAt: string | null;
  lastSyncSuccessAt: string | null;
}

export interface V7EligibilitySummary {
  watchEligible: boolean;
  triggerEligible: boolean;
  watchOnlyMissingIntraday?: boolean;
  isCachedSnapshot: boolean;
  isDelayed: boolean;
  isStale: boolean;
  dataStatusLabel: 'FRESH' | 'WATCH_ONLY' | 'CACHED' | 'DELAYED' | 'STALE' | 'INCOMPLETE';
  blockingReasons: string[];
  warnings: string[];
  timeframes: Record<'1d' | '1w' | '2h' | '30m', V7CoverageDiagnostic>;
}

export interface V7PriceSnapshot {
  displayPrice: number | null;
  displayPriceSource: '30M_CLOSE' | '1D_CLOSE' | 'NONE';
  displayPriceTimestamp: string | null;
  dailyClose: number | null;
  dailySessionDate: string | null;
  dailySource?: string | null;
  dailyChangePct: number | null;
  intraday30mClose: number | null;
  intraday30mTimestamp: string | null;
  intraday30mSessionDate: string | null;
  intraday30mSource?: string | null;
  discrepancyPct: number | null;
  hasDiscrepancyWarning: boolean;
  discrepancyNote: string | null;
}

export interface V7PivotResolution {
  mainPivot: number | null;
  pivotSource: 'OAT_BASE_HIGH' | 'VCP_PIVOT' | 'LUXALGO_2H' | 'LUXALGO_1D' | 'LUXALGO_1W' | 'NONE';
  pivotSourceDate: string | null;
  pivotConfirmationDate: string | null;
  nearestOverheadBarrier: number | null;
  nearestOverheadSource: string | null;
  nativeOatPivot: number | null;
  nativeVcpPivot: number | null;
  hasUnresolvedConflict: boolean;
  conflictDetail: string | null;
}

export interface V7SetupPlan {
  id: string;
  symbol: string;
  instrumentId?: string;
  setupType: 'TIGHT_BASE' | 'PULLBACK' | 'RETEST';
  status:
    | 'ACTIVE'
    | 'TRIGGERED'
    | 'INVALIDATED'
    | 'EXPIRED'
    | 'SUPERSEDED'
    | 'RESISTANCE_TESTED'
    | 'FAILED_CROSSING'
    | 'AMBIGUOUS';
  createdAt: string;
  createdSessionDate: string;
  expiresAfterSession: string;
  sessionsRemaining: number;
  nextTriggerLevel: number;
  mainPivot: number;
  pivotSource: string;
  pivotOrigin?: string | null;
  sourceConfirmationTime?: string | null;
  referenceAtr?: number | null;
  armingTime?: string | null;
  invalidationLevel: number;
  supportReference: number | null;
  supportSource: string | null;
  roomToResistancePct: number | null;
  rewardToRisk: number | null;
  triggeredAt: string | null;
  triggeredPrice: number | null;
  triggerCandleStart: string | null;
  invalidationReason: string | null;
  lastProcessedBar?: string | null;
  firstCrossingBar?: string | null;
  firstCrossingOutcome?: 'PASSED' | 'FAILED' | null;
  firstCrossingReason?: string | null;
  breakoutEventTime?: string | null;
  isAmbiguous?: boolean;
  qualifyingPaths?: Array<'TIGHT_BASE' | 'PULLBACK' | 'RETEST'>;
  watchOnlyIncomplete?: boolean;
}

export interface V7RiskCalculation {
  referenceEntry: number | null;
  nextTrigger: number | null;
  mainResistance: number | null;
  invalidationLevel: number | null;
  riskPerShare: number | null;
  rewardPerShare?: number | null;
  riskPct: number | null;
  roomToResistancePct: number | null;
  rewardToRisk: number | null;
  rawRewardToRisk?: number | null;
  maxAllowedEntryPrice?: number | null;
  atrAboveTrigger?: number | null;
  atrAboveEma21?: number | null;
  priorCompletedDailyEma21?: number | null;
  riskValid: boolean;
  riskNotes: string[];
}

export interface V7ScoreBreakdown {
  trendStrength: number; // 0-100
  earlyOpportunityScore: number; // 0-100
  trendComponents: Array<{ label: string; score: number; max: number; detail: string; unknown?: boolean }>;
  opportunityComponents: Array<{ label: string; score: number; max: number; detail: string; unknown?: boolean }>;
}

export interface V7ImmutableEvent {
  eventKey: string;
  symbol: string;
  eventType:
    | 'WATCH_CREATED'
    | 'EARLY_ENTRY_TRIGGERED'
    | 'EARLY_ENTRY_REJECTED'
    | 'FRESH_BREAKOUT'
    | 'FAILED_BREAKOUT'
    | 'BREAKOUT_RETEST'
    | 'RESISTANCE_TESTED'
    | 'SETUP_INVALIDATED'
    | 'SETUP_EXPIRED'
    | 'SETUP_AMBIGUOUS'
    | 'POSITION_EXIT_TRIGGERED'
    | 'POSITION_STOP_RAISED';
  eventTime: string;
  sessionDate: string;
  candleTimestamp: string | null;
  price: number | null;
  summary: string;
  details: Record<string, unknown>;
}

export interface V7AlertCandidate {
  dedupeKey: string;
  recipient?: string;
  instrumentId?: string;
  setupId?: string | null;
  transitionType?:
    | 'WATCH_CREATED'
    | 'EARLY_ENTRY_TRIGGERED'
    | 'FRESH_BREAKOUT'
    | 'POSITION_EXIT_TRIGGERED';
  symbol: string;
  alertType: 'WATCH_SETUP' | 'MARKETLENS_EARLY_ENTRY' | 'FRESH_BREAKOUT' | 'POSITION_EXIT';
  title: string;
  message: string;
  eventTime: string;
  price: number | null;
  triggerPrice: number | null;
  resistancePrice: number | null;
  invalidationPrice: number | null;
  isSimulated?: boolean;
}

export interface V7MarketContextInput {
  benchmarkAboveRisingSma50: boolean | null;
  benchmarkAsOf: string | null;
  detail: string;
}

export interface V7SectorContextInput {
  sectorName: string | null;
  sectorIndexSymbol?: string | null;
  hasValidMappedIndex?: boolean;
  alignedSessions20d?: number | null;
  sectorReturn20dPct?: number | null;
  benchmarkReturn20dPct?: number | null;
  sectorOutperforming20d: boolean | null;
  sectorRelativeReturn20dPct?: number | null;
  asOf: string | null;
  detail: string;
}

export interface V7SymbolEvaluation {
  symbol: string;
  instrumentId: string;
  companyName: string;
  exchange: 'NSE' | 'BSE';
  sector: string | null;
  engineVersion: string;
  profileVersion?: string;
  configVersion: number;
  evaluatedAt: string;
  benchmarkSymbol: string;

  status: V7Status;
  dashboardGroup: V7DashboardGroup;
  setupType: V7SetupType;
  setupLabel: string;
  triggerLabel: string | null; // e.g., "MarketLens early entry" or "Triggered earlier"
  nextActionText: string;
  signalAgeLabel: string | null;
  signalTimestamp: string | null;
  processingOutcome?: V7ProcessingOutcome;

  eligibility: V7EligibilitySummary;
  price: V7PriceSnapshot;
  pivotResolution: V7PivotResolution;
  activePlan: V7SetupPlan | null;
  risk: V7RiskCalculation;
  scores: V7ScoreBreakdown;

  rawModules: {
    mrs: V6IndicatorResult;
    dsp: V6IndicatorResult;
    oat: V6IndicatorResult;
    vcp: V6IndicatorResult;
    sr2h: V6IndicatorResult;
    sr1d: V6IndicatorResult;
    sr1w: V6IndicatorResult;
    ce2h: V6IndicatorResult;
  };
  structuralZones: StructuralZone[];

  position: (V6ResearchPosition & { isSimulation: boolean; trailingStopEffectiveAt?: string | null }) | null;
  positionExitSignal: {
    shouldExit: boolean;
    reason: string | null;
    trailingStop: number | null;
    previousEffectiveStop?: number | null;
    stopRaisedTo?: number | null;
    stopEffectiveAt?: string | null;
    exitMonitoringWarning?: string | null;
  } | null;

  reasons: string[];
  blockers: string[];
  events: V7ImmutableEvent[];
  alertCandidates: V7AlertCandidate[];
}

export type V7RunStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'PARTIAL'
  | 'COMPLETED_WITH_ERRORS'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export interface V7SyncProgress {
  jobId: string;
  runId?: string;
  mode: 'SYNC_AND_SCAN' | 'RETRY_MISSING' | 'SCHEDULED_30M' | 'EOD_UPDATE' | 'STARTUP_RECOVERY' | 'SINGLE_SYMBOL';
  universeId: string;
  membershipSnapshotId?: string | null;
  targetCandle?: string | null;
  configVersion?: number;
  status: V7RunStatus;
  totalSymbols: number;
  processedSymbols: number;
  pendingCount?: number;
  runningCount?: number;
  retryDueCount?: number;
  analyzedCount?: number;
  blockedCount?: number;
  terminalErrorCount?: number;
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
  reusedActiveJob?: boolean;
  isCompleteSnapshot?: boolean;
}

export interface V7CoverageSummary {
  universeId?: string;
  membershipSnapshotId?: string | null;
  runId?: string | null;
  asOfTime?: string | null;
  totalSymbols: number;
  watchEligible: number;
  triggerEligible: number;
  watchOnlyCount?: number;
  insufficient: number;
  delayed: number;
  stale: number;
  newlyListed: number;
  pendingCount?: number;
  runningCount?: number;
  retryDueCount?: number;
  analyzedCount?: number;
  terminalBlockedCount?: number;
  failureCounts: Record<V7FailureCategory, number>;
  benchmarkStatus: {
    NIFTY500: { bars: number; latestDate: string | null; ok: boolean };
    NIFTY50: { bars: number; latestDate: string | null; ok: boolean };
  };
  diagnostics: V7CoverageDiagnostic[];
}

export type V7Timeframe = Extract<Timeframe, '1d' | '1w' | '2h' | '30m'>;
