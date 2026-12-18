import type { BenchmarkCandle, DailyCandle, IndicatorConfigBundle, ParityReportRow, Timeframe } from '../types.ts';
import { evaluateChandelierExit } from '../quant/indicators/chandelierExit.ts';
import { evaluateDailySwingPro } from '../quant/indicators/dailySwingPro.ts';
import { evaluateMansfieldRS } from '../quant/indicators/mansfieldRS.ts';
import { evaluateSqueezeMomentum } from '../quant/indicators/squeezeMomentum.ts';
import { evaluateVcpMinervini } from '../quant/indicators/vcpMinervini.ts';
import { buildSharedIndicatorSeries } from '../quant/primitives/sharedCache.ts';
import { formatIstSessionDate, parseIntradayTimestampToMs } from '../quant/session1h.ts';

export interface TradingViewReferenceRow {
  date: string;
  candleStart?: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  benchmarkClose?: number;
  tvEma10?: number;
  tvEma21?: number;
  tvSma50?: number;
  tvSma200?: number;
  tvRsi?: number;
  tvAtr?: number;
  tvSupertrend?: number;
  tvMansfieldRsm?: number;
  tvSqueezeMom?: number;
  tvSqueezeState?: string; // SQZ_ON | SQZ_OFF | NO_SQZ
  tvChandelierLong?: number;
  tvChandelierShort?: number;
  tvChandelierDir?: number;
  tvVcpCountdown?: number;
  tvVcpPivot?: number;
  tvVcpBreakout?: boolean;
  tvDailySwingEvent?: string; // STRONG_BUY | BUY | STRONG_SELL | SELL | EXIT | ''
}

function getSwingProLabel(timeframe: Timeframe): string {
  if (timeframe === '30m') return 'Swing Trader PRO — 30M Adaptation';
  if (timeframe === '1h') return 'Swing Trader PRO — 1H Adaptation';
  return 'Daily Swing Trader PRO v3.2';
}

export function runTradingViewParityCheck(
  symbol: string,
  rows: TradingViewReferenceRow[],
  indConfig: IndicatorConfigBundle,
  tolerance = 0.05,
  timeframe: Timeframe = '30m'
): ParityReportRow[] {
  const swingLabel = getSwingProLabel(timeframe);
  if (rows.length === 0) {
    return [
      swingLabel,
      'Mansfield Relative Strength',
      'Squeeze Momentum (LazyBear)',
      'Chandelier Exit (everget)',
      'VCP-Minervini v2',
    ].map((indicator) => ({
      indicator,
      referenceCandles: 0,
      comparedOutputs: 0,
      maxNumericalError: null,
      mismatchedEvents: 0,
      status: 'NOT_YET_VERIFIED',
      details: `TRADINGVIEW_PARITY_NOT_VERIFIED: No TradingView ${timeframe.toUpperCase()} reference CSV rows imported yet.`,
    }));
  }

  const now = new Date().toISOString();
  const normalizeRefTime = (row: TradingViewReferenceRow, idx: number): { sessionDate: string; candleStart?: string } => {
    const raw = row.candleStart ?? row.date;
    if (timeframe === '30m' || timeframe === '1h') {
      const ms = parseIntradayTimestampToMs(raw);
      if (ms !== null) {
        return {
          sessionDate: formatIstSessionDate(ms),
          candleStart: new Date(ms).toISOString(),
        };
      }
      const baseMs = Date.parse(`${raw.slice(0, 10)}T03:45:00.000Z`);
      if (Number.isFinite(baseMs)) {
        const stepMs = timeframe === '30m' ? 1800_000 : 3600_000;
        const perDay = timeframe === '30m' ? 13 : 7;
        const syntheticMs = baseMs + (idx % perDay) * stepMs;
        return {
          sessionDate: raw.slice(0, 10),
          candleStart: new Date(syntheticMs).toISOString(),
        };
      }
    }
    return { sessionDate: raw.slice(0, 10), candleStart: row.candleStart };
  };

  const candles: DailyCandle[] = rows.map((r, idx) => {
    const t = normalizeRefTime(r, idx);
    return {
      instrumentId: `NSE:${symbol}`,
      symbol,
      exchange: 'NSE',
      timeframe,
      candleStart: t.candleStart,
      sessionDate: t.sessionDate,
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume,
      source: 'TRADINGVIEW_REF_CSV',
      adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      isFinal: true,
      fetchedAt: now,
    };
  });

  const benchCandles: BenchmarkCandle[] = rows
    .filter((r) => r.benchmarkClose !== undefined && Number.isFinite(r.benchmarkClose))
    .map((r, idx) => {
      const t = normalizeRefTime(r, idx);
      return {
        symbol: indConfig.mansfield.benchmarkSymbol,
        exchange: 'NSE',
        timeframe,
        candleStart: t.candleStart,
        sessionDate: t.sessionDate,
        open: r.benchmarkClose!,
        high: r.benchmarkClose!,
        low: r.benchmarkClose!,
        close: r.benchmarkClose!,
        volume: 0,
        source: 'TRADINGVIEW_REF_CSV',
        isFinal: true,
        fetchedAt: now,
      };
    });

  const shared = buildSharedIndicatorSeries(candles, indConfig);
  const ds = evaluateDailySwingPro(candles, indConfig.dailySwing, { shared, expectedTimeframe: timeframe });
  const mrs = evaluateMansfieldRS(candles, benchCandles, indConfig.mansfield, { expectedTimeframe: timeframe });
  const sqz = evaluateSqueezeMomentum(candles, indConfig.squeeze, { shared, expectedTimeframe: timeframe });
  const ce = evaluateChandelierExit(candles, indConfig.chandelier, { shared, expectedTimeframe: timeframe });
  const vcp = evaluateVcpMinervini(candles, indConfig.vcp, { shared, expectedTimeframe: timeframe });

  const reports: ParityReportRow[] = [];

  // 1. Swing Trader PRO
  {
    let compared = 0;
    let maxErr = 0;
    let mismatches = 0;
    rows.forEach((r, i) => {
      const bar = ds.series[i];
      if (!bar) return;
      const pairs: Array<[number | undefined, number | null]> = [
        [r.tvEma10, bar.ema10],
        [r.tvEma21, bar.ema21],
        [r.tvSma50, bar.sma50],
        [r.tvSma200, bar.sma200],
        [r.tvRsi, bar.rsi],
        [r.tvAtr, bar.atr],
        [r.tvSupertrend, bar.supertrend],
      ];
      for (const [tvVal, calcVal] of pairs) {
        if (tvVal !== undefined && calcVal !== null) {
          compared++;
          maxErr = Math.max(maxErr, Math.abs(tvVal - calcVal));
        }
      }
      if (r.tvDailySwingEvent !== undefined) {
        compared++;
        const actual = bar.entryEvent ?? (bar.exitEvent ? 'EXIT' : '');
        if (r.tvDailySwingEvent !== actual) mismatches++;
      }
    });
    reports.push({
      indicator: swingLabel,
      referenceCandles: rows.length,
      comparedOutputs: compared,
      maxNumericalError: compared > 0 ? maxErr : null,
      mismatchedEvents: mismatches,
      status:
        compared === 0
          ? 'NOT_YET_VERIFIED'
          : maxErr <= tolerance && mismatches === 0
            ? 'PASS'
            : 'FAIL',
      details:
        compared === 0
          ? 'TRADINGVIEW_PARITY_NOT_VERIFIED: Reference CSV did not contain tvEma10/tvRsi/tvDailySwingEvent columns.'
          : `Compared ${compared} values/events within tolerance ±${tolerance}.`,
    });
  }

  // 2. Mansfield RS
  {
    let compared = 0;
    let maxErr = 0;
    rows.forEach((r, i) => {
      const bar = mrs.series[i];
      if (bar && r.tvMansfieldRsm !== undefined && bar.rsm !== null) {
        compared++;
        maxErr = Math.max(maxErr, Math.abs(r.tvMansfieldRsm - bar.rsm));
      }
    });
    reports.push({
      indicator: 'Mansfield Relative Strength',
      referenceCandles: rows.length,
      comparedOutputs: compared,
      maxNumericalError: compared > 0 ? maxErr : null,
      mismatchedEvents: 0,
      status: compared === 0 ? 'NOT_YET_VERIFIED' : maxErr <= tolerance ? 'PASS' : 'FAIL',
      details:
        compared === 0
          ? 'TRADINGVIEW_PARITY_NOT_VERIFIED: Reference CSV did not contain benchmarkClose / tvMansfieldRsm columns.'
          : `Compared ${compared} RSM bars against TradingView output.`,
    });
  }

  // 3. Squeeze Momentum
  {
    let compared = 0;
    let maxErr = 0;
    let mismatches = 0;
    rows.forEach((r, i) => {
      const bar = sqz.series[i];
      if (!bar) return;
      if (r.tvSqueezeMom !== undefined && bar.momentum !== null) {
        compared++;
        maxErr = Math.max(maxErr, Math.abs(r.tvSqueezeMom - bar.momentum));
      }
      if (r.tvSqueezeState !== undefined) {
        compared++;
        const actual = bar.sqzOn ? 'SQZ_ON' : bar.sqzOff ? 'SQZ_OFF' : 'NO_SQZ';
        if (r.tvSqueezeState !== actual) mismatches++;
      }
    });
    reports.push({
      indicator: `Squeeze Momentum (${indConfig.squeeze.mode})`,
      referenceCandles: rows.length,
      comparedOutputs: compared,
      maxNumericalError: compared > 0 ? maxErr : null,
      mismatchedEvents: mismatches,
      status:
        compared === 0
          ? 'NOT_YET_VERIFIED'
          : maxErr <= tolerance && mismatches === 0
            ? 'PASS'
            : 'FAIL',
      details:
        compared === 0
          ? 'TRADINGVIEW_PARITY_NOT_VERIFIED: Reference CSV did not contain tvSqueezeMom / tvSqueezeState columns.'
          : `Compared ${compared} Squeeze Momentum outputs.`,
    });
  }

  // 4. Chandelier Exit
  {
    let compared = 0;
    let maxErr = 0;
    let mismatches = 0;
    rows.forEach((r, i) => {
      const bar = ce.series[i];
      if (!bar) return;
      if (r.tvChandelierLong !== undefined && bar.longStop !== null) {
        compared++;
        maxErr = Math.max(maxErr, Math.abs(r.tvChandelierLong - bar.longStop));
      }
      if (r.tvChandelierShort !== undefined && bar.shortStop !== null) {
        compared++;
        maxErr = Math.max(maxErr, Math.abs(r.tvChandelierShort - bar.shortStop));
      }
      if (r.tvChandelierDir !== undefined) {
        compared++;
        if (r.tvChandelierDir !== bar.direction) mismatches++;
      }
    });
    reports.push({
      indicator: 'Chandelier Exit (everget)',
      referenceCandles: rows.length,
      comparedOutputs: compared,
      maxNumericalError: compared > 0 ? maxErr : null,
      mismatchedEvents: mismatches,
      status:
        compared === 0
          ? 'NOT_YET_VERIFIED'
          : maxErr <= tolerance && mismatches === 0
            ? 'PASS'
            : 'FAIL',
      details:
        compared === 0
          ? 'TRADINGVIEW_PARITY_NOT_VERIFIED: Reference CSV did not contain tvChandelierLong / tvChandelierDir columns.'
          : `Compared ${compared} Chandelier Exit bars.`,
    });
  }

  // 5. VCP-Minervini v2
  {
    let compared = 0;
    let maxErr = 0;
    let mismatches = 0;
    rows.forEach((r, i) => {
      const bar = vcp.series[i];
      if (!bar) return;
      if (r.tvVcpPivot !== undefined && bar.pivotHigh !== null) {
        compared++;
        maxErr = Math.max(maxErr, Math.abs(r.tvVcpPivot - bar.pivotHigh));
      }
      if (r.tvVcpCountdown !== undefined) {
        compared++;
        if (r.tvVcpCountdown !== bar.countdown) mismatches++;
      }
      if (r.tvVcpBreakout !== undefined) {
        compared++;
        if (r.tvVcpBreakout !== bar.breakoutNow) mismatches++;
      }
    });
    reports.push({
      indicator: 'VCP-Minervini v2',
      referenceCandles: rows.length,
      comparedOutputs: compared,
      maxNumericalError: compared > 0 ? maxErr : null,
      mismatchedEvents: mismatches,
      status:
        compared === 0
          ? 'NOT_YET_VERIFIED'
          : maxErr <= tolerance && mismatches === 0
            ? 'PASS'
            : 'FAIL',
      details:
        compared === 0
          ? 'TRADINGVIEW_PARITY_NOT_VERIFIED: Reference CSV did not contain tvVcpPivot / tvVcpCountdown columns.'
          : `Compared ${compared} VCP bars.`,
    });
  }

  return reports;
}
