import React, { useState } from 'react';
import { Eye, EyeOff, Lock, ShieldCheck } from 'lucide-react';
import { apiFetch, setAuthToken } from '../lib/api';

interface AuthGateProps {
  requiresSetup: boolean;
  configuredViaEnv: boolean;
  onAuthenticated: () => void;
}

export const AuthGate: React.FC<AuthGateProps> = ({
  requiresSetup,
  configuredViaEnv,
  onAuthenticated,
}) => {
  const [passcode, setPasscode] = useState('');
  const [confirmPasscode, setConfirmPasscode] = useState('');
  const [showPasscode, setShowPasscode] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (requiresSetup) {
      if (passcode.length < 4) {
        setError('Passcode must be at least 4 characters.');
        return;
      }
      if (passcode !== confirmPasscode) {
        setError('Passcodes do not match.');
        return;
      }
    }

    setSubmitting(true);
    try {
      const endpoint = requiresSetup ? '/api/auth/claim' : '/api/auth/login';
      const res = await apiFetch<{ token: string }>(endpoint, {
        method: 'POST',
        body: JSON.stringify({ passcode }),
      });
      setAuthToken(res.token);
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-[#0B0F17] px-4 py-12">
      <div className="w-full max-w-md border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] rounded-lg p-6">
        <div className="flex items-center gap-3 mb-4">
          <div className="p-2 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200">
            {requiresSetup ? <ShieldCheck className="w-5 h-5" /> : <Lock className="w-5 h-5" />}
          </div>
          <div>
            <h1 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
              {requiresSetup ? 'Claim MarketLens Research Terminal' : 'Unlock MarketLens Terminal'}
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              NSE/BSE Quantitative Swing Trading Scanner · Private Research
            </p>
          </div>
        </div>

        <p className="text-sm text-slate-600 dark:text-slate-300 mb-5 leading-relaxed">
          {requiresSetup
            ? 'Set an initial researcher passcode to protect imported market datasets, API credentials, and scan snapshots.'
            : configuredViaEnv
              ? 'Enter the exact MARKETLENS_ADMIN_PASSCODE value configured in your Secrets / environment to unlock.'
              : 'Enter your researcher passcode to unlock the terminal session.'}
        </p>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label
              htmlFor="auth-passcode"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
            >
              {requiresSetup ? 'Create Passcode (min 4 characters)' : 'Researcher Passcode'}
            </label>
            <div className="relative">
              <input
                id="auth-passcode"
                type={showPasscode ? 'text' : 'password'}
                value={passcode}
                onChange={(e) => setPasscode(e.target.value)}
                className="w-full pl-3 pr-10 py-2 text-sm rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0B0F17] text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-600"
                placeholder="Enter passcode"
                required
                autoFocus
              />
              <button
                type="button"
                onClick={() => setShowPasscode((prev) => !prev)}
                aria-label={showPasscode ? 'Hide passcode' : 'Show passcode'}
                className="absolute inset-y-0 right-0 flex items-center px-3 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
              >
                {showPasscode ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {requiresSetup && (
            <div>
              <label
                htmlFor="auth-passcode-confirm"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
              >
                Confirm Passcode
              </label>
              <input
                id="auth-passcode-confirm"
                type={showPasscode ? 'text' : 'password'}
                value={confirmPasscode}
                onChange={(e) => setConfirmPasscode(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0B0F17] text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-600"
                placeholder="Re-enter passcode"
                required
              />
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="text-xs text-rose-700 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 rounded-md px-3 py-2"
            >
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full py-2.5 px-4 text-sm font-medium rounded-md bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white transition-colors"
          >
            {submitting
              ? 'Verifying...'
              : requiresSetup
                ? 'Set Passcode & Open Terminal'
                : 'Sign In'}
          </button>
        </form>
      </div>
    </div>
  );
};
