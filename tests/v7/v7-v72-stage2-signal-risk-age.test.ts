import assert from 'node:assert/strict';
import test from 'node:test';
import { createInMemoryDbForTests } from '../../server/database/db.ts';
import { addNseTradingDays } from '../../server/jobs/calendar.ts';
import { getDefaultV7SetupParams } from '../../server/quant/v7/config.ts';
import {
  computePreDecisionRisk,
  evaluateV7Symbol,
  revalidateEntryAtDelivery,
} from '../../server/quant/v7/evaluator.ts';
import {
  listV7AlertOutbox,
  loadActiveV7Setup,
  loadV7EventsForSymbol,
  persistV7Evaluation,
  processOutboxEntryDelivery,
  upsertV7SetupPlan,
} from '../../server/quant/v7/persistence.ts';
import type { V7SetupPlan } from '../../server/quant/v7/types.ts';
import type { BenchmarkCandle, DailyCandle, MarketCandle } from '../../server/types.ts';

const SLOTS: ReadonlyArray<[string, string, number]> = [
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

function generateTradingDates(count: number, endDateIso: string): string[] {
  const out: string[] = [];
  const d = new Date(`${endDateIso}T00:00:00Z`);
  while (out.length < count) {
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return out.reverse();
}

function makeControlSeries(
  symbol: string,
  endDate = '2026-12-17',
  options?: { basePrice?: number; breakoutLastBar?: boolean }
): {
  daily: DailyCandle[];
  bench: BenchmarkCandle[];
  m30: MarketCandle[];
} {
  const dates = generateTradingDates(320, endDate);
  const daily: DailyCandle[] = [];
  const bench: BenchmarkCandle[] = [];
  const basePrice = options?.basePrice ?? 100;
  const scale = basePrice / 100;

  for (let i = 0; i < dates.length; i++) {
    const sessionDate = dates[i];
    const progress = i / (dates.length - 1);
    const bClose = Number((20000 + progress * 2500).toFixed(2));
    bench.push({
      symbol: 'NIFTY500',
      exchange: 'NSE',
      sessionDate,
      open: Number((bClose - 40).toFixed(2)),
      high: Number((bClose + 60).toFixed(2)),
      low: Number((bClose - 70).toFixed(2)),
      close: bClose,
      volume: 1_000_000,
      source: 'SYNTHETIC',
      isFinal: true,
      fetchedAt: `${sessionDate}T10:30:00Z`,
    });

    const isTail = i >= dates.length - 15;
    let close = isTail
      ? Number((99.5 * scale).toFixed(2))
      : Number(((55 + (44.5 * i) / (dates.length - 16)) * scale).toFixed(2));
    let open = Number((close - 0.3 * scale).toFixed(2));
    let high = Number((close + 0.4 * scale).toFixed(2));
    let low = Number((close - 0.5 * scale).toFixed(2));
    let volume = 500_000;

    if (options?.breakoutLastBar && i === dates.length - 1) {
      close = Number((108.5 * scale).toFixed(2));
      open = Number((100.2 * scale).toFixed(2));
      high = Number((109.2 * scale).toFixed(2));
      low = Number((100.0 * scale).toFixed(2));
      volume = 2_400_000;
    }

    daily.push({
      instrumentId: `NSE:${symbol}`,
      symbol,
      exchange: 'NSE',
      sessionDate,
      open,
      high,
      low,
      close,
      volume,
      source: 'SYNTHETIC',
      adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      isFinal: true,
      fetchedAt: `${sessionDate}T10:30:00Z`,
    });
  }

  const m30: MarketCandle[] = [];
  const tail = daily.slice(-30);
  for (let di = 0; di < tail.length; di++) {
    const d = tail[di];
    const isLast = di === tail.length - 1;
    const base = isLast && !options?.breakoutLastBar ? Number((99.5 * scale).toFixed(2)) : d.close;
    for (let si = 0; si < SLOTS.length; si++) {
      const [st, en, dur] = SLOTS[si];
      let open = isLast && !options?.breakoutLastBar ? Number((99.4 * scale).toFixed(2)) : Number((base - 0.1 * scale).toFixed(2));
      let close = base;
      let high = Number((Math.max(open, close) + 0.25 * scale).toFixed(2));
      let low = Number((Math.min(open, close) - 0.25 * scale).toFixed(2));
      let volume = 40_000;

      if (options?.breakoutLastBar && isLast) {
        if (si < SLOTS.length - 1) {
          open = Number((99.6 * scale).toFixed(2));
          close = Number((99.8 * scale).toFixed(2));
          high = Number((100.0 * scale).toFixed(2));
          low = Number((99.4 * scale).toFixed(2));
        } else {
          // Breakout happens on the 15:15-15:30 IST bar
          open = Number((100.0 * scale).toFixed(2));
          close = Number((108.5 * scale).toFixed(2));
          high = Number((109.2 * scale).toFixed(2));
          low = Number((99.9 * scale).toFixed(2));
          volume = 350_000;
        }
      }

      const candleStart = new Date(`${d.sessionDate}T${st}:00+05:30`).toISOString();
      const candleEnd = new Date(`${d.sessionDate}T${en}:00+05:30`).toISOString();
      m30.push({
        instrumentId: `NSE:${symbol}`,
        symbol,
        exchange: 'NSE',
        timeframe: '30m',
        candleStart,
        candleEnd,
        durationMinutes: dur,
        sessionDate: d.sessionDate,
        open,
        high,
        low,
        close,
        volume,
        source: 'SYNTHETIC',
        sourceInterval: '30m',
        isSessionPartial: dur < 30,
        dataQuality: 'VALID_SINGLE_SOURCE',
        adjustmentMode: 'TRADINGVIEW_ADJUSTED',
        isFinal: true,
        fetchedAt: candleEnd,
      });
    }
  }
  return { daily, bench, m30 };
}

function makePos07Plan(overrides?: Partial<V7SetupPlan>): V7SetupPlan {
  return {
    id: 'NSE:POS07:TIGHT_BASE:LUXALGO_2H:110.00:2026-12-10',
    symbol: 'POS07',
    instrumentId: 'NSE:POS07',
    setupType: 'TIGHT_BASE',
    status: 'ACTIVE',
    createdAt: '2026-12-16T10:00:00.000Z',
    createdSessionDate: '2026-12-16',
    expiresAfterSession: addNseTradingDays('2026-12-16', 3),
    sessionsRemaining: 3,
    nextTriggerLevel: 100,
    mainPivot: 110,
    pivotSource: 'LUXALGO_2H',
    referenceAtr: 4,
    armingTime: '2026-12-16T10:00:00.000Z',
    watchOnlyIncomplete: false,
    invalidationLevel: 98,
    supportReference: 98.4,
    supportSource: 'TIGHT_BASE_3D_LOW',
    roomToResistancePct: 10,
    rewardToRisk: 5.0,
    triggeredAt: null,
    triggeredPrice: null,
    triggerCandleStart: null,
    invalidationReason: null,
    firstCrossingBar: null,
    firstCrossingOutcome: null,
    firstCrossingReason: null,
    ...overrides,
  };
}

test('V7.2 Stage 2 Regression A: POS07 armingTime & watchOnlyIncomplete matrix + armed-during-bar rejection', () => {
  const { daily, bench, m30 } = makeControlSeries('POS07', '2026-12-17');
  const lastIdx = m30.length - 1;
  m30[lastIdx] = {
    ...m30[lastIdx],
    open: 99.5,
    high: 102,
    low: 99,
    close: 101,
    volume: 120_000,
  };
  const triggerBarStartMs = Date.parse(m30[lastIdx].candleStart);
  const now = new Date('2026-12-17T15:35:00+05:30');

  // 1. Valid POS07 with real prior armingTime -> 3.0R EARLY_ENTRY
  const db = createInMemoryDbForTests();
  try {
    const validEval = evaluateV7Symbol({
      symbol: 'POS07',
      instrumentId: 'NSE:POS07',
      candles1d: daily,
      candles30m: m30,
      benchmarkDaily: bench,
      existingPlan: makePos07Plan(),
      now,
    });
    assert.equal(validEval.status, 'EARLY_ENTRY');
    assert.equal(validEval.risk.rawRewardToRisk, 3);
    const p1 = persistV7Evaluation(db, validEval, { scanId: 's2_pos_1', emitAlerts: true });
    assert.equal(p1.outboxInserted, 1);
    const outbox = listV7AlertOutbox(db, { symbol: 'POS07', transitionType: 'EARLY_ENTRY_TRIGGERED' });
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].deliveryStatus, 'SUPPRESSED_DEV');
  } finally {
    db.close();
  }

  // 2. watchOnlyIncomplete=true AND armingTime=null -> zero entries, zero outbox
  const cases: Array<{ label: string; overrides: Partial<V7SetupPlan> }> = [
    {
      label: 'both watchOnlyIncomplete=true and armingTime=null',
      overrides: { watchOnlyIncomplete: true, armingTime: null },
    },
    {
      label: 'watchOnlyIncomplete=true alone (even with armingTime set)',
      overrides: { watchOnlyIncomplete: true, armingTime: '2026-12-16T10:00:00.000Z' },
    },
    {
      label: 'armingTime=null alone (even with watchOnlyIncomplete=false)',
      overrides: { watchOnlyIncomplete: false, armingTime: null },
    },
    {
      label: 'plan armed DURING the candidate crossing bar',
      overrides: {
        watchOnlyIncomplete: false,
        armingTime: new Date(triggerBarStartMs + 5 * 60_000).toISOString(), // 15:20 IST inside 15:15-15:30 bar
      },
    },
  ];

  for (const tc of cases) {
    const dbCase = createInMemoryDbForTests();
    try {
      const res = evaluateV7Symbol({
        symbol: 'POS07',
        instrumentId: 'NSE:POS07',
        candles1d: daily,
        candles30m: m30,
        benchmarkDaily: bench,
        existingPlan: makePos07Plan(tc.overrides),
        now,
      });
      assert.notEqual(res.status, 'EARLY_ENTRY', `Must reject EARLY_ENTRY when ${tc.label}`);
      assert.equal(
        res.alertCandidates.filter((a) => a.alertType === 'MARKETLENS_EARLY_ENTRY').length,
        0,
        `Zero entry alert candidates when ${tc.label}`
      );
      persistV7Evaluation(dbCase, res, { scanId: `s2_case`, emitAlerts: true });
      const entryOutbox = listV7AlertOutbox(dbCase, {
        symbol: 'POS07',
        transitionType: 'EARLY_ENTRY_TRIGGERED',
      });
      assert.equal(entryOutbox.length, 0, `Zero entry outbox rows when ${tc.label}`);
    } finally {
      dbCase.close();
    }
  }
});

test('V7.2 Stage 2 Regression B: Recheck saved ACTIVE plans at lowest valid tick above trigger (360ONE, ABB, ACE) & fail closed on missing reference data', () => {
  const params = getDefaultV7SetupParams();
  const now = new Date('2026-12-17T15:35:00+05:30');

  // 1. Fail closed when required reference data (refATR or priorEMA21) is missing under trigger ceilings
  const missingAtr = computePreDecisionRisk({
    candidatePrice: 101,
    triggerLevel: 100,
    invalidationLevel: 98,
    mainResistance: 110,
    referenceAtr: null,
    priorCompletedDailyEma21: 100,
    params,
    enforceTriggerCeilings: true,
  });
  assert.equal(missingAtr.riskValid, false, 'Missing reference ATR must fail closed');

  const missingEma = computePreDecisionRisk({
    candidatePrice: 101,
    triggerLevel: 100,
    invalidationLevel: 98,
    mainResistance: 110,
    referenceAtr: 4,
    priorCompletedDailyEma21: null,
    params,
    enforceTriggerCeilings: true,
  });
  assert.equal(missingEma.riskValid, false, 'Missing prior completed daily EMA21 must fail closed');

  // 2. Saved ACTIVE plans rechecked at lowest strict tick above trigger (trigger + 0.05)
  // 360ONE: trigger 1263.70, resistance 1273.85, invalidation 1186.55 -> fails even at 1.25R
  const s360 = makeControlSeries('360ONE', '2026-12-17', { basePrice: 1255 });
  const plan360: V7SetupPlan = {
    ...makePos07Plan(),
    id: 'NSE:360ONE:TIGHT_BASE:LUXALGO_2H:1273.85:2026-12-10',
    symbol: '360ONE',
    instrumentId: 'NSE:360ONE',
    nextTriggerLevel: 1263.7,
    mainPivot: 1273.85,
    invalidationLevel: 1186.55,
    referenceAtr: 28,
    supportReference: 1190,
  };
  const ev360 = evaluateV7Symbol({
    symbol: '360ONE',
    instrumentId: 'NSE:360ONE',
    candles1d: s360.daily,
    candles30m: s360.m30,
    benchmarkDaily: s360.bench,
    existingPlan: plan360,
    params: { minRewardToRisk: 1.25 },
    now,
  });
  assert.notEqual(ev360.status, 'PREPARING', '360ONE must be removed from actionable Preparing even at 1.25R');
  assert.notEqual(ev360.status, 'EARLY_ENTRY');
  assert.equal(ev360.risk.riskValid, false);
  assert.ok(ev360.blockers.some((b) => /reward\/risk|risk/i.test(b)), 'Must surface clear risk blocker');

  // ABB: trigger 7592.00, resistance 7822.50, invalidation 7418.35 -> fails at 1.5R (R:R ~1.327)
  const sAbb = makeControlSeries('ABB', '2026-12-17', { basePrice: 7550 });
  const planAbb: V7SetupPlan = {
    ...makePos07Plan(),
    id: 'NSE:ABB:TIGHT_BASE:LUXALGO_2H:7822.50:2026-12-10',
    symbol: 'ABB',
    instrumentId: 'NSE:ABB',
    nextTriggerLevel: 7592.0,
    mainPivot: 7822.5,
    invalidationLevel: 7418.35,
    referenceAtr: 160,
    supportReference: 7435,
  };
  const evAbb = evaluateV7Symbol({
    symbol: 'ABB',
    instrumentId: 'NSE:ABB',
    candles1d: sAbb.daily,
    candles30m: sAbb.m30,
    benchmarkDaily: sAbb.bench,
    existingPlan: planAbb,
    now,
  });
  assert.notEqual(evAbb.status, 'PREPARING', 'ABB must be removed from actionable Preparing at 1.5R');
  assert.equal(evAbb.risk.riskValid, false);
  assert.ok(evAbb.blockers.some((b) => /reward\/risk|risk/i.test(b)));

  // Reload check: persist ABB plan, reload it, verify still excluded from Preparing while history preserved
  const dbReload = createInMemoryDbForTests();
  try {
    upsertV7SetupPlan(dbReload, planAbb);
    const reloaded = loadActiveV7Setup(dbReload, 'ABB');
    assert.ok(reloaded, 'Plan history must remain persisted');
    const evAbbReload = evaluateV7Symbol({
      symbol: 'ABB',
      instrumentId: 'NSE:ABB',
      candles1d: sAbb.daily,
      candles30m: sAbb.m30,
      benchmarkDaily: sAbb.bench,
      existingPlan: reloaded,
      now,
    });
    assert.notEqual(evAbbReload.status, 'PREPARING');
  } finally {
    dbReload.close();
  }

  // ACE: trigger 1405.70, resistance 1600.00, invalidation 1305.20 -> ratio valid (~1.93R), price below trigger is NOT rejected
  const sAce = makeControlSeries('ACE', '2026-12-17', { basePrice: 1390 });
  const planAce: V7SetupPlan = {
    ...makePos07Plan(),
    id: 'NSE:ACE:TIGHT_BASE:LUXALGO_2H:1600.00:2026-12-10',
    symbol: 'ACE',
    instrumentId: 'NSE:ACE',
    nextTriggerLevel: 1405.7,
    mainPivot: 1600.0,
    invalidationLevel: 1305.2,
    referenceAtr: 35,
    supportReference: 1309,
  };
  const evAce = evaluateV7Symbol({
    symbol: 'ACE',
    instrumentId: 'NSE:ACE',
    candles1d: sAce.daily,
    candles30m: sAce.m30,
    benchmarkDaily: sAce.bench,
    existingPlan: planAce,
    now,
  });
  assert.equal(evAce.status, 'PREPARING', 'ACE below trigger with valid ~1.93R stays Preparing');
  assert.equal(evAce.risk.riskValid, true);
  assert.ok((evAce.risk.rawRewardToRisk ?? 0) > 1.9);
});

test('V7.2 Stage 2 Regression C: ANANDTEST breakout at 15:30 IST Dec 17 does NOT stay Fresh breakout or reset age to 2m on Dec 18 11:47 / 14:17 IST or after restart', () => {
  const { daily, bench, m30 } = makeControlSeries('ANANDTEST', '2026-12-17', { breakoutLastBar: true });
  const db = createInMemoryDbForTests();

  try {
    // 1. Evaluate at 15:35 IST on 17 Dec 2026 -> breakout bar is 15:15-15:30 IST
    const tDec17 = new Date('2026-12-17T15:35:00+05:30');
    const ev17 = evaluateV7Symbol({
      symbol: 'ANANDTEST',
      instrumentId: 'NSE:ANANDTEST',
      candles1d: daily,
      candles30m: m30,
      benchmarkDaily: bench,
      now: tDec17,
    });
    assert.equal(ev17.status, 'FRESH_BREAKOUT');
    const expectedBreakoutIso = new Date('2026-12-17T15:30:00+05:30').toISOString();
    assert.equal(ev17.signalTimestamp, expectedBreakoutIso);

    // The daily study alone cannot time a crossing from a wick or an incomplete session.
    const wickOnly = m30.map((bar, i) => i === m30.length - 1
      ? { ...bar, open: 99.7, high: 109.2, low: 99.4, close: 99.8 } : bar);
    const missingSlot = m30.filter((_, i) => i !== m30.length - 3);
    for (const candles30m of [wickOnly, missingSlot]) {
      const unverified = evaluateV7Symbol({
        symbol: 'ANANDTEST', instrumentId: 'NSE:ANANDTEST',
        candles1d: daily, candles30m, benchmarkDaily: bench, now: tDec17,
      });
      assert.equal(unverified.status, 'BREAKOUT_TIME_UNVERIFIED');
      assert.equal(unverified.signalTimestamp, null);
    }

    persistV7Evaluation(db, ev17, { scanId: 'anand_dec17', emitAlerts: false });

    // 2. Append flat completed 30M bars on 18 Dec 2026 through 14:15 IST
    const dec18Bars: MarketCandle[] = [];
    for (const [st, en, dur] of SLOTS.slice(0, 10)) {
      const candleStart = new Date(`2026-12-18T${st}:00+05:30`).toISOString();
      const candleEnd = new Date(`2026-12-18T${en}:00+05:30`).toISOString();
      dec18Bars.push({
        instrumentId: 'NSE:ANANDTEST',
        symbol: 'ANANDTEST',
        exchange: 'NSE',
        timeframe: '30m',
        candleStart,
        candleEnd,
        durationMinutes: dur,
        sessionDate: '2026-12-18',
        open: 108.4,
        high: 108.7,
        low: 108.1,
        close: 108.5,
        volume: 30_000,
        source: 'SYNTHETIC',
        sourceInterval: '30m',
        isSessionPartial: false,
        dataQuality: 'VALID_SINGLE_SOURCE',
        adjustmentMode: 'TRADINGVIEW_ADJUSTED',
        isFinal: true,
        fetchedAt: candleEnd,
      });
    }
    const m30Dec18 = [...m30, ...dec18Bars];

    // Reload persisted events (simulating restart)
    const persistedEvents = loadV7EventsForSymbol(db, 'ANANDTEST');

    // Evaluate at 11:47 IST on 18 Dec 2026
    const ev18Morning = evaluateV7Symbol({
      symbol: 'ANANDTEST',
      instrumentId: 'NSE:ANANDTEST',
      candles1d: daily,
      candles30m: m30Dec18,
      benchmarkDaily: bench,
      existingEvents: persistedEvents,
      now: new Date('2026-12-18T11:47:00+05:30'),
    });
    assert.notEqual(ev18Morning.status, 'FRESH_BREAKOUT', '18 Dec 11:47 IST must NOT say FRESH_BREAKOUT');
    assert.equal(ev18Morning.signalTimestamp, expectedBreakoutIso, 'Must retain original 17 Dec 15:30 IST breakout timestamp');
    assert.notEqual(ev18Morning.signalAgeLabel, '2m ago', 'Age must NOT reset to 2m ago');
    assert.match(ev18Morning.signalAgeLabel ?? '', /20h ago/);

    // Evaluate at 14:17 IST on 18 Dec 2026
    const ev18Afternoon = evaluateV7Symbol({
      symbol: 'ANANDTEST',
      instrumentId: 'NSE:ANANDTEST',
      candles1d: daily,
      candles30m: m30Dec18,
      benchmarkDaily: bench,
      existingEvents: persistedEvents,
      now: new Date('2026-12-18T14:17:00+05:30'),
    });
    assert.notEqual(ev18Afternoon.status, 'FRESH_BREAKOUT', '18 Dec 14:17 IST must NOT say FRESH_BREAKOUT');
    assert.equal(ev18Afternoon.signalTimestamp, expectedBreakoutIso);
    assert.notEqual(ev18Afternoon.signalAgeLabel, '2m ago');
    assert.match(ev18Afternoon.signalAgeLabel ?? '', /22h ago/);
  } finally {
    db.close();
  }
});

test('V7.2 Stage 2 Delivery Boundary: processOutboxEntryDelivery suppresses expired, stale, late, gapped, invalid quotes and reports queue-only when no sender exists', async () => {
  const { daily, bench, m30 } = makeControlSeries('POS07', '2026-12-17');
  const lastIdx = m30.length - 1;
  m30[lastIdx] = { ...m30[lastIdx], open: 99.5, high: 102, low: 99, close: 101, volume: 120_000 };
  const now = new Date('2026-12-17T15:35:00+05:30');

  const validEval = evaluateV7Symbol({
    symbol: 'POS07',
    instrumentId: 'NSE:POS07',
    candles1d: daily,
    candles30m: m30,
    benchmarkDaily: bench,
    existingPlan: makePos07Plan(),
    now,
  });
  assert.equal(validEval.status, 'EARLY_ENTRY');

  for (const patch of [
    { armingTime: '2026-12-15T10:00:00.000Z' },
    { triggeredAt: null },
    { triggeredAt: '2026-12-18T10:00:00.000Z' },
    { triggerCandleStart: null },
    { createdAt: 'invalid' },
  ]) {
    const evaluation = { ...validEval, activePlan: { ...validEval.activePlan!, ...patch } };
    assert.equal(revalidateEntryAtDelivery({ evaluation, now, currentQuotePrice: 101 }).allowed, false);
  }
  for (const currentQuotePrice of [null, 99.95, 100]) {
    assert.equal(revalidateEntryAtDelivery({ evaluation: validEval, now, currentQuotePrice }).allowed, false);
  }

  // Queue-only when no sender is supplied
  const queueOnly = await processOutboxEntryDelivery({
    evaluation: validEval,
    now,
    currentQuotePrice: 101.0,
    allowSimulatedDeliveryForTest: true,
  });
  assert.equal(queueOnly.status, 'QUEUE_ONLY_NO_SENDER');

  // Fake sender must NOT be called when quote is gapped above resistance, breached stop, late, invalid, or expired
  let sendCount = 0;
  const fakeSender = async () => {
    sendCount++;
  };

  const gapped = await processOutboxEntryDelivery({
    evaluation: validEval,
    now,
    currentQuotePrice: 110.5,
    sender: fakeSender,
    allowSimulatedDeliveryForTest: true,
  });
  assert.equal(gapped.status, 'SUPPRESSED_REVALIDATION');

  const late = await processOutboxEntryDelivery({
    evaluation: validEval,
    now: new Date(now.getTime() + 60 * 60_000),
    currentQuotePrice: 101.0,
    sender: fakeSender,
    allowSimulatedDeliveryForTest: true,
  });
  assert.equal(late.status, 'SUPPRESSED_REVALIDATION');

  const invalidQuote = await processOutboxEntryDelivery({
    evaluation: validEval,
    now,
    currentQuotePrice: -5,
    sender: fakeSender,
    allowSimulatedDeliveryForTest: true,
  });
  assert.equal(invalidQuote.status, 'SUPPRESSED_REVALIDATION');

  assert.equal(sendCount, 0, 'Fake sender must NEVER be invoked on suppressed deliveries');

  // With live delivery disabled (default), even a valid quote is SUPPRESSED_DEV
  const devSuppressed = await processOutboxEntryDelivery({
    evaluation: validEval,
    now,
    currentQuotePrice: 101.0,
    sender: fakeSender,
  });
  assert.equal(devSuppressed.status, 'SUPPRESSED_DEV');
  assert.equal(sendCount, 0);

  // Under explicit test simulation flag with valid quote -> fake sender receives 1 delivery
  const simDelivered = await processOutboxEntryDelivery({
    evaluation: validEval,
    now,
    currentQuotePrice: 101.0,
    sender: fakeSender,
    allowSimulatedDeliveryForTest: true,
  });
  assert.equal(simDelivered.status, 'DELIVERED_SIMULATED');
  assert.equal(sendCount, 1);

  // Verify revalidateEntryAtDelivery passes cleanly with valid quote
  const reval = revalidateEntryAtDelivery({
    evaluation: validEval,
    currentQuotePrice: 101.0,
    now,
  });
  assert.equal(reval.allowed, true);
});
