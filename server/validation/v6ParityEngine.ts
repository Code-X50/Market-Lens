/**
 * MarketLens V6 — TradingView Parity Verification Engine
 *
 * Implements strict 7-status parity verification across all 6 active V6 indicators:
 *   PASS | FAIL | PARTIAL | DATA_MISMATCH | CONFIGURATION_MISMATCH | INSUFFICIENT_HISTORY | NOT_YET_VERIFIED
 *
 * Mandatory safeguards:
 *  - Never report PASS without an actual verified TradingView CSV export comparison.
 *  - Detect CONFIGURATION_MISMATCH before comparing numbers (timeframe, mode, benchmark, parameters).
 *  - Detect DATA_MISMATCH on OHLCV before blaming indicator formulas.
 *  - Surface the exact first divergence timestamp, field, expected vs actual values, and likely root cause.
 */

import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  BenchmarkCandle,
  DailyCandle,
  Timeframe,
  V6CalculationMode,
  V6IndicatorId,
} from '../types.ts';
import { DEFAULT_OAT_PARAMS, evaluateOatMinervini } from '../quant/indicators/oatMinervini.ts';
import { DEFAULT_LUXALGO_SR_PARAMS, evaluateLuxAlgoSR } from '../quant/indicators/luxalgoSR.ts';
import {
  evaluateChandelierExitV6,
  evaluateDailySwingProV6,
  evaluateMansfieldRsV6,
  evaluateVcpMinerviniV6,
} from '../quant/indicators/v6Adapters.ts';

export type V6ParityStatus =
  | 'PASS'
  | 'FAIL'
  | 'PARTIAL'
  | 'DATA_MISMATCH'
  | 'CONFIGURATION_MISMATCH'
  | 'INSUFFICIENT_HISTORY'
  | 'NOT_YET_VERIFIED';

export interface TradingViewExportMeta {
  symbol: string;
  timeframe: Timeframe;
  indicatorId: V6IndicatorId;
  calculationMode: V6CalculationMode;
  benchmarkSymbol?: string;
  adjustmentMode?: string;
  expectedTimeframe?: Timeframe;
  expectedCalculationMode?: V6CalculationMode;
  expectedBenchmarkSymbol?: string;
}

export interface ParityDivergence {
  barIndex: number;
  timestamp: string;
  field: string;
  tradingViewValue: number | string | boolean | null;
  marketLensValue: number | string | boolean | null;
  absDiff: number | null;
  pctDiff: number | null;
  likelyCause: string;
}

export interface V6ParityReport {
  id: string;
  symbol: string;
  timeframe: Timeframe;
  indicatorId: V6IndicatorId;
  calculationMode: V6CalculationMode;
  status: V6ParityStatus;
  referenceBars: number;
  comparedOutputs: number;
  ohlcvMismatches: number;
  maxNumericalError: number | null;
  mismatchedEvents: number;
  firstDivergence: ParityDivergence | null;
  fieldSummaries: Array<{
    field: string;
    compared: number;
    mismatches: number;
    maxAbsError: number | null;
    maxPctError: number | null;
  }>;
  checklist: Array<{ item: string; passed: boolean; detail: string }>;
  summary: string;
  createdAt: string;
}

interface ParsedTvRow {
  rawTime: string;
  sessionDate: string;
  candleStart: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  columns: Record<string, string>;
}

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function parseTvTimestamp(raw: string): { sessionDate: string; candleStart: string } {
  const trimmed = raw.trim();
  if (/^\d{10}$/.test(trimmed)) {
    const d = new Date(Number(trimmed) * 1000);
    return {
      sessionDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d),
      candleStart: d.toISOString(),
    };
  }
  if (/^\d{13}$/.test(trimmed)) {
    const d = new Date(Number(trimmed));
    return {
      sessionDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d),
      candleStart: d.toISOString(),
    };
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return {
      sessionDate: trimmed,
      candleStart: `${trimmed}T03:45:00.000Z`,
    };
  }
  const parsed = new Date(trimmed);
  if (Number.isFinite(parsed.getTime())) {
    return {
      sessionDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(parsed),
      candleStart: parsed.toISOString(),
    };
  }
  return { sessionDate: trimmed.slice(0, 10), candleStart: trimmed };
}

export function parseTradingViewCsv(csvText: string): ParsedTvRow[] {
  const lines = csvText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 2) return [];

  const headers = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
  const timeIdx = headers.findIndex((h) => h === 'time' || h === 'date' || h === 'timestamp');
  const openIdx = headers.findIndex((h) => h === 'open');
  const highIdx = headers.findIndex((h) => h === 'high');
  const lowIdx = headers.findIndex((h) => h === 'low');
  const closeIdx = headers.findIndex((h) => h === 'close');
  const volIdx = headers.findIndex((h) => h === 'volume' || h === 'vol');

  if (timeIdx < 0 || openIdx < 0 || highIdx < 0 || lowIdx < 0 || closeIdx < 0) {
    return [];
  }

  const rows: ParsedTvRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const vals = parseCsvLine(lines[i]);
    if (vals.length < 5) continue;
    const open = Number(vals[openIdx]);
    const high = Number(vals[highIdx]);
    const low = Number(vals[lowIdx]);
    const close = Number(vals[closeIdx]);
    const volume = volIdx >= 0 ? Number(vals[volIdx] || 0) : 0;
    if (!Number.isFinite(open) || !Number.isFinite(high) || !Number.isFinite(low) || !Number.isFinite(close)) {
      continue;
    }
    const { sessionDate, candleStart } = parseTvTimestamp(vals[timeIdx]);
    const columns: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      columns[headers[c]] = vals[c] ?? '';
    }
    rows.push({
      rawTime: vals[timeIdx],
      sessionDate,
      candleStart,
      open,
      high,
      low,
      close,
      volume: Number.isFinite(volume) ? volume : 0,
      columns,
    });
  }

  return rows;
}

function parseOptionalNumber(val: string | undefined): number | null {
  if (val === undefined || val === '' || /^na(n)?$/i.test(val.trim())) return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

export function runV6TradingViewParity(params: {
  meta: TradingViewExportMeta;
  tvCsvContent: string;
  localCandles?: DailyCandle[];
  benchmarkCandles?: BenchmarkCandle[];
  numericalTolerancePct?: number;
  numericalToleranceAbs?: number;
}): V6ParityReport {
  const { meta, tvCsvContent, localCandles, benchmarkCandles } = params;
  const tolPct = params.numericalTolerancePct ?? 0.25; // 0.25% default tolerance
  const tolAbs = params.numericalToleranceAbs ?? 0.05;
  const nowIso = new Date().toISOString();
  const id = `parity_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const checklist: V6ParityReport['checklist'] = [];

  // 1. Configuration Match Gate -> CONFIGURATION_MISMATCH
  const tfMismatch = meta.expectedTimeframe && meta.expectedTimeframe !== meta.timeframe;
  const modeMismatch = meta.expectedCalculationMode && meta.expectedCalculationMode !== meta.calculationMode;
  const benchMismatch =
    meta.expectedBenchmarkSymbol &&
    meta.benchmarkSymbol &&
    meta.expectedBenchmarkSymbol.toUpperCase() !== meta.benchmarkSymbol.toUpperCase();

  checklist.push({
    item: 'Timeframe matches TradingView export',
    passed: !tfMismatch,
    detail: tfMismatch
      ? `TradingView export timeframe ${meta.timeframe} != MarketLens expected ${meta.expectedTimeframe}`
      : `Matched (${meta.timeframe})`,
  });
  checklist.push({
    item: 'Calculation mode matches (EXACT_SOURCE vs ENHANCED)',
    passed: !modeMismatch,
    detail: modeMismatch
      ? `Export mode ${meta.calculationMode} != expected ${meta.expectedCalculationMode}`
      : `Matched (${meta.calculationMode})`,
  });
  if (meta.indicatorId === 'MANSFIELD_RS' || meta.indicatorId === 'OAT_MINERVINI') {
    checklist.push({
      item: 'Benchmark symbol matches',
      passed: !benchMismatch,
      detail: benchMismatch
        ? `Export benchmark ${meta.benchmarkSymbol} != expected ${meta.expectedBenchmarkSymbol}`
        : `Matched (${meta.benchmarkSymbol ?? 'NIFTY500'})`,
    });
  }

  if (tfMismatch || modeMismatch || benchMismatch) {
    return {
      id,
      symbol: meta.symbol,
      timeframe: meta.timeframe,
      indicatorId: meta.indicatorId,
      calculationMode: meta.calculationMode,
      status: 'CONFIGURATION_MISMATCH',
      referenceBars: 0,
      comparedOutputs: 0,
      ohlcvMismatches: 0,
      maxNumericalError: null,
      mismatchedEvents: 0,
      firstDivergence: {
        barIndex: 0,
        timestamp: nowIso,
        field: tfMismatch ? 'timeframe' : modeMismatch ? 'calculationMode' : 'benchmarkSymbol',
        tradingViewValue: tfMismatch ? meta.timeframe : modeMismatch ? meta.calculationMode : (meta.benchmarkSymbol ?? ''),
        marketLensValue: tfMismatch
          ? (meta.expectedTimeframe ?? '')
          : modeMismatch
            ? (meta.expectedCalculationMode ?? '')
            : (meta.expectedBenchmarkSymbol ?? ''),
        absDiff: null,
        pctDiff: null,
        likelyCause: 'Configuration mismatch between TradingView chart settings and MarketLens evaluation settings.',
      },
      fieldSummaries: [],
      checklist,
      summary: 'CONFIGURATION_MISMATCH: Align timeframe, calculation mode, and benchmark before checking indicator parity.',
      createdAt: nowIso,
    };
  }

  // 2. Parse TradingView CSV
  const tvRows = parseTradingViewCsv(tvCsvContent);
  if (tvRows.length === 0) {
    return {
      id,
      symbol: meta.symbol,
      timeframe: meta.timeframe,
      indicatorId: meta.indicatorId,
      calculationMode: meta.calculationMode,
      status: 'NOT_YET_VERIFIED',
      referenceBars: 0,
      comparedOutputs: 0,
      ohlcvMismatches: 0,
      maxNumericalError: null,
      mismatchedEvents: 0,
      firstDivergence: null,
      fieldSummaries: [],
      checklist: [
        ...checklist,
        { item: 'Valid TradingView CSV parsed', passed: false, detail: 'CSV had 0 parseable OHLCV rows.' },
      ],
      summary: 'NOT_YET_VERIFIED: Upload a valid TradingView CSV export with time,open,high,low,close columns.',
      createdAt: nowIso,
    };
  }

  // 3. OHLCV Data Parity Check against localCandles (if provided) -> DATA_MISMATCH
  let ohlcvMismatches = 0;
  let firstDataDiv: ParityDivergence | null = null;
  if (localCandles && localCandles.length > 0) {
    const localByKey = new Map<string, DailyCandle>();
    for (const c of localCandles) {
      const k = meta.timeframe === '1d' || meta.timeframe === '1w' ? c.sessionDate : (c.candleStart ?? c.sessionDate);
      localByKey.set(k, c);
    }

    for (let i = 0; i < tvRows.length; i++) {
      const row = tvRows[i];
      const key = meta.timeframe === '1d' || meta.timeframe === '1w' ? row.sessionDate : row.candleStart;
      const local = localByKey.get(key);
      if (!local) continue;
      const closeDiffPct = local.close > 0 ? (Math.abs(local.close - row.close) / local.close) * 100 : 0;
      if (closeDiffPct > 0.5) {
        ohlcvMismatches++;
        if (!firstDataDiv) {
          firstDataDiv = {
            barIndex: i,
            timestamp: key,
            field: 'close',
            tradingViewValue: row.close,
            marketLensValue: local.close,
            absDiff: Math.abs(local.close - row.close),
            pctDiff: closeDiffPct,
            likelyCause:
              'Underlying OHLCV candle price differs > 0.5% between TradingView and local DB (check corporate action adjustment or feed source).',
          };
        }
      }
    }
    checklist.push({
      item: 'Underlying OHLCV candle alignment (<= 0.5% diff)',
      passed: ohlcvMismatches === 0,
      detail:
        ohlcvMismatches === 0
          ? 'Local OHLCV matches TradingView export within 0.5%.'
          : `${ohlcvMismatches} bars diverged > 0.5% on close price.`,
    });

    if (ohlcvMismatches > Math.max(2, tvRows.length * 0.05)) {
      return {
        id,
        symbol: meta.symbol,
        timeframe: meta.timeframe,
        indicatorId: meta.indicatorId,
        calculationMode: meta.calculationMode,
        status: 'DATA_MISMATCH',
        referenceBars: tvRows.length,
        comparedOutputs: 0,
        ohlcvMismatches,
        maxNumericalError: firstDataDiv?.absDiff ?? null,
        mismatchedEvents: 0,
        firstDivergence: firstDataDiv,
        fieldSummaries: [],
        checklist,
        summary: `DATA_MISMATCH: ${ohlcvMismatches} OHLCV bars differed >0.5% from TradingView (first at ${firstDataDiv?.timestamp}). Resolve feed/adjustment mismatch first.`,
        createdAt: nowIso,
      };
    }
  }

  // 4. Build candle array from TradingView CSV to isolate pure formula parity
  const tvCandles: DailyCandle[] = tvRows.map((r) => ({
    instrumentId: `NSE:${meta.symbol.toUpperCase()}`,
    symbol: meta.symbol.toUpperCase(),
    exchange: 'NSE',
    timeframe: meta.timeframe,
    candleStart: r.candleStart,
    candleEnd: r.candleStart,
    sessionDate: r.sessionDate,
    open: r.open,
    high: r.high,
    low: r.low,
    close: r.close,
    volume: r.volume,
    source: 'TRADINGVIEW_EXPORT',
    adjustmentMode: meta.adjustmentMode ?? 'TRADINGVIEW_ADJUSTED',
    isFinal: true,
    fetchedAt: nowIso,
  }));

  // 5. Evaluate the requested indicator on TV candles & extract series map
  const computedByBar: Array<Record<string, number | boolean | null>> = [];
  let isValidEval = true;

  if (meta.indicatorId === 'DAILY_SWING_PRO') {
    const out = evaluateDailySwingProV6(tvCandles, { mode: meta.calculationMode, timeframe: meta.timeframe });
    isValidEval = out.result.isValid;
    for (const s of out.series) {
      computedByBar.push({
        ema10: s.ema10,
        ema21: s.ema21,
        sma50: s.sma50,
        sma200: s.sma200,
        supertrend: s.supertrend,
        rsi: s.rsi,
        atr: s.atr,
        rvol: s.rvol,
        new_buy: s.newBuy,
        new_strong_buy: s.newStrongBuy,
        new_sell: s.newSell,
        new_strong_sell: s.newStrongSell,
      });
    }
  } else if (meta.indicatorId === 'CHANDELIER_EXIT') {
    const out = evaluateChandelierExitV6(tvCandles, { mode: meta.calculationMode, timeframe: meta.timeframe });
    isValidEval = out.result.isValid;
    for (const s of out.series) {
      computedByBar.push({
        long_stop: s.longStop,
        short_stop: s.shortStop,
        active_stop: s.activeStop,
        direction: s.direction,
        buy_signal: s.buySignal,
        sell_signal: s.sellSignal,
      });
    }
  } else if (meta.indicatorId === 'VCP_MINERVINI') {
    const out = evaluateVcpMinerviniV6(tvCandles, { mode: meta.calculationMode, timeframe: meta.timeframe });
    isValidEval = out.result.isValid;
    for (const s of out.series) {
      computedByBar.push({
        ema50: s.ema50,
        atr: s.atr,
        low_vol: s.lowVol,
        pivot_high: s.pivotHigh,
        countdown: s.countdown,
        vcp_active: s.vcpActive,
        breakout_now: s.breakoutNow,
        in_breakout: s.inBreakout,
      });
    }
  } else if (meta.indicatorId === 'OAT_MINERVINI') {
    const out = evaluateOatMinervini(
      tvCandles,
      benchmarkCandles ?? [],
      { ...DEFAULT_OAT_PARAMS, benchmarkSymbol: meta.benchmarkSymbol ?? 'NIFTY500' },
      { mode: meta.calculationMode, expectedTimeframe: meta.timeframe }
    );
    isValidEval = out.result.isValid;
    for (const s of out.series) {
      computedByBar.push({
        ema50: s.ema50,
        ema150: s.ema150,
        ema200: s.ema200,
        trend_score: s.trendScore,
        rs_score: s.rsScore,
        setup_score: s.setupScore,
        pivot_price: s.pivotPrice,
        vcp_ready: s.vcpReady,
      });
    }
  } else if (meta.indicatorId === 'LUXALGO_SR') {
    const out = evaluateLuxAlgoSR(tvCandles, DEFAULT_LUXALGO_SR_PARAMS, {
      mode: meta.calculationMode,
      expectedTimeframe: meta.timeframe,
    });
    isValidEval = out.result.isValid;
    for (const s of out.series) {
      computedByBar.push({
        atr: s.atr,
        nearest_resistance: s.nearestResistance,
        nearest_support: s.nearestSupport,
      });
    }
  } else if (meta.indicatorId === 'MANSFIELD_RS') {
    const out = evaluateMansfieldRsV6(tvCandles, benchmarkCandles ?? [], {
      mode: meta.calculationMode,
      timeframe: meta.timeframe,
      benchmarkSymbol: meta.benchmarkSymbol ?? 'NIFTY500',
    });
    isValidEval = out.result.isValid;
    for (const s of out.series) {
      computedByBar.push({
        rs_raw: s.rsRaw,
        rs_ma: s.rsMa,
        mansfield_rs: s.mansfieldRs,
      });
    }
  }

  if (!isValidEval || computedByBar.length === 0) {
    return {
      id,
      symbol: meta.symbol,
      timeframe: meta.timeframe,
      indicatorId: meta.indicatorId,
      calculationMode: meta.calculationMode,
      status: 'INSUFFICIENT_HISTORY',
      referenceBars: tvRows.length,
      comparedOutputs: 0,
      ohlcvMismatches,
      maxNumericalError: null,
      mismatchedEvents: 0,
      firstDivergence: null,
      fieldSummaries: [],
      checklist: [
        ...checklist,
        {
          item: 'Sufficient warm-up history in TradingView CSV',
          passed: false,
          detail: `Only ${tvRows.length} bars provided; indicator requires longer warm-up.`,
        },
      ],
      summary: `INSUFFICIENT_HISTORY: CSV has ${tvRows.length} bars, below required warm-up for ${meta.indicatorId}.`,
      createdAt: nowIso,
    };
  }

  // 6. Compare every exported indicator column present in the CSV
  const candidateFields = Object.keys(computedByBar[0] ?? {});
  const csvHeaders = Object.keys(tvRows[0].columns);
  const matchedFields = candidateFields.filter((f) => csvHeaders.includes(f));

  if (matchedFields.length === 0) {
    return {
      id,
      symbol: meta.symbol,
      timeframe: meta.timeframe,
      indicatorId: meta.indicatorId,
      calculationMode: meta.calculationMode,
      status: 'PARTIAL',
      referenceBars: tvRows.length,
      comparedOutputs: 0,
      ohlcvMismatches,
      maxNumericalError: null,
      mismatchedEvents: 0,
      firstDivergence: null,
      fieldSummaries: [],
      checklist: [
        ...checklist,
        {
          item: 'Indicator plot columns found in TradingView CSV',
          passed: false,
          detail: `No matching plot columns (${candidateFields.join(', ')}) found in CSV headers. Use the diagnostic Pine template.`,
        },
      ],
      summary: `PARTIAL: OHLCV parsed (${tvRows.length} bars) but CSV lacked indicator plot columns (${candidateFields.slice(0, 5).join(', ')}).`,
      createdAt: nowIso,
    };
  }

  let totalCompared = 0;
  let totalMismatches = 0;
  let mismatchedEvents = 0;
  let maxErr: number | null = null;
  let firstDiv: ParityDivergence | null = null;
  const fieldSummaries: V6ParityReport['fieldSummaries'] = [];

  for (const field of matchedFields) {
    let fieldCompared = 0;
    let fieldMismatches = 0;
    let fieldMaxAbs: number | null = null;
    let fieldMaxPct: number | null = null;

    const len = Math.min(tvRows.length, computedByBar.length);
    for (let i = 0; i < len; i++) {
      const tvRaw = tvRows[i].columns[field];
      const mlVal = computedByBar[i][field];
      if (tvRaw === undefined || tvRaw === '' || /^na(n)?$/i.test(tvRaw) || mlVal === null || mlVal === undefined) {
        continue;
      }

      fieldCompared++;
      totalCompared++;

      if (typeof mlVal === 'boolean') {
        const tvBool = tvRaw === '1' || tvRaw.toLowerCase() === 'true';
        if (tvBool !== mlVal) {
          fieldMismatches++;
          totalMismatches++;
          mismatchedEvents++;
          if (!firstDiv) {
            firstDiv = {
              barIndex: i,
              timestamp: tvRows[i].rawTime,
              field,
              tradingViewValue: tvBool,
              marketLensValue: mlVal,
              absDiff: 1,
              pctDiff: 100,
              likelyCause: `Boolean/event mismatch on ${field} at ${tvRows[i].rawTime}. Check prior bar state or warm-up offset.`,
            };
          }
        }
      } else {
        const tvNum = parseOptionalNumber(tvRaw);
        if (tvNum === null) continue;
        const absDiff = Math.abs(mlVal - tvNum);
        const pctDiff = Math.abs(tvNum) > 1e-9 ? (absDiff / Math.abs(tvNum)) * 100 : absDiff * 100;
        if (fieldMaxAbs === null || absDiff > fieldMaxAbs) fieldMaxAbs = absDiff;
        if (fieldMaxPct === null || pctDiff > fieldMaxPct) fieldMaxPct = pctDiff;
        if (maxErr === null || absDiff > maxErr) maxErr = absDiff;

        if (absDiff > tolAbs && pctDiff > tolPct) {
          fieldMismatches++;
          totalMismatches++;
          if (!firstDiv) {
            firstDiv = {
              barIndex: i,
              timestamp: tvRows[i].rawTime,
              field,
              tradingViewValue: tvNum,
              marketLensValue: mlVal,
              absDiff,
              pctDiff,
              likelyCause: `Numerical divergence (${pctDiff.toFixed(3)}%) on ${field}; verify RMA/EMA seed history or source rounding.`,
            };
          }
        }
      }
    }

    fieldSummaries.push({
      field,
      compared: fieldCompared,
      mismatches: fieldMismatches,
      maxAbsError: fieldMaxAbs,
      maxPctError: fieldMaxPct,
    });
  }

  const status: V6ParityStatus =
    totalCompared === 0
      ? 'PARTIAL'
      : totalMismatches === 0
        ? 'PASS'
        : totalMismatches / totalCompared <= 0.02
          ? 'PARTIAL'
          : 'FAIL';

  checklist.push({
    item: `Indicator output parity across ${matchedFields.length} columns`,
    passed: status === 'PASS',
    detail: `Compared ${totalCompared} outputs, ${totalMismatches} mismatches, max abs error=${maxErr !== null ? maxErr.toFixed(5) : 'N/A'}.`,
  });

  return {
    id,
    symbol: meta.symbol,
    timeframe: meta.timeframe,
    indicatorId: meta.indicatorId,
    calculationMode: meta.calculationMode,
    status,
    referenceBars: tvRows.length,
    comparedOutputs: totalCompared,
    ohlcvMismatches,
    maxNumericalError: maxErr,
    mismatchedEvents,
    firstDivergence: firstDiv,
    fieldSummaries,
    checklist,
    summary:
      status === 'PASS'
        ? `PASS: 100% parity across ${totalCompared} compared outputs (${tvRows.length} bars, max error ${maxErr?.toFixed(5) ?? '0'}).`
        : `${status}: ${totalMismatches}/${totalCompared} outputs diverged${firstDiv ? ` (first at ${firstDiv.timestamp} on ${firstDiv.field})` : ''}.`,
    createdAt: nowIso,
  };
}

export function persistV6ParityReport(db: DatabaseSync, report: V6ParityReport, fixtureId?: string | null): void {
  db.prepare(`
    INSERT OR REPLACE INTO v6_parity_results (
      id, fixture_id, symbol, timeframe, indicator_id, calculation_mode, status,
      reference_bars, compared_outputs, max_numerical_error, mismatched_events,
      first_divergence_json, report_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    report.id,
    fixtureId ?? null,
    report.symbol,
    report.timeframe,
    report.indicatorId,
    report.calculationMode,
    report.status,
    report.referenceBars,
    report.comparedOutputs,
    report.maxNumericalError,
    report.mismatchedEvents,
    report.firstDivergence ? JSON.stringify(report.firstDivergence) : null,
    JSON.stringify(report),
    report.createdAt
  );
}

export function getDiagnosticPineExportTemplates(): Record<V6IndicatorId, { title: string; columns: string[]; snippet: string }> {
  return {
    DAILY_SWING_PRO: {
      title: 'Daily Swing Trader PRO v3.2 — CSV Diagnostic Plot Snippet',
      columns: ['ema10', 'ema21', 'sma50', 'sma200', 'supertrend', 'rsi', 'atr', 'rvol', 'new_buy', 'new_strong_buy'],
      snippet: `// Append to Daily Swing Trader PRO v3.2 on TradingView before "Export chart data..."
plot(ema10, "ema10", display=display.data_window)
plot(ema21, "ema21", display=display.data_window)
plot(sma50, "sma50", display=display.data_window)
plot(sma200, "sma200", display=display.data_window)
plot(stVal, "supertrend", display=display.data_window)
plot(rsiVal, "rsi", display=display.data_window)
plot(atrVal, "atr", display=display.data_window)
plot(rvol, "rvol", display=display.data_window)
plot(newBuy ? 1 : 0, "new_buy", display=display.data_window)
plot(newStrongBuy ? 1 : 0, "new_strong_buy", display=display.data_window)`,
    },
    OAT_MINERVINI: {
      title: 'OAT Minervini PRO v5 — CSV Diagnostic Plot Snippet',
      columns: ['ema50', 'ema150', 'ema200', 'trend_score', 'rs_score', 'setup_score', 'pivot_price', 'vcp_ready'],
      snippet: `// Append to OAT Minervini PRO v5 on TradingView (1D chart)
plot(ema50, "ema50", display=display.data_window)
plot(ema150, "ema150", display=display.data_window)
plot(ema200, "ema200", display=display.data_window)
plot(trendScore, "trend_score", display=display.data_window)
plot(rsScore, "rs_score", display=display.data_window)
plot(setupScore, "setup_score", display=display.data_window)
plot(pivotPrice, "pivot_price", display=display.data_window)
plot(vcpReady ? 1 : 0, "vcp_ready", display=display.data_window)`,
    },
    LUXALGO_SR: {
      title: 'LuxAlgo S&R Signals MTF — CSV Diagnostic Plot Snippet',
      columns: ['atr', 'nearest_resistance', 'nearest_support'],
      snippet: `// Append to LuxAlgo S&R Signals MTF on TradingView (2H / 1D chart)
plot(ta.atr(17), "atr", display=display.data_window)
plot(nearestResistance, "nearest_resistance", display=display.data_window)
plot(nearestSupport, "nearest_support", display=display.data_window)`,
    },
    MANSFIELD_RS: {
      title: 'Mansfield Relative Strength (stageanalysis) — CSV Diagnostic Plot Snippet',
      columns: ['rs_raw', 'rs_ma', 'mansfield_rs'],
      snippet: `// Run on Weekly (1W) chart against NSE:CNX500 or NSE:NIFTY
bench = request.security("NSE:CNX500", timeframe.period, close)
rsRaw = (close / bench) * 100
rsMa = ta.sma(rsRaw, 52)
mrs = ((rsRaw / rsMa) - 1) * 100
plot(rsRaw, "rs_raw", display=display.data_window)
plot(rsMa, "rs_ma", display=display.data_window)
plot(mrs, "mansfield_rs", display=display.data_window)`,
    },
    CHANDELIER_EXIT: {
      title: 'Chandelier Exit (everget) — CSV Diagnostic Plot Snippet',
      columns: ['long_stop', 'short_stop', 'active_stop', 'direction', 'buy_signal', 'sell_signal'],
      snippet: `// Append to Chandelier Exit (ATR 22, Mult 3.0, Use Close=true) on 2H chart
plot(longStop, "long_stop", display=display.data_window)
plot(shortStop, "short_stop", display=display.data_window)
plot(dir == 1 ? longStop : shortStop, "active_stop", display=display.data_window)
plot(dir, "direction", display=display.data_window)
plot(buySignal ? 1 : 0, "buy_signal", display=display.data_window)
plot(sellSignal ? 1 : 0, "sell_signal", display=display.data_window)`,
    },
    VCP_MINERVINI: {
      title: 'VCP-Minervini v2 — CSV Diagnostic Plot Snippet',
      columns: ['ema50', 'atr', 'low_vol', 'pivot_high', 'countdown', 'vcp_active', 'breakout_now', 'in_breakout'],
      snippet: `// Append to VCP-Minervini v2 on TradingView (1D chart)
plot(ema50, "ema50", display=display.data_window)
plot(atr14, "atr", display=display.data_window)
plot(lowVol, "low_vol", display=display.data_window)
plot(pivotHigh, "pivot_high", display=display.data_window)
plot(countdown, "countdown", display=display.data_window)
plot(vcpActive ? 1 : 0, "vcp_active", display=display.data_window)
plot(breakoutNow ? 1 : 0, "breakout_now", display=display.data_window)
plot(inBreakout ? 1 : 0, "in_breakout", display=display.data_window)`,
    },
  };
}
