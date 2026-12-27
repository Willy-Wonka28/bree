import { describe, expect, it } from "vitest";
import { buildReceiptText, buildStatementCsv, receiptFilename, statementFilename } from "../csv";
import { INITIAL_TREASURY } from "../fixtures";
import type { Transaction, TreasuryState } from "../types";

// 00:30 on Dec 26 in Lagos (UTC+1), still Dec 25 in UTC.
const GENERATED_AT = new Date("2026-12-25T23:30:00.000Z");

describe("demo statement CSV", () => {
  it("names the file after the Lagos calendar date", () => {
    expect(statementFilename(GENERATED_AT)).toBe("bree-demo-statement-2026-12-26.csv");
    expect(statementFilename(new Date("2026-12-26T00:00:00.000Z"))).toBe(
      "bree-demo-statement-2026-12-26.csv",
    );
    expect(statementFilename(GENERATED_AT, "live")).toBe("bree-statement-2026-12-26.csv");
  });

  it("starts with a UTF-8 BOM and an explicit simulated-data notice", () => {
    const csv = buildStatementCsv(INITIAL_TREASURY, GENERATED_AT);
    expect(csv.startsWith("\uFEFF")).toBe(true);
    const lines = csv.slice(1).split("\r\n");
    expect(lines[0]).toBe('"Bree demo statement"');
    expect(lines[1]).toBe(
      '"Notice","Simulated preview data, not an on-chain record. No funds moved and no bills were paid."',
    );
    expect(lines).toContain('"Demo FX rate","1 USD = 1,600 NGN (fixed preview rate)"');
  });

  it("includes the current balances, every transaction and every upcoming payment", () => {
    const csv = buildStatementCsv(INITIAL_TREASURY, GENERATED_AT);
    expect(csv).toContain('"Available balance (USD)","$3,120.50"');
    expect(csv).toContain('"Available balance (NGN at demo rate)","₦4,992,800"');
    expect(csv).toContain('"Lifetime yield earned (USD)","$124.32"');
    expect(csv).toContain('"Agent spend this month (USD)","$0.00"');
    expect(csv).toContain('"Agent monthly spend cap (USD)","$5.00"');
    expect(csv).toContain('"Generated at","2026-12-25T23:30:00.000Z"');

    for (const tx of INITIAL_TREASURY.transactions) {
      expect(csv).toContain(`"${tx.whenLabel}","${tx.title}","${tx.amountLabel}"`);
    }
    for (const bill of INITIAL_TREASURY.upcomingPayments) {
      expect(csv).toContain(`"${bill.title}","${bill.subtitle}","${bill.amountLabel}","${bill.dueLabel}"`);
    }
  });

  it("reflects updated preview balances after demo actions", () => {
    const updated: TreasuryState = {
      ...INITIAL_TREASURY,
      balanceUsdCents: 318_300,
      suppliedToNaviUsdCents: 28_262,
      spendCapUsdCents: 30_000,
      transactions: [
        {
          id: "tx-a1",
          title: "PajCash On-Ramp",
          whenLabel: "Just now, supplied to NAVI",
          amountLabel: "+$62.50",
          direction: "in",
          icon: "savings",
          tone: "blue",
          kind: "onramp",
          reference: "BREE-ON-A1",
          status: "completed",
        },
        ...INITIAL_TREASURY.transactions,
      ],
    };
    const csv = buildStatementCsv(updated, GENERATED_AT);
    expect(csv).toContain('"Available balance (USD)","$3,183.00"');
    expect(csv).toContain('"Available balance (NGN at demo rate)","₦5,092,800"');
    expect(csv).toContain('"Supplied to NAVI (USD)","$282.62"');
    expect(csv).toContain('"Agent monthly spend cap (USD)","$300.00"');
    expect(csv).toContain(
      '"Just now, supplied to NAVI","PajCash On-Ramp","+$62.50","Money in","onramp","completed","BREE-ON-A1",""',
    );
  });

  it("quotes every field and doubles embedded quotes", () => {
    const tricky: TreasuryState = {
      ...INITIAL_TREASURY,
      transactions: [
        {
          id: "tx-quote",
          title: 'Bank "Main", On-Ramp',
          whenLabel: "Today, 12:02 AM",
          amountLabel: "+$1.00",
          direction: "in",
          icon: "account_balance",
          tone: "blue",
          kind: "onramp",
        },
      ],
    };
    const csv = buildStatementCsv(tricky, GENERATED_AT);
    expect(csv).toContain('"Bank ""Main"", On-Ramp"');
    // No UI-style dashes in the exported file.
    expect(csv).not.toMatch(/[\u2013\u2014]/);
    // Every non-empty line starts and ends quoted.
    for (const line of csv.slice(1).split("\r\n").filter(Boolean)) {
      expect(line.startsWith('"')).toBe(true);
      expect(line.endsWith('"')).toBe(true);
    }
  });
});

describe("live statement and receipts", () => {
  it("labels live statements without demo wording", () => {
    const csv = buildStatementCsv(INITIAL_TREASURY, GENERATED_AT, "live");
    expect(csv).toContain('"Bree account statement"');
    expect(csv).not.toContain("Simulated preview data");
    expect(csv).toContain('"FX rate","1 USD = 1,600 NGN (reference rate)"');
    expect(csv).toContain('"Available balance (NGN at reference rate)","₦4,992,800"');
    expect(csv).toContain('"Status"');
  });

  it("builds mode-aware receipt filenames and content with account details", () => {
    const tx: Transaction = {
      id: "tx-a3",
      title: "Moniepoint MFB Transfer",
      whenLabel: "Just now via bank transfer",
      amountLabel: "-₦8,000",
      direction: "out",
      icon: "north_east",
      tone: "coral",
      kind: "transfer",
      reference: "BREE-TRF-A3",
      bankName: "Moniepoint MFB",
      accountNumber: "0123456789",
      accountName: "CHINEDU OKAFOR",
      status: "completed",
    };
    expect(receiptFilename(tx, GENERATED_AT)).toBe("bree-demo-receipt-tx-a3-2026-12-26.txt");
    expect(receiptFilename(tx, GENERATED_AT, "live")).toBe("bree-receipt-tx-a3-2026-12-26.txt");

    const demoText = buildReceiptText(tx, GENERATED_AT, "demo");
    expect(demoText).toContain("BREE DEMO RECEIPT");
    expect(demoText).toContain("Reference: BREE-TRF-A3");
    expect(demoText).toContain("Recipient: CHINEDU OKAFOR");
    expect(demoText).toContain("Bank: Moniepoint MFB");
    expect(demoText).toContain("Account number: 0123456789");
    expect(demoText).toContain("Notice: Simulated preview receipt. No real funds moved.");

    const liveText = buildReceiptText(tx, GENERATED_AT, "live");
    expect(liveText).toContain("BREE RECEIPT");
    expect(liveText).not.toContain("DEMO");
    expect(liveText).toContain("Notice: Keep this receipt for your records.");
  });
});
