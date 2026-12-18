/**
 * NSE India Trading Calendar & 30M / 1H / EOD Availability Helper (Asia/Kolkata).
 */
import { MARKET_CONFIG, type Nse1hSlot, type Nse30mSlot } from '../config/market.ts';
import { getNse1hSlotsForDate } from '../quant/session1h.ts';
import { getNse30mSlotsForDate } from '../quant/session30m.ts';

const NSE_HOLIDAYS = new Set<string>([
  // 2025 NSE Equity Holidays
  '2025-02-26', '2025-03-14', '2025-03-31', '2025-04-10', '2025-04-14',
  '2025-04-18', '2025-05-01', '2025-08-15', '2025-08-27', '2025-10-02',
  '2025-10-21', '2025-10-22', '2025-11-05', '2025-12-25',
  // 2026 NSE Equity Holidays
  '2026-01-26', '2026-03-03', '2026-03-26', '2026-03-31', '2026-04-03',
  '2026-04-14', '2026-05-01', '2026-05-28', '2026-06-26', '2026-09-14',
  '2026-10-02', '2026-10-20', '2026-11-10', '2026-11-24', '2026-12-25',
  // 2027 NSE Equity Holidays (major fixed & announced gazetted dates; overrideable via NSE_EXTRA_HOLIDAYS)
  '2027-01-26', '2027-03-06', '2027-03-22', '2027-03-26', '2027-04-14',
  '2027-04-15', '2027-04-19', '2027-05-01', '2027-08-15', '2027-10-02',
  '2027-10-10', '2027-10-29', '2027-11-14', '2027-12-25',
]);

export interface SpecialTradingSession {
  date: string;      // YYYY-MM-DD (IST)
  label: string;     // e.g. 'Muhurat Trading'
  openIst: string;   // HH:MM
  closeIst: string;  // HH:MM
}

const DEFAULT_SPECIAL_SESSIONS: Record<string, SpecialTradingSession> = {
  // Known NSE Muhurat special sessions (short evening windows)
  '2025-10-21': { date: '2025-10-21', label: 'Diwali Muhurat Trading', openIst: '13:45', closeIst: '14:45' },
  '2026-11-08': { date: '2026-11-08', label: 'Diwali Muhurat Trading', openIst: '18:00', closeIst: '19:00' },
};

const runtimeSpecialSessions = new Map<string, SpecialTradingSession>();

export function registerSpecialTradingSession(session: SpecialTradingSession): void {
  runtimeSpecialSessions.set(session.date, session);
}

export function clearRuntimeSpecialSessions(): void {
  runtimeSpecialSessions.clear();
}

export function getSpecialTradingSession(dateStr: string): SpecialTradingSession | null {
  const rt = runtimeSpecialSessions.get(dateStr);
  if (rt) return rt;
  if (DEFAULT_SPECIAL_SESSIONS[dateStr]) return DEFAULT_SPECIAL_SESSIONS[dateStr];
  const envRaw = process.env.NSE_SPECIAL_SESSIONS_JSON;
  if (envRaw) {
    try {
      const parsed = JSON.parse(envRaw) as SpecialTradingSession[];
      if (Array.isArray(parsed)) {
        const hit = parsed.find((s) => s?.date === dateStr && s.openIst && s.closeIst);
        if (hit) return hit;
      }
    } catch {
      // ignore malformed override
    }
  }
  return null;
}

export function isNseHoliday(dateStr: string): boolean {
  if (NSE_HOLIDAYS.has(dateStr)) return true;
  const extra = process.env.NSE_EXTRA_HOLIDAYS;
  if (extra) {
    const extraSet = extra.split(',').map((s) => s.trim());
    if (extraSet.includes(dateStr)) return true;
  }
  return false;
}

function buildCustomSession30mSlots(session: SpecialTradingSession): Nse30mSlot[] {
  const startMs = Date.parse(`${session.date}T${session.openIst}:00+05:30`);
  const endMs = Date.parse(`${session.date}T${session.closeIst}:00+05:30`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return [];
  }
  const slots: Nse30mSlot[] = [];
  let cursor = startMs;
  let slotIndex = 1;
  while (cursor < endMs) {
    const next = Math.min(cursor + 30 * 60_000, endMs);
    const durMin = Math.round((next - cursor) / 60_000);
    const fmt = (ms: number) =>
      new Intl.DateTimeFormat('en-GB', {
        timeZone: MARKET_CONFIG.timezone,
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(new Date(ms));
    const isPartial = durMin < 30;
    slots.push({
      slotIndex,
      sessionDate: session.date,
      startTimeIst: fmt(cursor),
      endTimeIst: fmt(next),
      candleStart: new Date(cursor).toISOString(),
      candleEnd: new Date(next).toISOString(),
      startMs: cursor,
      endMs: next,
      durationMinutes: isPartial ? 15 : 30,
      isSessionPartial: isPartial,
      isShortenedClosingCandle: isPartial,
    });
    cursor = next;
    slotIndex++;
  }
  return slots;
}

export function getSession30mSlotsForDate(
  dateStr: string,
  includeShortenedClosingCandle = MARKET_CONFIG.includeShortenedClosingCandle
): Nse30mSlot[] {
  const special = getSpecialTradingSession(dateStr);
  if (special) {
    const slots = buildCustomSession30mSlots(special);
    return includeShortenedClosingCandle ? slots : slots.filter((s) => !s.isShortenedClosingCandle);
  }
  if (!isNseTradingDay(dateStr)) return [];
  return getNse30mSlotsForDate(dateStr, includeShortenedClosingCandle);
}

export interface Nse2hBucket {
  bucketIndex: number;
  sessionDate: string;
  startTimeIst: string;
  endTimeIst: string;
  candleStart: string;
  candleEnd: string;
  startMs: number;
  endMs: number;
  durationMinutes: number;
  isSessionPartial: boolean;
}

/**
 * Canonical NSE 2H session buckets derived from the same NSE calendar (09:15-11:15, 11:15-13:15,
 * 13:15-15:15, and optional 15:15-15:30 partial close; or custom special session windows).
 */
export function getSession2hBucketsForDate(
  dateStr: string,
  includeShortenedClosingCandle = MARKET_CONFIG.includeShortenedClosingCandle
): Nse2hBucket[] {
  const slots30m = getSession30mSlotsForDate(dateStr, includeShortenedClosingCandle);
  if (slots30m.length === 0) return [];
  const buckets: Nse2hBucket[] = [];
  for (let i = 0; i < slots30m.length; i += 4) {
    const group = slots30m.slice(i, i + 4);
    const first = group[0];
    const last = group[group.length - 1];
    const durationMinutes = group.reduce((acc, s) => acc + s.durationMinutes, 0);
    buckets.push({
      bucketIndex: buckets.length,
      sessionDate: dateStr,
      startTimeIst: first.startTimeIst,
      endTimeIst: last.endTimeIst,
      candleStart: first.candleStart,
      candleEnd: last.candleEnd,
      startMs: first.startMs,
      endMs: last.endMs,
      durationMinutes,
      isSessionPartial: durationMinutes < 120,
    });
  }
  return buckets;
}

export function getIstNow(): { date: string; timeHHMM: string; dayOfWeek: number } {
  return getIstNowAt(new Date());
}

export function isNseTradingDay(dateStr: string): boolean {
  if (getSpecialTradingSession(dateStr)) return true;
  if (isNseHoliday(dateStr)) return false;
  const d = new Date(`${dateStr}T12:00:00+05:30`);
  const day = d.getUTCDay();
  const weekday = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
  }).format(d);
  return weekday !== 'Sat' && weekday !== 'Sun' && day >= 0;
}

export function addNseTradingDays(startDateStr: string, tradingDays: number): string {
  let cursor = new Date(`${startDateStr}T12:00:00+05:30`);
  let added = 0;
  const target = Math.max(0, Math.floor(tradingDays));
  while (added < target) {
    cursor = new Date(cursor.getTime() + 86400 * 1000);
    const candidate = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(cursor);
    if (isNseTradingDay(candidate)) {
      added++;
      if (added === target) return candidate;
    }
  }
  return startDateStr;
}

export const DAILY_SESSION_BOUNDARIES_IST = {
  marketCloseHHMM: 1530,
  providerFinalHHMM: 1545,
  eodExpectedHHMM: 1830,
} as const;

export function isDailyCandleFinalAt(sessionDate: string, now = new Date()): boolean {
  const ist = getIstNowAt(now);
  if (sessionDate < ist.date) return true;
  if (sessionDate > ist.date) return false;
  const hhmm = Number(ist.timeHHMM.replace(':', ''));
  return hhmm >= DAILY_SESSION_BOUNDARIES_IST.providerFinalHHMM;
}

export function isWeeklyBarFinalAt(weekMondayDate: string, now = new Date()): boolean {
  const mon = new Date(`${weekMondayDate}T12:00:00+05:30`);
  if (!Number.isFinite(mon.getTime())) return false;
  let lastTradingDay: string | null = null;
  for (let offset = 0; offset < 7; offset++) {
    const d = new Date(mon.getTime() + offset * 86400 * 1000);
    const iso = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);
    if (isNseTradingDay(iso)) {
      lastTradingDay = iso;
    }
  }
  if (!lastTradingDay) return false;
  return isDailyCandleFinalAt(lastTradingDay, now);
}

export function getLatestExpectedCompletedSession(now = new Date()): string {
  const ist = getIstNowAt(now);
  let cursor = new Date(`${ist.date}T12:00:00+05:30`);
  const hhmmNum = Number(ist.timeHHMM.replace(':', ''));
  if (!isNseTradingDay(ist.date) || hhmmNum < DAILY_SESSION_BOUNDARIES_IST.eodExpectedHHMM) {
    cursor = new Date(cursor.getTime() - 86400 * 1000);
  }
  for (let i = 0; i < 15; i++) {
    const candidate = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(cursor);
    if (isNseTradingDay(candidate)) return candidate;
    cursor = new Date(cursor.getTime() - 86400 * 1000);
  }
  return ist.date;
}

export function isNseMarketOpenNow(now = new Date()): boolean {
  const ist = getIstNowAt(now);
  const special = getSpecialTradingSession(ist.date);
  if (special) {
    const nowMs = now.getTime();
    const openMs = Date.parse(`${ist.date}T${special.openIst}:00+05:30`);
    const closeMs = Date.parse(`${ist.date}T${special.closeIst}:00+05:30`);
    return nowMs >= openMs && nowMs < closeMs;
  }
  if (!isNseTradingDay(ist.date)) return false;
  const hhmm = Number(ist.timeHHMM.replace(':', ''));
  return hhmm >= 915 && hhmm < 1530;
}

export function getMarketSessionStatus(now = new Date()): {
  status: 'OPEN' | 'CLOSED' | 'HOLIDAY' | 'WEEKEND' | 'SPECIAL_SESSION';
  sessionDate: string;
  istTime: string;
  label: string;
} {
  const ist = getIstNowAt(now);
  const special = getSpecialTradingSession(ist.date);
  if (special) {
    const open = isNseMarketOpenNow(now);
    return {
      status: open ? 'SPECIAL_SESSION' : 'CLOSED',
      sessionDate: ist.date,
      istTime: ist.timeHHMM,
      label: open
        ? `${special.label} (${special.openIst}-${special.closeIst} IST)`
        : `Special session closed (${special.label})`,
    };
  }
  if (ist.dayOfWeek === 0 || ist.dayOfWeek === 6) {
    return { status: 'WEEKEND', sessionDate: ist.date, istTime: ist.timeHHMM, label: 'NSE Weekend (Closed)' };
  }
  if (isNseHoliday(ist.date)) {
    return { status: 'HOLIDAY', sessionDate: ist.date, istTime: ist.timeHHMM, label: 'NSE Exchange Holiday' };
  }
  if (isNseMarketOpenNow(now)) {
    return { status: 'OPEN', sessionDate: ist.date, istTime: ist.timeHHMM, label: 'NSE Cash Session Open (09:15-15:30 IST)' };
  }
  return { status: 'CLOSED', sessionDate: ist.date, istTime: ist.timeHHMM, label: 'NSE After-Hours (Closed)' };
}

export function getIstNowAt(now = new Date()): { date: string; timeHHMM: string; dayOfWeek: number } {
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: MARKET_CONFIG.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const timeHHMM = new Intl.DateTimeFormat('en-GB', {
    timeZone: MARKET_CONFIG.timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(now);
  const weekday = new Intl.DateTimeFormat('en-US', {
    timeZone: MARKET_CONFIG.timezone,
    weekday: 'short',
  }).format(now);
  const dayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { date, timeHHMM, dayOfWeek: dayMap[weekday] ?? 1 };
}

/**
 * Returns the latest completed NSE 30M candle whose end boundary <= nowMs.
 * Respects NSE holidays, weekends, and special trading sessions. Never returns an unfinished candle.
 */
export function getLatestCompleted30mCandle(
  now = new Date(),
  includeShortenedClosingCandle = MARKET_CONFIG.includeShortenedClosingCandle
): Nse30mSlot {
  const nowMs = now.getTime();
  const ist = getIstNowAt(now);
  let cursor = new Date(`${ist.date}T12:00:00+05:30`);

  for (let dayOffset = 0; dayOffset < 20; dayOffset++) {
    const candidateDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: MARKET_CONFIG.timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(cursor);

    if (isNseTradingDay(candidateDate)) {
      const slots = getSession30mSlotsForDate(candidateDate, includeShortenedClosingCandle);
      for (let s = slots.length - 1; s >= 0; s--) {
        if (slots[s].endMs <= nowMs) {
          return slots[s];
        }
      }
    }
    cursor = new Date(cursor.getTime() - 86400 * 1000);
  }

  const fallbackSlots = getNse30mSlotsForDate(ist.date, includeShortenedClosingCandle);
  return fallbackSlots[fallbackSlots.length - 1];
}

/**
 * Computes the next scheduled NSE 30M sync timestamp (candle completion + publication delay).
 */
export function getNextScheduled30mSync(
  now = new Date(),
  delaySeconds = 120,
  includeShortenedClosingCandle = MARKET_CONFIG.includeShortenedClosingCandle
): { scheduledAt: string; targetCandleStart: string; targetCandleEnd: string; istLabel: string } {
  const nowMs = now.getTime();
  // Support legacy callers passing small minute counts (e.g. 2 or 3) vs seconds (>= 15)
  const effectiveDelayMs = delaySeconds > 0 && delaySeconds <= 10 ? delaySeconds * 60_000 : delaySeconds * 1000;
  const ist = getIstNowAt(now);
  let cursor = new Date(`${ist.date}T12:00:00+05:30`);

  for (let dayOffset = 0; dayOffset < 20; dayOffset++) {
    const candidateDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: MARKET_CONFIG.timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(cursor);

    if (isNseTradingDay(candidateDate)) {
      const slots = getSession30mSlotsForDate(candidateDate, includeShortenedClosingCandle);
      for (const slot of slots) {
        const triggerMs = slot.endMs + effectiveDelayMs;
        if (triggerMs > nowMs) {
          const d = new Date(triggerMs);
          const hhmm = new Intl.DateTimeFormat('en-GB', {
            timeZone: MARKET_CONFIG.timezone,
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          }).format(d);
          return {
            scheduledAt: d.toISOString(),
            targetCandleStart: slot.candleStart,
            targetCandleEnd: slot.candleEnd,
            istLabel: `${candidateDate} ${hhmm} IST`,
          };
        }
      }
    }
    cursor = new Date(cursor.getTime() + 86400 * 1000);
  }

  return {
    scheduledAt: new Date(nowMs + 1800_000).toISOString(),
    targetCandleStart: now.toISOString(),
    targetCandleEnd: now.toISOString(),
    istLabel: 'Next NSE trading session',
  };
}

/**
 * Returns the latest completed NSE 1H candle whose end boundary <= nowMs.
 * Retained for compatibility with historical 1H views.
 */
export function getLatestCompleted1hCandle(
  now = new Date(),
  includeShortenedClosingCandle = MARKET_CONFIG.includeShortenedClosingCandle
): Nse1hSlot {
  const nowMs = now.getTime();
  const ist = getIstNowAt(now);
  let cursor = new Date(`${ist.date}T12:00:00+05:30`);

  for (let dayOffset = 0; dayOffset < 20; dayOffset++) {
    const candidateDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: MARKET_CONFIG.timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(cursor);

    if (isNseTradingDay(candidateDate)) {
      const slots = getNse1hSlotsForDate(candidateDate, includeShortenedClosingCandle);
      for (let s = slots.length - 1; s >= 0; s--) {
        if (slots[s].endMs <= nowMs) {
          return slots[s];
        }
      }
    }
    cursor = new Date(cursor.getTime() - 86400 * 1000);
  }

  const fallbackSlots = getNse1hSlotsForDate(ist.date, includeShortenedClosingCandle);
  return fallbackSlots[fallbackSlots.length - 1];
}

/**
 * Computes the next scheduled NSE 1H sync timestamp (retained for compatibility).
 */
export function getNextScheduled1hSync(
  now = new Date(),
  delayMinutes = 5,
  includeShortenedClosingCandle = MARKET_CONFIG.includeShortenedClosingCandle
): { scheduledAt: string; targetCandleStart: string; targetCandleEnd: string; istLabel: string } {
  const nowMs = now.getTime();
  const ist = getIstNowAt(now);
  let cursor = new Date(`${ist.date}T12:00:00+05:30`);

  for (let dayOffset = 0; dayOffset < 20; dayOffset++) {
    const candidateDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: MARKET_CONFIG.timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(cursor);

    if (isNseTradingDay(candidateDate)) {
      const slots = getNse1hSlotsForDate(candidateDate, includeShortenedClosingCandle);
      for (const slot of slots) {
        const triggerMs = slot.endMs + delayMinutes * 60_000;
        if (triggerMs > nowMs) {
          const d = new Date(triggerMs);
          const hhmm = new Intl.DateTimeFormat('en-GB', {
            timeZone: MARKET_CONFIG.timezone,
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          }).format(d);
          return {
            scheduledAt: d.toISOString(),
            targetCandleStart: slot.candleStart,
            targetCandleEnd: slot.candleEnd,
            istLabel: `${candidateDate} ${hhmm} IST`,
          };
        }
      }
    }
    cursor = new Date(cursor.getTime() + 86400 * 1000);
  }

  return {
    scheduledAt: new Date(nowMs + 3600_000).toISOString(),
    targetCandleStart: now.toISOString(),
    targetCandleEnd: now.toISOString(),
    istLabel: 'Next NSE trading session',
  };
}
