import { MARKET_CONFIG, type Nse30mSlot } from '../config/market.ts';
import type { MarketCandle } from '../types.ts';
import {
  istDateTimeToUtcMs,
  toIstDateAndHHMM,
  formatIstSessionDate,
  formatIstCandleLabel,
  parseIntradayTimestampToMs,
  type SubHourlyBarInput,
} from './session1h.ts';

export type { Nse30mSlot, SubHourlyBarInput };
export {
  istDateTimeToUtcMs,
  toIstDateAndHHMM,
  formatIstSessionDate,
  formatIstCandleLabel,
  parseIntradayTimestampToMs,
};

/**
 * Standard NSE regular cash equity market session 30-minute slots (Asia/Kolkata, UTC+05:30):
 * 12 full 30-minute slots from 09:15 to 15:15 IST plus the naturally 15-minute closing slot 15:15-15:30 IST.
 * Total = 13 canonical session-aligned bars per regular NSE trading day.
 */
export const NSE_30M_SLOT_DEFINITIONS: ReadonlyArray<{
  slotIndex: number;
  startIst: string;
  endIst: string;
  startMinuteOfDay: number;
  endMinuteOfDay: number;
  durationMinutes: 30 | 15;
  isSessionPartial: boolean;
}> = [
  { slotIndex: 0, startIst: '09:15', endIst: '09:45', startMinuteOfDay: 9 * 60 + 15, endMinuteOfDay: 9 * 60 + 45, durationMinutes: 30, isSessionPartial: false },
  { slotIndex: 1, startIst: '09:45', endIst: '10:15', startMinuteOfDay: 9 * 60 + 45, endMinuteOfDay: 10 * 60 + 15, durationMinutes: 30, isSessionPartial: false },
  { slotIndex: 2, startIst: '10:15', endIst: '10:45', startMinuteOfDay: 10 * 60 + 15, endMinuteOfDay: 10 * 60 + 45, durationMinutes: 30, isSessionPartial: false },
  { slotIndex: 3, startIst: '10:45', endIst: '11:15', startMinuteOfDay: 10 * 60 + 45, endMinuteOfDay: 11 * 60 + 15, durationMinutes: 30, isSessionPartial: false },
  { slotIndex: 4, startIst: '11:15', endIst: '11:45', startMinuteOfDay: 11 * 60 + 15, endMinuteOfDay: 11 * 60 + 45, durationMinutes: 30, isSessionPartial: false },
  { slotIndex: 5, startIst: '11:45', endIst: '12:15', startMinuteOfDay: 11 * 60 + 45, endMinuteOfDay: 12 * 60 + 15, durationMinutes: 30, isSessionPartial: false },
  { slotIndex: 6, startIst: '12:15', endIst: '12:45', startMinuteOfDay: 12 * 60 + 15, endMinuteOfDay: 12 * 60 + 45, durationMinutes: 30, isSessionPartial: false },
  { slotIndex: 7, startIst: '12:45', endIst: '13:15', startMinuteOfDay: 12 * 60 + 45, endMinuteOfDay: 13 * 60 + 15, durationMinutes: 30, isSessionPartial: false },
  { slotIndex: 8, startIst: '13:15', endIst: '13:45', startMinuteOfDay: 13 * 60 + 15, endMinuteOfDay: 13 * 60 + 45, durationMinutes: 30, isSessionPartial: false },
  { slotIndex: 9, startIst: '13:45', endIst: '14:15', startMinuteOfDay: 13 * 60 + 45, endMinuteOfDay: 14 * 60 + 15, durationMinutes: 30, isSessionPartial: false },
  { slotIndex: 10, startIst: '14:15', endIst: '14:45', startMinuteOfDay: 14 * 60 + 15, endMinuteOfDay: 14 * 60 + 45, durationMinutes: 30, isSessionPartial: false },
  { slotIndex: 11, startIst: '14:45', endIst: '15:15', startMinuteOfDay: 14 * 60 + 45, endMinuteOfDay: 15 * 60 + 15, durationMinutes: 30, isSessionPartial: false },
  { slotIndex: 12, startIst: '15:15', endIst: '15:30', startMinuteOfDay: 15 * 60 + 15, endMinuteOfDay: 15 * 60 + 30, durationMinutes: 15, isSessionPartial: true },
];

export function getNse30mSlotsForDate(
  sessionDate: string,
  includeShortenedClosingCandle = MARKET_CONFIG.includeShortenedClosingCandle
): Nse30mSlot[] {
  return NSE_30M_SLOT_DEFINITIONS.filter(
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
 * Matches a provider 30m candle open timestamp (epoch ms) to an exact NSE 30M slot.
 * Allows +/- 60 seconds tolerance for provider boundary rounding (e.g. 09:15:00 vs 09:15:01),
 * while strictly rejecting misaligned starts (e.g. 09:00 buckets, live partial ticks, or Yahoo's
 * trailing 15:30:00 IST closing tick after regular market close).
 */
export function matchNse30mSlotFromStartMs(
  startMs: number,
  includeShortenedClosingCandle = true
): Nse30mSlot | null {
  if (!Number.isFinite(startMs)) return null;
  const { sessionDate, minuteOfDay } = toIstDateAndHHMM(startMs);
  for (const def of NSE_30M_SLOT_DEFINITIONS) {
    if (!includeShortenedClosingCandle && def.isSessionPartial) continue;
    const expectedStartMs = istDateTimeToUtcMs(sessionDate, def.startIst);
    const diffMs = Math.abs(startMs - expectedStartMs);
    if (diffMs <= 60_000 && Math.abs(minuteOfDay - def.startMinuteOfDay) <= 1) {
      const endMs = istDateTimeToUtcMs(sessionDate, def.endIst);
      return {
        slotIndex: def.slotIndex,
        sessionDate,
        startTimeIst: def.startIst,
        endTimeIst: def.endIst,
        candleStart: new Date(expectedStartMs).toISOString(),
        candleEnd: new Date(endMs).toISOString(),
        startMs: expectedStartMs,
        endMs,
        durationMinutes: def.durationMinutes,
        isSessionPartial: def.isSessionPartial,
        isShortenedClosingCandle: def.isSessionPartial,
      };
    }
  }
  return null;
}

/**
 * Duration-adjustment factor for relative volume analysis on the naturally 15-minute
 * 15:15-15:30 IST closing candle (2.0x compared to a full 30-minute candle).
 */
export function getSessionSlotDurationFactor(durationMinutes?: number | null): number {
  if (!durationMinutes || durationMinutes >= 30) return 1.0;
  return Number((30 / Math.max(5, durationMinutes)).toFixed(4));
}

export interface Sub30mAggregationResult {
  candles: MarketCandle[];
  rejectedPartialSlots: number;
  rejectedOutOfSessionBars: number;
}

/**
 * Aggregates verified sub-30m bars (1m, 5m, 15m) into NSE 09:15-aligned 30M bars.
 * - Never aggregates across trading sessions, overnight gaps, weekends, or holidays.
 * - Never fabricates missing time or forward-fills empty slots.
 * - Records 15:15-15:30 IST accurately as durationMinutes=15, isSessionPartial=true.
 * - Never splits higher timeframes (e.g., 1H) into 30m.
 */
export function aggregateSub30mToNse30m(
  bars: SubHourlyBarInput[],
  sourceIntervalMinutes: 1 | 5 | 15,
  options: {
    includeShortenedClosingCandle?: boolean;
    nowMs?: number;
  } = {}
): Sub30mAggregationResult {
  const includeShortened = options.includeShortenedClosingCandle ?? MARKET_CONFIG.includeShortenedClosingCandle;
  const nowMs = options.nowMs ?? Date.now();
  const barDurationMs = sourceIntervalMinutes * 60_000;
  const sourceIntervalLabel = `${sourceIntervalMinutes}m`;

  const buckets = new Map<string, { slot: Nse30mSlot; items: SubHourlyBarInput[] }>();
  let rejectedOutOfSessionBars = 0;

  for (const bar of bars) {
    if (
      !(bar.open > 0 && bar.high > 0 && bar.low > 0 && bar.close > 0 && bar.volume >= 0) ||
      bar.high < bar.low ||
      !Number.isFinite(bar.timestampMs)
    ) {
      rejectedOutOfSessionBars++;
      continue;
    }

    const { sessionDate, minuteOfDay } = toIstDateAndHHMM(bar.timestampMs);
    const matchingDef = NSE_30M_SLOT_DEFINITIONS.find(
      (d) => minuteOfDay >= d.startMinuteOfDay && minuteOfDay < d.endMinuteOfDay
    );
    if (!matchingDef || (!includeShortened && matchingDef.isSessionPartial)) {
      rejectedOutOfSessionBars++;
      continue;
    }

    const startMs = istDateTimeToUtcMs(sessionDate, matchingDef.startIst);
    const endMs = istDateTimeToUtcMs(sessionDate, matchingDef.endIst);
    const key = `${bar.exchange}:${bar.symbol}:${matchingDef.slotIndex}:${startMs}`;
    if (!buckets.has(key)) {
      buckets.set(key, {
        slot: {
          slotIndex: matchingDef.slotIndex,
          sessionDate,
          startTimeIst: matchingDef.startIst,
          endTimeIst: matchingDef.endIst,
          candleStart: new Date(startMs).toISOString(),
          candleEnd: new Date(endMs).toISOString(),
          startMs,
          endMs,
          durationMinutes: matchingDef.durationMinutes,
          isSessionPartial: matchingDef.isSessionPartial,
          isShortenedClosingCandle: matchingDef.isSessionPartial,
        },
        items: [],
      });
    }
    buckets.get(key)!.items.push(bar);
  }

  const candles: MarketCandle[] = [];
  let rejectedPartialSlots = 0;
  const fetchedAt = new Date().toISOString();

  for (const { slot, items } of buckets.values()) {
    // Reject any still-forming 30m bar
    if (slot.endMs > nowMs) {
      rejectedPartialSlots++;
      continue;
    }

    // Deduplicate identical sub-bar timestamps deterministically
    const dedupMap = new Map<number, SubHourlyBarInput>();
    for (const item of items) {
      dedupMap.set(item.timestampMs, item);
    }
    const sorted = Array.from(dedupMap.values()).sort((a, b) => a.timestampMs - b.timestampMs);

    const expectedSubBars = Math.floor(slot.durationMinutes / sourceIntervalMinutes);
    const firstBarCoversStart = sorted[0].timestampMs <= slot.startMs + barDurationMs;
    const lastBarReachesEnd = sorted[sorted.length - 1].timestampMs + barDurationMs >= slot.endMs - 60_000;
    // For 15m source bars, require 100% (2 bars for 30m, 1 bar for 15:15-15:30).
    // For 5m/1m source bars, allow minor illiquid missing ticks inside the bar while requiring start+end coverage & >=60% density.
    const minBarsRequired =
      sourceIntervalMinutes === 15 ? expectedSubBars : Math.max(1, Math.ceil(expectedSubBars * 0.6));

    if (sorted.length < minBarsRequired || !firstBarCoversStart || !lastBarReachesEnd) {
      rejectedPartialSlots++;
      continue;
    }

    const open = sorted[0].open;
    const close = sorted[sorted.length - 1].close;
    let high = -Infinity;
    let low = Infinity;
    let volume = 0;
    for (const b of sorted) {
      if (b.high > high) high = b.high;
      if (b.low < low) low = b.low;
      volume += b.volume;
    }

    const first = sorted[0];
    candles.push({
      instrumentId: `${first.exchange}:${first.symbol}`,
      symbol: first.symbol,
      exchange: first.exchange,
      timeframe: '30m',
      candleStart: slot.candleStart,
      candleEnd: slot.candleEnd,
      durationMinutes: slot.durationMinutes,
      sessionDate: slot.sessionDate,
      open,
      high,
      low,
      close,
      volume,
      source: first.source,
      sourceInterval: sourceIntervalLabel,
      isSessionPartial: slot.isSessionPartial,
      dataQuality: 'VALID_SINGLE_SOURCE',
      adjustmentMode: first.adjustmentMode,
      isFinal: true,
      fetchedAt,
    });
  }

  candles.sort((a, b) => a.candleStart.localeCompare(b.candleStart));
  return { candles, rejectedPartialSlots, rejectedOutOfSessionBars };
}
