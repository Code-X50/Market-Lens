import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  parse30mOhlcvCsv,
  parseBenchmark30mCsv,
  parseBenchmarkCsv,
  parseBhavcopyOrOhlcvCsv,
  parseSub30mCsvTo30m,
} from '../../server/providers/csvImport.ts';
import { compareProviderCandles, validateCandles } from '../../server/validation/candleValidator.ts';
import { applySplitBonusAdjustments } from '../../server/providers/tejhq.ts';
import {
  aggregateSub30mToNse30m,
  getNse30mSlotsForDate,
  getSessionSlotDurationFactor,
  matchNse30mSlotFromStartMs,
  parseIntradayTimestampToMs,
} from '../../server/quant/session30m.ts';
import { getLatestCompleted30mCandle } from '../../server/jobs/calendar.ts';
import { fetchWithTimeoutAndBackoff, ProviderError } from '../../server/providers/types.ts';
import { createInMemoryDbForTests } from '../../server/database/db.ts';
import { SQLITE_SCHEMA_SQL } from '../../server/database/schema.ts';
import { startMarketScanJob } from '../../server/jobs/scanner.ts';
import {
  DataCedarProvider,
  parseDataCedarBarsPayload,
  parseDataCedarSubBarsTo30m,
} from '../../server/providers/datacedar.ts';
import { parseNiftyIndicesConstituentCsv, syncOfficialNiftyUniverses } from '../../server/universe/universes.ts';
import { providerManager } from '../../server/providers/manager.ts';

test('NSE 30M session calendar: 13 canonical slots (09:15-15:30), 15m partial closing candle, Yahoo 15:30 tick rejection, open bar exclusion', () => {
  const slotsWithClose = getNse30mSlotsForDate('2026-12-15', true);
  assert.equal(slotsWithClose.length, 13);
  assert.equal(slotsWithClose[0].startTimeIst, '09:15');
  assert.equal(slotsWithClose[0].endTimeIst, '09:45');
  assert.equal(slotsWithClose[0].durationMinutes, 30);
  assert.equal(slotsWithClose[0].isSessionPartial, false);

  const closingSlot = slotsWithClose[12];
  assert.equal(closingSlot.startTimeIst, '15:15');
  assert.equal(closingSlot.endTimeIst, '15:30');
  assert.equal(closingSlot.durationMinutes, 15);
  assert.equal(closingSlot.isSessionPartial, true);
  assert.equal(getSessionSlotDurationFactor(15), 2.0);
  assert.equal(getSessionSlotDurationFactor(30), 1.0);

  const slotsFull30Only = getNse30mSlotsForDate('2026-12-15', false);
  assert.equal(slotsFull30Only.length, 12);

  // At 10:00 IST, latest completed 30m candle must be 09:15-09:45 (never open 09:45-10:15)
  const at1000Ist = new Date('2026-12-15T10:00:00+05:30');
  const latest = getLatestCompleted30mCandle(at1000Ist, true);
  assert.equal(latest.candleStart, new Date('2026-12-15T09:15:00+05:30').toISOString());
  assert.equal(latest.candleEnd, new Date('2026-12-15T09:45:00+05:30').toISOString());

  // 09:00 pre-open, Yahoo trailing 15:30 closing tick, and 15:45 post-close rejected
  assert.equal(matchNse30mSlotFromStartMs(Date.parse('2026-12-15T09:00:00+05:30'), true), null);
  assert.equal(matchNse30mSlotFromStartMs(Date.parse('2026-12-15T15:30:00+05:30'), true), null);
  assert.equal(matchNse30mSlotFromStartMs(Date.parse('2026-12-15T15:45:00+05:30'), true), null);
});

test('30M CSV, Benchmark 30M CSV, and strict 15m/5m-to-30M rollup importer', () => {
  const csv30m = [
    'timestamp,symbol,open,high,low,close,volume',
    '2026-12-15T09:15:00+05:30,RELIANCE,1250,1262,1248,1259,250000',
    '2026-12-15T15:15:00+05:30,RELIANCE,1260,1265,1258,1264,120000',
    '2026-12-15T15:30:00+05:30,RELIANCE,1264,1264,1264,1264,1000', // Yahoo 15:30 trailing tick rejected
  ].join('\n');

  const parsed30m = parse30mOhlcvCsv(csv30m, { includeShortenedClosingCandle: true });
  assert.equal(parsed30m.candles.length, 2);
  assert.equal(parsed30m.rejectedCount, 1);
  assert.equal(parsed30m.candles[0].timeframe, '30m');
  assert.equal(parsed30m.candles[0].durationMinutes, 30);
  assert.equal(parsed30m.candles[1].durationMinutes, 15);
  assert.equal(parsed30m.candles[1].isSessionPartial, true);

  // Strict 15m -> 30M rollup: 2 complete 15m bars -> 1 30m bar; 1 incomplete 15m bar rejected
  const sub30Lines = ['timestamp,open,high,low,close,volume'];
  const base0915 = Date.parse('2026-12-14T09:15:00+05:30');
  sub30Lines.push(`${new Date(base0915).toISOString()},100,102,99,101,10000`);
  sub30Lines.push(`${new Date(base0915 + 15 * 60_000).toISOString()},101,104,100,103.5,15000`);
  // Only 1 bar in 09:45-10:15 slot -> incomplete, must be rejected
  sub30Lines.push(`${new Date(base0915 + 30 * 60_000).toISOString()},104,105,103,104.5,8000`);

  const rolled = parseSub30mCsvTo30m(sub30Lines.join('\n'), {
    intervalMinutes: 15,
    defaultSymbol: 'INFY',
    includeShortenedClosingCandle: true,
  });
  assert.equal(rolled.candles.length, 1);
  assert.equal(rolled.rejectedIncomplete, 1);
  assert.equal(rolled.candles[0].timeframe, '30m');
  assert.equal(rolled.candles[0].open, 100);
  assert.equal(rolled.candles[0].high, 104);
  assert.equal(rolled.candles[0].close, 103.5);
  assert.equal(rolled.candles[0].volume, 25000);

  const bench30m = parseBenchmark30mCsv(
    'timestamp,open,high,low,close,volume\n2026-12-14T09:15:00+05:30,24500,24560,24480,24545,0',
    'NIFTY50',
    true
  );
  assert.equal(bench30m.length, 1);
  assert.equal(bench30m[0].timeframe, '30m');
});

test('aggregateSub30mToNse30m excludes 15:15-15:30 closing bar when disabled', () => {
  const ts1515 = Date.parse('2026-12-14T15:15:00+05:30');
  const res = aggregateSub30mToNse30m(
    [
      {
        symbol: 'TCS',
        exchange: 'NSE',
        timestampMs: ts1515,
        open: 4000,
        high: 4010,
        low: 3995,
        close: 4008,
        volume: 25000,
        source: 'TEST',
        adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      },
    ],
    15,
    {
      includeShortenedClosingCandle: false,
      nowMs: Date.parse('2026-12-14T16:00:00+05:30'),
    }
  );
  assert.equal(res.candles.length, 0);
  assert.equal(res.rejectedOutOfSessionBars, 1);
});

test('Scanner Process B strictly performs ZERO external network fetch calls and persists V4 30M rankings', async () => {
  const db = createInMemoryDbForTests();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO instruments (id, symbol, company_name, exchange, series, is_non_equity, listing_status, updated_at)
     VALUES ('NSE:INFY', 'INFY', 'Infosys Ltd', 'NSE', 'EQ', 0, 'ACTIVE', ?)`
  ).run(now);
  db.prepare(
    `INSERT OR IGNORE INTO universe_memberships (universe_id, instrument_id, added_at)
     VALUES ('NIFTY_50', 'NSE:INFY', ?)`
  ).run(now);

  // Seed 230 NSE 30M slots + matching NIFTY50 30M benchmark
  const slots: Array<{ start: string; end: string; date: string; duration: number; isPartial: boolean }> = [];
  for (let d = 50; d >= 1 && slots.length < 230; d--) {
    const dt = new Date(Date.UTC(2026, 11, 15) - d * 86_400_000);
    const day = dt.getUTCDay();
    if (day === 0 || day === 6) continue;
    const ymd = dt.toISOString().slice(0, 10);
    for (const s of getNse30mSlotsForDate(ymd, true)) {
      slots.push({
        start: s.candleStart,
        end: s.candleEnd,
        date: ymd,
        duration: s.durationMinutes,
        isPartial: s.isSessionPartial,
      });
      if (slots.length >= 230) break;
    }
  }

  providerManager.saveBenchmarkMarketCandles(
    db,
    slots.map((s, idx) => ({
      symbol: 'NIFTY50',
      exchange: 'NSE',
      timeframe: '30m',
      candleStart: s.start,
      candleEnd: s.end,
      durationMinutes: s.duration,
      isSessionPartial: s.isPartial,
      sessionDate: s.date,
      open: 24000 + idx * 2,
      high: 24040 + idx * 2,
      low: 23980 + idx * 2,
      close: 24020 + idx * 2,
      volume: 0,
      source: 'TEST_BENCH',
      isFinal: true,
      fetchedAt: now,
    }))
  );

  providerManager.saveMarketCandles(
    db,
    slots.map((s, idx) => ({
      instrumentId: 'NSE:INFY',
      symbol: 'INFY',
      exchange: 'NSE',
      timeframe: '30m',
      candleStart: s.start,
      candleEnd: s.end,
      durationMinutes: s.duration,
      isSessionPartial: s.isPartial,
      sessionDate: s.date,
      open: 1500 + idx * 1.4,
      high: 1510 + idx * 1.4,
      low: 1495 + idx * 1.4,
      close: 1506 + idx * 1.4,
      volume: 120000 + (idx % 7) * 5000,
      source: 'TEST_STOCK',
      adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      isFinal: true,
      fetchedAt: now,
    }))
  );

  const originalFetch = globalThis.fetch;
  let fetchCalled = 0;
  globalThis.fetch = (async () => {
    fetchCalled++;
    throw new Error('Scanner attempted external network call!');
  }) as typeof fetch;

  try {
    const job = await startMarketScanJob(db, { universeId: 'NIFTY_50' });
    assert.equal(fetchCalled, 0);
    assert.ok(job.id.startsWith('scan_'));
    assert.equal(job.status, 'COMPLETED');
    assert.equal(job.timeframe, '30m');
    assert.equal(job.failedCount, 0);
    assert.equal(job.succeededCount, 1);

    const rankingRows = db
      .prepare(
        `SELECT timeframe, directional_classification, bars_evaluated, engine_version,
                opportunity_score, data_quality_class, signal_freshness, payload_json
         FROM hourly_rankings
         WHERE scan_job_id = ? AND instrument_id = 'NSE:INFY'`
      )
      .all(job.id) as Array<Record<string, unknown>>;
    assert.equal(rankingRows.length, 1);
    assert.equal(rankingRows[0].timeframe, '30m');
    assert.equal(rankingRows[0].bars_evaluated, 230);
    assert.equal(rankingRows[0].engine_version, 'v4.0-30m');
    assert.ok(Number(rankingRows[0].opportunity_score) > 0);
    const payload = JSON.parse(String(rankingRows[0].payload_json)) as {
      availableStrategies: number;
      dataConfidence: number;
      researchLevels: { completedClose: number } | null;
    };
    assert.equal(payload.availableStrategies, 5);
    assert.ok(payload.dataConfidence > 0);
    assert.ok(payload.researchLevels !== null && payload.researchLevels.completedClose > 0);
    assert.ok(['BULLISH', 'BEARISH', 'NEUTRAL'].includes(String(rankingRows[0].directional_classification)));

    const indRows = db
      .prepare(`SELECT COUNT(*) as c FROM hourly_indicator_results WHERE instrument_id = 'NSE:INFY' AND timeframe = '30m'`)
      .get() as { c: number };
    assert.equal(indRows.c, 5);
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
  }
});

test('HTTP 429, 401, and timeout errors propagate ProviderError cleanly without silent failure', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '120' } });
  }) as typeof fetch;

  try {
    await assert.rejects(
      () => fetchWithTimeoutAndBackoff('https://example.invalid/test', {}, 'DATACEDAR', 2, 1000),
      (err: unknown) =>
        err instanceof ProviderError &&
        (err.code === 'HTTP_429' || err.code === 'RATE_LIMITED') &&
        err.retryAfterSeconds === 120
    );
    assert.equal(calls, 1);

    globalThis.fetch = (async () => new Response('Unauthorized', { status: 401 })) as typeof fetch;
    const prevKey = process.env.DATACEDAR_API_KEY;
    process.env.DATACEDAR_API_KEY = 'test-invalid-key';
    try {
      const dc = new DataCedarProvider();
      await assert.rejects(
        () =>
          dc.fetchHistorical30m({
            symbol: 'RELIANCE',
            exchange: 'NSE',
            fromMs: Date.now() - 86_400_000,
            toMs: Date.now(),
            adjustmentMode: 'TRADINGVIEW_ADJUSTED',
          }),
        (err: unknown) => err instanceof ProviderError && err.code === 'AUTHENTICATION_FAILED'
      );
    } finally {
      if (prevKey === undefined) delete process.env.DATACEDAR_API_KEY;
      else process.env.DATACEDAR_API_KEY = prevKey;
    }

    globalThis.fetch = (async () => {
      throw new Error('socket hang up');
    }) as typeof fetch;
    await assert.rejects(
      () => fetchWithTimeoutAndBackoff('https://example.invalid/test', {}, 'YAHOO', 0, 500),
      (err: unknown) => err instanceof ProviderError && err.code === 'NETWORK_ERROR'
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('CSV / NSE Bhavcopy parser & OHLCV validator (daily reference preserved isolated)', () => {
  const bhavCsv = [
    'TckrSymb,SctySrs,TradDt,OpnPric,HghPric,LwPric,ClsPric,TtlTradgVol,ISIN,FinInstrmNm',
    'RELIANCE,EQ,2026-12-15,1250,1265,1245,1260,8500000,INE002A01018,Reliance Industries Ltd',
    'NIFTYBEES,EQ,2026-12-15,270,271,269,270.5,500000,INF204KB14I2,Nippon India ETF Nifty BeES',
    'BADROW,EQ,2026-12-15,100,90,95,98,1000,INE000000000,Invalid High Below Open',
  ].join('\n');

  const parsed = parseBhavcopyOrOhlcvCsv(bhavCsv, { exchange: 'NSE', adjustmentMode: 'RAW' });
  assert.equal(parsed.candles.length, 3);
  const val = validateCandles(parsed.candles);
  assert.equal(val.validCandles.length, 2);
  assert.equal(val.invalidOhlcCount, 1);

  const bench = parseBenchmarkCsv('Date,Open,High,Low,Close,Volume\n15-DEC-2026,25800,25900,25650,25718.5,0');
  assert.equal(bench.length, 1);
  assert.equal(bench[0].sessionDate, '2026-12-15');
  assert.equal(bench[0].close, 25718.5);
});

test('Corporate action split/bonus adjustment preserves OHLC consistency & discrepancy detector flags mismatch', () => {
  const raw = [
    {
      instrumentId: 'NSE:TEST',
      symbol: 'TEST',
      exchange: 'NSE',
      sessionDate: '2026-06-01',
      open: 1000,
      high: 1020,
      low: 990,
      close: 1010,
      volume: 10000,
      source: 'TEJHQ',
      adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      isFinal: true,
      fetchedAt: '2026-06-02T00:00:00Z',
    },
    {
      instrumentId: 'NSE:TEST',
      symbol: 'TEST',
      exchange: 'NSE',
      sessionDate: '2026-06-02',
      open: 505,
      high: 515,
      low: 495,
      close: 510,
      volume: 20000,
      source: 'TEJHQ',
      adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      isFinal: true,
      fetchedAt: '2026-06-02T00:00:00Z',
    },
  ];

  const adjusted = applySplitBonusAdjustments(raw, [
    {
      symbol: 'TEST',
      exchange: 'NSE',
      exDate: '2026-06-02',
      actionType: 'bonus',
      ratioNumerator: 2,
      ratioDenominator: 1,
      source: 'TEJHQ',
    },
  ]);

  assert.equal(adjusted[0].close, 505);
  assert.equal(adjusted[0].open, 500);
  assert.equal(adjusted[0].volume, 20000);
  assert.equal(adjusted[1].close, 510);

  const discrepancies = compareProviderCandles(
    [adjusted[0]],
    [{ ...adjusted[0], close: 520, source: 'YAHOO' }],
    0.5,
    5.0
  );
  assert.equal(discrepancies.length, 1);
  assert.equal(discrepancies[0].quarantined, true);
});

test('DataCedar v3 parser handles 15m->30m aggregation, ts_ms, string volume, and undefined fields safely', () => {
  assert.equal(parseIntradayTimestampToMs(undefined), null);
  assert.equal(parseIntradayTimestampToMs(null), null);
  assert.equal(parseIntradayTimestampToMs({}), null);

  const ts0915 = Date.parse('2026-12-14T09:15:00+05:30');
  const ts0930 = Date.parse('2026-12-14T09:30:00+05:30');

  const sub15Payload = {
    data: [
      {
        sid: 'nse:reliance',
        symbol: 'RELIANCE',
        timeframe: '15m',
        ts_ms: String(ts0915),
        open: 1250,
        high: 1260,
        low: 1248,
        close: 1256,
        volume: '84000',
      },
      {
        sid: 'nse:reliance',
        symbol: 'RELIANCE',
        timeframe: '15m',
        ts_ms: String(ts0930),
        open: 1256,
        high: 1266,
        low: 1254,
        close: 1262,
        volume: '100320',
      },
      {
        sid: 'nse:reliance',
        open: 1250, // missing timestamp -> safely skipped
      },
    ],
    pagination: { next_cursor: 'cursor_30m' },
  };

  const parsed30m = parseDataCedarSubBarsTo30m(sub15Payload, {
    symbols: ['RELIANCE'],
    exchange: 'NSE',
    sourceIntervalMinutes: 15,
    adjustmentMode: 'TRADINGVIEW_ADJUSTED',
    nowMs: Date.parse('2026-12-14T16:00:00+05:30'),
  });
  const rawRows = sub15Payload.data.slice(0, 2).map(bar => ({
    ...bar, symbol: 'NSE:RELIANCE', timeframe: '15Min', adjustment: 'raw',
    expected_minutes: 15, constituent_minutes: '15',
  }));
  const parseRaw = (data: unknown[], adjustmentMode: 'RAW' | 'TRADINGVIEW_ADJUSTED' = 'RAW') =>
    parseDataCedarSubBarsTo30m({ data }, {
      symbols: ['RELIANCE'], exchange: 'NSE', sourceIntervalMinutes: 15,
      adjustmentMode, nowMs: Date.parse('2026-12-14T16:00:00+05:30'),
    }).candlesBySymbol.get('RELIANCE')?.length;
  assert.equal(parseRaw(rawRows), 1);
  assert.equal(parseRaw(rawRows, 'TRADINGVIEW_ADJUSTED'), 0);
  assert.equal(parseRaw([rawRows[0], { ...rawRows[1], constituent_minutes: '9' }]), 0);
  assert.equal(parseRaw([rawRows[0], { ...rawRows[1], volume: null }]), 0);
  const relBars = parsed30m.candlesBySymbol.get('RELIANCE');
  assert.equal(relBars?.length, 1);
  assert.equal(relBars?.[0].timeframe, '30m');
  assert.equal(relBars?.[0].open, 1250);
  assert.equal(relBars?.[0].high, 1266);
  assert.equal(relBars?.[0].close, 1262);
  assert.equal(relBars?.[0].volume, 184320);
  assert.equal(parsed30m.rejectedRows, 1);
  assert.equal(parsed30m.nextCursor, 'cursor_30m');

  assert.throws(
    () =>
      parseDataCedarBarsPayload('not-an-object', {
        symbols: ['RELIANCE'],
        exchange: 'NSE',
        adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      }),
    (err: unknown) => err instanceof ProviderError && err.code === 'INVALID_RESPONSE'
  );
});

test('Repeated 30M scans produce identical deterministic scores with v4.0-30m cache hits and ZERO network requests', async () => {
  const db = createInMemoryDbForTests();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO instruments (id, symbol, company_name, exchange, series, is_non_equity, listing_status, updated_at)
     VALUES ('NSE:TCS', 'TCS', 'Tata Consultancy Services Ltd', 'NSE', 'EQ', 0, 'ACTIVE', ?)`
  ).run(now);
  db.prepare(
    `INSERT OR IGNORE INTO universe_memberships (universe_id, instrument_id, added_at)
     VALUES ('NIFTY_50', 'NSE:TCS', ?)`
  ).run(now);

  const slots: Array<{ start: string; end: string; date: string; duration: number; isPartial: boolean }> = [];
  for (let d = 50; d >= 1 && slots.length < 220; d--) {
    const dt = new Date(Date.UTC(2026, 11, 15) - d * 86_400_000);
    if (dt.getUTCDay() === 0 || dt.getUTCDay() === 6) continue;
    const ymd = dt.toISOString().slice(0, 10);
    for (const s of getNse30mSlotsForDate(ymd, true)) {
      slots.push({
        start: s.candleStart,
        end: s.candleEnd,
        date: ymd,
        duration: s.durationMinutes,
        isPartial: s.isSessionPartial,
      });
      if (slots.length >= 220) break;
    }
  }

  providerManager.saveBenchmarkMarketCandles(
    db,
    slots.map((s, idx) => ({
      symbol: 'NIFTY50',
      exchange: 'NSE',
      timeframe: '30m',
      candleStart: s.start,
      candleEnd: s.end,
      durationMinutes: s.duration,
      isSessionPartial: s.isPartial,
      sessionDate: s.date,
      open: 24000 + idx,
      high: 24020 + idx,
      low: 23980 + idx,
      close: 24010 + idx,
      volume: 0,
      source: 'TEST_BENCH',
      isFinal: true,
      fetchedAt: now,
    }))
  );

  const candles = slots.map((s, idx) => ({
    instrumentId: 'NSE:TCS',
    symbol: 'TCS',
    exchange: 'NSE',
    timeframe: '30m' as const,
    candleStart: s.start,
    candleEnd: s.end,
    durationMinutes: s.duration,
    isSessionPartial: s.isPartial,
    sessionDate: s.date,
    open: 3800 + idx * 1.2,
    high: 3812 + idx * 1.2,
    low: 3794 + idx * 1.2,
    close: 3808 + idx * 1.2,
    volume: 90000 + (idx % 5) * 3000,
    source: 'TEST_STOCK',
    adjustmentMode: 'TRADINGVIEW_ADJUSTED',
    isFinal: true,
    fetchedAt: now,
  }));
  providerManager.saveMarketCandles(db, candles);
  providerManager.saveMarketCandles(db, candles.slice(-20));
  const storedCount = (
    db.prepare(`SELECT COUNT(*) as c FROM market_candles WHERE instrument_id = 'NSE:TCS' AND timeframe = '30m'`).get() as {
      c: number;
    }
  ).c;
  assert.equal(storedCount, 220);

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls++;
    throw new Error('Unexpected fetch during cached scan or default health check');
  }) as typeof fetch;

  try {
    const health = await providerManager.checkAllHealth(db, { liveProbe: false });
    assert.ok(health.length >= 4);
    assert.equal(fetchCalls, 0);

    const inc = await providerManager.syncInstrument30m(db, {
      instrumentId: 'NSE:TCS',
      symbol: 'TCS',
      exchange: 'NSE',
      adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      targetCandleStart: slots[slots.length - 1].start,
      includeShortenedClosingCandle: true,
    });
    assert.equal(inc.fromCache, true);
    assert.equal(fetchCalls, 0);

    const job1 = await startMarketScanJob(db, { universeId: 'NIFTY_50' });
    assert.equal(fetchCalls, 0);
    assert.equal(job1.status, 'COMPLETED');

    const r1 = db
      .prepare(
        `SELECT bullish_score, bearish_score, opportunity_score, directional_classification, data_rev, benchmark_rev, engine_version
         FROM hourly_rankings WHERE scan_job_id = ? AND instrument_id = 'NSE:TCS'`
      )
      .get(job1.id) as Record<string, unknown>;
    assert.ok(r1);

    const job2 = await startMarketScanJob(db, { universeId: 'NIFTY_50' });
    assert.equal(fetchCalls, 0);
    assert.equal(job2.status, 'COMPLETED');

    const r2 = db
      .prepare(
        `SELECT bullish_score, bearish_score, opportunity_score, directional_classification, data_rev, benchmark_rev, engine_version
         FROM hourly_rankings WHERE scan_job_id = ? AND instrument_id = 'NSE:TCS'`
      )
      .get(job2.id) as Record<string, unknown>;
    assert.ok(r2);

    assert.equal(r1.bullish_score, r2.bullish_score);
    assert.equal(r1.bearish_score, r2.bearish_score);
    assert.equal(r1.opportunity_score, r2.opportunity_score);
    assert.equal(r1.directional_classification, r2.directional_classification);
    assert.equal(r1.data_rev, r2.data_rev);
    assert.equal(r1.benchmark_rev, r2.benchmark_rev);
    assert.equal(r1.engine_version, 'v4.0-30m');
    assert.equal(r2.engine_version, 'v4.0-30m');
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
  }
});

test('SQLite WAL database persists 30M candles cleanly across close and reopen', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketlens-v4-persist-'));
  const dbPath = path.join(tmpDir, 'persist.db');
  const now = new Date().toISOString();
  const slot = getNse30mSlotsForDate('2026-12-14', true)[12]; // 15:15-15:30 partial slot

  const db1 = new DatabaseSync(dbPath);
  db1.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db1.exec(SQLITE_SCHEMA_SQL);
  db1
    .prepare(
      `INSERT INTO instruments (id, symbol, company_name, exchange, series, is_non_equity, listing_status, updated_at)
       VALUES ('NSE:RELIANCE', 'RELIANCE', 'Reliance Industries', 'NSE', 'EQ', 0, 'ACTIVE', ?)`
    )
    .run(now);
  providerManager.saveMarketCandles(db1, [
    {
      instrumentId: 'NSE:RELIANCE',
      symbol: 'RELIANCE',
      exchange: 'NSE',
      timeframe: '30m',
      candleStart: slot.candleStart,
      candleEnd: slot.candleEnd,
      durationMinutes: slot.durationMinutes,
      isSessionPartial: slot.isSessionPartial,
      sessionDate: slot.sessionDate,
      open: 1280,
      high: 1292,
      low: 1275,
      close: 1289,
      volume: 450000,
      source: 'YAHOO',
      adjustmentMode: 'TRADINGVIEW_ADJUSTED',
      isFinal: true,
      fetchedAt: now,
    },
  ]);
  db1.close();

  const db2 = new DatabaseSync(dbPath);
  const row = db2
    .prepare(
      `SELECT close, volume, duration_minutes, is_session_partial
       FROM market_candles WHERE instrument_id = 'NSE:RELIANCE' AND timeframe = '30m'`
    )
    .get() as { close: number; volume: number; duration_minutes: number; is_session_partial: number } | undefined;
  db2.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });

  assert.equal(row?.close, 1289);
  assert.equal(row?.volume, 450000);
  assert.equal(row?.duration_minutes, 15);
  assert.equal(row?.is_session_partial, 1);
});

test('Official Nifty Indices CSV parser deduplicates and syncOfficialNiftyUniverses replaces stale members', async () => {
  const rows = [
    'Company Name,Industry,Symbol,Series,ISIN Code',
    '"Larsen & Toubro Ltd.",Construction,LT,EQ,INE018A01030',
    'Reliance Industries Ltd.,Oil Gas & Consumable Fuels,RELIANCE,EQ,INE002A01018',
    'Reliance Industries Ltd.,Oil Gas & Consumable Fuels,RELIANCE,EQ,INE002A01018',
    'Tata Consultancy Services Ltd.,Information Technology,TCS,EQ,INE467B01029',
  ];
  for (let i = 1; i <= 47; i++) {
    rows.push(`Sample Co ${i},Financial Services,SYM${String(i).padStart(2, '0')},EQ,INE000A01${String(i).padStart(3, '0')}`);
  }
  const sampleCsv = rows.join('\n');

  const parsed = parseNiftyIndicesConstituentCsv(sampleCsv);
  assert.equal(parsed.length, 50);
  assert.equal(parsed[0].symbol, 'LT');
  assert.equal(parsed[0].companyName, 'Larsen & Toubro Ltd.');

  const db = createInMemoryDbForTests();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO instruments (id, symbol, company_name, exchange, series, is_non_equity, listing_status, updated_at)
     VALUES ('NSE:STALECO', 'STALECO', 'Stale Corp', 'NSE', 'EQ', 0, 'ACTIVE', ?)`
  ).run(now);
  db.prepare(
    `INSERT INTO universe_memberships (universe_id, instrument_id, added_at) VALUES ('NIFTY_50', 'NSE:STALECO', ?)`
  ).run(now);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(sampleCsv, { status: 200 })) as typeof fetch;
  try {
    const res = await syncOfficialNiftyUniverses(db, { universeIds: ['NIFTY_50'] });
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].status, 'VERIFIED');
    assert.equal(res.results[0].constituentCount, 50);
    assert.equal(res.results[0].staleRemoved, 1);
    const n50Members = db
      .prepare(`SELECT instrument_id FROM universe_memberships WHERE universe_id = 'NIFTY_50' ORDER BY instrument_id`)
      .all() as Array<{ instrument_id: string }>;
    assert.equal(n50Members.length, 50);
    assert.equal(n50Members.some((m) => m.instrument_id === 'NSE:STALECO'), false);
    assert.equal(n50Members.some((m) => m.instrument_id === 'NSE:RELIANCE'), true);
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
  }
});
