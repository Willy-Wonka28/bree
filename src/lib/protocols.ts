/**
 * The 12 protocols Bree scans and builds transactions for. Shared by server and browser (no secrets):
 * the browser only uses name, icon and colour.
 *
 * `llamaSlugs`: DeFiLlama project slugs for the yields API.
 * `canBorrow`: lending markets (collateral + borrow). Others are supply-only.
 * `build`: what Bree's transaction builder can do for this protocol
 *   (src/server/ptb/protocols/*.ts):
 *   - supplyCoin:       deposit a coin made earlier in the same PTB (the
 *                       wallet's starting token, or a coin just borrowed)
 *   - supplyFromWallet: deposit straight from the wallet (the protocol's
 *                       SDK picks the coins); only usable as a leg's first step
 *   - borrow:           borrow against collateral supplied in the same PTB
 * `collateralEarns`: false where collateral earns no supply APY (Scallop keeps
 *   collateral out of the lending pool), so the optimizer counts 0 for it.
 * `sdk`: the official package the builder uses.
 * `cashOut`: Bree can unwind a position here in one transaction (withdraw,
 *   and repay where it lends). Routes that touch a protocol without it are
 *   listed in Activity but cashed out on the protocol's own site.
 * `solo`: protocols Bree can never cash out (Volo settles withdrawals up to
 *   24 hours later; Bucket, Typus and AlphaFi keep deposits under the wallet
 *   address with nothing that says which part is Bree's). Bree uses them only
 *   when they win, and alone: a card that holds one holds just that one
 *   position, with no other of them in it.
 *     "alone": a plain one-step deposit only (Bucket, Typus, AlphaFi)
 *     "end":   a plain deposit, or the last deposit of a loop (Volo)
 *     null:    no limit
 */

export interface BuildSupport {
  supplyCoin: boolean;
  supplyFromWallet: boolean;
  borrow: boolean;
}

export interface ProtocolInfo {
  id: string;
  name: string;
  /** Two-letter mark, shown only if the icon fails to load. */
  mark: string;
  color: string;
  /** Logo in /public/protocols (from DeFiLlama's icon set). */
  icon: string;
  llamaSlugs: string[];
  canBorrow: boolean;
  build: BuildSupport;
  collateralEarns: boolean;
  sdk: string;
  cashOut: boolean;
  solo: "alone" | "end" | null;
}

const LEND: BuildSupport = { supplyCoin: true, supplyFromWallet: false, borrow: true };
const VAULT: BuildSupport = { supplyCoin: true, supplyFromWallet: false, borrow: false };
const WALLET_ONLY: BuildSupport = { supplyCoin: false, supplyFromWallet: true, borrow: false };
const NONE: BuildSupport = { supplyCoin: false, supplyFromWallet: false, borrow: false };

function p(
  id: string,
  name: string,
  mark: string,
  color: string,
  llamaSlugs: string[],
  canBorrow: boolean,
  build: BuildSupport,
  sdk: string,
  collateralEarns = true,
): ProtocolInfo {
  return { id, name, mark, color, icon: `/protocols/${id}.png`, llamaSlugs, canBorrow, build, collateralEarns, sdk, cashOut: CASH_OUT.has(id), solo: SOLO[id] ?? null };
}

/** Protocols with withdraw and repay builders (src/server/ptb/protocols). */
const CASH_OUT = new Set(["suilend", "navi", "scallop"]);

/** Protocols Bree uses only alone (see `solo` above). */
const SOLO: Record<string, "alone" | "end"> = { volo: "end", bucket: "alone", typus: "alone", alphafi: "alone" };

export const PROTOCOLS: readonly ProtocolInfo[] = [
  // Lending markets
  p("suilend", "Suilend", "Su", "#C2410C", ["suilend"], true, LEND, "@suilend/sdk"),
  p("navi", "NAVI", "Na", "#1F2937", ["navi-lending"], true, LEND, "@naviprotocol/lending"),
  p("scallop", "Scallop", "Sc", "#2D6FE0", ["scallop-lend"], true, LEND, "@scallop-io/sui-scallop-sdk", false),
  p("alphalend", "AlphaLend", "Al", "#4338CA", ["alphafi-lending", "alphalend"], true, LEND, "@alphafi/alphalend-sdk"),
  p("fluid", "Fluid", "Fl", "#0F766E", ["fluid-lending"], true, LEND, "@instadapp/fluid-sui-sdk"),
  // Yield vaults and savings (supply only)
  p("bucket", "Bucket", "Bu", "#0EA5E9", ["bucket-protocol"], false, VAULT, "@bucket-protocol/sdk (PSM + saving pool)"),
  p("aftermath", "Aftermath", "Af", "#6D4AFF", ["aftermath-aflp"], false, VAULT, "aftermath-ts-sdk (perpetuals vault)"),
  p("haedal", "Haedal", "Ha", "#0369A1", ["haedal-lending-vault"], false, VAULT, "haedal-lending-vault"),
  p("kai", "Kai", "Ka", "#DB2777", ["kai-finance"], false, VAULT, "@kunalabs-io/kai"),
  p("typus", "Typus", "Ty", "#0891B2", ["typus-safu"], false, VAULT, "@typus/typus-sdk (SAFU)"),
  p("volo", "Volo", "Vo", "#16A34A", [], false, VAULT, "@naviprotocol/vault (Volo vaults)"),
  p("alphafi", "AlphaFi", "AF", "#6366F1", ["alphafi"], false, WALLET_ONLY, "@alphafi/alphafi-sdk"),
];

const BY_ID = new Map(PROTOCOLS.map((x) => [x.id, x]));

export function protocolById(id: string): ProtocolInfo {
  return BY_ID.get(id) ?? p(id, id, id.slice(0, 2), "#475569", [], false, NONE, "unknown");
}

export function canBuildAnything(id: string): boolean {
  const b = protocolById(id).build;
  return b.supplyCoin || b.supplyFromWallet || b.borrow;
}
