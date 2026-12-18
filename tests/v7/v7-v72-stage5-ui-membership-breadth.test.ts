/**
 * MarketLens V7.2 — Stage 5 Regression Suite:
 *  5.1 Parameter research defaults, safe additive migration of untouched V7.0 defaults,
 *      custom override preservation, server validation (HTTP 400), active-only UI controls,
 *      and draft-only Defaults button.
 *  5.2 Sorting within status (earlyOpportunityScore DESC, trendStrength DESC, symbol ASC)
 *      across Dashboard and Scanner.
 *  5.3 Equal-count membership substitution, FROZEN_RUNTIME vs PROMOTED distinction,
 *      and verified listingDate requirement for NEWLY_LISTED.
 *  5.4 Breadth per-metric denominators (EMA21/SMA50/SMA200), unchanged vs missing price,
 *      and strict aligned-20d mapped-index Sector-RS credit.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { createInMemoryDbForTests, getDb, resetDbForTests } from '../../server/database/db.ts';
import { getDefaultV7SetupParams } from '../../server/quant/v7/config.ts';
import { evaluateV7Eligibility } from '../../server/quant/v7/coverage.ts';
import { evaluateV7Symbol } from '../../server/quant/v7/evaluator.ts';
import {
  getLatestV7Parameters,
  persistV7Evaluation,
  publishFullV7Snapshot,
} from '../../server/quant/v7/persistence.ts';
import type { V7SymbolEvaluation } from '../../server/quant/v7/types.ts';
import { mountV7Routes } from '../../server/routes/v7Routes.ts';
import {
  freezeUniverseMembershipSnapshot,
  getMembershipAuditSummary,
  validateAndPromoteOfficialSnapshot,
} from '../../server/universe/universes.ts';
import { isNseTradingDay } from '../../server/jobs/calendar.ts';
import type { BenchmarkCandle, DailyCandle } from '../../server/types.ts';

async function withTestServer<T>(
  fn: (ctx: { db: ReturnType<typeof getDb>; baseUrl: string }) => Promise<T>
): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-v72-s5-'));
  const prevPath = process.env.SQLITE_PATH;
  process.env.SQLITE_PATH = path.join(dir, 'stage5.db');
  resetDbForTests();
  const db = getDb();

  const app = express();
  app.use(express.json());
  const router = express.Router();
  mountV7Routes(router);
  app.use('/api', router);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    return await fn({ db, baseUrl: `http://127.0.0.1:${port}` });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetDbForTests();
    if (prevPath === undefined) delete process.env.SQLITE_PATH;
    else process.env.SQLITE_PATH = prevPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeTradingDates(count: number, endIso = '2026-12-17'): string[] {
  const dates: string[] = [];
  const cur = new Date(`${endIso}T00:00:00Z`);
  while (dates.length < count) {
    const iso = cur.toISOString().slice(0, 10);
    if (isNseTradingDay(iso)) dates.push(iso);
    cur.setUTCDate(cur.getUTCDate() - 1);
  }
  return dates.reverse();
}

function makeDailySeries(symbol: string, dates: string[], startPrice = 100, step = 0.2): DailyCandle[] {
  return dates.map((d, i) => {
    const close = Number((startPrice + i * step).toFixed(2));
    return {
      instrumentId: `NSE:${symbol}`,
      symbol,
      exchange: 'NSE',
      sessionDate: d,
      open: Number((close - 0.5).toFixed(2)),
      high: Number((close + 1).toFixed(2)),
      low: Number((close - 1).toFixed(2)),
      close,
      volume: 150_000,
      source: 'YAHOO',
      adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      isFinal: true,
      fetchedAt: '2026-12-17T10:30:00.000Z',
    };
  });
}

function makeBenchmarkDaily(dates: string[], startPrice = 20000, step = 5): BenchmarkCandle[] {
  return dates.map((d, i) => {
    const close = Number((startPrice + i * step).toFixed(2));
    return {
      symbol: 'NIFTY500',
      exchange: 'NSE',
      timeframe: '1d',
      candleStart: `${d}T03:45:00.000Z`,
      candleEnd: `${d}T10:00:00.000Z`,
      durationMinutes: 375,
      sessionDate: d,
      open: close - 20,
      high: close + 30,
      low: close - 30,
      close,
      volume: 0,
      source: 'YAHOO',
      isFinal: true,
      fetchedAt: '2026-12-17T10:30:00.000Z',
    };
  });
}

function makeStubEval(args: {
  symbol: string;
  status: V7SymbolEvaluation['status'];
  dashboardGroup: V7SymbolEvaluation['dashboardGroup'];
  oppScore: number;
  trendStrength: number;
  bars1d: number;
  dailyClose: number | null;
  dailyChangePct: number | null;
  ema21?: number | null;
  sma50?: number | null;
  sma200?: number | null;
  watchEligible?: boolean;
  sector?: string;
}): V7SymbolEvaluation {
  const emptyMod = {
    indicatorId: 'test',
    moduleCode: 'DSP' as const,
    sourceVersion: '1',
    timeframe: '1d',
    isValid: true,
    trendState: 'BULLISH',
    setupState: null,
    freshEvent: null,
    eventTimestamp: null,
    confirmationTimestamp: null,
    activeTradeState: null,
    lastHistoricalSignal: null,
    lastExitEvent: null,
    shortLabel: 'OK',
    metrics: {
      ema21: args.ema21 ?? null,
      sma50: args.sma50 ?? null,
      sma200: args.sma200 ?? null,
    },
    reasons: [],
    blockingConditions: [],
    knownLimitations: [],
  };
  const diag = (tf: '1d' | '1w' | '2h' | '30m', avail: number, req: number) => ({
    symbol: args.symbol,
    instrumentId: `NSE:${args.symbol}`,
    timeframe: tf,
    barsAvailable: avail,
    barsRequired: req,
    expectedTimestamp: '2026-12-17',
    receivedTimestamp: avail > 0 ? '2026-12-17' : null,
    provider: avail > 0 ? 'YAHOO' : null,
    failureCategory: (avail >= req ? 'OK' : 'MISSING_HISTORY') as 'OK' | 'MISSING_HISTORY',
    failureDetail: null,
    lagTradingSlots: 0,
    lastSyncAttemptAt: null,
    lastSyncSuccessAt: null,
  });

  return {
    symbol: args.symbol,
    instrumentId: `NSE:${args.symbol}`,
    companyName: `${args.symbol} Ltd`,
    exchange: 'NSE',
    sector: args.sector ?? 'IT',
    engineVersion: 'v7.0-early',
    configVersion: 1,
    evaluatedAt: '2026-12-17T10:30:00.000Z',
    benchmarkSymbol: 'NIFTY500',
    status: args.status,
    dashboardGroup: args.dashboardGroup,
    setupType: args.status === 'PREPARING' ? 'TIGHT_BASE' : 'NONE',
    setupLabel: args.status,
    triggerLabel: null,
    nextActionText: 'Test',
    signalAgeLabel: '5m ago',
    signalTimestamp: '2026-12-17T10:25:00.000Z',
    processingOutcome: 'ANALYZED',
    eligibility: {
      watchEligible: args.watchEligible ?? args.bars1d >= 252,
      triggerEligible: args.watchEligible ?? args.bars1d >= 252,
      watchOnlyMissingIntraday: false,
      isCachedSnapshot: false,
      isDelayed: false,
      isStale: false,
      dataStatusLabel: args.bars1d >= 252 ? 'FRESH' : 'INCOMPLETE',
      blockingReasons: [],
      warnings: [],
      timeframes: {
        '1d': diag('1d', args.bars1d, 252),
        '1w': diag('1w', Math.floor(args.bars1d / 5), 53),
        '2h': diag('2h', 60, 50),
        '30m': diag('30m', 60, 25),
      },
    },
    price: {
      displayPrice: args.dailyClose,
      displayPriceSource: args.dailyClose !== null ? '1D_CLOSE' : 'NONE',
      displayPriceTimestamp: args.dailyClose !== null ? '2026-12-17T10:00:00.000Z' : null,
      dailyClose: args.dailyClose,
      dailySessionDate: args.dailyClose !== null ? '2026-12-17' : null,
      dailySource: 'YAHOO',
      dailyChangePct: args.dailyChangePct,
      intraday30mClose: null,
      intraday30mTimestamp: null,
      intraday30mSessionDate: null,
      intraday30mSource: null,
      discrepancyPct: null,
      hasDiscrepancyWarning: false,
      discrepancyNote: null,
    },
    pivotResolution: {
      mainPivot: null,
      pivotSource: 'NONE',
      pivotSourceDate: null,
      pivotConfirmationDate: null,
      nearestOverheadBarrier: null,
      nearestOverheadSource: null,
      nativeOatPivot: null,
      nativeVcpPivot: null,
      hasUnresolvedConflict: false,
      conflictDetail: null,
    },
    activePlan: null,
    risk: {
      referenceEntry: null,
      nextTrigger: null,
      mainResistance: null,
      invalidationLevel: null,
      maxAllowedEntryPrice: null,
      riskPerShare: null,
      rewardPerShare: null,
      riskPct: null,
      roomToResistancePct: null,
      rewardToRisk: null,
      rawRewardToRisk: null,
      atrAboveTrigger: null,
      atrAboveEma21: null,
      riskValid: false,
      riskNotes: [],
    },
    scores: {
      trendStrength: args.trendStrength,
      earlyOpportunityScore: args.oppScore,
      trendComponents: [],
      opportunityComponents: [],
    },
    rawModules: {
      mrs: { ...emptyMod, moduleCode: 'MRS' },
      dsp: emptyMod,
      oat: { ...emptyMod, moduleCode: 'OAT' },
      vcp: { ...emptyMod, moduleCode: 'VCP' },
      sr2h: { ...emptyMod, moduleCode: 'SR' },
      sr1d: { ...emptyMod, moduleCode: 'SR' },
      sr1w: { ...emptyMod, moduleCode: 'SR' },
      ce2h: { ...emptyMod, moduleCode: 'CE' },
    } as unknown as V7SymbolEvaluation['rawModules'],
    structuralZones: [],
    position: null,
    positionExitSignal: null,
    reasons: [],
    blockers: [],
    events: [],
    alertCandidates: [],
  };
}

test('V7.2 Stage 5.1: Untouched legacy V7.0 defaults migrate additively while custom overrides survive; PUT validates inputs & Settings exposes only active controls + draft-only Defaults', async () => {
  // A. Untouched legacy V7.0 defaults -> safe additive migration to V7.2 research defaults
  const legacyDb = createInMemoryDbForTests();
  legacyDb.prepare(`DELETE FROM v7_parameters`).run();
  const legacyParams = {
    minOatTrendCount: 6,
    requireWeeklyMrsPositive: true,
    maxEma50ExtensionPct: 15,
    maxDailyAtrPct: 6.5,
    tightBaseMaxDistanceToPivotPct: 5.5,
    tightBaseMinRoomToPivotPct: 1,
    tightBaseMaxRange10Pct: 8,
    tightBaseMaxVolDryUpRatio: 1.05,
    pullbackMaxAtrFromEma21: 0.9,
    pullbackMaxDistanceBelowPivotPct: 10,
    pullbackMinRoomToPivotPct: 1.5,
    pullbackMinSupportProximityAtr: 1.25,
    triggerMinClosePositionInBar: 0.55,
    triggerMinVolMultiple: 0.85,
    triggerMaxDistanceAboveTriggerPct: 1.5,
    triggerMinRoomLeftPct: 0.8,
    require2hCeBullishForTrigger: true,
    setupExpirySessions: 3,
    minRewardToRisk: 1.25,
    maxRiskPct: 7.5,
    stopBufferAtrMultiple: 0.15,
    pivotConflictThresholdPct: 2.5,
    nseTickSize: 0.05,
    priceDiscrepancyWarnPct: 0.25,
  };
  legacyDb
    .prepare(`INSERT INTO v7_parameters (label, params_json, created_at) VALUES (?, ?, ?)`)
    .run('MarketLens V7 Defaults', JSON.stringify(legacyParams), '2026-12-18T03:57:45.471Z');

  const migrated = getLatestV7Parameters(legacyDb);
  assert.equal(migrated.params.minOatTrendCount, 7, 'Untouched legacy OAT 6/8 must migrate to 7/8');
  assert.equal(migrated.params.minRewardToRisk, 1.5, 'Untouched legacy 1.25R must migrate to 1.5R');
  assert.equal(migrated.params.maxRiskPct, 7.5);
  assert.equal(migrated.params.stopBufferAtrMultiple, 0.1, 'Untouched legacy 0.15 ATR must migrate to 0.10 ATR');
  assert.equal(migrated.params.triggerMinRoomLeftPct, 0.5, 'Untouched legacy 0.8% room must migrate to 0.5%');
  assert.equal(migrated.params.requireWeeklyMrsPositive, false);
  const paramRowCount = (legacyDb.prepare(`SELECT COUNT(*) as c FROM v7_parameters`).get() as { c: number }).c;
  assert.equal(paramRowCount, 2, 'Migration must be additive (preserving version 1 for rollback)');

  // B. Customized user overrides MUST NOT be overwritten
  const customDb = createInMemoryDbForTests();
  customDb.prepare(`DELETE FROM v7_parameters`).run();
  customDb
    .prepare(`INSERT INTO v7_parameters (label, params_json, created_at) VALUES (?, ?, ?)`)
    .run(
      'MarketLens V7 Defaults',
      JSON.stringify({ ...legacyParams, minOatTrendCount: 5, maxRiskPct: 6.0 }),
      '2026-12-18T03:57:45.471Z'
    );
  const kept = getLatestV7Parameters(customDb);
  assert.equal(kept.params.minOatTrendCount, 5, 'Custom OAT override must be preserved');
  assert.equal(kept.params.maxRiskPct, 6.0, 'Custom maxRiskPct override must be preserved');

  // C. Server validation on PUT /api/v7/parameters rejects invalid values with HTTP 400
  await withTestServer(async ({ baseUrl }) => {
    const badPayloads = [
      { params: { minOatTrendCount: 99 } },
      { params: { maxRiskPct: -5 } },
      { params: { minRewardToRisk: 'not-a-number' } },
      { params: { pullbackMinRoomToPivotPct: 15, pullbackMaxDistanceBelowPivotPct: 5 } }, // inverted bounds
      { params: { setupExpirySessions: 0 } },
    ];
    for (const payload of badPayloads) {
      const res = await fetch(`${baseUrl}/api/v7/parameters`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(
        res.status,
        400,
        `PUT /api/v7/parameters must return HTTP 400 for invalid payload ${JSON.stringify(payload)}`
      );
    }

    // Valid update succeeds and persists
    const okRes = await fetch(`${baseUrl}/api/v7/parameters`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: { tightBaseMaxDistanceAtr: 1.2, pullbackTouchAtr: 0.6 } }),
    });
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as { current: { params: ReturnType<typeof getDefaultV7SetupParams> } };
    assert.equal(okJson.current.params.tightBaseMaxDistanceAtr, 1.2);
    assert.equal(okJson.current.params.pullbackTouchAtr, 0.6);
  });

  // D. Settings UI must remove inactive controls, expose active ATR controls, and make Defaults draft-only
  const settingsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/Settings.tsx'), 'utf8');
  assert.ok(
    !settingsSrc.includes('tightBaseMaxDistanceToPivotPct'),
    'Settings.tsx must not render inactive tightBaseMaxDistanceToPivotPct'
  );
  assert.ok(
    !settingsSrc.includes('pullbackMaxAtrFromEma21'),
    'Settings.tsx must not render inactive pullbackMaxAtrFromEma21'
  );
  assert.ok(
    !settingsSrc.includes('triggerMinVolMultiple'),
    'Settings.tsx must not render inactive triggerMinVolMultiple'
  );
  assert.ok(
    settingsSrc.includes('tightBaseMaxDistanceAtr'),
    'Settings.tsx must expose active tightBaseMaxDistanceAtr (ATR)'
  );
  assert.ok(
    settingsSrc.includes('pullbackTouchAtr'),
    'Settings.tsx must expose active pullbackTouchAtr (ATR)'
  );
  assert.ok(
    !settingsSrc.includes('onClick={() => handleSaveParams(true)}'),
    'Defaults button must load defaults into local draft ONLY, never immediately PUT/save'
  );
});

test('V7.2 Stage 5.2: Dashboard and Scanner sort within status by earlyOpportunityScore DESC, trendStrength DESC, symbol ASC', async () => {
  await withTestServer(async ({ db, baseUrl }) => {
    const nowIso = '2026-12-17T10:30:00.000Z';
    db.prepare(`DELETE FROM universe_memberships WHERE universe_id = 'NIFTY_50'`).run();
    const syms = ['AAA', 'BBB', 'CCC', 'DDD'];
  for (const s of syms) {
    db.prepare(
      `INSERT OR REPLACE INTO instruments (id, symbol, company_name, exchange, series, sector, is_non_equity, listing_status, updated_at)
       VALUES (?, ?, ?, 'NSE', 'EQ', 'IT', 0, 'ACTIVE', ?)`
    ).run(`NSE:${s}`, s, `${s} Corp`, nowIso);
    db.prepare(
      `INSERT OR REPLACE INTO universe_memberships (universe_id, instrument_id, added_at)
       VALUES ('NIFTY_50', ?, ?)`
    ).run(`NSE:${s}`, nowIso);
  }
  const snap = freezeUniverseMembershipSnapshot(db, 'NIFTY_50');

  // Deliberately inverse alphabetical order vs score/trend order!
  const evals: V7SymbolEvaluation[] = [
    makeStubEval({
      symbol: 'AAA',
      status: 'PREPARING',
      dashboardGroup: 'PREPARING',
      oppScore: 70,
      trendStrength: 80,
      bars1d: 260,
      dailyClose: 100,
      dailyChangePct: 1,
      ema21: 95,
      sma50: 90,
      sma200: 80,
    }),
    makeStubEval({
      symbol: 'BBB',
      status: 'PREPARING',
      dashboardGroup: 'PREPARING',
      oppScore: 85,
      trendStrength: 75,
      bars1d: 260,
      dailyClose: 100,
      dailyChangePct: 1,
      ema21: 95,
      sma50: 90,
      sma200: 80,
    }),
    makeStubEval({
      symbol: 'CCC',
      status: 'PREPARING',
      dashboardGroup: 'PREPARING',
      oppScore: 85,
      trendStrength: 90,
      bars1d: 260,
      dailyClose: 100,
      dailyChangePct: 1,
      ema21: 95,
      sma50: 90,
      sma200: 80,
    }),
    makeStubEval({
      symbol: 'DDD',
      status: 'EARLY_ENTRY',
      dashboardGroup: 'EARLY_ENTRIES',
      oppScore: 60,
      trendStrength: 70,
      bars1d: 260,
      dailyClose: 100,
      dailyChangePct: 2,
      ema21: 95,
      sma50: 90,
      sma200: 80,
    }),
  ];

  const runId = 'v7run_sort_test';
  db.prepare(
    `INSERT INTO v7_scan_runs (
      run_id, mode, universe_id, membership_snapshot_id, target_candle, requested_timeframes_json, config_version, adjustment_mode,
      status, total_symbols, analyzed_count, is_complete_snapshot, started_at, updated_at, completed_at
    ) VALUES (?, 'SYNC_AND_SCAN', 'NIFTY_50', ?, '2026-12-17T09:45:00.000Z', '["1d","1w","2h","30m"]', 1, 'TRADINGVIEW_ADJUSTED', 'COMPLETED', 4, 4, 1, ?, ?, ?)`
  ).run(runId, snap.snapshotId, nowIso, nowIso, nowIso);

  for (const e of evals) {
    persistV7Evaluation(db, e, {
      scanId: runId,
      universeId: 'NIFTY_50',
      membershipSnapshotId: snap.snapshotId,
      emitAlerts: false,
    });
  }
  publishFullV7Snapshot(db, {
    universeId: 'NIFTY_50',
    runId,
    membershipSnapshotId: snap.snapshotId,
    targetCandle: '2026-12-17T09:45:00.000Z',
    configVersion: 1,
    adjustmentMode: 'TRADINGVIEW_ADJUSTED',
    sourceStartedAt: nowIso,
    totalSymbols: 4,
    analyzedCount: 4,
    blockedCount: 0,
    watchEligibleCount: 4,
    triggerEligibleCount: 4,
  });

    const dash = (await (await fetch(`${baseUrl}/api/v7/dashboard?universeId=NIFTY_50`)).json()) as {
      sections: { preparing: V7SymbolEvaluation[]; earlyEntries: V7SymbolEvaluation[] };
    };
    // Within PREPARING: CCC (opp 85, tr 90) -> BBB (opp 85, tr 75) -> AAA (opp 70, tr 80)
    assert.deepEqual(
      dash.sections.preparing.map((x) => x.symbol),
      ['CCC', 'BBB', 'AAA'],
      'Dashboard PREPARING must sort by oppScore DESC, trendStrength DESC, symbol ASC'
    );

    const scan = (await (
      await fetch(`${baseUrl}/api/v7/scanner?universeId=NIFTY_50&sortBy=SCORE`)
    ).json()) as { items: V7SymbolEvaluation[] };
    // EARLY_ENTRY precedes PREPARING, then within PREPARING: CCC -> BBB -> AAA
    assert.deepEqual(
      scan.items.map((x) => x.symbol),
      ['DDD', 'CCC', 'BBB', 'AAA'],
      'Scanner default SCORE sort must respect status precedence then oppScore DESC, trendStrength DESC, symbol ASC'
    );
  });
});

test('V7.2 Stage 5.3: Equal-count substitution mints new snapshot, FROZEN_RUNTIME differs from PROMOTED, and NEWLY_LISTED requires verified listingDate', () => {
  const db = createInMemoryDbForTests();
  const nowIso = '2026-12-17T10:30:00.000Z';
  const seed = (syms: string[]) => {
    db.prepare(`DELETE FROM universe_memberships WHERE universe_id = 'NIFTY_50'`).run();
    for (const s of syms) {
      db.prepare(
        `INSERT OR REPLACE INTO instruments (id, symbol, company_name, exchange, series, isin, is_non_equity, listing_status, updated_at)
         VALUES (?, ?, ?, 'NSE', 'EQ', ?, 0, 'ACTIVE', ?)`
      ).run(`NSE:${s}`, s, `${s} Ltd`, `INE000${s.padEnd(6, '0')}`, nowIso);
      db.prepare(
        `INSERT OR REPLACE INTO universe_memberships (universe_id, instrument_id, added_at)
         VALUES ('NIFTY_50', ?, ?)`
      ).run(`NSE:${s}`, nowIso);
    }
  };

  seed(['ALPHA', 'BETA', 'GAMMA']);
  const snap1 = freezeUniverseMembershipSnapshot(db, 'NIFTY_50');
  const snap1Repeat = freezeUniverseMembershipSnapshot(db, 'NIFTY_50');
  assert.equal(snap1Repeat.snapshotId, snap1.snapshotId, 'Identical constituents reuse snapshot');

  // Equal-count substitution: GAMMA -> DELTA (still 3 members!)
  seed(['ALPHA', 'BETA', 'DELTA']);
  const snap2 = freezeUniverseMembershipSnapshot(db, 'NIFTY_50');
  assert.notEqual(
    snap2.snapshotId,
    snap1.snapshotId,
    'Equal-count constituent substitution must mint a new membership snapshot ID'
  );

  // Audit summary distinguishes FROZEN_RUNTIME from official PROMOTED import
  const runtimeAudit = getMembershipAuditSummary(db, 'NIFTY_50') as ReturnType<
    typeof getMembershipAuditSummary
  > & { isVerifiedOfficialImport?: boolean; snapshotKind?: string; verificationNotice?: string | null };
  assert.equal(runtimeAudit.isVerifiedOfficialImport, false);
  assert.equal(runtimeAudit.snapshotKind, 'FROZEN_RUNTIME');
  assert.ok(runtimeAudit.verificationNotice && runtimeAudit.verificationNotice.length > 0);

  // Promote an official CSV snapshot -> isVerifiedOfficialImport becomes true
  const csvLines = ['Company Name,Industry,Symbol,Series,ISIN Code'];
  for (let i = 1; i <= 50; i++) {
    csvLines.push(`Comp ${i},IT,OFF${String(i).padStart(2, '0')},EQ,INE100${String(i).padStart(6, '0')}`);
  }
  const promo = validateAndPromoteOfficialSnapshot(db, {
    universeId: 'NIFTY_50',
    csvText: csvLines.join('\n'),
    source: 'NIFTY_INDICES_OFFICIAL',
    effectiveDate: '2026-12-17',
  });
  assert.equal(promo.promoted, true);
  const officialAudit = getMembershipAuditSummary(db, 'NIFTY_50') as ReturnType<
    typeof getMembershipAuditSummary
  > & { isVerifiedOfficialImport?: boolean; snapshotKind?: string };
  assert.equal(officialAudit.isVerifiedOfficialImport, true);
  assert.equal(officialAudit.snapshotKind, 'OFFICIAL_PROMOTED');

  // Listing age honesty: 90 daily bars WITHOUT listingDate MUST NOT assert NEWLY_LISTED
  const dates260 = makeTradingDates(260, '2026-12-17');
  const benchDaily = makeBenchmarkDaily(dates260);
  const shortDaily = makeDailySeries('SHORT90', dates260.slice(-90));
  const now = new Date('2026-12-17T15:35:00+05:30');

  const noListingDate = evaluateV7Eligibility({
    symbol: 'SHORT90',
    instrumentId: 'NSE:SHORT90',
    candles1d: shortDaily,
    candles1w: [],
    candles2h: [],
    candles30m: [],
    benchmarkDaily: benchDaily,
    benchmarkWeekly: [],
    now,
    isCachedSnapshot: false,
    isReplayMode: true,
    listingDate: null,
  });
  assert.equal(
    noListingDate.timeframes['1d'].failureCategory,
    'MISSING_HISTORY',
    'Without verified listingDate, short history MUST report MISSING_HISTORY, never NEWLY_LISTED'
  );
  assert.match(noListingDate.timeframes['1d'].failureDetail ?? '', /unknown/i);

  for (const listingDate of ['2010-01-01', '2026-02-31', '2027-01-01']) {
    const coverage = evaluateV7Eligibility({
      symbol: 'SHORT90', instrumentId: 'NSE:SHORT90', candles1d: shortDaily,
      candles1w: [], candles2h: [], candles30m: [], benchmarkDaily: benchDaily, benchmarkWeekly: [],
      now, isCachedSnapshot: false, isReplayMode: true, listingDate,
    });
    assert.equal(coverage.timeframes['1d'].failureCategory, 'MISSING_HISTORY', listingDate);
  }

  const withListingDate = evaluateV7Eligibility({
    symbol: 'SHORT90',
    instrumentId: 'NSE:SHORT90',
    candles1d: shortDaily,
    candles1w: [],
    candles2h: [],
    candles30m: [],
    benchmarkDaily: benchDaily,
    benchmarkWeekly: [],
    now,
    isCachedSnapshot: false,
    isReplayMode: true,
    listingDate: shortDaily[0].sessionDate,
  });
  assert.equal(
    withListingDate.timeframes['1d'].failureCategory,
    'NEWLY_LISTED',
    'With verified recent listingDate, short history may report NEWLY_LISTED'
  );
});

test('V7.2 Stage 5.4: Breadth uses per-metric valid denominators, separates unchanged vs missing price, and Sector-RS credit requires valid mapped index with 20 aligned sessions', async () => {
  await withTestServer(async ({ db, baseUrl }) => {
    const nowIso = '2026-12-17T10:30:00.000Z';
    db.prepare(`DELETE FROM universe_memberships WHERE universe_id = 'NIFTY_50'`).run();
    const syms = ['S250', 'S80', 'S30', 'SMISS'];
  for (const s of syms) {
    db.prepare(
      `INSERT OR REPLACE INTO instruments (id, symbol, company_name, exchange, series, sector, is_non_equity, listing_status, updated_at)
       VALUES (?, ?, ?, 'NSE', 'EQ', 'IT', 0, 'ACTIVE', ?)`
    ).run(`NSE:${s}`, s, `${s} Corp`, nowIso);
    db.prepare(
      `INSERT OR REPLACE INTO universe_memberships (universe_id, instrument_id, added_at)
       VALUES ('NIFTY_50', ?, ?)`
    ).run(`NSE:${s}`, nowIso);
  }
  const snap = freezeUniverseMembershipSnapshot(db, 'NIFTY_50');

  const evals: V7SymbolEvaluation[] = [
    // 260 bars: eligible for EMA21, SMA50, SMA200; above all 3; advance
    makeStubEval({
      symbol: 'S250',
      status: 'NEUTRAL',
      dashboardGroup: 'OTHER',
      oppScore: 50,
      trendStrength: 80,
      bars1d: 260,
      dailyClose: 120,
      dailyChangePct: 1.5,
      ema21: 110,
      sma50: 105,
      sma200: 95,
      watchEligible: true,
    }),
    // 80 bars: eligible for EMA21 & SMA50, NOT SMA200!; unchanged (0%)
    makeStubEval({
      symbol: 'S80',
      status: 'DATA_BLOCKED',
      dashboardGroup: 'OTHER',
      oppScore: 0,
      trendStrength: 0,
      bars1d: 80,
      dailyClose: 100,
      dailyChangePct: 0,
      ema21: 95,
      sma50: 90,
      sma200: null,
      watchEligible: false,
    }),
    // 30 bars: eligible for EMA21 only, NOT SMA50/SMA200!; decline
    makeStubEval({
      symbol: 'S30',
      status: 'DATA_BLOCKED',
      dashboardGroup: 'OTHER',
      oppScore: 0,
      trendStrength: 0,
      bars1d: 30,
      dailyClose: 100,
      dailyChangePct: -1.2,
      ema21: 95,
      sma50: null,
      sma200: null,
      watchEligible: false,
    }),
    // 0 bars: missing price!
    makeStubEval({
      symbol: 'SMISS',
      status: 'DATA_BLOCKED',
      dashboardGroup: 'OTHER',
      oppScore: 0,
      trendStrength: 0,
      bars1d: 0,
      dailyClose: null,
      dailyChangePct: null,
      ema21: null,
      sma50: null,
      sma200: null,
      watchEligible: false,
    }),
  ];

  const runId = 'v7run_breadth_test';
  db.prepare(
    `INSERT INTO v7_scan_runs (
      run_id, mode, universe_id, membership_snapshot_id, target_candle, requested_timeframes_json, config_version, adjustment_mode,
      status, total_symbols, analyzed_count, is_complete_snapshot, started_at, updated_at, completed_at
    ) VALUES (?, 'SYNC_AND_SCAN', 'NIFTY_50', ?, '2026-12-17T09:45:00.000Z', '["1d","1w","2h","30m"]', 1, 'TRADINGVIEW_ADJUSTED', 'COMPLETED', 4, 4, 1, ?, ?, ?)`
  ).run(runId, snap.snapshotId, nowIso, nowIso, nowIso);

  for (const e of evals) {
    persistV7Evaluation(db, e, {
      scanId: runId,
      universeId: 'NIFTY_50',
      membershipSnapshotId: snap.snapshotId,
      emitAlerts: false,
    });
  }
  publishFullV7Snapshot(db, {
    universeId: 'NIFTY_50',
    runId,
    membershipSnapshotId: snap.snapshotId,
    targetCandle: '2026-12-17T09:45:00.000Z',
    configVersion: 1,
    adjustmentMode: 'TRADINGVIEW_ADJUSTED',
    sourceStartedAt: nowIso,
    totalSymbols: 4,
    analyzedCount: 4,
    blockedCount: 0,
    watchEligibleCount: 1,
    triggerEligibleCount: 1,
  });

    const dash = (await (await fetch(`${baseUrl}/api/v7/dashboard?universeId=NIFTY_50`)).json()) as {
      breadth: {
        advances: number;
        declines: number;
        unchanged?: number;
        missingPriceCount?: number;
        pctAboveEma21: number | null;
        pctAboveSma50: number | null;
        pctAboveSma200: number | null;
        metricDenominators?: { ema21: number; sma50: number; sma200: number; dailyChange: number };
      };
    };
    const b = dash.breadth;
    assert.equal(b.advances, 1);
    assert.equal(b.declines, 1);
    assert.equal(b.unchanged, 1, 'Unchanged (dailyChangePct === 0) must be tracked separately');
    assert.equal(b.missingPriceCount, 1, 'Missing daily price/change must be tracked separately from unchanged');
    assert.equal(b.metricDenominators?.ema21, 3);
    assert.equal(b.metricDenominators?.sma50, 2);
    assert.equal(b.metricDenominators?.sma200, 1, '80-bar stock must NOT pollute SMA200 denominator');
    assert.equal(b.pctAboveEma21, 100);
    assert.equal(b.pctAboveSma50, 100);
    assert.equal(b.pctAboveSma200, 100, 'SMA200 pct must be 1/1 = 100%, not 1/2 = 50%');
  });

  // Sector-RS credit: MUST award 0 & mark unknown when sector index is unmapped or lacks aligned 20d returns
  const dates260 = makeTradingDates(260, '2026-12-17');
  const stockDaily = makeDailySeries('SECTEST', dates260, 100, 0.4);
  const benchDaily = makeBenchmarkDaily(dates260);
  const now = new Date('2026-12-17T15:35:00+05:30');

  const unverifiedSector = evaluateV7Symbol({
    symbol: 'SECTEST',
    instrumentId: 'NSE:SECTEST',
    sector: 'IT',
    candles1d: stockDaily,
    candles30m: [],
    benchmarkDaily: benchDaily,
    now,
    isReplayMode: true,
    // Claiming outperforming=true WITHOUT valid mapped sector index & aligned 20d returns!
    sectorContext: {
      sectorName: 'IT',
      sectorOutperforming20d: true,
      asOf: '2026-12-17',
      detail: 'Unverified guess',
    },
  });
  const secCompUnverified = unverifiedSector.scores.opportunityComponents.find(
    (c) => c.label === 'Sector Context'
  );
  assert.ok(secCompUnverified);
  assert.equal(
    secCompUnverified!.score,
    0,
    'Unmapped/unverified sectorContext without aligned 20d mapped index MUST award 0 credit'
  );
  assert.equal(secCompUnverified!.unknown, true, 'Unverified sectorContext must be marked unknown=true');

  const verifiedSector = evaluateV7Symbol({
    symbol: 'SECTEST',
    instrumentId: 'NSE:SECTEST',
    sector: 'IT',
    candles1d: stockDaily,
    candles30m: [],
    benchmarkDaily: benchDaily,
    now,
    isReplayMode: true,
    sectorContext: {
      sectorName: 'IT',
      sectorIndexSymbol: 'NIFTYIT',
      hasValidMappedIndex: true,
      alignedSessions20d: 20,
      sectorReturn20dPct: 6.4,
      benchmarkReturn20dPct: 2.1,
      sectorRelativeReturn20dPct: 4.3,
      sectorOutperforming20d: true,
      asOf: '2026-12-17',
      detail: 'NIFTYIT +6.4% vs NIFTY500 +2.1% (20 aligned sessions)',
    },
  });
  const secCompVerified = verifiedSector.scores.opportunityComponents.find((c) => c.label === 'Sector Context');
  assert.ok(secCompVerified);
  assert.equal(secCompVerified!.score, 2.5, 'Verified mapped sector index with 20 aligned sessions awards 2.5');
  assert.equal(secCompVerified!.unknown, false);
});
