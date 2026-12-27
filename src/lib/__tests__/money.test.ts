import { describe, expect, it } from "vitest";
import {
  CENTS_PER_USD,
  formatApyPercent,
  formatNgn,
  formatUsd,
  KOBO_PER_NAIRA,
  KOBO_PER_USD,
  KOBO_PER_USD_CENT,
  NGN_PER_USD,
  ngnKoboToUsdCentsCeil,
  ngnKoboToUsdCentsFloor,
  usdCentsToNgnDisplay,
  usdCentsToNgnKobo,
} from "../money";

describe("demo FX conversions", () => {
  it("uses the fixed rate of NGN 1,600 per USD in integer minor units", () => {
    expect(NGN_PER_USD).toBe(1600);
    expect(KOBO_PER_NAIRA).toBe(100);
    expect(CENTS_PER_USD).toBe(100);
    expect(KOBO_PER_USD).toBe(160_000);
    expect(KOBO_PER_USD_CENT).toBe(1_600);
  });

  it("floors naira to USD cents on-ramp so Bree never over-credits", () => {
    // ₦100,000 at ₦1,600/$ is $62.50.
    expect(ngnKoboToUsdCentsFloor(10_000_000)).toBe(6_250);
    // ₦350,000 gives $218.75.
    expect(ngnKoboToUsdCentsFloor(35_000_000)).toBe(21_875);
    // ₦20,000 gives $12.50.
    expect(ngnKoboToUsdCentsFloor(2_000_000)).toBe(1_250);
    expect(ngnKoboToUsdCentsFloor(1_600)).toBe(1);
    expect(ngnKoboToUsdCentsFloor(1_599)).toBe(0);
    expect(ngnKoboToUsdCentsFloor(0)).toBe(0);
  });

  it("ceils naira to USD cents when the payout is requested in naira", () => {
    // ₦50,010 needs $31.25625, so $31.26 is debited.
    expect(ngnKoboToUsdCentsCeil(5_001_000)).toBe(3_126);
    expect(ngnKoboToUsdCentsCeil(1_600)).toBe(1);
    expect(ngnKoboToUsdCentsCeil(1_601)).toBe(2);

    const debited = ngnKoboToUsdCentsCeil(5_001_000);
    expect(usdCentsToNgnKobo(debited)).toBeGreaterThanOrEqual(5_001_000);
    // Never over-debits by a full dollar to cover the fraction.
    expect(usdCentsToNgnKobo(debited) - 5_001_000).toBeLessThan(KOBO_PER_USD);
    expect(usdCentsToNgnKobo(debited - 1)).toBeLessThan(5_001_000);
  });

  it("multiplies USD cents to naira kobo exactly", () => {
    expect(usdCentsToNgnKobo(100)).toBe(160_000); // $1 -> ₦1,600
    expect(usdCentsToNgnKobo(10_000)).toBe(16_000_000); // $100 -> ₦160,000
    expect(usdCentsToNgnKobo(500)).toBe(800_000); // $5 -> ₦8,000
    expect(usdCentsToNgnKobo(625)).toBe(1_000_000); // $6.25 -> ₦10,000
    expect(usdCentsToNgnKobo(312_050)).toBe(499_280_000); // $3,120.50 -> ₦4,992,800
    expect(usdCentsToNgnKobo(0)).toBe(0);
  });

  it("round-trips exact USD amounts through kobo", () => {
    for (const cents of [1, 5, 100, 6_250, 10_000, 312_050]) {
      expect(ngnKoboToUsdCentsFloor(usdCentsToNgnKobo(cents))).toBe(cents);
      expect(ngnKoboToUsdCentsCeil(usdCentsToNgnKobo(cents))).toBe(cents);
    }
  });
});

describe("currency display", () => {
  it("formats USD with cents, grouping, signs and optional whole dollars", () => {
    expect(formatUsd(312_050)).toBe("$3,120.50");
    expect(formatUsd(22_012, { signed: true })).toBe("+$220.12");
    expect(formatUsd(12_432, { signed: true })).toBe("+$124.32");
    expect(formatUsd(-1_850)).toBe("-$18.50");
    expect(formatUsd(-1_850, { signed: true })).toBe("-$18.50");
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(0, { signed: true })).toBe("$0.00");
    expect(formatUsd(5)).toBe("$0.05");
    expect(formatUsd(20_000, { decimals: false })).toBe("$200");
    expect(formatUsd(500_000, { decimals: false })).toBe("$5,000");
  });

  it("formats naira as whole naira unless kobo would be lost", () => {
    expect(formatNgn(35_000_000)).toBe("₦350,000");
    expect(formatNgn(496_159_500)).toBe("₦4,961,595");
    expect(formatNgn(499_280_000)).toBe("₦4,992,800");
    expect(formatNgn(12_000_000)).toBe("₦120,000");
    expect(formatNgn(160_050)).toBe("₦1,600.50");
    expect(formatNgn(5)).toBe("₦0.05");
    expect(formatNgn(0)).toBe("₦0");
    expect(formatNgn(12_000_000, { signed: true })).toBe("+₦120,000");
    expect(formatNgn(-12_000_000)).toBe("-₦120,000");
    expect(formatNgn(-160_050, { decimals: "always" })).toBe("-₦1,600.50");
    expect(formatNgn(160_050, { decimals: "never" })).toBe("₦1,601");
  });

  it("renders the naira equivalent of a USD balance", () => {
    expect(usdCentsToNgnDisplay(312_050)).toBe("₦4,992,800");
    expect(usdCentsToNgnDisplay(6_250)).toBe("₦100,000");
    expect(usdCentsToNgnDisplay(0)).toBe("₦0");
  });

  it("formats the APY chip value with two decimals", () => {
    expect(formatApyPercent(8.4)).toBe("8.40%");
    expect(formatApyPercent(10)).toBe("10.00%");
    expect(formatApyPercent(8.23)).toBe("8.23%");
  });
});
