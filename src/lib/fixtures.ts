import type { AppState, ChatMessage, TreasuryState } from "./types";

/**
 * Deterministic seed state. Numbers here are the single source of truth for a
 * new sandbox account: nothing in the UI hard-codes a balance or yield figure.
 */
export const DEMO_APY_PERCENT = 8.4;
export const DEMO_SUILEND_APY_PERCENT = 9.1;

export const INITIAL_TREASURY: TreasuryState = {
  balanceUsdCents: 312050,
  yieldEarnedUsdCents: 12432,
  apyPercent: DEMO_APY_PERCENT,
  suilendApyPercent: DEMO_SUILEND_APY_PERCENT,
  suppliedToNaviUsdCents: 22012,
  suppliedToSuilendUsdCents: 0,
  spentUsdCents: 0,
  spendCapUsdCents: 500,
  transactions: [
    {
      id: "tx-seed-yield",
      title: "NAVI USDC Yield",
      whenLabel: "Today, 12:02 AM",
      amountLabel: "+$220.12",
      direction: "in",
      icon: "trending_up",
      tone: "green",
      kind: "yield",
    },
    {
      id: "tx-seed-onramp",
      title: "GTBank On-Ramp",
      whenLabel: "Dec 25, 11:40 PM",
      amountLabel: "+₦350,000",
      direction: "in",
      icon: "account_balance",
      tone: "blue",
      kind: "onramp",
    },
    {
      id: "tx-seed-mtn",
      title: "MTN Fiber Reserve",
      whenLabel: "Dec 25, 9:15 PM",
      amountLabel: "-$18.50",
      direction: "out",
      icon: "autorenew",
      tone: "coral",
      kind: "bill",
    },
    {
      id: "tx-seed-cashout",
      title: "Access Bank Cashout",
      whenLabel: "Dec 24, 4:30 PM",
      amountLabel: "-₦120,000",
      direction: "out",
      icon: "north_east",
      tone: "coral",
      kind: "offramp",
    },
  ],
  upcomingPayments: [
    {
      id: "bill-mtn",
      title: "MTN Fiber Unlimited",
      subtitle: "Auto-reserved in USDC",
      amountLabel: "$18.50",
      dueLabel: "Due in 2 days",
      icon: "router",
      tone: "blue",
    },
    {
      id: "bill-netflix",
      title: "Netflix Premium",
      subtitle: "Bree Virtual Card",
      amountLabel: "$13.50",
      dueLabel: "Due in 2 days",
      icon: "movie",
      tone: "blue",
    },
    {
      id: "bill-eko",
      title: "Eko Electric Prepaid",
      subtitle: "Scheduled NGN rail",
      amountLabel: "₦35,000",
      dueLabel: "Due in 6 days",
      icon: "bolt",
      tone: "green",
    },
  ],
};

/** Greeting shown in the chat, before and after sign-in. */
export const WELCOME_MESSAGE = "Heyo, I'm Bree, your personal DeFi agent";

/** Seed timestamps are UTC; they render as Lagos time (WAT, UTC+1). */
export const SEED_MESSAGES: ChatMessage[] = [
  {
    id: "seed-1",
    role: "agent",
    text: WELCOME_MESSAGE,
    at: "2026-12-25T20:00:00.000Z",
    kind: "seed",
  },
];

/** Demo sandbox seed: fake balances, yield and transactions for preview only. */
export function createInitialState(mode: "demo" | "live" = "demo"): AppState {
  if (mode === "live") {
    return {
      treasury: {
        balanceUsdCents: 0,
        yieldEarnedUsdCents: 0,
        apyPercent: 0,
        suilendApyPercent: 0,
        suppliedToNaviUsdCents: 0,
        suppliedToSuilendUsdCents: 0,
        spentUsdCents: 0,
        spendCapUsdCents: 500,
        transactions: [],
        upcomingPayments: [],
      },
      messages: SEED_MESSAGES.map((message) => ({ ...message })),
      pendingAction: null,
      nextId: 1,
    };
  }

  return {
    treasury: {
      ...INITIAL_TREASURY,
      transactions: INITIAL_TREASURY.transactions.map((tx) => ({ ...tx })),
      upcomingPayments: INITIAL_TREASURY.upcomingPayments.map((bill) => ({ ...bill })),
    },
    messages: SEED_MESSAGES.map((message) => ({ ...message })),
    pendingAction: null,
    nextId: 1,
  };
}
