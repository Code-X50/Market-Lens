import assert from 'node:assert/strict';
import test from 'node:test';
import * as evalV7 from '../../scripts/eval-v7.ts';
import { getSession30mSlotsForDate } from '../../server/jobs/calendar.ts';
import type { BenchmarkCandle, DailyCandle, MarketCandle } from '../../server/types.ts';

function buildReplayFixture(count = 290): {
  daily: DailyCandle[];
  bench: BenchmarkCandle[];
  m30: MarketCandle[];
  sessions: string[];
} {
  const sessions: string[] = [];
  let cursor = new Date('2025-07-01T12:00:00Z');
  while (sessions.length < count) {
    const dow = cursor.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      sessions.push(cursor.toISOString().slice(0, 10));
    }
    cursor = new Date(cursor.getTime() + 86_400_000);
  }

  const daily: DailyCandle[] = [];
  const bench: BenchmarkCandle[] = [];
  const m30: MarketCandle[] = [];

  for (let i = 0; i < sessions.length; i++) {
    const sess = sessions[i];
    const base = 100 + i * 0.45 + Math.sin(i / 6) * 2.0;
    const open = Number((base - 0.5).toFixed(2));
    const close = Number(base.toFixed(2));
    const high = Number((Math.max(open, close) + 1.2).toFixed(2));
    const low = Number((Math.min(open, close) - 1.0).toFixed(2));
    daily.push({
      instrumentId: 'NSE:REPLAYTEST',
      symbol: 'REPLAYTEST',
      exchange: 'NSE',
      timeframe: '1d',
      sessionDate: sess,
      open,
      high,
      low,
      close,
      volume: 300_000,
      source: 'YAHOO',
      adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      isFinal: true,
      fetchedAt: `${sess}T11:00:00.000Z`,
    });

    const bClose = Number((20_000 + i * 16).toFixed(2));
    bench.push({
      symbol: 'NIFTY500',
      exchange: 'NSE',
      timeframe: '1d',
      sessionDate: sess,
      open: bClose - 20,
      high: bClose + 35,
      low: bClose - 35,
      close: bClose,
      volume: 10_000_000,
      source: 'YAHOO',
      isFinal: true,
      fetchedAt: `${sess}T11:00:00.000Z`,
    });

    if (i >= sessions.length - 10) {
      const slots = getSession30mSlotsForDate(sess, true);
      for (let sIdx = 0; sIdx < slots.length; sIdx++) {
        const slot = slots[sIdx];
        const frac = (sIdx + 1) / Math.max(1, slots.length);
        const barOpen = Number((open + (close - open) * (sIdx / Math.max(1, slots.length))).toFixed(2));
        const barClose = Number((open + (close - open) * frac).toFixed(2));
        m30.push({
          instrumentId: 'NSE:REPLAYTEST',
          symbol: 'REPLAYTEST',
          exchange: 'NSE',
          timeframe: '30m',
          candleStart: slot.candleStart,
          candleEnd: slot.candleEnd,
          durationMinutes: slot.durationMinutes,
          sessionDate: sess,
          open: barOpen,
          high: Number((Math.max(barOpen, barClose) + 0.4).toFixed(2)),
          low: Number((Math.min(barOpen, barClose) - 0.3).toFixed(2)),
          close: barClose,
          volume: 20_000,
          source: 'YAHOO',
          sourceInterval: '30m',
          isSessionPartial: slot.isSessionPartial,
          dataQuality: 'VALID_SINGLE_SOURCE',
          adjustmentMode: 'TRADINGVIEW_ADJUSTED',
          isFinal: true,
          fetchedAt: slot.candleEnd,
        });
      }
    }
  }

  return { daily, bench, m30, sessions };
}

test('V7.2 Stage 6.1: Trade simulation preserves structural stop (no silent 4% widening), handles gaps, ambiguous bars, fees/slippage, and unresolved trades', () => {
  const simulateReplayTrade = (evalV7 as Record<string, unknown>).simulateReplayTrade as
    | ((args: Record<string, unknown>) => Record<string, unknown>)
    | undefined;
  assert.equal(typeof simulateReplayTrade, 'function', 'eval-v7.ts must export simulateReplayTrade');

  const makeDaily = (
    rows: Array<{ d: string; o: number; h: number; l: number; c: number }>
  ): DailyCandle[] =>
    rows.map((r) => ({
      instrumentId: 'NSE:STOPTEST',
      symbol: 'STOPTEST',
      exchange: 'NSE',
      timeframe: '1d',
      sessionDate: r.d,
      open: r.o,
      high: r.h,
      low: r.l,
      close: r.c,
      volume: 100_000,
      source: 'YAHOO',
      adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      isFinal: true,
      fetchedAt: `${r.d}T11:00:00.000Z`,
    }));

  // Case A: Tight structural stop (98.50 vs 100.00 entry = 1.5% risk) MUST NOT widen to 96.00!
  // On bar 1, low hits 98.20 (breaches 98.50, would NOT have breached a widened 96.00 stop).
  const tightStopDaily = makeDaily([
    { d: '2026-12-14', o: 100, h: 101, l: 99.2, c: 100.5 },
    { d: '2026-12-15', o: 100.2, h: 100.8, l: 98.2, c: 99.5 },
    { d: '2026-12-16', o: 99.6, h: 105.0, l: 99.5, c: 104.5 },
  ]);
  const resTight = simulateReplayTrade!({
    engine: 'V7',
    symbol: 'STOPTEST',
    signalTime: '2026-12-13T10:05:00.000Z',
    daily: tightStopDaily,
    entryBarIdx: 0,
    stopPrice: 98.5,
    mainResistance: 104.0,
    maxHoldSessions: 10,
  });
  assert.equal(resTight.fillStatus, 'FILLED');
  assert.equal(resTight.stopPrice, 98.5, 'Original structural stop 98.50 must be preserved verbatim (no 4% widening)');
  assert.equal(resTight.exitReason, 'STOP_LOSS');
  assert.equal(resTight.exitDate, '2026-12-15');
  assert.equal(resTight.resolved, true);

  // Case B: Gap down through stop on holding bar fills at bar.open (not stopPrice)
  const gapDownDaily = makeDaily([
    { d: '2026-12-14', o: 100, h: 101, l: 99.5, c: 100.4 },
    { d: '2026-12-15', o: 95.0, h: 96.5, l: 94.0, c: 95.5 },
  ]);
  const resGap = simulateReplayTrade!({
    engine: 'V7',
    symbol: 'STOPTEST',
    signalTime: '2026-12-13T10:05:00.000Z',
    daily: gapDownDaily,
    entryBarIdx: 0,
    stopPrice: 98.5,
    mainResistance: 104.0,
    maxHoldSessions: 10,
  });
  assert.equal(resGap.exitReason, 'GAP_STOP_LOSS');
  assert.ok(Number(resGap.exitPrice) <= 95.0, 'Gap-through-stop exit must fill at or worse than gap open 95.0');

  // Case C: Entry bar gaps down below structural stop -> INVALIDATED_BY_GAP (never widens stop)
  const entryGapInvalid = makeDaily([
    { d: '2026-12-14', o: 97.5, h: 99.0, l: 97.0, c: 98.2 },
  ]);
  const resEntryGap = simulateReplayTrade!({
    engine: 'V7',
    symbol: 'STOPTEST',
    signalTime: '2026-12-13T10:05:00.000Z',
    daily: entryGapInvalid,
    entryBarIdx: 0,
    stopPrice: 98.5,
    mainResistance: 104.0,
    maxHoldSessions: 10,
  });
  assert.equal(resEntryGap.fillStatus, 'INVALIDATED_BY_GAP');

  // Case D: Ambiguous bar hitting BOTH stop and 2R target on the same bar
  const ambigDaily = makeDaily([
    { d: '2026-12-14', o: 100, h: 101, l: 99.2, c: 100.3 },
    { d: '2026-12-15', o: 100.1, h: 106.0, l: 98.0, c: 102.0 },
  ]);
  const resAmbig = simulateReplayTrade!({
    engine: 'V7',
    symbol: 'STOPTEST',
    signalTime: '2026-12-13T10:05:00.000Z',
    daily: ambigDaily,
    entryBarIdx: 0,
    stopPrice: 98.5,
    mainResistance: 104.0,
    maxHoldSessions: 10,
  });
  assert.equal(resAmbig.ambiguousBar, true);
  assert.equal(resAmbig.exitReason, 'AMBIGUOUS_STOP_FIRST');

  // Case E: Unresolved trade when available bars end before maxHoldSessions without stop or target hit
  const unresolvedDaily = makeDaily([
    { d: '2026-12-14', o: 100, h: 101, l: 99.5, c: 100.8 },
    { d: '2026-12-15', o: 100.8, h: 101.5, l: 100.0, c: 101.2 },
  ]);
  const resUnresolved = simulateReplayTrade!({
    engine: 'V7',
    symbol: 'STOPTEST',
    signalTime: '2026-12-13T10:05:00.000Z',
    daily: unresolvedDaily,
    entryBarIdx: 0,
    stopPrice: 98.5,
    mainResistance: 104.0,
    maxHoldSessions: 10,
  });
  assert.equal(resUnresolved.resolved, false);
  assert.equal(resUnresolved.exitReason, 'UNRESOLVED_OPEN');
});

test('V7.2 Stage 6.2: Executable fill strictly respects publication + delivery latency (never elapsed bar open) and reports next-day-open separately', () => {
  const resolveExecutableReplayFill = (evalV7 as Record<string, unknown>)
    .resolveExecutableReplayFill as
    | ((args: Record<string, unknown>) => Record<string, unknown>)
    | undefined;
  assert.equal(
    typeof resolveExecutableReplayFill,
    'function',
    'eval-v7.ts must export resolveExecutableReplayFill'
  );

  const slots = getSession30mSlotsForDate('2026-12-17', true);
  const m30: MarketCandle[] = slots.map((slot, idx) => ({
    instrumentId: 'NSE:FILLTEST',
    symbol: 'FILLTEST',
    exchange: 'NSE',
    timeframe: '30m',
    candleStart: slot.candleStart,
    candleEnd: slot.candleEnd,
    durationMinutes: slot.durationMinutes,
    sessionDate: '2026-12-17',
    open: 100 + idx,
    high: 100 + idx + 0.8,
    low: 100 + idx - 0.5,
    close: 100 + idx + 0.4,
    volume: 25_000,
    source: 'YAHOO',
    sourceInterval: '30m',
    isSessionPartial: slot.isSessionPartial,
    dataQuality: 'VALID_SINGLE_SOURCE',
    adjustmentMode: 'TRADINGVIEW_ADJUSTED',
    isFinal: true,
    fetchedAt: slot.candleEnd,
  }));

  const daily: DailyCandle[] = [
    {
      instrumentId: 'NSE:FILLTEST',
      symbol: 'FILLTEST',
      exchange: 'NSE',
      timeframe: '1d',
      sessionDate: '2026-12-17',
      open: 100,
      high: 113,
      low: 99,
      close: 112.4,
      volume: 300_000,
      source: 'YAHOO',
      adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      isFinal: true,
      fetchedAt: '2026-12-17T10:30:00.000Z',
    },
    {
      instrumentId: 'NSE:FILLTEST',
      symbol: 'FILLTEST',
      exchange: 'NSE',
      timeframe: '1d',
      sessionDate: '2026-12-18',
      open: 114.0,
      high: 116.0,
      low: 113.0,
      close: 115.0,
      volume: 320_000,
      source: 'YAHOO',
      adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      isFinal: true,
      fetchedAt: '2026-12-18T10:30:00.000Z',
    },
  ];

  // Signal completes on slot 1 (09:45-10:15 IST, candleEnd = 10:15 IST).
  // With 120s publication delay + 5s delivery latency -> executableAfter = 10:17:05 IST.
  // Slot 2 (10:15-10:45 IST) opened at 10:15:00 IST (< 10:17:05), so its open is ALREADY ELAPSED!
  // First executable open must be slot 3 (10:45-11:15 IST, open = 103)!
  const midDayFill = resolveExecutableReplayFill!({
    signalTime: slots[1].candleEnd,
    m30,
    daily,
    publicationDelayMs: 120_000,
    deliveryLatencyMs: 5_000,
  });
  assert.equal(midDayFill.intradayFillStatus, 'EXECUTABLE_INTRADAY');
  assert.equal(midDayFill.intradayFillBarStart, slots[3].candleStart);
  assert.equal(midDayFill.intradayRawFillPrice, 103);
  assert.equal(midDayFill.nextDayOpenSession, '2026-12-18');
  assert.equal(midDayFill.nextDayOpenRawPrice, 114.0);

  const trade = {
    engine: 'V7' as const, symbol: 'FILLTEST', signalTime: slots[1].candleEnd, daily,
    entryBarIdx: 0, stopPrice: 101, mainResistance: 112, slippageSide: 0,
    fillMode: 'INTRADAY_EXECUTABLE' as const, overrideRawEntryPrice: 103,
    overrideEntryTimestamp: slots[3].candleStart, entrySessionBars: m30,
  };
  // The daily low of 99 occurred before the 103 fill. The first post-fill exit is the 107 target.
  assert.equal(evalV7.simulateReplayTrade(trade).exitReason, 'GAP_TARGET');
  assert.equal(evalV7.simulateReplayTrade({ ...trade, stopPrice: 101.25 }).exitReason, 'TARGET_2R');
  assert.equal(evalV7.simulateReplayTrade({ ...trade, entrySessionBars: m30.slice(0, 5) }).resolved, false);
  assert.equal(evalV7.simulateReplayTrade({ ...trade, entrySessionBars: [] }).fillStatus, 'EXECUTION_UNAVAILABLE');
  const missing = evalV7.resolveExecutableReplayFill({
    signalTime: slots[1].candleEnd,
    m30: m30.filter((_, idx) => idx !== 3),
    daily: [daily[0], { ...daily[1], sessionDate: '2026-12-21' }],
  });
  assert.equal(missing.intradayFillStatus, 'EXECUTION_UNAVAILABLE');
  assert.equal(missing.nextDayOpenBarIdx, null);

  // Signal completes on final slot 12 (15:15-15:30 IST): no subsequent same-day 30M bar exists.
  // Must mark intraday fill EXECUTION_UNAVAILABLE (never fabricate or backdate) and report next-day-open separately.
  const eodFill = resolveExecutableReplayFill!({
    signalTime: slots[12].candleEnd,
    m30,
    daily,
    publicationDelayMs: 120_000,
    deliveryLatencyMs: 5_000,
  });
  assert.equal(eodFill.intradayFillStatus, 'EXECUTION_UNAVAILABLE');
  assert.equal(eodFill.intradayRawFillPrice, null);
  assert.equal(eodFill.nextDayOpenSession, '2026-12-18');
  assert.equal(eodFill.nextDayOpenRawPrice, 114.0);
});

test('V7.2 Stage 6.3: runCausalSymbolReplay uses finalized bars only, preserves plan history & diagnostics, and is future-row invariant', () => {
  const { daily, bench, m30, sessions } = buildReplayFixture(290);
  const cutoffIdx = sessions.length - 5;
  const fromDate = sessions[cutoffIdx - 2];
  const toDate = sessions[cutoffIdx];

  const baseReport = evalV7.runCausalSymbolReplay({
    symbol: 'REPLAYTEST',
    instrumentId: 'NSE:REPLAYTEST',
    daily: daily.slice(0, cutoffIdx + 1),
    m30: m30.filter((c) => c.sessionDate <= toDate),
    bench: bench.slice(0, cutoffIdx + 1),
    from: fromDate,
    to: toDate,
  });

  // Append wild future daily/30m rows AND non-final intraday bars inside the window
  const unfinalizedBar: MarketCandle = {
    ...m30.filter((c) => c.sessionDate === toDate)[0],
    candleStart: '2099-01-01T09:15:00+05:30',
    candleEnd: '2099-01-01T09:45:00+05:30',
    sessionDate: toDate,
    open: 9999,
    high: 9999,
    low: 9999,
    close: 9999,
    isFinal: false,
  };
  const futureDaily: DailyCandle[] = [
    ...daily.slice(0, cutoffIdx + 1),
    ...daily.slice(cutoffIdx + 1).map((c) => ({
      ...c,
      open: c.open * 4,
      high: c.high * 5,
      low: c.low * 0.25,
      close: c.close * 4.5,
    })),
  ];
  const futureM30: MarketCandle[] = [
    ...m30.filter((c) => c.sessionDate <= toDate),
    unfinalizedBar,
    ...m30
      .filter((c) => c.sessionDate > toDate)
      .map((c) => ({
        ...c,
        open: c.open * 4,
        high: c.high * 5,
        low: c.low * 0.25,
        close: c.close * 4.5,
      })),
  ];

  const withFutureReport = evalV7.runCausalSymbolReplay({
    symbol: 'REPLAYTEST',
    instrumentId: 'NSE:REPLAYTEST',
    daily: futureDaily,
    m30: futureM30,
    bench,
    from: fromDate,
    to: toDate,
  });

  assert.equal(baseReport.verificationStatus, 'VERIFIED');
  assert.equal(withFutureReport.verificationStatus, 'VERIFIED');
  assert.equal(withFutureReport.liveAlertsEmitted, 0);
  assert.deepEqual(
    withFutureReport.steps,
    baseReport.steps,
    'Appending future bars or unfinalized bars must not change any replay step'
  );

  const diag = (withFutureReport as unknown as Record<string, unknown>).diagnostics as
    | Record<string, unknown>
    | undefined;
  assert.ok(diag, 'DatedReplayReport must expose structured diagnostics summary');
  assert.ok('earliestWatchTime' in diag);
  assert.ok('armingTime' in diag);
  assert.ok('firstCrossingTime' in diag);
  assert.ok('breakoutTime' in diag);
  assert.ok('simulatedAlertsCount' in diag);
  assert.ok('planHistoryCount' in diag);
});
