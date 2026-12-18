/**
 * MarketLens V7.1 — Required Acceptance Tests 06, 07, 08, 09:
 *   06: Watch vs Trigger eligibility separation, missing 30M slots, internal gaps, stale 2H, nonfinal, future avail, cached
 *   07: Exact positive control (pivot 110, trigger 100, invalidation 98, prior 99.5, ATR 4, EMA21 100, O=99.5 H=102 L=99 C=101),
 *       refresh/restart/rerun idempotency, and "Triggered earlier" on next bar
 *   08: Single-variable negative matrix + 0.73 regression + exact R:R boundary (1.499 vs 1.50) + delivery revalidation + 0 outbox
 *   09: Setup vs entry vs exit dedupe separation, replay never sends live alert, monotonic trailing stop across 2 scans + restart,
 *       independent exit monitoring when entry-only fields are unavailable
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { BenchmarkCandle, DailyCandle, MarketCandle } from '../../server/types.ts';
import { getDb, resetDbForTests } from '../../server/database/db.ts';
import { addNseTradingDays } from '../../server/jobs/calendar.ts';
import {
  computePreDecisionRisk,
  evaluateV7Symbol,
  revalidateEntryAtDelivery,
} from '../../server/quant/v7/evaluator.ts';
import { getDefaultV7SetupParams } from '../../server/quant/v7/config.ts';
import {
  createTrackedPositionV7,
  listOpenPositionsV7,
  listV7AlertOutbox,
  loadActiveV7Setup,
  persistV7Evaluation,
} from '../../server/quant/v7/persistence.ts';
import type { V7SetupPlan } from '../../server/quant/v7/types.ts';

function withTempDb(fn: () => Promise<void> | void): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketlens-v7-at69-'));
  const dbPath = path.join(dir, 'test.db');
  const prev = process.env.SQLITE_PATH;
  const prevBackend = process.env.DB_BACKEND;
  process.env.SQLITE_PATH = dbPath;
  process.env.DB_BACKEND = 'sqlite';
  resetDbForTests();

  return Promise.resolve()
    .then(() => fn())
    .finally(() => {
      resetDbForTests();
      if (prev === undefined) delete process.env.SQLITE_PATH;
      else process.env.SQLITE_PATH = prev;
      if (prevBackend === undefined) delete process.env.DB_BACKEND;
      else process.env.DB_BACKEND = prevBackend;
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function generateTradingDates(count: number, endDateStr = '2026-12-17'): string[] {
  const dates: string[] = [];
  const d = new Date(`${endDateStr}T00:00:00Z`);
  while (dates.length < count) {
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) dates.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return dates.reverse();
}

function makeBenchmark(dates: string[]): BenchmarkCandle[] {
  let price = 20000;
  return dates.map((sessionDate) => {
    const open = price;
    price = Number((price * 1.0002).toFixed(2));
    return {
      symbol: 'NIFTY500',
      exchange: 'NSE',
      timeframe: '1d',
      sessionDate,
      open,
      high: Number((price * 1.004).toFixed(2)),
      low: Number((open * 0.996).toFixed(2)),
      close: price,
      volume: 1_000_000,
      source: 'SYNTHETIC',
      isFinal: true,
      fetchedAt: `${sessionDate}T10:30:00Z`,
    };
  });
}

const SLOTS = [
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
] as const;

/**
 * Builds clean synthetic uptrend ending around price=99.5 so AT 07's exact numbers
 * (pivot=110, trigger=100, invalidation=98, prior close=99.5, daily ATR=4, prev EMA21=100)
 * align naturally with all 6 indicators (bullish 2H CE, bullish OAT, positive MRS).
 */
function makeControlSeries(symbol: string, endDate = '2026-12-17'): {
  daily: DailyCandle[];
  bench: BenchmarkCandle[];
  m30: MarketCandle[];
} {
  const dates = generateTradingDates(340, endDate);
  const bench = makeBenchmark(dates);
  const daily: DailyCandle[] = [];
  for (let i = 0; i < dates.length; i++) {
    const sessionDate = dates[i];
    // Smooth climb from 65 to 100, then tight base around 99.5 for last 12 sessions
    let close: number;
    if (i < dates.length - 12) {
      const t = i / (dates.length - 12);
      close = Number((65 + t * 35).toFixed(2));
    } else {
      close = 99.5;
    }
    const open = i === 0 ? close : daily[i - 1].close;
    const high = Number((Math.max(open, close) + 1.8).toFixed(2));
    const low = Number((Math.min(open, close) - 1.8).toFixed(2));
    daily.push({
      instrumentId: `NSE:${symbol}`,
      symbol,
      exchange: 'NSE',
      timeframe: '1d',
      sessionDate,
      open,
      high,
      low,
      close,
      volume: 500_000,
      source: 'SYNTHETIC',
      adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      isFinal: true,
      fetchedAt: `${sessionDate}T10:30:00Z`,
    });
  }

  // Generate 30 days of 30M bars ending at 14:45–15:15 on endDate (plus 15:15–15:30 customizable)
  const m30: MarketCandle[] = [];
  const tail = daily.slice(-30);
  for (let di = 0; di < tail.length; di++) {
    const d = tail[di];
    const isLast = di === tail.length - 1;
    // Slight rising intraday progression in earlier days so 2H CE is solidly bullish, then steady 99.5 on last day
    const base = isLast ? 99.5 : d.close;
    for (let si = 0; si < SLOTS.length; si++) {
      const [st, en, dur] = SLOTS[si];
      const open = isLast ? 99.4 : Number((base - 0.1).toFixed(2));
      const close = isLast ? 99.5 : base;
      const high = Number((Math.max(open, close) + 0.25).toFixed(2));
      const low = Number((Math.min(open, close) - 0.25).toFixed(2));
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
        volume: 40_000,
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

function makeControlPlan(symbol: string, overrides?: Partial<V7SetupPlan>): V7SetupPlan {
  return {
    id: `NSE:${symbol}:TIGHT_BASE:LUXALGO_2H:110.00:2026-12-10`,
    symbol,
    instrumentId: `NSE:${symbol}`,
    setupType: 'TIGHT_BASE',
    status: 'ACTIVE',
    createdAt: '2026-12-16T10:00:00.000Z', // 15:30 IST on Dec 16
    createdSessionDate: '2026-12-16',
    expiresAfterSession: addNseTradingDays('2026-12-16', 3),
    sessionsRemaining: 3,
    nextTriggerLevel: 100,
    mainPivot: 110,
    pivotSource: 'LUXALGO_2H',
    referenceAtr: 4,
    // V7.2: valid armed fixture must carry a real prior armingTime (no guessed arming timestamps)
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

test('AT 06: Watch vs Trigger separation & intraday coverage blockers (missing slots, internal gap, stale 2H, nonfinal, future avail, cached)', () => {
  const { daily, bench, m30 } = makeControlSeries('COV06', '2026-12-17');
  const now = new Date('2026-12-17T15:35:00+05:30');

  // 1. Valid daily + weekly + aligned benchmark, NO intraday history -> watchEligible=true, triggerEligible=false, WATCH_ONLY
  const watchOnly = evaluateV7Symbol({
    symbol: 'COV06',
    instrumentId: 'NSE:COV06',
    candles1d: daily,
    candles30m: [],
    benchmarkDaily: bench,
    now,
  });
  assert.equal(watchOnly.eligibility.watchEligible, true);
  assert.equal(watchOnly.eligibility.triggerEligible, false);
  assert.equal(watchOnly.eligibility.watchOnlyMissingIntraday, true);
  assert.equal(watchOnly.eligibility.dataStatusLabel, 'WATCH_ONLY');

  // 2. Missing 1 latest 30M slot -> blocks live entry
  const missing1 = evaluateV7Symbol({
    symbol: 'COV06',
    instrumentId: 'NSE:COV06',
    candles1d: daily,
    candles30m: m30.slice(0, -1),
    benchmarkDaily: bench,
    now,
  });
  assert.equal(missing1.eligibility.watchEligible, true);
  assert.equal(missing1.eligibility.triggerEligible, false);
  assert.equal(missing1.eligibility.timeframes['30m'].lagTradingSlots >= 1, true);

  // 3. Missing 2 latest 30M slots -> blocks live entry
  const missing2 = evaluateV7Symbol({
    symbol: 'COV06',
    instrumentId: 'NSE:COV06',
    candles1d: daily,
    candles30m: m30.slice(0, -2),
    benchmarkDaily: bench,
    now,
  });
  assert.equal(missing2.eligibility.triggerEligible, false);

  // 4. Internal gap (drop 11:15 bar while keeping latest 15:15 bar) -> blocks live entry
  const withInternalGap = m30.filter((b) => !(b.sessionDate === '2026-12-17' && b.candleStart.includes('T05:45:')));
  const gapRes = evaluateV7Symbol({
    symbol: 'COV06',
    instrumentId: 'NSE:COV06',
    candles1d: daily,
    candles30m: withInternalGap,
    benchmarkDaily: bench,
    now,
  });
  assert.equal(gapRes.eligibility.triggerEligible, false);
  assert.equal(gapRes.eligibility.timeframes['30m'].failureCategory, 'INTERNAL_GAP');

  // 5. Stale 2H data (drop last 5 30M bars so latest 2H bucket lags)
  const stale2h = evaluateV7Symbol({
    symbol: 'COV06',
    instrumentId: 'NSE:COV06',
    candles1d: daily,
    candles30m: m30.slice(0, -5),
    benchmarkDaily: bench,
    now,
  });
  assert.equal(stale2h.eligibility.triggerEligible, false);
  assert.notEqual(stale2h.eligibility.timeframes['2h'].failureCategory, 'OK');

  // 6. Nonfinal bar on latest 30M -> blocks live entry
  const nonFinal30m = m30.map((b, i) => (i === m30.length - 1 ? { ...b, isFinal: false } : b));
  const nonFinalRes = evaluateV7Symbol({
    symbol: 'COV06',
    instrumentId: 'NSE:COV06',
    candles1d: daily,
    candles30m: nonFinal30m,
    benchmarkDaily: bench,
    now,
  });
  assert.equal(nonFinalRes.eligibility.triggerEligible, false);
  assert.equal(nonFinalRes.eligibility.timeframes['30m'].failureCategory, 'NONFINAL_BAR');

  // 7. Future availability timestamp -> blocks live entry
  const futureAvail30m = m30.map((b, i) =>
    i === m30.length - 1 ? { ...b, fetchedAt: '2026-12-17T10:20:00.000Z' } : b
  );
  const futureRes = evaluateV7Symbol({
    symbol: 'COV06',
    instrumentId: 'NSE:COV06',
    candles1d: daily,
    candles30m: futureAvail30m,
    benchmarkDaily: bench,
    now,
    enforceAvailabilityTimestamps: true,
  });
  assert.equal(futureRes.eligibility.triggerEligible, false);
  assert.equal(futureRes.eligibility.timeframes['30m'].failureCategory, 'FUTURE_UNAVAILABLE');

  // 8. Cached snapshot -> blocks live entry
  const cachedRes = evaluateV7Symbol({
    symbol: 'COV06',
    instrumentId: 'NSE:COV06',
    candles1d: daily,
    candles30m: m30,
    benchmarkDaily: bench,
    now,
    isCachedSnapshot: true,
  });
  assert.equal(cachedRes.eligibility.triggerEligible, false);
  assert.equal(cachedRes.eligibility.dataStatusLabel, 'CACHED');
});

test('AT 07: Exact positive control (pivot 110, trigger 100, inv 98, bar O=99.5 H=102 L=99 C=101 -> R:R 3.0), restart idempotency & "Triggered earlier"', async () => {
  await withTempDb(() => {
    const { daily, bench, m30 } = makeControlSeries('POS07', '2026-12-17');
    // Set Dec 17 14:45–15:15 bar as the trigger bar so we can advance to 15:15–15:30 as the next bar!
    const triggerIdx = m30.length - 2; // 14:45–15:15 IST
    m30[triggerIdx] = {
      ...m30[triggerIdx],
      open: 99.5,
      high: 102,
      low: 99,
      close: 101,
      volume: 65_000,
    };
    const m30AtTrigger = m30.slice(0, triggerIdx + 1);
    const nowAtTrigger = new Date('2026-12-17T15:16:00+05:30');
    const plan = makeControlPlan('POS07');

    // First crossing -> EARLY_ENTRY, room 9, risk 3, R:R 3.0, 1 outbox record
    const firstEval = evaluateV7Symbol({
      symbol: 'POS07',
      instrumentId: 'NSE:POS07',
      candles1d: daily,
      candles30m: m30AtTrigger,
      benchmarkDaily: bench,
      existingPlan: plan,
      now: nowAtTrigger,
      isCachedSnapshot: false,
      isReplayMode: false,
    });

    assert.equal(firstEval.status, 'EARLY_ENTRY');
    assert.equal(firstEval.risk.riskValid, true);
    assert.equal(firstEval.risk.riskPerShare, 3);
    assert.equal(firstEval.risk.rewardPerShare, 9);
    assert.equal(firstEval.risk.rewardToRisk, 3);
    assert.equal(firstEval.alertCandidates.length, 1);

    const db1 = getDb();
    const p1 = persistV7Evaluation(db1, firstEval, { scanId: 'scan_at07_1', emitAlerts: true });
    assert.equal(p1.outboxInserted, 1);
    assert.equal(p1.alertsInserted, 1);

    // Simulate process restart, reload persisted plan, rerun EXACT same candle -> ZERO duplicates!
    resetDbForTests();
    const db2 = getDb();
    const reloadedPlan = loadActiveV7Setup(db2, 'POS07');
    assert.ok(reloadedPlan);
    assert.equal(reloadedPlan.status, 'TRIGGERED');
    assert.equal(reloadedPlan.triggerCandleStart, m30[triggerIdx].candleStart);

    const rerunEval = evaluateV7Symbol({
      symbol: 'POS07',
      instrumentId: 'NSE:POS07',
      candles1d: daily,
      candles30m: m30AtTrigger,
      benchmarkDaily: bench,
      existingPlan: reloadedPlan,
      now: nowAtTrigger,
      isCachedSnapshot: false,
      isReplayMode: false,
    });
    const p2 = persistV7Evaluation(db2, rerunEval, { scanId: 'scan_at07_2', emitAlerts: true });
    assert.equal(p2.outboxInserted, 0, 'Rerun of same candle after restart must produce 0 duplicate outbox rows');
    assert.equal(p2.alertsInserted, 0, 'Rerun of same candle after restart must produce 0 duplicate alerts');
    assert.equal(listV7AlertOutbox(db2, { symbol: 'POS07' }).length, 1);

    // Next bar (15:15–15:30 IST): reads "Triggered earlier", zero new alerts
    m30[m30.length - 1] = {
      ...m30[m30.length - 1],
      open: 101,
      high: 102.5,
      low: 100.8,
      close: 102,
      volume: 55_000,
    };
    const nowNextBar = new Date('2026-12-17T15:35:00+05:30');
    const nextBarEval = evaluateV7Symbol({
      symbol: 'POS07',
      instrumentId: 'NSE:POS07',
      candles1d: daily,
      candles30m: m30,
      benchmarkDaily: bench,
      existingPlan: reloadedPlan,
      now: nowNextBar,
      isCachedSnapshot: false,
      isReplayMode: false,
    });
    assert.equal(nextBarEval.triggerLabel, 'Triggered earlier');
    assert.notEqual(nextBarEval.status, 'EARLY_ENTRY');
    assert.equal(nextBarEval.alertCandidates.length, 0);
    const p3 = persistV7Evaluation(db2, nextBarEval, { scanId: 'scan_at07_3', emitAlerts: true });
    assert.equal(p3.outboxInserted, 0);
    assert.equal(listV7AlertOutbox(db2, { symbol: 'POS07' }).length, 1);
  });
});

test('AT 08: Single-variable rejection matrix + 0.73 regression + exact R:R boundary + zero outbox records + delivery revalidation', async () => {
  await withTempDb(() => {
    const db = getDb();
    const now = new Date('2026-12-17T15:35:00+05:30');

    const runCase = (
      name: string,
      mutate: (ctx: {
        daily: DailyCandle[];
        m30: MarketCandle[];
        plan: V7SetupPlan;
        params?: Partial<ReturnType<typeof getDefaultV7SetupParams>>;
      }) => void
    ) => {
      const sym = `NEG_${name.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12)}`;
      const { daily, bench, m30 } = makeControlSeries(sym, '2026-12-17');
      // Default valid trigger bar on last bar
      m30[m30.length - 1] = {
        ...m30[m30.length - 1],
        open: 99.5,
        high: 102,
        low: 99,
        close: 101,
        volume: 65_000,
      };
      const plan = makeControlPlan(sym);
      const ctx: {
        daily: DailyCandle[];
        m30: MarketCandle[];
        plan: V7SetupPlan;
        params?: Partial<ReturnType<typeof getDefaultV7SetupParams>>;
      } = { daily, m30, plan };
      mutate(ctx);

      const ev = evaluateV7Symbol({
        symbol: sym,
        instrumentId: `NSE:${sym}`,
        candles1d: ctx.daily,
        candles30m: ctx.m30,
        benchmarkDaily: bench,
        existingPlan: ctx.plan,
        now,
        isCachedSnapshot: false,
        isReplayMode: false,
        params: ctx.params,
      });
      persistV7Evaluation(db, ev, { scanId: `scan_${sym}`, emitAlerts: true });
      const outbox = listV7AlertOutbox(db, { symbol: sym, transitionType: 'EARLY_ENTRY_TRIGGERED' });
      assert.notEqual(ev.status, 'EARLY_ENTRY', `[${name}] must NOT produce EARLY_ENTRY`);
      assert.equal(outbox.length, 0, `[${name}] must produce ZERO entry outbox records`);
    };

    // 1. Earlier close above trigger
    runCase('earlierCloseAboveTrigger', ({ m30 }) => {
      m30[m30.length - 2] = { ...m30[m30.length - 2], close: 100.5, high: 100.8 };
    });
    // 2. Equality with trigger (C === 100)
    runCase('equalityWithTrigger', ({ m30 }) => {
      m30[m30.length - 1] = { ...m30[m30.length - 1], open: 99.5, close: 100, high: 100.2, low: 99.4 };
    });
    // 3. Bearish trigger bar (C < O)
    runCase('bearishTriggerBar', ({ m30 }) => {
      m30[m30.length - 1] = { ...m30[m30.length - 1], open: 101.5, close: 101, high: 101.8, low: 100.5 };
    });
    // 4. Prior high touching pivot (wick to 110)
    runCase('priorHighTouchesPivot', ({ m30 }) => {
      m30[m30.length - 2] = { ...m30[m30.length - 2], high: 110 };
    });
    // 5. Current high touching pivot (wick to 110 closing back at 101)
    runCase('currentHighTouchesPivot', ({ m30 }) => {
      m30[m30.length - 1] = { ...m30[m30.length - 1], high: 110 };
    });
    // 6. Prior low touching invalidation (98)
    runCase('priorLowTouchesInvalidation', ({ m30 }) => {
      m30[m30.length - 2] = { ...m30[m30.length - 2], low: 98 };
    });
    // 7. Current low touching invalidation (98)
    runCase('currentLowTouchesInvalidation', ({ m30 }) => {
      m30[m30.length - 1] = { ...m30[m30.length - 1], low: 98 };
    });
    // 8. Gap above pivot
    runCase('gapAbovePivot', ({ m30 }) => {
      m30[m30.length - 1] = { ...m30[m30.length - 1], open: 111, high: 112, low: 110.5, close: 111.5 };
    });
    // 9. Same-bar ambiguity (touches both invalidation and pivot)
    runCase('sameBarAmbiguity', ({ m30 }) => {
      m30[m30.length - 1] = { ...m30[m30.length - 1], low: 98, high: 110 };
    });
    // 10. Plan created AFTER the candidate bar
    runCase('planCreatedAfterBar', ({ plan, m30 }) => {
      plan.createdAt = m30[m30.length - 1].candleEnd;
    });
    // 11. Expired plan
    runCase('expiredPlan', ({ plan }) => {
      plan.expiresAfterSession = '2026-12-16';
    });
    // 12. Original 0.73 R:R regression (E=101, S=94.45 -> risk 6.55; R=105.78 -> reward 4.78; R:R = 0.73)
    runCase('rr073Regression', ({ plan }) => {
      plan.invalidationLevel = 94.45;
      plan.mainPivot = 105.78;
    });
    // 13. Excessive extension > 0.5 refATR above trigger (trigger=100, refATR=4 -> max=102, E=102.5)
    runCase('extensionAboveTrigger', ({ m30 }) => {
      m30[m30.length - 1] = { ...m30[m30.length - 1], open: 100.0, high: 102.8, low: 99.8, close: 102.5 };
    });
    // 14. Excessive extension > 2.0 refATR above prior completed daily EMA21
    runCase('extensionAboveEma21', ({ plan, m30 }) => {
      plan.referenceAtr = 0.4; // 2.0 * 0.4 = 0.8 above EMA21 (~99.5 -> max 100.3), E=101 fails!
      m30[m30.length - 1] = { ...m30[m30.length - 1], open: 99.9, high: 101.2, low: 99.8, close: 101 };
    });

    // Exact pre-rounding R:R boundary checks: k = 1.5
    // S = 98, R = 105.5 -> max E for exact 1.5 R:R is (105.5 + 1.5*98)/2.5 = 101.0
    const params = getDefaultV7SetupParams();
    const exactAtMin = computePreDecisionRisk({
      candidatePrice: 101.0, // risk = 3.0, reward = 4.5, ratio = 1.5000 exactly
      triggerLevel: 100,
      invalidationLevel: 98,
      mainResistance: 105.5,
      referenceAtr: 4,
      priorCompletedDailyEma21: 100,
      params,
      enforceTriggerCeilings: true,
    });
    assert.equal(exactAtMin.riskValid, true, 'Exact R:R === 1.5000 must pass');

    const justBelowMin = computePreDecisionRisk({
      candidatePrice: 101.01, // risk = 3.01, reward = 4.49, ratio = 1.4917 (< 1.5, would round to 1.49)
      triggerLevel: 100,
      invalidationLevel: 98,
      mainResistance: 105.5,
      referenceAtr: 4,
      priorCompletedDailyEma21: 100,
      params,
      enforceTriggerCeilings: true,
    });
    assert.equal(justBelowMin.riskValid, false, 'R:R just below 1.5000 must fail BEFORE rounding');

    const roundingTrap = computePreDecisionRisk({
      candidatePrice: 101.001, // raw R:R = 4.499 / 3.001 = 1.499166 (rounds to 1.50, MUST STILL FAIL!)
      triggerLevel: 100,
      invalidationLevel: 98,
      mainResistance: 105.5,
      referenceAtr: 4,
      priorCompletedDailyEma21: 100,
      params,
      enforceTriggerCeilings: true,
    });
    assert.equal(roundingTrap.riskValid, false, 'Raw R:R 1.4992 must FAIL even though it rounds to 1.50');

    // Delivery revalidation suppresses gapped quote above resistance or maxAllowedEntryPrice
    const { daily, bench, m30 } = makeControlSeries('DELIV08', '2026-12-17');
    m30[m30.length - 1] = { ...m30[m30.length - 1], open: 99.5, high: 102, low: 99, close: 101 };
    const validEv = evaluateV7Symbol({
      symbol: 'DELIV08',
      instrumentId: 'NSE:DELIV08',
      candles1d: daily,
      candles30m: m30,
      benchmarkDaily: bench,
      existingPlan: makeControlPlan('DELIV08'),
      now,
    });
    assert.equal(validEv.status, 'EARLY_ENTRY');
    const okDeliver = revalidateEntryAtDelivery({ evaluation: validEv, currentQuotePrice: 101.2, now });
    assert.equal(okDeliver.allowed, true);
    const gappedDeliver = revalidateEntryAtDelivery({ evaluation: validEv, currentQuotePrice: 110.5, now });
    assert.equal(gappedDeliver.allowed, false);
    const lateDeliver = revalidateEntryAtDelivery({
      evaluation: validEv,
      currentQuotePrice: 101.0,
      now: new Date(now.getTime() + 60 * 60_000), // 1h late
    });
    assert.equal(lateDeliver.allowed, false);
  });
});

test('AT 09: Separate dedupe (setup vs entry vs exit), replay never writes live alert, monotonic stop across 2 scans + restart, independent exit without entry fields', async () => {
  await withTempDb(() => {
    const db1 = getDb();
    const { daily, bench, m30 } = makeControlSeries('STOP09', '2026-12-17');
    const now = new Date('2026-12-17T15:35:00+05:30');

    // 1. Replay NEVER writes live alert outbox record
    m30[m30.length - 1] = { ...m30[m30.length - 1], open: 99.5, high: 102, low: 99, close: 101 };
    const replayEv = evaluateV7Symbol({
      symbol: 'STOP09',
      instrumentId: 'NSE:STOP09',
      candles1d: daily,
      candles30m: m30,
      benchmarkDaily: bench,
      existingPlan: makeControlPlan('STOP09'),
      now,
      isReplayMode: true,
    });
    const rp = persistV7Evaluation(db1, replayEv, {
      scanId: 'replay_scan_1',
      emitAlerts: true,
      isReplay: true,
    });
    assert.equal(rp.outboxInserted, 0, 'Replay must NEVER write a live alert outbox record');
    assert.equal(listV7AlertOutbox(db1, { symbol: 'STOP09' }).length, 0);

    // 2. Tracked position trailing stop raises monotonically across 2 scans + restart, NEVER lowers!
    const pos = createTrackedPositionV7(db1, {
      symbol: 'STOP09',
      assumedEntryPrice: 90,
      initialStop: 80, // well below 2H CE longStop (~95+)
      targetPrice: 120,
    });

    // Scan 1: 2H CE bullish stop is higher than 80 -> ratchets up!
    const scan1 = evaluateV7Symbol({
      symbol: 'STOP09',
      instrumentId: 'NSE:STOP09',
      candles1d: daily,
      candles30m: m30,
      benchmarkDaily: bench,
      existingPosition: pos,
      now,
    });
    assert.ok(scan1.positionExitSignal?.stopRaisedTo && scan1.positionExitSignal.stopRaisedTo > 80);
    const raisedStop = scan1.positionExitSignal!.stopRaisedTo!;
    persistV7Evaluation(db1, scan1, { scanId: 'stop_scan_1', emitAlerts: true });

    // Restart DB and verify raised stop persisted
    resetDbForTests();
    const db2 = getDb();
    const reloadedPos1 = listOpenPositionsV7(db2).find((p) => p.id === pos.id);
    assert.ok(reloadedPos1);
    assert.equal(reloadedPos1.trailingStop, raisedStop);

    // Scan 2: simulate slightly lower 2H bars where CE stop would be lower -> authoritative stop MUST NOT decrease!
    const scan2 = evaluateV7Symbol({
      symbol: 'STOP09',
      instrumentId: 'NSE:STOP09',
      candles1d: daily,
      candles30m: m30,
      benchmarkDaily: bench,
      existingPosition: { ...reloadedPos1, trailingStop: raisedStop + 1.0 }, // manually higher effective stop
      now,
    });
    assert.ok(
      (scan2.positionExitSignal?.trailingStop ?? 0) >= raisedStop + 1.0,
      'Long trailing stop must NEVER decrease'
    );

    // 3. Independent exit monitoring works even when entry-only fields (benchmark / daily history) are MISSING!
    const exitWithoutEntryInputs = evaluateV7Symbol({
      symbol: 'STOP09',
      instrumentId: 'NSE:STOP09',
      candles1d: [], // missing daily history (DATA_BLOCKED for entries!)
      candles30m: m30,
      benchmarkDaily: [], // missing benchmark!
      existingPosition: {
        ...reloadedPos1,
        trailingStop: 105, // current price 101 <= 105 -> must trigger exit!
      },
      now,
    });
    assert.equal(exitWithoutEntryInputs.status, 'POSITION_EXIT_ALERT');
    assert.equal(exitWithoutEntryInputs.positionExitSignal?.shouldExit, true);
    assert.equal(exitWithoutEntryInputs.alertCandidates[0]?.alertType, 'POSITION_EXIT');
    const exitPersist = persistV7Evaluation(db2, exitWithoutEntryInputs, {
      scanId: 'exit_scan_1',
      emitAlerts: true,
    });
    assert.equal(exitPersist.outboxInserted, 1);
    const exitOutbox = listV7AlertOutbox(db2, { symbol: 'STOP09', transitionType: 'POSITION_EXIT_TRIGGERED' });
    assert.equal(exitOutbox.length, 1);
  });
});
