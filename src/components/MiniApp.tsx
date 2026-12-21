import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Gift,
  History,
  Lock,
  LayoutGrid,
  QrCode,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Smartphone,
  Users,
  Wallet,
} from 'lucide-react';
import { api, PublicIntegrations, PublicRoundMap } from '../lib/api.ts';
import {
  BallColor,
  BetRecord,
  COLOR_PALETTE,
  CryptoNetwork,
  DEFAULT_APP_SETTINGS,
  DepositOrder,
  FIXED_STAKE_TIERS,
  GAME_MODES,
  GameMode,
  REFERRAL_CODE_REGEX,
  REFERRAL_WIN_BONUS_PCT,
  ReferralEarningRecord,
  ReferralFriendSummary,
  ROOM_CONFIGS,
  roundMoney,
  RoundRecord,
  UPI_ID_REGEX,
  UserPublic,
  WithdrawalRequest,
} from '../shared/types.ts';

interface MiniAppProps {
  rounds: PublicRoundMap;
  allHistory: Record<GameMode, RoundRecord[]>;
  integrations: PublicIntegrations | null;
  user: UserPublic | null;
  bets: BetRecord[];
  deposits: DepositOrder[];
  withdrawals: WithdrawalRequest[];
  referralFriends: ReferralFriendSummary[];
  referralEarnings: ReferralEarningRecord[];
  initialReferralCode: string;
  tgAuthPending: boolean;
  onAuthenticated: (token: string, user: UserPublic) => Promise<void>;
  onUserUpdated: (user: UserPublic) => void;
  onBetPlaced: (bet: BetRecord, balance: number, totalWagered: number) => void;
  onDepositCreated: (order: DepositOrder) => void;
  onWithdrawalCreated: (wd: WithdrawalRequest, newBalance: number) => void;
  onRefreshMe: () => Promise<void>;
  onToast: (message: string, tone: 'success' | 'error' | 'info') => void;
  onSignOut: () => void;
}

type MiniTab = 'play' | 'deposit' | 'withdraw' | 'refer' | 'history';

function formatTimer(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function buildUpiAppLinks(upiIntentUrl?: string): {
  defaultApp?: string;
  gpay?: string;
  phonepe?: string;
  paytm?: string;
} {
  if (!upiIntentUrl || !upiIntentUrl.toLowerCase().startsWith('upi://pay?')) {
    return {};
  }
  const query = upiIntentUrl.slice('upi://pay?'.length);
  return {
    defaultApp: upiIntentUrl,
    gpay: `gpay://upi/pay?${query}`,
    phonepe: `phonepe://pay?${query}`,
    paytm: `paytmmp://pay?${query}`,
  };
}

export function BrandMark({ size = 28 }: { size?: number }) {
  const radius = Math.max(8, Math.round(size * 0.28));
  return (
    <img
      src="/chromatrade-logo.jpg"
      alt="ChromaTrade"
      width={size}
      height={size}
      referrerPolicy="no-referrer"
      style={{ width: size, height: size, borderRadius: radius }}
      className="shrink-0 object-cover border border-white/[0.12] bg-[#080b12]"
    />
  );
}

const SPHERE_CLASS: Record<BallColor, string> = {
  red: 'ball-sphere-red',
  green: 'ball-sphere-green',
  blue: 'ball-sphere-blue',
  yellow: 'ball-sphere-yellow',
  violet: 'ball-sphere-violet',
  orange: 'ball-sphere-orange',
};

export function BallChip({
  color,
  size = 'md',
  label,
  highlight = false,
}: {
  color: BallColor;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  label?: string | number;
  highlight?: boolean;
}) {
  const meta = COLOR_PALETTE[color];
  const dims =
    size === 'xs'
      ? 'h-5 w-5 text-[10px]'
      : size === 'sm'
        ? 'h-7 w-7 text-[11px]'
        : size === 'lg'
          ? 'h-12 w-12 text-sm'
          : 'h-9 w-9 text-xs';

  return (
    <span
      title={meta.label}
      className={`ball-sphere inline-flex shrink-0 items-center justify-center rounded-full font-mono font-bold text-white drop-shadow-[0_1px_1px_rgba(0,0,0,0.45)] ${dims} ${SPHERE_CLASS[color]} ${
        highlight ? 'ring-2 ring-white ring-offset-2 ring-offset-[#0f1420]' : ''
      }`}
    >
      {label !== undefined ? label : meta.short}
    </span>
  );
}

export function MiniApp({
  rounds,
  allHistory,
  integrations,
  user,
  bets,
  deposits,
  withdrawals,
  referralFriends,
  referralEarnings,
  initialReferralCode,
  tgAuthPending,
  onAuthenticated,
  onUserUpdated,
  onBetPlaced,
  onDepositCreated,
  onWithdrawalCreated,
  onRefreshMe,
  onToast,
  onSignOut,
}: MiniAppProps) {
  const [tab, setTab] = useState<MiniTab>('play');
  const [mode, setMode] = useState<GameMode>('30s');
  const cfg = ROOM_CONFIGS[mode];
  const activeRound = rounds[mode];
  const isLocked = activeRound.status !== 'open';

  // Position picks state per room
  const [picks, setPicks] = useState<Array<BallColor | null>>(() =>
    Array(ROOM_CONFIGS['30s'].slotCount).fill(null),
  );
  const [focusedSlot, setFocusedSlot] = useState<number>(0);
  const [stakePerSlot, setStakePerSlot] = useState<number>(ROOM_CONFIGS['30s'].minStakePerSlot);
  const [placingBet, setPlacingBet] = useState(false);

  const settings = integrations?.settings ?? DEFAULT_APP_SETTINGS;
  const minDeposit = settings.minDepositInr;
  const maxDeposit = settings.maxDepositInr;
  const minWithdrawal = settings.minWithdrawalInr;
  const maxWithdrawal = settings.maxWithdrawalInr;

  // Deposit state (TaknaPay QR + Binance USDT Crypto)
  const [depositMethod, setDepositMethod] = useState<'upi' | 'crypto'>('upi');
  const [depositAmt, setDepositAmt] = useState<number>(500);
  const [creatingDeposit, setCreatingDeposit] = useState(false);
  const [checkingStatus, setCheckingStatus] = useState(false);
  const [activeOrder, setActiveOrder] = useState<DepositOrder | null>(null);
  const [qrRemainingSec, setQrRemainingSec] = useState<number>(0);
  const [statusFeedback, setStatusFeedback] = useState<string>('');
  const [cryptoTxHash, setCryptoTxHash] = useState<string>('');
  const [submittingTx, setSubmittingTx] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Withdrawal state (Manual UPI + Crypto USDT)
  const [wdMethod, setWdMethod] = useState<'upi' | 'crypto'>('upi');
  const [wdAmt, setWdAmt] = useState<string>('');
  const [upiId, setUpiId] = useState<string>('');
  const [cryptoNetwork, setCryptoNetwork] = useState<CryptoNetwork>('TRC20');
  const [cryptoAddress, setCryptoAddress] = useState<string>('');
  const [accountHolder, setAccountHolder] = useState<string>('');
  const [submittingWd, setSubmittingWd] = useState(false);

  // Browser fallback auth (used only when opened outside Telegram WebApp)
  const [authMode, setAuthMode] = useState<'login' | 'register'>('register');
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [referralCode, setReferralCode] = useState(initialReferralCode || '');
  const [applyRefInput, setApplyRefInput] = useState(initialReferralCode || '');
  const [applyingRef, setApplyingRef] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);

  // History sub-tab
  const [historyFilter, setHistoryFilter] = useState<'tickets' | 'deposits' | 'withdrawals'>('tickets');

  // Reset picks & stake presets cleanly when switching room
  useEffect(() => {
    const nextCfg = ROOM_CONFIGS[mode];
    setPicks(Array(nextCfg.slotCount).fill(null));
    setFocusedSlot(0);
    setStakePerSlot(nextCfg.minStakePerSlot);
  }, [mode]);

  useEffect(() => {
    if (user?.displayName && !accountHolder) {
      setAccountHolder(user.displayName);
    }
  }, [user?.displayName, accountHolder]);

  // Keep active deposit order synced from WebSocket list
  useEffect(() => {
    if (!activeOrder) return;
    const match = deposits.find((d) => d.orderId === activeOrder.orderId);
    if (match && match.status !== activeOrder.status) {
      setActiveOrder(match);
    }
  }, [deposits, activeOrder]);

  // Verify return URL orderId on the server ONLY (never trust ?status=SUCCESS in browser URL)
  useEffect(() => {
    if (!user) return;
    const params = new URLSearchParams(window.location.search);
    const returnedOrderId = params.get('orderId');
    if (!returnedOrderId) return;

    setTab('deposit');
    window.history.replaceState({}, '', window.location.pathname);
    setCheckingStatus(true);
    void api
      .getDepositStatus(returnedOrderId, true)
      .then(async (res) => {
        setActiveOrder(res.order);
        if (res.order.status === 'paid') {
          onToast(`₹${res.order.amount.toFixed(2)} verified & credited via TaknaPay!`, 'success');
          await onRefreshMe();
        } else {
          onToast(`Order ${res.order.orderId} is currently ${res.order.status}.`, 'info');
        }
      })
      .catch(() => {
        onToast('Could not verify returned order. Check Deposit history.', 'error');
      })
      .finally(() => setCheckingStatus(false));
  }, [user, onRefreshMe, onToast]);

  // Poll pending active UPI order every 8s (respects TaknaPay 40 req/min/IP limit)
  useEffect(() => {
    if (!activeOrder || activeOrder.method !== 'upi' || activeOrder.status !== 'pending' || !user) return;
    const timer = setInterval(async () => {
      try {
        const res = await api.getDepositStatus(activeOrder.orderId, false);
        if (res.order.status !== activeOrder.status) {
          setActiveOrder(res.order);
          if (res.order.status === 'paid') {
            onToast(`₹${res.order.amount.toFixed(2)} credited via TaknaPay!`, 'success');
            await onRefreshMe();
          } else if (res.order.status === 'failed') {
            onToast(`Order ${res.order.orderId} failed.`, 'error');
          }
        }
      } catch {
        // Ignore transient poll errors
      }
    }, 8000);
    return () => clearInterval(timer);
  }, [activeOrder, user, onRefreshMe, onToast]);

  // Live 1-second countdown below the active QR code
  useEffect(() => {
    if (!activeOrder || activeOrder.method !== 'upi' || activeOrder.status !== 'pending') {
      setQrRemainingSec(0);
      return;
    }
    const update = () => {
      const msLeft = new Date(activeOrder.expiresAt).getTime() - Date.now();
      setQrRemainingSec(Math.max(0, Math.ceil(msLeft / 1000)));
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [activeOrder]);

  // Keep selected methods valid if admin toggles one off
  useEffect(() => {
    if (depositMethod === 'upi' && !settings.upiDepositsEnabled && settings.cryptoDepositsEnabled) {
      setDepositMethod('crypto');
    } else if (depositMethod === 'crypto' && !settings.cryptoDepositsEnabled && settings.upiDepositsEnabled) {
      setDepositMethod('upi');
    }
  }, [depositMethod, settings.upiDepositsEnabled, settings.cryptoDepositsEnabled]);

  useEffect(() => {
    if (wdMethod === 'upi' && !settings.upiWithdrawalsEnabled && settings.cryptoWithdrawalsEnabled) {
      setWdMethod('crypto');
    } else if (wdMethod === 'crypto' && !settings.cryptoWithdrawalsEnabled && settings.upiWithdrawalsEnabled) {
      setWdMethod('upi');
    }
  }, [wdMethod, settings.upiWithdrawalsEnabled, settings.cryptoWithdrawalsEnabled]);

  const handleManualStatusCheck = async () => {
    if (!activeOrder || checkingStatus) return;
    setCheckingStatus(true);
    setStatusFeedback('');
    try {
      const res = await api.checkDepositStatus(activeOrder.orderId);
      setActiveOrder(res.order);
      if (res.order.status === 'paid') {
        setStatusFeedback('');
        onToast(`₹${res.order.amount.toFixed(2)} verified & credited!`, 'success');
        await onRefreshMe();
      } else if (res.order.status === 'failed') {
        setStatusFeedback(res.message || 'Payment failed. Please generate a new QR.');
        onToast(`Order ${res.order.orderId} was marked failed.`, 'error');
      } else if (res.message) {
        setStatusFeedback(res.message);
        onToast(res.message, 'info');
      } else {
        setStatusFeedback('Payment not confirmed yet. Wait a few seconds and check again.');
        onToast('Payment not confirmed yet. Wait a few seconds and check again.', 'info');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Status check failed';
      setStatusFeedback(msg);
      onToast(msg, 'error');
    } finally {
      setCheckingStatus(false);
    }
  };

  const playedCount = useMemo(() => picks.filter(Boolean).length, [picks]);
  const totalCost = roundMoney(playedCount * Math.max(0, stakePerSlot));
  const perMatchWin = roundMoney(Math.max(0, stakePerSlot) * cfg.slotMatchMultiplier);
  const maxWin = roundMoney(playedCount * perMatchWin);

  const activeRoundTickets = useMemo(
    () =>
      bets
        .filter((b) => b.mode === mode && b.periodId === activeRound.periodId && b.status === 'pending')
        .slice(0, 8),
    [bets, mode, activeRound.periodId],
  );

  // Colors already purchased by this user in the active round (enforces 1 color per user per round)
  const ownedColorsThisRound = useMemo(() => {
    const owned = new Set<BallColor>();
    for (const b of bets) {
      if (b.mode === mode && b.periodId === activeRound.periodId && b.status === 'pending') {
        for (const c of b.picks) {
          if (c) owned.add(c);
        }
      }
    }
    return owned;
  }, [bets, mode, activeRound.periodId]);

  const handleAssignColor = (color: BallColor) => {
    if (isLocked) return;
    if (ownedColorsThisRound.has(color)) {
      onToast(`You already bought ${COLOR_PALETTE[color].label} in this round.`, 'info');
      return;
    }
    const existingIdx = picks.findIndex((p, idx) => p === color && idx !== focusedSlot);
    if (existingIdx !== -1) {
      onToast(
        `${COLOR_PALETTE[color].label} is already picked on Ball ${existingIdx + 1}. Each color can be used once per round.`,
        'info',
      );
      return;
    }
    setPicks((prev) => {
      const next = [...prev];
      next[focusedSlot] = color;
      return next;
    });
    // Smoothly advance cursor to next empty slot if available
    const nextEmpty = picks.findIndex((p, idx) => idx > focusedSlot && p === null);
    if (nextEmpty !== -1) {
      setFocusedSlot(nextEmpty);
    } else if (focusedSlot < cfg.slotCount - 1) {
      setFocusedSlot(focusedSlot + 1);
    }
  };

  const handleClearSlot = (idx: number) => {
    setPicks((prev) => {
      const next = [...prev];
      next[idx] = null;
      return next;
    });
    setFocusedSlot(idx);
  };

  const handleQuickFillAll = () => {
    if (isLocked) return;
    const available = cfg.colors.filter((c) => !ownedColorsThisRound.has(c));
    if (available.length === 0) {
      onToast('You have already picked all available colors in this round.', 'info');
      return;
    }
    const filled: Array<BallColor | null> = Array(cfg.slotCount).fill(null);
    for (let i = 0; i < Math.min(cfg.slotCount, available.length); i += 1) {
      filled[i] = available[i];
    }
    setPicks(filled);
  };

  const handlePlaceTicket = async () => {
    if (!user || isLocked || playedCount === 0) return;
    if (stakePerSlot < cfg.minStakePerSlot || stakePerSlot > cfg.maxStakePerSlot) {
      onToast(
        `Stake per slot must be ₹${cfg.minStakePerSlot} to ₹${cfg.maxStakePerSlot} for ${mode}.`,
        'error',
      );
      return;
    }
    setPlacingBet(true);
    try {
      const res = await api.placeBet({ mode, picks, stakePerSlot });
      onBetPlaced(res.bet, res.balance, res.totalWagered);
      onToast(
        `Ticket placed! ${playedCount} slot${playedCount > 1 ? 's' : ''} · ₹${totalCost.toFixed(0)}`,
        'success',
      );
      setPicks(Array(cfg.slotCount).fill(null));
      setFocusedSlot(0);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to place ticket', 'error');
    } finally {
      setPlacingBet(false);
    }
  };

  const handleGenerateQr = async (e: React.FormEvent) => {
    e.preventDefault();
    if (depositAmt < minDeposit || depositAmt > maxDeposit) {
      onToast(`Deposit must be between ₹${minDeposit} and ₹${maxDeposit}.`, 'error');
      return;
    }
    setCreatingDeposit(true);
    try {
      if (depositMethod === 'crypto') {
        const res = await api.createCryptoDeposit(depositAmt);
        setActiveOrder(res.order);
        setCryptoTxHash('');
        onDepositCreated(res.order);
        onToast('Binance USDT deposit instructions ready', 'info');
      } else {
        const res = await api.createDeposit(depositAmt);
        setActiveOrder(res.order);
        setStatusFeedback('');
        onDepositCreated(res.order);
        onToast('TaknaPay QR order generated', 'info');
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not create deposit order', 'error');
    } finally {
      setCreatingDeposit(false);
    }
  };

  const handleSubmitCryptoTx = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeOrder || activeOrder.method !== 'crypto') return;
    const cleaned = cryptoTxHash.trim();
    if (cleaned.length < 6) {
      onToast('Enter a valid blockchain TxID or Binance Order ID (min 6 chars).', 'error');
      return;
    }
    setSubmittingTx(true);
    try {
      const res = await api.submitCryptoTx(activeOrder.orderId, cleaned);
      setActiveOrder(res.order);
      setCryptoTxHash('');
      onToast('TxID submitted! Admin will verify and credit your wallet.', 'success');
      await onRefreshMe();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not submit TxID', 'error');
    } finally {
      setSubmittingTx(false);
    }
  };

  const handleSubmitWithdrawal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    const amt = Number(wdAmt);
    if (!Number.isFinite(amt) || amt < minWithdrawal || amt > maxWithdrawal) {
      onToast(`Withdrawal must be between ₹${minWithdrawal} and ₹${maxWithdrawal}.`, 'error');
      return;
    }
    if (amt > user.balance) {
      onToast('Insufficient wallet balance.', 'error');
      return;
    }
    if (wdMethod === 'upi' && !UPI_ID_REGEX.test(upiId.trim())) {
      onToast('Enter a valid UPI ID (example: name@okaxis).', 'error');
      return;
    }
    if (wdMethod === 'crypto' && cryptoAddress.trim().length < 5) {
      onToast('Enter a valid wallet address or Binance Pay ID.', 'error');
      return;
    }
    setSubmittingWd(true);
    try {
      const res =
        wdMethod === 'crypto'
          ? await api.createWithdrawal({
              method: 'crypto',
              amount: amt,
              cryptoNetwork,
              cryptoAddress: cryptoAddress.trim(),
              accountHolder: accountHolder.trim() || user.displayName,
            })
          : await api.createWithdrawal({
              method: 'upi',
              amount: amt,
              upiId: upiId.trim(),
              accountHolder: accountHolder.trim() || user.displayName,
            });
      onWithdrawalCreated(res.withdrawal, res.balance);
      setWdAmt('');
      setCryptoAddress('');
      onToast(
        wdMethod === 'crypto'
          ? 'Crypto withdrawal sent to Admin. You will receive your TxID once sent.'
          : 'Withdrawal sent to Admin. You will receive your UTR once paid.',
        'success',
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Withdrawal failed', 'error');
    } finally {
      setSubmittingWd(false);
    }
  };

  const handleCopy = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(key);
      setTimeout(() => setCopiedId(null), 1600);
    } catch {
      onToast('Copy failed', 'error');
    }
  };

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedRef = referralCode.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (cleanedRef && !REFERRAL_CODE_REGEX.test(cleanedRef)) {
      onToast('Referral code must be 4–16 letters or numbers.', 'error');
      return;
    }
    setAuthBusy(true);
    try {
      if (authMode === 'register') {
        const res = await api.register({
          username: username.trim(),
          displayName: displayName.trim() || username.trim(),
          password,
          ...(cleanedRef ? { referralCode: cleanedRef } : {}),
        });
        await onAuthenticated(res.token, res.user);
      } else {
        const res = await api.login({
          username: username.trim(),
          password,
          ...(cleanedRef ? { referralCode: cleanedRef } : {}),
        });
        await onAuthenticated(res.token, res.user);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Authentication failed', 'error');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleApplyReferral = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedRef = applyRefInput.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!REFERRAL_CODE_REGEX.test(cleanedRef)) {
      onToast('Enter a valid referral code (4–16 letters or numbers).', 'error');
      return;
    }
    setApplyingRef(true);
    try {
      const res = await api.applyReferralCode(cleanedRef);
      onUserUpdated(res.user);
      setApplyRefInput('');
      onToast(res.message || 'Referral code applied!', 'success');
      await onRefreshMe();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not apply referral code', 'error');
    } finally {
      setApplyingRef(false);
    }
  };

  if (tgAuthPending) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#080b12] p-6 text-center">
        <div className="flex flex-col items-center space-y-3">
          <BrandMark size={40} />
          <div className="space-y-1">
            <p className="text-lg font-bold tracking-tight text-white">ChromaTrade</p>
            <p className="text-sm text-slate-400">Signing you in with Telegram...</p>
          </div>
        </div>
      </div>
    );
  }

  // When opened outside Telegram without an active session, show clean Mini App Sign-In card
  if (!user) {
    return (
      <div className="stage-surface flex min-h-screen flex-col items-center justify-center bg-[#080b12] px-4 py-10">
        <div className="w-full max-w-sm rounded-2xl border border-white/[0.07] bg-[#0f1420] p-6 shadow-2xl shadow-black/40 space-y-5">
          <div className="flex flex-col items-center text-center space-y-2 pb-4 border-b border-white/[0.07]">
            <BrandMark size={38} />
            <h1 className="text-xl font-bold tracking-tight text-white">ChromaTrade</h1>
            <p className="text-xs text-slate-400">
              Position Colour Trading · Auto-login inside Telegram
            </p>
          </div>

          <div className="grid grid-cols-2 gap-1 rounded-xl border border-white/[0.06] bg-[#080b12] p-1">
            <button
              type="button"
              onClick={() => setAuthMode('register')}
              className={`min-h-[42px] rounded-lg text-xs font-semibold transition-colors ${
                authMode === 'register'
                  ? 'bg-[#151c2c] text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Create Account
            </button>
            <button
              type="button"
              onClick={() => setAuthMode('login')}
              className={`min-h-[42px] rounded-lg text-xs font-semibold transition-colors ${
                authMode === 'login'
                  ? 'bg-[#151c2c] text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Sign In
            </button>
          </div>

          <form onSubmit={handleAuthSubmit} className="space-y-3.5">
            <div>
              <label className="block text-xs font-medium text-slate-300">Username</label>
              <input
                type="text"
                required
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="player_name"
                className="mt-1.5 w-full rounded-xl border border-white/[0.09] bg-[#080b12] px-3.5 py-2.5 text-sm text-white placeholder-slate-500 transition-colors focus:border-emerald-500 focus:outline-none"
              />
            </div>

            {authMode === 'register' && (
              <div>
                <label className="block text-xs font-medium text-slate-300">Display Name</label>
                <input
                  type="text"
                  required
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Alex"
                  className="mt-1.5 w-full rounded-xl border border-white/[0.09] bg-[#080b12] px-3.5 py-2.5 text-sm text-white placeholder-slate-500 transition-colors focus:border-emerald-500 focus:outline-none"
                />
              </div>
            )}

            <div>
              <label className="block text-xs font-medium text-slate-300">Password</label>
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Min 6 characters"
                className="mt-1.5 w-full rounded-xl border border-white/[0.09] bg-[#080b12] px-3.5 py-2.5 text-sm text-white placeholder-slate-500 transition-colors focus:border-emerald-500 focus:outline-none"
              />
            </div>

            <div>
              <div className="flex items-center justify-between">
                <label className="block text-xs font-medium text-slate-300">
                  Referral Code (optional)
                </label>
                <span className="text-[11px] font-medium text-emerald-400">
                  +{settings.referralBonusPct ?? REFERRAL_WIN_BONUS_PCT}% win bonus
                </span>
              </div>
              <input
                type="text"
                maxLength={16}
                value={referralCode}
                onChange={(e) =>
                  setReferralCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))
                }
                placeholder="e.g. CT8K3P2M"
                className="mt-1.5 w-full rounded-xl border border-white/[0.09] bg-[#080b12] px-3.5 py-2.5 font-mono text-sm uppercase tracking-wider text-white placeholder-slate-500 transition-colors focus:border-emerald-500 focus:outline-none"
              />
            </div>

            <button
              type="submit"
              disabled={authBusy}
              className="w-full min-h-[46px] rounded-xl bg-emerald-600 text-sm font-semibold text-white shadow-lg shadow-emerald-950/50 transition-colors hover:bg-emerald-500 disabled:opacity-50"
            >
              {authBusy ? 'Please wait...' : authMode === 'register' ? 'Start Playing' : 'Sign In'}
            </button>
          </form>

          {integrations?.telegramBotUsername && (
            <p className="text-center text-xs text-slate-400">
              Launch via @{integrations.telegramBotUsername} for instant login.
            </p>
          )}
        </div>
      </div>
    );
  }

  // Round timer ring calculations
  const roundProgress = Math.max(
    0,
    Math.min(1, activeRound.remainingSec / Math.max(1, activeRound.durationSec)),
  );
  const ringRadius = 30;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringDashOffset = ringCircumference * (1 - roundProgress);
  const timerUrgencyColor = isLocked
    ? '#f59e0b'
    : activeRound.remainingSec <= 5
      ? '#ef4444'
      : activeRound.remainingSec <= 10
        ? '#f59e0b'
        : '#10b981';

  return (
    <div className="min-h-screen bg-[#080b12] text-slate-100 pb-24">
      {/* Compact Mini App Top Bar */}
      <header className="sticky top-0 z-30 border-b border-white/[0.07] bg-[#080b12]/90 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-5xl items-center justify-between gap-3 px-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <BrandMark size={28} />
            <div className="min-w-0 leading-tight">
              <p className="text-[15px] font-bold tracking-tight text-white truncate">ChromaTrade</p>
              <p className="text-[11px] text-slate-400 truncate">
                {user.telegramUsername ? `@${user.telegramUsername}` : user.displayName}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => setTab('deposit')}
              className="text-right leading-tight transition-opacity hover:opacity-85"
            >
              <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-400">
                Balance
              </span>
              <span className="font-mono tabular-nums text-sm font-semibold text-white">
                ₹{user.balance.toFixed(2)}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setTab('deposit')}
              className="min-h-[38px] rounded-xl bg-emerald-600 px-3.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 whitespace-nowrap shrink-0"
            >
              + Deposit
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 py-5 space-y-5">
        {/* ==================== PLAY TAB ==================== */}
        {tab === 'play' && (
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_350px] items-start">
            <div className="space-y-4 min-w-0">
              {/* 3 Room Tier Tabs */}
              <div className="grid grid-cols-3 gap-2">
                {GAME_MODES.map((m) => {
                  const rCfg = ROOM_CONFIGS[m];
                  const active = mode === m;
                  return (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setMode(m)}
                      className={`min-h-[60px] rounded-2xl border px-3 py-2.5 text-left transition-all ${
                        active
                          ? 'border-emerald-500/50 bg-[#0f1f1a] text-white'
                          : 'border-white/[0.07] bg-[#0f1420] text-slate-300 hover:bg-[#151c2c]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-sm font-semibold whitespace-nowrap">
                          {m === '30s' ? '30 sec' : m === '1m' ? '1 min' : '2 min'}
                        </span>
                        {active && (
                          <span className="font-mono text-[10px] font-semibold text-emerald-400">
                            2×
                          </span>
                        )}
                      </div>
                      <span className="mt-0.5 block font-mono tabular-nums text-[11px] text-slate-400 truncate">
                        {rCfg.slotCount} Balls · {rCfg.colors.length} Colours
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Hero Live Round Stage Card */}
              <section className="stage-surface overflow-hidden rounded-2xl border border-white/[0.07] bg-[#0f1420]">
                <div className="p-5 space-y-4">
                  <div className="flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 text-xs text-slate-400">
                        <span>Period</span>
                        <span aria-hidden="true">·</span>
                        <span
                          className={`font-medium ${
                            isLocked
                              ? 'text-amber-400'
                              : activeRound.remainingSec <= 5
                                ? 'text-rose-400'
                                : 'text-emerald-400'
                          }`}
                        >
                          {isLocked ? 'Locked' : 'Open'}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono text-slate-300">2× match</span>
                      </div>
                      <p className="mt-1 font-mono tabular-nums text-xl font-semibold tracking-tight text-white truncate">
                        #{activeRound.periodId}
                      </p>
                      <p className="mt-1 text-xs text-slate-400">
                        Exact position match doubles your stake
                      </p>
                    </div>

                    {/* SVG Countdown Ring + Tabular Mono Clock */}
                    <div className="relative flex h-[74px] w-[74px] shrink-0 items-center justify-center">
                      <svg className="h-[74px] w-[74px] -rotate-90" viewBox="0 0 72 72">
                        <circle
                          cx="36"
                          cy="36"
                          r={ringRadius}
                          fill="none"
                          stroke="rgba(255,255,255,0.08)"
                          strokeWidth="4.5"
                        />
                        <circle
                          cx="36"
                          cy="36"
                          r={ringRadius}
                          fill="none"
                          stroke={timerUrgencyColor}
                          strokeWidth="4.5"
                          strokeLinecap="round"
                          strokeDasharray={ringCircumference}
                          strokeDashoffset={ringDashOffset}
                          className="transition-[stroke-dashoffset,stroke] duration-500 ease-linear"
                        />
                      </svg>
                      <span
                        className={`absolute font-mono tabular-nums text-[15px] font-bold tracking-tight ${
                          isLocked
                            ? 'text-amber-400'
                            : activeRound.remainingSec <= 5
                              ? 'text-rose-400'
                              : 'text-white'
                        }`}
                      >
                        {formatTimer(activeRound.remainingSec)}
                      </span>
                    </div>
                  </div>

                  {/* Previous Drawn Winning Sequence */}
                  {allHistory[mode][0] && (
                    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.06] pt-3.5">
                      <span className="text-xs text-slate-400">
                        Previous draw <span className="font-mono text-slate-300">#{allHistory[mode][0].periodId.slice(-4)}</span>
                      </span>
                      <div className="flex items-center gap-1.5">
                        {allHistory[mode][0].winningBalls.map((c, idx) => (
                          <BallChip key={idx} color={c} size="sm" label={idx + 1} />
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                {/* Razor-thin round elapsed progress bar */}
                <div className="h-[3px] w-full bg-white/[0.05]">
                  <div
                    className="h-full transition-[width,background-color] duration-500 ease-linear"
                    style={{
                      width: `${Math.round(roundProgress * 100)}%`,
                      backgroundColor: timerUrgencyColor,
                    }}
                  />
                </div>
              </section>

              {/* Bingo-Style Position Matching Board */}
              <section className="relative rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 space-y-5">
                {isLocked && (
                  <div className="absolute inset-0 z-10 flex flex-col items-center justify-center rounded-2xl bg-[#080b12]/82 backdrop-blur-[3px]">
                    <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-amber-500/30 bg-amber-500/10">
                      <Lock className="h-6 w-6 text-amber-400" />
                    </div>
                    <p className="mt-3 text-base font-semibold text-white">
                      {activeRound.status === 'settling' ? 'Drawing winning balls...' : 'Round locked'}
                    </p>
                    <p className="mt-1 font-mono tabular-nums text-xs text-slate-300">
                      Next round in {formatTimer(activeRound.remainingSec)}
                    </p>
                  </div>
                )}

                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h2 className="text-[15px] font-semibold text-white">
                      Select 1 to {cfg.slotCount} Ball Positions
                    </h2>
                    <p className="mt-0.5 text-xs text-slate-400">
                      One colour per round · Position-by-position match · Pays{' '}
                      <span className="font-mono font-semibold text-emerald-400">2×</span>
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={handleQuickFillAll}
                      className="min-h-[36px] rounded-xl border border-white/[0.08] bg-[#151c2c] px-3.5 text-xs font-medium text-slate-200 transition-colors hover:bg-[#1c2538] whitespace-nowrap"
                    >
                      Fill all
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setPicks(Array(cfg.slotCount).fill(null));
                        setFocusedSlot(0);
                      }}
                      className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-xl border border-white/[0.07] bg-[#080b12] text-slate-400 transition-colors hover:text-white"
                      aria-label="Clear picks"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {/* Ordered Ball Slots (1..N) */}
                <div
                  className={`grid gap-2.5 ${
                    cfg.slotCount === 4
                      ? 'grid-cols-4'
                      : cfg.slotCount === 5
                        ? 'grid-cols-5'
                        : 'grid-cols-3 sm:grid-cols-6'
                  }`}
                >
                  {picks.map((pickedColor, idx) => {
                    const isFocused = focusedSlot === idx;
                    return (
                      <button
                        key={idx}
                        type="button"
                        onClick={() =>
                          pickedColor && isFocused
                            ? handleClearSlot(idx)
                            : setFocusedSlot(idx)
                        }
                        className={`flex min-h-[92px] flex-col items-center justify-center gap-2 rounded-2xl border p-2 transition-all ${
                          isFocused
                            ? 'border-emerald-400/80 bg-[#15202e] ring-1 ring-emerald-400/40'
                            : 'border-white/[0.06] bg-[#080b12] hover:border-white/[0.12] hover:bg-[#111724]'
                        }`}
                      >
                        <span
                          className={`font-mono text-[10px] font-medium ${
                            isFocused ? 'text-emerald-300' : 'text-slate-400'
                          }`}
                        >
                          Ball {idx + 1}
                        </span>
                        {pickedColor ? (
                          <>
                            <BallChip
                              color={pickedColor}
                              size="md"
                              label={COLOR_PALETTE[pickedColor].short}
                            />
                            <span className="text-[11px] font-medium text-slate-200">
                              {COLOR_PALETTE[pickedColor].label}
                            </span>
                          </>
                        ) : (
                          <>
                            <span className="flex h-9 w-9 items-center justify-center rounded-full border border-dashed border-white/[0.18] text-xs font-mono text-slate-500">
                              +
                            </span>
                            <span className="text-[10px] text-slate-500">Empty</span>
                          </>
                        )}
                      </button>
                    );
                  })}
                </div>

                {/* Colour Picker for Focused Slot */}
                <div className="space-y-2.5 border-t border-white/[0.06] pt-4">
                  <p className="text-xs font-medium text-slate-400">
                    Choose colour for{' '}
                    <span className="font-semibold text-white">Ball {focusedSlot + 1}</span>
                    {picks[focusedSlot] ? (
                      <span className="ml-2 text-slate-500">
                        Tap Ball {focusedSlot + 1} again to clear
                      </span>
                    ) : null}
                  </p>
                  <div
                    className={`grid gap-2.5 ${
                      cfg.colors.length === 4
                        ? 'grid-cols-2 sm:grid-cols-4'
                        : cfg.colors.length === 5
                          ? 'grid-cols-2 sm:grid-cols-5'
                          : 'grid-cols-2 sm:grid-cols-3'
                    }`}
                  >
                    {cfg.colors.map((c) => {
                      const meta = COLOR_PALETTE[c];
                      const selectedHere = picks[focusedSlot] === c;
                      const ownedAlready = ownedColorsThisRound.has(c);
                      const usedSlotIdx = picks.findIndex((p, i) => p === c && i !== focusedSlot);
                      const disabled = ownedAlready || usedSlotIdx !== -1;
                      return (
                        <button
                          key={c}
                          type="button"
                          disabled={disabled}
                          onClick={() => handleAssignColor(c)}
                          className={`flex min-h-[50px] items-center justify-between gap-2 rounded-xl border px-3 transition-all ${
                            selectedHere
                              ? 'border-white/60 bg-[#1c263b] text-white'
                              : disabled
                                ? 'border-white/[0.05] bg-[#080b12] opacity-40 cursor-not-allowed'
                                : 'border-white/[0.08] bg-[#151c2c] text-slate-100 hover:border-white/[0.2] hover:bg-[#1a2336] active:scale-[0.98]'
                          }`}
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <BallChip color={c} size="sm" label="" />
                            <span className="text-sm font-semibold truncate">{meta.label}</span>
                          </div>
                          {ownedAlready && (
                            <span className="font-mono text-[10px] text-slate-400 shrink-0">
                              Owned
                            </span>
                          )}
                          {!ownedAlready && usedSlotIdx !== -1 && (
                            <span className="font-mono text-[10px] text-slate-400 shrink-0">
                              B{usedSlotIdx + 1}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </section>

              {/* Recent Winning Sequences Table */}
              <section className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5">
                <div className="flex items-center justify-between border-b border-white/[0.06] pb-3">
                  <h3 className="text-sm font-semibold text-white">Recent Results</h3>
                  <span className="font-mono text-[11px] text-slate-400">{mode} room</span>
                </div>
                <div className="divide-y divide-white/[0.05]">
                  {allHistory[mode].slice(0, 8).map((r) => (
                    <div
                      key={r.id}
                      className="flex items-center justify-between gap-3 py-2.5"
                    >
                      <span className="font-mono tabular-nums text-xs text-slate-300">
                        #{r.periodId.slice(-6)}
                      </span>
                      <div className="flex items-center gap-1.5">
                        {r.winningBalls.map((c, idx) => (
                          <BallChip key={idx} color={c} size="xs" label={idx + 1} />
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            </div>

            {/* Ticket Slip Sidebar */}
            <aside className="space-y-4 lg:sticky lg:top-20">
              <div className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 space-y-4">
                <div className="flex items-baseline justify-between border-b border-white/[0.06] pb-3">
                  <h3 className="text-base font-semibold text-white">Your Ticket</h3>
                  <span className="font-mono tabular-nums text-xs text-slate-400">
                    {playedCount}/{cfg.slotCount} slots
                  </span>
                </div>

                {/* Clear Dynamic 2x Double Payout Callout */}
                <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/[0.07] px-3.5 py-3 flex items-center justify-between gap-3">
                  <div>
                    <p className="text-[10px] font-semibold uppercase tracking-wider text-emerald-400">
                      Exact Match · 2× Double
                    </p>
                    <p className="mt-0.5 font-mono tabular-nums text-sm font-semibold text-white">
                      ₹{stakePerSlot.toLocaleString('en-IN')} → Win ₹{perMatchWin.toLocaleString('en-IN')}
                    </p>
                  </div>
                  <span className="font-mono text-lg font-bold text-emerald-400 shrink-0">
                    2×
                  </span>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-400 mb-2">
                    Fixed stake per ball
                  </label>
                  <div className="grid grid-cols-4 gap-2">
                    {FIXED_STAKE_TIERS.map((amt) => (
                      <button
                        key={amt}
                        type="button"
                        onClick={() => setStakePerSlot(amt)}
                        className={`min-h-[44px] rounded-xl border font-mono tabular-nums text-xs font-semibold transition-colors ${
                          stakePerSlot === amt
                            ? 'border-emerald-400 bg-emerald-600 text-white'
                            : 'border-white/[0.07] bg-[#080b12] text-slate-300 hover:bg-[#151c2c]'
                        }`}
                      >
                        ₹{amt}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-2.5 border-t border-white/[0.06] pt-3.5 text-xs">
                  <div className="flex justify-between text-slate-400">
                    <span>Total stake ({playedCount} × ₹{stakePerSlot})</span>
                    <span className="font-mono tabular-nums font-semibold text-white">
                      ₹{totalCost.toFixed(2)}
                    </span>
                  </div>
                  <div className="flex justify-between text-slate-400">
                    <span>Per matched ball (2×)</span>
                    <span className="font-mono tabular-nums font-semibold text-emerald-400">
                      ₹{perMatchWin.toLocaleString('en-IN')}
                    </span>
                  </div>
                  <div className="flex justify-between text-slate-400">
                    <span>Max win ({playedCount} match{playedCount === 1 ? '' : 'es'})</span>
                    <span className="font-mono tabular-nums font-semibold text-amber-400">
                      ₹{maxWin.toLocaleString('en-IN')}
                    </span>
                  </div>
                  <p className="pt-1 text-[11px] leading-relaxed text-slate-500">
                    Ball 1 matches drawn Ball 1, Ball 2 matches Ball 2, and so on. Every exact match pays double.
                  </p>
                </div>

                <button
                  type="button"
                  disabled={placingBet || isLocked || playedCount === 0}
                  onClick={() => void handlePlaceTicket()}
                  className="w-full min-h-[48px] rounded-xl bg-emerald-600 text-sm font-semibold text-white shadow-lg shadow-emerald-950/40 transition-colors hover:bg-emerald-500 disabled:opacity-45"
                >
                  {placingBet
                    ? 'Placing ticket...'
                    : isLocked
                      ? 'Round Locked'
                      : playedCount === 0
                        ? 'Select at least 1 slot'
                        : `Place Ticket · ₹${totalCost.toLocaleString('en-IN')}`}
                </button>
              </div>

              <div className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 space-y-3">
                <div className="flex items-center justify-between border-b border-white/[0.06] pb-2.5">
                  <h4 className="text-sm font-semibold text-white">Active Tickets</h4>
                  <span className="font-mono text-[11px] text-slate-400">{mode}</span>
                </div>
                {activeRoundTickets.length === 0 ? (
                  <p className="text-xs text-slate-400">No active tickets in this round.</p>
                ) : (
                  <div className="divide-y divide-white/[0.05]">
                    {activeRoundTickets.map((bet) => (
                      <div key={bet.id} className="py-2.5 space-y-1.5">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-mono text-slate-400">#{bet.periodId.slice(-5)}</span>
                          <span className="font-mono tabular-nums font-semibold text-amber-400">
                            ₹{bet.totalStake.toFixed(0)}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          {bet.picks.map((c, idx) =>
                            c ? (
                              <BallChip key={idx} color={c} size="xs" label={idx + 1} />
                            ) : (
                              <span
                                key={idx}
                                className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-white/[0.06] bg-[#080b12] font-mono text-[10px] text-slate-600"
                              >
                                -
                              </span>
                            ),
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </aside>
          </div>
        )}

        {/* ==================== DEPOSIT TAB (TAKNAPAY QR + BINANCE USDT) ==================== */}
        {tab === 'deposit' && (
          <div className="mx-auto max-w-lg rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 sm:p-6 space-y-5">
            <div className="flex items-start justify-between gap-3 border-b border-white/[0.06] pb-4">
              <div>
                <h2 className="text-lg font-semibold text-white">Deposit Funds</h2>
                <p className="mt-1 text-xs text-slate-400">
                  {depositMethod === 'upi'
                    ? 'Scan the dynamic TaknaPay UPI QR code. Balance credits automatically once confirmed.'
                    : `Send exact USDT via Binance (${settings.binanceNetwork}) at ₹${settings.usdtInrRate}/USDT and submit your TxID for manual verification.`}
                </p>
              </div>
              <QrCode className="h-5 w-5 shrink-0 text-emerald-400 mt-1" />
            </div>

            {/* Method Switcher */}
            <div className="grid grid-cols-2 gap-1 rounded-xl border border-white/[0.06] bg-[#080b12] p-1">
              <button
                type="button"
                disabled={!settings.upiDepositsEnabled}
                onClick={() => {
                  setDepositMethod('upi');
                  if (activeOrder?.method !== 'upi') setActiveOrder(null);
                }}
                className={`min-h-[42px] rounded-lg text-xs font-semibold transition-colors disabled:opacity-40 ${
                  depositMethod === 'upi' ? 'bg-[#151c2c] text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                UPI QR (TaknaPay)
              </button>
              <button
                type="button"
                disabled={!settings.cryptoDepositsEnabled}
                onClick={() => {
                  setDepositMethod('crypto');
                  if (activeOrder?.method !== 'crypto') setActiveOrder(null);
                }}
                className={`min-h-[42px] rounded-lg text-xs font-semibold transition-colors disabled:opacity-40 ${
                  depositMethod === 'crypto' ? 'bg-[#151c2c] text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Crypto (USDT · Binance)
              </button>
            </div>

            {!settings.upiDepositsEnabled && !settings.cryptoDepositsEnabled ? (
              <p className="rounded-xl border border-white/[0.06] bg-[#080b12] p-5 text-center text-sm text-amber-300">
                Deposits are temporarily paused by admin. Please check back shortly.
              </p>
            ) : (
              <form onSubmit={handleGenerateQr} className="space-y-4">
                <div className="grid grid-cols-5 gap-2">
                  {[100, 500, 1000, 2000, 5000].map((amt) => (
                    <button
                      key={amt}
                      type="button"
                      onClick={() => setDepositAmt(amt)}
                      className={`min-h-[44px] rounded-xl border font-mono tabular-nums text-xs font-semibold transition-colors ${
                        depositAmt === amt
                          ? 'border-emerald-400 bg-emerald-600 text-white'
                          : 'border-white/[0.07] bg-[#080b12] text-slate-300 hover:bg-[#151c2c]'
                      }`}
                    >
                      ₹{amt}
                    </button>
                  ))}
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-400 mb-1.5">
                    Amount in INR (₹{minDeposit} – ₹{maxDeposit.toLocaleString()})
                  </label>
                  <input
                    type="number"
                    min={minDeposit}
                    max={maxDeposit}
                    value={depositAmt || ''}
                    onChange={(e) => setDepositAmt(Number(e.target.value))}
                    className="w-full rounded-xl border border-white/[0.09] bg-[#080b12] px-3.5 py-2.5 font-mono tabular-nums text-sm text-white focus:border-emerald-500 focus:outline-none"
                  />
                </div>

                {depositMethod === 'crypto' && (
                  <div className="flex items-center justify-between rounded-xl border border-white/[0.06] bg-[#080b12] px-4 py-3 text-xs">
                    <span className="text-slate-400">
                      Exact USDT to send (₹{settings.usdtInrRate} = 1 USDT)
                    </span>
                    <span className="font-mono tabular-nums text-sm font-semibold text-emerald-400">
                      {((Math.max(0, depositAmt || 0)) / Math.max(1, settings.usdtInrRate)).toFixed(2)} USDT
                    </span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={creatingDeposit}
                  className="w-full min-h-[46px] rounded-xl bg-emerald-600 text-sm font-semibold text-white transition-colors hover:bg-emerald-500 disabled:opacity-50"
                >
                  {creatingDeposit
                    ? 'Preparing...'
                    : depositMethod === 'crypto'
                      ? `Generate Binance Order · ${((Math.max(0, depositAmt || 0)) / Math.max(1, settings.usdtInrRate)).toFixed(2)} USDT`
                      : `Generate QR · ₹${depositAmt || 0}`}
                </button>
              </form>
            )}

            {activeOrder && activeOrder.method === 'upi' && (() => {
              const isPaid = activeOrder.status === 'paid';
              const isFailed = activeOrder.status === 'failed' || activeOrder.status === 'rejected';
              const isExpired = activeOrder.status === 'expired' || (activeOrder.status === 'pending' && qrRemainingSec === 0);
              const isLowTime = !isExpired && qrRemainingSec > 0 && qrRemainingSec <= 120;
              const upiApps = buildUpiAppLinks(activeOrder.upiIntentUrl);

              if (isPaid) {
                return (
                  <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-6 text-center space-y-4">
                    <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-emerald-500/20">
                      <CheckCircle2 className="h-8 w-8 text-emerald-400" />
                    </div>
                    <div className="space-y-1">
                      <h3 className="text-lg font-bold text-white">Payment Complete!</h3>
                      <p className="font-mono tabular-nums text-2xl font-bold text-emerald-400">
                        +₹{activeOrder.amount.toFixed(2)}
                      </p>
                      <p className="text-xs text-slate-300">
                        Verified by server & added to your wallet.
                      </p>
                    </div>
                    <div className="rounded-xl border border-white/[0.06] bg-[#080b12]/80 px-4 py-2.5 text-xs space-y-1">
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-400">Order ID</span>
                        <span className="font-mono text-white">{activeOrder.orderId}</span>
                      </div>
                      {activeOrder.payerUtr && (
                        <div className="flex justify-between gap-2">
                          <span className="text-slate-400">UTR / Ref</span>
                          <span className="font-mono text-emerald-300">{activeOrder.payerUtr}</span>
                        </div>
                      )}
                    </div>
                    <div className="grid grid-cols-2 gap-2.5 pt-1">
                      <button
                        type="button"
                        onClick={() => {
                          setActiveOrder(null);
                          setStatusFeedback('');
                        }}
                        className="min-h-[44px] rounded-xl border border-white/[0.08] bg-[#151c2c] px-4 text-xs font-semibold text-white transition-colors hover:bg-[#1c2538]"
                      >
                        Deposit Again
                      </button>
                      <button
                        type="button"
                        onClick={() => setTab('play')}
                        className="min-h-[44px] rounded-xl bg-emerald-600 px-4 text-xs font-semibold text-white hover:bg-emerald-500"
                      >
                        Play Now
                      </button>
                    </div>
                  </div>
                );
              }

              return (
                <div className="rounded-2xl border border-white/[0.08] bg-[#080b12] p-5 text-center space-y-4">
                  {/* Header: Order ID + Status */}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs border-b border-white/[0.06] pb-3">
                    <span className="font-mono text-slate-200">{activeOrder.orderId}</span>
                    <span
                      className={
                        isFailed || isExpired
                          ? 'text-rose-400 font-semibold'
                          : 'text-amber-400 font-semibold'
                      }
                    >
                      {isFailed
                        ? activeOrder.status === 'rejected'
                          ? 'Rejected'
                          : 'Failed'
                        : isExpired
                          ? 'QR Expired'
                          : 'Awaiting Payment'}
                    </span>
                  </div>

                  {/* Amount & Real-Time In-App QR */}
                  <div className="space-y-3">
                    <div>
                      <span className="text-[11px] uppercase tracking-wider text-slate-400">
                        Scan &amp; Pay Exact Amount
                      </span>
                      <p className="font-mono tabular-nums text-2xl font-bold text-white mt-0.5">
                        ₹{activeOrder.amount.toFixed(2)}
                      </p>
                    </div>

                    <div
                      className={`relative mx-auto inline-block rounded-2xl bg-white p-3.5 shadow-xl shadow-black/40 ${
                        isExpired || isFailed ? 'opacity-35 grayscale' : ''
                      }`}
                    >
                      <img
                        src={activeOrder.qrDataUrl}
                        alt={`UPI QR ${activeOrder.orderId}`}
                        className="h-56 w-56 object-contain"
                      />
                    </div>
                    <p className="text-[11px] text-slate-400">{activeOrder.gatewayProvider}</p>
                  </div>

                  {/* Live Countdown Timer & Subtle Progress Bar Below QR */}
                  <div className="space-y-2">
                    <div
                      className={`mx-auto inline-flex items-center gap-2 rounded-xl border px-3.5 py-2 text-xs font-medium ${
                        isExpired || isFailed
                          ? 'border-rose-500/25 bg-rose-500/10 text-rose-300'
                          : isLowTime
                            ? 'border-amber-500/25 bg-amber-500/10 text-amber-300'
                            : 'border-white/[0.07] bg-[#0f1420] text-slate-200'
                      }`}
                    >
                      <Clock className="h-4 w-4 shrink-0" />
                      {isFailed ? (
                        <span>Order closed. Generate a new QR code.</span>
                      ) : isExpired ? (
                        <span>QR timer ended. Generate a new QR or check if already paid.</span>
                      ) : (
                        <span>
                          Expires in{' '}
                          <strong className="font-mono tabular-nums text-sm text-white">
                            {formatTimer(qrRemainingSec)}
                          </strong>
                        </span>
                      )}
                    </div>
                    {!isExpired && !isFailed && (
                      <div className="mx-auto h-1 max-w-[240px] overflow-hidden rounded-full bg-white/[0.06]">
                        <div
                          className={`h-full transition-[width] duration-1000 ease-linear ${
                            isLowTime ? 'bg-amber-400' : 'bg-emerald-500'
                          }`}
                          style={{
                            width: `${Math.max(0, Math.min(100, (qrRemainingSec / 900) * 100))}%`,
                          }}
                        />
                      </div>
                    )}
                  </div>

                  {/* Primary Action: Check Payment Status */}
                  <div className="space-y-2.5">
                    <button
                      type="button"
                      disabled={checkingStatus}
                      onClick={() => void handleManualStatusCheck()}
                      className="w-full min-h-[46px] inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-55 transition-colors"
                    >
                      <RefreshCw className={`h-4 w-4 ${checkingStatus ? 'animate-spin' : ''}`} />
                      {checkingStatus
                        ? 'Checking with TaknaPay...'
                        : isExpired
                          ? 'Already Paid? Check Status'
                          : 'Check Payment Status'}
                    </button>

                    {statusFeedback && (
                      <p className="rounded-xl border border-white/[0.06] bg-[#0f1420] px-3 py-2 text-xs text-slate-300">
                        {statusFeedback}
                      </p>
                    )}
                  </div>

                  {/* Open via UPI App Section */}
                  {!isFailed && (
                    <div className="border-t border-white/6 pt-4 space-y-2.5">
                      <p className="text-[11px] font-medium text-slate-400">
                        Paying on this phone? Open directly in your app
                      </p>

                      {upiApps.defaultApp ? (
                        <>
                          <a
                            href={upiApps.defaultApp}
                            className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 rounded-xl bg-sky-600 px-4 text-xs font-semibold text-white hover:bg-sky-500 transition-colors"
                          >
                            <Smartphone className="h-4 w-4" />
                            Open via UPI App
                          </a>
                          <div className="grid grid-cols-3 gap-2">
                            <a
                              href={upiApps.gpay}
                              className="min-h-[40px] inline-flex items-center justify-center rounded-xl border border-white/[0.07] bg-[#151c2c] px-2 text-xs font-medium text-slate-100 transition-colors hover:bg-[#1c2538]"
                            >
                              GPay
                            </a>
                            <a
                              href={upiApps.phonepe}
                              className="min-h-[40px] inline-flex items-center justify-center rounded-xl border border-white/[0.07] bg-[#151c2c] px-2 text-xs font-medium text-slate-100 transition-colors hover:bg-[#1c2538]"
                            >
                              PhonePe
                            </a>
                            <a
                              href={upiApps.paytm}
                              className="min-h-[40px] inline-flex items-center justify-center rounded-xl border border-white/[0.07] bg-[#151c2c] px-2 text-xs font-medium text-slate-100 transition-colors hover:bg-[#1c2538]"
                            >
                              Paytm
                            </a>
                          </div>
                        </>
                      ) : activeOrder.paymentUrl ? (
                        <a
                          href={activeOrder.paymentUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 rounded-xl bg-sky-600 px-4 text-xs font-semibold text-white hover:bg-sky-500 transition-colors"
                        >
                          <Smartphone className="h-4 w-4" />
                          Open via Payment App / Checkout
                          <ArrowUpRight className="h-3.5 w-3.5" />
                        </a>
                      ) : null}

                      <div className="flex items-center justify-center gap-2 pt-1">
                        {activeOrder.upiUri && (
                          <button
                            type="button"
                            onClick={() => void handleCopy(activeOrder.upiUri, activeOrder.orderId)}
                            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-white/[0.07] bg-[#151c2c] px-3 text-[11px] font-medium text-slate-200 hover:bg-[#1c2538]"
                          >
                            {copiedId === activeOrder.orderId ? (
                              <>
                                <Check className="h-3.5 w-3.5 text-emerald-400" /> Copied
                              </>
                            ) : (
                              <>
                                <Copy className="h-3.5 w-3.5" /> Copy Link
                              </>
                            )}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setActiveOrder(null);
                            setStatusFeedback('');
                          }}
                          className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-white/[0.07] bg-[#0f1420] px-3 text-[11px] font-medium text-slate-400 hover:text-white"
                        >
                          New QR
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Reassurance Security Note */}
                  <div className="flex items-center justify-center gap-1.5 pt-1 text-[11px] text-slate-500">
                    <ShieldCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
                    <span>Amount & payment confirmed server-to-server automatically</span>
                  </div>
                </div>
              );
            })()}

            {activeOrder && activeOrder.method === 'crypto' && (
              <div className="rounded-2xl border border-white/[0.08] bg-[#080b12] p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-mono text-white">{activeOrder.orderId}</span>
                  <span
                    className={
                      activeOrder.status === 'paid'
                        ? 'text-emerald-400 font-semibold'
                        : activeOrder.status === 'rejected' || activeOrder.status === 'expired'
                          ? 'text-rose-400 font-semibold'
                          : activeOrder.status === 'pending_review'
                            ? 'text-sky-400 font-semibold'
                            : 'text-amber-400 font-semibold'
                    }
                  >
                    {activeOrder.status === 'paid'
                      ? 'Paid & Credited'
                      : activeOrder.status === 'pending_review'
                        ? 'Pending Admin Review'
                        : activeOrder.status === 'rejected'
                          ? 'Rejected'
                          : activeOrder.status === 'expired'
                            ? 'Expired'
                            : 'Awaiting USDT Transfer'}
                  </span>
                </div>

                <div className="text-center space-y-3">
                  <div className="mx-auto inline-block rounded-2xl bg-white p-3 shadow-xl shadow-black/40">
                    <img
                      src={activeOrder.qrDataUrl}
                      alt={`Binance USDT QR ${activeOrder.orderId}`}
                      className="h-48 w-48 object-contain"
                    />
                  </div>
                  <div>
                    <p className="font-mono tabular-nums text-2xl font-bold text-emerald-400">
                      {activeOrder.usdtAmount?.toFixed(2) ?? '0.00'} USDT
                    </p>
                    <p className="text-xs text-slate-400 mt-0.5">
                      Credits ₹{activeOrder.amount.toFixed(2)} · Network:{' '}
                      <span className="text-white font-medium">{activeOrder.cryptoNetwork}</span>
                    </p>
                  </div>
                </div>

                <div className="space-y-2.5 text-xs">
                  <div className="rounded-xl border border-white/[0.06] bg-[#0f1420] p-3 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <span className="block text-[11px] text-slate-400">
                        {activeOrder.cryptoNetwork === 'Binance Pay'
                          ? 'Binance Pay ID'
                          : `${activeOrder.cryptoNetwork} Wallet Address`}
                      </span>
                      <code className="block truncate font-mono text-white mt-0.5">
                        {activeOrder.cryptoWalletShown}
                      </code>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleCopy(activeOrder.cryptoWalletShown || '', 'crypto-addr')}
                      className="shrink-0 inline-flex items-center gap-1 rounded-lg border border-white/[0.07] bg-[#151c2c] px-2.5 py-1.5 text-emerald-400 hover:bg-[#1c2538]"
                    >
                      {copiedId === 'crypto-addr' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      Copy
                    </button>
                  </div>

                  <div className="rounded-xl border border-white/[0.06] bg-[#0f1420] p-3 flex items-center justify-between gap-2">
                    <div>
                      <span className="block text-[11px] text-slate-400">Exact USDT Amount</span>
                      <code className="block font-mono text-white mt-0.5">
                        {activeOrder.usdtAmount?.toFixed(2)}
                      </code>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleCopy(String(activeOrder.usdtAmount?.toFixed(2) || ''), 'crypto-amt')}
                      className="shrink-0 inline-flex items-center gap-1 rounded-lg border border-white/[0.07] bg-[#151c2c] px-2.5 py-1.5 text-emerald-400 hover:bg-[#1c2538]"
                    >
                      {copiedId === 'crypto-amt' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      Copy
                    </button>
                  </div>
                </div>

                {settings.cryptoDepositNote && (
                  <p className="text-[11px] text-slate-400 leading-relaxed">{settings.cryptoDepositNote}</p>
                )}

                {activeOrder.status === 'pending' && (
                  <form onSubmit={handleSubmitCryptoTx} className="space-y-3 border-t border-white/[0.06] pt-4">
                    <div>
                      <label className="block text-xs font-medium text-slate-300 mb-1.5">
                        Blockchain TxID / Binance Order ID
                      </label>
                      <input
                        type="text"
                        required
                        value={cryptoTxHash}
                        onChange={(e) => setCryptoTxHash(e.target.value)}
                        placeholder="Paste TxID or Order ID after sending"
                        className="w-full rounded-xl border border-white/[0.09] bg-[#0f1420] px-3.5 py-2.5 font-mono text-xs text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={submittingTx}
                      className="w-full min-h-[44px] rounded-xl bg-sky-600 text-xs font-semibold text-white transition-colors hover:bg-sky-500 disabled:opacity-50"
                    >
                      {submittingTx ? 'Submitting...' : 'Submit for Verification'}
                    </button>
                  </form>
                )}

                {activeOrder.status === 'pending_review' && (
                  <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-3 text-xs text-sky-200 space-y-1">
                    <p className="font-semibold">Submitted for Admin Verification</p>
                    <p className="font-mono break-all text-sky-300">TxID: {activeOrder.txHash}</p>
                    <p className="text-slate-300">Your wallet will be credited once admin confirms the transfer.</p>
                  </div>
                )}

                {activeOrder.status === 'rejected' && activeOrder.adminNote && (
                  <p className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
                    Rejected: {activeOrder.adminNote}
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        {/* ==================== WITHDRAW TAB (MANUAL UPI + CRYPTO USDT) ==================== */}
        {tab === 'withdraw' && (
          <div className="mx-auto max-w-lg rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 sm:p-6 space-y-5">
            <div className="border-b border-white/[0.06] pb-4">
              <h2 className="text-lg font-semibold text-white">Withdrawal Request</h2>
              <p className="mt-1 text-xs text-slate-400">
                Available balance: <span className="font-mono text-white">₹{user.balance.toFixed(2)}</span> · Processed manually by Admin with UTR / TxID proof.
              </p>
            </div>

            {/* Method Switcher */}
            <div className="grid grid-cols-2 gap-1 rounded-xl border border-white/[0.06] bg-[#080b12] p-1">
              <button
                type="button"
                disabled={!settings.upiWithdrawalsEnabled}
                onClick={() => setWdMethod('upi')}
                className={`min-h-[42px] rounded-lg text-xs font-semibold transition-colors disabled:opacity-40 ${
                  wdMethod === 'upi' ? 'bg-[#151c2c] text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                UPI
              </button>
              <button
                type="button"
                disabled={!settings.cryptoWithdrawalsEnabled}
                onClick={() => setWdMethod('crypto')}
                className={`min-h-[42px] rounded-lg text-xs font-semibold transition-colors disabled:opacity-40 ${
                  wdMethod === 'crypto' ? 'bg-[#151c2c] text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Crypto (USDT)
              </button>
            </div>

            {!settings.upiWithdrawalsEnabled && !settings.cryptoWithdrawalsEnabled ? (
              <p className="rounded-xl border border-white/[0.06] bg-[#080b12] p-5 text-center text-sm text-amber-300">
                Withdrawals are temporarily paused by admin. Please check back shortly.
              </p>
            ) : (
              <form onSubmit={handleSubmitWithdrawal} className="space-y-4">
                <div>
                  <label className="block text-xs font-medium text-slate-400 mb-1.5">
                    Amount in INR (₹{minWithdrawal} – ₹{maxWithdrawal.toLocaleString()})
                  </label>
                  <input
                    type="number"
                    required
                    min={minWithdrawal}
                    max={maxWithdrawal}
                    value={wdAmt}
                    onChange={(e) => setWdAmt(e.target.value)}
                    placeholder="500"
                    className="w-full rounded-xl border border-white/[0.09] bg-[#080b12] px-3.5 py-2.5 font-mono tabular-nums text-sm text-white placeholder-slate-500 focus:border-amber-500 focus:outline-none"
                  />
                  {wdMethod === 'crypto' && Number(wdAmt) > 0 && (
                    <p className="mt-1.5 text-xs text-slate-400">
                      Estimated payout:{' '}
                      <span className="font-mono text-emerald-400 font-semibold">
                        {(Number(wdAmt) / Math.max(1, settings.usdtInrRate)).toFixed(2)} USDT
                      </span>{' '}
                      (₹{settings.usdtInrRate}/USDT)
                    </p>
                  )}
                </div>

                {wdMethod === 'upi' ? (
                  <div>
                    <label className="block text-xs font-medium text-slate-400 mb-1.5">UPI ID</label>
                    <input
                      type="text"
                      required
                      value={upiId}
                      onChange={(e) => setUpiId(e.target.value)}
                      placeholder="name@okaxis"
                      className="w-full rounded-xl border border-white/[0.09] bg-[#080b12] px-3.5 py-2.5 font-mono text-sm text-white placeholder-slate-500 focus:border-amber-500 focus:outline-none"
                    />
                  </div>
                ) : (
                  <>
                    <div>
                      <label className="block text-xs font-medium text-slate-400 mb-1.5">Network</label>
                      <select
                        value={cryptoNetwork}
                        onChange={(e) => setCryptoNetwork(e.target.value as CryptoNetwork)}
                        className="w-full rounded-xl border border-white/[0.09] bg-[#080b12] px-3.5 py-2.5 text-sm text-white focus:border-amber-500 focus:outline-none"
                      >
                        <option value="TRC20">TRC20 (Tron USDT)</option>
                        <option value="BEP20">BEP20 (BNB Smart Chain)</option>
                        <option value="Binance Pay">Binance Pay ID</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-400 mb-1.5">
                        {cryptoNetwork === 'Binance Pay' ? 'Binance Pay ID' : `${cryptoNetwork} Wallet Address`}
                      </label>
                      <input
                        type="text"
                        required
                        value={cryptoAddress}
                        onChange={(e) => setCryptoAddress(e.target.value)}
                        placeholder={cryptoNetwork === 'Binance Pay' ? 'e.g. 123456789' : 'Paste USDT wallet address'}
                        className="w-full rounded-xl border border-white/[0.09] bg-[#080b12] px-3.5 py-2.5 font-mono text-sm text-white placeholder-slate-500 focus:border-amber-500 focus:outline-none"
                      />
                    </div>
                  </>
                )}

                <div>
                  <label className="block text-xs font-medium text-slate-400 mb-1.5">
                    {wdMethod === 'crypto' ? 'Account / Label Name' : 'Account Holder Name'}
                  </label>
                  <input
                    type="text"
                    required
                    value={accountHolder}
                    onChange={(e) => setAccountHolder(e.target.value)}
                    placeholder="Your Name"
                    className="w-full rounded-xl border border-white/[0.09] bg-[#080b12] px-3.5 py-2.5 text-sm text-white placeholder-slate-500 focus:border-amber-500 focus:outline-none"
                  />
                </div>

                <button
                  type="submit"
                  disabled={submittingWd}
                  className="w-full min-h-[46px] rounded-xl bg-amber-600 text-sm font-semibold text-white transition-colors hover:bg-amber-500 disabled:opacity-50"
                >
                  {submittingWd
                    ? 'Submitting...'
                    : wdMethod === 'crypto'
                      ? 'Submit Crypto Withdrawal'
                      : 'Submit UPI Withdrawal'}
                </button>
              </form>
            )}

            {withdrawals.length > 0 && (
              <div className="border-t border-white/[0.06] pt-4 space-y-2.5">
                <h3 className="text-xs font-semibold text-slate-300">Recent Requests</h3>
                <div className="divide-y divide-white/[0.05]">
                  {withdrawals.slice(0, 5).map((w) => (
                    <div key={w.id} className="py-2.5 text-xs space-y-1">
                      <div className="flex justify-between gap-2">
                        <span className="font-mono text-white truncate">
                          ₹{w.amount.toFixed(2)} ·{' '}
                          {w.method === 'crypto'
                            ? `${w.cryptoNetwork} ${w.usdtAmount?.toFixed(2) ?? ''} USDT`
                            : w.upiId || 'UPI'}
                        </span>
                        <span
                          className={`font-medium capitalize shrink-0 ${
                            w.status === 'approved'
                              ? 'text-emerald-400'
                              : w.status === 'rejected'
                                ? 'text-rose-400'
                                : 'text-amber-400'
                          }`}
                        >
                          {w.status}
                        </span>
                      </div>
                      <p className="font-mono text-slate-400 break-all">
                        {w.requestCode}
                        {w.method === 'crypto' && w.cryptoAddress ? ` · ${w.cryptoAddress}` : ''}
                        {w.utrNumber ? ` · ${w.method === 'crypto' ? 'TxID' : 'UTR'} ${w.utrNumber}` : ''}
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* ==================== REFER & EARN TAB ==================== */}
        {tab === 'refer' && (() => {
          const refPct = settings.referralBonusPct ?? REFERRAL_WIN_BONUS_PCT;
          const myCode = user.referralCode || '';
          const webInviteUrl = `${window.location.origin}/?ref=${encodeURIComponent(myCode)}`;
          const botInviteUrl = integrations?.telegramBotUsername
            ? `https://t.me/${integrations.telegramBotUsername}?start=ref_${encodeURIComponent(myCode)}`
            : '';
          const exWin = (amt: number) => roundMoney(amt * (refPct / 100));
          return (
            <div className="mx-auto max-w-2xl space-y-5">
              {/* Hero Card */}
              <section className="stage-surface rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 sm:p-6 space-y-5">
                <div className="flex items-start justify-between gap-4 border-b border-white/[0.06] pb-4">
                  <div className="space-y-1">
                    <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-emerald-400">
                      <Gift className="h-3.5 w-3.5" />
                      <span>Refer &amp; Earn</span>
                    </div>
                    <h2 className="text-xl font-bold tracking-tight text-white">
                      Earn {refPct}% on Every Friend&apos;s Win
                    </h2>
                    <p className="text-xs leading-relaxed text-slate-400">
                      Share your invite link. Whenever your friend wins a round, {refPct}% of their winning payout is credited directly to your wallet — zero deduction from your friend.
                    </p>
                  </div>
                </div>

                {/* 3 KPI Tiles */}
                <div className="grid grid-cols-3 gap-2.5">
                  <div className="rounded-xl border border-white/[0.06] bg-[#080b12] p-3.5">
                    <span className="block text-[11px] text-slate-400">Friends</span>
                    <span className="mt-1 block font-mono tabular-nums text-lg font-bold text-white">
                      {user.referralCount ?? referralFriends.length}
                    </span>
                  </div>
                  <div className="rounded-xl border border-white/[0.06] bg-[#080b12] p-3.5">
                    <span className="block text-[11px] text-slate-400">Win Bonus</span>
                    <span className="mt-1 block font-mono tabular-nums text-lg font-bold text-emerald-400">
                      {refPct}%
                    </span>
                  </div>
                  <div className="rounded-xl border border-white/[0.06] bg-[#080b12] p-3.5">
                    <span className="block text-[11px] text-slate-400">Total Earned</span>
                    <span className="mt-1 block font-mono tabular-nums text-lg font-bold text-amber-400">
                      ₹{(user.referralEarnings ?? 0).toFixed(2)}
                    </span>
                  </div>
                </div>

                {/* Dynamic Example Math Strip */}
                <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/[0.06] p-3.5">
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-emerald-400 mb-2">
                    How your {refPct}% bonus works
                  </p>
                  <div className="grid grid-cols-3 gap-2 text-center font-mono tabular-nums text-xs">
                    {[20, 200, 2000].map((winAmt) => (
                      <div key={winAmt} className="rounded-lg bg-[#080b12]/70 px-2 py-2">
                        <span className="block text-[10px] text-slate-400">Friend wins ₹{winAmt.toLocaleString('en-IN')}</span>
                        <span className="mt-0.5 block font-semibold text-emerald-400">
                          +₹{exWin(winAmt).toLocaleString('en-IN')}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Your Referral Code & Links */}
                <div className="space-y-3 border-t border-white/[0.06] pt-4">
                  <div className="space-y-1.5">
                    <span className="block text-xs font-medium text-slate-300">Your Referral Code</span>
                    <div className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.09] bg-[#080b12] px-4 py-3">
                      <code className="font-mono text-base font-bold tracking-widest text-white">
                        {myCode || '—'}
                      </code>
                      <button
                        type="button"
                        disabled={!myCode}
                        onClick={() => void handleCopy(myCode, 'my-ref-code')}
                        className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg bg-emerald-600 px-3 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 shrink-0 disabled:opacity-40"
                      >
                        {copiedId === 'my-ref-code' ? (
                          <>
                            <Check className="h-3.5 w-3.5" /> Copied
                          </>
                        ) : (
                          <>
                            <Copy className="h-3.5 w-3.5" /> Copy Code
                          </>
                        )}
                      </button>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <span className="block text-xs font-medium text-slate-400">Shareable Web Link</span>
                    <div className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.07] bg-[#080b12] px-3.5 py-2.5">
                      <code className="min-w-0 flex-1 truncate font-mono text-xs text-slate-200">
                        {webInviteUrl}
                      </code>
                      <button
                        type="button"
                        onClick={() => void handleCopy(webInviteUrl, 'my-web-link')}
                        className="inline-flex min-h-[32px] items-center gap-1 rounded-lg border border-white/[0.08] bg-[#151c2c] px-2.5 text-xs font-medium text-emerald-400 hover:bg-[#1c2538] shrink-0"
                      >
                        {copiedId === 'my-web-link' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                        <span>{copiedId === 'my-web-link' ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                  </div>

                  {botInviteUrl && (
                    <div className="space-y-1.5">
                      <span className="block text-xs font-medium text-slate-400">Telegram Bot Invite Link</span>
                      <div className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.07] bg-[#080b12] px-3.5 py-2.5">
                        <code className="min-w-0 flex-1 truncate font-mono text-xs text-sky-300">
                          {botInviteUrl}
                        </code>
                        <button
                          type="button"
                          onClick={() => void handleCopy(botInviteUrl, 'my-tg-link')}
                          className="inline-flex min-h-[32px] items-center gap-1 rounded-lg border border-white/[0.08] bg-[#151c2c] px-2.5 text-xs font-medium text-sky-400 hover:bg-[#1c2538] shrink-0"
                        >
                          {copiedId === 'my-tg-link' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                          <span>{copiedId === 'my-tg-link' ? 'Copied' : 'Copy'}</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </section>

              {/* Apply Referrer Code Card */}
              <section className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 space-y-3">
                {user.referredByUserId ? (
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <CheckCircle2 className="h-5 w-5 text-emerald-400 shrink-0" />
                      <div>
                        <p className="text-xs font-semibold text-white">Referral Code Linked</p>
                        <p className="text-[11px] text-slate-400">
                          Referred by{' '}
                          <span className="font-mono text-slate-200">
                            {user.referredByUsername || user.referredByCode || 'Friend'}
                          </span>
                          {user.referredByCode ? ` (${user.referredByCode})` : ''}
                        </p>
                      </div>
                    </div>
                  </div>
                ) : (
                  <form onSubmit={handleApplyReferral} className="space-y-3">
                    <div>
                      <h3 className="text-sm font-semibold text-white">Have a Referral Code?</h3>
                      <p className="mt-0.5 text-xs text-slate-400">
                        Link the friend who invited you (one-time only).
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        maxLength={16}
                        value={applyRefInput}
                        onChange={(e) =>
                          setApplyRefInput(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))
                        }
                        placeholder="Enter friend's code"
                        className="min-w-0 flex-1 rounded-xl border border-white/[0.09] bg-[#080b12] px-3.5 py-2.5 font-mono text-sm uppercase tracking-wider text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
                      />
                      <button
                        type="submit"
                        disabled={applyingRef || !applyRefInput.trim()}
                        className="min-h-[42px] rounded-xl bg-emerald-600 px-4 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 disabled:opacity-45 shrink-0"
                      >
                        {applyingRef ? 'Applying...' : 'Apply'}
                      </button>
                    </div>
                  </form>
                )}
              </section>

              {/* Invited Friends */}
              <section className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 space-y-3">
                <div className="flex items-center justify-between border-b border-white/[0.06] pb-3">
                  <div className="flex items-center gap-2">
                    <Users className="h-4 w-4 text-slate-400" />
                    <h3 className="text-sm font-semibold text-white">Invited Friends</h3>
                  </div>
                  <span className="font-mono tabular-nums text-xs text-slate-400">
                    {referralFriends.length}
                  </span>
                </div>
                {referralFriends.length === 0 ? (
                  <p className="py-5 text-center text-xs text-slate-400">
                    No friends invited yet. Share your code to start earning {refPct}% on every win.
                  </p>
                ) : (
                  <div className="divide-y divide-white/[0.05]">
                    {referralFriends.map((f) => (
                      <div key={f.id} className="flex items-center justify-between gap-3 py-2.5 text-xs">
                        <div className="min-w-0">
                          <p className="font-medium text-white truncate">{f.displayName}</p>
                          <p className="font-mono text-[11px] text-slate-400 truncate">
                            @{f.username} · Won ₹{f.totalWon.toFixed(0)}
                          </p>
                        </div>
                        <div className="text-right shrink-0">
                          <span className="block font-mono tabular-nums font-semibold text-emerald-400">
                            +₹{f.bonusEarnedForYou.toFixed(2)}
                          </span>
                          <span className="text-[10px] text-slate-500">earned</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Recent Referral Earnings */}
              <section className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 space-y-3">
                <div className="flex items-center justify-between border-b border-white/[0.06] pb-3">
                  <h3 className="text-sm font-semibold text-white">Recent Bonus Payouts</h3>
                  <span className="font-mono tabular-nums text-xs text-slate-400">
                    {referralEarnings.length}
                  </span>
                </div>
                {referralEarnings.length === 0 ? (
                  <p className="py-5 text-center text-xs text-slate-400">
                    Bonus credits will appear here automatically whenever your friends win.
                  </p>
                ) : (
                  <div className="divide-y divide-white/[0.05]">
                    {referralEarnings.slice(0, 20).map((e) => (
                      <div key={e.id} className="flex items-center justify-between gap-3 py-2.5 text-xs">
                        <div className="min-w-0">
                          <p className="text-white truncate">
                            <span className="font-medium">{e.referredUsername}</span>{' '}
                            <span className="text-slate-400">won ₹{e.winAmount.toFixed(0)}</span>
                          </p>
                          <p className="font-mono text-[11px] text-slate-500">
                            {e.mode} · #{e.periodId.slice(-6)} · {e.bonusPct}%
                          </p>
                        </div>
                        <span className="font-mono tabular-nums font-semibold text-emerald-400 shrink-0">
                          +₹{e.bonusAmount.toFixed(2)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          );
        })()}

        {/* ==================== HISTORY TAB ==================== */}
        {tab === 'history' && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-1 rounded-xl border border-white/[0.07] bg-[#0f1420] p-1">
                {(['tickets', 'deposits', 'withdrawals'] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setHistoryFilter(f)}
                    className={`min-h-[38px] rounded-lg px-3.5 text-xs font-medium capitalize transition-colors ${
                      historyFilter === f ? 'bg-[#151c2c] text-white' : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {f}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={onSignOut}
                className="text-xs text-slate-400 hover:text-white underline-offset-4 hover:underline"
              >
                Sign out
              </button>
            </div>

            <section className="rounded-2xl border border-white/[0.07] bg-[#0f1420] p-5 overflow-x-auto">
              {historyFilter === 'tickets' && (
                bets.length === 0 ? (
                  <p className="py-8 text-center text-sm text-slate-400">No tickets yet.</p>
                ) : (
                  <div className="divide-y divide-white/[0.05]">
                    {bets.map((b) => (
                      <div key={b.id} className="py-3 space-y-2 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-slate-300">
                            {b.mode} · #{b.periodId.slice(-6)}
                          </span>
                          <span
                            className={`font-mono tabular-nums font-semibold ${
                              b.status === 'pending'
                                ? 'text-amber-400'
                                : b.actualPayout > 0
                                  ? 'text-emerald-400'
                                  : 'text-rose-400'
                            }`}
                          >
                            {b.status === 'pending'
                              ? `Pending · ₹${b.totalStake.toFixed(0)}`
                              : b.actualPayout > 0
                                ? `Won +₹${b.actualPayout.toFixed(0)}${b.fullMatch ? ' (ALL MATCH)' : ''}`
                                : `Lost · -₹${b.totalStake.toFixed(0)}`}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[11px] text-slate-500 mr-1">Picks:</span>
                          {b.picks.map((c, idx) =>
                            c ? (
                              <BallChip
                                key={idx}
                                color={c}
                                size="xs"
                                label={idx + 1}
                                highlight={Boolean(b.matchedIndices?.includes(idx))}
                              />
                            ) : (
                              <span
                                key={idx}
                                className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-white/[0.06] bg-[#080b12] font-mono text-[10px] text-slate-600"
                              >
                                -
                              </span>
                            ),
                          )}
                          {b.winningBalls && (
                            <>
                              <span className="text-[11px] text-slate-500 mx-1">Win:</span>
                              {b.winningBalls.map((c, idx) => (
                                <BallChip key={idx} color={c} size="xs" label={idx + 1} />
                              ))}
                            </>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )
              )}

              {historyFilter === 'deposits' && (
                deposits.length === 0 ? (
                  <p className="py-8 text-center text-sm text-slate-400">No deposits yet.</p>
                ) : (
                  <div className="divide-y divide-white/[0.05]">
                    {deposits.map((d) => (
                      <div key={d.id} className="py-3 text-xs space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-white">
                            {d.orderId} · {d.method === 'crypto' ? 'USDT' : 'UPI'}
                          </span>
                          <span
                            className={`font-medium capitalize ${
                              d.status === 'paid'
                                ? 'text-emerald-400'
                                : d.status === 'expired' || d.status === 'rejected' || d.status === 'failed'
                                  ? 'text-rose-400'
                                  : d.status === 'pending_review'
                                    ? 'text-sky-400'
                                    : 'text-amber-400'
                            }`}
                          >
                            {d.status === 'pending_review' ? 'Pending Review' : d.status}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2 text-slate-400">
                          <span className="font-mono">
                            ₹{d.amount.toFixed(2)}
                            {d.method === 'crypto' && d.usdtAmount ? ` (${d.usdtAmount.toFixed(2)} USDT)` : ''}
                          </span>
                          {(d.txHash || d.payerUtr) && (
                            <span className="font-mono truncate max-w-[190px]">
                              Ref: {d.txHash || d.payerUtr}
                            </span>
                          )}
                        </div>
                        {d.status === 'rejected' && d.adminNote && (
                          <p className="text-rose-300">{d.adminNote}</p>
                        )}
                      </div>
                    ))}
                  </div>
                )
              )}

              {historyFilter === 'withdrawals' && (
                withdrawals.length === 0 ? (
                  <p className="py-8 text-center text-sm text-slate-400">No withdrawals yet.</p>
                ) : (
                  <div className="divide-y divide-white/[0.05]">
                    {withdrawals.map((w) => (
                      <div key={w.id} className="py-3 text-xs space-y-1">
                        <div className="flex justify-between gap-2">
                          <span className="font-mono text-white">
                            {w.requestCode} · ₹{w.amount.toFixed(2)} ({w.method === 'crypto' ? 'USDT' : 'UPI'})
                          </span>
                          <span
                            className={`font-medium capitalize ${
                              w.status === 'approved'
                                ? 'text-emerald-400'
                                : w.status === 'rejected'
                                  ? 'text-rose-400'
                                  : 'text-amber-400'
                            }`}
                          >
                            {w.status}
                          </span>
                        </div>
                        <p className="font-mono text-slate-400 break-all">
                          {w.method === 'crypto'
                            ? `${w.cryptoNetwork} · ${w.cryptoAddress} (${w.usdtAmount?.toFixed(2) ?? '—'} USDT)`
                            : w.upiId || 'UPI'}
                          {w.utrNumber ? ` · ${w.method === 'crypto' ? 'TxID' : 'UTR'} ${w.utrNumber}` : ''}
                        </p>
                      </div>
                    ))}
                  </div>
                )
              )}
            </section>
          </div>
        )}
      </main>

      {/* Bottom Mini App Navigation (No Admin Link on /) */}
      <nav className="fixed bottom-0 left-0 right-0 z-30 border-t border-white/[0.07] bg-[#080b12]/92 backdrop-blur-md">
        <div className="mx-auto grid h-[60px] max-w-5xl grid-cols-5">
          {(
            [
              { id: 'play', label: 'Play', icon: LayoutGrid },
              { id: 'deposit', label: 'Deposit', icon: QrCode },
              { id: 'withdraw', label: 'Withdraw', icon: Wallet },
              { id: 'refer', label: 'Refer', icon: Gift },
              { id: 'history', label: 'History', icon: History },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`relative flex flex-col items-center justify-center gap-1 text-[11px] font-medium transition-colors ${
                  active ? 'text-emerald-400' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {active && (
                  <span
                    aria-hidden="true"
                    className="absolute top-0 h-[2px] w-10 rounded-full bg-emerald-400"
                  />
                )}
                <Icon className="h-[18px] w-[18px]" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
