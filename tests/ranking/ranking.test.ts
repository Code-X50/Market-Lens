import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_INDICATOR_CONFIG, DEFAULT_RANKING_CONFIG } from '../../server/database/db.ts';
import {
  classifyDirectionalOutcome,
  evaluateAndScoreStock,
  sortDirectionalRankings,
} from '../../server/quant/ranking/scorer.ts';
import { getNse30mSlotsForDate } from '../../server/quant/session30m.ts';
import type { BenchmarkCandle, Instrument, MarketCandle } from '../../server/types.ts';

function make30mCandles(symbol: string, count: number, slope: number): MarketCandle[] {
  const out: MarketCandle[] = [];
  const slots: Array<{ start: string; end: string; date: string; duration: number; isPartial: boolean }> = [];
  for (let d = 60; d >= 1 && slots.length < count; d--) {
    const dt = new Date(Date.UTC(2026, 11, 15) - d * 86_400_000);
    const dow = dt.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    const ymd = dt.toISOString().slice(0, 10);
    for (const s of getNse30mSlotsForDate(ymd, true)) {
      slots.push({
        start: s.candleStart,
        end: s.candleEnd,
        date: ymd,
        duration: s.durationMinutes,
        isPartial: s.isSessionPartial,
      });
      if (slots.length >= count) break;
    }
  }

  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    const base = Math.max(40, 200 + i * slope);
    out.push({
      instrumentId: `NSE:${symbol}`,
      symbol,
      exchange: 'NSE',
      timeframe: '30m',
      candleStart: s.start,
      candleEnd: s.end,
      durationMinutes: s.duration,
      isSessionPartial: s.isPartial,
      sessionDate: s.date,
      open: base,
      high: base * 1.014,
      low: base * 0.986,
      close: base * (slope >= 0 ? 1.006 : 0.994),
      volume: s.isPartial ? 100000 : 200000,
      source: 'TEST',
      adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      isFinal: true,
      fetchedAt: '2026-12-15T00:00:00Z',
    });
  }
  return out;
}

function makeInstrument(symbol: string, candles: MarketCandle[]): Instrument {
  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2] ?? last;
  return {
    id: `NSE:${symbol}`,
    symbol,
    companyName: `${symbol} Ltd`,
    exchange: 'NSE',
    isin: null,
    series: 'EQ',
    sector: 'IT',
    isNonEquity: false,
    listingStatus: 'ACTIVE',
    dataCoverageDays: 0,
    dataCoverage1h: 0,
    dataCoverage30m: candles.length,
    latestSessionDate: last.sessionDate,
    latest1hCandle: null,
    latest30mCandle: last.candleStart,
    latestClose: last.close,
    latest1hClose: null,
    latest30mClose: last.close,
    prevClose: prev.close,
    avgTradedValue20d: 100_000,
    primarySource: 'TEST',
  };
}

test('V4 Directional Classification: unrestricted full-precision comparison without hidden gates', () => {
  const rankConfig = { ...DEFAULT_RANKING_CONFIG, version: 1, updatedAt: '2026-12-15T00:00:00Z' };
  assert.equal(classifyDirectionalOutcome(35, 25, rankConfig, 1, 1), 'BULLISH');
  assert.equal(classifyDirectionalOutcome(20, 30, rankConfig, 1, 1), 'BEARISH');
  assert.equal(classifyDirectionalOutcome(25, 25, rankConfig, 1, 1), 'NEUTRAL');
  assert.equal(classifyDirectionalOutcome(50.0001, 50.0, rankConfig, 2, 2), 'BULLISH');
});

test('V4 30M Ranking Engine: partial-indicator normalization, Opportunity Quality Score, Research Levels & bearish shorting disclosure', () => {
  const indConfig = { ...DEFAULT_INDICATOR_CONFIG, version: 1, updatedAt: '2026-12-15T00:00:00Z' };
  const rankConfig = { ...DEFAULT_RANKING_CONFIG, version: 1, updatedAt: '2026-12-15T00:00:00Z' };

  assert.equal(rankConfig.minConfluenceScore, 0);
  assert.equal(rankConfig.minAlignedBidirectional, 0);
  assert.equal(rankConfig.minOpposingMargin, 0);
  assert.equal(rankConfig.liquidityFilters.enabled, false);

  const bullCandles = make30mCandles('BULL30M', 260, 0.7);
  const bearCandles = make30mCandles('BEAR30M', 260, -0.45);
  const benchCandles: BenchmarkCandle[] = bullCandles.map((c, i) => ({
    symbol: 'NIFTY50',
    exchange: 'NSE',
    timeframe: '30m',
    candleStart: c.candleStart,
    candleEnd: c.candleEnd,
    durationMinutes: c.durationMinutes,
    isSessionPartial: c.isSessionPartial,
    sessionDate: c.sessionDate,
    open: 24000,
    high: 24000,
    low: 24000,
    close: 24000 + i * 2,
    volume: 0,
    source: 'TEST',
    isFinal: true,
    fetchedAt: c.fetchedAt,
  }));

  const bullInst = makeInstrument('BULL30M', bullCandles);
  const bearInst = makeInstrument('BEAR30M', bearCandles);

  // Full 5/5 indicator coverage with matched 30m benchmark
  const fullBull = evaluateAndScoreStock(bullInst, bullCandles, benchCandles, indConfig, rankConfig, false, {
    expectedTimeframe: '30m',
  });
  assert.equal(fullBull.timeframe, '30m');
  assert.equal(fullBull.dataQualityStatus, 'COMPLETE');
  assert.equal(fullBull.availableStrategies, 5);
  assert.equal(fullBull.strategyCoverage, '5/5');
  assert.equal(fullBull.missingStrategies?.length, 0);
  assert.equal(fullBull.directionalClassification, 'BULLISH');
  assert.ok(fullBull.bullishScore !== null && fullBull.bullishScore > 0);
  assert.ok(typeof fullBull.opportunityScore === 'number' && fullBull.opportunityScore > 0);
  assert.ok(fullBull.opportunityBreakdown !== null && fullBull.opportunityBreakdown !== undefined);
  assert.ok(typeof fullBull.dataConfidence === 'number' && fullBull.dataConfidence > 0);
  assert.ok(fullBull.researchLevels !== null && fullBull.researchLevels !== undefined);
  assert.equal(fullBull.researchLevels.bearishCashEquityNote, null);

  // Missing benchmark -> V4 partial-indicator normalization ranks 4/5 available strategies with lower confidence & coverage penalty
  const partialBull = evaluateAndScoreStock(bullInst, bullCandles, [], indConfig, rankConfig, false, {
    expectedTimeframe: '30m',
  });
  assert.equal(partialBull.availableStrategies, 4);
  assert.equal(partialBull.strategyCoverage, '4/5');
  assert.ok(partialBull.missingStrategies?.includes('Mansfield RS'));
  assert.equal(partialBull.dataQualityClass, 'MISSING_BENCHMARK');
  assert.equal(partialBull.directionalClassification, 'BULLISH');
  assert.ok(partialBull.bullishScore !== null && partialBull.bullishScore > 0);
  assert.ok(typeof partialBull.opportunityScore === 'number' && typeof fullBull.opportunityScore === 'number');
  assert.ok((partialBull.dataConfidence ?? 0) < (fullBull.dataConfidence ?? 100));
  assert.ok(fullBull.opportunityScore > partialBull.opportunityScore);

  // Bearish stock produces BEARISH Research Levels with explicit NSE cash-equity overnight shorting notice
  const fullBear = evaluateAndScoreStock(bearInst, bearCandles, benchCandles, indConfig, rankConfig, false, {
    expectedTimeframe: '30m',
  });
  assert.equal(fullBear.directionalClassification, 'BEARISH');
  assert.ok(fullBear.bearishScore !== null && fullBear.bearishScore > 0);
  assert.ok(fullBear.researchLevels !== null && fullBear.researchLevels !== undefined);
  assert.ok(
    typeof fullBear.researchLevels.bearishCashEquityNote === 'string' &&
      fullBear.researchLevels.bearishCashEquityNote.toLowerCase().includes('nse cash')
  );

  // Insufficient bars (<25, no indicator computable) -> INCOMPLETE
  const tinyCandles = bullCandles.slice(0, 10);
  const tinyRes = evaluateAndScoreStock(bullInst, tinyCandles, benchCandles.slice(0, 10), indConfig, rankConfig, false, {
    expectedTimeframe: '30m',
  });
  assert.equal(tinyRes.directionalClassification, 'INCOMPLETE');
  assert.equal(tinyRes.availableStrategies, 0);

  // Rejects mixed 1h candle inside 30m dataset
  const mixed = bullCandles.map((c, idx) => (idx === 10 ? { ...c, timeframe: '1h' as const } : c));
  const mismatchRes = evaluateAndScoreStock(bullInst, mixed, benchCandles, indConfig, rankConfig, false, {
    expectedTimeframe: '30m',
  });
  assert.equal(mismatchRes.directionalClassification, 'INCOMPLETE');
  assert.ok((mismatchRes.exclusionReason ?? '').includes('Timeframe mismatch'));

  // Deterministic tie-breaker sort: full 5/5 outranks partial 4/5; identical scores sort alphabetically
  const sortedCoverage = sortDirectionalRankings([partialBull, fullBull], 'BULLISH');
  assert.equal(sortedCoverage[0].availableStrategies, 5);

  const cloneA = { ...fullBull, symbol: 'ZETA', opportunityScore: 65, bullishScore: 42, bearishScore: 20 };
  const cloneB = { ...fullBull, symbol: 'ALPHA', opportunityScore: 65, bullishScore: 42, bearishScore: 20 };
  const sortedTie = sortDirectionalRankings([cloneA, cloneB], 'BULLISH');
  assert.equal(sortedTie[0].symbol, 'ALPHA');
});
