import type { DailyCandle } from '../../types.ts';

export interface ForwardOutcomeRow {
  symbol: string;
  signalDate: string;
  score: number;
  bucket: string;
  ret3d: number | null;
  ret5d: number | null;
  ret10d: number | null;
  ret15d: number | null;
  ret20d: number | null;
  mae20d: number | null;
  mfe20d: number | null;
}

export interface RankingAccuracyReport {
  sampleSize: number;
  horizons: Array<{
    horizonDays: number;
    avgReturnPct: number;
    medianReturnPct: number;
    winRatePct: number;
    precisionTop5Pct: number;
    precisionTop10Pct: number;
    rankCorrelationSpearman: number | null;
  }>;
  avgMaePct: number;
  avgMfePct: number;
  byScoreBucket: Array<{
    bucket: string;
    count: number;
    avg10dReturnPct: number;
    winRate10dPct: number;
  }>;
  note: string;
}

function median(nums: number[]): number {
  if (nums.length === 0) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function spearman(xs: number[], ys: number[]): number | null {
  if (xs.length < 3 || xs.length !== ys.length) return null;
  const rank = (arr: number[]) => {
    const indexed = arr.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
    const out = new Array(arr.length);
    for (let i = 0; i < indexed.length; i++) {
      out[indexed[i].i] = i + 1;
    }
    return out;
  };
  const rx = rank(xs);
  const ry = rank(ys);
  const n = xs.length;
  const meanX = (n + 1) / 2;
  const meanY = (n + 1) / 2;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = rx[i] - meanX;
    const dy = ry[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const den = Math.sqrt(denX * denY);
  return den === 0 ? null : num / den;
}

export function computeForwardOutcomes(
  entries: Array<{ symbol: string; signalDate: string; score: number }>,
  candlesBySymbol: Map<string, DailyCandle[]>,
  costRoundTripPct = 0.0025
): RankingAccuracyReport {
  const rows: ForwardOutcomeRow[] = [];

  for (const e of entries) {
    const candles = candlesBySymbol.get(e.symbol);
    if (!candles) continue;
    const idx = candles.findIndex((c) => c.sessionDate === e.signalDate);
    if (idx < 0 || idx + 1 >= candles.length) continue;

    // Realistic execution entry at next session's open
    const entryOpen = candles[idx + 1].open;
    if (entryOpen <= 0) continue;

    const fwd = (days: number): number | null => {
      const targetIdx = idx + days;
      if (targetIdx >= candles.length) return null;
      const gross = (candles[targetIdx].close - entryOpen) / entryOpen;
      return (gross - costRoundTripPct) * 100;
    };

    let minLow = Infinity;
    let maxHigh = -Infinity;
    const endIdx = Math.min(idx + 20, candles.length - 1);
    for (let j = idx + 1; j <= endIdx; j++) {
      if (candles[j].low < minLow) minLow = candles[j].low;
      if (candles[j].high > maxHigh) maxHigh = candles[j].high;
    }

    const bucket =
      e.score >= 90
        ? '90-100'
        : e.score >= 80
          ? '80-89.99'
          : e.score >= 65
            ? '65-79.99'
            : e.score >= 50
              ? '50-64.99'
              : '<50';

    rows.push({
      symbol: e.symbol,
      signalDate: e.signalDate,
      score: e.score,
      bucket,
      ret3d: fwd(3),
      ret5d: fwd(5),
      ret10d: fwd(10),
      ret15d: fwd(15),
      ret20d: fwd(20),
      mae20d: Number.isFinite(minLow) ? ((minLow - entryOpen) / entryOpen) * 100 : null,
      mfe20d: Number.isFinite(maxHigh) ? ((maxHigh - entryOpen) / entryOpen) * 100 : null,
    });
  }

  const horizonDaysList = [3, 5, 10, 15, 20] as const;
  const horizons = horizonDaysList.map((h) => {
    const key = (`ret${h}d` as keyof ForwardOutcomeRow);
    const valid = rows
      .map((r) => ({ score: r.score, ret: r[key] as number | null }))
      .filter((r): r is { score: number; ret: number } => r.ret !== null);

    const rets = valid.map((v) => v.ret);
    const sortedByScore = [...valid].sort((a, b) => b.score - a.score);
    const top5 = sortedByScore.slice(0, 5);
    const top10 = sortedByScore.slice(0, 10);

    return {
      horizonDays: h,
      avgReturnPct: rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : 0,
      medianReturnPct: median(rets),
      winRatePct: rets.length ? (rets.filter((x) => x > 0).length / rets.length) * 100 : 0,
      precisionTop5Pct: top5.length
        ? (top5.filter((x) => x.ret > 0).length / top5.length) * 100
        : 0,
      precisionTop10Pct: top10.length
        ? (top10.filter((x) => x.ret > 0).length / top10.length) * 100
        : 0,
      rankCorrelationSpearman: spearman(
        valid.map((v) => v.score),
        valid.map((v) => v.ret)
      ),
    };
  });

  const maes = rows.map((r) => r.mae20d).filter((x): x is number => x !== null);
  const mfes = rows.map((r) => r.mfe20d).filter((x): x is number => x !== null);

  const buckets = ['90-100', '80-89.99', '65-79.99', '50-64.99', '<50'];
  const byScoreBucket = buckets.map((b) => {
    const matching = rows.filter((r) => r.bucket === b && r.ret10d !== null);
    const rets = matching.map((m) => m.ret10d as number);
    return {
      bucket: b,
      count: matching.length,
      avg10dReturnPct: rets.length ? rets.reduce((a, c) => a + c, 0) / rets.length : 0,
      winRate10dPct: rets.length ? (rets.filter((x) => x > 0).length / rets.length) * 100 : 0,
    };
  });

  return {
    sampleSize: rows.length,
    horizons,
    avgMaePct: maes.length ? maes.reduce((a, b) => a + b, 0) / maes.length : 0,
    avgMfePct: mfes.length ? mfes.reduce((a, b) => a + b, 0) / mfes.length : 0,
    byScoreBucket,
    note: 'Forward returns assume next-session open execution less round-trip transaction costs.',
  };
}
