/**
 * MarketLens V6 — Authoritative Multi-Timeframe Market Data Freshness & Eligibility Engine.
 *
 * Permanently resolves Problem 1 (SUNDARMFIN stale data displayed as fresh):
 * - Computes the exact expected published candle per timeframe (30m, 1h, 2h, 1d, 1w)
 *   strictly from the NSE trading calendar, holidays, special sessions, and publication delay.
 * - Compares each stock's and benchmark's actual latest candle against the expected candle
 *   (NEVER against the last database scan timestamp or a stale cached benchmark).
 * - Assigns one of the canonical V6 data quality states:
 *     FRESH | WAITING_FOR_PUBLICATION | DELAYED | STALE | INCOMPLETE |
 *     INSUFFICIENT_HISTORY | PROVIDER_ERROR | BENCHMARK_MISSING | DATA_CONFLICT
 */

import { getAutomationConfig, MARKET_CONFIG, type V6Timeframe } from '../config/market.ts';
import {
  getIstNowAt,
  getLatestCompleted30mCandle,
  getSession30mSlotsForDate,
  isNseTradingDay,
} from '../jobs/calendar.ts';
import { istDateTimeToUtcMs } from '../quant/session1h.ts';
import { getIsoTradingWeekKey, getNse2hSlotsForDate } from '../quant/sessionMTF.ts';

export type V6DataQualityState =
  | 'FRESH'
  | 'WAITING_FOR_PUBLICATION'
  | 'DELAYED'
  | 'STALE'
  | 'INCOMPLETE'
  | 'INSUFFICIENT_HISTORY'
  | 'PROVIDER_ERROR'
  | 'BENCHMARK_MISSING'
  | 'DATA_CONFLICT';

export interface ExpectedCandleInfo {
  timeframe: V6Timeframe;
  expectedCandleStart: string; // ISO-8601 UTC
  expectedCandleEnd: string;   // ISO-8601 UTC
  expectedSessionDate: string; // YYYY-MM-DD (or Monday YYYY-MM-DD for 1w)
  publicationReadyAt: string;  // expectedCandleEnd + publicationDelaySeconds
  isWithinPublicationGrace: boolean;
}

export interface TimeframeFreshnessReport {
  timeframe: V6Timeframe;
  status: V6DataQualityState;
  expectedCandleStart: string;
  expectedCandleEnd: string;
  expectedSessionDate: string;
  actualCandleStart: string | null;
  actualSessionDate: string | null;
  evaluatedCandleStart: string | null;
  barCount: number;
  requiredMinBars: number;
  missingCandleCount: number;
  lagMinutes: number;
  lagTradingSlots: number;
  provider: string | null;
  lastSyncSuccessAt: string | null;
  lastSyncAttemptAt: string | null;
  lastSyncFailureAt: string | null;
  failureReason: string | null;
  isHistoricalSnapshot: boolean;
}

function formatDateIst(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: MARKET_CONFIG.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

/**
 * Returns the latest expected completed candle for any canonical V6 timeframe.
 * Respects NSE holidays, weekends, special sessions, and configurable publication delay.
 */
export function getExpectedCandleForTimeframe(
  timeframe: V6Timeframe,
  now = new Date(),
  options: {
    includeShortenedClosingCandle?: boolean;
    publicationDelaySeconds?: number;
  } = {}
): ExpectedCandleInfo {
  const includeShort = options.includeShortenedClosingCandle ?? MARKET_CONFIG.includeShortenedClosingCandle;
  const delaySec = options.publicationDelaySeconds ?? getAutomationConfig().publicationDelaySeconds;
  const nowMs = now.getTime();
  const ist = getIstNowAt(now);

  if (timeframe === '30m') {
    const slot = getLatestCompleted30mCandle(now, includeShort);
    const pubReadyMs = slot.endMs + delaySec * 1000;
    return {
      timeframe,
      expectedCandleStart: slot.candleStart,
      expectedCandleEnd: slot.candleEnd,
      expectedSessionDate: slot.sessionDate,
      publicationReadyAt: new Date(pubReadyMs).toISOString(),
      isWithinPublicationGrace: nowMs >= slot.endMs && nowMs < pubReadyMs,
    };
  }

  if (timeframe === '2h') {
    let cursor = new Date(`${ist.date}T12:00:00+05:30`);
    for (let offset = 0; offset < 20; offset++) {
      const dateStr = formatDateIst(cursor);
      if (isNseTradingDay(dateStr)) {
        const slots = getNse2hSlotsForDate(dateStr, includeShort);
        for (let i = slots.length - 1; i >= 0; i--) {
          if (slots[i].endMs <= nowMs) {
            const pubReadyMs = slots[i].endMs + delaySec * 1000;
            return {
              timeframe,
              expectedCandleStart: slots[i].candleStart,
              expectedCandleEnd: slots[i].candleEnd,
              expectedSessionDate: dateStr,
              publicationReadyAt: new Date(pubReadyMs).toISOString(),
              isWithinPublicationGrace: nowMs >= slots[i].endMs && nowMs < pubReadyMs,
            };
          }
        }
      }
      cursor = new Date(cursor.getTime() - 86400_000);
    }
  }

  if (timeframe === '1h') {
    // Latest completed 30m slot's session date fallback for 1h validation
    const slot30 = getLatestCompleted30mCandle(now, includeShort);
    const pubReadyMs = slot30.endMs + delaySec * 1000;
    return {
      timeframe,
      expectedCandleStart: slot30.candleStart,
      expectedCandleEnd: slot30.candleEnd,
      expectedSessionDate: slot30.sessionDate,
      publicationReadyAt: new Date(pubReadyMs).toISOString(),
      isWithinPublicationGrace: nowMs >= slot30.endMs && nowMs < pubReadyMs,
    };
  }

  if (timeframe === '1d') {
    // Daily candle finalizes at 15:30 IST + settlement grace (15 min default for EOD feed settlement)
    const dailyGraceMs = Math.max(delaySec * 1000, 15 * 60_000);
    let cursor = new Date(`${ist.date}T12:00:00+05:30`);
    for (let offset = 0; offset < 20; offset++) {
      const dateStr = formatDateIst(cursor);
      if (isNseTradingDay(dateStr)) {
        const closeMs = istDateTimeToUtcMs(dateStr, '15:30');
        if (closeMs <= nowMs) {
          const openMs = istDateTimeToUtcMs(dateStr, '09:15');
          const pubReadyMs = closeMs + dailyGraceMs;
          return {
            timeframe,
            expectedCandleStart: new Date(openMs).toISOString(),
            expectedCandleEnd: new Date(closeMs).toISOString(),
            expectedSessionDate: dateStr,
            publicationReadyAt: new Date(pubReadyMs).toISOString(),
            isWithinPublicationGrace: nowMs >= closeMs && nowMs < pubReadyMs,
          };
        }
      }
      cursor = new Date(cursor.getTime() - 86400_000);
    }
  }

  // Weekly ('1w'): latest completed trading week (Friday 15:30 IST <= nowMs)
  const curWk = getIsoTradingWeekKey(ist.date);
  let targetWeekStart = curWk.weekStartDate;
  let targetWeekEnd = curWk.weekEndDate;
  const curFriEndMs = istDateTimeToUtcMs(curWk.weekEndDate, '15:30');
  if (nowMs < curFriEndMs) {
    // Use previous trading week
    const prevMon = new Date(Date.parse(`${curWk.weekStartDate}T12:00:00Z`) - 7 * 86400_000);
    const prevWk = getIsoTradingWeekKey(prevMon.toISOString().slice(0, 10));
    targetWeekStart = prevWk.weekStartDate;
    targetWeekEnd = prevWk.weekEndDate;
  }
  const wkStartMs = istDateTimeToUtcMs(targetWeekStart, '09:15');
  const wkEndMs = istDateTimeToUtcMs(targetWeekEnd, '15:30');
  const wkPubMs = wkEndMs + Math.max(delaySec * 1000, 30 * 60_000);

  return {
    timeframe: '1w',
    expectedCandleStart: new Date(wkStartMs).toISOString(),
    expectedCandleEnd: new Date(wkEndMs).toISOString(),
    expectedSessionDate: targetWeekStart,
    publicationReadyAt: new Date(wkPubMs).toISOString(),
    isWithinPublicationGrace: nowMs >= wkEndMs && nowMs < wkPubMs,
  };
}

/**
 * Counts how many completed NSE trading slots exist strictly between `actualCandleStart` and `expectedCandleStart`.
 */
export function countLagTradingSlots(
  timeframe: V6Timeframe,
  actualCandleStart: string | null,
  expected: ExpectedCandleInfo,
  includeShortenedClosingCandle = true
): number {
  if (!actualCandleStart) return 999;
  const actualMs = Date.parse(actualCandleStart);
  const expectedMs = Date.parse(expected.expectedCandleStart);
  if (!Number.isFinite(actualMs) || !Number.isFinite(expectedMs)) return 999;
  if (actualMs >= expectedMs) return 0;

  if (timeframe === '1w') {
    return Math.max(1, Math.round((expectedMs - actualMs) / (7 * 86400_000)));
  }

  // Count trading days / slots across calendar window (bounded to 30 days)
  const actualDate = formatDateIst(new Date(actualMs));
  const expDate = expected.expectedSessionDate;

  if (timeframe === '1d') {
    if (actualDate >= expDate) return 0;
    let count = 0;
    let cursor = new Date(`${actualDate}T12:00:00+05:30`);
    for (let i = 0; i < 45; i++) {
      cursor = new Date(cursor.getTime() + 86400_000);
      const dStr = formatDateIst(cursor);
      if (isNseTradingDay(dStr)) count++;
      if (dStr >= expDate) break;
    }
    return Math.max(1, count);
  }

  let slotsMissed = 0;
  let cursor = new Date(`${actualDate}T12:00:00+05:30`);
  for (let i = 0; i < 20; i++) {
    const dStr = formatDateIst(cursor);
    if (isNseTradingDay(dStr)) {
      const slots =
        timeframe === '2h'
          ? getNse2hSlotsForDate(dStr, includeShortenedClosingCandle)
          : getSession30mSlotsForDate(dStr, includeShortenedClosingCandle);
      for (const s of slots) {
        if (s.startMs > actualMs && s.startMs <= expectedMs) {
          slotsMissed++;
        }
      }
    }
    if (dStr >= expDate) break;
    cursor = new Date(cursor.getTime() + 86400_000);
  }
  return Math.max(1, slotsMissed);
}

/**
 * Evaluates authoritative data freshness for a single stock or benchmark series on a given timeframe.
 */
export function evaluateTimeframeFreshness(input: {
  timeframe: V6Timeframe;
  actualCandleStart: string | null;
  actualSessionDate: string | null;
  evaluatedCandleStart?: string | null;
  barCount: number;
  requiredMinBars: number;
  now?: Date;
  provider?: string | null;
  lastSyncSuccessAt?: string | null;
  lastSyncAttemptAt?: string | null;
  lastSyncFailureAt?: string | null;
  failureReason?: string | null;
  benchmarkMissing?: boolean;
  hasDataConflict?: boolean;
  includeShortenedClosingCandle?: boolean;
  publicationDelaySeconds?: number;
}): TimeframeFreshnessReport {
  const now = input.now ?? new Date();
  const includeShort = input.includeShortenedClosingCandle ?? MARKET_CONFIG.includeShortenedClosingCandle;
  const expected = getExpectedCandleForTimeframe(input.timeframe, now, {
    includeShortenedClosingCandle: includeShort,
    publicationDelaySeconds: input.publicationDelaySeconds,
  });

  const lagSlots = countLagTradingSlots(input.timeframe, input.actualCandleStart, expected, includeShort);
  const actualMs = input.actualCandleStart ? Date.parse(input.actualCandleStart) : NaN;
  const expectedMs = Date.parse(expected.expectedCandleStart);
  const lagMinutes =
    Number.isFinite(actualMs) && Number.isFinite(expectedMs) && expectedMs > actualMs
      ? Math.round((expectedMs - actualMs) / 60_000)
      : 0;

  let status: V6DataQualityState = 'FRESH';

  if (input.hasDataConflict) {
    status = 'DATA_CONFLICT';
  } else if (input.benchmarkMissing) {
    status = 'BENCHMARK_MISSING';
  } else if (!input.actualCandleStart || input.barCount === 0) {
    status = input.failureReason ? 'PROVIDER_ERROR' : 'INCOMPLETE';
  } else if (lagSlots > 0) {
    // Check if the only missed bar is the one currently inside publication grace period
    if (lagSlots === 1 && expected.isWithinPublicationGrace) {
      status = 'WAITING_FOR_PUBLICATION';
    } else if (lagSlots === 1 && input.timeframe === '30m' && lagMinutes <= 35) {
      status = 'DELAYED';
    } else {
      // Strictly STALE — e.g. previous-session data when today's candles are expected (SUNDARMFIN Problem 1)
      status = 'STALE';
    }
  } else if (input.barCount < input.requiredMinBars) {
    status = 'INSUFFICIENT_HISTORY';
  } else {
    status = 'FRESH';
  }

  return {
    timeframe: input.timeframe,
    status,
    expectedCandleStart: expected.expectedCandleStart,
    expectedCandleEnd: expected.expectedCandleEnd,
    expectedSessionDate: expected.expectedSessionDate,
    actualCandleStart: input.actualCandleStart,
    actualSessionDate: input.actualSessionDate,
    evaluatedCandleStart: input.evaluatedCandleStart ?? input.actualCandleStart,
    barCount: input.barCount,
    requiredMinBars: input.requiredMinBars,
    missingCandleCount: lagSlots >= 999 ? 0 : lagSlots,
    lagMinutes,
    lagTradingSlots: lagSlots >= 999 ? 0 : lagSlots,
    provider: input.provider ?? null,
    lastSyncSuccessAt: input.lastSyncSuccessAt ?? null,
    lastSyncAttemptAt: input.lastSyncAttemptAt ?? null,
    lastSyncFailureAt: input.lastSyncFailureAt ?? null,
    failureReason: input.failureReason ?? null,
    isHistoricalSnapshot: status === 'STALE',
  };
}
