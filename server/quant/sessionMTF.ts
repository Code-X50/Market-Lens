/**
 * MarketLens V6 — Canonical Multi-Timeframe Candle Aggregation Engine (NSE Asia/Kolkata).
 *
 * Strictly enforces NSE cash equity session boundaries (09:15–15:30 IST):
 * - 2H slots (TradingView NSE session-aligned):
 *     0: 09:15–11:15 (120m)
 *     1: 11:15–13:15 (120m)
 *     2: 13:15–15:15 (120m)
 *     3: 15:15–15:30 (15m partial closing candle; never fabricated to 120m)
 * - 1D candles: native daily preferred, or aggregated strictly from complete intraday sessions.
 * - 1W candles: aggregated strictly from valid daily sessions belonging to the same ISO exchange
 *   trading week (Monday–Friday IST). Shortened holiday weeks do NOT require 5 sessions.
 *
 * Guarantees:
 * - Never fabricates missing OHLCV candles.
 * - Never mixes daily candles into intraday gaps.
 * - Never forward-fills an incomplete week or incomplete day as finalized higher-timeframe data.
 */

import { MARKET_CONFIG, type Nse2hSlot } from '../config/market.ts';
import type { BenchmarkCandle, DailyCandle, MarketCandle } from '../types.ts';
import { istDateTimeToUtcMs, toIstDateAndHHMM } from './session1h.ts';

export const NSE_2H_SLOT_DEFINITIONS: ReadonlyArray<{
  slotIndex: number;
  startIst: string;
  endIst: string;
  startMinuteOfDay: number;
  endMinuteOfDay: number;
  durationMinutes: 120 | 15;
  expected30mBars: 4 | 1;
  isSessionPartial: boolean;
}> = [
  {
    slotIndex: 0,
    startIst: '09:15',
    endIst: '11:15',
    startMinuteOfDay: 9 * 60 + 15,
    endMinuteOfDay: 11 * 60 + 15,
    durationMinutes: 120,
    expected30mBars: 4,
    isSessionPartial: false,
  },
  {
    slotIndex: 1,
    startIst: '11:15',
    endIst: '13:15',
    startMinuteOfDay: 11 * 60 + 15,
    endMinuteOfDay: 13 * 60 + 15,
    durationMinutes: 120,
    expected30mBars: 4,
    isSessionPartial: false,
  },
  {
    slotIndex: 2,
    startIst: '13:15',
    endIst: '15:15',
    startMinuteOfDay: 13 * 60 + 15,
    endMinuteOfDay: 15 * 60 + 15,
    durationMinutes: 120,
    expected30mBars: 4,
    isSessionPartial: false,
  },
  {
    slotIndex: 3,
    startIst: '15:15',
    endIst: '15:30',
    startMinuteOfDay: 15 * 60 + 15,
    endMinuteOfDay: 15 * 60 + 30,
    durationMinutes: 15,
    expected30mBars: 1,
    isSessionPartial: true,
  },
];

export function getNse2hSlotsForDate(
  sessionDate: string,
  includeShortenedClosingCandle = MARKET_CONFIG.includeShortenedClosingCandle
): Nse2hSlot[] {
  return NSE_2H_SLOT_DEFINITIONS.filter(
    (s) => includeShortenedClosingCandle || !s.isSessionPartial
  ).map((def) => {
    const startMs = istDateTimeToUtcMs(sessionDate, def.startIst);
    const endMs = istDateTimeToUtcMs(sessionDate, def.endIst);
    return {
      slotIndex: def.slotIndex,
      sessionDate,
      startTimeIst: def.startIst,
      endTimeIst: def.endIst,
      candleStart: new Date(startMs).toISOString(),
      candleEnd: new Date(endMs).toISOString(),
      startMs,
      endMs,
      durationMinutes: def.durationMinutes,
      isSessionPartial: def.isSessionPartial,
      isShortenedClosingCandle: def.isSessionPartial,
    };
  });
}

/**
 * Returns the canonical ISO trading-week Monday date (`YYYY-MM-DD`) in IST for a sessionDate.
 * Used as the strict alignment identity for weekly stock & benchmark candles (e.g. Mansfield RS).
 */
export function getIsoTradingWeekKey(sessionDate: string): {
  weekStartDate: string; // Monday YYYY-MM-DD
  weekEndDate: string;   // Friday YYYY-MM-DD
  isoWeekId: string;     // e.g. '2026-W51'
} {
  const d = new Date(`${sessionDate}T12:00:00Z`);
  const day = d.getUTCDay(); // 0=Sun..6=Sat
  const diffToMon = day === 0 ? -6 : 1 - day;
  const mon = new Date(d.getTime() + diffToMon * 86400_000);
  const fri = new Date(mon.getTime() + 4 * 86400_000);

  // ISO week number calculation
  const thu = new Date(mon.getTime() + 3 * 86400_000);
  const isoYear = thu.getUTCFullYear();
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4Day = jan4.getUTCDay() || 7;
  const week1Mon = new Date(jan4.getTime() - (jan4Day - 1) * 86400_000);
  const weekNum = Math.floor((mon.getTime() - week1Mon.getTime()) / (7 * 86400_000)) + 1;

  const fmt = (dt: Date) => dt.toISOString().slice(0, 10);
  return {
    weekStartDate: fmt(mon),
    weekEndDate: fmt(fri),
    isoWeekId: `${isoYear}-W${String(weekNum).padStart(2, '0')}`,
  };
}

/**
 * Aggregates completed NSE 30M candles into canonical NSE 2H candles.
 * - Only emits completed 2H buckets (`slot.endMs <= nowMs`).
 * - Requires all 4 constituent 30M bars for full 120m buckets (09:15, 11:15, 13:15) or 1 bar for 15:15–15:30.
 * - Never mixes candles across trading dates or fabricates missing intervals.
 */
export function aggregate30mToNse2h(
  candles30m: MarketCandle[],
  options: {
    includeShortenedClosingCandle?: boolean;
    nowMs?: number;
    requireCompleteBucket?: boolean;
  } = {}
): { candles: MarketCandle[]; skippedIncompleteBuckets: number } {
  const includeShort = options.includeShortenedClosingCandle ?? MARKET_CONFIG.includeShortenedClosingCandle;
  const nowMs = options.nowMs ?? Date.now();
  const requireComplete = options.requireCompleteBucket ?? true;

  const buckets = new Map<
    string,
    {
      slot: Nse2hSlot;
      expected30mBars: number;
      items: MarketCandle[];
    }
  >();

  for (const c of candles30m) {
    if (c.timeframe !== '30m' || !c.candleStart) continue;
    const startMs = Date.parse(c.candleStart);
    if (!Number.isFinite(startMs)) continue;
    const { sessionDate, minuteOfDay } = toIstDateAndHHMM(startMs);

    const def = NSE_2H_SLOT_DEFINITIONS.find(
      (d) => minuteOfDay >= d.startMinuteOfDay && minuteOfDay < d.endMinuteOfDay
    );
    if (!def || (!includeShort && def.isSessionPartial)) continue;

    const slotStartMs = istDateTimeToUtcMs(sessionDate, def.startIst);
    const slotEndMs = istDateTimeToUtcMs(sessionDate, def.endIst);
    const key = `${c.instrumentId}:${sessionDate}:${def.slotIndex}`;

    if (!buckets.has(key)) {
      buckets.set(key, {
        slot: {
          slotIndex: def.slotIndex,
          sessionDate,
          startTimeIst: def.startIst,
          endTimeIst: def.endIst,
          candleStart: new Date(slotStartMs).toISOString(),
          candleEnd: new Date(slotEndMs).toISOString(),
          startMs: slotStartMs,
          endMs: slotEndMs,
          durationMinutes: def.durationMinutes,
          isSessionPartial: def.isSessionPartial,
          isShortenedClosingCandle: def.isSessionPartial,
        },
        expected30mBars: def.expected30mBars,
        items: [],
      });
    }
    buckets.get(key)!.items.push(c);
  }

  const out: MarketCandle[] = [];
  let skippedIncompleteBuckets = 0;
  const nowIso = new Date().toISOString();

  for (const { slot, expected30mBars, items } of buckets.values()) {
    if (slot.endMs > nowMs) {
      skippedIncompleteBuckets++;
      continue;
    }

    // Deduplicate constituent 30m bars by candleStart
    const dedup = new Map<string, MarketCandle>();
    for (const item of items) dedup.set(item.candleStart, item);
    const sorted = Array.from(dedup.values()).sort((a, b) => a.candleStart.localeCompare(b.candleStart));

    if (requireComplete && sorted.length < expected30mBars) {
      skippedIncompleteBuckets++;
      continue;
    }
    if (sorted.length === 0) continue;

    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    let high = -Infinity;
    let low = Infinity;
    let volume = 0;
    for (const b of sorted) {
      if (b.high > high) high = b.high;
      if (b.low < low) low = b.low;
      volume += b.volume;
    }

    out.push({
      instrumentId: first.instrumentId,
      symbol: first.symbol,
      exchange: first.exchange,
      timeframe: '2h',
      candleStart: slot.candleStart,
      candleEnd: slot.candleEnd,
      durationMinutes: slot.durationMinutes,
      sessionDate: slot.sessionDate,
      open: first.open,
      high,
      low,
      close: last.close,
      volume,
      source: first.source,
      sourceInterval: '30m->2h',
      isSessionPartial: slot.isSessionPartial,
      dataQuality: first.dataQuality ?? 'VALID_SINGLE_SOURCE',
      adjustmentMode: first.adjustmentMode,
      isFinal: true,
      fetchedAt: last.fetchedAt || nowIso,
    });
  }

  out.sort((a, b) => a.candleStart.localeCompare(b.candleStart));
  return { candles: out, skippedIncompleteBuckets };
}

/**
 * Aggregates completed 30M candles for a single session into a canonical daily candle (1D).
 * Only emits sessions whose regular closing time (15:30 IST) has completed and covers open+close.
 */
export function aggregate30mToDaily(
  candles30m: MarketCandle[],
  options: { nowMs?: number } = {}
): MarketCandle[] {
  const nowMs = options.nowMs ?? Date.now();
  const bySession = new Map<string, MarketCandle[]>();

  for (const c of candles30m) {
    if (c.timeframe !== '30m') continue;
    const key = `${c.instrumentId}:${c.sessionDate}`;
    if (!bySession.has(key)) bySession.set(key, []);
    bySession.get(key)!.push(c);
  }

  const out: MarketCandle[] = [];
  for (const items of bySession.values()) {
    const sorted = [...items].sort((a, b) => a.candleStart.localeCompare(b.candleStart));
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    const sessionStartMs = istDateTimeToUtcMs(first.sessionDate, '09:15');
    const sessionEndMs = istDateTimeToUtcMs(first.sessionDate, '15:30');
    if (sessionEndMs > nowMs) continue; // Current session not yet finalized
    if (sorted.length < 12) continue; // Incomplete intraday session

    let high = -Infinity;
    let low = Infinity;
    let volume = 0;
    for (const b of sorted) {
      if (b.high > high) high = b.high;
      if (b.low < low) low = b.low;
      volume += b.volume;
    }

    out.push({
      instrumentId: first.instrumentId,
      symbol: first.symbol,
      exchange: first.exchange,
      timeframe: '1d',
      candleStart: new Date(sessionStartMs).toISOString(),
      candleEnd: new Date(sessionEndMs).toISOString(),
      durationMinutes: 375,
      sessionDate: first.sessionDate,
      open: first.open,
      high,
      low,
      close: last.close,
      volume,
      source: first.source,
      sourceInterval: '30m->1d',
      isSessionPartial: false,
      dataQuality: first.dataQuality ?? 'VALID_SINGLE_SOURCE',
      adjustmentMode: first.adjustmentMode,
      isFinal: true,
      fetchedAt: last.fetchedAt,
    });
  }

  out.sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));
  return out;
}

/**
 * Aggregates valid daily candles into canonical weekly candles (1W) grouped by ISO exchange trading week.
 * - Handles shortened holiday weeks naturally (does NOT require 5 trading days).
 * - Strictly excludes an unfinished current trading week when `excludeIncompleteCurrentWeek` is true
 *   (default true, preventing lookahead/repainting from an in-progress week).
 * - Uses `weekStartDate` (Monday `YYYY-MM-DD`) as canonical weekly `sessionDate` and `candleStart`
 *   so stock weekly candles and benchmark weekly candles align 1-to-1 by exchange trading week.
 */
export function aggregateDailyToWeekly(
  dailyCandles: DailyCandle[],
  options: {
    now?: Date;
    excludeIncompleteCurrentWeek?: boolean;
  } = {}
): MarketCandle[] {
  const now = options.now ?? new Date();
  const excludeIncomplete = options.excludeIncompleteCurrentWeek ?? true;

  // Determine current IST date & current ISO trading week
  const todayIst = new Intl.DateTimeFormat('en-CA', {
    timeZone: MARKET_CONFIG.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const currentTimeIst = new Intl.DateTimeFormat('en-GB', {
    timeZone: MARKET_CONFIG.timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(now);
  const currentWeek = getIsoTradingWeekKey(todayIst);
  const todayFriEndMs = istDateTimeToUtcMs(currentWeek.weekEndDate, '15:30');
  const currentWeekCompleted = now.getTime() >= todayFriEndMs || (todayIst > currentWeek.weekEndDate && currentTimeIst >= '00:00');

  // Deduplicate daily candles by sessionDate
  const byDate = new Map<string, DailyCandle>();
  for (const c of dailyCandles) {
    if (!(c.open > 0 && c.high > 0 && c.low > 0 && c.close > 0) || c.high < c.low) continue;
    byDate.set(c.sessionDate, c);
  }
  const sortedDaily = Array.from(byDate.values()).sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));

  const weeks = new Map<
    string,
    {
      weekStartDate: string;
      weekEndDate: string;
      isoWeekId: string;
      bars: DailyCandle[];
    }
  >();

  for (const d of sortedDaily) {
    const wk = getIsoTradingWeekKey(d.sessionDate);
    if (excludeIncomplete && wk.weekStartDate === currentWeek.weekStartDate && !currentWeekCompleted) {
      continue;
    }
    if (excludeIncomplete && wk.weekStartDate > currentWeek.weekStartDate) {
      continue;
    }
    if (!weeks.has(wk.weekStartDate)) {
      weeks.set(wk.weekStartDate, { ...wk, bars: [] });
    }
    weeks.get(wk.weekStartDate)!.bars.push(d);
  }

  const out: MarketCandle[] = [];
  for (const { weekStartDate, bars } of weeks.values()) {
    bars.sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));
    const first = bars[0];
    const last = bars[bars.length - 1];
    let high = -Infinity;
    let low = Infinity;
    let volume = 0;
    for (const b of bars) {
      if (b.high > high) high = b.high;
      if (b.low < low) low = b.low;
      volume += b.volume;
    }

    const candleStartMs = istDateTimeToUtcMs(weekStartDate, '09:15');
    const candleEndMs = istDateTimeToUtcMs(last.sessionDate, '15:30');

    out.push({
      instrumentId: first.instrumentId,
      symbol: first.symbol,
      exchange: first.exchange,
      timeframe: '1w',
      candleStart: new Date(candleStartMs).toISOString(),
      candleEnd: new Date(candleEndMs).toISOString(),
      durationMinutes: bars.length * 375,
      sessionDate: weekStartDate, // Canonical Monday key for strict weekly stock/benchmark alignment
      open: first.open,
      high,
      low,
      close: last.close,
      volume,
      source: first.source,
      sourceInterval: '1d->1w',
      isSessionPartial: bars.length < 5,
      dataQuality: first.dataQuality ?? 'VALID_SINGLE_SOURCE',
      adjustmentMode: first.adjustmentMode,
      isFinal: true,
      fetchedAt: last.fetchedAt,
    });
  }

  out.sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));
  return out;
}

/**
 * Aggregates benchmark daily candles into canonical weekly benchmark candles (1W) using the
 * exact same ISO trading-week alignment key as `aggregateDailyToWeekly`.
 */
export function aggregateBenchmarkDailyToWeekly(
  dailyBench: BenchmarkCandle[],
  options: { now?: Date; excludeIncompleteCurrentWeek?: boolean } = {}
): BenchmarkCandle[] {
  const asDaily: DailyCandle[] = dailyBench.map((b) => ({
    instrumentId: `IDX:${b.symbol}`,
    symbol: b.symbol,
    exchange: b.exchange,
    timeframe: '1d',
    candleStart: b.candleStart,
    candleEnd: b.candleEnd,
    durationMinutes: b.durationMinutes ?? 375,
    sessionDate: b.sessionDate,
    open: b.open,
    high: b.high,
    low: b.low,
    close: b.close,
    volume: b.volume,
    source: b.source,
    sourceInterval: b.sourceInterval ?? '1d',
    isSessionPartial: false,
    adjustmentMode: 'TRADINGVIEW_ADJUSTED',
    isFinal: b.isFinal,
    fetchedAt: b.fetchedAt,
  }));

  return aggregateDailyToWeekly(asDaily, options).map((w) => ({
    symbol: w.symbol,
    exchange: w.exchange,
    timeframe: '1w',
    candleStart: w.candleStart,
    candleEnd: w.candleEnd,
    durationMinutes: w.durationMinutes,
    sessionDate: w.sessionDate,
    open: w.open,
    high: w.high,
    low: w.low,
    close: w.close,
    volume: w.volume,
    source: w.source,
    sourceInterval: '1d->1w',
    isSessionPartial: w.isSessionPartial,
    isFinal: true,
    fetchedAt: w.fetchedAt,
  }));
}
