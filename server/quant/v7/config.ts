/**
 * MarketLens V7 — Centralized Configuration, Parameters & NSE Tick Rounding Helpers.
 *
 * Keeps all V7 early-entry, pullback, tight-base, pivot-resolution, risk, scoring,
 * and coverage thresholds deterministic, transparent, and user-configurable.
 */

export interface V7SetupParams {
  // Common trend & leadership filter
  minOatTrendCount: number; // default 6 (out of 8)
  requireWeeklyMrsPositive: boolean; // default true
  maxEma50ExtensionPct: number; // default 15%
  maxDailyAtrPct: number; // default 6.5%

  // Path A — Tight Base below resistance
  tightBaseMaxDistanceToPivotPct: number; // default 5.5%
  tightBaseMinRoomToPivotPct: number; // default 1.0%
  tightBaseMaxRange10Pct: number; // default 8.0%
  tightBaseMaxVolDryUpRatio: number; // default 1.05

  // Path B — Pullback Watch to rising support / EMA21
  pullbackMaxAtrFromEma21: number; // default 0.90 ATR
  pullbackMaxDistanceBelowPivotPct: number; // default 10.0%
  pullbackMinRoomToPivotPct: number; // default 1.5%
  pullbackMinSupportProximityAtr: number; // default 1.25 ATR

  // 30M Early Reversal Trigger (strictly below main resistance)
  triggerMinClosePositionInBar: number; // default 0.55 (close in upper 45% of 30m bar)
  triggerMinVolMultiple: number; // default 0.85x 20-bar 30m avg (relaxed intraday, not EOD)
  triggerMaxDistanceAboveTriggerPct: number; // default 1.5% (avoid chasing)
  triggerMinRoomLeftPct: number; // default 0.8% (must still be meaningfully below resistance)
  require2hCeBullishForTrigger: boolean; // default true

  // Risk & Setup Plan lifecycle
  setupExpirySessions: number; // default 3 NSE sessions
  minRewardToRisk: number; // default 1.25
  maxRiskPct: number; // default 7.5%
  stopBufferAtrMultiple: number; // default 0.15 ATR
  pivotConflictThresholdPct: number; // default 2.5%

  // Price reconciliation & tick rounding
  nseTickSize: number; // default 0.05 INR
  priceDiscrepancyWarnPct: number; // default 0.25%
}

export const V7_CONFIG = {
  engineVersion: 'v7.0-early',
  operationalBenchmark: 'NIFTY500' as const,
  fallbackBenchmark: 'NIFTY50' as const,
  requiredBars: {
    '1d': 252, // SMA200 + 52w range + warm-up
    '1w': 53, // 52w Mansfield RS + previous week slope
    '2h': 50, // LuxAlgo 2H (detectionLength 15 + right confirmation) & Chandelier 22
    '30m': 25, // Intraday structure, 20-bar avg volume, 30M trigger confirmation
  },
  newlyListedMaxDailyBars: 220,
  sync: {
    defaultConcurrency: 4,
    maxConcurrency: 8,
    maxRetries: 3,
    baseBackoffMs: 600,
    dailyLookbackCalendarDays: 1120, // ~3 years for 750+ trading days
    incrementalDailyDays: 14,
    intradayLookbackCalendarDays: 58, // Yahoo Finance 30m safe ceiling (~58d)
  },
  freshness: {
    maxDailyLagSessions: 0,
    maxWeeklyLagWeeks: 1,
    max2hLagSlots: 2,
    max30mLagSlots: 2,
    staleDailyLagSessions: 3,
    stale30mLagSlots: 13,
  },
} as const;

export function getDefaultV7SetupParams(): V7SetupParams {
  return {
    minOatTrendCount: 6,
    requireWeeklyMrsPositive: true,
    maxEma50ExtensionPct: 15.0,
    maxDailyAtrPct: 6.5,

    tightBaseMaxDistanceToPivotPct: 5.5,
    tightBaseMinRoomToPivotPct: 1.0,
    tightBaseMaxRange10Pct: 8.0,
    tightBaseMaxVolDryUpRatio: 1.05,

    pullbackMaxAtrFromEma21: 0.9,
    pullbackMaxDistanceBelowPivotPct: 10.0,
    pullbackMinRoomToPivotPct: 1.5,
    pullbackMinSupportProximityAtr: 1.25,

    triggerMinClosePositionInBar: 0.55,
    triggerMinVolMultiple: 0.85,
    triggerMaxDistanceAboveTriggerPct: 1.5,
    triggerMinRoomLeftPct: 0.8,
    require2hCeBullishForTrigger: true,

    setupExpirySessions: 3,
    minRewardToRisk: 1.25,
    maxRiskPct: 7.5,
    stopBufferAtrMultiple: 0.15,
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
