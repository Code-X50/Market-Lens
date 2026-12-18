import type { DailyCandle } from '../types.ts';

export interface CandleValidationIssue {
  sessionDate: string;
  severity: 'ERROR' | 'WARNING';
  checkName: string;
  message: string;
}

export interface CandleValidationSummary {
  validCandles: DailyCandle[];
  issues: CandleValidationIssue[];
  duplicateDatesCount: number;
  invalidOhlcCount: number;
  corporateActionJumpsCount: number;
}

export function validateCandles(candles: DailyCandle[]): CandleValidationSummary {
  const seenKeys = new Set<string>();
  const lastBySymbol = new Map<string, DailyCandle>();
  const validCandles: DailyCandle[] = [];
  const issues: CandleValidationIssue[] = [];

  let duplicateDatesCount = 0;
  let invalidOhlcCount = 0;
  let corporateActionJumpsCount = 0;

  const sorted = [...candles].sort((a, b) => {
    const ka = a.candleStart ?? a.sessionDate;
    const kb = b.candleStart ?? b.sessionDate;
    return ka.localeCompare(kb);
  });

  for (const c of sorted) {
    const barKey = c.candleStart ?? c.sessionDate;
    const tf = c.timeframe ?? '1d';
    const validIdentity =
      Boolean(c.symbol) &&
      /^\d{4}-\d{2}-\d{2}$/.test(c.sessionDate) &&
      (tf !== '1h' || (Boolean(c.candleStart) && Number.isFinite(new Date(c.candleStart!).getTime())));

    if (!validIdentity) {
      invalidOhlcCount++;
      issues.push({
        sessionDate: barKey || 'UNKNOWN',
        severity: 'ERROR',
        checkName: 'IDENTITY_DATE',
        message: `Invalid symbol, session date, or 1H timestamp (${c.symbol} / ${barKey})`,
      });
      continue;
    }

    const uniqKey = `${c.symbol}:${tf}:${barKey}`;
    if (seenKeys.has(uniqKey)) {
      duplicateDatesCount++;
      issues.push({
        sessionDate: barKey,
        severity: 'WARNING',
        checkName: 'DUPLICATE_CANDLE',
        message: `Duplicate ${tf} candle skipped for ${c.symbol} at ${barKey}`,
      });
      continue;
    }

    const numsValid =
      Number.isFinite(c.open) &&
      Number.isFinite(c.high) &&
      Number.isFinite(c.low) &&
      Number.isFinite(c.close) &&
      Number.isFinite(c.volume) &&
      c.open > 0 &&
      c.high > 0 &&
      c.low > 0 &&
      c.close > 0 &&
      c.volume >= 0;

    if (!numsValid) {
      invalidOhlcCount++;
      issues.push({
        sessionDate: barKey,
        severity: 'ERROR',
        checkName: 'POSITIVE_FINITE_OHLCV',
        message: `Non-positive or non-finite OHLCV values at ${barKey}`,
      });
      continue;
    }

    const maxOcL = Math.max(c.open, c.close, c.low);
    const minOcH = Math.min(c.open, c.close, c.high);
    if (c.high < maxOcL - 1e-6 || c.low > minOcH + 1e-6) {
      invalidOhlcCount++;
      issues.push({
        sessionDate: barKey,
        severity: 'ERROR',
        checkName: 'OHLC_ENVELOPE',
        message: `OHLC hierarchy violated at ${barKey} (O:${c.open} H:${c.high} L:${c.low} C:${c.close})`,
      });
      continue;
    }

    const prev = lastBySymbol.get(c.symbol);
    if (prev) {
      const overnightRatio = c.close / prev.close;
      // Flag > 35% jump on raw series as potential unadjusted split/bonus discontinuity
      if (c.adjustmentMode === 'RAW' && (overnightRatio <= 0.65 || overnightRatio >= 1.55)) {
        corporateActionJumpsCount++;
        issues.push({
          sessionDate: barKey,
          severity: 'WARNING',
          checkName: 'CORPORATE_ACTION_DISCONTINUITY',
          message: `Large price change (${((overnightRatio - 1) * 100).toFixed(1)}%) on RAW series at ${barKey}; verify split/bonus adjustment.`,
        });
      }
    }

    seenKeys.add(uniqKey);
    lastBySymbol.set(c.symbol, c);
    validCandles.push(c);
  }

  return {
    validCandles,
    issues,
    duplicateDatesCount,
    invalidOhlcCount,
    corporateActionJumpsCount,
  };
}

export interface CrossProviderDiscrepancy {
  sessionDate: string;
  closeDiffPct: number;
  volumeDiffPct: number;
  quarantined: boolean;
  reason: string;
}

export function compareProviderCandles(
  primary: DailyCandle[],
  secondary: DailyCandle[],
  closeThresholdPct = 0.5,
  volumeThresholdPct = 5.0
): CrossProviderDiscrepancy[] {
  const secMap = new Map<string, DailyCandle>();
  for (const c of secondary) {
    secMap.set(c.candleStart ?? c.sessionDate, c);
  }

  const flags: CrossProviderDiscrepancy[] = [];
  for (const a of primary) {
    const key = a.candleStart ?? a.sessionDate;
    const b = secMap.get(key);
    if (!b) continue;
    // Compare only when symbol, timeframe, timestamp, and adjustment basis match
    if (
      a.symbol !== b.symbol ||
      (a.timeframe ?? '1d') !== (b.timeframe ?? '1d') ||
      a.adjustmentMode !== b.adjustmentMode
    ) {
      continue;
    }

    const closeDiffPct = (Math.abs(a.close - b.close) / Math.max(a.close, 1e-9)) * 100;
    const volumeDiffPct =
      a.volume === 0 && b.volume === 0
        ? 0
        : (Math.abs(a.volume - b.volume) / Math.max(a.volume, b.volume, 1)) * 100;

    if (closeDiffPct > closeThresholdPct || volumeDiffPct > volumeThresholdPct) {
      flags.push({
        sessionDate: key,
        closeDiffPct,
        volumeDiffPct,
        quarantined: closeDiffPct > closeThresholdPct,
        reason: `Close diff ${closeDiffPct.toFixed(2)}% (limit ${closeThresholdPct}%), Vol diff ${volumeDiffPct.toFixed(2)}% (limit ${volumeThresholdPct}%)`,
      });
    }
  }
  return flags;
}

