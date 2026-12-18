/**
 * Phase 0 Audit Reproduction & Regression Test A:
 *
 * Seeds an isolated SQLite database with Q001..Q500 synthetic constituents,
 * runs cached evaluation, then exercises the exact UI payloads through real
 * Express API routes (`/api/v7/sync-and-scan` and `/api/v7/retry-missing`)
 * with empty provider responses to prove:
 *  - Legacy UI payloads passing `{ universeId, maxSymbols: 50 }` MUST NOT
 *    silently truncate full-universe sync/retry to Q001..Q050.
 *  - All 500 distinct constituents (Q001 through Q500) must be attempted.
 *
 * At the audited commit (d937fe4d), this test FAILS because only 50 symbols
 * (Q001..Q050) are requested when `{ maxSymbols: 50 }` is sent, while the
 * displayed total stays 500.
 */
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
import { providerManager } from '../../server/providers/manager.ts';
import { runV7LocalScan } from '../../server/quant/v7/syncEngine.ts';

function withTempDb(fn: (dbPath: string) => Promise<void> | void): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketlens-v7-audit-a-'));
  const dbPath = path.join(dir, 'test.db');
  const prev = process.env.SQLITE_PATH;
  const prevPass = process.env.MARKETLENS_ADMIN_PASSCODE;
  const prevBackend = process.env.DB_BACKEND;
  process.env.SQLITE_PATH = dbPath;
  process.env.DB_BACKEND = 'sqlite';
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
      if (prevBackend === undefined) delete process.env.DB_BACKEND;
      else process.env.DB_BACKEND = prevBackend;
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function seedSyntheticUniverse500(universeId: string): string[] {
  const db = getDb();
  const now = new Date().toISOString();
  const ids: string[] = [];

  db.exec('BEGIN');
  try {
    db.prepare(
      `INSERT OR REPLACE INTO stock_universes (id, name, description, is_official_index, is_custom, source, updated_at)
       VALUES (?, ?, ?, 1, 0, 'SYNTHETIC_TEST', ?)`
    ).run(universeId, 'Synthetic 500 Audit Universe', 'Q001..Q500 synthetic constituents', now);

    db.prepare(`DELETE FROM universe_memberships WHERE universe_id = ?`).run(universeId);

    const insInst = db.prepare(
      `INSERT OR REPLACE INTO instruments (id, symbol, exchange, company_name, sector, series, listing_status, updated_at)
       VALUES (?, ?, 'NSE', ?, 'Technology', 'EQ', 'ACTIVE', ?)`
    );
    const insMem = db.prepare(
      `INSERT OR REPLACE INTO universe_memberships (universe_id, instrument_id, added_at)
       VALUES (?, ?, ?)`
    );

    for (let i = 1; i <= 500; i++) {
      const sym = `Q${String(i).padStart(3, '0')}`;
      const id = `NSE:${sym}`;
      ids.push(id);
      insInst.run(id, sym, `${sym} Synthetic Corp`, now);
      insMem.run(universeId, id, now);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return ids;
}

async function waitForSyncIdle(base: string, headers: Record<string, string>, timeoutMs = 15000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${base}/api/v7/sync-status`, { headers });
    const data = (await res.json()) as { syncRunning: boolean; progress: Record<string, unknown> };
    if (!data.syncRunning) {
      return data.progress;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for V7 sync job to finish');
}

test('Phase 0 Audit Repro A: full-universe Sync & Scan and Retry missing reach Q001..Q500 even when legacy payload sends maxSymbols: 50', async () => {
  await withTempDb(async () => {
    const universeId = 'AUDIT_Q500';
    const expectedIds = seedSyntheticUniverse500(universeId);
    assert.equal(expectedIds.length, 500);

    // 1. Run cached evaluation first
    const db = getDb();
    const cached = runV7LocalScan(db, {
      universeId,
      isCachedSnapshot: true,
      isHistoricalHydration: true,
    });
    assert.equal(cached.evaluations.length, 500, 'Cached evaluation must account for all 500 constituents');

    // 2. Stub Yahoo provider with empty responses (starvation case) and record every requested symbol
    const dailyRequested = new Set<string>();
    const m30Requested = new Set<string>();
    const origDaily = providerManager.yahoo.fetchHistoricalDaily.bind(providerManager.yahoo);
    const orig30m = providerManager.yahoo.fetchHistorical30m.bind(providerManager.yahoo);
    const origBench = providerManager.yahoo.fetchBenchmarkHistory.bind(providerManager.yahoo);

    providerManager.yahoo.fetchHistoricalDaily = async (req) => {
      dailyRequested.add(`NSE:${req.symbol.toUpperCase()}`);
      return [];
    };
    providerManager.yahoo.fetchHistorical30m = async (req) => {
      m30Requested.add(`NSE:${req.symbol.toUpperCase()}`);
      return [];
    };
    providerManager.yahoo.fetchBenchmarkHistory = async () => [];

    const app = express();
    app.use(express.json());
    app.use('/api', createApiRouter());
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${signSessionToken()}`,
    };

    try {
      // 3. Exercise exact audited UI payload for Sync & Scan: { universeId, maxSymbols: 50 }
      const syncRes = await fetch(`${base}/api/v7/sync-and-scan`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ universeId, maxSymbols: 50, concurrency: 20 }),
      });
      assert.equal(syncRes.status, 202);
      await waitForSyncIdle(base, headers);

      assert.equal(
        dailyRequested.size,
        500,
        `Sync & Scan truncated universe! Requested ${dailyRequested.size}/500 daily symbols (contains Q500=${dailyRequested.has('NSE:Q500')})`
      );
      assert.ok(dailyRequested.has('NSE:Q001'), 'Must request Q001');
      assert.ok(dailyRequested.has('NSE:Q500'), 'Must request Q500');

      // 4. Exercise exact audited UI payload for Retry missing: { universeId, maxSymbols: 50 }
      dailyRequested.clear();
      m30Requested.clear();

      const retryRes = await fetch(`${base}/api/v7/retry-missing`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ universeId, maxSymbols: 50, concurrency: 20 }),
      });
      assert.equal(retryRes.status, 202);
      await waitForSyncIdle(base, headers);

      assert.equal(
        dailyRequested.size,
        500,
        `Retry missing truncated universe! Requested ${dailyRequested.size}/500 daily symbols (contains Q500=${dailyRequested.has('NSE:Q500')})`
      );
      assert.ok(dailyRequested.has('NSE:Q500'), 'Retry missing must reach Q500');
    } finally {
      providerManager.yahoo.fetchHistoricalDaily = origDaily;
      providerManager.yahoo.fetchHistorical30m = orig30m;
      providerManager.yahoo.fetchBenchmarkHistory = origBench;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
