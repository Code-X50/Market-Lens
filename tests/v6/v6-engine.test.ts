/**
 * MarketLens V6 — Comprehensive Quantitative Engine, Freshness, Parity, Lifecycle,
 * Backtesting, and NSE:SUNDARMFIN Problem 1 Regression Test Suite
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createInMemoryDbForTests } from '../../server/database/db.ts';
import type { BenchmarkCandle, DailyCandle, MarketCandle } from '../../server/types.ts';
import {
  aggregate30mToDaily,
  aggregate30mToNse2h,
  aggregateBenchmarkDailyToWeekly,
  aggregateDailyToWeekly,
  getIsoTradingWeekKey,
} from '../../server/quant/sessionMTF.ts';
import { evaluateTimeframeFreshness } from '../../server/validation/freshness.ts';
import { DEFAULT_OAT_PARAMS, evaluateOatMinervini } from '../../server/quant/indicators/oatMinervini.ts';
import { DEFAULT_LUXALGO_SR_PARAMS, evaluateLuxAlgoSR } from '../../server/quant/indicators/luxalgoSR.ts';
import {
  evaluateChandelierExitV6,
  evaluateDailySwingProV6,
  evaluateMansfieldRsV6,
  evaluateVcpMinerviniV6,
} from '../../server/quant/indicators/v6Adapters.ts';
import { evaluatePositionLifecycle } from '../../server/quant/v6/lifecycle.ts';
import { evaluateV6StockDecision } from '../../server/quant/v6/decisionEngine.ts';
import { runV6MultiTimeframeScan } from '../../server/quant/v6/v6Scanner.ts';
import { runV6TradingViewParity } from '../../server/validation/v6ParityEngine.ts';
import { runV6ChronologicalBacktest } from '../../server/quant/v6/backtester.ts';

function generateSyntheticDaily(
  symbol: string,
  count: number,
  options?: { startPrice?: number; dailyDrift?: number; startDate?: string; volBase?: number }
): DailyCandle[] {
  const startPrice = options?.startPrice ?? 100;
  const drift = options?.dailyDrift ?? 0.0025;
  const volBase = options?.volBase ?? 150_000;
  const candles: DailyCandle[] = [];
  const d = new Date(options?.startDate ?? '2024-01-02T00:00:00Z');
  let price = startPrice;

  while (candles.length < count) {
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      const i = candles.length;
      const dateStr = d.toISOString().slice(0, 10);
      // Create gentle cyclical contractions for realistic VCP/S&R behavior
      const wave = Math.sin(i / 8) * 0.012;
      const open = price;
      const close = Math.max(10, price * (1 + drift + wave * 0.35));
      const range = Math.max(open, close) * (i > count - 15 ? 0.009 : 0.018);
      const high = Math.max(open, close) + range * 0.55;
      const low = Math.max(1, Math.min(open, close) - range * 0.45);
      const volume = Math.round(volBase * (i > count - 10 ? 0.6 : 1.0));
      candles.push({
        instrumentId: `NSE:${symbol}`,
        symbol,
        exchange: 'NSE',
        timeframe: '1d',
        candleStart: `${dateStr}T03:45:00.000Z`,
        candleEnd: `${dateStr}T10:00:00.000Z`,
        sessionDate: dateStr,
        open,
        high,
        low,
        close,
        volume,
        source: 'TEST_SYNTH',
        adjustmentMode: 'TRADINGVIEW_ADJUSTED',
        isFinal: true,
        fetchedAt: new Date().toISOString(),
      });
      price = close;
    }
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return candles;
}

function toBenchmarkDaily(candles: DailyCandle[], symbol = 'NIFTY500'): BenchmarkCandle[] {
  return candles.map((c) => ({
    symbol,
    exchange: 'NSE',
    timeframe: '1d',
    candleStart: c.candleStart,
    candleEnd: c.candleEnd,
    sessionDate: c.sessionDate,
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    volume: c.volume,
    source: 'TEST_SYNTH',
    isFinal: true,
    fetchedAt: c.fetchedAt,
  }));
}

function generate30mSessionBars(symbol: string, sessionDates: string[], startPrice = 500): MarketCandle[] {
  const istSlots: Array<[string, string, number]> = [
    ['09:15', '09:45', 30],
    ['09:45', '10:15', 30],
    ['10:15', '10:45', 30],
    ['10:45', '11:15', 30],
    ['11:15', '11:45', 30],
    ['11:45', '12:15', 30],
    ['12:15', '12:45', 30],
    ['12:45', '13:15', 30],
    ['13:15', '13:45', 30],
    ['13:45', '14:15', 30],
    ['14:15', '14:45', 30],
    ['14:45', '15:15', 30],
    ['15:15', '15:30', 15],
  ];
  const out: MarketCandle[] = [];
  let price = startPrice;
  for (const date of sessionDates) {
    for (const [st, en, dur] of istSlots) {
      const startIso = new Date(`${date}T${st}:00+05:30`).toISOString();
      const endIso = new Date(`${date}T${en}:00+05:30`).toISOString();
      const open = price;
      const close = open * 1.001;
      out.push({
        instrumentId: `NSE:${symbol}`,
        symbol,
        exchange: 'NSE',
        timeframe: '30m',
        candleStart: startIso,
        candleEnd: endIso,
        durationMinutes: dur,
        sessionDate: date,
        open,
        high: close * 1.003,
        low: open * 0.997,
        close,
        volume: 10_000,
        source: 'TEST_SYNTH',
        adjustmentMode: 'TRADINGVIEW_ADJUSTED',
        isFinal: true,
        fetchedAt: endIso,
      });
      price = close;
    }
  }
  return out;
}

describe('MarketLens V6 — Data Aggregation & Authoritative Freshness', () => {
  it('aggregates 13 NSE 30m bars into 4 canonical NSE 2H slots (incl. 15:15-15:30 partial) and 1 Daily bar', () => {
    const bars30m = generate30mSessionBars('SUNDARMFIN', ['2026-12-16', '2026-12-17'], 4500);
    const { candles: bars2h } = aggregate30mToNse2h(bars30m, {
      nowMs: Date.parse('2026-12-17T16:00:00+05:30'),
    });
    assert.equal(bars2h.length, 8, '2 trading days * 4 NSE 2H slots = 8 bars');
    assert.equal(bars2h[3].durationMinutes, 15, '4th slot (15:15-15:30 IST) has 15m duration');
    assert.equal(bars2h[3].isSessionPartial, true);

    const daily = aggregate30mToDaily(bars30m);
    assert.equal(daily.length, 2);
    assert.equal(daily[0].sessionDate, '2026-12-16');
    assert.equal(daily[1].sessionDate, '2026-12-17');
  });

  it('aggregates daily bars into ISO weekly candles preserving open/high/low/close/volume', () => {
    const daily = generateSyntheticDaily('TESTW', 350, { startDate: '2025-01-01T00:00:00Z' });
    const weekly = aggregateDailyToWeekly(daily);
    assert.ok(weekly.length >= 65, `Expected >= 65 weekly bars, got ${weekly.length}`);
    assert.equal(weekly[0].timeframe, '1w');
    const firstWeekKey = getIsoTradingWeekKey(daily[0].sessionDate).isoWeekId;
    const sameWeekDays = daily.filter((c) => getIsoTradingWeekKey(c.sessionDate).isoWeekId === firstWeekKey);
    assert.equal(weekly[0].open, sameWeekDays[0].open);
    assert.equal(weekly[0].close, sameWeekDays[sameWeekDays.length - 1].close);
  });

  it('Problem 1 Regression (NSE:SUNDARMFIN): detects stale Dec 16 data on Dec 17 afternoon and NEVER marks it FRESH', () => {
    // Dec 17, 2026 at 14:30 IST (09:00 UTC) -> expected completed 30m candle is 13:45-14:15 IST on Dec 17
    const dec17Afternoon = new Date('2026-12-17T14:30:00+05:30');
    const staleBars30m = generate30mSessionBars('SUNDARMFIN', ['2026-12-14', '2026-12-15', '2026-12-16'], 4500);
    const lastBar = staleBars30m[staleBars30m.length - 1];
    const freshness = evaluateTimeframeFreshness({
      timeframe: '30m',
      actualCandleStart: lastBar.candleStart,
      actualSessionDate: lastBar.sessionDate,
      barCount: staleBars30m.length,
      requiredMinBars: 25,
      now: dec17Afternoon,
      provider: 'YAHOO',
    });

    assert.equal(freshness.status, 'STALE', 'Dec 16 bars evaluated on Dec 17 14:30 IST MUST be STALE');
    assert.ok(freshness.lagTradingSlots >= 2, `Expected >= 2 lag slots, got ${freshness.lagTradingSlots}`);
  });
});

describe('MarketLens V6 — All 6 Active Indicators (Exact & Enhanced Modes, Zero Squeeze Momentum)', () => {
  const stockDaily = generateSyntheticDaily('LEADER', 320, { startPrice: 200, dailyDrift: 0.0022 });
  const benchDaily = toBenchmarkDaily(
    generateSyntheticDaily('NIFTY500', 320, { startPrice: 20000, dailyDrift: 0.0008 }),
    'NIFTY500'
  );
  const stockWeekly = aggregateDailyToWeekly(stockDaily);
  const benchWeekly = aggregateBenchmarkDailyToWeekly(benchDaily);

  it('evaluates Daily Swing Trader PRO v3.2 with explicit metrics and attributions', () => {
    const out = evaluateDailySwingProV6(stockDaily, { mode: 'EXACT_SOURCE', timeframe: '1d' });
    assert.equal(out.result.isValid, true);
    assert.equal(out.result.moduleCode, 'DSP');
    assert.ok(out.result.licenseNote.includes('MPL-2.0'));
    assert.ok(typeof out.result.metrics.ema10 === 'number');
    assert.ok(typeof out.result.metrics.sma200 === 'number');
    assert.ok(typeof out.result.metrics.rsi14 === 'number');
  });

  it('evaluates OAT Minervini PRO v5 in both EXACT_SOURCE and ENHANCED modes', () => {
    const exact = evaluateOatMinervini(stockDaily, benchDaily, DEFAULT_OAT_PARAMS, {
      mode: 'EXACT_SOURCE',
      expectedTimeframe: '1d',
    });
    const enh = evaluateOatMinervini(stockDaily, benchDaily, DEFAULT_OAT_PARAMS, {
      mode: 'ENHANCED_MULTI_TIMEFRAME',
      expectedTimeframe: '1d',
    });
    assert.equal(exact.result.isValid, true);
    assert.equal(enh.result.isValid, true);
    assert.equal(exact.result.moduleCode, 'OAT');
    assert.ok(typeof enh.result.metrics.trendScore === 'number');
    assert.ok(typeof enh.result.metrics.setupScore === 'number');
  });

  it('evaluates LuxAlgo S&R Signals MTF with confirmed non-backdated structural zones', () => {
    const out = evaluateLuxAlgoSR(stockDaily, DEFAULT_LUXALGO_SR_PARAMS, {
      mode: 'ENHANCED_MULTI_TIMEFRAME',
      expectedTimeframe: '1d',
    });
    assert.equal(out.result.isValid, true);
    assert.equal(out.result.moduleCode, 'SR');
    assert.ok(out.zones.length > 0, 'Should detect structural support/resistance zones');
    for (const z of out.zones) {
      assert.ok(
        z.confirmationTimestamp >= z.originTimestamp,
        'Zone confirmation timestamp must never precede origin pivot timestamp'
      );
    }
  });

  it('evaluates Mansfield Relative Strength (stageanalysis 52-week original weekly formula)', () => {
    const out = evaluateMansfieldRsV6(stockWeekly, benchWeekly, {
      mode: 'EXACT_SOURCE',
      timeframe: '1w',
      benchmarkSymbol: 'NIFTY500',
      smoothingLength: 52,
    });
    assert.equal(out.result.isValid, true);
    assert.equal(out.result.moduleCode, 'MRS');
    assert.ok(typeof out.result.metrics.mansfieldRs === 'number');
    // Stock outperformed benchmark (0.22%/day vs 0.08%/day), so Mansfield RS > 0
    assert.ok((out.result.metrics.mansfieldRs as number) > 0, 'Outperforming stock must have positive weekly MRS');
  });

  it('evaluates Chandelier Exit (everget) with persistent state export', () => {
    const out = evaluateChandelierExitV6(stockDaily, { mode: 'ENHANCED_MULTI_TIMEFRAME', timeframe: '1d' });
    assert.equal(out.result.isValid, true);
    assert.equal(out.result.moduleCode, 'CE');
    assert.ok(out.persistedState !== null);
    assert.ok(out.persistedState!.direction === 1 || out.persistedState!.direction === -1);
  });

  it('evaluates VCP-Minervini v2 in EXACT_SOURCE vs ENHANCED (frozen prior pivot) and keeps absence strictly NEUTRAL', () => {
    const exact = evaluateVcpMinerviniV6(stockDaily, { mode: 'EXACT_SOURCE', timeframe: '1d' });
    const enh = evaluateVcpMinerviniV6(stockDaily, { mode: 'ENHANCED_MULTI_TIMEFRAME', timeframe: '1d' });
    assert.equal(exact.result.isValid, true);
    assert.equal(enh.result.isValid, true);
    assert.equal(enh.result.metrics.frozenPriorPivot, true);
    assert.notEqual(enh.result.trendState, 'BEARISH', 'VCP-Minervini v2 must NEVER emit BEARISH');
  });
});

describe('MarketLens V6 — Staged Decision Engine, Lifecycle & Zero Double-Counting', () => {
  it('quarantines STALE data into STALE_DATA and never emits BUY_CANDIDATE', () => {
    const db = createInMemoryDbForTests();
    const now = new Date('2026-12-17T14:30:00+05:30');
    const stale30m = generate30mSessionBars('SUNDARMFIN', ['2026-12-15', '2026-12-16'], 4500);
    const staleDaily = generateSyntheticDaily('SUNDARMFIN', 280, { startDate: '2025-10-01T00:00:00Z' }).filter(
      (c) => c.sessionDate <= '2026-12-16'
    );
    const benchDaily = toBenchmarkDaily(
      generateSyntheticDaily('NIFTY500', 280, { startDate: '2025-10-01T00:00:00Z' }),
      'NIFTY500'
    );

    db.prepare(
      `INSERT OR IGNORE INTO instruments (id, symbol, company_name, exchange, series, is_non_equity, listing_status, updated_at)
       VALUES ('NSE:SUNDARMFIN', 'SUNDARMFIN', 'Sundaram Finance Ltd', 'NSE', 'EQ', 0, 'ACTIVE', ?)`
    ).run(now.toISOString());

    const ins30 = db.prepare(`
      INSERT INTO market_candles (instrument_id, symbol, exchange, timeframe, candle_start, candle_end, session_date,
        duration_minutes, open, high, low, close, volume, source, adjustment_mode, is_final, fetched_at)
      VALUES (?, ?, 'NSE', '30m', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'YAHOO', 'TRADINGVIEW_ADJUSTED', 1, ?)
    `);
    for (const c of stale30m) {
      ins30.run(
        c.instrumentId,
        c.symbol,
        c.candleStart,
        c.candleEnd,
        c.sessionDate,
        c.durationMinutes ?? 30,
        c.open,
        c.high,
        c.low,
        c.close,
        c.volume,
        c.fetchedAt
      );
    }
    const ins1d = db.prepare(`
      INSERT INTO daily_candles (instrument_id, symbol, exchange, session_date, open, high, low, close, volume, source, adjustment_mode, is_final, fetched_at)
      VALUES (?, ?, 'NSE', ?, ?, ?, ?, ?, ?, 'YAHOO', 'TRADINGVIEW_ADJUSTED', 1, ?)
    `);
    for (const c of staleDaily) {
      ins1d.run(c.instrumentId, c.symbol, c.sessionDate, c.open, c.high, c.low, c.close, c.volume, c.fetchedAt);
    }
    const insB = db.prepare(`
      INSERT INTO benchmark_candles (symbol, exchange, session_date, open, high, low, close, volume, source, is_final, fetched_at)
      VALUES ('NIFTY500', 'NSE', ?, ?, ?, ?, ?, ?, 'YAHOO', 1, ?)
    `);
    for (const b of benchDaily) {
      insB.run(b.sessionDate, b.open, b.high, b.low, b.close, b.volume, b.fetchedAt);
    }

    const summary = runV6MultiTimeframeScan(db, {
      symbols: ['SUNDARMFIN'],
      now,
      isHistoricalSnapshot: false,
    });

    assert.equal(summary.totalInstruments, 1);
    assert.equal(summary.staleCount, 1, 'SUNDARMFIN with Dec 16 data on Dec 17 MUST increment staleCount');
    const rec = summary.records[0];
    assert.equal(rec.classification, 'STALE_DATA');
    assert.equal(rec.scoreComponents.length, 6, 'Must have 6 non-double-counted score groups');
    const maxTotal = rec.scoreComponents.reduce((a, c) => a + c.maxScore, 0);
    assert.equal(maxTotal, 100);
    // Verify Squeeze Momentum is completely absent
    assert.equal('squeeze' in rec.modules, false, 'Squeeze Momentum must be completely removed from V6 modules');
  });

  it('transitions a stopped-out active position to EXIT -> CLOSED and never resurfaces as active BUY', () => {
    const dummyRes = (id: 'DAILY_SWING_PRO' | 'CHANDELIER_EXIT' | 'VCP_MINERVINI' | 'LUXALGO_SR', freshEvent: string | null) => ({
      indicatorId: id,
      moduleCode: id === 'DAILY_SWING_PRO' ? 'DSP' as const : id === 'CHANDELIER_EXIT' ? 'CE' as const : id === 'VCP_MINERVINI' ? 'VCP' as const : 'SR' as const,
      sourceVersion: 'test',
      licenseNote: 'test',
      calculationMode: 'ENHANCED_MULTI_TIMEFRAME' as const,
      timeframe: '1d' as const,
      candleStart: '2026-12-17T03:45:00.000Z',
      candleEnd: '2026-12-17T10:00:00.000Z',
      dataAvailableAt: null,
      calculatedAt: new Date().toISOString(),
      confirmedCandle: true,
      isValid: true,
      trendState: 'BULLISH' as const,
      momentumState: null,
      setupState: null,
      freshEvent,
      eventTimestamp: null,
      confirmationTimestamp: null,
      activeTradeState: null,
      lastHistoricalSignal: null,
      lastExitEvent: null,
      signalAge: null,
      dataQuality: 'FRESH',
      shortLabel: 'test',
      metrics: {},
      conditions: [],
      reasons: [],
      blockingConditions: [],
      knownLimitations: [],
    });

    const out = evaluatePositionLifecycle({
      symbol: 'SUNDARMFIN',
      instrumentId: 'NSE:SUNDARMFIN',
      evaluatedAt: '2026-12-17T10:00:00.000Z',
      latestPrice: 4410,
      latestLow: 4380,
      latestHigh: 4460,
      latestCandleStart: '2026-12-17T03:45:00.000Z',
      setupCategory: 'VCP_BREAKOUT',
      isDataFresh: true,
      isSetupArmed: false,
      hasFreshValidEntry: false,
      riskPlan: {
        proposedEntry: 4410,
        initialStop: 4390,
        trailingStop: 4400,
        riskPerShare: 20,
        riskPct: 0.45,
        mechanicalTarget2R: 4450,
        nearestOverheadResistance: null,
        nearestUnderlyingSupport: null,
        availableUpsidePct: null,
        realisticRewardRisk: 2,
        structuralInvalidationLevel: 4390,
        extensionFromEma21Atr: 0.5,
        extensionFromPivotPct: 1,
        isRiskValid: true,
        rejectionReasons: [],
      },
      dspDaily: dummyRes('DAILY_SWING_PRO', 'LONG_STOP'),
      ce2h: dummyRes('CHANDELIER_EXIT', null),
      vcpDaily: dummyRes('VCP_MINERVINI', null),
      sr2h: dummyRes('LUXALGO_SR', null),
      existingPosition: {
        id: 'pos_1',
        symbol: 'SUNDARMFIN',
        instrumentId: 'NSE:SUNDARMFIN',
        strategySetup: 'VCP_BREAKOUT',
        engineVersion: 'v6.0-mtf',
        status: 'ACTIVE_POSITION',
        entrySignalTime: '2026-12-15T03:45:00.000Z',
        assumedExecutionTime: '2026-12-16T03:45:00.000Z',
        assumedEntryPrice: 4500,
        initialStop: 4420,
        initialRisk: 80,
        targetPrice: 4660,
        trailingStop: 4420,
        lastEvaluationTime: '2026-12-16T10:00:00.000Z',
        exitReason: null,
        exitTime: null,
        exitPrice: null,
        realizedRMultiple: null,
        notes: null,
      },
    });

    assert.equal(out.positionState, 'EXIT');
    assert.equal(out.position?.status, 'CLOSED');
    assert.ok(out.exitReasons.length > 0);
  });
});

describe('MarketLens V6 — TradingView Parity Engine & Chronological Backtester', () => {
  it('detects CONFIGURATION_MISMATCH before comparing numbers and passes identical synthetic Chandelier export', () => {
    const mis = runV6TradingViewParity({
      meta: {
        symbol: 'SUNDARMFIN',
        timeframe: '2h',
        expectedTimeframe: '1d',
        indicatorId: 'CHANDELIER_EXIT',
        calculationMode: 'EXACT_SOURCE',
      },
      tvCsvContent: 'time,open,high,low,close,volume\n2026-12-16,100,102,99,101,1000',
    });
    assert.equal(mis.status, 'CONFIGURATION_MISMATCH');

    // Build exact self-consistent CSV from Chandelier Exit output to verify PASS path
    const candles = generateSyntheticDaily('PARITYTEST', 60, { startPrice: 200 });
    const ce = evaluateChandelierExitV6(candles, { mode: 'EXACT_SOURCE', timeframe: '1d' });
    const lines = ['time,open,high,low,close,volume,long_stop,short_stop,direction'];
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      const s = ce.series[i];
      lines.push(
        `${c.sessionDate},${c.open},${c.high},${c.low},${c.close},${c.volume},${s.longStop ?? ''},${s.shortStop ?? ''},${s.direction}`
      );
    }

    const passReport = runV6TradingViewParity({
      meta: {
        symbol: 'PARITYTEST',
        timeframe: '1d',
        expectedTimeframe: '1d',
        indicatorId: 'CHANDELIER_EXIT',
        calculationMode: 'EXACT_SOURCE',
        expectedCalculationMode: 'EXACT_SOURCE',
      },
      tvCsvContent: lines.join('\n'),
      localCandles: candles,
    });
    assert.equal(passReport.status, 'PASS');
    assert.equal(passReport.mismatchedEvents, 0);
    assert.ok(passReport.comparedOutputs > 50);
  });

  it('runs chronological Profile A/B/C/D backtest with Train/Validation/Test splits and ablation report', () => {
    const db = createInMemoryDbForTests();
    const daily = generateSyntheticDaily('BTTEST', 340, { startPrice: 150, dailyDrift: 0.002 });
    const bench = toBenchmarkDaily(
      generateSyntheticDaily('NIFTY500', 340, { startPrice: 20000, dailyDrift: 0.0005 }),
      'NIFTY500'
    );

    const ins1d = db.prepare(`
      INSERT INTO daily_candles (instrument_id, symbol, exchange, session_date, open, high, low, close, volume, source, adjustment_mode, is_final, fetched_at)
      VALUES (?, ?, 'NSE', ?, ?, ?, ?, ?, ?, 'TEST', 'TRADINGVIEW_ADJUSTED', 1, ?)
    `);
    for (const c of daily) {
      ins1d.run(c.instrumentId, c.symbol, c.sessionDate, c.open, c.high, c.low, c.close, c.volume, c.fetchedAt);
    }
    const insB = db.prepare(`
      INSERT INTO benchmark_candles (symbol, exchange, session_date, open, high, low, close, volume, source, is_final, fetched_at)
      VALUES ('NIFTY500', 'NSE', ?, ?, ?, ?, ?, ?, 'TEST', 1, ?)
    `);
    for (const b of bench) {
      insB.run(b.sessionDate, b.open, b.high, b.low, b.close, b.volume, b.fetchedAt);
    }

    const report = runV6ChronologicalBacktest(db, {
      symbols: ['BTTEST'],
      persistRun: true,
    });
    assert.equal(report.symbolsEvaluated, 1);
    assert.equal(report.profiles.length, 4);
    assert.ok(report.disclosures.some((d) => /survivorship/i.test(d)));
  });
});
