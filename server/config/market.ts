/**
 * Centralized Market & Timeframe Configuration for MarketLens V4.
 * All active scanning, ingestion, indicator evaluation, benchmark matching,
 * scheduling, and UI rendering reference this single configuration.
 */
export const MARKET_CONFIG = {
  exchange: 'NSE' as const,
  currency: 'INR' as const,
  timezone: 'Asia/Kolkata' as const,
  timeframe: '30m' as const,
  intervalMinutes: 30 as const,
  sessionStart: '09:15' as const,
  sessionEnd: '15:30' as const,
  holdingPeriodMinDays: 1,
  holdingPeriodMaxDays: 3,
  confirmedCandlesOnly: true,
  minimumWarmupBars: 205,
  preferredWarmupBars: 750,
  benchmarkSymbol: 'NIFTY50' as const,
  includeShortenedClosingCandle: true as boolean,
  candleSettlementDelayMinutes: 2,
  providerDelayMinutes: 2,
  defaultUniverse: 'NIFTY_500' as const,
  defaultTopResults: 20,
  engineVersion: 'v4.0-30m' as const,
  v6EngineVersion: 'v6.0-mtf' as const,
  appVersion: 'v6.0' as const,
};

export type V6CalculationMode = 'EXACT_SOURCE' | 'ENHANCED_MULTI_TIMEFRAME';

export type V6Timeframe = '30m' | '1h' | '2h' | '1d' | '1w';

export type V6IndicatorId =
  | 'DAILY_SWING_PRO'
  | 'OAT_MINERVINI'
  | 'LUXALGO_SR'
  | 'MANSFIELD_RS'
  | 'CHANDELIER_EXIT'
  | 'VCP_MINERVINI';

export interface V6IndicatorTimeframeMatrix {
  DAILY_SWING_PRO: { primary: V6Timeframe; tactical: V6Timeframe[] };
  OAT_MINERVINI: { primary: V6Timeframe; tactical: V6Timeframe[] };
  LUXALGO_SR: { primary: V6Timeframe; secondary: V6Timeframe[] };
  MANSFIELD_RS: { primary: V6Timeframe; optional: V6Timeframe[] };
  CHANDELIER_EXIT: { primary: V6Timeframe; optional: V6Timeframe[] };
  VCP_MINERVINI: { primary: V6Timeframe; optional: V6Timeframe[] };
}

/**
 * Proposed default operational multi-timeframe configuration (unvalidated research hypothesis).
 * All entries remain configurable and are evaluated by the V6 backtesting framework.
 */
export const V6_CONFIG = {
  engineName: 'MarketLens V6 Multi-Timeframe Engine' as const,
  engineVersion: 'v6.0-mtf' as const,
  defaultMode: 'ENHANCED_MULTI_TIMEFRAME' as V6CalculationMode,
  scanFrequencyMinutes: 30 as const,
  operationalBenchmark: 'NIFTY500' as const,
  fallbackBenchmark: 'NIFTY50' as const,
  canonicalTimeframes: ['30m', '1h', '2h', '1d', '1w'] as readonly V6Timeframe[],
  defaultTimeframes: {
    DAILY_SWING_PRO: { primary: '1d' as V6Timeframe, tactical: ['30m', '2h'] as V6Timeframe[] },
    OAT_MINERVINI: { primary: '1d' as V6Timeframe, tactical: [] as V6Timeframe[] },
    LUXALGO_SR: { primary: '2h' as V6Timeframe, secondary: ['1d', '1w'] as V6Timeframe[] },
    MANSFIELD_RS: { primary: '1w' as V6Timeframe, optional: ['1d'] as V6Timeframe[] },
    CHANDELIER_EXIT: { primary: '2h' as V6Timeframe, optional: ['30m', '1d'] as V6Timeframe[] },
    VCP_MINERVINI: { primary: '1d' as V6Timeframe, optional: ['30m'] as V6Timeframe[] },
  } satisfies V6IndicatorTimeframeMatrix,
  minimumHistoryByIndicator: {
    DAILY_SWING_PRO: { '1d': 205, '2h': 205, '30m': 205, '1h': 205, '1w': 52 },
    OAT_MINERVINI: { '1d': 252, '2h': 252, '30m': 252, '1h': 252, '1w': 52 },
    LUXALGO_SR: { '2h': 50, '1d': 50, '1w': 35, '30m': 50, '1h': 50 },
    MANSFIELD_RS: { '1w': 53, '1d': 253, '30m': 205, '1h': 205, '2h': 205 },
    CHANDELIER_EXIT: { '2h': 25, '30m': 25, '1d': 25, '1h': 25, '1w': 25 },
    VCP_MINERVINI: { '1d': 66, '30m': 66, '2h': 66, '1h': 66, '1w': 52 },
  },
  preferredHistoryTargets: {
    '30m': 1000,
    '1h': 1000,
    '2h': 400,
    '1d': 500,
    '1w': 104,
  },
  groupedScoreWeights: {
    stockTrendQuality: 20,
    benchmarkRelativeStrength: 15,
    setupAndConsolidationQuality: 20,
    structuralSupportResistance: 15,
    momentumAndEntryConfirmation: 15,
    riskRewardAndEntryQuality: 15,
  },
  deliveryModeDefault: true,
  allowShortEntriesInDeliveryProfile: false,
} as const;

export type SchedulerMode = 'internal' | 'external';

export interface AutomationConfig {
  enabled: boolean;
  universe: string;
  timeframe: '30m';
  timezone: 'Asia/Kolkata';
  marketOpen: string;
  marketClose: string;
  intervalMinutes: 30;
  schedulerMode: SchedulerMode;
  publicationDelaySeconds: number;
  includeClosingPartialCandle: boolean;
  syncBeforeScan: boolean;
  confirmedCandlesOnly: boolean;
  preventOverlappingJobs: boolean;
  recoverMissedIntervals: boolean;
  lockLeaseMs: number;
  maxPublicationRetries: number;
  publicationRetryDelayMs: number;
}

export function getAutomationConfig(): AutomationConfig {
  const modeRaw = (process.env.SCHEDULER_MODE || 'internal').trim().toLowerCase();
  const schedulerMode: SchedulerMode = modeRaw === 'external' ? 'external' : 'internal';
  const delaySecRaw = Number(process.env.CANDLE_PUBLICATION_DELAY_SECONDS);
  const publicationDelaySeconds =
    Number.isFinite(delaySecRaw) && delaySecRaw >= 0 && delaySecRaw <= 900 ? delaySecRaw : 120;
  const enabledEnv = (process.env.AUTO_SCAN_ENABLED || 'true').trim().toLowerCase();
  const universeEnv = (process.env.AUTO_SCAN_UNIVERSE || 'NIFTY_500').trim().toUpperCase();

  return {
    enabled: enabledEnv !== 'false' && enabledEnv !== '0',
    universe: universeEnv || 'NIFTY_500',
    timeframe: '30m',
    timezone: 'Asia/Kolkata',
    marketOpen: MARKET_CONFIG.sessionStart,
    marketClose: MARKET_CONFIG.sessionEnd,
    intervalMinutes: 30,
    schedulerMode,
    publicationDelaySeconds,
    includeClosingPartialCandle: MARKET_CONFIG.includeShortenedClosingCandle,
    syncBeforeScan: true,
    confirmedCandlesOnly: true,
    preventOverlappingJobs: true,
    recoverMissedIntervals: true,
    lockLeaseMs: 12 * 60 * 1000,
    maxPublicationRetries: 3,
    publicationRetryDelayMs: 45_000,
  };
}

export const AUTOMATION_CONFIG: AutomationConfig = getAutomationConfig();

export type ActiveTimeframe = '30m' | '1h' | '2h' | '1d' | '1w';

export interface Nse30mSlot {
  slotIndex: number;
  sessionDate: string; // YYYY-MM-DD (IST)
  startTimeIst: string; // e.g. '09:15'
  endTimeIst: string;   // e.g. '09:45' or '15:30'
  candleStart: string;  // ISO-8601 UTC instant (e.g. '2026-12-16T03:45:00.000Z')
  candleEnd: string;    // ISO-8601 UTC instant
  startMs: number;
  endMs: number;
  durationMinutes: 30 | 15;
  isSessionPartial: boolean;
  isShortenedClosingCandle: boolean;
}

export interface Nse1hSlot {
  slotIndex: number;
  sessionDate: string; // YYYY-MM-DD (IST)
  startTimeIst: string; // e.g. '09:15'
  endTimeIst: string;   // e.g. '10:15' or '15:30'
  candleStart: string;  // ISO-8601 UTC instant
  candleEnd: string;    // ISO-8601 UTC instant
  startMs: number;
  endMs: number;
  durationMinutes: 60 | 15;
  isShortenedClosingCandle: boolean;
}

export interface Nse2hSlot {
  slotIndex: number;
  sessionDate: string; // YYYY-MM-DD (IST)
  startTimeIst: string; // '09:15' | '11:15' | '13:15' | '15:15'
  endTimeIst: string;   // '11:15' | '13:15' | '15:15' | '15:30'
  candleStart: string;  // ISO-8601 UTC instant
  candleEnd: string;    // ISO-8601 UTC instant
  startMs: number;
  endMs: number;
  durationMinutes: number; // shortened sessions can have other partial durations
  isSessionPartial: boolean;
  isShortenedClosingCandle: boolean;
}
