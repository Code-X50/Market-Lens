import test from 'node:test';
import assert from 'node:assert/strict';
import {
  atr,
  crossover,
  crossunder,
  ema,
  highest,
  linreg,
  lowest,
  nz,
  rma,
  rsi,
  sma,
  stdev,
  supertrend,
  trueRange,
} from '../../server/quant/primitives/pine.ts';
import { evaluateDailySwingPro } from '../../server/quant/indicators/dailySwingPro.ts';
import { evaluateMansfieldRS } from '../../server/quant/indicators/mansfieldRS.ts';
import { evaluateSqueezeMomentum } from '../../server/quant/indicators/squeezeMomentum.ts';
import { evaluateChandelierExit } from '../../server/quant/indicators/chandelierExit.ts';
import { evaluateVcpMinervini } from '../../server/quant/indicators/vcpMinervini.ts';
import { DEFAULT_INDICATOR_CONFIG } from '../../server/database/db.ts';
import { getNse30mSlotsForDate } from '../../server/quant/session30m.ts';
import type { BenchmarkCandle, MarketCandle } from '../../server/types.ts';

function make30mCandles(count: number, fn: (i: number) => Partial<MarketCandle>): MarketCandle[] {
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
    const base = 100 + i * 0.35;
    const p = fn(i);
    out.push({
      instrumentId: 'NSE:TEST',
      symbol: 'TEST',
      exchange: 'NSE',
      timeframe: p.timeframe ?? '30m',
      candleStart: s.start,
      candleEnd: s.end,
      durationMinutes: s.duration,
      isSessionPartial: s.isPartial,
      sessionDate: s.date,
      open: p.open ?? base,
      high: p.high ?? base + 1.8,
      low: p.low ?? base - 1.8,
      close: p.close ?? base + 0.4,
      volume: p.volume ?? 100000,
      source: 'TEST',
      adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      isFinal: true,
      fetchedAt: '2026-12-15T00:00:00Z',
    });
  }
  return out;
}

test('Pine primitives: SMA, EMA, RMA, STDEV, LINREG, crossover/crossunder, nz', () => {
  assert.equal(nz(null, 5), 5);
  assert.equal(nz(0, 5), 0);

  const s = sma([10, 20, 30, 40], 2);
  assert.deepEqual(s, [null, 15, 25, 35]);

  const e = ema([10, 20, 30, 40], 3);
  assert.equal(e[2], 20);
  assert.equal(e[3], 30);

  const r = rma([10, 20, 30, 40], 3);
  assert.ok(Math.abs((r[3] as number) - 26.666666666666668) < 1e-10);

  const sd = stdev([2, 4, 4, 4, 5, 5, 7, 9], 8);
  assert.ok(Math.abs((sd[7] as number) - 2.0) < 1e-12);

  const lr = linreg([10, 20, 30, 40], 4, 0);
  assert.ok(Math.abs((lr[3] as number) - 40) < 1e-12);

  assert.equal(crossover([1, 2], [2, 1], 1), true);
  assert.equal(crossunder([2, 1], [1, 2], 1), true);
  assert.deepEqual(highest([1, 5, 3, 2], 2), [null, 5, 5, 3]);
  assert.deepEqual(lowest([4, 1, 3, 2], 2), [null, 1, 1, 2]);
});

test('Pine primitives: Wilder ATR vs SMA(TR), RSI, and SuperTrend direction convention', () => {
  const candles = make30mCandles(30, (i) => ({
    open: 100 + i,
    high: 103 + i,
    low: 98 + i,
    close: 102 + i,
  }));
  const h = candles.map((c) => c.high);
  const l = candles.map((c) => c.low);
  const c = candles.map((x) => x.close);

  const tr = trueRange(h, l, c, true);
  const atrWilder = atr(h, l, c, 14);
  const trSma = sma(tr, 14);
  assert.ok(atrWilder[13] !== null);
  assert.equal(atrWilder[13], trSma[13]);

  const rsiVals = rsi(c, 14);
  assert.equal(rsiVals[29], 100);

  const st = supertrend(h, l, c, 3.0, 10);
  assert.equal(st.direction[29], -1);
});

test('Swing Trader PRO — 30M Adaptation: attribution, 30M validation, zero-range handling, and strict timeframe isolation', () => {
  const candles = make30mCandles(260, (i) => {
    if (i === 230) {
      return { open: 180, high: 180, low: 180, close: 180, volume: 0 };
    }
    if (i === 259) {
      return { open: 192, high: 204, low: 191.5, close: 203.5, volume: 350000 };
    }
    const base = 100 + i * 0.35;
    return { open: base, high: base + 1.5, low: base - 1.5, close: base + 0.35, volume: 100000 };
  });

  const out = evaluateDailySwingPro(candles, DEFAULT_INDICATOR_CONFIG.dailySwing, {
    expectedTimeframe: '30m',
  });
  assert.equal(out.evaluation.isValid, true);
  assert.equal(out.evaluation.timeframe, '30m');
  assert.ok(out.evaluation.sourceVersion.includes('jcking48'));
  assert.ok(out.evaluation.sourceVersion.includes('30M Adaptation'));
  assert.equal(out.evaluation.values.bullTrend, true);
  assert.equal(out.series[230].rvol, 0);

  // Passing 1h or 1d candles to 30m evaluator marks evaluation invalid & unavailable (never mixes timeframes)
  const mismatch1h = evaluateDailySwingPro(
    make30mCandles(220, () => ({ timeframe: '1h' })),
    DEFAULT_INDICATOR_CONFIG.dailySwing,
    { expectedTimeframe: '30m' }
  );
  assert.equal(mismatch1h.evaluation.isValid, false);
  assert.equal(mismatch1h.evaluation.direction, 'UNAVAILABLE');
  assert.ok(mismatch1h.evaluation.explanation.includes('timeframe mismatch'));

  const mismatch1d = evaluateDailySwingPro(
    make30mCandles(220, () => ({ timeframe: '1d' })),
    DEFAULT_INDICATOR_CONFIG.dailySwing,
    { expectedTimeframe: '30m' }
  );
  assert.equal(mismatch1d.evaluation.isValid, false);
  assert.equal(mismatch1d.evaluation.direction, 'UNAVAILABLE');
});

test('Mansfield RS (30M): strict candleStart timestamp match and missing 30M benchmark unavailability', () => {
  const candles = make30mCandles(230, (i) => ({ close: 100 + i * 0.7 }));
  const bench: BenchmarkCandle[] = candles.map((c, i) => ({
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
    close: 24000 + i * 8,
    volume: 0,
    source: 'TEST',
    isFinal: true,
    fetchedAt: c.fetchedAt,
  }));

  const out = evaluateMansfieldRS(candles, bench, DEFAULT_INDICATOR_CONFIG.mansfield, {
    expectedTimeframe: '30m',
  });
  assert.equal(out.evaluation.isValid, true);
  assert.equal(out.evaluation.timeframe, '30m');
  assert.equal(out.evaluation.direction, 'BULLISH');
  assert.ok(Number(out.evaluation.values.currentRsm) > 0);

  // Missing latest benchmark bar -> unavailable (never divides 30m stock by 1d or stale benchmark)
  const missingLatestBench = bench.slice(0, bench.length - 1);
  const partialBench = evaluateMansfieldRS(
    candles,
    missingLatestBench,
    DEFAULT_INDICATOR_CONFIG.mansfield,
    { expectedTimeframe: '30m' }
  );
  assert.equal(partialBench.evaluation.isValid, false);
  assert.equal(partialBench.evaluation.direction, 'UNAVAILABLE');
});

test('Squeeze Momentum LazyBear (30M): EXACT_SOURCE vs CORRECTED modes', () => {
  const candles = make30mCandles(60, (i) => ({
    open: 100 + Math.sin(i / 4) * 3,
    high: 102 + Math.sin(i / 4) * 3,
    low: 98 + Math.sin(i / 4) * 3,
    close: 100.5 + Math.sin(i / 4) * 3,
  }));

  const exact = evaluateSqueezeMomentum(
    candles,
    { ...DEFAULT_INDICATOR_CONFIG.squeeze, mode: 'EXACT_SOURCE' },
    { expectedTimeframe: '30m' }
  );
  const corrected = evaluateSqueezeMomentum(
    candles,
    { ...DEFAULT_INDICATOR_CONFIG.squeeze, mode: 'CORRECTED' },
    { expectedTimeframe: '30m' }
  );

  assert.equal(exact.evaluation.isValid, true);
  assert.equal(exact.evaluation.timeframe, '30m');
  assert.equal(corrected.evaluation.isValid, true);
  assert.equal(exact.evaluation.values.momentum, corrected.evaluation.values.momentum);
});

test('Chandelier Exit & VCP-Minervini v2 (30M): persistent cross-session stops and bullish-only VCP contraction', () => {
  const candles = make30mCandles(120, (i) => {
    if (i >= 100 && i <= 118) {
      return { open: 150, high: 150.6, low: 149.8, close: 150.2, volume: 60000 };
    }
    if (i === 119) {
      return { open: 150.5, high: 158, low: 150.2, close: 157.5, volume: 250000 };
    }
    const base = 100 + i * 0.5;
    return { open: base, high: base + 3, low: base - 3, close: base + 0.5, volume: 120000 };
  });

  const ce = evaluateChandelierExit(candles, DEFAULT_INDICATOR_CONFIG.chandelier, {
    expectedTimeframe: '30m',
  });
  assert.equal(ce.evaluation.isValid, true);
  assert.equal(ce.evaluation.timeframe, '30m');
  assert.equal(ce.evaluation.direction, 'BULLISH');
  // Persistent state across multiple trading days (120 30m bars = ~9 trading days)
  assert.ok(ce.series.length === 120);
  assert.ok(ce.series[119].longStop !== null);

  const vcp = evaluateVcpMinervini(candles, DEFAULT_INDICATOR_CONFIG.vcp, {
    expectedTimeframe: '30m',
  });
  assert.equal(vcp.evaluation.isValid, true);
  assert.equal(vcp.evaluation.timeframe, '30m');
  assert.equal(vcp.evaluation.values.bearDirectionalStrength, 0);
  assert.equal(vcp.evaluation.values.breakoutNow, true);
});
