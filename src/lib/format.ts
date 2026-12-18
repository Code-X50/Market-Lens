export function formatInr(val: number): string {
  return val.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export function formatIstTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return `${new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms))} IST`;
}

export function formatIstCompact(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

export function toUtcChartSeconds(candleStart: string | undefined, sessionDate: string): number {
  if (candleStart) {
    const ms = Date.parse(candleStart);
    if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  }
  const fallback = Date.parse(`${sessionDate}T15:15:00+05:30`);
  return Number.isFinite(fallback) ? Math.floor(fallback / 1000) : Math.floor(Date.now() / 1000);
}
