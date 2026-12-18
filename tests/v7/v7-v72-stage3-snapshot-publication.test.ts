import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { getDb, resetDbForTests } from '../../server/database/db.ts';
import { parseNseBhavcopy } from '../../server/providers/nseBhavcopy.ts';
import { providerManager } from '../../server/providers/manager.ts';
import { getActiveV7SyncProgress, runV7SyncAndScan, waitForV7Progress } from '../../server/quant/v7/syncEngine.ts';
import { mountV7Routes } from '../../server/routes/v7Routes.ts';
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

const DATES_300 = generateTradingDates(300, '2026-12-17');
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

function buildDailySeries(symbol: string, basePrice = 100): DailyCandle[] {
  return DATES_300.map((sessionDate, i) => {
    const close = Number((basePrice * (0.65 + (0.35 * i) / (DATES_300.length - 1))).toFixed(2));
    return {
      instrumentId: `NSE:${symbol}`,
      symbol,
      exchange: 'NSE',
      sessionDate,
      open: Number((close - 0.3).toFixed(2)),
      high: Number((close + 0.5).toFixed(2)),
      low: Number((close - 0.6).toFixed(2)),
      close,
      volume: 400_000,
      source: 'MOCK_STAGE3',
      adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      isFinal: true,
      fetchedAt: `${sessionDate}T10:30:00.000Z`,
    };
  });
}

function build30mSeries(symbol: string, basePrice = 100): MarketCandle[] {
  const out: MarketCandle[] = [];
  for (const sessionDate of DATES_300.slice(-15)) {
    for (const [st, en, dur] of SLOTS) {
      const candleStart = new Date(`${sessionDate}T${st}:00+05:30`).toISOString();
      const candleEnd = new Date(`${sessionDate}T${en}:00+05:30`).toISOString();
      out.push({
        instrumentId: `NSE:${symbol}`,
        symbol,
        exchange: 'NSE',
        timeframe: '30m',
        candleStart,
        candleEnd,
        durationMinutes: dur,
        sessionDate,
        open: Number((basePrice - 0.2).toFixed(2)),
        high: Number((basePrice + 0.3).toFixed(2)),
        low: Number((basePrice - 0.4).toFixed(2)),
        close: basePrice,
        volume: 30_000,
        source: 'MOCK_STAGE3',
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

async function withTempServerAndDb(
  fn: (ctx: {
    db: ReturnType<typeof getDb>;
    getJson: (urlPath: string) => Promise<{ status: number; body: Record<string, unknown> }>;
    getText: (urlPath: string) => Promise<{ status: number; text: string }>;
  }) => Promise<void>
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-v72-s3-'));
  const dbPath = path.join(dir, 'stage3.db');
  const prevSqlitePath = process.env.SQLITE_PATH;
  const prevDbPath = process.env.MARKETLENS_DB_PATH;
  process.env.SQLITE_PATH = dbPath;
  delete process.env.MARKETLENS_DB_PATH;
  resetDbForTests();

  const db = getDb();
  const app = express();
  app.use(express.json());
  const router = express.Router();
  mountV7Routes(router);
  app.use('/api', router);

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const base = `http://127.0.0.1:${port}`;

  const getJson = async (urlPath: string) => {
    const r = await fetch(`${base}${urlPath}`, { headers: { Connection: 'close' } });
    const body = (await r.json()) as Record<string, unknown>;
    return { status: r.status, body };
  };
  const getText = async (urlPath: string) => {
    const r = await fetch(`${base}${urlPath}`, { headers: { Connection: 'close' } });
    const text = await r.text();
    return { status: r.status, text };
  };

  try {
    await fn({ db, getJson, getText });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetDbForTests();
    if (prevSqlitePath === undefined) delete process.env.SQLITE_PATH;
    else process.env.SQLITE_PATH = prevSqlitePath;
    if (prevDbPath === undefined) delete process.env.MARKETLENS_DB_PATH;
    else process.env.MARKETLENS_DB_PATH = prevDbPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function seedUniverseQ500AndNifty50(db: ReturnType<typeof getDb>) {
  const now = '2026-12-17T10:30:00.000Z';
  db.exec(`DELETE FROM universe_memberships WHERE universe_id IN ('NIFTY_500', 'NIFTY_50')`);
  db.exec(`DELETE FROM universe_membership_snapshots WHERE universe_id IN ('NIFTY_500', 'NIFTY_50')`);
  db.exec(`DELETE FROM watchlists`);

  db.prepare(
    `INSERT OR REPLACE INTO watchlists (id, name, symbols_json, updated_at) VALUES ('default', 'Default', '[]', ?)`
  ).run(now);

  const insInst = db.prepare(
    `INSERT OR REPLACE INTO instruments (id, symbol, company_name, exchange, sector, is_non_equity, updated_at)
     VALUES (?, ?, ?, 'NSE', ?, 0, ?)`
  );
  const insMem = db.prepare(
    `INSERT OR REPLACE INTO universe_memberships (universe_id, instrument_id, added_at)
     VALUES (?, ?, ?)`
  );
  const insBench = db.prepare(
    `INSERT OR REPLACE INTO benchmark_candles (symbol, exchange, session_date, open, high, low, close, volume, source, is_final, fetched_at)
     VALUES ('NIFTY500', 'NSE', ?, 20000, 20100, 19950, 20050, 1000000, 'MOCK_STAGE3', 1, ?)`
  );

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const d of DATES_300) insBench.run(d, now);
    for (let i = 1; i <= 500; i++) {
      const sym = `Q${String(i).padStart(3, '0')}`;
      const id = `NSE:${sym}`;
      insInst.run(id, sym, `${sym} Industries`, i % 2 === 0 ? 'IT' : 'Industrial', now);
      insMem.run('NIFTY_500', id, now);
    }
    for (let i = 1; i <= 10; i++) {
      const sym = `N50X${String(i).padStart(2, '0')}`;
      const id = `NSE:${sym}`;
      insInst.run(id, sym, `${sym} Corp`, 'Banking', now);
      insMem.run('NIFTY_50', id, now);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

test('V7.2 Stage 3: Full 500-symbol snapshot preserved across RETRY_MISSING (470/30 -> 480/20 -> 500/0), SINGLE_SYMBOL, empty watchlist, mismatched runId, and changed candle slot', async () => {
  await withTempServerAndDb(async ({ db, getJson, getText }) => {
    seedUniverseQ500AndNifty50(db);

    const origFetchDaily = providerManager.yahoo.fetchHistoricalDaily.bind(providerManager.yahoo);
    const origFetch30m = providerManager.yahoo.fetchHistorical30m.bind(providerManager.yahoo);

    const emptySymbols = new Set<string>();
    for (let i = 1; i <= 30; i++) emptySymbols.add(`Q${String(i).padStart(3, '0')}`);

    const requestedSymbols: string[] = [];
    const dailyCache = new Map<string, DailyCandle[]>();
    const m30Cache = new Map<string, MarketCandle[]>();

    providerManager.yahoo.fetchHistoricalDaily = async (req) => {
      const sym = req.symbol.toUpperCase();
      requestedSymbols.push(sym);
      if (emptySymbols.has(sym)) return [];
      if (!dailyCache.has(sym)) dailyCache.set(sym, buildDailySeries(sym, 100 + (sym.charCodeAt(sym.length - 1) % 20)));
      return dailyCache.get(sym)!;
    };
    providerManager.yahoo.fetchHistorical30m = async (req) => {
      const sym = req.symbol.toUpperCase();
      if (emptySymbols.has(sym)) return [];
      if (!m30Cache.has(sym)) m30Cache.set(sym, build30mSeries(sym, 100 + (sym.charCodeAt(sym.length - 1) % 20)));
      return m30Cache.get(sym)!;
    };

    try {
      const t0 = new Date('2026-12-17T15:35:00+05:30');
      const slot1 = '2026-12-17T15:30+05:30';

      // 1. Initial full SYNC_AND_SCAN with Q001..Q030 empty -> 470 analyzed / 30 blocked / 0 pending
      const full1 = await runV7SyncAndScan(db, {
        mode: 'SYNC_AND_SCAN',
        universeId: 'NIFTY_500',
        skipBenchmarks: true,
        concurrency: 8,
        batchSize: 50,
        targetCandle: slot1,
        now: t0,
      });
      assert.equal(full1.isCompleteSnapshot, true);

      const dash1 = await getJson('/api/v7/dashboard?universeId=NIFTY_500');
      assert.equal(dash1.status, 200);
      const cov1 = dash1.body.coverage as {
        totalSymbols: number;
        partitionCounts: { analyzed: number; terminalBlocked: number; pending: number };
      };
      assert.equal(cov1.totalSymbols, 500);
      assert.equal(cov1.partitionCounts.analyzed, 470);
      assert.equal(cov1.partitionCounts.terminalBlocked, 30);
      assert.equal(cov1.partitionCounts.pending, 0);

      // Snapshot Q031..Q500 original timestamps, prices, provenance for immutability comparison
      const originalUntouched = new Map<string, { evaluatedAt: string; price: number | null; source: string | null }>();
      const page20 = await getJson('/api/v7/scanner?universeId=NIFTY_500&page=20&pageSize=25&sortBy=SYMBOL');
      assert.equal(page20.status, 200);
      const page20Items = page20.body.items as Array<{
        symbol: string;
        evaluatedAt: string;
        price: { displayPrice: number | null; dailySource?: string | null };
      }>;
      assert.ok(page20Items.some((it) => it.symbol === 'Q500'), 'Q500 must appear on page 20 of 25-row pagination');
      for (const it of page20Items) {
        originalUntouched.set(it.symbol, {
          evaluatedAt: it.evaluatedAt,
          price: it.price.displayPrice,
          source: it.price.dailySource ?? null,
        });
      }

      // 2. Advance 1s and run RETRY_MISSING while Q001..Q030 are STILL empty
      requestedSymbols.length = 0;
      const t1 = new Date(t0.getTime() + 1000);
      await runV7SyncAndScan(db, {
        mode: 'RETRY_MISSING',
        universeId: 'NIFTY_500',
        onlyMissing: true,
        skipBenchmarks: true,
        concurrency: 8,
        batchSize: 50,
        targetCandle: slot1,
        now: t1,
      });

      const uniqueRequestedRetry1 = new Set(requestedSymbols);
      assert.equal(uniqueRequestedRetry1.size, 30, 'RETRY_MISSING must request ONLY the 30 missing names');
      assert.ok(!uniqueRequestedRetry1.has('Q031'), 'RETRY_MISSING must NOT re-request already-analyzed Q031');

      const dashAfterEmptyRetry = await getJson('/api/v7/dashboard?universeId=NIFTY_500');
      const covAfterEmptyRetry = dashAfterEmptyRetry.body.coverage as {
        partitionCounts: { analyzed: number; terminalBlocked: number; pending: number };
      };
      assert.equal(covAfterEmptyRetry.partitionCounts.analyzed, 470, 'Empty retry must NOT displace 470 analyzed');
      assert.equal(covAfterEmptyRetry.partitionCounts.terminalBlocked, 30, 'Empty retry must keep 30 blocked');
      assert.equal(covAfterEmptyRetry.partitionCounts.pending, 0, 'Empty retry must keep 0 pending');

      // 3. Recover 10 names (Q001..Q010) and run RETRY_MISSING -> 480/20/0
      for (let i = 1; i <= 10; i++) emptySymbols.delete(`Q${String(i).padStart(3, '0')}`);
      requestedSymbols.length = 0;
      const t2 = new Date(t1.getTime() + 1000);
      await runV7SyncAndScan(db, {
        mode: 'RETRY_MISSING',
        universeId: 'NIFTY_500',
        onlyMissing: true,
        skipBenchmarks: true,
        concurrency: 8,
        batchSize: 50,
        targetCandle: slot1,
        now: t2,
      });
      assert.equal(new Set(requestedSymbols).size, 30);

      const dash480 = await getJson('/api/v7/dashboard?universeId=NIFTY_500');
      const cov480 = dash480.body.coverage as {
        partitionCounts: { analyzed: number; terminalBlocked: number; pending: number };
      };
      assert.equal(cov480.partitionCounts.analyzed, 480);
      assert.equal(cov480.partitionCounts.terminalBlocked, 20);
      assert.equal(cov480.partitionCounts.pending, 0);

      // Verify untouched rows kept identical timestamps, prices, provenance
      const page20After480 = await getJson('/api/v7/scanner?universeId=NIFTY_500&page=20&pageSize=25&sortBy=SYMBOL');
      for (const it of page20After480.body.items as typeof page20Items) {
        const orig = originalUntouched.get(it.symbol);
        assert.ok(orig);
        assert.equal(it.evaluatedAt, orig.evaluatedAt, `${it.symbol} evaluatedAt must remain unchanged`);
        assert.equal(it.price.displayPrice, orig.price, `${it.symbol} price must remain unchanged`);
        assert.equal(it.price.dailySource ?? null, orig.source, `${it.symbol} provenance must remain unchanged`);
      }

      // 4. Recover remaining 20 names (Q011..Q030) -> 500/0/0
      emptySymbols.clear();
      requestedSymbols.length = 0;
      const t3 = new Date(t2.getTime() + 1000);
      await runV7SyncAndScan(db, {
        mode: 'RETRY_MISSING',
        universeId: 'NIFTY_500',
        onlyMissing: true,
        skipBenchmarks: true,
        concurrency: 8,
        batchSize: 50,
        targetCandle: slot1,
        now: t3,
      });
      assert.equal(new Set(requestedSymbols).size, 20, 'Only the remaining 20 missing names should be requested');

      const dash500 = await getJson('/api/v7/dashboard?universeId=NIFTY_500');
      const cov500 = dash500.body.coverage as {
        totalSymbols: number;
        partitionCounts: { analyzed: number; terminalBlocked: number; pending: number };
      };
      assert.equal(cov500.totalSymbols, 500);
      assert.equal(cov500.partitionCounts.analyzed, 500);
      assert.equal(cov500.partitionCounts.terminalBlocked, 0);
      assert.equal(cov500.partitionCounts.pending, 0);

      // Verify full filtered CSV has 500 distinct symbols including Q500
      const csvRes = await getText('/api/v7/scanner/export.csv?universeId=NIFTY_500');
      assert.equal(csvRes.status, 200);
      const csvLines = csvRes.text.trim().split('\n');
      assert.equal(csvLines.length, 501, 'CSV must include header + 500 distinct rows');
      assert.ok(csvLines.some((l) => l.startsWith('Q500,')));

      const filteredCsv = await getText('/api/v7/scanner/export.csv?universeId=NIFTY_500&minOpportunityScore=101');
      assert.equal(filteredCsv.status, 200);
      assert.equal(filteredCsv.text.trim(), csvLines[0].trim(), 'Score filter must apply to CSV too');

      // 5. SINGLE_SYMBOL job must NEVER displace the full 500-symbol published snapshot
      await runV7SyncAndScan(db, {
        mode: 'SINGLE_SYMBOL',
        universeId: 'NIFTY_500',
        symbols: ['Q001'],
        skipBenchmarks: true,
        targetCandle: slot1,
        now: new Date(t3.getTime() + 1000),
      });
      const dashAfterSingle = await getJson('/api/v7/dashboard?universeId=NIFTY_500');
      const covAfterSingle = dashAfterSingle.body.coverage as {
        partitionCounts: { analyzed: number; terminalBlocked: number; pending: number };
      };
      assert.equal(covAfterSingle.partitionCounts.analyzed, 500, 'SINGLE_SYMBOL must NOT displace 500-symbol snapshot');
      assert.equal(covAfterSingle.partitionCounts.pending, 0);

      // 6. Another universe (NIFTY_50) runs independently and mismatched runId is rejected with 400
      const n50Run = await runV7SyncAndScan(db, {
        mode: 'SYNC_AND_SCAN',
        universeId: 'NIFTY_50',
        skipBenchmarks: true,
        targetCandle: slot1,
        now: new Date(t3.getTime() + 2000),
      });
      const dashN50 = await getJson('/api/v7/dashboard?universeId=NIFTY_50');
      assert.equal((dashN50.body.coverage as { totalSymbols: number }).totalSymbols, 10);

      const mismatchDash = await getJson(`/api/v7/dashboard?universeId=NIFTY_500&runId=${encodeURIComponent(n50Run.runId)}`);
      assert.equal(mismatchDash.status, 400, 'Mismatched runId must be rejected with HTTP 400');
      const mismatchScanner = await getJson(`/api/v7/scanner?universeId=NIFTY_500&runId=${encodeURIComponent(n50Run.runId)}`);
      assert.equal(mismatchScanner.status, 400, 'Mismatched runId on /scanner must return 400');

      // 7. Empty watchlist must show 0 symbols and NEVER fall back to entire market
      const emptyWlDash = await getJson('/api/v7/dashboard?universeId=CUSTOM_WATCHLIST');
      assert.equal(emptyWlDash.status, 200);
      assert.equal((emptyWlDash.body.coverage as { totalSymbols: number }).totalSymbols, 0);
      const emptyWlScanner = await getJson('/api/v7/scanner?universeId=CUSTOM_WATCHLIST');
      assert.equal((emptyWlScanner.body.items as unknown[]).length, 0);

      // 8. Changed candle slot partial run must retain prior full 500/0/0 view until complete replacement finishes
      const slot2 = '2026-12-18T09:45+05:30';
      await runV7SyncAndScan(db, {
        mode: 'SYNC_AND_SCAN',
        universeId: 'NIFTY_500',
        skipBenchmarks: true,
        stopAfterItems: 10,
        concurrency: 2,
        batchSize: 10,
        targetCandle: slot2,
        now: new Date('2026-12-18T09:47:00+05:30'),
      });
      const dashDuringNewSlotPartial = await getJson('/api/v7/dashboard?universeId=NIFTY_500');
      const covDuringPartial = dashDuringNewSlotPartial.body.coverage as {
        partitionCounts: { analyzed: number; terminalBlocked: number; pending: number };
      };
      assert.equal(covDuringPartial.partitionCounts.analyzed, 500, 'Partial run for changed slot must retain prior full 500/0/0 published snapshot');
      assert.equal(covDuringPartial.partitionCounts.pending, 0);
    } finally {
      providerManager.yahoo.fetchHistoricalDaily = origFetchDaily;
      providerManager.yahoo.fetchHistorical30m = origFetch30m;
    }
  });
});

function seedThreeStocks(db: ReturnType<typeof getDb>) {
  seedUniverseQ500AndNifty50(db);
  db.exec("DELETE FROM universe_memberships WHERE universe_id = 'NIFTY_500' AND instrument_id > 'NSE:Q003'");
}

const scanOptions = {
  mode: 'SYNC_AND_SCAN', universeId: 'NIFTY_500', skipBenchmarks: true,
  now: new Date('2026-12-17T19:00:00+05:30'), concurrency: 2, maxItemAttempts: 1,
} as const;

test('A slow symbol leaves the second worker free to process the queue and notify progress', async t => {
  await withTempServerAndDb(async ({ db, getJson }) => {
    seedThreeStocks(db);
    let release!: () => void;
    let started!: () => void;
    let timeout: ReturnType<typeof setTimeout>;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const third = new Promise<void>((resolve, reject) => {
      started = resolve;
      timeout = setTimeout(() => reject(new Error('Second worker stalled')), 3000);
    });
    let calls = 0;
    t.mock.method(providerManager, 'fetchV7DailyCandles', async () => {
      calls++;
      if (calls === 1) await barrier;
      if (calls === 3) started();
      return [];
    });
    t.mock.method(providerManager, 'fetchV7Intraday30mCandles', async () => []);
    const scan = runV7SyncAndScan(db, scanOptions);
    try {
      await third;
      const { runId, processedSymbols } = getActiveV7SyncProgress()!;
      assert.ok(runId);
      const controller = new AbortController();
      const wait = waitForV7Progress(runId, processedSymbols, controller.signal);
      controller.abort();
      await wait;
      const coverage = await getJson('/api/v7/coverage?universeId=NIFTY_500&runId=' + runId);
      assert.equal(coverage.body.totalSymbols, 3);
      assert.equal(coverage.body.runningCount, 1);
      assert.equal(coverage.body.insufficient, 2);
      const end = waitForV7Progress(runId, processedSymbols, new AbortController().signal);
      release();
      await end;
      assert.equal((await scan).progress.processedSymbols, 3);
    } finally {
      clearTimeout(timeout!);
      release();
      await scan;
    }
  });
});

test('Provider timeouts respect the item attempt limit and pending symbols are not insufficient', async t => {
  await withTempServerAndDb(async ({ db, getJson }) => {
    seedThreeStocks(db);
    const daily = t.mock.method(providerManager, 'fetchV7DailyCandles', async () => {
      throw new Error('network timeout');
    });
    t.mock.method(providerManager, 'fetchV7Intraday30mCandles', async () => []);
    const run = await runV7SyncAndScan(db, { ...scanOptions, stopAfterItems: 1 });
    assert.equal(daily.mock.callCount(), 1);
    assert.equal(run.progress.terminalErrorCount, 1);
    assert.equal(run.progress.runningCount, 0);
    const coverage = await getJson('/api/v7/coverage?universeId=NIFTY_500&runId=' + run.runId);
    assert.equal(coverage.body.pendingCount, 2);
    assert.equal(coverage.body.insufficient, 1);
  });
});

const reportHeader = 'SYMBOL, SERIES, DATE1, PREV_CLOSE, OPEN_PRICE, HIGH_PRICE, LOW_PRICE, CLOSE_PRICE, TTL_TRD_QNTY';
const reportRow = 'Q001, EQ, 18-Dec-2026, 100, 101, 104, 99, 103, 200000';

test('NSE daily report rejects ambiguous, non-equity, stale and invalid candles', () => {
  const parse = (...rows: string[]) => parseNseBhavcopy([reportHeader, ...rows].join('\n'), '2026-12-18');
  const valid = parse(reportRow).get('Q001')!;
  assert.equal(valid.bar.adjustmentMode, 'RAW');
  assert.equal(valid.bar.close, 103);
  assert.equal(parse(reportRow, reportRow).size, 0);
  for (const invalid of [
    reportRow.replace('EQ', 'RR'), reportRow.replace('18-Dec', '17-Dec'),
    reportRow.replace('104', '98'), reportRow.replace('200000', ''), reportRow.replace('200000', '-10'),
  ]) assert.equal(parse(invalid).size, 0);
});

test('One NSE report covers matching RAW updates and mismatched previous closes use the regular provider', async t => {
  await withTempServerAndDb(async ({ db }) => {
    seedThreeStocks(db);
    db.prepare("INSERT OR REPLACE INTO app_settings VALUES ('adjustment_mode', 'RAW', ?)").run(scanOptions.now.toISOString());
    const fetched: string[] = [];
    t.mock.method(providerManager, 'fetchV7DailyCandles', async (_db: unknown, { symbol }: { symbol: string }) => {
      fetched.push(symbol);
      return buildDailySeries(symbol).map(c => ({ ...c, adjustmentMode: 'RAW' }));
    });
    t.mock.method(providerManager, 'fetchV7Intraday30mCandles', async () => []);
    const report = t.mock.method(globalThis, 'fetch', async (url: string) => {
      assert.match(url, /sec_bhavdata_full_18122026.csv$/);
      return new Response([reportHeader, reportRow, reportRow.replace('Q001', 'Q002'),
        reportRow.replace('Q001', 'Q003').replace('100,', '200,')].join('\n'));
    });
    await runV7SyncAndScan(db, scanOptions);
    assert.equal(report.mock.callCount(), 0);
    assert.equal(fetched.length, 3);
    fetched.length = 0;
    await runV7SyncAndScan(db, { ...scanOptions, now: new Date('2026-12-18T19:00:00+05:30') });
    assert.equal(report.mock.callCount(), 1);
    assert.deepEqual(fetched, ['Q003']);
    const rows = db.prepare("SELECT * FROM daily_candles WHERE source = 'NSE_BHAVCOPY'").all();
    assert.equal(rows.length, 2);
    assert.ok(rows.every(r => r.adjustment_mode === 'RAW' && r.close === 103 && r.session_date === '2026-12-18'));
    const instrument = db.prepare("SELECT prev_close FROM instruments WHERE id = 'NSE:Q001'").get();
    assert.equal(instrument?.prev_close, 100);
  });
});

test('An active provider cooldown defers work for its full duration without empty-history verdicts', async t => {
  await withTempServerAndDb(async ({ db, getJson }) => {
    seedThreeStocks(db);
    const until = new Date(Date.now() + 420_000).toISOString();
    t.mock.method(providerManager.yahoo, 'getCooldownUntil', () => until);
    const daily = t.mock.method(providerManager.yahoo, 'fetchHistoricalDaily', async () => []);
    const intraday = t.mock.method(providerManager.yahoo, 'fetchHistorical30m', async () => []);
    const run = await runV7SyncAndScan(db, { ...scanOptions, maxItemAttempts: 2 });
    assert.equal(daily.mock.callCount() + intraday.mock.callCount(), 0);
    assert.equal(run.progress.retryDueCount, 3);
    assert.equal(run.isCompleteSnapshot, false);
    const rows = db.prepare('SELECT next_retry_at FROM v7_scan_work_items WHERE run_id = ?').all(run.runId);
    assert.ok(rows.every(row => String(row.next_retry_at) >= until));
    const coverage = await getJson('/api/v7/coverage?universeId=NIFTY_500&runId=' + run.runId);
    assert.equal(coverage.body.insufficient, 0);
  });
});
