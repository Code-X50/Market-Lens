export type {
  AdjustmentMode,
  BenchmarkCandle,
  ChandelierParams,
  DailyCandle,
  DailySwingParams,
  DataQualityClassification,
  DirectionalClassification,
  IndicatorConfigBundle,
  IndicatorDirection,
  IndicatorEvaluation,
  Instrument,
  MansfieldParams,
  MarketCandle,
  OpportunityCategory,
  OpportunityQualityBreakdown,
  OpportunityQualityWeights,
  ParityReportRow,
  RankingConfig,
  ResearchLevels,
  ScanJob,
  SetupLifecycle,
  SignalClassification,
  SignalFreshnessState,
  SqueezeCalculationMode,
  SqueezeParams,
  StockRankingRecord,
  StrategyProfile,
  Timeframe,
  VcpParams,
  V6CalculationMode,
  V6ConditionCheck,
  V6IndicatorId,
  V6IndicatorResult,
  V6OpportunityClassification,
  V6PositionStatus,
  V6ResearchPosition,
  V6RiskPlan,
  V6ScoreComponent,
  V6StockDecisionRecord,
} from '../server/types';

export type { ProviderCapabilities, ProviderHealthStatus } from '../server/providers/types';

export interface V6LatestRankingsResponse {
  scanJobId: string | null;
  evaluatedAt: string | null;
  isHistoricalSnapshot: boolean;
  engineVersion: string;
  engineName: string;
  v6Config: {
    engineVersion: string;
    defaultMode: string;
    scanFrequencyMinutes: number;
    operationalBenchmark: string;
    deliveryModeDefault: boolean;
  };
  records: import('../server/types').V6StockDecisionRecord[];
  counts: {
    total: number;
    fresh: number;
    stale: number;
    incomplete: number;
    insufficient: number;
    byClassification: Record<string, number>;
  };
  timeframes: Record<string, { expected: string; syncedLatest: string | null }>;
  benchmarks: Record<string, { bars: number; latestDate: string | null }>;
  scheduler: {
    running: boolean;
    enabled: boolean;
    mode: string;
    lastHeartbeatAt: string | null;
    currentJobStatus: string;
    marketStatus: { status: string; sessionDate: string; istTime: string; label: string };
    nextScheduledSync: { istLabel: string; scheduledAt: string };
  };
}

export interface CompletedCandleSummary {
  candleStart: string;
  candleEnd: string;
  durationMinutes: number;
  isSessionPartial?: boolean;
  sessionDate: string;
  istLabel: string;
}

export interface NextScheduledSyncSummary {
  scheduledAt: string;
  targetCandleStart: string;
  targetCandleEnd: string;
  istLabel: string;
}

export interface MarketStatusResponse {
  market: string;
  currency: string;
  marketConfig: {
    exchange: string;
    timezone: string;
    timeframe: '30m' | '1h' | '1d';
    intervalMinutes: number;
    sessionStart?: string;
    sessionEnd?: string;
    holdingPeriodMinDays?: number;
    holdingPeriodMaxDays?: number;
    confirmedCandlesOnly: boolean;
    minimumWarmupBars?: number;
    preferredWarmupBars: number;
    candleSettlementDelayMinutes?: number;
    providerDelayMinutes: number;
    defaultUniverse?: string;
    defaultTopResults?: number;
    engineVersion?: string;
    includeShortenedClosingCandle: boolean;
  };
  istNow: { date: string; timeHHMM: string; dayOfWeek: number };
  isTradingDayToday: boolean;
  isMarketOpen: boolean;
  latestCompleted30mCandle: CompletedCandleSummary;
  latestCompleted1hCandle: CompletedCandleSummary;
  latestSynced30mCandle: string | null;
  latestSynced30mLabel: string | null;
  latestSynced1hCandle: string | null;
  latestSynced1hLabel: string | null;
  nextScheduled30mSync: NextScheduledSyncSummary;
  nextScheduled1hSync: NextScheduledSyncSummary;
  auto30mSync: boolean;
  autoHourlySync: boolean;
  syncMode: 'OPTIMIZED' | 'FULL_MARKET';
  latestPublishedSnapshotId?: string | null;
  automation?: {
    enabled: boolean;
    mode: 'internal' | 'external';
    universe: string;
    timeframe: '30m';
    publicationDelaySeconds: number;
    marketStatus: {
      status: 'OPEN' | 'CLOSED' | 'HOLIDAY' | 'WEEKEND' | 'SPECIAL_SESSION';
      sessionDate: string;
      istTime: string;
      label: string;
    };
    lastSyncAt: string | null;
    lastScanAt: string | null;
    lastPublishedSnapshotId: string | null;
    currentJobStatus: 'IDLE' | 'SYNCING' | 'SCANNING' | 'LOCKED';
    missedIntervalsCount: number;
    startupReady: boolean;
    nifty500Count: number;
    nifty500VerifiedAt: string | null;
    nifty500Official: boolean;
    nextScheduledSync: NextScheduledSyncSummary;
  };
  benchmark: {
    symbol: string;
    timeframe: '30m' | '1h' | '1d';
    status: string;
    latestCandleStart: string | null;
    latestCandleLabel: string | null;
    latestSessionDate: string | null;
    latestClose: number | null;
    source: string | null;
  };
  universeCounts: {
    totalInstruments: number;
    withMinCoverage: number;
    withPreferredWarmup: number;
    coveragePct: number;
  };
  hourlyRequestSummary: {
    totalLastHour: number;
    byProvider: Record<string, number>;
  };
  latestScanJob: import('../server/types').ScanJob | null;
  latestSyncJob: import('../server/types').ScanJob | null;
  schedulerGuidance: {
    scheduleIst: string;
    endpoint: string;
    cronSecretConfigured: boolean;
  };
  storageBackend?: {
    engine: string;
    mode?: 'LOCAL_PERSISTENT' | 'CLOUD_PERSISTENT';
    path: string;
    ephemeralWarning: string;
  };
}

export interface UniverseSummary {
  id: string;
  name: string;
  member_count: number;
  source?: string;
  updated_at?: string;
  with_30m_history?: number;
  synced_latest_30m?: number;
  with_1h_history?: number;
  synced_latest_1h?: number;
  evaluated_latest_scan?: number;
}

export interface LatestRankingsResponse {
  hasScan: boolean;
  timeframe: '30m' | '1h' | '1d';
  candleStart: string | null;
  candleIstLabel: string | null;
  sessionDate: string | null;
  scanJob: import('../server/types').ScanJob | null;
  summary: {
    totalUniverse: number;
    scannedSuccess: number;
    partialEvaluated?: number;
    excluded: number;
    incomplete: number;
    bullishCount: number;
    bearishCount: number;
    neutralCount: number;
    staleCount: number;
  };
  bullish: import('../server/types').StockRankingRecord[];
  bearish: import('../server/types').StockRankingRecord[];
  neutral: import('../server/types').StockRankingRecord[];
  staleSnapshots: import('../server/types').StockRankingRecord[];
  allEvaluated: import('../server/types').StockRankingRecord[];
}

export interface ProviderStatusResponse {
  timeframe?: '30m' | '1h' | '1d';
  providers: import('../server/providers/types').ProviderHealthStatus[];
  credentials: {
    DATACEDAR_API_KEY: { configured: boolean; masked: string | null };
    INDIANAPI_API_KEY?: { configured: boolean; masked: string | null };
    TEJHQ_API_KEY: { configured: boolean; masked: string | null };
    EODHD_API_KEY: { configured: boolean; masked: string | null };
    ALPHA_VANTAGE_API_KEY: { configured: boolean; masked: string | null };
    BHARATSTOCK_API_KEY: { configured: boolean; masked: string | null };
    ENABLE_YAHOO_FINANCE: boolean;
  };
  hourlyRequestSummary: {
    totalLastHour: number;
    byProvider: Record<string, number>;
  };
}
