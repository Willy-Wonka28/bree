import { describe, expect, it } from "vitest";
import { PROTOCOLS } from "@/lib/protocols";
import { BUILDERS } from "@/server/ptb/protocols";
import { bucketMarkets } from "@/server/sources/adapters";
import { voloMarkets, type VaultRow } from "@/server/sources/protocols";
import type { Market } from "@/lib/types";

describe("protocol builders", () => {
  it("has a builder for every protocol it scans, matching its flags", () => {
    expect(PROTOCOLS).toHaveLength(12);
    expect(Object.keys(BUILDERS).sort()).toEqual(PROTOCOLS.map((p) => p.id).sort());
    for (const p of PROTOCOLS) {
      const builder = BUILDERS[p.id];
      expect(Boolean(builder?.supplyCoin), `${p.id} supplyCoin`).toBe(p.build.supplyCoin);
      expect(Boolean(builder?.supplyFromWallet), `${p.id} supplyFromWallet`).toBe(p.build.supplyFromWallet);
      expect(Boolean(builder?.borrow), `${p.id} borrow`).toBe(p.build.borrow);
      // Cash out needs both a withdraw and, where it lends, a repay builder.
      expect(Boolean(builder?.withdraw), `${p.id} withdraw`).toBe(p.cashOut);
      expect(Boolean(builder?.repay), `${p.id} repay`).toBe(p.cashOut && p.canBorrow);
    }
  });

  it("only lending markets get a borrow builder", () => {
    for (const p of PROTOCOLS) if (p.build.borrow) expect(p.canBorrow).toBe(true);
  });
});

describe("native market sources", () => {
  it("turns open Volo vaults into supply-only markets", () => {
    const row = (status: string | null, apy: number | null): VaultRow => ({
      source: "volo",
      status,
      apy: { avg7d: apy, avg30d: null, instant: null },
      assets: { baseCoin: { coinType: "0x2::sui::SUI", symbol: "sui" } },
      totalStakedUsd: 2_000_000,
      coinPrice: 3,
    });
    const markets = voloMarkets([row("active", 0.081), row("paused", 0.5), row(null, null), { ...row("active", 0.2), source: "navi" }]);
    expect(markets).toHaveLength(1);
    expect(markets[0]).toMatchObject({ protocolId: "volo", asset: "SUI", supplyApy: 8.1, borrowApy: null });
  });

  it("offers Bucket's saving pool as a USDC deposit", () => {
    const base: Market = {
      protocolId: "bucket", asset: "SUSDB", coinType: "0xabc::susdb::SUSDB", supplyApy: 6, borrowApy: 3, maxLtv: 0.5,
      liqThreshold: null, tvlUsd: 9_000_000, availableUsd: null, priceUsd: null, source: "defillama",
    };
    const out = bucketMarkets([base, { ...base, asset: "SUI", supplyApy: 2 }]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ asset: "USDC", supplyApy: 6, borrowApy: null, maxLtv: null });
    expect(bucketMarkets([{ ...base, asset: "SUI" }])).toEqual([]);
  });
});
