/**
 * MarketLens V7.1 — Per-Timeframe Data Coverage, Eligibility & Price Reconciliation.
 *
 * Strictly separates:
 *   - Watch Eligibility: valid 1D + 1W + aligned benchmark (may qualify WATCH ONLY without 2H/30M!)
 *   - Trigger Eligibility: Watch + valid fresh 2H (from actual NSE 2H buckets) + exact latest due
 *     finalized 30M slot (0 missing slots) + zero internal gaps + zero nonfinal/future bars +
 *     live non-cached, non-backfill snapshot.
 *
 * Never fabricates OHLCV, forward-fills gaps, or relaxes minimums.
 */

import type { DatabaseSync } from 'node:sqlite';
import type { BenchmarkCandle, DailyCandle, MarketCandle } from '../../types.ts';
import {
  getLatestCompleted30mCandle,
  getLatestExpectedCompletedSession,
  isNseTradingDay,
} from '../../jobs/calendar.ts';
import { getNse2hSlotsForDate } from '../sessionMTF.ts';
import { istDateTimeToUtcMs } from '../session1h.ts';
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
  while (cur <= end && sessions < V7_CONFIG.requiredBars['1d']) {
    const iso = cur.toISOString().slice(0, 10);
    if (isNseTradingDay(iso)) sessions++;
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return sessions;
}

function getExpectedWeeklySessionStart(expectedDailyDate: string): string {
  const d = new Date(`${expectedDailyDate}T00:00:00Z`);
  const day = d.getUTCDay();
  const diffToMon = (day + 6) % 7;
  const monday = new Date(d.getTime() - diffToMon * 86400_000);
  if (day >= 1 && day <= 4) {
    monday.setUTCDate(monday.getUTCDate() - 7);
  }
  return monday.toISOString().slice(0, 10);
}

/**
 * Computes the exact latest due completed NSE 2H bucket at `now` (never approximated from 30M lag).
 */
export function getLatestExpected2hBucket(now: Date, includeShort = true): {
  sessionDate: string;
  candleStart: string;
  candleEnd: string;
  slotIndex: number;
} {
  const nowMs = now.getTime();
  const latest30m = getLatestCompleted30mCandle(now, includeShort);
  // Check slots for latest30m.sessionDate backwards to find the latest completed 2H bucket <= nowMs
  const tryDate = (sessionDate: string) => {
    const slots = getNse2hSlotsForDate(sessionDate, includeShort);
    for (let i = slots.length - 1; i >= 0; i--) {
      if (slots[i].endMs <= nowMs) {
        return {
          sessionDate,
          candleStart: slots[i].candleStart,
          candleEnd: slots[i].candleEnd,
          slotIndex: slots[i].slotIndex,
        };
      }
    }
    return null;
  };

  const todayBucket = tryDate(latest30m.sessionDate);
  if (todayBucket) return todayBucket;

  // Walk back up to 7 calendar days for the previous trading day's closing 2H bucket
  const cur = new Date(`${latest30m.sessionDate}T00:00:00Z`);
  for (let i = 0; i < 7; i++) {
    cur.setUTCDate(cur.getUTCDate() - 1);
    const iso = cur.toISOString().slice(0, 10);
    if (isNseTradingDay(iso)) {
      const prev = tryDate(iso);
      if (prev) return prev;
    }
  }
  return {
    sessionDate: latest30m.sessionDate,
    candleStart: latest30m.candleStart,
    candleEnd: latest30m.candleEnd,
    slotIndex: 0,
  };
}

/**
 * Counts missing internal 30M slots inside the most recent `lookbackSessions` sessions
 * (detects dropped bars inside a session even when the latest bar is present).
 */
function countInternal30mGaps(candles30m: MarketCandle[], lookbackSessions = 5): number {
  if (candles30m.length < 2) return 0;
  const bySession = new Map<string, MarketCandle[]>();
  for (const c of candles30m) {
    if (!bySession.has(c.sessionDate)) bySession.set(c.sessionDate, []);
    bySession.get(c.sessionDate)!.push(c);
  }
  const sessions = Array.from(bySession.keys()).sort().slice(-lookbackSessions);
  let gaps = 0;
  for (const sDate of sessions) {
    const bars = bySession.get(sDate)!.sort((a, b) => a.candleStart.localeCompare(b.candleStart));
    for (let i = 1; i < bars.length; i++) {
      const prevEnd = Date.parse(bars[i - 1].candleEnd || bars[i - 1].candleStart);
      const curStart = Date.parse(bars[i].candleStart);
      const diffMins = Math.round((curStart - prevEnd) / 60_000);
      if (diffMins >= 25) {
        gaps += Math.max(1, Math.round(diffMins / 30));
      }
    }
  }
  return gaps;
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
  isHistoricalHydration?: boolean;
  includeShortenedClosingCandle?: boolean;
  listingDate?: string | null;
  excludedNonFinal30m?: number;
  excludedFutureAvailable30m?: number;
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
    isHistoricalHydration,
    listingDate,
    excludedNonFinal30m = 0,
    excludedFutureAvailable30m = 0,
    syncMeta,
  } = args;

  const includeShort = args.includeShortenedClosingCandle ?? true;
  const expectedDailyDate = getLatestExpectedCompletedSession(now);
  const expectedWeeklyDate = getExpectedWeeklySessionStart(expectedDailyDate);
  const expected30mSlot = getLatestCompleted30mCandle(now, includeShort);
  const expected30mIso = expected30mSlot.candleStart;
  const expected2hBucket = getLatestExpected2hBucket(now, includeShort);

  // Benchmark freshness & weekly alignment checks (not just raw row counts!)
  const lastBench1d = benchmarkDaily.length > 0 ? benchmarkDaily[benchmarkDaily.length - 1] : null;
  const benchLag1d = lastBench1d ? countNseSessionsBetween(lastBench1d.sessionDate, expectedDailyDate) : 999;
  const hasBenchmark1d =
    benchmarkDaily.length >= V7_CONFIG.requiredBars['1d'] &&
    (Boolean(isReplayMode) || benchLag1d <= V7_CONFIG.freshness.maxDailyLagSessions + 1);

  const benchWeekSet = new Set(benchmarkWeekly.map((b) => b.sessionDate));
  const alignedBenchmarkWeeks = candles1w.filter((w) => benchWeekSet.has(w.sessionDate)).length;
  const hasBenchmark1w =
    benchmarkWeekly.length >= V7_CONFIG.requiredBars['1w'] &&
    (candles1w.length === 0 || alignedBenchmarkWeeks >= V7_CONFIG.requiredBars['1w']);

  // 1. Daily (1D) diagnostic
  const last1d = candles1d.length > 0 ? candles1d[candles1d.length - 1] : null;
  const lag1d = last1d ? countNseSessionsBetween(last1d.sessionDate, expectedDailyDate) : 999;
  let cat1d: V7FailureCategory = 'OK';
  let detail1d: string | null = null;
  const err1dCat = classifyErrorString(syncMeta?.lastDailyError);

  // Require a verified ISO listingDate to classify NEWLY_LISTED; never guess from short bar counts alone
  const hasVerifiedListingDate =
    typeof listingDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(listingDate.trim());
  const isVerifiedNewListing = (() => {
    if (candles1d.length === 0 || candles1d.length >= V7_CONFIG.requiredBars['1d']) return false;
    if (!hasVerifiedListingDate) return false;
    const date = listingDate!.trim();
    const ms = Date.parse(date);
    if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== date ||
        date > expectedDailyDate || date > candles1d[0].sessionDate) return false;
    const sessionsSinceListing = countNseSessionsBetween(date, expectedDailyDate);
    return sessionsSinceListing < V7_CONFIG.requiredBars['1d'];
  })();

  if (!hasBenchmark1d) {
    cat1d = 'MISSING_BENCHMARK';
    detail1d =
      benchmarkDaily.length < V7_CONFIG.requiredBars['1d']
        ? `Benchmark history missing or short (${benchmarkDaily.length}/${V7_CONFIG.requiredBars['1d']} 1D bars).`
        : `Benchmark daily history stale (${benchLag1d} sessions behind ${expectedDailyDate}).`;
  } else if (candles1d.length === 0) {
    cat1d = err1dCat ?? 'MISSING_HISTORY';
    detail1d = syncMeta?.lastDailyError ?? `0/${V7_CONFIG.requiredBars['1d']} daily bars stored in local DB.`;
  } else if (candles1d.length < V7_CONFIG.requiredBars['1d']) {
    if (isVerifiedNewListing) {
      cat1d = 'NEWLY_LISTED';
      detail1d = `Verified recent listing (${listingDate!.trim()}) with ${candles1d.length}/${V7_CONFIG.requiredBars['1d']} daily bars.`;
    } else {
      cat1d = err1dCat ?? 'MISSING_HISTORY';
      detail1d = hasVerifiedListingDate
        ? `${candles1d.length}/${V7_CONFIG.requiredBars['1d']} daily bars available (listed ${listingDate!.trim()}; short download).`
        : `${candles1d.length}/${V7_CONFIG.requiredBars['1d']} daily bars available (listing age unknown — cannot verify newly listed status).`;
    }
  } else if (!isReplayMode && lag1d >= V7_CONFIG.freshness.staleDailyLagSessions) {
    cat1d = 'STALE';
    detail1d = `Stale by ${lag1d} NSE sessions (expected ${expectedDailyDate}, got ${last1d?.sessionDate}).`;
  } else if (!isReplayMode && lag1d > V7_CONFIG.freshness.maxDailyLagSessions) {
    cat1d = 'DELAYED';
    detail1d = `Delayed by ${lag1d} 1D session (expected ${expectedDailyDate}, got ${last1d?.sessionDate}).`;
  }

  const diag1d: V7CoverageDiagnostic = {
    symbol,
    instrumentId,
    timeframe: '1d',
    barsAvailable: candles1d.length,
    barsRequired: V7_CONFIG.requiredBars['1d'],
    barsPreferred: V7_CONFIG.preferredBars['1d'],
    expectedTimestamp: expectedDailyDate,
    receivedTimestamp: last1d?.sessionDate ?? null,
    provider: last1d?.source ?? null,
    failureCategory: cat1d,
    failureDetail: detail1d,
    lagTradingSlots: lag1d,
    lastSyncAttemptAt: syncMeta?.lastDailyAttemptAt ?? null,
    lastSyncSuccessAt: syncMeta?.lastDailySuccessAt ?? null,
  };

  // 2. Weekly (1W) diagnostic (requires aligned stock + benchmark weeks)
  const last1w = candles1w.length > 0 ? candles1w[candles1w.length - 1] : null;
  let cat1w: V7FailureCategory = 'OK';
  let detail1w: string | null = null;
  if (benchmarkWeekly.length < V7_CONFIG.requiredBars['1w']) {
    cat1w = 'MISSING_BENCHMARK';
    detail1w = `Benchmark weekly series missing (${benchmarkWeekly.length}/${V7_CONFIG.requiredBars['1w']} 1W bars).`;
  } else if (candles1w.length < V7_CONFIG.requiredBars['1w']) {
    cat1w = cat1d === 'NEWLY_LISTED' ? 'NEWLY_LISTED' : 'MISSING_HISTORY';
    detail1w = `${candles1w.length}/${V7_CONFIG.requiredBars['1w']} completed weekly bars available.`;
  } else if (!hasBenchmark1w) {
    cat1w = 'MISSING_BENCHMARK';
    detail1w = `Only ${alignedBenchmarkWeeks}/${V7_CONFIG.requiredBars['1w']} aligned weekly stock/benchmark weeks.`;
  }

  const diag1w: V7CoverageDiagnostic = {
    symbol,
    instrumentId,
    timeframe: '1w',
    barsAvailable: candles1w.length,
    barsRequired: V7_CONFIG.requiredBars['1w'],
    barsPreferred: V7_CONFIG.preferredBars['1w'],
    expectedTimestamp: expectedWeeklyDate,
    receivedTimestamp: last1w?.sessionDate ?? null,
    provider: last1w?.source ?? null,
    failureCategory: cat1w,
    failureDetail: detail1w,
    lagTradingSlots: last1w ? 0 : 999,
    alignedBenchmarkWeeks,
    lastSyncAttemptAt: syncMeta?.lastDailyAttemptAt ?? null,
    lastSyncSuccessAt: syncMeta?.lastDailySuccessAt ?? null,
  };

  // 3. 30M intraday diagnostic (strict 0-slot lag + internal gap + nonfinal/future check!)
  const last30m = candles30m.length > 0 ? candles30m[candles30m.length - 1] : null;
  const err30mCat = classifyErrorString(syncMeta?.last30mError);
  let lag30m = 999;
  if (last30m) {
    const expMs = Date.parse(expected30mIso);
    const gotMs = Date.parse(last30m.candleStart);
    if (gotMs >= expMs) {
      lag30m = 0;
    } else if (last30m.sessionDate === expected30mSlot.sessionDate) {
      lag30m = Math.max(1, Math.round((expMs - gotMs) / (30 * 60_000)));
    } else {
      const sessDiff = countNseSessionsBetween(last30m.sessionDate, expected30mSlot.sessionDate);
      lag30m = Math.max(1, sessDiff * (includeShort ? 13 : 12));
    }
  }
  const internalGaps30m = countInternal30mGaps(candles30m, 5);

  let cat30m: V7FailureCategory = 'OK';
  let detail30m: string | null = null;
  if (excludedNonFinal30m > 0) {
    cat30m = 'NONFINAL_BAR';
    detail30m = `${excludedNonFinal30m} nonfinal 30M bar(s) excluded; live entry blocked.`;
  } else if (excludedFutureAvailable30m > 0) {
    cat30m = 'FUTURE_UNAVAILABLE';
    detail30m = `${excludedFutureAvailable30m} 30M bar(s) have availability timestamps after as-of time.`;
  } else if (candles30m.length === 0) {
    cat30m = err30mCat ?? 'MISSING_HISTORY';
    detail30m = syncMeta?.last30mError ?? `0/${V7_CONFIG.requiredBars['30m']} 30M bars stored in local DB.`;
  } else if (candles30m.length < V7_CONFIG.requiredBars['30m']) {
    cat30m = err30mCat ?? 'MISSING_HISTORY';
    detail30m = `${candles30m.length}/${V7_CONFIG.requiredBars['30m']} 30M bars available.`;
  } else if (internalGaps30m > 0) {
    cat30m = 'INTERNAL_GAP';
    detail30m = `Detected ${internalGaps30m} internal missing 30M slot(s) in recent sessions.`;
  } else if (lag30m >= V7_CONFIG.freshness.stale30mLagSlots) {
    cat30m = 'STALE';
    detail30m = `30M data stale by ${lag30m} slots (expected ${expected30mIso}, got ${last30m?.candleStart}).`;
  } else if (lag30m > V7_CONFIG.freshness.max30mLagSlots) {
    cat30m = 'DELAYED';
    detail30m = `30M data missing ${lag30m} latest slot(s) (expected ${expected30mIso}, got ${last30m?.candleStart}).`;
  }

  const diag30m: V7CoverageDiagnostic = {
    symbol,
    instrumentId,
    timeframe: '30m',
    barsAvailable: candles30m.length,
    barsRequired: V7_CONFIG.requiredBars['30m'],
    barsPreferred: V7_CONFIG.preferredBars['30m'],
    expectedTimestamp: expected30mIso,
    receivedTimestamp: last30m?.candleStart ?? null,
    provider: last30m?.source ?? null,
    failureCategory: cat30m,
    failureDetail: detail30m,
    lagTradingSlots: lag30m,
    internalGapsCount: internalGaps30m,
    lastSyncAttemptAt: syncMeta?.last30mAttemptAt ?? null,
    lastSyncSuccessAt: syncMeta?.last30mSuccessAt ?? null,
  };

  // 4. Canonical 2H diagnostic (freshness computed from ACTUAL expected 2H buckets, NOT lag30m/4!)
  const last2h = candles2h.length > 0 ? candles2h[candles2h.length - 1] : null;
  let lag2h = 999;
  if (last2h) {
    const exp2hMs = Date.parse(expected2hBucket.candleStart);
    const got2hMs = Date.parse(last2h.candleStart);
    if (got2hMs >= exp2hMs) {
      lag2h = 0;
    } else if (last2h.sessionDate === expected2hBucket.sessionDate) {
      const slotsToday = getNse2hSlotsForDate(last2h.sessionDate, includeShort);
      const gotIdx = slotsToday.findIndex((s) => s.candleStart === last2h.candleStart);
      const expIdx = slotsToday.findIndex((s) => s.candleStart === expected2hBucket.candleStart);
      lag2h = gotIdx >= 0 && expIdx >= 0 ? Math.max(1, expIdx - gotIdx) : 1;
    } else {
      const sessDiff = countNseSessionsBetween(last2h.sessionDate, expected2hBucket.sessionDate);
      lag2h = Math.max(1, sessDiff * (includeShort ? 4 : 3));
    }
  }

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
  } else if (lag2h >= 4) {
    cat2h = 'STALE';
    detail2h = `2H data stale by ${lag2h} bucket(s) (expected ${expected2hBucket.candleStart}, got ${last2h?.candleStart}).`;
  } else if (lag2h > V7_CONFIG.freshness.max2hLagSlots) {
    cat2h = 'DELAYED';
    detail2h = `2H data delayed by ${lag2h} bucket(s) (expected ${expected2hBucket.candleStart}, got ${last2h?.candleStart}).`;
  }

  const diag2h: V7CoverageDiagnostic = {
    symbol,
    instrumentId,
    timeframe: '2h',
    barsAvailable: candles2h.length,
    barsRequired: V7_CONFIG.requiredBars['2h'],
    barsPreferred: V7_CONFIG.preferredBars['2h'],
    expectedTimestamp: expected2hBucket.candleStart,
    receivedTimestamp: last2h?.candleStart ?? null,
    provider: last2h?.source ?? null,
    failureCategory: cat2h,
    failureDetail: detail2h,
    lagTradingSlots: lag2h,
    lastSyncAttemptAt: syncMeta?.last30mAttemptAt ?? null,
    lastSyncSuccessAt: syncMeta?.last30mSuccessAt ?? null,
  };

  const blockingReasons: string[] = [];
  const warnings: string[] = [];

  if (cat1d !== 'OK') blockingReasons.push(`1D (${cat1d}): ${detail1d}`);
  if (cat1w !== 'OK') blockingReasons.push(`1W (${cat1w}): ${detail1w}`);
  if (cat2h !== 'OK') blockingReasons.push(`2H (${cat2h}): ${detail2h}`);
  if (cat30m !== 'OK') blockingReasons.push(`30M (${cat30m}): ${detail30m}`);

  // Phase 3 separation: Daily + Weekly + Aligned Benchmark qualify WATCH ONLY without 2H/30M!
  const watchEligible = cat1d === 'OK' && cat1w === 'OK';
  const intradayReady = cat2h === 'OK' && cat30m === 'OK';
  const watchOnlyMissingIntraday = watchEligible && !intradayReady;

  // Live entry requires ALL mandatory inputs + non-cached + non-backfill!
  const triggerEligible =
    watchEligible &&
    intradayReady &&
    !isCachedSnapshot &&
    !Boolean(isHistoricalHydration);

  if (watchOnlyMissingIntraday) {
    warnings.push(
      `WATCH ONLY: daily & weekly history valid, but live intraday triggers require fresh 2H (${cat2h}) and 30M (${cat30m}).`
    );
  }
  if (isCachedSnapshot) {
    warnings.push('Viewing cached database snapshot — live alerts suppressed until fresh Sync & Scan.');
  }
  if (isHistoricalHydration) {
    warnings.push('Backfill / historical hydration run — live entry notifications suppressed.');
  }

  const isStale = cat1d === 'STALE' || cat30m === 'STALE' || cat2h === 'STALE';
  const isDelayed = cat1d === 'DELAYED' || cat30m === 'DELAYED' || cat2h === 'DELAYED';

  let dataStatusLabel: V7EligibilitySummary['dataStatusLabel'] = 'FRESH';
  if (!watchEligible) {
    dataStatusLabel = isStale ? 'STALE' : isDelayed ? 'DELAYED' : 'INCOMPLETE';
  } else if (isCachedSnapshot) {
    dataStatusLabel = 'CACHED';
  } else if (watchOnlyMissingIntraday) {
    dataStatusLabel = 'WATCH_ONLY';
  } else if (isStale) {
    dataStatusLabel = 'STALE';
  } else if (isDelayed) {
    dataStatusLabel = 'DELAYED';
  }

  return {
    watchEligible,
    triggerEligible,
    watchOnlyMissingIntraday,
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

  let displayPrice: number | null = dailyClose;
  let displayPriceSource: V7PriceSnapshot['displayPriceSource'] = dailyClose !== null ? '1D_CLOSE' : 'NONE';
  let displayPriceTimestamp: string | null = last1d
    ? new Date(istDateTimeToUtcMs(last1d.sessionDate, '15:30')).toISOString()
    : null;

  if (last30m && (!last1d || last30m.sessionDate >= last1d.sessionDate)) {
    displayPrice = intraday30mClose;
    displayPriceSource = '30M_CLOSE';
    displayPriceTimestamp = last30m.candleEnd ?? last30m.candleStart;
  }

  let discrepancyPct: number | null = null;
  let hasDiscrepancyWarning = false;
  let discrepancyNote: string | null = null;

  if (last1d && last30m && last1d.sessionDate === last30m.sessionDate && last1d.close > 0) {
    const diffPct = Math.abs((last30m.close - last1d.close) / last1d.close) * 100;
    discrepancyPct = Number(diffPct.toFixed(3));
    if (diffPct > params.priceDiscrepancyWarnPct) {
      hasDiscrepancyWarning = true;
      discrepancyNote = `Same-session 30M close (₹${last30m.close.toFixed(2)}, ${last30m.source}) differs from 1D close (₹${last1d.close.toFixed(2)}, ${last1d.source}) by ${discrepancyPct.toFixed(2)}%.`;
    }
  }

  return {
    displayPrice,
    displayPriceSource,
    displayPriceTimestamp,
    dailyClose,
    dailySessionDate: last1d?.sessionDate ?? null,
    dailySource: last1d?.source ?? null,
    dailyChangePct,
    intraday30mClose,
    intraday30mTimestamp: last30m ? (last30m.candleEnd ?? last30m.candleStart) : null,
    intraday30mSessionDate: last30m?.sessionDate ?? null,
    intraday30mSource: last30m?.source ?? null,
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
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'WARNING', ?)`
    ).run(
      args.instrumentId,
      args.symbol,
      snapshot.dailySessionDate ?? new Date().toISOString().slice(0, 10),
      `1D_${snapshot.dailySource ?? 'PROVIDER'}`,
      `30M_${snapshot.intraday30mSource ?? 'PROVIDER'}`,
      snapshot.dailyClose,
      snapshot.intraday30mClose,
      snapshot.discrepancyPct ?? 0,
      new Date().toISOString()
    );
  } catch {
    // Non-fatal if legacy discrepancy schema differs
  }
}
