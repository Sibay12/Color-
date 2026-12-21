import crypto from 'node:crypto';
import {
  ActiveRoundState,
  AdminRiskTelemetry,
  AdminRoundExposure,
  AutoRiskSettings,
  BallColor,
  BetRecord,
  DEFAULT_STAKE_WIN_CHANCE_PCT,
  evaluatePositionTicket,
  GAME_MODES,
  GameMode,
  LOCK_SECONDS,
  REFERRAL_WIN_BONUS_PCT,
  ReferralEarningRecord,
  ROOM_CONFIGS,
  roundMoney,
  RoundRecord,
  SlotColorExposure,
} from '../shared/types.ts';
import { expireOldDeposits } from './paymentGateway.ts';
import { drawRandomBalls, store } from './store.ts';

interface EvaluatedCandidate {
  balls: BallColor[];
  totalPayout: number;
  winningUsers: number;
  winningColors: number;
  winningMatchSlots: number;
  winningTiers: number[];
  maxWinningTier: number;
  highStakePayout: number;
  weightedRisk: number;
}

export type EngineEventListener = (event: string, payload: unknown) => void;

export class GameEngine {
  private rounds: Record<GameMode, ActiveRoundState>;
  private timer: NodeJS.Timeout | null = null;
  private listener: EngineEventListener | null = null;
  private settlingModes = new Set<GameMode>();

  constructor() {
    const now = Date.now();
    this.rounds = {
      '30s': this.createInitialRound('30s', now),
      '1m': this.createInitialRound('1m', now),
      '2m': this.createInitialRound('2m', now),
    };
  }

  private createInitialRound(mode: GameMode, nowMs: number): ActiveRoundState {
    const cfg = ROOM_CONFIGS[mode];
    const periodId = store.read((db) => {
      const code = mode === '30s' ? '01' : mode === '1m' ? '02' : '03';
      const y = new Date(nowMs).getUTCFullYear();
      const m = String(new Date(nowMs).getUTCMonth() + 1).padStart(2, '0');
      const d = String(new Date(nowMs).getUTCDate()).padStart(2, '0');
      const seq = (db.periodCounters[mode] || 1013) + 1;
      db.periodCounters[mode] = seq;
      return `${y}${m}${d}${code}${String(seq).padStart(4, '0')}`;
    });

    const override = store.read((db) => db.nextRoundOverrides[mode]);
    return {
      mode,
      periodId,
      durationSec: cfg.durationSec,
      slotCount: cfg.slotCount,
      startedAtMs: nowMs,
      endsAtMs: nowMs + cfg.durationSec * 1000,
      remainingSec: cfg.durationSec,
      status: 'open',
      overrideBalls: override?.mode === 'admin' ? override.balls : null,
      overrideMode: override?.mode || 'rng',
    };
  }

  public start(listener: EngineEventListener): void {
    this.listener = listener;
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => {
      void this.tick();
    }, 1000);
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public getPublicRoundStates(): Record<
    GameMode,
    Omit<ActiveRoundState, 'overrideBalls' | 'overrideMode'>
  > {
    const out = {} as Record<
      GameMode,
      Omit<ActiveRoundState, 'overrideBalls' | 'overrideMode'>
    >;
    for (const mode of GAME_MODES) {
      const { overrideBalls: _b, overrideMode: _m, ...pub } = this.rounds[mode];
      out[mode] = pub;
    }
    return out;
  }

  public getAdminRoundStates(): Record<GameMode, ActiveRoundState> {
    return {
      '30s': { ...this.rounds['30s'] },
      '1m': { ...this.rounds['1m'] },
      '2m': { ...this.rounds['2m'] },
    };
  }

  public getRoundState(mode: GameMode): ActiveRoundState {
    return this.rounds[mode];
  }

  /**
   * Admin sets winning sequence:
   *  - 'admin': exact ordered colours chosen for slots 1..N
   *  - 'smart': automatically picks the colour per slot with the lowest total stake (least payout)
   *  - 'rng': clears override and uses cryptographic RNG
   */
  public async setOverride(
    mode: GameMode,
    overrideMode: 'rng' | 'admin' | 'smart',
    balls: BallColor[] | null,
  ): Promise<void> {
    const cfg = ROOM_CONFIGS[mode];
    const cleanBalls =
      overrideMode === 'admin' && Array.isArray(balls) && balls.length === cfg.slotCount
        ? balls
        : null;

    await store.transact((db) => {
      if (overrideMode === 'rng') {
        delete db.nextRoundOverrides[mode];
      } else {
        db.nextRoundOverrides[mode] = {
          mode: overrideMode,
          balls: cleanBalls,
        };
      }
      db.auditLogs.push({
        id: crypto.randomUUID(),
        actor: 'admin',
        action: 'round_winner_mode',
        target: `${mode}:${this.rounds[mode].periodId}`,
        detail:
          overrideMode === 'rng'
            ? 'Reset to fair cryptographic RNG'
            : overrideMode === 'smart'
              ? 'Enabled Auto Smart (least payout)'
              : `Locked winning balls: ${(cleanBalls || []).join(', ')}`,
        createdAt: new Date().toISOString(),
      });
    });

    this.rounds[mode].overrideMode = overrideMode;
    this.rounds[mode].overrideBalls = cleanBalls;
  }

  public computeSmartBalls(mode: GameMode): BallColor[] {
    const exp = this.getExposure(mode);
    const chosen: BallColor[] = [];
    for (const slot of exp.slots) {
      let minStake = Infinity;
      let candidates: BallColor[] = [];
      for (const color of exp.colors) {
        const s = slot.totals[color]?.stake ?? 0;
        if (s < minStake) {
          minStake = s;
          candidates = [color];
        } else if (s === minStake) {
          candidates.push(color);
        }
      }
      chosen.push(candidates[crypto.randomInt(0, candidates.length)]);
    }
    return chosen;
  }

  public estimatePayout(mode: GameMode, candidateBalls: BallColor[]): {
    totalStake: number;
    estimatedPayout: number;
    projectedProfit: number;
  } {
    const active = this.rounds[mode];
    const pendingBets = store.read((db) =>
      db.bets.filter((b) => b.mode === mode && b.periodId === active.periodId && b.status === 'pending'),
    );
    let totalStake = 0;
    let estimatedPayout = 0;
    for (const bet of pendingBets) {
      totalStake += bet.totalStake;
      const result = evaluatePositionTicket(bet.picks, candidateBalls, bet.stakePerSlot, mode);
      estimatedPayout += result.payout;
    }
    return {
      totalStake: roundMoney(totalStake),
      estimatedPayout: roundMoney(estimatedPayout),
      projectedProfit: roundMoney(totalStake - estimatedPayout),
    };
  }

  public getRiskTelemetry(): AdminRiskTelemetry {
    return store.read((db) => {
      const settled = db.bets.filter((b) => b.status === 'won' || b.status === 'lost').slice(-300);
      const total = settled.length;
      const wins = settled.filter((b) => b.status === 'won').length;
      const volume = settled.reduce((acc, b) => acc + b.totalStake, 0);
      const payout = settled.reduce((acc, b) => acc + b.actualPayout, 0);
      return {
        recentTotalTickets: total,
        recentWinningTickets: wins,
        actualWinRatePct: total > 0 ? roundMoney((wins / total) * 100) : 0,
        recentVolume: roundMoney(volume),
        recentPayout: roundMoney(payout),
        telegramOnlyLogin: process.env.TELEGRAM_ONLY_LOGIN === 'true',
      };
    });
  }

  private generateCandidateSequences(
    mode: GameMode,
    pendingBets: BetRecord[],
  ): BallColor[][] {
    const cfg = ROOM_CONFIGS[mode];
    const colors = cfg.colors;
    const slotCount = cfg.slotCount;
    const seen = new Set<string>();
    const list: BallColor[][] = [];

    const add = (seq: BallColor[]) => {
      const key = seq.join(',');
      if (!seen.has(key)) {
        seen.add(key);
        list.push(seq);
      }
    };

    // For 30s (4^4 = 256) and 1m (5^5 = 3125), evaluate ALL possible outcomes exactly on server
    const totalSpace = Math.pow(colors.length, slotCount);
    if (totalSpace <= 3200) {
      const buf: BallColor[] = new Array(slotCount);
      const walk = (idx: number) => {
        if (idx === slotCount) {
          add([...buf]);
          return;
        }
        for (const c of colors) {
          buf[idx] = c;
          walk(idx + 1);
        }
      };
      walk(0);
      return list;
    }

    // For 2m (6^6 = 46,656), build targeted lowest-exposure candidates + dense random sample
    const slotStakes: Array<Record<BallColor, number>> = Array.from({ length: slotCount }, () => {
      const map = {} as Record<BallColor, number>;
      for (const c of colors) map[c] = 0;
      return map;
    });
    for (const bet of pendingBets) {
      for (let i = 0; i < slotCount; i += 1) {
        const p = bet.picks[i];
        if (p) slotStakes[i][p] += bet.stakePerSlot;
      }
    }

    // Sorted least-to-most staked colours per slot
    const rankedBySlot = slotStakes.map((m) =>
      [...colors].sort((a, b) => m[a] - m[b] || crypto.randomInt(-1, 2)),
    );

    // Exhaust all combinations of the top-3 least-staked colours per slot (3^6 = 729)
    const buf: BallColor[] = new Array(slotCount);
    const walkTop = (idx: number) => {
      if (idx === slotCount) {
        add([...buf]);
        return;
      }
      const choices = rankedBySlot[idx].slice(0, 3);
      for (const c of choices) {
        buf[idx] = c;
        walkTop(idx + 1);
      }
    };
    walkTop(0);

    // Always include solid single-colour & random variations
    for (const c of colors) {
      add(Array.from({ length: slotCount }, () => c));
    }
    for (let i = 0; i < 650; i += 1) {
      add(drawRandomBalls(mode));
    }
    return list;
  }

  private evaluateCandidate(
    mode: GameMode,
    candidateBalls: BallColor[],
    pendingBets: BetRecord[],
    highStakeThreshold: number,
  ): EvaluatedCandidate {
    const cfg = ROOM_CONFIGS[mode];
    let totalPayout = 0;
    let highStakePayout = 0;
    let weightedRisk = 0;
    const winningUserSet = new Set<string>();
    const matchedColorSet = new Set<BallColor>();
    const winningTierSet = new Set<number>();
    let winningMatchSlots = 0;
    let maxWinningTier = 0;

    for (const bet of pendingBets) {
      const res = evaluatePositionTicket(bet.picks, candidateBalls, bet.stakePerSlot, mode);
      if (res.payout > 0) {
        totalPayout += res.payout;
        winningMatchSlots += res.matchCount;
        winningUserSet.add(bet.userId);
        const tierKey = Math.round(bet.stakePerSlot);
        winningTierSet.add(tierKey);
        if (tierKey > maxWinningTier) maxWinningTier = tierKey;

        const isHighStake = bet.stakePerSlot >= highStakeThreshold || bet.totalStake >= highStakeThreshold;
        if (isHighStake) {
          highStakePayout += res.payout;
        }
        // Bigger bets carry steeper weight so larger amounts have lower winning chance
        const sizeFactor = Math.max(1, bet.stakePerSlot / Math.max(1, cfg.minStakePerSlot));
        weightedRisk += res.payout * Math.pow(sizeFactor, 0.7);

        for (const slotIdx of res.matchedIndices) {
          const picked = bet.picks[slotIdx];
          if (picked) matchedColorSet.add(picked);
        }
      }
    }

    return {
      balls: candidateBalls,
      totalPayout: roundMoney(totalPayout),
      winningUsers: winningUserSet.size,
      winningColors: matchedColorSet.size,
      winningMatchSlots,
      winningTiers: Array.from(winningTierSet),
      maxWinningTier,
      highStakePayout: roundMoney(highStakePayout),
      weightedRisk: roundMoney(weightedRisk),
    };
  }

  private pickRandomFrom<T>(arr: T[]): T {
    return arr[crypto.randomInt(0, arr.length)];
  }

  /**
   * Server-only Auto Hard Risk & Bankroll Engine.
   * Evaluates all pending bets, house reserve balance, bet sizes, and target win rate.
   * Runs strictly inside the settlement transaction — never exposed to the client.
   */
  private computeAutoRiskOutcome(
    mode: GameMode,
    pendingBets: BetRecord[],
    risk: AutoRiskSettings,
  ): { balls: BallColor[]; source: 'rng' | 'smart' | 'auto_hard' } {
    if (pendingBets.length === 0) {
      return { balls: drawRandomBalls(mode), source: 'rng' };
    }

    if (risk.difficulty === 'fair_rng') {
      return { balls: drawRandomBalls(mode), source: 'rng' };
    }

    const candidates = this.generateCandidateSequences(mode, pendingBets);
    const evaluated = candidates.map((balls) =>
      this.evaluateCandidate(mode, balls, pendingBets, risk.highStakeThreshold),
    );

    const totalPool = roundMoney(pendingBets.reduce((acc, b) => acc + b.totalStake, 0));
    const uniqueUsers = new Set(pendingBets.map((b) => b.userId)).size;
    const reserve = Math.max(0, Number(risk.houseReserveBalance) || 0);

    // Absolute affordability ceiling: server never commits to pay more than pool + reserve
    const hardAffordabilityCap = roundMoney(totalPool + reserve);
    // Operational round budget based on admin maxPayoutPoolPct + controlled reserve usage
    const poolSlice = totalPool * (Math.min(100, Math.max(0, risk.maxPayoutPoolPct)) / 100);
    const reserveSlice = Math.min(reserve, totalPool * 0.45);
    const roundBudget = roundMoney(Math.min(hardAffordabilityCap, poolSlice + reserveSlice));

    // Classic lowest-payout mode
    if (risk.difficulty === 'smart_low') {
      let minPayout = Infinity;
      let best: EvaluatedCandidate[] = [];
      for (const c of evaluated) {
        if (c.totalPayout < minPayout) {
          minPayout = c.totalPayout;
          best = [c];
        } else if (c.totalPayout === minPayout) {
          best.push(c);
        }
      }
      return { balls: this.pickRandomFrom(best).balls, source: 'smart' };
    }

    // Per-tier winning chance lookup (server-only): ₹10 -> 25% ... ₹1000 -> 5%
    const getTierChancePct = (tier: number): number => {
      const key = String(Math.round(tier));
      const configured = risk.stakeTierWinChancePct?.[key];
      const fallback = DEFAULT_STAKE_WIN_CHANCE_PCT[key];
      const rawPct =
        typeof configured === 'number' && Number.isFinite(configured)
          ? configured
          : typeof fallback === 'number'
            ? fallback
            : Math.min(risk.targetWinRatePct, 5);

      const scaled =
        risk.difficulty === 'ultra_hard'
          ? rawPct * 0.4
          : risk.difficulty === 'very_hard'
            ? rawPct * 0.7
            : rawPct;
      return Math.max(0, Math.min(100, scaled));
    };

    const maxAllowedColors = Math.max(1, Math.round(risk.maxWinningColorsPerRound || 1));
    const configuredMaxWinners = Math.max(0, Math.round(risk.maxWinnersPerRound));

    // Roll win eligibility independently for each fixed stake tier present in this round
    const presentTiers = Array.from(new Set(pendingBets.map((b) => Math.round(b.stakePerSlot))));
    const tierAllowedToWin = new Map<number, boolean>();
    for (const tier of presentTiers) {
      const chance = getTierChancePct(tier);
      const roll = crypto.randomInt(0, 10000) / 100; // 0.00 .. 99.99
      tierAllowedToWin.set(tier, configuredMaxWinners > 0 && roll < chance);
    }

    const zeroWinCandidates = evaluated.filter((c) => c.totalPayout === 0);

    // Filter winning candidates where EVERY winning bet's stake tier passed its own chance roll
    const eligibleWins = evaluated.filter((c) => {
      if (c.totalPayout <= 0) return false;
      if (c.winningUsers > Math.max(1, configuredMaxWinners)) return false;
      if (c.winningColors > maxAllowedColors) return false;
      if (!c.winningTiers.every((t) => tierAllowedToWin.get(t) === true)) return false;

      // High-stake tiers (>= ₹300) must also respect house bankroll affordability ceiling
      if (c.maxWinningTier >= 300 && reserve > 0 && c.totalPayout > hardAffordabilityCap) {
        return false;
      }
      return true;
    });

    if (eligibleWins.length > 0) {
      // Favor a single matched colour / single matched slot so payouts stay tightly controlled (e.g. 1 match = 2x)
      eligibleWins.sort(
        (a, b) =>
          a.winningMatchSlots - b.winningMatchSlots ||
          a.maxWinningTier - b.maxWinningTier ||
          a.winningColors - b.winningColors ||
          a.weightedRisk - b.weightedRisk ||
          a.totalPayout - b.totalPayout,
      );
      const bestMatches = eligibleWins[0].winningMatchSlots;
      const bestTier = eligibleWins[0].maxWinningTier;
      const tightSlice = eligibleWins.filter(
        (c) => c.winningMatchSlots === bestMatches && c.maxWinningTier === bestTier,
      );
      return { balls: this.pickRandomFrom(tightSlice).balls, source: 'auto_hard' };
    }

    // Default path (e.g. 75% for ₹10, 85% for ₹100, 95% for ₹1000): pick zero-match outcome
    if (zeroWinCandidates.length > 0) {
      return { balls: this.pickRandomFrom(zeroWinCandidates).balls, source: 'auto_hard' };
    }

    // If every sequence hits at least one ticket (dense crowd), choose safest lowest-exposure outcome
    const poolSort = [...evaluated].sort((a, b) => {
      if (a.totalPayout <= roundBudget && b.totalPayout > roundBudget) return -1;
      if (b.totalPayout <= roundBudget && a.totalPayout > roundBudget) return 1;
      const aColorOk = a.winningColors <= maxAllowedColors ? 0 : 1;
      const bColorOk = b.winningColors <= maxAllowedColors ? 0 : 1;
      if (aColorOk !== bColorOk) return aColorOk - bColorOk;
      if (a.highStakePayout !== b.highStakePayout) return a.highStakePayout - b.highStakePayout;
      if (a.winningUsers !== b.winningUsers) return a.winningUsers - b.winningUsers;
      if (a.weightedRisk !== b.weightedRisk) return a.weightedRisk - b.weightedRisk;
      return a.totalPayout - b.totalPayout;
    });

    const bestScore = poolSort[0];
    const tied = poolSort.filter(
      (c) =>
        c.winningColors === bestScore.winningColors &&
        c.highStakePayout === bestScore.highStakePayout &&
        c.winningUsers === bestScore.winningUsers &&
        c.totalPayout === bestScore.totalPayout,
    );
    return { balls: this.pickRandomFrom(tied).balls, source: 'auto_hard' };
  }

  public getExposure(mode: GameMode): AdminRoundExposure {
    const cfg = ROOM_CONFIGS[mode];
    const active = this.rounds[mode];
    const pendingBets = store.read((db) =>
      db.bets.filter((b) => b.mode === mode && b.periodId === active.periodId && b.status === 'pending'),
    );

    const makeColorMap = () => {
      const m = {} as Record<BallColor, { count: number; stake: number }>;
      for (const c of cfg.colors) {
        m[c] = { count: 0, stake: 0 };
      }
      return m;
    };

    const slots: SlotColorExposure[] = Array.from({ length: cfg.slotCount }, (_, i) => ({
      slotIndex: i,
      totals: makeColorMap(),
      totalStake: 0,
      totalPicks: 0,
    }));

    const byColorTotal = makeColorMap();
    let totalStake = 0;

    for (const bet of pendingBets) {
      totalStake += bet.totalStake;
      for (let i = 0; i < cfg.slotCount; i += 1) {
        const picked = bet.picks[i];
        if (picked && slots[i].totals[picked]) {
          slots[i].totals[picked].count += 1;
          slots[i].totals[picked].stake = roundMoney(
            slots[i].totals[picked].stake + bet.stakePerSlot,
          );
          slots[i].totalStake = roundMoney(slots[i].totalStake + bet.stakePerSlot);
          slots[i].totalPicks += 1;

          byColorTotal[picked].count += 1;
          byColorTotal[picked].stake = roundMoney(
            byColorTotal[picked].stake + bet.stakePerSlot,
          );
        }
      }
    }

    return {
      mode,
      periodId: active.periodId,
      slotCount: cfg.slotCount,
      colors: cfg.colors,
      totalTickets: pendingBets.length,
      totalStake: roundMoney(totalStake),
      slots,
      byColorTotal,
    };
  }

  private async tick(): Promise<void> {
    const now = Date.now();
    expireOldDeposits();

    for (const mode of GAME_MODES) {
      const state = this.rounds[mode];
      if (this.settlingModes.has(mode)) continue;

      const remaining = Math.max(0, Math.ceil((state.endsAtMs - now) / 1000));
      state.remainingSec = remaining;
      state.status = remaining <= LOCK_SECONDS ? 'locked' : 'open';

      if (remaining <= 0) {
        await this.settleAndAdvance(mode, now);
      }
    }

    this.listener?.('rounds:tick', this.getPublicRoundStates());
  }

  private async settleAndAdvance(mode: GameMode, nowMs: number): Promise<void> {
    this.settlingModes.add(mode);
    const current = this.rounds[mode];
    current.status = 'settling';

    try {
      const cfg = ROOM_CONFIGS[mode];
      const smartCandidate =
        current.overrideMode === 'smart' ? this.computeSmartBalls(mode) : null;

      const settlement = await store.transact((db) => {
        const override = db.nextRoundOverrides[mode];
        const endedIso = new Date(nowMs).toISOString();
        const roundBets = db.bets.filter(
          (b) => b.mode === mode && b.periodId === current.periodId && b.status === 'pending',
        );

        let winningBalls: BallColor[];
        let source: 'rng' | 'admin' | 'smart' | 'auto_hard' = 'rng';

        if (override?.mode === 'admin' && override.balls?.length === cfg.slotCount) {
          winningBalls = override.balls;
          source = 'admin';
        } else if (override?.mode === 'smart' && smartCandidate) {
          winningBalls = smartCandidate;
          source = 'smart';
        } else if (override?.mode === 'rng') {
          winningBalls = drawRandomBalls(mode);
          source = 'rng';
        } else if (db.autoRisk.enabled) {
          const autoResult = this.computeAutoRiskOutcome(mode, roundBets, db.autoRisk);
          winningBalls = autoResult.balls;
          source = autoResult.source;
        } else {
          winningBalls = drawRandomBalls(mode);
          source = 'rng';
        }

        if (override) {
          delete db.nextRoundOverrides[mode];
        }

        let totalVolume = 0;
        let totalPayout = 0;
        let totalReferralPayout = 0;
        const settledBets: BetRecord[] = [];
        const updatedBalances: Array<{ userId: string; balance: number; totalWon: number }> = [];
        const referralBonuses: Array<{
          referrerId: string;
          referrerTelegramId?: string;
          referrerBalance: number;
          referredUsername: string;
          winAmount: number;
          bonusAmount: number;
          bonusPct: number;
          mode: GameMode;
          periodId: string;
        }> = [];
        const referralPct = Math.max(
          0,
          Math.min(50, Number(db.settings.referralBonusPct ?? REFERRAL_WIN_BONUS_PCT)),
        );

        for (const bet of roundBets) {
          totalVolume += bet.totalStake;
          const res = evaluatePositionTicket(
            bet.picks,
            winningBalls,
            bet.stakePerSlot,
            mode,
          );

          bet.winningBalls = winningBalls;
          bet.matchedIndices = res.matchedIndices;
          bet.matchCount = res.matchCount;
          bet.fullMatch = res.fullMatch;
          bet.actualPayout = res.payout;
          bet.settledAt = endedIso;

          const user = db.users.find((u) => u.id === bet.userId);
          if (res.payout > 0) {
            bet.status = 'won';
            totalPayout += res.payout;
            if (user) {
              user.balance = roundMoney(user.balance + res.payout);
              user.totalWon = roundMoney(user.totalWon + res.payout);
              db.transactions.push({
                id: crypto.randomUUID(),
                userId: user.id,
                username: user.username,
                type: 'bet_win',
                amount: res.payout,
                balanceAfter: user.balance,
                referenceId: bet.id,
                description: res.fullMatch
                  ? `FULL MATCH ${res.matchCount}/${cfg.slotCount} (2× each) on ${mode} #${bet.periodId}`
                  : `Matched ${res.matchCount}/${bet.playedSlotsCount} slot${res.matchCount > 1 ? 's' : ''} (2×) on ${mode} #${bet.periodId}`,
                createdAt: endedIso,
              });
              updatedBalances.push({
                userId: user.id,
                balance: user.balance,
                totalWon: user.totalWon,
              });

              // Automatic Refer & Earn bonus (default 10% of referred player's winning payout)
              if (user.referredByUserId && referralPct > 0) {
                const referrer = db.users.find((r) => r.id === user.referredByUserId);
                if (referrer && referrer.id !== user.id && !referrer.isBlocked) {
                  const bonusAmount = roundMoney(res.payout * (referralPct / 100));
                  if (bonusAmount > 0) {
                    referrer.balance = roundMoney(referrer.balance + bonusAmount);
                    referrer.referralEarnings = roundMoney((referrer.referralEarnings || 0) + bonusAmount);
                    totalReferralPayout += bonusAmount;

                    const refRecord: ReferralEarningRecord = {
                      id: crypto.randomUUID(),
                      referrerId: referrer.id,
                      referrerUsername: referrer.username,
                      referredUserId: user.id,
                      referredUsername: user.username,
                      betId: bet.id,
                      mode,
                      periodId: bet.periodId,
                      winAmount: res.payout,
                      bonusPct: referralPct,
                      bonusAmount,
                      createdAt: endedIso,
                    };
                    db.referralEarnings.push(refRecord);

                    db.transactions.push({
                      id: crypto.randomUUID(),
                      userId: referrer.id,
                      username: referrer.username,
                      type: 'referral_bonus',
                      amount: bonusAmount,
                      balanceAfter: referrer.balance,
                      referenceId: bet.id,
                      description: `${referralPct}% referral bonus from ${user.username}'s win (₹${res.payout.toFixed(0)}) on ${mode} #${bet.periodId}`,
                      createdAt: endedIso,
                    });

                    updatedBalances.push({
                      userId: referrer.id,
                      balance: referrer.balance,
                      totalWon: referrer.totalWon,
                    });
                    referralBonuses.push({
                      referrerId: referrer.id,
                      referrerTelegramId: referrer.telegramId,
                      referrerBalance: referrer.balance,
                      referredUsername: user.username,
                      winAmount: res.payout,
                      bonusAmount,
                      bonusPct: referralPct,
                      mode,
                      periodId: bet.periodId,
                    });
                  }
                }
              }
            }
          } else {
            bet.status = 'lost';
          }
          settledBets.push({ ...bet });
        }

        // Update server-tracked house reserve pool when enabled
        if (roundBets.length > 0 && db.autoRisk.autoTrackReserve) {
          const netRound = roundMoney(totalVolume - totalPayout - totalReferralPayout);
          db.autoRisk.houseReserveBalance = Math.max(
            0,
            roundMoney((Number(db.autoRisk.houseReserveBalance) || 0) + netRound),
          );
        }

        const record: RoundRecord = {
          id: crypto.randomUUID(),
          periodId: current.periodId,
          mode,
          winningBalls,
          startedAt: new Date(current.startedAtMs).toISOString(),
          endedAt: endedIso,
          totalTickets: roundBets.length,
          totalVolume: roundMoney(totalVolume),
          totalPayout: roundMoney(totalPayout),
          source,
        };
        db.rounds.push(record);

        const nextPeriodId = store.generatePeriodId(mode);
        return { record, settledBets, updatedBalances, referralBonuses, nextPeriodId };
      });

      this.rounds[mode] = {
        mode,
        periodId: settlement.nextPeriodId,
        durationSec: cfg.durationSec,
        slotCount: cfg.slotCount,
        startedAtMs: nowMs,
        endsAtMs: nowMs + cfg.durationSec * 1000,
        remainingSec: cfg.durationSec,
        status: 'open',
        overrideBalls: null,
        overrideMode: 'rng',
      };

      const affectedUserIds = Array.from(new Set(settlement.settledBets.map((b) => b.userId)));
      const publicRound: RoundRecord = { ...settlement.record, source: 'rng' };

      this.listener?.('round:settled', {
        mode,
        round: publicRound,
        nextRound: this.getPublicRoundStates()[mode],
        affectedUserIds,
      });

      for (const bal of settlement.updatedBalances) {
        this.listener?.('wallet:updated', { userId: bal.userId, balance: bal.balance });
      }
      for (const ref of settlement.referralBonuses) {
        this.listener?.('referral:earned', ref);
      }
    } finally {
      this.settlingModes.delete(mode);
    }
  }
}

export const gameEngine = new GameEngine();
