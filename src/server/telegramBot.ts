import crypto from 'node:crypto';
import {
  DepositOrder,
  MAX_DEPOSIT,
  MAX_WITHDRAWAL,
  MIN_DEPOSIT,
  MIN_WITHDRAWAL,
  roundMoney,
  UPI_ID_REGEX,
  WithdrawalRequest,
} from '../shared/types.ts';
import { createTaknaPayQrOrder, getPublicAppUrl, settleDepositOrderPaid } from './paymentGateway.ts';
import { bindReferrer, generateUniqueReferralCode, store } from './store.ts';

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    from?: {
      id: number;
      is_bot?: boolean;
      first_name?: string;
      last_name?: string;
      username?: string;
    };
    chat: {
      id: number;
      type: string;
    };
    text?: string;
  };
}

class TelegramBotService {
  private token = '';
  private botUsername = '';
  private adminChatId = '';
  private mode: 'polling' | 'webhook' | 'inactive' = 'inactive';
  private menuButtonReady = false;
  private pollingActive = false;
  private offset = 0;
  private onWalletUpdated?: (userId: string, balance: number) => void;
  private onWithdrawalCreated?: (withdrawal: WithdrawalRequest) => void;
  private onWithdrawalResolved?: (withdrawal: WithdrawalRequest) => void;

  public configureHooks(hooks: {
    onWalletUpdated?: (userId: string, balance: number) => void;
    onWithdrawalCreated?: (withdrawal: WithdrawalRequest) => void;
    onWithdrawalResolved?: (withdrawal: WithdrawalRequest) => void;
  }): void {
    this.onWalletUpdated = hooks.onWalletUpdated;
    this.onWithdrawalCreated = hooks.onWithdrawalCreated;
    this.onWithdrawalResolved = hooks.onWithdrawalResolved;
  }

  public getStatus() {
    return {
      configured: Boolean(this.token),
      username: this.botUsername || undefined,
      mode: this.mode,
      adminLinked: Boolean(this.adminChatId),
      menuButtonReady: this.menuButtonReady,
    };
  }

  public async start(): Promise<void> {
    this.token = process.env.TELEGRAM_BOT_TOKEN?.trim() || '';
    this.adminChatId = process.env.TELEGRAM_ADMIN_CHAT_ID?.trim() || '';
    if (!this.token) {
      this.mode = 'inactive';
      return;
    }

    try {
      const meRes = await this.api<{ username?: string }>('getMe');
      if (meRes?.ok && meRes.result?.username) {
        this.botUsername = meRes.result.username;
      }
      await this.api('setMyCommands', {
        commands: [
          { command: 'start', description: 'Open ChromaTrade Mini App' },
          { command: 'play', description: 'Play Colour Bingo rooms' },
          { command: 'balance', description: 'Check wallet balance' },
          { command: 'refer', description: 'Refer & Earn 10% of friend wins' },
          { command: 'deposit', description: 'Generate TaknaPay QR deposit' },
          { command: 'withdraw', description: 'Request manual UPI withdrawal' },
          { command: 'history', description: 'Recent transactions' },
        ],
      });
    } catch {
      this.mode = 'inactive';
      return;
    }

    const appUrl = getPublicAppUrl();
    if (appUrl && appUrl.startsWith('https://')) {
      const menuRes = await this.api('setChatMenuButton', {
        menu_button: {
          type: 'web_app',
          text: 'Play Now',
          web_app: { url: appUrl },
        },
      });
      this.menuButtonReady = Boolean(menuRes?.ok);
    }

    const webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim();
    if (appUrl && webhookSecret && appUrl.startsWith('https://')) {
      const webhookUrl = `${appUrl}/api/telegram/webhook/${encodeURIComponent(webhookSecret)}`;
      const whRes = await this.api('setWebhook', { url: webhookUrl });
      if (whRes?.ok) {
        this.mode = 'webhook';
        return;
      }
    }

    this.mode = 'polling';
    this.pollingActive = true;
    void this.pollLoop();
  }

  public stop(): void {
    this.pollingActive = false;
  }

  private async api<T = unknown>(
    method: string,
    payload?: Record<string, unknown>,
  ): Promise<{ ok: boolean; result?: T } | null> {
    if (!this.token) return null;
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload ? JSON.stringify(payload) : undefined,
        signal: AbortSignal.timeout(35000),
      });
      if (!res.ok) return null;
      return (await res.json()) as { ok: boolean; result?: T };
    } catch {
      return null;
    }
  }

  public async sendMessage(
    chatId: string | number,
    text: string,
    replyMarkup?: Record<string, unknown>,
  ): Promise<void> {
    if (!this.token || !chatId) return;
    await this.api('sendMessage', {
      chat_id: chatId,
      text,
      reply_markup: replyMarkup,
    });
  }

  public async sendPhotoDataUrl(
    chatId: string | number,
    dataUrl: string,
    caption: string,
  ): Promise<void> {
    if (!this.token || !chatId) return;
    try {
      const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
      const buf = Buffer.from(base64, 'base64');
      const form = new FormData();
      form.append('chat_id', String(chatId));
      form.append('caption', caption);
      form.append('photo', new Blob([buf], { type: 'image/png' }), 'taknapay-qr.png');
      await fetch(`https://api.telegram.org/bot${this.token}/sendPhoto`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      await this.sendMessage(chatId, caption);
    }
  }

  /**
   * Urgent English notification sent immediately to the Admin Telegram chat
   * whenever a player submits a manual UPI withdrawal request.
   */
  public async notifyAdminNewWithdrawal(wd: WithdrawalRequest): Promise<void> {
    if (!this.token || !this.adminChatId) return;
    const publicUrl = getPublicAppUrl();
    const adminUrl = publicUrl ? `${publicUrl}/admin` : '/admin';
    const destination =
      wd.method === 'crypto'
        ? `Crypto (${wd.cryptoNetwork || 'USDT'}): ${wd.cryptoAddress}\nUSDT Amount: ${wd.usdtAmount?.toFixed(2) ?? '—'} USDT`
        : `UPI ID: ${wd.upiId}`;
    const msg = [
      `New ${wd.method === 'crypto' ? 'Crypto (USDT)' : 'UPI'} Withdrawal — Please Process Quickly`,
      '',
      `Request ID: ${wd.requestCode}`,
      `Player: ${wd.username}${wd.telegramUsername ? ` (@${wd.telegramUsername})` : ''}`,
      `Amount: ₹${wd.amount.toFixed(2)}`,
      destination,
      `Account Name: ${wd.accountHolder}`,
      `Source: ${wd.source === 'telegram' ? 'Telegram Bot' : 'Mini App'}`,
      '',
      `Approve via bot: /approve ${wd.requestCode} <UTR_OR_TXID>`,
      `Reject & refund: /reject ${wd.requestCode} <REASON>`,
      `Or open Admin Panel: ${adminUrl}`,
    ].join('\n');

    await this.sendMessage(this.adminChatId, msg);
  }

  public async notifyAdminCryptoDeposit(order: DepositOrder): Promise<void> {
    if (!this.token || !this.adminChatId) return;
    const publicUrl = getPublicAppUrl();
    const adminUrl = publicUrl ? `${publicUrl}/admin` : '/admin';
    const msg = [
      'New Binance USDT Deposit — Manual Verification Needed',
      '',
      `Order ID: ${order.orderId}`,
      `Player: ${order.username}`,
      `INR Credit: ₹${order.amount.toFixed(2)}`,
      `USDT Sent: ${order.usdtAmount?.toFixed(2) ?? '—'} USDT (${order.cryptoNetwork || 'TRC20'})`,
      `TxID / Order ID: ${order.txHash || '—'}`,
      '',
      `Approve & credit: /approvecrypto ${order.orderId}`,
      `Reject: /rejectcrypto ${order.orderId} <REASON>`,
      `Or open Admin Panel: ${adminUrl}`,
    ].join('\n');
    await this.sendMessage(this.adminChatId, msg);
  }

  public async notifyReferralBonus(params: {
    telegramId?: string;
    referredUsername: string;
    winAmount: number;
    bonusAmount: number;
    bonusPct: number;
    balance: number;
  }): Promise<void> {
    if (!this.token || !params.telegramId) return;
    await this.sendMessage(
      params.telegramId,
      [
        `Referral Bonus Earned! (+${params.bonusPct}%)`,
        `Friend: ${params.referredUsername} won ₹${params.winAmount.toFixed(2)}`,
        `Your Bonus: +₹${params.bonusAmount.toFixed(2)}`,
        `Updated Balance: ₹${params.balance.toFixed(2)}`,
      ].join('\n'),
    );
  }

  private async pollLoop(): Promise<void> {
    while (this.pollingActive && this.token) {
      try {
        const res = await this.api<TelegramUpdate[]>('getUpdates', {
          offset: this.offset,
          timeout: 25,
          allowed_updates: ['message'],
        });
        if (res?.ok && Array.isArray(res.result)) {
          for (const upd of res.result) {
            this.offset = Math.max(this.offset, upd.update_id + 1);
            await this.handleUpdate(upd);
          }
        }
      } catch {
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }

  private async ensureTelegramUser(
    from: NonNullable<NonNullable<TelegramUpdate['message']>['from']>,
    referralCode?: string,
  ) {
    const tgId = String(from.id);
    const displayName =
      [from.first_name, from.last_name].filter(Boolean).join(' ') || `TG User ${tgId}`;
    const baseUsername = (from.username || `tg_${tgId}`)
      .replace(/[^a-zA-Z0-9_.-]/g, '')
      .slice(0, 32);

    return store.transact((db) => {
      let user = db.users.find((u) => u.telegramId === tgId);
      const nowIso = new Date().toISOString();
      if (!user) {
        let username = baseUsername;
        if (db.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
          username = `${baseUsername.slice(0, 24)}_${crypto.randomBytes(2).toString('hex')}`;
        }
        user = {
          id: crypto.randomUUID(),
          username,
          displayName,
          telegramId: tgId,
          telegramUsername: from.username,
          balance: 0,
          totalDeposited: 0,
          totalWithdrawn: 0,
          totalWagered: 0,
          totalWon: 0,
          role: 'user',
          referralCode: generateUniqueReferralCode(db.users),
          referralEarnings: 0,
          referralCount: 0,
          createdAt: nowIso,
          lastActiveAt: nowIso,
        };
        db.users.push(user);
      } else {
        user.telegramUsername = from.username || user.telegramUsername;
        user.lastActiveAt = nowIso;
      }
      if (referralCode && !user.referredByUserId) {
        bindReferrer(db, user, referralCode);
      }
      return { ...user };
    });
  }

  public async handleUpdate(update: TelegramUpdate): Promise<void> {
    const msg = update.message;
    if (!msg?.text || !msg.from) return;

    const chatId = String(msg.chat.id);
    const text = msg.text.trim();
    const parts = text.split(/\s+/);
    const cmd = (parts[0] || '').toLowerCase().split('@')[0];
    const isAdmin = Boolean(this.adminChatId && chatId === this.adminChatId);

    // Admin commands
    if (isAdmin && cmd === '/pending') {
      const pendingWd = store.read((db) =>
        db.withdrawals.filter((w) => w.status === 'pending').slice(0, 12),
      );
      const pendingCrypto = store.read((db) =>
        db.deposits.filter((d) => d.method === 'crypto' && d.status === 'pending_review').slice(0, 12),
      );
      if (pendingWd.length === 0 && pendingCrypto.length === 0) {
        await this.sendMessage(chatId, 'All caught up! No pending withdrawals or crypto deposits.');
        return;
      }
      const sections: string[] = [];
      if (pendingWd.length > 0) {
        sections.push(
          `Pending Withdrawals (${pendingWd.length}):\n` +
            pendingWd
              .map((w) =>
                w.method === 'crypto'
                  ? `${w.requestCode} | ₹${w.amount.toFixed(2)} (${w.usdtAmount?.toFixed(2)} USDT) | ${w.cryptoAddress}\n/approve ${w.requestCode} <TXID>`
                  : `${w.requestCode} | ₹${w.amount.toFixed(2)} | ${w.upiId}\n/approve ${w.requestCode} <UTR>`,
              )
              .join('\n\n'),
        );
      }
      if (pendingCrypto.length > 0) {
        sections.push(
          `Pending Binance Crypto Deposits (${pendingCrypto.length}):\n` +
            pendingCrypto
              .map(
                (d) =>
                  `${d.orderId} | ₹${d.amount.toFixed(2)} (${d.usdtAmount?.toFixed(2)} USDT) | Tx: ${d.txHash}\n/approvecrypto ${d.orderId}`,
              )
              .join('\n\n'),
        );
      }
      await this.sendMessage(chatId, sections.join('\n\n---\n\n'));
      return;
    }

    if (isAdmin && cmd === '/approvecrypto') {
      const orderId = parts[1];
      if (!orderId) {
        await this.sendMessage(chatId, 'Usage: /approvecrypto <ORDER_ID>');
        return;
      }
      const res = await settleDepositOrderPaid({
        orderId,
        actor: 'telegram_admin_crypto',
      });
      if (!res.order || res.alreadyProcessed) {
        await this.sendMessage(chatId, `Crypto order ${orderId} not found or already credited.`);
        return;
      }
      this.onWalletUpdated?.(res.order.userId, res.newBalance ?? 0);
      await this.sendMessage(
        chatId,
        `Approved Crypto Deposit ${res.order.orderId} · Credited ₹${res.order.amount.toFixed(2)}.`,
      );
      if (res.telegramId) {
        await this.sendMessage(
          res.telegramId,
          `Binance Crypto Deposit Approved!\nOrder: ${res.order.orderId}\nCredited: ₹${res.order.amount.toFixed(
            2,
          )}\nUpdated Balance: ₹${(res.newBalance ?? 0).toFixed(2)}`,
        );
      }
      return;
    }

    if (isAdmin && cmd === '/rejectcrypto') {
      const orderId = parts[1];
      const reason = parts.slice(2).join(' ').trim() || 'TxID could not be verified on Binance';
      if (!orderId) {
        await this.sendMessage(chatId, 'Usage: /rejectcrypto <ORDER_ID> <REASON>');
        return;
      }
      const rejected = await store.transact((db) => {
        const ord = db.deposits.find(
          (d) => d.orderId.toUpperCase() === orderId.toUpperCase() && d.method === 'crypto' && (d.status === 'pending_review' || d.status === 'pending'),
        );
        if (!ord) return null;
        ord.status = 'rejected';
        ord.adminNote = reason.slice(0, 160);
        ord.processedAt = new Date().toISOString();
        const u = db.users.find((x) => x.id === ord.userId);
        return { order: { ...ord }, telegramId: u?.telegramId };
      });
      if (!rejected) {
        await this.sendMessage(chatId, `Crypto order ${orderId} not found or already processed.`);
        return;
      }
      await this.sendMessage(chatId, `Rejected crypto deposit ${rejected.order.orderId}.`);
      if (rejected.telegramId) {
        await this.sendMessage(
          rejected.telegramId,
          `Binance Deposit Rejected\nOrder: ${rejected.order.orderId}\nReason: ${reason}`,
        );
      }
      return;
    }

    if (isAdmin && cmd === '/approve') {
      const code = parts[1];
      const utr = parts.slice(2).join(' ').trim();
      if (!code || !utr) {
        await this.sendMessage(chatId, 'Usage: /approve <REQUEST_ID> <UTR_NUMBER>');
        return;
      }
      const updated = await store.transact((db) => {
        const wd = db.withdrawals.find(
          (w) => w.requestCode.toUpperCase() === code.toUpperCase() && w.status === 'pending',
        );
        if (!wd) return null;
        wd.status = 'approved';
        wd.utrNumber = utr.slice(0, 64);
        wd.adminNote = 'Approved via Telegram Admin Bot';
        wd.processedAt = new Date().toISOString();
        const user = db.users.find((u) => u.id === wd.userId);
        if (user) {
          user.totalWithdrawn = roundMoney(user.totalWithdrawn + wd.amount);
        }
        db.auditLogs.push({
          id: crypto.randomUUID(),
          actor: 'telegram_admin',
          action: 'withdrawal_approved',
          target: wd.requestCode,
          detail: `Approved ₹${wd.amount.toFixed(2)} · UTR ${wd.utrNumber}`,
          createdAt: new Date().toISOString(),
        });
        return { ...wd };
      });
      if (!updated) {
        await this.sendMessage(chatId, `Request ${code} not found or already processed.`);
        return;
      }
      this.onWithdrawalResolved?.(updated);
      await this.sendMessage(
        chatId,
        `Approved ${updated.requestCode} (₹${updated.amount.toFixed(2)}) · UTR: ${updated.utrNumber}`,
      );
      if (updated.telegramId) {
        await this.sendMessage(
          updated.telegramId,
          `Withdrawal Approved!\nID: ${updated.requestCode}\nAmount: ₹${updated.amount.toFixed(
            2,
          )}\nUPI ID: ${updated.upiId}\nUTR / Transaction ID: ${updated.utrNumber}`,
        );
      }
      return;
    }

    if (isAdmin && cmd === '/reject') {
      const code = parts[1];
      const reason = parts.slice(2).join(' ').trim() || 'Rejected by admin';
      if (!code) {
        await this.sendMessage(chatId, 'Usage: /reject <REQUEST_ID> <REASON>');
        return;
      }
      const outcome = await store.transact((db) => {
        const wd = db.withdrawals.find(
          (w) => w.requestCode.toUpperCase() === code.toUpperCase() && w.status === 'pending',
        );
        if (!wd) return null;
        wd.status = 'rejected';
        wd.adminNote = reason.slice(0, 160);
        wd.processedAt = new Date().toISOString();
        const user = db.users.find((u) => u.id === wd.userId);
        let newBalance = 0;
        if (user) {
          user.balance = roundMoney(user.balance + wd.amount);
          newBalance = user.balance;
          db.transactions.push({
            id: crypto.randomUUID(),
            userId: user.id,
            username: user.username,
            type: 'withdrawal_refund',
            amount: wd.amount,
            balanceAfter: user.balance,
            referenceId: wd.requestCode,
            description: `Withdrawal refunded · ${wd.adminNote}`,
            createdAt: new Date().toISOString(),
          });
        }
        return { wd: { ...wd }, newBalance };
      });
      if (!outcome) {
        await this.sendMessage(chatId, `Request ${code} not found or already processed.`);
        return;
      }
      this.onWithdrawalResolved?.(outcome.wd);
      this.onWalletUpdated?.(outcome.wd.userId, outcome.newBalance);
      await this.sendMessage(chatId, `Rejected and refunded ${outcome.wd.requestCode}.`);
      if (outcome.wd.telegramId) {
        await this.sendMessage(
          outcome.wd.telegramId,
          `Withdrawal Rejected & Refunded\nID: ${outcome.wd.requestCode}\nAmount: ₹${outcome.wd.amount.toFixed(
            2,
          )}\nReason: ${outcome.wd.adminNote}\nUpdated Balance: ₹${outcome.newBalance.toFixed(2)}`,
        );
      }
      return;
    }

    // Standard player commands (also captures /start ref_CODE referrals)
    const startArg = cmd === '/start' ? (parts[1] || '').trim() : undefined;
    const user = await this.ensureTelegramUser(msg.from, startArg);
    const appUrl = getPublicAppUrl();
    const playMarkup =
      appUrl && appUrl.startsWith('https://')
        ? {
            inline_keyboard: [[{ text: 'Open Colour Trading Mini App', web_app: { url: appUrl } }]],
          }
        : undefined;

    if (cmd === '/start' || cmd === '/play') {
      const refPct = store.read((db) => db.settings.referralBonusPct ?? 10);
      await this.sendMessage(
        chatId,
        [
          `Welcome to ChromaTrade, ${user.displayName}!`,
          `Wallet Balance: ₹${user.balance.toFixed(2)}`,
          `Your Referral Code: ${user.referralCode}`,
          '',
          'Rooms (Fixed Stake ₹10 – ₹1,000 per ball):',
          '• 30s (4 Balls) · Exact match pays 2×',
          '• 1m (5 Balls) · Exact match pays 2×',
          '• 2m (6 Balls) · Exact match pays 2×',
          '',
          `Refer & Earn: Get ${refPct}% of every friend's winning payout automatically!`,
          '',
          'Commands:',
          '/play — Launch the Mini App',
          '/refer — Get your referral link & stats',
          '/balance — Check wallet balance',
          '/deposit 500 — Instant TaknaPay QR code',
          '/withdraw 500 name@upi — Manual UPI payout',
          '/history — Recent transactions',
        ].join('\n'),
        playMarkup,
      );
      return;
    }

    if (cmd === '/refer') {
      const refPct = store.read((db) => db.settings.referralBonusPct ?? 10);
      const botLink = this.botUsername
        ? `https://t.me/${this.botUsername}?start=ref_${user.referralCode}`
        : undefined;
      const webLink = appUrl ? `${appUrl.replace(/\/$/, '')}/?ref=${user.referralCode}` : undefined;
      await this.sendMessage(
        chatId,
        [
          `Refer & Earn — ${refPct}% of Friends' Winnings`,
          '',
          `Your Code: ${user.referralCode}`,
          `Invited Friends: ${user.referralCount || 0}`,
          `Total Earned: ₹${(user.referralEarnings || 0).toFixed(2)}`,
          ...(botLink ? ['', `Telegram Link:\n${botLink}`] : []),
          ...(webLink ? ['', `Mini App Link:\n${webLink}`] : []),
          '',
          `Share your link or code! Every time your friend wins, ${refPct}% of their winning payout is credited straight to your wallet.`,
        ].join('\n'),
        playMarkup,
      );
      return;
    }

    if (cmd === '/balance') {
      await this.sendMessage(
        chatId,
        `Wallet Balance: ₹${user.balance.toFixed(2)}\nTotal Deposited: ₹${user.totalDeposited.toFixed(
          2,
        )}\nTotal Withdrawn: ₹${user.totalWithdrawn.toFixed(2)}`,
      );
      return;
    }

    if (cmd === '/deposit') {
      const amount = Number(parts[1]);
      if (!Number.isFinite(amount) || amount < MIN_DEPOSIT || amount > MAX_DEPOSIT) {
        await this.sendMessage(
          chatId,
          `Usage: /deposit <amount>\nAllowed range: ₹${MIN_DEPOSIT} to ₹${MAX_DEPOSIT}`,
        );
        return;
      }
      const { order, error } = await createTaknaPayQrOrder({
        userId: user.id,
        username: user.username,
        amount,
        source: 'telegram',
      });
      if (error) {
        await this.sendMessage(chatId, `Could not create TaknaPay order: ${error}`);
        return;
      }
      await this.sendPhotoDataUrl(
        chatId,
        order.qrDataUrl,
        [
          `Scan QR to Deposit ₹${order.amount.toFixed(2)}`,
          `Order ID: ${order.orderId}`,
          `Gateway: ${order.gatewayProvider}`,
          'Your wallet will be credited automatically once TaknaPay confirms payment.',
        ].join('\n'),
      );
      return;
    }

    if (cmd === '/withdraw') {
      const amount = Number(parts[1]);
      const upiId = (parts[2] || '').trim();
      if (
        !Number.isFinite(amount) ||
        amount < MIN_WITHDRAWAL ||
        amount > MAX_WITHDRAWAL ||
        !UPI_ID_REGEX.test(upiId)
      ) {
        await this.sendMessage(
          chatId,
          `Usage: /withdraw <amount> <your@upi>\nExample: /withdraw 500 rahul@okaxis\nAllowed range: ₹${MIN_WITHDRAWAL} to ₹${MAX_WITHDRAWAL}`,
        );
        return;
      }

      const result = await store.transact((db) => {
        const dbUser = db.users.find((u) => u.id === user.id);
        if (!dbUser || dbUser.balance < amount) {
          return { error: 'Insufficient wallet balance.' as const };
        }
        const nowIso = new Date().toISOString();
        const requestCode = `WD${Date.now().toString().slice(-6)}${crypto
          .randomBytes(2)
          .toString('hex')
          .toUpperCase()}`;
        dbUser.balance = roundMoney(dbUser.balance - amount);
        const wd: WithdrawalRequest = {
          id: crypto.randomUUID(),
          requestCode,
          userId: dbUser.id,
          username: dbUser.username,
          telegramId: dbUser.telegramId,
          telegramUsername: dbUser.telegramUsername,
          method: 'upi',
          amount: roundMoney(amount),
          upiId,
          accountHolder: dbUser.displayName,
          status: 'pending',
          source: 'telegram',
          createdAt: nowIso,
        };
        db.withdrawals.push(wd);
        db.transactions.push({
          id: crypto.randomUUID(),
          userId: dbUser.id,
          username: dbUser.username,
          type: 'withdrawal_request',
          amount: -wd.amount,
          balanceAfter: dbUser.balance,
          referenceId: wd.requestCode,
          description: `UPI Withdrawal Request (${wd.upiId})`,
          createdAt: nowIso,
        });
        return { wd, balance: dbUser.balance };
      });

      if ('error' in result && result.error) {
        await this.sendMessage(chatId, result.error);
        return;
      }

      this.onWalletUpdated?.(user.id, result.balance);
      this.onWithdrawalCreated?.(result.wd);
      await this.notifyAdminNewWithdrawal(result.wd);
      await this.sendMessage(
        chatId,
        [
          'Withdrawal Request Submitted',
          `Request ID: ${result.wd.requestCode}`,
          `Amount: ₹${result.wd.amount.toFixed(2)}`,
          `UPI ID: ${result.wd.upiId}`,
          `Remaining Balance: ₹${result.balance.toFixed(2)}`,
          'Admin has been notified and will send your UTR / Transaction ID shortly.',
        ].join('\n'),
      );
      return;
    }

    if (cmd === '/history') {
      const recent = store.read((db) =>
        db.transactions
          .filter((t) => t.userId === user.id)
          .slice(-6)
          .reverse(),
      );
      if (recent.length === 0) {
        await this.sendMessage(chatId, 'No transactions yet. Use /deposit 500 or /play to start.');
        return;
      }
      const lines = recent.map(
        (t) => `${t.amount >= 0 ? '+' : ''}₹${t.amount.toFixed(2)} · ${t.description}`,
      );
      await this.sendMessage(chatId, `Recent Transactions:\n\n${lines.join('\n')}`);
      return;
    }

    if (cmd === '/help') {
      const support = store.read((db) => db.settings.supportTelegramHandle);
      await this.sendMessage(
        chatId,
        [
          'ChromaTrade Help & Commands',
          '',
          '/play — Launch the Mini App (auto sign-in)',
          '/balance — View your wallet balance',
          '/deposit 500 — Instant TaknaPay QR deposit',
          '/withdraw 500 name@upi — UPI withdrawal request',
          '/history — Recent wallet transactions',
          '',
          'For Binance USDT crypto deposits & withdrawals, tap Open Colour Trading Mini App below.',
          support ? `Support: ${support}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
        playMarkup,
      );
      return;
    }

    await this.sendMessage(
      chatId,
      `Thanks for messaging ChromaTrade! Tap below to open the Mini App with automatic sign-in, or use /balance, /deposit <amount>, /withdraw <amount> <upi_id>, or /help.`,
      playMarkup,
    );
  }
}

export const telegramBot = new TelegramBotService();
