import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Bell,
  Bookmark,
  LayoutDashboard,
  LogOut,
  Moon,
  RefreshCw,
  Search,
  Settings as SettingsIcon,
  SlidersHorizontal,
  Sun,
} from 'lucide-react';
import { AuthGate } from './components/AuthGate';
import { apiFetch, getAuthToken, setAuthToken } from './lib/api';
import { Dashboard } from './pages/Dashboard';
import { formatInr, formatIstShort, type V7DashboardResponse, type V7PersistedAlert, type V7SyncProgress } from './v7Types';

type Destination = 'dashboard' | 'scanner' | 'watchlist' | 'settings' | 'stock';

const MarketScanner = React.lazy(() => import('./pages/MarketScanner').then(m => ({ default: m.MarketScanner })));
const Settings = React.lazy(() => import('./pages/Settings').then(m => ({ default: m.Settings })));
const StockDetails = React.lazy(() => import('./pages/StockDetails').then(m => ({ default: m.StockDetails })));
const Watchlist = React.lazy(() => import('./pages/Watchlist').then(m => ({ default: m.Watchlist })));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      retry: 1,
    },
  },
});

function parseRoute(pathname: string): { dest: Destination; symbol: string | null } {
  const clean = pathname.replace(/\/+$/, '') || '/';
  if (clean === '/' || clean === '/dashboard') return { dest: 'dashboard', symbol: null };
  if (clean === '/scanner') return { dest: 'scanner', symbol: null };
  if (clean === '/watchlist') return { dest: 'watchlist', symbol: null };
  if (clean === '/settings') return { dest: 'settings', symbol: null };
  if (clean.startsWith('/stock/')) {
    const sym = decodeURIComponent(clean.slice('/stock/'.length)).trim().toUpperCase();
    if (sym) return { dest: 'stock', symbol: sym };
  }
  // Safe redirect for obsolete URLs (/lab, /data, /archive, /v5, etc.)
  return { dest: 'dashboard', symbol: null };
}

const Shell: React.FC<{ onLogout: () => void }> = ({ onLogout }) => {
  const qc = useQueryClient();
  const initial = useMemo(() => parseRoute(window.location.pathname), []);
  const [dest, setDest] = useState<Destination>(initial.dest);
  const [activeSymbol, setActiveSymbol] = useState<string | null>(initial.symbol);
  const [selectedUniverse, setSelectedUniverse] = useState<string>('NIFTY_500');
  const [dark, setDark] = useState<boolean>(true);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [showSuggestions, setShowSuggestions] = useState<boolean>(false);
  const [alertsOpen, setAlertsOpen] = useState<boolean>(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const searchBoxRef = useRef<HTMLDivElement | null>(null);

  // Cleanly rewrite obsolete URLs to '/'
  useEffect(() => {
    const cur = window.location.pathname;
    const parsed = parseRoute(cur);
    if (
      cur !== '/' &&
      cur !== '/dashboard' &&
      cur !== '/scanner' &&
      cur !== '/watchlist' &&
      cur !== '/settings' &&
      !cur.startsWith('/stock/')
    ) {
      window.history.replaceState({}, '', '/');
      setDest('dashboard');
      setActiveSymbol(null);
    } else if (parsed.dest !== dest) {
      setDest(parsed.dest);
      setActiveSymbol(parsed.symbol);
    }
    const onPop = () => {
      const next = parseRoute(window.location.pathname);
      setDest(next.dest);
      setActiveSymbol(next.symbol);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
  }, [dark]);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(e.target as Node)) {
        setShowSuggestions(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  const navigate = useCallback((nextDest: Destination, symbol?: string) => {
    setDest(nextDest);
    if (nextDest === 'stock' && symbol) {
      const clean = symbol.trim().toUpperCase();
      setActiveSymbol(clean);
      window.history.pushState({}, '', `/stock/${encodeURIComponent(clean)}`);
    } else {
      setActiveSymbol(null);
      const pathMap: Record<Exclude<Destination, 'stock'>, string> = {
        dashboard: '/',
        scanner: '/scanner',
        watchlist: '/watchlist',
        settings: '/settings',
      };
      window.history.pushState({}, '', pathMap[nextDest === 'stock' ? 'dashboard' : nextDest]);
    }
  }, []);

  const dashboardQuery = useQuery({
    queryKey: ['v7-dashboard', selectedUniverse],
    queryFn: () =>
      apiFetch<V7DashboardResponse>(
        `/api/v7/dashboard?universeId=${encodeURIComponent(selectedUniverse)}`
      ),
    refetchInterval: q => q.state.data?.syncRunning && q.state.data.syncProgress?.status !== 'RUNNING'
      ? 3000 : 30_000,
  });

  const searchSuggestionsQuery = useQuery({
    queryKey: ['symbol-search', searchQuery],
    queryFn: () =>
      apiFetch<{ instruments: Array<{ symbol: string; companyName: string }> }>(
        `/api/instruments/search?q=${encodeURIComponent(searchQuery.trim())}&limit=8`
      ),
    enabled: searchQuery.trim().length >= 1,
  });

  const handleSyncAndScan = async () => {
    setSyncError(null);
    try {
      await apiFetch('/api/v7/sync-and-scan', {
        method: 'POST',
        body: JSON.stringify({ universeId: selectedUniverse }),
      });
      await qc.invalidateQueries({ queryKey: ['v7-dashboard'] });
      await qc.invalidateQueries({ queryKey: ['v7-scanner'] });
      await qc.invalidateQueries({ queryKey: ['v7-coverage'] });
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Sync & Scan failed.');
    }
  };

  const handleAckAlerts = async () => {
    try {
      await apiFetch('/api/v7/alerts/ack', { method: 'POST', body: JSON.stringify({}) });
      await qc.invalidateQueries({ queryKey: ['v7-dashboard'] });
    } catch {
      // non-fatal
    }
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const sym = searchQuery.trim().toUpperCase();
    if (!sym) return;
    setShowSuggestions(false);
    setSearchQuery('');
    navigate('stock', sym);
  };

  const dash = dashboardQuery.data;
  const syncRunning = Boolean(dash?.syncRunning);
  // Wait on the small status response between updates. This lets request-based
  // hosts keep processing a scan while the dashboard is observing it.
  const syncRunId = syncRunning && dash?.syncProgress?.status === 'RUNNING' ? dash.syncProgress.runId : undefined;
  const progressQuery = useQuery({
    queryKey: ['v7-sync-status', selectedUniverse, syncRunId],
    enabled: Boolean(syncRunId),
    queryFn: ({ signal }) => {
      const current = qc.getQueryData<V7DashboardResponse>(['v7-dashboard', selectedUniverse]);
      const query = new URLSearchParams({
        universeId: selectedUniverse,
        waitForRunId: syncRunId ?? '',
        after: String(current?.syncProgress?.processedSymbols ?? 0),
      });
      return apiFetch<{ syncRunning: boolean; progress: V7SyncProgress | null }>(
        `/api/v7/sync-status?${query}`, { signal }
      );
    },
    refetchInterval: q => q.state.error || (q.state.data && q.state.data.progress?.runId !== syncRunId) ? 3000 : 250,
    refetchIntervalInBackground: true,
  });
  const lastDashboardRefresh = useRef(0);
  useEffect(() => {
    if (!syncRunId || !progressQuery.data) return;
    const observed = progressQuery.data;
    const current = qc.getQueryData<V7DashboardResponse>(['v7-dashboard', selectedUniverse]);
    if (observed.syncRunning && observed.progress?.runId === syncRunId) {
      if (observed.progress.processedSymbols === current?.syncProgress?.processedSymbols) return;
      // Keep the small progress counter current without rebuilding every table for every symbol.
      if (current?.syncRunning && current.syncProgress?.runId === syncRunId) {
        qc.setQueryData(['v7-dashboard', selectedUniverse], { ...current, syncProgress: observed.progress });
      }
      if (Date.now() - lastDashboardRefresh.current < 2500) return;
    }
    lastDashboardRefresh.current = Date.now();
    for (const key of ['v7-dashboard', 'v7-runs', 'v7-coverage']) {
      void qc.invalidateQueries({ queryKey: [key, selectedUniverse] }, { cancelRefetch: false });
    }
  }, [progressQuery.data, syncRunId, selectedUniverse, qc]);

  const prevSyncRunningRef = useRef<boolean>(false);
  const prevRunIdRef = useRef<string | null>(null);

  useEffect(() => {
    const prevRunning = prevSyncRunningRef.current;
    const prevRunId = prevRunIdRef.current;
    const currentRunId = dash?.runId ?? null;
    prevSyncRunningRef.current = syncRunning;
    prevRunIdRef.current = currentRunId;

    if ((prevRunning && !syncRunning) || (currentRunId && prevRunId && currentRunId !== prevRunId)) {
      void qc.invalidateQueries({ queryKey: ['v7-scanner'] });
      void qc.invalidateQueries({ queryKey: ['v7-coverage'] });
      void qc.invalidateQueries({ queryKey: ['v7-runs'] });
      void qc.invalidateQueries({ queryKey: ['v7-watchlist-evals'] });
      void qc.invalidateQueries({ queryKey: ['v7-symbol'] });
    }
  }, [syncRunning, dash?.runId, qc]);

  const alerts: V7PersistedAlert[] = dash?.alerts ?? [];
  const unreadCount = dash?.unacknowledgedAlertsCount ?? 0;

  const navItems: Array<{ id: Exclude<Destination, 'stock'>; label: string; icon: React.ReactNode }> = [
    { id: 'dashboard', label: 'Dashboard', icon: <LayoutDashboard className="w-4 h-4" /> },
    { id: 'scanner', label: 'Market Scanner', icon: <SlidersHorizontal className="w-4 h-4" /> },
    { id: 'watchlist', label: 'Watchlist', icon: <Bookmark className="w-4 h-4" /> },
    { id: 'settings', label: 'Settings', icon: <SettingsIcon className="w-4 h-4" /> },
  ];

  return (
    <div className="min-h-screen bg-[#0B0F17] text-slate-100 flex flex-col">
      {/* Top Header */}
      <header className="sticky top-0 z-30 border-b border-slate-800 bg-[#0D1320]/95 backdrop-blur">
        <div className="max-w-7xl mx-auto px-3 sm:px-5 py-2.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-4">
            <button
              type="button"
              onClick={() => navigate('dashboard')}
              className="flex items-center gap-2 text-left"
            >
              <span className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-emerald-600 text-white font-bold text-sm">
                ML
              </span>
              <span className="font-semibold tracking-tight text-slate-100 text-base">
                MarketLens
              </span>
            </button>

            <nav aria-label="Main navigation" className="hidden md:flex items-center gap-1">
              {navItems.map((item) => {
                const active = dest === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => navigate(item.id)}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${
                      active
                        ? 'bg-slate-800 text-emerald-400 border border-slate-700'
                        : 'text-slate-300 hover:text-slate-100 hover:bg-slate-800/50'
                    }`}
                  >
                    {item.icon}
                    {item.label}
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="flex items-center gap-2 flex-1 md:flex-initial justify-end">
            {/* Symbol Search */}
            <div ref={searchBoxRef} className="relative w-full max-w-[220px]">
              <form onSubmit={handleSearchSubmit}>
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={searchQuery}
                  onFocus={() => setShowSuggestions(true)}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setShowSuggestions(true);
                  }}
                  placeholder="Search NSE symbol..."
                  aria-label="Search NSE symbol"
                  className="w-full pl-8 pr-3 py-1.5 text-xs rounded-md border border-slate-700 bg-[#0B0F17] text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                />
              </form>
              {showSuggestions &&
                searchQuery.trim().length > 0 &&
                (searchSuggestionsQuery.data?.instruments?.length ?? 0) > 0 && (
                  <div className="absolute right-0 left-0 mt-1 rounded-md border border-slate-700 bg-[#111827] shadow-lg overflow-hidden z-40">
                    {searchSuggestionsQuery.data!.instruments.map((inst) => (
                      <button
                        key={inst.symbol}
                        type="button"
                        onClick={() => {
                          setShowSuggestions(false);
                          setSearchQuery('');
                          navigate('stock', inst.symbol);
                        }}
                        className="w-full text-left px-3 py-2 text-xs hover:bg-slate-800 flex items-center justify-between gap-2"
                      >
                        <span className="font-semibold text-slate-100">{inst.symbol}</span>
                        <span className="text-slate-400 truncate max-w-[120px]">{inst.companyName}</span>
                      </button>
                    ))}
                  </div>
                )}
            </div>

            {/* Single Primary Action: Sync & Scan */}
            <button
              type="button"
              onClick={handleSyncAndScan}
              disabled={syncRunning}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white whitespace-nowrap transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncRunning ? 'animate-spin' : ''}`} />
              {syncRunning ? 'Syncing...' : 'Sync & Scan'}
            </button>

            {/* Alerts Popover */}
            <div className="relative">
              <button
                type="button"
                onClick={() => setAlertsOpen((v) => !v)}
                aria-label="Alerts"
                className="relative p-1.5 rounded-md border border-slate-700 bg-slate-900 hover:bg-slate-800 text-slate-300"
              >
                <Bell className="w-4 h-4" />
                {unreadCount > 0 && (
                  <span className="absolute -top-1 -right-1 min-w-[16px] h-4 px-1 rounded-full bg-emerald-500 text-[10px] font-bold text-slate-950 flex items-center justify-center">
                    {unreadCount}
                  </span>
                )}
              </button>

              {alertsOpen && (
                <div className="absolute right-0 mt-2 w-80 sm:w-96 rounded-lg border border-slate-700 bg-[#111827] shadow-xl z-50 overflow-hidden">
                  <div className="flex items-center justify-between px-3 py-2 border-b border-slate-800">
                    <span className="text-xs font-semibold text-slate-200">
                      Deduplicated Alerts ({alerts.length})
                    </span>
                    {unreadCount > 0 && (
                      <button
                        type="button"
                        onClick={handleAckAlerts}
                        className="text-[11px] text-emerald-400 hover:text-emerald-300"
                      >
                        Mark all read
                      </button>
                    )}
                  </div>
                  <div className="max-h-80 overflow-y-auto divide-y divide-slate-800">
                    {alerts.length === 0 ? (
                      <div className="p-4 text-xs text-slate-400">
                        No live alerts yet. Cached snapshots never emit alerts.
                      </div>
                    ) : (
                      alerts.map((a) => (
                        <button
                          key={a.id}
                          type="button"
                          onClick={() => {
                            setAlertsOpen(false);
                            navigate('stock', a.symbol);
                          }}
                          className={`w-full text-left p-3 hover:bg-slate-800/60 transition-colors ${
                            a.acknowledged ? 'opacity-70' : ''
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-emerald-300">{a.title}</span>
                            <span className="text-[10px] text-slate-400">
                              {formatIstShort(a.eventTime)}
                            </span>
                          </div>
                          <p className="text-xs text-slate-300 mt-1 line-clamp-2">{a.message}</p>
                          <div className="text-[10px] font-mono text-slate-400 mt-1">
                            Px {formatInr(a.price)} · Trig {formatInr(a.triggerPrice)} · Res {formatInr(a.resistancePrice)} · Inv {formatInr(a.invalidationPrice)}
                          </div>
                        </button>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => setDark((d) => !d)}
              aria-label="Toggle theme"
              className="p-1.5 rounded-md border border-slate-700 bg-slate-900 hover:bg-slate-800 text-slate-300"
            >
              {dark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>

            <button
              type="button"
              onClick={onLogout}
              aria-label="Lock terminal"
              className="p-1.5 rounded-md border border-slate-700 bg-slate-900 hover:bg-slate-800 text-slate-300"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Mobile Bottom-of-Header Nav */}
        <nav
          aria-label="Mobile navigation"
          className="md:hidden border-t border-slate-800 px-2 py-1.5 flex items-center justify-around gap-1"
        >
          {navItems.map((item) => {
            const active = dest === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => navigate(item.id)}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded text-xs font-medium ${
                  active ? 'bg-slate-800 text-emerald-400' : 'text-slate-400'
                }`}
              >
                {item.icon}
                <span>{item.label === 'Market Scanner' ? 'Scanner' : item.label}</span>
              </button>
            );
          })}
        </nav>
      </header>

      {syncError && (
        <div className="max-w-7xl mx-auto w-full px-3 sm:px-5 pt-3">
          <div className="rounded-md border border-rose-800 bg-rose-950/50 px-3 py-2 text-xs text-rose-300">
            {syncError}
          </div>
        </div>
      )}

      {/* Main Content */}
      <React.Suspense fallback={<div role="status" className="mx-auto py-5">Loading…</div>}>
        <main className="flex-1 max-w-7xl mx-auto w-full px-3 sm:px-5 py-5">
          {dest === 'dashboard' && (
            <Dashboard
              data={dash}
              isLoading={dashboardQuery.isLoading}
              selectedUniverse={selectedUniverse}
              onUniverseChange={setSelectedUniverse}
              onSelectSymbol={(sym) => navigate('stock', sym)}
            />
          )}
          {dest === 'scanner' && (
            <MarketScanner
              selectedUniverse={selectedUniverse}
              onUniverseChange={setSelectedUniverse}
              onSelectSymbol={(sym) => navigate('stock', sym)}
            />
          )}
          {dest === 'watchlist' && (
            <Watchlist onSelectSymbol={(sym) => navigate('stock', sym)} />
          )}
          {dest === 'settings' && (
            <Settings selectedUniverse={selectedUniverse} />
          )}
          {dest === 'stock' && activeSymbol && (
            <StockDetails
              symbol={activeSymbol}
              onBack={() => navigate('dashboard')}
            />
          )}
        </main>
      </React.Suspense>
    </div>
  );
};

export function App() {
  const [authReady, setAuthReady] = useState(false);
  const [authenticated, setAuthenticated] = useState<boolean>(Boolean(getAuthToken()));
  const [authStatus, setAuthStatus] = useState<{
    requiresSetup: boolean;
    configuredViaEnv: boolean;
  }>({ requiresSetup: false, configuredViaEnv: false });

  useEffect(() => {
    fetch('/api/auth/status')
      .then((r) => r.json())
      .then((d: { requiresSetup?: boolean; configuredViaEnv?: boolean }) => {
        setAuthStatus({
          requiresSetup: Boolean(d.requiresSetup),
          configuredViaEnv: Boolean(d.configuredViaEnv),
        });
      })
      .catch(() => {})
      .finally(() => setAuthReady(true));
  }, []);

  if (!authReady) {
    return (
      <div className="min-h-screen bg-[#0B0F17] flex items-center justify-center text-sm text-slate-400">
        Initializing MarketLens...
      </div>
    );
  }

  if (!authenticated) {
    return (
      <AuthGate
        requiresSetup={authStatus.requiresSetup}
        configuredViaEnv={authStatus.configuredViaEnv}
        onAuthenticated={() => setAuthenticated(true)}
      />
    );
  }

  return (
    <QueryClientProvider client={queryClient}>
      <Shell
        onLogout={() => {
          setAuthToken(null);
          setAuthenticated(false);
        }}
      />
    </QueryClientProvider>
  );
}

export default App;
