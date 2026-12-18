/**
 * MarketLens V7.1 — Centralized Configuration, Research Defaults & NSE Tick Helpers.
 *
 * Keeps all V7 early-entry, pullback, tight-base, pivot-resolution, risk, scoring,
 * and coverage thresholds deterministic, versioned, transparent, and user-configurable.
 */

export interface V7SetupParams {
  // Common trend & leadership filter (V7.1 research defaults)
  minOatTrendCount: number; // default 7 (out of 8)
  requireWeeklyMrsPositive: boolean; // default false (RS & market context used for ranking)
  maxEma50ExtensionPct: number; // default 15%
  maxDailyAtrPct: number; // default 6.5%

  // Path A — Tight Base below resistance
  tightBaseMaxDistanceAtr: number; // default 1.0 daily ATR14
  tightBaseMaxDistanceToPivotPct: number; // legacy display/override cap (default 8.0%)
  tightBaseMinRoomToPivotPct: number; // default 1.0%
  tightBaseMaxRange10Pct: number; // default 8.0%
  tightBaseMaxVolDryUpRatio: number; // default 0.80 (3d mean vol <= 80% of prior 20d)
  tightBaseAtrCompressionRatio: number; // default 1.10 (ATR14 <= 1.10x 50-bar low)
  tightBaseRangeCompressionRatio: number; // default 0.75 (3d mean range <= 75% of prior 10d)

  // Path B — Pullback Watch to rising support / EMA10 / EMA21
  pullbackTouchAtr: number; // default 0.50 ATR (low within last 3 sessions)
  pullbackMaxAtrFromEma21: number; // default 0.90 ATR
  pullbackMaxDistanceBelowPivotPct: number; // default 10.0%
  pullbackMinRoomToPivotPct: number; // default 1.5%
  pullbackMinSupportProximityAtr: number; // default 1.25 ATR

  // 30M Early Reversal Trigger (strictly below main resistance)
  triggerMinClosePositionInBar: number; // default 0.50
  triggerMinVolMultiple: number; // default 0.85x 20-bar 30m avg (optional informative)
  triggerMaxDistanceAboveTriggerPct: number; // legacy compat (default 3.0%)
  triggerMaxAtrAboveTrigger: number; // default 0.50 refATR
  triggerMaxAtrAboveEma21: number; // default 2.00 refATR above prior completed daily EMA21
  triggerMinRoomLeftPct: number; // default 0.5%
  require2hCeBullishForTrigger: boolean; // default true
  retestMaxAtrFromPivot: number; // default 0.25 refATR

  // Risk & Setup Plan lifecycle
  setupExpirySessions: number; // default 3 NSE sessions
  minRewardToRisk: number; // default 1.5
  maxRiskPct: number; // default 7.5%
  stopBufferAtrMultiple: number; // default 0.10 refATR
  pivotConflictThresholdPct: number; // default 2.5%

  // Price reconciliation & tick rounding
  nseTickSize: number; // default 0.05 INR
  priceDiscrepancyWarnPct: number; // default 0.25%
}

export const V7_PROFILE_VERSION = 'v7.1-research-defaults';

export const V7_CONFIG = {
  engineVersion: 'v7.0-early',
  profileVersion: V7_PROFILE_VERSION,
  operationalBenchmark: 'NIFTY500' as const,
  fallbackBenchmark: 'NIFTY50' as const,
  // Minimum usable bars derived from actual indicator lookbacks & warm-up
  requiredBars: {
    '1d': 252, // SMA200 + 52w high/low + OAT/VCP warm-up
    '1w': 53, // 52w Mansfield RS + 1-week slope
    '2h': 50, // LuxAlgo 2H (detectionLength 15 + right confirm) & Chandelier Exit 22
    '30m': 25, // 3-bar trigger lookback + 20-bar avg volume + warm-up
  },
  // Preferred history target for full multi-year EMA/Wilder convergence
  preferredBars: {
    '1d': 750,
    '1w': 156,
    '2h': 200,
    '30m': 500,
  },
  newlyListedMaxDailyBars: 220,
  sync: {
    defaultConcurrency: 4,
    maxConcurrency: 8,
    maxRetries: 3,
    baseBackoffMs: 600,
    dailyLookbackCalendarDays: 1120, // ~3 years for initial backfill only
    incrementalDailyDays: 10, // bounded correction window for incremental sync
    intradayLookbackCalendarDays: 58, // initial backfill ceiling (~58d on Yahoo)
    incrementalIntradayDays: 3, // incremental 30M refresh window
    batchSize: 25, // 20 batches for a 500-member universe
    leaseDurationMs: 120_000,
    candlePublicationDelaySeconds: Number(process.env.CANDLE_PUBLICATION_DELAY_SECONDS || 120),
  },
  freshness: {
    maxDailyLagSessions: 0,
    maxWeeklyLagWeeks: 1,
    max2hLagSlots: 0,
    max30mLagSlots: 0, // 1 or 2 missing 30M slots MUST block live entry
    staleDailyLagSessions: 3,
    stale30mLagSlots: 13,
  },
} as const;

export function isLiveEntryDeliveryEnabled(): boolean {
  return process.env.V7_LIVE_ENTRY_DELIVERY_ENABLED === 'true';
}

export function getDefaultV7SetupParams(): V7SetupParams {
  return {
    minOatTrendCount: 7,
    requireWeeklyMrsPositive: false,
    maxEma50ExtensionPct: 15.0,
    maxDailyAtrPct: 6.5,

    tightBaseMaxDistanceAtr: 1.0,
    tightBaseMaxDistanceToPivotPct: 8.0,
    tightBaseMinRoomToPivotPct: 1.0,
    tightBaseMaxRange10Pct: 8.0,
    tightBaseMaxVolDryUpRatio: 0.8,
    tightBaseAtrCompressionRatio: 1.1,
    tightBaseRangeCompressionRatio: 0.75,

    pullbackTouchAtr: 0.5,
    pullbackMaxAtrFromEma21: 0.9,
    pullbackMaxDistanceBelowPivotPct: 10.0,
    pullbackMinRoomToPivotPct: 1.5,
    pullbackMinSupportProximityAtr: 1.25,

    triggerMinClosePositionInBar: 0.5,
    triggerMinVolMultiple: 0.85,
    triggerMaxDistanceAboveTriggerPct: 3.0,
    triggerMaxAtrAboveTrigger: 0.5,
    triggerMaxAtrAboveEma21: 2.0,
    triggerMinRoomLeftPct: 0.5,
    require2hCeBullishForTrigger: true,
    retestMaxAtrFromPivot: 0.25,

    setupExpirySessions: 3,
    minRewardToRisk: 1.5,
    maxRiskPct: 7.5,
    stopBufferAtrMultiple: 0.1,
    pivotConflictThresholdPct: 2.5,

    nseTickSize: 0.05,
    priceDiscrepancyWarnPct: 0.25,
  };
}

export function roundDownToTick(price: number, tickSize: number = 0.05): number {
  if (!Number.isFinite(price) || price <= 0) return 0;
  const tick = tickSize > 0 ? tickSize : 0.05;
  const steps = Math.floor((price + 1e-9) / tick);
  return Number((steps * tick).toFixed(2));
}

export function roundUpToTick(price: number, tickSize: number = 0.05): number {
  if (!Number.isFinite(price) || price <= 0) return 0;
  const tick = tickSize > 0 ? tickSize : 0.05;
  const steps = Math.ceil((price - 1e-9) / tick);
  return Number((steps * tick).toFixed(2));
}

export function roundNearestTick(price: number, tickSize: number = 0.05): number {
  if (!Number.isFinite(price) || price <= 0) return 0;
  const tick = tickSize > 0 ? tickSize : 0.05;
  return Number((Math.round(price / tick) * tick).toFixed(2));
}

/** Tick-aware comparison helpers (epsilon = 1e-6 to avoid IEEE-754 noise without blurring distinct ticks). */
const TICK_EPS = 1e-6;

export function tickGt(a: number, b: number): boolean {
  return a > b + TICK_EPS;
}

export function tickGte(a: number, b: number): boolean {
  return a >= b - TICK_EPS;
}

export function tickLt(a: number, b: number): boolean {
  return a < b - TICK_EPS;
}

export function tickLte(a: number, b: number): boolean {
  return a <= b + TICK_EPS;
}

export function tickEq(a: number, b: number): boolean {
  return Math.abs(a - b) <= TICK_EPS;
}

/**
 * Exact untouched MarketLens V7.0 default parameter signature shipped prior to V7.1/V7.2.
 * Used for safe additive migration without overwriting user-customized parameters.
 */
const LEGACY_V70_DEFAULT_SIGNATURE = {
  minOatTrendCount: 6,
  requireWeeklyMrsPositive: true,
  maxEma50ExtensionPct: 15,
  maxDailyAtrPct: 6.5,
  tightBaseMinRoomToPivotPct: 1,
  tightBaseMaxRange10Pct: 8,
  tightBaseMaxVolDryUpRatio: 1.05,
  pullbackMaxDistanceBelowPivotPct: 10,
  pullbackMinRoomToPivotPct: 1.5,
  pullbackMinSupportProximityAtr: 1.25,
  triggerMinClosePositionInBar: 0.55,
  triggerMinRoomLeftPct: 0.8,
  require2hCeBullishForTrigger: true,
  setupExpirySessions: 3,
  minRewardToRisk: 1.25,
  maxRiskPct: 7.5,
  stopBufferAtrMultiple: 0.15,
  pivotConflictThresholdPct: 2.5,
  nseTickSize: 0.05,
  priceDiscrepancyWarnPct: 0.25,
} as const;

export function isUntouchedLegacyV70Defaults(
  label: string,
  parsed: Partial<V7SetupParams> | Record<string, unknown>
): boolean {
  if (label !== 'MarketLens V7 Defaults') return false;
  for (const [k, expected] of Object.entries(LEGACY_V70_DEFAULT_SIGNATURE)) {
    const actual = (parsed as Record<string, unknown>)[k];
    if (typeof expected === 'boolean') {
      if (actual !== expected) return false;
    } else if (typeof actual !== 'number' || !Number.isFinite(actual) || Math.abs(actual - expected) > 1e-6) {
      return false;
    }
  }
  return true;
}

type NumericRule = { min: number; max: number; integer?: boolean };

const V7_NUMERIC_PARAM_RULES: Record<
  Exclude<keyof V7SetupParams, 'requireWeeklyMrsPositive' | 'require2hCeBullishForTrigger'>,
  NumericRule
> = {
  minOatTrendCount: { min: 1, max: 8, integer: true },
  maxEma50ExtensionPct: { min: 1, max: 100 },
  maxDailyAtrPct: { min: 0.5, max: 30 },
  tightBaseMaxDistanceAtr: { min: 0.1, max: 10 },
  tightBaseMaxDistanceToPivotPct: { min: 0.5, max: 50 },
  tightBaseMinRoomToPivotPct: { min: 0.1, max: 50 },
  tightBaseMaxRange10Pct: { min: 0.5, max: 50 },
  tightBaseMaxVolDryUpRatio: { min: 0.1, max: 5 },
  tightBaseAtrCompressionRatio: { min: 0.2, max: 5 },
  tightBaseRangeCompressionRatio: { min: 0.1, max: 5 },
  pullbackTouchAtr: { min: 0.05, max: 5 },
  pullbackMaxAtrFromEma21: { min: 0.05, max: 10 },
  pullbackMaxDistanceBelowPivotPct: { min: 0.5, max: 50 },
  pullbackMinRoomToPivotPct: { min: 0.1, max: 50 },
  pullbackMinSupportProximityAtr: { min: 0.1, max: 10 },
  triggerMinClosePositionInBar: { min: 0, max: 1 },
  triggerMinVolMultiple: { min: 0, max: 10 },
  triggerMaxDistanceAboveTriggerPct: { min: 0.1, max: 25 },
  triggerMaxAtrAboveTrigger: { min: 0.05, max: 5 },
  triggerMaxAtrAboveEma21: { min: 0.1, max: 10 },
  triggerMinRoomLeftPct: { min: 0.1, max: 50 },
  retestMaxAtrFromPivot: { min: 0.05, max: 5 },
  setupExpirySessions: { min: 1, max: 20, integer: true },
  minRewardToRisk: { min: 0.5, max: 10 },
  maxRiskPct: { min: 0.5, max: 25 },
  stopBufferAtrMultiple: { min: 0, max: 2 },
  pivotConflictThresholdPct: { min: 0.1, max: 20 },
  nseTickSize: { min: 0.01, max: 5 },
  priceDiscrepancyWarnPct: { min: 0.05, max: 20 },
};

const V7_BOOLEAN_PARAMS = new Set<keyof V7SetupParams>([
  'requireWeeklyMrsPositive',
  'require2hCeBullishForTrigger',
]);

export function validateV7SetupParams(
  raw: Record<string, unknown>,
  base: V7SetupParams = getDefaultV7SetupParams()
): { ok: true; params: V7SetupParams } | { ok: false; errors: string[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['Parameter payload must be a JSON object.'] };
  }

  const errors: string[] = [];
  const merged: V7SetupParams = { ...base };

  for (const [key, val] of Object.entries(raw)) {
    if (key === 'resetToDefaults' || key === 'label') continue;
    if (V7_BOOLEAN_PARAMS.has(key as keyof V7SetupParams)) {
      if (typeof val !== 'boolean') {
        errors.push(`${key} must be a boolean.`);
      } else {
        (merged as unknown as Record<string, unknown>)[key] = val;
      }
      continue;
    }

    const rule = (V7_NUMERIC_PARAM_RULES as Record<string, NumericRule | undefined>)[key];
    if (!rule) continue;

    if (typeof val !== 'number' || !Number.isFinite(val)) {
      errors.push(`${key} must be a finite number.`);
      continue;
    }
    if (rule.integer && !Number.isInteger(val)) {
      errors.push(`${key} must be an integer.`);
      continue;
    }
    if (val < rule.min || val > rule.max) {
      errors.push(`${key} (${val}) must be between ${rule.min} and ${rule.max}.`);
      continue;
    }
    (merged as unknown as Record<string, unknown>)[key] = val;
  }

  if (merged.pullbackMinRoomToPivotPct > merged.pullbackMaxDistanceBelowPivotPct) {
    errors.push(
      `Inverted bounds: pullbackMinRoomToPivotPct (${merged.pullbackMinRoomToPivotPct}) cannot exceed pullbackMaxDistanceBelowPivotPct (${merged.pullbackMaxDistanceBelowPivotPct}).`
    );
  }
  if (merged.triggerMinRoomLeftPct > merged.pullbackMaxDistanceBelowPivotPct) {
    errors.push(
      `Inverted bounds: triggerMinRoomLeftPct (${merged.triggerMinRoomLeftPct}) cannot exceed pullbackMaxDistanceBelowPivotPct (${merged.pullbackMaxDistanceBelowPivotPct}).`
    );
  }
  if (merged.triggerMaxAtrAboveTrigger > merged.triggerMaxAtrAboveEma21) {
    errors.push(
      `Inverted bounds: triggerMaxAtrAboveTrigger (${merged.triggerMaxAtrAboveTrigger}) cannot exceed triggerMaxAtrAboveEma21 (${merged.triggerMaxAtrAboveEma21}).`
    );
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, params: merged };
}

