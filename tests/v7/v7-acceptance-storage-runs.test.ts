import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { runSqliteToPostgresMigration } from '../../scripts/migrate-sqlite-to-pg.ts';
import { signSessionToken } from '../../server/auth.ts';
import { getDb, resetDbForTests } from '../../server/database/db.ts';
import { redactPostgresUrl } from '../../server/database/pg.ts';
import { getSqliteStorageHealth, resolveStorageConfig } from '../../server/database/storage.ts';
import { providerManager } from '../../server/providers/manager.ts';
import {
  computeDurableRunCounts,
  resumeV7ScanRun,
  runV7SyncAndScan,
} from '../../server/quant/v7/syncEngine.ts';
import { createApiRouter } from '../../server/routes/api.ts';
import {
  getMembershipAuditSummary,
  parseOfficialNiftyCsvWithAudit,
  validateAndPromoteOfficialSnapshot,
} from '../../server/universe/universes.ts';

function withTempDb(fn: (dbPath: string, tmpDir: string) => Promise<void> | void): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketlens-p2-test-'));
  const dbPath = path.join(dir, 'test.db');
  const prevSqlite = process.env.SQLITE_PATH;
  const prevBackend = process.env.DB_BACKEND;
  const prevPass = process.env.MARKETLENS_ADMIN_PASSCODE;
  process.env.SQLITE_PATH = dbPath;
  delete process.env.DB_BACKEND;
  delete process.env.MARKETLENS_ADMIN_PASSCODE;
  resetDbForTests();

  return Promise.resolve()
    .then(() => fn(dbPath, dir))
    .finally(() => {
      resetDbForTests();
      if (prevSqlite === undefined) delete process.env.SQLITE_PATH;
      else process.env.SQLITE_PATH = prevSqlite;
      if (prevBackend === undefined) delete process.env.DB_BACKEND;
      else process.env.DB_BACKEND = prevBackend;
      if (prevPass === undefined) delete process.env.MARKETLENS_ADMIN_PASSCODE;
      else process.env.MARKETLENS_ADMIN_PASSCODE = prevPass;
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function buildOfficialCsv(
  count: number,
  options?: {
    prefix?: string;
    includeDummy?: boolean;
    includeDuplicate?: boolean;
    includeNonEquity?: boolean;
    includeSuspended?: boolean;
    isinPrefix?: string;
  }
): string {
  const prefix = options?.prefix ?? 'SYM';
  const isinPrefix = options?.isinPrefix ?? 'INE000A';
  const lines = ['Company Name,Industry,Symbol,Series,ISIN Code'];
  for (let i = 1; i <= count; i++) {
    const num = String(i).padStart(3, '0');
    const sym = `${prefix}${num}`;
    const isin = `${isinPrefix}${String(10000 + i)}`;
    lines.push(`${sym} Industries Ltd,Capital Goods,${sym},EQ,${isin}`);
  }
  if (options?.includeDummy) {
    lines.push('Dummy Placeholder,Financial Services,DUMMYTEST,EQ,IN9999999999');
  }
  if (options?.includeDuplicate) {
    lines.push(`${prefix}001 Duplicate,Capital Goods,${prefix}001,EQ,${isinPrefix}10001`);
  }
  if (options?.includeNonEquity) {
    lines.push('Nifty ETF Fund,Index,NIFTYBEES,EQ,INF204KB14I2');
  }
  if (options?.includeSuspended) {
    lines.push('Halted Corp (Suspended),Services,HALTEDCO,SUSPENDED,INE888Z01011');
  }
  return lines.join('\n');
}

test('AT-01: Storage fails closed on invalid SQLITE_PATH / missing DATABASE_URL, redacts secrets, and dry-run migrator audits SQLite cleanly', async () => {
  // 1. Postgres URL placed in SQLITE_PATH MUST fail closed
  assert.throws(
    () =>
      resolveStorageConfig({
        SQLITE_PATH: 'postgresql://admin:supersecret@db.example.com:5432/marketlens',
      } as NodeJS.ProcessEnv),
    /SQLITE_PATH contains a PostgreSQL connection URL/i
  );

  // 2. DB_BACKEND=postgres without DATABASE_URL MUST fail closed (never fall back to empty SQLite)
  assert.throws(
    () => resolveStorageConfig({ DB_BACKEND: 'postgres' } as NodeJS.ProcessEnv),
    /Refusing to fall back/i
  );

  // 3. Redaction never exposes password
  const redacted = redactPostgresUrl('postgresql://trader:TopSecret123!@pg.internal:5432/ml_prod');
  assert.equal(redacted, 'postgresql://***@pg.internal:5432/ml_prod');
  assert.ok(!redacted?.includes('TopSecret123!'));
  assert.ok(!redacted?.includes('trader'));

  // 4. SQLite health + repeatable migration CLI dry-run
  await withTempDb(async (dbPath) => {
    const db = getDb();
    const health = getSqliteStorageHealth(db);
    assert.equal(health.backend, 'sqlite');
    assert.ok(health.schemaVersion >= 3);

    const report = await runSqliteToPostgresMigration({
      mode: 'dry-run',
      sqlitePath: dbPath,
      databaseUrl: '',
    });
    assert.equal(report.mode, 'dry-run');
    assert.equal(report.livePostgresVerification, 'UNVERIFIED');
    assert.ok(report.tables.some((t) => t.table === 'stock_universes' && t.sqliteRowCount > 0));
    assert.ok(report.rollbackSteps.length >= 3);
  });
});

test('AT-02: Official membership ingestion enforces per-index bounds, audits dispositions, rejects >20% churn, and retains last good membership', async () => {
  await withTempDb(() => {
    const db = getDb();

    // 1. Audit parser classifies ACCEPTED, EXCLUDED, DUPLICATE, SUSPENDED explicitly
    const csv500 = buildOfficialCsv(497, {
      includeDummy: true,
      includeDuplicate: true,
      includeNonEquity: true,
      includeSuspended: true,
    });
    const parsed = parseOfficialNiftyCsvWithAudit(csv500);
    assert.equal(parsed.headerValid, true);
    assert.equal(parsed.counts.ACCEPTED, 497);
    assert.equal(parsed.counts.EXCLUDED, 2); // DUMMY + NIFTYBEES ETF
    assert.equal(parsed.counts.DUPLICATE, 1);
    assert.equal(parsed.counts.SUSPENDED, 1);
    assert.equal(parsed.rawRowCount, 501);

    // 2. Rejects 400-row Nifty 500 shortcut (outside [480, 520])
    const rejectedSmall = validateAndPromoteOfficialSnapshot(db, {
      universeId: 'NIFTY_500',
      csvText: buildOfficialCsv(400),
      effectiveDate: '2026-12-17',
    });
    assert.equal(rejectedSmall.promoted, false);
    assert.equal(rejectedSmall.validationStatus, 'REJECTED');
    assert.match(rejectedSmall.validationNotes, /outside expected bounds \[480, 520\]/);

    // 3. Promotes valid 497-row official Nifty 500 snapshot cleanly
    const promoted = validateAndPromoteOfficialSnapshot(db, {
      universeId: 'NIFTY_500',
      csvText: csv500,
      effectiveDate: '2026-12-17',
    });
    assert.equal(promoted.promoted, true);
    assert.equal(promoted.acceptedCount, 497);

    const audit = getMembershipAuditSummary(db, 'NIFTY_500');
    assert.equal(audit.activeMembershipCount, 497);
    assert.equal(audit.lastSnapshot?.excludedCount, 2);
    assert.equal(audit.lastSnapshot?.duplicateCount, 1);
    assert.equal(audit.lastSnapshot?.suspendedCount, 1);
    assert.ok(audit.nonAcceptedSample.length >= 4);

    // 4. Rejects >20% churn corrupt download & retains the 497 good members intact
    const corruptChurnCsv = buildOfficialCsv(497, { prefix: 'CORRUPT', isinPrefix: 'INE999Z' });
    const rejectedChurn = validateAndPromoteOfficialSnapshot(db, {
      universeId: 'NIFTY_500',
      csvText: corruptChurnCsv,
      effectiveDate: '2026-12-18',
    });
    assert.equal(rejectedChurn.promoted, false);
    assert.match(rejectedChurn.validationNotes, /churn/i);

    const afterAudit = getMembershipAuditSummary(db, 'NIFTY_500');
    assert.equal(afterAudit.activeMembershipCount, 497);
  });
});

test('AT-03: Durable 500-symbol run inserts all pending items, survives mid-run crash, resumes only remaining items, and isolates external priority symbols', async () => {
  await withTempDb(async () => {
    const db = getDb();
    const now = new Date().toISOString();

    // Seed 500 universe members + 1 external open position outside NIFTY_500
    db.exec('BEGIN');
    const insInst = db.prepare(
      `INSERT OR REPLACE INTO instruments (id, symbol, company_name, exchange, series, is_non_equity, listing_status, updated_at)
       VALUES (?, ?, ?, 'NSE', 'EQ', 0, 'ACTIVE', ?)`
    );
    const insMem = db.prepare(
      `INSERT OR IGNORE INTO universe_memberships (universe_id, instrument_id, added_at) VALUES ('NIFTY_500', ?, ?)`
    );
    for (let i = 1; i <= 500; i++) {
      const sym = `U${String(i).padStart(3, '0')}`;
      insInst.run(`NSE:${sym}`, sym, `${sym} Ltd`, now);
      insMem.run(`NSE:${sym}`, now);
    }
    insInst.run('NSE:EXTPOS', 'EXTPOS', 'External Position Ltd', now);
    db.prepare(
      `INSERT INTO v6_research_positions (id, symbol, instrument_id, strategy_setup, engine_version, status, assumed_entry_price, initial_stop, last_evaluation_time)
       VALUES ('pos_ext', 'EXTPOS', 'NSE:EXTPOS', 'TIGHT_BASE', 'v7.0-early', 'OPEN', 500, 470, ?)`
    ).run(now);
    db.exec('COMMIT');

    const fetchedDaily = new Map<string, number>();
    const origDaily = providerManager.yahoo.fetchHistoricalDaily.bind(providerManager.yahoo);
    const orig30m = providerManager.yahoo.fetchHistorical30m.bind(providerManager.yahoo);
    const origBench = providerManager.yahoo.fetchBenchmarkHistory.bind(providerManager.yahoo);

    providerManager.yahoo.fetchHistoricalDaily = async (req) => {
      fetchedDaily.set(req.symbol, (fetchedDaily.get(req.symbol) ?? 0) + 1);
      return [];
    };
    providerManager.yahoo.fetchHistorical30m = async () => [];
    providerManager.yahoo.fetchBenchmarkHistory = async () => [];

    try {
      // 1. Run stops after 120 items (simulating mid-run worker crash/interruption)
      const part1 = await runV7SyncAndScan(db, {
        mode: 'SYNC_AND_SCAN',
        universeId: 'NIFTY_500',
        maxSymbols: 50, // MUST be ignored!
        concurrency: 4,
        batchSize: 25,
        skipBenchmarks: true,
        stopAfterItems: 120,
      });

      assert.equal(part1.isCompleteSnapshot, false);
      assert.equal(part1.progress.status, 'PARTIAL');
      assert.equal(part1.progress.totalSymbols, 500); // External position NOT inflating universe total!

      const midCounts = computeDurableRunCounts(db, part1.runId);
      assert.equal(midCounts.totalUniverse, 500);
      assert.equal(midCounts.totalAll, 501); // 500 universe + 1 external priority
      assert.ok(midCounts.pending > 350, `Expected remaining pending items, got ${midCounts.pending}`);

      // Verify EXTPOS ran as PRIORITY_EXTERNAL without altering universe membership
      const extRow = db
        .prepare(`SELECT scope_type, state FROM v7_scan_work_items WHERE run_id = ? AND symbol = 'EXTPOS'`)
        .get(part1.runId) as { scope_type: string; state: string } | undefined;
      assert.equal(extRow?.scope_type, 'PRIORITY_EXTERNAL');
      assert.notEqual(extRow?.state, 'PENDING');

      // 2. Resume run — must finish ONLY remaining items without re-fetching completed items!
      const part2 = await resumeV7ScanRun(db, part1.runId, {
        concurrency: 4,
        batchSize: 50,
        skipBenchmarks: true,
      });

      assert.equal(part2.isCompleteSnapshot, true);
      assert.equal(part2.runId, part1.runId);
      const endCounts = computeDurableRunCounts(db, part1.runId);
      assert.equal(endCounts.pending, 0);
      assert.equal(endCounts.running, 0);
      assert.equal(endCounts.totalUniverse, 500);
      assert.equal(endCounts.analyzed + endCounts.blocked + endCounts.terminalError, 500);

      // Every single one of U001..U500 fetched exactly ONCE across crash + resume!
      for (let i = 1; i <= 500; i++) {
        const sym = `U${String(i).padStart(3, '0')}`;
        assert.equal(fetchedDaily.get(sym), 1, `Expected ${sym} fetched exactly once, got ${fetchedDaily.get(sym)}`);
      }
    } finally {
      providerManager.yahoo.fetchHistoricalDaily = origDaily;
      providerManager.yahoo.fetchHistorical30m = orig30m;
      providerManager.yahoo.fetchBenchmarkHistory = origBench;
    }
  });
});

test('AT-05: GET /api/v7/dashboard, /scanner, /coverage, and /scanner/export.csv are strictly read-only, scoped, paginated, and formula-safe', async () => {
  await withTempDb(async () => {
    const db = getDb();
    const now = new Date().toISOString();

    // Seed 60 members in NIFTY_500 and 1 unrelated symbol in ALL_NSE_EQ only
    db.exec('BEGIN');
    const insInst = db.prepare(
      `INSERT OR REPLACE INTO instruments (id, symbol, company_name, exchange, series, is_non_equity, listing_status, updated_at)
       VALUES (?, ?, ?, 'NSE', 'EQ', 0, 'ACTIVE', ?)`
    );
    const insMem = db.prepare(
      `INSERT OR IGNORE INTO universe_memberships (universe_id, instrument_id, added_at) VALUES ('NIFTY_500', ?, ?)`
    );
    const letters = ['A', 'B', 'G', 'M', 'S', 'Z'];
    for (let i = 0; i < 60; i++) {
      const sym = `${letters[i % letters.length]}TEST${String(i + 1).padStart(2, '0')}`;
      const name = i === 0 ? '=HYPERLINK("http://evil")' : `${sym} Corp`;
      insInst.run(`NSE:${sym}`, sym, name, now);
      insMem.run(`NSE:${sym}`, now);
    }
    insInst.run('NSE:OUTSIDER', 'OUTSIDER', 'Outsider Corp', now);
    db.exec('COMMIT');

    const app = express();
    app.use(express.json());
    app.use('/api', createApiRouter());
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;
    const authHeaders = { Authorization: `Bearer ${signSessionToken()}` };

    try {
      // 1. Dashboard GET must NOT mutate v7_evaluations (strictly read-only!)
      const beforeEvalCount = (db.prepare(`SELECT COUNT(*) as c FROM v7_evaluations`).get() as { c: number }).c;
      assert.equal(beforeEvalCount, 0);

      const dashRes = await fetch(`${base}/api/v7/dashboard?universeId=NIFTY_500`, { headers: authHeaders });
      assert.equal(dashRes.status, 200);
      const dash = (await dashRes.json()) as {
        coverage: {
          totalSymbols: number;
          partitionCounts: { pending: number; running: number; retryDue: number; analyzed: number; terminalBlocked: number };
        };
      };
      assert.equal(dash.coverage.totalSymbols, 60);
      const p = dash.coverage.partitionCounts;
      assert.equal(p.pending + p.running + p.retryDue + p.analyzed + p.terminalBlocked, 60);

      const afterEvalCount = (db.prepare(`SELECT COUNT(*) as c FROM v7_evaluations`).get() as { c: number }).c;
      assert.equal(afterEvalCount, 0, 'GET /api/v7/dashboard must NOT write rows to v7_evaluations');

      // 2. Scanner pagination + alphabetical filter + zero leakage of OUTSIDER
      const scanP1 = await fetch(`${base}/api/v7/scanner?universeId=NIFTY_500&page=1&pageSize=25`, {
        headers: authHeaders,
      });
      assert.equal(scanP1.status, 200);
      const s1 = (await scanP1.json()) as {
        totalInUniverse: number;
        filteredCount: number;
        totalPages: number;
        items: Array<{ symbol: string }>;
      };
      assert.equal(s1.totalInUniverse, 60);
      assert.equal(s1.filteredCount, 60);
      assert.equal(s1.totalPages, 3);
      assert.equal(s1.items.length, 25);
      assert.ok(!s1.items.some((x) => x.symbol === 'OUTSIDER'));

      const scanUZ = await fetch(`${base}/api/v7/scanner?universeId=NIFTY_500&alphaGroup=U-Z&pageSize=100`, {
        headers: authHeaders,
      });
      const sUZ = (await scanUZ.json()) as { filteredCount: number; items: Array<{ symbol: string }> };
      assert.equal(sUZ.filteredCount, 10);
      assert.ok(sUZ.items.every((x) => x.symbol.startsWith('Z')));

      // 3. Full filtered CSV export includes all 60 rows + neutralizes formula injection
      const csvRes = await fetch(`${base}/api/v7/scanner/export.csv?universeId=NIFTY_500`, {
        headers: authHeaders,
      });
      assert.equal(csvRes.status, 200);
      const csvText = await csvRes.text();
      const csvLines = csvText.trim().split('\n');
      assert.equal(csvLines.length, 61); // 1 header + 60 rows
      assert.ok(csvText.includes(`'=HYPERLINK`), 'CSV export must neutralize leading = formula injection');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
