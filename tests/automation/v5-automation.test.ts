/**
 * MarketLens V5 Comprehensive Automation, Provider Resilience & Production Readiness Test Suite (Tests A–L).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createInMemoryDbForTests } from '../../server/database/db.ts';
import {
  acquireJobLock,
  buildIntervalJobKey,
  cleanupExpiredLocks,
  getActiveJobLock,
  releaseJobLock,
  renewJobLock,
} from '../../server/database/locks.ts';
import {
  clearRuntimeSpecialSessions,
  getLatestCompleted30mCandle,
  getMarketSessionStatus,
  getNextScheduled30mSync,
  getSession30mSlotsForDate,
  isNseHoliday,
  isNseTradingDay,
  registerSpecialTradingSession,
} from '../../server/jobs/calendar.ts';
import {
  getSchedulerStatus,
  resetSchedulerRuntimeStateForTests,
  runAutomated30mCycle,
  runSchedulerTick,
  setAutoScanEnabled,
} from '../../server/jobs/scheduler.ts';
import { startMarketScanJob } from '../../server/jobs/scanner.ts';
import { recoverInterruptedJobs } from '../../server/jobs/sync.ts';
import { IndianApiProvider, parseIndianApiIntradayTo30m } from '../../server/providers/indianApi.ts';
import { ProviderManager } from '../../server/providers/manager.ts';
import { ProviderError } from '../../server/providers/types.ts';
import { evaluateChandelierExit } from '../../server/quant/indicators/chandelierExit.ts';
import { evaluateDailySwingPro } from '../../server/quant/indicators/dailySwingPro.ts';
import { evaluateMansfieldRS } from '../../server/quant/indicators/mansfieldRS.ts';
import { evaluateSqueezeMomentum } from '../../server/quant/indicators/squeezeMomentum.ts';
import { evaluateVcpMinervini } from '../../server/quant/indicators/vcpMinervini.ts';
import { getNse30mSlotsForDate } from '../../server/quant/session30m.ts';
import { verifyCronSecretConstantTime } from '../../server/routes/api.ts';
import {
  DEFAULT_INDICATOR_CONFIG,
  DEFAULT_RANKING_CONFIG,
} from '../../server/database/db.ts';
import type { BenchmarkCandle, MarketCandle } from '../../server/types.ts';

function buildSynthetic30mSeries(symbol: string, count = 260, basePrice = 1000): MarketCandle[] {
  const out: MarketCandle[] = [];
  const startDay = new Date('2026-10-01T12:00:00+05:30');
  let cursor = startDay.getTime();
  let price = basePrice;
  while (out.length < count) {
    const dateStr = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(cursor));
    if (isNseTradingDay(dateStr)) {
      const slots = getNse30mSlotsForDate(dateStr, true);
      for (const s of slots) {
        if (out.length >= count) break;
        const delta = Math.sin(out.length / 7) * 8 + 1.2;
        const open = Number(price.toFixed(2));
        const close = Number(Math.max(50, price + delta).toFixed(2));
        const high = Number((Math.max(open, close) + 5).toFixed(2));
        const low = Number((Math.min(open, close) - 4).toFixed(2));
        out.push({
          instrumentId: `NSE:${symbol}`,
          symbol,
          exchange: 'NSE',
          timeframe: '30m',
          candleStart: s.candleStart,
          candleEnd: s.candleEnd,
          durationMinutes: s.durationMinutes,
          sessionDate: s.sessionDate,
          open,
          high,
          low,
          close,
          volume: 100_000 + (out.length % 15) * 5_000,
          source: 'YAHOO',
          sourceInterval: '30m',
          isSessionPartial: s.isSessionPartial,
          dataQuality: 'VALID_SINGLE_SOURCE',
          adjustmentMode: 'TRADINGVIEW_ADJUSTED',
          isFinal: true,
          fetchedAt: '2026-12-16T10:00:00.000Z',
        });
        price = close;
      }
    }
    cursor += 86400_000;
  }
  return out;
}

// ---- TEST A: All 13 NSE 30m completion slots & publication buffer ----
test('Test A: All 13 NSE 30m slots align strictly to 09:15–15:30 IST with 15m partial close', () => {
  const slots = getSession30mSlotsForDate('2026-12-16', true);
  assert.equal(slots.length, 13);
  assert.equal(slots[0].startTimeIst, '09:15');
  assert.equal(slots[0].endTimeIst, '09:45');
  assert.equal(slots[0].durationMinutes, 30);
  assert.equal(slots[0].isSessionPartial, false);

  assert.equal(slots[11].startTimeIst, '14:45');
  assert.equal(slots[11].endTimeIst, '15:15');
  assert.equal(slots[11].durationMinutes, 30);

  assert.equal(slots[12].startTimeIst, '15:15');
  assert.equal(slots[12].endTimeIst, '15:30');
  assert.equal(slots[12].durationMinutes, 15);
  assert.equal(slots[12].isSessionPartial, true);

  // At 09:46 IST (only 60s after 09:45 close), next scheduled sync with 120s delay is 09:47 IST
  const next = getNextScheduled30mSync(new Date('2026-12-16T09:46:00+05:30'), 120, true);
  assert.equal(next.istLabel, '2026-12-16 09:47 IST');
  assert.equal(next.targetCandleStart, slots[0].candleStart);
});

// ---- TEST B: Weekends, Holidays & Special Sessions ----
test('Test B: NSE calendar skips weekends & 2026/2027 holidays and honors special Muhurat sessions', () => {
  assert.equal(isNseTradingDay('2026-12-19'), false); // Saturday
  assert.equal(isNseTradingDay('2026-12-20'), false); // Sunday
  assert.equal(isNseHoliday('2026-12-25'), true);     // Christmas 2026
  assert.equal(isNseTradingDay('2026-12-25'), false);
  assert.equal(isNseHoliday('2027-01-26'), true);     // Republic Day 2027
  assert.equal(isNseTradingDay('2027-01-26'), false);

  const weekendStatus = getMarketSessionStatus(new Date('2026-12-19T11:00:00+05:30'));
  assert.equal(weekendStatus.status, 'WEEKEND');
  const holidayStatus = getMarketSessionStatus(new Date('2026-12-25T11:00:00+05:30'));
  assert.equal(holidayStatus.status, 'HOLIDAY');

  // Register a custom special session on a Sunday
  registerSpecialTradingSession({
    date: '2026-12-20',
    label: 'Special Test Session',
    openIst: '18:00',
    closeIst: '19:00',
  });
  try {
    assert.equal(isNseTradingDay('2026-12-20'), true);
    const specialSlots = getSession30mSlotsForDate('2026-12-20', true);
    assert.equal(specialSlots.length, 2);
    assert.equal(specialSlots[0].startTimeIst, '18:00');
    assert.equal(specialSlots[1].endTimeIst, '19:00');
    const st = getMarketSessionStatus(new Date('2026-12-20T18:15:00+05:30'));
    assert.equal(st.status, 'SPECIAL_SESSION');
  } finally {
    clearRuntimeSpecialSessions();
  }
});

// ---- TEST C: Automated Nifty 500 Scope Independent of Browser UI Default Universe ----
test('Test C: Automated 30m cycle targets NIFTY_500 regardless of UI default_universe', async () => {
  resetSchedulerRuntimeStateForTests();
  const db = createInMemoryDbForTests();

  // User switches browser UI default_universe to NIFTY_50
  db.prepare(`UPDATE app_settings SET value = 'NIFTY_50' WHERE key = 'default_universe'`).run();

  // Seed 2 verified instruments into NIFTY_500
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO instruments (id, symbol, company_name, exchange, series, is_non_equity, listing_status, updated_at)
     VALUES ('NSE:RELIANCE', 'RELIANCE', 'Reliance Industries', 'NSE', 'EQ', 0, 'ACTIVE', ?)`
  ).run(nowIso);
  db.prepare(
    `INSERT OR IGNORE INTO universe_memberships (universe_id, instrument_id, added_at) VALUES ('NIFTY_500', 'NSE:RELIANCE', ?)`
  ).run(nowIso);

  const res = await runAutomated30mCycle({
    db,
    now: new Date('2026-12-16T10:20:00+05:30'),
    skipSync: true, // Local-only DB test
  });

  assert.equal(res.skipped, undefined);
  assert.equal(res.universeId, 'NIFTY_500');
  assert.ok(res.v7RunId, 'Unified V7 scheduled run must produce a v7RunId');
  assert.equal(res.scanJobId, undefined, 'Legacy V5 scan_jobs double-scan must not run on V7 scheduled path');
  assert.ok(res.idempotencyKey?.startsWith('NIFTY_500:30m:2026-12-16:'));

  const evalRow = db
    .prepare(`SELECT symbol, scan_id FROM v7_evaluations WHERE scan_id = ?`)
    .get(res.v7RunId!) as { symbol: string; scan_id: string } | undefined;
  assert.ok(evalRow, 'V7 evaluation must be persisted for NIFTY_500 instrument');
  assert.equal(evalRow?.symbol, 'RELIANCE');
});

// ---- TEST D: Durable Job Locks & Idempotency Prevent Overlapping / Duplicate Runs ----
test('Test D: Durable SQLite job_locks and deterministic idempotency keys block duplicate cycles', async () => {
  resetSchedulerRuntimeStateForTests();
  const db = createInMemoryDbForTests();

  const key = buildIntervalJobKey({
    universeId: 'NIFTY_500',
    timeframe: '30m',
    sessionDate: '2026-12-16',
    candleStart: '2026-12-16T04:15:00.000Z',
    configVersion: 'i1-r1-v4.0-30m',
  });
  assert.equal(key, 'NIFTY_500:30m:2026-12-16:2026-12-16T04:15:00.000Z:i1-r1-v4.0-30m');

  const acq1 = acquireJobLock(db, { lockKey: 'AUTO_30M_CYCLE_LOCK', jobId: 'job_1', leaseMs: 60_000 });
  assert.equal(acq1.acquired, true);

  // Second acquisition must fail while first lease is live
  const acq2 = acquireJobLock(db, { lockKey: 'AUTO_30M_CYCLE_LOCK', jobId: 'job_2', leaseMs: 60_000 });
  assert.equal(acq2.acquired, false);
  if (!acq2.acquired) {
    assert.equal(acq2.existing.jobId, 'job_1');
  }

  // Attempting automated cycle while lock held must skip cleanly
  const skippedCycle = await runAutomated30mCycle({
    db,
    now: new Date('2026-12-16T10:20:00+05:30'),
    skipSync: true,
  });
  assert.equal(skippedCycle.skipped, true);
  assert.match(skippedCycle.reason ?? '', /Active durable job lock/i);

  assert.equal(renewJobLock(db, 'AUTO_30M_CYCLE_LOCK', 'job_1', 60_000), true);
  assert.equal(releaseJobLock(db, 'AUTO_30M_CYCLE_LOCK', 'job_1'), true);
  assert.equal(getActiveJobLock(db, 'AUTO_30M_CYCLE_LOCK'), null);

  // Expired locks are evicted cleanly
  acquireJobLock(db, {
    lockKey: 'STALE_LOCK',
    jobId: 'old_job',
    leaseMs: 5_000,
    nowMs: Date.now() - 60_000,
  });
  assert.equal(cleanupExpiredLocks(db), 1);
});

// ---- TEST E: Provider Delay & Unfinished Candle Rejection ----
test('Test E: Scheduler waits for publication buffer & rejects unfinished candles', async () => {
  resetSchedulerRuntimeStateForTests();
  const db = createInMemoryDbForTests();

  // At 09:45:30 IST (only 30s after 09:45 close, buffer is 120s), tick must defer
  const tooEarly = await runSchedulerTick({
    db,
    now: new Date('2026-12-16T09:45:30+05:30'),
    skipSync: true,
  });
  assert.equal(tooEarly.skipped, true);
  assert.match(tooEarly.reason ?? '', /publication buffer/i);

  // Latest completed candle at 09:50 IST must be 09:15-09:45 (never the still-forming 09:45-10:15 slot)
  const completed = getLatestCompleted30mCandle(new Date('2026-12-16T09:50:00+05:30'), true);
  assert.equal(completed.startTimeIst, '09:15');
  assert.equal(completed.endTimeIst, '09:45');

  // If upstream candle is delayed, first tick after buffer runs scan but flags providerDelayed=true
  // and does NOT mark last_scheduled_30m_candle permanently until retries complete
  const firstAttempt = await runSchedulerTick({
    db,
    now: new Date('2026-12-16T09:48:00+05:30'),
    skipSync: true,
  });
  assert.equal(firstAttempt.providerDelayed, true);
  const persisted = db
    .prepare(`SELECT value FROM app_settings WHERE key = 'last_scheduled_30m_candle'`)
    .get() as { value: string } | undefined;
  assert.equal(persisted, undefined);
});

// ---- TEST F: IndianAPI Strict OHLCV Validation, 429 Cooldown & 401/403 Auth-Disable Circuit Breaker ----
test('Test F: IndianAPI rolls valid 5m OHLCV into NSE 30m, rejects price-only payloads, and honors 429/401 circuit breakers', async () => {
  // 1. Valid 5m OHLCV bars for 09:15-09:45 IST roll cleanly into 1 canonical 30m candle
  const valid5m = {
    interval: '5m',
    candles: [
      { timestamp: '2026-12-16T09:15:00+05:30', open: 100, high: 104, low: 99, close: 102, volume: 1000 },
      { timestamp: '2026-12-16T09:20:00+05:30', open: 102, high: 106, low: 101, close: 105, volume: 1200 },
      { timestamp: '2026-12-16T09:25:00+05:30', open: 105, high: 107, low: 103, close: 104, volume: 1100 },
      { timestamp: '2026-12-16T09:30:00+05:30', open: 104, high: 108, low: 104, close: 107, volume: 1500 },
      { timestamp: '2026-12-16T09:35:00+05:30', open: 107, high: 109, low: 106, close: 108, volume: 1300 },
      { timestamp: '2026-12-16T09:40:00+05:30', open: 108, high: 110, low: 107, close: 109, volume: 1400 },
    ],
  };
  const rolled = parseIndianApiIntradayTo30m(valid5m, {
    symbol: 'RELIANCE',
    exchange: 'NSE',
    adjustmentMode: 'TRADINGVIEW_ADJUSTED',
    nowMs: Date.parse('2026-12-16T10:00:00+05:30'),
  });
  assert.equal(rolled.candles.length, 1);
  assert.equal(rolled.priceOnlyRejected, false);
  assert.equal(rolled.candles[0].open, 100);
  assert.equal(rolled.candles[0].high, 110);
  assert.equal(rolled.candles[0].low, 99);
  assert.equal(rolled.candles[0].close, 109);
  assert.equal(rolled.candles[0].volume, 7500);
  assert.equal(rolled.candles[0].timeframe, '30m');

  // 2. Price-only dataset without OHLCV is honestly rejected without fabricating candles
  const priceOnly = {
    datasets: [{ metric: 'Price', values: [['2026-12-16', '2500']] }],
  };
  const rejected = parseIndianApiIntradayTo30m(priceOnly, {
    symbol: 'RELIANCE',
    exchange: 'NSE',
    adjustmentMode: 'TRADINGVIEW_ADJUSTED',
  });
  assert.equal(rejected.candles.length, 0);
  assert.equal(rejected.priceOnlyRejected, true);

  // 3. ProviderManager persistent 401/403 auth-disable & 429 cooldown routing
  const db = createInMemoryDbForTests();
  const mgr = new ProviderManager();
  mgr.recordProviderTelemetry(db, 'INDIANAPI', {
    authDisabled: true,
    authDisabledReason: 'HTTP 401 invalid key',
    lastError: 'HTTP 401 invalid key',
  });
  mgr.hydrateTelemetryFromDb(db);
  assert.equal(mgr.indianApi.isAuthDisabled(), true);
  assert.equal(mgr.indianApi.isEnabled(), false);

  // Fallback routing: Yahoo in 429 cooldown -> routes automatically to IndianAPI mock
  const prevKey = process.env.INDIANAPI_API_KEY;
  process.env.INDIANAPI_API_KEY = 'test-key-v5';
  try {
    mgr.indianApi.clearAuthDisabled();
    mgr.yahoo.hydrateCooldown(new Date(Date.now() + 120_000).toISOString());
    let indianApiCalled = 0;
    mgr.indianApi.fetchHistorical30m = async () => {
      indianApiCalled++;
      return rolled.candles;
    };
    db.prepare(
      `INSERT OR IGNORE INTO instruments (id, symbol, company_name, exchange, series, is_non_equity, listing_status, updated_at)
       VALUES ('NSE:RELIANCE', 'RELIANCE', 'Reliance', 'NSE', 'EQ', 0, 'ACTIVE', ?)`
    ).run(new Date().toISOString());

    const syncRes = await mgr.syncInstrument30m(db, {
      instrumentId: 'NSE:RELIANCE',
      symbol: 'RELIANCE',
      exchange: 'NSE',
      adjustmentMode: 'TRADINGVIEW_ADJUSTED',
    });
    assert.equal(indianApiCalled, 1);
    assert.equal(syncRes.sourceUsed, 'INDIANAPI');
    assert.equal(syncRes.candlesAdded, 1);
  } finally {
    if (prevKey === undefined) delete process.env.INDIANAPI_API_KEY;
    else process.env.INDIANAPI_API_KEY = prevKey;
  }
});

// ---- TEST G: Cached Local Scan Makes ZERO External Network Calls ----
test('Test G: Process B local DB scan makes strictly ZERO external fetch() calls', async () => {
  const db = createInMemoryDbForTests();
  const mgr = new ProviderManager();
  const candles = buildSynthetic30mSeries('TCS', 240, 3500);
  const bench: BenchmarkCandle[] = candles.map((c) => ({
    symbol: 'NIFTY50',
    exchange: 'NSE',
    timeframe: '30m',
    candleStart: c.candleStart,
    candleEnd: c.candleEnd,
    durationMinutes: c.durationMinutes,
    sessionDate: c.sessionDate,
    open: 24000,
    high: 24100,
    low: 23950,
    close: 24050,
    volume: 0,
    source: 'YAHOO',
    isFinal: true,
    fetchedAt: c.fetchedAt,
  }));
  db.prepare(
    `INSERT OR IGNORE INTO instruments (id, symbol, company_name, exchange, series, is_non_equity, listing_status, updated_at)
     VALUES ('NSE:TCS', 'TCS', 'Tata Consultancy Services', 'NSE', 'EQ', 0, 'ACTIVE', ?)`
  ).run(new Date().toISOString());
  db.prepare(
    `INSERT OR IGNORE INTO universe_memberships (universe_id, instrument_id, added_at) VALUES ('NIFTY_500', 'NSE:TCS', ?)`
  ).run(new Date().toISOString());
  mgr.saveMarketCandles(db, candles);
  mgr.saveBenchmarkMarketCandles(db, bench);

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls++;
    throw new Error('Unexpected external network fetch during Process B scan!');
  }) as typeof fetch;

  try {
    const job = await startMarketScanJob(db, { universeId: 'NIFTY_500' });
    assert.equal(job.status, 'COMPLETED');
    assert.equal(fetchCalls, 0);
    assert.equal(job.succeededCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---- TEST H: Restart Recovery Checkpoints Interrupted Jobs & Cleans Expired Locks ----
test('Test H: recoverInterruptedJobs transitions orphaned RUNNING jobs to INCOMPLETE cleanly', () => {
  const db = createInMemoryDbForTests();
  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO scan_jobs (
      id, job_type, timeframe, universe_id, session_date, status,
      total_instruments, processed_instruments, active_provider, benchmark_status, started_at, message
    ) VALUES ('orphan_sync_1', 'SYNC', '30m', 'NIFTY_500', '2026-12-16', 'RUNNING', 500, 120, 'YAHOO', 'SYNCING', ?, 'Interrupted')
  `).run(nowIso);

  acquireJobLock(db, {
    lockKey: 'AUTO_30M_CYCLE_LOCK',
    jobId: 'orphan_sync_1',
    leaseMs: 5_000,
    nowMs: Date.now() - 30_000,
  });

  const rec = recoverInterruptedJobs(db);
  assert.equal(rec.recoveredScanJobs, 1);
  assert.equal(rec.expiredLocksRemoved, 1);

  const row = db
    .prepare(`SELECT status, completed_at, message FROM scan_jobs WHERE id = 'orphan_sync_1'`)
    .get() as { status: string; completed_at: string | null; message: string };
  assert.equal(row.status, 'INCOMPLETE');
  assert.ok(row.completed_at);
  assert.match(row.message, /Recovered after server restart/i);
});

// ---- TEST I: Numerical Indicator Regression Equivalence (All 5 Preserved Indicators) ----
test('Test I: All 5 preserved Pine Script indicators remain deterministic and unchanged across runs', () => {
  const candles = buildSynthetic30mSeries('INFY', 260, 1500);
  const bench: BenchmarkCandle[] = candles.map((c, idx) => ({
    symbol: 'NIFTY50',
    exchange: 'NSE',
    timeframe: '30m',
    candleStart: c.candleStart,
    candleEnd: c.candleEnd,
    durationMinutes: c.durationMinutes,
    sessionDate: c.sessionDate,
    open: 23000 + idx * 2,
    high: 23050 + idx * 2,
    low: 22950 + idx * 2,
    close: 23020 + idx * 2,
    volume: 0,
    source: 'YAHOO',
    isFinal: true,
    fetchedAt: c.fetchedAt,
  }));

  const runOnce = () => ({
    swing: evaluateDailySwingPro(candles, DEFAULT_INDICATOR_CONFIG.dailySwing),
    rs: evaluateMansfieldRS(candles, bench, DEFAULT_INDICATOR_CONFIG.mansfield),
    sqz: evaluateSqueezeMomentum(candles, DEFAULT_INDICATOR_CONFIG.squeeze),
    ce: evaluateChandelierExit(candles, DEFAULT_INDICATOR_CONFIG.chandelier),
    vcp: evaluateVcpMinervini(candles, DEFAULT_INDICATOR_CONFIG.vcp),
  });

  const first = runOnce();
  const second = runOnce();
  assert.deepEqual(first, second);
  assert.equal(first.swing.evaluation.isValid, true);
  assert.equal(first.rs.evaluation.isValid, true);
  assert.equal(first.sqz.evaluation.isValid, true);
  assert.equal(first.ce.evaluation.isValid, true);
  assert.equal(first.vcp.evaluation.isValid, true);
  assert.notEqual(first.vcp.evaluation.direction, 'BEARISH'); // VCP strictly bullish-only
});

// ---- TEST J: Snapshot Publication Detection & Automation Toggle ----
test('Test J: Publishing a new scan updates latestPublishedSnapshotId and toggle persists cleanly', async () => {
  resetSchedulerRuntimeStateForTests();
  const db = createInMemoryDbForTests();

  const before = getSchedulerStatus(db);
  assert.equal(before.enabled, true);

  setAutoScanEnabled(db, false);
  assert.equal(getSchedulerStatus(db).enabled, false);
  setAutoScanEnabled(db, true);
  assert.equal(getSchedulerStatus(db).enabled, true);

  const scan1 = await startMarketScanJob(db, { universeId: 'NIFTY_500' });
  const snap1 = getSchedulerStatus(db).lastPublishedSnapshotId;
  assert.equal(snap1, scan1.id);

  await new Promise((r) => setTimeout(r, 15));
  const scan2 = await startMarketScanJob(db, { universeId: 'NIFTY_500' });
  const snap2 = getSchedulerStatus(db).lastPublishedSnapshotId;
  assert.equal(snap2, scan2.id);
  assert.notEqual(snap1, snap2);
});

// ---- TEST K: Constant-Time Cron Secret Security Check ----
test('Test K: Cron endpoint secret verification is constant-time and rejects missing/wrong secrets', () => {
  assert.equal(verifyCronSecretConstantTime('secret-123', 'secret-123'), true);
  assert.equal(verifyCronSecretConstantTime('secret-124', 'secret-123'), false);
  assert.equal(verifyCronSecretConstantTime('', 'secret-123'), false);
  assert.equal(verifyCronSecretConstantTime('secret-123', ''), false);
  assert.equal(verifyCronSecretConstantTime(undefined, 'secret-123'), false);
});

// ---- TEST L: Partial / Stale Coverage Honesty (Never Fabricates Data) ----
test('Test L: Stocks missing benchmark or sufficient history report honest partial/incomplete status', async () => {
  const db = createInMemoryDbForTests();
  const mgr = new ProviderManager();
  const shortCandles = buildSynthetic30mSeries('SMALLCAP1', 35, 250); // < 205 bars, no benchmark

  db.prepare(
    `INSERT OR IGNORE INTO instruments (id, symbol, company_name, exchange, series, is_non_equity, listing_status, updated_at)
     VALUES ('NSE:SMALLCAP1', 'SMALLCAP1', 'Smallcap Test', 'NSE', 'EQ', 0, 'ACTIVE', ?)`
  ).run(new Date().toISOString());
  db.prepare(
    `INSERT OR IGNORE INTO universe_memberships (universe_id, instrument_id, added_at) VALUES ('NIFTY_500', 'NSE:SMALLCAP1', ?)`
  ).run(new Date().toISOString());
  mgr.saveMarketCandles(db, shortCandles);

  const job = await startMarketScanJob(db, { universeId: 'NIFTY_500' });
  assert.equal(job.status, 'COMPLETED');

  const row = db
    .prepare(`SELECT warmup_confidence, bars_evaluated, payload_json FROM hourly_rankings WHERE scan_job_id = ?`)
    .get(job.id) as { warmup_confidence: string; bars_evaluated: number; payload_json: string };
  assert.equal(row.bars_evaluated, 35);
  assert.equal(row.warmup_confidence, 'INSUFFICIENT');
  const parsed = JSON.parse(row.payload_json) as { missingStrategies?: string[] };
  assert.ok(Array.isArray(parsed.missingStrategies) && parsed.missingStrategies.includes('Mansfield RS'));
  assert.ok(parsed.missingStrategies.includes('Swing Trader PRO'));
});
