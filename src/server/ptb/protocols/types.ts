import type { SuiGrpcClient } from "@mysten/sui/grpc";
import type { Transaction, TransactionObjectArgument } from "@mysten/sui/transactions";

/**
 * One shared context per route transaction. Every builder appends Move
 * calls to `ctx.tx`, so the whole route is one atomic PTB.
 */
export interface BuildContext {
  tx: Transaction;
  sender: string;
  grpc: SuiGrpcClient;
  /** Per-protocol session data (clients, accounts), built once per transaction. */
  cache: Map<string, Promise<unknown>>;
  /** Runs at the very end, in order (return borrowed objects, send account caps to the user). */
  finally: Array<() => void | Promise<void>>;
  /** The review step being built right now; sub-steps attach to it. */
  current: StepRef | null;
  /** What actually goes into the transaction under each review step. */
  details: StepDetail[];
}

export interface StepRef {
  legId: string;
  stepIndex: number;
}

/** One sub-step of a review step, in plain words, in transaction order. */
export interface StepDetail extends StepRef {
  text: string;
  /** One-time setup for a wallet new to this protocol (opening an account). */
  setup?: boolean;
}

/** Records a sub-step under the review step being built. */
export function detail(ctx: BuildContext, text: string, setup = false): void {
  if (!ctx.current) return;
  ctx.details.push({ ...ctx.current, text, ...(setup ? { setup: true } : {}) });
}

export interface SupplyCoinParams {
  coinType: string;
  coin: TransactionObjectArgument;
  amount: bigint;
  /** True when a borrow on the same protocol follows (the coin must back that borrow). */
  asCollateral: boolean;
}

export interface BorrowParams {
  coinType: string;
  amount: bigint;
  /** The coin type supplied just before on this protocol. */
  collateralType: string;
}

/**
 * What a protocol can do inside Bree's PTB. Which methods exist must match
 * the `build` flags in src/lib/protocols.ts (a test checks this).
 */
export interface ProtocolBuilder {
  supplyCoin?(ctx: BuildContext, p: SupplyCoinParams): Promise<void>;
  supplyFromWallet?(ctx: BuildContext, p: { coinType: string; amount: bigint }): Promise<void>;
  borrow?(ctx: BuildContext, p: BorrowParams): Promise<TransactionObjectArgument>;
}

/** Memoise one async session per protocol per transaction. */
export function session<T>(ctx: BuildContext, key: string, make: () => Promise<T>): Promise<T> {
  let hit = ctx.cache.get(key) as Promise<T> | undefined;
  if (!hit) {
    hit = make();
    ctx.cache.set(key, hit);
  }
  return hit;
}

export class BuilderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BuilderError";
  }
}

/** Coin types from different sources can differ in address padding. */
export function sameType(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const norm = (t: string) =>
    t
      .toLowerCase()
      .replace(/^0x0*/, "0x")
      .replace(/<0x0*/g, "<0x")
      .replace(/, ?0x0*/g, ",0x");
  return norm(a) === norm(b);
}

/** `0x2::coin::into_balance` and `from_balance`, from the Sui framework. */
export function intoBalance(tx: Transaction, coinType: string, coin: TransactionObjectArgument) {
  return tx.moveCall({ target: "0x2::coin::into_balance", typeArguments: [coinType], arguments: [coin] });
}

export function fromBalance(tx: Transaction, coinType: string, balance: TransactionObjectArgument) {
  return tx.moveCall({ target: "0x2::coin::from_balance", typeArguments: [coinType], arguments: [balance] });
}
