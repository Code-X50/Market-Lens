import { inflateRawSync } from 'node:zlib';
import { MARKET_CONFIG } from '../config/market.ts';
import {
  aggregateSubHourlyToNse1h,
  matchNse1hSlotFromStartMs,
  parseIntradayTimestampToMs,
  type SubHourlyBarInput,
} from '../quant/session1h.ts';
import {
  aggregateSub30mToNse30m,
  matchNse30mSlotFromStartMs,
} from '../quant/session30m.ts';
import type { AdjustmentMode, BenchmarkCandle, CorporateAction, DailyCandle, MarketCandle } from '../types.ts';
import type { TradingViewReferenceRow } from '../validation/parityRunner.ts';

export function parseCsvRecords(csvText: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let curRow: string[] = [];
  let curField = '';
  let inQuotes = false;

  const clean = csvText.replace(/^\uFEFF/, '');
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"' && clean[i + 1] === '"') {
        curField += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        curField += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        curRow.push(curField.trim());
        curField = '';
      } else if (ch === '\r' && clean[i + 1] === '\n') {
        curRow.push(curField.trim());
        if (curRow.some((cell) => cell.length > 0)) rows.push(curRow);
        curRow = [];
        curField = '';
        i++;
      } else if (ch === '\n' || ch === '\r') {
        curRow.push(curField.trim());
        if (curRow.some((cell) => cell.length > 0)) rows.push(curRow);
        curRow = [];
        curField = '';
      } else {
        curField += ch;
      }
    }
  }
  if (curField.length > 0 || curRow.length > 0) {
    curRow.push(curField.trim());
    if (curRow.some((cell) => cell.length > 0)) rows.push(curRow);
  }

  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.trim());
  const out: Array<Record<string, string>> = [];
  for (let r = 1; r < rows.length; r++) {
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      obj[headers[c]] = rows[r][c] ?? '';
    }
    out.push(obj);
  }
  return out;
}

/**
 * Lightweight zero-dependency PKZIP reader (supports stored method 0 & deflate method 8)
 * for official NSE Bhavcopy `.zip` archives using built-in `node:zlib`.
 */
export function extractCsvFilesFromZipBuffer(zipBuf: Buffer): Array<{ filename: string; content: string }> {
  const results: Array<{ filename: string; content: string }> = [];
  // Find End of Central Directory (0x06054b50)
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65558); i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid ZIP archive: End of Central Directory signature not found.');
  }

  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  let ptr = cdOffset;

  for (let idx = 0; idx < totalEntries && ptr + 46 <= zipBuf.length; idx++) {
    if (zipBuf.readUInt32LE(ptr) !== 0x02014b50) break;
    const compressionMethod = zipBuf.readUInt16LE(ptr + 10);
    const compressedSize = zipBuf.readUInt32LE(ptr + 20);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(ptr + 42);
    const filename = zipBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    if (filename.endsWith('/')) continue;
    if (localHeaderOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = Math.min(zipBuf.length, dataStart + compressedSize);
    const compressedSlice = zipBuf.subarray(dataStart, dataEnd);

    let fileBuf: Buffer;
    if (compressionMethod === 0) {
      fileBuf = compressedSlice;
    } else if (compressionMethod === 8) {
      fileBuf = inflateRawSync(compressedSlice);
    } else {
      continue;
    }

    if (filename.toLowerCase().endsWith('.csv') || results.length === 0) {
      results.push({ filename, content: fileBuf.toString('utf8') });
    }
  }

  return results;
}

const MONTHS: Record<string, string> = {
  JAN: '01',
  FEB: '02',
  MAR: '03',
  APR: '04',
  MAY: '05',
  JUN: '06',
  JUL: '07',
  AUG: '08',
  SEP: '09',
  OCT: '10',
  NOV: '11',
  DEC: '12',
};

export function normalizeSessionDate(raw: string): string | null {
  const s = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  // DD-MMM-YYYY (classic NSE Bhavcopy: 15-DEC-2026)
  const m1 = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
  if (m1) {
    const mon = MONTHS[m1[2].toUpperCase()];
    if (mon) return `${m1[3]}-${mon}-${m1[1].padStart(2, '0')}`;
  }
  // DD/MM/YYYY or DD-MM-YYYY
  const m2 = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (m2) {
    return `${m2[3]}-${m2[2].padStart(2, '0')}-${m2[1].padStart(2, '0')}`;
  }
  return null;
}

function pick(rec: Record<string, string>, keys: string[]): string | undefined {
  const entries = Object.entries(rec);
  for (const k of keys) {
    if (rec[k] !== undefined && rec[k] !== '') return rec[k];
    const found = entries.find(([ek]) => ek.toLowerCase() === k.toLowerCase());
    if (found && found[1] !== '') return found[1];
  }
  return undefined;
}

/**
 * Parse 30M OHLCV CSV into completed NSE 30M MarketCandles (strictly validated against 09:15 IST 30m slots).
 */
export function parse30mOhlcvCsv(
  csvText: string,
  options: {
    defaultSymbol?: string;
    exchange?: 'NSE' | 'BSE';
    adjustmentMode?: AdjustmentMode;
    includeShortenedClosingCandle?: boolean;
  }
): {
  candles: MarketCandle[];
  instruments: Array<{ symbol: string; companyName: string; isin: string | null; series: string }>;
  rejectedCount: number;
} {
  const records = parseCsvRecords(csvText);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const exchange = options.exchange ?? 'NSE';
  const adjustmentMode = options.adjustmentMode ?? 'TRADINGVIEW_ADJUSTED';
  const includeShort = options.includeShortenedClosingCandle ?? MARKET_CONFIG.includeShortenedClosingCandle;

  const dedup = new Map<string, MarketCandle>();
  const instMap = new Map<string, { symbol: string; companyName: string; isin: string | null; series: string }>();
  let rejectedCount = 0;

  for (const rec of records) {
    const sym = (
      pick(rec, ['symbol', 'SYMBOL', 'TckrSymb', 'Symbol', 'ticker']) ??
      options.defaultSymbol ??
      ''
    )
      .trim()
      .toUpperCase();
    if (!sym) {
      rejectedCount++;
      continue;
    }

    const rawTs = pick(rec, ['candleStart', 'candle_start', 'timestamp', 'datetime', 'time', 'Date', 'date']);
    const rawTime = pick(rec, ['time_ist', 'hour']);
    const combinedTs = rawTs && rawTime && /^\d{4}-\d{2}-\d{2}$/.test(rawTs.trim()) ? `${rawTs.trim()} ${rawTime.trim()}` : rawTs;
    const startMs = combinedTs ? parseIntradayTimestampToMs(combinedTs) : null;
    if (startMs === null) {
      rejectedCount++;
      continue;
    }

    const slot = matchNse30mSlotFromStartMs(startMs, includeShort);
    if (!slot || slot.endMs > nowMs) {
      rejectedCount++;
      continue;
    }

    const open = Number(pick(rec, ['open', 'OPEN', 'OpnPric', 'Open']));
    const high = Number(pick(rec, ['high', 'HIGH', 'HghPric', 'High']));
    const low = Number(pick(rec, ['low', 'LOW', 'LwPric', 'Low']));
    const close = Number(pick(rec, ['close', 'CLOSE', 'ClsPric', 'Close']));
    const volume = Number(pick(rec, ['volume', 'VOLUME', 'TtlTradgVol', 'Volume']) ?? '0');

    if (
      !Number.isFinite(open) ||
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(close) ||
      open <= 0 ||
      high <= 0 ||
      low <= 0 ||
      close <= 0
    ) {
      rejectedCount++;
      continue;
    }

    const instrumentId = `${exchange}:${sym}`;
    dedup.set(`${instrumentId}:${slot.candleStart}`, {
      instrumentId,
      symbol: sym,
      exchange,
      timeframe: '30m',
      candleStart: slot.candleStart,
      candleEnd: slot.candleEnd,
      durationMinutes: slot.durationMinutes,
      sessionDate: slot.sessionDate,
      open,
      high,
      low,
      close,
      volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
      source: 'CSV_30M_IMPORT',
      sourceInterval: '30m',
      isSessionPartial: slot.isSessionPartial,
      dataQuality: 'VALID_SINGLE_SOURCE',
      adjustmentMode,
      isFinal: true,
      fetchedAt: nowIso,
    });

    if (!instMap.has(sym)) {
      instMap.set(sym, {
        symbol: sym,
        companyName: pick(rec, ['companyName', 'FinInstrmNm', 'name']) ?? sym,
        isin: pick(rec, ['isin', 'ISIN']) ?? null,
        series: (pick(rec, ['series', 'SctySrs']) ?? 'EQ').toUpperCase(),
      });
    }
  }

  return {
    candles: Array.from(dedup.values()).sort((a, b) => a.candleStart.localeCompare(b.candleStart)),
    instruments: Array.from(instMap.values()),
    rejectedCount,
  };
}

/**
 * Parse sub-30m (1m / 5m / 15m) CSV bars and aggregate strictly into completed NSE 09:15-aligned 30M candles.
 */
export function parseSub30mCsvTo30m(
  csvText: string,
  options: {
    intervalMinutes: 1 | 5 | 15;
    defaultSymbol?: string;
    exchange?: 'NSE' | 'BSE';
    adjustmentMode?: AdjustmentMode;
    includeShortenedClosingCandle?: boolean;
  }
): {
  candles: MarketCandle[];
  instruments: Array<{ symbol: string; companyName: string; isin: string | null; series: string }>;
  rejectedOutsideSession: number;
  rejectedIncomplete: number;
} {
  const records = parseCsvRecords(csvText);
  const exchange = options.exchange ?? 'NSE';
  const adjustmentMode = options.adjustmentMode ?? 'TRADINGVIEW_ADJUSTED';
  const grouped = new Map<string, SubHourlyBarInput[]>();
  const instMap = new Map<string, { symbol: string; companyName: string; isin: string | null; series: string }>();

  for (const rec of records) {
    const sym = (
      pick(rec, ['symbol', 'SYMBOL', 'TckrSymb', 'Symbol', 'ticker']) ??
      options.defaultSymbol ??
      ''
    )
      .trim()
      .toUpperCase();
    if (!sym) continue;

    const rawTs = pick(rec, ['timestamp', 'datetime', 'time', 'candleStart', 'Date', 'date']);
    const startMs = rawTs ? parseIntradayTimestampToMs(rawTs) : null;
    if (startMs === null) continue;

    const open = Number(pick(rec, ['open', 'OPEN', 'Open']));
    const high = Number(pick(rec, ['high', 'HIGH', 'High']));
    const low = Number(pick(rec, ['low', 'LOW', 'Low']));
    const close = Number(pick(rec, ['close', 'CLOSE', 'Close']));
    const volume = Number(pick(rec, ['volume', 'VOLUME', 'Volume']) ?? '0');

    if (
      !Number.isFinite(open) ||
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(close) ||
      open <= 0 ||
      high <= 0 ||
      low <= 0 ||
      close <= 0
    ) {
      continue;
    }

    const list = grouped.get(sym) ?? [];
    list.push({
      symbol: sym,
      exchange,
      timestampMs: startMs,
      open,
      high,
      low,
      close,
      volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
      source: `CSV_${options.intervalMinutes}M_ROLLUP_30M`,
      adjustmentMode,
    });
    grouped.set(sym, list);

    if (!instMap.has(sym)) {
      instMap.set(sym, { symbol: sym, companyName: sym, isin: null, series: 'EQ' });
    }
  }

  const allCandles: MarketCandle[] = [];
  let rejectedOutsideSession = 0;
  let rejectedIncomplete = 0;

  for (const bars of grouped.values()) {
    const agg = aggregateSub30mToNse30m(bars, options.intervalMinutes, {
      includeShortenedClosingCandle:
        options.includeShortenedClosingCandle ?? MARKET_CONFIG.includeShortenedClosingCandle,
    });
    allCandles.push(...agg.candles);
    rejectedOutsideSession += agg.rejectedOutOfSessionBars;
    rejectedIncomplete += agg.rejectedPartialSlots;
  }

  return {
    candles: allCandles.sort((a, b) => a.candleStart.localeCompare(b.candleStart)),
    instruments: Array.from(instMap.values()),
    rejectedOutsideSession,
    rejectedIncomplete,
  };
}

/**
 * Parse Benchmark 30M CSV into completed NSE 30M BenchmarkCandles.
 */
export function parseBenchmark30mCsv(
  csvText: string,
  benchmarkSymbol = 'NIFTY50',
  includeShortenedClosingCandle = MARKET_CONFIG.includeShortenedClosingCandle
): BenchmarkCandle[] {
  const records = parseCsvRecords(csvText);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const dedup = new Map<string, BenchmarkCandle>();

  for (const rec of records) {
    const rawTs = pick(rec, ['candleStart', 'candle_start', 'timestamp', 'datetime', 'time', 'Date', 'date']);
    const startMs = rawTs ? parseIntradayTimestampToMs(rawTs) : null;
    if (startMs === null) continue;
    const slot = matchNse30mSlotFromStartMs(startMs, includeShortenedClosingCandle);
    if (!slot || slot.endMs > nowMs) continue;

    const close = Number(pick(rec, ['close', 'CLOSE', 'ClsPric', 'Close', 'Index Value']));
    if (!Number.isFinite(close) || close <= 0) continue;
    const open = Number(pick(rec, ['open', 'OPEN', 'Open']) ?? close);
    const high = Number(pick(rec, ['high', 'HIGH', 'High']) ?? close);
    const low = Number(pick(rec, ['low', 'LOW', 'Low']) ?? close);
    const volume = Number(pick(rec, ['volume', 'VOLUME', 'Volume']) ?? '0');

    dedup.set(slot.candleStart, {
      symbol: benchmarkSymbol,
      exchange: 'NSE',
      timeframe: '30m',
      candleStart: slot.candleStart,
      candleEnd: slot.candleEnd,
      durationMinutes: slot.durationMinutes,
      sessionDate: slot.sessionDate,
      open: Number.isFinite(open) && open > 0 ? open : close,
      high: Number.isFinite(high) && high > 0 ? high : close,
      low: Number.isFinite(low) && low > 0 ? low : close,
      close,
      volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
      source: 'CSV_30M_IMPORT',
      sourceInterval: '30m',
      isSessionPartial: slot.isSessionPartial,
      isFinal: true,
      fetchedAt: nowIso,
    });
  }

  return Array.from(dedup.values()).sort((a, b) => (a.candleStart ?? '').localeCompare(b.candleStart ?? ''));
}

/**
 * Parse 1H OHLCV CSV into completed NSE 1H MarketCandles (strictly validated against 09:15 IST slots).
 */
export function parseHourlyOhlcvCsv(
  csvText: string,
  options: {
    defaultSymbol?: string;
    exchange?: 'NSE' | 'BSE';
    adjustmentMode?: AdjustmentMode;
    includeShortenedClosingCandle?: boolean;
  }
): {
  candles: MarketCandle[];
  instruments: Array<{ symbol: string; companyName: string; isin: string | null; series: string }>;
  rejectedCount: number;
} {
  const records = parseCsvRecords(csvText);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const exchange = options.exchange ?? 'NSE';
  const adjustmentMode = options.adjustmentMode ?? 'TRADINGVIEW_ADJUSTED';
  const includeShort = options.includeShortenedClosingCandle ?? MARKET_CONFIG.includeShortenedClosingCandle;

  const dedup = new Map<string, MarketCandle>();
  const instMap = new Map<string, { symbol: string; companyName: string; isin: string | null; series: string }>();
  let rejectedCount = 0;

  for (const rec of records) {
    const sym = (
      pick(rec, ['symbol', 'SYMBOL', 'TckrSymb', 'Symbol', 'ticker']) ??
      options.defaultSymbol ??
      ''
    )
      .trim()
      .toUpperCase();
    if (!sym) {
      rejectedCount++;
      continue;
    }

    const rawTs = pick(rec, ['candleStart', 'candle_start', 'timestamp', 'datetime', 'time', 'Date', 'date']);
    const rawTime = pick(rec, ['time_ist', 'hour']);
    const combinedTs = rawTs && rawTime && /^\d{4}-\d{2}-\d{2}$/.test(rawTs.trim()) ? `${rawTs.trim()} ${rawTime.trim()}` : rawTs;
    const startMs = combinedTs ? parseIntradayTimestampToMs(combinedTs) : null;
    if (startMs === null) {
      rejectedCount++;
      continue;
    }

    const slot = matchNse1hSlotFromStartMs(startMs, includeShort);
    if (!slot || slot.endMs > nowMs) {
      rejectedCount++;
      continue;
    }

    const open = Number(pick(rec, ['open', 'OPEN', 'OpnPric', 'Open']));
    const high = Number(pick(rec, ['high', 'HIGH', 'HghPric', 'High']));
    const low = Number(pick(rec, ['low', 'LOW', 'LwPric', 'Low']));
    const close = Number(pick(rec, ['close', 'CLOSE', 'ClsPric', 'Close']));
    const volume = Number(pick(rec, ['volume', 'VOLUME', 'TtlTradgVol', 'Volume']) ?? '0');

    if (
      !Number.isFinite(open) ||
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(close) ||
      open <= 0 ||
      high <= 0 ||
      low <= 0 ||
      close <= 0
    ) {
      rejectedCount++;
      continue;
    }

    const instrumentId = `${exchange}:${sym}`;
    dedup.set(`${instrumentId}:${slot.candleStart}`, {
      instrumentId,
      symbol: sym,
      exchange,
      timeframe: '1h',
      candleStart: slot.candleStart,
      candleEnd: slot.candleEnd,
      durationMinutes: slot.durationMinutes,
      sessionDate: slot.sessionDate,
      open,
      high,
      low,
      close,
      volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
      source: 'CSV_1H_IMPORT',
      adjustmentMode,
      isFinal: true,
      fetchedAt: nowIso,
    });

    if (!instMap.has(sym)) {
      instMap.set(sym, {
        symbol: sym,
        companyName: pick(rec, ['companyName', 'FinInstrmNm', 'name']) ?? sym,
        isin: pick(rec, ['isin', 'ISIN']) ?? null,
        series: (pick(rec, ['series', 'SctySrs']) ?? 'EQ').toUpperCase(),
      });
    }
  }

  return {
    candles: Array.from(dedup.values()).sort((a, b) => a.candleStart.localeCompare(b.candleStart)),
    instruments: Array.from(instMap.values()),
    rejectedCount,
  };
}

/**
 * Parse sub-hourly (1m / 5m / 15m) CSV bars and aggregate strictly into completed NSE 09:15-aligned 1H candles.
 */
export function parseSubHourlyCsvTo1h(
  csvText: string,
  options: {
    intervalMinutes: 1 | 5 | 15;
    defaultSymbol?: string;
    exchange?: 'NSE' | 'BSE';
    adjustmentMode?: AdjustmentMode;
    includeShortenedClosingCandle?: boolean;
  }
): {
  candles: MarketCandle[];
  instruments: Array<{ symbol: string; companyName: string; isin: string | null; series: string }>;
  rejectedOutsideSession: number;
  rejectedIncomplete: number;
} {
  const records = parseCsvRecords(csvText);
  const exchange = options.exchange ?? 'NSE';
  const adjustmentMode = options.adjustmentMode ?? 'TRADINGVIEW_ADJUSTED';
  const grouped = new Map<string, SubHourlyBarInput[]>();
  const instMap = new Map<string, { symbol: string; companyName: string; isin: string | null; series: string }>();

  for (const rec of records) {
    const sym = (
      pick(rec, ['symbol', 'SYMBOL', 'TckrSymb', 'Symbol', 'ticker']) ??
      options.defaultSymbol ??
      ''
    )
      .trim()
      .toUpperCase();
    if (!sym) continue;

    const rawTs = pick(rec, ['timestamp', 'datetime', 'time', 'candleStart', 'Date', 'date']);
    const startMs = rawTs ? parseIntradayTimestampToMs(rawTs) : null;
    if (startMs === null) continue;

    const open = Number(pick(rec, ['open', 'OPEN', 'Open']));
    const high = Number(pick(rec, ['high', 'HIGH', 'High']));
    const low = Number(pick(rec, ['low', 'LOW', 'Low']));
    const close = Number(pick(rec, ['close', 'CLOSE', 'Close']));
    const volume = Number(pick(rec, ['volume', 'VOLUME', 'Volume']) ?? '0');

    if (
      !Number.isFinite(open) ||
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(close) ||
      open <= 0 ||
      high <= 0 ||
      low <= 0 ||
      close <= 0
    ) {
      continue;
    }

    const list = grouped.get(sym) ?? [];
    list.push({
      symbol: sym,
      exchange,
      timestampMs: startMs,
      open,
      high,
      low,
      close,
      volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
      source: `CSV_${options.intervalMinutes}M_ROLLUP`,
      adjustmentMode,
    });
    grouped.set(sym, list);

    if (!instMap.has(sym)) {
      instMap.set(sym, { symbol: sym, companyName: sym, isin: null, series: 'EQ' });
    }
  }

  const allCandles: MarketCandle[] = [];
  let rejectedOutsideSession = 0;
  let rejectedIncomplete = 0;

  for (const bars of grouped.values()) {
    const agg = aggregateSubHourlyToNse1h(bars, options.intervalMinutes, {
      includeShortenedClosingCandle:
        options.includeShortenedClosingCandle ?? MARKET_CONFIG.includeShortenedClosingCandle,
    });
    allCandles.push(...agg.candles);
    rejectedOutsideSession += agg.rejectedOutOfSessionBars;
    rejectedIncomplete += agg.rejectedPartialSlots;
  }

  return {
    candles: allCandles.sort((a, b) => a.candleStart.localeCompare(b.candleStart)),
    instruments: Array.from(instMap.values()),
    rejectedOutsideSession,
    rejectedIncomplete,
  };
}

/**
 * Parse Benchmark 1H CSV into completed NSE 1H BenchmarkCandles.
 */
export function parseBenchmark1hCsv(
  csvText: string,
  benchmarkSymbol = 'NIFTY50',
  includeShortenedClosingCandle = MARKET_CONFIG.includeShortenedClosingCandle
): BenchmarkCandle[] {
  const records = parseCsvRecords(csvText);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const dedup = new Map<string, BenchmarkCandle>();

  for (const rec of records) {
    const rawTs = pick(rec, ['candleStart', 'candle_start', 'timestamp', 'datetime', 'time', 'Date', 'date']);
    const startMs = rawTs ? parseIntradayTimestampToMs(rawTs) : null;
    if (startMs === null) continue;
    const slot = matchNse1hSlotFromStartMs(startMs, includeShortenedClosingCandle);
    if (!slot || slot.endMs > nowMs) continue;

    const close = Number(pick(rec, ['close', 'CLOSE', 'ClsPric', 'Close', 'Index Value']));
    if (!Number.isFinite(close) || close <= 0) continue;
    const open = Number(pick(rec, ['open', 'OPEN', 'Open']) ?? close);
    const high = Number(pick(rec, ['high', 'HIGH', 'High']) ?? close);
    const low = Number(pick(rec, ['low', 'LOW', 'Low']) ?? close);
    const volume = Number(pick(rec, ['volume', 'VOLUME', 'Volume']) ?? '0');

    dedup.set(slot.candleStart, {
      symbol: benchmarkSymbol,
      exchange: 'NSE',
      timeframe: '1h',
      candleStart: slot.candleStart,
      candleEnd: slot.candleEnd,
      durationMinutes: slot.durationMinutes,
      sessionDate: slot.sessionDate,
      open: Number.isFinite(open) && open > 0 ? open : close,
      high: Number.isFinite(high) && high > 0 ? high : close,
      low: Number.isFinite(low) && low > 0 ? low : close,
      close,
      volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
      source: 'CSV_1H_IMPORT',
      isFinal: true,
      fetchedAt: nowIso,
    });
  }

  return Array.from(dedup.values()).sort((a, b) => (a.candleStart ?? '').localeCompare(b.candleStart ?? ''));
}

export function parseBhavcopyOrOhlcvCsv(
  csvText: string,
  options: {
    defaultSymbol?: string;
    exchange?: 'NSE' | 'BSE';
    adjustmentMode?: AdjustmentMode;
  }
): {
  candles: DailyCandle[];
  instruments: Array<{ symbol: string; companyName: string; isin: string | null; series: string }>;
} {
  const records = parseCsvRecords(csvText);
  const now = new Date().toISOString();
  const exchange = options.exchange ?? 'NSE';
  const adjustmentMode = options.adjustmentMode ?? 'RAW';

  const candles: DailyCandle[] = [];
  const instMap = new Map<
    string,
    { symbol: string; companyName: string; isin: string | null; series: string }
  >();

  for (const rec of records) {
    const sym = (
      pick(rec, ['TckrSymb', 'SYMBOL', 'symbol', 'Symbol']) ??
      options.defaultSymbol ??
      ''
    ).toUpperCase();
    if (!sym) continue;

    const rawDate = pick(rec, ['TradDt', 'TIMESTAMP', 'date', 'Date', 'sessionDate', 'time']);
    const sessionDate = rawDate ? normalizeSessionDate(rawDate) : null;
    if (!sessionDate) continue;

    const open = Number(pick(rec, ['OpnPric', 'OPEN', 'open', 'Open']));
    const high = Number(pick(rec, ['HghPric', 'HIGH', 'high', 'High']));
    const low = Number(pick(rec, ['LwPric', 'LOW', 'low', 'Low']));
    const close = Number(pick(rec, ['ClsPric', 'CLOSE', 'close', 'Close']));
    const volume = Number(
      pick(rec, ['TtlTradgVol', 'TOTTRDQTY', 'VOLUME', 'volume', 'Volume']) ?? '0'
    );
    const series = (pick(rec, ['SctySrs', 'SERIES', 'series']) ?? 'EQ').toUpperCase();
    const isin = pick(rec, ['ISIN', 'isin']) ?? null;
    const companyName = pick(rec, ['FinInstrmNm', 'COMPANY', 'companyName', 'name']) ?? sym;

    if (
      !Number.isFinite(open) ||
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(close) ||
      open <= 0 ||
      high <= 0 ||
      low <= 0 ||
      close <= 0
    ) {
      continue;
    }

    candles.push({
      instrumentId: `${exchange}:${sym}`,
      symbol: sym,
      exchange,
      timeframe: '1d',
      sessionDate,
      open,
      high,
      low,
      close,
      volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
      source: 'CSV_IMPORT',
      adjustmentMode,
      isFinal: true,
      fetchedAt: now,
    });

    if (!instMap.has(sym)) {
      instMap.set(sym, { symbol: sym, companyName, isin, series });
    }
  }

  return { candles, instruments: Array.from(instMap.values()) };
}

export function parseBenchmarkCsv(
  csvText: string,
  benchmarkSymbol = 'NIFTY50'
): BenchmarkCandle[] {
  const records = parseCsvRecords(csvText);
  const now = new Date().toISOString();
  const out: BenchmarkCandle[] = [];

  for (const rec of records) {
    const rawDate = pick(rec, ['Date', 'date', 'TradDt', 'TIMESTAMP', 'time']);
    const sessionDate = rawDate ? normalizeSessionDate(rawDate) : null;
    if (!sessionDate) continue;

    const close = Number(pick(rec, ['Close', 'close', 'CLOSE', 'ClsPric', 'Index Value']));
    if (!Number.isFinite(close) || close <= 0) continue;
    const open = Number(pick(rec, ['Open', 'open', 'OPEN']) ?? close);
    const high = Number(pick(rec, ['High', 'high', 'HIGH']) ?? close);
    const low = Number(pick(rec, ['Low', 'low', 'LOW']) ?? close);
    const volume = Number(pick(rec, ['Volume', 'volume', 'Shares Traded']) ?? '0');

    out.push({
      symbol: benchmarkSymbol,
      exchange: 'NSE',
      timeframe: '1d',
      sessionDate,
      open: Number.isFinite(open) && open > 0 ? open : close,
      high: Number.isFinite(high) && high > 0 ? high : close,
      low: Number.isFinite(low) && low > 0 ? low : close,
      close,
      volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
      source: 'CSV_IMPORT',
      isFinal: true,
      fetchedAt: now,
    });
  }
  return out.sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));
}

export function parseCorporateActionsCsv(csvText: string): CorporateAction[] {
  const records = parseCsvRecords(csvText);
  const out: CorporateAction[] = [];
  for (const rec of records) {
    const symbol = (pick(rec, ['symbol', 'SYMBOL', 'Symbol']) ?? '').toUpperCase();
    const rawDate = pick(rec, ['exDate', 'ex_date', 'EX_DATE', 'date']);
    const exDate = rawDate ? normalizeSessionDate(rawDate) : null;
    if (!symbol || !exDate) continue;
    out.push({
      symbol,
      exchange: (pick(rec, ['exchange', 'EXCHANGE']) ?? 'NSE').toUpperCase(),
      isin: pick(rec, ['isin', 'ISIN']) ?? null,
      exDate,
      actionType: (pick(rec, ['actionType', 'type', 'TYPE']) ?? 'other').toLowerCase(),
      ratioNumerator: Number(pick(rec, ['ratioNumerator', 'ratio_to'])) || null,
      ratioDenominator: Number(pick(rec, ['ratioDenominator', 'ratio_from'])) || null,
      cashAmount: Number(pick(rec, ['cashAmount', 'cash_amount'])) || null,
      rawSubject: pick(rec, ['rawSubject', 'subject', 'PURPOSE']) ?? null,
      source: 'CSV_IMPORT',
    });
  }
  return out;
}

export function parseTradingViewParityCsv(csvText: string): TradingViewReferenceRow[] {
  const records = parseCsvRecords(csvText);
  const out: TradingViewReferenceRow[] = [];

  const numOpt = (v: string | undefined): number | undefined => {
    if (v === undefined || v === '' || v.toLowerCase() === 'na' || v.toLowerCase() === 'nan') {
      return undefined;
    }
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };

  for (const rec of records) {
    const rawDate = pick(rec, ['time', 'timestamp', 'datetime', 'date', 'Date', 'sessionDate']);
    const date = rawDate ? normalizeSessionDate(rawDate) : null;
    if (!date) continue;

    // Preserve intraday ISO timestamp if present (e.g. TradingView 1H chart export)
    let candleStart: string | undefined;
    if (rawDate && /[:T]|\d{10}/.test(rawDate)) {
      const ms = parseIntradayTimestampToMs(rawDate);
      if (ms !== null) candleStart = new Date(ms).toISOString();
    }

    const open = Number(pick(rec, ['open', 'Open']));
    const high = Number(pick(rec, ['high', 'High']));
    const low = Number(pick(rec, ['low', 'Low']));
    const close = Number(pick(rec, ['close', 'Close']));
    const volume = Number(pick(rec, ['volume', 'Volume']) ?? '0');

    if (!Number.isFinite(open) || !Number.isFinite(high) || !Number.isFinite(low) || !Number.isFinite(close)) {
      continue;
    }

    const vcpBoRaw = pick(rec, ['tvVcpBreakout', 'vcp_breakout']);

    out.push({
      date,
      candleStart,
      open,
      high,
      low,
      close,
      volume: Number.isFinite(volume) ? volume : 0,
      benchmarkClose: numOpt(pick(rec, ['benchmarkClose', 'benchmark_close', 'nifty_close'])),
      tvEma10: numOpt(pick(rec, ['tvEma10', 'ema10', 'EMA 10'])),
      tvEma21: numOpt(pick(rec, ['tvEma21', 'ema21', 'EMA 21'])),
      tvSma50: numOpt(pick(rec, ['tvSma50', 'sma50', 'SMA 50'])),
      tvSma200: numOpt(pick(rec, ['tvSma200', 'sma200', 'SMA 200'])),
      tvRsi: numOpt(pick(rec, ['tvRsi', 'rsi', 'RSI'])),
      tvAtr: numOpt(pick(rec, ['tvAtr', 'atr', 'ATR'])),
      tvSupertrend: numOpt(pick(rec, ['tvSupertrend', 'supertrend', 'SuperTrend'])),
      tvMansfieldRsm: numOpt(pick(rec, ['tvMansfieldRsm', 'rsm', 'Mansfield RSM'])),
      tvSqueezeMom: numOpt(pick(rec, ['tvSqueezeMom', 'squeeze_mom', 'SQZMOM'])),
      tvSqueezeState: pick(rec, ['tvSqueezeState', 'squeeze_state']),
      tvChandelierLong: numOpt(pick(rec, ['tvChandelierLong', 'ce_long', 'Long Stop'])),
      tvChandelierShort: numOpt(pick(rec, ['tvChandelierShort', 'ce_short', 'Short Stop'])),
      tvChandelierDir: numOpt(pick(rec, ['tvChandelierDir', 'ce_dir'])),
      tvVcpCountdown: numOpt(pick(rec, ['tvVcpCountdown', 'vcp_countdown'])),
      tvVcpPivot: numOpt(pick(rec, ['tvVcpPivot', 'vcp_pivot'])),
      tvVcpBreakout:
        vcpBoRaw !== undefined ? vcpBoRaw === 'true' || vcpBoRaw === '1' : undefined,
      tvDailySwingEvent: pick(rec, ['tvDailySwingEvent', 'daily_swing_event']),
    });
  }
  return out.sort((a, b) => (a.candleStart ?? a.date).localeCompare(b.candleStart ?? b.date));
}
