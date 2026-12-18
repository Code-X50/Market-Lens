/**
 * MarketLens V6 — Persistent Research Trade Lifecycle State Machine
 *
 * Manages simulated swing research positions cleanly across scans and server restarts:
 *   NO_POSITION -> SETUP_ARMED -> ENTRY_SIGNAL -> ACTIVE_POSITION -> HOLD / REDUCE / EXIT -> CLOSED
 *
 * Critical safety guarantees:
 * - A stopped-out or exited trade is transitioned to EXIT -> CLOSED and NEVER resurfaces as an
 *   active BUY or ACTIVE_LONG in subsequent scans.
 * - Research-only simulation: zero broker execution, zero live order routing.
 */

import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  V6IndicatorResult,
  V6PositionStatus,
  V6ResearchPosition,
  V6RiskPlan,
} from '../../types.ts';
import { V6_CONFIG } from '../../config/market.ts';

export interface LifecycleEvaluationInput {
  symbol: string;
  instrumentId: string;
  evaluatedAt: string;
  latestPrice: number | null;
  latestLow: number | null;
  latestHigh: number | null;
  latestCandleStart: string | null;
  setupCategory: string;
  isDataFresh: boolean;
  isSetupArmed: boolean;
  hasFreshValidEntry: boolean;
  riskPlan: V6RiskPlan;
  dspDaily: V6IndicatorResult;
  dspTactical?: V6IndicatorResult | null;
  ce2h: V6IndicatorResult;
  vcpDaily: V6IndicatorResult;
  sr2h: V6IndicatorResult;
  existingPosition: V6ResearchPosition | null;
}

export interface LifecycleTransitionOutput {
  positionState: V6PositionStatus;
  position: V6ResearchPosition | null;
  events: Array<{
    eventType: string;
    eventTime: string;
    price: number | null;
    reason: string;
  }>;
  exitReasons: string[];
  reduceReasons: string[];
}

export function evaluatePositionLifecycle(input: LifecycleEvaluationInput): LifecycleTransitionOutput {
  const {
    symbol,
    instrumentId,
    evaluatedAt,
    latestPrice,
    latestLow,
    latestHigh,
    latestCandleStart,
    setupCategory,
    isDataFresh,
    isSetupArmed,
    hasFreshValidEntry,
    riskPlan,
    dspDaily,
    dspTactical,
    ce2h,
    vcpDaily,
    sr2h,
    existingPosition,
  } = input;

  const events: LifecycleTransitionOutput['events'] = [];
  const exitReasons: string[] = [];
  const reduceReasons: string[] = [];

  // 1. If there is an open simulated research position (ENTRY_SIGNAL / ACTIVE_POSITION / HOLD / REDUCE)
  if (
    existingPosition &&
    (existingPosition.status === 'ENTRY_SIGNAL' ||
      existingPosition.status === 'ACTIVE_POSITION' ||
      existingPosition.status === 'HOLD' ||
      existingPosition.status === 'REDUCE')
  ) {
    const pos: V6ResearchPosition = { ...existingPosition, lastEvaluationTime: evaluatedAt };
    const price = latestPrice ?? pos.assumedEntryPrice ?? 0;
    const low = latestLow ?? price;
    const high = latestHigh ?? price;

    // Update trailing stop monotonically upward if Chandelier 2H is bullish and higher
    const ceLongStop =
      ce2h.isValid && ce2h.trendState === 'BULLISH' && typeof ce2h.metrics.longStop === 'number'
        ? ce2h.metrics.longStop
        : null;
    if (ceLongStop !== null) {
      if (pos.trailingStop === null || ceLongStop > pos.trailingStop) {
        pos.trailingStop = ceLongStop;
      }
    }

    // Check EXIT triggers (strict stop-loss priority)
    const activeStop = Math.max(pos.initialStop ?? -Infinity, pos.trailingStop ?? -Infinity);
    const stopBreached = Number.isFinite(activeStop) && low <= activeStop;
    const targetHit = pos.targetPrice !== null && high >= pos.targetPrice;
    const ceSellFlip = ce2h.isValid && ce2h.freshEvent === 'CE_SELL_REVERSAL';
    const dspStopExit =
      dspDaily.freshEvent === 'LONG_STOP' ||
      dspTactical?.freshEvent === 'LONG_STOP';
    const vcpFailedExit = vcpDaily.freshEvent === 'VCP_FAILED_BREAKOUT_EXIT';
    const srBearBreak = sr2h.isValid && sr2h.freshEvent === 'BEARISH_BREAKOUT';

    if (stopBreached) {
      exitReasons.push(
        `Stop-loss breached (low ${low.toFixed(2)} <= active stop ${activeStop.toFixed(2)}).`
      );
    }
    if (dspStopExit) {
      exitReasons.push('Daily/Tactical Swing Trader PRO triggered LONG_STOP exit.');
    }
    if (ceSellFlip) {
      exitReasons.push('Chandelier Exit (2H) flipped BEARISH (CE_SELL_REVERSAL).');
    }
    if (vcpFailedExit) {
      exitReasons.push('VCP-Minervini v2 failed-breakout invalidation triggered.');
    }
    if (srBearBreak) {
      exitReasons.push('LuxAlgo S&R (2H) triggered BEARISH_BREAKOUT below underlying support.');
    }

    if (exitReasons.length > 0 || (targetHit && !stopBreached)) {
      const exitPrice = stopBreached
        ? Math.min(price, activeStop)
        : targetHit
          ? pos.targetPrice!
          : price;
      const reason =
        exitReasons.length > 0
          ? exitReasons.join(' ')
          : `Target reached (${high.toFixed(2)} >= ${pos.targetPrice?.toFixed(2)}).`;
      if (targetHit && exitReasons.length === 0) {
        exitReasons.push(reason);
      }

      const realizedR =
        pos.assumedEntryPrice !== null && pos.initialRisk && pos.initialRisk > 0
          ? Number(((exitPrice - pos.assumedEntryPrice) / pos.initialRisk).toFixed(2))
          : null;

      pos.status = 'CLOSED';
      pos.exitReason = reason;
      pos.exitTime = latestCandleStart ?? evaluatedAt;
      pos.exitPrice = exitPrice;
      pos.realizedRMultiple = realizedR;

      events.push({
        eventType: stopBreached ? 'EXIT_STOP_LOSS' : targetHit ? 'EXIT_TARGET' : 'EXIT_SIGNAL',
        eventTime: latestCandleStart ?? evaluatedAt,
        price: exitPrice,
        reason,
      });

      // Return EXIT on the exit bar so dashboards clearly surface the exit event, while DB stores CLOSED
      return {
        positionState: 'EXIT',
        position: pos,
        events,
        exitReasons,
        reduceReasons,
      };
    }

    // Check REDUCE triggers (partial profit / weakening warnings)
    if (vcpDaily.freshEvent === 'VCP_MOMENTUM_WEAKENING') {
      reduceReasons.push('VCP momentum weakening (volume and True Range contracted below 5-bar average).');
    }
    if (sr2h.isValid && sr2h.freshEvent === 'RESISTANCE_REJECTION') {
      reduceReasons.push('LuxAlgo S&R (2H) detected resistance rejection near overhead zone.');
    }
    if (ce2h.isValid && ce2h.freshEvent === 'CE_STOP_TOUCHED') {
      reduceReasons.push('Price wicked into Chandelier 2H trailing stop without closing below.');
    }

    if (reduceReasons.length > 0) {
      pos.status = 'REDUCE';
      events.push({
        eventType: 'REDUCE_WARNING',
        eventTime: latestCandleStart ?? evaluatedAt,
        price,
        reason: reduceReasons.join(' '),
      });
      return {
        positionState: 'REDUCE',
        position: pos,
        events,
        exitReasons,
        reduceReasons,
      };
    }

    // Transition ENTRY_SIGNAL -> ACTIVE_POSITION on subsequent candle, or maintain HOLD
    const nextStatus: V6PositionStatus =
      pos.status === 'ENTRY_SIGNAL' && pos.entrySignalTime !== (latestCandleStart ?? evaluatedAt)
        ? 'ACTIVE_POSITION'
        : 'HOLD';
    pos.status = nextStatus;

    return {
      positionState: nextStatus,
      position: pos,
      events,
      exitReasons,
      reduceReasons,
    };
  }

  // 2. No active open position: check whether latest bar already exited a simulated DSP trade
  if (dspDaily.freshEvent === 'LONG_STOP' || dspTactical?.freshEvent === 'LONG_STOP') {
    exitReasons.push('Swing Trader PRO simulated trade hit stop-loss; flat / no new entry permitted on stop bar.');
    return {
      positionState: 'NO_POSITION',
      position: existingPosition,
      events,
      exitReasons,
      reduceReasons,
    };
  }

  // 3. Fresh valid entry trigger on fresh data
  if (isDataFresh && hasFreshValidEntry && riskPlan.isRiskValid && riskPlan.proposedEntry !== null) {
    const posId = `pos_${symbol}_${crypto.randomBytes(4).toString('hex')}`;
    const newPos: V6ResearchPosition = {
      id: posId,
      symbol,
      instrumentId,
      strategySetup: setupCategory,
      engineVersion: V6_CONFIG.engineVersion,
      status: 'ENTRY_SIGNAL',
      entrySignalTime: latestCandleStart ?? evaluatedAt,
      assumedExecutionTime: null, // Next-bar open execution in strict research simulation
      assumedEntryPrice: riskPlan.proposedEntry,
      initialStop: riskPlan.initialStop,
      initialRisk: riskPlan.riskPerShare,
      targetPrice: riskPlan.mechanicalTarget2R,
      trailingStop: riskPlan.trailingStop,
      lastEvaluationTime: evaluatedAt,
      exitReason: null,
      exitTime: null,
      exitPrice: null,
      realizedRMultiple: null,
      notes: 'Simulated research signal only (no live execution).',
    };
    events.push({
      eventType: 'ENTRY_SIGNAL_CREATED',
      eventTime: latestCandleStart ?? evaluatedAt,
      price: riskPlan.proposedEntry,
      reason: `Fresh ${setupCategory} entry signal with stop ${riskPlan.initialStop?.toFixed(2)} and realistic R:R ${riskPlan.realisticRewardRisk?.toFixed(2) ?? 'N/A'}.`,
    });
    return {
      positionState: 'ENTRY_SIGNAL',
      position: newPos,
      events,
      exitReasons,
      reduceReasons,
    };
  }

  // 4. Armed setup (VCP_READY / contraction / bull base) — NOT an executed buy
  if (isDataFresh && isSetupArmed) {
    return {
      positionState: 'SETUP_ARMED',
      position: existingPosition && existingPosition.status === 'CLOSED' ? existingPosition : null,
      events,
      exitReasons,
      reduceReasons,
    };
  }

  return {
    positionState: 'NO_POSITION',
    position: existingPosition && existingPosition.status === 'CLOSED' ? existingPosition : null,
    events,
    exitReasons,
    reduceReasons,
  };
}

export function loadActiveResearchPosition(db: DatabaseSync, symbol: string): V6ResearchPosition | null {
  const row = db
    .prepare(
      `SELECT * FROM v6_research_positions
       WHERE symbol = ? AND status IN ('SETUP_ARMED', 'ENTRY_SIGNAL', 'ACTIVE_POSITION', 'HOLD', 'REDUCE')
       ORDER BY last_evaluation_time DESC LIMIT 1`
    )
    .get(symbol) as Record<string, unknown> | undefined;

  if (!row) return null;
  return mapRowToPosition(row);
}

export function loadAllResearchPositions(db: DatabaseSync, includeClosed = true): V6ResearchPosition[] {
  const sql = includeClosed
    ? `SELECT * FROM v6_research_positions ORDER BY last_evaluation_time DESC LIMIT 200`
    : `SELECT * FROM v6_research_positions WHERE status != 'CLOSED' ORDER BY last_evaluation_time DESC LIMIT 200`;
  const rows = db.prepare(sql).all() as Array<Record<string, unknown>>;
  return rows.map(mapRowToPosition);
}

export function persistLifecycleUpdate(
  db: DatabaseSync,
  position: V6ResearchPosition | null,
  events: LifecycleTransitionOutput['events']
): void {
  if (!position) return;

  db.prepare(`
    INSERT INTO v6_research_positions (
      id, symbol, instrument_id, strategy_setup, engine_version, status,
      entry_signal_time, assumed_execution_time, assumed_entry_price,
      initial_stop, initial_risk, target_price, trailing_stop,
      last_evaluation_time, exit_reason, exit_time, exit_price,
      realized_r_multiple, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      status = excluded.status,
      trailing_stop = excluded.trailing_stop,
      last_evaluation_time = excluded.last_evaluation_time,
      exit_reason = excluded.exit_reason,
      exit_time = excluded.exit_time,
      exit_price = excluded.exit_price,
      realized_r_multiple = excluded.realized_r_multiple,
      notes = excluded.notes
  `).run(
    position.id,
    position.symbol,
    position.instrumentId,
    position.strategySetup,
    position.engineVersion,
    position.status,
    position.entrySignalTime,
    position.assumedExecutionTime,
    position.assumedEntryPrice,
    position.initialStop,
    position.initialRisk,
    position.targetPrice,
    position.trailingStop,
    position.lastEvaluationTime,
    position.exitReason,
    position.exitTime,
    position.exitPrice,
    position.realizedRMultiple,
    position.notes
  );

  const evStmt = db.prepare(`
    INSERT INTO v6_trade_events (position_id, symbol, event_type, event_time, price, reason, payload_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const ev of events) {
    evStmt.run(
      position.id,
      position.symbol,
      ev.eventType,
      ev.eventTime,
      ev.price,
      ev.reason,
      JSON.stringify(ev)
    );
  }
}

function mapRowToPosition(r: Record<string, unknown>): V6ResearchPosition {
  return {
    id: String(r.id),
    symbol: String(r.symbol),
    instrumentId: String(r.instrument_id),
    strategySetup: String(r.strategy_setup),
    engineVersion: String(r.engine_version),
    status: r.status as V6PositionStatus,
    entrySignalTime: (r.entry_signal_time as string | null) ?? null,
    assumedExecutionTime: (r.assumed_execution_time as string | null) ?? null,
    assumedEntryPrice: typeof r.assumed_entry_price === 'number' ? r.assumed_entry_price : null,
    initialStop: typeof r.initial_stop === 'number' ? r.initial_stop : null,
    initialRisk: typeof r.initial_risk === 'number' ? r.initial_risk : null,
    targetPrice: typeof r.target_price === 'number' ? r.target_price : null,
    trailingStop: typeof r.trailing_stop === 'number' ? r.trailing_stop : null,
    lastEvaluationTime: String(r.last_evaluation_time),
    exitReason: (r.exit_reason as string | null) ?? null,
    exitTime: (r.exit_time as string | null) ?? null,
    exitPrice: typeof r.exit_price === 'number' ? r.exit_price : null,
    realizedRMultiple: typeof r.realized_r_multiple === 'number' ? r.realized_r_multiple : null,
    notes: (r.notes as string | null) ?? null,
  };
}
