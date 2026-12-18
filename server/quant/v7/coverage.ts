/**
 * MarketLens V7 — Per-Timeframe Data Coverage, Eligibility & Price Reconciliation.
 *
 * Strictly separates Watch Eligibility (1D + 1W + benchmark + 2H) from
 * Trigger Eligibility (Watch + fresh 30M + live non-cached snapshot).
 * Categorizes failures accurately without ever fabricating OHLCV or relaxing minimums.
 */

import type { DatabaseSync } from 'node:sqlite';
import type { BenchmarkCandle, DailyCandle, MarketCandle } from '../../types.ts';
import {
  getLatestCompleted30mCandle,
  getLatestExpectedCompletedSession,
  isNseTradingDay,
} from '../../jobs/calendar.ts';
import { V7_CONFIG, type V7SetupParams } from './config.ts';
import type {
  V7CoverageDiagnostic,
  V7EligibilitySummary,
  V7FailureCategory,
  V7PriceSnapshot,
} from './types.ts';

function countNseSessionsBetween(fromSessionDate: string, toSessionDate: string): number {
  if (!fromSessionDate || !toSessionDate || fromSessionDate >= toSessionDate) return 0;
  const start = new Date(`${fromSessionDate}T00:00:00Z`);
  const end = new Date(`${toSessionDate}T00:00:00Z`);
  let sessions = 0;
  const cur = new Date(start.getTime() + 86400_000);
  while (cur <= end && sessions < 60) {
    const iso = cur.toISOString().slice(0, 10);
    if (isNseTradingDay(iso)) sessions++;
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return sessions;
}

function getExpectedWeeklySessionStart(expectedDailyDate: string): string {
  // Monday of the previous completed ISO week if expectedDailyDate is mid-week, or current week's Monday on Friday
  const d = new Date(`${expectedDailyDate}T00:00:00Z`);
  const day = d.getUTCDay(); // 0 Sun .. 5 Fri .. 6 Sat
  const diffToMon = (day + 6) % 7;
  const monday = new Date(d.getTime() - diffToMon * 86400_000);
  if (day >= 1 && day <= 4) {
    // Mid-week: last completed full week started previous Monday
    monday.setUTCDate(monday.getUTCDate() - 7);
  }
  return monday.toISOString().slice(0, 10);
}

function classifyErrorString(err: string | null | undefined): V7FailureCategory | null {
  if (!err) return null;
  if (/429|rate.?limit|too many requests/i.test(err)) return 'RATE_LIMITED';
  if (/404|not found|unmapped|invalid symbol|no symbol/i.test(err)) return 'UNMAPPED';
  if (/timeout|econn|network|502|503|504|fetch failed|provider/i.test(err)) return 'PROVIDER_FAILURE';
  return 'PROVIDER_FAILURE';
}

export function evaluateV7Eligibility(args: {
  symbol: string;
  instrumentId: string;
  candles1d: DailyCandle[];
  candles1w: DailyCandle[];
  candles2h: MarketCandle[];
  candles30m: MarketCandle[];
  benchmarkDaily: BenchmarkCandle[];
  benchmarkWeekly: BenchmarkCandle[];
  now: Date;
  isCachedSnapshot: boolean;
  isReplayMode?: boolean;
  syncMeta?: {
    lastDailyAttemptAt?: string | null;
    lastDailySuccessAt?: string | null;
    lastDailyError?: string | null;
    last30mAttemptAt?: string | null;
    last30mSuccessAt?: string | null;
    last30mError?: string | null;
  };
}): V7EligibilitySummary {
  const {
    symbol,
    instrumentId,
    candles1d,
    candles1w,
    candles2h,
    candles30m,
    benchmarkDaily,
    benchmarkWeekly,
    now,
    isCachedSnapshot,
    isReplayMode,
    syncMeta,
  } = args;

  const expectedDailyDate = getLatestExpectedCompletedSession(now);
  const expectedWeeklyDate = getExpectedWeeklySessionStart(expectedDailyDate);
  const expected30mSlot = getLatestCompleted30mCandle(now, true);
  const expected30mIso = expected30mSlot.candleStart;

  const hasBenchmark1d = benchmarkDaily.length >= V7_CONFIG.requiredBars['1d'];
  const hasBenchmark1w = benchmarkWeekly.length >= V7_CONFIG.requiredBars['1w'];

  // 1. Daily (1D) diagnostic
  const last1d = candles1d.length > 0 ? candles1d[candles1d.length - 1] : null;
  const lag1d = last1d ? countNseSessionsBetween(last1d.sessionDate, expectedDailyDate) : 999;
  let cat1d: V7FailureCategory = 'OK';
  let detail1d: string | null = null;
  const err1dCat = classifyErrorString(syncMeta?.lastDailyError);

  if (!hasBenchmark1d) {
    cat1d = 'MISSING_BENCHMARK';
    detail1d = `Benchmark history missing or short (${benchmarkDaily.length}/${V7_CONFIG.requiredBars['1d']} 1D bars).`;
  } else if (candles1d.length === 0) {
    cat1d = err1dCat ?? 'MISSING_HISTORY';
    detail1d = syncMeta?.lastDailyError ?? `0/${V7_CONFIG.requiredBars['1d']} daily bars stored in local DB.`;
  } else if (candles1d.length < V7_CONFIG.requiredBars['1d']) {
    if (
      candles1d.length <= V7_CONFIG.newlyListedMaxDailyBars &&
      last1d !== null &&
      lag1d <= 2
    ) {
      cat1d = 'NEWLY_LISTED';
      detail1d = `Recent listing with ${candles1d.length}/${V7_CONFIG.requiredBars['1d']} daily bars (first bar ${candles1d[0].sessionDate}).`;
    } else {
      cat1d = err1dCat ?? 'MISSING_HISTORY';
      detail1d = `${candles1d.length}/${V7_CONFIG.requiredBars['1d']} daily bars available.`;
    }
  } else if (!isReplayMode && lag1d >= V7_CONFIG.freshness.staleDailyLagSessions) {
    cat1d = 'STALE';
    detail1d = `Stale by ${lag1d} NSE sessions (expected ${expectedDailyDate}, got ${last1d?.sessionDate}).`;
  } else if (!isReplayMode && lag1d > V7_CONFIG.freshness.maxDailyLagSessions) {
    cat1d = 'DELAYED';
    detail1d = `Delayed by ${lag1d} 1D slot (expected ${expectedDailyDate}, got ${last1d?.sessionDate}).`;
  }

  const diag1d: V7CoverageDiagnostic = {
    symbol,
    instrumentId,
    timeframe: '1d',
    barsAvailable: candles1d.length,
    barsRequired: V7_CONFIG.requiredBars['1d'],
    expectedTimestamp: expectedDailyDate,
    receivedTimestamp: last1d?.sessionDate ?? null,
    provider: last1d?.source ?? null,
    failureCategory: cat1d,
    failureDetail: detail1d,
    lagTradingSlots: lag1d,
    lastSyncAttemptAt: syncMeta?.lastDailyAttemptAt ?? null,
    lastSyncSuccessAt: syncMeta?.lastDailySuccessAt ?? null,
  };

  // 2. Weekly (1W) diagnostic
  const last1w = candles1w.length > 0 ? candles1w[candles1w.length - 1] : null;
  let cat1w: V7FailureCategory = 'OK';
  let detail1w: string | null = null;
  if (!hasBenchmark1w) {
    cat1w = 'MISSING_BENCHMARK';
    detail1w = `Benchmark weekly series missing (${benchmarkWeekly.length}/${V7_CONFIG.requiredBars['1w']} 1W bars).`;
  } else if (candles1w.length < V7_CONFIG.requiredBars['1w']) {
    cat1w = cat1d === 'NEWLY_LISTED' ? 'NEWLY_LISTED' : 'MISSING_HISTORY';
    detail1w = `${candles1w.length}/${V7_CONFIG.requiredBars['1w']} completed weekly bars available.`;
  }

  const diag1w: V7CoverageDiagnostic = {
    symbol,
    instrumentId,
    timeframe: '1w',
    barsAvailable: candles1w.length,
    barsRequired: V7_CONFIG.requiredBars['1w'],
    expectedTimestamp: expectedWeeklyDate,
    receivedTimestamp: last1w?.sessionDate ?? null,
    provider: last1w?.source ?? null,
    failureCategory: cat1w,
    failureDetail: detail1w,
    lagTradingSlots: last1w ? 0 : 999,
    lastSyncAttemptAt: syncMeta?.lastDailyAttemptAt ?? null,
    lastSyncSuccessAt: syncMeta?.lastDailySuccessAt ?? null,
  };

  // 3. 30M intraday diagnostic
  const last30m = candles30m.length > 0 ? candles30m[candles30m.length - 1] : null;
  const err30mCat = classifyErrorString(syncMeta?.last30mError);
  let lag30m = 999;
  if (last30m) {
    const expMs = new Date(expected30mIso).getTime();
    const gotMs = new Date(last30m.candleStart).getTime();
    if (gotMs >= expMs) {
      lag30m = 0;
    } else if (last30m.sessionDate === expected30mSlot.sessionDate) {
      lag30m = Math.max(0, Math.round((expMs - gotMs) / (30 * 60_000)));
    } else {
      const sessDiff = countNseSessionsBetween(last30m.sessionDate, expected30mSlot.sessionDate);
      lag30m = Math.max(1, sessDiff * 13);
    }
  }

  let cat30m: V7FailureCategory = 'OK';
  let detail30m: string | null = null;
  if (candles30m.length === 0) {
    cat30m = err30mCat ?? 'MISSING_HISTORY';
    detail30m = syncMeta?.last30mError ?? `0/${V7_CONFIG.requiredBars['30m']} 30M bars stored in local DB.`;
  } else if (candles30m.length < V7_CONFIG.requiredBars['30m']) {
    cat30m = err30mCat ?? 'MISSING_HISTORY';
    detail30m = `${candles30m.length}/${V7_CONFIG.requiredBars['30m']} 30M bars available.`;
  } else if (!isReplayMode && lag30m >= V7_CONFIG.freshness.stale30mLagSlots) {
    cat30m = 'STALE';
    detail30m = `30M data stale by ${lag30m} slots (expected ${expected30mIso}, got ${last30m?.candleStart}).`;
  } else if (!isReplayMode && lag30m > V7_CONFIG.freshness.max30mLagSlots) {
    cat30m = 'DELAYED';
    detail30m = `30M data delayed by ${lag30m} slots (expected ${expected30mIso}, got ${last30m?.candleStart}).`;
  }

  const diag30m: V7CoverageDiagnostic = {
    symbol,
    instrumentId,
    timeframe: '30m',
    barsAvailable: candles30m.length,
    barsRequired: V7_CONFIG.requiredBars['30m'],
    expectedTimestamp: expected30mIso,
    receivedTimestamp: last30m?.candleStart ?? null,
    provider: last30m?.source ?? null,
    failureCategory: cat30m,
    failureDetail: detail30m,
    lagTradingSlots: lag30m,
    lastSyncAttemptAt: syncMeta?.last30mAttemptAt ?? null,
    lastSyncSuccessAt: syncMeta?.last30mSuccessAt ?? null,
  };

  // 4. Canonical 2H diagnostic (derived from 30M NSE session buckets)
  const last2h = candles2h.length > 0 ? candles2h[candles2h.length - 1] : null;
  let cat2h: V7FailureCategory = 'OK';
  let detail2h: string | null = null;
  if (candles2h.length === 0) {
    cat2h = candles30m.length > 0 ? 'PARTIAL_AGGREGATION' : (err30mCat ?? 'MISSING_HISTORY');
    detail2h =
      candles30m.length > 0
        ? `30M candles exist (${candles30m.length}) but 0 complete 2H NSE buckets could be aggregated.`
        : `0/${V7_CONFIG.requiredBars['2h']} 2H bars stored in local DB.`;
  } else if (candles2h.length < V7_CONFIG.requiredBars['2h']) {
    cat2h = candles30m.length >= V7_CONFIG.requiredBars['30m'] ? 'PARTIAL_AGGREGATION' : 'MISSING_HISTORY';
    detail2h = `${candles2h.length}/${V7_CONFIG.requiredBars['2h']} canonical 2H bars aggregated from ${candles30m.length} 30M bars.`;
  } else if (!isReplayMode && lag30m >= V7_CONFIG.freshness.stale30mLagSlots) {
    cat2h = 'STALE';
    detail2h = `2H data stale (${lag30m} 30M slots behind ${expected30mIso}).`;
  } else if (!isReplayMode && lag30m > V7_CONFIG.freshness.max2hLagSlots * 4) {
    cat2h = 'DELAYED';
    detail2h = `2H data delayed (latest 2H bucket ${last2h?.candleStart}).`;
  }

  const diag2h: V7CoverageDiagnostic = {
    symbol,
    instrumentId,
    timeframe: '2h',
    barsAvailable: candles2h.length,
    barsRequired: V7_CONFIG.requiredBars['2h'],
    expectedTimestamp: expected30mIso,
    receivedTimestamp: last2h?.candleStart ?? null,
    provider: last2h?.source ?? null,
    failureCategory: cat2h,
    failureDetail: detail2h,
    lagTradingSlots: Math.floor(lag30m / 4),
    lastSyncAttemptAt: syncMeta?.last30mAttemptAt ?? null,
    lastSyncSuccessAt: syncMeta?.last30mSuccessAt ?? null,
  };

  const blockingReasons: string[] = [];
  const warnings: string[] = [];

  if (cat1d !== 'OK') blockingReasons.push(`1D (${cat1d}): ${detail1d}`);
  if (cat1w !== 'OK') blockingReasons.push(`1W (${cat1w}): ${detail1w}`);
  if (cat2h !== 'OK') blockingReasons.push(`2H (${cat2h}): ${detail2h}`);
  if (cat30m !== 'OK') blockingReasons.push(`30M (${cat30m}): ${detail30m}`);

  const watchEligible = cat1d === 'OK' && cat1w === 'OK' && cat2h === 'OK';
  const triggerEligible = watchEligible && cat30m === 'OK' && !isCachedSnapshot;

  if (isCachedSnapshot) {
    warnings.push('Viewing cached database snapshot — live alerts suppressed until fresh Sync & Scan.');
  }

  const isStale = cat1d === 'STALE' || cat30m === 'STALE' || cat2h === 'STALE';
  const isDelayed = cat1d === 'DELAYED' || cat30m === 'DELAYED' || cat2h === 'DELAYED';

  let dataStatusLabel: V7EligibilitySummary['dataStatusLabel'] = 'FRESH';
  if (!watchEligible) {
    dataStatusLabel = isStale ? 'STALE' : isDelayed ? 'DELAYED' : 'INCOMPLETE';
  } else if (isCachedSnapshot) {
    dataStatusLabel = 'CACHED';
  } else if (isStale) {
    dataStatusLabel = 'STALE';
  } else if (isDelayed) {
    dataStatusLabel = 'DELAYED';
  }

  return {
    watchEligible,
    triggerEligible,
    isCachedSnapshot,
    isDelayed,
    isStale,
    dataStatusLabel,
    blockingReasons,
    warnings,
    timeframes: {
      '1d': diag1d,
      '1w': diag1w,
      '2h': diag2h,
      '30m': diag30m,
    },
  };
}

export function buildSeparatedPriceSnapshot(args: {
  candles1d: DailyCandle[];
  candles30m: MarketCandle[];
  params: V7SetupParams;
}): V7PriceSnapshot {
  const { candles1d, candles30m, params } = args;
  const last1d = candles1d.length > 0 ? candles1d[candles1d.length - 1] : null;
  const prev1d = candles1d.length > 1 ? candles1d[candles1d.length - 2] : null;
  const last30m = candles30m.length > 0 ? candles30m[candles30m.length - 1] : null;

  const dailyClose = last1d ? Number(last1d.close) : null;
  const dailyChangePct =
    last1d && prev1d && prev1d.close > 0
      ? Number((((last1d.close - prev1d.close) / prev1d.close) * 100).toFixed(2))
      : null;

  const intraday30mClose = last30m ? Number(last30m.close) : null;

  // Prefer latest intraday 30M close when its sessionDate >= daily sessionDate; otherwise daily close
  let displayPrice: number | null = dailyClose;
  let displayPriceSource: V7PriceSnapshot['displayPriceSource'] = dailyClose !== null ? '1D_CLOSE' : 'NONE';
  let displayPriceTimestamp: string | null = last1d ? `${last1d.sessionDate}T10:00:00.000Z` : null;

  if (last30m && (!last1d || last30m.sessionDate >= last1d.sessionDate)) {
    displayPrice = intraday30mClose;
    displayPriceSource = '30M_CLOSE';
    displayPriceTimestamp = last30m.candleEnd ?? last30m.candleStart;
  }

  // Reconcile same-session 1D close vs closing 30M candle (15:15–15:30 IST -> 09:45Z start)
  let discrepancyPct: number | null = null;
  let hasDiscrepancyWarning = false;
  let discrepancyNote: string | null = null;

  if (last1d && last30m && last1d.sessionDate === last30m.sessionDate && last1d.close > 0) {
    const diffPct = Math.abs((last30m.close - last1d.close) / last1d.close) * 100;
    discrepancyPct = Number(diffPct.toFixed(3));
    if (diffPct > params.priceDiscrepancyWarnPct) {
      hasDiscrepancyWarning = true;
      discrepancyNote = `Same-session 30M close (₹${last30m.close.toFixed(2)}) differs from 1D close (₹${last1d.close.toFixed(2)}) by ${discrepancyPct.toFixed(2)}%.`;
    }
  }

  return {
    displayPrice,
    displayPriceSource,
    displayPriceTimestamp,
    dailyClose,
    dailySessionDate: last1d?.sessionDate ?? null,
    dailyChangePct,
    intraday30mClose,
    intraday30mTimestamp: last30m ? (last30m.candleEnd ?? last30m.candleStart) : null,
    intraday30mSessionDate: last30m?.sessionDate ?? null,
    discrepancyPct,
    hasDiscrepancyWarning,
    discrepancyNote,
  };
}

export function logPriceDiscrepancyIfNeeded(
  db: DatabaseSync,
  args: {
    instrumentId: string;
    symbol: string;
    exchange: string;
    adjustmentMode: string;
    snapshot: V7PriceSnapshot;
  }
): void {
  const { snapshot } = args;
  if (!snapshot.hasDiscrepancyWarning || snapshot.dailyClose === null || snapshot.intraday30mClose === null) {
    return;
  }
  try {
    db.prepare(
      `INSERT INTO data_discrepancies (
        instrument_id, symbol, session_date, source_a, source_b,
        close_a, close_b, close_diff_pct, volume_diff_pct, severity, detected_at
      ) VALUES (?, ?, ?, '1D_YAHOO', '30M_YAHOO', ?, ?, ?, 0, 'WARNING', ?)`
    ).run(
      args.instrumentId,
      args.symbol,
      snapshot.dailySessionDate ?? new Date().toISOString().slice(0, 10),
      snapshot.dailyClose,
      snapshot.intraday30mClose,
      snapshot.discrepancyPct ?? 0,
      new Date().toISOString()
    );
  } catch {
    // Non-fatal if legacy discrepancy schema differs
  }
}
