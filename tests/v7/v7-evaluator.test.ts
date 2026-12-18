import assert from 'node:assert/strict';
import test from 'node:test';
import type { BenchmarkCandle, DailyCandle, MarketCandle } from '../../server/types.ts';
import { addNseTradingDays } from '../../server/jobs/calendar.ts';
import { evaluateV7Symbol } from '../../server/quant/v7/evaluator.ts';
import type { V7SetupPlan } from '../../server/quant/v7/types.ts';

function generateTradingDates(count: number, endDateStr = '2026-12-17'): string[] {
  const dates: string[] = [];
  const d = new Date(`${endDateStr}T00:00:00Z`);
  while (dates.length < count) {
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) {
      dates.push(d.toISOString().slice(0, 10));
    }
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return dates.reverse();
}

function makeBenchmark(dates: string[], startClose = 20000, drift = 0.0002): BenchmarkCandle[] {
  let price = startClose;
  return dates.map((sessionDate) => {
    const open = price;
    price = Number((price * (1 + drift)).toFixed(2));
    return {
      symbol: 'NIFTY500',
      exchange: 'NSE',
      timeframe: '1d',
      sessionDate,
      open,
      high: Number((Math.max(open, price) * 1.004).toFixed(2)),
      low: Number((Math.min(open, price) * 0.996).toFixed(2)),
      close: price,
      volume: 1000000,
      source: 'SYNTHETIC',
      isFinal: true,
      fetchedAt: `${sessionDate}T10:30:00Z`,
    };
  });
}

function makeUptrendDaily(
  symbol: string,
  dates: string[],
  opts?: {
    baseStartPrice?: number;
    endConsolidationDays?: number;
    pullbackTail?: boolean;
    breakoutLastBar?: boolean;
    extendedTail?: boolean;
  }
): DailyCandle[] {
  const start = opts?.baseStartPrice ?? 1000;
  const consDays = opts?.endConsolidationDays ?? 18;
  const total = dates.length;
  const candles: DailyCandle[] = [];
  let price = start;

  for (let i = 0; i < total; i++) {
    const sessionDate = dates[i];
    const inTail = i >= total - consDays;
    let open = price;
    let close = price;
    let high = price;
    let low = price;
    let volume = 500000;

    if (!inTail) {
      // Smooth stage-2 uptrend outperforming benchmark
      const step = 1 + 0.0022 + Math.sin(i / 6) * 0.0015;
      close = Number((price * step).toFixed(2));
      high = Number((Math.max(open, close) * 1.012).toFixed(2));
      low = Number((Math.min(open, close) * 0.99).toFixed(2));
      volume = 650000;
    } else if (opts?.extendedTail) {
      // Parabolic run > 25% above EMA50
      close = Number((price * 1.022).toFixed(2));
      high = Number((close * 1.01).toFixed(2));
      low = Number((open * 0.995).toFixed(2));
      volume = 950000;
    } else {
      const tailIdx = i - (total - consDays);
      // Establish a clean swing resistance peak early in the base so LuxAlgo/OAT detect overhead pivot
      const peakAnchor = candles[total - consDays - 1].close;
      if (tailIdx < 5) {
        const wave = [1.02, 1.045, 1.052, 1.035, 1.015][tailIdx];
        close = Number((peakAnchor * wave).toFixed(2));
        high = Number((close * 1.008).toFixed(2));
        low = Number((close * 0.992).toFixed(2));
        volume = 520000;
      } else if (opts?.breakoutLastBar && i === total - 1) {
        close = Number((peakAnchor * 1.085).toFixed(2));
        open = Number((peakAnchor * 1.03).toFixed(2));
        high = Number((close * 1.01).toFixed(2));
        low = Number((open * 0.995).toFixed(2));
        volume = 1600000;
      } else if (opts?.pullbackTail) {
        const offset = 1.002 - Math.min(0.015, (tailIdx - 5) * 0.001) + (tailIdx % 2 === 0 ? 0.003 : -0.003);
        close = Number((peakAnchor * offset).toFixed(2));
        high = Number((close * 1.007).toFixed(2));
        low = Number((close * 0.992).toFixed(2));
        volume = 300000;
      } else {
        // Gentle rising right side of tight base below peakAnchor * 1.052 so 2H CE stays bullish
        const progress = (tailIdx - 5) / Math.max(1, consDays - 6);
        const tight = 1.015 + progress * 0.022 + Math.sin(tailIdx) * 0.002;
        close = Number((peakAnchor * tight).toFixed(2));
        high = Number((close * 1.003).toFixed(2));
        low = Number((close * 0.997).toFixed(2));
        volume = 280000;
      }
    }

    candles.push({
      instrumentId: `NSE:${symbol}`,
      symbol,
      exchange: 'NSE',
      timeframe: '1d',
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
    price = close;
  }

  return candles;
}

const NSE_SLOTS_IST = [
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

function make30mFromDaily(
  symbol: string,
  dailyTail: DailyCandle[],
  opts?: {
    bearishLast2h?: boolean;
    customLastBar?: { open: number; high: number; low: number; close: number; volume: number };
  }
): MarketCandle[] {
  const out: MarketCandle[] = [];
  for (let dIdx = 0; dIdx < dailyTail.length; dIdx++) {
    const d = dailyTail[dIdx];
    const isLastDay = dIdx === dailyTail.length - 1;
    const baseClose = d.close;

    for (let sIdx = 0; sIdx < NSE_SLOTS_IST.length; sIdx++) {
      const [startT, endT, dur] = NSE_SLOTS_IST[sIdx];
      const frac = (sIdx + 1) / NSE_SLOTS_IST.length;
      let cPrice = Number((d.open + (baseClose - d.open) * frac).toFixed(2));
      let open = sIdx === 0 ? d.open : out[out.length - 1].close;
      let high = Number((Math.max(open, cPrice) * 1.003).toFixed(2));
      let low = Number((Math.min(open, cPrice) * 0.997).toFixed(2));
      let volume = Math.round(d.volume / 13);

      if (opts?.bearishLast2h && dIdx >= dailyTail.length - 4) {
        // Start elevated then sell off sharply across recent 2H sessions so 2H CE is genuinely BEARISH
        const dayRel = dIdx - (dailyTail.length - 4); // 0..3
        const mult = dayRel === 0 ? 1.12 : dayRel === 1 ? 1.08 : dayRel === 2 ? 1.04 : 0.995;
        cPrice = Number((baseClose * mult).toFixed(2));
        open = Number((cPrice * 1.006).toFixed(2));
        high = Number((open * 1.005).toFixed(2));
        low = Number((cPrice * 0.992).toFixed(2));
      }

      if (isLastDay && sIdx === NSE_SLOTS_IST.length - 1 && opts?.customLastBar) {
        open = opts.customLastBar.open;
        high = opts.customLastBar.high;
        low = opts.customLastBar.low;
        cPrice = opts.customLastBar.close;
        volume = opts.customLastBar.volume;
      }

      const candleStart = new Date(`${d.sessionDate}T${startT}:00+05:30`).toISOString();
      const candleEnd = new Date(`${d.sessionDate}T${endT}:00+05:30`).toISOString();

      out.push({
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
        close: cPrice,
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
  return out;
}

test('Baseline 6-module regression: preserves separate raw outputs for MRS, DSP, OAT, VCP, LuxAlgo S&R, and 2H CE', () => {
  const dates = generateTradingDates(420, '2026-12-17');
  const bench = makeBenchmark(dates);
  const daily = makeUptrendDaily('LEADTEST', dates);
  const m30 = make30mFromDaily('LEADTEST', daily.slice(-30));
  const now = new Date('2026-12-17T15:35:00+05:30');

  const res = evaluateV7Symbol({
    symbol: 'LEADTEST',
    instrumentId: 'NSE:LEADTEST',
    candles1d: daily,
    candles30m: m30,
    benchmarkDaily: bench,
    benchmarkSymbol: 'NIFTY500',
    now,
    isReplayMode: true,
  });

  assert.equal(res.eligibility.watchEligible, true);
  assert.equal(res.eligibility.triggerEligible, true);
  assert.equal(res.rawModules.mrs.isValid, true);
  assert.equal(res.rawModules.dsp.isValid, true);
  assert.equal(res.rawModules.oat.isValid, true);
  assert.equal(res.rawModules.vcp.isValid, true);
  assert.equal(res.rawModules.sr2h.isValid, true);
  assert.equal(res.rawModules.sr1d.isValid, true);
  assert.equal(res.rawModules.ce2h.isValid, true);
  assert.ok(Number(res.rawModules.mrs.metrics.mansfieldRs) > 0, 'Weekly MRS should be positive for outperforming uptrend');
  assert.ok(Number(res.rawModules.oat.metrics.trendScore) >= 6, 'OAT Minervini v5 trend count should be strong');
});

test('Case A anti-mislabel regression: active daily breakout is NEVER classified as PREPARING or EARLY_ENTRY', () => {
  const dates = generateTradingDates(420, '2026-12-17');
  const bench = makeBenchmark(dates);
  const daily = makeUptrendDaily('ANANDTEST', dates, { breakoutLastBar: true });
  const m30 = make30mFromDaily('ANANDTEST', daily.slice(-30));
  const now = new Date('2026-12-17T15:35:00+05:30');

  const res = evaluateV7Symbol({
    symbol: 'ANANDTEST',
    instrumentId: 'NSE:ANANDTEST',
    candles1d: daily,
    candles30m: m30,
    benchmarkDaily: bench,
    now,
    isReplayMode: true,
  });

  assert.notEqual(res.status, 'PREPARING');
  assert.notEqual(res.status, 'EARLY_ENTRY');
  assert.ok(
    ['FRESH_BREAKOUT', 'POST_BREAKOUT', 'EXTENDED', 'BREAKOUT_TIME_UNVERIFIED'].includes(res.status),
    `Expected breakout/post-breakout classification, got ${res.status}`
  );
});

test('Case C synthetic timing matrix: low-R:R (~0.73) TIMINGTEST is rejected, valid R:R (>= 1.5) fires EARLY_ENTRY, and RESISTANCE_TESTED / INVALIDATED / EXPIRED work', () => {
  const dates = generateTradingDates(420, '2026-12-17');
  const bench = makeBenchmark(dates);
  const daily = makeUptrendDaily('TIMINGTEST', dates, { endConsolidationDays: 18 });
  const lastClose = daily[daily.length - 1].close;

  // 1a. Phase 0 Audit Repro B (Negative Test):
  // Original TIMINGTEST fixture: entry ~2569.74, resistance ~2666.23, stop ~2437.70
  // -> reward ~96.49, risk ~132.04, reward/risk ~0.73 (< configured minimum).
  // MUST NOT trigger EARLY_ENTRY and MUST emit 0 alert candidates when riskValid is false.
  const lowRrPlan: V7SetupPlan = {
    id: 'TIMINGTEST:TIGHT_BASE:2026-12-16',
    symbol: 'TIMINGTEST',
    setupType: 'TIGHT_BASE',
    status: 'ACTIVE',
    createdAt: '2026-12-16T10:00:00.000Z',
    createdSessionDate: '2026-12-16',
    expiresAfterSession: addNseTradingDays('2026-12-16', 3),
    sessionsRemaining: 3,
    nextTriggerLevel: Number((lastClose * 1.005).toFixed(2)),
    mainPivot: Number((lastClose * 1.05).toFixed(2)),
    pivotSource: 'LUXALGO_2H',
    invalidationLevel: Number((lastClose * 0.96).toFixed(2)),
    supportReference: Number((lastClose * 0.98).toFixed(2)),
    supportSource: 'DAILY_EMA21',
    roomToResistancePct: 4.48,
    rewardToRisk: 0.73,
    triggeredAt: null,
    triggeredPrice: null,
    triggerCandleStart: null,
    invalidationReason: null,
  };

  const trigPrice = Number((lastClose * 1.012).toFixed(2));
  const m30Trigger = make30mFromDaily('TIMINGTEST', daily.slice(-30), {
    customLastBar: {
      open: Number((lastClose * 1.001).toFixed(2)),
      high: Number((trigPrice * 1.002).toFixed(2)),
      low: Number((lastClose * 0.999).toFixed(2)),
      close: trigPrice,
      volume: 120000,
    },
  });

  const now = new Date('2026-12-17T15:35:00+05:30');
  const rejectedLowRr = evaluateV7Symbol({
    symbol: 'TIMINGTEST',
    instrumentId: 'NSE:TIMINGTEST',
    candles1d: daily,
    candles30m: m30Trigger,
    benchmarkDaily: bench,
    existingPlan: lowRrPlan,
    now,
    isReplayMode: true,
    isCachedSnapshot: false,
  });

  assert.equal(rejectedLowRr.risk.riskValid, false, 'TIMINGTEST with R:R ~0.73 must fail risk validation');
  assert.notEqual(
    rejectedLowRr.status,
    'EARLY_ENTRY',
    'Invalid R:R (~0.73) must NEVER be promoted to EARLY_ENTRY'
  );
  assert.equal(
    rejectedLowRr.alertCandidates.length,
    0,
    'Invalid R:R (~0.73) must NEVER create an alert candidate'
  );

  // 1b. Separate genuinely valid positive fixture (tight structural invalidation, R:R >= 2.0)
  // V7.2: valid armed fixture carries a real prior armingTime (plans without armingTime are rejected)
  const validPlan: V7SetupPlan = {
    ...lowRrPlan,
    id: 'TIMINGTEST:TIGHT_BASE:2026-12-16:VALID',
    armingTime: lowRrPlan.createdAt,
    watchOnlyIncomplete: false,
    nextTriggerLevel: Number((lastClose * 1.003).toFixed(2)),
    mainPivot: Number((lastClose * 1.06).toFixed(2)),
    invalidationLevel: Number((lastClose * 0.992).toFixed(2)),
    supportReference: Number((lastClose * 0.995).toFixed(2)),
    roomToResistancePct: 5.68,
    rewardToRisk: 2.5,
  };
  const validTrigPrice = Number((lastClose * 1.006).toFixed(2));
  const m30ValidTrigger = make30mFromDaily('TIMINGTEST', daily.slice(-30), {
    customLastBar: {
      open: Number((lastClose * 1.001).toFixed(2)),
      high: Number((validTrigPrice * 1.001).toFixed(2)),
      low: Number((lastClose * 0.999).toFixed(2)),
      close: validTrigPrice,
      volume: 120000,
    },
  });
  const triggered = evaluateV7Symbol({
    symbol: 'TIMINGTEST',
    instrumentId: 'NSE:TIMINGTEST',
    candles1d: daily,
    candles30m: m30ValidTrigger,
    benchmarkDaily: bench,
    existingPlan: validPlan,
    now,
    isReplayMode: true,
    isCachedSnapshot: false,
  });

  assert.equal(triggered.risk.riskValid, true, 'Positive fixture with R:R >= 2.0 must pass risk validation');
  assert.equal(triggered.status, 'EARLY_ENTRY');
  assert.equal(triggered.dashboardGroup, 'EARLY_ENTRIES');
  assert.equal(triggered.triggerLabel, 'MarketLens early entry');
  assert.equal(triggered.alertCandidates.length, 1);
  assert.equal(triggered.alertCandidates[0].alertType, 'MARKETLENS_EARLY_ENTRY');

  const plan = lowRrPlan;

  // 2. Resistance tested when price reaches mainPivot
  const m30AtResistance = make30mFromDaily('TIMINGTEST', daily.slice(-30), {
    customLastBar: {
      open: Number((lastClose * 1.03).toFixed(2)),
      high: Number((plan.mainPivot * 1.005).toFixed(2)),
      low: Number((lastClose * 1.025).toFixed(2)),
      close: Number((plan.mainPivot * 1.002).toFixed(2)),
      volume: 120000,
    },
  });
  const tested = evaluateV7Symbol({
    symbol: 'TIMINGTEST',
    instrumentId: 'NSE:TIMINGTEST',
    candles1d: daily,
    candles30m: m30AtResistance,
    benchmarkDaily: bench,
    existingPlan: plan,
    now,
    isReplayMode: true,
  });
  assert.equal(tested.status, 'RESISTANCE_TESTED');

  // 3. Invalidated when price breaches invalidationLevel
  const m30Invalidated = make30mFromDaily('TIMINGTEST', daily.slice(-30), {
    customLastBar: {
      open: Number((plan.invalidationLevel * 1.005).toFixed(2)),
      high: Number((plan.invalidationLevel * 1.008).toFixed(2)),
      low: Number((plan.invalidationLevel * 0.985).toFixed(2)),
      close: Number((plan.invalidationLevel * 0.99).toFixed(2)),
      volume: 90000,
    },
  });
  const invalidated = evaluateV7Symbol({
    symbol: 'TIMINGTEST',
    instrumentId: 'NSE:TIMINGTEST',
    candles1d: daily,
    candles30m: m30Invalidated,
    benchmarkDaily: bench,
    existingPlan: plan,
    now,
    isReplayMode: true,
  });
  assert.equal(invalidated.status, 'INVALIDATED');

  // 4. Expired when current date exceeds 3-session expiry
  const expiredPlan: V7SetupPlan = { ...plan, expiresAfterSession: '2026-12-16' };
  const expired = evaluateV7Symbol({
    symbol: 'TIMINGTEST',
    instrumentId: 'NSE:TIMINGTEST',
    candles1d: daily,
    candles30m: m30Trigger,
    benchmarkDaily: bench,
    existingPlan: expiredPlan,
    now,
    isReplayMode: true,
  });
  assert.equal(expired.status, 'EXPIRED');
});

test('Case D guardrails: cached snapshot suppresses live alerts, bearish 2H CE blocks early trigger, extension blocks entry', () => {
  const dates = generateTradingDates(420, '2026-12-17');
  const bench = makeBenchmark(dates);
  const daily = makeUptrendDaily('GUARDTEST', dates);
  const lastClose = daily[daily.length - 1].close;
  const now = new Date('2026-12-17T15:35:00+05:30');

  const plan: V7SetupPlan = {
    id: 'GUARDTEST:TIGHT_BASE:2026-12-16',
    symbol: 'GUARDTEST',
    setupType: 'TIGHT_BASE',
    status: 'ACTIVE',
    createdAt: '2026-12-16T10:00:00.000Z',
    createdSessionDate: '2026-12-16',
    expiresAfterSession: addNseTradingDays('2026-12-16', 3),
    sessionsRemaining: 3,
    nextTriggerLevel: Number((lastClose * 1.005).toFixed(2)),
    mainPivot: Number((lastClose * 1.05).toFixed(2)),
    pivotSource: 'LUXALGO_2H',
    invalidationLevel: Number((lastClose * 0.96).toFixed(2)),
    supportReference: Number((lastClose * 0.98).toFixed(2)),
    supportSource: 'DAILY_EMA21',
    roomToResistancePct: 4.48,
    rewardToRisk: 1.0,
    triggeredAt: null,
    triggeredPrice: null,
    triggerCandleStart: null,
    invalidationReason: null,
  };

  // Cached snapshot suppresses live alerts and sets triggerEligible=false
  const m30Trigger = make30mFromDaily('GUARDTEST', daily.slice(-30), {
    customLastBar: {
      open: Number((lastClose * 1.001).toFixed(2)),
      high: Number((lastClose * 1.015).toFixed(2)),
      low: Number((lastClose * 0.999).toFixed(2)),
      close: Number((lastClose * 1.012).toFixed(2)),
      volume: 120000,
    },
  });
  const cachedRes = evaluateV7Symbol({
    symbol: 'GUARDTEST',
    instrumentId: 'NSE:GUARDTEST',
    candles1d: daily,
    candles30m: m30Trigger,
    benchmarkDaily: bench,
    existingPlan: plan,
    now,
    isCachedSnapshot: true,
    isReplayMode: true,
  });
  assert.equal(cachedRes.eligibility.isCachedSnapshot, true);
  assert.equal(cachedRes.eligibility.triggerEligible, false);
  assert.equal(cachedRes.alertCandidates.length, 0);

  // Bearish 2H CE blocks 30M early trigger
  const m30Bearish2h = make30mFromDaily('GUARDTEST', daily.slice(-30), {
    bearishLast2h: true,
    customLastBar: {
      open: Number((lastClose * 1.001).toFixed(2)),
      high: Number((lastClose * 1.015).toFixed(2)),
      low: Number((lastClose * 0.999).toFixed(2)),
      close: Number((lastClose * 1.012).toFixed(2)),
      volume: 120000,
    },
  });
  const ceBlocked = evaluateV7Symbol({
    symbol: 'GUARDTEST',
    instrumentId: 'NSE:GUARDTEST',
    candles1d: daily,
    candles30m: m30Bearish2h,
    benchmarkDaily: bench,
    existingPlan: plan,
    now,
    isReplayMode: true,
  });
  assert.equal(ceBlocked.rawModules.ce2h.trendState, 'BEARISH', 'Synthetic 2H breakdown should flip 2H CE bearish');
  assert.notEqual(ceBlocked.status, 'EARLY_ENTRY', 'Bearish 2H Chandelier Exit must block early trigger');

  // OAT extension (>15% above EMA50) blocks new entry
  const extendedDaily = makeUptrendDaily('EXTTEST', dates, { extendedTail: true });
  const m30Ext = make30mFromDaily('EXTTEST', extendedDaily.slice(-30));
  const extRes = evaluateV7Symbol({
    symbol: 'EXTTEST',
    instrumentId: 'NSE:EXTTEST',
    candles1d: extendedDaily,
    candles30m: m30Ext,
    benchmarkDaily: bench,
    now,
    isReplayMode: true,
  });
  assert.equal(extRes.status, 'EXTENDED');
});

test('Case D diagnostics & causality: missing benchmark, newly listed, causal immutability, and independent position exit', () => {
  const dates = generateTradingDates(420, '2026-12-17');
  const bench = makeBenchmark(dates);
  const daily = makeUptrendDaily('DIAGTEST', dates);
  const m30 = make30mFromDaily('DIAGTEST', daily.slice(-30));
  const now = new Date('2026-12-17T15:35:00+05:30');

  // 1. Missing benchmark -> DATA_BLOCKED + MISSING_BENCHMARK
  const missingBench = evaluateV7Symbol({
    symbol: 'DIAGTEST',
    instrumentId: 'NSE:DIAGTEST',
    candles1d: daily,
    candles30m: m30,
    benchmarkDaily: [],
    now,
    isReplayMode: true,
  });
  assert.equal(missingBench.status, 'DATA_BLOCKED');
  assert.equal(missingBench.eligibility.timeframes['1w'].failureCategory, 'MISSING_BENCHMARK');

  // 2. Short history without verified listingDate MUST report MISSING_HISTORY (never guess NEWLY_LISTED);
  //    with verified recent listingDate, it reports NEWLY_LISTED.
  const ipoDaily = daily.slice(-90);
  const unknownListingAge = evaluateV7Symbol({
    symbol: 'IPOTEST',
    instrumentId: 'NSE:IPOTEST',
    candles1d: ipoDaily,
    candles30m: make30mFromDaily('IPOTEST', ipoDaily.slice(-30)),
    benchmarkDaily: bench,
    now,
    isReplayMode: true,
    listingDate: null,
  });
  assert.equal(unknownListingAge.status, 'DATA_BLOCKED');
  assert.equal(unknownListingAge.eligibility.timeframes['1d'].failureCategory, 'MISSING_HISTORY');

  const newlyListed = evaluateV7Symbol({
    symbol: 'IPOTEST',
    instrumentId: 'NSE:IPOTEST',
    candles1d: ipoDaily,
    candles30m: make30mFromDaily('IPOTEST', ipoDaily.slice(-30)),
    benchmarkDaily: bench,
    now,
    isReplayMode: true,
    listingDate: ipoDaily[0].sessionDate,
  });
  assert.equal(newlyListed.status, 'DATA_BLOCKED');
  assert.equal(newlyListed.eligibility.timeframes['1d'].failureCategory, 'NEWLY_LISTED');

  // 3. Causal immutability: appending future candles beyond `now` does not alter evaluation at `now`
  const cutNow = new Date('2026-12-16T15:35:00+05:30');
  const evalAtDec16Base = evaluateV7Symbol({
    symbol: 'DIAGTEST',
    instrumentId: 'NSE:DIAGTEST',
    candles1d: daily.slice(0, -1),
    candles30m: m30.filter((c) => c.sessionDate <= '2026-12-16'),
    benchmarkDaily: bench.slice(0, -1),
    now: cutNow,
    isReplayMode: true,
  });
  const evalAtDec16WithFuture = evaluateV7Symbol({
    symbol: 'DIAGTEST',
    instrumentId: 'NSE:DIAGTEST',
    candles1d: daily, // includes 2026-12-17
    candles30m: m30, // includes 2026-12-17
    benchmarkDaily: bench,
    now: cutNow,
    isReplayMode: true,
  });
  assert.equal(evalAtDec16Base.status, evalAtDec16WithFuture.status);
  assert.equal(evalAtDec16Base.price.displayPrice, evalAtDec16WithFuture.price.displayPrice);
  assert.equal(evalAtDec16Base.scores.trendStrength, evalAtDec16WithFuture.scores.trendStrength);

  // 4. Independent position exit: triggers POSITION_EXIT_ALERT even if symbol would otherwise be DATA_BLOCKED or NEUTRAL
  const lastPrice = daily[daily.length - 1].close;
  const exitEval = evaluateV7Symbol({
    symbol: 'DIAGTEST',
    instrumentId: 'NSE:DIAGTEST',
    candles1d: daily,
    candles30m: m30,
    benchmarkDaily: bench,
    now,
    isReplayMode: true,
    existingPosition: {
      id: 'pos_test_1',
      symbol: 'DIAGTEST',
      instrumentId: 'NSE:DIAGTEST',
      strategySetup: 'V7_EARLY_ENTRY',
      engineVersion: 'V7',
      status: 'ACTIVE_POSITION',
      entrySignalTime: '2026-12-10T10:00:00Z',
      assumedExecutionTime: '2026-12-10T10:00:00Z',
      assumedEntryPrice: lastPrice * 1.05,
      initialStop: lastPrice * 1.02, // price is already below stop!
      initialRisk: lastPrice * 0.03,
      targetPrice: lastPrice * 1.15,
      trailingStop: lastPrice * 1.02,
      lastEvaluationTime: '2026-12-16T10:00:00Z',
      exitReason: null,
      exitTime: null,
      exitPrice: null,
      realizedRMultiple: null,
      notes: null,
      isSimulation: false,
    },
  });
  assert.equal(exitEval.status, 'POSITION_EXIT_ALERT');
  assert.equal(exitEval.dashboardGroup, 'POSITIONS_AND_EXITS');
  assert.equal(exitEval.positionExitSignal?.shouldExit, true);
  assert.equal(exitEval.alertCandidates[0]?.alertType, 'POSITION_EXIT');
});
