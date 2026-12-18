import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_INDICATOR_CONFIG } from '../../server/database/db.ts';
import { parseTradingViewParityCsv } from '../../server/providers/csvImport.ts';
import { runTradingViewParityCheck } from '../../server/validation/parityRunner.ts';
import { verifyCronSecretConstantTime } from '../../server/routes/api.ts';

test('TradingView 30M parity runner: honest NOT_YET_VERIFIED when TV columns absent or insufficient warmup', () => {
  const indConfig = { ...DEFAULT_INDICATOR_CONFIG, version: 1, updatedAt: '2026-12-15T00:00:00Z' };

  const rawOnlyCsv = [
    'time,open,high,low,close,volume',
    '2026-12-14T09:15:00+05:30,100,102,99,101,100000',
    '2026-12-14T09:45:00+05:30,101,103,100,102,110000',
  ].join('\n');

  const parsedRaw = parseTradingViewParityCsv(rawOnlyCsv);
  const unverified = runTradingViewParityCheck('RELIANCE', parsedRaw, indConfig, 0.05, '30m');
  assert.equal(unverified.length, 5);
  assert.ok(unverified.every((r) => r.status === 'NOT_YET_VERIFIED'));
  assert.ok(unverified[0].indicator.includes('30M Adaptation'));

  // Insufficient bars for 200-bar SMA warmup must not report false PASS
  const lines = ['time,open,high,low,close,volume,tvEma10'];
  for (let i = 0; i < 15; i++) {
    const startMs = Date.parse('2026-12-14T09:15:00+05:30') + i * 30 * 60_000;
    lines.push(`${new Date(startMs).toISOString()},100,101,99,100,50000,${i >= 9 ? 100 : ''}`);
  }
  const parsedWithTv = parseTradingViewParityCsv(lines.join('\n'));
  const report = runTradingViewParityCheck('RELIANCE', parsedWithTv, indConfig, 0.001, '30m');
  assert.equal(report[0].status, 'NOT_YET_VERIFIED');
});

test('verifyCronSecretConstantTime validates exact secret using constant-time comparison', () => {
  assert.equal(verifyCronSecretConstantTime('my-super-secret-token', 'my-super-secret-token'), true);
  assert.equal(verifyCronSecretConstantTime('my-super-secret-token', 'my-super-secret-tokeX'), false);
  assert.equal(verifyCronSecretConstantTime('my-super-secret-token', 'short'), false);
  assert.equal(verifyCronSecretConstantTime('my-super-secret-token', ''), false);
  assert.equal(verifyCronSecretConstantTime('my-super-secret-token', undefined), false);
  assert.equal(verifyCronSecretConstantTime('', ''), false);
});
