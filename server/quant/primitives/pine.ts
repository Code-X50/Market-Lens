/**
 * TradingView Pine Script v5/v6 compatible mathematical primitives.
 * Uses full IEEE-754 floating point precision with zero intermediate rounding.
 * `null` represents Pine Script `na`.
 */

export type Series = Array<number | null>;

export function nz(value: number | null | undefined, replacement = 0): number {
  return value === null || value === undefined || !Number.isFinite(value) ? replacement : value;
}

export function isNa(value: number | null | undefined): value is null | undefined {
  return value === null || value === undefined || !Number.isFinite(value);
}

export function sma(source: Series, length: number): Series {
  const out: Series = new Array(source.length).fill(null);
  if (length <= 0) return out;
  for (let i = length - 1; i < source.length; i++) {
    let sum = 0;
    let valid = true;
    for (let j = i - length + 1; j <= i; j++) {
      const v = source[j];
      if (isNa(v)) {
        valid = false;
        break;
      }
      sum += v;
    }
    if (valid) out[i] = sum / length;
  }
  return out;
}

export function ema(source: Series, length: number): Series {
  const out: Series = new Array(source.length).fill(null);
  if (length <= 0) return out;
  const alpha = 2 / (length + 1);
  let seeded = false;
  let prev = 0;

  for (let i = 0; i < source.length; i++) {
    if (!seeded) {
      if (i >= length - 1) {
        let sum = 0;
        let valid = true;
        for (let j = i - length + 1; j <= i; j++) {
          const v = source[j];
          if (isNa(v)) {
            valid = false;
            break;
          }
          sum += v;
        }
        if (valid) {
          prev = sum / length;
          out[i] = prev;
          seeded = true;
        }
      }
    } else {
      const v = source[i];
      if (isNa(v)) {
        out[i] = null;
      } else {
        prev = alpha * v + (1 - alpha) * prev;
        out[i] = prev;
      }
    }
  }
  return out;
}

export function rma(source: Series, length: number): Series {
  const out: Series = new Array(source.length).fill(null);
  if (length <= 0) return out;
  const alpha = 1 / length;
  let seeded = false;
  let prev = 0;

  for (let i = 0; i < source.length; i++) {
    if (!seeded) {
      if (i >= length - 1) {
        let sum = 0;
        let valid = true;
        for (let j = i - length + 1; j <= i; j++) {
          const v = source[j];
          if (isNa(v)) {
            valid = false;
            break;
          }
          sum += v;
        }
        if (valid) {
          prev = sum / length;
          out[i] = prev;
          seeded = true;
        }
      }
    } else {
      const v = source[i];
      if (isNa(v)) {
        out[i] = null;
      } else {
        prev = alpha * v + (1 - alpha) * prev;
        out[i] = prev;
      }
    }
  }
  return out;
}

export function trueRange(
  high: Series,
  low: Series,
  close: Series,
  handleNa = true
): Series {
  const out: Series = new Array(high.length).fill(null);
  for (let i = 0; i < high.length; i++) {
    const h = high[i];
    const l = low[i];
    if (isNa(h) || isNa(l)) {
      out[i] = null;
      continue;
    }
    if (i === 0 || isNa(close[i - 1])) {
      out[i] = handleNa ? h - l : null;
    } else {
      const pc = close[i - 1] as number;
      out[i] = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    }
  }
  return out;
}

export function atr(
  high: Series,
  low: Series,
  close: Series,
  length: number
): Series {
  const tr = trueRange(high, low, close, true);
  return rma(tr, length);
}

export function rsi(source: Series, length: number): Series {
  const out: Series = new Array(source.length).fill(null);
  if (length <= 0 || source.length < 2) return out;

  const gains: Series = new Array(source.length).fill(null);
  const losses: Series = new Array(source.length).fill(null);

  for (let i = 1; i < source.length; i++) {
    const cur = source[i];
    const prev = source[i - 1];
    if (!isNa(cur) && !isNa(prev)) {
      const diff = cur - prev;
      gains[i] = diff > 0 ? diff : 0;
      losses[i] = diff < 0 ? -diff : 0;
    }
  }

  const avgGain = rma(gains, length);
  const avgLoss = rma(losses, length);

  for (let i = 0; i < source.length; i++) {
    const u = avgGain[i];
    const d = avgLoss[i];
    if (isNa(u) || isNa(d)) continue;
    if (d === 0) {
      out[i] = 100;
    } else if (u === 0) {
      out[i] = 0;
    } else {
      const rs = u / d;
      out[i] = 100 - 100 / (1 + rs);
    }
  }
  return out;
}

export function highest(source: Series, length: number): Series {
  const out: Series = new Array(source.length).fill(null);
  if (length <= 0) return out;
  for (let i = length - 1; i < source.length; i++) {
    let maxVal = -Infinity;
    let valid = true;
    for (let j = i - length + 1; j <= i; j++) {
      const v = source[j];
      if (isNa(v)) {
        valid = false;
        break;
      }
      if (v > maxVal) maxVal = v;
    }
    if (valid) out[i] = maxVal;
  }
  return out;
}

export function lowest(source: Series, length: number): Series {
  const out: Series = new Array(source.length).fill(null);
  if (length <= 0) return out;
  for (let i = length - 1; i < source.length; i++) {
    let minVal = Infinity;
    let valid = true;
    for (let j = i - length + 1; j <= i; j++) {
      const v = source[j];
      if (isNa(v)) {
        valid = false;
        break;
      }
      if (v < minVal) minVal = v;
    }
    if (valid) out[i] = minVal;
  }
  return out;
}

/**
 * Population standard deviation (divisor N), matching TradingView ta.stdev().
 */
export function stdev(source: Series, length: number): Series {
  const out: Series = new Array(source.length).fill(null);
  if (length <= 0) return out;
  for (let i = length - 1; i < source.length; i++) {
    let sum = 0;
    let valid = true;
    for (let j = i - length + 1; j <= i; j++) {
      const v = source[j];
      if (isNa(v)) {
        valid = false;
        break;
      }
      sum += v;
    }
    if (!valid) continue;
    const mean = sum / length;
    let sqDiff = 0;
    for (let j = i - length + 1; j <= i; j++) {
      const d = (source[j] as number) - mean;
      sqDiff += d * d;
    }
    out[i] = Math.sqrt(sqDiff / length);
  }
  return out;
}

/**
 * Linear regression endpoint ta.linreg(source, length, offset).
 */
export function linreg(source: Series, length: number, offset = 0): Series {
  const out: Series = new Array(source.length).fill(null);
  if (length <= 0) return out;

  const n = length;
  const sumX = (n * (n - 1)) / 2;
  const sumX2 = ((n - 1) * n * (2 * n - 1)) / 6;
  const denom = n * sumX2 - sumX * sumX;

  for (let i = n - 1; i < source.length; i++) {
    let sumY = 0;
    let sumXY = 0;
    let valid = true;
    for (let k = 0; k < n; k++) {
      const v = source[i - n + 1 + k];
      if (isNa(v)) {
        valid = false;
        break;
      }
      sumY += v;
      sumXY += k * v;
    }
    if (!valid) continue;
    const slope = denom === 0 ? 0 : (n * sumXY - sumX * sumY) / denom;
    const intercept = (sumY - slope * sumX) / n;
    out[i] = intercept + slope * (n - 1 - offset);
  }
  return out;
}

export interface SuperTrendResult {
  supertrend: Series;
  /** Pine Script convention: -1 = BULLISH, 1 = BEARISH */
  direction: Array<-1 | 1 | null>;
}

/**
 * Exact TradingView ta.supertrend(factor, atrPeriod) implementation.
 * Direction follows Pine convention: -1 = Bullish (support lowerBand), 1 = Bearish (resistance upperBand).
 */
export function supertrend(
  high: Series,
  low: Series,
  close: Series,
  factor: number,
  atrPeriod: number
): SuperTrendResult {
  const len = close.length;
  const stSeries: Series = new Array(len).fill(null);
  const dirSeries: Array<-1 | 1 | null> = new Array(len).fill(null);
  const atrSeries = atr(high, low, close, atrPeriod);

  let prevLowerBand: number | null = null;
  let prevUpperBand: number | null = null;
  let prevSuperTrend: number | null = null;

  for (let i = 0; i < len; i++) {
    const h = high[i];
    const l = low[i];
    const c = close[i];
    const curAtr = atrSeries[i];

    if (isNa(h) || isNa(l) || isNa(c) || isNa(curAtr)) {
      prevLowerBand = null;
      prevUpperBand = null;
      prevSuperTrend = null;
      continue;
    }

    const src = (h + l) / 2;
    let upperBand = src + factor * curAtr;
    let lowerBand = src - factor * curAtr;

    const pLower = nz(prevLowerBand, 0);
    const pUpper = nz(prevUpperBand, 0);
    const prevClose = i > 0 ? close[i - 1] : null;

    if (prevLowerBand !== null && prevClose !== null) {
      lowerBand = lowerBand > pLower || prevClose < pLower ? lowerBand : pLower;
    }
    if (prevUpperBand !== null && prevClose !== null) {
      upperBand = upperBand < pUpper || prevClose > pUpper ? upperBand : pUpper;
    }

    let dir: -1 | 1;
    const prevAtr = i > 0 ? atrSeries[i - 1] : null;
    if (isNa(prevAtr)) {
      dir = 1;
    } else if (prevSuperTrend === prevUpperBand) {
      dir = c > upperBand ? -1 : 1;
    } else {
      dir = c < lowerBand ? 1 : -1;
    }

    const stVal = dir === -1 ? lowerBand : upperBand;
    stSeries[i] = stVal;
    dirSeries[i] = dir;

    prevLowerBand = lowerBand;
    prevUpperBand = upperBand;
    prevSuperTrend = stVal;
  }

  return { supertrend: stSeries, direction: dirSeries };
}

export function crossover(a: Series, b: Series, index: number): boolean {
  if (index < 1) return false;
  const curA = a[index];
  const curB = b[index];
  const prevA = a[index - 1];
  const prevB = b[index - 1];
  if (isNa(curA) || isNa(curB) || isNa(prevA) || isNa(prevB)) return false;
  return curA > curB && prevA <= prevB;
}

export function crossunder(a: Series, b: Series, index: number): boolean {
  if (index < 1) return false;
  const curA = a[index];
  const curB = b[index];
  const prevA = a[index - 1];
  const prevB = b[index - 1];
  if (isNa(curA) || isNa(curB) || isNa(prevA) || isNa(prevB)) return false;
  return curA < curB && prevA >= prevB;
}

export function ref<T>(series: T[], index: number, barsBack = 1): T | null {
  const target = index - barsBack;
  if (target < 0 || target >= series.length) return null;
  return series[target];
}

/**
 * Pine Script `ta.change(source, length)`: returns `source[i] - source[i - length]` or `null` if unavailable.
 */
export function change(source: Series, length = 1): Series {
  const out: Series = new Array(source.length).fill(null);
  if (length <= 0) return out;
  for (let i = length; i < source.length; i++) {
    const cur = source[i];
    const prev = source[i - length];
    if (!isNa(cur) && !isNa(prev)) {
      out[i] = cur - prev;
    }
  }
  return out;
}

/**
 * Pine Script `ta.rising(source, length)`: true if current value is strictly greater than any previous
 * value over the last `length` bars (`source[i] > source[i - 1] && ... && source[i] > source[i - length]`).
 */
export function rising(source: Series, length: number): Array<boolean | null> {
  const out: Array<boolean | null> = new Array(source.length).fill(null);
  if (length <= 0) return out;
  for (let i = length; i < source.length; i++) {
    const cur = source[i];
    if (isNa(cur)) continue;
    let ok = true;
    let valid = true;
    for (let k = 1; k <= length; k++) {
      const prev = source[i - k];
      if (isNa(prev)) {
        valid = false;
        break;
      }
      if (!(cur > prev)) {
        ok = false;
      }
    }
    if (valid) out[i] = ok;
  }
  return out;
}

/**
 * Pine Script `ta.falling(source, length)`: true if current value is strictly less than any previous
 * value over the last `length` bars.
 */
export function falling(source: Series, length: number): Array<boolean | null> {
  const out: Array<boolean | null> = new Array(source.length).fill(null);
  if (length <= 0) return out;
  for (let i = length; i < source.length; i++) {
    const cur = source[i];
    if (isNa(cur)) continue;
    let ok = true;
    let valid = true;
    for (let k = 1; k <= length; k++) {
      const prev = source[i - k];
      if (isNa(prev)) {
        valid = false;
        break;
      }
      if (!(cur < prev)) {
        ok = false;
      }
    }
    if (valid) out[i] = ok;
  }
  return out;
}

/**
 * Pine Script `ta.pivothigh(source, leftbars, rightbars)`:
 * Confirmed strictly at index `i` (i.e., `rightbars` AFTER the pivot candle at `pivotIdx = i - rightbars`),
 * preventing lookahead bias. Returns pivot price at confirmation bar `i`, otherwise `null`.
 * Matches TradingView: left side `source[pivotIdx] >= source[j]` for left bars (strictly greater on right side
 * or greater-or-equal on left & strictly greater on right to prevent duplicate flat-top triggers).
 */
export function pivotHigh(source: Series, leftBars: number, rightBars: number): Series {
  const out: Series = new Array(source.length).fill(null);
  if (leftBars < 0 || rightBars < 0) return out;
  for (let i = leftBars + rightBars; i < source.length; i++) {
    const pivotIdx = i - rightBars;
    const candidate = source[pivotIdx];
    if (isNa(candidate)) continue;

    let isPivot = true;
    for (let j = pivotIdx - leftBars; j < pivotIdx; j++) {
      const v = source[j];
      if (isNa(v) || v > candidate) {
        isPivot = false;
        break;
      }
    }
    if (!isPivot) continue;

    for (let j = pivotIdx + 1; j <= pivotIdx + rightBars; j++) {
      const v = source[j];
      if (isNa(v) || v >= candidate) {
        isPivot = false;
        break;
      }
    }
    if (isPivot) {
      out[i] = candidate;
    }
  }
  return out;
}

/**
 * Pine Script `ta.pivotlow(source, leftbars, rightbars)`:
 * Confirmed strictly at index `i` (`rightbars` AFTER the pivot candle at `pivotIdx = i - rightbars`).
 */
export function pivotLow(source: Series, leftBars: number, rightBars: number): Series {
  const out: Series = new Array(source.length).fill(null);
  if (leftBars < 0 || rightBars < 0) return out;
  for (let i = leftBars + rightBars; i < source.length; i++) {
    const pivotIdx = i - rightBars;
    const candidate = source[pivotIdx];
    if (isNa(candidate)) continue;

    let isPivot = true;
    for (let j = pivotIdx - leftBars; j < pivotIdx; j++) {
      const v = source[j];
      if (isNa(v) || v < candidate) {
        isPivot = false;
        break;
      }
    }
    if (!isPivot) continue;

    for (let j = pivotIdx + 1; j <= pivotIdx + rightBars; j++) {
      const v = source[j];
      if (isNa(v) || v <= candidate) {
        isPivot = false;
        break;
      }
    }
    if (isPivot) {
      out[i] = candidate;
    }
  }
  return out;
}

/**
 * Pine Script `ta.highestbars(source, length)`: returns negative offset (0, -1, ...) to highest bar in window.
 */
export function highestBars(source: Series, length: number): Series {
  const out: Series = new Array(source.length).fill(null);
  if (length <= 0) return out;
  for (let i = length - 1; i < source.length; i++) {
    let maxVal = -Infinity;
    let bestOffset = 0;
    let valid = true;
    for (let k = 0; k < length; k++) {
      const v = source[i - k];
      if (isNa(v)) {
        valid = false;
        break;
      }
      if (v > maxVal) {
        maxVal = v;
        bestOffset = -k;
      }
    }
    if (valid) out[i] = bestOffset;
  }
  return out;
}

/**
 * Pine Script `ta.lowestbars(source, length)`: returns negative offset (0, -1, ...) to lowest bar in window.
 */
export function lowestBars(source: Series, length: number): Series {
  const out: Series = new Array(source.length).fill(null);
  if (length <= 0) return out;
  for (let i = length - 1; i < source.length; i++) {
    let minVal = Infinity;
    let bestOffset = 0;
    let valid = true;
    for (let k = 0; k < length; k++) {
      const v = source[i - k];
      if (isNa(v)) {
        valid = false;
        break;
      }
      if (v < minVal) {
        minVal = v;
        bestOffset = -k;
      }
    }
    if (valid) out[i] = bestOffset;
  }
  return out;
}
