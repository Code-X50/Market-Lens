import React, { useEffect, useRef } from 'react';
import {
  CandlestickSeries,
  ColorType,
  createChart,
  HistogramSeries,
  LineStyle,
  type UTCTimestamp,
} from 'lightweight-charts';

export interface SimpleCandleRow {
  session_date?: string;
  sessionDate?: string;
  candle_start?: string;
  candleStart?: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

interface StockChartsProps {
  candles: SimpleCandleRow[];
  timeframe: '1d' | '30m';
  triggerLevel?: number | null;
  mainResistance?: number | null;
  invalidationLevel?: number | null;
}

export const StockCharts: React.FC<StockChartsProps> = ({
  candles,
  timeframe,
  triggerLevel,
  mainResistance,
  invalidationLevel,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || candles.length === 0) return;

    const chart = createChart(el, {
      width: el.clientWidth,
      height: 360,
      layout: {
        background: { type: ColorType.Solid, color: '#0F1522' },
        textColor: '#94A3B8',
      },
      grid: {
        vertLines: { color: '#1E293B' },
        horzLines: { color: '#1E293B' },
      },
      rightPriceScale: {
        borderColor: '#1E293B',
      },
      timeScale: {
        borderColor: '#1E293B',
        timeVisible: timeframe === '30m',
        secondsVisible: false,
      },
      crosshair: {
        vertLine: { color: '#475569', labelBackgroundColor: '#1E293B' },
        horzLine: { color: '#475569', labelBackgroundColor: '#1E293B' },
      },
    });

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: '#10B981',
      downColor: '#F43F5E',
      borderVisible: false,
      wickUpColor: '#10B981',
      wickDownColor: '#F43F5E',
    });

    const volSeries = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: '',
    });
    volSeries.priceScale().applyOptions({
      scaleMargins: { top: 0.82, bottom: 0 },
    });

    const seenTimes = new Set<number>();
    const candleData: Array<{
      time: UTCTimestamp;
      open: number;
      high: number;
      low: number;
      close: number;
    }> = [];
    const volData: Array<{ time: UTCTimestamp; value: number; color: string }> = [];

    for (const c of candles) {
      const rawTime =
        timeframe === '30m'
          ? c.candle_start ?? c.candleStart
          : `${c.session_date ?? c.sessionDate}T09:15:00+05:30`;
      if (!rawTime) continue;
      const sec = Math.floor(new Date(rawTime).getTime() / 1000);
      if (!Number.isFinite(sec) || seenTimes.has(sec)) continue;
      seenTimes.add(sec);
      const t = sec as UTCTimestamp;
      candleData.push({
        time: t,
        open: Number(c.open),
        high: Number(c.high),
        low: Number(c.low),
        close: Number(c.close),
      });
      volData.push({
        time: t,
        value: Number(c.volume ?? 0),
        color: Number(c.close) >= Number(c.open) ? 'rgba(16, 185, 129, 0.25)' : 'rgba(244, 63, 94, 0.25)',
      });
    }

    candleData.sort((a, b) => a.time - b.time);
    volData.sort((a, b) => a.time - b.time);

    candleSeries.setData(candleData);
    volSeries.setData(volData);

    if (mainResistance && mainResistance > 0) {
      candleSeries.createPriceLine({
        price: mainResistance,
        color: '#F59E0B',
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: 'Main Resistance',
      });
    }
    if (triggerLevel && triggerLevel > 0) {
      candleSeries.createPriceLine({
        price: triggerLevel,
        color: '#38BDF8',
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        axisLabelVisible: true,
        title: 'Early Trigger',
      });
    }
    if (invalidationLevel && invalidationLevel > 0) {
      candleSeries.createPriceLine({
        price: invalidationLevel,
        color: '#F43F5E',
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: 'Invalidation',
      });
    }

    chart.timeScale().fitContent();

    const ro = new ResizeObserver(() => {
      if (containerRef.current) {
        chart.applyOptions({ width: containerRef.current.clientWidth });
      }
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      chart.remove();
    };
  }, [candles, timeframe, triggerLevel, mainResistance, invalidationLevel]);

  if (candles.length === 0) {
    return (
      <div className="h-[320px] flex items-center justify-center rounded-lg border border-slate-800 bg-[#0F1522] text-sm text-slate-400">
        No {timeframe.toUpperCase()} candles stored locally yet. Run Sync &amp; Scan to load history.
      </div>
    );
  }

  return <div ref={containerRef} className="w-full h-[360px] rounded-lg overflow-hidden border border-slate-800" />;
};
