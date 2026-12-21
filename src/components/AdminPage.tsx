import React, { useCallback, useEffect, useState } from 'react';
import { Check, Copy, Download, LogOut, RefreshCw, Sparkles } from 'lucide-react';
import {
  AdminDashboardResponse,
  api,
  getAdminToken,
  setAdminToken,
} from '../lib/api.ts';
import {
  AppSettings,
  AutoDifficulty,
  AutoRiskSettings,
  BallColor,
  COLOR_PALETTE,
  CryptoNetwork,
  DEFAULT_APP_SETTINGS,
  DEFAULT_AUTO_RISK_SETTINGS,
  DEFAULT_STAKE_WIN_CHANCE_PCT,
  FIXED_STAKE_TIERS,
  GAME_MODES,
  GameMode,
  ROOM_CONFIGS,
} from '../shared/types.ts';
import { BallChip, BrandMark } from './MiniApp.tsx';

interface AdminPageProps {
  refreshSignal: number;
  onToast: (message: string, tone: 'success' | 'error' | 'info') => void;
}

type AdminTab = 'rounds' | 'withdrawals' | 'deposits' | 'users' | 'settings' | 'integrations';

export function AdminPage({ refreshSignal, onToast }: AdminPageProps) {
  const [authSource, setAuthSource] = useState<'env' | 'claimed' | 'unclaimed' | 'loading'>('loading');
  const [signedIn, setSignedIn] = useState<boolean>(Boolean(getAdminToken()));
  const [passcode, setPasscode] = useState('');
  const [confirmPasscode, setConfirmPasscode] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [dashboard, setDashboard] = useState<AdminDashboardResponse | null>(null);
  const [loadingDash, setLoadingDash] = useState(false);
  const [tab, setTab] = useState<AdminTab>('rounds');

  // Room winner picker state
  const [selectedMode, setSelectedMode] = useState<GameMode>('30s');
  const [draftBalls, setDraftBalls] = useState<BallColor[]>([
    'red',
    'green',
    'blue',
    'yellow',
  ]);
  const [estimate, setEstimate] = useState<{
    totalStake: number;
    estimatedPayout: number;
    projectedProfit: number;
  } | null>(null);

  // Per-withdrawal & per-deposit inputs
  const [utrMap, setUtrMap] = useState<Record<string, string>>({});
  const [reasonMap, setReasonMap] = useState<Record<string, string>>({});
  const [depRejectReasonMap, setDepRejectReasonMap] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Non-secret operational settings draft
  const [settingsDraft, setSettingsDraft] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);

  // Server-only Auto Win-Chance & Fixed Stake Tier Curve draft
  const [autoRiskDraft, setAutoRiskDraft] = useState<AutoRiskSettings>({
    ...DEFAULT_AUTO_RISK_SETTINGS,
    stakeTierWinChancePct: { ...DEFAULT_STAKE_WIN_CHANCE_PCT },
  });
  const [autoRiskDirty, setAutoRiskDirty] = useState(false);
  const [savingAutoRisk, setSavingAutoRisk] = useState(false);

  // User balance adjuster & IP blocking
  const [adjustUserId, setAdjustUserId] = useState<string | null>(null);
  const [adjustAction, setAdjustAction] = useState<'credit' | 'debit'>('credit');
  const [adjustAmount, setAdjustAmount] = useState('');
  const [adjustNote, setAdjustNote] = useState('');
  const [blockIpInput, setBlockIpInput] = useState('');
  const [blockIpReason, setBlockIpReason] = useState('');

  const checkAuthStatus = useCallback(async () => {
    try {
      const res = await api.getAdminAuthStatus();
      setAuthSource(res.source);
    } catch {
      setAuthSource('claimed');
    }
  }, []);

  const loadDashboard = useCallback(async () => {
    if (!getAdminToken()) return;
    setLoadingDash(true);
    try {
      const data = await api.getAdminDashboard();
      setDashboard(data);
      if (!settingsDirty && data.settings) {
        setSettingsDraft(data.settings);
      }
      if (!autoRiskDirty && data.autoRisk) {
        setAutoRiskDraft({
          ...DEFAULT_AUTO_RISK_SETTINGS,
          ...data.autoRisk,
          stakeTierWinChancePct: {
            ...DEFAULT_STAKE_WIN_CHANCE_PCT,
            ...(data.autoRisk.stakeTierWinChancePct || {}),
          },
        });
      }
    } catch (err) {
      if (err instanceof Error && err.message.toLowerCase().includes('admin')) {
        setAdminToken(null);
        setSignedIn(false);
      }
      onToast(err instanceof Error ? err.message : 'Failed to load admin data', 'error');
    } finally {
      setLoadingDash(false);
    }
  }, [onToast, settingsDirty, autoRiskDirty]);

  useEffect(() => {
    void checkAuthStatus();
  }, [checkAuthStatus]);

  useEffect(() => {
    if (signedIn) {
      void loadDashboard();
    }
  }, [signedIn, refreshSignal, loadDashboard]);

  // Sync draft winner picker whenever mode changes
  useEffect(() => {
    const cfg = ROOM_CONFIGS[selectedMode];
    const currentRound = dashboard?.rounds[selectedMode];
    if (currentRound?.overrideBalls && currentRound.overrideBalls.length === cfg.slotCount) {
      setDraftBalls(currentRound.overrideBalls);
    } else if (dashboard?.smartPreview[selectedMode]?.length === cfg.slotCount) {
      setDraftBalls(dashboard.smartPreview[selectedMode]);
    } else {
      setDraftBalls(Array.from({ length: cfg.slotCount }, (_, i) => cfg.colors[i % cfg.colors.length]));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedMode]);

  // Fetch live payout preview whenever admin edits draft winner balls
  useEffect(() => {
    if (!signedIn || !dashboard) return;
    const cfg = ROOM_CONFIGS[selectedMode];
    if (draftBalls.length !== cfg.slotCount) return;

    let cancelled = false;
    void api
      .estimatePayout(selectedMode, draftBalls)
      .then((res) => {
        if (!cancelled) setEstimate(res);
      })
      .catch(() => {
        if (!cancelled) setEstimate(null);
      });
    return () => {
      cancelled = true;
    };
  }, [signedIn, dashboard, selectedMode, draftBalls]);

  const handleCopy = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1600);
    } catch {
      onToast('Copy failed', 'error');
    }
  };

  const handleSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    if (passcode.length < 8) {
      setAuthError('Passcode must be at least 8 characters');
      return;
    }
    if (passcode !== confirmPasscode) {
      setAuthError('Passcodes do not match');
      return;
    }
    setAuthBusy(true);
    try {
      const res = await api.setupAdmin(passcode);
      setAdminToken(res.token);
      setAuthSource('claimed');
      setSignedIn(true);
      setPasscode('');
      setConfirmPasscode('');
      onToast('Admin passcode set and unlocked', 'success');
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Setup failed');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setAuthBusy(true);
    try {
      const res = await api.loginAdmin(passcode);
      setAdminToken(res.token);
      setAuthSource(res.source);
      setSignedIn(true);
      setPasscode('');
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Invalid passcode');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLockWinner = async (overrideMode: 'rng' | 'admin' | 'smart') => {
    try {
      await api.setRoundOverride(
        selectedMode,
        overrideMode,
        overrideMode === 'admin' ? draftBalls : null,
      );
      onToast(
        overrideMode === 'rng'
          ? `${selectedMode} switched to Fair RNG`
          : overrideMode === 'smart'
            ? `${selectedMode} switched to Auto Smart (Least Payout)`
            : `Locked winning balls for ${selectedMode} #${dashboard?.rounds[selectedMode].periodId}`,
        'success',
      );
      await loadDashboard();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to update winner mode', 'error');
    }
  };

  const handleApprove = async (id: string, code: string) => {
    const utr = (utrMap[id] || '').trim();
    if (utr.length < 6) {
      onToast('Enter a valid UTR / Transaction ID (min 6 characters).', 'error');
      return;
    }
    setBusyId(id);
    try {
      await api.approveWithdrawal(id, utr);
      onToast(`Approved ${code} · UTR ${utr}`, 'success');
      setUtrMap((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      await loadDashboard();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Approval failed', 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleReject = async (id: string, code: string) => {
    const reason = (reasonMap[id] || '').trim() || 'Rejected by admin';
    setBusyId(id);
    try {
      await api.rejectWithdrawal(id, reason);
      onToast(`Rejected and refunded ${code}`, 'info');
      await loadDashboard();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Rejection failed', 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmDeposit = async (orderId: string) => {
    setBusyId(orderId);
    try {
      await api.markDepositPaid(orderId);
      onToast(`Deposit ${orderId} confirmed and credited`, 'success');
      await loadDashboard();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Confirmation failed', 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleRejectDeposit = async (orderId: string) => {
    const reason = (depRejectReasonMap[orderId] || '').trim() || 'TxID verification failed';
    setBusyId(orderId);
    try {
      await api.rejectDeposit(orderId, reason);
      onToast(`Deposit ${orderId} rejected`, 'info');
      setDepRejectReasonMap((prev) => {
        const next = { ...prev };
        delete next[orderId];
        return next;
      });
      await loadDashboard();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Rejection failed', 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    try {
      const res = await api.updateAdminSettings(settingsDraft);
      setSettingsDraft(res.settings);
      setSettingsDirty(false);
      onToast('Operational settings saved and synced live', 'success');
      await loadDashboard();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to save settings', 'error');
    } finally {
      setSavingSettings(false);
    }
  };

  const handleSaveAutoRisk = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingAutoRisk(true);
    try {
      const res = await api.updateAutoRisk(autoRiskDraft);
      setAutoRiskDraft(res.autoRisk);
      setAutoRiskDirty(false);
      onToast('Win-chance curve saved (server-side only)', 'success');
      await loadDashboard();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to save win-chance settings', 'error');
    } finally {
      setSavingAutoRisk(false);
    }
  };

  const handleBalanceAdjust = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adjustUserId) return;
    const amt = Number(adjustAmount);
    if (!Number.isFinite(amt) || amt <= 0) {
      onToast('Enter a valid amount', 'error');
      return;
    }
    try {
      await api.adjustUserBalance(adjustUserId, {
        action: adjustAction,
        amount: amt,
        note: adjustNote.trim() || 'Manual admin adjustment',
      });
      onToast(`Balance ${adjustAction}ed by ₹${amt.toFixed(2)}`, 'success');
      setAdjustUserId(null);
      setAdjustAmount('');
      setAdjustNote('');
      await loadDashboard();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Balance adjustment failed', 'error');
    }
  };

  const handleToggleUserBlock = async (userId: string, username: string, currentlyBlocked: boolean) => {
    setBusyId(`usr-${userId}`);
    try {
      await api.setUserBlocked(
        userId,
        !currentlyBlocked,
        !currentlyBlocked ? 'Blocked from admin panel' : undefined,
      );
      onToast(
        !currentlyBlocked ? `Blocked player ${username}` : `Unblocked player ${username}`,
        'info',
      );
      await loadDashboard();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Action failed', 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleBlockIp = async (ip: string, reason?: string) => {
    const targetIp = ip.trim();
    if (!targetIp || targetIp === 'unknown') {
      onToast('No valid IP address to block', 'error');
      return;
    }
    setBusyId(`ip-${targetIp}`);
    try {
      await api.blockIp(targetIp, (reason || '').trim() || 'Blocked by admin');
      onToast(`Blocked IP ${targetIp}`, 'info');
      setBlockIpInput('');
      setBlockIpReason('');
      await loadDashboard();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not block IP', 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleUnblockIp = async (ip: string) => {
    setBusyId(`ip-${ip}`);
    try {
      await api.unblockIp(ip);
      onToast(`Unblocked IP ${ip}`, 'success');
      await loadDashboard();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not unblock IP', 'error');
    } finally {
      setBusyId(null);
    }
  };

  if (authSource === 'loading') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#080b12] text-sm text-slate-400">
        Loading admin console...
      </div>
    );
  }

  if (!signedIn) {
    const isUnclaimed = authSource === 'unclaimed';
    return (
      <div className="stage-surface flex min-h-screen items-center justify-center bg-[#080b12] px-4 py-10">
        <div className="w-full max-w-md rounded-2xl border border-white/[0.07] bg-[#0f1420] p-7 shadow-2xl shadow-black/40 space-y-6">
          <div className="flex items-center gap-3 border-b border-white/[0.06] pb-4">
            <BrandMark size={34} />
            <div>
              <h1 className="text-lg font-bold tracking-tight text-white">
                {isUnclaimed ? 'Set Up Admin Panel' : 'ChromaTrade Admin'}
              </h1>
              <p className="text-xs text-slate-400 mt-0.5">
                {isUnclaimed
                  ? 'Create a strong passcode once to lock /admin.'
                  : 'Authorized administrator access only.'}
              </p>
            </div>
          </div>

          <form onSubmit={isUnclaimed ? handleSetup : handleLogin} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-slate-300">
                {isUnclaimed ? 'New Admin Passcode (min 8 chars)' : 'Admin Passcode'}
              </label>
              <input
                type="password"
                required
                value={passcode}
                onChange={(e) => setPasscode(e.target.value)}
                placeholder="••••••••"
                className="mt-1.5 w-full rounded-xl border border-white/[0.09] bg-[#080b12] px-3.5 py-2.5 text-sm text-white focus:border-emerald-500 focus:outline-none"
              />
            </div>
            {isUnclaimed && (
              <div>
                <label className="block text-xs font-medium text-slate-300">
                  Confirm Passcode
                </label>
                <input
                  type="password"
                  required
                  value={confirmPasscode}
                  onChange={(e) => setConfirmPasscode(e.target.value)}
                  placeholder="••••••••"
                  className="mt-1.5 w-full rounded-xl border border-white/[0.09] bg-[#080b12] px-3.5 py-2.5 text-sm text-white focus:border-emerald-500 focus:outline-none"
                />
              </div>
            )}

            {authError && (
              <p className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                {authError}
              </p>
            )}

            <button
              type="submit"
              disabled={authBusy}
              className="w-full min-h-[46px] rounded-xl bg-emerald-600 text-sm font-semibold text-white transition-colors hover:bg-emerald-500 disabled:opacity-50"
            >
              {authBusy ? 'Please wait...' : isUnclaimed ? 'Claim Admin Access' : 'Sign In'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  const stats = dashboard?.stats;
  const activeCfg = ROOM_CONFIGS[selectedMode];
  const activeRound = dashboard?.rounds[selectedMode];
  const activeExp = dashboard?.exposures[selectedMode];

  return (
    <div className="min-h-screen bg-[#080b12] text-slate-100">
      {/* Admin Top Header */}
      <header className="sticky top-0 z-30 border-b border-white/[0.07] bg-[#080b12]/90 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-6 px-4 sm:px-6">
          <div className="flex items-center gap-2.5 min-w-0">
            <BrandMark size={28} />
            <span className="text-[16px] font-bold tracking-tight text-white whitespace-nowrap">
              ChromaTrade Admin
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void loadDashboard()}
              disabled={loadingDash}
              className="inline-flex min-h-[38px] items-center gap-2 rounded-xl border border-white/[0.07] bg-[#0f1420] px-3.5 text-xs font-medium text-slate-200 transition-colors hover:bg-[#151c2c]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingDash ? 'animate-spin' : ''}`} />
              Refresh
            </button>
            <button
              type="button"
              onClick={() => {
                setAdminToken(null);
                setSignedIn(false);
                setDashboard(null);
              }}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-white/[0.07] bg-[#0f1420] px-3.5 text-xs font-medium text-slate-300 transition-colors hover:text-white hover:bg-[#151c2c]"
            >
              <LogOut className="h-3.5 w-3.5" />
              Lock
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6 space-y-6">
        {/* KPI Overview */}
        {stats && (
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
            <div className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5">
              <p className="text-xs font-medium text-slate-400">Pending Withdrawals</p>
              <p className="mt-2 font-mono tabular-nums text-2xl font-semibold text-amber-400">
                {stats.pendingWithdrawalsCount} · ₹{stats.pendingWithdrawalsAmount.toFixed(0)}
              </p>
            </div>
            <div className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5">
              <p className="text-xs font-medium text-slate-400">Crypto Deposit Reviews</p>
              <p className="mt-2 font-mono tabular-nums text-2xl font-semibold text-sky-400">
                {stats.pendingCryptoDepositsCount} · ₹{stats.pendingCryptoDepositsAmount.toFixed(0)}
              </p>
            </div>
            <div className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5">
              <p className="text-xs font-medium text-slate-400">Deposits Paid Today</p>
              <p className="mt-2 font-mono tabular-nums text-2xl font-semibold text-emerald-400">
                ₹{stats.paidDepositsToday.toFixed(2)}
              </p>
            </div>
            <div className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5">
              <p className="text-xs font-medium text-slate-400">Referral Bonus Paid</p>
              <p className="mt-2 font-mono tabular-nums text-2xl font-semibold text-violet-400">
                ₹{(stats.totalReferralBonusPaid ?? 0).toFixed(2)}
              </p>
            </div>
            <div className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 col-span-2 lg:col-span-1">
              <p className="text-xs font-medium text-slate-400">House P&amp;L</p>
              <p
                className={`mt-2 font-mono tabular-nums text-2xl font-semibold ${
                  stats.housePnL >= 0 ? 'text-emerald-400' : 'text-rose-400'
                }`}
              >
                {stats.housePnL >= 0 ? '+' : ''}₹{stats.housePnL.toFixed(2)}
              </p>
            </div>
          </div>
        )}

        {/* Navigation Tabs */}
        <div className="flex flex-wrap items-center gap-1 rounded-xl border border-white/[0.07] bg-[#0f1420] p-1 w-fit max-w-full overflow-x-auto">
          {(
            [
              { id: 'rounds', label: 'Live Betting & Winner Control' },
              { id: 'withdrawals', label: `Withdrawals (${stats?.pendingWithdrawalsCount ?? 0})` },
              {
                id: 'deposits',
                label:
                  stats && stats.pendingCryptoDepositsCount > 0
                    ? `Deposits (${stats.pendingCryptoDepositsCount} review)`
                    : 'Deposits',
              },
              { id: 'users', label: 'Users' },
              { id: 'settings', label: 'Settings' },
              { id: 'integrations', label: 'Render, Bot & Gateway' },
            ] as Array<{ id: AdminTab; label: string }>
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`min-h-[40px] rounded-lg px-4 text-xs sm:text-sm font-medium transition-colors whitespace-nowrap shrink-0 ${
                tab === item.id
                  ? 'bg-[#151c2c] text-white shadow-sm'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        {/* ==================== LIVE EXPOSURE MATRIX & WINNER PICKER ==================== */}
        {tab === 'rounds' && activeRound && activeExp && (
          <div className="space-y-6">
            {/* Room Switcher */}
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-1 rounded-xl border border-white/[0.07] bg-[#0f1420] p-1">
                {GAME_MODES.map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setSelectedMode(m)}
                    className={`min-h-[40px] rounded-md px-4 text-xs sm:text-sm font-medium transition-colors whitespace-nowrap ${
                      selectedMode === m
                        ? 'bg-emerald-600 text-white'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    {ROOM_CONFIGS[m].label}
                  </button>
                ))}
              </div>
              <div className="font-mono tabular-nums text-xs text-slate-300">
                #{activeRound.periodId} · {activeRound.remainingSec}s remaining · {activeExp.totalTickets} tickets · Pool ₹{activeExp.totalStake.toFixed(2)}
              </div>
            </div>

            {/* Total Bet Per Colour (Aggregate Across All Positions) */}
            <section className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 space-y-4">
              <h2 className="text-sm font-semibold text-white">
                Total Betting by Colour ({selectedMode} · #{activeRound.periodId})
              </h2>
              <div
                className={`grid gap-3 ${
                  activeCfg.colors.length === 4
                    ? 'grid-cols-2 lg:grid-cols-4'
                    : activeCfg.colors.length === 5
                      ? 'grid-cols-2 lg:grid-cols-5'
                      : 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-6'
                }`}
              >
                {activeCfg.colors.map((color) => {
                  const meta = COLOR_PALETTE[color];
                  const statsColor = activeExp.byColorTotal[color] || { count: 0, stake: 0 };
                  return (
                    <div key={color} className="rounded-lg bg-[#080b12] p-4 space-y-1.5">
                      <div className="flex items-center gap-2">
                        <BallChip color={color} size="xs" />
                        <span className="text-xs font-semibold text-white">{meta.label}</span>
                      </div>
                      <p className="font-mono tabular-nums text-lg font-semibold text-white">
                        ₹{statsColor.stake.toFixed(2)}
                      </p>
                      <p className="font-mono tabular-nums text-[11px] text-slate-400">
                        {statsColor.count} slot picks
                      </p>
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Position × Colour Breakdown Table */}
            <section className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 overflow-x-auto space-y-4">
              <h2 className="text-sm font-semibold text-white">
                Exact Stake per Position (Ball 1 – Ball {activeCfg.slotCount})
              </h2>
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-white/[0.06] text-left text-xs font-medium text-slate-400">
                    <th className="py-3 pr-4">Position</th>
                    {activeCfg.colors.map((c) => (
                      <th key={c} className={`py-3 px-3 text-right ${COLOR_PALETTE[c].textClass}`}>
                        {COLOR_PALETTE[c].label}
                      </th>
                    ))}
                    <th className="py-3 pl-3 text-right">Slot Total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/6">
                  {activeExp.slots.map((slot) => (
                    <tr key={slot.slotIndex} className="hover:bg-white/[0.02]">
                      <td className="py-3 pr-4 font-semibold text-white whitespace-nowrap">
                        Ball {slot.slotIndex + 1}
                      </td>
                      {activeCfg.colors.map((c) => {
                        const cell = slot.totals[c] || { count: 0, stake: 0 };
                        return (
                          <td
                            key={c}
                            className={`py-3 px-3 text-right font-mono tabular-nums text-xs ${
                              cell.stake > 0 ? 'text-white font-semibold' : 'text-slate-600'
                            }`}
                          >
                            ₹{cell.stake.toFixed(0)}
                            <span className="ml-1 text-[10px] text-slate-400">({cell.count})</span>
                          </td>
                        );
                      })}
                      <td className="py-3 pl-3 text-right font-mono tabular-nums text-xs font-semibold text-emerald-400">
                        ₹{slot.totalStake.toFixed(0)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>

            {/* Admin Winner Picker */}
            <section className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 sm:p-6 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.06] pb-4">
                <div>
                  <h2 className="text-base font-semibold text-white">
                    Choose Winning Colours for #{activeRound.periodId}
                  </h2>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Current mode:{' '}
                    <span className="font-semibold text-emerald-400 uppercase">
                      {activeRound.overrideMode === 'admin'
                        ? `Manual Locked (${(activeRound.overrideBalls || []).join(' · ')})`
                        : activeRound.overrideMode === 'smart'
                          ? 'Auto Smart (Least Payout)'
                          : 'Cryptographic RNG (Fair)'}
                    </span>
                  </p>
                </div>

                {estimate && (
                  <div className="flex flex-wrap items-center gap-4 text-xs font-mono tabular-nums">
                    <span className="text-slate-300">
                      Pool: <strong className="text-white">₹{estimate.totalStake.toFixed(2)}</strong>
                    </span>
                    <span className="text-slate-300">
                      Est. Payout: <strong className="text-amber-400">₹{estimate.estimatedPayout.toFixed(2)}</strong>
                    </span>
                    <span className="text-slate-300">
                      Net:{' '}
                      <strong className={estimate.projectedProfit >= 0 ? 'text-emerald-400' : 'text-red-400'}>
                        {estimate.projectedProfit >= 0 ? '+' : ''}₹{estimate.projectedProfit.toFixed(2)}
                      </strong>
                    </span>
                  </div>
                )}
              </div>

              <div
                className={`grid gap-3 ${
                  activeCfg.slotCount === 4
                    ? 'grid-cols-2 lg:grid-cols-4'
                    : activeCfg.slotCount === 5
                      ? 'grid-cols-2 lg:grid-cols-5'
                      : 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-6'
                }`}
              >
                {Array.from({ length: activeCfg.slotCount }, (_, slotIdx) => {
                  const chosen = draftBalls[slotIdx] || activeCfg.colors[0];
                  return (
                    <div key={slotIdx} className="rounded-lg bg-[#080b12] p-3.5 space-y-3">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-slate-300">
                          Ball {slotIdx + 1}
                        </span>
                        <BallChip color={chosen} size="sm" label={slotIdx + 1} />
                      </div>
                      <div className="grid grid-cols-2 gap-1.5">
                        {activeCfg.colors.map((c) => {
                          const meta = COLOR_PALETTE[c];
                          const isPicked = chosen === c;
                          return (
                            <button
                              key={c}
                              type="button"
                              onClick={() =>
                                setDraftBalls((prev) => {
                                  const next = [...prev];
                                  next[slotIdx] = c;
                                  return next;
                                })
                              }
                              className={`min-h-[34px] rounded-md text-[11px] font-semibold text-white transition-all ${
                                isPicked
                                  ? `${meta.bgClass} ring-2 ring-white`
                                  : 'bg-[#151c2c] hover:bg-[#222d44] text-slate-300'
                              }`}
                            >
                              {meta.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => void handleLockWinner('admin')}
                  className="min-h-[44px] rounded-lg bg-amber-600 px-5 text-sm font-semibold text-white hover:bg-amber-500"
                >
                  Lock Selected Winner
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (dashboard?.smartPreview[selectedMode]) {
                      setDraftBalls(dashboard.smartPreview[selectedMode]);
                    }
                    void handleLockWinner('smart');
                  }}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-violet-600 px-5 text-sm font-semibold text-white hover:bg-violet-500"
                >
                  <Sparkles className="h-4 w-4" />
                  Auto Smart (Least Payout)
                </button>
                <button
                  type="button"
                  onClick={() => void handleLockWinner('rng')}
                  className="min-h-[44px] rounded-lg bg-[#151c2c] px-5 text-sm font-medium text-slate-200 hover:bg-[#222d44]"
                >
                  Use Fair RNG
                </button>
              </div>
            </section>
          </div>
        )}

        {/* ==================== MANUAL UPI & CRYPTO WITHDRAWAL QUEUE ==================== */}
        {tab === 'withdrawals' && (
          <section className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 sm:p-6 space-y-4">
            <h2 className="text-base font-semibold text-white">Manual UPI &amp; Crypto Withdrawal Queue</h2>
            {!dashboard || dashboard.withdrawals.length === 0 ? (
              <p className="py-10 text-center text-sm text-slate-400">
                No withdrawal requests yet. Incoming requests also alert your Admin Telegram bot immediately.
              </p>
            ) : (
              <div className="divide-y divide-white/8">
                {dashboard.withdrawals.map((w) => {
                  const isCrypto = w.method === 'crypto';
                  const destValue = isCrypto ? w.cryptoAddress || '' : w.upiId || '';
                  return (
                    <div key={w.id} className="py-4 space-y-3">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2 text-sm">
                            <span className="font-mono font-semibold text-white">{w.requestCode}</span>
                            <span className="text-slate-500">·</span>
                            <span className="text-xs font-medium text-sky-400">
                              {isCrypto ? `Crypto (${w.cryptoNetwork || 'USDT'})` : 'UPI'}
                            </span>
                            <span className="text-slate-500">·</span>
                            <span className="text-slate-200">{w.username}</span>
                            {w.telegramUsername && (
                              <>
                                <span className="text-slate-500">·</span>
                                <span className="text-sky-400">@{w.telegramUsername}</span>
                              </>
                            )}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-3 text-xs">
                            <span className="font-mono text-white break-all">{destValue || '—'}</span>
                            {destValue && (
                              <button
                                type="button"
                                onClick={() => void handleCopy(destValue, w.id)}
                                className="inline-flex items-center gap-1 text-emerald-400 hover:underline shrink-0"
                              >
                                {copiedKey === w.id ? (
                                  <>
                                    <Check className="h-3 w-3" /> Copied
                                  </>
                                ) : (
                                  <>
                                    <Copy className="h-3 w-3" /> {isCrypto ? 'Copy Address' : 'Copy UPI'}
                                  </>
                                )}
                              </button>
                            )}
                            <span className="text-slate-400">{w.accountHolder}</span>
                          </div>
                        </div>

                        <div className="text-right">
                          <p className="font-mono tabular-nums text-lg font-semibold text-white">
                            ₹{w.amount.toFixed(2)}
                          </p>
                          {isCrypto && w.usdtAmount !== undefined && (
                            <p className="font-mono tabular-nums text-xs text-emerald-400">
                              {w.usdtAmount.toFixed(2)} USDT
                            </p>
                          )}
                          <p
                            className={`text-xs font-medium capitalize ${
                              w.status === 'approved'
                                ? 'text-emerald-400'
                                : w.status === 'rejected'
                                  ? 'text-red-400'
                                  : 'text-amber-400'
                            }`}
                          >
                            {w.status}
                            {w.utrNumber ? ` · ${isCrypto ? 'TxID' : 'UTR'} ${w.utrNumber}` : ''}
                          </p>
                        </div>
                      </div>

                      {w.status === 'pending' && (
                        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[1fr_1fr_auto_auto]">
                          <input
                            type="text"
                            value={utrMap[w.id] || ''}
                            onChange={(e) =>
                              setUtrMap((prev) => ({ ...prev, [w.id]: e.target.value }))
                            }
                            placeholder={isCrypto ? 'Enter Binance TxID / Order ID' : 'Enter UTR / Transaction ID'}
                            className="rounded-lg border border-white/10 bg-[#080b12] px-3 py-2 font-mono text-xs text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
                          />
                          <input
                            type="text"
                            value={reasonMap[w.id] || ''}
                            onChange={(e) =>
                              setReasonMap((prev) => ({ ...prev, [w.id]: e.target.value }))
                            }
                            placeholder="Reject reason (optional)"
                            className="rounded-lg border border-white/10 bg-[#080b12] px-3 py-2 text-xs text-white placeholder-slate-500 focus:border-red-500 focus:outline-none"
                          />
                          <button
                            type="button"
                            disabled={busyId === w.id}
                            onClick={() => void handleApprove(w.id, w.requestCode)}
                            className="min-h-[40px] rounded-lg bg-emerald-600 px-4 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50 whitespace-nowrap"
                          >
                            {isCrypto ? 'Approve & Send TxID' : 'Approve & Send UTR'}
                          </button>
                          <button
                            type="button"
                            disabled={busyId === w.id}
                            onClick={() => void handleReject(w.id, w.requestCode)}
                            className="min-h-[40px] rounded-lg bg-red-600/85 px-4 text-xs font-semibold text-white hover:bg-red-600 disabled:opacity-50 whitespace-nowrap"
                          >
                            Reject &amp; Refund
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* ==================== TAKNAPAY UPI & BINANCE CRYPTO DEPOSITS ==================== */}
        {tab === 'deposits' && (
          <section className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 sm:p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-semibold text-white">UPI QR &amp; Binance USDT Deposits</h2>
              <span className="font-mono text-xs text-slate-400">
                Total Paid: ₹{stats?.paidDepositsTotal.toFixed(2) ?? '0.00'}
              </span>
            </div>
            {!dashboard || dashboard.deposits.length === 0 ? (
              <p className="py-10 text-center text-sm text-slate-400">No deposit orders yet.</p>
            ) : (
              <div className="divide-y divide-white/8">
                {dashboard.deposits.map((d) => {
                  const isCrypto = d.method === 'crypto';
                  const canReview = d.status === 'pending' || d.status === 'pending_review';
                  return (
                    <div key={d.id} className="py-3.5 space-y-2.5">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="space-y-0.5 min-w-0">
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <span className="font-mono font-semibold text-white">{d.orderId}</span>
                            <span className="text-slate-500">·</span>
                            <span className={isCrypto ? 'text-sky-400 font-medium' : 'text-emerald-400 font-medium'}>
                              {isCrypto ? `Binance ${d.cryptoNetwork || 'USDT'}` : 'TaknaPay UPI'}
                            </span>
                            <span className="text-slate-500">·</span>
                            <span className="text-slate-300">{d.username}</span>
                          </div>
                          {(d.txHash || d.payerUtr) && (
                            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
                              <span className="font-mono break-all">
                                {isCrypto ? 'TxID' : 'UTR'}: {d.txHash || d.payerUtr}
                              </span>
                              <button
                                type="button"
                                onClick={() => void handleCopy(d.txHash || d.payerUtr || '', `dep-${d.id}`)}
                                className="text-emerald-400 hover:underline shrink-0"
                              >
                                {copiedKey === `dep-${d.id}` ? 'Copied' : 'Copy'}
                              </button>
                            </div>
                          )}
                          {d.adminNote && d.status === 'rejected' && (
                            <p className="text-xs text-red-300">Note: {d.adminNote}</p>
                          )}
                        </div>

                        <div className="text-right shrink-0">
                          <p className="font-mono tabular-nums text-base font-semibold text-white">
                            ₹{d.amount.toFixed(2)}
                          </p>
                          {isCrypto && d.usdtAmount !== undefined && (
                            <p className="font-mono tabular-nums text-xs text-emerald-400">
                              {d.usdtAmount.toFixed(2)} USDT
                            </p>
                          )}
                          <p
                            className={`text-xs font-medium capitalize ${
                              d.status === 'paid'
                                ? 'text-emerald-400'
                                : d.status === 'expired' || d.status === 'rejected' || d.status === 'failed'
                                  ? 'text-red-400'
                                  : d.status === 'pending_review'
                                    ? 'text-sky-400'
                                    : 'text-amber-400'
                            }`}
                          >
                            {d.status === 'pending_review' ? 'Pending Review' : d.status}
                          </p>
                        </div>
                      </div>

                      {canReview && (
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            type="text"
                            value={depRejectReasonMap[d.orderId] || ''}
                            onChange={(e) =>
                              setDepRejectReasonMap((prev) => ({
                                ...prev,
                                [d.orderId]: e.target.value,
                              }))
                            }
                            placeholder="Reject reason (optional)"
                            className="min-w-[180px] flex-1 rounded-lg border border-white/10 bg-[#080b12] px-3 py-2 text-xs text-white placeholder-slate-500 focus:border-red-500 focus:outline-none"
                          />
                          <button
                            type="button"
                            disabled={busyId === d.orderId}
                            onClick={() => void handleConfirmDeposit(d.orderId)}
                            className="min-h-[36px] rounded-md bg-emerald-600 px-3.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50 whitespace-nowrap"
                          >
                            {isCrypto ? 'Approve & Credit' : 'Mark Paid'}
                          </button>
                          <button
                            type="button"
                            disabled={busyId === d.orderId}
                            onClick={() => void handleRejectDeposit(d.orderId)}
                            className="min-h-[36px] rounded-md bg-red-600/85 px-3.5 text-xs font-semibold text-white hover:bg-red-600 disabled:opacity-50 whitespace-nowrap"
                          >
                            Reject
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* ==================== USERS & IP BLOCKING ==================== */}
        {tab === 'users' && (
          <div className="space-y-6">
            <section className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 sm:p-6 overflow-x-auto space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-base font-semibold text-white">Registered Players &amp; IPs</h2>
                <span className="font-mono text-xs text-slate-400">
                  {dashboard?.users.length ?? 0} players · {dashboard?.blockedIps.length ?? 0} blocked IPs
                </span>
              </div>
              {!dashboard || dashboard.users.length === 0 ? (
                <p className="py-10 text-center text-sm text-slate-400">No players registered yet.</p>
              ) : (
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-white/[0.06] text-left text-xs font-medium text-slate-400">
                      <th className="py-3 pr-4">Player</th>
                      <th className="py-3 px-3">IP Address</th>
                      <th className="py-3 px-3 text-right">Balance</th>
                      <th className="py-3 px-3 text-right">Won</th>
                      <th className="py-3 px-3 text-right">Refs / Earned</th>
                      <th className="py-3 px-3 text-right">Status</th>
                      <th className="py-3 pl-3 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/6">
                    {dashboard.users.map((u) => {
                      const ip = u.lastIp || u.registrationIp || '';
                      const isIpBanned = Boolean(ip && dashboard.blockedIps.some((b) => b.ip === ip));
                      return (
                        <tr key={u.id}>
                          <td className="py-2.5 pr-4">
                            <p className="text-sm font-medium text-white">{u.displayName}</p>
                            <p className="font-mono text-xs text-slate-400">
                              {u.username}
                              {u.telegramUsername ? ` · @${u.telegramUsername}` : ''}
                            </p>
                            {(u.referralCode || u.referredByUsername) && (
                              <p className="font-mono text-[10px] text-slate-500">
                                {u.referralCode ? `code ${u.referralCode}` : ''}
                                {u.referredByUsername ? ` · by ${u.referredByUsername}` : ''}
                              </p>
                            )}
                          </td>
                          <td className="py-2.5 px-3 font-mono text-xs">
                            {ip ? (
                              <div className="space-y-0.5">
                                <span className={isIpBanned ? 'text-red-400' : 'text-slate-200'}>
                                  {ip}
                                </span>
                                {u.ipHistory && u.ipHistory.length > 1 && (
                                  <span className="block text-[10px] text-slate-500">
                                    +{u.ipHistory.length - 1} more IP{u.ipHistory.length - 1 > 1 ? 's' : ''}
                                  </span>
                                )}
                              </div>
                            ) : (
                              <span className="text-slate-500">—</span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums font-medium text-white">
                            ₹{u.balance.toFixed(2)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-emerald-400">
                            ₹{u.totalWon.toFixed(2)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-xs whitespace-nowrap">
                            <span className="text-slate-200">{u.referralCount ?? 0}</span>
                            <span className="text-slate-500"> · </span>
                            <span className="text-violet-400">₹{(u.referralEarnings ?? 0).toFixed(0)}</span>
                          </td>
                          <td className="py-2.5 px-3 text-right text-xs font-medium">
                            {u.isBlocked ? (
                              <span className="text-red-400">Blocked</span>
                            ) : (
                              <span className="text-emerald-400">Active</span>
                            )}
                          </td>
                          <td className="py-2.5 pl-3 text-right">
                            <div className="inline-flex items-center gap-1.5 justify-end">
                              <button
                                type="button"
                                onClick={() => {
                                  setAdjustUserId(u.id);
                                  setAdjustAction('credit');
                                  setAdjustAmount('');
                                  setAdjustNote('');
                                }}
                                className="min-h-[32px] rounded-md bg-[#151c2c] px-2.5 text-xs font-medium text-white hover:bg-[#222d44]"
                              >
                                Adjust
                              </button>
                              <button
                                type="button"
                                disabled={busyId === `usr-${u.id}`}
                                onClick={() => void handleToggleUserBlock(u.id, u.username, Boolean(u.isBlocked))}
                                className={`min-h-[32px] rounded-md px-2.5 text-xs font-medium text-white disabled:opacity-50 ${
                                  u.isBlocked
                                    ? 'bg-emerald-600 hover:bg-emerald-500'
                                    : 'bg-red-600/85 hover:bg-red-600'
                                }`}
                              >
                                {u.isBlocked ? 'Unblock' : 'Block'}
                              </button>
                              {ip && (
                                <button
                                  type="button"
                                  disabled={busyId === `ip-${ip}`}
                                  onClick={() =>
                                    isIpBanned
                                      ? void handleUnblockIp(ip)
                                      : void handleBlockIp(ip, `Blocked from user ${u.username}`)
                                  }
                                  className="min-h-[32px] rounded-md bg-[#080b12] px-2.5 text-xs font-medium text-slate-300 hover:text-white disabled:opacity-50 whitespace-nowrap"
                                >
                                  {isIpBanned ? 'Unban IP' : 'Ban IP'}
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}

              {adjustUserId && (
                <form
                  onSubmit={handleBalanceAdjust}
                  className="mt-4 grid grid-cols-1 gap-3 rounded-lg bg-[#080b12] p-4 sm:grid-cols-[120px_140px_1fr_auto_auto]"
                >
                  <select
                    value={adjustAction}
                    onChange={(e) => setAdjustAction(e.target.value as 'credit' | 'debit')}
                    className="rounded-lg border border-white/[0.09] bg-[#0f1420] px-3 py-2 text-xs text-white"
                  >
                    <option value="credit">Credit (+)</option>
                    <option value="debit">Debit (-)</option>
                  </select>
                  <input
                    type="number"
                    required
                    min={1}
                    value={adjustAmount}
                    onChange={(e) => setAdjustAmount(e.target.value)}
                    placeholder="Amount"
                    className="rounded-lg border border-white/[0.09] bg-[#0f1420] px-3 py-2 font-mono text-xs text-white"
                  />
                  <input
                    type="text"
                    required
                    value={adjustNote}
                    onChange={(e) => setAdjustNote(e.target.value)}
                    placeholder="Audit note"
                    className="rounded-lg border border-white/[0.09] bg-[#0f1420] px-3 py-2 text-xs text-white"
                  />
                  <button
                    type="submit"
                    className="min-h-[38px] rounded-lg bg-emerald-600 px-4 text-xs font-semibold text-white hover:bg-emerald-500"
                  >
                    Apply
                  </button>
                  <button
                    type="button"
                    onClick={() => setAdjustUserId(null)}
                    className="min-h-[38px] rounded-lg bg-[#151c2c] px-3 text-xs text-slate-300"
                  >
                    Cancel
                  </button>
                </form>
              )}
            </section>

            <section className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 sm:p-6 space-y-4">
              <h2 className="text-base font-semibold text-white">Blocked IP Addresses</h2>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleBlockIp(blockIpInput, blockIpReason);
                }}
                className="grid grid-cols-1 gap-2.5 sm:grid-cols-[200px_1fr_auto]"
              >
                <input
                  type="text"
                  required
                  value={blockIpInput}
                  onChange={(e) => setBlockIpInput(e.target.value)}
                  placeholder="IP address (e.g. 103.21.4.5)"
                  className="rounded-lg border border-white/10 bg-[#080b12] px-3 py-2 font-mono text-xs text-white placeholder-slate-500 focus:border-red-500 focus:outline-none"
                />
                <input
                  type="text"
                  value={blockIpReason}
                  onChange={(e) => setBlockIpReason(e.target.value)}
                  placeholder="Reason (optional)"
                  className="rounded-lg border border-white/10 bg-[#080b12] px-3 py-2 text-xs text-white placeholder-slate-500 focus:border-red-500 focus:outline-none"
                />
                <button
                  type="submit"
                  className="min-h-[38px] rounded-lg bg-red-600/85 px-4 text-xs font-semibold text-white hover:bg-red-600 whitespace-nowrap"
                >
                  Block IP
                </button>
              </form>

              {!dashboard || dashboard.blockedIps.length === 0 ? (
                <p className="text-xs text-slate-400">No blocked IP addresses.</p>
              ) : (
                <div className="divide-y divide-white/6">
                  {dashboard.blockedIps.map((entry) => (
                    <div key={entry.ip} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs">
                      <div>
                        <span className="font-mono font-semibold text-red-400">{entry.ip}</span>
                        {entry.reason && (
                          <span className="ml-2 text-slate-400">· {entry.reason}</span>
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={busyId === `ip-${entry.ip}`}
                        onClick={() => void handleUnblockIp(entry.ip)}
                        className="min-h-[32px] rounded-md bg-emerald-600 px-3 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                      >
                        Unblock
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 sm:p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-base font-semibold text-white">Recent Referral Bonuses</h2>
                <span className="font-mono text-xs text-slate-400">
                  Total paid: ₹{(stats?.totalReferralBonusPaid ?? 0).toFixed(2)}
                </span>
              </div>
              {!dashboard || !dashboard.referralEarnings || dashboard.referralEarnings.length === 0 ? (
                <p className="text-xs text-slate-400">
                  No referral bonuses credited yet. Bonuses trigger automatically when a referred player wins.
                </p>
              ) : (
                <div className="divide-y divide-white/6">
                  {dashboard.referralEarnings.slice(0, 30).map((e) => (
                    <div key={e.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs">
                      <div className="min-w-0">
                        <span className="font-semibold text-white">{e.referrerUsername}</span>
                        <span className="mx-1.5 text-slate-500">&larr;</span>
                        <span className="text-slate-200">{e.referredUsername}</span>
                        <span className="ml-2 font-mono text-[11px] text-slate-500">
                          {e.mode} · #{e.periodId.slice(-6)} · won ₹{e.winAmount.toFixed(0)} ({e.bonusPct}%)
                        </span>
                      </div>
                      <span className="font-mono tabular-nums font-semibold text-violet-400 shrink-0">
                        +₹{e.bonusAmount.toFixed(2)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}

        {/* ==================== OPERATIONAL SETTINGS (NON-SECRET ONLY) ==================== */}
        {tab === 'settings' && (
          <div className="mx-auto max-w-3xl space-y-6">
          <form
            onSubmit={handleSaveAutoRisk}
            className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 sm:p-6 space-y-5"
          >
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-white/[0.06] pb-4">
              <div>
                <h2 className="text-base font-semibold text-white">Win Chance Curve (Fixed Stake Tiers)</h2>
                <p className="mt-1 text-xs text-slate-400">
                  Private server-only control — never sent to players. Higher stake per ball lowers the match chance automatically (default: ₹10 at 25% down to ₹1,000 at 5%).
                </p>
              </div>
              <label className="inline-flex items-center gap-2 rounded-lg bg-[#080b12] px-3 py-2 text-xs text-slate-200 cursor-pointer shrink-0">
                <input
                  type="checkbox"
                  checked={autoRiskDraft.enabled}
                  onChange={(e) => {
                    setAutoRiskDirty(true);
                    setAutoRiskDraft((prev) => ({ ...prev, enabled: e.target.checked }));
                  }}
                  className="h-4 w-4 accent-emerald-500"
                />
                <span>{autoRiskDraft.enabled ? 'Enabled' : 'Disabled'}</span>
              </label>
            </div>

            {dashboard?.riskTelemetry && (
              <div className="grid grid-cols-3 gap-3 text-xs">
                <div className="rounded-lg bg-[#080b12] p-3">
                  <span className="text-slate-400 block">Recent Tickets</span>
                  <span className="font-mono text-base font-semibold text-white">
                    {dashboard.riskTelemetry.recentTotalTickets}
                  </span>
                </div>
                <div className="rounded-lg bg-[#080b12] p-3">
                  <span className="text-slate-400 block">Actual Win Rate</span>
                  <span className="font-mono text-base font-semibold text-amber-400">
                    {dashboard.riskTelemetry.actualWinRatePct.toFixed(1)}%
                  </span>
                </div>
                <div className="rounded-lg bg-[#080b12] p-3">
                  <span className="text-slate-400 block">House Reserve</span>
                  <span className="font-mono text-base font-semibold text-emerald-400">
                    ₹{autoRiskDraft.houseReserveBalance.toFixed(0)}
                  </span>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">Engine Mode</label>
                <select
                  value={autoRiskDraft.difficulty}
                  onChange={(e) => {
                    setAutoRiskDirty(true);
                    setAutoRiskDraft((prev) => ({
                      ...prev,
                      difficulty: e.target.value as AutoDifficulty,
                    }));
                  }}
                  className="w-full rounded-lg border border-white/10 bg-[#080b12] px-3.5 py-2.5 text-sm text-white focus:border-emerald-500 focus:outline-none"
                >
                  <option value="hard">Hard (Exact Tier Curve)</option>
                  <option value="very_hard">Very Hard (0.7× Curve)</option>
                  <option value="ultra_hard">Ultra Hard (0.4× Curve)</option>
                  <option value="smart_low">Smart Lowest Payout</option>
                  <option value="fair_rng">Fair RNG (Off)</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  Max Winners Per Round
                </label>
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={autoRiskDraft.maxWinnersPerRound}
                  onChange={(e) => {
                    setAutoRiskDirty(true);
                    setAutoRiskDraft((prev) => ({
                      ...prev,
                      maxWinnersPerRound: Math.max(0, Number(e.target.value)),
                    }));
                  }}
                  className="w-full rounded-lg border border-white/10 bg-[#080b12] px-3.5 py-2.5 font-mono text-sm text-white focus:border-emerald-500 focus:outline-none"
                />
              </div>
            </div>

            <div>
              <p className="text-xs font-medium text-slate-300 mb-2.5">
                Match Chance (%) by Fixed Per-Ball Amount
              </p>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
                {FIXED_STAKE_TIERS.map((tier) => {
                  const key = String(tier);
                  const val = autoRiskDraft.stakeTierWinChancePct?.[key] ?? DEFAULT_STAKE_WIN_CHANCE_PCT[key];
                  const barPct = Math.max(2, Math.min(100, (Number(val) || 0) * 3.2));
                  return (
                    <div
                      key={tier}
                      className="rounded-xl border border-white/[0.06] bg-[#080b12] p-3 space-y-2"
                    >
                      <span className="block font-mono text-xs font-semibold text-white">₹{tier}</span>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.06]">
                        <div
                          className={`h-full rounded-full transition-all ${
                            val >= 18
                              ? 'bg-emerald-500'
                              : val >= 10
                                ? 'bg-amber-400'
                                : 'bg-rose-400'
                          }`}
                          style={{ width: `${barPct}%` }}
                        />
                      </div>
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          min={0}
                          max={100}
                          step="1"
                          value={val}
                          onChange={(e) => {
                            const nextVal = Math.max(0, Math.min(100, Number(e.target.value)));
                            setAutoRiskDirty(true);
                            setAutoRiskDraft((prev) => ({
                              ...prev,
                              stakeTierWinChancePct: {
                                ...prev.stakeTierWinChancePct,
                                [key]: nextVal,
                              },
                            }));
                          }}
                          className="w-full rounded-lg border border-white/[0.09] bg-[#0f1420] px-2 py-1.5 font-mono text-xs text-emerald-400 focus:border-emerald-500 focus:outline-none"
                        />
                        <span className="text-xs text-slate-400">%</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.06] pt-4">
              <button
                type="button"
                onClick={() => {
                  setAutoRiskDirty(true);
                  setAutoRiskDraft((prev) => ({
                    ...prev,
                    enabled: true,
                    difficulty: 'hard',
                    stakeTierWinChancePct: { ...DEFAULT_STAKE_WIN_CHANCE_PCT },
                  }));
                }}
                className="text-xs text-slate-400 hover:text-white underline-offset-4 hover:underline"
              >
                Reset to 25% → 5% defaults
              </button>
              <button
                type="submit"
                disabled={savingAutoRisk}
                className="min-h-[42px] rounded-lg bg-emerald-600 px-5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {savingAutoRisk ? 'Saving...' : 'Save Win Curve'}
              </button>
            </div>
          </form>

          <form
            onSubmit={handleSaveSettings}
            className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 sm:p-6 space-y-6"
          >
            <div className="border-b border-white/[0.06] pb-4">
              <h2 className="text-base font-semibold text-white">Operational Settings</h2>
              <p className="mt-1 text-xs text-slate-400">
                Configure Binance USDT deposit details, exchange rate, method toggles, and INR limits. Secret API keys, bot tokens, and webhook secrets must be set in Render Environment Variables only.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  USDT to INR Rate (₹ per 1 USDT)
                </label>
                <input
                  type="number"
                  step="0.01"
                  min={10}
                  max={500}
                  required
                  value={settingsDraft.usdtInrRate}
                  onChange={(e) => {
                    setSettingsDirty(true);
                    setSettingsDraft((prev) => ({
                      ...prev,
                      usdtInrRate: Number(e.target.value),
                    }));
                  }}
                  className="w-full rounded-lg border border-white/10 bg-[#080b12] px-3.5 py-2.5 font-mono text-sm text-white focus:border-emerald-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  Binance Deposit Network
                </label>
                <select
                  value={settingsDraft.binanceNetwork}
                  onChange={(e) => {
                    setSettingsDirty(true);
                    setSettingsDraft((prev) => ({
                      ...prev,
                      binanceNetwork: e.target.value as CryptoNetwork,
                    }));
                  }}
                  className="w-full rounded-lg border border-white/10 bg-[#080b12] px-3.5 py-2.5 text-sm text-white focus:border-emerald-500 focus:outline-none"
                >
                  <option value="TRC20">TRC20 (Tron USDT)</option>
                  <option value="BEP20">BEP20 (BNB Smart Chain)</option>
                  <option value="Binance Pay">Binance Pay</option>
                </select>
              </div>

              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  Binance Wallet Address (TRC20 / BEP20)
                </label>
                <input
                  type="text"
                  value={settingsDraft.binanceWalletAddress}
                  onChange={(e) => {
                    setSettingsDirty(true);
                    setSettingsDraft((prev) => ({
                      ...prev,
                      binanceWalletAddress: e.target.value,
                    }));
                  }}
                  placeholder="Enter your Binance USDT deposit wallet address"
                  className="w-full rounded-lg border border-white/10 bg-[#080b12] px-3.5 py-2.5 font-mono text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  Binance Pay ID (optional)
                </label>
                <input
                  type="text"
                  value={settingsDraft.binancePayId}
                  onChange={(e) => {
                    setSettingsDirty(true);
                    setSettingsDraft((prev) => ({
                      ...prev,
                      binancePayId: e.target.value,
                    }));
                  }}
                  placeholder="e.g. 123456789"
                  className="w-full rounded-lg border border-white/10 bg-[#080b12] px-3.5 py-2.5 font-mono text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  Support Telegram Handle (optional)
                </label>
                <input
                  type="text"
                  value={settingsDraft.supportTelegramHandle}
                  onChange={(e) => {
                    setSettingsDirty(true);
                    setSettingsDraft((prev) => ({
                      ...prev,
                      supportTelegramHandle: e.target.value,
                    }));
                  }}
                  placeholder="@your_support"
                  className="w-full rounded-lg border border-white/10 bg-[#080b12] px-3.5 py-2.5 font-mono text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  Crypto Deposit Instructions Note
                </label>
                <textarea
                  rows={2}
                  maxLength={280}
                  value={settingsDraft.cryptoDepositNote}
                  onChange={(e) => {
                    setSettingsDirty(true);
                    setSettingsDraft((prev) => ({
                      ...prev,
                      cryptoDepositNote: e.target.value,
                    }));
                  }}
                  className="w-full rounded-lg border border-white/10 bg-[#080b12] px-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
                />
              </div>
            </div>

            {/* Method Toggles */}
            <div className="grid grid-cols-1 gap-3 border-t border-white/[0.06] pt-4 sm:grid-cols-2">
              {(
                [
                  { key: 'upiDepositsEnabled', label: 'Enable UPI QR Deposits (TaknaPay)' },
                  { key: 'cryptoDepositsEnabled', label: 'Enable Crypto Deposits (Binance USDT)' },
                  { key: 'upiWithdrawalsEnabled', label: 'Enable UPI Withdrawals' },
                  { key: 'cryptoWithdrawalsEnabled', label: 'Enable Crypto Withdrawals (USDT)' },
                ] as const
              ).map((toggle) => (
                <label
                  key={toggle.key}
                  className="flex items-center justify-between gap-3 rounded-lg bg-[#080b12] px-3.5 py-3 text-xs text-slate-200 cursor-pointer"
                >
                  <span>{toggle.label}</span>
                  <input
                    type="checkbox"
                    checked={settingsDraft[toggle.key]}
                    onChange={(e) => {
                      setSettingsDirty(true);
                      setSettingsDraft((prev) => ({
                        ...prev,
                        [toggle.key]: e.target.checked,
                      }));
                    }}
                    className="h-4 w-4 accent-emerald-500"
                  />
                </label>
              ))}
            </div>

            {/* INR Limits */}
            <div className="grid grid-cols-2 gap-4 border-t border-white/[0.06] pt-4 sm:grid-cols-4">
              {(
                [
                  { key: 'minDepositInr', label: 'Min Deposit (₹)' },
                  { key: 'maxDepositInr', label: 'Max Deposit (₹)' },
                  { key: 'minWithdrawalInr', label: 'Min Withdraw (₹)' },
                  { key: 'maxWithdrawalInr', label: 'Max Withdraw (₹)' },
                ] as const
              ).map((field) => (
                <div key={field.key}>
                  <label className="block text-[11px] font-medium text-slate-400 mb-1">
                    {field.label}
                  </label>
                  <input
                    type="number"
                    required
                    min={10}
                    value={settingsDraft[field.key]}
                    onChange={(e) => {
                      setSettingsDirty(true);
                      setSettingsDraft((prev) => ({
                        ...prev,
                        [field.key]: Number(e.target.value),
                      }));
                    }}
                    className="w-full rounded-lg border border-white/10 bg-[#080b12] px-3 py-2 font-mono text-xs text-white focus:border-emerald-500 focus:outline-none"
                  />
                </div>
              ))}
            </div>

            {/* Referral Bonus Percentage */}
            <div className="grid grid-cols-1 gap-4 border-t border-white/[0.06] pt-4 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  Referral Win Bonus (%)
                </label>
                <input
                  type="number"
                  step="0.5"
                  min={0}
                  max={50}
                  required
                  value={settingsDraft.referralBonusPct ?? 10}
                  onChange={(e) => {
                    setSettingsDirty(true);
                    setSettingsDraft((prev) => ({
                      ...prev,
                      referralBonusPct: Math.max(0, Math.min(50, Number(e.target.value))),
                    }));
                  }}
                  className="w-full rounded-lg border border-white/10 bg-[#080b12] px-3.5 py-2.5 font-mono text-sm text-white focus:border-emerald-500 focus:outline-none"
                />
                <p className="mt-1 text-[11px] text-slate-400">
                  Credited automatically to the referrer from every winning payout (default: 10%).
                </p>
              </div>
            </div>

            <div className="flex items-center justify-end gap-3 border-t border-white/[0.06] pt-4">
              <button
                type="submit"
                disabled={savingSettings}
                className="min-h-[44px] rounded-lg bg-emerald-600 px-6 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {savingSettings ? 'Saving...' : 'Save Settings'}
              </button>
            </div>
          </form>
          </div>
        )}

        {/* ==================== RENDER, TELEGRAM & TAKNAPAY STATUS ==================== */}
        {tab === 'integrations' && dashboard && (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <section className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 sm:p-6 space-y-4">
              <h2 className="text-base font-semibold text-white">TaknaPay Payment Gateway</h2>
              <dl className="space-y-3 border-t border-white/[0.06] pt-4 text-sm">
                <div className="flex justify-between gap-4">
                  <dt className="text-slate-400">Gateway URL</dt>
                  <dd className="font-mono text-white">{dashboard.integrations.taknaPayBaseUrl}</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-slate-400">API Key Status</dt>
                  <dd className={dashboard.integrations.taknaPayConfigured ? 'text-emerald-400' : 'text-amber-400'}>
                    {dashboard.integrations.taknaPayConfigured ? 'Connected' : 'Set TAKNAPAY_API_KEY'}
                  </dd>
                </div>
              </dl>
              <div className="border-t border-white/[0.06] pt-4 space-y-2">
                <p className="text-xs font-medium text-slate-300">TaknaPay Webhook URL</p>
                <div className="flex items-center gap-2 rounded-lg bg-[#080b12] p-3">
                  <code className="min-w-0 flex-1 truncate font-mono text-xs text-emerald-400">
                    {dashboard.integrations.webhookEndpoint}
                  </code>
                  <button
                    type="button"
                    onClick={() =>
                      void handleCopy(dashboard.integrations.webhookEndpoint, 'tp-wh')
                    }
                    className="text-xs text-slate-300 hover:text-white shrink-0"
                  >
                    {copiedKey === 'tp-wh' ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <p className="text-xs text-slate-400">
                  Paste this HTTPS webhook URL into your TaknaPay merchant dashboard. Webhooks verify <code className="text-slate-200">x-signature</code> as HMAC-SHA256 of <code className="text-slate-200">x-timestamp + &quot;.&quot; + rawBody</code> using <code className="text-slate-200">TAKNAPAY_API_KEY</code> and ignore <code className="text-slate-200">webhook.test</code> events.
                </p>
              </div>
            </section>

            <section className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 sm:p-6 space-y-4">
              <h2 className="text-base font-semibold text-white">Telegram Bot &amp; Online URLs</h2>
              <dl className="space-y-3 border-t border-white/[0.06] pt-4 text-sm">
                <div className="flex justify-between gap-4">
                  <dt className="text-slate-400">Bot Status</dt>
                  <dd className={dashboard.integrations.telegramBotConfigured ? 'text-emerald-400' : 'text-amber-400'}>
                    {dashboard.integrations.telegramBotConfigured
                      ? `Live (${dashboard.integrations.telegramMode})`
                      : 'Set TELEGRAM_BOT_TOKEN'}
                  </dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-slate-400">Chat Menu Button</dt>
                  <dd className={dashboard.integrations.telegramMenuButtonReady ? 'text-emerald-400' : 'text-slate-400'}>
                    {dashboard.integrations.telegramMenuButtonReady ? 'Active (Play Now)' : 'Auto-registers on HTTPS'}
                  </dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-slate-400">Admin Alerts Chat</dt>
                  <dd className={dashboard.integrations.telegramAdminLinked ? 'text-emerald-400' : 'text-amber-400'}>
                    {dashboard.integrations.telegramAdminLinked ? 'Linked' : 'Set TELEGRAM_ADMIN_CHAT_ID'}
                  </dd>
                </div>
              </dl>

              <div className="border-t border-white/[0.06] pt-4 space-y-2.5">
                {[
                  {
                    key: 'miniapp-url',
                    label: 'Mini App URL (paste in BotFather)',
                    url: dashboard.integrations.miniAppUrl.startsWith('http')
                      ? dashboard.integrations.miniAppUrl
                      : `${window.location.origin}/`,
                  },
                  {
                    key: 'admin-url',
                    label: 'Admin Panel URL (bookmark for admin)',
                    url: dashboard.integrations.adminPanelUrl.startsWith('http')
                      ? dashboard.integrations.adminPanelUrl
                      : `${window.location.origin}/admin`,
                  },
                  {
                    key: 'health-url',
                    label: 'Keep-Alive / Health URL (UptimeRobot / GitHub PING_URL)',
                    url: dashboard.integrations.healthUrl.startsWith('http')
                      ? dashboard.integrations.healthUrl
                      : `${window.location.origin}/healthz`,
                  },
                  {
                    key: 'ping-page-url',
                    label: 'Keep-Alive Status Page (/ping)',
                    url: dashboard.integrations.miniAppUrl.startsWith('http')
                      ? `${dashboard.integrations.miniAppUrl.replace(/\/$/, '')}/ping`
                      : `${window.location.origin}/ping`,
                  },
                ].map((row) => (
                  <div key={row.key} className="space-y-1">
                    <p className="text-[11px] font-medium text-slate-400">{row.label}</p>
                    <div className="flex items-center gap-2 rounded-lg bg-[#080b12] px-3 py-2">
                      <code className="min-w-0 flex-1 truncate font-mono text-xs text-slate-200">
                        {row.url}
                      </code>
                      <button
                        type="button"
                        onClick={() => void handleCopy(row.url, row.key)}
                        className="text-xs text-emerald-400 hover:text-emerald-300 shrink-0"
                      >
                        {copiedKey === row.key ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              <div className="border-t border-white/[0.06] pt-4 space-y-3">
                <p className="text-xs font-semibold text-white">Telegram Bot Profile Logo</p>
                <div className="flex flex-wrap items-center gap-4 rounded-xl border border-white/[0.06] bg-[#080b12] p-3.5">
                  <img
                    src="/chromatrade-logo.jpg"
                    alt="ChromaTrade Telegram Bot Logo"
                    referrerPolicy="no-referrer"
                    className="h-16 w-16 rounded-full border border-white/[0.12] object-cover shrink-0"
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="text-xs font-medium text-slate-200">
                      Square HD Logo (circular-crop safe)
                    </p>
                    <p className="text-[11px] text-slate-400">
                      Download and upload in BotFather via <code className="text-slate-200">/setuserpic</code>.
                    </p>
                  </div>
                  <a
                    href="/chromatrade-logo.jpg"
                    download="chromatrade-logo.jpg"
                    className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 shrink-0"
                  >
                    <Download className="h-3.5 w-3.5" />
                    Download
                  </a>
                </div>
              </div>

              <div className="border-t border-white/[0.06] pt-4 space-y-1.5 font-mono text-xs text-slate-400">
                <p><span className="text-white">/pending</span> — List pending withdrawals &amp; crypto deposits</p>
                <p><span className="text-white">/approve &lt;ID&gt; &lt;UTR/TxID&gt;</span> — Approve withdrawal &amp; notify player</p>
                <p><span className="text-white">/reject &lt;ID&gt; &lt;reason&gt;</span> — Reject withdrawal &amp; auto-refund</p>
                <p><span className="text-white">/approvecrypto &lt;ORDER_ID&gt;</span> — Credit verified Binance USDT deposit</p>
                <p><span className="text-white">/rejectcrypto &lt;ORDER_ID&gt; &lt;reason&gt;</span> — Reject crypto deposit</p>
              </div>
            </section>
          </div>
        )}
      </main>
    </div>
  );
}
