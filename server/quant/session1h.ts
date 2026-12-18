import { MARKET_CONFIG, type Nse1hSlot } from '../config/market.ts';
import type { MarketCandle } from '../types.ts';

export type { Nse1hSlot };

/**
 * Standard NSE regular equity market session hourly slots (Asia/Kolkata, UTC+05:30):
 * 09:15-10:15 (60m), 10:15-11:15 (60m), 11:15-12:15 (60m),
 * 12:15-13:15 (60m), 13:15-14:15 (60m), 14:15-15:15 (60m),
 * 15:15-15:30 (15m shortened closing candle).
 */
export const NSE_1H_SLOT_DEFINITIONS: ReadonlyArray<{
  slotIndex: number;
  startIst: string;
  endIst: string;
  startMinuteOfDay: number;
  endMinuteOfDay: number;
  durationMinutes: 60 | 15;
  isShortenedClosingCandle: boolean;
}> = [
  { slotIndex: 0, startIst: '09:15', endIst: '10:15', startMinuteOfDay: 9 * 60 + 15, endMinuteOfDay: 10 * 60 + 15, durationMinutes: 60, isShortenedClosingCandle: false },
  { slotIndex: 1, startIst: '10:15', endIst: '11:15', startMinuteOfDay: 10 * 60 + 15, endMinuteOfDay: 11 * 60 + 15, durationMinutes: 60, isShortenedClosingCandle: false },
  { slotIndex: 2, startIst: '11:15', endIst: '12:15', startMinuteOfDay: 11 * 60 + 15, endMinuteOfDay: 12 * 60 + 15, durationMinutes: 60, isShortenedClosingCandle: false },
  { slotIndex: 3, startIst: '12:15', endIst: '13:15', startMinuteOfDay: 12 * 60 + 15, endMinuteOfDay: 13 * 60 + 15, durationMinutes: 60, isShortenedClosingCandle: false },
  { slotIndex: 4, startIst: '13:15', endIst: '14:15', startMinuteOfDay: 13 * 60 + 15, endMinuteOfDay: 14 * 60 + 15, durationMinutes: 60, isShortenedClosingCandle: false },
  { slotIndex: 5, startIst: '14:15', endIst: '15:15', startMinuteOfDay: 14 * 60 + 15, endMinuteOfDay: 15 * 60 + 15, durationMinutes: 60, isShortenedClosingCandle: false },
  { slotIndex: 6, startIst: '15:15', endIst: '15:30', startMinuteOfDay: 15 * 60 + 15, endMinuteOfDay: 15 * 60 + 30, durationMinutes: 15, isShortenedClosingCandle: true },
];

export function istDateTimeToUtcMs(sessionDate: string, hhmm: string): number {
  return new Date(`${sessionDate}T${hhmm}:00+05:30`).getTime();
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export function toIstDateAndHHMM(epochMs: number): { sessionDate: string; hhmm: string; minuteOfDay: number } {
  // India Standard Time (Asia/Kolkata) is a fixed UTC+05:30 offset with no daylight saving transitions.
  const ist = new Date(epochMs + IST_OFFSET_MS);
  const year = ist.getUTCFullYear();
  const month = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const day = String(ist.getUTCDate()).padStart(2, '0');
  const hh = ist.getUTCHours();
  const mm = ist.getUTCMinutes();
  return {
    sessionDate: `${year}-${month}-${day}`,
    hhmm: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
    minuteOfDay: hh * 60 + mm,
  };
}

export function formatIstSessionDate(epochMs: number): string {
  return toIstDateAndHHMM(epochMs).sessionDate;
}

export function formatIstCandleLabel(candleStartIso: string): string {
  const ms = new Date(candleStartIso).getTime();
  if (!Number.isFinite(ms)) return candleStartIso;
  const { sessionDate, hhmm } = toIstDateAndHHMM(ms);
  return `${sessionDate} ${hhmm} IST`;
}

export function getNse1hSlotsForDate(
  sessionDate: string,
  includeShortenedClosingCandle = MARKET_CONFIG.includeShortenedClosingCandle
): Nse1hSlot[] {
  return NSE_1H_SLOT_DEFINITIONS.filter(
    (s) => includeShortenedClosingCandle || !s.isShortenedClosingCandle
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
      isShortenedClosingCandle: def.isShortenedClosingCandle,
    };
  });
}

/**
 * Matches a provider candle open timestamp (epoch ms) to an exact NSE 1H slot.
 * Allows +/- 60 seconds tolerance for provider boundary rounding (e.g. 09:15:00 vs 09:15:01),
 * while strictly rejecting misaligned starts (e.g. 09:00 hourly buckets or trailing live ticks like 15:08:28).
 */
export function matchNse1hSlotFromStartMs(
  startMs: number,
  includeShortenedClosingCandle = true
): Nse1hSlot | null {
  const { sessionDate, minuteOfDay } = toIstDateAndHHMM(startMs);
  for (const def of NSE_1H_SLOT_DEFINITIONS) {
    if (!includeShortenedClosingCandle && def.isShortenedClosingCandle) continue;
    const expectedStartMs = istDateTimeToUtcMs(sessionDate, def.startIst);
    if (Math.abs(startMs - expectedStartMs) <= 60_000 || minuteOfDay === def.startMinuteOfDay) {
      // Also ensure seconds aren't wildly mid-minute (like 15:08:28)
      const secDiff = Math.abs(startMs - expectedStartMs);
      if (secDiff <= 60_000) {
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
          isShortenedClosingCandle: def.isShortenedClosingCandle,
        };
      }
    }
  }
  return null;
}

/**
 * Parses an intraday timestamp string or epoch value into UTC ms.
 * Interprets timezone-naive date+time strings (e.g. "2026-12-16 09:15:00") in Asia/Kolkata (+05:30).
 */
export function parseIntradayTimestampToMs(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof raw === 'bigint') {
    const num = Number(raw);
    if (!Number.isFinite(num)) return null;
    if (num > 1e15) return Math.floor(num / 1000); // microseconds -> ms
    return num > 1e12 ? num : num * 1000;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    if (raw > 1e15) return Math.floor(raw / 1000); // microseconds -> ms
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw !== 'string') return null;

  const s = raw.trim();
  if (!s) return null;
  if (/^\d{10}$/.test(s)) return Number(s) * 1000;
  if (/^\d{13}$/.test(s)) return Number(s);
  if (/^\d{16}$/.test(s)) return Math.floor(Number(s) / 1000);

  // Explicit offset or Z
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    const ms = new Date(s.includes(' ') ? s.replace(' ', 'T') : s).getTime();
    return Number.isFinite(ms) ? ms : null;
  }

  // Timezone-naive YYYY-MM-DD HH:mm[:ss] -> interpret as Asia/Kolkata
  const m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?$/);
  if (m) {
    const sec = m[3] ?? '00';
    const ms = new Date(`${m[1]}T${m[2]}:${sec}+05:30`).getTime();
    return Number.isFinite(ms) ? ms : null;
  }

  // DD-MM-YYYY HH:mm[:ss]
  const m2 = s.match(/^(\d{2})[/-](\d{2})[/-](\d{4})[ T](\d{2}:\d{2})(?::(\d{2}))?$/);
  if (m2) {
    const sec = m2[5] ?? '00';
    const ms = new Date(`${m2[3]}-${m2[2]}-${m2[1]}T${m2[4]}:${sec}+05:30`).getTime();
    return Number.isFinite(ms) ? ms : null;
  }

  return null;
}

export interface SubHourlyBarInput {
  symbol: string;
  exchange: 'NSE' | 'BSE';
  timestampMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  source: string;
  adjustmentMode: 'RAW' | 'TRADINGVIEW_ADJUSTED';
}

export interface SubHourlyAggregationResult {
  candles: MarketCandle[];
  rejectedPartialSlots: number;
  rejectedOutOfSessionBars: number;
}

/**
 * Aggregates verified sub-hourly bars (1m, 5m, 15m) into NSE 09:15-aligned 1H bars.
 * - Never aggregates across sessions, weekends, holidays, or overnight gaps.
 * - Never fabricates 45 minutes for 15:15-15:30 (records durationMinutes = 15).
 * - Requires full slot start/end coverage relative to the source interval so incomplete windows are rejected.
 */
export function aggregateSubHourlyToNse1h(
  bars: SubHourlyBarInput[],
  sourceIntervalMinutes: 1 | 5 | 15,
  options: {
    includeShortenedClosingCandle?: boolean;
    nowMs?: number;
  } = {}
): SubHourlyAggregationResult {
  const includeShortened = options.includeShortenedClosingCandle ?? MARKET_CONFIG.includeShortenedClosingCandle;
  const nowMs = options.nowMs ?? Date.now();
  const barDurationMs = sourceIntervalMinutes * 60_000;

  // Group strictly by (symbol, sessionDate, slotIndex)
  const buckets = new Map<string, { slot: Nse1hSlot; items: SubHourlyBarInput[] }>();
  let rejectedOutOfSessionBars = 0;

  for (const bar of bars) {
    if (
      !(bar.open > 0 && bar.high > 0 && bar.low > 0 && bar.close > 0 && bar.volume >= 0) ||
      !Number.isFinite(bar.timestampMs)
    ) {
      rejectedOutOfSessionBars++;
      continue;
    }

    const { sessionDate, minuteOfDay } = toIstDateAndHHMM(bar.timestampMs);
    const matchingDef = NSE_1H_SLOT_DEFINITIONS.find(
      (d) => minuteOfDay >= d.startMinuteOfDay && minuteOfDay < d.endMinuteOfDay
    );
    if (!matchingDef || (!includeShortened && matchingDef.isShortenedClosingCandle)) {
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
          isShortenedClosingCandle: matchingDef.isShortenedClosingCandle,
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
    // Exclude any still-forming 1H bar
    if (slot.endMs > nowMs) {
      rejectedPartialSlots++;
      continue;
    }

    const sorted = [...items].sort((a, b) => a.timestampMs - b.timestampMs);
    const expectedSubBars = Math.floor(slot.durationMinutes / sourceIntervalMinutes);
    const firstBarCoversStart = sorted[0].timestampMs <= slot.startMs + barDurationMs;
    const lastBarReachesEnd = sorted[sorted.length - 1].timestampMs + barDurationMs >= slot.endMs - 60_000;
    // Allow minor illiquid missing 1m ticks inside a bar, but require start+end boundary & >= 60% sub-bar density (100% for 15m)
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
      timeframe: '1h',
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
      adjustmentMode: first.adjustmentMode,
      isFinal: true,
      fetchedAt,
    });
  }

  candles.sort((a, b) => a.candleStart.localeCompare(b.candleStart));
  return { candles, rejectedPartialSlots, rejectedOutOfSessionBars };
}
