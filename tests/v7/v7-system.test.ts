import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import { signSessionToken } from '../../server/auth.ts';
import { getDb, resetDbForTests } from '../../server/database/db.ts';
import { createApiRouter } from '../../server/routes/api.ts';
import {
  acknowledgeV7Alerts,
  listV7Alerts,
  loadActiveV7Setup,
  persistV7Evaluation,
  upsertV7SetupPlan,
} from '../../server/quant/v7/persistence.ts';
import type { V7SetupPlan, V7SymbolEvaluation } from '../../server/quant/v7/types.ts';

function withTempDb(fn: (dbPath: string) => Promise<void> | void): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketlens-v7-test-'));
  const dbPath = path.join(dir, 'test.db');
  const prev = process.env.SQLITE_PATH;
  const prevPass = process.env.MARKETLENS_ADMIN_PASSCODE;
  process.env.SQLITE_PATH = dbPath;
  delete process.env.MARKETLENS_ADMIN_PASSCODE;
  resetDbForTests();

  return Promise.resolve()
    .then(() => fn(dbPath))
    .finally(() => {
      resetDbForTests();
      if (prev === undefined) delete process.env.SQLITE_PATH;
      else process.env.SQLITE_PATH = prev;
      if (prevPass === undefined) delete process.env.MARKETLENS_ADMIN_PASSCODE;
      else process.env.MARKETLENS_ADMIN_PASSCODE = prevPass;
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function makeStubEvaluation(symbol: string, dedupeKey: string): V7SymbolEvaluation {
  const now = new Date().toISOString();
  const emptyMod = {
    indicatorId: 'DAILY_SWING_PRO' as const,
    moduleCode: 'DSP' as const,
    sourceVersion: 'Test Stub',
    licenseNote: 'Test',
    calculationMode: 'EXACT_SOURCE' as const,
    timeframe: '1d' as const,
    candleStart: now,
    candleEnd: now,
    dataAvailableAt: now,
    calculatedAt: now,
    confirmedCandle: true,
    isValid: true,
    trendState: 'BULLISH' as const,
    momentumState: null,
    setupState: 'OK',
    freshEvent: 'NONE',
    eventTimestamp: null,
    confirmationTimestamp: null,
    activeTradeState: null,
    lastHistoricalSignal: null,
    lastExitEvent: null,
    signalAge: null,
    dataQuality: 'OK',
    shortLabel: 'OK',
    metrics: {},
    conditions: [],
    reasons: [],
    blockingConditions: [],
    knownLimitations: [],
  };
  const okDiag = (tf: '1d' | '1w' | '2h' | '30m') => ({
    symbol,
    instrumentId: `NSE:${symbol}`,
    timeframe: tf,
    barsAvailable: 300,
    barsRequired: 260,
    expectedTimestamp: '2026-12-17',
    receivedTimestamp: '2026-12-17',
    provider: 'YAHOO',
    failureCategory: 'OK' as const,
    failureDetail: null,
    lagTradingSlots: 0,
    lastSyncAttemptAt: now,
    lastSyncSuccessAt: now,
  });

  return {
    symbol,
    instrumentId: `NSE:${symbol}`,
    companyName: `${symbol} Ltd`,
    exchange: 'NSE',
    sector: 'Financials',
    engineVersion: 'V7',
    configVersion: 1,
    evaluatedAt: now,
    benchmarkSymbol: 'NIFTY500',
    status: 'EARLY_ENTRY',
    dashboardGroup: 'EARLY_ENTRIES',
    setupType: 'TIGHT_BASE',
    setupLabel: 'Tight base early reversal',
    triggerLabel: 'MarketLens early entry',
    nextActionText: '30M trigger fired below resistance',
    signalAgeLabel: '1m ago',
    signalTimestamp: now,
    eligibility: {
      watchEligible: true,
      triggerEligible: true,
      isCachedSnapshot: false,
      isDelayed: false,
      isStale: false,
      dataStatusLabel: 'FRESH',
      blockingReasons: [],
      warnings: [],
      timeframes: {
        '1d': okDiag('1d'),
        '1w': okDiag('1w'),
        '2h': okDiag('2h'),
        '30m': okDiag('30m'),
      },
    },
    price: {
      displayPrice: 1050,
      displayPriceSource: '30M_CLOSE',
      displayPriceTimestamp: now,
      dailyClose: 1045,
      dailySessionDate: '2026-12-17',
      dailyChangePct: 1.1,
      intraday30mClose: 1050,
      intraday30mTimestamp: now,
      intraday30mSessionDate: '2026-12-17',
      discrepancyPct: 0.1,
      hasDiscrepancyWarning: false,
      discrepancyNote: null,
    },
    pivotResolution: {
      mainPivot: 1100,
      pivotSource: 'LUXALGO_2H',
      pivotSourceDate: '2026-12-12',
      pivotConfirmationDate: '2026-12-15',
      nearestOverheadBarrier: 1100,
      nearestOverheadSource: 'LUXALGO_2H',
      nativeOatPivot: 1100,
      nativeVcpPivot: 1102,
      hasUnresolvedConflict: false,
      conflictDetail: null,
    },
    activePlan: {
      id: `${symbol}:TIGHT_BASE:2026-12-17:STUB`,
      symbol,
      instrumentId: `NSE:${symbol}`,
      setupType: 'TIGHT_BASE',
      status: 'TRIGGERED',
      createdAt: now,
      createdSessionDate: '2026-12-17',
      expiresAfterSession: '2026-12-22',
      sessionsRemaining: 3,
      nextTriggerLevel: 1048,
      mainPivot: 1100,
      pivotSource: 'LUXALGO_2H',
      referenceAtr: 20,
      armingTime: now,
      watchOnlyIncomplete: false,
      invalidationLevel: 1010,
      supportReference: 1020,
      supportSource: 'DAILY_EMA21',
      roomToResistancePct: 4.76,
      rewardToRisk: 1.55,
      triggeredAt: now,
      triggeredPrice: 1050,
      triggerCandleStart: now,
      invalidationReason: null,
    },
    risk: {
      referenceEntry: 1050,
      nextTrigger: 1048,
      mainResistance: 1100,
      invalidationLevel: 1010,
      riskPerShare: 40,
      riskPct: 3.81,
      roomToResistancePct: 4.76,
      rewardToRisk: 1.25,
      riskValid: true,
      riskNotes: [],
    },
    scores: {
      trendStrength: 88,
      earlyOpportunityScore: 84,
      trendComponents: [],
      opportunityComponents: [],
    },
    rawModules: {
      mrs: emptyMod,
      dsp: emptyMod,
      oat: emptyMod,
      vcp: emptyMod,
      sr2h: emptyMod,
      sr1d: emptyMod,
      sr1w: emptyMod,
      ce2h: emptyMod,
    },
    structuralZones: [],
    position: null,
    positionExitSignal: null,
    reasons: ['Triggered on 30M bar'],
    blockers: [],
    events: [],
    alertCandidates: [
      {
        dedupeKey,
        symbol,
        alertType: 'MARKETLENS_EARLY_ENTRY',
        title: `${symbol} — MarketLens early entry`,
        message: 'Triggered below resistance',
        eventTime: now,
        price: 1050,
        triggerPrice: 1048,
        resistancePrice: 1100,
        invalidationPrice: 1010,
      },
    ],
  };
}

test('Non-destructive additive DB migration preserves existing rows across restart & enforces idempotent alert dedupe', async () => {
  await withTempDb(() => {
    const db1 = getDb();
    const now = new Date().toISOString();
    // Seed pre-existing setting + custom watchlist entry
    db1
      .prepare(`INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
      .run('custom_user_pref', 'preserved_value', now);

    // Save a frozen setup plan
    const plan: V7SetupPlan = {
      id: 'PERSISTTEST:TIGHT_BASE:2026-12-17',
      symbol: 'PERSISTTEST',
      setupType: 'TIGHT_BASE',
      status: 'ACTIVE',
      createdAt: now,
      createdSessionDate: '2026-12-17',
      expiresAfterSession: '2026-12-22',
      sessionsRemaining: 3,
      nextTriggerLevel: 1048,
      mainPivot: 1100,
      pivotSource: 'LUXALGO_2H',
      invalidationLevel: 1010,
      supportReference: 1020,
      supportSource: 'DAILY_EMA21',
      roomToResistancePct: 4.96,
      rewardToRisk: 1.37,
      triggeredAt: null,
      triggeredPrice: null,
      triggerCandleStart: null,
      invalidationReason: null,
    };
    upsertV7SetupPlan(db1, plan);

    // Atomic alert deduplication: persisting the same dedupeKey twice inserts ONLY 1 row
    const ev = makeStubEvaluation('PERSISTTEST', 'EARLY:PERSISTTEST:PLAN_1');
    const first = persistV7Evaluation(db1, ev, { scanId: 'scan_1', emitAlerts: true });
    const second = persistV7Evaluation(db1, ev, { scanId: 'scan_2', emitAlerts: true });
    assert.equal(first.alertsInserted, 1);
    assert.equal(second.alertsInserted, 0);

    // Cached evaluation must NEVER emit alerts even with a brand new dedupe key
    const cachedEv = makeStubEvaluation('PERSISTTEST', 'EARLY:PERSISTTEST:PLAN_CACHED');
    cachedEv.eligibility.isCachedSnapshot = true;
    const third = persistV7Evaluation(db1, cachedEv, { scanId: 'scan_3', emitAlerts: true });
    assert.equal(third.alertsInserted, 0);

    // Simulate process restart
    resetDbForTests();
    const db2 = getDb();
    const preservedSetting = db2
      .prepare(`SELECT value FROM app_settings WHERE key = 'custom_user_pref'`)
      .get() as { value: string } | undefined;
    assert.equal(preservedSetting?.value, 'preserved_value');

    const loadedPlan = loadActiveV7Setup(db2, 'PERSISTTEST');
    assert.ok(loadedPlan);
    assert.equal(loadedPlan.expiresAfterSession, '2026-12-22');

    const alerts = listV7Alerts(db2);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].dedupeKey, 'EARLY:PERSISTTEST:PLAN_1');

    const acked = acknowledgeV7Alerts(db2, [alerts[0].id]);
    assert.equal(acked, 1);
    assert.equal(listV7Alerts(db2, { onlyUnacknowledged: true }).length, 0);
  });
});

test('Express API router removes obsolete Lab/V5/V6 endpoints (404) and serves operational /api/v7/* routes', async () => {
  await withTempDb(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api', createApiRouter());

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    const token = signSessionToken();
    const authHeaders = { Authorization: `Bearer ${token}` };

    try {
      // Obsolete routes MUST return 404
      for (const obsoletePath of [
        '/api/rankings/latest',
        '/api/rankings/history',
        '/api/v6/rankings/latest',
        '/api/v6/scan/status',
        '/api/data/parity',
      ]) {
        const res = await fetch(`${base}${obsoletePath}`, { headers: authHeaders });
        assert.equal(res.status, 404, `Expected 404 for removed route ${obsoletePath}, got ${res.status}`);
      }

      // Operational V7 endpoints MUST succeed
      const dashRes = await fetch(`${base}/api/v7/dashboard`, { headers: authHeaders });
      assert.equal(dashRes.status, 200);
      const dash = (await dashRes.json()) as { engineVersion: string; sections: Record<string, unknown[]> };
      assert.equal(dash.engineVersion, 'v7.0-early');
      assert.ok(Array.isArray(dash.sections.earlyEntries));
      assert.ok(Array.isArray(dash.sections.preparing));
      assert.ok(Array.isArray(dash.sections.breakoutsAndRetests));
      assert.ok(Array.isArray(dash.sections.positionsAndExits));

      const scannerRes = await fetch(`${base}/api/v7/scanner?limit=20`, { headers: authHeaders });
      assert.equal(scannerRes.status, 200);

      const covRes = await fetch(`${base}/api/v7/coverage?limit=20`, { headers: authHeaders });
      assert.equal(covRes.status, 200);

      const paramsRes = await fetch(`${base}/api/v7/parameters`, { headers: authHeaders });
      assert.equal(paramsRes.status, 200);

      // Create & close a simulated position via V7 positions API
      const createPos = await fetch(`${base}/api/v7/positions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          symbol: 'ANANDRATHI',
          assumedEntryPrice: 2450,
          initialStop: 2350,
          targetPrice: 2650,
          isSimulation: true,
        }),
      });
      assert.equal(createPos.status, 201);
      const posBody = (await createPos.json()) as { position: { id: string; isSimulation: boolean } };
      assert.equal(posBody.position.isSimulation, true);

      const closePos = await fetch(`${base}/api/v7/positions/${posBody.position.id}/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ exitPrice: 2510, exitReason: 'Unit test close' }),
      });
      assert.equal(closePos.status, 200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
