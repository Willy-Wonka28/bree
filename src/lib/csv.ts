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
  liveNgnPerUsd: number | null = null,
): string {
  const demo = mode === "demo";
  const liveRate =
    !demo && typeof liveNgnPerUsd === "number" && Number.isFinite(liveNgnPerUsd) && liveNgnPerUsd > 0
      ? liveNgnPerUsd
      : null;
  const statementRate = demo ? NGN_PER_USD : liveRate;
  const rateLabel = demo
    ? `1 USD = ${NGN_PER_USD.toLocaleString("en-US")} NGN (fixed preview rate)`
    : liveRate
      ? `1 USD = ${liveRate.toLocaleString("en-US")} NGN (PajCash off-ramp rate)`
      : "Unavailable";
  const rows: Array<Array<string | number>> = [
    [demo ? "Bree demo statement" : "Bree account statement"],
    [
      "Notice",
      demo
        ? "Simulated preview data, not an on-chain record. No funds moved and no bills were paid."
        : "Transactions are recorded from your Bree activity. Bank settlement status is shown per transaction.",
    ],
    ["Generated at", generatedAt.toISOString()],
    [demo ? "Demo FX rate" : "FX rate", rateLabel],
    ["Available balance (USD)", formatUsd(treasury.balanceUsdCents)],
    [
      demo ? "Available balance (NGN at demo rate)" : "Available balance (NGN at off-ramp rate)",
      statementRate
        ? formatNgn(usdCentsToNgnKobo(treasury.balanceUsdCents, statementRate))
        : "Unavailable",
    ],
  ];

  // Demo keeps the full preview breakdown. Live statements only include yield
  // rows for protocols that actually hold a position, so an empty wallet does
  // not look like it is earning anything.
  if (demo || treasury.suppliedToNaviUsdCents > 0) {
    rows.push(["Supplied to NAVI (USD)", formatUsd(treasury.suppliedToNaviUsdCents)]);
    rows.push(["NAVI USDC yield APY", formatApyPercent(treasury.apyPercent)]);
  }
  if (demo || treasury.suppliedToSuilendUsdCents > 0) {
    rows.push(["Suilend USDC yield APY", formatApyPercent(treasury.suilendApyPercent)]);
    rows.push(["Supplied to Suilend (USD)", formatUsd(treasury.suppliedToSuilendUsdCents)]);
  }
  rows.push(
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
  );

  // Upcoming payments are demo preview data. In live mode omit the section
  // entirely unless there is real data to show.
  if (demo || treasury.upcomingPayments.length > 0) {
    rows.push(
      [],
      ["Upcoming payments (preview only, not paid automatically)"],
      ["Title", "Detail", "Amount", "Due"],
      ...treasury.upcomingPayments.map((bill) => [bill.title, bill.subtitle, bill.amountLabel, bill.dueLabel]),
    );
  }

  const body = rows.map((row) => row.map(csvField).join(",")).join("\r\n");
  return `\uFEFF${body}\r\n`;
}

export function receiptFilename(tx: Transaction, generatedAt: Date, mode: StatementMode = "demo"): string {
  const slug = formatDateSlug(generatedAt);
  return mode === "demo" ? `bree-demo-receipt-${tx.id}-${slug}.html` : `bree-receipt-${tx.id}-${slug}.html`;
}

const receiptDateFormatter = new Intl.DateTimeFormat("en-US", {
  month: "long",
  day: "numeric",
  year: "numeric",
  timeZone: "Africa/Lagos",
});

/** PajCash partner mark used in the receipt footer. */
const PAJCASH_LOGO_SVG = `<svg width="27" height="20" viewBox="0 0 60 45" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="PajCash"><path d="M53.0136 9.8155H57.5419L57.3429 10.5071C55.164 18.2279 54.4535 26.972 52.1231 34.5792C49.641 42.6979 43.6538 45.8052 35.8003 41.9211L36.9276 38.1222C45.4348 42.2716 47.7274 36.2086 49.1484 29.113C45.7285 30.6003 41.7022 30.1172 39.8928 26.5362C33.5077 32.7413 24.3184 29.7098 26.791 19.9426L24.7826 20.4258C24.6405 25.2478 22.2153 33.2718 16.0102 32.2582C12.145 31.6234 12.7702 26.5362 13.945 23.912C15.0439 21.4584 18.028 18.9953 20.368 17.7637C19.4396 11.4355 14.0492 12.6386 11.5955 17.2238L5.06831 44.3937L1.06103 43.3516L7.81562 15.5185C5.75987 12.0512 4.02623 14.9501 3.12625 17.3659L0 15.9259C1.47786 10.5828 6.2146 7.41871 10.7619 12.0512C15.8112 7.39029 23.0205 9.18077 24.4795 16.0964L28.3636 15.5659C30.6846 10.6586 38.6991 6.41452 43.2843 10.7723C47.6326 14.8933 41.1054 22.5763 44.0138 25.3236C47.5284 28.6488 50.6736 20.5774 51.3178 18.3416C52.0852 15.6891 52.6915 12.4775 53.0041 9.8155H53.0136ZM37.695 13.0744C33.1951 13.548 28.572 21.1458 31.1014 24.8878C33.4414 28.3551 37.8465 23.2299 38.9928 20.6437C39.4002 19.7342 40.7833 14.988 40.6223 14.2396C40.1012 13.1312 38.7465 12.9512 37.6855 13.0649L37.695 13.0744ZM20.6901 22.3584C19.2027 22.3584 15.9344 27.6446 17.3175 28.4025C19.2312 29.0845 20.9648 22.6615 20.6901 22.3584Z" fill="#0856F8"/><path d="M59.2454 4.28571C59.4882 2.2966 58.4305 0.530943 56.8828 0.342011C55.3351 0.153078 53.8837 1.61241 53.6408 3.60152C53.398 5.59063 54.4558 7.35629 56.0035 7.54522C57.5511 7.73415 59.0026 6.27482 59.2454 4.28571Z" fill="#0856F8"/></svg>`;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function receiptAmount(amountLabel: string): string {
  return amountLabel.replace(/^[+\-\u2212]\s*/, "");
}

/** Self-contained HTML receipt downloaded from a successful chat receipt bubble. */
export function buildReceiptHtml(
  tx: Transaction,
  generatedAt: Date,
  mode: StatementMode = "demo",
): string {
  const demo = mode === "demo";
  const reference = tx.reference ?? tx.id;
  const amount = receiptAmount(tx.amountLabel);
  const paidDate = receiptDateFormatter.format(generatedAt);
  const title = escapeHtml(tx.title);
  const referenceHtml = escapeHtml(reference);
  const idHtml = escapeHtml(tx.id);
  const amountHtml = escapeHtml(amount);
  const accountLines = [
    tx.accountName ? escapeHtml(tx.accountName) : null,
    tx.bankName || tx.accountNumber
      ? [tx.bankName, tx.accountNumber].filter(Boolean).map((value) => escapeHtml(value as string)).join(" &middot; ")
      : null,
  ].filter(Boolean);
  const accountHtml = accountLines.map((line) => `<p class="line-sub">${line}</p>`).join("");
  const note = demo
    ? "Demo receipt. Simulated preview only, no real funds moved."
    : "Keep this receipt for your records.";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(`${demo ? "Bree demo receipt" : "Bree receipt"} ${reference}`)}</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    min-height: 100vh;
    background: #4b5669;
    color: #111827;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
    padding: 28px 20px 32px;
  }
  .shell { width: 100%; max-width: 420px; margin: 0 auto; }
  .brand { display: flex; align-items: center; gap: 10px; margin: 0 0 18px 2px; color: #ffffff; }
  .brand-mark {
    width: 28px; height: 28px; border-radius: 50%; background: #d81b60;
    display: inline-flex; align-items: center; justify-content: center;
    font-size: 15px; font-weight: 700; line-height: 1;
  }
  .brand-name { font-size: 18px; font-weight: 600; letter-spacing: -0.01em; }
  .card {
    background: #ffffff; border-radius: 14px; padding: 22px 22px 20px;
    margin-bottom: 16px; box-shadow: 0 1px 2px rgba(4, 5, 26, 0.08);
  }
  .hero-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; }
  .eyebrow { margin: 0; font-size: 15px; line-height: 20px; color: #374151; }
  .amount { margin: 8px 0 2px; font-size: 38px; line-height: 42px; font-weight: 700; letter-spacing: -0.02em; color: #111827; }
  .paid { margin: 0; font-size: 14px; line-height: 20px; color: #6b7280; }
  .receipt-art { opacity: 0.16; flex: 0 0 auto; padding-top: 10px; }
  .actions { display: flex; flex-wrap: wrap; gap: 16px; margin: 18px 0 18px; }
  .actions a { color: #6b7280; font-size: 13px; text-decoration: none; }
  .actions a:hover { color: #111827; }
  .meta { margin: 0; display: flex; flex-direction: column; gap: 8px; }
  .meta div { display: flex; justify-content: space-between; gap: 16px; }
  .meta dt { font-size: 14px; color: #6b7280; }
  .meta dd { margin: 0; font-size: 14px; color: #111827; font-weight: 500; text-align: right; word-break: break-word; }
  .detail h2 { margin: 0 0 18px; font-size: 16px; line-height: 22px; font-weight: 700; color: #111827; word-break: break-word; }
  .line { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; }
  .line-title { margin: 0; font-size: 14px; line-height: 20px; font-weight: 600; color: #111827; }
  .line-sub { margin: 3px 0 0; font-size: 12px; line-height: 17px; color: #6b7280; word-break: break-word; }
  .line-amount { margin: 0; flex: 0 0 auto; font-size: 14px; line-height: 20px; font-weight: 600; color: #111827; }
  .rule { height: 6px; background: #eceef2; margin: 18px 0; border-radius: 2px; }
  .row { display: flex; justify-content: space-between; gap: 16px; font-size: 14px; line-height: 20px; font-weight: 700; color: #111827; }
  .help { margin: 0; font-size: 13px; line-height: 19px; color: #6b7280; }
  .note { display: flex; align-items: flex-start; gap: 12px; padding: 20px 22px; }
  .note-dot {
    flex: 0 0 auto; width: 10px; height: 10px; border-radius: 50%;
    margin-top: 4px; background: linear-gradient(135deg, #4ade80 0%, #2563eb 100%);
  }
  .note p { margin: 0; font-size: 14px; line-height: 20px; color: #6b7280; }
  .footer {
    display: flex; align-items: center; justify-content: center; gap: 8px;
    padding-top: 4px; color: rgba(255, 255, 255, 0.62); font-size: 12px; line-height: 16px;
  }
  .partner-logo { display: inline-flex; align-items: center; }
  .partner-logo svg { display: block; height: 20px; width: auto; }
  @media print {
    body { padding: 0; background: #4b5669; }
    .actions { display: none; }
    .card { box-shadow: none; }
  }
</style>
</head>
<body>
<main class="shell">
  <header class="brand">
    <span class="brand-mark" aria-hidden="true">B</span>
    <span class="brand-name">Bree</span>
  </header>

  <section class="card hero">
    <div class="hero-top">
      <div>
        <p class="eyebrow">Receipt from Bree</p>
        <p class="amount">${amountHtml}</p>
        <p class="paid">Paid ${escapeHtml(paidDate)}</p>
      </div>
      <div class="receipt-art" aria-hidden="true">
        <svg width="56" height="66" viewBox="0 0 56 66" fill="none" xmlns="http://www.w3.org/2000/svg">
          <rect x="6" y="2" width="38" height="50" rx="4" fill="#d1d5db"/>
          <rect x="13" y="10" width="24" height="4" rx="2" fill="#9ca3af"/>
          <rect x="13" y="19" width="18" height="3" rx="1.5" fill="#e5e7eb"/>
          <rect x="13" y="26" width="22" height="3" rx="1.5" fill="#e5e7eb"/>
          <rect x="13" y="33" width="14" height="3" rx="1.5" fill="#e5e7eb"/>
          <rect x="13" y="40" width="20" height="3" rx="1.5" fill="#e5e7eb"/>
          <rect x="36" y="34" width="16" height="26" rx="3" fill="#9ca3af"/>
        </svg>
      </div>
    </div>

    <div class="actions">
      <a href="#" onclick="window.print(); return false;">Print receipt</a>
      <a href="#" onclick="window.print(); return false;">Save as PDF</a>
    </div>

    <dl class="meta">
      <div><dt>Receipt number</dt><dd>${referenceHtml}</dd></div>
      <div><dt>Invoice number</dt><dd>${idHtml}</dd></div>
    </dl>
  </section>

  <section class="card detail">
    <h2>Receipt #${referenceHtml}</h2>
    <div class="line">
      <div>
        <p class="line-title">${title}</p>
        <p class="line-sub">Qty 1 &middot; ${escapeHtml(tx.whenLabel)}</p>
        ${accountHtml}
      </div>
      <p class="line-amount">${amountHtml}</p>
    </div>
    <div class="rule"></div>
    <div class="row"><span>Total</span><span>${amountHtml}</span></div>
    <div class="rule"></div>
    <div class="row"><span>Amount paid</span><span>${amountHtml}</span></div>
    <div class="rule"></div>
    <p class="help">Questions? Reply to Bree in the chat and we will help.</p>
  </section>

  <section class="card note">
    <span class="note-dot" aria-hidden="true"></span>
    <p>${escapeHtml(note)}</p>
  </section>

  <footer class="footer">
    <span>Processed by</span>
    <span class="partner-logo">${PAJCASH_LOGO_SVG}</span>
  </footer>
</main>
</body>
</html>
`;
}
