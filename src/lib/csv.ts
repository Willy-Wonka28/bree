import { formatDateSlug } from "./format";
import { formatApyPercent, formatNgn, formatUsd, NGN_PER_USD, usdCentsToNgnKobo } from "./money";
import type { Transaction, TreasuryState } from "./types";

/**
 * Statement and receipt downloads. Every field is quoted and the file starts
 * with a UTF-8 BOM so Excel opens the naira sign correctly. Demo files carry an
 * explicit simulated-data notice inside the file itself, not just in the UI.
 */

export type StatementMode = "demo" | "live";

function csvField(value: string | number): string {
  return `"${String(value).replace(/"/g, '""')}"`;
}

export function statementFilename(generatedAt: Date, mode: StatementMode = "demo"): string {
  const slug = formatDateSlug(generatedAt);
  return mode === "demo" ? `bree-demo-statement-${slug}.csv` : `bree-statement-${slug}.csv`;
}

function accountSummary(tx: Transaction): string {
  return [tx.accountName, tx.bankName, tx.accountNumber].filter(Boolean).join(" / ");
}

export function buildStatementCsv(
  treasury: TreasuryState,
  generatedAt: Date,
  mode: StatementMode = "demo",
): string {
  const demo = mode === "demo";
  const rows: Array<Array<string | number>> = [
    [demo ? "Bree demo statement" : "Bree account statement"],
    [
      "Notice",
      demo
        ? "Simulated preview data, not an on-chain record. No funds moved and no bills were paid."
        : "Transactions are recorded from your Bree activity. Bank settlement status is shown per transaction.",
    ],
    ["Generated at", generatedAt.toISOString()],
    [
      demo ? "Demo FX rate" : "FX rate",
      demo
        ? `1 USD = ${NGN_PER_USD.toLocaleString("en-US")} NGN (fixed preview rate)`
        : `1 USD = ${NGN_PER_USD.toLocaleString("en-US")} NGN (reference rate)`,
    ],
    ["Available balance (USD)", formatUsd(treasury.balanceUsdCents)],
    [
      demo ? "Available balance (NGN at demo rate)" : "Available balance (NGN at reference rate)",
      formatNgn(usdCentsToNgnKobo(treasury.balanceUsdCents)),
    ],
    ["Supplied to NAVI (USD)", formatUsd(treasury.suppliedToNaviUsdCents)],
    ["NAVI USDC yield APY", formatApyPercent(treasury.apyPercent)],
    ["Suilend USDC yield APY", formatApyPercent(treasury.suilendApyPercent)],
    ["Supplied to Suilend (USD)", formatUsd(treasury.suppliedToSuilendUsdCents)],
    ["Lifetime yield earned (USD)", formatUsd(treasury.yieldEarnedUsdCents)],
    ["Agent spend this month (USD)", formatUsd(treasury.spentUsdCents)],
    ["Agent monthly spend cap (USD)", formatUsd(treasury.spendCapUsdCents)],
    [],
    ["Transactions"],
    ["Time", "Description", "Amount", "Direction", "Type", "Status", "Reference", "Account"],
    ...treasury.transactions.map((tx) => [
      tx.whenLabel,
      tx.title,
      tx.amountLabel,
      tx.direction === "in" ? "Money in" : "Money out",
      tx.kind,
      tx.status ?? "completed",
      tx.reference ?? tx.id,
      accountSummary(tx),
    ]),
    [],
    ["Upcoming payments (preview only, not paid automatically)"],
    ["Title", "Detail", "Amount", "Due"],
    ...treasury.upcomingPayments.map((bill) => [bill.title, bill.subtitle, bill.amountLabel, bill.dueLabel]),
  ];

  const body = rows.map((row) => row.map(csvField).join(",")).join("\r\n");
  return `\uFEFF${body}\r\n`;
}

export function receiptFilename(tx: Transaction, generatedAt: Date, mode: StatementMode = "demo"): string {
  const slug = formatDateSlug(generatedAt);
  return mode === "demo" ? `bree-demo-receipt-${tx.id}-${slug}.txt` : `bree-receipt-${tx.id}-${slug}.txt`;
}

/** Human-readable receipt text downloaded from a successful chat receipt bubble. */
export function buildReceiptText(
  tx: Transaction,
  generatedAt: Date,
  mode: StatementMode = "demo",
): string {
  const demo = mode === "demo";
  const lines = [
    `BREE ${demo ? "DEMO " : ""}RECEIPT`,
    "========================",
    `Reference: ${tx.reference ?? tx.id}`,
    `Status: ${tx.status ?? "completed"}`,
    `Type: ${tx.kind}`,
    `Description: ${tx.title}`,
    `Amount: ${tx.amountLabel}`,
    `Direction: ${tx.direction === "in" ? "Money in" : "Money out"}`,
    `Time: ${tx.whenLabel}`,
    `Generated: ${generatedAt.toISOString()}`,
    "",
  ];
  if (tx.accountName) lines.push(`Recipient: ${tx.accountName}`);
  if (tx.bankName) lines.push(`Bank: ${tx.bankName}`);
  if (tx.accountNumber) lines.push(`Account number: ${tx.accountNumber}`);
  if (tx.bankName || tx.accountName || tx.accountNumber) lines.push("");
  if (demo) {
    lines.push("Notice: Simulated preview receipt. No real funds moved.");
  } else {
    lines.push("Notice: Keep this receipt for your records.");
  }
  return `${lines.join("\r\n")}\r\n`;
}
