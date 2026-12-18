import { asyncBufferFromUrl, parquetMetadataAsync, parquetReadObjects } from 'hyparquet';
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
import type { AdjustmentMode, BenchmarkCandle, DailyCandle, MarketCandle } from '../types.ts';
import { normalizeSessionDate } from './csvImport.ts';

function bufferToAsyncBuffer(buf: Buffer): {
  byteLength: number;
  slice: (start: number, end?: number) => ArrayBuffer;
} {
  return {
    byteLength: buf.byteLength,
    slice: (start: number, end?: number) => {
      const sliceEnd = end ?? buf.byteLength;
      return buf.buffer.slice(buf.byteOffset + start, buf.byteOffset + sliceEnd) as ArrayBuffer;
    },
  };
}

function getField(row: Record<string, unknown>, candidates: string[]): unknown {
  for (const key of candidates) {
    if (row[key] !== undefined && row[key] !== null) return row[key];
  }
  const entries = Object.entries(row);
  for (const key of candidates) {
    const lower = key.toLowerCase();
    const hit = entries.find(([k]) => k.toLowerCase() === lower);
    if (hit && hit[1] !== undefined && hit[1] !== null) return hit[1];
  }
  return undefined;
}

/**
 * Parse an uploaded 30M Parquet file into strictly validated completed NSE 30M MarketCandles.
 */
export async function parse30mParquetBuffer(
  parquetBuf: Buffer,
  options: {
    defaultSymbol?: string;
    exchange?: 'NSE' | 'BSE';
    adjustmentMode?: AdjustmentMode;
    includeShortenedClosingCandle?: boolean;
  }
): Promise<{ candles: MarketCandle[]; rejectedCount: number }> {
  const file = bufferToAsyncBuffer(parquetBuf);
  const rows = await parquetReadObjects({ file });
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const exchange = options.exchange ?? 'NSE';
  const adjustmentMode = options.adjustmentMode ?? 'TRADINGVIEW_ADJUSTED';
  const includeShort = options.includeShortenedClosingCandle ?? MARKET_CONFIG.includeShortenedClosingCandle;

  const dedup = new Map<string, MarketCandle>();
  let rejectedCount = 0;

  for (const row of rows as Array<Record<string, unknown>>) {
    const symRaw = getField(row, ['symbol', 'SYMBOL', 'TckrSymb', 'ticker']) ?? options.defaultSymbol;
    const sym = typeof symRaw === 'string' ? symRaw.trim().toUpperCase() : '';
    if (!sym) {
      rejectedCount++;
      continue;
    }

    const rawTs = getField(row, ['candle_start', 'candleStart', 'timestamp', 'datetime', 'time', 'date']);
    const startMs = parseIntradayTimestampToMs(rawTs);
    if (startMs === null) {
      rejectedCount++;
      continue;
    }

    const slot = matchNse30mSlotFromStartMs(startMs, includeShort);
    if (!slot || slot.endMs > nowMs) {
      rejectedCount++;
      continue;
    }

    const open = Number(getField(row, ['open', 'OPEN', 'OpnPric']));
    const high = Number(getField(row, ['high', 'HIGH', 'HghPric']));
    const low = Number(getField(row, ['low', 'LOW', 'LwPric']));
    const close = Number(getField(row, ['close', 'CLOSE', 'ClsPric', 'adj_close']));
    const volume = Number(getField(row, ['volume', 'VOLUME', 'TtlTradgVol']) ?? 0);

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
      source: 'PARQUET_30M_IMPORT',
      sourceInterval: '30m',
      isSessionPartial: slot.isSessionPartial,
      dataQuality: 'VALID_SINGLE_SOURCE',
      adjustmentMode,
      isFinal: true,
      fetchedAt: nowIso,
    });
  }

  return {
    candles: Array.from(dedup.values()).sort((a, b) => a.candleStart.localeCompare(b.candleStart)),
    rejectedCount,
  };
}

/**
 * Parse an uploaded 1H Parquet file into strictly validated completed NSE 1H MarketCandles.
 */
export async function parseHourlyParquetBuffer(
  parquetBuf: Buffer,
  options: {
    defaultSymbol?: string;
    exchange?: 'NSE' | 'BSE';
    adjustmentMode?: AdjustmentMode;
    includeShortenedClosingCandle?: boolean;
  }
): Promise<{ candles: MarketCandle[]; rejectedCount: number }> {
  const file = bufferToAsyncBuffer(parquetBuf);
  const rows = await parquetReadObjects({ file });
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const exchange = options.exchange ?? 'NSE';
  const adjustmentMode = options.adjustmentMode ?? 'TRADINGVIEW_ADJUSTED';
  const includeShort = options.includeShortenedClosingCandle ?? MARKET_CONFIG.includeShortenedClosingCandle;

  const dedup = new Map<string, MarketCandle>();
  let rejectedCount = 0;

  for (const row of rows as Array<Record<string, unknown>>) {
    const symRaw = getField(row, ['symbol', 'SYMBOL', 'TckrSymb', 'ticker']) ?? options.defaultSymbol;
    const sym = typeof symRaw === 'string' ? symRaw.trim().toUpperCase() : '';
    if (!sym) {
      rejectedCount++;
      continue;
    }

    const rawTs = getField(row, ['candle_start', 'candleStart', 'timestamp', 'datetime', 'time', 'date']);
    const startMs = parseIntradayTimestampToMs(rawTs);
    if (startMs === null) {
      rejectedCount++;
      continue;
    }

    const slot = matchNse1hSlotFromStartMs(startMs, includeShort);
    if (!slot || slot.endMs > nowMs) {
      rejectedCount++;
      continue;
    }

    const open = Number(getField(row, ['open', 'OPEN', 'OpnPric']));
    const high = Number(getField(row, ['high', 'HIGH', 'HghPric']));
    const low = Number(getField(row, ['low', 'LOW', 'LwPric']));
    const close = Number(getField(row, ['close', 'CLOSE', 'ClsPric', 'adj_close']));
    const volume = Number(getField(row, ['volume', 'VOLUME', 'TtlTradgVol']) ?? 0);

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
      source: 'PARQUET_1H_IMPORT',
      sourceInterval: '1h',
      isSessionPartial: slot.isShortenedClosingCandle,
      dataQuality: 'VALID_SINGLE_SOURCE',
      adjustmentMode,
      isFinal: true,
      fetchedAt: nowIso,
    });
  }

  return {
    candles: Array.from(dedup.values()).sort((a, b) => a.candleStart.localeCompare(b.candleStart)),
    rejectedCount,
  };
}

async function streamHuggingFaceMinuteShardsInternal(options: {
  targetTimeframe: '30m' | '1h';
  symbols: string[];
  includeNiftyBenchmark?: boolean;
  lookbackDays?: number;
  includeShortenedClosingCandle?: boolean;
  onBatch?: (batch: {
    shardIndex: number;
    marketCandles: MarketCandle[];
    benchmarkCandles: BenchmarkCandle[];
  }) => Promise<void> | void;
}): Promise<{
  shardsScanned: number;
  rowGroupsRead: number;
  marketCandlesCount: number;
  benchmarkCandlesCount: number;
}> {
  const targetSymbols = new Set(
    options.symbols.map((s) => s.trim().toUpperCase()).filter(Boolean)
  );
  if (options.includeNiftyBenchmark) {
    targetSymbols.add('NIFTY');
  }
  if (targetSymbols.size === 0) {
    return { shardsScanned: 0, rowGroupsRead: 0, marketCandlesCount: 0, benchmarkCandlesCount: 0 };
  }

  const defaultDays = options.targetTimeframe === '30m' ? 140 : 210;
  const lookbackDays = Math.max(60, Math.min(options.lookbackDays ?? defaultDays, 730));
  const cutoffMs = Date.now() - lookbackDays * 86400_000;
  const includeShort = options.includeShortenedClosingCandle ?? MARKET_CONFIG.includeShortenedClosingCandle;
  const sourceLabel = options.targetTimeframe === '30m' ? 'HF_MINUTE_ROLLUP_30M' : 'HF_MINUTE_ROLLUP_1H';

  const treeRes = await fetch(
    'https://huggingface.co/api/datasets/xxparthparekhxx/indian-stock-market-minute-data/tree/main/minute',
    { headers: { 'User-Agent': 'MarketLens/4.0' } }
  );
  if (!treeRes.ok) {
    throw new Error(`HuggingFace minute shard discovery HTTP ${treeRes.status}`);
  }
  const tree = (await treeRes.json()) as Array<{ path?: string; type?: string }>;
  const shardPaths = tree
    .filter((f) => f.type === 'file' && typeof f.path === 'string' && f.path.endsWith('.parquet'))
    .map((f) => f.path!)
    .sort();

  let shardsScanned = 0;
  let rowGroupsRead = 0;
  let marketCandlesCount = 0;
  let benchmarkCandlesCount = 0;

  for (let sIdx = 0; sIdx < shardPaths.length; sIdx++) {
    const shardPath = shardPaths[sIdx];
    shardsScanned++;
    const shardUrl = `https://huggingface.co/datasets/xxparthparekhxx/indian-stock-market-minute-data/resolve/main/${shardPath}`;
    const file = await asyncBufferFromUrl({ url: shardUrl });
    const meta = await parquetMetadataAsync(file);

    let rowOffset = 0;
    const matchingRanges: Array<{ rowStart: number; rowEnd: number }> = [];
    for (const rg of meta.row_groups) {
      const rgRows = Number(rg.num_rows);
      const symCol = rg.columns.find((c) => c.meta_data?.path_in_schema?.[0] === 'symbol');
      const tsCol = rg.columns.find((c) => c.meta_data?.path_in_schema?.[0] === 'timestamp');
      const minSym = symCol?.meta_data?.statistics?.min_value;
      const maxSym = symCol?.meta_data?.statistics?.max_value;
      const maxTs = tsCol?.meta_data?.statistics?.max_value;

      let symOverlap = true;
      if (typeof minSym === 'string' && typeof maxSym === 'string') {
        symOverlap = false;
        for (const t of targetSymbols) {
          if (t >= minSym && t <= maxSym) {
            symOverlap = true;
            break;
          }
        }
      }

      let tsOverlap = true;
      if (maxTs !== undefined && maxTs !== null) {
        const maxTsMs = parseIntradayTimestampToMs(maxTs);
        if (maxTsMs !== null && maxTsMs < cutoffMs) {
          tsOverlap = false;
        }
      }

      if (symOverlap && tsOverlap) {
        matchingRanges.push({ rowStart: rowOffset, rowEnd: rowOffset + rgRows });
      }
      rowOffset += rgRows;
    }

    if (matchingRanges.length === 0) continue;

    for (const range of matchingRanges) {
      rowGroupsRead++;
      const rows = (await parquetReadObjects({
        file,
        columns: ['symbol', 'timestamp', 'open', 'high', 'low', 'close', 'volume'],
        rowStart: range.rowStart,
        rowEnd: range.rowEnd,
      })) as Array<Record<string, unknown>>;

      const subBars: SubHourlyBarInput[] = [];
      for (const r of rows) {
        const sym = typeof r.symbol === 'string' ? r.symbol.trim().toUpperCase() : '';
        if (!sym || !targetSymbols.has(sym)) continue;
        const tsMs = parseIntradayTimestampToMs(r.timestamp);
        if (tsMs === null || tsMs < cutoffMs) continue;
        const open = Number(r.open);
        const high = Number(r.high);
        const low = Number(r.low);
        const close = Number(r.close);
        const volume = Number(r.volume ?? 0);
        if (!(open > 0 && high > 0 && low > 0 && close > 0)) continue;

        subBars.push({
          symbol: sym,
          exchange: 'NSE',
          timestampMs: tsMs,
          open,
          high,
          low,
          close,
          volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
          source: sourceLabel,
          adjustmentMode: 'TRADINGVIEW_ADJUSTED',
        });
      }

      if (subBars.length === 0) continue;

      const rolled =
        options.targetTimeframe === '30m'
          ? aggregateSub30mToNse30m(subBars, 1, { includeShortenedClosingCandle: includeShort })
          : aggregateSubHourlyToNse1h(subBars, 1, { includeShortenedClosingCandle: includeShort });

      const marketCandles: MarketCandle[] = [];
      const benchmarkCandles: BenchmarkCandle[] = [];

      for (const c of rolled.candles) {
        if (c.symbol === 'NIFTY') {
          benchmarkCandles.push({
            symbol: 'NIFTY50',
            exchange: 'NSE',
            timeframe: options.targetTimeframe,
            candleStart: c.candleStart,
            candleEnd: c.candleEnd,
            durationMinutes: c.durationMinutes,
            sessionDate: c.sessionDate,
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
            volume: c.volume,
            source: sourceLabel,
            sourceInterval: '1m',
            isSessionPartial: c.isSessionPartial,
            isFinal: true,
            fetchedAt: c.fetchedAt,
          });
        } else {
          marketCandles.push(c);
        }
      }

      marketCandlesCount += marketCandles.length;
      benchmarkCandlesCount += benchmarkCandles.length;

      if (options.onBatch && (marketCandles.length > 0 || benchmarkCandles.length > 0)) {
        await options.onBatch({ shardIndex: sIdx, marketCandles, benchmarkCandles });
      }
    }
  }

  return {
    shardsScanned,
    rowGroupsRead,
    marketCandlesCount,
    benchmarkCandlesCount,
  };
}

/**
 * Partition-aware HTTP Range streaming bulk 1m -> NSE 30M importer for
 * `xxparthparekhxx/indian-stock-market-minute-data` (enables 750+ bar 30m warmup + NIFTY50 30m benchmark).
 */
export async function streamHuggingFaceMinuteShardsTo30m(options: {
  symbols: string[];
  includeNiftyBenchmark?: boolean;
  lookbackDays?: number;
  includeShortenedClosingCandle?: boolean;
  onBatch?: (batch: {
    shardIndex: number;
    marketCandles: MarketCandle[];
    benchmarkCandles: BenchmarkCandle[];
  }) => Promise<void> | void;
}) {
  return streamHuggingFaceMinuteShardsInternal({ ...options, targetTimeframe: '30m' });
}

/**
 * Partition-aware HTTP Range streaming bulk 1m -> NSE 1H importer (retained for compatibility).
 */
export async function streamHuggingFaceMinuteShardsTo1h(options: {
  symbols: string[];
  includeNiftyBenchmark?: boolean;
  lookbackDays?: number;
  includeShortenedClosingCandle?: boolean;
  onBatch?: (batch: {
    shardIndex: number;
    marketCandles: MarketCandle[];
    benchmarkCandles: BenchmarkCandle[];
  }) => Promise<void> | void;
}) {
  return streamHuggingFaceMinuteShardsInternal({ ...options, targetTimeframe: '1h' });
}

/**
 * Fetch remote daily adjusted Parquet partition from `tejhq/indian-markets` (strictly 1D reference only;
 * NEVER mixed into 30M or 1H market_candles).
 */
export async function fetchHuggingFaceDailyParquetYear(
  year: number,
  options?: { symbolFilter?: Set<string>; maxRows?: number }
): Promise<{
  candles: DailyCandle[];
  symbols: string[];
  year: number;
}> {
  const url = `https://huggingface.co/datasets/tejhq/indian-markets/resolve/main/prices_adjusted/nse_${year}.parquet`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'MarketLens/4.0' },
  });
  if (!res.ok) {
    throw new Error(`HuggingFace Parquet fetch HTTP ${res.status} for nse_${year}.parquet`);
  }
  const arrBuf = await res.arrayBuffer();
  const rows = await parquetReadObjects({ file: arrBuf });
  const nowIso = new Date().toISOString();
  const candles: DailyCandle[] = [];
  const syms = new Set<string>();
  const limit = options?.maxRows ?? 250_000;

  for (const row of rows as Array<Record<string, unknown>>) {
    if (candles.length >= limit) break;
    const symRaw = getField(row, ['symbol', 'SYMBOL']);
    const sym = typeof symRaw === 'string' ? symRaw.trim().toUpperCase() : '';
    if (!sym) continue;
    if (options?.symbolFilter && !options.symbolFilter.has(sym)) continue;

    const rawDate = getField(row, ['date', 'session_date', 'trad_dt']);
    const sessionDate =
      rawDate instanceof Date
        ? rawDate.toISOString().slice(0, 10)
        : typeof rawDate === 'string'
          ? normalizeSessionDate(rawDate)
          : null;
    if (!sessionDate) continue;

    const open = Number(getField(row, ['adj_open', 'open']));
    const high = Number(getField(row, ['adj_high', 'high']));
    const low = Number(getField(row, ['adj_low', 'low']));
    const close = Number(getField(row, ['adj_close', 'close']));
    const volume = Number(getField(row, ['adj_volume', 'volume']) ?? 0);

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

    syms.add(sym);
    candles.push({
      instrumentId: `NSE:${sym}`,
      symbol: sym,
      exchange: 'NSE',
      timeframe: '1d',
      sessionDate,
      open,
      high,
      low,
      close,
      volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
      source: 'HF_TEJHQ_PARQUET_1D',
      adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      isFinal: true,
      fetchedAt: nowIso,
    });
  }

  return { candles, symbols: Array.from(syms), year };
}
