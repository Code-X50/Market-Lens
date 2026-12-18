/**
 * MarketLens V7 — Shared Deterministic Contracts & Domain Types.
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

export interface V7EligibilitySummary {
  watchEligible: boolean;
  triggerEligible: boolean;
  isCachedSnapshot: boolean;
  isDelayed: boolean;
  isStale: boolean;
  dataStatusLabel: 'FRESH' | 'CACHED' | 'DELAYED' | 'STALE' | 'INCOMPLETE';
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
  dailyChangePct: number | null;
  intraday30mClose: number | null;
  intraday30mTimestamp: string | null;
  intraday30mSessionDate: string | null;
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
  setupType: 'TIGHT_BASE' | 'PULLBACK';
  status: 'ACTIVE' | 'TRIGGERED' | 'INVALIDATED' | 'EXPIRED' | 'SUPERSEDED';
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

export interface V7RiskCalculation {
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
}

export interface V7ScoreBreakdown {
  trendStrength: number; // 0-100
  earlyOpportunityScore: number; // 0-100
  trendComponents: Array<{ label: string; score: number; max: number; detail: string }>;
  opportunityComponents: Array<{ label: string; score: number; max: number; detail: string }>;
}

export interface V7ImmutableEvent {
  eventKey: string;
  symbol: string;
  eventType:
    | 'WATCH_CREATED'
    | 'EARLY_ENTRY_TRIGGERED'
    | 'FRESH_BREAKOUT'
    | 'BREAKOUT_RETEST'
    | 'RESISTANCE_TESTED'
    | 'SETUP_INVALIDATED'
    | 'SETUP_EXPIRED'
    | 'POSITION_EXIT_TRIGGERED';
  eventTime: string;
  sessionDate: string;
  candleTimestamp: string | null;
  price: number | null;
  summary: string;
  details: Record<string, unknown>;
}

export interface V7AlertCandidate {
  dedupeKey: string;
  symbol: string;
  alertType: 'MARKETLENS_EARLY_ENTRY' | 'FRESH_BREAKOUT' | 'POSITION_EXIT';
  title: string;
  message: string;
  eventTime: string;
  price: number | null;
  triggerPrice: number | null;
  resistancePrice: number | null;
  invalidationPrice: number | null;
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
  setupType: V7SetupType;
  setupLabel: string;
  triggerLabel: string | null; // e.g., "MarketLens early entry"
  nextActionText: string;
  signalAgeLabel: string | null;
  signalTimestamp: string | null;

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

  position: (V6ResearchPosition & { isSimulation: boolean }) | null;
  positionExitSignal: {
    shouldExit: boolean;
    reason: string | null;
    trailingStop: number | null;
  } | null;

  reasons: string[];
  blockers: string[];
  events: V7ImmutableEvent[];
  alertCandidates: V7AlertCandidate[];
}

export interface V7SyncProgress {
  jobId: string;
  mode: 'SYNC_AND_SCAN' | 'RETRY_MISSING' | 'SCHEDULED_30M';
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

export interface V7CoverageSummary {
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

export type V7Timeframe = Extract<Timeframe, '1d' | '1w' | '2h' | '30m'>;
