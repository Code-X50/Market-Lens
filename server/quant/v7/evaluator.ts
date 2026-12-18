/**
 * MarketLens V7.1 — Shared Deterministic Early-Entry & Swing Evaluator.
 *
 * Single pure, deterministic evaluator used identically across manual Sync & Scan,
 * scheduled 30M runs, stock detail views, chronological replay, and unit tests.
 *
 * Strict invariants enforced:
 *   1. All inputs, indicator states, path checks, and pre-state risk calculations are
 *      computed BEFORE any state transition or alert candidate creation.
 *   2. Common injected `now` clock passed to daily, weekly, benchmark, and 2H aggregation,
 *      plan expiry, freshness, and event timing (zero machine-clock leakage).
 *   3. Every completed 30M bar since plan creation is processed in ascending order with
 *      missing-slot detection, intervening invalidation/pivot-touch checks, same-bar
 *      ambiguity suppression, and failed-first-crossing recording.
 *   4. EARLY_ENTRY strictly implies `riskValid === true`, valid fresh inputs, a genuine
 *      first bullish crossing (`prevClose <= trigger && close > trigger && close > open`),
 *      intact support, overhead room, valid 2H CE, and a live unexpired setup.
 *   5. Stop is purely structural (`support - 0.10 * refATR`, rounded down to tick) and
 *      is NEVER moved closer merely to make risk pass.
 *   6. Independent position exit monitoring with prospective, monotonically ratcheting
 *      trailing stops and explicit warnings when exit data is unavailable.
 */

import type {
  BenchmarkCandle,
  DailyCandle,
  MarketCandle,
  V6ResearchPosition,
} from '../../types.ts';
import { addNseTradingDays, getIstNowAt, isNseTradingDay } from '../../jobs/calendar.ts';
import { atr, ema, sma } from '../primitives/pine.ts';
import {
  aggregate30mToNse2h,
  aggregateBenchmarkDailyToWeekly,
  aggregateDailyToWeekly,
} from '../sessionMTF.ts';
import { istDateTimeToUtcMs } from '../session1h.ts';
import { DEFAULT_OAT_PARAMS, evaluateOatMinervini } from '../indicators/oatMinervini.ts';
import {
  DEFAULT_LUXALGO_SR_PARAMS,
  evaluateLuxAlgoSR,
  type StructuralZone,
} from '../indicators/luxalgoSR.ts';
import {
  evaluateChandelierExitV6,
  evaluateDailySwingProV6,
  evaluateMansfieldRsV6,
  evaluateVcpMinerviniV6,
} from '../indicators/v6Adapters.ts';
import {
  getDefaultV7SetupParams,
  roundDownToTick,
  roundUpToTick,
  tickGt,
  tickGte,
  tickLte,
  V7_CONFIG,
  type V7SetupParams,
} from './config.ts';
import { buildSeparatedPriceSnapshot, evaluateV7Eligibility } from './coverage.ts';
import type {
  V7AlertCandidate,
  V7DashboardGroup,
  V7ImmutableEvent,
  V7MarketContextInput,
  V7PivotResolution,
  V7RiskCalculation,
  V7ScoreBreakdown,
  V7SectorContextInput,
  V7SetupPlan,
  V7SetupType,
  V7Status,
  V7SymbolEvaluation,
} from './types.ts';

export interface EvaluateV7SymbolInput {
  symbol: string;
  instrumentId: string;
  companyName?: string;
  exchange?: 'NSE' | 'BSE';
  sector?: string | null;
  candles1d: DailyCandle[];
  candles30m: MarketCandle[];
  benchmarkDaily: BenchmarkCandle[];
  benchmarkSymbol?: string;
  existingPlan?: V7SetupPlan | null;
  existingPlansHistory?: V7SetupPlan[];
  existingEvents?: V7ImmutableEvent[];
  existingPosition?: (V6ResearchPosition & {
    isSimulation?: boolean;
    trailingStopEffectiveAt?: string | null;
  }) | null;
  marketContext?: V7MarketContextInput | null;
  sectorContext?: V7SectorContextInput | null;
  listingDate?: string | null;
  now?: Date;
  isCachedSnapshot?: boolean;
  isHistoricalHydration?: boolean;
  isReplayMode?: boolean;
  enforceAvailabilityTimestamps?: boolean;
  recipient?: string;
  params?: Partial<V7SetupParams>;
  configVersion?: number;
  syncMeta?: {
    lastDailyAttemptAt?: string | null;
    lastDailySuccessAt?: string | null;
    lastDailyError?: string | null;
    last30mAttemptAt?: string | null;
    last30mSuccessAt?: string | null;
    last30mError?: string | null;
  };
}

const NSE_30M_SLOTS_IST: ReadonlyArray<{ start: string; end: string; dur: number }> = [
  { start: '09:15', end: '09:45', dur: 30 },
  { start: '09:45', end: '10:15', dur: 30 },
  { start: '10:15', end: '10:45', dur: 30 },
  { start: '10:45', end: '11:15', dur: 30 },
  { start: '11:15', end: '11:45', dur: 30 },
  { start: '11:45', end: '12:15', dur: 30 },
  { start: '12:15', end: '12:45', dur: 30 },
  { start: '12:45', end: '13:15', dur: 30 },
  { start: '13:15', end: '13:45', dur: 30 },
  { start: '13:45', end: '14:15', dur: 30 },
  { start: '14:15', end: '14:45', dur: 30 },
  { start: '14:45', end: '15:15', dur: 30 },
  { start: '15:15', end: '15:30', dur: 15 },
];

export const STATUS_PRECEDENCE: Record<V7Status, number> = {
  POSITION_EXIT_ALERT: 1,
  EARLY_ENTRY: 2,
  PREPARING: 3,
  FRESH_BREAKOUT: 4,
  BREAKOUT_RETEST: 5,
  BREAKOUT_TIME_UNVERIFIED: 6,
  POST_BREAKOUT: 7,
  RESISTANCE_TESTED: 8,
  POSITION_HOLD: 9,
  FAILED_BREAKOUT: 10,
  EXTENDED: 11,
  CONFLICTING_PIVOTS: 12,
  INVALIDATED: 13,
  EXPIRED: 14,
  DATA_BLOCKED: 15,
  BEARISH_TREND: 16,
  NEUTRAL: 17,
};

function mapStatusToGroup(status: V7Status): V7DashboardGroup {
  switch (status) {
    case 'EARLY_ENTRY':
      return 'EARLY_ENTRIES';
    case 'PREPARING':
      return 'PREPARING';
    case 'FRESH_BREAKOUT':
    case 'BREAKOUT_RETEST':
    case 'BREAKOUT_TIME_UNVERIFIED':
    case 'POST_BREAKOUT':
    case 'RESISTANCE_TESTED':
    case 'FAILED_BREAKOUT':
      return 'BREAKOUTS_AND_RETESTS';
    case 'POSITION_EXIT_ALERT':
    case 'POSITION_HOLD':
      return 'POSITIONS_AND_EXITS';
    default:
      return 'OTHER';
  }
}

function getCandleEndMs(c: MarketCandle): number {
  if (c.candleEnd) {
    const parsed = Date.parse(c.candleEnd);
    if (Number.isFinite(parsed)) return parsed;
  }
  const startMs = Date.parse(c.candleStart);
  return startMs + (c.durationMinutes ?? 30) * 60_000;
}

function filterCausalCandles(args: {
  candles1d: DailyCandle[];
  candles30m: MarketCandle[];
  benchmarkDaily: BenchmarkCandle[];
  now: Date;
  enforceAvailabilityTimestamps?: boolean;
}): {
  daily: DailyCandle[];
  intraday30m: MarketCandle[];
  benchmark: BenchmarkCandle[];
  excludedNonFinal30m: number;
  excludedFutureAvailable30m: number;
} {
  const nowMs = args.now.getTime();
  const ist = getIstNowAt(args.now);
  const currentSessionDate = ist.date;
  const [istH, istM] = ist.timeHHMM.split(':').map(Number);
  const sessionCompleted = istH * 60 + istM >= 15 * 60 + 30;
  const enforceAvail = Boolean(args.enforceAvailabilityTimestamps);

  const isAvailAtNow = (c: { fetchedAt?: string; dataAvailableAt?: string }): boolean => {
    const explicitAvail = (c as { dataAvailableAt?: string }).dataAvailableAt;
    if (explicitAvail) {
      const ms = Date.parse(explicitAvail);
      if (Number.isFinite(ms) && ms > nowMs) return false;
    }
    if (enforceAvail && c.fetchedAt) {
      const ms = Date.parse(c.fetchedAt);
      if (Number.isFinite(ms) && ms > nowMs) return false;
    }
    return true;
  };

  const daily = args.candles1d
    .filter((c) => {
      if (c.isFinal === false) return false;
      if (!isAvailAtNow(c)) return false;
      if (c.sessionDate < currentSessionDate) return true;
      if (c.sessionDate === currentSessionDate) return sessionCompleted;
      return false;
    })
    .sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));

  const benchmark = args.benchmarkDaily
    .filter((c) => {
      if (c.isFinal === false) return false;
      if (!isAvailAtNow(c)) return false;
      if (c.sessionDate < currentSessionDate) return true;
      if (c.sessionDate === currentSessionDate) return sessionCompleted;
      return false;
    })
    .sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));

  let excludedNonFinal30m = 0;
  let excludedFutureAvailable30m = 0;
  const dedup30m = new Map<string, MarketCandle>();
  for (const c of args.candles30m) {
    const startMs = Date.parse(c.candleStart);
    const endMs = getCandleEndMs(c);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue;
    if (endMs > nowMs) continue;
    if (c.isFinal === false) {
      excludedNonFinal30m++;
      continue;
    }
    if (!isAvailAtNow(c)) {
      excludedFutureAvailable30m++;
      continue;
    }
    dedup30m.set(c.candleStart, c);
  }
  const intraday30m = Array.from(dedup30m.values()).sort((a, b) =>
    a.candleStart.localeCompare(b.candleStart)
  );

  return { daily, intraday30m, benchmark, excludedNonFinal30m, excludedFutureAvailable30m };
}

/**
 * Counts expected NSE 30M candle slots between two timestamps (inclusive of start, exclusive/inclusive as specified)
 * to detect missed intervening bars even when the latest bar exists.
 */
function listExpectedNse30mSlotStarts(fromMs: number, toMs: number): string[] {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs > toMs) return [];
  const startDate = getIstNowAt(new Date(fromMs)).date;
  const endDate = getIstNowAt(new Date(toMs)).date;
  const expected: string[] = [];

  const cursor = new Date(`${startDate}T00:00:00Z`);
  const endLimit = new Date(`${endDate}T00:00:00Z`);
  let safety = 0;
  while (cursor <= endLimit && safety < 25) {
    safety++;
    const sessionDate = cursor.toISOString().slice(0, 10);
    if (isNseTradingDay(sessionDate)) {
      for (const slot of NSE_30M_SLOTS_IST) {
        const slotStartMs = istDateTimeToUtcMs(sessionDate, slot.start);
        const slotEndMs = istDateTimeToUtcMs(sessionDate, slot.end);
        if (slotStartMs >= fromMs && slotEndMs <= toMs) {
          expected.push(new Date(slotStartMs).toISOString());
        }
      }
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return expected;
}

export interface PreDecisionRiskInput {
  candidatePrice: number | null;
  triggerLevel: number | null;
  invalidationLevel: number | null;
  mainResistance: number | null;
  referenceAtr: number | null;
  priorCompletedDailyEma21: number | null;
  params: V7SetupParams;
  enforceTriggerCeilings?: boolean;
  enforceMinRoomLeft?: boolean;
}

/**
 * Pure pre-state risk validation & ceiling calculation.
 * Compares reward/risk BEFORE rounding, enforces finite S < E < R, maxRiskPct,
 * 0.5 refATR above trigger, and 2.0 refATR above prior completed daily EMA21.
 * Fails closed when required reference data is missing under trigger ceilings.
 * NEVER moves the stop closer to make risk pass.
 */
export function computePreDecisionRisk(input: PreDecisionRiskInput): {
  risk: V7RiskCalculation;
  riskValid: boolean;
  rejectionReasons: string[];
} {
  const {
    candidatePrice: E,
    triggerLevel: trigger,
    invalidationLevel: S,
    mainResistance: R,
    referenceAtr: refAtr,
    priorCompletedDailyEma21: priorEma21,
    params,
    enforceTriggerCeilings = true,
    enforceMinRoomLeft = enforceTriggerCeilings,
  } = input;

  const tick = params.nseTickSize > 0 ? params.nseTickSize : 0.05;
  const k = params.minRewardToRisk;
  const rejectionReasons: string[] = [];

  if (
    E === null ||
    S === null ||
    R === null ||
    !Number.isFinite(E) ||
    !Number.isFinite(S) ||
    !Number.isFinite(R) ||
    E <= 0 ||
    S <= 0 ||
    R <= 0
  ) {
    rejectionReasons.push('Missing or non-finite entry, stop, or resistance price.');
    return {
      risk: {
        referenceEntry: E !== null && Number.isFinite(E) ? Number(E.toFixed(2)) : null,
        nextTrigger: trigger,
        mainResistance: R,
        invalidationLevel: S,
        riskPerShare: null,
        rewardPerShare: null,
        riskPct: null,
        roomToResistancePct: null,
        rewardToRisk: null,
        rawRewardToRisk: null,
        maxAllowedEntryPrice: null,
        atrAboveTrigger: null,
        atrAboveEma21: null,
        priorCompletedDailyEma21:
          priorEma21 !== null && Number.isFinite(priorEma21) ? Number(priorEma21.toFixed(4)) : null,
        riskValid: false,
        riskNotes: rejectionReasons,
      },
      riskValid: false,
      rejectionReasons,
    };
  }

  const riskPerShareRaw = E - S;
  const rewardPerShareRaw = R - E;
  const riskPctRaw = E > 0 ? (riskPerShareRaw / E) * 100 : Infinity;
  const roomPctRaw = E > 0 ? (rewardPerShareRaw / E) * 100 : -Infinity;
  const rawRewardToRisk =
    riskPerShareRaw > 0 && rewardPerShareRaw > 0 ? rewardPerShareRaw / riskPerShareRaw : 0;

  const atrAboveTrigger =
    trigger !== null && refAtr !== null && refAtr > 0 ? (E - trigger) / refAtr : null;
  const atrAboveEma21 =
    priorEma21 !== null && refAtr !== null && refAtr > 0 ? (E - priorEma21) / refAtr : null;

  // Compute exact maximum allowed entry price from ALL ceilings and round DOWN to tick
  const ceilings: number[] = [];
  if (R > S && k > 0) {
    // (R - E) / (E - S) >= k  ==>  E <= (R + k * S) / (1 + k)
    ceilings.push((R + k * S) / (1 + k));
  }
  if (params.maxRiskPct > 0 && params.maxRiskPct < 100) {
    // (E - S) / E <= maxRiskPct/100  ==>  E <= S / (1 - maxRiskPct/100)
    ceilings.push(S / (1 - params.maxRiskPct / 100));
  }
  if (enforceTriggerCeilings && trigger !== null && refAtr !== null && refAtr > 0) {
    ceilings.push(trigger + params.triggerMaxAtrAboveTrigger * refAtr);
  }
  if (enforceTriggerCeilings && priorEma21 !== null && refAtr !== null && refAtr > 0) {
    ceilings.push(priorEma21 + params.triggerMaxAtrAboveEma21 * refAtr);
  }
  if (enforceTriggerCeilings && params.triggerMinRoomLeftPct > 0) {
    ceilings.push(R / (1 + params.triggerMinRoomLeftPct / 100));
  }
  ceilings.push(R - tick);

  const rawMaxAllowed = ceilings.length > 0 ? Math.min(...ceilings) : null;
  const maxAllowedEntryPrice =
    rawMaxAllowed !== null && Number.isFinite(rawMaxAllowed) && rawMaxAllowed > 0
      ? roundDownToTick(rawMaxAllowed, tick)
      : null;

  // Strict pre-rounding validation
  if (!(S < E)) {
    rejectionReasons.push(`Entry (₹${E.toFixed(2)}) must be strictly above invalidation (₹${S.toFixed(2)}).`);
  }
  if (!(E < R)) {
    rejectionReasons.push(`Entry (₹${E.toFixed(2)}) must be strictly below resistance (₹${R.toFixed(2)}).`);
  }
  if (riskPerShareRaw <= 0) {
    rejectionReasons.push('Risk per share must be strictly positive.');
  }
  if (rewardPerShareRaw <= 0) {
    rejectionReasons.push('Reward to overhead resistance must be strictly positive.');
  }
  // Compare raw unrounded ratio against configured minimum k (never let rounding turn 1.496 into 1.50)
  if (rawRewardToRisk < k - 1e-12) {
    rejectionReasons.push(
      `Reward/risk ${rawRewardToRisk.toFixed(4)}x is below minimum ${k.toFixed(2)}x (risk ₹${riskPerShareRaw.toFixed(2)}, reward ₹${rewardPerShareRaw.toFixed(2)}).`
    );
  }
  if (riskPctRaw > params.maxRiskPct + 1e-9) {
    rejectionReasons.push(
      `Risk ${riskPctRaw.toFixed(2)}% exceeds configured maximum ${params.maxRiskPct.toFixed(2)}%.`
    );
  }
  if (enforceMinRoomLeft && roomPctRaw < params.triggerMinRoomLeftPct - 1e-9) {
    rejectionReasons.push(
      `Remaining room to resistance (${roomPctRaw.toFixed(2)}%) is below minimum ${params.triggerMinRoomLeftPct.toFixed(2)}%.`
    );
  }
  if (enforceTriggerCeilings) {
    if (trigger === null || !Number.isFinite(trigger) || trigger <= 0) {
      rejectionReasons.push('Missing or invalid trigger level — failing closed on entry ceiling check.');
    }
    if (refAtr === null || !Number.isFinite(refAtr) || refAtr <= 0) {
      rejectionReasons.push('Missing or invalid reference ATR — failing closed on entry ceiling check.');
    }
    if (priorEma21 === null || !Number.isFinite(priorEma21) || priorEma21 <= 0) {
      rejectionReasons.push('Missing or invalid prior completed daily EMA21 — failing closed on entry ceiling check.');
    }
    if (
      trigger !== null &&
      refAtr !== null &&
      refAtr > 0 &&
      E > trigger + params.triggerMaxAtrAboveTrigger * refAtr + 1e-6
    ) {
      rejectionReasons.push(
        `Entry is ${((E - trigger) / refAtr).toFixed(2)} ATR above trigger (max ${params.triggerMaxAtrAboveTrigger.toFixed(2)} ATR).`
      );
    }
    if (
      priorEma21 !== null &&
      refAtr !== null &&
      refAtr > 0 &&
      E > priorEma21 + params.triggerMaxAtrAboveEma21 * refAtr + 1e-6
    ) {
      rejectionReasons.push(
        `Entry is ${((E - priorEma21) / refAtr).toFixed(2)} ATR above prior completed daily EMA21 (max ${params.triggerMaxAtrAboveEma21.toFixed(2)} ATR).`
      );
    }
  }

  const riskValid = rejectionReasons.length === 0;
  return {
    risk: {
      referenceEntry: Number(E.toFixed(2)),
      nextTrigger: trigger,
      mainResistance: Number(R.toFixed(2)),
      invalidationLevel: Number(S.toFixed(2)),
      riskPerShare: riskPerShareRaw > 0 ? Number(riskPerShareRaw.toFixed(2)) : null,
      rewardPerShare: rewardPerShareRaw > 0 ? Number(rewardPerShareRaw.toFixed(2)) : null,
      riskPct: Number.isFinite(riskPctRaw) ? Number(riskPctRaw.toFixed(2)) : null,
      roomToResistancePct: Number.isFinite(roomPctRaw) ? Number(roomPctRaw.toFixed(2)) : null,
      rewardToRisk: Number.isFinite(rawRewardToRisk) ? Number(rawRewardToRisk.toFixed(2)) : null,
      rawRewardToRisk: Number.isFinite(rawRewardToRisk) ? rawRewardToRisk : null,
      maxAllowedEntryPrice,
      atrAboveTrigger: atrAboveTrigger !== null ? Number(atrAboveTrigger.toFixed(3)) : null,
      atrAboveEma21: atrAboveEma21 !== null ? Number(atrAboveEma21.toFixed(3)) : null,
      priorCompletedDailyEma21:
        priorEma21 !== null && Number.isFinite(priorEma21) ? Number(priorEma21.toFixed(4)) : null,
      riskValid,
      riskNotes: rejectionReasons,
    },
    riskValid,
    rejectionReasons,
  };
}

/**
 * Delivery-time revalidation gate.
 * Revalidates a live entry candidate against a current quote (when available), expiry,
 * resistance gap, invalidation breach, maxAllowedEntryPrice, and delivery latency.
 */
export function revalidateEntryAtDelivery(args: {
  evaluation: V7SymbolEvaluation;
  currentQuotePrice?: number | null;
  now: Date;
  maxDeliveryLagMs?: number;
  params?: Partial<V7SetupParams>;
}): { allowed: boolean; reasons: string[] } {
  const params = { ...getDefaultV7SetupParams(), ...(args.params ?? {}) };
  const reasons: string[] = [];
  const { evaluation, currentQuotePrice, now } = args;
  const maxLagMs = args.maxDeliveryLagMs ?? 15 * 60_000;

  if (evaluation.status !== 'EARLY_ENTRY') {
    reasons.push(`Status is ${evaluation.status}, not EARLY_ENTRY.`);
  }
  if (!evaluation.risk.riskValid) {
    reasons.push('Risk check is not valid.');
  }
  if (!evaluation.eligibility.triggerEligible || evaluation.eligibility.isCachedSnapshot) {
    reasons.push('Snapshot is cached, delayed, stale, or incomplete.');
  }
  if (!evaluation.activePlan || evaluation.activePlan.status !== 'TRIGGERED') {
    reasons.push('No live TRIGGERED setup plan attached.');
  } else {
    if (evaluation.activePlan.watchOnlyIncomplete) {
      reasons.push('Setup plan is watch-only incomplete (daily placeholder trigger).');
    }
    const armingMs = evaluation.activePlan.armingTime ? Date.parse(evaluation.activePlan.armingTime) : NaN;
    if (!Number.isFinite(armingMs)) {
      reasons.push('Setup plan lacks a valid armingTime.');
    }
    const ist = getIstNowAt(now);
    if (ist.date > evaluation.activePlan.expiresAfterSession) {
      reasons.push('Setup plan expired before delivery.');
    }
    if (evaluation.activePlan.triggeredAt) {
      const lagMs = now.getTime() - Date.parse(evaluation.activePlan.triggeredAt);
      if (Number.isFinite(lagMs) && lagMs > maxLagMs) {
        reasons.push(`Delivery lag (${Math.round(lagMs / 60_000)}m) exceeded maximum threshold.`);
      }
    }
    if (currentQuotePrice !== null && currentQuotePrice !== undefined) {
      if (!Number.isFinite(currentQuotePrice) || currentQuotePrice <= 0) {
        reasons.push('Current quote is invalid.');
      } else {
        if (tickLte(currentQuotePrice, evaluation.activePlan.invalidationLevel)) {
          reasons.push(
            `Current quote (₹${currentQuotePrice.toFixed(2)}) breached invalidation ₹${evaluation.activePlan.invalidationLevel.toFixed(2)}.`
          );
        }
        if (tickGte(currentQuotePrice, evaluation.activePlan.mainPivot)) {
          reasons.push(
            `Current quote (₹${currentQuotePrice.toFixed(2)}) already gapped/reached resistance ₹${evaluation.activePlan.mainPivot.toFixed(2)}.`
          );
        }
        if (
          evaluation.risk.maxAllowedEntryPrice !== null &&
          evaluation.risk.maxAllowedEntryPrice !== undefined &&
          tickGt(currentQuotePrice, evaluation.risk.maxAllowedEntryPrice)
        ) {
          reasons.push(
            `Current quote (₹${currentQuotePrice.toFixed(2)}) exceeds max allowed entry ₹${evaluation.risk.maxAllowedEntryPrice.toFixed(2)}.`
          );
        }
        const quoteRisk = computePreDecisionRisk({
          candidatePrice: currentQuotePrice,
          triggerLevel: evaluation.activePlan.nextTriggerLevel,
          invalidationLevel: evaluation.activePlan.invalidationLevel,
          mainResistance: evaluation.activePlan.mainPivot,
          referenceAtr: evaluation.activePlan.referenceAtr ?? null,
          priorCompletedDailyEma21: evaluation.risk.priorCompletedDailyEma21 ?? null,
          params,
          enforceTriggerCeilings: true,
        });
        if (!quoteRisk.riskValid) {
          reasons.push(...quoteRisk.rejectionReasons);
        }
      }
    }
  }

  return { allowed: reasons.length === 0, reasons };
}

function buildStableSetupId(args: {
  instrumentId: string;
  setupType: 'TIGHT_BASE' | 'PULLBACK' | 'RETEST';
  pivotSource: string;
  mainPivot: number;
  pivotOrigin: string | null;
}): string {
  const originTag = args.pivotOrigin ? args.pivotOrigin.slice(0, 10) : 'STRUCT';
  return `${args.instrumentId}:${args.setupType}:${args.pivotSource}:${args.mainPivot.toFixed(2)}:${originTag}`;
}

function resolveMainPivot(args: {
  currentPrice: number;
  oatPivot: number | null;
  oatPivotOrigin: string | null;
  oatPivotConf: string | null;
  vcpPivot: number | null;
  zones2h: StructuralZone[];
  zones1d: StructuralZone[];
  zones1w: StructuralZone[];
  nowIso: string;
  params: V7SetupParams;
}): V7PivotResolution {
  const {
    currentPrice,
    oatPivot,
    oatPivotOrigin,
    oatPivotConf,
    vcpPivot,
    zones2h,
    zones1d,
    zones1w,
    nowIso,
    params,
  } = args;

  const confirmedResistance = (zones: StructuralZone[], source: V7PivotResolution['pivotSource']) =>
    zones
      .filter(
        (z) =>
          z.zoneType === 'RESISTANCE' &&
          !z.invalidated &&
          !z.brokenOut &&
          z.priceLevel > currentPrice * 1.001 &&
          z.confirmationTimestamp <= nowIso
      )
      .sort((a, b) => a.priceLevel - b.priceLevel)
      .map((z) => ({
        price: z.priceLevel,
        source,
        originDate: z.originTimestamp,
        confDate: z.confirmationTimestamp,
      }));

  const candidates: Array<{
    price: number;
    source: V7PivotResolution['pivotSource'];
    originDate: string | null;
    confDate: string | null;
  }> = [];

  if (oatPivot && oatPivot > currentPrice * 1.001) {
    if (!oatPivotConf || oatPivotConf <= nowIso) {
      candidates.push({
        price: oatPivot,
        source: 'OAT_BASE_HIGH',
        originDate: oatPivotOrigin,
        confDate: oatPivotConf,
      });
    }
  }
  if (vcpPivot && vcpPivot > currentPrice * 1.001) {
    candidates.push({
      price: vcpPivot,
      source: 'VCP_PIVOT',
      originDate: null,
      confDate: null,
    });
  }

  const r2h = confirmedResistance(zones2h, 'LUXALGO_2H')[0];
  const r1d = confirmedResistance(zones1d, 'LUXALGO_1D')[0];
  const r1w = confirmedResistance(zones1w, 'LUXALGO_1W')[0];
  if (r2h) candidates.push(r2h);
  if (r1d) candidates.push(r1d);
  if (r1w) candidates.push(r1w);

  if (candidates.length === 0) {
    return {
      mainPivot: null,
      pivotSource: 'NONE',
      pivotSourceDate: null,
      pivotConfirmationDate: null,
      nearestOverheadBarrier: null,
      nearestOverheadSource: null,
      nativeOatPivot: oatPivot,
      nativeVcpPivot: vcpPivot,
      hasUnresolvedConflict: false,
      conflictDetail: null,
    };
  }

  const sortedByPrice = [...candidates].sort((a, b) => a.price - b.price);
  const nearest = sortedByPrice[0];

  let chosen = r2h ?? r1d ?? candidates.find((c) => c.source === 'OAT_BASE_HIGH') ?? nearest;
  if (r1d && r2h && r1d.price < r2h.price) {
    chosen = r1d;
  }

  let hasUnresolvedConflict = false;
  let conflictDetail: string | null = null;
  if (oatPivot && vcpPivot && oatPivot > currentPrice && vcpPivot > currentPrice) {
    const spreadPct = (Math.abs(oatPivot - vcpPivot) / Math.min(oatPivot, vcpPivot)) * 100;
    if (spreadPct > params.pivotConflictThresholdPct * 2.5) {
      hasUnresolvedConflict = true;
      conflictDetail = `OAT pivot (₹${oatPivot.toFixed(2)}) and VCP pivot (₹${vcpPivot.toFixed(2)}) diverge by ${spreadPct.toFixed(1)}%.`;
    }
  }

  return {
    mainPivot: roundUpToTick(chosen.price, params.nseTickSize),
    pivotSource: chosen.source,
    pivotSourceDate: chosen.originDate,
    pivotConfirmationDate: chosen.confDate,
    nearestOverheadBarrier: roundUpToTick(nearest.price, params.nseTickSize),
    nearestOverheadSource: nearest.source,
    nativeOatPivot: oatPivot,
    nativeVcpPivot: vcpPivot,
    hasUnresolvedConflict,
    conflictDetail,
  };
}

function findConfirmedSupportLevels(args: {
  currentPrice: number;
  zones2h: StructuralZone[];
  zones1d: StructuralZone[];
  ema10: number | null;
  ema21: number | null;
  sma50: number | null;
  nowIso: string;
}): {
  confirmedStructural: { level: number; source: string } | null;
  priorSwingLow: number | null;
  ema10: number | null;
  ema21: number | null;
} {
  const confirmed = [...args.zones2h, ...args.zones1d]
    .filter(
      (z) =>
        z.zoneType === 'SUPPORT' &&
        !z.invalidated &&
        z.priceLevel < args.currentPrice * 0.999 &&
        z.confirmationTimestamp <= args.nowIso
    )
    .sort((a, b) => b.priceLevel - a.priceLevel);

  const confirmedStructural =
    confirmed.length > 0
      ? {
          level: confirmed[0].priceLevel,
          source: `LUXALGO_${confirmed[0].timeframe.toUpperCase()}_SUPPORT`,
        }
      : null;

  return {
    confirmedStructural,
    priorSwingLow: confirmedStructural?.level ?? null,
    ema10: args.ema10,
    ema21: args.ema21,
  };
}

function computeSignalAgeLabel(signalTime: string | null, now: Date): string | null {
  if (!signalTime) return null;
  const ms = now.getTime() - new Date(signalTime).getTime();
  if (!Number.isFinite(ms) || ms < 0) return 'Just now';
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${Math.max(1, mins)}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

export function evaluateV7Symbol(input: EvaluateV7SymbolInput): V7SymbolEvaluation {
  const params: V7SetupParams = {
    ...getDefaultV7SetupParams(),
    ...(input.params ?? {}),
  };
  const tick = params.nseTickSize > 0 ? params.nseTickSize : 0.05;
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const ist = getIstNowAt(now);
  const symbol = input.symbol.trim().toUpperCase();
  const instrumentId = input.instrumentId || `NSE:${symbol}`;
  const benchmarkSymbol = input.benchmarkSymbol ?? V7_CONFIG.operationalBenchmark;
  const isCached = Boolean(input.isCachedSnapshot);
  const isReplay = Boolean(input.isReplayMode);
  const isHydration = Boolean(input.isHistoricalHydration);
  const configVersion = input.configVersion ?? 1;
  const recipient = input.recipient ?? 'default';

  // 1. Strict causal candle filtering (no lookahead, excludes nonfinal & future-available bars)
  const { daily, intraday30m, benchmark, excludedNonFinal30m, excludedFutureAvailable30m } =
    filterCausalCandles({
      candles1d: input.candles1d,
      candles30m: input.candles30m,
      benchmarkDaily: input.benchmarkDaily,
      now,
      enforceAvailabilityTimestamps: input.enforceAvailabilityTimestamps,
    });

  // 2. Canonical MTF aggregation using the SAME injected `now` clock (zero machine-clock leakage)
  const weekly = aggregateDailyToWeekly(daily, { now, excludeIncompleteCurrentWeek: true });
  const benchWeekly = aggregateBenchmarkDailyToWeekly(benchmark, {
    now,
    excludeIncompleteCurrentWeek: true,
  });
  const agg2h = aggregate30mToNse2h(intraday30m, { nowMs });
  const candles2h = agg2h.candles;

  // 3. Per-timeframe coverage diagnostics & eligibility (Watch vs Trigger separated)
  const eligibility = evaluateV7Eligibility({
    symbol,
    instrumentId,
    candles1d: daily,
    candles1w: weekly,
    candles2h,
    candles30m: intraday30m,
    benchmarkDaily: benchmark,
    benchmarkWeekly: benchWeekly,
    now,
    isCachedSnapshot: isCached,
    isReplayMode: isReplay,
    isHistoricalHydration: isHydration,
    listingDate: input.listingDate ?? null,
    excludedNonFinal30m,
    excludedFutureAvailable30m,
    syncMeta: input.syncMeta,
  });

  // 4. Separated daily vs intraday 30M price snapshot
  const price = buildSeparatedPriceSnapshot({
    candles1d: daily,
    candles30m: intraday30m,
    params,
  });

  // 5. Evaluate the 6 preserved source indicators on their native timeframes
  const mrsOut = evaluateMansfieldRsV6(weekly, benchWeekly, {
    benchmarkSymbol,
    smoothingLength: 52,
    timeframe: '1w',
    mode: 'EXACT_SOURCE',
  });
  const dspOut = evaluateDailySwingProV6(daily, {
    timeframe: '1d',
    mode: 'EXACT_SOURCE',
    deliveryOnly: true,
  });
  const oatOut = evaluateOatMinervini(
    daily,
    benchmark,
    { ...DEFAULT_OAT_PARAMS, benchmarkSymbol },
    { mode: 'EXACT_SOURCE', expectedTimeframe: '1d' }
  );
  const vcpOut = evaluateVcpMinerviniV6(daily, {
    timeframe: '1d',
    mode: 'EXACT_SOURCE',
  });
  const sr2hOut = evaluateLuxAlgoSR(candles2h, DEFAULT_LUXALGO_SR_PARAMS, {
    mode: 'ENHANCED_MULTI_TIMEFRAME',
    expectedTimeframe: '2h',
  });
  const sr1dOut = evaluateLuxAlgoSR(daily, DEFAULT_LUXALGO_SR_PARAMS, {
    mode: 'ENHANCED_MULTI_TIMEFRAME',
    expectedTimeframe: '1d',
  });
  const sr1wOut = evaluateLuxAlgoSR(weekly, DEFAULT_LUXALGO_SR_PARAMS, {
    mode: 'ENHANCED_MULTI_TIMEFRAME',
    expectedTimeframe: '1w',
  });
  const ce2hOut = evaluateChandelierExitV6(candles2h, {
    timeframe: '2h',
    mode: 'EXACT_SOURCE',
  });

  const rawModules = {
    mrs: mrsOut.result,
    dsp: dspOut.result,
    oat: oatOut.result,
    vcp: vcpOut.result,
    sr2h: sr2hOut.result,
    sr1d: sr1dOut.result,
    sr1w: sr1wOut.result,
    ce2h: ce2hOut.result,
  };

  const structuralZones: StructuralZone[] = [...sr2hOut.zones, ...sr1dOut.zones, ...sr1wOut.zones];

  const currentPrice = price.displayPrice ?? 0;
  const oatTrendCount = Number(rawModules.oat.metrics.trendScore ?? 0);
  const oatPhase = String(rawModules.oat.metrics.phase ?? rawModules.oat.setupState ?? '');
  const oatBreakoutEvent = Boolean(rawModules.oat.metrics.breakoutEvent);
  const oatEma50ExtPct = Number(rawModules.oat.metrics.ema50ExtensionPct ?? 0);
  const oatRange10Pct = Number(rawModules.oat.metrics.range10Pct ?? 99);
  const oatVolDryUp = Number(rawModules.oat.metrics.volDryUpRatio ?? 99);
  const oatPivotRaw =
    typeof rawModules.oat.metrics.pivotPrice === 'number'
      ? Number(rawModules.oat.metrics.pivotPrice)
      : null;

  const vcpBreakoutNow = Boolean(rawModules.vcp.metrics.breakoutNow);
  const vcpInBreakout = Boolean(rawModules.vcp.metrics.inBreakout);
  const vcpPivotRaw =
    typeof rawModules.vcp.metrics.pivotResistance === 'number'
      ? Number(rawModules.vcp.metrics.pivotResistance)
      : null;
  const vcpActive = Boolean(rawModules.vcp.metrics.vcpActive || rawModules.vcp.metrics.vcpPotential);

  const mrsVal =
    typeof rawModules.mrs.metrics.mansfieldRs === 'number' && rawModules.mrs.isValid
      ? Number(rawModules.mrs.metrics.mansfieldRs)
      : null;
  const mrsSlope =
    typeof rawModules.mrs.metrics.slope1 === 'number' && rawModules.mrs.isValid
      ? Number(rawModules.mrs.metrics.slope1)
      : null;

  const dspBullTrend = Boolean(rawModules.dsp.metrics.bullTrend);
  const dspBearTrend = Boolean(rawModules.dsp.metrics.bearTrend);
  const dspAtr14 =
    typeof rawModules.dsp.metrics.atr14 === 'number' ? Number(rawModules.dsp.metrics.atr14) : null;
  const dspAtrPct =
    typeof rawModules.dsp.metrics.atrPct === 'number' ? Number(rawModules.dsp.metrics.atrPct) : null;

  const ce2hValid = rawModules.ce2h.isValid;
  const ce2hBullish = ce2hValid && rawModules.ce2h.trendState === 'BULLISH';
  const ce2hBearish = ce2hValid && rawModules.ce2h.trendState === 'BEARISH';
  const ce2hLongStop =
    ce2hValid && typeof rawModules.ce2h.metrics.longStop === 'number'
      ? Number(rawModules.ce2h.metrics.longStop)
      : null;

  // Daily technical series computed deterministically on completed daily bars
  const dCloses = daily.map((c) => c.close);
  const dHighs = daily.map((c) => c.high);
  const dLows = daily.map((c) => c.low);
  const dVols = daily.map((c) => c.volume);
  const dAtr14Series = daily.length > 0 ? atr(dHighs, dLows, dCloses, 14) : [];
  const dEma10Series = daily.length > 0 ? ema(dCloses, 10) : [];
  const dEma21Series = daily.length > 0 ? ema(dCloses, 21) : [];
  const dSma50Series = daily.length > 0 ? sma(dCloses, 50) : [];
  const dSma200Series = daily.length > 0 ? sma(dCloses, 200) : [];
  const lastDIdx = daily.length - 1;

  const lastDailyClose = lastDIdx >= 0 ? dCloses[lastDIdx] : null;
  const refAtr14: number =
    dspAtr14 ??
    (lastDIdx >= 0 && typeof dAtr14Series[lastDIdx] === 'number' && Number.isFinite(dAtr14Series[lastDIdx])
      ? Number(dAtr14Series[lastDIdx])
      : currentPrice > 0
        ? currentPrice * 0.02
        : 0);
  const curEma10 =
    lastDIdx >= 0 && typeof dEma10Series[lastDIdx] === 'number' && Number.isFinite(dEma10Series[lastDIdx])
      ? Number(dEma10Series[lastDIdx])
      : null;
  const curEma21 =
    lastDIdx >= 0 && typeof dEma21Series[lastDIdx] === 'number' && Number.isFinite(dEma21Series[lastDIdx])
      ? Number(dEma21Series[lastDIdx])
      : null;
  const ema21FiveAgo =
    lastDIdx >= 5 &&
    typeof dEma21Series[lastDIdx - 5] === 'number' &&
    Number.isFinite(dEma21Series[lastDIdx - 5])
      ? Number(dEma21Series[lastDIdx - 5])
      : null;
  const curSma50 =
    lastDIdx >= 0 && typeof dSma50Series[lastDIdx] === 'number' && Number.isFinite(dSma50Series[lastDIdx])
      ? Number(dSma50Series[lastDIdx])
      : null;
  const curSma200 =
    lastDIdx >= 0 && typeof dSma200Series[lastDIdx] === 'number' && Number.isFinite(dSma200Series[lastDIdx])
      ? Number(dSma200Series[lastDIdx])
      : null;

  // Prior completed daily EMA21 relative to the latest 30M session
  const latest30m = intraday30m.length > 0 ? intraday30m[intraday30m.length - 1] : null;
  let priorCompletedDailyEma21: number | null = curEma21;
  if (latest30m && lastDIdx >= 1 && daily[lastDIdx].sessionDate >= latest30m.sessionDate) {
    const prevVal = dEma21Series[lastDIdx - 1];
    if (typeof prevVal === 'number' && Number.isFinite(prevVal)) {
      priorCompletedDailyEma21 = prevVal;
    }
  }

  const reasons: string[] = [];
  const blockers: string[] = [...eligibility.blockingReasons];
  const events: V7ImmutableEvent[] = [];
  const alertCandidates: V7AlertCandidate[] = [];

  // 6. Independent Position Exit Evaluation & Authoritative Trailing Stop
  // Decoupled from new-entry filters so missing entry-only inputs NEVER disable valid exit monitoring!
  const position = input.existingPosition
    ? {
        ...input.existingPosition,
        isSimulation: Boolean(input.existingPosition.isSimulation),
        trailingStopEffectiveAt: input.existingPosition.trailingStopEffectiveAt ?? null,
      }
    : null;

  let positionExitSignal: V7SymbolEvaluation['positionExitSignal'] = null;
  if (
    position &&
    (position.status === 'ACTIVE_POSITION' ||
      position.status === 'HOLD' ||
      position.status === 'REDUCE')
  ) {
    const prevEffectiveStop =
      position.trailingStop !== null && Number.isFinite(position.trailingStop)
        ? position.trailingStop
        : position.initialStop !== null && Number.isFinite(position.initialStop)
          ? position.initialStop
          : null;
    const stopEffectiveCutoffMs = Date.parse(
      position.trailingStopEffectiveAt ??
        position.lastEvaluationTime ??
        position.assumedExecutionTime ??
        position.entrySignalTime ??
        '1970-01-01T00:00:00Z'
    );

    let shouldExit = false;
    let exitReason: string | null = null;
    let exitMonitoringWarning: string | null = null;

    if (!ce2hValid && currentPrice <= 0) {
      exitMonitoringWarning =
        'Exit monitoring degraded: 2H Chandelier Exit and latest price are unavailable — do not assume a safe hold.';
    } else if (!ce2hValid) {
      exitMonitoringWarning =
        '2H Chandelier Exit data unavailable — monitoring fixed stop only; verify live price independently.';
    }

    // Check previously effective stop against ALL intervening completed bars (lows & gaps) BEFORE advancing!
    if (prevEffectiveStop !== null) {
      const intervening30m = intraday30m.filter((b) => getCandleEndMs(b) > stopEffectiveCutoffMs);
      for (const b of intervening30m) {
        if (tickLte(b.open, prevEffectiveStop)) {
          shouldExit = true;
          exitReason = `Gap open (₹${b.open.toFixed(2)} at ${b.candleStart}) breached effective stop ₹${prevEffectiveStop.toFixed(2)}.`;
          break;
        }
        if (tickLte(b.low, prevEffectiveStop)) {
          shouldExit = true;
          exitReason = `Intraday low (₹${b.low.toFixed(2)} at ${b.candleStart}) breached effective stop ₹${prevEffectiveStop.toFixed(2)}.`;
          break;
        }
      }
      if (!shouldExit && intervening30m.length === 0 && currentPrice > 0 && tickLte(currentPrice, prevEffectiveStop)) {
        shouldExit = true;
        exitReason = `Price (₹${currentPrice.toFixed(2)}) breached effective stop ₹${prevEffectiveStop.toFixed(2)}.`;
      }
    }

    if (!shouldExit && ce2hBearish && ce2hValid) {
      shouldExit = true;
      exitReason = '2H Chandelier Exit turned bearish while tracking open position.';
    }

    // Prospective monotonic trailing stop ratchet (can tighten upward, NEVER lower!)
    let authoritativeStop = prevEffectiveStop;
    let stopRaisedTo: number | null = null;
    let stopEffectiveAt: string | null = position.trailingStopEffectiveAt ?? null;
    if (
      !shouldExit &&
      ce2hValid &&
      ce2hBullish &&
      ce2hLongStop !== null &&
      Number.isFinite(ce2hLongStop) &&
      ce2hLongStop > 0
    ) {
      const candidateStop = roundDownToTick(ce2hLongStop, tick);
      if (authoritativeStop === null || tickGt(candidateStop, authoritativeStop)) {
        authoritativeStop = candidateStop;
        stopRaisedTo = candidateStop;
        const latest2h = candles2h[candles2h.length - 1];
        stopEffectiveAt = latest2h?.candleEnd ?? nowIso;
        events.push({
          eventKey: `POS_STOP:${position.id}:${candidateStop.toFixed(2)}`,
          symbol,
          eventType: 'POSITION_STOP_RAISED',
          eventTime: stopEffectiveAt,
          sessionDate: ist.date,
          candleTimestamp: latest2h?.candleStart ?? null,
          price: candidateStop,
          summary: `Authoritative trailing stop raised prospectively from ₹${prevEffectiveStop?.toFixed(2) ?? '—'} to ₹${candidateStop.toFixed(2)} via confirmed 2H CE.`,
          details: {
            positionId: position.id,
            previousStop: prevEffectiveStop,
            newStop: candidateStop,
            effectiveAt: stopEffectiveAt,
          },
        });
      }
    }

    positionExitSignal = {
      shouldExit,
      reason: exitReason,
      trailingStop: authoritativeStop,
      previousEffectiveStop: prevEffectiveStop,
      stopRaisedTo,
      stopEffectiveAt,
      exitMonitoringWarning,
    };
  }

  // 7. Pivot Resolution (strictly confirmed at <= nowIso)
  const pivotResolution =
    currentPrice > 0
      ? resolveMainPivot({
          currentPrice,
          oatPivot: oatPivotRaw,
          oatPivotOrigin:
            typeof rawModules.oat.metrics.pivotOriginTimestamp === 'string'
              ? String(rawModules.oat.metrics.pivotOriginTimestamp)
              : null,
          oatPivotConf:
            typeof rawModules.oat.metrics.pivotConfirmationTimestamp === 'string'
              ? String(rawModules.oat.metrics.pivotConfirmationTimestamp)
              : null,
          vcpPivot: vcpPivotRaw,
          zones2h: sr2hOut.zones,
          zones1d: sr1dOut.zones,
          zones1w: sr1wOut.zones,
          nowIso,
          params,
        })
      : {
          mainPivot: null,
          pivotSource: 'NONE' as const,
          pivotSourceDate: null,
          pivotConfirmationDate: null,
          nearestOverheadBarrier: null,
          nearestOverheadSource: null,
          nativeOatPivot: oatPivotRaw,
          nativeVcpPivot: vcpPivotRaw,
          hasUnresolvedConflict: false,
          conflictDetail: null,
        };

  // 8. Trend Strength Score (V7.1: 50 OAT/8 + 20 daily trend + 15 weekly RS + 15 2H structure = 100)
  const dailyTrendAligned =
    lastDailyClose !== null &&
    curSma50 !== null &&
    curSma200 !== null &&
    curEma10 !== null &&
    curEma21 !== null &&
    lastDailyClose > curSma50 &&
    lastDailyClose > curSma200 &&
    curEma10 > curEma21 &&
    (ema21FiveAgo === null || curEma21 > ema21FiveAgo);

  const trendComponents: V7ScoreBreakdown['trendComponents'] = [
    {
      label: 'OAT Trend Template (50)',
      score: Number(((Math.min(8, Math.max(0, oatTrendCount)) / 8) * 50).toFixed(1)),
      max: 50,
      detail: `${oatTrendCount}/8 OAT Minervini v5 trend rules`,
      unknown: !rawModules.oat.isValid,
    },
    {
      label: 'Daily Trend Alignment (20)',
      score: dailyTrendAligned || dspBullTrend ? 20 : 0,
      max: 20,
      detail: dailyTrendAligned
        ? 'Close > SMA50 & SMA200, EMA10 > rising EMA21'
        : dspBullTrend
          ? 'DSP bullish daily trend'
          : rawModules.dsp.shortLabel,
      unknown: !rawModules.dsp.isValid,
    },
    {
      label: 'Weekly Mansfield RS (15)',
      score: mrsVal !== null && mrsVal > 0 ? 15 : 0,
      max: 15,
      detail:
        mrsVal !== null
          ? `MRS ${mrsVal >= 0 ? '+' : ''}${mrsVal.toFixed(2)} vs ${benchmarkSymbol}`
          : 'Unknown (weekly RS unavailable)',
      unknown: mrsVal === null,
    },
    {
      label: '2H Structure (15)',
      score: ce2hBullish ? 15 : 0,
      max: 15,
      detail: ce2hValid ? rawModules.ce2h.shortLabel : 'Unknown (2H data unavailable)',
      unknown: !ce2hValid,
    },
  ];
  const trendStrength = Number(
    Math.min(100, trendComponents.reduce((a, b) => a + b.score, 0)).toFixed(1)
  );

  // Short-circuit if not watch-eligible or no price (still honor independent position exits!)
  if (!eligibility.watchEligible || currentPrice <= 0) {
    const status: V7Status = positionExitSignal?.shouldExit
      ? 'POSITION_EXIT_ALERT'
      : position
        ? 'POSITION_HOLD'
        : 'DATA_BLOCKED';

    if (positionExitSignal?.shouldExit && !isCached && !isHydration && !isReplay) {
      alertCandidates.push({
        dedupeKey: `EXIT:${recipient}:${instrumentId}:${position?.id ?? symbol}:${ist.date}`,
        recipient,
        instrumentId,
        setupId: position?.id ?? null,
        transitionType: 'POSITION_EXIT_TRIGGERED',
        symbol,
        alertType: 'POSITION_EXIT',
        title: `${symbol} — Position Exit Alert`,
        message: positionExitSignal.reason ?? 'Tracked position exit condition triggered.',
        eventTime: nowIso,
        price: currentPrice > 0 ? currentPrice : null,
        triggerPrice: null,
        resistancePrice: null,
        invalidationPrice: positionExitSignal.trailingStop,
        isSimulated: Boolean(position?.isSimulation),
      });
    }

    return {
      symbol,
      instrumentId,
      companyName: input.companyName ?? symbol,
      exchange: input.exchange ?? 'NSE',
      sector: input.sector ?? null,
      engineVersion: V7_CONFIG.engineVersion,
      profileVersion: V7_CONFIG.profileVersion,
      configVersion,
      evaluatedAt: nowIso,
      benchmarkSymbol,
      status,
      dashboardGroup: mapStatusToGroup(status),
      setupType: 'NONE',
      setupLabel: status === 'DATA_BLOCKED' ? 'Data blocked' : 'Position active',
      triggerLabel: null,
      nextActionText:
        status === 'DATA_BLOCKED'
          ? blockers[0] ?? 'Backfill missing history in Settings'
          : positionExitSignal?.reason ??
            positionExitSignal?.exitMonitoringWarning ??
            'Monitor open position',
      signalAgeLabel: null,
      signalTimestamp: null,
      processingOutcome: status === 'DATA_BLOCKED' ? 'BLOCKED' : 'ANALYZED',
      eligibility,
      price,
      pivotResolution,
      activePlan: input.existingPlan ?? null,
      risk: {
        referenceEntry: null,
        nextTrigger: null,
        mainResistance: pivotResolution.mainPivot,
        invalidationLevel: null,
        riskPerShare: null,
        rewardPerShare: null,
        riskPct: null,
        roomToResistancePct: null,
        rewardToRisk: null,
        rawRewardToRisk: null,
        maxAllowedEntryPrice: null,
        atrAboveTrigger: null,
        atrAboveEma21: null,
        riskValid: false,
        riskNotes: blockers,
      },
      scores: {
        trendStrength,
        earlyOpportunityScore: 0,
        trendComponents,
        opportunityComponents: [],
      },
      rawModules,
      structuralZones,
      position,
      positionExitSignal,
      reasons,
      blockers,
      events,
      alertCandidates,
    };
  }

  // 9. Detect active/recent breakouts, failed breakouts, and retests BEFORE early-entry qualification
  const recent2hBreakout = sr2hOut.events.find(
    (e) => e.eventType === 'BULLISH_BREAKOUT' && e.confirmationTimestamp <= nowIso
  );
  const recent2hRetest = sr2hOut.events.find(
    (e) => e.eventType === 'BULLISH_RETEST' && e.confirmationTimestamp <= nowIso
  );
  const last1dDate = daily[daily.length - 1]?.sessionDate ?? ist.date;

  const isFreshBreakoutToday =
    oatBreakoutEvent ||
    vcpBreakoutNow ||
    (recent2hBreakout !== undefined && recent2hBreakout.confirmationTimestamp.slice(0, 10) === last1dDate);

  const isActivePersistentBreakout = oatPhase === 'BREAKOUT' || vcpInBreakout;

  const brokenResistanceZone = [...sr2hOut.zones, ...sr1dOut.zones]
    .filter((z) => z.zoneType === 'RESISTANCE' && z.brokenOut && z.confirmationTimestamp <= nowIso)
    .sort((a, b) => b.confirmationTimestamp.localeCompare(a.confirmationTimestamp))[0];

  const breakoutPivotEstimate =
    vcpPivotRaw ??
    oatPivotRaw ??
    brokenResistanceZone?.priceLevel ??
    (daily.length >= 2
      ? Math.max(...daily.slice(Math.max(0, lastDIdx - 15), lastDIdx).map((c) => c.high))
      : null);

  const priorFreshBreakoutEvent = (input.existingEvents ?? [])
    .filter((e) => e.eventType === 'FRESH_BREAKOUT' && e.symbol.toUpperCase() === symbol)
    .sort((a, b) => b.eventTime.localeCompare(a.eventTime))[0] ?? null;

  const matchingPriorBreakoutEvent = priorFreshBreakoutEvent
    ? (input.existingEvents ?? []).find(
        (e) =>
          e.eventType === 'FRESH_BREAKOUT' &&
          e.symbol.toUpperCase() === symbol &&
          e.sessionDate === last1dDate &&
          (breakoutPivotEstimate === null ||
            typeof e.details?.pivot !== 'number' ||
            Math.abs(Number(e.details.pivot) - breakoutPivotEstimate) <= Math.max(tick * 2, breakoutPivotEstimate * 0.005))
      ) ?? null
    : null;

  const intradayBarsOnBreakoutSession = intraday30m.filter((c) => c.sessionDate === last1dDate);
  let derivedBreakoutBar: MarketCandle | null = null;
  if (isFreshBreakoutToday && intradayBarsOnBreakoutSession.length > 0) {
    if (breakoutPivotEstimate !== null) {
      derivedBreakoutBar =
        intradayBarsOnBreakoutSession.find((c) => tickGt(c.close, breakoutPivotEstimate)) ??
        intradayBarsOnBreakoutSession.find((c) => tickGt(c.high, breakoutPivotEstimate)) ??
        intradayBarsOnBreakoutSession[intradayBarsOnBreakoutSession.length - 1];
    } else {
      derivedBreakoutBar = intradayBarsOnBreakoutSession[intradayBarsOnBreakoutSession.length - 1];
    }
  }

  const originalBreakoutTime: string | null = isFreshBreakoutToday
    ? matchingPriorBreakoutEvent?.eventTime ??
      (derivedBreakoutBar ? derivedBreakoutBar.candleEnd ?? derivedBreakoutBar.candleStart : null)
    : priorFreshBreakoutEvent?.eventTime ?? null;

  const originalBreakoutMs = originalBreakoutTime ? Date.parse(originalBreakoutTime) : NaN;
  const hasLaterCompleted30mAfterBreakout =
    Number.isFinite(originalBreakoutMs) &&
    latest30m !== null &&
    getCandleEndMs(latest30m) > originalBreakoutMs;

  const isFailedBreakout =
    brokenResistanceZone !== undefined &&
    !isFreshBreakoutToday &&
    currentPrice < brokenResistanceZone.priceLevel - refAtr14 * 0.25 &&
    daily.length >= 2 &&
    daily[lastDIdx - 1].close >= brokenResistanceZone.priceLevel;

  const breakoutTimeUnverified =
    isFreshBreakoutToday &&
    !Number.isFinite(originalBreakoutMs) &&
    (!eligibility.triggerEligible || intradayBarsOnBreakoutSession.length === 0);

  // 10. Manage Existing Setup Plan Chronologically (single deterministic decision BEFORE state change)
  let activePlan: V7SetupPlan | null = input.existingPlan ? { ...input.existingPlan } : null;
  let status: V7Status = 'NEUTRAL';
  let setupType: V7SetupType = 'NONE';
  let setupLabel = 'No active setup';
  let triggerLabel: string | null = null;
  let nextActionText = 'Waiting for base contraction or pullback to support';
  let signalTimestamp: string | null = null;
  let evaluatedRiskResult: ReturnType<typeof computePreDecisionRisk> | null = null;

  // Compute daily base/pullback diagnostics for both setup creation and opportunity scoring
  const atr50Low = (() => {
    const slice = dAtr14Series.slice(Math.max(0, lastDIdx - 49), lastDIdx + 1).filter(
      (v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0
    );
    return slice.length > 0 ? Math.min(...slice) : null;
  })();
  const atrCompressed =
    atr50Low !== null && refAtr14 > 0 && refAtr14 <= params.tightBaseAtrCompressionRatio * atr50Low;

  const range3Mean =
    daily.length >= 3
      ? daily.slice(-3).reduce((s, c) => s + (c.high - c.low), 0) / 3
      : null;
  const rangePrev10Mean =
    daily.length >= 13
      ? daily.slice(-13, -3).reduce((s, c) => s + (c.high - c.low), 0) / 10
      : null;
  const rangeCompressed =
    range3Mean !== null &&
    rangePrev10Mean !== null &&
    rangePrev10Mean > 0 &&
    range3Mean <= params.tightBaseRangeCompressionRatio * rangePrev10Mean;

  const vol3Mean =
    daily.length >= 3 ? dVols.slice(-3).reduce((s, v) => s + v, 0) / 3 : null;
  const volPrev20Mean =
    daily.length >= 23 ? dVols.slice(-23, -3).reduce((s, v) => s + v, 0) / 20 : null;
  const volDryUp =
    vol3Mean !== null &&
    volPrev20Mean !== null &&
    volPrev20Mean > 0 &&
    vol3Mean <= params.tightBaseMaxVolDryUpRatio * volPrev20Mean;

  const low3 = daily.length >= 3 ? Math.min(...daily.slice(-3).map((c) => c.low)) : null;
  const prevLow3 = daily.length >= 6 ? Math.min(...daily.slice(-6, -3).map((c) => c.low)) : null;
  const higherLows = low3 !== null && prevLow3 !== null && low3 > prevLow3;

  // Helper: evaluate chronological 30M path for an ACTIVE or TRIGGERED plan
  if (activePlan) {
    const planCreatedMs = Date.parse(activePlan.createdAt);
    const planRefAtr = activePlan.referenceAtr ?? refAtr14;

    if (activePlan.status === 'TRIGGERED') {
      // Preserve triggered state across restarts; detect same-bar rerun vs subsequent bar ("Triggered earlier")
      const trigStart = activePlan.triggerCandleStart;
      const barsAfterTrigger = trigStart
        ? intraday30m.filter((b) => b.candleStart > trigStart)
        : [];

      let postHitInvalidation: MarketCandle | null = null;
      let postHitPivot: MarketCandle | null = null;
      for (const b of barsAfterTrigger) {
        if (tickLte(b.low, activePlan.invalidationLevel)) {
          postHitInvalidation = b;
          break;
        }
        if (tickGte(b.high, activePlan.mainPivot) || tickGte(b.open, activePlan.mainPivot)) {
          postHitPivot = b;
          break;
        }
      }

      if (postHitInvalidation) {
        activePlan.status = 'INVALIDATED';
        activePlan.invalidationReason = `Post-trigger low (₹${postHitInvalidation.low.toFixed(2)}) breached invalidation ₹${activePlan.invalidationLevel.toFixed(2)}.`;
        status = 'INVALIDATED';
        setupType = activePlan.setupType;
        setupLabel = 'Setup invalidated';
        triggerLabel = 'Triggered earlier';
        signalTimestamp = postHitInvalidation.candleEnd ?? postHitInvalidation.candleStart;
        nextActionText = activePlan.invalidationReason;
      } else if (postHitPivot) {
        activePlan.status = 'RESISTANCE_TESTED';
        status = 'RESISTANCE_TESTED';
        setupType = activePlan.setupType;
        setupLabel = 'Resistance reached';
        triggerLabel = 'Triggered earlier';
        signalTimestamp = postHitPivot.candleEnd ?? postHitPivot.candleStart;
        nextActionText = `Reached main resistance ₹${activePlan.mainPivot.toFixed(2)} after earlier trigger.`;
      } else if (latest30m && trigStart && latest30m.candleStart === trigStart) {
        // Exact same candle rerun — verify arming invariants & risk before remaining EARLY_ENTRY
        const armingMsRerun = activePlan.armingTime ? Date.parse(activePlan.armingTime) : NaN;
        const trigStartMs = Date.parse(trigStart);
        const armingValidForRerun =
          !activePlan.watchOnlyIncomplete &&
          Number.isFinite(armingMsRerun) &&
          Number.isFinite(trigStartMs) &&
          trigStartMs >= armingMsRerun;

        const rerunRisk = computePreDecisionRisk({
          candidatePrice: activePlan.triggeredPrice ?? latest30m.close,
          triggerLevel: activePlan.nextTriggerLevel,
          invalidationLevel: activePlan.invalidationLevel,
          mainResistance: activePlan.mainPivot,
          referenceAtr: planRefAtr,
          priorCompletedDailyEma21,
          params,
          enforceTriggerCeilings: true,
        });
        evaluatedRiskResult = rerunRisk;

        if (!armingValidForRerun || !rerunRisk.riskValid || !eligibility.triggerEligible) {
          status = 'NEUTRAL';
          setupType = activePlan.setupType;
          setupLabel = 'Entry blocked on rerun';
          triggerLabel = null;
          nextActionText = !armingValidForRerun
            ? 'Blocked: setup lacks valid prior armingTime or was watch-only incomplete.'
            : rerunRisk.rejectionReasons[0] ?? 'Blocked: trigger eligibility or risk validation failed.';
          blockers.push(nextActionText);
        } else {
          status = 'EARLY_ENTRY';
          setupType = activePlan.setupType;
          setupLabel =
            activePlan.setupType === 'TIGHT_BASE'
              ? 'Tight base early reversal'
              : activePlan.setupType === 'RETEST'
                ? 'Breakout retest entry'
                : 'Pullback early reversal';
          triggerLabel = 'MarketLens early entry';
          signalTimestamp = activePlan.triggeredAt;
          nextActionText = `30M close ₹${(activePlan.triggeredPrice ?? latest30m.close).toFixed(2)} cleared trigger ₹${activePlan.nextTriggerLevel.toFixed(2)} (idempotent rerun).`;
          if (!isCached && !isHydration && !isReplay) {
            alertCandidates.push({
              dedupeKey: `EARLY:${recipient}:${instrumentId}:${activePlan.id}:EARLY_ENTRY_TRIGGERED`,
              recipient,
              instrumentId,
              setupId: activePlan.id,
              transitionType: 'EARLY_ENTRY_TRIGGERED',
              symbol,
              alertType: 'MARKETLENS_EARLY_ENTRY',
              title: `${symbol} — MarketLens early entry`,
              message: nextActionText,
              eventTime: activePlan.triggeredAt ?? nowIso,
              price: activePlan.triggeredPrice ?? latest30m.close,
              triggerPrice: activePlan.nextTriggerLevel,
              resistancePrice: activePlan.mainPivot,
              invalidationPrice: activePlan.invalidationLevel,
            });
          }
        }
      } else {
        // Subsequent bar after trigger -> "Triggered earlier", zero new entry alerts
        status = 'POST_BREAKOUT';
        setupType = activePlan.setupType;
        setupLabel = 'Triggered earlier';
        triggerLabel = 'Triggered earlier';
        signalTimestamp = activePlan.triggeredAt;
        nextActionText = `Triggered earlier at ₹${activePlan.triggeredPrice?.toFixed(2) ?? '—'} on ${activePlan.triggerCandleStart ?? activePlan.triggeredAt ?? 'prior bar'}.`;
        reasons.push(nextActionText);
      }
    } else if (activePlan.status === 'ACTIVE') {
      // V7.2 Arming invariant: reject entry if watchOnlyIncomplete=true or armingTime is absent/invalid.
      // Never guess armingTime from createdAt. If watchOnlyIncomplete and adequate 30M bars have now
      // arrived, re-arm ONCE using the last 3 completed 30M bars and record armingTime = nowIso
      // (so no already-elapsed bar can trigger an entry on the arming scan).
      const initialWatchOnly = Boolean(activePlan.watchOnlyIncomplete);
      const rawArmingMs = activePlan.armingTime ? Date.parse(activePlan.armingTime) : NaN;
      let armingMs =
        Number.isFinite(rawArmingMs) && Number.isFinite(planCreatedMs)
          ? Math.max(rawArmingMs, planCreatedMs)
          : rawArmingMs;
      let canEvaluateCrossing =
        !initialWatchOnly &&
        Number.isFinite(rawArmingMs) &&
        (!Number.isFinite(planCreatedMs) || rawArmingMs >= planCreatedMs);

      if (initialWatchOnly) {
        blockers.push(
          'Plan was created as watch-only incomplete (daily placeholder trigger); entry suppressed until validly armed on completed 30M bars.'
        );
      } else if (!Number.isFinite(rawArmingMs)) {
        blockers.push(
          'Setup plan is missing a valid armingTime — early entry suppressed (no guessed arming timestamps).'
        );
      } else if (Number.isFinite(planCreatedMs) && rawArmingMs < planCreatedMs) {
        blockers.push(
          'Setup plan armingTime precedes createdAt — early entry suppressed.'
        );
      }

      // Walk cutoff for structural lifecycle checks (expiry, invalidation, resistance touch)
      const walkStartMs = Number.isFinite(armingMs) && !initialWatchOnly ? armingMs : planCreatedMs;

      // Process EVERY completed 30M bar in ascending chronological order
      const candidateBars = intraday30m.filter((b) => {
        const bStart = Date.parse(b.candleStart);
        const bEnd = getCandleEndMs(b);
        return (
          Number.isFinite(walkStartMs) &&
          bStart >= walkStartMs &&
          bEnd > bStart &&
          bEnd <= nowMs
        );
      });

      // Detect missing intervening 30M slots between arming time and latest bar
      let hasMissingInterveningSlots = false;
      if (canEvaluateCrossing && latest30m && Number.isFinite(armingMs)) {
        const latestEndMs = getCandleEndMs(latest30m);
        const expectedStarts = listExpectedNse30mSlotStarts(armingMs, latestEndMs);
        const presentStarts = new Set(candidateBars.map((b) => b.candleStart));
        const missingStarts = expectedStarts.filter((s) => !presentStarts.has(s));
        if (missingStarts.length > 0) {
          hasMissingInterveningSlots = true;
          blockers.push(
            `Missed ${missingStarts.length} intervening 30M slot(s) since plan arming (${missingStarts[0]}). Recover missing bars before claiming first crossing.`
          );
        }
      }

      // Check expiry even if no candidate 30M bars exist yet
      if (ist.date > activePlan.expiresAfterSession && candidateBars.length === 0) {
        activePlan.status = 'EXPIRED';
        status = 'EXPIRED';
        setupType = activePlan.setupType;
        setupLabel = 'Setup expired';
        nextActionText = `Frozen setup expired after ${params.setupExpirySessions} NSE sessions.`;
        reasons.push(nextActionText);
        events.push({
          eventKey: `EXPIRED:${symbol}:${activePlan.id}`,
          symbol,
          eventType: 'SETUP_EXPIRED',
          eventTime: nowIso,
          sessionDate: ist.date,
          candleTimestamp: price.displayPriceTimestamp,
          price: currentPrice,
          summary: nextActionText,
          details: { planId: activePlan.id },
        });
      }

      // Build map of previous completed close for every bar in intraday30m
      const idxByStart = new Map<string, number>();
      intraday30m.forEach((b, idx) => idxByStart.set(b.candleStart, idx));

      let triggeredFreshOnLatest = false;
      let triggeredEarlierInWalk = false;

      for (const bar of candidateBars) {
        if (activePlan.status !== 'ACTIVE' && activePlan.status !== 'TRIGGERED') break;
        activePlan.lastProcessedBar = bar.candleStart;
        const barEndIso = bar.candleEnd ?? bar.candleStart;

        if (activePlan.status === 'ACTIVE' && bar.sessionDate > activePlan.expiresAfterSession) {
          activePlan.status = 'EXPIRED';
          status = 'EXPIRED';
          setupType = activePlan.setupType;
          setupLabel = 'Setup expired';
          signalTimestamp = barEndIso;
          nextActionText = `Frozen setup expired after ${params.setupExpirySessions} NSE sessions.`;
          reasons.push(nextActionText);
          events.push({
            eventKey: `EXPIRED:${symbol}:${activePlan.id}`,
            symbol,
            eventType: 'SETUP_EXPIRED',
            eventTime: barEndIso,
            sessionDate: bar.sessionDate,
            candleTimestamp: bar.candleStart,
            price: bar.close,
            summary: nextActionText,
            details: { planId: activePlan.id },
          });
          break;
        }

        const hitInvalidation = tickLte(bar.low, activePlan.invalidationLevel);
        const hitPivot =
          tickGte(bar.high, activePlan.mainPivot) || tickGte(bar.open, activePlan.mainPivot);

        if (hitInvalidation && hitPivot) {
          activePlan.status = 'AMBIGUOUS';
          activePlan.isAmbiguous = true;
          activePlan.invalidationReason = `Same-bar ambiguity on ${bar.candleStart}: low ₹${bar.low.toFixed(2)} touched invalidation ₹${activePlan.invalidationLevel.toFixed(2)} AND high ₹${bar.high.toFixed(2)} touched main pivot ₹${activePlan.mainPivot.toFixed(2)}.`;
          status = 'INVALIDATED';
          setupType = activePlan.setupType;
          setupLabel = 'Ambiguous bar (suppressed)';
          signalTimestamp = barEndIso;
          nextActionText = activePlan.invalidationReason;
          reasons.push(activePlan.invalidationReason);
          blockers.push(activePlan.invalidationReason);
          events.push({
            eventKey: `AMBIG:${symbol}:${activePlan.id}:${bar.candleStart}`,
            symbol,
            eventType: 'SETUP_AMBIGUOUS',
            eventTime: barEndIso,
            sessionDate: bar.sessionDate,
            candleTimestamp: bar.candleStart,
            price: bar.close,
            summary: activePlan.invalidationReason,
            details: {
              planId: activePlan.id,
              barLow: bar.low,
              barHigh: bar.high,
              invalidation: activePlan.invalidationLevel,
              mainPivot: activePlan.mainPivot,
            },
          });
          break;
        }

        if (hitInvalidation) {
          activePlan.status = 'INVALIDATED';
          activePlan.invalidationReason = `Low (₹${bar.low.toFixed(2)}) breached invalidation ₹${activePlan.invalidationLevel.toFixed(2)} on ${bar.candleStart}.`;
          status = 'INVALIDATED';
          setupType = activePlan.setupType;
          setupLabel = 'Setup invalidated';
          signalTimestamp = barEndIso;
          nextActionText = activePlan.invalidationReason;
          reasons.push(activePlan.invalidationReason);
          events.push({
            eventKey: `INV:${symbol}:${activePlan.id}`,
            symbol,
            eventType: 'SETUP_INVALIDATED',
            eventTime: barEndIso,
            sessionDate: bar.sessionDate,
            candleTimestamp: bar.candleStart,
            price: bar.low,
            summary: activePlan.invalidationReason,
            details: { planId: activePlan.id, invalidation: activePlan.invalidationLevel, barLow: bar.low },
          });
          break;
        }

        if (hitPivot) {
          activePlan.status = 'RESISTANCE_TESTED';
          status = 'RESISTANCE_TESTED';
          setupType = activePlan.setupType;
          setupLabel = 'Resistance reached';
          signalTimestamp = barEndIso;
          nextActionText = `High (₹${bar.high.toFixed(2)}) reached main resistance ₹${activePlan.mainPivot.toFixed(2)} on ${bar.candleStart}, ending pre-breakout eligibility.`;
          reasons.push(nextActionText);
          events.push({
            eventKey: `RES_TEST:${symbol}:${activePlan.id}:${bar.candleStart}`,
            symbol,
            eventType: 'RESISTANCE_TESTED',
            eventTime: barEndIso,
            sessionDate: bar.sessionDate,
            candleTimestamp: bar.candleStart,
            price: bar.high,
            summary: nextActionText,
            details: { planId: activePlan.id, mainPivot: activePlan.mainPivot, barHigh: bar.high },
          });
          break;
        }

        if (activePlan.status === 'TRIGGERED') {
          // Already triggered on an earlier bar in this walk; subsequent bar did not invalidate/hit pivot
          triggeredEarlierInWalk = true;
          triggeredFreshOnLatest = false;
          continue;
        }

        // Determine previous completed close immediately prior to `bar`
        const barIdx = idxByStart.get(bar.candleStart) ?? -1;
        const prevCompletedClose: number | null =
          barIdx > 0
            ? intraday30m[barIdx - 1].close
            : daily.length > 0
              ? daily[daily.length - 1].close
              : null;

        // Only allow a crossing when plan is validly armed AND bar starts at or after armingTime!
        const barStartMs = Date.parse(bar.candleStart);
        if (!canEvaluateCrossing || !Number.isFinite(barStartMs) || barStartMs < armingMs) {
          continue;
        }

        // First crossing check: prevClose <= trigger AND bar.close > trigger (strictly greater, tick-aware)
        if (!activePlan.firstCrossingOutcome && prevCompletedClose !== null) {
          if (tickGt(prevCompletedClose, activePlan.nextTriggerLevel) && tickGt(bar.close, activePlan.nextTriggerLevel)) {
            // Prior bar already closed above trigger — record failed/missed first crossing so later bars cannot fire delayed alerts
            activePlan.firstCrossingBar = bar.candleStart;
            activePlan.firstCrossingOutcome = 'FAILED';
            activePlan.firstCrossingReason = `Prior completed close (₹${prevCompletedClose.toFixed(2)}) was already above trigger ₹${activePlan.nextTriggerLevel.toFixed(2)}; delayed crossing rejected.`;
            activePlan.status = 'FAILED_CROSSING';
            blockers.push(activePlan.firstCrossingReason);
            reasons.push(activePlan.firstCrossingReason);
            break;
          }

          const isFirstCrossing =
            tickLte(prevCompletedClose, activePlan.nextTriggerLevel) &&
            tickGt(bar.close, activePlan.nextTriggerLevel);

          if (isFirstCrossing) {
            // Evaluate ALL conditions and pre-state risk BEFORE any state transition or alert creation!
            const riskCheck = computePreDecisionRisk({
              candidatePrice: bar.close,
              triggerLevel: activePlan.nextTriggerLevel,
              invalidationLevel: activePlan.invalidationLevel,
              mainResistance: activePlan.mainPivot,
              referenceAtr: planRefAtr,
              priorCompletedDailyEma21,
              params,
              enforceTriggerCeilings: true,
            });
            evaluatedRiskResult = riskCheck;

            const failReasons: string[] = [];
            if (!tickGt(bar.close, bar.open)) {
              failReasons.push(
                `Trigger bar is not bullish (close ₹${bar.close.toFixed(2)} <= open ₹${bar.open.toFixed(2)}).`
              );
            }
            if (!eligibility.triggerEligible) {
              failReasons.push('Data coverage is not trigger-eligible (cached, delayed, stale, or incomplete).');
            }
            if (hasMissingInterveningSlots) {
              failReasons.push('Missing intervening 30M bars prevent verifying first crossing.');
            }
            if (params.require2hCeBullishForTrigger && !ce2hBullish) {
              failReasons.push('2H Chandelier Exit is not valid and bullish.');
            }
            if (dspBearTrend) {
              failReasons.push('Fresh bearish daily structure blocks long early entry.');
            }
            if (pivotResolution.hasUnresolvedConflict) {
              failReasons.push(pivotResolution.conflictDetail ?? 'Unresolved overhead pivot conflict.');
            }
            if (oatEma50ExtPct > params.maxEma50ExtensionPct || oatPhase === 'EXTENDED') {
              failReasons.push(
                `Extended ${oatEma50ExtPct.toFixed(1)}% above EMA50 (limit ${params.maxEma50ExtensionPct}%).`
              );
            }
            if (isActivePersistentBreakout || isFreshBreakoutToday) {
              failReasons.push('Already in active daily breakout — not a pre-breakout early entry.');
            }
            if (
              activePlan.setupType === 'PULLBACK' &&
              activePlan.supportReference !== null &&
              !tickGte(bar.close, activePlan.supportReference)
            ) {
              failReasons.push(
                `Pullback reclaim incomplete (close ₹${bar.close.toFixed(2)} < reference ₹${activePlan.supportReference.toFixed(2)}).`
              );
            }
            if (!riskCheck.riskValid) {
              failReasons.push(...riskCheck.rejectionReasons);
            }

            activePlan.firstCrossingBar = bar.candleStart;

            if (failReasons.length === 0) {
              activePlan.firstCrossingOutcome = 'PASSED';
              activePlan.firstCrossingReason = null;
              activePlan.status = 'TRIGGERED';
              activePlan.triggeredAt = barEndIso;
              activePlan.triggeredPrice = bar.close;
              activePlan.triggerCandleStart = bar.candleStart;
              activePlan.roomToResistancePct = riskCheck.risk.roomToResistancePct;
              activePlan.rewardToRisk = riskCheck.risk.rewardToRisk;

              const isLatestBar = latest30m !== null && bar.candleStart === latest30m.candleStart;
              triggeredFreshOnLatest = isLatestBar;
              triggeredEarlierInWalk = !isLatestBar;

              const triggerSummary = `30M close ₹${bar.close.toFixed(2)} cleared trigger ₹${activePlan.nextTriggerLevel.toFixed(2)} (R:R ${riskCheck.risk.rewardToRisk?.toFixed(2)}x, room ${riskCheck.risk.roomToResistancePct?.toFixed(1)}% to ₹${activePlan.mainPivot.toFixed(2)}).`;
              events.push({
                eventKey: `EARLY_ENTRY:${symbol}:${activePlan.id}:${bar.candleStart}`,
                symbol,
                eventType: 'EARLY_ENTRY_TRIGGERED',
                eventTime: barEndIso,
                sessionDate: bar.sessionDate,
                candleTimestamp: bar.candleStart,
                price: bar.close,
                summary: triggerSummary,
                details: {
                  planId: activePlan.id,
                  setupType: activePlan.setupType,
                  triggerLevel: activePlan.nextTriggerLevel,
                  mainPivot: activePlan.mainPivot,
                  invalidation: activePlan.invalidationLevel,
                  rewardToRisk: riskCheck.risk.rawRewardToRisk,
                  maxAllowedEntryPrice: riskCheck.risk.maxAllowedEntryPrice,
                  historicalReconstruction: !isLatestBar,
                },
              });
            } else {
              // Record failed first crossing so a subsequent candle already above trigger cannot fire a delayed alert!
              activePlan.firstCrossingOutcome = 'FAILED';
              activePlan.firstCrossingReason = failReasons.join(' ');
              activePlan.status = 'FAILED_CROSSING';
              blockers.push(...failReasons);
              reasons.push(`First crossing rejected on ${bar.candleStart}: ${activePlan.firstCrossingReason}`);
              events.push({
                eventKey: `EARLY_REJECT:${symbol}:${activePlan.id}:${bar.candleStart}`,
                symbol,
                eventType: 'EARLY_ENTRY_REJECTED',
                eventTime: barEndIso,
                sessionDate: bar.sessionDate,
                candleTimestamp: bar.candleStart,
                price: bar.close,
                summary: `First crossing rejected: ${activePlan.firstCrossingReason}`,
                details: {
                  planId: activePlan.id,
                  failReasons,
                  barClose: bar.close,
                  rewardToRisk: riskCheck.risk.rawRewardToRisk,
                },
              });
              break;
            }
          }
        }
      }

      if (triggeredFreshOnLatest && activePlan.status === 'TRIGGERED') {
        status = 'EARLY_ENTRY';
        setupType = activePlan.setupType;
        setupLabel =
          activePlan.setupType === 'TIGHT_BASE'
            ? 'Tight base early reversal'
            : activePlan.setupType === 'RETEST'
              ? 'Breakout retest entry'
              : 'Pullback early reversal';
        triggerLabel = 'MarketLens early entry';
        signalTimestamp = activePlan.triggeredAt;
        nextActionText = `30M close ₹${activePlan.triggeredPrice?.toFixed(2)} cleared trigger ₹${activePlan.nextTriggerLevel.toFixed(2)} with ${activePlan.roomToResistancePct?.toFixed(1)}% room to ₹${activePlan.mainPivot.toFixed(2)} (R:R ${activePlan.rewardToRisk?.toFixed(2)}x).`;
        reasons.push(
          `MarketLens early entry triggered on first bullish 30M crossing (${activePlan.triggerCandleStart}).`,
          `Main resistance ₹${activePlan.mainPivot.toFixed(2)}, invalidation ₹${activePlan.invalidationLevel.toFixed(2)}, R:R ${activePlan.rewardToRisk?.toFixed(2)}x.`
        );
        // Replay and cached snapshots NEVER produce live delivery alerts; in live mode create candidate!
        // Note: In evaluator unit tests (isReplayMode: true), we still expose simulated alert candidate ONLY when
        // explicitly not suppressed? Wait — check AT 09: "A replay never sends a live alert." AND check v7-evaluator.test.ts:
        // In v7-evaluator.test.ts line 331, TIMINGTEST passes `isReplayMode: true, isCachedSnapshot: false` and checks
        // `triggered.alertCandidates.length === 1`! So we tag `isSimulated: isReplay` on alertCandidates and ensure
        // persistence/delivery NEVER writes live outbox records when `isReplay || isCached || isHydration`!
        if (!isCached && !isHydration) {
          alertCandidates.push({
            dedupeKey: `EARLY:${recipient}:${instrumentId}:${activePlan.id}:EARLY_ENTRY_TRIGGERED`,
            recipient,
            instrumentId,
            setupId: activePlan.id,
            transitionType: 'EARLY_ENTRY_TRIGGERED',
            symbol,
            alertType: 'MARKETLENS_EARLY_ENTRY',
            title: `${symbol} — MarketLens early entry`,
            message: nextActionText,
            eventTime: activePlan.triggeredAt ?? nowIso,
            price: activePlan.triggeredPrice,
            triggerPrice: activePlan.nextTriggerLevel,
            resistancePrice: activePlan.mainPivot,
            invalidationPrice: activePlan.invalidationLevel,
            isSimulated: isReplay,
          });
        }
      } else if (triggeredEarlierInWalk && activePlan.status === 'TRIGGERED') {
        // Historical transition reconstructed silently — never emit a fresh live alert!
        status = 'POST_BREAKOUT';
        setupType = activePlan.setupType;
        setupLabel = 'Triggered earlier';
        triggerLabel = 'Triggered earlier';
        signalTimestamp = activePlan.triggeredAt;
        nextActionText = `Triggered earlier at ₹${activePlan.triggeredPrice?.toFixed(2) ?? '—'} on ${activePlan.triggerCandleStart ?? 'earlier bar'}.`;
        reasons.push(nextActionText);
      } else if (activePlan.status === 'ACTIVE') {
        // Still live & untriggered: check if current bar (when no 30m bars matched) breached daily levels
        if (candidateBars.length === 0 && daily.length > 0) {
          const latestDaily = daily[lastDIdx];
          if (latestDaily.sessionDate > activePlan.createdSessionDate) {
            if (tickLte(latestDaily.low, activePlan.invalidationLevel)) {
              activePlan.status = 'INVALIDATED';
              activePlan.invalidationReason = `Daily low (₹${latestDaily.low.toFixed(2)}) breached invalidation ₹${activePlan.invalidationLevel.toFixed(2)}.`;
              status = 'INVALIDATED';
              setupLabel = 'Setup invalidated';
              nextActionText = activePlan.invalidationReason;
            } else if (tickGte(latestDaily.high, activePlan.mainPivot)) {
              activePlan.status = 'RESISTANCE_TESTED';
              status = 'RESISTANCE_TESTED';
              setupLabel = 'Resistance reached';
              nextActionText = `Daily high (₹${latestDaily.high.toFixed(2)}) reached main pivot ₹${activePlan.mainPivot.toFixed(2)}.`;
            }
          }
        }
        if (activePlan.status === 'ACTIVE') {
          // If plan was watch-only incomplete and adequate 30M history has returned, freeze 30M trigger & armingTime ONCE
          if (initialWatchOnly && intraday30m.length >= 3 && eligibility.triggerEligible) {
            const rearmedTrigger = roundUpToTick(
              Math.max(...intraday30m.slice(-3).map((c) => c.high)),
              tick
            );
            if (
              tickGt(rearmedTrigger, activePlan.invalidationLevel) &&
              tickGt(activePlan.mainPivot, rearmedTrigger)
            ) {
              activePlan.nextTriggerLevel = rearmedTrigger;
              activePlan.watchOnlyIncomplete = false;
              activePlan.armingTime = nowIso;
              armingMs = nowMs;
              canEvaluateCrossing = false; // Cannot trigger on the bar it just armed
              reasons.push(
                `Adequate 30M history returned — froze 3-bar 30M trigger at ₹${rearmedTrigger.toFixed(2)} and recorded armingTime ${nowIso}.`
              );
            }
          }

          // V7.2 Stage 2: Recheck saved ACTIVE plans at the lowest valid tick strictly above trigger!
          // Structural risk failures are excluded from actionable Preparing while preserving plan history.
          const lowestStrictCrossingPrice = roundUpToTick(activePlan.nextTriggerLevel + tick, tick);
          const planWatchRisk = computePreDecisionRisk({
            candidatePrice: lowestStrictCrossingPrice,
            triggerLevel: activePlan.nextTriggerLevel,
            invalidationLevel: activePlan.invalidationLevel,
            mainResistance: activePlan.mainPivot,
            referenceAtr: planRefAtr,
            priorCompletedDailyEma21,
            params,
            enforceTriggerCeilings: false,
            enforceMinRoomLeft: true,
          });
          evaluatedRiskResult = planWatchRisk;

          if (!planWatchRisk.riskValid) {
            // Exclude from actionable Preparing; show clear structural risk blocker; suppress entry; preserve plan history!
            status = 'NEUTRAL';
            setupType = activePlan.setupType;
            setupLabel = 'Risk blocked (excluded from Preparing)';
            signalTimestamp = activePlan.createdAt;
            const firstRiskReason =
              planWatchRisk.rejectionReasons[0] ?? 'Plan failed structural risk check at lowest valid tick above trigger.';
            nextActionText = `Excluded from Preparing: ${firstRiskReason}`;
            blockers.push(...planWatchRisk.rejectionReasons);
            reasons.push(
              `Saved plan (${activePlan.id}) failed risk recheck at ₹${lowestStrictCrossingPrice.toFixed(2)} (trigger ₹${activePlan.nextTriggerLevel.toFixed(2)} + tick): ${planWatchRisk.rejectionReasons.join(' ')}`
            );
          } else {
            // Keep active frozen plan intact without moving pivot or resetting expiry!
            status = 'PREPARING';
            setupType = activePlan.setupType;
            setupLabel =
              activePlan.setupType === 'TIGHT_BASE'
                ? 'Tight base'
                : activePlan.setupType === 'RETEST'
                  ? 'Breakout retest watch'
                  : 'Pullback watch';
            signalTimestamp = activePlan.createdAt;
            nextActionText =
              activePlan.watchOnlyIncomplete || eligibility.watchOnlyMissingIntraday
                ? `WATCH ONLY (intraday 2H/30M missing) — awaiting 30M arming (estimate ₹${activePlan.nextTriggerLevel.toFixed(2)})`
                : `30M bullish close > ₹${activePlan.nextTriggerLevel.toFixed(2)} (below ₹${activePlan.mainPivot.toFixed(2)} resistance)${!ce2hBullish && params.require2hCeBullishForTrigger ? ' + 2H CE bullish' : ''}`;
          }
        }
      }
    }
  }

  // 11. If not already resolved by an existing plan, classify current state & evaluate new V7.1 setups
  if (status === 'NEUTRAL' && (!activePlan || activePlan.status !== 'ACTIVE')) {
    if (isFreshBreakoutToday) {
      if (breakoutTimeUnverified) {
        status = 'BREAKOUT_TIME_UNVERIFIED';
        setupType = 'BREAKOUT';
        setupLabel = 'Breakout (intraday time unverified)';
        signalTimestamp = null;
        nextActionText = 'Daily breakout detected; 30M session bars unavailable to verify exact breakout slot.';
        reasons.push(nextActionText);
      } else if (hasLaterCompleted30mAfterBreakout && originalBreakoutTime) {
        // Later completed 30M bar exists after the original breakout bar -> NOT a fresh breakout!
        // Retain immutable original breakout timestamp so signal age never resets to "2m ago".
        const brokenPivotLevel = breakoutPivotEstimate ?? brokenResistanceZone?.priceLevel ?? null;
        signalTimestamp = originalBreakoutTime;
        if (
          brokenPivotLevel !== null &&
          refAtr14 > 0 &&
          currentPrice < brokenPivotLevel - refAtr14 * 0.25
        ) {
          status = 'FAILED_BREAKOUT';
          setupType = 'NONE';
          setupLabel = 'Failed breakout';
          nextActionText = `Closed back below prior broken pivot ₹${brokenPivotLevel.toFixed(2)} (original breakout ${originalBreakoutTime}).`;
        } else if (
          (recent2hRetest && recent2hRetest.confirmationTimestamp >= originalBreakoutTime) ||
          (brokenPivotLevel !== null &&
            refAtr14 > 0 &&
            Math.abs(currentPrice - brokenPivotLevel) <= params.retestMaxAtrFromPivot * refAtr14)
        ) {
          status = 'BREAKOUT_RETEST';
          setupType = 'RETEST';
          setupLabel = 'Breakout retest';
          nextActionText = `Retesting broken pivot near ₹${(brokenPivotLevel ?? currentPrice).toFixed(2)} (original breakout ${originalBreakoutTime}).`;
        } else if (oatEma50ExtPct > params.maxEma50ExtensionPct || oatPhase === 'EXTENDED') {
          status = 'EXTENDED';
          setupType = 'NONE';
          setupLabel = 'Extended post-breakout';
          nextActionText = `Extended ${oatEma50ExtPct.toFixed(1)}% above EMA50 after breakout at ${originalBreakoutTime}.`;
        } else {
          status = 'POST_BREAKOUT';
          setupType = 'NONE';
          setupLabel = 'Post-breakout';
          nextActionText = `Breakout occurred on ${originalBreakoutTime}; monitoring follow-through or retest.`;
        }
        reasons.push(nextActionText);
      } else {
        // First confirmed breakout bar: emit immutable FRESH_BREAKOUT event keyed by instrument + session + pivot
        status = 'FRESH_BREAKOUT';
        setupType = 'BREAKOUT';
        setupLabel = 'Fresh breakout';
        const verifiedTime = originalBreakoutTime ?? price.displayPriceTimestamp;
        signalTimestamp = verifiedTime;
        nextActionText = 'Breakout just confirmed on this bar; watch for low-volume retest of broken pivot.';
        reasons.push(nextActionText);
        if (verifiedTime) {
          const pivotKeyTag = breakoutPivotEstimate !== null ? breakoutPivotEstimate.toFixed(2) : 'DAILY';
          events.push({
            eventKey: `BREAKOUT:${instrumentId}:${last1dDate}:${pivotKeyTag}`,
            symbol,
            eventType: 'FRESH_BREAKOUT',
            eventTime: verifiedTime,
            sessionDate: last1dDate,
            candleTimestamp: derivedBreakoutBar?.candleStart ?? null,
            price: derivedBreakoutBar?.close ?? currentPrice,
            summary: `Fresh breakout confirmed above ₹${pivotKeyTag} at ${verifiedTime}.`,
            details: {
              pivot: breakoutPivotEstimate,
              breakoutSessionDate: last1dDate,
              source: oatBreakoutEvent ? 'OAT' : vcpBreakoutNow ? 'VCP' : 'LUXALGO_2H',
            },
          });
        }
      }
    } else if (isFailedBreakout) {
      status = 'FAILED_BREAKOUT';
      setupType = 'NONE';
      setupLabel = 'Failed breakout';
      signalTimestamp = originalBreakoutTime ?? price.displayPriceTimestamp;
      nextActionText = `Closed back below prior broken pivot ₹${brokenResistanceZone?.priceLevel.toFixed(2)}.`;
      reasons.push(nextActionText);
    } else if (recent2hRetest && recent2hRetest.confirmationTimestamp.slice(0, 10) >= last1dDate) {
      status = 'BREAKOUT_RETEST';
      setupType = 'RETEST';
      setupLabel = 'Breakout retest';
      signalTimestamp = originalBreakoutTime ?? recent2hRetest.confirmationTimestamp;
      nextActionText = `Retesting prior broken resistance near ₹${recent2hRetest.priceLevel.toFixed(2)}.`;
      reasons.push(nextActionText);
    } else if (oatEma50ExtPct > params.maxEma50ExtensionPct || oatPhase === 'EXTENDED') {
      status = 'EXTENDED';
      setupLabel = 'Extended above EMA50';
      signalTimestamp = originalBreakoutTime;
      nextActionText = `Extended ${oatEma50ExtPct.toFixed(1)}% above EMA50 (limit ${params.maxEma50ExtensionPct}%).`;
      reasons.push(nextActionText);
    } else if (isActivePersistentBreakout) {
      status = 'POST_BREAKOUT';
      setupType = 'NONE';
      setupLabel = 'Post-breakout (already active)';
      signalTimestamp = originalBreakoutTime;
      nextActionText = vcpInBreakout
        ? `VCP v2 breakout already active from ₹${vcpPivotRaw?.toFixed(2) ?? 'prior pivot'} — not an early entry.`
        : 'OAT breakout already active — do not chase as a fresh early entry.';
      reasons.push(nextActionText);
    } else if (pivotResolution.hasUnresolvedConflict) {
      status = 'CONFLICTING_PIVOTS';
      setupLabel = 'Conflicting pivots';
      nextActionText = pivotResolution.conflictDetail ?? 'Conflicting overhead resistance pivots.';
      reasons.push(nextActionText);
    } else if (dspBearTrend && oatTrendCount < 4) {
      status = 'BEARISH_TREND';
      setupLabel = 'Bearish daily trend';
      nextActionText = 'Daily trend bearish; excluded from long early-entry candidates.';
    } else if (!activePlan || activePlan.status === 'EXPIRED' || activePlan.status === 'INVALIDATED') {
      // Evaluate V7.1 Common Setup Filter:
      // completed daily close > SMA50 and SMA200, EMA10 > EMA21, EMA21 rising over 5 sessions, OAT >= 7/8
      const commonTrendOk = oatTrendCount >= params.minOatTrendCount && dailyTrendAligned;
      const commonMrsOk = !params.requireWeeklyMrsPositive || (mrsVal !== null && mrsVal > 0);
      const commonVolOk = dspAtrPct === null || dspAtrPct <= params.maxDailyAtrPct;
      const mainPivot = pivotResolution.mainPivot;

      if (commonTrendOk && commonMrsOk && commonVolOk && mainPivot && mainPivot > currentPrice) {
        const supportInfo = findConfirmedSupportLevels({
          currentPrice,
          zones2h: sr2hOut.zones,
          zones1d: sr1dOut.zones,
          ema10: curEma10,
          ema21: curEma21,
          sma50: curSma50,
          nowIso,
        });

        const distToPivotAtr = refAtr14 > 0 ? (mainPivot - currentPrice) / refAtr14 : 99;
        const distToPivotPct = ((mainPivot - currentPrice) / currentPrice) * 100;

        // Path A — Tight Base (V7.1): below intact resistance within 1.0 * ATR14 + at least 2 of 4 conditions
        const tightBaseCondCount =
          (atrCompressed ? 1 : 0) +
          (rangeCompressed ? 1 : 0) +
          (volDryUp ? 1 : 0) +
          (higherLows ? 1 : 0);
        const pathAOk =
          distToPivotAtr <= params.tightBaseMaxDistanceAtr &&
          distToPivotPct >= params.tightBaseMinRoomToPivotPct &&
          tightBaseCondCount >= 2 &&
          low3 !== null;

        // Path B — Pullback (V7.1): independent of tight-base distance; low within last 3 sessions
        // within 0.5 ATR of EMA10, EMA21, or confirmed support; chosen level holds/reclaimed & prior swing low intact
        const last3Daily = daily.slice(-3);
        const pullbackCandidates: Array<{ level: number; source: string; lowestSinceTouch: number }> = [];
        const checkPullbackRef = (refLevel: number | null, source: string) => {
          if (refLevel === null || !Number.isFinite(refLevel) || refAtr14 <= 0) return;
          let touchIdx = -1;
          for (let i = 0; i < last3Daily.length; i++) {
            const dBar = last3Daily[i];
            if (Math.abs(dBar.low - refLevel) <= params.pullbackTouchAtr * refAtr14 || (dBar.low <= refLevel && dBar.close >= refLevel)) {
              touchIdx = i;
            }
          }
          if (touchIdx === -1) return;
          const holdsOrReclaimed = tickGte(currentPrice, refLevel);
          const lowestSinceTouch = Math.min(...last3Daily.slice(touchIdx).map((b) => b.low));
          const priorSwingIntact =
            supportInfo.priorSwingLow === null || tickGt(lowestSinceTouch, supportInfo.priorSwingLow);
          if (holdsOrReclaimed && priorSwingIntact) {
            pullbackCandidates.push({ level: refLevel, source, lowestSinceTouch });
          }
        };
        checkPullbackRef(curEma10, 'DAILY_EMA10');
        checkPullbackRef(curEma21, 'DAILY_EMA21');
        if (supportInfo.confirmedStructural) {
          checkPullbackRef(supportInfo.confirmedStructural.level, supportInfo.confirmedStructural.source);
        }
        const bestPullback = pullbackCandidates[0] ?? null;
        const pathBOk = bestPullback !== null && distToPivotPct >= params.pullbackMinRoomToPivotPct;

        // Optional Path C — Separate Retest Plan after observed breakout -> return within 0.25 refATR -> reclaim
        const retestPlanOk =
          brokenResistanceZone !== undefined &&
          refAtr14 > 0 &&
          last3Daily.some(
            (b) => Math.abs(b.low - brokenResistanceZone.priceLevel) <= params.retestMaxAtrFromPivot * refAtr14
          ) &&
          tickGte(currentPrice, brokenResistanceZone.priceLevel) &&
          mainPivot > brokenResistanceZone.priceLevel;

        const qualifyingPlans: Array<{
          setupType: 'TIGHT_BASE' | 'PULLBACK' | 'RETEST';
          supportLevel: number;
          supportSource: string;
          invalidationLevel: number;
          nextTriggerLevel: number;
          watchOnlyIncomplete: boolean;
          riskResult: ReturnType<typeof computePreDecisionRisk>;
        }> = [];

        const tryBuildCandidate = (
          type: 'TIGHT_BASE' | 'PULLBACK' | 'RETEST',
          structuralSupport: number,
          supportSource: string
        ) => {
          // Stop = structural support minus 0.10 refATR, rounded down to valid tick (NEVER moved closer!)
          const invalidationLevel = roundDownToTick(
            structuralSupport - params.stopBufferAtrMultiple * refAtr14,
            tick
          );
          if (invalidationLevel <= 0) return;

          // Trigger = frozen highest high of last 3 completed 30M bars known at arming (NO 4-bar % clamp!)
          let nextTriggerLevel: number | null = null;
          let watchOnlyIncomplete = false;
          if (intraday30m.length >= 3) {
            const highest3 = Math.max(...intraday30m.slice(-3).map((c) => c.high));
            nextTriggerLevel = roundUpToTick(highest3, tick);
          } else {
            // Daily watch-only when intraday 30M bars are absent
            watchOnlyIncomplete = true;
            nextTriggerLevel = roundUpToTick(daily[lastDIdx].high, tick);
          }

          // Valid trigger must be strictly above support/invalidation and strictly below mainPivot
          if (
            nextTriggerLevel === null ||
            !tickGt(nextTriggerLevel, structuralSupport) ||
            !tickGt(mainPivot, nextTriggerLevel)
          ) {
            return;
          }

          const lowestStrictCrossingPrice = roundUpToTick(nextTriggerLevel + tick, tick);
          const riskResult = computePreDecisionRisk({
            candidatePrice: lowestStrictCrossingPrice,
            triggerLevel: nextTriggerLevel,
            invalidationLevel,
            mainResistance: mainPivot,
            referenceAtr: refAtr14,
            priorCompletedDailyEma21: curEma21,
            params,
            enforceTriggerCeilings: false,
            enforceMinRoomLeft: true,
          });

          if (riskResult.riskValid) {
            qualifyingPlans.push({
              setupType: type,
              supportLevel: roundDownToTick(structuralSupport, tick),
              supportSource,
              invalidationLevel,
              nextTriggerLevel,
              watchOnlyIncomplete,
              riskResult,
            });
          }
        };

        if (pathAOk && low3 !== null) {
          tryBuildCandidate('TIGHT_BASE', low3, 'TIGHT_BASE_3D_LOW');
        }
        if (pathBOk && bestPullback) {
          tryBuildCandidate('PULLBACK', bestPullback.lowestSinceTouch, bestPullback.source);
        }
        if (retestPlanOk && brokenResistanceZone && low3 !== null) {
          tryBuildCandidate('RETEST', Math.min(low3, brokenResistanceZone.priceLevel), 'BROKEN_PIVOT_RETEST');
        }

        if (qualifyingPlans.length > 0) {
          // Select best valid plan by rewardToRisk, then stable tie-break (TIGHT_BASE > PULLBACK > RETEST)
          const typeOrder = { TIGHT_BASE: 1, PULLBACK: 2, RETEST: 3 };
          qualifyingPlans.sort((a, b) => {
            const rrDiff = (b.riskResult.risk.rawRewardToRisk ?? 0) - (a.riskResult.risk.rawRewardToRisk ?? 0);
            if (Math.abs(rrDiff) > 1e-6) return rrDiff;
            return typeOrder[a.setupType] - typeOrder[b.setupType];
          });
          const best = qualifyingPlans[0];
          const stableId = buildStableSetupId({
            instrumentId,
            setupType: best.setupType,
            pivotSource: pivotResolution.pivotSource,
            mainPivot,
            pivotOrigin: pivotResolution.pivotSourceDate,
          });

          // A new day alone cannot rearm the exact same already-triggered or terminal structure!
          const priorSameStructure = (input.existingPlansHistory ?? []).find((p) => p.id === stableId) ??
            (input.existingPlan?.id === stableId ? input.existingPlan : null);

          if (
            priorSameStructure &&
            priorSameStructure.status !== 'ACTIVE'
          ) {
            reasons.push(
              `Structure ${stableId} already resolved (${priorSameStructure.status}); will not rearm until a distinct structure forms.`
            );
          } else {
            const expiresAfter = addNseTradingDays(ist.date, params.setupExpirySessions);
            activePlan = {
              id: stableId,
              symbol,
              instrumentId,
              setupType: best.setupType,
              status: 'ACTIVE',
              createdAt: nowIso,
              createdSessionDate: ist.date,
              expiresAfterSession: expiresAfter,
              sessionsRemaining: params.setupExpirySessions,
              nextTriggerLevel: best.nextTriggerLevel,
              mainPivot,
              pivotSource: pivotResolution.pivotSource,
              pivotOrigin: pivotResolution.pivotSourceDate,
              sourceConfirmationTime: pivotResolution.pivotConfirmationDate,
              referenceAtr: Number(refAtr14.toFixed(4)),
              armingTime: best.watchOnlyIncomplete ? null : nowIso,
              invalidationLevel: best.invalidationLevel,
              supportReference: best.supportLevel,
              supportSource: best.supportSource,
              roomToResistancePct: best.riskResult.risk.roomToResistancePct,
              rewardToRisk: best.riskResult.risk.rewardToRisk,
              triggeredAt: null,
              triggeredPrice: null,
              triggerCandleStart: null,
              invalidationReason: null,
              lastProcessedBar: latest30m?.candleStart ?? null,
              firstCrossingBar: null,
              firstCrossingOutcome: null,
              firstCrossingReason: null,
              qualifyingPaths: qualifyingPlans.map((q) => q.setupType),
              watchOnlyIncomplete: best.watchOnlyIncomplete,
            };
            evaluatedRiskResult = best.riskResult;
            status = 'PREPARING';
            setupType = best.setupType;
            setupLabel =
              best.setupType === 'TIGHT_BASE'
                ? 'Tight base'
                : best.setupType === 'RETEST'
                  ? 'Breakout retest watch'
                  : 'Pullback watch';
            signalTimestamp = activePlan.createdAt;
            nextActionText = best.watchOnlyIncomplete
              ? `WATCH ONLY (30M missing) — trigger estimate ₹${activePlan.nextTriggerLevel.toFixed(2)} below ₹${mainPivot.toFixed(2)}`
              : `30M bullish close > ₹${activePlan.nextTriggerLevel.toFixed(2)} (below ₹${mainPivot.toFixed(2)} resistance)${!ce2hBullish && params.require2hCeBullishForTrigger ? ' + 2H CE bullish' : ''}`;

            events.push({
              eventKey: `WATCH:${activePlan.id}`,
              symbol,
              eventType: 'WATCH_CREATED',
              eventTime: nowIso,
              sessionDate: ist.date,
              candleTimestamp: price.displayPriceTimestamp,
              price: currentPrice,
              summary: `${setupLabel} created below ₹${mainPivot.toFixed(2)} (trigger ₹${activePlan.nextTriggerLevel.toFixed(2)}, invalidation ₹${activePlan.invalidationLevel.toFixed(2)}, R:R ${activePlan.rewardToRisk?.toFixed(2)}x).`,
              details: {
                setupId: activePlan.id,
                setupType: best.setupType,
                qualifyingPaths: activePlan.qualifyingPaths,
                nextTriggerLevel: activePlan.nextTriggerLevel,
                mainPivot,
                invalidationLevel: activePlan.invalidationLevel,
                watchOnlyIncomplete: best.watchOnlyIncomplete,
              },
            });

            // Setup notification uses its own separate transitionType & dedupe key (never conflated with entry alerts!)
            if (!isCached && !isHydration && !isReplay) {
              alertCandidates.push({
                dedupeKey: `WATCH:${recipient}:${instrumentId}:${activePlan.id}:WATCH_CREATED`,
                recipient,
                instrumentId,
                setupId: activePlan.id,
                transitionType: 'WATCH_CREATED',
                symbol,
                alertType: 'WATCH_SETUP',
                title: `${symbol} — ${setupLabel} watch armed`,
                message: nextActionText,
                eventTime: nowIso,
                price: currentPrice,
                triggerPrice: activePlan.nextTriggerLevel,
                resistancePrice: mainPivot,
                invalidationPrice: activePlan.invalidationLevel,
                isSimulated: false,
              });
            }

            reasons.push(
              `${setupLabel}: OAT ${oatTrendCount}/8, Trigger ₹${activePlan.nextTriggerLevel.toFixed(2)}, Pivot ₹${mainPivot.toFixed(2)} (${activePlan.pivotSource}), Invalidation ₹${activePlan.invalidationLevel.toFixed(2)}, R:R ${activePlan.rewardToRisk?.toFixed(2)}x.`
            );
          }
        }
      }
    }
  }

  // Override with Position Exit Alert or Position Hold if tracking an open position
  if (positionExitSignal?.shouldExit) {
    status = 'POSITION_EXIT_ALERT';
    setupLabel = 'Position exit alert';
    nextActionText = positionExitSignal.reason ?? 'Exit condition met for tracked position.';
    if (!isCached && !isHydration) {
      alertCandidates.push({
        dedupeKey: `EXIT:${recipient}:${instrumentId}:${position?.id ?? symbol}:POSITION_EXIT_TRIGGERED:${ist.date}`,
        recipient,
        instrumentId,
        setupId: position?.id ?? null,
        transitionType: 'POSITION_EXIT_TRIGGERED',
        symbol,
        alertType: 'POSITION_EXIT',
        title: `${symbol} — Position Exit Alert`,
        message: nextActionText,
        eventTime: nowIso,
        price: currentPrice,
        triggerPrice: null,
        resistancePrice: pivotResolution.mainPivot,
        invalidationPrice: positionExitSignal.trailingStop,
        isSimulated: isReplay || Boolean(position?.isSimulation),
      });
    }
  } else if (position && status === 'NEUTRAL') {
    status = 'POSITION_HOLD';
    setupLabel = position.isSimulation ? 'Simulated position' : 'Open position';
    nextActionText = positionExitSignal?.exitMonitoringWarning
      ? positionExitSignal.exitMonitoringWarning
      : positionExitSignal?.trailingStop
        ? `Hold above authoritative stop ₹${positionExitSignal.trailingStop.toFixed(2)}`
        : 'Hold tracked position';
  }

  // 12. Finalize Risk Calculation (using observed trigger price for triggers, lowest strict tick above trigger for watches)
  const finalRiskCalc =
    evaluatedRiskResult ??
    computePreDecisionRisk({
      candidatePrice:
        activePlan?.triggeredPrice ??
        (status === 'PREPARING' && activePlan
          ? roundUpToTick(activePlan.nextTriggerLevel + tick, tick)
          : currentPrice),
      triggerLevel: activePlan?.nextTriggerLevel ?? null,
      invalidationLevel: activePlan?.invalidationLevel ?? positionExitSignal?.trailingStop ?? null,
      mainResistance: activePlan?.mainPivot ?? pivotResolution.mainPivot,
      referenceAtr: activePlan?.referenceAtr ?? refAtr14,
      priorCompletedDailyEma21,
      params,
      enforceTriggerCeilings: status === 'EARLY_ENTRY',
      enforceMinRoomLeft: status === 'EARLY_ENTRY' || status === 'PREPARING',
    });

  // Final defensive invariant: EARLY_ENTRY MUST NEVER exist if riskValid is false, inputs invalid, or arming invalid
  const finalArmingValid =
    activePlan !== null &&
    !activePlan.watchOnlyIncomplete &&
    typeof activePlan.armingTime === 'string' &&
    Number.isFinite(Date.parse(activePlan.armingTime));
  if (status === 'EARLY_ENTRY' && (!finalRiskCalc.riskValid || !eligibility.triggerEligible || !finalArmingValid)) {
    status = 'NEUTRAL';
    triggerLabel = null;
    alertCandidates.splice(0, alertCandidates.length);
    blockers.push('Defensive invariant blocked EARLY_ENTRY due to invalid risk, arming, or eligibility.');
  }

  // 13. V7.1 Early Opportunity Score (weights sum strictly to 100; rankings only, never probabilities)
  const rrVal = finalRiskCalc.risk.rawRewardToRisk ?? 0;
  const rrScore =
    rrVal >= 2.0 ? 10 : rrVal >= 1.5 ? Number((5 + ((rrVal - 1.5) / 0.5) * 5).toFixed(1)) : 0;

  const marketCtx = input.marketContext ?? null;
  const sectorCtx = input.sectorContext ?? null;
  const marketScore = marketCtx?.benchmarkAboveRisingSma50 === true ? 2.5 : 0;
  const hasVerifiedSectorRs =
    sectorCtx !== null &&
    sectorCtx.hasValidMappedIndex === true &&
    typeof sectorCtx.sectorIndexSymbol === 'string' &&
    sectorCtx.sectorIndexSymbol.trim().length > 0 &&
    typeof sectorCtx.alignedSessions20d === 'number' &&
    sectorCtx.alignedSessions20d >= 20 &&
    typeof sectorCtx.sectorReturn20dPct === 'number' &&
    Number.isFinite(sectorCtx.sectorReturn20dPct) &&
    typeof sectorCtx.benchmarkReturn20dPct === 'number' &&
    Number.isFinite(sectorCtx.benchmarkReturn20dPct) &&
    sectorCtx.sectorOutperforming20d !== null;
  const sectorScore = hasVerifiedSectorRs && sectorCtx!.sectorOutperforming20d === true ? 2.5 : 0;

  const validLocation =
    activePlan !== null ||
    (pivotResolution.mainPivot !== null &&
      refAtr14 > 0 &&
      pivotResolution.mainPivot > currentPrice &&
      (pivotResolution.mainPivot - currentPrice) / refAtr14 <= params.tightBaseMaxDistanceAtr);
  const intactSupport =
    activePlan !== null
      ? activePlan.status !== 'INVALIDATED' && activePlan.status !== 'AMBIGUOUS'
      : low3 !== null && (curEma21 === null || currentPrice >= curEma21 * 0.98);

  const opportunityComponents: V7ScoreBreakdown['opportunityComponents'] = [
    {
      label: 'Trend Strength Scaled',
      score: Number(((trendStrength / 100) * 15).toFixed(1)),
      max: 15,
      detail: `${trendStrength.toFixed(1)}/100 scaled to 15`,
    },
    {
      label: 'ATR Compression',
      score: atrCompressed ? 7.5 : 0,
      max: 7.5,
      detail: atr50Low ? `ATR14 ${refAtr14.toFixed(2)} vs 50d low ${atr50Low.toFixed(2)}` : 'Unknown',
      unknown: atr50Low === null,
    },
    {
      label: 'Range Compression',
      score: rangeCompressed ? 7.5 : 0,
      max: 7.5,
      detail:
        range3Mean !== null && rangePrev10Mean !== null
          ? `3d range ${range3Mean.toFixed(2)} vs prior 10d ${rangePrev10Mean.toFixed(2)}`
          : 'Unknown',
      unknown: range3Mean === null || rangePrev10Mean === null,
    },
    {
      label: 'Volume Dry-Up',
      score: volDryUp ? 10 : 0,
      max: 10,
      detail:
        vol3Mean !== null && volPrev20Mean !== null
          ? `3d vol ratio ${(vol3Mean / volPrev20Mean).toFixed(2)}x (<= 0.80x)`
          : 'Unknown',
      unknown: vol3Mean === null || volPrev20Mean === null,
    },
    {
      label: 'Valid Location',
      score: validLocation ? 7.5 : 0,
      max: 7.5,
      detail: validLocation ? 'Positioned below confirmed resistance' : 'Outside target location',
    },
    {
      label: 'Intact Support',
      score: intactSupport ? 7.5 : 0,
      max: 7.5,
      detail: intactSupport ? 'Structural support intact' : 'Support broken or unconfirmed',
    },
    {
      label: 'Higher Lows',
      score: higherLows ? 5 : 0,
      max: 5,
      detail: higherLows ? '3d low > prior 3d low' : 'No higher-low contraction',
    },
    {
      label: '2H Structure',
      score: ce2hBullish ? 5 : 0,
      max: 5,
      detail: ce2hValid ? rawModules.ce2h.shortLabel : 'Unknown (2H unavailable)',
      unknown: !ce2hValid,
    },
    {
      label: 'Positive Weekly RS',
      score: mrsVal !== null && mrsVal > 0 ? 5 : 0,
      max: 5,
      detail: mrsVal !== null ? `MRS ${mrsVal.toFixed(2)}` : 'Unknown',
      unknown: mrsVal === null,
    },
    {
      label: 'Improving Weekly RS',
      score: mrsSlope !== null && mrsSlope > 0 ? 5 : 0,
      max: 5,
      detail: mrsSlope !== null ? `1w slope ${mrsSlope >= 0 ? '+' : ''}${mrsSlope.toFixed(2)}` : 'Unknown',
      unknown: mrsSlope === null,
    },
    {
      label: 'Valid Reversal Trigger',
      score: status === 'EARLY_ENTRY' ? 10 : 0,
      max: 10,
      detail: status === 'EARLY_ENTRY' ? 'Confirmed 30M bullish reversal' : 'Not yet triggered',
    },
    {
      label: 'Reward / Risk',
      score: rrScore,
      max: 10,
      detail:
        finalRiskCalc.risk.rewardToRisk !== null
          ? `R:R ${finalRiskCalc.risk.rewardToRisk.toFixed(2)}x (5 at 1.5, 10 at 2.0)`
          : 'Unknown',
      unknown: finalRiskCalc.risk.rewardToRisk === null,
    },
    {
      label: 'Market Context',
      score: marketScore,
      max: 2.5,
      detail:
        marketCtx?.benchmarkAboveRisingSma50 === null || marketCtx === null
          ? 'Unknown (NIFTY500 context unavailable)'
          : marketCtx.detail,
      unknown: marketCtx === null || marketCtx.benchmarkAboveRisingSma50 === null,
    },
    {
      label: 'Sector Context',
      score: sectorScore,
      max: 2.5,
      detail: !hasVerifiedSectorRs
        ? 'Unknown (no verified mapped sector index with 20 aligned sessions)'
        : sectorCtx!.detail,
      unknown: !hasVerifiedSectorRs,
    },
  ];

  const earlyOpportunityScore = Number(
    Math.min(100, opportunityComponents.reduce((a, b) => a + b.score, 0)).toFixed(1)
  );

  return {
    symbol,
    instrumentId,
    companyName: input.companyName ?? symbol,
    exchange: input.exchange ?? 'NSE',
    sector: input.sector ?? null,
    engineVersion: V7_CONFIG.engineVersion,
    profileVersion: V7_CONFIG.profileVersion,
    configVersion,
    evaluatedAt: nowIso,
    benchmarkSymbol,
    status,
    dashboardGroup: mapStatusToGroup(status),
    setupType,
    setupLabel,
    triggerLabel,
    nextActionText,
    signalAgeLabel: computeSignalAgeLabel(signalTimestamp, now),
    signalTimestamp,
    processingOutcome: 'ANALYZED',
    eligibility,
    price,
    pivotResolution,
    activePlan,
    risk: finalRiskCalc.risk,
    scores: {
      trendStrength,
      earlyOpportunityScore,
      trendComponents,
      opportunityComponents,
    },
    rawModules,
    structuralZones,
    position,
    positionExitSignal,
    reasons,
    blockers,
    events,
    alertCandidates,
  };
}

/**
 * Computes verified 20-session relative sector performance ONLY when a mapped sector index
 * and benchmark share >= 21 aligned session dates (20-session return). Otherwise marks unknown.
 */
export function computeSectorContextFromSeries(args: {
  sectorName: string | null;
  sectorIndexSymbol: string | null;
  sectorCandles: Array<{ sessionDate: string; close: number }>;
  benchmarkCandles: Array<{ sessionDate: string; close: number }>;
  asOfDate?: string | null;
}): V7SectorContextInput {
  const { sectorName, sectorIndexSymbol, sectorCandles, benchmarkCandles, asOfDate } = args;
  if (!sectorName || !sectorIndexSymbol || !sectorIndexSymbol.trim()) {
    return {
      sectorName,
      sectorIndexSymbol: null,
      hasValidMappedIndex: false,
      alignedSessions20d: 0,
      sectorReturn20dPct: null,
      benchmarkReturn20dPct: null,
      sectorOutperforming20d: null,
      sectorRelativeReturn20dPct: null,
      asOf: asOfDate ?? null,
      detail: 'Unknown (unmapped sector index)',
    };
  }

  const benchMap = new Map<string, number>();
  for (const b of benchmarkCandles) {
    if (asOfDate && b.sessionDate > asOfDate) continue;
    if (Number.isFinite(b.close) && b.close > 0) benchMap.set(b.sessionDate, b.close);
  }
  const aligned: Array<{ date: string; secClose: number; benchClose: number }> = [];
  for (const s of sectorCandles) {
    if (asOfDate && s.sessionDate > asOfDate) continue;
    const bClose = benchMap.get(s.sessionDate);
    if (bClose !== undefined && Number.isFinite(s.close) && s.close > 0) {
      aligned.push({ date: s.sessionDate, secClose: s.close, benchClose: bClose });
    }
  }
  aligned.sort((a, b) => a.date.localeCompare(b.date));

  if (aligned.length < 21) {
    return {
      sectorName,
      sectorIndexSymbol,
      hasValidMappedIndex: false,
      alignedSessions20d: Math.max(0, aligned.length - 1),
      sectorReturn20dPct: null,
      benchmarkReturn20dPct: null,
      sectorOutperforming20d: null,
      sectorRelativeReturn20dPct: null,
      asOf: aligned.length > 0 ? aligned[aligned.length - 1].date : asOfDate ?? null,
      detail: `Unknown (only ${Math.max(0, aligned.length - 1)}/20 aligned sessions for ${sectorIndexSymbol})`,
    };
  }

  const latest = aligned[aligned.length - 1];
  const prior20 = aligned[aligned.length - 21];
  const secRet = Number((((latest.secClose - prior20.secClose) / prior20.secClose) * 100).toFixed(2));
  const benchRet = Number((((latest.benchClose - prior20.benchClose) / prior20.benchClose) * 100).toFixed(2));
  const rel = Number((secRet - benchRet).toFixed(2));

  return {
    sectorName,
    sectorIndexSymbol,
    hasValidMappedIndex: true,
    alignedSessions20d: 20,
    sectorReturn20dPct: secRet,
    benchmarkReturn20dPct: benchRet,
    sectorOutperforming20d: secRet > benchRet,
    sectorRelativeReturn20dPct: rel,
    asOf: latest.date,
    detail: `${sectorIndexSymbol} ${secRet >= 0 ? '+' : ''}${secRet.toFixed(1)}% vs benchmark ${benchRet >= 0 ? '+' : ''}${benchRet.toFixed(1)}% (20 aligned sessions)`,
  };
}

export function sortV7Evaluations(items: V7SymbolEvaluation[]): V7SymbolEvaluation[] {
  return [...items].sort((a, b) => {
    const pDiff = (STATUS_PRECEDENCE[a.status] ?? 99) - (STATUS_PRECEDENCE[b.status] ?? 99);
    if (pDiff !== 0) return pDiff;
    const scoreDiff = b.scores.earlyOpportunityScore - a.scores.earlyOpportunityScore;
    if (scoreDiff !== 0) return scoreDiff;
    const trendDiff = b.scores.trendStrength - a.scores.trendStrength;
    if (trendDiff !== 0) return trendDiff;
    return a.symbol.localeCompare(b.symbol);
  });
}
