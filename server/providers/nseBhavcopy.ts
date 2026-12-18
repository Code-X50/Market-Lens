import type { DailyCandle } from '../types.ts';
import { parseCsvRecords } from './csvImport.ts';

interface EquityRow {
  bar: DailyCandle;
  previousClose: number;
}

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// NSE's full daily equity report is unadjusted. Never relabel it as adjusted
// history or substitute LAST_PRICE for the official session close.
export function parseNseBhavcopy(csv: string, sessionDate: string): Map<string, EquityRow> {
  const [year, month, day] = sessionDate.split('-');
  const expected = `${day}-${months[Number(month) - 1]}-${year}`;
  const result = new Map<string, EquityRow>();
  const seen = new Set<string>();
  const fetchedAt = new Date().toISOString();
  for (const row of parseCsvRecords(csv)) {
    const symbol = row.SYMBOL;
    if (!symbol || row.SERIES !== 'EQ' || row.DATE1 !== expected) continue;
    if (seen.has(symbol)) {
      result.delete(symbol);
      continue;
    }
    seen.add(symbol);
    const fields = [row.PREV_CLOSE, row.OPEN_PRICE, row.HIGH_PRICE, row.LOW_PRICE, row.CLOSE_PRICE, row.TTL_TRD_QNTY];
    if (!fields.every(value => /^\d+(?:\.\d+)?$/.test(value))) continue;
    const [previousClose, open, high, low, close, volume] = fields.map(Number);
    if (![previousClose, open, high, low, close, volume].every(n => Number.isFinite(n) && n > 0) ||
        !Number.isSafeInteger(volume) || low > Math.min(open, close) || high < Math.max(open, close)) continue;
    result.set(symbol, {
      previousClose,
      bar: {
        instrumentId: `NSE:${symbol}`, symbol, exchange: 'NSE', timeframe: '1d', sessionDate,
        open, high, low, close, volume, source: 'NSE_BHAVCOPY', adjustmentMode: 'RAW', isFinal: true, fetchedAt,
      },
    });
  }
  return result;
}

export async function fetchNseBhavcopy(sessionDate: string): Promise<Map<string, EquityRow>> {
  const [year, month, day] = sessionDate.split('-');
  const url = `https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_${day}${month}${year}.csv`;
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`NSE daily report returned HTTP ${response.status}`);
  return parseNseBhavcopy(await response.text(), sessionDate);
}
