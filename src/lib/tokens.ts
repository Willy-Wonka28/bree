/**
 * Token icons in /public/tokens (from DeFiLlama's icon set). A token without
 * an icon shows a neutral circle with its first letters.
 */
const ICONS: Record<string, string> = {
  SUI: "/tokens/sui.png",
  USDC: "/tokens/usdc.png",
  USDT: "/tokens/usdt.png",
  AUSD: "/tokens/ausd.png",
  ETH: "/tokens/eth.png",
  WETH: "/tokens/eth.png",
  BTC: "/tokens/btc.png",
  WBTC: "/tokens/btc.png",
  LBTC: "/tokens/btc.png",
  XBTC: "/tokens/btc.png",
  WAL: "/tokens/wal.png",
  DEEP: "/tokens/deep.png",
};

export function tokenIcon(symbol: string): string | null {
  return ICONS[symbol.toUpperCase()] ?? null;
}
