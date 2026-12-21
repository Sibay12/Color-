import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AdminPage } from './components/AdminPage.tsx';
import { MiniApp } from './components/MiniApp.tsx';
import {
  api,
  getUserToken,
  PublicIntegrations,
  PublicRoundMap,
  setUserToken,
} from './lib/api.ts';
import type {
  AppSettings,
  BetRecord,
  DepositOrder,
  GameMode,
  ReferralEarningRecord,
  ReferralFriendSummary,
  RoundRecord,
  UserPublic,
  WithdrawalRequest,
} from './shared/types.ts';

interface Toast {
  id: number;
  message: string;
  tone: 'success' | 'error' | 'info';
}

declare global {
  interface Window {
    Telegram?: {
      WebApp?: {
        ready: () => void;
        expand: () => void;
        initData?: string;
        initDataUnsafe?: {
          start_param?: string;
        };
      };
    };
  }
}

function readInitialReferralCode(): string {
  try {
    const params = new URLSearchParams(window.location.search);
    const fromUrl = params.get('ref')?.trim();
    if (fromUrl) {
      return fromUrl.replace(/^ref_/i, '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16);
    }
    const startParam = window.Telegram?.WebApp?.initDataUnsafe?.start_param?.trim();
    if (startParam) {
      return startParam.replace(/^ref_/i, '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16);
    }
  } catch {
    // Ignore parse errors
  }
  return '';
}

const DEFAULT_ROUNDS: PublicRoundMap = {
  '30s': {
    mode: '30s',
    periodId: '—',
    durationSec: 30,
    slotCount: 4,
    startedAtMs: 0,
    endsAtMs: 0,
    remainingSec: 30,
    status: 'open',
  },
  '1m': {
    mode: '1m',
    periodId: '—',
    durationSec: 60,
    slotCount: 5,
    startedAtMs: 0,
    endsAtMs: 0,
    remainingSec: 60,
    status: 'open',
  },
  '2m': {
    mode: '2m',
    periodId: '—',
    durationSec: 120,
    slotCount: 6,
    startedAtMs: 0,
    endsAtMs: 0,
    remainingSec: 120,
    status: 'open',
  },
};

export default function App() {
  const isAdminRoute = window.location.pathname.replace(/\/+$/, '') === '/admin' ||
    window.location.pathname.startsWith('/admin/');

  const [rounds, setRounds] = useState<PublicRoundMap>(DEFAULT_ROUNDS);
  const [allHistory, setAllHistory] = useState<Record<GameMode, RoundRecord[]>>({
    '30s': [],
    '1m': [],
    '2m': [],
  });
  const [integrations, setIntegrations] = useState<PublicIntegrations | null>(null);

  const [user, setUser] = useState<UserPublic | null>(null);
  const [bets, setBets] = useState<BetRecord[]>([]);
  const [deposits, setDeposits] = useState<DepositOrder[]>([]);
  const [withdrawals, setWithdrawals] = useState<WithdrawalRequest[]>([]);
  const [referralFriends, setReferralFriends] = useState<ReferralFriendSummary[]>([]);
  const [referralEarnings, setReferralEarnings] = useState<ReferralEarningRecord[]>([]);
  const [initialReferralCode] = useState<string>(() => readInitialReferralCode());
  const [tgAuthPending, setTgAuthPending] = useState(false);

  const [adminRefreshSignal, setAdminRefreshSignal] = useState(0);
  const [toasts, setToasts] = useState<Toast[]>([]);

  const userRef = useRef<UserPublic | null>(null);
  userRef.current = user;

  const pushToast = useCallback((message: string, tone: Toast['tone'] = 'info') => {
    const id = Date.now() + Math.floor(Math.random() * 1000);
    setToasts((prev) => [...prev.slice(-2), { id, message, tone }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 3800);
  }, []);

  const refreshMe = useCallback(async () => {
    if (!getUserToken()) return;
    try {
      const me = await api.getMe();
      setUser(me.user);
      setBets(me.bets);
      setDeposits(me.deposits);
      setWithdrawals(me.withdrawals);
      setReferralFriends(me.referralFriends || []);
      setReferralEarnings(me.referralEarnings || []);
    } catch {
      setUserToken(null);
      setUser(null);
      setReferralFriends([]);
      setReferralEarnings([]);
    }
  }, []);

  const refreshState = useCallback(async () => {
    try {
      const [state, integ] = await Promise.all([
        api.getState(),
        api.getPublicIntegrations(),
      ]);
      setRounds(state.rounds);
      setAllHistory(state.allRecentRounds);
      setIntegrations(integ);
    } catch {
      // Retry happens over WebSocket
    }
  }, []);

  useEffect(() => {
    void refreshState();
  }, [refreshState]);

  // Automatic Telegram Mini App login on /
  useEffect(() => {
    if (isAdminRoute) return;
    const tg = window.Telegram?.WebApp;
    if (!tg) return;
    try {
      tg.ready();
      tg.expand();
      if (tg.initData && tg.initData.length > 10 && !getUserToken()) {
        setTgAuthPending(true);
        const refFromTg = tg.initDataUnsafe?.start_param
          ? tg.initDataUnsafe.start_param.replace(/^ref_/i, '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16)
          : '';
        const refToSend = initialReferralCode || refFromTg || undefined;
        void api
          .loginTelegram(tg.initData, refToSend)
          .then(async (res) => {
            setUserToken(res.token);
            setUser(res.user);
            await refreshMe();
          })
          .catch(() => {
            // Fall back to regular Mini App sign-in if bot token isn't configured yet
          })
          .finally(() => {
            setTgAuthPending(false);
          });
      }
    } catch {
      setTgAuthPending(false);
    }
  }, [isAdminRoute, refreshMe, initialReferralCode]);

  // Real-time WebSocket stream for live timers, results, deposits, withdrawals, and admin matrix
  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let closed = false;

    const connect = () => {
      if (closed) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${protocol}//${window.location.host}/ws`);

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data as string) as {
            event: string;
            payload: unknown;
          };

          if (msg.event === 'init') {
            const p = msg.payload as { rounds: PublicRoundMap };
            setRounds(p.rounds);
          } else if (msg.event === 'rounds:tick') {
            setRounds(msg.payload as PublicRoundMap);
          } else if (msg.event === 'round:settled') {
            const p = msg.payload as {
              mode: GameMode;
              round: RoundRecord;
              nextRound: PublicRoundMap[GameMode];
              affectedUserIds?: string[];
            };
            setRounds((prev) => ({ ...prev, [p.mode]: p.nextRound }));
            setAllHistory((prev) => ({
              ...prev,
              [p.mode]: [p.round, ...prev[p.mode].filter((r) => r.id !== p.round.id)].slice(0, 25),
            }));
            setAdminRefreshSignal((s) => s + 1);

            const meId = userRef.current?.id;
            if (meId && !isAdminRoute && p.affectedUserIds?.includes(meId)) {
              pushToast(
                `Round ${p.mode} #${p.round.periodId.slice(-5)} settled — checking your ticket.`,
                'info',
              );
              void refreshMe();
            }
          } else if (msg.event === 'wallet:updated') {
            const p = msg.payload as { userId: string; balance: number };
            if (userRef.current?.id === p.userId) {
              setUser((prev) => (prev ? { ...prev, balance: p.balance } : prev));
            }
            if (isAdminRoute) setAdminRefreshSignal((s) => s + 1);
          } else if (msg.event === 'referral:earned') {
            const p = msg.payload as {
              referrerId: string;
              referredUsername: string;
              bonusAmount: number;
              bonusPct: number;
            };
            if (userRef.current?.id === p.referrerId) {
              pushToast(
                `Referral bonus +₹${p.bonusAmount.toFixed(2)} (${p.bonusPct}% from ${p.referredUsername}'s win!)`,
                'success',
              );
              void refreshMe();
            }
            if (isAdminRoute) setAdminRefreshSignal((s) => s + 1);
          } else if (msg.event === 'deposit:paid') {
            const p = msg.payload as {
              order: { orderId: string; userId: string; method?: string; amount?: number };
            };
            if (userRef.current?.id === p.order.userId) {
              pushToast(
                p.order.method === 'crypto'
                  ? `Binance USDT deposit approved: +₹${(p.order.amount ?? 0).toFixed(2)}`
                  : `TaknaPay deposit credited: +₹${(p.order.amount ?? 0).toFixed(2)}`,
                'success',
              );
              void refreshMe();
            }
            if (isAdminRoute) setAdminRefreshSignal((s) => s + 1);
          } else if (msg.event === 'deposit:crypto_submitted') {
            const p = msg.payload as { orderId: string; userId: string };
            if (userRef.current?.id === p.userId) {
              void refreshMe();
            }
            if (isAdminRoute) {
              pushToast(`New Binance USDT deposit awaiting verification (${p.orderId})`, 'info');
              setAdminRefreshSignal((s) => s + 1);
            }
          } else if (msg.event === 'deposit:rejected') {
            const p = msg.payload as { orderId: string; userId: string; adminNote?: string };
            if (userRef.current?.id === p.userId) {
              pushToast(`Deposit ${p.orderId} rejected: ${p.adminNote || 'Check details'}`, 'error');
              void refreshMe();
            }
            if (isAdminRoute) setAdminRefreshSignal((s) => s + 1);
          } else if (msg.event === 'settings:updated') {
            const nextSettings = msg.payload as AppSettings;
            setIntegrations((prev) => (prev ? { ...prev, settings: nextSettings } : prev));
            if (isAdminRoute) setAdminRefreshSignal((s) => s + 1);
          } else if (msg.event === 'withdrawal:created') {
            if (isAdminRoute) {
              pushToast('New withdrawal request received!', 'info');
              setAdminRefreshSignal((s) => s + 1);
            }
          } else if (msg.event === 'withdrawal:resolved') {
            const wd = msg.payload as WithdrawalRequest;
            if (userRef.current?.id === wd.userId) {
              pushToast(
                wd.status === 'approved'
                  ? `Withdrawal approved! Ref: ${wd.utrNumber}`
                  : `Withdrawal ${wd.requestCode} rejected and refunded`,
                wd.status === 'approved' ? 'success' : 'info',
              );
              void refreshMe();
            }
            if (isAdminRoute) setAdminRefreshSignal((s) => s + 1);
          } else if (msg.event === 'user:blocked') {
            const p = msg.payload as { userId: string; blocked: boolean; reason?: string };
            if (userRef.current?.id === p.userId && p.blocked) {
              setUserToken(null);
              setUser(null);
              setBets([]);
              setDeposits([]);
              setWithdrawals([]);
              setReferralFriends([]);
              setReferralEarnings([]);
              pushToast(
                `Your account was blocked${p.reason ? `: ${p.reason}` : '.'}`,
                'error',
              );
            }
            if (isAdminRoute) setAdminRefreshSignal((s) => s + 1);
          } else if (msg.event === 'ip:blocked' || msg.event === 'ip:unblocked') {
            if (isAdminRoute) setAdminRefreshSignal((s) => s + 1);
          } else if (msg.event === 'bet:placed') {
            if (isAdminRoute) setAdminRefreshSignal((s) => s + 1);
          }
        } catch {
          // Ignore malformed frames
        }
      };

      ws.onclose = () => {
        if (!closed) reconnectTimer = setTimeout(connect, 2500);
      };
    };

    connect();
    return () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [isAdminRoute, refreshMe, pushToast]);

  const handleAuthenticated = async (token: string, authedUser: UserPublic) => {
    setUserToken(token);
    setUser(authedUser);
    await refreshMe();
    pushToast(`Welcome, ${authedUser.displayName}`, 'success');
  };

  const handleSignOut = () => {
    setUserToken(null);
    setUser(null);
    setBets([]);
    setDeposits([]);
    setWithdrawals([]);
    setReferralFriends([]);
    setReferralEarnings([]);
    pushToast('Signed out', 'info');
  };

  return (
    <>
      {isAdminRoute ? (
        <AdminPage refreshSignal={adminRefreshSignal} onToast={pushToast} />
      ) : (
        <MiniApp
          rounds={rounds}
          allHistory={allHistory}
          integrations={integrations}
          user={user}
          bets={bets}
          deposits={deposits}
          withdrawals={withdrawals}
          referralFriends={referralFriends}
          referralEarnings={referralEarnings}
          initialReferralCode={initialReferralCode}
          tgAuthPending={tgAuthPending}
          onAuthenticated={handleAuthenticated}
          onUserUpdated={(updated) => setUser(updated)}
          onBetPlaced={(bet, balance, totalWagered) => {
            setBets((prev) => [bet, ...prev]);
            setUser((prev) => (prev ? { ...prev, balance, totalWagered } : prev));
          }}
          onDepositCreated={(order) => setDeposits((prev) => [order, ...prev])}
          onWithdrawalCreated={(wd, newBalance) => {
            setWithdrawals((prev) => [wd, ...prev]);
            setUser((prev) => (prev ? { ...prev, balance: newBalance } : prev));
            void refreshMe();
          }}
          onRefreshMe={refreshMe}
          onToast={pushToast}
          onSignOut={handleSignOut}
        />
      )}

      {/* Non-blocking Toasts */}
      <div className="pointer-events-none fixed bottom-20 right-4 z-50 flex flex-col gap-2 md:bottom-6 md:right-6">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className={`rounded-xl border px-4 py-2.5 text-xs font-medium shadow-2xl backdrop-blur-md ${
              toast.tone === 'success'
                ? 'border-emerald-500/35 bg-[#0c1d16]/95 text-emerald-200'
                : toast.tone === 'error'
                  ? 'border-rose-500/35 bg-[#200e13]/95 text-rose-200'
                  : 'border-white/[0.1] bg-[#151c2c]/95 text-slate-100'
            }`}
          >
            {toast.message}
          </div>
        ))}
      </div>
    </>
  );
}
