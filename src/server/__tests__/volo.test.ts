import { Transaction } from "@mysten/sui/transactions";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BuildContext } from "@/server/ptb/protocols/types";

const USDC = "0x1::usdc::USDC";
const SENDER = "0x" + "a".repeat(64);

type Receipt = { id: string; shares: bigint; status: number; pendingWithdrawShares: bigint; lastDepositTime: number };

const state = vi.hoisted(() => ({ receipts: [] as Receipt[] }));

vi.mock("@naviprotocol/vault", () => ({
  getVaults: async () => [
    {
      id: "0xvault",
      source: "volo",
      status: "active",
      protocol: "volo",
      assets: { baseCoin: { coinType: "0x1::usdc::USDC", decimals: 6 } },
      volo: { package: "0xvolo", rewardManager: "0xreward", statusRecord: "0xstatus" },
    },
  ],
  volo: {
    receiptType: "0xreceipt::receipt::Receipt",
    canRequestDeposit: (r: { status: number }) => r.status === 0 || r.status === 2 || r.status === 3,
    getVaultReceiptsWithView: async () => ({ view: null, receipts: state.receipts }),
    recordUserDepositPTB: (tx: Transaction) =>
      tx.moveCall({ target: "0xstatus::vault_deposit_recorder::record_user_deposit_v2" }),
  },
}));

const { BUILDERS } = await import("@/server/ptb/protocols");

function context(): BuildContext {
  const tx = new Transaction();
  return {
    tx,
    sender: SENDER,
    grpc: {} as never,
    cache: new Map(),
    finally: [],
    current: null,
    details: [],
  };
}

async function build(receipts: Receipt[]) {
  state.receipts = receipts;
  const ctx = context();
  const moveCalls: Array<{ target?: string; typeArguments?: string[]; arguments?: unknown[] }> = [];
  const objectArgs = new Map<unknown, string>();
  const originalMoveCall = ctx.tx.moveCall.bind(ctx.tx);
  const originalObject = ctx.tx.object.bind(ctx.tx);
  vi.spyOn(ctx.tx, "moveCall").mockImplementation(((input: { target?: string; typeArguments?: string[]; arguments?: unknown[] }) => {
    moveCalls.push(input);
    return originalMoveCall(input as never);
  }) as never);
  vi.spyOn(ctx.tx, "object").mockImplementation(((id: string) => {
    const arg = originalObject(id);
    objectArgs.set(arg, id);
    return arg;
  }) as never);
  await BUILDERS.volo.supplyCoin!(ctx, {
    coinType: USDC,
    coin: ctx.tx.object("0xcoin"),
    amount: BigInt(2_000_000),
    asCollateral: false,
  });
  return { moveCalls, objectArgs };
}

const receipt = (overrides: Partial<Receipt> = {}): Receipt => ({
  id: "0xreceipt",
  shares: BigInt(1),
  status: 0,
  pendingWithdrawShares: BigInt(0),
  lastDepositTime: 0,
  ...overrides,
});

describe("Volo deposits", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("uses option::none when the only receipt has a pending deposit", async () => {
    const { moveCalls } = await build([receipt({ status: 1 })]);
    const option = moveCalls.find((c) => c.target === "0x1::option::none");
    expect(option).toBeDefined();
    expect(option?.typeArguments).toEqual(["0xreceipt::receipt::Receipt"]);
    expect(moveCalls.some((c) => c.target === "0x1::option::some")).toBe(false);
  });

  it("uses option::some with the receipt id when the receipt can take a deposit", async () => {
    const { moveCalls, objectArgs } = await build([receipt({ status: 0, id: "0xusable" })]);
    const option = moveCalls.find((c) => c.target === "0x1::option::some");
    expect(option).toBeDefined();
    expect(option?.typeArguments).toEqual(["0xreceipt::receipt::Receipt"]);
    expect(objectArgs.get(option?.arguments?.[0])).toBe("0xusable");
    expect(moveCalls.some((c) => c.target === "0x1::option::none")).toBe(false);
  });

  it("picks the eligible receipt with the fewest shares", async () => {
    const { moveCalls, objectArgs } = await build([
      receipt({ status: 0, id: "0xbig", shares: BigInt(100) }),
      receipt({ status: 1, id: "0xpending", shares: BigInt(1) }),
      receipt({ status: 0, id: "0xsmall", shares: BigInt(5) }),
    ]);
    const option = moveCalls.find((c) => c.target === "0x1::option::some");
    expect(objectArgs.get(option?.arguments?.[0])).toBe("0xsmall");
  });
});
