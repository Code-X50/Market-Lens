import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import {
  ANANDRATHI_DATED_SESSIONS,
  parseEvalCliArgs,
  runCausalSymbolReplay,
} from '../../scripts/eval-v7.ts';
import { signSessionToken } from '../../server/auth.ts';
import { DEFAULT_INDICATOR_CONFIG, getDb, resetDbForTests } from '../../server/database/db.ts';
import {
  getSession2hBucketsForDate,
  getSession30mSlotsForDate,
} from '../../server/jobs/calendar.ts';
import {
  getLatestSchedulerHeartbeat,
  getSchedulerBacklogCount,
  recordSchedulerHeartbeat,
  resetSchedulerRuntimeStateForTests,
  runAutomated30mCycle,
} from '../../server/jobs/scheduler.ts';
import { parseTradingViewParityCsv } from '../../server/providers/csvImport.ts';
import { providerManager } from '../../server/providers/manager.ts';
import { evaluateV7Symbol } from '../../server/quant/v7/evaluator.ts';
import { recoverInterruptedV7Runs } from '../../server/quant/v7/syncEngine.ts';
import { createApiRouter } from '../../server/routes/api.ts';
import type { BenchmarkCandle, DailyCandle, MarketCandle } from '../../server/types.ts';
import { runTradingViewParityCheck } from '../../server/validation/parityRunner.ts';

function withTempDb(fn: (dbPath: string, tmpDir: string) => Promise<void> | void): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketlens-p6-test-'));
  const dbPath = path.join(dir, 'test.db');
  const prevSqlite = process.env.SQLITE_PATH;
  const prevBackend = process.env.DB_BACKEND;
  const prevPass = process.env.MARKETLENS_ADMIN_PASSCODE;
  const prevBharat = process.env.BHARATSTOCK_API_KEY;
  process.env.SQLITE_PATH = dbPath;
  delete process.env.DB_BACKEND;
  delete process.env.MARKETLENS_ADMIN_PASSCODE;
  resetDbForTests();
  resetSchedulerRuntimeStateForTests();

  return Promise.resolve()
    .then(() => fn(dbPath, dir))
    .finally(() => {
      resetDbForTests();
      resetSchedulerRuntimeStateForTests();
      if (prevSqlite === undefined) delete process.env.SQLITE_PATH;
      else process.env.SQLITE_PATH = prevSqlite;
      if (prevBackend === undefined) delete process.env.DB_BACKEND;
      else process.env.DB_BACKEND = prevBackend;
      if (prevPass === undefined) delete process.env.MARKETLENS_ADMIN_PASSCODE;
      else process.env.MARKETLENS_ADMIN_PASSCODE = prevPass;
      if (prevBharat === undefined) delete process.env.BHARATSTOCK_API_KEY;
      else process.env.BHARATSTOCK_API_KEY = prevBharat;
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function buildSyntheticSeries(count = 290): {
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
    const base = 100 + i * 0.45 + Math.sin(i / 6) * 2.5;
    const open = Number((base - 0.6).toFixed(2));
    const close = Number(base.toFixed(2));
    const high = Number((Math.max(open, close) + 1.4).toFixed(2));
    const low = Number((Math.min(open, close) - 1.2).toFixed(2));
    daily.push({
      instrumentId: 'NSE:CAUSALTEST',
      symbol: 'CAUSALTEST',
      exchange: 'NSE',
      timeframe: '1d',
      sessionDate: sess,
      open,
      high,
      low,
      close,
      volume: 250_000 + (i % 7) * 15_000,
      source: 'YAHOO',
      adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      isFinal: true,
      fetchedAt: `${sess}T11:00:00.000Z`,
    });

    const bClose = Number((20_000 + i * 18).toFixed(2));
    bench.push({
      symbol: 'NIFTY500',
      exchange: 'NSE',
      timeframe: '1d',
      sessionDate: sess,
      open: bClose - 25,
      high: bClose + 40,
      low: bClose - 45,
      close: bClose,
      volume: 15_000_000,
      source: 'YAHOO',
      isFinal: true,
      fetchedAt: `${sess}T11:00:00.000Z`,
    });

    // Generate 30M bars for the last 25 sessions
    if (i >= sessions.length - 25) {
      const slots = getSession30mSlotsForDate(sess, true);
      for (let sIdx = 0; sIdx < slots.length; sIdx++) {
        const slot = slots[sIdx];
        const frac = (sIdx + 1) / Math.max(1, slots.length);
        const barOpen = Number((open + (close - open) * (sIdx / Math.max(1, slots.length))).toFixed(2));
        const barClose = Number((open + (close - open) * frac).toFixed(2));
        m30.push({
          instrumentId: 'NSE:CAUSALTEST',
          symbol: 'CAUSALTEST',
          exchange: 'NSE',
          timeframe: '30m',
          candleStart: slot.candleStart,
          candleEnd: slot.candleEnd,
          durationMinutes: slot.durationMinutes,
          sessionDate: sess,
          open: barOpen,
          high: Number((Math.max(barOpen, barClose) + 0.5).toFixed(2)),
          low: Number((Math.min(barOpen, barClose) - 0.4).toFixed(2)),
          close: barClose,
          volume: 18_000 + sIdx * 500,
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

test('AT-04: Unified scheduler heartbeat & coordination, startup recovery, calendar 2H alignment, and honest provider health', async () => {
  await withTempDb(async () => {
    const db = getDb();

    // 1. Calendar 2H buckets align strictly with 30M slots (regular day & holiday)
    const regularSlots = getSession30mSlotsForDate('2026-12-17', true);
    const regular2h = getSession2hBucketsForDate('2026-12-17', true);
    assert.equal(regularSlots.length, 13);
    assert.equal(regular2h.length, 4);
    assert.equal(regular2h[0].startTimeIst, '09:15');
    assert.equal(regular2h[0].endTimeIst, '11:15');
    assert.equal(regular2h[0].durationMinutes, 120);
    assert.equal(regular2h[3].startTimeIst, '15:15');
    assert.equal(regular2h[3].endTimeIst, '15:30');
    assert.equal(regular2h[3].durationMinutes, 15);
    assert.equal(regular2h[3].isSessionPartial, true);

    // Holiday produces 0 slots and 0 buckets
    const holidaySlots = getSession30mSlotsForDate('2026-01-26', true);
    const holiday2h = getSession2hBucketsForDate('2026-01-26', true);
    assert.equal(holidaySlots.length, 0);
    assert.equal(holiday2h.length, 0);

    // 2. Active durable V7 run prevents overlapping scheduled 30M cycle AND startup recovery preserves completed items
    const runId = 'v7_run_orphan_test';
    const nowIso = '2026-12-17T06:00:00.000Z';
    db.prepare(
      `INSERT INTO v7_scan_runs (
         run_id, mode, universe_id, target_candle, status, requested_timeframes_json,
         total_symbols, analyzed_count, blocked_count, pending_count, running_count, retry_due_count,
         started_at, updated_at
       ) VALUES (?, 'SYNC_AND_SCAN', 'NIFTY_500', '2026-12-17', 'RUNNING', '["1d","30m"]', 3, 1, 0, 1, 1, 0, ?, ?)`
    ).run(runId, nowIso, nowIso);
    db.prepare(
      `INSERT INTO v7_scan_work_items (run_id, instrument_id, symbol, scope_type, state, requested_timeframes_json, attempt_count, updated_at)
       VALUES (?, 'NSE:DONE1', 'DONE1', 'UNIVERSE', 'ANALYZED', '["1d","30m"]', 1, ?),
              (?, 'NSE:INFLIGHT1', 'INFLIGHT1', 'UNIVERSE', 'IN_PROGRESS', '["1d","30m"]', 1, ?),
              (?, 'NSE:WAIT1', 'WAIT1', 'UNIVERSE', 'PENDING', '["1d","30m"]', 0, ?)`
    ).run(runId, nowIso, runId, nowIso, runId, nowIso);

    // Backlog count reflects PENDING items on active runs
    assert.equal(getSchedulerBacklogCount(db), 1);

    // Heartbeat persists cleanly to v7_scheduler_heartbeats
    const hb = recordSchedulerHeartbeat(db, {
      nowIso,
      lastStatus: 'WAITING_FOR_ACTIVE_RUN',
      details: { activeRunId: runId },
    });
    assert.equal(hb.lastStatus, 'WAITING_FOR_ACTIVE_RUN');
    assert.equal(hb.backlogCount, 1);
    const persistedHb = getLatestSchedulerHeartbeat(db);
    assert.ok(persistedHb);
    assert.equal(persistedHb.lastHeartbeatAt, nowIso);

    // Scheduled 30M cycle detects the active V7 run and coordinates instead of colliding
    const cycleRes = await runAutomated30mCycle({
      db,
      force: true,
      now: new Date('2026-12-17T06:05:00.000Z'),
    });
    assert.equal(cycleRes.skipped, true);
    assert.equal(cycleRes.reusedV7RunId, runId);

    // Startup recovery moves orphaned RUNNING run -> PARTIAL, IN_PROGRESS item -> RETRY_SCHEDULED, preserves ANALYZED & PENDING
    const rec = recoverInterruptedV7Runs(db);
    assert.equal(rec.recoveredRuns, 1);
    assert.equal(rec.resetWorkItems, 1);
    const runRow = db
      .prepare(`SELECT status FROM v7_scan_runs WHERE run_id = ?`)
      .get(runId) as { status: string };
    assert.equal(runRow.status, 'PARTIAL');
    const items = db
      .prepare(`SELECT symbol, state FROM v7_scan_work_items WHERE run_id = ? ORDER BY symbol ASC`)
      .all(runId) as Array<{ symbol: string; state: string }>;
    assert.deepEqual(
      items.map((r) => ({ symbol: r.symbol, state: r.state })),
      [
        { symbol: 'DONE1', state: 'ANALYZED' },
        { symbol: 'INFLIGHT1', state: 'RETRY_SCHEDULED' },
        { symbol: 'WAIT1', state: 'PENDING' },
      ]
    );
    assert.equal(getSchedulerBacklogCount(db), 2);

    // 3. Provider health honesty: never optimistic READY without live verification, BHARATSTOCK always UNCONNECTED
    process.env.BHARATSTOCK_API_KEY = 'dummy-key-should-not-mark-ready';
    const health = await providerManager.checkAllHealth(db, { liveProbe: false });
    assert.ok(health.length >= 6);
    for (const h of health) {
      assert.notEqual(
        h.status,
        'READY',
        `Provider ${h.providerId} must never report optimistic READY without live probe`
      );
    }
    const bharat = health.find((h) => h.providerId === 'BHARATSTOCK');
    assert.ok(bharat, 'BHARATSTOCK must be explicitly listed in provider health');
    assert.equal(bharat.status, 'UNCONNECTED');
    assert.equal(bharat.enabled, false);
  });
});

test('AT-10 & AT-11: Honest Trend/Opportunity score decomposition, scoped breadth coverageNotice, read-only V7 routes, and honest TV parity', async () => {
  await withTempDb(async () => {
    const db = getDb();
    const { daily, bench, m30, sessions } = buildSyntheticSeries(290);
    const evalNow = new Date(`${sessions[sessions.length - 1]}T15:35:00+05:30`);

    // 1. Score weight sums = 100 and unknown market/sector inputs are explicitly flagged unknown (never full positive credit)
    const evUnknown = evaluateV7Symbol({
      symbol: 'CAUSALTEST',
      instrumentId: 'NSE:CAUSALTEST',
      candles1d: daily,
      candles30m: m30,
      benchmarkDaily: bench,
      marketContext: null,
      sectorContext: null,
      now: evalNow,
      isReplayMode: true,
    });

    const trendMax = evUnknown.scores.trendComponents.reduce((sum, c) => sum + c.max, 0);
    const oppMax = evUnknown.scores.opportunityComponents.reduce((sum, c) => sum + c.max, 0);
    assert.equal(trendMax, 100, 'Trend Strength component max weights must sum strictly to 100');
    assert.equal(oppMax, 100, 'Early Opportunity component max weights must sum strictly to 100');
    const marketSectorComp = evUnknown.scores.opportunityComponents.find((c) =>
      c.label.toLowerCase().includes('market') || c.label.toLowerCase().includes('sector')
    );
    assert.ok(marketSectorComp, 'Opportunity breakdown must include market/sector context component');
    assert.equal(marketSectorComp.unknown, true);
    assert.equal(marketSectorComp.score, 0);

    // 2. Scoped breadth & read-only endpoints (/storage-health, /membership-audit, /runs, /dashboard)
    // Seed 5 universe members where only 2 are analyzed (40% < 80% -> coverageNotice required)
    const nowIso = evalNow.toISOString();
    for (let i = 1; i <= 5; i++) {
      const sym = `BRD${i}`;
      const iid = `NSE:${sym}`;
      db.prepare(
        `INSERT OR REPLACE INTO instruments (id, symbol, company_name, exchange, sector, updated_at)
         VALUES (?, ?, ?, 'NSE', 'Capital Goods', ?)`
      ).run(iid, sym, `${sym} Ltd`, nowIso);
      db.prepare(
        `INSERT OR REPLACE INTO universe_memberships (universe_id, instrument_id, added_at)
         VALUES ('NIFTY_50', ?, ?)`
      ).run(iid, nowIso);
    }
    for (let i = 1; i <= 2; i++) {
      const sym = `BRD${i}`;
      const iid = `NSE:${sym}`;
      db.prepare(
        `INSERT OR REPLACE INTO v7_evaluations (
           symbol, instrument_id, scan_id, dashboard_group, status, setup_type,
           early_opportunity_score, trend_strength, watch_eligible, trigger_eligible,
           is_cached_snapshot, evaluated_at, payload_json
         ) VALUES (?, ?, 'scan_breadth_test', 'OTHER', 'NEUTRAL', 'NONE', 52, 68, 1, 1, 0, ?, ?)`
      ).run(
        sym,
        iid,
        nowIso,
        JSON.stringify({
          ...evUnknown,
          symbol: sym,
          instrumentId: iid,
          sector: 'Capital Goods',
          status: 'NEUTRAL',
        })
      );
    }

    const app = express();
    app.use(express.json());
    app.use('/api', createApiRouter());
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const token = signSessionToken();

    try {
      const getJson = async (urlPath: string) => {
        const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(res.status, 200, `${urlPath} should return 200`);
        return (await res.json()) as Record<string, unknown>;
      };

      const dash = await getJson('/api/v7/dashboard?universeId=NIFTY_50');
      const breadth = dash.breadth as {
        validCoverageCount: number;
        membershipCount: number;
        coveragePct: number;
        isRepresentative: boolean;
        coverageNotice: string | null;
      };
      assert.equal(breadth.membershipCount, 5);
      assert.equal(breadth.validCoverageCount, 2);
      assert.equal(breadth.coveragePct, 40);
      assert.equal(breadth.isRepresentative, false);
      assert.ok(breadth.coverageNotice && breadth.coverageNotice.includes('not representative'));

      const storageHealth = await getJson('/api/v7/storage-health');
      assert.equal(storageHealth.backend, 'sqlite');
      assert.equal(storageHealth.liveEntryDeliveryEnabled, false);
      const rawHealthStr = JSON.stringify(storageHealth);
      assert.ok(!rawHealthStr.includes('postgres://'), 'storage-health must never leak raw DB URLs');

      const audit = await getJson('/api/v7/membership-audit?universeId=NIFTY_50');
      assert.equal(audit.universeId, 'NIFTY_50');

      db.prepare(
        `INSERT OR REPLACE INTO v7_scan_runs (
           run_id, mode, universe_id, target_candle, requested_timeframes_json, config_version, status,
           total_symbols, pending_count, running_count, retry_due_count,
           analyzed_count, blocked_count, terminal_error_count,
           watch_eligible_count, trigger_eligible_count, is_complete_snapshot,
           started_at, updated_at
         ) VALUES (
           'v7_run_ui_contract_test', 'SYNC_AND_SCAN', 'NIFTY_50', '2026-12-17 15:15 IST', '["1d","30m"]', 1, 'PARTIAL',
           5, 1, 0, 1,
           2, 1, 0,
           2, 2, 0,
           ?, ?
         )`
      ).run(nowIso, nowIso);

      const runs = await getJson('/api/v7/runs?universeId=NIFTY_50');
      assert.ok(Array.isArray(runs.runs));
      assert.ok((runs.runs as unknown[]).length >= 1, 'runs list must include persisted durable run');
      const firstRun = (runs.runs as Array<{
        runId: string;
        processedSymbols: number;
        partitionCounts: {
          pending: number;
          running: number;
          retryDue: number;
          analyzed: number;
          terminalBlocked: number;
        };
      }>)[0];
      assert.equal(firstRun.runId, 'v7_run_ui_contract_test');
      assert.equal(firstRun.processedSymbols, 3);
      assert.deepEqual(firstRun.partitionCounts, {
        pending: 1,
        running: 0,
        retryDue: 1,
        analyzed: 2,
        terminalBlocked: 1,
      });
      assert.ok(runs.scheduler && typeof runs.scheduler === 'object');
      assert.ok('heartbeat' in (runs.scheduler as Record<string, unknown>));

      const dashWithRun = await getJson('/api/v7/dashboard?universeId=NIFTY_50');
      const activeRun = dashWithRun.activeRun as {
        runId: string;
        processedSymbols: number;
        partitionCounts: { analyzed: number; terminalBlocked: number };
      } | null;
      assert.ok(activeRun, 'dashboard activeRun should expose latest non-complete durable run');
      assert.equal(activeRun.runId, 'v7_run_ui_contract_test');
      assert.equal(activeRun.processedSymbols, 3);
      assert.equal(activeRun.partitionCounts.analyzed, 2);
      assert.equal(activeRun.partitionCounts.terminalBlocked, 1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // 3. TradingView parity honesty: never claims VERIFIED on missing TV columns / short warmup
    const indConfig = { ...DEFAULT_INDICATOR_CONFIG, version: 1, updatedAt: nowIso };
    const parsed = parseTradingViewParityCsv(
      'time,open,high,low,close,volume\n2026-12-14T09:15:00+05:30,100,101,99,100.5,10000'
    );
    const parity = runTradingViewParityCheck('CAUSALTEST', parsed, indConfig, 0.05, '30m');
    assert.ok(parity.every((r) => r.status === 'NOT_YET_VERIFIED'));
  });
});

test('AT-12: Strict causal replay invariance (zero future leakage, zero live alerts) & honest dated NSE:ANANDRATHI check', () => {
  const { daily, bench, m30, sessions } = buildSyntheticSeries(290);
  const cutoffIdx = sessions.length - 6;
  const cutoffDate = sessions[cutoffIdx];
  const asOfNow = new Date(`${cutoffDate}T15:35:00+05:30`);

  // Evaluate with ONLY data up to cutoffDate
  const dailyUpToCutoff = daily.slice(0, cutoffIdx + 1);
  const benchUpToCutoff = bench.slice(0, cutoffIdx + 1);
  const m30UpToCutoff = m30.filter((c) => c.sessionDate <= cutoffDate);

  const baseline = evaluateV7Symbol({
    symbol: 'CAUSALTEST',
    instrumentId: 'NSE:CAUSALTEST',
    candles1d: dailyUpToCutoff,
    candles30m: m30UpToCutoff,
    benchmarkDaily: benchUpToCutoff,
    now: asOfNow,
    isReplayMode: true,
  });

  // Append extreme future crash/spike candles after cutoffDate
  const corruptedDaily: DailyCandle[] = [
    ...dailyUpToCutoff,
    ...daily.slice(cutoffIdx + 1).map((c) => ({
      ...c,
      open: c.open * 3,
      high: c.high * 4,
      low: c.low * 0.2,
      close: c.close * 3.5,
      volume: c.volume * 50,
    })),
  ];
  const corruptedM30: MarketCandle[] = [
    ...m30UpToCutoff,
    ...m30
      .filter((c) => c.sessionDate > cutoffDate)
      .map((c) => ({
        ...c,
        open: c.open * 3,
        high: c.high * 4,
        low: c.low * 0.2,
        close: c.close * 3.5,
      })),
  ];

  const withFutureBars = evaluateV7Symbol({
    symbol: 'CAUSALTEST',
    instrumentId: 'NSE:CAUSALTEST',
    candles1d: corruptedDaily,
    candles30m: corruptedM30,
    benchmarkDaily: bench,
    now: asOfNow,
    isReplayMode: true,
  });

  // Strict causality: output must be byte-identical regardless of extreme future bars
  assert.equal(withFutureBars.status, baseline.status);
  assert.deepEqual(withFutureBars.scores, baseline.scores);
  assert.deepEqual(withFutureBars.risk, baseline.risk);
  assert.deepEqual(withFutureBars.pivotResolution, baseline.pivotResolution);
  assert.equal(withFutureBars.alertCandidates.length, 0, 'Replay must never emit live alert candidates');

  // CLI argument parser works cleanly
  const cli = parseEvalCliArgs([
    '--symbol',
    'NSE:ANANDRATHI',
    '--from',
    '2026-12-14',
    '--to',
    '2026-12-17',
    '--anandrathi-dated',
    '--skip-case-e',
    '--json',
  ]);
  assert.equal(cli.symbol, 'ANANDRATHI');
  assert.equal(cli.anandrathiDated, true);
  assert.equal(cli.skipCaseE, true);
  assert.equal(cli.json, true);

  // Dated replay reports UNVERIFIED honestly when required dated bars are missing (never fabricates)
  const missingDated = runCausalSymbolReplay({
    symbol: 'ANANDRATHI',
    instrumentId: 'NSE:ANANDRATHI',
    daily: dailyUpToCutoff,
    m30: m30UpToCutoff,
    bench: benchUpToCutoff,
    requiredSessions: ANANDRATHI_DATED_SESSIONS,
    requireFinalSession30m: true,
  });
  assert.equal(missingDated.verificationStatus, 'UNVERIFIED');
  assert.ok(missingDated.missingDailySessions.length === 4);
  assert.equal(missingDated.steps.length, 0);
  assert.equal(missingDated.liveAlertsEmitted, 0);
});
