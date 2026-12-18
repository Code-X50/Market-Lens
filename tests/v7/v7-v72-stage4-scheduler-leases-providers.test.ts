import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getDb, resetDbForTests } from '../../server/database/db.ts';
import {
  DAILY_SESSION_BOUNDARIES_IST,
  getLatestExpectedCompletedSession,
  getLatestFinalDailySession,
  getNextScheduled30mSync,
  getSession30mSlotsForDate,
  isDailyCandleFinalAt,
  isWeeklyBarFinalAt,
} from '../../server/jobs/calendar.ts';
import {
  getSchedulerBacklogCount,
  getSchedulerStatus,
  resetSchedulerRuntimeStateForTests,
  runAutomated30mCycle,
  runSchedulerTick,
} from '../../server/jobs/scheduler.ts';
import { providerManager } from '../../server/providers/manager.ts';
import { ProviderError } from '../../server/providers/types.ts';
import {
  claimNextSqliteWorkBatch,
  isV7SyncRunning,
  startV7SyncAndScanAsync,
  commitFencedV7WorkItem,
  DEFAULT_WORK_LEASE_MS,
  recoverInterruptedV7Runs,
  runV7SyncAndScan,
} from '../../server/quant/v7/syncEngine.ts';
import type { DailyCandle, MarketCandle } from '../../server/types.ts';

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

const DATES_280 = generateTradingDates(280, '2026-12-17');

function buildDailySeries(symbol: string, basePrice = 100): DailyCandle[] {
  return DATES_280.map((sessionDate, i) => {
    const close = Number((basePrice * (0.7 + (0.3 * i) / (DATES_280.length - 1))).toFixed(2));
    return {
      instrumentId: `NSE:${symbol}`,
      symbol,
      exchange: 'NSE',
      timeframe: '1d',
      sessionDate,
      open: Number((close - 0.3).toFixed(2)),
      high: Number((close + 0.5).toFixed(2)),
      low: Number((close - 0.6).toFixed(2)),
      close,
      volume: 350_000,
      source: 'YAHOO',
      adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      isFinal: true,
      fetchedAt: `${sessionDate}T10:30:00.000Z`,
    };
  });
}

function build30mSeries(symbol: string, sessions: string[], basePrice = 100): MarketCandle[] {
  const out: MarketCandle[] = [];
  for (const sessionDate of sessions) {
    const slots = getSession30mSlotsForDate(sessionDate, true);
    for (const slot of slots) {
      out.push({
        instrumentId: `NSE:${symbol}`,
        symbol,
        exchange: 'NSE',
        timeframe: '30m',
        candleStart: slot.candleStart,
        candleEnd: slot.candleEnd,
        durationMinutes: slot.durationMinutes,
        sessionDate,
        open: Number((basePrice - 0.2).toFixed(2)),
        high: Number((basePrice + 0.3).toFixed(2)),
        low: Number((basePrice - 0.4).toFixed(2)),
        close: basePrice,
        volume: 25_000,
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
  return out;
}

async function withTempDb(fn: (db: ReturnType<typeof getDb>) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-v72-s4-'));
  const dbPath = path.join(dir, 'stage4.db');
  const prevSqlite = process.env.SQLITE_PATH;
  const prevDbPath = process.env.MARKETLENS_DB_PATH;
  process.env.SQLITE_PATH = dbPath;
  delete process.env.MARKETLENS_DB_PATH;
  resetDbForTests();
  resetSchedulerRuntimeStateForTests();
  const db = getDb();
  try {
    await fn(db);
  } finally {
    resetDbForTests();
    resetSchedulerRuntimeStateForTests();
    if (prevSqlite === undefined) delete process.env.SQLITE_PATH;
    else process.env.SQLITE_PATH = prevSqlite;
    if (prevDbPath === undefined) delete process.env.MARKETLENS_DB_PATH;
    else process.env.MARKETLENS_DB_PATH = prevDbPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('V7.2 Stage 4.1: Unified V7 scheduler removes legacy double-download, enforces 120s publication delay, and requires actual V7 completion (not NIFTY50 candle alone)', async () => {
  await withTempDb(async (db) => {
    const nowIso = '2026-12-17T04:17:00.000Z'; // 09:47:00 IST (120s after 09:45 close)
    db.exec(`DELETE FROM universe_memberships WHERE universe_id = 'NIFTY_500'`);
    db.exec(`DELETE FROM universe_membership_snapshots WHERE universe_id = 'NIFTY_500'`);
    db.exec(`DELETE FROM watchlists`);
    db.prepare(
      `INSERT OR REPLACE INTO watchlists (id, name, symbols_json, updated_at) VALUES ('default', 'Default', '[]', ?)`
    ).run(nowIso);

    const insInst = db.prepare(
      `INSERT OR REPLACE INTO instruments (id, symbol, company_name, exchange, sector, is_non_equity, updated_at)
       VALUES (?, ?, ?, 'NSE', 'IT', 0, ?)`
    );
    const insMem = db.prepare(
      `INSERT OR REPLACE INTO universe_memberships (universe_id, instrument_id, added_at)
       VALUES ('NIFTY_500', ?, ?)`
    );
    const insBench = db.prepare(
      `INSERT OR REPLACE INTO benchmark_candles (symbol, exchange, session_date, open, high, low, close, volume, source, is_final, fetched_at)
       VALUES ('NIFTY500', 'NSE', ?, 20000, 20100, 19950, 20050, 1000000, 'YAHOO', 1, ?)`
    );
    for (const d of DATES_280) insBench.run(d, nowIso);
    for (const sym of ['S4A', 'S4B', 'S4C']) {
      insInst.run(`NSE:${sym}`, sym, `${sym} Ltd`, nowIso);
      insMem.run(`NSE:${sym}`, nowIso);
    }

    // 1. Publication delay = 120s: 09:15-09:45 slot is NOT due at 09:46:30 IST, IS due at 09:47:00 IST
    const beforeDue = new Date('2026-12-17T09:46:30+05:30');
    const tickEarly = await runSchedulerTick({ db, now: beforeDue, skipSync: true });
    assert.equal(tickEarly.skipped, true, '09:46:30 IST must wait for 120s publication delay');
    assert.match(tickEarly.reason ?? '', /120s|publication/i);

    const nextDue = getNextScheduled30mSync(new Date('2026-12-17T09:45:00+05:30'), 120, true);
    assert.equal(nextDue.istLabel, '2026-12-17 09:47 IST', '09:15-09:45 candle must be first due at 09:47 IST');

    // 2. Stub Yahoo provider to count exact requests and verify zero legacy double-download
    const origDaily = providerManager.yahoo.fetchHistoricalDaily.bind(providerManager.yahoo);
    const orig30m = providerManager.yahoo.fetchHistorical30m.bind(providerManager.yahoo);
    const origBench = providerManager.yahoo.fetchBenchmarkHistory.bind(providerManager.yahoo);
    const origBench30m = providerManager.yahoo.fetchBenchmarkHistory30m.bind(providerManager.yahoo);

    const dailyCalls = new Map<string, number>();
    const m30Calls = new Map<string, number>();
    let failAllIntraday = false;

    providerManager.yahoo.fetchHistoricalDaily = async (req) => {
      dailyCalls.set(req.symbol, (dailyCalls.get(req.symbol) ?? 0) + 1);
      return buildDailySeries(req.symbol);
    };
    providerManager.yahoo.fetchHistorical30m = async (req) => {
      m30Calls.set(req.symbol, (m30Calls.get(req.symbol) ?? 0) + 1);
      if (failAllIntraday) throw new ProviderError('YAHOO', 'TIMEOUT', 'Simulated intraday timeout');
      // Keep at least 50 full 2h bars even with the shortened closing candle disabled.
      return build30mSeries(req.symbol, DATES_280.slice(-20));
    };
    providerManager.yahoo.fetchBenchmarkHistory = async () => [];
    providerManager.yahoo.fetchBenchmarkHistory30m = async () => [];

    try {
      // Seed a NIFTY50 30M candle for 09:15-09:45 slot; even with NIFTY50 present,
      // if V7 intraday sync fails, scheduler MUST NOT certify slot complete!
      const slot0915 = getSession30mSlotsForDate('2026-12-17', true)[0];
      db.prepare(
        `INSERT OR REPLACE INTO benchmark_market_candles (
          symbol, exchange, timeframe, candle_start, candle_end, duration_minutes, session_date,
          open, high, low, close, volume, source, is_final, fetched_at
        ) VALUES ('NIFTY50', 'NSE', '30m', ?, ?, 30, '2026-12-17', 24000, 24050, 23980, 24020, 100000, 'YAHOO', 1, ?)`
      ).run(slot0915.candleStart, slot0915.candleEnd, nowIso);

      failAllIntraday = true;
      const failedCycle = await runAutomated30mCycle({
        db,
        universeId: 'NIFTY_500',
        now: new Date('2026-12-17T09:47:00+05:30'),
        force: true,
        skipMembershipRefresh: true,
        skipBenchmarks: true,
      });
      assert.equal(
        failedCycle.candleSynced,
        false,
        'NIFTY50 benchmark candle alone must NOT certify V7 completion when V7 run failed/incomplete'
      );

      // Now allow clean sync and verify single-pass V7 execution (no legacy scan_jobs SYNC/SCAN double download!)
      failAllIntraday = false;
      dailyCalls.clear();
      m30Calls.clear();

      const okCycle = await runAutomated30mCycle({
        db,
        universeId: 'NIFTY_500',
        now: new Date('2026-12-17T10:17:00+05:30'),
        force: true,
        skipMembershipRefresh: true,
        skipBenchmarks: true,
      });
      assert.ok(okCycle.v7RunId, 'Scheduled cycle must return the durable V7 run ID');
      assert.equal(okCycle.candleSynced, true, 'Completed V7 run for finalized slot must certify completion');

      // Ensure legacy scan_jobs was NOT triggered in the V7 scheduled path
      const legacyJobs = (
        db.prepare(`SELECT COUNT(*) as c FROM scan_jobs`).get() as { c: number }
      ).c;
      assert.equal(legacyJobs, 0, 'V7 scheduled path must NOT invoke legacy sync/scan jobs');

      // Ensure each symbol was downloaded at most once (zero second full download!)
      for (const sym of ['S4A', 'S4B', 'S4C']) {
        assert.equal(m30Calls.get(sym) ?? 0, 1, `${sym} 30m must be fetched once, not duplicated`);
      }

      // Calling again for the exact same finalized slot without force must deduplicate cleanly
      const dupCycle = await runAutomated30mCycle({
        db,
        universeId: 'NIFTY_500',
        now: new Date('2026-12-17T10:18:00+05:30'),
      });
      assert.equal(dupCycle.skipped, true, 'Already-completed V7 slot must be deduplicated');
      assert.equal(dupCycle.v7RunId ?? dupCycle.reusedV7RunId, okCycle.v7RunId, 'Must return the completed V7 run ID');

      const now = new Date('2026-12-17T10:47:00+05:30');
      const normal30m = providerManager.yahoo.fetchHistorical30m;
      providerManager.yahoo.fetchHistorical30m = req => req.symbol === 'S4A' ? Promise.resolve([]) : normal30m(req);
      const missing = await runAutomated30mCycle({
        db, now, force: true, skipMembershipRefresh: true, skipBenchmarks: true
      });
      assert.equal(missing.candleSynced, false);
      providerManager.yahoo.fetchHistorical30m = normal30m;
      const retry = await runV7SyncAndScan(db, { mode: 'RETRY_MISSING', now, skipBenchmarks: true });
      assert.equal(retry.progress.totalSymbols, 1, 'A stale intraday series needs retry despite enough older bars');
      assert.match(retry.progress.message, /Merged \+1/);
      const published = getSchedulerStatus(db).lastPublishedSnapshotId;
      assert.ok(published?.startsWith('v7_pub_'));
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM v7_run_evaluations WHERE run_id = ?').get(published!)?.n, 3);
      await runV7SyncAndScan(db, { mode: 'RETRY_MISSING', now, skipBenchmarks: true });
      assert.equal(isV7SyncRunning(), false, 'An empty retry must release the in-memory job lock');
      db.prepare("UPDATE app_settings SET value='false' WHERE key='include_shortened_closing_candle'").run();
      const closeRun = await runV7SyncAndScan(db, {
        now: new Date('2026-12-17T15:32:00+05:30'), skipBenchmarks: true
      });
      assert.equal(closeRun.progress.triggerEligibleCount, 3, 'The disabled closing slot is optional for 30m and 2h');
      assert.throws(() => startV7SyncAndScanAsync(db, {
        now, resumeRunId: okCycle.v7RunId!, mode: 'SCHEDULED_30M'
      }), { status: 409 });
    } finally {
      providerManager.yahoo.fetchHistoricalDaily = origDaily;
      providerManager.yahoo.fetchHistorical30m = orig30m;
      providerManager.yahoo.fetchBenchmarkHistory = origBench;
      providerManager.yahoo.fetchBenchmarkHistory30m = origBench30m;
    }
  });
});

test('V7.2 Stage 4.2: 60s work leases, owner fencing, canonical IN_PROGRESS/RETRY_SCHEDULED states, and crash after 43 out-of-order completions', async () => {
  await withTempDb(async (db) => {
    assert.equal(DEFAULT_WORK_LEASE_MS, 60_000, 'Default work item lease must be 60s');

    const runId = 'v7_stage4_lease_run';
    const baseMs = Date.parse('2026-12-17T05:00:00.000Z');
    const baseIso = new Date(baseMs).toISOString();

    db.prepare(
      `INSERT INTO v7_scan_runs (
        run_id, mode, universe_id, target_candle, status, requested_timeframes_json,
        total_symbols, pending_count, started_at, updated_at
      ) VALUES (?, 'SYNC_AND_SCAN', 'NIFTY_500', '2026-12-17', 'RUNNING', '["1d","30m"]', 60, 60, ?, ?)`
    ).run(runId, baseIso, baseIso);

    const insWork = db.prepare(
      `INSERT INTO v7_scan_work_items (
        run_id, instrument_id, symbol, scope_type, state, requested_timeframes_json, attempt_count, updated_at
      ) VALUES (?, ?, ?, 'UNIVERSE', 'PENDING', '["1d","30m"]', 0, ?)`
    );
    for (let i = 1; i <= 60; i++) {
      const sym = `W${String(i).padStart(2, '0')}`;
      insWork.run(runId, `NSE:${sym}`, sym, baseIso);
    }

    // Complete 43 items out of order (odd indices first, then high indices)
    const workerA = 'worker_A_token';
    const batchA = claimNextSqliteWorkBatch(db, {
      runId,
      workerId: workerA,
      batchSize: 45,
      leaseMs: DEFAULT_WORK_LEASE_MS,
      nowIso: baseIso,
    });
    assert.equal(batchA.length, 45);

    // Complete 43 of the 45 out-of-order, leaving 2 items (batchA[0] and batchA[44]) crashed between claim & commit!
    const toComplete = [...batchA.slice(1, 44)].reverse();
    for (const item of toComplete) {
      const ok = commitFencedV7WorkItem(db, {
        runId,
        instrumentId: item.instrument_id,
        workerId: workerA,
        nextState: 'ANALYZED',
        processedTimeframesJson: '["1d","30m"]',
        lastSuccessAt: baseIso,
        nextRetryAt: null,
        provider: 'YAHOO',
        failureCategory: 'OK',
        failureDetail: null,
        evaluatedStatus: 'NEUTRAL',
        watchEligible: true,
        triggerEligible: false,
        updatedAt: baseIso,
      });
      assert.equal(ok, true, `Valid owner ${workerA} commit must succeed`);
    }

    // Meanwhile a second live concurrent worker claims 3 more items at baseMs + 40s (still unexpired at +65s!)
    const workerLive = 'worker_LIVE_token';
    const t40Iso = new Date(baseMs + 40_000).toISOString();
    const liveBatch = claimNextSqliteWorkBatch(db, {
      runId,
      workerId: workerLive,
      batchSize: 3,
      leaseMs: DEFAULT_WORK_LEASE_MS,
      nowIso: t40Iso,
    });
    assert.equal(liveBatch.length, 3);

    // At t = +65s, workerA's 2 crashed items have expired (>60s), while workerLive's 3 items are STILL valid!
    const t65Iso = new Date(baseMs + 65_000).toISOString();

    // Recovery without forceStartupRecovery must NOT disturb workerLive's unexpired lease
    const rec = recoverInterruptedV7Runs(db, { nowIso: t65Iso, onlyExpiredLeases: true });
    assert.equal(rec.resetWorkItems, 2, 'Only the 2 expired crashed items should be reset to RETRY_SCHEDULED');

    const crashedStates = db
      .prepare(
        `SELECT instrument_id, state FROM v7_scan_work_items
         WHERE run_id = ? AND instrument_id IN (?, ?) ORDER BY instrument_id ASC`
      )
      .all(runId, batchA[0].instrument_id, batchA[44].instrument_id) as Array<{
      instrument_id: string;
      state: string;
    }>;
    assert.ok(
      crashedStates.every((r) => r.state === 'RETRY_SCHEDULED'),
      `Expired IN_PROGRESS items must become canonical RETRY_SCHEDULED (got ${JSON.stringify(crashedStates)})`
    );

    const liveStates = db
      .prepare(
        `SELECT instrument_id, state, worker_id FROM v7_scan_work_items
         WHERE run_id = ? AND worker_id = ?`
      )
      .all(runId, workerLive) as Array<{ instrument_id: string; state: string; worker_id: string }>;
    assert.equal(liveStates.length, 3, 'Live concurrent worker leases must NOT be reset');
    assert.ok(liveStates.every((r) => r.state === 'IN_PROGRESS'));

    // Backlog count includes PENDING + RETRY_SCHEDULED (12 PENDING + 2 RETRY_SCHEDULED = 14)
    assert.equal(getSchedulerBacklogCount(db), 14);

    // Worker B reclaims the 2 expired items + remaining 12 pending items without manual retry
    const workerB = 'worker_B_token';
    const reclaimed = claimNextSqliteWorkBatch(db, {
      runId,
      workerId: workerB,
      batchSize: 20,
      leaseMs: DEFAULT_WORK_LEASE_MS,
      nowIso: t65Iso,
    });
    assert.equal(reclaimed.length, 14, 'Worker B must claim all 2 expired + 12 pending items');

    // Fencing check: stale workerA wakes up late and tries to commit batchA[0] -> MUST BE REJECTED!
    const staleCommitOk = commitFencedV7WorkItem(db, {
      runId,
      instrumentId: batchA[0].instrument_id,
      workerId: workerA,
      nextState: 'ANALYZED',
      processedTimeframesJson: '["1d","30m"]',
      lastSuccessAt: t65Iso,
      nextRetryAt: null,
      provider: 'YAHOO',
      failureCategory: 'OK',
      failureDetail: null,
      evaluatedStatus: 'EARLY_ENTRY',
      watchEligible: true,
      triggerEligible: true,
      updatedAt: t65Iso,
    });
    assert.equal(staleCommitOk, false, 'Late commit by replaced owner workerA MUST be rejected by fencing');

    // Complete workerLive's 3 items and workerB's 14 items -> all 60/60 ANALYZED, 0 omitted
    for (const item of liveBatch) {
      assert.equal(
        commitFencedV7WorkItem(db, {
          runId,
          instrumentId: item.instrument_id,
          workerId: workerLive,
          nextState: 'ANALYZED',
          processedTimeframesJson: '["1d","30m"]',
          lastSuccessAt: t65Iso,
          nextRetryAt: null,
          provider: 'YAHOO',
          failureCategory: 'OK',
          failureDetail: null,
          evaluatedStatus: 'NEUTRAL',
          watchEligible: true,
          triggerEligible: false,
          updatedAt: t65Iso,
        }),
        true
      );
    }
    for (const item of reclaimed) {
      assert.equal(
        commitFencedV7WorkItem(db, {
          runId,
          instrumentId: item.instrument_id,
          workerId: workerB,
          nextState: 'ANALYZED',
          processedTimeframesJson: '["1d","30m"]',
          lastSuccessAt: t65Iso,
          nextRetryAt: null,
          provider: 'YAHOO',
          failureCategory: 'OK',
          failureDetail: null,
          evaluatedStatus: 'NEUTRAL',
          watchEligible: true,
          triggerEligible: false,
          updatedAt: t65Iso,
        }),
        true
      );
    }

    const finalAnalyzed = (
      db
        .prepare(`SELECT COUNT(*) as c FROM v7_scan_work_items WHERE run_id = ? AND state = 'ANALYZED'`)
        .get(runId) as { c: number }
    ).c;
    assert.equal(finalAnalyzed, 60, 'All 60 items must finish ANALYZED with zero omissions');
  });
});

test('V7.2 Stage 4.3: Provider routing through providerManager handles timeout, 429 cooldown, auth failure, empty, and malformed OHLCV without fabricating prices or substituting EOD for intraday', async () => {
  await withTempDb(async (db) => {
    const origDaily = providerManager.yahoo.fetchHistoricalDaily.bind(providerManager.yahoo);
    const orig30m = providerManager.yahoo.fetchHistorical30m.bind(providerManager.yahoo);

    try {
      // 1. Malformed / incompatible OHLCV (negative/NaN/inverted high<low) filtered out, never fabricated
      providerManager.yahoo.fetchHistorical30m = async () => [
        {
          instrumentId: 'NSE:BAD1',
          symbol: 'BAD1',
          exchange: 'NSE',
          timeframe: '30m',
          candleStart: '2026-12-17T03:45:00.000Z',
          candleEnd: '2026-12-17T04:15:00.000Z',
          durationMinutes: 30,
          sessionDate: '2026-12-17',
          open: 100,
          high: 90, // inverted high < low!
          low: 105,
          close: 95,
          volume: 1000,
          source: 'YAHOO',
          adjustmentMode: 'TRADINGVIEW_ADJUSTED',
          isFinal: true,
          fetchedAt: '2026-12-17T04:15:00.000Z',
        },
        // Incompatible timeframe (1d disguised inside intraday call) must NEVER substitute for 30m!
        {
          instrumentId: 'NSE:BAD1',
          symbol: 'BAD1',
          exchange: 'NSE',
          timeframe: '1d' as unknown as '30m',
          candleStart: '2026-12-17T03:45:00.000Z',
          candleEnd: '2026-12-17T10:00:00.000Z',
          durationMinutes: 375,
          sessionDate: '2026-12-17',
          open: 100,
          high: 105,
          low: 99,
          close: 104,
          volume: 10000,
          source: 'YAHOO',
          adjustmentMode: 'TRADINGVIEW_ADJUSTED',
          isFinal: true,
          fetchedAt: '2026-12-17T10:00:00.000Z',
        },
      ];

      const clean30m = await providerManager.fetchV7Intraday30mCandles(db, {
        symbol: 'BAD1',
        exchange: 'NSE',
        fromMs: Date.parse('2026-12-16T00:00:00Z'),
        toMs: Date.parse('2026-12-17T12:00:00Z'),
        adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      });
      assert.equal(clean30m.length, 0, 'Malformed and EOD-substituted bars must be rejected cleanly');

      // 2. HTTP 429 records rate-limit telemetry & cooldown
      providerManager.yahoo.fetchHistoricalDaily = async () => {
        throw new ProviderError('YAHOO', 'HTTP_429', 'Too many requests', {
          statusCode: 429,
          retryAfterSeconds: 60,
        });
      };
      await assert.rejects(
        () =>
          providerManager.fetchV7DailyCandles(db, {
            symbol: 'RL1',
            exchange: 'NSE',
            from: '2026-12-01',
            to: '2026-12-17',
            adjustmentMode: 'TRADINGVIEW_ADJUSTED',
          }),
        /429|Too many requests/i
      );
      const telem429 = db
        .prepare(`SELECT rate_limit_count, cooldown_until FROM provider_telemetry WHERE provider_id = 'YAHOO'`)
        .get() as { rate_limit_count: number; cooldown_until: string | null } | undefined;
      assert.ok((telem429?.rate_limit_count ?? 0) >= 1, '429 must be recorded in provider_telemetry');
      assert.ok(telem429?.cooldown_until, '429 must persist cooldown_until');

      // 3. Auth failure records failure cleanly
      providerManager.yahoo.fetchHistoricalDaily = async () => {
        throw new ProviderError('YAHOO', 'AUTHENTICATION_FAILED', 'Yahoo HTTP 401', { statusCode: 401 });
      };
      await assert.rejects(
        () =>
          providerManager.fetchV7DailyCandles(db, {
            symbol: 'AUTH1',
            exchange: 'NSE',
            from: '2026-12-01',
            to: '2026-12-17',
            adjustmentMode: 'TRADINGVIEW_ADJUSTED',
          }),
        /401|AUTHENTICATION_FAILED/i
      );

      // 4. Calendar boundary consistency: shared 15:30/15:45/18:30 IST boundaries & incomplete weekly bar
      assert.equal(DAILY_SESSION_BOUNDARIES_IST.marketCloseHHMM, 1530);
      assert.equal(DAILY_SESSION_BOUNDARIES_IST.providerFinalHHMM, 1545);
      assert.equal(DAILY_SESSION_BOUNDARIES_IST.eodExpectedHHMM, 1830);
      assert.equal(isDailyCandleFinalAt('2026-12-17', new Date('2026-12-17T15:40:00+05:30')), false);
      assert.equal(isDailyCandleFinalAt('2026-12-17', new Date('2026-12-17T15:46:00+05:30')), true);
      assert.equal(isWeeklyBarFinalAt('2026-12-14', new Date('2026-12-16T16:00:00+05:30')), false, 'Mid-week Wednesday weekly bar must NOT be treated as final');
      assert.equal(isWeeklyBarFinalAt('2026-12-14', new Date('2026-12-18T16:00:00+05:30')), true, 'Completed Friday post-close weekly bar is final');
      const beforeEod = getLatestExpectedCompletedSession(new Date('2026-12-17T15:40:00+05:30'));
      const afterEod = getLatestExpectedCompletedSession(new Date('2026-12-17T18:35:00+05:30'));
      assert.equal(beforeEod, '2026-12-16');
      assert.equal(afterEod, '2026-12-17');
      const earlyEod = new Date('2026-12-17T15:46:00+05:30');
      assert.equal(getLatestFinalDailySession(earlyEod), '2026-12-17');
      assert.equal(getLatestExpectedCompletedSession(earlyEod), '2026-12-16');
    } finally {
      providerManager.yahoo.fetchHistoricalDaily = origDaily;
      providerManager.yahoo.fetchHistorical30m = orig30m;
    }
  });
});

test('V7 fallback rejects malformed and unfinished candles before selecting a provider', async t => {
  await withTempDb(async db => {
    const day = '2026-12-17';
    const now = new Date(day + 'T10:17:00+05:30');
    const bars = build30mSeries('AAA', [day]);
    t.mock.method(providerManager.yahoo, 'fetchHistorical30m', async () => {
      throw new ProviderError('YAHOO', 'HTTP_429', '429');
    });
    t.mock.method(providerManager.datacedar, 'isEnabled', () => true);
    t.mock.method(providerManager.datacedar, 'fetchHistorical30m', async () => [
      { ...bars[1], durationMinutes: 15, source: 'DATACEDAR' },
    ]);
    t.mock.method(providerManager.indianApi, 'isEnabled', () => true);
    t.mock.method(providerManager.indianApi, 'fetchHistorical30m', async () =>
      bars.map(bar => ({ ...bar, source: 'INDIANAPI' })));
    const params = { symbol: 'AAA', exchange: 'NSE', adjustmentMode: 'TRADINGVIEW_ADJUSTED' } as const;
    const result = await providerManager.fetchV7Intraday30mCandles(db, {
      ...params, fromMs: Date.parse(day), toMs: now.getTime(), includeShortenedClosingCandle: true
    });
    assert.deepEqual(result.map(r => r.candleStart), bars.slice(0, 2).map(b => b.candleStart));
    assert.equal(result[1].source, 'INDIANAPI');

    const daily = buildDailySeries('AAA');
    t.mock.method(providerManager.yahoo, 'fetchHistoricalDaily', async () => daily.slice(0, -2));
    t.mock.method(providerManager.eodhd, 'isEnabled', () => true);
    t.mock.method(providerManager.eodhd, 'fetchHistoricalDaily', async () =>
      daily.map(bar => ({ ...bar, source: 'EODHD' })));
    const latest = (await providerManager.fetchV7DailyCandles(db, {
      ...params, now, from: '2026-12-01', to: day
    })).at(-1);
    assert.equal(latest?.source, 'EODHD');
    assert.equal(latest?.sessionDate, '2026-12-16');
  });
});

test('V7 failed evaluation write rolls back the worker completion and permits immediate resume', async t => {
  await withTempDb(async db => {
    t.mock.method(providerManager.yahoo, 'fetchHistoricalDaily', async () => []);
    t.mock.method(providerManager.yahoo, 'fetchHistorical30m', async () => []);
    db.exec(`CREATE TRIGGER deny_eval BEFORE INSERT ON v7_run_evaluations
      BEGIN SELECT RAISE(ABORT, 'evaluation failed'); END;`);
    const options = { symbols: ['ABB'], skipBenchmarks: true, now: new Date('2026-12-17T10:17:00+05:30') };
    await assert.rejects(runV7SyncAndScan(db, options), /evaluation failed/);
    assert.equal(isV7SyncRunning(), false);
    const work = db.prepare('SELECT run_id, state, worker_id FROM v7_scan_work_items').get();
    assert.equal(work?.state, 'RETRY_SCHEDULED');
    assert.equal(work?.worker_id, null);
    for (const table of ['v7_evaluations', 'v7_run_evaluations', 'v7_alert_outbox']) {
      assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n, 0);
    }
    db.exec('DROP TRIGGER deny_eval');
    const resumed = await runV7SyncAndScan(db, { ...options, resumeRunId: String(work?.run_id) });
    assert.equal(resumed.progress.processedSymbols, 1);
  });
});
