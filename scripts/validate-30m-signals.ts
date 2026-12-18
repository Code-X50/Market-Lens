/**
 * MarketLens V4 — Offline 30M Signal Validation Script (CLI only — never exposed in UI).
 *
 * Chronologically evaluates stored completed NSE 30M candles without lookahead bias:
 * - Forward 1-day (13 bars), 2-day (26 bars), and 3-day (39 bars) returns
 * - Top 5 / Top 10 / Top 20 directional hit rates, median returns, and max adverse excursion (MAE)
 * - Spearman rank correlation between Opportunity Quality Score and forward returns
 * - Illustrative Indian cash-equity transaction cost sensitivity (STT, brokerage, stamp, slippage)
 * - Chronological in-sample vs out-of-sample holdout split + Nifty 50 trend regime breakdown
 *
 * Usage:
 *   npx tsx scripts/validate-30m-signals.ts [--universe NIFTY_50] [--step 13] [--cost-bps 25]
 */
import 'dotenv/config';
import { MARKET_CONFIG } from '../server/config/market.ts';
import { getDb, getLatestIndicatorConfig, getLatestRankingConfig } from '../server/database/db.ts';
import { evaluateAndScoreStock } from '../server/quant/ranking/scorer.ts';
import type { BenchmarkCandle, Instrument, MarketCandle } from '../server/types.ts';
import { getUniverseInstrumentIds, syncStaticIndexMemberships } from '../server/universe/universes.ts';

interface ValidationObservation {
  candleStart: string;
  symbol: string;
  direction: 'BULLISH' | 'BEARISH';
  opportunityScore: number;
  confluenceScore: number;
  regime: 'BULL_MARKET' | 'BEAR_MARKET' | 'NEUTRAL_MARKET';
  ret1dPct: number;
  ret2dPct: number;
  ret3dPct: number;
  mae3dPct: number;
}

function median(vals: number[]): number | null {
  if (vals.length === 0) return null;
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function rankArray(values: number[]): number[] {
  const indexed = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Array<number>(values.length);
  for (let i = 0; i < indexed.length; ) {
    let j = i;
    while (j + 1 < indexed.length && indexed[j + 1].v === indexed[i].v) j++;
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[indexed[k].i] = avgRank;
    i = j + 1;
  }
  return ranks;
}

function spearmanCorrelation(xs: number[], ys: number[]): number | null {
  if (xs.length < 3 || xs.length !== ys.length) return null;
  const rx = rankArray(xs);
  const ry = rankArray(ys);
  const meanX = rx.reduce((a, b) => a + b, 0) / rx.length;
  const meanY = ry.reduce((a, b) => a + b, 0) / ry.length;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < rx.length; i++) {
    const dx = rx[i] - meanX;
    const dy = ry[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const denom = Math.sqrt(denX * denY);
  return denom > 0 ? num / denom : null;
}

function summarizeBucket(obs: ValidationObservation[], roundTripCostPct: number) {
  if (obs.length === 0) return null;
  const signed = (o: ValidationObservation, r: number) =>
    (o.direction === 'BULLISH' ? r : -r) - roundTripCostPct;
  const r1 = obs.map((o) => signed(o, o.ret1dPct));
  const r2 = obs.map((o) => signed(o, o.ret2dPct));
  const r3 = obs.map((o) => signed(o, o.ret3dPct));
  const mae = obs.map((o) => o.mae3dPct);
  const hit1d = (r1.filter((x) => x > 0).length / r1.length) * 100;
  const hit3d = (r3.filter((x) => x > 0).length / r3.length) * 100;
  return {
    count: obs.length,
    hitRate1dPct: Number(hit1d.toFixed(1)),
    hitRate3dPct: Number(hit3d.toFixed(1)),
    medianNet1dPct: Number((median(r1) ?? 0).toFixed(3)),
    medianNet2dPct: Number((median(r2) ?? 0).toFixed(3)),
    medianNet3dPct: Number((median(r3) ?? 0).toFixed(3)),
    medianMae3dPct: Number((median(mae) ?? 0).toFixed(3)),
    spearmanOppVs3d: spearmanCorrelation(
      obs.map((o) => o.opportunityScore),
      r3
    ),
  };
}

function main() {
  const args = process.argv.slice(2);
  const getArg = (flag: string, def: string) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : def;
  };

  const universeId = getArg('--universe', 'NIFTY_50');
  const stepBars = Math.max(1, Number(getArg('--step', '13'))); // Default: evaluate once per trading day (13 bars)
  const costBps = Math.max(0, Number(getArg('--cost-bps', '25'))); // Illustrative 25 bps round-trip cost
  const roundTripCostPct = costBps / 100;

  const db = getDb();
  syncStaticIndexMemberships(db);
  const indConfig = getLatestIndicatorConfig(db);
  const rankConfig = getLatestRankingConfig(db);

  const benchRows = db
    .prepare(
      `SELECT * FROM benchmark_market_candles WHERE symbol = 'NIFTY50' AND timeframe = '30m' ORDER BY candle_start ASC`
    )
    .all() as Array<Record<string, unknown>>;

  const benchCandles: BenchmarkCandle[] = benchRows.map((b) => ({
    symbol: String(b.symbol),
    exchange: String(b.exchange),
    timeframe: '30m',
    candleStart: String(b.candle_start),
    candleEnd: String(b.candle_end),
    durationMinutes: Number(b.duration_minutes),
    sessionDate: String(b.session_date),
    open: Number(b.open),
    high: Number(b.high),
    low: Number(b.low),
    close: Number(b.close),
    volume: Number(b.volume),
    source: String(b.source),
    isFinal: Boolean(b.is_final),
    fetchedAt: String(b.fetched_at),
  }));

  const instIds = getUniverseInstrumentIds(db, universeId);
  const minRequiredHistory = MARKET_CONFIG.minimumWarmupBars + 40; // 205 warmup + 39 forward bars

  const stockSeries = new Map<string, { inst: Instrument; candles: MarketCandle[] }>();
  for (const id of instIds) {
    const instRow = db.prepare(`SELECT * FROM instruments WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    if (!instRow || Number(instRow.is_non_equity) === 1) continue;

    const rows = db
      .prepare(
        `SELECT * FROM market_candles
         WHERE instrument_id = ? AND timeframe = '30m'
         ORDER BY candle_start ASC`
      )
      .all(id) as Array<Record<string, unknown>>;

    if (rows.length < minRequiredHistory) continue;

    const candles: MarketCandle[] = rows.map((r) => ({
      instrumentId: String(r.instrument_id),
      symbol: String(r.symbol),
      exchange: String(r.exchange),
      timeframe: '30m',
      candleStart: String(r.candle_start),
      candleEnd: String(r.candle_end),
      durationMinutes: Number(r.duration_minutes),
      sessionDate: String(r.session_date),
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Number(r.volume),
      source: String(r.source),
      adjustmentMode: String(r.adjustment_mode),
      isFinal: Boolean(r.is_final),
      fetchedAt: String(r.fetched_at),
    }));

    stockSeries.set(id, {
      inst: {
        id: String(instRow.id),
        symbol: String(instRow.symbol),
        companyName: String(instRow.company_name),
        exchange: 'NSE',
        isin: instRow.isin ? String(instRow.isin) : null,
        series: String(instRow.series),
        sector: instRow.sector ? String(instRow.sector) : null,
        isNonEquity: false,
        listingStatus: 'ACTIVE',
        dataCoverageDays: Number(instRow.data_coverage_days ?? 0),
        dataCoverage30m: candles.length,
        latestSessionDate: null,
        latest30mCandle: candles[candles.length - 1].candleStart,
        latestClose: candles[candles.length - 1].close,
        prevClose: null,
        avgTradedValue20d: null,
        primarySource: candles[candles.length - 1].source,
      },
      candles,
    });
  }

  if (stockSeries.size === 0) {
    console.log(
      JSON.stringify(
        {
          status: 'UNVALIDATED',
          reason: `Insufficient stored 30m history in universe ${universeId} (need >= ${minRequiredHistory} completed 30m bars per symbol for warmup + 3-day forward evaluation).`,
          universeId,
          eligibleSymbols: 0,
        },
        null,
        2
      )
    );
    return;
  }

  // Build sorted timeline of common timestamps
  const allObs: ValidationObservation[] = [];
  const top5Obs: ValidationObservation[] = [];
  const top10Obs: ValidationObservation[] = [];
  const top20Obs: ValidationObservation[] = [];

  // Map timestamp -> observations evaluated strictly up to t (zero lookahead)
  const byTimestamp = new Map<string, ValidationObservation[]>();

  for (const { inst, candles } of stockSeries.values()) {
    for (let t = MARKET_CONFIG.minimumWarmupBars; t + 39 < candles.length; t += stepBars) {
      const slice = candles.slice(0, t + 1);
      const cur = candles[t];
      const benchSlice = benchCandles.filter((b) => (b.candleStart ?? '') <= cur.candleStart);

      // Simple benchmark regime check using last 50 bars
      let regime: ValidationObservation['regime'] = 'NEUTRAL_MARKET';
      if (benchSlice.length >= 50) {
        const bClose = benchSlice[benchSlice.length - 1].close;
        const bSma50 =
          benchSlice.slice(-50).reduce((acc, b) => acc + b.close, 0) / 50;
        if (bClose > bSma50 * 1.005) regime = 'BULL_MARKET';
        else if (bClose < bSma50 * 0.995) regime = 'BEAR_MARKET';
      }

      const rec = evaluateAndScoreStock(inst, slice, benchSlice, indConfig, rankConfig, false, {
        expectedTimeframe: '30m',
      });
      if (
        (rec.directionalClassification !== 'BULLISH' && rec.directionalClassification !== 'BEARISH') ||
        rec.opportunityScore === null
      ) {
        continue;
      }

      const entry = cur.close;
      const ret1dPct = ((candles[t + 13].close - entry) / entry) * 100;
      const ret2dPct = ((candles[t + 26].close - entry) / entry) * 100;
      const ret3dPct = ((candles[t + 39].close - entry) / entry) * 100;

      // Max adverse excursion over next 3 trading days (39 bars)
      let mae3dPct = 0;
      for (let f = t + 1; f <= t + 39; f++) {
        const adverse =
          rec.directionalClassification === 'BULLISH'
            ? ((candles[f].low - entry) / entry) * 100
            : ((entry - candles[f].high) / entry) * 100;
        if (adverse < mae3dPct) mae3dPct = adverse;
      }

      const ob: ValidationObservation = {
        candleStart: cur.candleStart,
        symbol: inst.symbol,
        direction: rec.directionalClassification,
        opportunityScore: rec.opportunityScore ?? 0,
        confluenceScore:
          rec.directionalClassification === 'BULLISH'
            ? (rec.bullishScore ?? 0)
            : (rec.bearishScore ?? 0),
        regime,
        ret1dPct,
        ret2dPct,
        ret3dPct,
        mae3dPct,
      };
      allObs.push(ob);
      if (!byTimestamp.has(cur.candleStart)) byTimestamp.set(cur.candleStart, []);
      byTimestamp.get(cur.candleStart)!.push(ob);
    }
  }

  for (const list of byTimestamp.values()) {
    for (const dir of ['BULLISH', 'BEARISH'] as const) {
      const sorted = list
        .filter((o) => o.direction === dir)
        .sort((a, b) => b.opportunityScore - a.opportunityScore);
      top5Obs.push(...sorted.slice(0, 5));
      top10Obs.push(...sorted.slice(0, 10));
      top20Obs.push(...sorted.slice(0, 20));
    }
  }

  const sortedAll = [...allObs].sort((a, b) => a.candleStart.localeCompare(b.candleStart));
  const splitIdx = Math.floor(sortedAll.length * 0.7);
  const inSample = sortedAll.slice(0, splitIdx);
  const outOfSample = sortedAll.slice(splitIdx);

  const report = {
    status: sortedAll.length >= 20 ? 'COMPLETED_RESEARCH_VALIDATION' : 'INSUFFICIENT_SAMPLE',
    disclaimer:
      'Offline quantitative research validation only (not financial advice; includes illustrative round-trip Indian transaction costs).',
    config: {
      universeId,
      timeframe: '30m',
      eligibleSymbols: stockSeries.size,
      evaluationStepBars: stepBars,
      illustrativeRoundTripCostBps: costBps,
    },
    overall: summarizeBucket(sortedAll, roundTripCostPct),
    buckets: {
      top5: summarizeBucket(top5Obs, roundTripCostPct),
      top10: summarizeBucket(top10Obs, roundTripCostPct),
      top20: summarizeBucket(top20Obs, roundTripCostPct),
    },
    chronologicalSplit: {
      inSample70Pct: summarizeBucket(inSample, roundTripCostPct),
      holdout30Pct: summarizeBucket(outOfSample, roundTripCostPct),
    },
    byRegime: {
      bullMarket: summarizeBucket(
        sortedAll.filter((o) => o.regime === 'BULL_MARKET'),
        roundTripCostPct
      ),
      bearMarket: summarizeBucket(
        sortedAll.filter((o) => o.regime === 'BEAR_MARKET'),
        roundTripCostPct
      ),
      neutralMarket: summarizeBucket(
        sortedAll.filter((o) => o.regime === 'NEUTRAL_MARKET'),
        roundTripCostPct
      ),
    },
  };

  console.log(JSON.stringify(report, null, 2));
}

main();
