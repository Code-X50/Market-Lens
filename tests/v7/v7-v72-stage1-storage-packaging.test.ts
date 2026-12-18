import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runSqliteToPostgresMigration } from '../../scripts/migrate-sqlite-to-pg.ts';
import { createSafeSqliteBackup, getDb, resetDbForTests } from '../../server/database/db.ts';
import { getSqliteStorageHealth, resolveStorageConfig } from '../../server/database/storage.ts';

function withIsolatedEnv(
  fn: (dir: string, dbPath: string) => Promise<void> | void
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketlens-v72-s1-'));
  const dbPath = path.join(dir, 'isolated.db');
  const prevSqlite = process.env.SQLITE_PATH;
  const prevBackend = process.env.DB_BACKEND;
  const prevDbUrl = process.env.DATABASE_URL;
  const prevDurable = process.env.MARKETLENS_DURABLE_VOLUME_VERIFIED;

  process.env.SQLITE_PATH = dbPath;
  delete process.env.DB_BACKEND;
  delete process.env.DATABASE_URL;
  delete process.env.MARKETLENS_DURABLE_VOLUME_VERIFIED;
  resetDbForTests();

  return Promise.resolve()
    .then(() => fn(dir, dbPath))
    .finally(() => {
      resetDbForTests();
      if (prevSqlite === undefined) delete process.env.SQLITE_PATH;
      else process.env.SQLITE_PATH = prevSqlite;
      if (prevBackend === undefined) delete process.env.DB_BACKEND;
      else process.env.DB_BACKEND = prevBackend;
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDbUrl;
      if (prevDurable === undefined) delete process.env.MARKETLENS_DURABLE_VOLUME_VERIFIED;
      else process.env.MARKETLENS_DURABLE_VOLUME_VERIFIED = prevDurable;
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

test('V7.2 Stage 1.1: package.json declares pg runtime, @types/pg dev, and removes conflicting esbuild 0.25 pin', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve('./package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  assert.ok(pkg.dependencies?.pg, 'pg must be declared in dependencies');
  assert.ok(pkg.devDependencies?.['@types/pg'], '@types/pg must be declared in devDependencies');
  assert.equal(pkg.dependencies?.['@types/pg'], undefined, '@types/pg should live in devDependencies');
  assert.equal(pkg.devDependencies?.esbuild, undefined, 'redundant esbuild ^0.25.0 pin must be removed');
});

test('V7.2 Stage 1.2: Corrupted SQLite DB, WAL, and SHM files are preserved byte-for-byte and initialization fails closed', async () => {
  await withIsolatedEnv((_dir, dbPath) => {
    const corruptMain = Buffer.from('CORRUPT-SQLITE-HEADER-DO-NOT-DELETE-0123456789');
    const corruptWal = Buffer.from('CORRUPT-WAL-BYTES-PRESERVE-EXACTLY');
    const corruptShm = Buffer.from('CORRUPT-SHM-BYTES-PRESERVE-EXACTLY');

    fs.writeFileSync(dbPath, corruptMain);
    fs.writeFileSync(`${dbPath}-wal`, corruptWal);
    fs.writeFileSync(`${dbPath}-shm`, corruptShm);

    assert.throws(
      () => getDb(),
      /corrupt|integrity|backup|restore|malformed|not a database/i,
      'getDb() must fail closed on a corrupted SQLite file instead of deleting it'
    );

    assert.equal(fs.existsSync(dbPath), true, 'corrupted main DB must NOT be deleted');
    assert.equal(fs.existsSync(`${dbPath}-wal`), true, 'corrupted WAL must NOT be deleted');
    assert.equal(fs.existsSync(`${dbPath}-shm`), true, 'corrupted SHM must NOT be deleted');
    assert.deepEqual(fs.readFileSync(dbPath), corruptMain, 'main DB bytes must be unchanged');
    assert.deepEqual(fs.readFileSync(`${dbPath}-wal`), corruptWal, 'WAL bytes must be unchanged');
    assert.deepEqual(fs.readFileSync(`${dbPath}-shm`), corruptShm, 'SHM bytes must be unchanged');
  });
});

test('V7.2 Stage 1.3: Configured DATABASE_URL alone keeps SQLite selected; explicit DB_BACKEND=postgres fails closed without blank fallback', async () => {
  const cfgWithUrlOnly = resolveStorageConfig({
    DATABASE_URL: 'postgresql://user:pass@pg.example.internal:5432/marketlens',
    SQLITE_PATH: './data/marketlens.db',
  } as NodeJS.ProcessEnv);
  assert.equal(cfgWithUrlOnly.backend, 'sqlite', 'DATABASE_URL alone must NOT switch backend to postgres');
  assert.equal(cfgWithUrlOnly.hasPostgresUrl, true);
  assert.equal(cfgWithUrlOnly.postgresUrlRedacted, 'postgresql://***@pg.example.internal:5432/marketlens');

  await withIsolatedEnv((dir) => {
    const unusedFallback = path.join(dir, 'must-not-be-created.db');
    process.env.DB_BACKEND = 'postgres';
    process.env.DATABASE_URL = 'postgresql://user:pass@pg.example.internal:5432/marketlens';
    process.env.SQLITE_PATH = unusedFallback;
    resetDbForTests();

    assert.throws(
      () => getDb(),
      /DB_BACKEND=postgres.*(unsupported|unverified|fail|cannot)/i
    );
    assert.equal(fs.existsSync(unusedFallback), false, 'must never silently create a blank SQLite fallback DB');
  });
});

test('V7.2 Stage 1.4: Storage health distinguishes connected, restartTested, and durableStorageVerified; restart & backup/rollback preserve state', async () => {
  await withIsolatedEnv(async (dir, dbPath) => {
    const db1 = getDb();
    const health1 = getSqliteStorageHealth(db1);
    assert.equal(health1.connected, true);
    assert.equal(health1.restartTested, false, 'fresh DB must not claim restartTested before restart evidence');
    assert.equal(
      health1.durableStorageVerified,
      false,
      'file path and schema version alone must NEVER report durableStorageVerified=true'
    );
    assert.equal(health1.persistenceVerified, false);

    // Save custom setting, research position, and V7 event
    const now = new Date().toISOString();
    db1
      .prepare(`INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('v72_restart_probe', 'persisted_ok', ?)`)
      .run(now);
    db1
      .prepare(
        `INSERT INTO v6_research_positions (
           id, symbol, instrument_id, strategy_setup, engine_version, status,
           assumed_entry_price, initial_stop, trailing_stop, last_evaluation_time
         ) VALUES ('pos_restart_1', 'RESTARTTEST', 'NSE:RESTARTTEST', 'VCP_EARLY_REVERSAL', 'v7.2', 'OPEN', 100, 95, 96, ?)`
      )
      .run(now);
    db1
      .prepare(
        `INSERT INTO v7_events (
           event_key, symbol, event_type, event_time, session_date, candle_timestamp, price, summary, details_json, created_at
         ) VALUES ('evt_restart_1', 'RESTARTTEST', 'FRESH_BREAKOUT', ?, '2026-12-17', ?, 101, 'Restart test event', '{}', ?)`
      )
      .run(now, now, now);

    // Take isolated backup before simulating mutation & rollback
    const backupFile = path.join(dir, 'backup.db');
    const backup = createSafeSqliteBackup(db1, backupFile);
    assert.ok(backup.bytes > 0);
    assert.throws(() => createSafeSqliteBackup(db1, backupFile), /already exists/);
    assert.throws(() => createSafeSqliteBackup(db1, dbPath), /already exists/);
    assert.equal(db1.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');

    // Simulate clean restart (close & reopen same SQLite file)
    resetDbForTests();
    const db2 = getDb();

    const settingRow = db2
      .prepare(`SELECT value FROM app_settings WHERE key = 'v72_restart_probe'`)
      .get() as { value: string } | undefined;
    assert.equal(settingRow?.value, 'persisted_ok');

    const posRow = db2
      .prepare(`SELECT id, trailing_stop FROM v6_research_positions WHERE id = 'pos_restart_1'`)
      .get() as { id: string; trailing_stop: number } | undefined;
    assert.equal(posRow?.id, 'pos_restart_1');
    assert.equal(posRow?.trailing_stop, 96);

    const evtRow = db2
      .prepare(`SELECT event_key FROM v7_events WHERE event_key = 'evt_restart_1'`)
      .get() as { event_key: string } | undefined;
    assert.equal(evtRow?.event_key, 'evt_restart_1');

    // Run migration dry-run on isolated DB
    const dryRun = await runSqliteToPostgresMigration({
      mode: 'dry-run',
      sqlitePath: dbPath,
      databaseUrl: '',
    });
    assert.equal(dryRun.livePostgresVerification, 'UNVERIFIED');
    assert.ok(dryRun.totalSqliteRows > 0);

    // Simulate post-backup mutation then rollback from backup snapshot
    db2.prepare(`DELETE FROM v7_events WHERE event_key = 'evt_restart_1'`).run();
    resetDbForTests();
    fs.copyFileSync(backupFile, dbPath);
    for (const s of ['-wal', '-shm']) {
      if (fs.existsSync(`${dbPath}${s}`)) fs.rmSync(`${dbPath}${s}`, { force: true });
    }
    const dbRestored = getDb();
    const restoredEvt = dbRestored
      .prepare(`SELECT event_key FROM v7_events WHERE event_key = 'evt_restart_1'`)
      .get() as { event_key: string } | undefined;
    assert.equal(restoredEvt?.event_key, 'evt_restart_1', 'rollback from VACUUM INTO backup must restore prior state');
  });
});
